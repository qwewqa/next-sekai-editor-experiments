import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'

// Runs the parallel chromium batch (with the preview's worker host), then the timing specs
// alone even if it failed: as a project dependency, any chromium failure would skip them.
// Arguments go to the chromium run, e.g. npm run test:browser -- --workers=4.
const cli = createRequire(import.meta.url).resolve('@playwright/test/cli')
const run = (args, env = process.env) =>
    spawnSync(process.execPath, [cli, 'test', ...args], { stdio: 'inherit', env }).status ?? 1

const args = process.argv.slice(2)
// UI mode reruns tests as files change. The bundle is built only once.
const direct = ['--list', '--help', '-h', '--ui', '--ui-host', '--ui-port']
if (args.some((arg) => direct.includes(arg.split('=')[0]))) process.exit(run(args))

const chromium = run(['--project=chromium', '--project=chromium-worker', ...args], {
    NSE_TEST_BUNDLE: '1',
    ...process.env,
})
const timing = run(['--project=timing', '--no-deps'])
process.exit(chromium || timing)
