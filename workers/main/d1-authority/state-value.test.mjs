import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';
import {Miniflare} from 'miniflare';
import {accessValue,readState,writeAccessState} from './authority.mjs';

test('one rate/groups/relockAt contract supports start, extension, partial replacement, and early end', async()=>{
 const m=new Miniflare({workers:[{config:{name:'value-fixture',compatibilityDate:'2026-09-07',env:{DB:{type:'d1',id:'54ac0c16-aed2-4c41-82e2-ccf23670813a'}},manifest:{mainModule:'index.js',modules:{'index.js':{type:'esm',contents:'export default {fetch(){return new Response()}}'}}}}}]});
 try{
  const db=await m.getD1Database('DB','value-fixture'),q=(s,...p)=>db.prepare(s).bind(...p);
  await db.batch(readFileSync(new URL('./schema.sql',import.meta.url),'utf8').split(';').filter(s=>s.trim()).map(s=>q(s)));
  const t=1770000000000;
  await db.batch([q("INSERT INTO sessions VALUES('seed','normal',1,0,0,0,1,1,0,'{}')"),q("INSERT INTO ledger VALUES(1,'fund',0,1200,'deposit','fixture','{}')"),q("INSERT INTO entities VALUES('pkg:one','pkg','One','[\"one\"]',1,1,'{}')")]);
  const write=async(value,now)=>{
   const before=await readState(db,now);
   const r=await writeAccessState(db,value,{requireSessionId:before.sessionId??undefined},now);
   assert.equal(r.result,'applied'); return r;
  };
  assert.equal((await write(accessValue(1,1,['*'],t+60_000),t)).deltaSeconds,-60);
  assert.equal((await write(accessValue(1,1,['*'],t+100_000),t+10_000)).deltaSeconds,-40);
  assert.equal((await write(accessValue(1,2,['one'],t+60_000),t+20_000)).deltaSeconds,60);
  assert.deepEqual((await readState(db,t+20_000)).open,['pkg:one']);
  assert.equal((await write(accessValue(1,2,[],t+30_000),t+30_000)).deltaSeconds,15);
  assert.deepEqual((await readState(db,t+30_000)).open,[]);
  assert.equal((await q('SELECT SUM(delta_seconds) AS n FROM ledger').first()).n,1175);
  await q(readFileSync(new URL('./migrations/002-access-operation-receipts.sql',import.meta.url),'utf8')).run();
  const operation={origin:'noon',id:'noon:test-date'}, start=t+40_000, until=t+90_000, v=accessValue(0,1,['*'],until);
  const initial=await readState(db,start);
  const competing=await Promise.all([0,1].map(()=>writeAccessState(db,v,{expectedRevision:initial.revision,operation},start)));
  assert.deepEqual(competing.map(r=>r.result).sort(),['applied','unchanged']);
  await write(accessValue(1,1,[],start+1000),start+1000);
  const before=await readState(db,start+2000);
  assert.equal((await writeAccessState(db,v,{expectedRevision:before.revision,operation},start+2000)).replayed,true);
  assert.equal((await writeAccessState(db,accessValue(0,1,['*'],until+1),{expectedRevision:before.revision,operation},start+2000)).result,'conflict');
  assert.deepEqual(await readState(db,start+2000),before);
  assert.deepEqual(await q('SELECT COUNT(*) AS n FROM access_operations').first(),{n:1});
 }finally{await m.dispose();}
});
