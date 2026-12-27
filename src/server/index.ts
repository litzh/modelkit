import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { readFile, realpath } from 'node:fs/promises'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { extname, join, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { configure, prepare, type TargetConfig } from './targets.ts'

export type { TargetConfig }
export interface ServerOptions {
  port?: number
  targets?: TargetConfig[]
  webRoot?: string
  timeoutMs?: number
}

const maxBytes = 32 * 1024 * 1024
const types: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.jpg': 'image/jpeg',
}

function json(res: ServerResponse, status: number, value: unknown) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(value))
}

async function serveFile(req: IncomingMessage, res: ServerResponse, path: string, root: string) {
  const file = path === '/' ? '/index.html' : path
  const type = types[extname(file)]
  if (!type || !/^\/[a-zA-Z0-9._\/-]+$/.test(file) || file.includes('..'))
    return json(res, 404, { error: '文件不存在' })
  try {
    const folder = await realpath(root)
    const absolute = await realpath(join(folder, file))
    if (!absolute.startsWith(folder + sep)) throw Error()
    const bytes = await readFile(absolute)
    res.writeHead(200, { 'Content-Type': type })
    res.end(req.method === 'HEAD' ? undefined : bytes)
  } catch {
    json(res, 404, { error: '未找到网页，请先构建 Web 应用' })
  }
}

async function readPacket(req: IncomingMessage) {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length
    if (size > maxBytes) {
      req.resume()
      return
    }
    chunks.push(chunk)
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

// Avoid forwarding cookies, redirects, authentication challenges or arbitrary
// executable media. Protect a reflected credential even when split across reads.
async function forward(upstream: Response, res: ServerResponse, signal: AbortSignal, key?: string) {
  if (upstream.status >= 300 && upstream.status < 400) {
    await upstream.body?.cancel()
    throw Error()
  }
  const type = (upstream.headers.get('content-type') ?? '').split(';')[0].toLowerCase().trim()
  const safeType = type === 'text/event-stream' || type === 'application/json' ? type : 'text/plain'
  const retry = upstream.headers.get('retry-after')
  if (retry && /^\d{1,8}$/.test(retry)) res.setHeader('Retry-After', retry)
  res.writeHead(upstream.status, { 'Content-Type': safeType + '; charset=utf-8' })
  if (!upstream.body) return res.end()
  res.flushHeaders()
  const decoder = new TextDecoder()
  let total = 0,
    pending = ''
  const reader = upstream.body.getReader()
  try {
    for (;;) {
      const { done, value } = await reader.read()
      total += value?.byteLength ?? 0
      if (total > maxBytes) throw Error()
      let text = pending + decoder.decode(value, { stream: !done })
      pending = ''
      if (key) {
        text = text.replaceAll(key, '[REDACTED]')
        if (!done) {
          let keep = Math.min(key.length - 1, text.length)
          while (keep && !text.endsWith(key.slice(0, keep))) keep--
          if (keep) {
            pending = text.slice(-keep)
            text = text.slice(0, -keep)
          }
        }
      }
      if (text && !res.write(text)) await once(res, 'drain', { signal })
      if (done) break
    }
    res.end()
  } finally {
    await reader.cancel().catch(() => {})
  }
}

export async function startServer({
  port = 4288,
  targets = [],
  webRoot,
  timeoutMs = 600_000,
}: ServerOptions = {}) {
  if (!Number.isSafeInteger(port) || port < 0 || port > 65535) throw Error('无效的端口')
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 3_600_000)
    throw Error('上游时限应在 1 至 3600000 毫秒之间')
  const root = webRoot ?? fileURLToPath(new URL('../../apps/web/dist/', import.meta.url))
  const providers = configure(targets, process.env)
  const token = randomBytes(32).toString('hex')
  async function handle(req: IncomingMessage, res: ServerResponse) {
    const host = req.socket.localPort === 80 ? '127.0.0.1' : '127.0.0.1:' + req.socket.localPort
    const origin = 'http://' + host
    const site = req.headers['sec-fetch-site']
    const path = req.url ?? ''
    const landing =
      req.method === 'GET' &&
      (path === '/' || path === '/index.html') &&
      req.headers['sec-fetch-mode'] === 'navigate' &&
      req.headers['sec-fetch-dest'] === 'document'
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('Referrer-Policy', 'no-referrer')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin')
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; frame-src 'none'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self' https: http://127.0.0.1:* http://localhost:*; form-action 'none'",
    )
    if (
      req.headers.host !== host ||
      (req.headers.origin !== undefined && req.headers.origin !== origin) ||
      (site && site !== 'same-origin' && site !== 'none' && !landing)
    )
      return json(res, 403, { error: '仅允许本机同源访问' })
    if (
      req.method === 'GET' &&
      path === '/_modelkit/targets' &&
      req.headers['x-modelkit'] === 'discover'
    )
      return json(res, 200, { targets: Array.from(providers.values(), (p) => p.info), token })
    if (path !== '/_modelkit/request') {
      if (req.method === 'GET' || req.method === 'HEAD')
        return serveFile(req, res, path.split('?')[0], root)
      return json(res, 404, { error: '未找到资源' })
    }
    if (
      req.method !== 'POST' ||
      req.headers['x-modelkit'] !== token ||
      req.headers['content-type']?.split(';')[0].trim() !== 'application/json'
    )
      return json(res, 403, { error: '请刷新页面并重新选择本地连接' })
    let upstream: ReturnType<typeof prepare>
    try {
      const packet = await readPacket(req)
      if (packet === undefined) return json(res, 413, { error: '请求超过 32 MiB' })
      upstream = prepare(packet, providers)
    } catch {
      return json(res, 400, { error: '请检查上游配置、模型协议、请求头或 JSON 数据' })
    }
    const cancel = new AbortController()
    const timer = AbortSignal.timeout(timeoutMs)
    const signal = AbortSignal.any([cancel.signal, timer])
    const stop = () => cancel.abort()
    res.once('close', stop)
    if (res.destroyed) return stop()
    try {
      const { target, method, body, headers, key } = upstream
      const response = await fetch(target, {
        method,
        headers,
        body,
        redirect: 'error',
        credentials: 'omit',
        signal,
      })
      await forward(response, res, signal, key)
    } catch {
      if (res.headersSent) res.destroy()
      else if (!res.destroyed)
        json(res, timer.aborted ? 504 : 502, {
          error: timer.aborted ? '上游请求超时' : '上游连接失败或返回重定向',
        })
    } finally {
      res.off('close', stop)
    }
  }
  const server = createServer((req, res) => {
    handle(req, res).catch(() => {
      if (!res.headersSent) json(res, 500, { error: '本地服务请求失败' })
      else res.destroy()
    })
  })
  server.requestTimeout = 60_000
  server.listen(port, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw Error('无法启动本地服务')
  return {
    origin: new URL('http://127.0.0.1:' + address.port).origin,
    close: async () => {
      const closed = once(server, 'close')
      server.close()
      server.closeAllConnections()
      await closed
    },
  }
}
