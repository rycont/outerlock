import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const promote = fileURLToPath(new URL('./native-promote.mjs', import.meta.url))
const build = fileURLToPath(new URL('./native-build.mjs', import.meta.url))
const sha = 'a'.repeat(40)
const buildId = 'b0000000-0000-4000-8000-00000000000a'
const oldId = 'c0000000-0000-4000-8000-00000000000a'
const newId = 'd0000000-0000-4000-8000-00000000000a'
const note = `outerlock-native:${buildId}`
const version = { id: oldId, bindings: [{ type: 'd1', name: 'DB', id: 'test-db' }], env: { bindings: [] }, exports: ['default'], compatibility_flags: ['nodejs_compat'], compatibility_date: '2026-01-01', migration_tag: 'v1', main_module: 'index.js', usage_model: 'standard' }
const candidate = { ...version, id: newId, annotations: { 'workers/tag': sha, 'workers/message': note } }

function fixture(t, scenario = {}, options = {}) {
    const parent = mkdtempSync(resolve(tmpdir(), 'ol-native-auto-fixture-'))
    const root = resolve(parent, 'worker')
    mkdirSync(root)
    t.after(() => rmSync(parent, { recursive: true, force: true }))
    const worker = options.worker ?? 'outerlock'
    const state = { current: oldId, deployment: 'fixture-active-object', uploads: 0, trafficWrites: 0, dryRuns: 0, gitReads: 0, activeReads: 0, checks: [], versions: options.versions ?? [], ...scenario }
    const file = (name, data) => writeFileSync(resolve(root, name), data)
    const script = (name, data) => { file(name, `#!${process.execPath}\n${data}`); chmodSync(resolve(root, name), 0o755) }
    mkdirSync(resolve(root, '.cloudflare/output/v1/workers/default'), { recursive: true })
    mkdirSync(resolve(root, 'node_modules/.bin'), { recursive: true })
    file('.cloudflare/native-checked-sha', options.marker ?? `${sha}\n${buildId}`)
    file('.cloudflare/output/v1/workers/default/worker.config.json', JSON.stringify({ name: worker, triggers: [{ type: 'scheduled', schedule: '* * * * *' }] }))
    file('state.json', JSON.stringify(state))
    script('git', `const fs = require('node:fs'); const s=JSON.parse(fs.readFileSync('state.json')); s.gitReads++; fs.writeFileSync('state.json', JSON.stringify(s)); process.stdout.write((s.staleAt && s.gitReads>=s.staleAt ? '${'e'.repeat(40)}' : '${sha}')+'\\trefs/heads/main\\n');`)
    file('network.mjs', `import { readFileSync } from 'node:fs'; globalThis.fetch=async (u)=>{if(!u.endsWith('/schedules')) throw Error('unexpected network'); const s=JSON.parse(readFileSync('state.json')); return new Response(JSON.stringify({result:{schedules:[{cron:s.cronDrift?'wrong':'* * * * *'}]}}));};`)
    script('npm', `const fs=require('node:fs');const s=JSON.parse(fs.readFileSync('state.json'));const a=process.argv.slice(2);s.checks.push(a.join(' '));if(a.join(' ')==='run build'&&!fs.existsSync('cloudflare.config.ts')) process.exit(4);fs.writeFileSync('state.json',JSON.stringify(s));if(s.failCheck&&a.join(' ')==='run check') process.exit(5);`)
    for (const name of ['oxlint', 'oxfmt']) script(`node_modules/.bin/${name}`, `const fs=require('node:fs');const p=require('node:path').resolve(__dirname,'../../state.json');const s=JSON.parse(fs.readFileSync(p));s.checks.push('${name}');fs.writeFileSync(p,JSON.stringify(s));`)
    script('node_modules/.bin/cf', `
const fs=require('node:fs');const s=JSON.parse(fs.readFileSync('state.json')), a=process.argv.slice(2), p=a.slice(1,4).join(' ');
const before=${JSON.stringify(version)}, next=${JSON.stringify(candidate)};
const persist=()=>fs.writeFileSync('state.json',JSON.stringify(s));const say=(x)=>{persist();console.log(JSON.stringify(x));};
if(p==='workers deployments list') {s.activeReads++; if(s.activeDriftAt===s.activeReads)s.deployment='unrelated-active-object';say({deployments:[{id:s.deployment,versions:[{version_id:s.current,percentage:s.split?95:100}]}]});}
else if(p==='workers versions list') say(s.versions);
else if(p==='workers versions create') {if(!a.includes('--prebuilt')||a[a.indexOf('--tag')+1]!=='${sha}'||a[a.indexOf('--message')+1]!=='${note}')process.exit(8);s.uploads++;if(!s.uploadRefused)s.versions.unshift(next);persist();if(s.uploadResponseLost||s.uploadRefused)process.exit(9);console.log('{}');}
else if(p==='workers versions get') {const id=a[4];if(id===before.id)say(before);else if(id===next.id)say(s.drift?{...next,bindings:[]}:next);else process.exit(10);}
else if(p==='workers deployments create') {const candidate=JSON.parse(a[a.indexOf('--versions')+1]);if(candidate.length!==1||candidate[0].version_id!==next.id||candidate[0].percentage!==100)process.exit(11);if(a.includes('--dry-run'))s.dryRuns++;else{s.trafficWrites++;if(!s.trafficRefused){s.current=next.id;s.deployment='new-active-object';}}persist();if(s.trafficResponseLost||s.trafficRefused)process.exit(12);console.log('{}');}
else process.exit(13);`)
    const env = { PATH: `${root}:${process.env.PATH}`, HOME: root, TMPDIR: root,
        WORKERS_CI: '1', WORKERS_CI_BRANCH: 'main', WORKERS_CI_COMMIT_SHA: sha, WORKERS_CI_BUILD_UUID: buildId,
        OUTERLOCK_RELEASE_MODE: options.mode ?? 'native-auto', OUTERLOCK_NATIVE_SERIAL_PLAN: 'free-one', OUTERLOCK_RELEASE_WORKER: worker,
        OUTERLOCK_DEPLOY_ACCOUNT: 'f'.repeat(32), CLOUDFLARE_API_TOKEN: 'fixture-not-a-token', ...options.env }
    return {
        root,
        run(scriptPath = promote, ...args) { return spawnSync(process.execPath, ['--import', resolve(root, 'network.mjs'), scriptPath, ...args], { cwd: root, env, encoding: 'utf8', timeout: 15000 }) },
        state() { return JSON.parse(readFileSync(resolve(root, 'state.json'), 'utf8')) },
    }
}

for (const worker of ['outerlock', 'outerlock-mail', 'outerlock-nextdns']) {
    test(`${worker}: native dry-run stages exact candidate but never changes active traffic`, (t) => {
        const f = fixture(t, {}, { worker, mode: 'native-auto-preflight' })
        const result = f.run()
        assert.equal(result.status, 0, result.stderr)
        assert.match(result.stdout, /Automatic traffic-only preflight passed/)
        const s = f.state()
        assert.equal(s.uploads, 1); assert.equal(s.dryRuns, 1); assert.equal(s.trafficWrites, 0); assert.equal(s.current, oldId)
    })
}

test('active only updates to the build-owned version; running again is idempotent', (t) => {
    const f = fixture(t)
    for (let run = 0; run < 2; run++) { const r = f.run(); assert.equal(r.status, 0, r.stderr) }
    const s = f.state(); assert.equal(s.uploads, 1); assert.equal(s.trafficWrites, 1); assert.equal(s.current, newId)
})

test('unknown upload outcome reconciles the one exact version without resend', (t) => {
    const f = fixture(t, { uploadResponseLost: true })
    const r = f.run(); assert.equal(r.status, 0, r.stderr)
    assert.equal(f.state().uploads, 1); assert.equal(f.state().trafficWrites, 1)
})

test('readbacks recover applied traffic even if response was lost', (t) => {
    const f = fixture(t, { trafficResponseLost: true })
    const r = f.run(); assert.equal(r.status, 0, r.stderr)
    assert.equal(f.state().trafficWrites, 1); assert.equal(f.state().current, newId)
})

test('unknown or refused deployment sends no second traffic write', (t) => {
    const f = fixture(t, { trafficRefused: true })
    const r = f.run(); assert.equal(r.status, 1); assert.match(r.stderr, /do not retry blindly/)
    const again = f.run(); assert.equal(again.status, 1); assert.match(again.stderr, /prior build version is inactive/)
    assert.equal(f.state().uploads, 1); assert.equal(f.state().trafficWrites, 1); assert.equal(f.state().current, oldId)
})

const stops = [
    ['stale before upload', { staleAt: 1 }, {}, 0, /private GitHub main/],
    ['stale after upload', { staleAt: 3 }, {}, 1, /private GitHub main/],
    ['cron drift', { cronDrift: true }, {}, 1, /cron schedules differ/],
    ['binding drift', { drift: true }, {}, 1, /metadata differs/],
    ['traffic split', { split: true }, {}, 0, /traffic split/],
    ['active-object drift', { activeDriftAt: 2 }, {}, 1, /active deployment changed/],
    ['same build marker ambiguous', {}, { versions: [candidate, { ...candidate, id: oldId }] }, 0, /ambiguous/],
    ['same build marker wrong SHA', {}, { versions: [{ ...candidate, annotations: { ...candidate.annotations, 'workers/tag': 'b'.repeat(40) } }] }, 0, /different build-owned/],
    ['wrong build marker', {}, { marker: `${sha}\n${oldId}` }, 0, /exact build output/],
    ['no explicit reviewed serial assumption', {}, { env: { OUTERLOCK_NATIVE_SERIAL_PLAN: '' } }, 0, /explicit native source/],
    ['inactive upload not found after request', { uploadRefused: true }, {}, 1, /do not retry blindly/],
]
for (const [name, scenario, options, uploads, error] of stops) {
    test(`${name} refuses real traffic writes`, (t) => {
        const f = fixture(t, scenario, options)
        const result = f.run()
        assert.equal(result.status, 1, result.stderr)
        assert.match(result.stderr, error)
        const s = f.state(); assert.equal(s.uploads, uploads); assert.equal(s.trafficWrites, 0); assert.equal(s.current, oldId)
    })
}

test('a lost upload with no discoverable candidate never invokes create twice in one build directory', (t) => {
    const f = fixture(t, { uploadRefused: true })
    const r = f.run(); assert.equal(r.status, 1); assert.match(r.stderr, /inactive upload not verified/)
    const again = f.run(); assert.equal(again.status, 1); assert.match(again.stderr, /sole inactive upload attempt/)
    assert.equal(f.state().uploads, 1); assert.equal(f.state().trafficWrites, 0)
})

test('automatic build performs Oxc, seals the exact check marker, and removes config', (t) => {
    const raw = Buffer.from('fixture config, no secrets')
    const f = fixture(t, {}, { marker: '', env: { OUTERLOCK_BUILD_CONFIG_B64: raw.toString('base64'), OUTERLOCK_BUILD_CONFIG_SHA256: createHash('sha256').update(raw).digest('hex') } })
    const result = f.run(build, 'build')
    assert.equal(result.status, 0, result.stderr)
    assert.deepEqual(f.state().checks.map((value) => value.split(' ').slice(0, 2).join(' ')), ['ci --ignore-scripts', 'run check', 'oxlint', 'oxfmt', 'run build'])
    assert.equal(readFileSync(resolve(f.root, '.cloudflare/native-checked-sha'), 'utf8'), `${sha}\n${buildId}`)
    assert.throws(() => readFileSync(resolve(f.root, 'cloudflare.config.ts')), { code: 'ENOENT' })
    assert.equal(f.state().trafficWrites, 0)
})

test('Oxc check failure leaves no new build proof and does not start upload', (t) => {
    const f = fixture(t, { failCheck: true }, { marker: '' })
    const result = f.run(build, 'build')
    assert.equal(result.status, 1); assert.match(result.stderr, /checks failed/)
    assert.equal(readFileSync(resolve(f.root, '.cloudflare/native-checked-sha'), 'utf8'), '')
    assert.equal(f.state().uploads, 0); assert.equal(f.state().trafficWrites, 0)
})
