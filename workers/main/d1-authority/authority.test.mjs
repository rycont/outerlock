import assert from 'node:assert/strict'; import { Miniflare } from 'miniflare'; import {readFileSync} from 'node:fs';
import {setAccess,readState} from './authority.mjs';
const mf=new Miniflare({workers:[{config:{name:'d1-fixture',compatibilityDate:'2026-09-07',env:{DB:{type:'d1',id:'9f7dfe3a-026e-4037-9767-6eea842a24cc'}},manifest:{mainModule:'index.js',modules:{'index.js':{type:'esm',contents:'export default {fetch(){return new Response(null)}}'}}}}}]});
try{
 const db=await mf.getD1Database('DB','d1-fixture'); const q=(s,...p)=>db.prepare(s).bind(...p);
 await db.batch(readFileSync(new URL('./schema.sql',import.meta.url),'utf8').split(';').filter(s=>s.trim()).map(s=>q(s)));
 const now=1770000000000;
 await db.batch([q("INSERT INTO entities VALUES('dns:a.example','dns','a','[\"study\",\"internet\"]',1,1,'{}')"),q("INSERT INTO entities VALUES('dns:b.example','dns','b','[\"internet\"]',1,1,'{}')"),q("INSERT INTO sessions VALUES('seed','normal',1,0,0,0,1,1,0,'{}')"),q("INSERT INTO ledger(id,at_ms,delta_seconds,kind,evidence,source_json) VALUES('balance',0,600,'deposit','fixture','{}')")]);
 const c={until:now+120000,expectedRevision:1,rateNum:1,rateDen:1,groups:['study','internet']};
 const pending=await Promise.all([setAccess(db,c,now),setAccess(db,c,now)]);assert.equal(pending.filter(x=>x.result==='applied').length,1);
 assert.equal((await setAccess(db,c,now+1000)).result,'unchanged');
 const state=await readState(db,now);assert.deepEqual(state.open,['dns:a.example','dns:b.example']);
 const longer=await setAccess(db,{...c,expectedRevision:state.revision,until:now+180000},now+10000);assert.equal(longer.deltaSeconds,-60);
 const change=await setAccess(db,{...c,expectedRevision:longer.revision,until:now+180000,rateNum:2},now+20000);assert.equal(change.deltaSeconds,-160);
 const close=await setAccess(db,{...c,expectedRevision:change.revision,until:now+60000,groups:[]},now+60000);assert.equal(close.deltaSeconds,240);
 const end=await setAccess(db,{...c,expectedRevision:close.revision,until:now+90000,groups:['*']},now+60000);assert.equal(end.deltaSeconds,-30);
 assert.equal((await readState(db,now+89999)).revision,end.revision);const expired=await readState(db,now+90000);assert.deepEqual(expired.open,[]);assert.equal(expired.revision,end.revision+1);
 assert.equal((await setAccess(db,{...c,expectedRevision:expired.revision,until:now+900000,groups:['*']},now+90000)).result,'insufficient');
 assert.equal((await q('SELECT SUM(delta_seconds) AS balance FROM ledger').first()).balance,470);
 console.log('Workerd D1: one debit under concurrent replay, overlapping groups, paid extension, rate split, partial refund, natural expiry without write, insufficient rollback');
}finally{await mf.dispose();}
