import { z } from 'zod'
import { apiProtocolSchema, endpoint, requestUrl, type ApiProtocol } from '../config.ts'
import { modelListUrl } from '../connections.ts'
import { validateHeaders } from '../transport.ts'
import type { LocalTarget } from '../local.ts'

// User-supplied destinations are checked for equality only. The outgoing URL is
// always reconstructed from the operator's configuration and SDK protocol rules.
const id = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/)
const headerValue = z
  .string()
  .max(8192)
  .regex(/^[\x20-\x7e]*$/)
const fields = z.record(z.string().max(128), headerValue)
const target = z.strictObject({
  id,
  name: z.string().trim().min(1).max(100),
  baseUrl: z.string().max(2048),
  keyEnv: z
    .string()
    .regex(/^[a-zA-Z_][a-zA-Z0-9_]*$/)
    .optional(),
  headers: fields.optional(),
})
export const serverConfig = z.strictObject({ targets: z.array(target) })
export type TargetConfig = z.infer<typeof target>
interface Target {
  info: LocalTarget
  key?: string
  headers: Record<string, string>
}

const extension = new Set([
  'openai-organization',
  'openai-project',
  'anthropic-beta',
  'x-goog-user-project',
])
const authHeaders = new Set(['authorization', 'x-api-key', 'x-goog-api-key'])
const forbidden =
  /^(?:x-(?:forwarded|original|real-ip|rewrite|http-method|method-override|modelkit)|proxy-|sec-)/i

export function configure(targets: TargetConfig[], env: NodeJS.ProcessEnv) {
  const cfg = serverConfig.safeParse({ targets })
  if (!cfg.success) throw Error('请检查本地服务的上游配置字段')
  const map = new Map<string, Target>()
  for (const item of cfg.data.targets) {
    const { id, name, keyEnv } = item
    if (map.has(id)) throw Error('重复的上游 ID')
    let baseUrl: string
    try {
      const url = new URL(item.baseUrl)
      endpoint(item.baseUrl)
      if (
        !/^https?:\/\/[^/]/i.test(item.baseUrl) ||
        /[\s?#\\]|%(?:25|2e|2f|5c)|\/\.{1,2}(?:\/|$)/i.test(item.baseUrl)
      )
        throw Error()
      baseUrl = url.href.replace(/\/+$/, '')
    } catch {
      throw Error('无效的上游地址，仅允许 HTTPS 或明确指定的本机 HTTP 服务')
    }
    const key = keyEnv ? env[keyEnv] : undefined
    if (keyEnv && (!key || !/^[\x21-\x7e]{1,4096}$/.test(key)))
      throw Error('请为上游 ' + id + ' 设置有效的密钥环境变量')
    const headers: Record<string, string> = {}
    for (const [field, value] of Object.entries(validateHeaders(item.headers ?? {}))) {
      const k = field.toLowerCase()
      if (
        (!extension.has(k) && !/^x-[a-z0-9-]+$/.test(k)) ||
        forbidden.test(k) ||
        authHeaders.has(k) ||
        k in headers
      )
        throw Error('不支持该上游自定义请求头')
      headers[k] = value
    }
    map.set(id, { info: { id, name, baseUrl, hasKey: Boolean(key) }, key, headers })
  }
  return map
}

const packet = z.strictObject({
  id,
  api: apiProtocolSchema,
  url: z.string().max(4096),
  method: z.enum(['POST', 'GET']),
  headers: fields,
  body: z.string().optional(),
})

function resolved(base: string, api: ApiProtocol, input: string, list: boolean) {
  if (list) return modelListUrl(base, api)
  const normalized = endpoint(base, api)
  if (api !== 'gemini') return normalized
  const match = input.match(
    /\/models\/([a-zA-Z0-9_][a-zA-Z0-9._-]{0,159}):(streamGenerateContent|generateContent)(?:\?alt=sse)?$/,
  )
  if (!match) throw Error()
  return requestUrl(normalized, api, match[1], match[2] === 'streamGenerateContent')
}

export function prepare(data: unknown, targets: Map<string, Target>) {
  const packetResult = packet.safeParse(data)
  if (!packetResult.success) throw Error()
  const { id, api, url, method, headers: raw, body } = packetResult.data
  const provider = targets.get(id)
  if (!provider) throw Error()
  const target = resolved(provider.info.baseUrl, api, url, method === 'GET')
  if (url !== target) throw Error()
  const headers = new Headers(provider.headers)
  const keyHeader =
    api === 'gemini' ? 'x-goog-api-key' : api === 'anthropic' ? 'x-api-key' : 'authorization'
  const bearer = keyHeader === 'authorization'
  let key = provider.key
  for (const [k, value] of Object.entries(raw)) {
    if (k !== k.toLowerCase()) throw Error()
    if (k === keyHeader && !provider.key) {
      if (bearer && !value.startsWith('Bearer ')) throw Error()
      key = bearer ? value.slice(7) : value
      if (!/^[\x21-\x7e]{1,4096}$/.test(key)) throw Error()
    } else if (extension.has(k) && !headers.has(k)) headers.set(k, value)
    else if (
      k === 'accept' ||
      k === 'content-type' ||
      (api === 'anthropic' &&
        ['anthropic-version', 'anthropic-dangerous-direct-browser-access'].includes(k))
    )
      continue
    else throw Error()
  }
  if (api === 'anthropic') headers.set('anthropic-version', '2023-06-01')
  if (key) headers.set(keyHeader, bearer ? 'Bearer ' + key : key)
  if (method === 'POST') {
    if (!body) throw Error()
    const json = JSON.parse(body)
    if (!json || typeof json !== 'object' || Array.isArray(json)) throw Error()
    headers.set('content-type', 'application/json')
  } else if (body !== undefined) throw Error()
  return { target, method, body, headers, key }
}
