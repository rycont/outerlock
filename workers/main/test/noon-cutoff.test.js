import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { accessValue, writeAccessState, setAccess, readPolicy, readState } from '../d1-authority/authority.mjs';
import { requireCurrentSessionParity } from '../d1-authority/current-shadow.mjs';
import { mailSet, publishableDeadline } from '../d1-authority/compat.mjs';

const noon = Date.parse('2026-12-14T03:00:00Z');
const cutoff = Date.parse('2026-12-14T03:20:00Z');
const noonCron = '0 3 * * *';
const index = readFileSync(new URL('../src/index.js', import.meta.url), 'utf8');
const relay = readFileSync(new URL('../src/relay.js', import.meta.url), 'utf8');
function body(source, first, next) {
  const start = source.indexOf(first);
  // The default export's closing brace may have a semicolon or no semicolon.
  const end = next ? source.indexOf(next, start) : source.search(/\n};?\s*$/);
  assert.ok(start >= 0 && end > start);
  return source.slice(start, end).trim().replace(/,$/, '');
}
const scheduledImpl = body(index, 'async scheduled(', null);
const boundaryImpl = body(relay, '#isD1SessionWriter() {', 'removeLockedHintWriter(writer) {');
const commitImpl = body(relay, 'async commitManifestSerialized(', 'async readManifestHint(');
const completeImpl = body(relay, 'export async function completeManifestWrite(', 'async function writeManifestUnderBoundary(').replace(/^export /, '');
function sqlFixture() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(readFileSync(new URL('../d1-authority/schema.sql', import.meta.url), 'utf8'));
  sqlite.exec(`INSERT INTO sessions VALUES('seed','normal',1,0,0,0,1,1,0,'{}');
    INSERT INTO ledger (id,at_ms,delta_seconds,kind,evidence,source_json) VALUES ('seed',0,3600,'deposit','fixture','{}');`);
  const make = (query, args=[]) => ({ bind: (...params) => make(query, params),
    first: async () => sqlite.prepare(query).get(...args) ?? null,
    all: async () => ({ results: sqlite.prepare(query).all(...args) }),
    run: () => /^\s*SELECT\b/i.test(query) ? { results: sqlite.prepare(query).all(...args) } : ({ meta: { changes: sqlite.prepare(query).run(...args).changes } }) });
  return { sqlite, db: { prepare: make, async batch(statements) {
    sqlite.exec('BEGIN');
    try { const result = statements.map(s => s.run()); sqlite.exec('COMMIT'); return result; }
    catch (e) { sqlite.exec('ROLLBACK'); throw e; }
  } } };
}
function fixture({ now=noon, writerNow=now, authority=true, failPublish=false }={}) {
  const {db, sqlite} = sqlFixture();
  const actions = { requests: [], decay: [], publications: [], nudges: 0, errors: [] };
  // Execute the actual handler/writer methods, replacing only runtime bindings and time.
  const build = (params, impl, ...args) => new Function(...params, `return (${impl});`)(...args);
  class Clock extends Date { static now() { return now; } }
  const Writer = build(['Date','readPolicy','accessValue','writeAccessState','syncProjection','manifestInventory','nextdnsDomains','blockedDomains','lockAuthorityId','requireCurrentSessionParity','sessionMode','strictShadow'], `class {${boundaryImpl} ${commitImpl}}`,
    {now:()=>writerNow}, (d,t=writerNow)=>readPolicy(d,t), accessValue, writeAccessState, d => readState(d, writerNow), () => ({list:[],ids:[]}), () => [], () => [], () => 'phone', requireCurrentSessionParity, () => false, () => false);
  const writer=new Writer(); writer.ctx={id:'phone'}; writer.env={AUTHORITY:db}; writer.manifestWriterTask=fn=>fn();
  writer.publishD1=async()=>{ if(failPublish) throw new Error('fixture'); actions.publications.push(await publishableDeadline(db, writerNow)); };
  const complete = build([], completeImpl);
  const scheduled = build(['Date','completeManifestWrite','lockAuthority','triggerNextdnsSync','console'], `{${scheduledImpl}}`,
    Clock, async (env,relay,m,opts)=>{ actions.requests.push(m); return complete(env,relay,m,opts); },
    () => writer, () => actions.nudges++, {error: (...args)=>actions.errors.push(args)});
  const env={AUTHORITY:authority?db:undefined,RELAY:{idFromName:x=>x,get:()=>({decay:async x=>actions.decay.push(x)})}};
  const run=(cron=noonCron,time=noon)=>scheduled.scheduled({cron, scheduledTime:time},env,{});
  const rows=()=>sqlite.prepare('SELECT * FROM ledger ORDER BY seq').all();
  const sessions=()=>sqlite.prepare('SELECT * FROM sessions ORDER BY revision').all();
  return {db,actions,run,rows,sessions};
}

test('on-time and delayed cron expire at the same absolute KST cutoff with no ledger movement', async () => {
  for (const now of [noon, noon+7*60_000, cutoff-1]) {
    const f=fixture({now}); const before=f.rows(); await f.run();
    assert.equal(f.actions.requests[0].expiresAt,cutoff); assert.equal(f.actions.requests[0].enteredAt,now);
    assert.deepEqual((await readState(f.db, cutoff-1)).open,['*']);
    assert.deepEqual((await readState(f.db, cutoff)).open,[]);
    assert.deepEqual(f.rows(),before); assert.deepEqual(f.actions.publications,[cutoff]); assert.equal(f.actions.nudges,1);
    assert.equal(f.sessions().at(-1).rate_num,0);
  }
});
test('unknown cron and missing D1 never call the writer', async () => {
  for (const [opts,cron] of [[{},'1 3 * * *'],[{authority:false},noonCron]]) {
    const f=fixture(opts); await f.run(cron,noon);
    assert.equal(f.actions.requests.length,0); assert.equal(f.sessions().length,1);
  }
});
test('already-expired cutoff is a writer no-op, including 15:00', async () => {
  for (const now of [cutoff,cutoff+1,noon+3*3600_000]) {
    const f=fixture({now}); const sessions=f.sessions(), ledger=f.rows(); await f.run(noonCron,noon+38_000);
    assert.equal(f.actions.requests[0].expiresAt,cutoff);
    assert.deepEqual(f.sessions(),sessions); assert.deepEqual(f.rows(),ledger);
    assert.equal(f.actions.publications.length,0); assert.equal(f.actions.nudges,0);
  }
});
test('real delivery with seconds-skewed cron payload opens only until 12:20', async () => {
  const now=noon+38_810;
  for (const payload of [noon+38_000, noon-36_000, NaN]) {
    const f=fixture({now}); const before=f.rows(); await f.run(noonCron,payload);
    assert.equal(f.actions.requests[0].enteredAt,now);
    assert.equal(f.actions.requests[0].expiresAt,cutoff);
    assert.deepEqual((await readState(f.db, now)).open,['*']);
    assert.deepEqual((await readState(f.db, cutoff)).open,[]);
    assert.deepEqual(f.rows(),before);
  }
});
test('expired while waiting for serialized writer cannot open or publish', async () => {
  const f=fixture({now:cutoff-1,writerNow:cutoff}); await f.run();
  assert.equal(f.actions.requests.length,1); assert.equal(f.sessions().length,1);
  assert.equal(f.actions.publications.length,0); assert.equal(f.actions.nudges,0);
});
test('active paid withdrawal keeps exact session and ledger; cron retries do not replace a noon session', async () => {
  const now=noon+60_000;
  const paid=fixture({now}); assert.equal((await setAccess(paid.db,{expectedRevision:1,until:cutoff+60_000,groups:['*'],rateNum:1,rateDen:1},noon-1000)).result,'applied');
  const old=paid.sessions(), ledger=paid.rows(); await paid.run(); assert.deepEqual(paid.sessions(),old); assert.deepEqual(paid.rows(),ledger);
  assert.equal(paid.actions.publications.length,0); assert.equal(paid.actions.nudges,0);
  const free=fixture({now}); await free.run(); const once=free.sessions(); await free.run();
  assert.deepEqual(free.sessions(),once); assert.equal(free.actions.publications.length,1); assert.equal(free.actions.nudges,1);
});
test('midnight decay scheduler remains separate and unchanged', async () => {
  const f=fixture(); await f.run('0 15 * * *',Date.parse('2026-12-14T15:00:00Z'));
  assert.deepEqual(f.actions.decay,['2026-12-15']); assert.equal(f.actions.requests.length,0);
});

test('unified mail withdrawal and noon cron share authoritative revision and window', async () => {
  const now = noon + 60_000;
  const paid = fixture({now});
  const until = cutoff + 300_000;
  const opened = await mailSet(paid.db, {receiveTime: now, until, expectedRevision: 1, groups: ['*'], rateNum: 1, rateDen: 1}, now);
  assert.equal(opened.result, 'applied');
  const paidRows = paid.rows();
  await paid.run();
  assert.deepEqual(paid.rows(), paidRows);
  assert.deepEqual((await readState(paid.db, cutoff)).open, ['*']);
  assert.deepEqual((await readState(paid.db, until)).open, []);
  const free = fixture({now});
  await free.run();
  const stale = await mailSet(free.db, {receiveTime: now, until, expectedRevision: 1, groups: ['*'], rateNum: 1, rateDen: 1}, now);
  assert.equal(stale.result, 'conflict');
  assert.deepEqual((await readState(free.db, cutoff - 1)).open, ['*']);
  assert.deepEqual((await readState(free.db, cutoff)).open, []);
  assert.equal(free.rows().length, 1);
});
