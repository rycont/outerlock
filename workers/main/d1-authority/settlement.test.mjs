import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';
import {Miniflare} from 'miniflare';
import {costUntil,planSettlement} from './settlement.mjs';
import {mailSet} from './compat.mjs';

const interval=(end,numerator=1,denominator=1)=>({end,numerator,denominator});
test('prepaid arithmetic keeps absolute boundary rounding and conserved interval partitions',()=>{
  // A short interval crossing a charged boundary is one second, not zero.
  assert.equal(costUntil(1999,2001,1,2),1);
  for(const [numerator,denominator] of [[0,1],[1,1],[1,2],[2,1],[3,7],[1_000_000,999_999]]) {
    for(const a of [0,1,999,1000,1001,1_797_736_800_111]) {
      const b=a+1837,c=b+10701;
      assert.equal(costUntil(a,c,numerator,denominator),costUntil(a,b,numerator,denominator)+costUntil(b,c,numerator,denominator));
    }
  }
  assert.throws(()=>costUntil(2000,0,1,1),/unrepresentable cost/);
  assert.throws(()=>costUntil(0,Number.MAX_SAFE_INTEGER,1_000_000,1),/unrepresentable cost/);
});
test('pure plan produces debit, refund and no-change amounts with no revision or target inputs',()=>{
  assert.deepEqual(planSettlement(1000,null,interval(3000)),{priorCost:0,upcoming:2,delta:-2});
  assert.deepEqual(planSettlement(1000,interval(3000),interval(1000)),{priorCost:2,upcoming:0,delta:2});
  assert.deepEqual(planSettlement(1000,interval(4000,1,2),interval(3000,1,2)),{priorCost:2,upcoming:1,delta:1});
  assert.deepEqual(planSettlement(1000,interval(4000,0),interval(8000,0)),{priorCost:0,upcoming:0,delta:0});
});
test('primary D1 mail keeps original freshness, compare guard, replay and exact ledger amounts',async()=>{
 const m=new Miniflare({workers:[{config:{name:'settlement-fixture',compatibilityDate:'2026-09-07',env:{DB:{type:'d1',id:'48eaefad-1ee5-4cdf-8885-288850d91b27'}},manifest:{mainModule:'index.js',modules:{'index.js':{type:'esm',contents:'export default {fetch(){return new Response()}}'}}}}}]});
 try {
  const db=await m.getD1Database('DB','settlement-fixture'),q=(s,...p)=>db.prepare(s).bind(...p);
  const sql=(name)=>readFileSync(new URL(name,import.meta.url),'utf8');
  await db.batch(sql('./schema.sql').split(';').filter(s=>s.trim()).map(s=>q(s)));
  await db.batch([q("INSERT INTO sessions VALUES('seed','normal',1,0,0,0,1,1,0,'{}')"),q("INSERT INTO ledger VALUES(1,'fund',0,100,'deposit','fixture','{}')")]);
  await db.batch(sql('./migrations/001-access-current-shadow.sql').split('-- statement boundary').map(s=>q(s)));
  await q(sql('./migrations/002-access-operation-receipts.sql')).run();
  const t=1_797_736_800_333, cmd={id:'a'.repeat(64),rateNum:1,rateDen:2,groups:['*'],expectedRevision:1,receiveTime:t-300000,until:t+1667};
  const write=(x,now=t)=>mailSet(db,x,now,'primary',true);
  const state=()=>q('SELECT (SELECT COUNT(*) FROM sessions) AS sessions,(SELECT COUNT(*) FROM access_operations) AS receipts,(SELECT COUNT(*) FROM ledger) AS rows,(SELECT SUM(delta_seconds) FROM ledger) AS balance').first();
  const initial=await state();
  assert.equal((await write({...cmd,receiveTime:t-300001})).result,'stale');
  assert.equal((await write({...cmd,expectedRevision:2})).result,'conflict');
  assert.deepEqual(await state(),initial);
  const first=await write(cmd); assert.equal(first.result,'applied'); assert.equal(first.deltaSeconds,-1); assert.equal(first.endsAt,cmd.until);
  const a=await state(); assert.deepEqual(a,{sessions:2,receipts:1,rows:2,balance:99});
  assert.deepEqual(await write(cmd),{result:'unchanged',replayed:true,revision:first.revision,endsAt:cmd.until,deltaSeconds:0});
  assert.deepEqual(await state(),a);
  const later=t+1100, replace={...cmd,id:'b'.repeat(64),rateNum:0,rateDen:1,receiveTime:later,expectedRevision:first.revision,until:t+9000};
  const second=await write(replace,later); assert.equal(second.result,'applied');assert.equal(second.deltaSeconds,1);
  assert.deepEqual(await state(),{sessions:3,receipts:2,rows:3,balance:100});
  const payloads=(await q("SELECT source_json FROM ledger WHERE id LIKE 'access:%' ORDER BY seq").all()).results.map(x=>JSON.parse(x.source_json));
  assert.deepEqual(payloads.map(({priorCost,upcoming})=>[priorCost,upcoming]),[[0,1],[1,0]]);
 }finally{ await m.dispose(); }
});
