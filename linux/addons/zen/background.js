/* Outerlock URL enforcement for Firefox and Zen. The public HTTPS endpoint
 * returns the currently enforced entities, not a full policy catalog. */
"use strict";

const POLICY_URL = "https://outerlock.rycont.workers.dev/locked";
const POLL_MS = 20_000;
const FETCH_TIMEOUT_MS = 5_000;
const MAX_RESPONSE_BYTES = 1024 * 1024;
const ENTITY_KINDS = new Set(["cli", "android", "dns", "network"]);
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

// The server may label an entry with groups. Nothing here reads them: what an
// entry does is its kind, and a label must not change that.
function onlyKnownKeys(entity) {
  const keys = Object.keys(entity);
  if (keys.length < 2 || keys.length > 3) return false;
  if (!keys.includes("name") || !keys.includes("kind")) return false;
  const groups = entity.groups;
  return groups === undefined || (Array.isArray(groups) && groups.every(strictString));
}

function parsePolicy(entities) {
  if (!Array.isArray(entities)) throw new Error("Invalid effective policy");
  const seen = new Set(), rules = new Set(), regex = [];
  for (const entity of entities) {
    if (!entity || Array.isArray(entity) || typeof entity !== "object" ||
        !strictString(entity.name) || !ENTITY_KINDS.has(entity.kind) ||
        !onlyKnownKeys(entity)) throw new Error("Invalid entity");
    const key = `${entity.kind}\0${entity.name}`;
    if (seen.has(key)) throw new Error("Duplicate entity");
    seen.add(key);
    // What an entry does is its kind, nothing else. A network entry is a Pluck
    // rule; one written as a bounded URL pattern is a browser regex instead.
    if (entity.kind !== "network" || LEGACY_IMPORT.test(entity.name)) continue;
    if (entity.name.startsWith("^")) {
      // An unsupported regex must not discard the unrelated block list.
      if (regex.length < MAX_URL_REGEX && validUrlRegex(entity.name)) regex.push(new RegExp(entity.name, "u"));
      continue;
    }
    // A rule says `block`; anything else is neither a rule nor a pattern, and
    // one entry the browser cannot use must not cost it the whole block list.
    if (entity.name.startsWith("block ")) rules.add(entity.name);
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
  return { locked: entities.length > 0, hosts, urls, regex };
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
  // Keep the policy fetch working even if the Worker appears in its own rules.
  if (details.url === POLICY_URL && details.originUrl?.startsWith(browser.runtime.getURL("/"))) return false;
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

async function readJSON(response) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0, text = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_RESPONSE_BYTES) throw new Error("Effective policy too large");
      text += decoder.decode(value, { stream: true });
    }
    return JSON.parse(text + decoder.decode());
  } finally {
    reader.releaseLock();
  }
}

async function refreshPolicy() {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const response = await fetch(POLICY_URL, {
      method: "GET", credentials: "omit", cache: "no-store", redirect: "error",
      referrerPolicy: "no-referrer", signal: controller.signal
    });
    if (!response.ok) throw new Error("Effective policy unavailable");
    policy = parsePolicy(await readJSON(response));
  } catch {
    policy = OPEN;
  } finally {
    clearTimeout(timeout);
    controller.abort();
  }
}

void refreshPolicy();
setInterval(refreshPolicy, POLL_MS);
