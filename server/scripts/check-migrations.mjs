// Fail when migrations/ was not regenerated after src/schema.ts changed.
//
// `drizzle-kit check` is not this check: it validates the migration chain it
// already has and never compares that SQL against the schema, so editing
// schema.ts and forgetting to regenerate passes it. Generate into a scratch
// copy of migrations/ instead and fail on any difference.
import { execFileSync } from 'node:child_process'
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const committed = join(root, 'migrations')
const drizzleKit = join(root, 'node_modules', '.bin', 'drizzle-kit')

function walk(dir, base = dir, found = []) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name)
        if (entry.isDirectory()) walk(full, base, found)
        else found.push(relative(base, full))
    }
    return found.sort()
}

function run(args, cwd) {
    try {
        return execFileSync(drizzleKit, args, { cwd, encoding: 'utf8', stdio: 'pipe' })
    } catch (error) {
        process.stderr.write(String(error.stdout ?? '') + String(error.stderr ?? ''))
        process.exit(1)
    }
}

run(['check'], root)

const scratch = mkdtempSync(join(tmpdir(), 'outerlock-migrations-'))
try {
    cpSync(committed, join(scratch, 'migrations'), { recursive: true })
    const config = join(scratch, 'drizzle.check.config.ts')
    writeFileSync(
        config,
        `import config from ${JSON.stringify(join(root, 'drizzle.config.ts'))}\n` +
            `export default { ...config, schema: ${JSON.stringify(join(root, 'src', 'schema.ts'))}, out: './migrations' }\n`,
    )
    run(['generate', '--config', config], scratch)

    const before = walk(committed)
    const after = walk(join(scratch, 'migrations'))
    const added = after.filter((file) => !before.includes(file))
    const removed = before.filter((file) => !after.includes(file))
    const rewritten = before.filter(
        (file) =>
            after.includes(file) &&
            readFileSync(join(committed, file), 'utf8') !==
                readFileSync(join(scratch, 'migrations', file), 'utf8'),
    )
    if (added.length || removed.length || rewritten.length) {
        const lines = [
            'migrations/ does not match src/schema.ts.',
            ...[
                ['new', added],
                ['gone', removed],
                ['rewritten', rewritten],
            ]
                .filter(([, files]) => files.length)
                .map(([label, files]) => `  ${label}: ${files.join(', ')}`),
        ]
        for (const file of added.filter((file) => file.endsWith('.sql'))) {
            lines.push('', `-- ${file}`, readFileSync(join(scratch, 'migrations', file), 'utf8').trimEnd())
        }
        lines.push('', 'Run `npm run migrations` and commit what it writes.')
        process.stderr.write(lines.join('\n') + '\n')
        process.exit(1)
    }
} finally {
    rmSync(scratch, { recursive: true, force: true })
}
