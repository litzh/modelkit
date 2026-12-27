import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, writeFileSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startServer } from '../dist/server/index.js'
import { discoverLocal, localFetch } from '../dist/local.js'

const secret = 'mock-modelkit-secret'
const temporary = 'temporary-mock-token'
const json = 'application/json'
const keyEnv = 'MODELKIT_TEST_CREDENTIAL_NAME'

async function setup(t, handler, options = {}) {
  const received = []
  const upstream = createServer(async (req, res) => {
    let body = ''
    for await (const bytes of req) body += bytes
    received.push({ url: req.url, headers: req.headers, body })
    if (handler) return handler(req, res)
    res.writeHead(200, { 'content-type': json, 'set-cookie': 'ignored=value' })
    res.end(JSON.stringify({ models: [{ name: 'one' }] }))
  })
  upstream.listen(0, '127.0.0.1')
  await once(upstream, 'listening')
  t.after(() => {
    upstream.close()
    upstream.closeAllConnections()
  })
  const baseUrl = 'http://127.0.0.1:' + upstream.address().port + '/v1'
  const before = process.env[keyEnv]
  process.env[keyEnv] = secret
  t.after(() => {
    if (before === undefined) delete process.env[keyEnv]
    else process.env[keyEnv] = before
  })
  const server = await startServer({
    port: 0,
    targets: [
      { id: 'a', name: '预设上游', baseUrl, keyEnv, headers: { 'X-Custom': 'sample' } },
      { id: 'b', name: '临时连接', baseUrl },
    ],
    ...options,
  })
  t.after(() => server.close())
  const where = globalThis.location
  globalThis.location = new URL(server.origin)
  t.after(() => {
    if (where) globalThis.location = where
    else delete globalThis.location
  })
  const [withEnv, withTemporary] = await discoverLocal()
  return { received, baseUrl, withEnv, withTemporary, origin: server.origin }
}
const post = (body = '{"foo":"原始 JSON"}') => ({
  method: 'POST',
  headers: { 'content-type': json },
  body,
})

test('授权地址在四种协议下独立构造，预设密钥仅在服务端生效，临时密钥相互隔离', async (t) => {
  const { baseUrl, withEnv, withTemporary, received } = await setup(t)
  assert.deepEqual(withEnv, { id: 'a', name: '预设上游', baseUrl, hasKey: true })
  assert.equal(withTemporary.hasKey, false)
  for (const [api, path, header] of [
    ['openai-chat', '/chat/completions', 'authorization'],
    ['openai-responses', '/responses', 'authorization'],
    ['anthropic', '/messages', 'x-api-key'],
    ['gemini', '/models/gemini-1.5:streamGenerateContent?alt=sse', 'x-goog-api-key'],
  ]) {
    const send = localFetch(withEnv, api)
    const answer = await send(baseUrl + path, post())
    assert.equal(answer.status, 200)
    assert.equal(answer.headers.get('set-cookie'), null)
    assert.ok(!(await answer.text()).includes(secret))
    let req = received.at(-1)
    assert.equal(req.body, post().body)
    assert.equal(req.headers['x-custom'], 'sample')
    assert.equal(req.headers[header], header === 'authorization' ? 'Bearer ' + secret : secret)
    assert.equal(req.headers['x-modelkit'], undefined)
    const models = await send(baseUrl + '/models')
    assert.equal(models.status, 200)
    assert.equal(received.at(-1).headers[header], req.headers[header])
    await models.text()
    const tmp = await localFetch(withTemporary, api)(baseUrl + path, {
      ...post(),
      headers: { [header]: header === 'authorization' ? 'Bearer ' + temporary : temporary },
    })
    assert.equal(tmp.status, 200)
    await tmp.text()
    req = received.at(-1)
    assert.ok(req.headers[header].endsWith(temporary))
    assert.equal(req.headers['x-custom'], undefined)
  }
})

test('拒绝未知目标、路径、跨域访问、上游重定向和伪造请求头', async (t) => {
  const { baseUrl, origin, received, withEnv } = await setup(t, (req, res) => {
    res.writeHead(302, { location: '/v1/redirect' })
    res.end()
  })
  const discover = origin + '/_modelkit/targets'
  const h = { 'X-ModelKit': 'discover' }
  assert.equal(
    (await fetch(discover, { headers: { ...h, Origin: 'https://example.invalid' } })).status,
    403,
  )
  assert.equal(
    (await fetch(discover, { headers: { ...h, 'Sec-Fetch-Site': 'same-site' } })).status,
    403,
  )
  assert.equal((await fetch(discover)).status, 404)
  const registry = await (await fetch(discover, { headers: h })).json()
  assert.ok(!JSON.stringify(registry).includes(secret))
  assert.ok(!JSON.stringify(registry).includes(keyEnv))
  const packet = {
    id: 'a',
    url: baseUrl + '/chat/completions',
    api: 'openai-chat',
    method: 'POST',
    headers: {},
    body: '{}',
  }
  const submit = (extra, token = registry.token) =>
    fetch(origin + '/_modelkit/request', {
      ...post(JSON.stringify({ ...packet, ...extra })),
      headers: { 'X-ModelKit': token, 'content-type': json },
    })
  assert.equal((await submit({}, 'unknown')).status, 403)
  for (const bad of [
    { id: 'undeclared' },
    { method: 'DELETE' },
    { body: 'NaN' },
    { url: baseUrl + '/other' },
    { url: baseUrl + '/chat/completions?extra=1' },
    { url: baseUrl + '/chat/../chat/completions' },
    { url: 'https://example.invalid/v1/chat/completions' },
    { api: 'gemini', url: baseUrl + '/models/..%2Fexample:generateContent' },
    ...['host', 'cookie', 'x-forwarded-host', 'x-api-key', 'authorization', 'x-other'].map(
      (name) => ({ headers: { [name]: 'alternate' } }),
    ),
  ])
    assert.equal((await submit(bad)).status, 400)
  assert.equal(received.length, 0)
  const redirected = await localFetch(withEnv)(baseUrl + '/chat/completions', post())
  assert.equal(redirected.status, 502)
  assert.equal(received.length, 1)
})

test(
  '上游错误和事件流实时返回，分块反射的密钥不会出现，取消传播至上游',
  { timeout: 5000 },
  async (t) => {
    const closed = Promise.withResolvers()
    const { baseUrl, withEnv } = await setup(t, (req, res) => {
      if (req.url.endsWith('/models')) {
        res.writeHead(429, { 'Content-Type': json, 'Retry-After': '10', 'X-Key': secret })
        res.end(JSON.stringify({ error: secret }))
        return
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write('data: first\n\n')
      setTimeout(() => res.write('data: ' + secret.slice(0, 10)), 10)
      setTimeout(() => res.write(secret.slice(10) + '\n\n'), 20)
      res.on('close', closed.resolve)
    })
    const send = localFetch(withEnv)
    const error = await send(baseUrl + '/models')
    assert.equal(error.status, 429)
    assert.equal(error.headers.get('retry-after'), '10')
    assert.equal(error.headers.get('x-key'), null)
    assert.deepEqual(await error.json(), { error: '[REDACTED]' })
    const controller = new AbortController()
    const events = await send(baseUrl + '/responses', { ...post(), signal: controller.signal })
    assert.match(events.headers.get('content-type'), /text\/event-stream/)
    const reader = events.body.getReader()
    let text = ''
    while (!text.includes('[REDACTED]'))
      text += new TextDecoder().decode((await reader.read()).value)
    assert.ok(text.startsWith('data: first'))
    assert.ok(!text.includes(secret))
    controller.abort()
    await closed.promise
  },
)

test('上游限时，静态网页局限于构建目录', { timeout: 5000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'modelkit-server-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const webRoot = join(root, 'web')
  mkdirSync(webRoot)
  writeFileSync(join(webRoot, 'index.html'), '<title>ModelKit</title>')
  writeFileSync(join(root, 'private.js'), 'private')
  symlinkSync(join(root, 'private.js'), join(webRoot, 'symlink.js'))
  const { baseUrl, withEnv, origin } = await setup(t, () => {}, { timeoutMs: 150, webRoot })
  assert.equal(await (await fetch(origin + '/')).text(), '<title>ModelKit</title>')
  assert.equal((await fetch(origin + '/symlink.js')).status, 404)
  assert.equal((await fetch(origin + '/private.js')).status, 404)
  assert.equal((await localFetch(withEnv)(baseUrl + '/models')).status, 504)
})

test('校验配置且禁止凭据混入地址、请求头和启动错误', async () => {
  const base = { id: 'example', name: 'demo', baseUrl: 'https://example.invalid/v1' }
  for (const extra of [
    { baseUrl: 'http://example.invalid' },
    { baseUrl: 'https://example.invalid/private/../v1' },
    { baseUrl: 'https://example.invalid/private/%2e%2e/v1' },
    { baseUrl: 'https://' + secret + '@example.invalid' },
    { baseUrl: base.baseUrl + '?key=' + secret },
    { keyEnv: 'MODELKIT_TEST_MISSING_ENV_12345678' },
    { headers: { 'X-API-Key': secret } },
  ])
    await assert.rejects(
      startServer({ port: 0, targets: [{ ...base, ...extra }] }),
      (e) => !String(e).includes(secret),
    )
  await assert.rejects(startServer({ port: 0, targets: [base, base] }), /重复/)
  assert.deepEqual(await discoverLocal(), [])
})
