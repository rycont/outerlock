/* Outerlock URL enforcement for Firefox and Zen. The browser signs in with the
 * owner's passkey the same way the desktop app does, keeps the session it gets
 * back, and asks the server for the lock decision with it. Nothing is read from
 * a native host: the extension is the client. */
"use strict";

const BASE = "https://outerlock.rycont.workers.dev";
const LOGIN_PAGE = `${BASE}/auth/passkeys/extension#request=`;
const SESSION_KEY = "session";
const POLL_MS = 20_000;
const LEGACY_IMPORT = /^import [0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$/;
const RULE = /^block (?:program [A-Za-z0-9_.+-]{1,63}|(?:https?:\/\/)?[A-Za-z0-9._~:/%+?&=,@!#-]{1,2048}(?: program [A-Za-z0-9_.+-]{1,63})?)$/;
const MAX_URL_REGEX = 64;
const MAX_REGEX_INPUT = 4096;
// Bounded, case-sensitive URL regex subset: anchored HTTP(S), fixed-width
// tokens (including escaped punctuation), and at most one `.*`. No flags,
// groups, alternation or other quantifiers. Keep in sync with the catalog validator.
const URL_REGEX = /^\^http(?:s\??)?:\/\/(?:(?:[A-Za-z0-9_~:/%&=,@!#.-]|\\[.*+?^${}()[\]|\\/]))+\$$/;
const OPEN = { locked: false, hosts: [], urls: [], regex: [] };
let policy = OPEN;

function strictString(value) {
  return typeof value === "string" && value.trim() !== "" && !/[\r\n\0]/.test(value);
}

/* The app answers with the lock decision it published: {"locked":bool,
 * "rules":[lines]}. A rule line is a Pluck rule, or a bounded URL pattern. */
function parsePolicy(reply) {
  if (!reply || typeof reply !== "object" || Array.isArray(reply) ||
      reply.error !== undefined || typeof reply.locked !== "boolean" ||
      !Array.isArray(reply.rules)) throw new Error("Invalid policy reply");
  const rules = new Set(), regex = [];
  for (const line of reply.rules) {
    if (!strictString(line) || LEGACY_IMPORT.test(line)) continue;
    if (line.startsWith("^")) {
      // An unsupported regex must not discard the unrelated block list.
      if (regex.length < MAX_URL_REGEX && validUrlRegex(line)) regex.push(new RegExp(line, "u"));
      continue;
    }
    // A rule says `block`; anything else is neither a rule nor a pattern, and
    // one line the browser cannot use must not cost it the whole block list.
    if (line.startsWith("block ")) rules.add(line);
  }
  if (rules.size > 512) throw new Error("Too many network rules");
  const hosts = [], urls = [];
  let ruleBytes = 0;
  for (const rule of rules) {
    if (!RULE.test(rule)) throw new Error("Invalid network rule");
    ruleBytes += rule.length + 1; // The rule grammar above is ASCII only.
    if (ruleBytes > 65_535) throw new Error("Network rules too large");
    const body = rule.slice(6);
    if (body.startsWith("program ") || body.includes(" program ")) continue;
    const target = body.replace(/^https?:\/\//, "");
    const slash = target.indexOf("/");
    const host = (slash < 0 ? target : target.slice(0, slash)).toLowerCase();
    const pathPrefix = slash < 0 ? "" : target.slice(slash);
    if (!host) continue;
    if (pathPrefix && pathPrefix !== "/") urls.push({ host, pathPrefix });
    else hosts.push(host);
  }
  return { locked: reply.locked, hosts, urls, regex };
}

function validUrlRegex(pattern) {
  if (pattern.length > 192) return false;
  // Temporarily remove the one allowed unescaped `.*` token for grammar validation.
  const wildcards = pattern.match(/(?<!\\)(?:\\\\)*\.\*/g) || [];
  if (wildcards.length > 1) return false;
  const structural = pattern.replace(/(?<!\\)((?:\\\\)*)\.\*/, "$1.");
  return URL_REGEX.test(structural);
}

function hostMatch(rule, host) {
  return host === rule || host.endsWith(`.${rule}`);
}

function shouldBlock(details) {
  if (!policy.locked) return false;
  const url = new URL(details.url);
  if (url.protocol !== "http:" && url.protocol !== "https:") return false;
  const host = url.hostname.toLowerCase();
  if (policy.hosts.some(rule => hostMatch(rule, host)) ||
      policy.urls.some(rule => hostMatch(rule.host, host) && url.pathname.startsWith(rule.pathPrefix))) return true;
  if (!policy.regex.length) return false;
  // Fragments are not part of an HTTP request; query strings are.
  url.hash = "";
  return url.href.length <= MAX_REGEX_INPUT && policy.regex.some(rule => rule.test(url.href));
}

// Only an actual top-level cancellation is a notification. Keep URLs out of
// system notifications and suppress reload bursts without delaying blocking.
let lastNotification = -Infinity;
function notifyBlockedPage(details) {
  if (details.type !== "main_frame" || details.tabId < 0) return;
  const now = performance.now();
  if (now - lastNotification < 2_000) return;
  lastNotification = now;
  try {
    void browser.notifications.create({
      type: "basic",
      title: "Outerlock",
      message: "이 페이지를 차단했어요."
    }).catch(() => {});
  } catch { /* Notification support must never affect enforcement. */ }
}

browser.webRequest.onBeforeRequest.addListener(
  details => {
    if (!shouldBlock(details)) return {};
    notifyBlockedPage(details);
    return { cancel: true };
  },
  { urls: ["http://*/*", "https://*/*"] },
  ["blocking"]
);

/* The session is the whole credential: a live passkey session the server minted
 * for this browser. It lives in storage.local so a restart of the background
 * page does not cost the owner another passkey tap. */
async function readSession() {
  try {
    const stored = await browser.storage.local.get(SESSION_KEY);
    const value = stored?.[SESSION_KEY];
    return typeof value === "string" && value !== "" ? value : null;
  } catch {
    return null;
  }
}

async function forgetSession() {
  try {
    await browser.storage.local.remove(SESSION_KEY);
  } catch { /* a browser without storage is not a browser this runs in */ }
  setNeedsLogin(true);
}

function setNeedsLogin(needed) {
  try {
    void browser.browserAction.setBadgeText({ text: needed ? "로그인" : "" });
    void browser.browserAction.setTitle({
      title: needed ? "Outerlock: 눌러서 패스키로 로그인" : "Outerlock"
    });
  } catch { /* the badge is a hint, never enforcement */ }
}

function toBase64url(bytes) {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64url(value) {
  return Uint8Array.from(atob(value.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
}

/* Opens the same login page the desktop app opens, pointed at the callback this
 * extension reads. The server's page asks the browser for the passkey and hands
 * the answer to that address instead of the app's URL scheme. */
async function startLogin() {
  const response = await fetch(`${BASE}/auth/passkeys/login/options`, {
    method: "POST",
    cache: "no-store"
  });
  if (!response.ok) throw new Error(`options ${response.status}`);
  const options = await response.json();
  const challenge = options?.challenge;
  if (typeof challenge !== "string" || challenge === "") throw new Error("no challenge");
  const request = toBase64url(new TextEncoder().encode(JSON.stringify({
    flow_id: challenge,
    public_key: options
  })));
  await browser.tabs.create({ url: LOGIN_PAGE + request });
}

/* The answer the login page left in its fragment, turned into a session. The
 * server checks the signature, the challenge and the origin; a wrong or stale
 * answer simply fails and nothing is stored. */
async function finishLogin(encoded) {
  if (typeof encoded !== "string" || encoded.length > 16 * 1024) throw new Error("bad answer");
  const answer = JSON.parse(new TextDecoder().decode(fromBase64url(encoded)));
  if (!answer || typeof answer.flow_id !== "string" || typeof answer.assertion !== "object" ||
      answer.assertion === null) throw new Error("bad answer");
  const response = await fetch(`${BASE}/auth/passkeys/login/verify`, {
    method: "POST",
    cache: "no-store",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(answer.assertion)
  });
  if (!response.ok) throw new Error(`verify ${response.status}`);
  const body = await response.json();
  if (body?.verified !== true || typeof body.session !== "string" || body.session === "") {
    throw new Error("no session");
  }
  await browser.storage.local.set({ [SESSION_KEY]: body.session });
  setNeedsLogin(false);
  await refreshPolicy();
}

browser.runtime.onMessage.addListener((message) => {
  if (!message || message.type !== "outerlock-login-answer") return undefined;
  return finishLogin(message.answer).then(
    () => ({ ok: true }),
    () => ({ ok: false })
  );
});

browser.browserAction.onClicked.addListener(() => {
  void readSession().then((session) => session ? refreshPolicy() : startLogin()).catch(() => {});
});

function refreshPolicy() {
  // One request per poll. A server that is missing, slow or refusing answers
  // with the open policy, and the next poll asks again; the previous decision
  // never outlives the answer that carried it.
  return readSession().then((session) => {
    if (!session) {
      policy = OPEN;
      setNeedsLogin(true);
      return undefined;
    }
    return fetch(`${BASE}/locked`, {
      cache: "no-store",
      headers: { authorization: `Bearer ${session}` }
    }).then(async (response) => {
      if (response.status === 401) {
        await forgetSession();
        policy = OPEN;
        return;
      }
      if (!response.ok) throw new Error(String(response.status));
      let next;
      try {
        next = parsePolicy(await response.json());
      } catch {
        next = OPEN;
      }
      policy = next;
    }).catch(() => {
      policy = OPEN;
    });
  }).catch(() => {
    policy = OPEN;
  });
}

void readSession().then((session) => setNeedsLogin(!session)).catch(() => {});
void refreshPolicy();
setInterval(refreshPolicy, POLL_MS);
