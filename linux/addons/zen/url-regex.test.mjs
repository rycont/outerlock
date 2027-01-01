import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';
const js = await readFile(new URL('./background.js', import.meta.url), 'utf8');

// The extension asks the server for the lock decision with its session; the
// fixture is that server, and it refuses a request that carries no session.
async function fixture(reply) {
  let rows = reply, request, refresh, missing = false;
  const fetch = async (url, init = {}) => {
    if (missing) throw new Error('offline');
    if (String(url).endsWith('/locked')) {
      const token = init.headers?.authorization ?? '';
      if (!token.startsWith('Bearer ')) return {ok: false, status: 401, json: async () => ({})};
      return {ok: true, status: 200, json: async () => rows};
    }
    return {ok: false, status: 404, json: async () => ({})};
  };
  vm.runInNewContext(js, {
    AbortController, TextDecoder, URL, performance: {now: () => 0},
    setTimeout: () => 1, clearTimeout() {}, setInterval(f) {refresh = f;},
    fetch,
    browser: {
      runtime: {getURL: () => 'moz-extension://fixture/', onMessage: {addListener() {}}},
      browserAction: {onClicked: {addListener() {}}, setBadgeText() {}, setTitle() {}},
      storage: {local: {get: async () => ({session: 'fixture-session'}), set: async () => {}, remove: async () => {}}},
      webRequest: {onBeforeRequest: {addListener(f) {request = f;}}},
    },
  });
  await refresh();
  return {
    matches: url => request({type:'xmlhttprequest', url, tabId:1}).cancel === true,
    replace: async next => { rows = next; await refresh(); },
    loseHost: () => { missing = true; },
    disconnect: () => {},
  };
}

const locked = rules => ({locked: true, rules});

test('exact HTTPS root, no subdomains, path or query; ignores fragments', async () => {
  const f = await fixture(locked([String.raw`^https://github\.com/$`]));
  for (const url of ['https://github.com', 'https://github.com/', 'https://github.com/#x', 'https://GITHUB.com:443/']) {
    assert.equal(f.matches(url), true, url);
  }
  for (const url of ['http://github.com/', 'https://github.com/a', 'https://github.com/?q=1', 'https://www.github.com/', 'https://githubXcom/', 'https://github.com:444/']) {
    assert.equal(f.matches(url), false, url);
  }
  await f.replace(locked([]));
  assert.equal(f.matches('https://github.com/'), false);
});

test('host and path rules, plus bounded wildcard and escaped URL punctuation', async () => {
  const f = await fixture(locked([
    'block https://all.invalid/',
    'block https://prefix.invalid/search',
    String.raw`^https?://regex\.invalid/.*/view\?mode=1$`,
    String.raw`^http://insecure\.invalid/$`,
    String.raw`^https://different\.invalid/$`,
  ]));
  assert.equal(f.matches('https://sub.all.invalid/any'), true);
  assert.equal(f.matches('https://prefix.invalid/search-more'), true);
  assert.equal(f.matches('https://prefix.invalid/'), false);
  assert.equal(f.matches('http://regex.invalid/a/b/view?mode=1'), true);
  assert.equal(f.matches('https://regex.invalid/a/view?mode=2'), false);
  assert.equal(f.matches('https://different.invalid/'), true);
  assert.equal(f.matches('http://insecure.invalid/'), true);
  assert.equal(f.matches('https://insecure.invalid/'), false);
});

test('malformed and unbounded regex do not disable other blocks', async () => {
  const f = await fixture(locked([
    'block https://existing.invalid',
    String.raw`^https://existing\.invalid/(a+)+$`,
    String.raw`^https://existing\.invalid/.*a.*$`,
    String.raw`^https://other\.invalid/(x|y)$`,
    String.raw`^https://other\.invalid/$.`,
    String.raw`https://other\.invalid/$`,
    String.raw`^https://okay\.invalid/$`,
  ]));
  assert.equal(f.matches('https://existing.invalid/path'), true);
  assert.equal(f.matches('https://other.invalid/x'), false);
  assert.equal(f.matches('https://okay.invalid/'), true);
});

test('a missing host, an error reply or a malformed one blocks nothing', async () => {
  // The app answers with an error when it has no snapshot to publish.
  const f = await fixture({error: 'policy unavailable'});
  assert.equal(f.matches('https://anything.invalid/'), false);
  // A reply that is not the documented shape is not a policy either.
  await f.replace({locked: true});
  assert.equal(f.matches('https://anything.invalid/'), false);
  // An unlocked decision with rules listed still blocks nothing.
  await f.replace({locked: false, rules: ['block anything.invalid']});
  assert.equal(f.matches('https://anything.invalid/'), false);
  // A locked decision with no rules blocks nothing.
  await f.replace(locked([]));
  assert.equal(f.matches('https://anything.invalid/'), false);
  // Losing the host drops the decision at the next poll instead of keeping it.
  await f.replace(locked(['block anything.invalid']));
  assert.equal(f.matches('https://anything.invalid/'), true);
  f.loseHost();
  await f.replace(locked(['block anything.invalid']));
  assert.equal(f.matches('https://anything.invalid/'), false);
});
