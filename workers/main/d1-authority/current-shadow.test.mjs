import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';
import {Miniflare} from 'miniflare';
import {readState,setAccess} from './authority.mjs';
import {applyUnlock} from './unlock.mjs';
import {compareCurrentSession,requireCurrentSessionParity} from './current-shadow.mjs';

test('additive current pointer tracks the real D1 authority, without losing legacy state',async()=>{
 const m=new Miniflare({workers:[{config:{name:'fixture',compatibilityDate:'2026-12-08',env:{DB:{type:'d1',id:'6c7120b0-50e5-417f-ba64-38b6cbde4c3e'}},manifest:{mainModule:'index.js',modules:{'index.js':{type:'esm',contents:'export default {fetch(){return new Response(null)}}'}}}}}]});
 try{
  const db=await m.getD1Database('DB','fixture'),q=(sql,...args)=>db.prepare(sql).bind(...args);
  const readFile=p=>readFileSync(new URL(p,import.meta.url),'utf8');
  await db.batch(readFile('./schema.sql').split(';').filter(s=>s.trim()).map(s=>q(s)));
  const now=1797422400000;
  const seed=(id,kind,rev)=>q('INSERT INTO sessions VALUES(?,?,?,0,0,0,1,1,0,?)',id,kind,rev,'{}');
  await db.batch([seed('old','normal',7),seed('locked','normal',10),seed('pomo','pomodoro',13),seed('legacy-preservation','system',14),q("INSERT INTO entities VALUES('pkg:fixture','pkg','fixture','[]',1,1,'{}')"),q("INSERT INTO session_targets VALUES('old','pkg:fixture')"),q("INSERT INTO ledger VALUES(10,'deposit',0,360,'deposit','fixture','{}')")]);
  await assert.rejects(requireCurrentSessionParity(db));
  const applyMigration=()=>db.batch(readFile('./migrations/001-access-current-shadow.sql').split('-- statement boundary').map(s=>q(s)));
  await applyMigration(); await applyMigration();
  assert.deepEqual(await compareCurrentSession(db),{pointer:'locked',legacy:'locked',consistent:true});
  assert.equal((await q('SELECT count(*) n FROM sessions').first()).n,4);
  assert.equal((await q('SELECT count(*) n FROM session_targets').first()).n,1);
  assert.equal((await q('SELECT max(seq) n FROM ledger').first()).n,10);
  await seed('import-late','normal',8).run(); await seed('system-new','system',15).run();
  assert.equal((await compareCurrentSession(db)).pointer,'locked');
  const open=await setAccess(db,{expectedRevision:10,until:now+60000,groups:['*'],rateNum:1,rateDen:1},now,true);
  assert.equal(open.result,'applied',JSON.stringify({open,pointer:await compareCurrentSession(db),ledger:await q("SELECT SUM(delta_seconds) AS n FROM ledger").first()})); await requireCurrentSessionParity(db);
  const first=await compareCurrentSession(db);
  await assert.rejects(db.batch([seed('fixture-rollback','normal',open.revision+3),q("INSERT INTO session_targets VALUES('fixture-rollback','missing-entity')")]));
  assert.deepEqual(await compareCurrentSession(db),first);
  const close=await setAccess(db,{expectedRevision:open.revision,until:now+20000,groups:[],rateNum:1,rateDen:1},now+20000,true);
  assert.equal(close.result,'applied'); assert.notEqual((await compareCurrentSession(db)).pointer,first.pointer);
  const emergency=await applyUnlock(db,{until:now+81000,rate:2},{social:false,now:now+21000,shadow:true});
  assert.equal(emergency.status,200); assert.equal(emergency.chargedSeconds,120);
  const emergencyPointer=await compareCurrentSession(db);
  assert.ok(emergencyPointer.consistent);
  await q("UPDATE access_current SET session_id='old' WHERE singleton=1").run();
  await assert.rejects(requireCurrentSessionParity(db),/inconsistent/);
  const stateBefore=await q('SELECT SUM(delta_seconds) AS n FROM ledger').first();
  const refused=await setAccess(db,{expectedRevision:await q("SELECT MAX(revision)+1 AS n FROM sessions WHERE kind='normal'").first('n'),until:now+150000,groups:['*'],rateNum:0,rateDen:1},now+100000,true);
  assert.equal(refused.result,'conflict');
  assert.deepEqual(await q('SELECT SUM(delta_seconds) AS n FROM ledger').first(),stateBefore);
  await applyMigration();
  await assert.rejects(requireCurrentSessionParity(db),/inconsistent/); // Re-running is never a hidden repair.
  const t=now+100001;
  const beforeMirror=await compareCurrentSession(db);
  const expire=await setAccess(db,{expectedRevision:await q("SELECT MAX(revision)+1 AS n FROM sessions WHERE kind='normal'").first('n'),until:t,groups:[],rateNum:0,rateDen:1},t,'mirror');
  assert.equal(expire.result,'unchanged');
  assert.deepEqual(await compareCurrentSession(db),beforeMirror,'no write for an already expired request');
  const mirrored=await setAccess(db,{expectedRevision:await q("SELECT MAX(revision)+1 AS n FROM sessions WHERE kind='normal'").first('n'),until:t+31000,groups:['*'],rateNum:0,rateDen:1},t,'mirror');
  assert.equal(mirrored.result,'applied');
  await requireCurrentSessionParity(db);
  assert.deepEqual(await q('SELECT SUM(delta_seconds) AS n FROM ledger').first(),stateBefore,'mirroring cannot create a fee');
  const p=await readState(db,t+1,'primary'); assert.deepEqual(p.open,['*']);
  assert.equal((await setAccess(db,{expectedRevision:p.revision,requireSessionId:p.sessionId,until:t+2,groups:[],rateNum:1,rateDen:1},t+2,'primary')).result,'applied');
  const closed=await readState(db,t+2,'primary'); assert.deepEqual(closed.open,[]);
  await seed('late-legacy-collision','normal',closed.revision+12).run();
  assert.equal(await readState(db,t+3,'primary'),null,'a divergent legacy selector cannot make primary reads return stale access');
  assert.ok(await readState(db,t+3),'rollback still reads the old authority');

  assert.equal((await q("SELECT kind FROM sessions WHERE id='pomo'").first()).kind,'pomodoro');
 } finally { await m.dispose(); }
});
