import type { Connection } from './connections.ts'
import { localFetch } from './local.ts'
import { demoFetch } from './demo.ts'
import { validateHeaders } from './transport.ts'

export function clientOptions(connection: Connection) {
  const { baseUrl, apiKey = '', localId, localTarget, demo } = connection
  if (localId && (!localTarget || localTarget.id !== localId || localTarget.baseUrl !== baseUrl))
    throw Error('本地服务目标不可用，请重新选择连接')
  const headers = validateHeaders(connection.headers)
  const serverHasKey = Boolean(localId && localTarget?.hasKey)
  return {
    baseUrl,
    apiKey: demo || serverHasKey ? '' : apiKey,
    serverHasKey,
    headers,
    send: demo ? demoFetch : localId ? localFetch(localTarget!) : fetch,
  }
}
