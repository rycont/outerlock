import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { creditFromMail } from '../../main/d1-authority/mail-credit.mjs';
import { mailSet } from '../../main/d1-authority/compat.mjs';
import { readMailAccessPrecondition, readState } from '../../main/d1-authority/authority.mjs';

const emailShim = 'data:text/javascript,' + encodeURIComponent(`export class EmailMessage {
  constructor(from, to, body) { Object.assign(this, { from, to, body }); }
}`);
registerHooks({ resolve(specifier, context, next) {
  if (specifier === 'cloudflare:email') return { url: emailShim, shortCircuit: true };
  return next(specifier, context);
}});
const { default: worker } = await import('../src/index.js');
const routes = { ALLOWED_FROM: 'approved@example.invalid', MAIL_COMMAND_TO: 'commands@example.invalid', MAIL_REPLY_FROM: 'replies@example.invalid' };

function harness({ env = routes, to = routes.MAIL_COMMAND_TO, alignment = 'example.invalid', command = { command: 'unlock', until: Date.now() + 20000, rate: 0 }, encoding = '7bit', extraHeaders = [], onOpen, onCredit, onSocial, onPrecondition, messageId = 'fixture@example.invalid' } = {}) {
  const date = new Date().toUTCString();
  const payload = JSON.stringify(command);
  const encoded = encoding === 'base64' ? Buffer.from(payload).toString('base64') : encoding === 'quoted-printable' ? payload.slice(0,45)+'=\r\n'+payload.slice(45) : payload;
  const raw = [`Authentication-Results: mx.cloudflare.net; dmarc=pass header.from=${alignment}`,
    `From: ${routes.ALLOWED_FROM}`, `Date: ${date}`, `Message-ID: <${messageId}>`, ...extraHeaders, `Content-Transfer-Encoding: ${encoding}`, '', encoded,
  ].join('\r\n');
  const calls = { lock: 0, replies: [], inbox: 0, writes: [] };
  const message = { to, headers: new Headers({ from: routes.ALLOWED_FROM, date, 'message-id': '<fixture@example.invalid>' }), raw };
  const bindings = { ...env, MAIL_LOCK: { accessPrecondition: async () => onPrecondition(), setSocialModeFromMail: async (c) => { calls.writes.push(c); return onSocial(c); }, creditFromMail: async (command) => { calls.writes.push(command); return onCredit(command).catch(e=>{calls.error=e;throw e;}); }, openFromMail: async (cmd) => { calls.lock++; calls.writes.push(cmd); return onOpen ? onOpen(cmd).catch(e=>{calls.error=e; throw e;}) : { result: 'fixture' }; } },
    EMAIL: { send: async (reply) => calls.replies.push({ from: reply.from, to: reply.to, raw: await new Response(reply.body).text() }) },
    INBOX: { put: async (key, body) => { if (key.startsWith('err/')) throw new Error(body); calls.inbox++; } } };
  return async () => { await worker.email(message, bindings, {waitUntil: () => {}}); return calls; };
}

test('uses configured command recipient and reply sender', async () => {
  const calls = await harness({ to: routes.MAIL_COMMAND_TO.toUpperCase() })();
  assert.equal(calls.lock, 1);
  assert.equal(calls.inbox, 0);
  assert.equal(calls.replies.length, 1);
  assert.equal(calls.replies[0].from, routes.MAIL_REPLY_FROM);
  assert.equal(calls.replies[0].to, routes.ALLOWED_FROM);
  assert.ok(calls.replies[0].raw.startsWith(`From: ${routes.MAIL_REPLY_FROM}\r\n`));
});

test('rejects missing or invalid configuration, wrong recipient, and unaligned sender', async () => {
  const fixtures = [{ env: { ...routes, MAIL_COMMAND_TO: undefined } },
    { env: { ...routes, MAIL_REPLY_FROM: 'not an address' } },
    { env: { ...routes, MAIL_REPLY_FROM: 'a@example.invalid\r\nBcc: b@example.invalid' } },
    { to: 'other@example.invalid' }, { alignment: 'wrong.example.invalid' }];
  for (const fixture of fixtures) assert.deepEqual(await harness(fixture)(), { lock: 0, replies: [], inbox: 0, writes: [] });
});

test('mail source carries no literal runtime mailbox address', async () => {
  const source = await readFile(new URL('../src/index.js', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /\b[\w.+-]+@[\w.-]+\.[a-z]+\b/i);
});

const schema = await readFile(new URL('../../main/d1-authority/schema.sql', import.meta.url), 'utf8');
function fixture() {
  const sqlite = new DatabaseSync(':memory:'); sqlite.exec(schema);
  sqlite.exec(`INSERT INTO sessions VALUES('seed','normal',1,0,0,0,1,1,0,'{}');
    INSERT INTO ledger(id,at_ms,delta_seconds,kind,evidence,source_json) VALUES('seed',0,3600,'deposit','test','{}');
    INSERT INTO entities VALUES('pkg:fixture.app','pkg','app','["phone"]',1,1,'{}');
    INSERT INTO entities VALUES('dns:fixture.invalid','dns','dns','["internet"]',1,1,'{}');`);
  const make = (query,args=[]) => ({bind:(...xs)=>make(query,xs),first:async()=>sqlite.prepare(query).get(...args)??null,
    all:async()=>({results:sqlite.prepare(query).all(...args)}),run:()=>/^\s*SELECT|\bRETURNING\b/i.test(query)?{results:sqlite.prepare(query).all(...args)}:{meta:{changes:sqlite.prepare(query).run(...args).changes}}});
  const db = {prepare:make,async batch(stmts){sqlite.exec('BEGIN');try{const r=stmts.map(s=>s.run());sqlite.exec('COMMIT');return r;}catch(e){sqlite.exec('ROLLBACK');throw e;}}};
  const ledger=()=>sqlite.prepare('SELECT delta_seconds FROM ledger ORDER BY seq').all().map(r=>r.delta_seconds);
  return {db, ledger};
}
function splitReply(calls) { if (calls.error) throw calls.error; return JSON.parse(Buffer.from(calls.replies[0].raw.split('\r\n\r\n').at(-1),'base64').toString('utf8')); }

test('real mail handler → D1 SQL accepts unified wildcard rate zero in supported encodings; no debit and exact expiry', async () => {
  for (const encoding of ['7bit','base64','quoted-printable']) {
    const {db,ledger} = fixture(); const until=Date.now()+20000;
    const calls = await harness({command:{command:'unlock',until,rate:0},encoding,onOpen:c=>mailSet(db,c)})();
    assert.equal(calls.writes[0].rateNum,0); assert.equal(calls.writes[0].rateDen,1);
    assert.equal(splitReply(calls).result,'applied'); assert.equal(splitReply(calls).deltaSeconds,0);
    assert.deepEqual((await readState(db,until-1)).open,['*']); assert.deepEqual((await readState(db,until)).open,[]);
    assert.equal(splitReply(calls).endsAt,until); assert.deepEqual(ledger(),[3600]);
  }
});

test('folded DKIM signed-header names do not shadow the MIME transfer encoding of a wrapped credit', async () => {
  const {db,ledger} = fixture();
  const command = { command:'credit', operationId:'fixture-wrapped-credit', seconds:123,
    reason:'A long accounting reason that requires the sender to wrap the encoded JSON body' };
  const extraHeaders = ['DKIM-Signature: v=1; a=rsa-sha256; d=example.invalid;',
    '\th=From:To:Subject:Content-Type:Content-Transfer-Encoding:Feedback-ID:Date;'];
  for (const [encoding,result] of [['quoted-printable','credited'],['base64','already_credited']]) {
    const calls = await harness({command,encoding,extraHeaders,onCredit:c=>creditFromMail(db,c)})();
    assert.equal(calls.writes.length,1);
    assert.equal(splitReply(calls).result,result);
  }
  assert.deepEqual(ledger(),[3600,123]);
});

test('omitting fields opens full at 1×; old expectedRevision honored; selected groups and fractional rates work', async () => {
  let f=fixture(); const until=Date.now()+60000;
  const a=await harness({command:{command:'unlock',until,expectedRevision:1},onOpen:c=>mailSet(f.db,c)})();
  assert.equal(splitReply(a).result,'applied'); assert.equal(a.writes[0].rateNum,1); assert.deepEqual(a.writes[0].groups,['*']); assert.ok(f.ledger()[1]<0);
  const stale=await harness({command:{command:'unlock',until:until+10000,expectedRevision:1},onOpen:c=>mailSet(f.db,c)})();
  assert.equal(splitReply(stale).result,'conflict');
  f=fixture(); const b=await harness({command:{command:'unlock',until,groups:['phone'],rate:0.5},onOpen:c=>mailSet(f.db,c)})();
  assert.equal(b.writes[0].rateNum,1); assert.equal(b.writes[0].rateDen,2); assert.equal(splitReply(b).result,'applied');
  assert.deepEqual((await readState(f.db,until-1)).open,['pkg:fixture.app']);
});

test('phone-only protection and compatibility lock of a partial session remain available', async () => {
  const f=fixture(); const until=Date.now()+60000;
  const run=command=>harness({command,onOpen:c=>mailSet(f.db,c)})();
  assert.equal(splitReply(await run({command:'unlock',until,expectedRevision:1,groups:['android-phone'],rate:0})).result,'applied');
  assert.deepEqual((await readState(f.db,until-1)).open,['pkg:fixture.app']);
  assert.equal(splitReply(await run({command:'unlock',until,groups:['android-phone'],rate:0})).result,'conflict');
  assert.equal(splitReply(await run({command:'set-access',until:0,groups:[]})).result,'applied');
  assert.deepEqual((await readState(f.db)).open,[]); assert.deepEqual(f.ledger(),[3600]);
});

test('rejects empty unlock, bad rate and malformed revisions; expired end stays no-op', async () => {
  const f=fixture(); const until=Date.now()+60000;
  for (const extra of [{groups:[]},{groups:['bad group']},{rate:null},{rate:'0'},{rate:-1},{rate:0.0000001},{expectedRevision:-1}]) {
    const bad = await harness({command:{command:'unlock',until,...extra},onOpen:c=>mailSet(f.db,c)})();
    assert.equal(bad.lock,0); assert.equal(bad.inbox,1);
  }
  const expired=await harness({command:{command:'unlock',until:Date.now()-5000,rate:0},onOpen:c=>mailSet(f.db,c)})();
  assert.equal(splitReply(expired).result,'stale');
});


test('general credit is private, duplicate-safe across distinct mail deliveries, and never changes access', async () => {
  const f=fixture(); const command={command:'credit',operationId:'fixture-course',seconds:1200,reason:'  Fixture result  '};
  const run=(c,id,extra={})=>harness({command:c,messageId:id,onCredit:x=>creditFromMail(f.db,x),...extra})();
  const results=await Promise.all([run(command,'one@example.invalid'),run(command,'two@example.invalid')]);
  const replies=results.map(splitReply); assert.deepEqual(replies.map(x=>x.result).sort(),['already_credited','credited']);
  assert.equal(replies[0].seq,replies[1].seq); assert.deepEqual(f.ledger(),[3600,1200]);
  assert.equal((await readState(f.db)).revision,1);
  assert.equal(splitReply(await run({...command,seconds:1210},'three@example.invalid')).result,'conflict');
  assert.equal(splitReply(await run({...command,reason:'Wrong purpose'},'four@example.invalid')).result,'conflict');
  assert.equal(splitReply(await run({...command,reason:'Fixture result'},'five@example.invalid')).result,'already_credited');
  for(const extra of [{to:'other@example.invalid'},{alignment:'wrong.example.invalid'},{env:{...routes,ALLOWED_FROM:'other@example.invalid'}}]) {
    const denied=await run({...command,operationId:'not-credited'},'six@example.invalid',extra);
    assert.equal(denied.writes.length,0); assert.equal(denied.replies.length,0);
  }
  for(const change of [{seconds:0},{seconds:-1},{seconds:0.5},{reason:''},{reason:'x\ny'},{operationId:'bad id'}]) {
    const rejected=await run({...command,...change},'seven@example.invalid'); assert.equal(rejected.writes.length,0);
  }
  assert.equal((await creditFromMail(f.db,{...command,receiveTime:Date.now()-301000})).result,'stale');
  assert.equal((await creditFromMail(f.db,{...command,seconds:0,receiveTime:Date.now()})).result,'invalid');
  assert.equal((await creditFromMail(null,{...command,receiveTime:Date.now()})).result,'unavailable');
  assert.deepEqual(f.ledger(),[3600,1200]); assert.equal((await readState(f.db)).revision,1);
});


test('social flag email is authenticated and does not change lock state', async () => {
  const onSocial=async ({id,enabled})=>{assert.match(id,/^[0-9a-f]{64}$/);return {result:'applied',enabled};};
  for(const enabled of [true,false]) {
    const command={command:'social-mode',enabled};
    const ok=await harness({command,onSocial})();
    assert.deepEqual(splitReply(ok),{result:'applied',enabled}); assert.equal(ok.lock,0); assert.equal(ok.inbox,0);
    for(const bad of [{alignment:'other.invalid'},{to:'other@example.invalid'}]) {
      const got=await harness({command,onSocial,...bad})(); assert.equal(got.writes.length,0); assert.equal(got.replies.length,0);
    }
  }
  for(const command of [{command:'social-mode',enabled:'true'},{command:'social-mode',enabled:true,rate:0}])assert.equal((await harness({command,onSocial})()).writes.length,0);
});


test('canonical mail state writes open, extend, and end using one payload shape and guarded sender', async()=>{
  const f=fixture(), until=Date.now()+60000;
  const body=(groups,relockAt)=>({command:'set-access',state:{rate:{numerator:1,denominator:2},groups,relockAt}});
  const run=(command,extra={})=>harness({command,onOpen:c=>mailSet(f.db,c),...extra})();
  const open=await run(body(['phone'],until)); assert.equal(splitReply(open).result,'applied');
  assert.deepEqual((await readState(f.db,until-1)).open,['pkg:fixture.app']);
  const extended=await run(body(['phone'],until+30000)); assert.equal(splitReply(extended).endsAt,until+30000);
  const close=await run(body([],0)); assert.equal(splitReply(close).result,'applied'); assert.deepEqual((await readState(f.db)).open,[]);
  assert.equal((await run(body(['phone'],until),{alignment:'other.example.invalid'})).writes.length,0);
  const invalid=await run({command:'set-access',state:{...body(['phone'],until).state,open:true}}); assert.equal(invalid.writes.length,0);
});


test('legacy lock mail becomes one replay-safe state value instead of a separate RPC', async()=>{
 const originalFetch=globalThis.fetch;
 globalThis.fetch=async()=>Response.json({locked:true});
 try{
  const f=fixture(), until=Date.now()+20_000;
  const initial=await harness({onOpen:c=>mailSet(f.db,c),command:{command:'unlock',until,rate:0}})();assert.equal(splitReply(initial).result,'applied');
  const stopped=await harness({onOpen:c=>mailSet(f.db,c),command:{command:'lock'}})();
  assert.equal(stopped.writes.length,1); assert.equal(stopped.writes[0].until,0);assert.deepEqual(stopped.writes[0].groups,[]);
  assert.match(stopped.writes[0].id,/^[0-9a-f]{64}$/);assert.equal(stopped.writes[0].explicitLock,true);
  assert.deepEqual(splitReply(stopped),{result:'locked',changed:true,state:{locked:true}});
  assert.deepEqual((await readState(f.db)).open,[]);
 }finally{globalThis.fetch=originalFetch;}
});


test('private precondition read and guarded mail write traverse the actual routes', async () => {
  const f = fixture(); const until = Date.now()+60000;
  const options = { command: { command: 'access-precondition' }, onPrecondition: () => readMailAccessPrecondition(f.db) };
  assert.equal((await harness({ ...options, to: 'other@example.invalid' })()).replies.length, 0);
  assert.equal((await harness({ ...options, alignment: 'wrong.example.invalid' })()).replies.length, 0);
  const read = await harness(options)();
  assert.equal(read.inbox, 0);
  const anchor = splitReply(read);
  assert.equal(anchor.result,'ready');
  assert.equal(typeof anchor.ifCurrent,'string');
  const command = { command: 'set-access', state: { groups:['*'], rate:{numerator:1, denominator:1}, relockAt:until }, ifCurrent: anchor.ifCurrent };
  const run = (value, encoding='7bit') => harness({command:value, encoding, onOpen:c=>mailSet(f.db,c)})();
  const first = await run(command, 'quoted-printable');
  assert.equal(first.writes[0].expectedRevision, undefined);
  assert.equal(first.writes[0].absoluteUpdate, false);
  assert.equal(splitReply(first).result, 'applied');
  assert.equal(splitReply(await run({...command, state:{...command.state, relockAt:until+10000}})).result, 'conflict');
  for (const bad of [null, '', 'x'.repeat(513)]) assert.equal((await run({...command, ifCurrent:bad})).writes.length, 0);
  assert.ok(f.ledger()[1]<0);
  assert.equal(f.ledger().length, 2);
});
