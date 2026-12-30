import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'

const phase = process.argv[2]
const env = process.env
const sha = env.WORKERS_CI_COMMIT_SHA
const buildId = env.WORKERS_CI_BUILD_UUID
const auto = ['native-auto', 'native-auto-preflight'].includes(
    env.OUTERLOCK_RELEASE_MODE,
)
const marker = '.cloudflare/native-checked-sha'
const configPath = 'cloudflare.config.ts'
const commonEnv = {
    PATH: env.PATH,
    HOME: env.HOME,
    TMPDIR: env.TMPDIR ?? '/tmp',
    CI: 'true',
    CF_SEND_TELEMETRY: 'false',
}

function verifySource() {
    if (
        env.WORKERS_CI !== '1' ||
        env.WORKERS_CI_BRANCH !== 'main' ||
        !/^[0-9a-f]{40}$/.test(sha ?? '') ||
        (!auto && sha !== env.OUTERLOCK_BUILD_EXPECTED_SHA)
    )
        throw new Error('Expected a verified Cloudflare build of GitHub main')
    if (auto) {
        if (
            phase !== 'build' ||
            env.OUTERLOCK_NATIVE_SERIAL_PLAN !== 'free-one' ||
            !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(buildId ?? '')
        )
            throw new Error('Outerlock automatic native build mode is unset')
        const git = spawnSync(
            'git',
            ['ls-remote', '--exit-code', 'origin', 'refs/heads/main'],
            {
                encoding: 'utf8',
                timeout: 8000,
                stdio: ['ignore', 'pipe', 'ignore'],
                env: { ...commonEnv, GIT_TERMINAL_PROMPT: '0' },
            },
        )
        if (git.status !== 0 || git.stdout.trim() !== `${sha}\trefs/heads/main`)
            throw new Error(
                'Outerlock current private GitHub main was not verified',
            )
    }
}

function invoke(program, args, label, options = {}) {
    const run = spawnSync(program, args, {
        cwd: options.cwd,
        env: options.env ?? commonEnv,
        // Checks may print their result, but never build or upload diagnostics
        // that could expose private runtime configuration or credentials.
        stdio: options.visible ? 'inherit' : 'ignore',
    })
    if (run.status !== 0) throw new Error(`Outerlock ${label} failed`)
}

try {
    verifySource()
    if (phase === 'build') {
        invoke(
            'npm',
            [
                'ci',
                '--ignore-scripts',
                '--include=dev',
                '--no-audit',
                '--no-fund',
            ],
            'dependency install',
            { visible: true },
        )
        invoke('npm', ['run', 'check'], 'checks', { visible: true })
        if (auto) {
            invoke(
                resolve('node_modules/.bin/oxlint'),
                [
                    '-c',
                    '.oxlintrc.json',
                    'native-build.mjs',
                    'native-promote.mjs',
                ],
                'shared native lint',
                { visible: true, cwd: resolve('..') },
            )
            invoke(
                resolve('node_modules/.bin/oxfmt'),
                [
                    '-c',
                    '.oxfmtrc.json',
                    '--check',
                    'native-build.mjs',
                    'native-promote.mjs',
                ],
                'shared native formatting check',
                { visible: true, cwd: resolve('..') },
            )
        }
        const raw = Buffer.from(env.OUTERLOCK_BUILD_CONFIG_B64 ?? '', 'base64')
        if (
            !raw.length ||
            createHash('sha256').update(raw).digest('hex') !==
                env.OUTERLOCK_BUILD_CONFIG_SHA256
        )
            throw new Error(
                'Missing or different protected Worker configuration',
            )
        writeFileSync(configPath, raw, { flag: 'wx', mode: 0o600 })
        try {
            invoke('npm', ['run', 'build'], 'build', { visible: true })
            writeFileSync(marker, auto ? `${sha}\n${buildId}` : sha, {
                mode: 0o600,
            })
        } finally {
            raw.fill(0)
            unlinkSync(configPath)
        }
        console.log('Outerlock prebuilt output prepared')
    } else if (phase === 'upload') {
        let built = ''
        try {
            built = readFileSync(marker, 'utf8')
        } catch {}
        if (
            built !== sha ||
            !env.CLOUDFLARE_API_TOKEN ||
            !env.OUTERLOCK_DEPLOY_ACCOUNT
        )
            throw new Error(
                'Missing verified build output or native deployment credentials',
            )
        invoke('npm', ['run', 'check'], 'checks', { visible: true })
        invoke(
            './node_modules/.bin/cf',
            ['-q', 'workers', 'versions', 'create', '--prebuilt', '--tag', sha],
            'inactive version upload',
            {
                env: {
                    ...commonEnv,
                    CLOUDFLARE_API_TOKEN: env.CLOUDFLARE_API_TOKEN,
                    CLOUDFLARE_ACCOUNT_ID: env.OUTERLOCK_DEPLOY_ACCOUNT,
                },
            },
        )
        console.log(
            'Inactive version uploaded; no active deployment command ran',
        )
    } else throw new Error('Unsupported native build phase')
} catch (error) {
    // Do not print native filesystem errors, command arguments, or the env.
    const safe = error?.message
    console.error(
        safe?.startsWith('Outerlock ') ||
            [
                'Expected a verified Cloudflare build of GitHub main',
                'Missing or different protected Worker configuration',
                'Missing verified build output or native deployment credentials',
                'Unsupported native build phase',
            ].includes(safe)
            ? safe
            : 'Protected native build preparation failed',
    )
    process.exitCode = 1
}
