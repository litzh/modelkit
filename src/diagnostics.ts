import {
  createModelClient,
  prepareCall,
  type ClientOptions,
  type ModelRequest,
  type ModelResponse,
  type RequestOptions,
  type Call,
} from './client.ts'
import { endpoint, requestUrl } from './config.ts'
import { providerHeaders, RequestError } from './transport.ts'
import { ensure } from './utility.ts'

/** A relay may authenticate upstream without exposing a credential to the client. */
export interface DebugClientOptions extends ClientOptions {
  serverHasKey?: boolean
}
export interface RequestPreview {
  url: string
  headers: Record<string, string>
  body: Record<string, unknown>
}
export interface DebugEvent {
  ms: number
  data: string
}
export interface DebugOptions extends RequestOptions {
  body?: Record<string, unknown>
  onEvent?: (event: DebugEvent) => void
}
export interface DebugRecord {
  request: RequestPreview
  status?: number
  headers: Record<string, string>
  raw: string
  events: DebugEvent[]
  result?: ModelResponse
  durationMs: number
  firstTokenMs?: number
  error?: string
  truncated: boolean
}

const hidden = '[REDACTED]'
const sensitive =
  /^(?:.*authorization|.*[-_](?:auth|security|access)[-_]?token|(?:proxy-)?authenticate|set-cookie|cookie|.*api[-_]?key|(?:access|refresh|auth|id|bearer)[-_]?token|token|password|.*secret|x-modelkit|x-session-id)$/i
export function redact<T>(value: T, key = ''): T {
  const scrub = (text: string) =>
    (key ? text.replaceAll(key, hidden) : text)
      .replace(/(Bearer\s+)[^\s"',;}]+/gi, '$1' + hidden)
      .replace(
        /("(?:api[-_]?key|authorization|x-api-key|password|secret|access_token)"\s*:\s*")([^"]*)/gi,
        '$1' + hidden,
      )
  function clean(entry: unknown): unknown {
    if (typeof entry === 'string') return scrub(entry)
    if (Array.isArray(entry)) return entry.map(clean)
    if (!entry || typeof entry !== 'object') return entry
    return Object.fromEntries(
      Object.entries(entry).map(([k, v]) => [scrub(k), sensitive.test(k) ? hidden : clean(v)]),
    )
  }
  return clean(value) as T
}

function rawCall(input: ModelRequest, body: Record<string, unknown>, max?: number): Call {
  ensure(body && typeof body === 'object' && !Array.isArray(body), '请求体须为 JSON 对象')
  // Use exactly the supplied wire payload, independent of unsaved message edits.
  const base = prepareCall({ config: input.config, messages: [{ role: 'user', content: '' }] }, max)
  const names: string[] = []
  for (const t of Array.isArray(body.tools) ? body.tools : []) {
    const declarations = t?.functionDeclarations ?? [t?.function ?? t]
    if (Array.isArray(declarations))
      for (const fn of declarations) if (typeof fn?.name === 'string') names.push(fn.name)
  }
  return {
    ...base,
    body,
    names,
    allow: !!names.length,
    stream: base.api === 'gemini' ? base.stream : body.stream === true,
  }
}

function preview(client: DebugClientOptions, call: Call): RequestPreview {
  const url = requestUrl(
    endpoint(client.baseUrl, call.api, call.model),
    call.api,
    call.model,
    call.stream,
  )
  const headers = providerHeaders(
    call.api,
    client.serverHasKey ? hidden : (client.apiKey ?? ''),
    client.headers,
  )
  if (client.serverHasKey) delete headers['anthropic-dangerous-direct-browser-access']
  return redact({ url, headers, body: call.body }, client.apiKey)
}
export function prepareRequest(
  client: DebugClientOptions,
  input: ModelRequest,
  body?: Record<string, unknown>,
) {
  return preview(client, body !== undefined ? rawCall(input, body) : prepareCall(input))
}

// Diagnostics are opt-in. Observe a bounded prefix while the protocol parser
// consumes the original byte stream, without cloning an unbounded response.
const limit = 1024 * 1024
export async function debugRequest(
  client: DebugClientOptions,
  input: ModelRequest,
  options: DebugOptions = {},
): Promise<DebugRecord> {
  const call =
    options.body !== undefined
      ? rawCall(input, options.body, options.maxCalls)
      : prepareCall(input, options.maxCalls)
  const record: DebugRecord = {
    request: preview(client, call),
    headers: {},
    raw: '',
    events: [],
    durationMs: 0,
    truncated: false,
  }
  const key = client.apiKey ?? ''
  const start = performance.now()
  const elapsed = () => Math.round((performance.now() - start) * 10) / 10
  const deadline = AbortSignal.timeout(call.timeout * 1000)
  const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline
  const decoder = new TextDecoder()
  let raw = '',
    remaining = limit,
    pending = '',
    streaming = false
  function observe(text: string) {
    raw += text
    if (!streaming) return
    pending += text
    if (!pending.includes('\n')) return
    const rows = pending.split('\n')
    pending = rows.pop()!
    for (const line of rows) {
      if (!line.startsWith('data:')) continue
      if (record.events.length >= 4096) {
        record.truncated = true
        break
      }
      const payload = line.slice(5).trim()
      if (!payload) continue
      const event = { ms: elapsed(), data: cleanBody(payload, key) }
      record.events.push(event)
      options.onEvent?.({ ...event })
    }
  }
  function capture(bytes: Uint8Array) {
    if (bytes.length > remaining) record.truncated = true
    if (!remaining) return
    const part = bytes.subarray(0, remaining)
    remaining -= part.length
    observe(decoder.decode(part, { stream: true }))
  }
  const send: typeof fetch = async (url, init) => {
    const res = await (client.send ?? fetch)(url, init)
    record.status = res.status
    record.headers = redact(Object.fromEntries(res.headers), key)
    if (!res.body) return res
    streaming = res.headers.get('content-type')?.includes('text/event-stream') ?? false
    if (!res.ok) {
      const reader = res.body.getReader()
      try {
        while (remaining > 0) {
          const item = await reader.read()
          if (item.done) break
          capture(item.value)
        }
        if (!remaining) record.truncated = true
      } finally {
        void reader.cancel().catch(() => {})
      }
      return new Response(null, { status: res.status, headers: res.headers })
    }
    return new Response(
      res.body.pipeThrough(
        new TransformStream<Uint8Array, Uint8Array>({
          transform(bytes, controller) {
            capture(bytes)
            controller.enqueue(bytes)
          },
        }),
      ),
      { headers: res.headers, status: res.status },
    )
  }
  try {
    const sdk = createModelClient({ ...client, send })
    const res = await sdk.send(call, signal)
    const result = await sdk.parse(call, res, {
      signal,
      onTextDelta(text) {
        if (text) record.firstTokenMs ??= elapsed()
        options.onTextDelta?.(text)
      },
    })
    record.result = redact(result, key)
    const status = result.reply.status
    if (status !== 'ok' && status !== 'tool_calls')
      record.error = {
        invalid_response: '响应不符合所选协议，或事件流未完整结束',
        truncated: '模型输出被截断',
        empty_response: '未收到有效内容',
        tool_call: '工具名、调用标识、参数或数量不符合声明',
      }[status]
  } catch (e) {
    record.error = deadline.aborted
      ? '请求超时'
      : signal.aborted
        ? '已取消请求'
        : e instanceof RequestError
          ? 'HTTP ' + e.code + ' · ' + e.kind + (e.delay ? ' · 建议等待 ' + e.delay + ' 秒' : '')
          : '请求未完成，请检查服务地址、网络和浏览器跨域限制'
  } finally {
    observe(decoder.decode())
    if (pending) observe('\n')
    record.raw = streaming
      ? raw
          .split('\n')
          .map((line) =>
            line.startsWith('data:')
              ? 'data: ' + cleanBody(line.slice(5).trim(), key)
              : redact(line, key),
          )
          .join('\n')
      : cleanBody(raw, key)
    record.durationMs = elapsed()
  }
  return record
}

function cleanBody(text: string, key: string) {
  try {
    const value = JSON.parse(text)
    const formatted = JSON.stringify(redact(value, key))
    return formatted === JSON.stringify(value) ? redact(text, key) : formatted
  } catch {
    return redact(text, key)
  }
}
