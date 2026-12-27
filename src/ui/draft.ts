import type { ModelMessage, ModelRequest } from '../client.ts'
import type { ApiProtocol } from '../config.ts'
import type { Profile } from '../connections.ts'
import type { ModelContent, ModelTurn, ToolDefinition } from '../types.ts'

export interface Photo {
  name: string
  data: string
  mimeType: string
}
export interface Row {
  role: 'user' | 'assistant'
  text: string
  images?: Photo[]
  turns?: ModelTurn[]
  requestId?: number
}
export type Draft = { system: string; rows: Row[]; tools: string }
export type Raw = { text: string; base: string; api: ApiProtocol }
export const pretty = (value: unknown) => JSON.stringify(value, null, 2)
export const empty = (text = ''): Row => ({ role: 'user', text })
export const createDraft = (prompt = ''): Draft => ({
  system: '',
  rows: [empty(prompt)],
  tools: '',
})
export const exampleTool = {
  name: 'get_weather',
  description: '查询某座城市的天气',
  parameters: {
    type: 'object',
    properties: { city: { type: 'string', description: '城市名称' } },
    required: ['city'],
  },
}
export function object(value: unknown): value is Record<string, unknown> {
  return value != null && typeof value === 'object' && !Array.isArray(value)
}
export function jsonBody(text: string) {
  const body: unknown = JSON.parse(text)
  if (!object(body)) throw Error('原始请求必须是一个 JSON 对象')
  return body
}
export function definitions(text: string): ToolDefinition[] {
  if (!text.trim()) return []
  const list: unknown = JSON.parse(text)
  if (
    !Array.isArray(list) ||
    list.some(
      (t) =>
        !object(t) ||
        typeof t.name !== 'string' ||
        !t.name.trim() ||
        !object(t.parameters) ||
        typeof t.description !== 'string',
    )
  )
    throw Error('工具定义需要 JSON 数组，每项包含 name、description 和 parameters 对象')
  if (new Set(list.map((t) => t.name)).size !== list.length) throw Error('工具名不能重复')
  return list
}
export function modelRequest(draft: Draft, profile: Profile): ModelRequest {
  const messages: ModelMessage[] = []
  if (draft.system) messages.push({ role: 'system', content: draft.system })
  for (const row of draft.rows) {
    if (row.role === 'assistant') {
      messages.push({ role: 'assistant', content: row.text })
      continue
    }
    const content: ModelContent[] = row.text ? [{ type: 'text', text: row.text }] : []
    for (const { data, mimeType } of row.images ?? [])
      content.push({ type: 'image', data, mimeType })
    messages.push({ role: 'user', content: row.images?.length ? content : row.text })
    for (const turn of row.turns ?? []) messages.push({ role: 'tool', turn })
  }
  return {
    config: profile.config,
    messages,
    tools: definitions(draft.tools),
    extraBody: profile.extraBody,
  }
}
export function estimate(profile: Profile, input: number | null, output: number | null) {
  if (input == null || output == null || profile.inputPrice == null || profile.outputPrice == null)
    return
  return ((input * profile.inputPrice + output * profile.outputPrice) / 1e6).toFixed(6)
}
export function readImage(file: File): Promise<Photo> {
  if (!['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(file.type))
    throw Error('请使用 PNG、JPEG、WebP 或 GIF 图片')
  if (file.size > 8 * 1024 * 1024) throw Error('单张图片请控制在 8 MiB 以内')
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onerror = () => reject(Error('无法读取图片'))
    reader.onload = () =>
      resolve({ name: file.name, data: String(reader.result).split(',')[1], mimeType: file.type })
    reader.readAsDataURL(file)
  })
}

function parseContent(value: unknown): Pick<Row, 'text' | 'images'> {
  if (typeof value === 'string') return { text: value }
  if (!Array.isArray(value)) throw Error('无法将消息内容映射到文本或图片')
  const text: string[] = [],
    images: Photo[] = []
  for (const part of value) {
    if (typeof part?.text === 'string') {
      text.push(part.text)
      continue
    }
    const url = part?.image_url?.url ?? part?.image_url
    const match =
      typeof url === 'string' ? /^data:(image\/(?:png|jpeg|gif|webp));base64,(.+)$/.exec(url) : null
    const data = match?.[2] ?? part?.source?.data ?? part?.inlineData?.data
    const mimeType = match?.[1] ?? part?.source?.media_type ?? part?.inlineData?.mimeType
    if (typeof data !== 'string' || !/^image\/(png|jpeg|gif|webp)$/.test(mimeType))
      throw Error('此消息包含无法映射的内容块')
    images.push({ name: '图片 ' + (images.length + 1), data, mimeType })
  }
  return { text: text.join('\n'), images }
}

// Only import fields represented by our editor. Keep the original JSON separately.
export function extractMessages(
  body: Record<string, unknown>,
  api: ApiProtocol,
  original: Draft,
): Draft {
  const list =
    api === 'gemini' ? body.contents : api === 'openai-responses' ? body.input : body.messages
  let system = ''
  if (api === 'gemini' && object(body.systemInstruction))
    system = parseContent(body.systemInstruction.parts).text
  if (api === 'openai-responses' && typeof body.instructions === 'string')
    system = body.instructions
  if (api === 'anthropic' && body.system != null) system = parseContent(body.system).text
  const rows: Row[] = []
  const entries = typeof list === 'string' ? [{ role: 'user', content: list }] : list
  if (!Array.isArray(entries)) throw Error('找不到可编辑的消息数组')
  for (const item of entries) {
    if (item?.role === 'system' && rows.length === 0) {
      system = parseContent(item.content).text
      continue
    }
    const expected = rows.length % 2 ? 'assistant' : 'user'
    const role = item?.role === 'model' ? 'assistant' : item?.role
    if (role !== expected || item?.tool_calls)
      throw Error('消息模式需要用户与助手交替，无法直接导入工具调用历史')
    const content = parseContent(api === 'gemini' ? item.parts : item.content)
    if (role === 'assistant' && content.images?.length) throw Error('助手图片无法导入消息模式')
    rows.push({ role: expected, ...content })
  }
  if (rows.at(-1)?.role !== 'user') rows.push(empty())
  return { system, rows, tools: original.tools }
}

export function compact(value: unknown): string {
  return (
    JSON.stringify(
      value,
      (_k, v) =>
        typeof v === 'string' && v.length > 1600
          ? v.slice(0, 800) + ' … [' + v.length + ' 字符，已折叠]'
          : v,
      2,
    ) ?? ''
  )
}
export function textOf(draft: Draft) {
  const row = draft.rows.at(-1)
  return row?.text.trim() || row?.images?.[0]?.name || '未命名请求'
}
