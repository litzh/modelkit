import { Fragment, useState } from 'react'
import {
  Braces,
  Check,
  Clipboard,
  Code2,
  Download,
  FileJson,
  PanelRightClose,
  X,
} from 'lucide-react'
import type { DebugEvent, DebugRecord, RequestPreview } from '../diagnostics.ts'
import { snippet } from '../snippets.ts'
import { compact, pretty } from './draft.ts'

type Language = 'curl' | 'javascript' | 'python'
const tabs = ['请求', '响应', '事件', '解析', '统计', '错误'] as const
export type InspectorTab = (typeof tabs)[number]

function Highlight({ value }: { value: string }) {
  if (value.length > 50000) return <>{value}</>
  const parts = value.split(
    /("(?:[^"\\]|\\.)*"(?=\s*:)|"(?:[^"\\]|\\.)*"|\b(?:true|false|null)\b|-?\d+(?:\.\d+)?)/g,
  )
  return (
    <>
      {parts.map((v, i) =>
        i % 2 ? (
          <span
            key={i}
            className={
              v.startsWith('"')
                ? parts[i + 1]?.trimStart().startsWith(':')
                  ? 'mk-key'
                  : 'mk-string'
                : 'mk-num'
            }
          >
            {v}
          </span>
        ) : (
          <Fragment key={i}>{v}</Fragment>
        ),
      )}
    </>
  )
}
export function Copy({ text, label = '复制' }: { text: string; label?: string }) {
  const [status, set] = useState('')
  async function copy() {
    try {
      await navigator.clipboard.writeText(text)
      set('已复制')
    } catch {
      set('复制失败')
    }
    setTimeout(() => set(''), 1800)
  }
  return (
    <button
      type="button"
      className="mk-btn mk-plain"
      onClick={copy}
      title={label}
      aria-label={label}
    >
      {status === '已复制' ? <Check /> : <Clipboard />}
      {status && <span>{status}</span>}
    </button>
  )
}
function Block({ value, title, open = true }: { value: unknown; title: string; open?: boolean }) {
  const [expanded, show] = useState(false)
  const full = typeof value === 'string' ? value : pretty(value)
  const preview =
    typeof value === 'string'
      ? value.length > 64000
        ? value.slice(0, 64000) + '…'
        : value
      : compact(value)
  return (
    <details className="mk-block" open={open}>
      <summary>{title}</summary>
      <div className="mk-block-body">
        <div className="mk-code-actions">
          {preview !== full && (
            <button className="mk-btn mk-plain" onClick={() => show(!expanded)}>
              {expanded ? '折叠' : '完整内容'}
            </button>
          )}
          <Copy text={full} label={'复制' + title} />
        </div>
        <pre>
          <Highlight value={expanded ? full : preview} />
        </pre>
      </div>
    </details>
  )
}
function responseText(text: string) {
  try {
    return JSON.parse(text) as unknown
  } catch {
    return text
  }
}
export function downloadJson(name: string, data: unknown) {
  const url = URL.createObjectURL(new Blob([pretty(data)], { type: 'application/json' }))
  const link = document.createElement('a')
  link.href = url
  link.download = name + '.json'
  link.click()
  setTimeout(() => URL.revokeObjectURL(url), 2000)
}
export function Metrics({
  record,
  cost,
  full = false,
}: {
  record: DebugRecord
  cost?: string
  full?: boolean
}) {
  const first = record.firstTokenMs
  const output = record.result?.usage.output
  const input = record.result?.usage.input
  const seconds = record.durationMs / 1000
  return (
    <dl className="mk-metrics">
      <div>
        <dt>首字延迟</dt>
        <dd>{first == null ? '—' : Math.round(first) + ' ms'}</dd>
      </div>
      <div>
        <dt>总耗时</dt>
        <dd>
          {record.durationMs >= 1000
            ? seconds.toFixed(2) + ' s'
            : Math.round(record.durationMs) + ' ms'}
        </dd>
      </div>
      <div>
        <dt>输入 tokens</dt>
        <dd>{input ?? '—'}</dd>
      </div>
      <div>
        <dt>输出 tokens</dt>
        <dd>{output ?? '—'}</dd>
      </div>
      {full && (
        <>
          <div>
            <dt>平均输出速度</dt>
            <dd>{output == null || !seconds ? '—' : (output / seconds).toFixed(1) + ' t/s'}</dd>
          </div>
          <div>
            <dt>估算费用</dt>
            <dd>{cost ?? '—'}</dd>
          </div>
        </>
      )}
    </dl>
  )
}

interface InspectorProps {
  tab: InspectorTab
  select: (tab: InspectorTab) => void
  record?: DebugRecord
  preview?: RequestPreview
  events?: DebugEvent[]
  error?: string
  busy?: boolean
  cost?: string
  close: () => void
}

export function Inspector({
  tab,
  select,
  record,
  preview,
  events = [],
  error,
  busy,
  cost,
  close,
}: InspectorProps) {
  const [language, choose] = useState<Language>('curl')
  const [source, setSource] = useState(false)
  const request = record?.request ?? preview
  const list = record?.events ?? events
  const failure = record?.error ?? error
  const status = record?.status
  const waiting = busy ? '等待服务响应…' : '发送请求后显示'
  const empty = (tip: string) => (
    <div className="mk-empty">
      <Braces />
      {tip}
    </div>
  )
  return (
    <aside className="mk-inspect" aria-label="请求检查器">
      <div className="mk-tools-head">
        <FileJson />
        <h2>检查器</h2>
        {status != null ? (
          <span className={'mk-tag ' + (status >= 400 ? 'mk-bad' : 'mk-good')}>HTTP {status}</span>
        ) : null}
        <div className="mk-spacer" />
        {record && (
          <button
            className="mk-btn mk-plain"
            title="导出脱敏记录"
            aria-label="导出脱敏记录"
            onClick={() => downloadJson('modelkit-record', record)}
          >
            <Download />
          </button>
        )}
        <button
          className="mk-btn mk-plain"
          disabled={!request}
          title="导出代码"
          aria-pressed={source}
          onClick={() => setSource(!source)}
        >
          <Code2 />
          导出代码
        </button>
        <button className="mk-btn mk-plain" aria-label="折叠检查器" onClick={close}>
          <PanelRightClose />
        </button>
      </div>
      <div className="mk-inspect-tabs">
        {tabs.map((t) => (
          <button
            key={t}
            aria-pressed={!source && tab === t}
            aria-label={t}
            onClick={() => {
              setSource(false)
              select(t)
            }}
          >
            {t}
            {t === '事件' && list.length > 0 && <small>{list.length}</small>}
            {t === '错误' && failure && <i />}
          </button>
        ))}
      </div>
      <div className="mk-inspect-scroll">
        {source && request ? (
          <>
            <div className="mk-row mk-languages">
              {(['curl', 'javascript', 'python'] as const).map((lang, i) => (
                <button
                  key={lang}
                  className="mk-btn"
                  aria-pressed={lang === language}
                  onClick={() => choose(lang)}
                >
                  {['cURL', 'JavaScript', 'Python'][i]}
                </button>
              ))}
              <div className="mk-spacer" />
              <button
                className="mk-btn mk-plain"
                aria-label="关闭代码"
                onClick={() => setSource(false)}
              >
                <X />
              </button>
            </div>
            <p className="mk-note">示例使用脱敏请求。运行前请检查目标地址、环境变量和请求内容。</p>
            <Block value={snippet(request, language)} title="调用示例" />
          </>
        ) : tab === '请求' ? (
          request ? (
            <>
              <div className="mk-endpoint">
                <strong>POST</strong>
                {request.url}
              </div>
              <Block title="请求头" value={request.headers} open={false} />
              <Block title="请求体" value={request.body} />
            </>
          ) : (
            empty(failure ?? '填写连接和消息以预览请求')
          )
        ) : tab === '响应' ? (
          record ? (
            <>
              <Block title="响应头" value={record.headers} open={false} />
              {record.truncated && (
                <p className="mk-note">响应预览达到记录上限，部分内容已省略。</p>
              )}
              <Block title="原始响应" value={responseText(record.raw)} />
            </>
          ) : (
            empty(waiting)
          )
        ) : tab === '事件' ? (
          list.length ? (
            <ol className="mk-events">
              {list.map((event, i) => (
                <li key={i}>
                  <small>
                    #{i + 1} · +{Math.round(event.ms)} ms
                  </small>
                  <pre>{compact(responseText(event.data))}</pre>
                </li>
              ))}
            </ol>
          ) : (
            empty(record ? '此请求未记录流式事件' : waiting)
          )
        ) : tab === '解析' ? (
          record?.result ? (
            <Block value={record.result} title="标准化结果" />
          ) : (
            empty(record ? '未获得有效模型响应' : waiting)
          )
        ) : tab === '统计' ? (
          record ? (
            <>
              <Metrics record={record} full cost={cost} />
              <p className="mk-note">
                输出速度按总耗时计算。费用按模型预设中的每百万 token 价格估算，缺少数据时显示横线。
              </p>
            </>
          ) : (
            empty(waiting)
          )
        ) : failure ? (
          <div role="alert" className="mk-error">
            {failure}
          </div>
        ) : (
          empty('暂无错误')
        )}
      </div>
      {record && tab !== '统计' && <Metrics record={record} cost={cost} />}
    </aside>
  )
}
