import type { JSHandle, Page } from '@playwright/test'

const ORIGIN = 'https://server.test'
const PATH = '/api'
export const BASE = `${ORIGIN}${PATH}`

type ServerOptions = {
    title?: string
    files?: Map<string, Uint8Array>
    /** While held, resource requests wait for the client to abort them. */
    holdDownloads?: JSHandle<AbortSignal[]>
    list?: (category: string, query: URLSearchParams) => unknown
    delay?: (path: string) => number
    status?: (path: string) => number | undefined
}

type Answer = { status: number; body: string; url: string } | { failed: true }

const json = (value: unknown) => Buffer.from(JSON.stringify(value))
const answer = (url: URL, status: number, body: Uint8Array = new Uint8Array()): Answer => ({
    status,
    body: Buffer.from(body).toString('base64'),
    url: url.href,
})

// Only the native apps support servers. Route their requests to the test fixture in Node.
const installServer = async (page: Page, downloads?: ServerOptions['holdDownloads']) => {
    await page.evaluate(async (downloads) => {
        const module = await import('/src/platform/index.ts')
        const ask = (window as unknown as { nseServerFetch: (url: string) => Promise<Answer> })
            .nseServerFetch
        const base = module.platform
        module.setPlatformForTests(
            Object.create(base, {
                capabilities: { value: { ...base.capabilities, serverFetch: true } },
                fetchServer: {
                    value: (url: string, init?: { signal?: AbortSignal | null }) =>
                        new Promise<Response>((resolve, reject) => {
                            const signal = init?.signal
                            const abort = () =>
                                reject(new DOMException('The request was aborted', 'AbortError'))
                            if (signal?.aborted) return abort()
                            signal?.addEventListener('abort', abort, { once: true })
                            if (downloads && signal && url.includes('/repository/')) {
                                downloads.push(signal)
                                return
                            }
                            void ask(url).then((result) => {
                                if (signal?.aborted) return
                                if ('failed' in result)
                                    return reject(new TypeError('Failed to fetch'))
                                const bytes = Uint8Array.from(atob(result.body), (c) =>
                                    c.charCodeAt(0),
                                )
                                const response = new Response(
                                    result.status === 204 ? null : bytes,
                                    { status: result.status },
                                )
                                Object.defineProperty(response, 'url', { value: result.url })
                                resolve(response)
                            })
                        }),
                },
            }) as typeof base,
        )
    }, downloads)
}

export const serve = async (page: Page, options: ServerOptions = {}) => {
    const { files } = options
    const state = { down: false, requests: [] as string[] }

    await page.exposeFunction('nseServerFetch', async (address: string): Promise<Answer> => {
        const url = new URL(address)
        if (url.origin !== ORIGIN) return { failed: true }
        state.requests.push(`${url.pathname}${url.search}`)
        const delay = options.delay?.(url.pathname) ?? 0
        if (delay) await new Promise((resolve) => setTimeout(resolve, delay))
        if (state.down) return { failed: true }
        const status = options.status?.(url.pathname)
        if (status) return answer(url, status)
        if (!url.pathname.startsWith(PATH)) return answer(url, 404)
        const rest = url.pathname.slice(PATH.length)
        if (rest === '/sonolus/info')
            return answer(url, 200, json({ title: options.title ?? 'Test Server', buttons: [] }))
        const listing = /^\/sonolus\/(\w+)\/list$/.exec(rest)
        if (listing && options.list) {
            const body = options.list(listing[1]!, url.searchParams)
            if (body !== undefined) return answer(url, 200, json(body))
        }
        const bytes = files?.get(rest.slice(1)) ?? files?.get(decodeURIComponent(rest.slice(1)))
        return bytes ? answer(url, 200, bytes) : answer(url, 404)
    })
    await installServer(page, options.holdDownloads)
    return state
}
