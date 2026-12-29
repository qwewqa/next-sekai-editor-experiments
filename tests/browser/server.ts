import { test } from '@playwright/test'
import { AGREED, AGREEMENT_KEY } from '../helpers/agreement'

export const port = Number(process.env.PLAYWRIGHT_PORT ?? 5210)
export const devURL = `http://127.0.0.1:${port}`
export const bundled = process.env.NSE_TEST_BUNDLE === '1' && process.env.NSE_DEV_CSP !== '1'
export const editorURL = bundled ? `http://localhost:${port}` : devURL
export const metal =
    process.platform === 'darwin' && !process.env.CI && process.env.NSE_SOFTWARE_GL !== '1'

export const software = {
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
    args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
}

// Pick a preview host, accept the agreement and skip the prompt about an unfinished open.
// Tests for the agreement and the startup guard clear their own flags.
export const seeded = (value: 'main' | 'worker', baseURL = editorURL) => ({
    baseURL,
    storageState: {
        cookies: [],
        origins: [
            {
                origin: baseURL,
                localStorage: [
                    { name: 'nse.test.previewHost', value },
                    { name: 'nse.test.noOpeningGuard', value: 'true' },
                    { name: AGREEMENT_KEY, value: AGREED },
                ],
            },
        ],
    },
})

// The main editor, served by Vite for specs that inspect individual modules or styles.
export const devTest = test.extend(seeded('main', devURL))
