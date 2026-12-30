/* Outerlock Zen/Firefox extension: enforces the URL/host rules the desktop app
 * publishes via the dev.rycont.outerlock native host. Path rules
 * (e.g. https://google.com/search) live here; the OS layer (outerlocknet.so)
 * owns host rules but a browser can bypass it with DoH, so host rules are
 * enforced here too. Only the page the user navigates to is blocked: filtering
 * every request also cancelled unrelated pages' requests to a blocked host.
 * The OS layer leaves the browser process tree alone for the same reason.
 * Fail-open: no rules received -> nothing blocked. */
"use strict";

let locked = false;
let hostRules = [];   // lowercase host suffixes
let urlRules = [];    // {host, pathPrefix}

function parseRules(lines) {
  const hosts = [], urls = [];
  for (const raw of lines) {
    const line = raw.trim();
    if (!line.startsWith("block ")) continue;
    let body = line.slice(6).trim();
    if (body.startsWith("program ")) continue;          // program-wide: OS layer
    if (body.includes(" program ")) continue;             // program-scoped host rule: browser is never that program (fluxo parity)
    if (!body) continue;
    let host = body, path = null;
    const si = body.indexOf("://");
    if (si >= 0) {
      const rest = body.slice(si + 3);
      const pi = rest.indexOf("/");
      if (pi >= 0) { host = rest.slice(0, pi); path = rest.slice(pi); }
      else host = rest;
    } else if (body.includes("/")) {
      const pi = body.indexOf("/");
      host = body.slice(0, pi); path = body.slice(pi);
    }
    if (!host) continue;
    host = host.toLowerCase();
    if (path && path !== "/") urls.push({ host, pathPrefix: path });
    else hosts.push(host);
  }
  hostRules = hosts; urlRules = urls;
}

function hostMatch(rule, host) {
  host = host.toLowerCase();
  return host === rule || host.endsWith("." + rule);
}

function shouldBlock(details) {
  if (!locked) return false;
  let u;
  try { u = new URL(details.url); } catch (e) { return false; }
  if (u.protocol !== "http:" && u.protocol !== "https:") return false;
  const h = u.hostname;
  for (const r of hostRules) if (hostMatch(r, h)) return true;
  for (const r of urlRules) if (hostMatch(r.host, h) && u.pathname.startsWith(r.pathPrefix)) return true;
  return false;
}

/* Only the page the user navigates to is blocked. Filtering every request also
 * cancelled the blocked host's XHR from unrelated pages, which broke them. */
browser.webRequest.onBeforeRequest.addListener(
  (d) => (shouldBlock(d) ? { cancel: true } : {}),
  { urls: ["<all_urls>"], types: ["main_frame"] },
  ["blocking"]
);

/* In-page route changes never reach onBeforeRequest; catch them here. */
function blankTab(tabId) {
  try { browser.tabs.update(tabId, { url: "about:blank" }); } catch (e) {}
}

browser.webNavigation.onHistoryStateUpdated.addListener((d) => {
  if (d.frameId !== 0) return;
  if (shouldBlock({ url: d.url })) blankTab(d.tabId);
});

/* A tab opened before the lock would keep running, so check them once. */
function blankLockedTabs() {
  try {
    browser.tabs.query({}).then((tabs) => {
      for (const tab of tabs) {
        if (tab.id !== undefined && tab.url && shouldBlock({ url: tab.url })) blankTab(tab.id);
      }
    }, () => {});
  } catch (e) {}
}

let port = null;
function connectHost() {
  try { port = browser.runtime.connectNative("dev.rycont.outerlock"); }
  catch (e) { port = null; scheduleReconnect(); return; }
  port.onMessage.addListener((msg) => {
    if (msg && typeof msg.locked === "boolean") {
      const was = locked;
      locked = msg.locked;
      if (Array.isArray(msg.rules)) parseRules(msg.rules);
      if (locked && !was) blankLockedTabs();
    }
  });
  port.onDisconnect.addListener(() => { port = null; scheduleReconnect(); });
  ask();
}
function ask() { if (port) try { port.postMessage({ get: "rules" }); } catch (e) {} }
function scheduleReconnect() { setTimeout(connectHost, 30000); }
connectHost();
setInterval(ask, 20000);   // rule freshness: host answers from the app's cache files
