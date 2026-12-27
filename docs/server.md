# 本地调试服务

浏览器直连时，请求由浏览器直接发给上游，受上游 CORS 策略限制。需要用服务端密钥、访问不接受跨域请求的接口时，可以用 ModelKit 自带的本地服务。服务只监听 `127.0.0.1`，同时托管工作台和预先声明的上游。

## 从源码启动

安装 Node.js 24 或更高版本，在项目根目录执行 `npm ci`。创建本机专用的 `modelkit.local.json`，该文件已列入 `.gitignore`。

```json
{
  "targets": [
    {
      "id": "local",
      "name": "本机模型",
      "baseUrl": "http://127.0.0.1:11434/v1"
    },
    {
      "id": "cloud",
      "name": "云端模型",
      "baseUrl": "https://api.openai.com/v1",
      "keyEnv": "OPENAI_API_KEY"
    }
  ]
}
```

请按需删改示例上游。保留 `cloud` 时，须在启动进程的环境中提供 `OPENAI_API_KEY`。例如可先通过密钥管理器注入，再运行以下命令。

```sh
npm run serve
```

打开终端输出的地址，默认是 [http://127.0.0.1:4288/](http://127.0.0.1:4288/)。在服务连接的「请求方式」中选择「本地服务 · 本机模型」或其他已配置目标，选择协议和模型后即可调试。浏览器直连仍可使用。修改配置或环境变量后请重启并刷新页面，按 Ctrl+C 可停止服务。

也可指定配置路径和端口，端口设为 `0` 可自动分配。

```sh
npm run serve -- --config ./modelkit.local.json --port 4288
```

配置路径依次使用 `--config`、环境变量 `MODELKIT_CONFIG`、当前目录中的 `modelkit.local.json`。默认文件不存在时仅托管工作台，显式指定的文件无法读取时会停止启动。`npm run dev` 只启动前端开发服务。

## 连接和凭据

- 每个目标必须指定唯一 `id`、显示名称 `name` 和 `baseUrl`。推荐填协议根路径，如 `/v1` 或 `/v1beta`。只允许 HTTPS，明确指向 `localhost`、`127.0.0.1`、`[::1]` 的上游也可用 HTTP。禁止在地址中加入凭据、查询参数、片段或路径穿越段。
- `keyEnv` 填环境变量名。服务在启动时读取密钥，浏览器只能看到已配置的标记。配置了 `keyEnv` 时不能用临时密钥覆盖。没有 `keyEnv` 时可在页面临时输入 API Key，也可留空访问无需鉴权的本机模型。
- 可选的 `headers` 接受非敏感扩展字段，例如 `{"OpenAI-Project":"project-id"}`。服务支持 `OpenAI-Organization`、`OpenAI-Project`、`Anthropic-Beta` 和安全的 `X-*` 扩展字段。鉴权、转发、路由覆盖等保留头由服务控制。请勿将凭据写入显示名称、自定义头或 JSON 文件。
- 仅向已声明目标发送模型列表查询和 OpenAI Chat、OpenAI Responses、Anthropic Messages、Gemini 的推理请求。原始 JSON 模式同样适用，服务保持请求正文不变。浏览器不能更改目标地址或选择任意路径。服务不跟随重定向，不转发浏览器 Cookie 或上游 Set-Cookie。
- 请求包（含封装后的 JSON）与解压后的上游响应各限 32 MiB。默认上游总时限为 10 分钟。SSE 实时返回，停止生成或断开连接会取消上游请求。收到响应头前，上游连接失败和重定向返回 HTTP 502，超时返回 HTTP 504。已开始的响应在超限或超时时中断。

## 在代码中使用

在 Node.js 中可通过 `modelkit/server` 启动。默认静态目录为包内的 `apps/web/dist`。使用源码时请先执行 `npm run build:web`，或通过 `webRoot` 指向自己的可信静态构建目录。

```ts
import { startServer } from 'modelkit/server'

const service = await startServer({
  port: 0,
  timeoutMs: 120_000,
  targets: [{ id: 'local', name: '本机模型', baseUrl: 'http://127.0.0.1:11434/v1' }],
})
console.log(service.origin)
// 结束调试后调用 await service.close()
```

浏览器端使用 `modelkit/local`，保留发现时返回的原始目标对象。不要把它序列化后重新传给 `localFetch`。服务重启后需要重新发现。

```ts
import { createModelClient } from 'modelkit'
import { discoverLocal, localFetch } from 'modelkit/local'

const target = (await discoverLocal()).find(item => item.id === 'local')
if (!target) throw Error('当前页面没有可用的本地模型')
const client = createModelClient({
  baseUrl: target.baseUrl,
  send: localFetch(target, 'openai-chat'),
})
```

`discoverLocal()` 只查询同源的 `http://127.0.0.1` 服务，没有本地服务时返回空列表。页面通过该服务托管时，浏览器直连的 HTTP 地址限于 `127.0.0.1` 和 `localhost`。要使用 IPv6 回环 HTTP 上游，请把它配置为本地服务目标。

## 使用范围

此工具用于单用户本机开发。服务校验 Host、来源和临时请求令牌，拒绝跨站调用。本机其他进程仍然可以像浏览器一样发起请求并使用已配置密钥的额度。请勿对外转发端口或在不可信的共享环境运行。只使用可信的静态页面、模型服务和配置文件。服务会遮盖响应中原样回显的 API Key，但无法防止恶意上游转换或泄露数据。请求和原始响应可能包含私人内容，请在分享前检查。
