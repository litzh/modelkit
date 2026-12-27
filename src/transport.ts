import { ensure } from './utility.ts'
import { requestUrl, type ApiProtocol } from './config.ts'
export class NetworkError extends Error {
  constructor() {
    super('模型接口请求失败')
    this.name = 'NetworkError'
  }
}

export class RequestError extends Error {
  get kind() {
    if (this.code === 401 || this.code === 403) return 'authentication'
    if (this.code === 429) return 'rate_limit'
    if (this.code >= 500) return 'server'
    return 'http'
  }

  code: number
  delay: number
  constructor(code: number, delay = 0) {
    super('HTTP ' + code)
    this.code = code
    this.delay = delay
  }
}
export async function* sse(response: Response) {
  const reader = response.body!.getReader(),
    decode = new TextDecoder()
  let pending = '',
    n = 0
  try {
    while (true) {
      const next = await reader.read()
      n += next.value?.length ?? 0
      ensure(n < 32 * 1024 * 1024, '流过长')
      pending += decode.decode(next.value, { stream: !next.done })
      const lines = pending.split(/\r?\n/)
      pending = next.done ? '' : lines.pop()!
      for (const line of lines)
        if (line.startsWith('data:') && line.slice(5).trim()) yield line.slice(5).trim()
      if (next.done) return
    }
  } finally {
    await reader.cancel().catch(() => {})
  }
}
/** The SDK owns authorization, routing, framing and browser-controlled headers. */
export function validateHeaders(input: Record<string, string> = {}) {
  const clean: Record<string, string> = {}
  ensure(input && typeof input === 'object' && !Array.isArray(input), '请求头必须为键值对象')
  for (const [name, value] of Object.entries(input)) {
    ensure(
      /^[a-zA-Z][a-zA-Z0-9_-]{0,95}$/.test(name) &&
        !/^(?:cookie2?|host|content-type|content-length|connection|keep-alive|origin|referer|transfer-encoding|upgrade|forwarded|te|trailer|via|set-cookie|user-agent|accept-encoding|expect|anthropic-version|anthropic-dangerous-direct-browser-access)$/i.test(
          name,
        ) &&
        !/(?:auth|credential|secret|api[-_]?key|token|password|signature|^proxy-|^sec-|^x-forwarded-|^x-modelkit-)/i.test(
          name,
        ),
      '不允许设置请求头 ' + name,
    )
    ensure(
      typeof value === 'string' && /^[\x20-\x7e]{0,4096}$/.test(value),
      '请求头值必须是单行可打印 ASCII',
    )
    ensure(!Object.hasOwn(clean, name.toLowerCase()), '自定义请求头重复')
    clean[name.toLowerCase()] = value.trim()
  }
  return clean
}

export function providerHeaders(api: ApiProtocol, key: string, extra?: Record<string, string>) {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...validateHeaders(extra),
  }
  if (api === 'anthropic') {
    headers['anthropic-version'] = '2023-06-01'
    headers['anthropic-dangerous-direct-browser-access'] = 'true'
    if (key) headers['x-api-key'] = key
  } else if (api === 'gemini') {
    if (key) headers['x-goog-api-key'] = key
  } else if (key) headers.Authorization = 'Bearer ' + key
  return headers
}

export async function postProvider(
  url: string,
  api: ApiProtocol,
  model: string,
  stream: boolean,
  key: string,
  body: unknown,
  signal: AbortSignal,
  send: typeof fetch,
) {
  const target = requestUrl(url, api, model, stream)
  const headers = providerHeaders(api, key)
  const res = await send(target, {
    method: 'POST',
    headers,
    referrerPolicy: 'no-referrer',
    credentials: 'omit',
    redirect: 'error',
    cache: 'no-store',
    body: JSON.stringify(body),
    signal,
  })
  if (!res.ok) {
    await res.body?.cancel().catch(() => {})
    throw new RequestError(res.status, Math.min(60, Number(res.headers.get('Retry-After')) || 0))
  }
  return res
}
