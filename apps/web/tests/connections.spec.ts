import { test, expect, type Page } from '@playwright/test'
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })
async function add(page: Page, id: string) {
  await button(page, '新建连接').click()
  const d = page.getByRole('dialog')
  await d.getByLabel('连接名称').fill(id)
  await d.getByLabel('Base URL').fill('http://127.0.0.1:6801/v1')
  if (id === 'demo-A') {
    await d.getByLabel('API Key').first().fill('made-up-local-only-test-value')
    await d.getByLabel(/此浏览器记住密钥/).check()
  }
  await d.getByPlaceholder('手动填写或从列表中选择').fill('demo')
  await button(page, '保存并使用').click()
  await expect(d).toHaveCount(0)
}
test('已删除的连接和记住的密钥不应被另一标签页恢复', async ({ page, context }) => {
  await page.goto('/')
  const saved = () =>
    page.evaluate(() =>
      JSON.parse(localStorage.getItem('modelkit.connections.v1')!).connections.map(
        (c: { name: string; apiKey?: string }) => ({
          name: c.name,
          hasTestKey: c.apiKey === 'made-up-local-only-test-value',
        }),
      ),
    )
  await add(page, 'demo-A')
  expect(await saved()).toEqual([{ name: 'demo-A', hasTestKey: true }])
  const other = await context.newPage()
  await other.goto('/')
  await button(other, '新建连接').waitFor()
  await button(page, '管理连接').click()
  page.once('dialog', (d) => d.accept())
  await button(page, '删除连接').click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  expect(await saved()).toEqual([])
  await add(other, 'demo-B')
  await page.reload()
  expect(await saved()).toEqual([{ name: 'demo-B', hasTestKey: false }])
})

test('删除或取消记住密钥后，另一页已打开的旧编辑器立即清空密钥', async ({ page, context }) => {
  await page.goto('/')
  await add(page, 'demo-A')
  const other = await context.newPage()
  await other.goto('/')
  await button(other, '管理连接').click()
  const key = other.getByRole('dialog').getByLabel('API Key').first()
  await expect(key).toHaveValue('made-up-local-only-test-value')
  await button(page, '管理连接').click()
  await page.getByLabel(/此浏览器记住密钥/).uncheck()
  await button(page, '保存并使用').click()
  await expect(key).toHaveValue('')
  await expect(other.getByLabel(/此浏览器记住密钥/)).not.toBeChecked()
  await button(page, '管理连接').click()
  page.once('dialog', (dialog) => dialog.accept())
  await button(page, '删除连接').click()
  await expect(other.getByRole('dialog').getByLabel('连接名称')).toHaveValue('')
  await expect(key).toHaveValue('')
})

test('并发创建不同连接时合并最新版本，不丢失另一页的写入', async ({ page, context }) => {
  const other = await context.newPage()
  await Promise.all([page.goto('/'), other.goto('/')])
  await Promise.all([add(page, 'alpha'), add(other, 'beta')])
  const names = await page.evaluate(() =>
    JSON.parse(localStorage.getItem('modelkit.connections.v1')!).connections.map(
      (c: { name: string }) => c.name,
    ),
  )
  expect(names.sort()).toEqual(['alpha', 'beta'])
})

test('更新不相关连接时保留本页尚未提交的名称和临时密钥', async ({ page, context }) => {
  await page.goto('/')
  await add(page, 'draft')
  await button(page, '管理连接').click()
  const dialog = page.getByRole('dialog')
  await dialog.getByLabel('连接名称').fill('未保存修改')
  await dialog.getByLabel('API Key').first().fill('private-to-this-page')
  const other = await context.newPage()
  await other.goto('/')
  await add(other, 'new')
  await expect(dialog.getByLabel('选择服务')).toContainText('new')
  await expect(dialog.getByLabel('连接名称')).toHaveValue('未保存修改')
  await expect(dialog.getByLabel('API Key').first()).toHaveValue('private-to-this-page')
  await button(page, '保存并使用').click()
  await expect(dialog).toHaveCount(0)
  expect(await page.evaluate(() => localStorage.getItem('modelkit.connections.v1'))).not.toContain(
    'private-to-this-page',
  )
})

test('浏览器拒绝读取存储时仅在内存中创建连接，不覆盖无法读取的记录', async ({ page }) => {
  await page.addInitScript(() => {
    const key = 'modelkit.connections.v1'
    localStorage.setItem(key, 'previous')
    const read = Storage.prototype.getItem
    Storage.prototype.getItem = function (id) {
      if (id === key) throw new DOMException('unavailable', 'SecurityError')
      return read.call(this, id)
    }
  })
  await page.goto('/')
  await add(page, 'demo-A')
  await expect(page.getByText(/连接和密钥仅在当前页面生效/)).toBeVisible()
  await button(page, '管理连接').click()
  await expect(page.getByLabel('连接名称')).toHaveValue('demo-A')
  await expect(page.getByLabel(/此浏览器记住密钥/)).not.toBeChecked()
  expect(await page.evaluate(() => localStorage['modelkit.connections.v1'])).toBe('previous')
})

test('损坏的连接存储不会被新建连接覆盖', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('modelkit.connections.v1', 'invalid'))
  await page.goto('/')
  await button(page, '新建连接').click()
  const dialog = page.getByRole('dialog')
  await dialog.getByLabel('连接名称').fill('failed')
  await dialog.getByLabel('Base URL').fill('http://127.0.0.1:6801/v1')
  await dialog.getByPlaceholder('手动填写或从列表中选择').fill('demo')
  await button(page, '保存并使用').click()
  await expect(dialog).toContainText('已保留原始记录')
  expect(await page.evaluate(() => localStorage.getItem('modelkit.connections.v1'))).toBe('invalid')
})
