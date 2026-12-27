# 连接、模型预设和能力检测

## 在工作台中使用

1. 在左侧选择“新建连接”。填写连接名称和服务基础地址，选择默认协议。浏览器直连需要服务允许当前网页的跨域请求。本地服务模式从服务端提供的目标中选择，无法随意修改上游地址。静态站点与本地服务暂时不可用时仍可使用直连。
2. 可以先保存连接，也可以同时填写模型 ID 并“保存并使用”。“获取模型列表”会显式请求一次 `GET /models`，仅显示此次返回的条目。服务未开放此接口时可手填模型 ID。再次进入“管理连接”，选择“新建预设”即可为同一服务保存其他协议、模型、参数或单价。单价按每百万 Token 计算。
3. “当前请求”中的快速修改仅保留在本页面。点击“重置参数”可撤销，点击“管理并保存”可写入对应预设。演示服务内置 Chat 和 Responses 两个预设，使用离线模拟响应，支持临时切换协议。
4. 在“能力检测”中选择项目，检查请求次数上限后开始检测。检测按顺序执行，工具往返最多两次，其余各一次，全选最多 13 次。真实服务可能收费。可随时取消，离开检测页也会中止请求。“导出报告”保存所选项目、时间、模型 ID、协议、模拟标记和已完成的结果，不包含密钥、请求头、消息、原始响应或 URL。

连接和预设的普通字段保存在同源浏览器存储中。密钥默认仅在当前页面的内存中使用。浏览器直连时可显式勾选“保存后在此浏览器记住密钥”，保存为明文，同源脚本可读取。取消勾选并保存可删除已保存密钥。编辑地址或切换目标会清空表单中的密钥和扩展请求头。本地服务模式只使用服务端配置的请求头，若本地目标没有配置密钥，可使用当前页面临时输入的密钥。扩展参数和扩展请求头只应填写非敏感内容。

## 从 SDK 调用

检测依赖 `ModelClient` 接口，可直接复用现有 SDK 客户端，不需要 React、浏览器存储或连接记录。

```ts
import { createModelClient, modelConfigSchema } from 'modelkit'
import { estimateRequests, probeModel } from 'modelkit/probes'

const client = createModelClient({
  baseUrl: process.env.MODEL_URL!,
  apiKey: process.env.MODEL_KEY,
})
const config = modelConfigSchema.parse({ model: process.env.MODEL_ID, api: 'openai-chat' })
const tests = ['text', 'roundtrip'] as const
const controller = new AbortController()
console.log(estimateRequests(tests)) // 3
for (const id of tests) {
  const result = await probeModel(client, config, id, controller.signal)
  console.log(result.status, result.detail, result.requests, result.durationMs)
}
```

`probeModel` 第五个参数可以传扩展请求体。每项返回一次检测结果，`requests` 统计本项调用 `client.generate` 的次数。外部取消信号会终止本项并向调用者抛出取消原因。没有自动重试。检测会为对应项目调整流式开关、用量或思考选项，不会修改传入的配置。

| 状态 | 判断依据 |
| --- | --- |
| `passed` | 观察到测试所需的响应行为 |
| `accepted` | 请求完成，未证实相应参数生效或未观察到预期行为 |
| `unverified` | 缺少足够证据，例如未收到并行调用或完整用量 |
| `unsupported` | HTTP 405、415、501 明确拒绝本次操作或请求格式 |
| `error` | 其他 HTTP 错误、网络、配置、解析错误，或回答未正常结束 |

测试仅反映当前服务、模型与预设组合的一次行为。JSON 测试检查按提示返回的文本能否解析成含有 `ok: true` 的对象。思考参数只能验证服务是否接受该请求。工具测试使用固定的空参数模拟工具，工具往返会将模拟结果回填并检查最终回复。取消测试收到第一段文本后中止客户端读取，无法推断服务端停止计费。离线演示用于检查工作台与 SDK 的处理流程，结果不代表任何真实模型的能力。
