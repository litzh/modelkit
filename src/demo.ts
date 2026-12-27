/** Offline transport. Only the wire format is simulated, the SDK still parses every response. */
function stream(events: unknown[], signal: AbortSignal) {
  const encoder = new TextEncoder()
  let index = 0
  return new Response(
    new ReadableStream<Uint8Array>({
      async pull(controller) {
        await new Promise((resolve) => setTimeout(resolve, 24))
        signal.throwIfAborted()
        const event = events[index++]
        controller.enqueue(
          encoder.encode('data: ' + (event === '[DONE]' ? event : JSON.stringify(event)) + '\n\n'),
        )
        if (index === events.length) controller.close()
      },
    }),
    { headers: { 'Content-Type': 'text/event-stream' } },
  )
}

function sample(field: string, schema: any): unknown {
  return (
    schema?.enum?.[0] ??
    schema?.default ??
    (field === 'city'
      ? '北京'
      : ((
          {
            integer: 1,
            number: 1,
            boolean: true,
            array: [],
            object: {},
          } as Record<string, unknown>
        )[schema?.type] ?? 'demo'))
  )
}

export const demoFetch: typeof fetch = async (input, init) => {
  const req = new Request(input, init)
  req.signal.throwIfAborted()
  const path = new URL(req.url).pathname
  if (req.method === 'GET') {
    const models = ['demo-chat', 'demo-responses', 'demo-anthropic', 'demo-gemini']
    return Response.json({
      data: models.map((id) => ({ id })),
      models: models.map((id) => ({ name: 'models/' + id })),
    })
  }
  const body = await req.json()
  const rows = body?.messages ?? body?.contents ?? body?.input
  if (!Array.isArray(rows) && typeof rows !== 'string')
    return Response.json({ error: { message: '请提供消息或输入文本' } }, { status: 400 })
  const last = typeof rows === 'string' ? rows : rows.at(-1)
  const value = last?.content ?? last?.parts ?? last
  const result =
    last?.role === 'tool' ||
    last?.type === 'function_call_output' ||
    (Array.isArray(value) && value.some((p) => p?.type === 'tool_result' || p?.functionResponse))
  const prompt =
    typeof value === 'string'
      ? value
      : Array.isArray(value)
        ? value.map((p) => p?.text).join('')
        : ''
  const all = JSON.stringify(body)
  const declaration = body.tools?.[0]
  const tool = declaration?.function ?? declaration?.functionDeclarations?.[0] ?? declaration
  const args = Object.fromEntries(
    Object.entries((tool?.parameters ?? tool?.input_schema)?.properties ?? {}).map(
      ([name, spec]) => [name, sample(name, spec)],
    ),
  )
  const calls =
    !result && tool?.name && body.tool_choice !== 'none'
      ? Array.from({ length: prompt.includes('并行') ? 2 : 1 }, (_, i) => ({
          id: 'demo_' + i,
          name: tool.name,
          args,
        }))
      : []
  const text = calls.length
    ? ''
    : result
      ? all.includes('MK-6248')
        ? 'MK-6248'
        : '已收到工具结果 · ' + JSON.stringify(value).slice(0, 500)
      : all.includes('MK-5721')
        ? 'MK-5721'
        : prompt.includes('只回复 OK')
          ? 'OK'
          : prompt.includes('图中是什么颜色')
            ? 'red'
            : prompt.includes('其 ok 属性')
              ? '{"ok":true}'
              : prompt.includes('到 10 的整数')
                ? '1 2 3 4 5 6 7 8 9 10'
                : '离线演示 · 已收到你的消息' +
                  (prompt ? '「' + prompt.slice(0, 500) + '」' : '') +
                  '。可切换协议或添加工具示例，查看实际请求和响应。'
  const chunks = text.match(/[\s\S]{1,5}/gu) ?? []
  const usage = {
    input_tokens: Math.ceil(all.length / 3),
    output_tokens: Math.ceil((text || JSON.stringify(calls)).length / 3),
  }
  const respond = (json: unknown, events: unknown[]) =>
    body.stream === true || path.endsWith(':streamGenerateContent')
      ? stream(events, req.signal)
      : Response.json(json)
  if (path.endsWith('/responses')) {
    const output = calls.length
      ? calls.map(({ id, name, args }) => ({
          type: 'function_call',
          call_id: id,
          name,
          arguments: JSON.stringify(args),
        }))
      : [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }]
    const response = { output, status: 'completed', usage }
    return respond(response, [
      ...chunks.map((delta) => ({ type: 'response.output_text.delta', delta })),
      { type: 'response.completed', response },
    ])
  }
  if (path.endsWith('/messages')) {
    const content = calls.length
      ? calls.map(({ id, name, args }) => ({ type: 'tool_use', id, name, input: args }))
      : [{ type: 'text', text }]
    const stop_reason = calls.length ? 'tool_use' : 'end_turn'
    return respond({ content, usage, stop_reason }, [
      { type: 'message_start', message: { usage } },
      ...content.flatMap((block, index) => [
        {
          type: 'content_block_start',
          index,
          content_block: calls.length ? block : { type: 'text', text: '' },
        },
        ...chunks.map((text) => ({
          type: 'content_block_delta',
          index,
          delta: { type: 'text_delta', text },
        })),
        { type: 'content_block_stop', index },
      ]),
      { type: 'message_delta', delta: { stop_reason }, usage },
      { type: 'message_stop' },
    ])
  }
  if (/:.*generateContent$/i.test(path)) {
    const frame = (parts: unknown[], end = true) => ({
      candidates: [{ content: { role: 'model', parts }, ...(end ? { finishReason: 'STOP' } : {}) }],
      ...(end
        ? {
            usageMetadata: {
              promptTokenCount: usage.input_tokens,
              candidatesTokenCount: usage.output_tokens,
            },
          }
        : {}),
    })
    const reply = frame(calls.length ? calls.map((functionCall) => ({ functionCall })) : [{ text }])
    return respond(
      reply,
      calls.length ? [reply] : chunks.map((text, i) => frame([{ text }], i === chunks.length - 1)),
    )
  }
  const tool_calls = calls.map(({ id, name, args }) => ({
    type: 'function',
    id,
    function: { name, arguments: JSON.stringify(args) },
  }))
  const message = { role: 'assistant', content: text, ...(calls.length ? { tool_calls } : {}) }
  const finish_reason = calls.length ? 'tool_calls' : 'stop'
  const stats = { prompt_tokens: usage.input_tokens, completion_tokens: usage.output_tokens }
  const deltas = calls.length
    ? [{ tool_calls: tool_calls.map((call, index) => ({ ...call, index })) }]
    : chunks.map((content) => ({ content }))
  return respond({ choices: [{ message, finish_reason }], usage: stats }, [
    ...deltas.map((delta) => ({ choices: [{ index: 0, delta }] })),
    { choices: [{ index: 0, delta: {}, finish_reason }], usage: stats },
    '[DONE]',
  ])
}
