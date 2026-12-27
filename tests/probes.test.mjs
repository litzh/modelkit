import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createModelClient } from '../dist/client.js'
import {
  decodeBook,
  demoBook,
  encodeBook,
  listModels,
  modelListUrl,
  protocols,
  validateConnection,
  validateProfile,
} from '../dist/connections.js'
import { clientOptions } from '../dist/session.js'
import { probeModel, probeIds, estimateRequests } from '../dist/probes.js'
import { RequestError } from '../dist/transport.js'

const apiKey = 'fake-secret-value'
const baseUrl = 'https://example.invalid/v1'
const service = {
  name: 'Test',
  id: 's1',
  baseUrl,
  apiKey,
  headers: { 'OpenAI-Project': 'test-project' },
}
const config = demoBook().profiles[0].config
const preset = { id: 'p1', name: 'my preset', connectionId: service.id, config }
const book = { connections: [service], profiles: [preset] }

test('service and preset persistence requires per-service key consent', () => {
  const raw = encodeBook(book)
  assert(!raw.includes(apiKey))
  const restored = decodeBook(raw)
  assert.deepEqual(restored.profiles, [preset])
  assert.deepEqual(restored.connections[0].headers, { 'openai-project': 'test-project' })
  assert.equal(service.apiKey, apiKey)
  const remembered = decodeBook(encodeBook(book, new Set([service.id])))
  assert.equal(remembered.connections[0].apiKey, apiKey)
  assert(!encodeBook(remembered).includes(apiKey))
  const local = {
    ...service,
    headers: undefined,
    localId: 'local',
    localTarget: { id: 'local', token: 'session-only' },
  }
  const encoded = encodeBook({ ...book, connections: [local] }, new Set([local.id]))
  assert(!encoded.includes(apiKey))
  assert(!encoded.includes('session-only'))
  assert.throws(() => clientOptions(decodeBook(encoded).connections[0]))
  assert.deepEqual(decodeBook(encodeBook(demoBook())), { connections: [], profiles: [] })
})

test('persistent configuration rejects credential fields, duplicate identities and untrusted URLs', () => {
  for (const field of ['authorization', 'X-Api-Key', 'Cookie', 'X-Forwarded-Host']) {
    assert.throws(() => validateConnection({ ...service, headers: { [field]: 'test' } }))
  }
  assert.throws(() => validateConnection({ ...service, headers: { 'X-Public': apiKey } }))
  assert.throws(() => validateConnection({ ...service, localId: 'local' }))
  assert.throws(() => validateProfile({ ...preset, extraBody: { nested: [apiKey] } }, service))
  assert.throws(() => validateProfile({ ...preset, connectionId: 'other' }, service))
  assert.throws(() => validateProfile({ ...preset, outputPrice: -1 }, service))
  assert.throws(() => decodeBook(JSON.stringify({ ...book, connections: [service, service] })))
  assert.throws(() => decodeBook(JSON.stringify({ ...book, profiles: [preset, preset] })))
  for (const address of [
    'http://example.invalid',
    'https://user:pw@example.invalid',
    baseUrl + '?key=test',
  ]) {
    assert.throws(() => validateConnection({ ...service, baseUrl: address }))
  }
})

test('model listing respects protocol path, authorization, abort, size limit and manual fallback', async () => {
  assert.equal(modelListUrl(baseUrl + '/chat/completions', 'openai-chat'), baseUrl + '/models')
  assert.equal(modelListUrl(baseUrl + '/responses', 'openai-responses'), baseUrl + '/models')
  assert.equal(modelListUrl(baseUrl + '/messages', 'anthropic'), baseUrl + '/models')
  assert.equal(
    modelListUrl(baseUrl + '/models/example:generateContent', 'gemini'),
    baseUrl + '/models',
  )
  assert.equal(
    modelListUrl('https://generativelanguage.googleapis.com', 'gemini'),
    'https://generativelanguage.googleapis.com/v1beta/models',
  )
  for (const api of protocols) {
    const models = await listModels(service, api, {
      send: async (url, init) => {
        assert.equal(url, baseUrl + '/models')
        assert.equal(init.method, 'GET')
        assert.equal(init.redirect, 'error')
        assert.equal(init.credentials, 'omit')
        const headers = new Headers(init.headers)
        assert.equal(headers.get('openai-project'), 'test-project')
        if (api === 'gemini') assert.equal(headers.get('x-goog-api-key'), apiKey)
        else if (api === 'anthropic') assert.equal(headers.get('x-api-key'), apiKey)
        else assert.equal(headers.get('authorization'), 'Bearer ' + apiKey)
        return Response.json(
          api === 'gemini'
            ? { models: [{ name: 'models/one' }, { name: 'models/two' }] }
            : { data: [{ id: 'two' }, { id: 'one' }, { id: 'one' }, undefined, { id: apiKey }] },
        )
      },
    })
    assert.deepEqual(models, ['one', 'two'])
  }
  await assert.rejects(listModels({ ...service, localId: 'local' }, 'openai-chat'))
  await assert.rejects(
    listModels(service, 'openai-chat', { send: async () => new Response(apiKey, { status: 401 }) }),
    { message: 'HTTP 401' },
  )
  await assert.rejects(
    listModels(service, 'openai-chat', {
      send: async () => new Response('x'.repeat(2 * 1024 * 1024 + 1)),
    }),
    /2 MiB/,
  )
  await assert.rejects(
    listModels(service, 'openai-chat', {
      signal: AbortSignal.abort(),
      send: async () => assert.fail(),
    }),
    { name: 'AbortError' },
  )
})

test('all capability probes complete through the offline transport for every protocol', async () => {
  const demo = demoBook()
  const client = createModelClient(clientOptions(demo.connections[0]))
  assert.equal(estimateRequests(probeIds), probeIds.length + 1)
  await Promise.all(
    protocols.map(async (api) => {
      const rows = await Promise.all(
        probeIds.map((id) => probeModel(client, { ...config, api }, id)),
      )
      for (const row of rows) {
        assert.equal(
          row.status,
          row.id === 'thinking' ? 'accepted' : 'passed',
          api + ' ' + row.id + ' ' + row.detail,
        )
        assert.equal(row.requests, row.id === 'roundtrip' ? 2 : 1)
      }
    }),
  )
})

test('tool roundtrip reuses the wire identifier and never exposes the provider response', async () => {
  const wire = []
  const client = createModelClient({
    baseUrl,
    apiKey,
    send: async (_url, init) => {
      const body = JSON.parse(init.body)
      wire.push(body)
      const call = {
        id: 'wire-42',
        type: 'function',
        function: { name: 'modelkit_probe', arguments: '{}' },
      }
      const message =
        wire.length === 1
          ? { role: 'assistant', content: '', tool_calls: [call] }
          : { role: 'assistant', content: 'MK-6248' }
      return Response.json({
        choices: [{ message, finish_reason: wire.length === 1 ? 'tool_calls' : 'stop' }],
      })
    },
  })
  const extra = { custom: 'non-sensitive' }
  const row = await probeModel(client, { ...config, stream: false }, 'roundtrip', undefined, extra)
  assert.equal(row.status, 'passed')
  assert.equal(row.requests, 2)
  assert.equal(wire[1].messages.at(-1).tool_call_id, 'wire-42')
  assert.match(wire[1].messages.at(-1).content, /MK-6248/)
  assert(wire.every((r) => r.custom === extra.custom))
  assert(!JSON.stringify(row).includes('MK-6248'))
})

test('HTTP failures, absent evidence and unsupported methods have distinct outcomes', async () => {
  const ok = { reply: { status: 'ok', response: apiKey }, usage: { input: 1, output: null } }
  const client = { generate: async () => ok }
  for (const [id, status] of Object.entries({
    stream: 'accepted',
    usage: 'unverified',
    json: 'unverified',
    roundtrip: 'unverified',
    text: 'passed',
    cancel: 'unverified',
  })) {
    const row = await probeModel(client, config, id)
    assert.equal(row.status, status, id)
    assert(!JSON.stringify(row).includes(apiKey))
  }
  const invalid = {
    reply: { status: 'tool_calls', calls: [{ name: 'modelkit_probe', arguments: '{"x":2}' }] },
  }
  const bad = await probeModel({ generate: async () => invalid }, config, 'roundtrip')
  assert.equal(bad.status, 'unverified')
  assert.equal(bad.requests, 1)
  for (const [error, status] of [
    [new RequestError(400), 'error'],
    [new RequestError(415), 'unsupported'],
    [new Error(apiKey), 'error'],
  ]) {
    const row = await probeModel(
      {
        generate: async () => {
          throw error
        },
      },
      config,
      'text',
    )
    assert.equal(row.status, status)
    assert(!JSON.stringify(row).includes(apiKey))
  }
})

test('external cancellation propagates instead of passing the cancel probe', async () => {
  const external = new AbortController()
  const client = {
    generate: async (_input, { signal }) => {
      external.abort()
      signal.throwIfAborted()
    },
  }
  await assert.rejects(probeModel(client, config, 'cancel', external.signal), {
    name: 'AbortError',
  })
  await assert.rejects(probeModel(client, config, 'text', external.signal), { name: 'AbortError' })
})
