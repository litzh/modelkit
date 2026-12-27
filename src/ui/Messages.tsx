import { useEffect, useRef, useState } from 'react'
import {
  Braces,
  FileImage,
  ImagePlus,
  MessageSquarePlus,
  Plus,
  ScanSearch,
  Trash2,
  Wrench,
  X,
} from 'lucide-react'
import type { ModelReply } from '../types.ts'
import {
  createDraft,
  definitions,
  empty,
  exampleTool,
  pretty,
  readImage,
  type Draft,
  type Row,
} from './draft.ts'

type CallReply = Extract<ModelReply, { status: 'tool_calls' }>
interface MessagesProps {
  draft: Draft
  change: (value: Draft) => void
  inspect: (id: number) => void
  error: (message: string) => void
}
export function Messages({ draft, change, inspect, error }: MessagesProps) {
  const [open, show] = useState(!!draft.tools)
  const rowEnd = useRef<HTMLDivElement>(null)
  const latest = useRef<Draft | undefined>(draft)
  useEffect(() => {
    latest.current = draft
    return () => {
      latest.current = undefined
    }
  }, [draft])
  useEffect(() => {
    if (draft.tools) show(true)
  }, [!!draft.tools])
  useEffect(() => {
    if (draft.rows.length > 1) rowEnd.current?.scrollIntoView({ block: 'nearest' })
  }, [draft.rows.length])
  const patch = (index: number, patch: Partial<Row>) =>
    change({
      ...draft,
      rows: draft.rows.map((row, i) => (i === index ? { ...row, ...patch } : row)),
    })
  const addTool = () => {
    try {
      const current = definitions(draft.tools)
      const tools = pretty([...current.filter((t) => t.name !== exampleTool.name), exampleTool])
      const fresh = draft.rows.length === 1 && !draft.rows[0].text && !draft.rows[0].images?.length
      change({
        ...draft,
        tools,
        rows: fresh ? createDraft('北京今天天气怎么样？').rows : draft.rows,
      })
      show(true)
    } catch (e) {
      error(String(e))
    }
  }
  return (
    <>
      <div className="mk-message">
        <div className="mk-row">
          <strong className="mk-role">SYSTEM</strong>
          <span className="mk-note">系统消息 · 可选</span>
        </div>
        <textarea
          aria-label="系统消息"
          rows={2}
          placeholder="设定助手的角色或回答风格…"
          value={draft.system}
          onChange={(e) => change({ ...draft, system: e.target.value })}
        />
      </div>
      {draft.rows.map((row, i) => {
        const last = i === draft.rows.length - 1
        const images = row.images ?? []
        return (
          <div className="mk-message" key={i}>
            <div className="mk-row">
              <strong className={'mk-role mk-' + row.role}>{row.role.toUpperCase()}</strong>
              <span className="mk-note">{row.role === 'user' ? '用户消息' : '助手消息'}</span>
              <div className="mk-spacer" />
              {row.requestId != null && (
                <button className="mk-btn mk-plain" onClick={() => inspect(row.requestId!)}>
                  <ScanSearch />
                  检查
                </button>
              )}
              {row.role === 'user' && !last && (
                <>
                  <button
                    className="mk-btn mk-plain"
                    onClick={() => change({ ...draft, rows: draft.rows.slice(0, i + 1) })}
                  >
                    从此重试
                  </button>
                  <button
                    className="mk-btn mk-plain"
                    title="删除此轮"
                    aria-label="删除此轮"
                    onClick={() =>
                      change({
                        ...draft,
                        rows: draft.rows.filter((_, j) => j !== i && j !== i + 1),
                      })
                    }
                  >
                    <Trash2 />
                  </button>
                </>
              )}
              {row.role === 'user' && (
                <label className="mk-btn mk-plain mk-upload">
                  <ImagePlus />
                  图片
                  <input
                    type="file"
                    aria-label="添加图片"
                    accept="image/jpeg,image/png,image/webp,image/gif"
                    multiple
                    onChange={async (e) => {
                      const files = Array.from(e.target.files ?? [])
                      e.target.value = ''
                      try {
                        if (files.length + images.length > 8)
                          throw Error('每条消息最多添加 8 张图片')
                        const loaded = await Promise.all(files.map(readImage))
                        if (latest.current !== draft) {
                          if (latest.current) error('消息已更改，请再次添加图片。')
                          return
                        }
                        patch(i, { images: [...images, ...loaded] })
                      } catch (err) {
                        error(String(err))
                      }
                    }}
                  />
                </label>
              )}
            </div>
            <textarea
              aria-label={
                last
                  ? '用户消息'
                  : (row.role === 'user' ? '用户消息 ' : '助手消息 ') + Math.floor(i / 2 + 1)
              }
              rows={last ? 4 : 2}
              placeholder={row.role === 'user' ? '输入消息，或添加图片…' : '填写上一轮的助手回答…'}
              value={row.text}
              onChange={(e) => patch(i, { text: e.target.value })}
            />
            {images.map((photo, j) => (
              <div key={j} className="mk-image">
                <img src={'data:' + photo.mimeType + ';base64,' + photo.data} alt={photo.name} />
                <FileImage />
                {photo.name}
                <button
                  className="mk-btn mk-plain"
                  aria-label="移除图片"
                  onClick={() => patch(i, { images: images.filter((_, k) => j !== k) })}
                >
                  <X />
                </button>
              </div>
            ))}
            {row.turns?.map((turn, j) => (
              <details key={j} className="mk-tool-history">
                <summary>已回填 {turn.calls.length} 项工具结果</summary>
                <pre>{pretty(turn.calls)}</pre>
                <button
                  className="mk-btn"
                  onClick={() => patch(i, { turns: row.turns?.slice(0, j) })}
                >
                  移除此批及后续工具结果
                </button>
              </details>
            ))}
          </div>
        )
      })}
      <div className="mk-row mk-wrap" ref={rowEnd}>
        <button
          className="mk-btn mk-plain"
          onClick={() =>
            change({ ...draft, rows: [...draft.rows, { role: 'assistant', text: '' }, empty()] })
          }
        >
          <MessageSquarePlus />
          添加轮次
        </button>
        <button className="mk-btn mk-plain" aria-pressed={open} onClick={() => show(!open)}>
          <Wrench />
          工具定义{draft.tools.trim() ? ' · 已配置' : ''}
        </button>
        <button className="mk-btn mk-plain" onClick={addTool}>
          <Plus />
          添加工具示例
        </button>
      </div>
      {open && (
        <div className="mk-tool-editor">
          <label>
            <span className="mk-row">
              <Braces />
              工具定义 JSON
            </span>
            <textarea
              rows={7}
              spellCheck={false}
              aria-label="工具定义 JSON"
              className="mk-source"
              placeholder={pretty([exampleTool])}
              value={draft.tools}
              onChange={(e) => change({ ...draft, tools: e.target.value })}
            />
          </label>
          <small className="mk-note">请填写工具定义数组。工具由你手动回填，不会执行代码。</small>
        </div>
      )}
    </>
  )
}

export function ToolResults({
  reply,
  submit,
  presets,
  busy,
  profileId,
}: {
  reply: CallReply
  profileId: string
  submit: (values: unknown[]) => void
  presets: Map<string, string>
  busy: boolean
}) {
  const [values, change] = useState(() =>
    reply.calls.map(
      ({ name }) =>
        presets.get(JSON.stringify([profileId, name])) ??
        (name === 'get_weather' ? '{"temperature": 26, "weather": "晴"}' : '{}'),
    ),
  )
  const [error, setError] = useState('')
  const [saved, mark] = useState<number>()
  return (
    <div className="mk-callset">
      {reply.calls.map((call, i) => (
        <div key={i} className="mk-call">
          <div className="mk-row">
            <Wrench />
            <strong>{call.name}</strong>
            <span className="mk-note">{call.id}</span>
          </div>
          <pre>{call.arguments}</pre>
          <label>
            工具结果 {i + 1} · JSON
            <textarea
              className="mk-source"
              aria-label={'工具结果 ' + (i + 1)}
              value={values[i]}
              rows={3}
              spellCheck={false}
              onChange={(e) => {
                const value = e.target.value
                mark(undefined)
                change(values.map((v, j) => (i === j ? value : v)))
              }}
            />
          </label>
          <button
            className="mk-btn mk-plain"
            disabled={busy}
            onClick={() => {
              try {
                JSON.parse(values[i])
                presets.set(JSON.stringify([profileId, call.name]), values[i])
                mark(i)
                setError('')
              } catch {
                setError('请输入合法的 JSON')
              }
            }}
          >
            {saved === i ? '已记住' : '为本预设记住此返回值'}
          </button>
        </div>
      ))}
      {error && (
        <p role="alert" className="mk-error">
          {error}
        </p>
      )}
      <button
        className="mk-btn mk-primary"
        disabled={busy}
        onClick={() => {
          try {
            const results = values.map((v) => JSON.parse(v))
            setError('')
            submit(results)
          } catch {
            setError('请为每个工具输入合法的 JSON 结果')
          }
        }}
      >
        提交工具结果并继续
      </button>
    </div>
  )
}
