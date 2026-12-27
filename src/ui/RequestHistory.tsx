import { useEffect, useRef, useState } from 'react'
import {
  ArrowUpRight,
  ChevronRight,
  Clock3,
  Download,
  Send,
  Square,
  Star,
  Trash2,
} from 'lucide-react'
import type { Workspace } from './Connections.tsx'
import { downloadJson, Metrics } from './Inspector.tsx'
import { createDraft } from './draft.ts'
import {
  message,
  prepareInput,
  runRequest,
  snapshot,
  type Snapshot,
  type Streaming,
} from './execution.ts'

export function resultText(item: Snapshot) {
  const result = item.record?.result?.reply
  return result?.status === 'tool_calls' ? result.content : (result?.response ?? '')
}

export function Comparison({
  workspace,
  nextId,
  inspect,
  report,
  record,
}: {
  workspace: Workspace
  nextId: () => number
  inspect: (entry: Snapshot) => void
  report: (error: string) => void
  record: (entry: Snapshot) => void
}) {
  const { profiles, connections } = workspace
  const [ids, select] = useState(() =>
    Array.from(new Set([workspace.profile.id, ...profiles.map((p) => p.id)])).slice(0, 2),
  )
  const [prompt, edit] = useState('请用三句话说明为什么天空是蓝色的。')
  const [system, role] = useState('')
  const [pending, setPending] = useState(false)
  const [streams, update] = useState<Record<string, Streaming>>({})
  const [cards, setCards] = useState<Record<string, Snapshot>>({})
  const cancel = useRef<AbortController | undefined>(undefined)
  useEffect(() => () => cancel.current?.abort(), [])
  const chosen = ids.flatMap((id) => profiles.filter((p) => p.id === id))
  async function launch() {
    const controller = new AbortController()
    cancel.current = controller
    report('')
    const draft = { ...createDraft(prompt), system }
    try {
      const tasks = chosen.map((p) => {
        const c = connections.find((s) => s.id === p.connectionId)
        if (!c) throw Error('请重新选择可用连接')
        prepareInput(c, p, draft, undefined, connections)
        return { p, c, entry: snapshot(nextId(), p, draft, undefined, connections) }
      })
      setCards({})
      update({})
      setPending(true)
      await Promise.all(
        tasks.map(async ({ p, c, entry }) => {
          const done = await runRequest(
            entry,
            c,
            connections,
            controller.signal,
            (s) => update((prev) => ({ ...prev, [p.id]: s })),
            { profile: p, draft },
          )
          record(done)
          setCards((prev) => ({ ...prev, [p.id]: done }))
        }),
      )
    } catch (e) {
      report(message(e, connections))
    } finally {
      setPending(false)
    }
  }
  return (
    <section className="mk-page">
      <div className="mk-row mk-wrap">
        <h2>模型对比</h2>
        <span className="mk-note">选择 2 至 4 个预设，同时发送一次相同的输入。</span>
      </div>
      <div className="mk-row mk-wrap">
        {profiles.map((p) => {
          const c = connections.find((item) => item.id === p.connectionId)
          return (
            <label className="mk-option" key={p.id}>
              <input
                type="checkbox"
                checked={ids.includes(p.id)}
                disabled={pending || (!ids.includes(p.id) && chosen.length >= 4)}
                onChange={(e) =>
                  select(e.target.checked ? [...ids, p.id] : ids.filter((id) => id !== p.id))
                }
              />
              {p.name} · {c?.name}
            </label>
          )
        })}
      </div>
      <label>
        系统消息
        <textarea
          rows={2}
          value={system}
          disabled={pending}
          placeholder="共同使用的系统消息（可选）"
          onChange={(e) => role(e.target.value)}
        />
      </label>
      <label>
        共同输入
        <textarea
          rows={3}
          value={prompt}
          disabled={pending}
          onChange={(e) => edit(e.target.value)}
        />
      </label>
      <div className="mk-row mk-wrap">
        {pending ? (
          <button className="mk-btn" onClick={() => cancel.current?.abort()}>
            <Square />
            停止全部
          </button>
        ) : (
          <button
            className="mk-btn mk-primary"
            disabled={chosen.length < 2 || !prompt.trim()}
            onClick={launch}
          >
            <Send />
            同时发送
          </button>
        )}
        <span className="mk-note">共 {chosen.length} 个请求。真实模型调用可能产生费用。</span>
      </div>
      <div className="mk-comparisons">
        {chosen.map((p) => {
          const item = cards[p.id]
          const profile = item?.profile ?? p
          return (
            <article key={p.id} className="mk-panel">
              <div className="mk-tools-head">
                <h3>{profile.name}</h3>
                <span className="mk-note">{profile.config.model}</span>
                <div className="mk-spacer" />
                {item && (
                  <button className="mk-btn mk-plain" onClick={() => inspect(item)}>
                    检查
                    <ArrowUpRight />
                  </button>
                )}
              </div>
              <p className={item?.error ? 'mk-error' : 'mk-output-text'}>
                {item
                  ? item.error || resultText(item) || item.record?.result?.reply.status
                  : streams[p.id]?.text || (pending ? '正在生成…' : '等待发送')}
              </p>
              {item?.record && <Metrics record={item.record} cost={item.cost} full />}
            </article>
          )
        })}
      </div>
    </section>
  )
}

export function Records({
  items,
  load,
  toggle,
  remove,
  isSaved,
  clear,
}: {
  items: Snapshot[]
  load: (value: Snapshot) => void
  toggle: (item: Snapshot) => void
  remove: (id: number) => void
  isSaved: (id: number) => boolean
  clear: () => void
}) {
  const [pinned, set] = useState(false)
  const visible = items.filter((i) => !pinned || isSaved(i.id))
  return (
    <section className="mk-page">
      <div className="mk-row mk-wrap">
        <h2>历史记录</h2>
        <span className="mk-note">最近 30 次请求和收藏仅保留在本页内存中。刷新页面将清空。</span>
        <div className="mk-spacer" />
        <button className="mk-btn" aria-pressed={pinned} onClick={() => set(!pinned)}>
          <Star />
          仅收藏
        </button>
        <button className="mk-btn" onClick={clear} disabled={!items.length}>
          <Trash2 />
          清空
        </button>
      </div>
      {!visible.length && (
        <div className="mk-empty">
          <Clock3 />
          {pinned ? '尚未收藏请求' : '发送一次请求后，在这里查看和重新编辑。'}
        </div>
      )}
      {visible.map((item) => (
        <article className="mk-recent" key={item.id}>
          <button
            aria-label={isSaved(item.id) ? '取消收藏' : '收藏请求'}
            className="mk-btn mk-plain"
            onClick={() => toggle(item)}
          >
            <Star fill={isSaved(item.id) ? 'currentColor' : 'none'} />
          </button>
          <div className="mk-recent-title">
            <strong>{item.title}</strong>
            <span className="mk-note">
              {new Date(item.stamp).toLocaleString()} · {item.profile.name} ·{' '}
              {item.profile.config.model}
            </span>
          </div>
          {item.record && <span className="mk-note">{Math.round(item.record.durationMs)} ms</span>}
          <span className={'mk-tag ' + (item.error ? 'mk-bad' : 'mk-good')}>
            {item.error ? '异常' : (item.record?.result?.reply.status ?? '草稿')}
          </span>
          <button className="mk-btn" onClick={() => load(item)}>
            重新编辑
            <ChevronRight />
          </button>
          {item.record && (
            <button
              className="mk-btn mk-plain"
              onClick={() => downloadJson('request-' + item.id, item.record)}
              aria-label="导出记录"
            >
              <Download />
            </button>
          )}
          <button className="mk-btn mk-plain" onClick={() => remove(item.id)} aria-label="删除记录">
            <Trash2 />
          </button>
        </article>
      ))}
    </section>
  )
}
