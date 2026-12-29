import { globSync, readFileSync } from 'node:fs'
import { extname, resolve } from 'node:path'
import { build, createServer } from 'vite'

process.env.NODE_ENV = 'development'
const port = Number(process.env.PLAYWRIGHT_PORT ?? 5210)
const vite = { mode: 'development', configLoader: 'runner', logLevel: 'warn' }

// A fresh editor page can request over 1,500 modules. Build once for the parallel run.
// Specs import app modules from the page, so each must export the very same instances.
// Keep the original URLs and let the worker plugin build worker entries separately.
const entries = globSync(
    [
        'src/**/*.{ts,vue}',
        'tests/helpers/{exportVideo,historySteps,minimapContent,muxPickedVideo,readVideo,rendering,vue}.ts',
        'tests/local/records/{charts,vectors}.ts',
        'tests/browser/videoOutputWorker.ts',
    ],
    { exclude: ['**/*.d.ts', '**/*.worker.ts'] },
)
const input = Object.fromEntries(entries.map((path) => [path.replaceAll('\\', '/'), resolve(path)]))
const { output } = await build({
    ...vite,
    plugins: [
        {
            name: 'test-entries',
            config(c) {
                c.build.rolldownOptions.input = input
            },
        },
    ],
    build: {
        target: 'esnext',
        cssTarget: 'esnext',
        write: false,
        sourcemap: !!process.env.PWDEBUG,
        copyPublicDir: false,
        cssCodeSplit: false,
        cssMinify: false,
        modulePreload: false,
        rolldownOptions: {
            preserveEntrySignatures: 'strict',
            // Exposing the app modules to the tests makes lazy imports static too.
            onwarn(warning, warn) {
                if (warning.code !== 'INEFFECTIVE_DYNAMIC_IMPORT') warn(warning)
            },
            output: {
                entryFileNames: '[name]',
                strictExecutionOrder: true,
                // Keep the startup and storage graphs together. Other entries are small re-exports.
                codeSplitting: {
                    groups: [
                        { name: 'editor', test: /\/src\/index\.ts$/, priority: 50 },
                        { name: 'storage', test: /\/src\/local\/start\.ts$/, priority: 40 },
                    ],
                },
            },
        },
    },
})
const files = new Map(output.map((f) => ['/' + f.fileName, f.type === 'chunk' ? f.code : f.source]))
const css = [...files.keys()].filter((path) => path.endsWith('.css'))
if (css.length !== 1 || !files.has('/src/index.ts'))
    throw Error('Missing editor entry or stylesheet')
const types = {
    '.html': 'text/html',
    '.css': 'text/css',
    '.wasm': 'application/wasm',
    '.png': 'image/png',
}

// 127.0.0.1 serves ordinary Vite. localhost uses the same HTML plugins, test fonts and assets.
const server = await createServer({
    ...vite,
    // The extra plugin changes Vite's dependency hash. Keep the dev server's cache intact.
    cacheDir: '.vite-cache/browser',
    server: { host: '127.0.0.1', port, strictPort: true, watch: null, hmr: false },
    plugins: [
        {
            name: 'browser-tests',
            configureServer(vite) {
                vite.middlewares.use((req, res, next) => {
                    if (!files.has('/index.html')) return res.writeHead(503).end()
                    if (req.headers.host !== `localhost:${port}`) return next()
                    const url = req.url.split('?')[0]
                    const path = url === '/' ? '/index.html' : url
                    const file = files.get(path)
                    // Never fall back to a dev module or run it twice under a different URL.
                    const source =
                        /^\/(src|tests)\/.*\.(ts|vue|js)$/.test(path) ||
                        path.startsWith('/.vite-cache/')
                    if (source && (file === undefined || req.url !== path)) {
                        console.error('No test entry for', req.url)
                        res.writeHead(404).end()
                        return
                    }
                    if (file === undefined) return next()
                    res.setHeader('Content-Type', types[extname(path)] ?? 'text/javascript')
                    res.end(file)
                })
            },
        },
    ],
})
// Transforming the HTML preloads src/index.ts. Start the dependency optimizer first.
await server.listen()
const html = await server.transformIndexHtml('/index.html', readFileSync('index.html', 'utf8'))
files.set('/index.html', html.replace('</head>', `<link rel="stylesheet" href="${css[0]}"></head>`))
