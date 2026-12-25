import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const testDirs = [
    'tests/editor',
    'tests/preview',
    'tests/platform',
    'tests/zip',
    'tests/local',
    'tests/builtin',
    'tests/landing',
    'tests/samples',
]
const rootTestFiles = ['tests/licensing.test.mjs', 'tests/citations.test.mjs']
const testFilePattern = /\.test\.(?:ts|mjs)$/
const slowFilePattern = /\.slow\.test\.(?:ts|mjs)$/

const optionsWithValue = new Set([
    '--test-name-pattern',
    '--test-skip-pattern',
    '--test-reporter',
    '--test-reporter-destination',
    '--test-shard',
    '--test-concurrency',
    '--test-timeout',
    '--import',
    '-r',
    '--require',
    '-C',
    '--conditions',
])

const walk = (rootDir, dir, out) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name)
        if (entry.isDirectory()) walk(rootDir, full, out)
        else if (testFilePattern.test(entry.name))
            out.push(relative(rootDir, full).split('\\').join('/'))
    }
}

export const collectTestFiles = (includeSlow, rootDir = root) => {
    const files = []
    for (const dir of testDirs) {
        const abs = join(rootDir, dir)
        if (existsSync(abs)) walk(rootDir, abs, files)
    }
    for (const file of rootTestFiles) {
        if (existsSync(join(rootDir, file))) files.push(file)
    }
    const filtered = includeSlow ? files : files.filter((file) => !slowFilePattern.test(file))
    return filtered.sort()
}

export const runUnitTests = (rawArgs = process.argv.slice(2), rootDir = root) => {
    let includeSlow = false
    const forwarded = []
    let hasPositional = false

    for (let i = 0; i < rawArgs.length; i++) {
        const arg = rawArgs[i]
        if (arg === '--full') {
            includeSlow = true
            continue
        }
        forwarded.push(arg)
        if (optionsWithValue.has(arg)) {
            if (i + 1 < rawArgs.length) forwarded.push(rawArgs[++i])
            continue
        }
        if (!arg.startsWith('-')) hasPositional = true
    }

    const files = hasPositional ? [] : collectTestFiles(includeSlow, rootDir)
    if (!hasPositional && files.length === 0) {
        console.error('run-unit-tests: matched 0 unit test files.')
        return 1
    }

    const tsxCli = createRequire(import.meta.url).resolve('tsx/cli')
    const result = spawnSync(
        process.execPath,
        [tsxCli, '--import', './tests/setup/utc.mjs', '--test', ...forwarded, ...files],
        { cwd: rootDir, stdio: 'inherit' },
    )
    return result.status ?? 1
}

if (import.meta.main) {
    process.exit(runUnitTests())
}
