import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createModelClient, modelConfigSchema, validateHeaders } from '../dist/index.js'
import { debugRequest, prepareRequest } from '../dist/diagnostics.js'
import { snippet } from '../dist/snippets.js'
import { demoFetch } from '../dist/demo.js'
import { clientOptions } from '../dist/session.js'

const baseUrl = 'https://demo.invalid/v1'
const config = modelConfigSchema.parse({ model: 'demo' })
const input = { config, messages: [{ role: 'user', content: 'Hello' }] }
const apiKey = 'test-key-private'
const client = { baseUrl, apiKey, send: demoFetch, headers: { 'X-Trace': 'test' } }

test('原始 JSON 完整替换预设，保留扩展字段并解析真实响应', async () => {
  const body = {
    model: 'custom',
    messages: [{ role: 'user', content: "What's up?" }],
    stream: false,
    extra: { test: true },
  }
  let sent
  const request = { config, messages: [] }
  const trace = await debugRequest(
    {
      ...client,
      send: async (url, init) => {
        sent = JSON.parse(init.body)
        assert.equal(init.headers.Authorization, 'Bearer ' + apiKey)
        assert.equal(init.headers['x-trace'], 'test')
        return demoFetch(url, init)
      },
    },
    request,
    { body },
  )
  assert.deepEqual(sent, body)
  assert.deepEqual(trace.request, prepareRequest(client, request, body))
  assert.equal(trace.status, 200)
  assert.equal(trace.result.reply.status, 'ok')
  assert.match(trace.result.reply.response, /What's up/)
  assert.equal(trace.events.length, 0)
  assert.ok(!JSON.stringify(trace).includes(apiKey))
  for (const lang of ['curl', 'javascript', 'python']) {
    const code = snippet(trace.request, lang)
    assert.ok(code.includes('MODEL_API_KEY') && !code.includes(apiKey) && code.includes('extra'))
  }
  assert.throws(() => prepareRequest(client, input, []), /JSON/)
  assert.throws(() => prepareRequest(client, { ...input, extraBody: { messages: [] } }), /冲突/)
  assert.equal(prepareRequest(client, { ...input, extraBody: { top_p: 0.2 } }).body.top_p, 0.2)
})
test('脱敏 HTTP 错误、响应头、截断标记和失败响应', async () => {
  const trace = await debugRequest(
    {
      ...client,
      send: async () =>
        Response.json(
          { error: apiKey, api_key: 'another-secret' },
          {
            status: 429,
            headers: { 'Retry-After': '2', 'set-cookie': 'another-secret', 'x-echo': apiKey },
          },
        ),
    },
    input,
  )
  assert.equal(trace.status, 429)
  assert.match(trace.error, /429.*2 秒/)
  assert.doesNotMatch(JSON.stringify(trace), /test-key-private|another-secret/)
  const huge = await debugRequest(
    { ...client, send: async () => new Response('x'.repeat(1100000), { status: 500 }) },
    input,
  )
  assert.equal(huge.raw.length, 1024 * 1024)
  assert.equal(huge.truncated, true)
  const broken = await debugRequest(
    {
      ...client,
      send: async () =>
        new Response('data: {"choices":[]}\n\n', {
          headers: { 'Content-Type': 'text/event-stream' },
        }),
    },
    input,
  )
  assert.equal(broken.result.reply.status, 'invalid_response')
  assert.ok(broken.error)
})
test('拒绝覆盖受控字段、本地目标失效时禁止回退到直连', () => {
  for (const key of [
    'Authorization',
    'X-Api-Key',
    'Host',
    'Proxy-Authorization',
    'cookie',
    'Content-Type',
    'X-ModelKit-Auth',
    'origin',
  ]) {
    assert.throws(() => validateHeaders({ [key]: 'hello' }))
  }
  assert.throws(() => validateHeaders({ 'X-Id': 'hello\nworld' }))
  assert.throws(() => clientOptions({ localId: 'gone', baseUrl }), /本地服务/)
})
test('分段请求和异步迭代器覆盖正文、用量、工具与中止', async () => {
  const sdk = createModelClient(client)
  const call = sdk.prepare(input)
  const res = await sdk.send(call)
  const parsed = await sdk.parse(call, res)
  const events = await Array.fromAsync(sdk.stream(input))
  assert.deepEqual(events.at(-1), { type: 'finish', result: parsed })
  assert.equal(events.at(-2).type, 'usage')
  assert.equal(
    events
      .filter((e) => e.type === 'text')
      .map((e) => e.text)
      .join(''),
    parsed.reply.response,
  )
  const tools = [{ name: 'foo', description: 'test', parameters: { type: 'object' } }]
  const calls = await Array.fromAsync(sdk.stream({ ...input, tools }))
  assert.equal(calls[0].type, 'tool-call')
  const aborted = await Array.fromAsync(sdk.stream(input, { signal: AbortSignal.abort() }))
  assert.equal(aborted[0].type, 'error')
  assert.equal(aborted[0].error.name, 'AbortError')
})
for (const api of ['openai-chat', 'openai-responses', 'anthropic', 'gemini']) {
  test(api + ' 演示传输和诊断使用同一解析路径', async () => {
    const events = []
    const trace = await debugRequest(
      client,
      { ...input, config: { ...config, api } },
      { onEvent: (e) => events.push(e) },
    )
    assert.equal(trace.result.reply.status, 'ok')
    assert.equal(trace.result.stream, true)
    assert.equal(trace.error, undefined)
    assert.ok(trace.durationMs >= trace.firstTokenMs)
    assert.ok(trace.events.length >= 2)
    assert.deepEqual(trace.events, events)
    assert.doesNotMatch(JSON.stringify(trace), /test-key-private/)
    assert.match(trace.raw, /data: /)
    const controller = new AbortController()
    const stopped = await debugRequest(
      client,
      { ...input, config: { ...config, api } },
      { signal: controller.signal, onTextDelta: () => controller.abort() },
    )
    assert.match(stopped.error, /取消/)
  })
}
