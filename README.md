# ModelKit

一个可在浏览器和 Node.js 中使用的 TypeScript 模型 SDK，附独立 Web 调试工作台。支持 OpenAI Chat Completions、OpenAI Responses、Anthropic Messages 和 Gemini。默认打开离线演示，所有示例都可以在没有 API Key 的情况下运行。

## 开始调试

安装 Node.js 24 或更高版本，在仓库根目录执行以下命令。

```sh
npm ci
npm run dev
```

打开终端显示的地址，点击「发送」。左侧可以改协议、模型和生成参数，中间编写请求，右侧检查协议报文。离线演示使用模拟的模型回复和用量，走同一套请求构造、SSE 传输格式和解析流程。演示通过不代表真实模型具备同等能力。

| 想做的事 | 操作 |
| --- | --- |
| 接入支持 CORS 的模型 | 在「新建连接」选择「浏览器直连」，输入地址和密钥，获取模型列表或手填模型 ID，然后保存预设 |
| 在本机代管密钥、连接不允许跨域的服务 | 按[本地服务说明](docs/server.md)配置上游，执行 `npm run serve`，从新页面选择已配置的本地服务 |
| 测试厂商扩展参数 | 切到「原始 JSON」，修改完整请求体并发送。按当前连接和协议选择 URL、鉴权与响应解析器。Gemini 的模型和流式动作位于 URL 中 |
| 调试多轮与工具 | 添加系统消息、图片或历史轮次。选择「添加工具示例」，收到调用后手填每项结果再继续。不会执行模型请求的工具 |
| 检查输出 | 查看请求、响应、事件、解析、统计和错误。支持停止、重新编辑、导出记录，以及 cURL、JavaScript 和 Python 示例 |
| 判断兼容性 | 选择[能力检测](docs/probes.md)中的项目并确认预估请求次数，或在「模型对比」同时向 2 至 4 个预设发送相同输入 |

原始模式发送解析后的 JSON 对象，不补写生成参数或合并消息。编辑器会保留独立的消息草稿。回到消息模式时，如果某些字段无法无损映射，界面会提示并保留原始 JSON。请求历史保留最近 30 条及最多 20 条收藏，刷新页面即清空。

默认只在页面内存中使用密钥。浏览器直连可显式选择明文保存在同源 localStorage。本地服务只监听 `127.0.0.1`，只向配置的上游转发，适合单用户本机调试。真实请求和能力检测可能产生费用。调试记录会遮盖已知密钥和常见凭据字段，仍可能包含输入文字、图片、工具返回值和模型输出。请勿把秘密填入自定义字段，分享前检查内容。

## 使用 SDK

```sh
npm run build
node examples/offline.mjs
```

```ts
import { createModelClient, modelConfigSchema } from 'modelkit'
import { demoFetch } from 'modelkit/demo'

const client = createModelClient({ baseUrl: 'https://demo.invalid/v1', send: demoFetch })
const config = modelConfigSchema.parse({ model: 'demo-chat', api: 'openai-chat' })
const { reply, usage } = await client.generate({
  config,
  messages: [{ role: 'user', content: '你好' }],
}, { onTextDelta: text => console.log(text) })
if (reply.status === 'ok') console.log(reply.response, usage)
```

实际接入时替换 `baseUrl`、模型 ID 和协议，去掉 `send: demoFetch`，通过 `apiKey` 提供凭据。更多用法见[客户端、流式事件和原始请求](docs/sdk.md)。

ModelKit 处理单次模型生成和工具调用的协议表示。使用方决定是否执行工具、追加结果或继续会话。自动运行工具、预算、上下文裁剪、评测任务调度和成绩归档均由宿主管理。

## 作为依赖

`npm pack` 构建 SDK、声明、命令行和静态网页。可在另一个项目中安装生成的 `modelkit-0.1.0.tgz`，执行 `npx modelkit --port 4288`。核心运行时只依赖 Zod。使用 React 组件时还需安装 React 19、React DOM 19 和 lucide-react。

```tsx
import { Debugger } from 'modelkit/ui'
import 'modelkit/ui/style.css'

export function ModelTools() {
  return <Debugger />
}
```

直接引用 Git 源码归档的宿主可在安装后调用 `import { ensureBuilt } from 'modelkit/build'` 和 `ensureBuilt()` 编译 SDK 与组件。此路径使用宿主的 TypeScript、Node 类型及 React 开发依赖。归档不包含网站构建产物，独立网页请在源码仓库执行 `npm run build:web`，产物位于 `apps/web/dist`。

## 验证

```sh
npm run check
npm test
npm run build:web
npm run test:install
npx playwright install chromium
npm run test:web
```

可以用 `CHROMIUM_BIN` 指向现有 Chrome。测试只使用离线响应和本机模拟服务，覆盖独立安装、四种协议、流式调用、工具往返、能力检测、浏览器直连、本地上游和移动端编辑。
