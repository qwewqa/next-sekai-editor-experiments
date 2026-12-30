import { defineConfig } from '@playwright/test'
import { availableParallelism } from 'node:os'
import { bundled, devURL, metal, port, seeded, software } from './tests/browser/server'

// The specs build dates in Node and read them from the page: both run in UTC, whatever the machine uses.
process.env.TZ = 'UTC'

// Playwright clears this folder at startup, including active traces from another run.
const outputDir =
    process.env.PLAYWRIGHT_PORT && !process.env.CI ? `test-results-${port}` : 'test-results'

const timingSpecs = [
    'renderPacing.spec.ts',
    'flushTiming.spec.ts',
    'journalTiming.spec.ts',
    'touchTiming.spec.ts',
    'historyTimingCalendar.spec.ts',
]
// The preview's drawing specs again, with the preview drawn in its worker
// (previewWorker.spec.ts sets each host itself).
const previewHostSpecs = [
    'preview.spec.ts',
    'previewSelection.spec.ts',
    'previewAtlasCopies.spec.ts',
    'previewExportOpen.spec.ts',
    'previewCombo.spec.ts',
    'scalingLiveFactor.spec.ts',
    'previewFilter.spec.ts',
]
export default defineConfig({
    testDir: './tests/browser',
    testMatch: '**/*.spec.ts',
    fullyParallel: true,
    workers:
        bundled && !process.env.CI ? Math.min(6, Math.ceil(availableParallelism() / 2)) : '25%',
    forbidOnly: !!process.env.CI,
    // CI runners are about five times slower than a fast desktop. A test that passes on a retry is
    // reported as flaky.
    timeout: process.env.CI ? 90_000 : 30_000,
    expect: { timeout: process.env.CI ? 15_000 : 5_000 },
    retries: process.env.CI ? 2 : 0,
    // On CI the JSON report feeds scripts/flaky-report.mjs, which lists the tests that passed only on a retry.
    reporter: process.env.CI ? [['list'], ['json', { outputFile: 'flaky/raw.json' }]] : 'list',
    outputDir,
    use: {
        baseURL: devURL,
        browserName: 'chromium',
        launchOptions: metal
            ? {
                  executablePath: software.executablePath,
                  args: ['--enable-gpu', '--use-angle=metal', '--enable-unsafe-swiftshader'],
              }
            : software,
        // The app picks its language from the browser's, and dates follow the time zone.
        locale: 'en-US',
        timezoneId: 'UTC',
        viewport: { width: 1600, height: 1000 },
        // On macOS recording screenshots throughout the trace can stall SwiftShader workers.
        // Keep the DOM snapshots, network activity and the screenshot on failure.
        trace: { mode: 'retain-on-failure', screenshots: process.platform !== 'darwin' },
        screenshot: 'only-on-failure',
    },
    projects: [
        // The specs were written for the main host, which these projects keep; the preview's
        // specs run again in the worker host, the default where the browser can run it.
        { name: 'chromium', testIgnore: timingSpecs, use: seeded('main') },
        {
            name: 'chromium-worker',
            testMatch: previewHostSpecs,
            // The controls and layout stay on the page. Check them once, along with the
            // cases that patch WebGL on the page.
            grepInvert: /@previewMain/,
            use: seeded('worker'),
        },
        // Measures real frame timing, so it runs alone after the parallel batch.
        // In npx playwright test any chromium failure skips it; npm run test:browser
        // runs it after chromium regardless, and npm run test:timing runs it alone.
        {
            name: 'timing',
            testMatch: timingSpecs,
            use: seeded('main', devURL),
            dependencies: ['chromium'],
            workers: 1,
            // Its own folder, so running it after chromium keeps chromium's failure output.
            outputDir: `${outputDir}/timing`,
        },
    ],
    webServer: {
        command: bundled
            ? 'node scripts/stage-dev-assets.mjs && node scripts/serve-browser-tests.mjs'
            : `npm run dev -- --configLoader runner --host 127.0.0.1 --port ${port} --strictPort`,
        url: devURL,
        reuseExistingServer: false,
        timeout: bundled ? 60_000 : 30_000,
        env: { NSE_TEST_FONT: '1', NSE_PLAYWRIGHT: '1' },
    },
})
