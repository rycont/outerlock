import assert from 'node:assert/strict';
import test from 'node:test';
import {setNextDNSBlocked} from '../src/nextdns.js';

test('listed forced-inactive domains and stale managed entries are reconciled; unrelated entries stay active',async()=>{
  const profile=new Map([['github.com',true],['github.dev',true],['stale.example',true],['unmanaged.example',true]]);
  const changes=[];
  const keys=[];
  const original=globalThis.fetch;
  globalThis.fetch=async(url,options={})=>{
    assert.equal(new URL(url).origin,'https://fixture.invalid');
    if(!options.method)return Response.json({data:[...profile].map(([id,active])=>({id,active}))});
    if(options.method==='POST'){
      const {id,active}=JSON.parse(options.body);profile.set(id,active);return new Response(null,{status:204});
    }
    if(options.method==='PATCH'){
      const id=decodeURIComponent(new URL(url).pathname.split('/').at(-1));
      const {active}=JSON.parse(options.body);profile.set(id,active);changes.push([id,active]);return new Response(null,{status:204});
    }
    throw new Error('unexpected method');
  };
  try{
    const env={NEXTDNS_API_BASE:'https://fixture.invalid',NEXTDNS_API_KEY:'fixture',LOCK:{async get(){return ['stale.example']},async put(key,value){keys.push([key,JSON.parse(value)])}}};
    await setNextDNSBlocked(env,['managed.example'],['managed.example']);
    assert.deepEqual(changes,[['github.com',false],['github.dev',false],['stale.example',false],['managed.example',true]]);
    assert.equal(profile.get('unmanaged.example'),true);
    assert.deepEqual(keys,[['targets_nextdns',['managed.example']]]);
  }finally{globalThis.fetch=original}
});
