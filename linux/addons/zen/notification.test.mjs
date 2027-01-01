import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFile} from 'node:fs/promises';
const js = await readFile(new URL('./background.js', import.meta.url), 'utf8');
let request, refresh, delay = 0, rejected = false, sendThrows = false;
const calls = [];
const env = {
  AbortController, TextDecoder, URL,
  performance: {now: () => delay},
  setTimeout: () => 1, clearTimeout() {}, setInterval(f) {refresh = f;},
  fetch: async () => {
    if (rejected) throw new Error('offline');
    return {ok: true, status: 200, json: async () => ({locked: true, rules: ['block qa.example/denied']})};
  },
  browser: {
    runtime: {getURL: () => 'moz-extension://fixture/', onMessage: {addListener() {}}},
    browserAction: {onClicked: {addListener() {}}, setBadgeText() {}, setTitle() {}},
    storage: {local: {get: async () => ({session: 'fixture-session'}), set: async () => {}, remove: async () => {}}},
    webRequest: {onBeforeRequest: {addListener(f) {request = f;}}},
    notifications: {create(opts) {calls.push(opts); if (sendThrows) throw new Error('unavailable'); return Promise.resolve('fixture');}},
  },
};
vm.runInNewContext(js, env);
await refresh();
const req = (type, url, tabId = 1) => request({type,url,tabId}).cancel === true;
assert.equal(req('main_frame','https://qa.example/allowed'),false);
assert.equal(req('image','https://qa.example/denied'),true);
assert.equal(req('sub_frame','https://qa.example/denied'),true);
assert.equal(req('main_frame','https://qa.example/denied',-1),true);
assert.equal(calls.length,0);
assert.equal(req('main_frame','https://qa.example/denied'),true);
assert.equal(calls.length,1);
assert.equal(calls[0].message,'이 페이지를 차단했어요.');
assert.equal(req('main_frame','https://qa.example/denied'),true);
assert.equal(calls.length,1);
delay = 2001; sendThrows = true;
assert.equal(req('main_frame','https://qa.example/denied'),true);
assert.equal(calls.length,2);
rejected = true; await refresh();
assert.equal(req('main_frame','https://qa.example/denied'),false);
assert.equal(calls.length,2);
console.log('PASS top-level only, no URL disclosure, debounce, failed notification preserves block, failed policy clears rules');
