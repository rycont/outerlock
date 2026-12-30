import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync,readdirSync} from 'node:fs';
import {relative,resolve} from 'node:path';
import {Miniflare} from 'miniflare';
import {compareCurrentSession} from './current-shadow.mjs';

// Test the bundled production Relay and D1 writer. Only auth/legacy grant inputs
// and extra local-only probe paths are fixtures, not the writer or any D1 method.
const origin='https://outerlock.rycont.workers.dev';
const fixture=`
 import worker, {Relay} from './index.js';
 export class FixtureRelay extends Relay {
   // Authorization is a passkey session in the Relay's storage; the fixture
   // stands in for that check so the writer paths can be exercised without a
   // real WebAuthn assertion.
   async hasSession(authorization) { return authorization==='Bearer fixture-owner'; }
 }
 export default {async fetch(req,env,ctx){
   const path=new URL(req.url).pathname;
   if(!path.startsWith('/local-fixture/')) return worker.fetch(req,env,ctx);
   const [, ,target,op]=path.split('/');
   const stub=env.RELAY.get(env.RELAY.idFromName(target));
   const b=await req.json();
   try {
     const method={mail:'openFromMail',noon:'commitManifestSerialized',socialFlag:'setSocialModeFromMail',unlock:'applyOwnerUnlock'}[op];
     if(!method)return new Response(null,{status:404});
     return Response.json(await stub[method](b));
   }catch(e){return Response.json({error:e.message},{status:409});}
 }};`;

test('production bundle confines all normal session entrypoints to the same phone Relay',async()=>{
 const bundle=resolve('.cloudflare/output/v1/workers/default/bundle');
 const modules=Object.fromEntries(readdirSync(bundle,{recursive:true,withFileTypes:true}).filter(f=>f.isFile()&&f.name.endsWith('.js')).map(f=>{const p=resolve(f.parentPath,f.name); return [relative(bundle,p),{type:'esm',contents:readFileSync(p,'utf8')}];}));
 modules['fixture.mjs']={type:'esm',contents:fixture};
 const text=value=>({type:'text',value});
 const m=new Miniflare({workers:[{config:{name:'outerlock',compatibilityDate:'2026-12-08',compatibilityFlags:['nodejs_compat'],
   env:{AUTHORITY:{type:'d1',id:'fe9c7b59-6709-4c0b-bc83-a659ab53b7cc'},RELAY:{type:'durable-object',worker:'outerlock',exportName:'FixtureRelay'},
   PASSKEYS_ENABLED:text('1'),PASSKEY_ORIGIN:text(origin),ACCESS_CURRENT_SHADOW_CHECK:text('1'),ACCESS_OPERATION_JOURNAL:text('1')},
   exports:{FixtureRelay:{type:'durable-object',storage:'sqlite'}},manifest:{mainModule:'fixture.mjs',modulesRoot:bundle,modules}}}]});
 try {
  const db=await m.getD1Database('AUTHORITY','outerlock'), q=(s,...p)=>db.prepare(s).bind(...p);
  const file=p=>readFileSync(new URL(p,import.meta.url),'utf8');
  await db.batch(file('./schema.sql').split(';').filter(s=>s.trim()).map(s=>q(s)));
  const legacy={blocklist:{schema:1,revision:1,retentionDays:0}};
  const entry={kind:'pkg',id:'pkg:fixture.android',name:'fixture',groups:['android-phone']};
  await db.batch([q("INSERT INTO sessions VALUES('seed','normal',10,1,1,1,1,1,0,'{}')"),q("INSERT INTO sessions VALUES('legacy-preservation','system',1,0,0,NULL,0,1,0,?)",JSON.stringify(legacy)),q("INSERT INTO entities VALUES('pkg:fixture.android','pkg','fixture','[\"android-phone\"]',1,1,?)",JSON.stringify(entry)),q("INSERT INTO ledger VALUES(1,'fund',0,600,'deposit','fixture','{}')")]);
  const request=(path,body)=>m.dispatchFetch(origin+path, {method:body?'POST':'GET',headers:{'content-type':'application/json',authorization:'Bearer fixture-owner'},body:body&&JSON.stringify(body)});
  const op=(target,method,b)=>request(`/local-fixture/${target}/${method}`,b);
  const openTargets=(bearer,method='GET')=>m.dispatchFetch(origin+'/api/open-targets',{method,headers:bearer?{authorization:'Bearer '+bearer}:{}});
  const ownerTargets=async()=>{
   const r=await openTargets('fixture-owner');
   assert.equal(r.status,200,await r.clone().text());
   assert.equal(r.headers.get('cache-control'),'no-store');
   return r.json();
  };
  assert.equal((await openTargets()).status,401);
  assert.equal((await openTargets('fixture-stranger')).status,401);
  assert.equal((await openTargets('fixture-owner','POST')).status,405);
  const now=Date.now(), mail={id:'1'.repeat(64),absoluteUpdate:true,receiveTime:now,until:now+120000,groups:['android-phone'],rateNum:1,rateDen:1};
  const noon={open:['*'],reason:'noon-release',sessionId:null,expiresAt:now+120000};
  const socialFlag={enabled:true,receiveTime:now,id:'a'.repeat(64)};
  const unlockBody=(rate,ms=60000)=>({until:Date.now()+ms,rate});
  for (const [method,b] of Object.entries({mail,noon,socialFlag,unlock:unlockBody(2)})) {
   const r=await op('different-instance',method,b);
   assert.equal(r.status,409,method);
   assert.match((await r.json()).error,/phone Relay/);
  }
  assert.equal((await q('SELECT count(*) AS n FROM ledger').first()).n,1);
  assert.equal((await op('phone','mail',mail)).status,409,'no schema means no write while parity check enabled');
  await db.batch(file('./migrations/001-access-current-shadow.sql').split('-- statement boundary').map(s=>q(s)));
  await q(file('./migrations/002-access-operation-receipts.sql')).run();
  const [withdraw,open]=await Promise.all([op('phone','mail',mail),request('/api/unlock',unlockBody(2))]);
  const result=await withdraw.json();
  assert.equal(Number(result.result==='applied')+Number(open.status===200),1,'overlapping commands serialize to one opening');
  if(result.result==='applied'){const repeat=await op('phone','mail',mail);assert.equal((await repeat.json()).replayed,true);}
  if (open.status===200) assert.equal((await (await op('phone','mail',{...mail,id:'9'.repeat(64),explicitLock:true,until:Date.now(),receiveTime:Date.now(),groups:[]})).json()).result,'applied');
  else assert.equal((await (await op('phone','mail',{...mail,id:'2'.repeat(64),explicitLock:true,until:now,groups:[]})).json()).result,'applied');
  assert.ok((await compareCurrentSession(db)).consistent);
  assert.equal((await (await op('phone','socialFlag',socialFlag)).json()).enabled,true);
  assert.equal((await (await op('phone','unlock',{until:Date.now()+60000,rate:1})).json()).status,200);
  assert.equal((await request('/api/social-mode/off',{})).status,200);
  const z=await op('phone','noon',noon);
  assert.equal(z.status,200,await z.clone().text());
  assert.equal((await (await request('/lock')).json()).locked,false);
  const receipts=await q("SELECT COUNT(*) AS n FROM access_operations WHERE origin='noon'").first();
  assert.equal(receipts.n,1);
  const paidLock=await op('phone','mail',{...mail,id:'3'.repeat(64),explicitLock:true,until:now,groups:[]});
  assert.equal((await paidLock.json()).result,'applied');
  const replay=await op('phone','noon',noon);
  assert.equal(replay.status,200); assert.equal((await replay.json()).unchanged,true);
  assert.equal((await (await request('/lock')).json()).locked,true);

  // One unlock: the server sets the price from social mode.
  const flag=()=>request('/api/social-mode');
  const terms=async()=>(await request('/api/unlock')).json();
  const balance=async()=>(await q('SELECT SUM(delta_seconds) AS n FROM ledger').first()).n;
  const lockByMail=()=>op('phone','mail',{...mail,id:crypto.randomUUID().replace(/-/g,'').padEnd(64,'0'),explicitLock:true,receiveTime:Date.now(),until:Date.now(),groups:[]});
  assert.equal((await request('/api/social-mode',{enabled:true})).status,405,'app must never activate');
  for (const gone of ['/access','/access/state','/access/emergency/applied','/access/capabilities','/api/social-mode/access','/api/social-mode/status','/api/social-mode/home','/api/social-mode/home-config','/api/device/policy','/api/device/push-token','/auth/clients/start'])
    assert.equal((await request(gone,{})).status,404,gone);
  await new Promise(r=>setTimeout(r,8));
  assert.equal((await (await op('phone','socialFlag',{enabled:true,receiveTime:Date.now(),id:'b'.repeat(64)})).json()).enabled,true);
  assert.deepEqual(await terms(),{social:true,rate:1});
  const cheap=await request('/api/unlock',unlockBody(1));
  assert.equal(cheap.status,200,await cheap.clone().text());
  assert.equal((await request('/api/unlock',unlockBody(1))).status,409,'no second opening');
  assert.equal((await request('/api/social-mode/off',{})).status,200);
  assert.equal((await (await flag()).json()).enabled,false);
  assert.equal((await (await request('/lock')).json()).locked,true,'social off closes the social opening');
  assert.deepEqual(await terms(),{social:false,rate:2});
  const stale=await request('/api/unlock',unlockBody(1));
  assert.equal(stale.status,409);
  assert.deepEqual(await stale.json(),{error:'rate_changed',rate:2});
  const before=await balance();
  const urgent=await request('/api/unlock',unlockBody(2,900000));
  assert.equal(urgent.status,200,await urgent.clone().text());
  const charged=(await urgent.json()).chargedSeconds;
  assert.ok(charged>=1799&&charged<=1801);
  assert.equal(await balance(),before-charged);
  assert.ok(await balance()<0,'emergency may overdraw');
  assert.ok((await ownerTargets()).fullOpenUntil>Date.now(),'open at once, no confirmation');
  assert.equal((await request('/api/social-mode/off',{})).status,200);
  assert.equal((await (await request('/lock')).json()).locked,false,'social off leaves an emergency opening');
  assert.equal((await (await lockByMail()).json()).result,'applied');
  assert.ok(before-await balance()<=2,'early lock returns the unused prepayment');
  assert.ok((await compareCurrentSession(db)).consistent);
  await q("INSERT INTO ledger(id,at_ms,delta_seconds,kind,evidence,source_json) VALUES('topup',0,5000,'deposit','fixture','{}')").run();

  {
  const ownerLock=(method,tag,auth='fixture-owner',body)=>m.dispatchFetch(origin+'/api/lock',{
   method,headers:{...(auth?{authorization:'Bearer '+auth}:{}),...(tag?{'if-match':tag}:{})},body,
  });
  const tag=async()=>{
   const response=await ownerLock('GET');
   assert.equal(response.status,204);
   assert.equal(response.headers.get('cache-control'),'no-store');
   assert.equal(await response.text(),'');
   return response.headers.get('etag');
  };
  const closeNow=async(etag)=>{
   const r=await ownerLock('POST',etag);
   assert.equal(r.status,200,await r.clone().text());
   return r.json();
  };
  assert.equal((await ownerLock('GET',null,null)).status,401);
  assert.equal((await ownerLock('GET',null,'fixture-stranger')).status,401);
  assert.equal((await ownerLock('POST')).status,428);
  assert.equal((await ownerLock('POST','*')).status,400);
  const beforePartial=await tag();
  assert.equal((await ownerLock('POST',beforePartial,'fixture-owner','{}')).status,400);
  assert.deepEqual(await closeNow(beforePartial),{locked:true,changed:false});
  const partialTime=Date.now();
  const partial=await op('phone','mail',{...mail,id:'e'.repeat(64),receiveTime:partialTime,until:partialTime+12000,groups:['android-phone']});
  assert.equal((await partial.json()).result,'applied');
  assert.equal((await (await request('/lock')).json()).locked,true);
  assert.equal((await ownerLock('POST',beforePartial)).status,412);
  assert.equal((await (await request('/locked')).json()).some(e=>e.id==='fixture.android'),false);
  const partialTag=await tag();
  assert.deepEqual(await closeNow(partialTag),{locked:true,changed:true});
  assert.equal((await (await request('/locked')).json()).some(e=>e.id==='fixture.android'),true);
  const renewTime=Date.now();
  const noonAgain=await op('phone','noon',{...noon,expiresAt:renewTime+17000});
  assert.equal(noonAgain.status,200);
  assert.equal((await ownerLock('POST',partialTag)).status,412,'stale replay cannot close newer session');
  assert.equal((await (await request('/lock')).json()).locked,false);
  assert.deepEqual(await closeNow(await tag()),{locked:true,changed:true});
  assert.equal((await request('/api/unlock',unlockBody(2))).status,200);
  assert.deepEqual(await closeNow(await tag()),{locked:true,changed:true});
  assert.equal((await (await request('/lock')).json()).locked,true);
  }
  {
  const partialNow=Date.now(), partialEnd=partialNow+36000;
  const partial=await op('phone','mail',{...mail,id:'e'.repeat(63)+'1',receiveTime:partialNow,until:partialEnd,groups:['android-phone']});
  assert.equal((await partial.json()).result,'applied');
  assert.equal((await (await request('/lock')).json()).locked,true,'partial open leaves legacy global flag locked');
  const active=await ownerTargets();
  assert.equal(active.fullOpenUntil,null);
  assert.ok(active.asOf>=partialNow);
  assert.deepEqual(active.targets,[{id:'fixture.android',kind:'Android',groups:['android-phone'],expiresAt:partialEnd}]);
  }

  assert.ok((await compareCurrentSession(db)).consistent);
 } finally {await m.dispose();}
});
