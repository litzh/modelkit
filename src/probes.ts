import type { ModelClient, ModelMessage, ModelRequest } from './client.ts'
import type { ModelConfig } from './config.ts'
import { RequestError, NetworkError } from './transport.ts'
import type { ToolDefinition } from './types.ts'

export const probeLabels = {
  text: '基础文本',
  stream: '流式输出',
  usage: '流式用量',
  system: '系统指令',
  history: '多轮历史',
  image: '图片输入',
  json: 'JSON 文本',
  tools: '工具调用',
  parallel: '并行调用',
  roundtrip: '工具往返',
  thinking: '思考参数',
  cancel: '请求取消',
} as const
export type ProbeId = keyof typeof probeLabels
export const probeIds = Object.keys(probeLabels) as ProbeId[]
export const statusLabels = {
  passed: '通过',
  accepted: '请求已接受',
  unverified: '未验证',
  unsupported: '不支持',
  error: '异常',
} as const
export type ProbeStatus = keyof typeof statusLabels
export interface ProbeResult {
  id: ProbeId
  status: ProbeStatus
  detail: string
  durationMs: number
  requests: number
}
export function estimateRequests(ids: readonly ProbeId[]) {
  return ids.reduce((sum, id) => sum + (id === 'roundtrip' ? 2 : 1), 0)
}

const tool: ToolDefinition = {
  name: 'modelkit_probe',
  description: '返回一个测试代码。',
  parameters: { type: 'object', properties: {}, additionalProperties: false },
}
// A tiny solid-red 64×64 RGB PNG. The prompt never names the expected colour.
const png =
  'iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAIAAAAlC+aJAAAAb0lEQVR4nO3PAQkAAAyEwO9feoshgnABdLep8QUNyPEFDcjxBQ3I8QUNyPEFDcjxBQ3I8QUNyPEFDcjxBQ3I8QUNyPEFDcjxBQ3I8QUNyPEFDcjxBQ3I8QUNyPEFDcjxBQ3I8QUNyPEFDcjxBQ3IPanc8OLDQitxAAAAAElFTkSuQmCC'
const prompt = (content: string): ModelMessage => ({ role: 'user', content })

function payload(id: ProbeId, config: ModelConfig): ModelRequest {
  const request: ModelRequest = { config: { ...config }, messages: [prompt('只回复 OK。')] }
  switch (id) {
    case 'text':
      request.config.stream = false
      break
    case 'stream':
    case 'usage':
    case 'cancel':
      request.config.stream = true
      request.config.streamUsage = id === 'usage'
      request.messages = [prompt('从 1 开始依次写出到 10 的整数。')]
      break
    case 'system':
      request.messages = [
        { role: 'system', content: '只回复 MK-5721。' },
        prompt('请输出系统指定的测试代码。'),
      ]
      break
    case 'history':
      request.messages = [
        prompt('请记住测试代码 MK-5721。'),
        { role: 'assistant', content: '已记住。' },
        prompt('仅输出刚才的测试代码。'),
      ]
      break
    case 'json':
      request.messages = [
        prompt('请只返回一个 JSON 对象，其 ok 属性为布尔值 true，不使用 Markdown。'),
      ]
      break
    case 'image':
      request.messages = [
        {
          role: 'user',
          content: [
            { type: 'text', text: '图中是什么颜色？请仅用英文单词回答。' },
            { type: 'image', data: png, mimeType: 'image/png' },
          ],
        },
      ]
      break
    case 'tools':
    case 'roundtrip':
    case 'parallel':
      request.tools = [tool]
      request.messages = [
        prompt(
          id === 'parallel'
            ? '请在同一响应中并行调用两次 modelkit_probe。'
            : '请调用一次 modelkit_probe，随后仅回复返回的 code 值。',
        ),
      ]
      break
    case 'thinking':
      if (config.api === 'openai-responses') request.config.effort = config.effort || 'low'
      else request.config.thinking = 'enabled'
      break
  }
  return request
}

function validArguments(raw: string) {
  try {
    const args = JSON.parse(raw)
    return (
      args && typeof args === 'object' && !Array.isArray(args) && Object.keys(args).length === 0
    )
  } catch {
    return false
  }
}

// The returned report deliberately contains no request body, model output, or credentials.
export async function probeModel(
  client: ModelClient,
  config: ModelConfig,
  id: ProbeId,
  signal?: AbortSignal,
  extraBody?: Record<string, unknown>,
): Promise<ProbeResult> {
  signal?.throwIfAborted()
  if (!Object.hasOwn(probeLabels, id)) throw Error('未知的检测项')
  const start = performance.now()
  let requests = 0
  const result = (status: ProbeStatus, detail: string): ProbeResult => ({
    id,
    status,
    detail,
    requests,
    durationMs: Math.round(performance.now() - start),
  })
  const controller = new AbortController()
  const active = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal
  let fragments = 0
  async function send(input: ModelRequest) {
    active.throwIfAborted()
    requests++
    const data = await client.generate(
      { ...input, ...(extraBody ? { extraBody } : {}) },
      {
        signal: active,
        onTextDelta(text) {
          if (!text) return
          fragments++
          if (id === 'cancel') controller.abort()
        },
      },
    )
    signal?.throwIfAborted()
    return data
  }
  try {
    const input = payload(id, config)
    const { reply, usage, stream } = await send(input)
    if (input.tools) {
      if (reply.status === 'ok') return result('unverified', '返回了文本，未观察到工具调用。')
      if (reply.status !== 'tool_calls') return result('error', '没有收到完整、可解析的工具调用。')
      if (
        !reply.calls.length ||
        reply.calls.some((c) => c.name !== tool.name || !validArguments(c.arguments))
      )
        return result('unverified', '工具名称或参数与声明不匹配。')
      if (id === 'parallel')
        return reply.calls.length >= 2
          ? result('passed', '同一响应包含多个合法调用。')
          : result('unverified', '只收到一次调用。')
      if (id === 'tools') return result('passed', '工具名称和参数匹配声明。')
      const messages: ModelMessage[] = [
        ...input.messages,
        {
          role: 'tool',
          turn: {
            ...reply,
            calls: reply.calls.map((call) => ({ call, result: { code: 'MK-6248' } })),
          },
        },
      ]
      const final = await send({ config: input.config, messages })
      if (final.reply.status !== 'ok') return result('error', '回传工具结果后未收到完整文本。')
      return final.reply.response.trim() === 'MK-6248'
        ? result('passed', '模型成功读回工具结果。')
        : result('unverified', '工具结果已回传，未复述预期的代码。')
    }
    if (reply.status !== 'ok') return result('error', '回答未正常结束（' + reply.status + '）。')
    const text = reply.response.trim()
    switch (id) {
      case 'stream':
        return stream && fragments
          ? result('passed', '收到 SSE 和文本增量。')
          : result('accepted', '返回了文本，未观察到 SSE 文本增量。')
      case 'usage':
        return stream && usage.input != null && usage.output != null
          ? result('passed', '流式用量为 ' + usage.input + ' 输入 / ' + usage.output + ' 输出。')
          : result('unverified', '缺少流式响应或完整的输入输出用量。')
      case 'cancel':
        return result('unverified', '请求在观察到取消前已结束。')
      case 'system':
      case 'history':
        return text === 'MK-5721'
          ? result('passed', '正确返回消息中的测试代码。')
          : result('accepted', '请求正常，未复述预期的测试代码。')
      case 'image':
        return /^red[.!。]?$/i.test(text)
          ? result('passed', '正确识别测试图片的颜色。')
          : result('accepted', '图片请求成功，颜色识别未通过。')
      case 'json':
        try {
          if (JSON.parse(text)?.ok === true) return result('passed', '输出是符合提示的 JSON 文本。')
        } catch {}
        return result('unverified', '未返回符合提示的 JSON 文本。')
      case 'thinking':
        return result('accepted', '接口接受参数，无法据此确认参数生效。')
      default:
        return text ? result('passed', '收到完整文本。') : result('error', '没有返回文本。')
    }
  } catch (e) {
    signal?.throwIfAborted()
    if (id === 'cancel' && controller.signal.aborted && e === controller.signal.reason)
      return result('passed', '收到文本后客户端停止读取。服务端是否停止计费未知。')
    if (e instanceof RequestError) {
      if ([405, 415, 501].includes(e.code))
        return result('unsupported', 'HTTP ' + e.code + '，接口拒绝此操作或格式。')
      return result('error', 'HTTP ' + e.code + '，请在请求调试中检查响应。')
    }
    if (e instanceof NetworkError) return result('error', '网络请求失败，请检查地址与跨域配置。')
    if (e instanceof Error && e.name === 'TimeoutError') return result('error', '请求超时。')
    return result('error', '配置或协议异常，请在请求调试中检查。')
  }
}
