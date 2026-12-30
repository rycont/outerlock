import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';
import {Miniflare} from 'miniflare';
import {mailSet,readAuthoritySnapshot} from './compat.mjs';

test('mail rate data preserves exact aliases, explicit rates, and mixed target charging',async()=>{
  const runtime=new Miniflare({workers:[{config:{name:'target-policy-fixture',compatibilityDate:'2026-09-07',manifest:{mainModule:'index.mjs',modules:{'index.mjs':{type:'esm',contents:'export default {fetch(){return new Response()}}'}}},env:{AUTH:{type:'d1',id:'fixture-policy'}}}}]});
  try {
    const db=await runtime.getD1Database('AUTH');
    const prepare=(sql,...args)=>db.prepare(sql).bind(...args);
    await db.batch(readFileSync(new URL('./schema.sql',import.meta.url),'utf8').split(';').filter(text=>text.trim()).map(sql=>prepare(sql)));
    const item=(id,alias)=>prepare('INSERT INTO entities VALUES(?,\'pkg\',?, ?,0,1,?)',id,alias,JSON.stringify([alias]),JSON.stringify({kind:'pkg',id}));
    await db.batch([prepare("INSERT INTO sessions VALUES('seed','normal',1,0,0,0,1,1,0,'{}')"),prepare("INSERT INTO ledger VALUES(1,'fund',0,1000,'deposit','fixture','{}')"), item('pkg:com.android.vending','playstore'),item('pkg:com.example.market','market')]);
    const cases=[
      {groups:['playstore'],rate:undefined,charge:0,ids:['pkg:com.android.vending']},
      {groups:['pkg:com.android.vending'],rate:0,charge:0,ids:['pkg:com.android.vending']},
      {groups:['playstore'],rate:2,charge:0,ids:['pkg:com.android.vending']},
      {groups:['com.android.vending'],rate:1,charge:60,ids:['pkg:com.android.vending']},
      {groups:['market'],rate:undefined,charge:60,ids:['pkg:com.example.market']},
      {groups:['market'],rate:0,charge:0,ids:['pkg:com.example.market']},
      {groups:['playstore','market'],rate:1,charge:60,ids:['pkg:com.android.vending','pkg:com.example.market']},
    ];
    for(const [index,example] of cases.entries()){
      const now=1_798_000_000_000+120_000*index;
      const response=await mailSet(db,{receiveTime:now,until:now+60_000,absoluteUpdate:true,groups:example.groups,rateNum:example.rate},now);
      assert.equal(response.result,'applied');
      assert.equal(response.deltaSeconds,example.charge===0?0:-example.charge);
      assert.deepEqual((await readAuthoritySnapshot(db,now+1)).m.open,example.ids);
    }
  }finally{await runtime.dispose()}
});
