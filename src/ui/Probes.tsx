import { useEffect, useRef, useState } from 'react'
import { Download, Play, Square } from 'lucide-react'
import { createModelClient } from '../client.ts'
import { clientOptions } from '../session.ts'
import { protocolLabels, validateProfile } from '../connections.ts'
import {
  estimateRequests,
  probeIds,
  probeLabels,
  probeModel,
  statusLabels,
  type ProbeId,
  type ProbeResult,
} from '../probes.ts'
import type { Workspace } from './Connections.tsx'

const hints: Record<ProbeId, string> = {
  text: '验证非流式请求能否正常返回文本。',
  stream: '检查 SSE 响应和文本增量。',
  usage: '检查流式响应中的输入和输出 Token 数。',
  system: '验证能否按系统消息指定的格式回答。',
  history: '验证能否读回上一轮的内容。',
  image: '请模型识别一张纯色 PNG。',
  json: '提示模型输出 JSON，并校验结果。未启用结构化输出。',
  tools: '检查调用的名称与参数。',
  parallel: '检查同一响应中是否有多次调用。',
  roundtrip: '回填模拟工具结果后验证最终回答，最多两次请求。',
  thinking: '发送思考参数，只确认接口是否接受。',
  cancel: '收到首段文本即停止读取，服务端可能继续计费。',
}

interface Report {
  time: string
  model: string
  api: string
  demo: boolean
  selected: ProbeId[]
  results: ProbeResult[]
  state: 'running' | 'complete' | 'cancelled' | 'failed'
}
function exportReport(data: Report) {
  const url = URL.createObjectURL(
    new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }),
  )
  const link = document.createElement('a')
  link.href = url
  link.download = 'modelkit-probes.json'
  link.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

export function Probes({ workspace }: { workspace: Workspace }) {
  return <ProbePanel key={workspace.profile.id} workspace={workspace} />
}

function ProbePanel({ workspace }: { workspace: Workspace }) {
  const { connection, profile } = workspace
  const [selected, setSelected] = useState<ProbeId[]>(['text', 'stream', 'roundtrip'])
  const [report, setReport] = useState<Report>()
  const [current, setCurrent] = useState<ProbeId>()
  const [error, setError] = useState('')
  const controller = useRef<AbortController | null>(null)
  useEffect(() => {
    setReport(undefined)
    setError('')
    return () => controller.current?.abort()
  }, [profile, connection.baseUrl, connection.apiKey, connection.localId])
  const running = report?.state === 'running'
  const total = estimateRequests(selected)
  const all = selected.length === probeIds.length

  async function run() {
    if (controller.current || !selected.length) return
    const abort = new AbortController()
    controller.current = abort
    setError('')
    setReport(undefined)
    try {
      const { config, extraBody } = validateProfile(profile, connection)
      const client = createModelClient(clientOptions(connection))
      const ids = probeIds.filter((id) => selected.includes(id))
      setReport({
        time: new Date().toISOString(),
        model: config.model,
        api: config.api,
        demo: !!connection.demo,
        selected: ids,
        results: [],
        state: 'running',
      })
      for (const id of ids) {
        abort.signal.throwIfAborted()
        setCurrent(id)
        const result = await probeModel(client, config, id, abort.signal, extraBody)
        setReport((prev) => prev && { ...prev, results: [...prev.results, result] })
      }
      setReport((prev) => prev && { ...prev, state: 'complete' })
    } catch {
      if (!abort.signal.aborted) setError('无法启动检测，请检查当前连接、请求参数和模型 ID。')
      setReport((prev) => prev && { ...prev, state: abort.signal.aborted ? 'cancelled' : 'failed' })
    } finally {
      setCurrent(undefined)
      controller.current = null
    }
  }

  return (
    <section className="mk-probes" aria-label="能力检测">
      <header>
        <div>
          <strong>能力检测</strong>
          <p>
            {connection.name} · {profile.config.model} · {protocolLabels[profile.config.api]}
          </p>
        </div>
        <button
          type="button"
          disabled={!report || running}
          onClick={() => report && exportReport(report)}
        >
          <Download />
          导出报告
        </button>
        {running ? (
          <button type="button" onClick={() => controller.current?.abort()}>
            <Square />
            取消检测
          </button>
        ) : (
          <button type="button" className="mk-primary" disabled={!total} onClick={run}>
            <Play />
            开始检测
          </button>
        )}
      </header>
      <div className="mk-probe-summary">
        <label>
          <input
            type="checkbox"
            disabled={running}
            checked={all}
            onChange={() => setSelected(all ? [] : probeIds)}
          />
          全选
        </label>
        <span>
          已选 {selected.length} 项，最多 {total} 次请求
        </span>
        <small>
          {connection.demo ? '离线模拟，无网络费用。' : '检测会调用当前模型，可能产生费用。'}
        </small>
      </div>
      {error && <p role="alert">{error}</p>}
      {report && (
        <p role="status">
          {report.state === 'cancelled'
            ? '已取消'
            : running
              ? '检测中'
              : report.state === 'failed'
                ? '已停止'
                : '检测完成'}
          {' · '}
          {report.results.length} / {report.selected.length} 项{' · '}
          {report.model} · {report.api} · {new Date(report.time).toLocaleTimeString()}
        </p>
      )}
      <div className="mk-probe-rows">
        {probeIds.map((id) => {
          const result = report?.results.find((row) => row.id === id)
          return (
            <div className="mk-probe-row" key={id}>
              <label>
                <input
                  type="checkbox"
                  disabled={running}
                  checked={selected.includes(id)}
                  onChange={(e) =>
                    setSelected(
                      e.target.checked ? [...selected, id] : selected.filter((x) => x !== id),
                    )
                  }
                />
                {probeLabels[id]}
              </label>
              <span data-result={result?.status}>
                {result ? statusLabels[result.status] : id === current ? '检测中' : '—'}
              </span>
              <small>{result ? result.durationMs + ' ms' : ''}</small>
              <p>{result?.detail ?? hints[id]}</p>
            </div>
          )
        })}
      </div>
    </section>
  )
}
