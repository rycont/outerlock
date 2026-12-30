import { spawnSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'

// Explicit pinned mode and the guarded account-serial native main-push mode.
// Neither selects a version merely because it is latest.
// The shared path is watched by main, mail, and NextDNS.
const env = process.env
const sha = env.WORKERS_CI_COMMIT_SHA
const worker = env.OUTERLOCK_RELEASE_WORKER
const mode = env.OUTERLOCK_RELEASE_MODE
const auto = ['native-auto', 'native-auto-preflight'].includes(mode)
const preflight = ['pinned-native-preflight', 'native-auto-preflight'].includes(
    mode,
)
const buildId = env.WORKERS_CI_BUILD_UUID
const candidateNote = `outerlock-native:${buildId}`
let desired = env.OUTERLOCK_RELEASE_VERSION
let baseline = env.OUTERLOCK_RELEASE_EXPECTED_ACTIVE
const account = env.OUTERLOCK_DEPLOY_ACCOUNT
const token = env.CLOUDFLARE_API_TOKEN
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/
const basicEnv = {
    PATH: env.PATH,
    HOME: env.HOME,
    TMPDIR: env.TMPDIR ?? '/tmp',
    CI: 'true',
    CF_SEND_TELEMETRY: 'false',
}
const stop = (message) => {
    const error = new Error(message)
    error.expected = true
    throw error
}
const sorted = (obj) => {
    if (Array.isArray(obj)) return obj.map(sorted)
    if (obj !== null && typeof obj === 'object')
        return Object.fromEntries(
            Object.keys(obj)
                .sort()
                .map((key) => [key, sorted(obj[key])]),
        )
    return obj
}
const same = (left, right) =>
    JSON.stringify(sorted(left)) === JSON.stringify(sorted(right))

function cfResult(args) {
    return spawnSync('./node_modules/.bin/cf', ['-q', ...args], {
        encoding: 'utf8',
        maxBuffer: 4 * 1024 * 1024,
        timeout: 90000,
        stdio: ['ignore', 'pipe', 'ignore'],
        env: {
            ...basicEnv,
            CLOUDFLARE_ACCOUNT_ID: account,
            CLOUDFLARE_API_TOKEN: token,
        },
    })
}

function cf(args, description) {
    const result = cfResult(args)
    if (result.status !== 0) stop(`Promotion stopped: ${description} failed`)
    try {
        return JSON.parse(result.stdout)
    } catch {
        stop(`Promotion stopped: ${description} result was not verifiable`)
    }
}

function checkMain() {
    const git = spawnSync(
        'git',
        ['ls-remote', '--exit-code', 'origin', 'refs/heads/main'],
        {
            encoding: 'utf8',
            timeout: 8000,
            stdio: ['ignore', 'pipe', 'ignore'],
            env: { ...basicEnv, GIT_TERMINAL_PROMPT: '0' },
        },
    )
    if (git.status !== 0 || git.stdout.trim() !== `${sha}\trefs/heads/main`)
        stop('Promotion stopped: current private GitHub main was not verified')
}

function active() {
    const current = cf(
        [
            'workers',
            'deployments',
            'list',
            '--worker',
            worker,
            '--per-page',
            '1',
        ],
        'current deployment',
    )
    const top = current.deployments?.[0]
    const versions = top?.versions
    if (!top?.id || versions?.length !== 1 || versions[0].percentage !== 100)
        stop(
            'Promotion stopped: active traffic split or current deployment unknown',
        )
    return [top.id, versions[0].version_id]
}

function findAutomaticCandidate() {
    const versions = cf(
        [
            'workers',
            'versions',
            'list',
            '--worker-id',
            worker,
            '--per-page',
            '20',
        ],
        'candidate discovery',
    )
    if (!Array.isArray(versions))
        stop('Promotion stopped: version discovery result was not verifiable')
    const matching = versions.filter(
        (item) => item.annotations?.['workers/message'] === candidateNote,
    )
    if (
        matching.length > 1 ||
        (matching.length === 1 &&
            (!uuid.test(matching[0].id ?? '') ||
                matching[0].annotations?.['workers/tag'] !== sha))
    )
        stop('Promotion stopped: ambiguous or different build-owned version')
    return matching[0]?.id
}

async function automaticCandidate(current) {
    const existing = findAutomaticCandidate()
    if (existing) {
        if (existing !== current)
            stop(
                'Promotion stopped: prior build version is inactive; do not retry blindly',
            )
        return existing
    }
    checkMain()
    try {
        writeFileSync('.cloudflare/native-auto-attempt', candidateNote, {
            flag: 'wx',
            mode: 0o600,
        })
    } catch {
        stop(
            'Promotion stopped: sole inactive upload attempt could not be reserved',
        )
    }
    // This phase is inside the provider's single-running Free build slot. The
    // caller has deliberately not granted plan/quota read to the build token.
    // Upload once even if a lost response makes acceptance uncertain.
    cfResult([
        'workers',
        'versions',
        'create',
        '--prebuilt',
        '--tag',
        sha,
        '--message',
        candidateNote,
    ])
    for (let attempt = 0; attempt < 3; attempt++) {
        const known = findAutomaticCandidate()
        if (known) return known
        await new Promise((resolve) => setTimeout(resolve, 500))
    }
    stop(
        'Promotion stopped: inactive upload not verified; do not retry blindly',
    )
}

async function cronParity(source) {
    const wanted = (source.triggers ?? [])
        .filter((item) => item.type === 'scheduled')
        .map((item) => item.schedule)
        .sort()
    const endpoint = `https://api.cloudflare.com/client/v4/accounts/${account}/workers/scripts/${worker}/schedules`
    const response = await fetch(endpoint, {
        headers: { authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(8000),
    })
    const schedules = (await response.json()).result?.schedules
    if (
        !response.ok ||
        !Array.isArray(schedules) ||
        !same(wanted, schedules.map((item) => item.cron).sort())
    )
        stop(
            'Promotion stopped: live cron schedules differ from the verified configuration',
        )
}

try {
    if (
        env.WORKERS_CI !== '1' ||
        env.WORKERS_CI_BRANCH !== 'main' ||
        ![
            'pinned-native',
            'pinned-native-preflight',
            'native-auto',
            'native-auto-preflight',
        ].includes(mode) ||
        !/^[0-9a-f]{40}$/.test(sha ?? '') ||
        (auto
            ? env.OUTERLOCK_NATIVE_SERIAL_PLAN !== 'free-one' ||
              !uuid.test(buildId ?? '') ||
              desired !== undefined ||
              baseline !== undefined
            : sha !== env.OUTERLOCK_BUILD_EXPECTED_SHA ||
              !uuid.test(desired ?? '') ||
              !uuid.test(baseline ?? '')) ||
        !/^[0-9a-f]{32}$/.test(account ?? '') ||
        !/^[a-z0-9][a-z0-9-]*$/.test(worker ?? '') ||
        !token
    )
        stop(
            'Promotion stopped: explicit native source, Worker, versions, and credentials are required',
        )
    const config = JSON.parse(
        readFileSync(
            '.cloudflare/output/v1/workers/default/worker.config.json',
            'utf8',
        ),
    )
    if (
        config.name !== worker ||
        readFileSync('.cloudflare/native-checked-sha', 'utf8') !==
            (auto ? `${sha}\n${buildId}` : sha)
    )
        stop('Promotion stopped: verified exact build output is missing')
    checkMain()
    const previous = active()
    if (auto) {
        baseline = previous[1]
        desired = await automaticCandidate(baseline)
    }
    const candidate = cf(
        ['workers', 'versions', 'get', desired, '--worker-id', worker],
        'candidate version',
    )
    if (
        candidate.id !== desired ||
        candidate.annotations?.['workers/tag'] !== sha ||
        (auto && candidate.annotations?.['workers/message'] !== candidateNote)
    )
        stop(
            'Promotion stopped: candidate version is not the exact native source',
        )
    if (previous[1] === desired) {
        if (auto && preflight)
            stop('Promotion stopped: preflight candidate was not inactive')
        if (auto) {
            await cronParity(config)
            checkMain()
            if (!same(previous, active()))
                stop(
                    'Promotion stopped: active deployment changed during verification',
                )
        }
        console.log(
            'Verified version already serves 100%; no deployment request made',
        )
    } else {
        if (previous[1] !== baseline)
            stop(
                'Promotion stopped: active deployment differs from approved baseline',
            )
        const before = cf(
            ['workers', 'versions', 'get', baseline, '--worker-id', worker],
            'rollback version',
        )
        if (before.id !== baseline)
            stop('Promotion stopped: rollback version was not verified')
        for (const key of [
            'bindings',
            'compatibility_date',
            'compatibility_flags',
            'env',
            'exports',
            'main_module',
            'migration_tag',
            'usage_model',
        ]) {
            if (!same(before[key], candidate[key]))
                stop(
                    'Promotion stopped: runtime binding or version metadata differs',
                )
        }
        await cronParity(config)
        checkMain()
        if (!same(previous, active()))
            stop(
                'Promotion stopped: active deployment changed before promotion',
            )
        checkMain()
        const versions = JSON.stringify([
            { version_id: desired, percentage: 100 },
        ])
        // Traffic mapping only; do not apply Worker configuration or triggers.
        const args = [
            'workers',
            'deployments',
            'create',
            '--worker',
            worker,
            '--strategy',
            'percentage',
            '--versions',
            versions,
        ]
        if (preflight) {
            if (
                cfResult([...args, '--dry-run']).status !== 0 ||
                !same(previous, active())
            )
                stop('Promotion stopped: traffic-only dry-run was not verified')
            console.log(
                `${auto ? 'Automatic' : 'Pinned'} traffic-only preflight passed; production unchanged`,
            )
        } else {
            // Always reconcile live state after the sole write attempt. A CLI
            // failure can arrive after Cloudflare accepted a deployment.
            cfResult(args)
            if (active()[1] !== desired)
                stop('Promotion attempt not verified; do not retry blindly')
            console.log(
                `${auto ? 'Automatic' : 'Pinned'} verified version serves 100%; triggers were not written`,
            )
        }
    }
} catch (error) {
    console.error(
        error?.expected
            ? error.message
            : 'Promotion stopped: verified preconditions unavailable',
    )
    process.exitCode = 1
}
