# 模型客户端

所有入口均为 ESM。根入口支持 Node.js 24 和现代浏览器，使用 Fetch、Web Streams、Web Crypto 和 AbortSignal。Node 本地服务、演示、能力检测以及 UI 按需单独导入。

## 生成与续聊

`modelConfigSchema.parse({ model })` 补齐可选参数。协议可选 `openai-chat`、`openai-responses`、`anthropic` 和 `gemini`。默认请求流式输出，超时 600 秒。`temperature`、`maxTokens`、`tokenField`、`thinking`、`effort` 和 `streamUsage` 由各协议适配器映射。服务可能只支持其中一部分。自定义的非敏感请求头通过客户端 `headers` 传入。额外的顶层 JSON 字段可以通过 `extraBody` 设置，与已生成字段冲突时会拒绝。

`messages` 可从一条系统消息开始，每轮从用户输入开始。输入支持字符串或按顺序排列的文本、JSON 和图片块。图片使用 `{ type: 'image', mimeType: 'image/png', data }`，其中 `data` 是纯 Base64。

```ts
import { createModelClient, modelConfigSchema, type ModelMessage } from 'modelkit'
import { demoFetch } from 'modelkit/demo'

const connection = { baseUrl: 'https://demo.invalid/v1', send: demoFetch }
const client = createModelClient(connection)
const config = modelConfigSchema.parse({ model: 'demo-chat' })
const messages: ModelMessage[] = [{ role: 'user', content: '北京的天气怎么样？' }]
const tools = [{
  name: 'get_weather',
  description: '查询天气',
  parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] },
}]
const { reply } = await client.generate({ config, messages, tools }, { maxCalls: 1 })
if (reply.status === 'tool_calls') {
  // 真实工具需由宿主验证权限、名称和参数。本例仅手动提供模拟结果。
  const calls = reply.calls.map(call => ({ call, result: { temperature: 26 } }))
  messages.push({ role: 'tool', turn: { ...reply, calls } })
  const final = await client.generate({ config, messages })
  if (final.reply.status === 'ok') {
    messages.push({ role: 'assistant', content: final.reply.response })
  }
}
```

返回结果必须与每个调用一一对应。保留当前轮的协议字段和标识，以便回填推理块、签名和工具 ID。跨轮历史只保留公开内容和工具往返，重复标识会在副本中成对改名。切换到要求 JSON 对象参数的协议时，会省略无法表示的历史工具批次，保留历史问答。当前轮无法表示时会报错。

## 流式与错误

`generate` 接受 `signal`、`onTextDelta` 和 `maxCalls`，后者设为 0 可禁用调用。也可使用 `for await (const event of client.stream(request))` 消费 `text`、`tool-call`、`usage` 和 `finish` 事件。迭代器遇到异常会产生 `error` 事件，提前退出会取消请求。见[离线示例](../examples/offline.mjs)。

| 状态 | 含义 |
| --- | --- |
| `ok`、`tool_calls` | 已完成的文本或待处理的工具调用 |
| `empty_response`、`truncated` | 空输出或超出上限 |
| `invalid_response`、`tool_call` | 解析失败、流不完整或调用不符合声明和数量限制 |
| `RequestError` | HTTP 错误，含 `code`、`kind` 和以秒计的 `delay` |
| `NetworkError` | 传输失败，隐藏可能含凭据的底层错误 |
| `AbortError`、`TimeoutError` | 默认取消原因和超时，显式的取消原因原样传播 |

展示中的流式片段可能来自未完成的请求。请以最终 `reply.status` 为准。输入和输出用量缺失时分别为 `null`。自定义 `send` 要遵守 Fetch 的取消语义。

## 检查协议与原始 JSON

需要分步控制时可使用 `client.prepare(request)`、`client.send(call, signal)` 和 `client.parse(call, response, { signal })`，为发送与解析传入相同的信号。通常直接调用 `generate` 即可。

```ts
import { debugRequest, prepareRequest } from 'modelkit/diagnostics'
import { snippet } from 'modelkit/snippets'

const request = { config, messages: [{ role: 'user' as const, content: '你好' }] }
const body = { model: 'demo-chat', messages: request.messages, top_p: 0.9, stream: true }
const preview = prepareRequest(connection, request, body)
console.log(snippet(preview, 'curl'))
const record = await debugRequest(connection, request, {
  body,
  onEvent: event => console.log(event.ms, event.data),
})
console.log(record.status, record.firstTokenMs, record.durationMs, record.result, record.error)
```

上例沿用本页的 `connection` 和 `config`。省略 `body` 时使用消息构造器。提供 `body` 时只按指定的 JSON 对象发送，按所选协议解析。调试记录保留最多 1 MiB 的原始响应预览、最多 4096 条事件，以及单独的解析结果。原始预览达上限时 `truncated` 为真。流式首字耗时以首次可见文本增量计算，非流式或纯工具请求可能没有该指标。

`snippet` 支持 `curl`、`javascript` 和 `python`。鉴权使用 `MODEL_API_KEY` 环境变量，JavaScript 示例面向 Node.js，Python 示例需要 requests。示例请求直接访问上游。本地服务单独设置的扩展头需要手动补充。更多用法见[预设和检测](probes.md)以及[本地服务](server.md)。
