import { z } from 'zod'
import { endpoint, modelConfigSchema, type ApiProtocol, type ModelConfig } from './config.ts'
import type { LocalTarget } from './local.ts'
import { RequestError, providerHeaders, validateHeaders } from './transport.ts'

export interface Connection {
  id: string
  name: string
  baseUrl: string
  defaultApi?: ApiProtocol
  apiKey?: string
  headers?: Record<string, string>
  localId?: string
  localTarget?: LocalTarget
  hasKey?: boolean
  demo?: boolean
}
export interface Profile {
  id: string
  name: string
  connectionId: string
  config: ModelConfig
  inputPrice?: number
  outputPrice?: number
  extraBody?: Record<string, unknown>
}
export interface ConnectionBook {
  connections: Connection[]
  profiles: Profile[]
}

export const protocolLabels: Record<ApiProtocol, string> = {
  'openai-chat': 'OpenAI Chat',
  'openai-responses': 'OpenAI Responses',
  anthropic: 'Anthropic Messages',
  gemini: 'Gemini',
}
export const protocols = Object.keys(protocolLabels) as ApiProtocol[]

const id = z.string().trim().min(1).max(128)
const label = z.string().trim().min(1).max(160)
const connectionSchema = z.object({
  id,
  name: label,
  baseUrl: z.string().trim().min(1).max(4096),
  apiKey: z.string().max(8192).optional(),
  defaultApi: z
    .enum(['openai-chat', 'openai-responses', 'anthropic', 'gemini'])
    .default('openai-chat'),
  headers: z.record(z.string(), z.string()).optional(),
  localId: id.optional(),
})
const profileSchema = z.object({
  id,
  name: label,
  connectionId: id,
  config: modelConfigSchema,
  inputPrice: z.number().nonnegative().optional(),
  outputPrice: z.number().nonnegative().optional(),
  extraBody: z.record(z.string(), z.unknown()).optional(),
})

function rejectKeyLeak(key: string | undefined, value: unknown) {
  if (!key) return
  // Match individual fields to avoid accidental matches on serialized property names.
  const matches = (v: unknown): boolean =>
    typeof v === 'string'
      ? v.includes(key)
      : !!v && typeof v === 'object' && Object.entries(v).some(([k, x]) => k === key || matches(x))
  if (matches(value)) throw Error('请只在 API Key 栏填写密钥。')
}

export function validateConnection(raw: unknown): Connection {
  const parsed = connectionSchema.safeParse(raw)
  if (!parsed.success) throw Error('请填写连接名称、服务地址和有效参数。')
  const { apiKey, ...data } = parsed.data
  if (apiKey && /[\s\x00-\x1f\x7f]/u.test(apiKey)) throw Error('密钥中不能有空白或控制字符。')
  try {
    endpoint(data.baseUrl, data.defaultApi)
  } catch {
    throw Error('请填写不带凭据、查询参数或片段的 HTTPS 地址。本机可用 HTTP。')
  }
  rejectKeyLeak(apiKey, data)
  if (data.headers) {
    if (data.localId && Object.keys(data.headers).length)
      throw Error('本地服务的扩展请求头请在服务端配置。')
    try {
      data.headers = validateHeaders(data.headers)
    } catch {
      throw Error('扩展请求头不能包含凭据、受保护字段或非法字符。')
    }
  }
  return { ...data, ...(apiKey ? { apiKey } : {}) }
}

export function validateProfile(raw: unknown, service: Connection): Profile {
  const parsed = profileSchema.safeParse(raw)
  if (!parsed.success) throw Error('请检查预设名称、模型 ID、思考档位和数值参数。')
  if (parsed.data.connectionId !== service.id) throw Error('预设与所选连接不匹配。')
  const { api, model } = parsed.data.config
  endpoint(service.baseUrl, api, model)
  rejectKeyLeak(service.apiKey, parsed.data)
  return parsed.data
}

export function demoBook(): ConnectionBook {
  const connection: Connection = {
    id: 'demo',
    name: '离线演示',
    baseUrl: 'https://demo.invalid/v1',
    demo: true,
  }
  return {
    connections: [connection],
    profiles: ['chat', 'responses'].map((kind) => ({
      id: 'demo-' + kind,
      name: '演示 · ' + (kind === 'chat' ? 'Chat' : 'Responses'),
      connectionId: connection.id,
      config: modelConfigSchema.parse({ model: 'demo-' + kind, api: 'openai-' + kind }),
    })),
  }
}

// Only write allowlisted fields, never volatile relay handles or implicit secrets.
export function encodeBook(
  book: ConnectionBook,
  remember: ReadonlySet<string> = new Set(),
): string {
  const connections = book.connections.filter((c) => !c.demo).map((c) => validateConnection(c))
  const services = new Map(connections.map((c) => [c.id, c]))
  const profiles = book.profiles
    .filter((p) => p.connectionId !== 'demo')
    .map((p) => {
      const service = services.get(p.connectionId)
      if (!service) throw Error('模型预设缺少连接。')
      return validateProfile(p, service)
    })
  return JSON.stringify({
    connections: connections.map(({ apiKey, ...service }) => ({
      ...service,
      ...(apiKey && !service.localId && remember.has(service.id) ? { apiKey } : {}),
    })),
    profiles,
  })
}

export function decodeBook(text: string): ConnectionBook {
  const raw = JSON.parse(text)
  if (!Array.isArray(raw?.connections) || !Array.isArray(raw?.profiles))
    throw Error('连接记录格式异常。')
  const services = new Map<string, Connection>()
  for (const row of raw.connections) {
    const service = validateConnection(row)
    if (service.id === 'demo' || services.has(service.id)) throw Error('连接编号重复。')
    if (service.localId) delete service.apiKey
    services.set(service.id, service)
  }
  const profiles = new Map<string, Profile>()
  for (const row of raw.profiles) {
    const service = services.get(row?.connectionId)
    if (!service) throw Error('预设引用了未知连接。')
    const profile = validateProfile(row, service)
    if (profiles.has(profile.id) || profile.id.startsWith('demo-')) throw Error('预设编号重复。')
    profiles.set(profile.id, profile)
  }
  return { connections: [...services.values()], profiles: [...profiles.values()] }
}

export function modelListUrl(baseUrl: string, api: ApiProtocol) {
  const url = new URL(endpoint(baseUrl, api))
  const path =
    api === 'gemini'
      ? url.pathname.replace(/\/models(?:\/[^/]+)?$/, '')
      : url.pathname.replace(/\/(?:chat\/completions|messages|responses)$/, '')
  url.pathname = path.replace(/\/+$/, '') + '/models'
  return url.href
}

async function readList(response: Response) {
  const reader = response.body?.getReader()
  if (!reader) throw Error('模型列表为空。')
  let bytes = 0,
    result = ''
  const decoder = new TextDecoder()
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      bytes += value.length
      if (bytes > 2 * 1024 * 1024) throw Error('模型列表超过 2 MiB。')
      result += decoder.decode(value, { stream: true })
    }
  } finally {
    await reader.cancel().catch(() => {})
  }
  try {
    return JSON.parse(result + decoder.decode())
  } catch {
    throw Error('模型列表不是合法的 JSON。')
  }
}

export async function listModels(
  service: Pick<Connection, 'baseUrl' | 'apiKey' | 'headers' | 'localId' | 'demo'>,
  api: ApiProtocol,
  opts: { send?: typeof fetch; signal?: AbortSignal } = {},
): Promise<string[]> {
  opts.signal?.throwIfAborted()
  if ((service.demo || service.localId) && !opts.send) throw Error('缺少该连接对应的传输适配器。')
  const headers = new Headers(providerHeaders(api, service.apiKey ?? '', service.headers))
  headers.delete('content-type')
  const signal = opts.signal
    ? AbortSignal.any([opts.signal, AbortSignal.timeout(15000)])
    : AbortSignal.timeout(15000)
  const res = await (opts.send ?? fetch)(modelListUrl(service.baseUrl, api), {
    method: 'GET',
    headers,
    signal,
    credentials: 'omit',
    redirect: 'error',
    cache: 'no-store',
    referrerPolicy: 'no-referrer',
  })
  if (!res.ok) {
    await res.body?.cancel().catch(() => {})
    throw new RequestError(res.status)
  }
  const data = await readList(res)
  const entries: unknown = data?.data ?? data?.models
  if (!Array.isArray(entries)) throw Error('当前接口未返回模型列表，可手动填写模型 ID。')
  const names = new Set<string>()
  for (const item of entries) {
    const name = typeof item === 'string' ? item : (item?.id ?? item?.name)
    if (
      typeof name !== 'string' ||
      !name.trim() ||
      name.length > 160 ||
      /[\x00-\x1f\x7f]/.test(name)
    )
      continue
    if (service.apiKey && name.includes(service.apiKey)) continue
    names.add(api === 'gemini' ? name.replace(/^models\//, '') : name)
  }
  return [...names].sort()
}
