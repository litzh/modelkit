import { useEffect, useMemo, useRef, useState } from 'react'
import {
  Boxes,
  ChevronRight,
  CircleGauge,
  Columns2,
  FilePlus2,
  History,
  LoaderCircle,
  MessageSquare,
  PanelLeftClose,
  PanelLeftOpen,
  PanelRightOpen,
  RotateCcw,
  Send,
  Square,
  SquareTerminal,
  Star,
  WandSparkles,
  X,
} from 'lucide-react'
import { protocolLabels } from '../connections.ts'
import { Connections, useConnections, type Workspace } from './Connections.tsx'
import { Probes } from './Probes.tsx'
import { Comparison, Records, resultText } from './RequestHistory.tsx'
import { Copy, Inspector, type InspectorTab } from './Inspector.tsx'
import { Messages, ToolResults } from './Messages.tsx'
import {
  empty,
  createDraft,
  extractMessages,
  jsonBody,
  pretty,
  type Draft,
  type Raw,
} from './draft.ts'
import {
  fieldsChanged,
  message,
  prepareInput,
  runRequest,
  snapshot,
  type Snapshot,
  type Streaming,
} from './execution.ts'

const sections = [
  ['debug', '请求调试', SquareTerminal],
  ['probes', '能力检测', CircleGauge],
  ['compare', '模型对比', Columns2],
  ['history', '历史记录', History],
] as const
type Page = (typeof sections)[number][0]
const blank: Streaming = { text: '', events: [] }

function Standalone() {
  const workspace = useConnections()
  return <Workbench workspace={workspace} />
}

export interface DebuggerProps {
  workspace?: Workspace
}
export function Debugger({ workspace }: DebuggerProps = {}) {
  return workspace ? <Workbench workspace={workspace} /> : <Standalone />
}

function Workbench({ workspace }: { workspace: Workspace }) {
  const { connection, profile, connections } = workspace
  const [page, navigate] = useState<Page>('debug')
  const [left, showLeft] = useState(
    () => typeof window === 'undefined' || window.innerWidth >= 1000,
  )
  const [right, showRight] = useState(true)
  const [tab, select] = useState<InspectorTab>('请求')
  const [draft, edit] = useState<Draft>(() => createDraft('用一句话解释为什么天空是蓝色的。'))
  const [rawMode, mode] = useState(false)
  const [raw, write] = useState<Raw>()
  const [error, report] = useState('')
  const [busy, pending] = useState(false)
  const [current, focus] = useState<Snapshot>()
  const [stream, update] = useState<Streaming>(blank)
  const [entries, store] = useState<Snapshot[]>([])
  const [favorites, pin] = useState<number[]>([])
  const [presets] = useState(() => new Map<string, string>())
  const sequence = useRef(0)
  function nextId() {
    return ++sequence.current
  }
  const cancel = useRef<AbortController | undefined>(undefined)
  const output = useRef<HTMLDivElement>(null)
  const activeRaw = rawMode ? raw : undefined
  const api = profile.config.api
  const linked =
    current?.profile.id === profile.id &&
    current.profile.connectionId === connection.id &&
    JSON.stringify(current.profile.config) === JSON.stringify(profile.config) &&
    JSON.stringify(current.profile.extraBody) === JSON.stringify(profile.extraBody)
  const preview = useMemo(() => {
    try {
      return { request: prepareInput(connection, profile, draft, activeRaw, connections).preview }
    } catch (e) {
      return { error: message(e, connections) }
    }
  }, [connection, profile, draft, activeRaw, connections])
  useEffect(() => () => cancel.current?.abort(), [])
  useEffect(() => {
    const media = window.matchMedia('(min-width:1000px)')
    function adapt() {
      showLeft(media.matches)
    }
    media.addEventListener('change', adapt)
    return () => media.removeEventListener('change', adapt)
  }, [])
  useEffect(() => {
    if (
      current &&
      (!linked || (current.record && current.record.request.url !== preview.request?.url))
    ) {
      focus(undefined)
      update(blank)
      select('请求')
    }
  }, [linked, current, preview.request?.url])
  function change(next: Draft) {
    edit(next)
    focus(undefined)
    report('')
    select('请求')
    update(blank)
  }
  function clear() {
    change(createDraft())
    mode(false)
    write(undefined)
  }
  function go(p: Page) {
    navigate(p)
    report('')
    if (window.innerWidth < 1000) showLeft(false)
  }
  function save(entry: Snapshot) {
    store((list) =>
      [entry, ...list.filter((i) => i.id !== entry.id)]
        .sort((a, b) => b.id - a.id)
        .filter((v, i) => i < 30 || favorites.includes(v.id)),
    )
  }
  function toggle(item: Snapshot) {
    if (!favorites.includes(item.id) && favorites.length >= 20) {
      report('最多收藏 20 项，请先取消部分收藏')
      return
    }
    pin((ids) => (ids.includes(item.id) ? ids.filter((id) => id !== item.id) : [...ids, item.id]))
  }
  function star() {
    try {
      const item = current ?? snapshot(nextId(), profile, draft, activeRaw, connections)
      if (!current) {
        save(item)
        focus(item)
      }
      toggle(item)
    } catch (e) {
      report(message(e, connections))
    }
  }
  function load(item: Snapshot) {
    const p = workspace.profiles.find(
      (v) => v.id === item.profile.id && v.connectionId === item.profile.connectionId,
    )
    if (!p) {
      report('原连接或预设已移除，请重新建立连接。')
      return
    }
    workspace.select(p.id)
    if (
      JSON.stringify(p.config) !== JSON.stringify(item.profile.config) ||
      JSON.stringify(p.extraBody) !== JSON.stringify(item.profile.extraBody)
    )
      workspace.edit({ ...p, config: item.profile.config, extraBody: item.profile.extraBody })
    edit(item.draft)
    focus(item)
    write(item.raw)
    mode(!!item.raw)
    update(blank)
    go('debug')
    select(item.error ? '错误' : '请求')
    showRight(true)
  }
  function startRaw(force = false) {
    report('')
    update(blank)
    try {
      if (raw && raw.text !== raw.base && !force) {
        mode(true)
        focus(undefined)
        select('请求')
        return
      }
      if (
        force &&
        raw &&
        raw.text !== raw.base &&
        !confirm('用当前消息重建 JSON？原始编辑内容将被替换。')
      )
        return
      const text = pretty(
        prepareInput(connection, profile, draft, undefined, connections).preview.body,
      )
      write({ text, base: text, api })
      mode(true)
      report('')
      focus(undefined)
      select('请求')
    } catch (e) {
      report(message(e, connections))
    }
  }
  function backToMessages() {
    report('')
    update(blank)
    if (!raw || raw.text === raw.base) {
      mode(false)
      focus(undefined)
      select('请求')
      return
    }
    try {
      const body = jsonBody(raw.text)
      if (raw.api !== api) throw Error('当前预设与原始 JSON 的协议不同')
      const next = extractMessages(body, api, draft)
      const proposed = prepareInput(connection, profile, next, undefined, connections).preview
      const fields = fieldsChanged(body, proposed.body)
      if (
        fields.length &&
        !confirm(
          '消息模式将按当前预设和工具定义重新生成这些字段：' +
            fields.join('、') +
            '。完整 JSON 会保留在原始编辑器中。继续导入消息？',
        )
      )
        return
      if (!fields.length) write(undefined)
      change(next)
      mode(false)
    } catch (e) {
      if (
        confirm(
          message(e, connections).replace(/。$/, '') + '。保留完整原始 JSON，返回之前的消息草稿？',
        )
      ) {
        mode(false)
        focus(undefined)
        report('')
      }
    }
  }
  async function run(next = draft) {
    if (busy) return
    report('')
    try {
      const row = next.rows.at(-1)
      if (!activeRaw && !row?.text.trim() && !row?.images?.length)
        throw Error('请先输入用户消息或添加图片。')
      prepareInput(connection, profile, next, activeRaw, connections)
      const entry = snapshot(nextId(), profile, next, activeRaw, connections)
      const control = new AbortController()
      cancel.current = control
      pending(true)
      edit(next)
      update(blank)
      focus(undefined)
      select('请求')
      const complete = await runRequest(entry, connection, connections, control.signal, update, {
        profile,
        draft: next,
        raw: activeRaw,
      })
      save(complete)
      focus(complete)
      select(complete.error ? '错误' : '响应')
      requestAnimationFrame(() => output.current?.scrollIntoView({ block: 'nearest' }))
    } catch (e) {
      report(message(e, connections))
    } finally {
      pending(false)
      cancel.current = undefined
    }
  }
  const reply = current?.record?.result?.reply
  const replyText = current ? resultText(current) : stream.text
  const frame = current?.record
  const main = page === 'debug'
  const transport = connection.demo ? '离线演示' : connection.localId ? '本地服务' : '浏览器直连'
  const currentError = error || current?.error || preview.error
  return (
    <div className="mk-debugger">
      <header className="mk-top">
        <div className="mk-logo">
          <span>
            <Boxes />
          </span>
          ModelKit
        </div>
        <nav aria-label="调试工具">
          {sections.map(([id, name, Icon]) => (
            <button
              key={id}
              disabled={busy}
              aria-current={page === id ? 'page' : undefined}
              onClick={() => go(id)}
            >
              <Icon />
              {name}
            </button>
          ))}
        </nav>
        <div className="mk-mode">
          <i />
          {transport}
        </div>
      </header>
      <div className="mk-toolbar">
        <button
          className="mk-btn mk-plain"
          aria-label={left ? '折叠连接' : '展开连接'}
          onClick={() => showLeft(!left)}
        >
          {left ? <PanelLeftClose /> : <PanelLeftOpen />}
        </button>
        <div className="mk-route">
          <span>{connection.name}</span>
          <ChevronRight />
          <strong>{profile.config.model}</strong>
        </div>
        <span className="mk-tag">{protocolLabels[api]}</span>
        <div className="mk-spacer" />
        {main && (
          <>
            <button className="mk-btn mk-plain" onClick={clear} disabled={busy}>
              <FilePlus2 />
              新建请求
            </button>
            <button
              className="mk-btn mk-plain"
              disabled={busy}
              aria-label="收藏请求"
              title="收藏请求"
              aria-pressed={favorites.includes(current?.id ?? -1)}
              onClick={star}
            >
              <Star fill={favorites.includes(current?.id ?? -1) ? 'currentColor' : 'none'} />
            </button>
            {!right && (
              <button className="mk-btn mk-plain" onClick={() => showRight(true)}>
                <PanelRightOpen />
                检查器
              </button>
            )}
          </>
        )}
      </div>
      <div className={'mk-shell' + (left ? ' mk-left' : '') + (right && main ? ' mk-right' : '')}>
        {left && (
          <>
            <button className="mk-shade" aria-label="收起侧栏" onClick={() => showLeft(false)} />
            <aside className="mk-sidebar" inert={busy}>
              <button className="mk-btn mk-mobile-close" onClick={() => showLeft(false)}>
                <X />
                关闭侧栏
              </button>
              <Connections workspace={workspace} />
            </aside>
          </>
        )}
        {!main && error && (
          <div className="mk-banner mk-error" role="alert">
            {error}
            <button className="mk-btn mk-plain" onClick={() => report('')}>
              <X />
            </button>
          </div>
        )}
        {page === 'probes' && (
          <div className="mk-sub">
            <Probes workspace={workspace} />
          </div>
        )}
        {page === 'compare' && (
          <Comparison
            workspace={workspace}
            report={report}
            nextId={nextId}
            record={save}
            inspect={load}
          />
        )}
        {page === 'history' && (
          <Records
            items={entries}
            load={load}
            toggle={toggle}
            isSaved={(id) => favorites.includes(id)}
            remove={(id) => {
              store((all) => all.filter((i) => i.id !== id))
              pin((ids) => ids.filter((v) => v !== id))
              if (id === current?.id) {
                focus(undefined)
                update(blank)
                select('请求')
              }
            }}
            clear={() => {
              if (confirm('清空当前页面的所有历史和收藏？')) {
                store([])
                pin([])
                clear()
              }
            }}
          />
        )}
        {main && (
          <>
            <section className="mk-work">
              <div className="mk-tools-head">
                <h2>请求编辑器</h2>
                <div className="mk-spacer" />
                <div className="mk-toggle">
                  <button
                    disabled={busy}
                    aria-pressed={!rawMode}
                    onClick={() => rawMode && backToMessages()}
                  >
                    <MessageSquare />
                    消息
                  </button>
                  <button
                    disabled={busy}
                    aria-pressed={rawMode}
                    onClick={() => !rawMode && startRaw()}
                  >
                    原始 JSON
                  </button>
                </div>
              </div>
              <div className="mk-editor-scroll">
                <fieldset
                  disabled={busy}
                  onKeyDown={(event) => {
                    if (
                      event.key === 'Enter' &&
                      (event.ctrlKey || event.metaKey) &&
                      !event.repeat
                    ) {
                      event.preventDefault()
                      void run()
                    }
                  }}
                >
                  {rawMode && raw ? (
                    <div className="mk-raw">
                      <div className="mk-row mk-wrap">
                        <span className="mk-note">
                          按下方 JSON 发送，忽略侧栏中的生成参数。消息草稿会独立保留。
                        </span>
                        <button className="mk-btn" onClick={() => startRaw(true)}>
                          <RotateCcw />
                          从消息重建
                        </button>
                        <button
                          className="mk-btn"
                          onClick={() => {
                            try {
                              write({ ...raw, text: pretty(jsonBody(raw.text)) })
                              report('')
                            } catch (e) {
                              report(message(e, connections))
                            }
                          }}
                        >
                          <WandSparkles />
                          格式化
                        </button>
                      </div>
                      <textarea
                        aria-label="原始请求 JSON"
                        spellCheck={false}
                        className="mk-source"
                        value={raw.text}
                        rows={17}
                        onChange={(event) => {
                          write({ ...raw, text: event.target.value })
                          report('')
                          focus(undefined)
                          select('请求')
                          update(blank)
                        }}
                      />
                    </div>
                  ) : (
                    <>
                      {raw?.text !== raw?.base && (
                        <div className="mk-note">
                          已保留独立 JSON 草稿。重新进入原始模式可查看或从消息重建。
                        </div>
                      )}
                      <Messages
                        draft={draft}
                        change={change}
                        error={report}
                        inspect={(id) => {
                          const item = entries.find((i) => i.id === id)
                          if (item) load(item)
                          else report('对应的请求已从历史中移除。')
                        }}
                      />
                    </>
                  )}
                </fieldset>
                <div className="mk-result" ref={output}>
                  <div className="mk-row">
                    <h3>模型输出</h3>
                    {busy ? (
                      <span className="mk-tag">
                        <LoaderCircle className="mk-spin" />
                        请求中
                      </span>
                    ) : (
                      reply && <span className="mk-tag">{reply.status}</span>
                    )}
                    <div className="mk-spacer" />
                    {replyText && <Copy label="复制模型输出" text={replyText} />}
                  </div>
                  {currentError && (
                    <p role="alert" className="mk-error">
                      {currentError}
                    </p>
                  )}
                  {replyText ? (
                    <p className="mk-output-text">{replyText}</p>
                  ) : (
                    !currentError &&
                    !reply && (
                      <p className="mk-note">
                        {busy
                          ? '等待第一个片段…'
                          : connection.demo
                            ? '发送一条消息体验离线响应，或添加工具示例模拟一次调用。'
                            : '点击发送后，在这里查看模型回复。'}
                      </p>
                    )
                  )}
                  {current && reply?.status === 'ok' && !activeRaw && (
                    <button
                      className="mk-btn"
                      onClick={() => {
                        change({
                          ...draft,
                          rows: [
                            ...draft.rows,
                            { role: 'assistant', text: reply.response, requestId: current.id },
                            empty(),
                          ],
                        })
                      }}
                    >
                      <MessageSquare />
                      继续对话
                    </button>
                  )}
                  {current &&
                    reply?.status === 'tool_calls' &&
                    (!activeRaw && linked ? (
                      <ToolResults
                        key={current.id}
                        busy={busy}
                        reply={reply}
                        profileId={profile.id}
                        presets={presets}
                        submit={(results) => {
                          const turns = [
                            ...(draft.rows.at(-1)?.turns ?? []),
                            {
                              content: reply.content,
                              reasoning: reply.reasoning,
                              raw: reply.raw,
                              calls: reply.calls.map((call, i) => ({ call, result: results[i] })),
                            },
                          ]
                          void run({
                            ...draft,
                            rows: draft.rows.map((row, i) =>
                              i === draft.rows.length - 1 ? { ...row, turns } : row,
                            ),
                          })
                        }}
                      />
                    ) : (
                      <p className="mk-note">
                        {activeRaw
                          ? '原始模式请手动编辑工具结果，或在消息模式重发后回填。'
                          : '请恢复当前请求对应的预设，再提交工具结果。'}
                      </p>
                    ))}
                </div>
              </div>
              <div className="mk-send">
                <span className="mk-note">
                  {connection.demo ? '本地模拟，无需密钥' : '请求可能产生费用'}
                </span>
                <div className="mk-spacer" />
                <kbd>⌘ / Ctrl + Enter</kbd>
                {busy ? (
                  <button className="mk-btn" onClick={() => cancel.current?.abort()}>
                    <Square />
                    停止
                  </button>
                ) : (
                  <button className="mk-btn mk-primary" onClick={() => run()}>
                    <Send />
                    发送
                  </button>
                )}
              </div>
            </section>
            {right && (
              <Inspector
                key={current?.id ?? 'draft'}
                tab={tab}
                select={select}
                preview={preview.request}
                record={frame}
                error={currentError}
                events={stream.events}
                busy={busy}
                cost={current?.cost}
                close={() => showRight(false)}
              />
            )}
          </>
        )}
      </div>
    </div>
  )
}
