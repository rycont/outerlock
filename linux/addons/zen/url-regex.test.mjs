import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';
const js = await readFile(new URL('./background.js', import.meta.url), 'utf8');
const entry = name => ({name, kind:'network'});

async function fixture(initial) {
  let rows = initial, request, refresh;
  vm.runInNewContext(js, {
    AbortController, TextDecoder, URL, performance: {now: () => 0},
    setTimeout: () => 1, clearTimeout() {}, setInterval(f) {refresh = f;},
    fetch: async () => new Response(JSON.stringify(rows)),
    browser: {runtime: {getURL: () => 'moz-extension://fixture/'},
      webRequest: {onBeforeRequest: {addListener(f) {request = f;}}}},
  });
  await refresh();
  return {
    matches: url => request({type:'xmlhttprequest', url, tabId:1}).cancel === true,
    replace: async next => { rows = next; await refresh(); },
  };
}

test('exact HTTPS root, no subdomains, path or query; ignores fragments', async () => {
  const f = await fixture([entry(String.raw`^https://github\.com/$`)]);
  for (const url of ['https://github.com', 'https://github.com/', 'https://github.com/#x', 'https://GITHUB.com:443/']) {
    assert.equal(f.matches(url), true, url);
  }
  for (const url of ['http://github.com/', 'https://github.com/a', 'https://github.com/?q=1', 'https://www.github.com/', 'https://githubXcom/', 'https://github.com:444/']) {
    assert.equal(f.matches(url), false, url);
  }
  await f.replace([]);
  assert.equal(f.matches('https://github.com/'), false);
});

test('host and path rules, plus bounded wildcard and escaped URL punctuation', async () => {
  const f = await fixture([
    entry('block https://all.invalid/'),
    entry('block https://prefix.invalid/search'),
    entry(String.raw`^https?://regex\.invalid/.*/view\?mode=1$`),
    entry(String.raw`^http://insecure\.invalid/$`),
    entry(String.raw`^https://different\.invalid/$`),
  ]);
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
  const f = await fixture([
    entry('block https://existing.invalid', 'pluck'),
    entry(String.raw`^https://existing\.invalid/(a+)+$`),
    entry(String.raw`^https://existing\.invalid/.*a.*$`),
    entry(String.raw`^https://other\.invalid/(x|y)$`),
    entry(String.raw`^https://other\.invalid/$.`),
    entry(String.raw`https://other\.invalid/$`),
    entry(String.raw`^https://okay\.invalid/$`),
  ]);
  assert.equal(f.matches('https://existing.invalid/path'), true);
  assert.equal(f.matches('https://other.invalid/x'), false);
  assert.equal(f.matches('https://okay.invalid/'), true);
});

test('a group on an entry changes nothing, and a malformed one is refused', async () => {
  const f = await fixture([
    {name: 'block grouped.invalid', kind: 'network', groups: ['pluck']},
    {name: String.raw`^https://pattern\.invalid/$`, kind: 'network', groups: ['url-regex']},
    {name: 'x.example', kind: 'dns', groups: []},
  ]);
  assert.equal(f.matches('https://grouped.invalid/'), true);
  assert.equal(f.matches('https://pattern.invalid/'), true);
  assert.equal(f.matches('https://x.example/'), false);
  // A group that is not a name is still an invalid entity, and an invalid
  // policy blocks nothing rather than half of it.
  await f.replace([{name: 'block grouped.invalid', kind: 'network', groups: ['']}]);
  assert.equal(f.matches('https://grouped.invalid/'), false);
});
