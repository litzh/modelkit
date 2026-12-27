import { test, expect, type Page } from '@playwright/test'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { startServer } from '../../../src/server/index.ts'

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })
const output = (page: Page) => page.locator('.mk-output-text')
test('离线请求、SSE、手动回填、历史与并排比较', async ({ page }) => {
  const external: string[] = []
  page.on('request', (r) => {
    if (!r.url().startsWith('http://127.0.0.1')) external.push(r.url())
  })
  await page.goto('/')
  await page.getByLabel('用户消息', { exact: true }).fill('你好')
  await button(page, '发送').click()
  await expect(button(page, '继续对话')).toBeVisible()
  await expect(output(page)).toContainText('你好')
  await button(page, '事件').click()
  await expect(page.locator('.mk-inspect')).toContainText('[DONE]')
  await button(page, '继续对话').click()
  await page.getByLabel('用户消息', { exact: true }).fill('北京天气如何？')
  await button(page, '添加工具示例').click()
  await button(page, '发送').click()
  await page.getByLabel('工具结果 1', { exact: true }).fill('{"temp":31}')
  await button(page, '提交工具结果并继续').click()
  await expect(output(page)).toContainText('31')
  await expect(button(page, '继续对话')).toBeVisible()
  await button(page, '历史记录').click()
  await expect(button(page, '重新编辑')).toHaveCount(3)
  await button(page, '重新编辑').first().click()
  await expect(page.getByLabel('用户消息', { exact: true })).toHaveValue('北京天气如何？')
  await button(page, '模型对比').click()
  await button(page, '同时发送').click()
  await expect(output(page)).toHaveCount(2)
  await expect(output(page)).toHaveText([/离线演示/, /离线演示/])
  await expect(button(page, '同时发送')).toBeVisible()
  expect(external).toEqual([])
})

test('探针展示已选项与上限，离线验证不接触远程服务', async ({ page }) => {
  await page.goto('/')
  await button(page, '能力检测').click()
  await expect(page.getByText('已选 3 项，最多 4 次请求')).toBeVisible()
  await button(page, '开始检测').click()
  await expect(page.getByText(/检测完成.*3 \/ 3/)).toBeVisible()
  await expect(page.locator('[data-result="passed"]')).toHaveCount(3)
})

test('窄屏切换原始模式，语法错误可恢复', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto('/')
  await button(page, '原始 JSON').click()
  const raw = page.getByLabel('原始请求 JSON')
  const initial = await raw.inputValue()
  await raw.fill('{')
  await button(page, '发送').click()
  await expect(page.getByRole('alert').first()).toContainText(/JSON/)
  await raw.fill(initial)
  await button(page, '发送').click()
  await expect(output(page)).toContainText('离线演示')
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390)
})

for (const local of [false, true])
  test(
    (local ? '本地服务' : '浏览器直连') + ' 按原始 JSON 发送，凭据不进入持久化、调试导出或代码片段',
    async ({ page }) => {
      const secret = 'mk-test-private-' + Number(local)
      const keyEnv = 'MODELKIT_PLAYWRIGHT_SECRET'
      const requests: { path: string; auth: string | undefined; body: unknown }[] = []
      const upstream = createServer(async (req, res) => {
        res.setHeader('Access-Control-Allow-Origin', '*')
        res.setHeader('Access-Control-Allow-Headers', 'authorization,content-type')
        res.setHeader('Access-Control-Allow-Methods', 'POST,GET,OPTIONS')
        if (req.method === 'OPTIONS') {
          res.writeHead(204)
          res.end()
          return
        }
        res.setHeader('Content-Type', 'application/json')
        if (req.method === 'GET') {
          res.end(JSON.stringify({ data: [{ id: 'test-model' }] }))
          return
        }
        let raw = ''
        for await (const bytes of req) raw += bytes
        requests.push({ path: req.url!, auth: req.headers.authorization, body: JSON.parse(raw) })
        res.end(
          JSON.stringify({
            choices: [
              {
                message: { role: 'assistant', content: '收到测试请求 ' + secret },
                finish_reason: 'stop',
              },
            ],
          }),
        )
      })
      upstream.listen(0, '127.0.0.1')
      await once(upstream, 'listening')
      const address = upstream.address()
      if (!address || typeof address === 'string') throw Error('无法启动上游')
      const baseUrl = 'http://127.0.0.1:' + address.port + '/v1'
      const previous = process.env[keyEnv]
      process.env[keyEnv] = secret
      const service = local
        ? await startServer({
            port: 0,
            targets: [{ id: 'test', name: '本地测试', baseUrl, keyEnv }],
          })
        : undefined
      try {
        const browserUrls: string[] = []
        page.on('request', (r) => browserUrls.push(r.url()))
        await page.goto(service?.origin ?? '/')
        await button(page, '新建连接').click()
        const dialog = page.getByRole('dialog')
        if (local) {
          await dialog.getByLabel('请求方式').selectOption('test')
          await expect(dialog.getByText('本地服务已配置密钥。')).toBeVisible()
        } else {
          await dialog.getByLabel('连接名称').fill('直连测试')
          await dialog.getByLabel('Base URL').fill(baseUrl)
          await dialog.getByLabel('API Key').first().fill(secret)
        }
        await button(page, '获取模型列表').click()
        await expect(dialog.getByText(/已获取 1 个模型/)).toBeVisible()
        await dialog.getByPlaceholder('手动填写或从列表中选择').fill('test-model')
        await button(page, '保存并使用').click()
        await expect(dialog).toHaveCount(0)
        await button(page, '原始 JSON').click()
        const body = {
          model: 'raw-overridden',
          stream: false,
          messages: [{ role: 'user', content: 'raw only' }],
          vendor_extra: { a: 12 },
          temperature: 0,
        }
        await page.getByLabel('原始请求 JSON').fill(JSON.stringify(body))
        await button(page, '发送').click()
        await expect(output(page)).toContainText('收到测试请求 [REDACTED]')
        expect(requests).toEqual([{ path: '/v1/chat/completions', auth: 'Bearer ' + secret, body }])
        expect(browserUrls.some((url) => url.startsWith(baseUrl))).toBe(!local)
        await button(page, '导出代码').click()
        await expect(page.locator('.mk-inspect')).toContainText('vendor_extra')
        await expect(page.locator('.mk-inspect')).toContainText('MODEL_API_KEY')
        await expect(page.locator('body')).not.toContainText(secret)
        expect(await page.evaluate(() => JSON.stringify(localStorage))).not.toContain(secret)
        const [download] = await Promise.all([
          page.waitForEvent('download'),
          button(page, '导出脱敏记录').click(),
        ])
        const stream = await download.createReadStream()
        let contents = ''
        for await (const data of stream) contents += data
        expect(contents).not.toContain(secret)
        expect(JSON.parse(contents).request.body).toEqual(body)
      } finally {
        if (previous === undefined) delete process.env[keyEnv]
        else process.env[keyEnv] = previous
        await service?.close()
        upstream.close()
        upstream.closeAllConnections()
      }
    },
  )
