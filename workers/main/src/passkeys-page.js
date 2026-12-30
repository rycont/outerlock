export const ASSETLINKS_JSON = JSON.stringify([
    {
        relation: [
            'delegate_permission/common.get_login_creds',
            'delegate_permission/common.handle_all_urls',
        ],
        target: {
            namespace: 'android_app',
            package_name: 'dev.rycont.outerlock',
            sha256_cert_fingerprints: [
                '50:D3:FC:A1:1F:AE:B1:45:90:08:21:EF:77:01:F0:1F:D1:9F:66:2E:4A:40:4B:93:BD:84:24:DE:80:E9:BB:16',
            ],
        },
    },
])
export const PASSKEY_PAGE = `<!doctype html><html lang="ko"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Outerlock 패스키</title><link rel="stylesheet" href="/auth/passkeys/style.css"><main><h1>Outerlock 패스키</h1><p>패스키를 등록하면 이 기기의 지문이나 PIN으로 본인 확인을 할 수 있습니다. 기존 잠금과 인출 동작은 바뀌지 않습니다.</p><button id="login">패스키로 로그인</button> <button id="logout">로그아웃</button><details id="regbox"><summary>패스키 등록</summary><p id="reghelp">로그인한 뒤 이 기기에서 추가하거나 일회용 링크를 만들어 다른 기기에서 등록할 수 있습니다.</p><button id="register">이 기기에서 등록</button> <button id="reglink" type="button" hidden>다른 기기 등록 링크 만들기</button><p><a id="regtarget" rel="noreferrer" hidden>일회용 등록 링크</a></p></details><p id="status" role="status" aria-live="polite"></p></main><script src="/auth/passkeys/client.js" defer></script></html>`
export const PASSKEY_STYLE = `:root{color-scheme:light dark}body{font:1rem/1.55 system-ui,sans-serif;margin:0}main{max-width:32rem;margin:4rem auto;padding:0 1.25rem}button,input{font:inherit;padding:.65rem}details{margin-top:1.5rem}label{display:block;margin-top:.8rem}input{max-width:100%;box-sizing:border-box;margin:.25rem .25rem .5rem 0}`
export const PASSKEY_CLIENT = `
'use strict';
const $=id=>document.getElementById(id);
const controls=['register','login','logout'];
const path='/auth/passkeys/';
const linkToken=new URLSearchParams(location.hash.slice(1)).get('token');
if(linkToken){history.replaceState(null,'',location.pathname);$('regbox').open=true;$('reghelp').textContent='일회용 등록 링크가 확인됐습니다. 아래 버튼으로 바로 등록하세요.';}
async function api(route,data){
  const post=data!==undefined;
  const headers=post?{'Content-Type':'application/json'}:{};
  const r=await fetch(path+route,{method:post?'POST':'GET',headers,body:post?JSON.stringify(data):undefined,credentials:'same-origin',cache:'no-store'});
  if(!r.ok){if(r.status===403) throw Error('승인이 확인되지 않았습니다. 등록 링크가 만료됐다면 새 링크를 요청해 주세요.');if(r.status===409) throw Error('등록된 패스키 또는 접속 상태를 확인해 주세요.');throw Error('요청을 완료하지 못했습니다 ('+r.status+').');}
  return r.json();
}
async function refresh(){const r=await api('session');$('status').textContent=r.identity?'패스키로 로그인되어 있습니다.':'로그인되어 있지 않습니다.'; $('reglink').hidden=!r.identity;}
function perform(fn){return async()=>{controls.forEach(i=>$(i).disabled=true);try{await fn();}catch(e){$('status').textContent=e.name==='NotAllowedError'?'패스키 요청이 취소되었거나 만료됐습니다.':e.message;}finally{controls.forEach(i=>$(i).disabled=false);}};}
$('register').onclick=perform(async()=>{
  if(!window.PublicKeyCredential?.parseCreationOptionsFromJSON) throw Error('최신 Chrome, Safari 또는 Firefox에서 시도해 주세요.');
  const tokenData=linkToken?{registrationToken:linkToken}:{};
  const opts=await api('register/options',tokenData);const cred=await navigator.credentials.create({publicKey:PublicKeyCredential.parseCreationOptionsFromJSON(opts)});
  await api('register/verify',{...cred.toJSON(),...tokenData});$('status').textContent='패스키가 등록됐습니다. 패스키로 로그인해 보세요.';
});
$('reglink').onclick=perform(async()=>{
  const r=await api('registration-tokens',{});const target=$('regtarget');
  target.href=location.origin+'/auth/passkeys#token='+encodeURIComponent(r.registrationToken);
  target.hidden=false;$('status').textContent='아래 등록 링크는 10분 동안 한 번만 쓸 수 있습니다.';
});
$('login').onclick=perform(async()=>{
  if(!window.PublicKeyCredential?.parseRequestOptionsFromJSON) throw Error('최신 Chrome, Safari 또는 Firefox에서 시도해 주세요.');
  const opts=await api('login/options',{});const cred=await navigator.credentials.get({publicKey:PublicKeyCredential.parseRequestOptionsFromJSON(opts)});
  await api('login/verify',cred.toJSON());await refresh();
});
$('logout').onclick=perform(async()=>{await api('logout',{});$('regtarget').removeAttribute('href');$('regtarget').hidden=true;await refresh();});
refresh().catch(()=>{$('status').textContent='로그인 상태를 확인하지 못했습니다.';});
`
