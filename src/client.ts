import { ensure } from './utility.ts'
import { endpoint, modelConfigSchema, type ModelConfig, type Usage } from './config.ts'
import { createHistoryCallMapper, supportsToolArguments } from './history.ts'
import { buildModelRequest } from './messages.ts'
import { parseModelTurn } from './request.ts'
import { NetworkError, RequestError, postProvider, validateHeaders } from './transport.ts'
import type { PreparedRequest } from './types.ts'
import type { ChatExchange, ModelContent, ModelReply, ModelTurn, ToolDefinition } from './types.ts'

export type ModelMessage =
  | { role: 'system'; content: string }
  | { role: 'user'; content: string | ModelContent[] }
  | { role: 'tool'; turn: ModelTurn }
  | { role: 'assistant'; content: string }

export interface ModelRequest {
  messages: ModelMessage[]
  tools?: ToolDefinition[]
  extraBody?: Record<string, unknown>
  config: ModelConfig
}

export interface RequestOptions {
  signal?: AbortSignal
  onTextDelta?: (text: string) => void
  maxCalls?: number
}

export interface ModelResponse {
  reply: ModelReply
  usage: Usage
  stream?: boolean
}

export interface ModelClient {
  generate(request: ModelRequest, options?: RequestOptions): Promise<ModelResponse>
}

// Only the in-progress exchange may carry provider-specific blocks or private reasoning.
function conversation(messages: ModelMessage[], api: ModelConfig['api']) {
  const history: ChatExchange[] = []
  const supported = ({ calls }: ModelTurn) =>
    calls.every(({ call }) => supportsToolArguments(api, call.arguments))
  let system: string | undefined
  let prompt: string | ModelContent[] | undefined
  let turns: ModelTurn[] = []
  for (const [index, message] of messages.entries()) {
    if (message.role === 'system') {
      ensure(!index, '系统消息只能出现在开头')
      system = message.content
    } else if (message.role === 'user') {
      ensure(prompt === undefined, '上一轮缺少助手回复')
      prompt = message.content
    } else {
      ensure(prompt !== undefined, '工具和助手消息须跟在用户消息之后')
      if (message.role === 'tool') {
        ensure(message.turn.calls.length, '工具轮次缺少调用结果')
        turns.push(message.turn)
      } else {
        history.push({
          content: typeof prompt === 'string' ? [{ type: 'text', text: prompt }] : prompt,
          turns: turns.filter(supported).map(({ calls, content }) => ({ calls, content })),
          response: message.content,
        })
        prompt = undefined
        turns = []
      }
    }
  }
  ensure(prompt !== undefined, '缺少待回复的用户消息')
  ensure(turns.every(supported), '当前协议需要 JSON 对象形式的工具参数')
  const mapCall = createHistoryCallMapper(turns)
  for (const exchange of history) {
    for (const turn of exchange.turns) {
      turn.calls = turn.calls.map(({ call, result }) => ({ call: mapCall(call), result }))
    }
  }
  return { system, prompt, turns, history }
}

export interface ClientOptions {
  baseUrl: string
  apiKey?: string
  send?: typeof fetch
  headers?: Record<string, string>
}

export interface Call extends PreparedRequest {
  timeout: number
  names: string[]
  maxCalls: number
}

// Consume only model fields when a host passes a richer profile.
const requestConfig = modelConfigSchema.strip()
export function prepareCall(
  { messages, tools = [], config, extraBody }: ModelRequest,
  maxCalls = Number.MAX_SAFE_INTEGER,
): Call {
  const model = requestConfig.parse(config)
  const { system, prompt, turns, history } = conversation(messages, model.api)
  ensure(Number.isSafeInteger(maxCalls) && maxCalls >= 0, '无效的工具调用上限')
  ensure(
    Array.isArray(tools) &&
      tools.every(
        (t) =>
          t &&
          typeof t.name === 'string' &&
          t.name.trim() &&
          typeof t.description === 'string' &&
          t.parameters &&
          typeof t.parameters === 'object' &&
          !Array.isArray(t.parameters),
      ),
    '请检查工具名称、说明和参数结构',
  )
  ensure(new Set(tools.map((t) => t.name)).size === tools.length, '工具名不可重复')
  const request = buildModelRequest(
    model,
    system,
    prompt,
    undefined,
    turns,
    tools,
    maxCalls > 0 && tools.length > 0,
    history,
  )
  if (extraBody !== undefined) {
    ensure(
      extraBody && typeof extraBody === 'object' && !Array.isArray(extraBody),
      '扩展参数必须为 JSON 对象',
    )
    for (const key of Object.keys(extraBody)) {
      ensure(
        !Object.hasOwn(request.body, key) &&
          ![
            '__proto__',
            'constructor',
            'prototype',
            'tools',
            'messages',
            'input',
            'model',
            'contents',
            'system',
            'systemInstruction',
            'stream',
            'tool_choice',
            'instructions',
          ].includes(key),
        '扩展字段与协议字段冲突 ' + key,
      )
    }
    request.body = { ...request.body, ...extraBody }
  }
  return { ...request, names: tools.map((t) => t.name), maxCalls, timeout: model.timeout }
}

export type ModelEvent =
  | { type: 'text'; text: string }
  | { type: 'tool-call'; call: import('./types.ts').RawToolCall }
  | { type: 'usage'; usage: Usage }
  | { type: 'finish'; result: ModelResponse }
  | { type: 'error'; error: unknown }

function withTimeout(seconds: number, signal?: AbortSignal) {
  const deadline = AbortSignal.timeout(seconds * 1000)
  return signal ? AbortSignal.any([signal, deadline]) : deadline
}

export function createModelClient({
  baseUrl,
  apiKey = '',
  send: fetcher = fetch,
  headers,
}: ClientOptions) {
  const extras = validateHeaders(headers)
  const sendWithHeaders: typeof fetch = (url, init) =>
    fetcher(url, { ...init, headers: { ...init?.headers, ...extras } })

  async function send(call: Call, signal = withTimeout(call.timeout)) {
    signal.throwIfAborted()
    const url = endpoint(baseUrl, call.api, call.model)
    try {
      return await postProvider(
        url,
        call.api,
        call.model,
        call.stream,
        apiKey,
        call.body,
        signal,
        sendWithHeaders,
      )
    } catch (err) {
      signal.throwIfAborted()
      if (err instanceof RequestError) throw err
      throw new NetworkError()
    }
  }

  async function parse(
    call: Call,
    res: Response,
    options: RequestOptions = {},
  ): Promise<ModelResponse> {
    const usage: Usage = { input: null, output: null }
    const signal = options.signal ?? withTimeout(call.timeout)
    signal.throwIfAborted()
    const reply = await parseModelTurn(
      res,
      apiKey,
      call,
      call.names,
      Math.min(options.maxCalls ?? call.maxCalls, call.maxCalls),
      signal,
      usage,
      () => {},
      options.onTextDelta,
    )
    return {
      reply,
      usage,
      ...(res.headers.get('content-type')?.includes('text/event-stream') ? { stream: true } : {}),
    }
  }

  async function generate(
    input: ModelRequest,
    options: RequestOptions = {},
  ): Promise<ModelResponse> {
    options.signal?.throwIfAborted()
    const call = prepareCall(input, options.maxCalls)
    const signal = withTimeout(call.timeout, options.signal)
    return parse(call, await send(call, signal), { ...options, signal })
  }

  async function* stream(
    input: ModelRequest,
    options: RequestOptions = {},
  ): AsyncGenerator<ModelEvent> {
    const pending: ModelEvent[] = []
    let wake: (() => void) | undefined
    const stop = new AbortController()
    const signal = options.signal ? AbortSignal.any([options.signal, stop.signal]) : stop.signal
    function emit(ev: ModelEvent) {
      pending.push(ev)
      wake?.()
    }
    void generate(
      { ...input, config: { ...input.config, stream: true } },
      {
        ...options,
        signal,
        onTextDelta(text) {
          options.onTextDelta?.(text)
          emit({ type: 'text', text })
        },
      },
    ).then(
      (result) => {
        if (result.reply.status === 'tool_calls')
          for (const call of result.reply.calls) emit({ type: 'tool-call', call })
        emit({ type: 'usage', usage: result.usage })
        emit({ type: 'finish', result })
      },
      (error) => emit({ type: 'error', error }),
    )
    try {
      while (true) {
        if (!pending.length)
          await new Promise<void>((resolve) => {
            wake = resolve
          })
        const item = pending.shift()!
        yield item
        if (item.type === 'finish' || item.type === 'error') return
      }
    } finally {
      stop.abort()
    }
  }
  return { prepare: prepareCall, send, parse, generate, stream }
}
