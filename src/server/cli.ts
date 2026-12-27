#!/usr/bin/env node
import { existsSync, readFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { startServer } from './index.ts'
import { serverConfig, type TargetConfig } from './targets.ts'

async function main() {
  const { values } = parseArgs({
    options: {
      port: { type: 'string' },
      config: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  })
  if (values.help) {
    console.log('modelkit [--config ./modelkit.local.json] [--port 4288]')
    return
  }
  const selected = values.config ?? process.env.MODELKIT_CONFIG
  const file = selected ?? 'modelkit.local.json'
  let targets: TargetConfig[] = []
  if (selected !== undefined || existsSync(file)) {
    try {
      targets = serverConfig.parse(JSON.parse(readFileSync(file, 'utf8'))).targets
    } catch {
      throw Error('无法读取本地连接配置，请检查 JSON 文件和 targets 声明')
    }
  }
  const app = await startServer({ port: Number(values.port ?? 4288), targets })
  console.log('ModelKit  ' + app.origin + '/  ·  本地上游 ' + targets.length + ' 个')
  process.once('SIGINT', () => void app.close())
  process.once('SIGTERM', () => void app.close())
}
try {
  await main()
} catch (error) {
  console.error(
    (error as NodeJS.ErrnoException)?.code
      ? '无法启动，请检查端口或命令行参数。'
      : (error as Error).message,
  )
  process.exitCode = 1
}
