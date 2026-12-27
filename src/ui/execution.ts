import type { Connection, Profile } from '../connections.ts'
import {
  debugRequest,
  prepareRequest,
  redact,
  type DebugRecord,
  type DebugEvent,
} from '../diagnostics.ts'
import { clientOptions } from '../session.ts'
import { object, jsonBody, modelRequest, estimate, textOf, type Draft, type Raw } from './draft.ts'
import type { ModelRequest } from '../client.ts'

export interface Snapshot {
  id: number
  stamp: number
  profile: Profile
  title: string
  draft: Draft
  raw?: Raw
  record?: DebugRecord
  error?: string
  cost?: string
}
export interface Streaming {
  events: DebugEvent[]
  text: string
}

function noEmbeddedSecrets(value: unknown, keys: string[]) {
  if (typeof value === 'string' && keys.some((key) => value.includes(key)))
    throw Error('请求内容包含连接密钥，请只在 API Key 字段中填写。')
  if (value && typeof value === 'object')
    for (const [name, child] of Object.entries(value)) {
      if (keys.includes(name)) throw Error('请求字段中包含连接密钥')
      noEmbeddedSecrets(child, keys)
    }
}

export function prepareInput(
  connection: Connection,
  profile: Profile,
  draft: Draft,
  raw: Raw | undefined,
  connections: Connection[],
) {
  if (raw && raw.api !== profile.config.api)
    throw Error('原始请求与当前协议不匹配。请恢复原协议，或从消息重新生成请求。')
  const body = raw ? jsonBody(raw.text) : undefined
  const keys = connections.flatMap((c) => (c.apiKey ? [c.apiKey] : []))
  const request: ModelRequest = body
    ? { messages: [{ role: 'user', content: '' }], config: profile.config }
    : modelRequest(draft, profile)
  noEmbeddedSecrets(body ?? request, keys)
  const client = clientOptions(connection)
  const preview = prepareRequest(client, request, body)
  return { preview, request, body, client }
}

// Keep history in memory, separate from credential-bearing connection objects.
export function snapshot(
  id: number,
  profile: Profile,
  draft: Draft,
  raw: Raw | undefined,
  connections: Connection[],
): Snapshot {
  const keys = connections.flatMap((c) => (c.apiKey ? [c.apiKey] : []))
  const safeRaw = raw
    ? { ...raw, text: JSON.stringify(redact(jsonBody(raw.text)), null, 2), base: '' }
    : undefined
  let result: Snapshot = redact({
    id,
    stamp: Date.now(),
    profile,
    draft,
    raw: safeRaw,
    title: raw ? '原始 JSON' : textOf(draft).slice(0, 100),
  })
  for (const key of keys) result = redact(result, key)
  return result
}

export function message(e: unknown, connections: Connection[]) {
  if (e instanceof SyntaxError) return 'JSON 语法有误，请检查引号、括号及逗号。'
  let text = e instanceof Error ? e.message : String(e)
  for (const c of connections) if (c.apiKey) text = text.replaceAll(c.apiKey, '[REDACTED]')
  return text
}

export async function runRequest(
  entry: Snapshot,
  connection: Connection,
  connections: Connection[],
  signal: AbortSignal,
  onUpdate: (stream: Streaming) => void,
  original: { draft: Draft; raw?: Raw; profile: Profile },
): Promise<Snapshot> {
  try {
    const { profile, draft, raw } = original
    const { client, request, body } = prepareInput(connection, profile, draft, raw, connections)
    let stream: Streaming = { events: [], text: '' }
    let text = ''
    const record = await debugRequest(client, request, {
      signal,
      body,
      onTextDelta(value) {
        text += value
        stream = {
          ...stream,
          text: connection.apiKey ? text.replaceAll(connection.apiKey, '[REDACTED]') : text,
        }
        onUpdate(stream)
      },
      onEvent(event) {
        if (stream.events.length >= 1000) return
        stream = { ...stream, events: [...stream.events, event] }
        onUpdate(stream)
      },
    })
    const usage = record.result?.usage
    const cost = usage ? estimate(profile, usage.input, usage.output) : undefined
    return { ...entry, record, cost, error: record.error }
  } catch (e) {
    return { ...entry, error: signal.aborted ? '已取消请求' : message(e, connections) }
  }
}

export function fieldsChanged(current: Record<string, unknown>, next: Record<string, unknown>) {
  function normalize(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(normalize)
    if (object(value))
      return Object.fromEntries(
        Object.keys(value)
          .sort()
          .map((key) => [key, normalize(value[key])]),
      )
    return value
  }
  return [...new Set([...Object.keys(current), ...Object.keys(next)])].filter(
    (k) => JSON.stringify(normalize(current[k])) !== JSON.stringify(normalize(next[k])),
  )
}
