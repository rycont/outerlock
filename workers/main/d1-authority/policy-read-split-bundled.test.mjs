import {readState} from './authority.mjs';
import assert from 'node:assert/strict';import {Miniflare} from 'miniflare';import {resolve,relative} from 'node:path';import {readFileSync,readdirSync} from 'node:fs';
const bundle=resolve('.cloudflare/output/v1/workers/default/bundle');
const cfg=JSON.parse(readFileSync('.cloudflare/output/v1/workers/default/worker.config.json'));
const modules=Object.fromEntries(readdirSync(bundle,{recursive:true,withFileTypes:true}).filter(x=>x.isFile()&&x.name.endsWith('.js')).map(x=>{const p=resolve(x.parentPath,x.name);return [relative(bundle,p),{type:'esm',contents:readFileSync(p,'utf8')}];}));
const localEnv=Object.fromEntries(Object.entries(cfg.env).filter(([k,v])=>v.type!=='worker'&&k!=='SYNC_URL').map(([k,v])=>[k,v.type==='secret'?{type:'text',value:'fixture-'+k}:v]));
const caller={name:'local-caller',compatibilityDate:'2026-09-07',manifest:{mainModule:'caller.mjs',modules:{'caller.mjs':{type:'esm',contents:`export default {async fetch(r,e){if(new URL(r.url).pathname==='/fixture-pomodoro')return Response.json(await e.MAIL.pomodoroFromMail(await r.json()));if(new URL(r.url).pathname==='/fixture-unlock')return Response.json(await e.MAIL.openFromMail(await r.json()));return e.APP.fetch(r);}}`}}},env:{MAIL:{type:'worker',worker:'outerlock',exportName:'MailLockEntrypoint'},APP:{type:'worker',worker:'outerlock'}}};
const dns={name:'fixture-nextdns',compatibilityDate:'2026-12-08',exports:{FixtureDns:{type:'worker'}},manifest:{mainModule:'dns.mjs',modules:{'dns.mjs':{type:'esm',contents:`import {WorkerEntrypoint} from 'cloudflare:workers'; let count=0; export class FixtureDns extends WorkerEntrypoint { nudge(){count++;return {ok:true};} } export default {fetch(){return Response.json(count);}};`}}}};
const env={...localEnv,ACCESS_CURRENT_SHADOW_CHECK:{type:'text',value:'primary'},ACCESS_OPERATION_JOURNAL:{type:'text',value:'1'},NEXTDNS_SYNC:{type:'worker',worker:'fixture-nextdns',exportName:'FixtureDns'}};
const m=new Miniflare({workers:[{config:caller},{config:dns},{config:{name:'outerlock',compatibilityDate:cfg.compatibilityDate,compatibilityFlags:cfg.compatibilityFlags,env,exports:cfg.exports,manifest:{mainModule:'index.js',modulesRoot:bundle,modules}}}]});
try {
 const db=await m.getD1Database('AUTHORITY','outerlock'); const q=(s,...a)=>db.prepare(s).bind(...a);
 await db.batch(readFileSync(new URL('./schema.sql',import.meta.url),'utf8').split(';').filter(a=>a.trim()).map(s=>q(s)));
 await db.batch([q("INSERT INTO sessions VALUES('seed','normal',10,1,1,1,1,1,0,'{}')"), q("INSERT INTO sessions VALUES('pom','pomodoro',0,0,0,NULL,0,1,0,?)",JSON.stringify({state:{phase:'idle'},log:[]})), q("INSERT INTO sessions VALUES('legacy-preservation','system',1,0,0,NULL,0,1,0,?)",JSON.stringify({blocklist:{schema:1,revision:1}})),q("INSERT INTO entities VALUES('pkg:a.example','pkg','a','[]',1,1,?)",JSON.stringify({kind:'pkg',id:'pkg:a.example'})),q("INSERT INTO ledger(id,at_ms,delta_seconds,kind,evidence,source_json) VALUES('seed',0,60,'deposit','fixture','{}')")]);
 await db.batch(readFileSync(new URL('./migrations/001-access-current-shadow.sql',import.meta.url),'utf8').split('-- statement boundary').map(sql=>q(sql)));
 await q(readFileSync(new URL('./migrations/002-access-operation-receipts.sql',import.meta.url),'utf8')).run();
 const u='https://outerlock.rycont.workers.dev';const get=async p=>{const r=await m.dispatchFetch(u+p);if(!r.ok)throw Error(`HTTP ${r.status} ${await r.text()}`);return r.json();};
 const bank=await m.dispatchFetch(u+'/bank/summary',{headers:{Authorization:'Bearer fixture-READ_TOKEN'}});assert.equal(bank.status,403);for(const name of ['SECRET','UNIFIED_TOKEN','MCP_TOKEN']){const r=await m.dispatchFetch(u+'/bank/summary',{headers:{Authorization:'Bearer fixture-'+name}});assert.equal(r.status,403);}
 const noBank=await m.dispatchFetch(u+'/bank/summary');assert.equal(noBank.status,403);
 const badCookie=await m.dispatchFetch(u+'/bank/summary',{headers:{Cookie:'__Host-outerlock-session=fixture-invalid',Authorization:'Bearer fixture-READ_TOKEN'}});assert.equal(badCookie.status,403);
 console.log('D1 projection and owner-cookie rejection verified');
 const releaseNs=await m.getKVNamespace('LOCK','outerlock'); await releaseNs.put('releases',JSON.stringify({android:{versionCode:5,versionName:'v5',url:'/releases/android/update.apk',size:20,sha256:'a'.repeat(64),ignored:'private-fixture'},ignored:'private-fixture'}));
 const getRelease=await m.dispatchFetch(u+'/releases/manifest');assert.equal(getRelease.status,200);assert.deepEqual(Object.keys((await getRelease.json()).android),['versionCode','versionName','url','sha256','size']);
 const openSse=async()=>{const r=await m.dispatchFetch(u+'/locked/changes',{headers:{Accept:'text/event-stream'}});assert.equal(r.status,200);assert.match(r.headers.get('content-type'),/text\/event-stream/);const reader=r.body.getReader();const dec=new TextDecoder();let buf='';const events=[];const pump=(async()=>{try{while(true){const {done,value}=await reader.read();if(done)break;buf+=dec.decode(value,{stream:true});let i;while((i=buf.indexOf('\n\n'))>=0){const raw=buf.slice(0,i);buf=buf.slice(i+2);if(raw.startsWith(':'))continue;const ev={};for(const l of raw.split('\n')){const c=l.indexOf(':');ev[l.slice(0,c)]=l.slice(c+1).trimStart();}events.push(ev);}}}catch{}})();return {reader,events,pump};};
 assert.equal((await m.dispatchFetch(u+'/locked/changes')).status,400);
 const conns=[await openSse(),await openSse()];
 const forFrames=async n=>{for(let i=0;i<60&&conns.some(c=>c.events.length<n);i++)await new Promise(r=>setTimeout(r,25));for(const c of conns){assert.equal(c.events.length,n);assert.ok(c.events.every(e=>e.event==='changed'&&e.data==='{}'));}};
 await forFrames(1);
 const now=Date.now();const state=await get('/lock');assert.deepEqual(Object.keys(state),['locked','remainingMs','ts']);assert.equal(state.locked,true);const v2=await get('/locked');assert.ok(Array.isArray(v2));assert.ok(v2.some(e=>e.id==='a.example'&&e.kind==='Android'&&Object.keys(e).length===3));
 const readDns=async()=>await (await (await m.getWorker('fixture-nextdns')).fetch('https://fixture.invalid/')).json();
 const states=async()=>await q('SELECT (SELECT COUNT(*) FROM sessions) AS sessions,(SELECT COUNT(*) FROM ledger) AS ledger,(SELECT COUNT(*) FROM access_operations) AS receipts,(SELECT session_id FROM access_current) AS pointer').first();
 const fresh=Date.now(), input={id:'a'.repeat(64),receiveTime:fresh,until:fresh+3600,expectedRevision:10};
 const unlock=async x=>await m.dispatchFetch(u+'/fixture-unlock',{method:'POST',body:JSON.stringify(x)});
 const wr=await unlock(input), r=await wr.json();assert.equal(r.result,'applied');assert.equal(r.endsAt,input.until);assert.ok(r.deltaSeconds<0);
 assert.equal((await get('/lock')).locked,false); assert.deepEqual(await get('/locked'),[]); await forFrames(2);
 const afterOpen=await states(); const replay=await (await unlock(input)).json(); assert.equal(replay.replayed,true);assert.equal(replay.deltaSeconds,0);assert.equal(replay.revision,r.revision);assert.deepEqual(await states(),afterOpen);
 assert.equal(await readDns(),1);
 await new Promise(resolve=>setTimeout(resolve,Math.max(0,input.until-Date.now())+250));
 await forFrames(3); assert.equal(await readDns(),2);
 const locked=await get('/lock');assert.equal(locked.locked,true);assert.ok(!('revision' in locked));assert.equal((await readState(db,Date.now(),'primary')).revision,r.revision+1);assert.equal(locked.remainingMs,null);assert.deepEqual(await get('/locked'),v2);assert.deepEqual(await states(),afterOpen);
 await Promise.allSettled(conns.map(c=>c.reader.cancel('test complete')));
 // With primary pointer drift, public policy and the normal writer still fail closed.
 await q("UPDATE access_current SET session_id='seed' WHERE singleton=1").run();
 assert.equal((await m.dispatchFetch(u+'/locked')).status,503);
 const failed=await unlock({id:'d'.repeat(64),receiveTime:Date.now(),until:Date.now()+3000,expectedRevision:10}); assert.equal(failed.ok,false);
 const drift=await states();assert.equal(drift.ledger,afterOpen.ledger);assert.equal(drift.receipts,afterOpen.receipts);assert.equal(drift.sessions,afterOpen.sessions);
 await q('UPDATE access_current SET session_id=? WHERE singleton=1',afterOpen.pointer).run();
 assert.deepEqual(await get('/locked'),v2);
 console.log('Unchanged primary public lock projection, 2 SSE watchers, mail replay, ledger, DNS alarm nudge and fail-closed mismatch verified');
 for (const route of ['/pomodoro','/pomodoro/start','/pomodoro/report','/pomodoro/stop']) assert.equal((await m.dispatchFetch(u+route)).status,404);
 await q("DELETE FROM sessions WHERE kind='pomodoro'").run(); const second=Date.now();const newLocked=await readState(db,second,'primary');const release=await m.dispatchFetch(u+'/fixture-unlock',{method:'POST',body:JSON.stringify({id:'b'.repeat(64),receiveTime:second,until:second+2500,expectedRevision:newLocked.revision})});assert.equal((await release.json()).result,'applied');console.log('Old and absent timer records do not stop ordinary mail release; old HTTP routes 404; expiry verified');
 // Schema permits zero; legacy manifest validation treated an active row with
 // revision zero as unavailable for opening targets, even with a valid pointer.
 await q("DELETE FROM access_current WHERE singleton=1").run();
 await q("UPDATE sessions SET kind='legacy' WHERE kind='normal'").run();
 await q("UPDATE sessions SET revision=2 WHERE kind='system'").run();
 const corruptAt=Date.now();
 await q("INSERT INTO sessions VALUES('invalid-zero','normal',0,?,?,NULL,1,1,1,'{}')",corruptAt,corruptAt+10000).run();
 await q("INSERT INTO access_current VALUES(1,'invalid-zero')").run();
 assert.deepEqual(await get('/locked'),v2,'old fail-closed projection remains on invalid legacy revision');
 assert.deepEqual(Object.keys(await get('/lock')),['locked','remainingMs','ts']);

}finally{await m.dispose();}
