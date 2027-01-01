/* Outerlock URL enforcement for Firefox and Zen. The desktop app already holds
 * the device secret and publishes the lock decision; this asks it over native
 * messaging instead of reading the server itself, so the browser never holds a
 * credential. */
"use strict";

const HOST = "dev.rycont.outerlock";
const POLL_MS = 20_000;
const REPLY_TIMEOUT_MS = 5_000;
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

function refreshPolicy() {
  // One connection per poll: a host that is missing, slow or gone answers with
  // the open policy, and the next poll asks again.
  return new Promise(resolve => {
    let settled = false;
    const finish = next => {
      if (settled) return;
      settled = true;
      policy = next;
      resolve();
    };
    let port;
    try {
      port = browser.runtime.connectNative(HOST);
    } catch {
      return finish(OPEN);
    }
    if (!port) return finish(OPEN);
    port.onMessage.addListener(reply => {
      let next;
      try {
        next = parsePolicy(reply);
      } catch {
        next = OPEN;
      }
      try { port.disconnect(); } catch { /* already gone */ }
      finish(next);
    });
    port.onDisconnect.addListener(() => finish(OPEN));
    try {
      port.postMessage({ get: "policy" });
    } catch {
      finish(OPEN);
    }
    // A host that never answers must not leave the previous decision standing.
    setTimeout(() => finish(OPEN), REPLY_TIMEOUT_MS);
  });
}

void refreshPolicy();
setInterval(refreshPolicy, POLL_MS);
