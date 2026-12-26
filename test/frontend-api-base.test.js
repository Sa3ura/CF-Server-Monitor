import assert from 'node:assert/strict'
import test from 'node:test'

import { serveFrontend } from '../src/handlers/frontend.js'

const dashboardHtml = '<!doctype html><html><head><title>Old</title><meta name="apiBase" content=""></head><body></body></html>'

const settings = {
  site_title: 'CFSM',
  favicon: '',
  csp_static: '',
  csp_api: 'https://extra.example',
  custom_head: '',
  custom_script: '',
  custom_bg: '',
  custom_bg_mobile: '',
  theme_url: ''
}

test('Workers API_BASE env is injected into frontend runtime config and CSP', async () => {
  const response = await serveFrontend(
    new Request('https://dashboard.example/'),
    {
      API_BASE: 'https://api-a.example, https://api-b.example/, http://invalid.example',
      ASSETS: {
        fetch: async () => new Response(dashboardHtml, {
          headers: { 'Content-Type': 'text/html;charset=UTF-8' }
        })
      }
    },
    settings
  )

  assert.equal(response.status, 200)

  const html = await response.text()
  assert.match(html, /<meta name="apiBase" content="https:\/\/api-a\.example,https:\/\/api-b\.example">/)
  assert.doesNotMatch(html, /http:\/\/invalid\.example/)

  const csp = response.headers.get('Content-Security-Policy') || ''
  assert.match(csp, /connect-src[^;]*https:\/\/api-a\.example/)
  assert.match(csp, /connect-src[^;]*wss:\/\/api-a\.example/)
  assert.match(csp, /connect-src[^;]*https:\/\/api-b\.example/)
  assert.match(csp, /connect-src[^;]*wss:\/\/api-b\.example/)
  assert.match(csp, /connect-src[^;]*https:\/\/extra\.example/)
  assert.match(csp, /connect-src[^;]*wss:\/\/extra\.example/)
})

const ref = 'a'.repeat(40)
const theme = { ...settings, theme_url: `https://github.com/example/theme/tree/${ref}/dist` }
const chunk = new Request('https://dashboard.example/assets/Globe-hash.js')
const rawHeaders = { 'Content-Type': 'application/vnd.github.raw+json; charset=utf-8' }

test('theme chunk retries Raw 503 at the same commit and caches only the script', async t => {
  const previous = globalThis.caches
  const entries = new Map()
  globalThis.caches = { default: {
    match: async key => entries.get(key.url)?.clone(),
    put: async (key, response) => entries.set(key.url, response)
  } }
  t.after(() => {
    if (previous === undefined) delete globalThis.caches
    else globalThis.caches = previous
  })
  const calls = []
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls.push([url, options.headers.Accept])
    return calls.length === 1
      ? new Response('Unavailable', { status: 503 })
      : new Response('export default 42', { headers: rawHeaders })
  })
  for (let i = 0; i < 2; i++) {
    const response = await serveFrontend(chunk, {}, theme)
    assert.equal(response.status, 200)
    assert.match(response.headers.get('Content-Type'), /^application\/javascript/)
    assert.match(response.headers.get('Cache-Control'), /immutable/)
    assert.equal(await response.text(), 'export default 42')
  }
  assert.deepEqual(calls, [
    [`https://raw.githubusercontent.com/example/theme/${ref}/dist/assets/Globe-hash.js`, undefined],
    [`https://api.github.com/repos/example/theme/contents/dist/assets/Globe-hash.js?ref=${ref}`, 'application/vnd.github.raw+json']
  ])
})

test('theme proxy preserves 404 and rejects fallback errors and metadata', async t => {
  const { serveFrontend } = await import('../src/handlers/frontend.js?metadata')
  const responses = [
    new Response(null, { status: 404 }),
    new Response(null, { status: 503 }), Response.json({ name: 'Globe-hash.js' }),
    new Response(null, { status: 429 }), new Response(null, { status: 403 }),
    new Response('export default 1')
  ]
  const mock = t.mock.method(globalThis, 'fetch', async () => responses.shift())
  for (const [status, count] of [[404, 1], [503, 3], [429, 5], [200, 6]]) {
    const response = await serveFrontend(chunk, {}, theme)
    assert.equal(response.status, status)
    assert.equal(mock.mock.callCount(), count)
    if (!response.ok) {
      assert.equal(response.headers.get('Cache-Control'), 'no-store')
      assert.match(response.headers.get('Content-Type'), /^text\/plain/)
    }
  }
})

test('theme index can recover from a Raw network error on a branch', async t => {
  const urls = []
  t.mock.method(globalThis, 'fetch', async url => {
    urls.push(url)
    if (urls.length === 1) throw new TypeError('network error')
    return new Response(dashboardHtml, { headers: rawHeaders })
  })
  const response = await serveFrontend(new Request('https://dashboard.example/'), {}, {
    ...settings, theme_url: 'https://github.com/example/theme/tree/dist'
  })
  assert.equal(response.status, 200)
  assert.match(await response.text(), /<title>CFSM<\/title>/)
  assert.deepEqual(urls, [
    'https://raw.githubusercontent.com/example/theme/dist/index.html',
    'https://api.github.com/repos/example/theme/contents/index.html?ref=dist'
  ])
})

test('timeouts abort both origins and logs do not include the request URL', async t => {
  const { serveFrontend } = await import('../src/handlers/frontend.js?timeouts')
  const warn = t.mock.method(console, 'warn', () => {})
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const signals = []
  let started
  const fallbackStarted = new Promise(resolve => { started = resolve })
  t.mock.method(globalThis, 'fetch', async (_, { signal }) => {
    signals.push(signal)
    if (signals.length === 2) started()
    return new Promise((_, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true })
    })
  })
  const pending = serveFrontend(new Request(chunk.url + '?preview=test'), {}, theme)
  t.mock.timers.tick(8000)
  await fallbackStarted
  assert.equal(signals[0].aborted, true)
  assert.equal(signals[1].aborted, false)
  t.mock.timers.tick(5000)
  const response = await pending
  assert.equal(signals[1].aborted, true)
  assert.equal(response.status, 504)
  assert.equal(response.headers.get('Cache-Control'), 'no-store')
  assert.deepEqual(warn.mock.calls[0].arguments, [
    '[Theme] origin failure', { file: 'asset', raw: 'timeout', fallback: 'timeout' }
  ])
})

test('Contents cooldown honors Retry-After, exhausted quota and the default 403 backoff', async t => {
  const { serveFrontend } = await import('../src/handlers/frontend.js?cooldown')
  t.mock.method(console, 'warn', () => {})
  let now = 1800000000000
  t.mock.method(Date, 'now', () => now)
  let rawOk = false
  let attempts = 0
  t.mock.method(globalThis, 'fetch', async url => {
    if (url.startsWith('https://raw.')) return new Response(null, { status: rawOk ? 200 : 503 })
    attempts++
    if (attempts === 1) return new Response(null, { status: 429, headers: { 'Retry-After': '90' } })
    if (attempts === 2) return new Response('last', { headers: {
      ...rawHeaders, 'X-RateLimit-Remaining': '0', 'X-RateLimit-Reset': String(now / 1000 + 120)
    } })
    if (attempts === 3) return new Response(null, { status: 403 })
    return new Response('recovered', { headers: rawHeaders })
  })
  const load = () => serveFrontend(chunk, {}, theme)
  assert.equal((await load()).status, 503)
  rawOk = true
  assert.equal((await load()).status, 200)
  rawOk = false
  for (const [i, delay] of [90000, 120000, 60000].entries()) {
    now += delay - 1
    assert.equal((await load()).status, 503)
    assert.equal(attempts, i + 1)
    now++
    assert.equal((await load()).status, i === 1 ? 503 : 200)
    assert.equal(attempts, i + 2)
  }
})

test('concurrent failures respect burst and rolling hour budgets, then recover', async t => {
  const { serveFrontend } = await import('../src/handlers/frontend.js?budget')
  const warn = t.mock.method(console, 'warn', () => {})
  let now = 1800000000000
  t.mock.method(Date, 'now', () => now)
  let attempts = 0
  t.mock.method(globalThis, 'fetch', async url => {
    if (url.startsWith('https://raw.')) return new Response(null, { status: 503 })
    attempts++
    return new Response('script', { headers: rawHeaders })
  })
  const load = () => serveFrontend(chunk, {}, theme)
  for (let i = 1; i <= 5; i++) {
    const results = await Promise.all(Array.from({ length: 11 }, load))
    assert.equal(results.filter(r => r.ok).length, 10)
    assert.equal(attempts, i * 10)
    now += 10000
  }
  assert.equal((await load()).status, 503)
  assert.equal(attempts, 50)
  assert.equal(warn.mock.calls.at(-1).arguments[1].fallback, 'hourly_limit')
  now += 3600000 - 50000
  assert.equal((await load()).status, 200)
  assert.equal(attempts, 51)
})
