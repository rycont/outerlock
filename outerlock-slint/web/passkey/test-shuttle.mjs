import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {runInNewContext} from 'node:vm';
const html = await readFile(new URL('./index.html', import.meta.url), 'utf8');
const javascript = html.match(/<script>([\s\S]*?)<\/script>/)[1];
assert.ok(html.includes(`sha256-${createHash('sha256').update(javascript).digest('base64')}`));
assert.ok(!html.includes('<script src='));
const flow = 'abcdefghijklmnopqrstuv';
const assertion = {id: 'mock', response: {clientDataJSON: 'stub'}};
async function run(request, failed = false) {
    let redirect; let stripped; let providerCalls = 0;
    const elements = {status: {}, return: {hidden: true}};
    await runInNewContext(javascript, {
        document: {getElementById: id => elements[id]},
        location: {hash: '#request=' + Buffer.from(JSON.stringify(request)).toString('base64url'), hostname: 'outerlock.rycont.workers.dev', pathname: '/auth/passkeys/app', replace: url => { redirect = url; }},
        history: {replaceState: (_, ignored, path) => { stripped = path; }},
        PublicKeyCredential: {parseRequestOptionsFromJSON: options => options},
        navigator: {credentials: {get: async ({publicKey}) => {
            ++providerCalls;
            assert.equal(publicKey.challenge, 'mock');
            if (failed) throw Error('cancelled');
            return {toJSON: () => assertion};
        }}},
        Uint8Array, TextEncoder, TextDecoder, atob, btoa,
    });
    assert.equal(stripped, '/auth/passkeys/app');
    return {redirect, providerCalls, elements};
}
const input = {flow_id: flow, public_key: {rpId: 'outerlock.rycont.workers.dev', challenge: 'mock'}};
const accepted = await run(input);
assert.equal(accepted.providerCalls, 1);
assert.equal(accepted.elements.return.href, accepted.redirect);
assert.deepEqual(JSON.parse(Buffer.from(accepted.redirect.split('#response=')[1], 'base64url')), {flow_id: flow, assertion});
assert.equal((await run({...input, public_key: {rpId: 'elsewhere.example'}})).providerCalls, 0);
assert.equal((await run(input, true)).redirect, undefined);
console.log('Static shuttle: CSP hash, fragment cleanup, WebAuthn call, strict callback, wrong RP and cancellation passed');
