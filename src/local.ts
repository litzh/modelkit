import type { ApiProtocol } from './config.ts'

export interface LocalTarget {
  id: string
  name: string
  baseUrl: string
  hasKey: boolean
}

type Discovery = { targets: LocalTarget[]; token: string }
const sessions = new WeakMap<LocalTarget, { token: string; origin: string }>()

/** No fallback to a remote relay. Static deployments can still use the normal SDK. */
export async function discoverLocal(): Promise<LocalTarget[]> {
  const where = globalThis.location
  if (!where || where.protocol !== 'http:' || where.hostname !== '127.0.0.1') return []
  try {
    const response = await fetch(where.origin + '/_modelkit/targets', {
      headers: { 'X-ModelKit': 'discover', Accept: 'application/json, text/html' },
      redirect: 'error',
      credentials: 'omit',
      cache: 'no-store',
      signal: AbortSignal.timeout(3000),
    })
    if (!response.ok || !response.headers.get('content-type')?.startsWith('application/json'))
      return []
    const { targets, token } = (await response.json()) as Discovery
    if (!Array.isArray(targets) || typeof token !== 'string' || !token) return []
    for (const t of targets) sessions.set(t, { token, origin: where.origin })
    return targets
  } catch {
    return []
  }
}

function protocol(request: Request): ApiProtocol {
  const path = new URL(request.url).pathname
  if (request.headers.has('x-goog-api-key') || /:(streamG|g)enerateContent$/.test(path))
    return 'gemini'
  if (request.headers.has('anthropic-version') || path.endsWith('/messages')) return 'anthropic'
  if (path.endsWith('/responses')) return 'openai-responses'
  return 'openai-chat'
}

/** Inject this transport as send. Only a target returned by discoverLocal can be used. */
export function localFetch(target: LocalTarget, api?: ApiProtocol): typeof fetch {
  return async (input, init) => {
    const session = sessions.get(target)
    if (!session || session.origin !== globalThis.location?.origin)
      throw Error('请刷新页面并重新选择本地连接')
    const req = new Request(input, init)
    req.signal.throwIfAborted()
    const body = req.method === 'POST' ? await req.text() : undefined
    return fetch(session.origin + '/_modelkit/request', {
      method: 'POST',
      signal: req.signal,
      credentials: 'omit',
      redirect: 'error',
      cache: 'no-store',
      referrerPolicy: 'no-referrer',
      headers: { 'content-type': 'application/json', 'X-ModelKit': session.token },
      body: JSON.stringify({
        id: target.id,
        api: api ?? protocol(req),
        url: req.url,
        method: req.method,
        headers: Object.fromEntries(req.headers),
        body,
      }),
    })
  }
}
