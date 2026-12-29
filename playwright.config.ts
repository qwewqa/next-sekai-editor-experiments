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
// Tests CI does not run, each with its reason; npm run test:browser still runs them. An entry names
// a spec and, to leave the rest of the spec in, a pattern for the test's title and the project.
type CiExclusion = { spec: string; title?: string; project?: string; reason: string }
const ciExclusions: CiExclusion[] = [
    {
        spec: 'historyInspection.spec.ts',
        title: 'paired bar contours at 320 fr',
        reason: 'CI layout or timing; passes locally; see run 40449897065',
    },
    {
        spec: 'historyInspection.spec.ts',
        title: '(fr|tr) property labels and exact values wrap',
        reason: 'CI layout or timing; passes locally; see run 40449897065',
    },
    {
        spec: 'managerSelection.spec.ts',
        title: '336px dock selection bar.*(zhs|zht) shortens',
        reason: 'CI layout or timing; passes locally; see run 40449897065',
    },
    {
        spec: 'elevationBeatField.spec.ts',
        title: 'fits a long beat in the narrowest layout',
        reason: 'CI layout or timing; passes locally; see run 40449897065',
    },
    {
        spec: 'settings.spec.ts',
        title: 'fr settings values go below their label',
        reason: 'CI layout or timing; passes locally; see run 40449897065',
    },
    {
        spec: 'timeLineLabels.spec.ts',
        title: 'the hover line draws as many dashes at a length',
        reason: 'CI layout or timing; passes locally; see run 40449897065',
    },
    {
        spec: 'preview.spec.ts',
        title: 'same-beat elevation connectors keep identical geometry',
        project: 'chromium-worker',
        reason: 'the worker draws on its own clock, which the fake clock of the page does not hold',
    },
    {
        spec: 'preview.spec.ts',
        title: 'hiding the time removes both clocks',
        project: 'chromium-worker',
        reason: 'the worker draws a frame when the page expects none',
    },
    {
        spec: 'historyThemes.spec.ts',
        title: 'a root size change with History open and peeking',
        reason: 'a storage write fails on the runner (StoragePausedError on both attempts); the underlying error is not known',
    },
    {
        spec: 'touch.spec.ts',
        title: 'a tap shows the marker at the cursor it placed',
        reason: 'in the main job (4 workers) the first tap shows no marker, overlay empty and hover labels hidden, in all three tries; passes locally and with 2 workers; see run 42153287995',
    },
    {
        spec: 'levelInfo.spec.ts',
        title: 'Make from BGM. and Edit in Cover Editor',
        reason: 'in the main job (4 workers) Cover Editor Generate is still working after 15 s, with nothing logged; the whole test takes 7 to 12 s with 2 workers; see run 42153287995',
    },
]
const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
// NSE_RUN_EXCLUDED=1 runs only those tests, once each, and CI sets it in a job of its own (Browsers Full) that
// does not block: its summary lists the ones that pass now, which can be dropped from the list.
const runExcluded = process.env.NSE_RUN_EXCLUDED === '1'
const ciExcluded =
    process.env.CI || runExcluded
        ? ciExclusions.map(
              ({ spec, title, project }) =>
                  new RegExp(
                      [project && escapeRegExp(project), escapeRegExp(spec), title]
                          .filter((part) => part !== undefined)
                          .join('.*'),
                  ),
          )
        : []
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
    retries: process.env.CI && !runExcluded ? 2 : 0,
    grep: runExcluded ? ciExcluded : undefined,
    grepInvert: ciExcluded.length && !runExcluded ? ciExcluded : undefined,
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
            // cases that patch WebGL on the page. Keep the top-level CI exclusions too.
            grepInvert: runExcluded ? undefined : [...ciExcluded, /@previewMain/],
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
