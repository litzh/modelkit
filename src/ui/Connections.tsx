import { useEffect, useRef, useState, type FormEvent } from 'react'
import { ChevronDown, Link2, Plus, RotateCcw, Settings2, Trash2, X } from 'lucide-react'
import { modelConfigSchema, type ModelConfig, type ApiProtocol } from '../config.ts'
import {
  decodeBook,
  demoBook,
  encodeBook,
  listModels,
  protocolLabels,
  protocols,
  validateConnection,
  validateProfile,
  type Connection,
  type ConnectionBook,
  type Profile,
} from '../connections.ts'
import { discoverLocal, localFetch, type LocalTarget } from '../local.ts'
import { RequestError } from '../transport.ts'

const storeKey = 'modelkit.connections.v1'
interface Snapshot {
  book: ConnectionBook
  remembered: Set<string>
  raw: string | null
  memoryOnly?: boolean
  unreadable?: boolean
  generation: Map<string, number>
  error: string
}
function restore(previous?: Snapshot): Snapshot {
  const empty: Snapshot = {
    book: { connections: [], profiles: [] },
    remembered: new Set(),
    raw: null,
    generation: new Map(),
    error: '',
  }
  if (typeof window === 'undefined') return empty
  if (previous?.memoryOnly) return previous
  let raw: string | null
  try {
    raw = localStorage.getItem(storeKey)
  } catch {
    return { ...empty, memoryOnly: true, error: '浏览器存储不可用，连接和密钥仅在当前页面生效。' }
  }
  if (previous && previous.raw === raw) return previous
  if (!raw) return empty
  try {
    const book = decodeBook(raw)
    const remembered = new Set(book.connections.filter((c) => c.apiKey).map((c) => c.id))
    // Only preserve a tab-only key when the persisted connection is unchanged.
    for (const service of book.connections) {
      if (service.apiKey || previous?.remembered.has(service.id)) continue
      const old = previous?.book.connections.find((c) => c.id === service.id)
      if (!old?.apiKey) continue
      const { apiKey, ...fields } = old
      if (JSON.stringify(fields) === JSON.stringify(service)) service.apiKey = apiKey
    }
    return { ...empty, book, raw, remembered }
  } catch {
    return { ...empty, raw, unreadable: true, error: '无法读取连接设置，已保留原始记录。' }
  }
}
function serviceSnapshot(book: ConnectionBook, id: string) {
  return JSON.stringify([
    book.connections.find((c) => c.id === id),
    book.profiles.filter((p) => p.connectionId === id),
  ])
}
function upsert<T extends { id: string }>(rows: T[], value: T) {
  return rows.some((x) => x.id === value.id)
    ? rows.map((x) => (x.id === value.id ? value : x))
    : [...rows, value]
}

export function useConnections() {
  const [state, update] = useState(() => restore())
  const current = useRef(state)
  const [demo] = useState(demoBook)
  const [targets, setTargets] = useState<LocalTarget[]>([])
  const [active, setActive] = useState(demo.profiles[0].id)
  const [edits, modify] = useState(new Map<string, Profile>())
  const { book, remembered } = state
  function refresh() {
    const latest = restore(current.current)
    if (latest !== current.current) {
      const old = current.current
      // Invalidate only editors for the services changed by the other tab.
      // Unrelated service drafts, including their tab-only keys, stay intact.
      latest.generation = new Map(old.generation)
      for (const { id } of old.book.connections) {
        if (serviceSnapshot(old.book, id) !== serviceSnapshot(latest.book, id))
          latest.generation.set(id, (old.generation.get(id) ?? 0) + 1)
      }
      current.current = latest
      update(latest)
      modify(
        (edits) =>
          new Map(
            [...edits].filter(
              ([, p]) =>
                serviceSnapshot(old.book, p.connectionId) ===
                serviceSnapshot(latest.book, p.connectionId),
            ),
          ),
      )
    }
    return latest
  }
  useEffect(() => {
    function changed(event: StorageEvent) {
      if (event.key === storeKey || event.key === null) refresh()
    }
    window.addEventListener('storage', changed)
    window.addEventListener('pageshow', refresh)
    refresh()
    return () => {
      window.removeEventListener('storage', changed)
      window.removeEventListener('pageshow', refresh)
    }
  }, [])
  useEffect(() => {
    let alive = true
    void discoverLocal().then((items) => {
      if (alive) setTargets(items)
    })
    return () => {
      alive = false
    }
  }, [])
  const connections = [
    ...demo.connections,
    ...book.connections.map((c) => {
      if (!c.localId) return c
      const target = targets.find((t) => t.id === c.localId && t.baseUrl === c.baseUrl)
      return {
        ...c,
        localTarget: target,
        hasKey: target?.hasKey,
        apiKey: target?.hasKey ? undefined : c.apiKey,
      }
    }),
  ]
  const profiles = [...demo.profiles, ...book.profiles].map((p) => edits.get(p.id) ?? p)
  const profile = profiles.find((p) => p.id === active) ?? profiles[0]
  const connection = connections.find((c) => c.id === profile.connectionId)!
  function edit(p: Profile) {
    if (!profiles.some((old) => old.id === p.id && old.connectionId === p.connectionId))
      throw Error('无此模型预设。')
    modify((prev) => new Map(prev).set(p.id, p))
  }
  function reset(id: string) {
    modify((prev) => {
      const next = new Map(prev)
      next.delete(id)
      return next
    })
  }
  async function persist(
    id: string,
    change: (base: ConnectionBook, keys: Set<string>) => ConnectionBook,
  ) {
    const commit = () => {
      const latest = refresh()
      if (latest.unreadable) throw Error(latest.error)
      if (serviceSnapshot(latest.book, id) !== serviceSnapshot(book, id))
        throw Error('此连接已在其他页面更改或删除，请重新打开后再试。')
      const keys = new Set(latest.remembered)
      const next = change(latest.book, keys)
      if (latest.memoryOnly) {
        current.current = { ...latest, book: next }
        update(current.current)
        return
      }
      const storage = encodeBook(next, keys)
      let raw = latest.raw
      let error = ''
      try {
        localStorage.setItem(storeKey, storage)
        raw = storage
      } catch {
        error = '无法写入浏览器存储，本次修改仅在当前页面生效。之前保存的密钥可能仍在浏览器中。'
      }
      current.current = { book: next, remembered: keys, raw, error, generation: latest.generation }
      update(current.current)
    }
    if (!current.current.memoryOnly && navigator.locks)
      await navigator.locks.request(storeKey, commit)
    else commit()
  }
  async function save(service: Connection, preset: Profile | undefined, saveKey: boolean) {
    const clean = validateConnection(service)
    if (
      clean.localId &&
      !targets.some((t) => t.id === clean.localId && t.baseUrl === clean.baseUrl)
    )
      throw Error('当前本地服务未提供这个目标，请重新选择。')
    await persist(clean.id, (base, keys) => {
      if (saveKey && clean.apiKey && !clean.localId) keys.add(clean.id)
      else keys.delete(clean.id)
      return {
        connections: upsert(base.connections, clean),
        profiles: preset ? upsert(base.profiles, validateProfile(preset, clean)) : base.profiles,
      }
    })
    if (preset) {
      reset(preset.id)
      setActive(preset.id)
    }
  }
  async function remove(serviceId: string, presetId?: string) {
    const keep = (p: Profile) => (presetId ? p.id !== presetId : p.connectionId !== serviceId)
    await persist(serviceId, (base, keys) => {
      if (!presetId) keys.delete(serviceId)
      return {
        connections: base.connections.filter((c) => !!presetId || c.id !== serviceId),
        profiles: base.profiles.filter(keep),
      }
    })
    modify((prev) => new Map([...prev].filter(([, p]) => keep(p))))
    if (!keep(profile))
      setActive(
        current.current.book.profiles.find((p) => p.connectionId === serviceId)?.id ??
          demo.profiles[0].id,
      )
  }
  return {
    connections,
    profiles,
    connection,
    profile,
    select: setActive,
    targets,
    edits,
    edit,
    reset,
    save,
    remove,
    remembered,
    error: state.error,
    generation: state.generation,
  }
}

type BrowserWorkspace = ReturnType<typeof useConnections>
export type Workspace = Omit<BrowserWorkspace, 'save' | 'remove' | 'generation'> & {
  save: (...args: Parameters<BrowserWorkspace['save']>) => void | Promise<void>
  remove: (...args: Parameters<BrowserWorkspace['remove']>) => void | Promise<void>
  generation?: ReadonlyMap<string, number>
}
type Props = { workspace: Workspace }

function Protocol({ value, onChange }: { value: ApiProtocol; onChange: (v: ApiProtocol) => void }) {
  return (
    <select value={value} onChange={(e) => onChange(e.target.value as ApiProtocol)}>
      {protocols.map((api) => (
        <option value={api} key={api}>
          {protocolLabels[api]}
        </option>
      ))}
    </select>
  )
}
function NumberField({
  label,
  value,
  onChange,
  max,
  min = 0,
  step = 'any',
  placeholder = '默认',
}: {
  label: string
  value?: number
  onChange: (v: number | undefined) => void
  max?: number
  min?: number
  step?: string
  placeholder?: string
}) {
  return (
    <label>
      {label}
      <input
        type="number"
        placeholder={placeholder}
        min={min}
        max={max}
        step={step}
        value={value ?? ''}
        onChange={(e) => onChange(e.target.value === '' ? undefined : e.target.valueAsNumber)}
      />
    </label>
  )
}
function Params({
  config,
  onChange,
}: {
  config: ModelConfig
  onChange: (config: ModelConfig) => void
}) {
  function patch(v: Partial<ModelConfig>) {
    onChange({ ...config, ...v })
  }
  return (
    <>
      <NumberField
        label="温度"
        value={config.temperature}
        max={2}
        onChange={(temperature) => patch({ temperature })}
      />
      <NumberField
        label="输出上限"
        value={config.maxTokens || undefined}
        max={1000000}
        step="1"
        onChange={(v) => patch({ maxTokens: v ?? 0 })}
      />
      <NumberField
        label="超时（秒）"
        value={config.timeout || undefined}
        min={1}
        max={3600}
        step="1"
        onChange={(v) => patch({ timeout: v ?? 600 })}
      />
      {config.api !== 'openai-responses' && (
        <label>
          思考模式
          <select
            value={config.thinking}
            onChange={(e) =>
              patch({
                thinking: e.target.value as ModelConfig['thinking'],
                ...(e.target.value === 'disabled' ? { effort: '' } : {}),
              })
            }
          >
            <option value="default">默认</option>
            <option value="enabled">开启</option>
            <option value="disabled">关闭</option>
          </select>
        </label>
      )}
      <label>
        思考档位
        <input
          value={config.effort}
          placeholder="默认"
          disabled={config.thinking === 'disabled'}
          onChange={(e) => patch({ effort: e.target.value })}
        />
      </label>
      {config.api === 'openai-chat' && (
        <label>
          上限字段
          <select
            value={config.tokenField}
            onChange={(e) => patch({ tokenField: e.target.value as ModelConfig['tokenField'] })}
          >
            <option>max_completion_tokens</option>
            <option>max_tokens</option>
          </select>
        </label>
      )}
      {config.api === 'openai-chat' && (
        <label className="mk-check">
          <input
            type="checkbox"
            disabled={!config.stream}
            checked={config.streamUsage}
            onChange={(e) => patch({ streamUsage: e.target.checked })}
          />
          流式用量
        </label>
      )}
    </>
  )
}

function blankProfile(service: Connection): Profile {
  return {
    id: crypto.randomUUID(),
    name: '',
    connectionId: service.id,
    config: { ...modelConfigSchema.parse({ model: 'draft', api: service.defaultApi }), model: '' },
  }
}
function jsonObject(raw: string, label: string) {
  if (!raw.trim()) return undefined
  try {
    const value = JSON.parse(raw)
    if (value && typeof value === 'object' && !Array.isArray(value)) return value
  } catch {}
  throw Error(label + '须为 JSON 对象。')
}
function ServiceForm({
  workspace,
  initial,
  initialProfile,
  onClose,
}: Props & { initial: Connection; initialProfile?: Profile; onClose: () => void }) {
  const [service, setService] = useState(initial)
  const [profile, setProfile] = useState(() => initialProfile ?? blankProfile(initial))
  const [remember, setRemember] = useState(workspace.remembered.has(initial.id))
  const [headers, setHeaders] = useState(JSON.stringify(initial.headers, null, 2) ?? '')
  const [extra, setExtra] = useState(JSON.stringify(initialProfile?.extraBody, null, 2) ?? '')
  const [models, setModels] = useState<string[]>([])
  const [loading, setLoading] = useState(false)
  const [message, setMessage] = useState('')
  const [error, setError] = useState('')
  const request = useRef<AbortController | null>(null)
  useEffect(() => () => request.current?.abort(), [])
  const existing = workspace.connections.some((c) => c.id === service.id)
  const presetSaved = workspace.profiles.some((p) => p.id === profile.id)
  const cfg = profile.config
  const patch = (p: Partial<Profile>) => setProfile((prev) => ({ ...prev, ...p }))
  const configure = (p: Partial<ModelConfig>) => patch({ config: { ...cfg, ...p } })
  const local = workspace.targets.find(
    (t) => t.id === service.localId && t.baseUrl === service.baseUrl,
  )
  function changeBase(baseUrl: string, target?: LocalTarget) {
    request.current?.abort()
    setService({
      id: service.id,
      name: service.name || target?.name || '',
      baseUrl,
      defaultApi: service.defaultApi,
      localId: target?.id,
    })
    setModels([])
    setHeaders('')
    setRemember(false)
    setMessage('')
    setError('')
  }
  function readService() {
    return validateConnection({
      ...service,
      name: service.name || service.id,
      headers: jsonObject(headers, '扩展请求头'),
    })
  }
  async function getModels() {
    setMessage('')
    setError('')
    setLoading(true)
    setModels([])
    const controller = new AbortController()
    request.current = controller
    try {
      const data = readService()
      if (service.localId && !local) throw Error('本地目标不可用，请重新选择。')
      const list = await listModels(data, cfg.api, {
        signal: controller.signal,
        send: local ? localFetch(local, cfg.api) : undefined,
      })
      if (controller.signal.aborted) return
      setModels(list)
      setMessage(
        list.length
          ? '已获取 ' + list.length + ' 个模型，可在模型 ID 中选择。'
          : '模型列表为空，请手动填写。',
      )
    } catch (e) {
      if (!controller.signal.aborted)
        setError(
          e instanceof RequestError
            ? '获取失败，HTTP ' + e.code
            : '未取得列表，请检查地址、凭据和跨域设置，或手动填写模型 ID。',
        )
    } finally {
      setLoading(false)
    }
  }
  async function save(e: FormEvent) {
    e.preventDefault()
    setError('')
    try {
      if (!service.name.trim()) throw Error('请填写连接名称。')
      const data = readService()
      if (!cfg.model.trim() && (presetSaved || profile.name.trim())) throw Error('请填写模型 ID。')
      const model = cfg.model.trim()
        ? {
            ...profile,
            name: profile.name.trim() || cfg.model.trim(),
            extraBody: jsonObject(extra, '扩展请求体'),
          }
        : undefined
      await workspace.save(data, model, remember)
      if (model) onClose()
      else setMessage('已保存连接。继续填写模型 ID 即可创建预设。')
    } catch (e) {
      setError(e instanceof Error ? e.message : '保存失败。')
    }
  }
  async function remove(preset: boolean) {
    if (!confirm(preset ? '删除此模型预设？' : '删除此服务连接及其全部预设？')) return
    try {
      await workspace.remove(service.id, preset ? profile.id : undefined)
      onClose()
    } catch (e) {
      setError(e instanceof Error ? e.message : '删除失败。')
    }
  }
  return (
    <form onSubmit={save}>
      <div className="mk-mgrid">
        <fieldset>
          <legend>服务连接</legend>
          <label>
            连接名称
            <input
              placeholder="如 我的服务"
              value={service.name}
              onChange={(e) => setService({ ...service, name: e.target.value })}
            />
          </label>
          <label>
            请求方式
            <select
              value={service.localId ?? ''}
              onChange={(e) => {
                const target = workspace.targets.find((t) => t.id === e.target.value)
                changeBase(target?.baseUrl ?? '', target)
              }}
            >
              <option value="">浏览器直连</option>
              {service.localId && !local && (
                <option disabled value={service.localId}>
                  目标不可用
                </option>
              )}
              {workspace.targets.map((t) => (
                <option key={t.id} value={t.id}>
                  本地服务 · {t.name}
                </option>
              ))}
            </select>
          </label>
          {!workspace.targets.length && (
            <small>当前仅可直连。通过本地服务启动并配置上游后可在这里选择目标。</small>
          )}
          <label>
            Base URL
            <input
              type="url"
              readOnly={!!service.localId}
              placeholder="https://example.com/v1"
              value={service.baseUrl}
              onChange={(e) => changeBase(e.target.value)}
            />
          </label>
          <label>
            默认协议
            <Protocol
              value={service.defaultApi ?? 'openai-chat'}
              onChange={(api) => {
                setService({ ...service, defaultApi: api })
                if (!presetSaved) configure({ api, thinking: 'default' })
              }}
            />
          </label>
          {local?.hasKey ? (
            <small>本地服务已配置密钥。</small>
          ) : (
            <label>
              API Key
              <input
                type="password"
                autoComplete="off"
                placeholder="仅供当前页面使用，修改地址会清空"
                value={service.apiKey ?? ''}
                onChange={(e) => setService({ ...service, apiKey: e.target.value })}
              />
            </label>
          )}
          {!service.localId && (
            <>
              <label className="mk-check">
                <input
                  type="checkbox"
                  checked={remember}
                  onChange={(e) => setRemember(e.target.checked)}
                />
                保存后在此浏览器记住密钥
              </label>
              {remember && (
                <small className="mk-warning">
                  密钥将明文保存在本机，同源脚本可读取。取消勾选并保存可删除已保存的密钥。
                </small>
              )}
              <details open={headers.trim() ? true : undefined}>
                <summary>扩展请求头</summary>
                <textarea
                  aria-label="扩展请求头"
                  value={headers}
                  rows={3}
                  placeholder={'{"OpenAI-Project":"project-id"}'}
                  onChange={(e) => setHeaders(e.target.value)}
                />
                <small>只填公开字段。扩展请求头随连接保存。</small>
              </details>
            </>
          )}
          {existing && (
            <button type="button" className="mk-danger" onClick={() => remove(false)}>
              <Trash2 />
              删除连接
            </button>
          )}
        </fieldset>
        <fieldset>
          <legend>模型预设</legend>
          <label>
            预设名称
            <input
              placeholder="默认使用模型 ID"
              value={profile.name}
              onChange={(e) => patch({ name: e.target.value })}
            />
          </label>
          <label>
            接口协议
            <Protocol
              value={cfg.api}
              onChange={(api) => {
                configure({ api, thinking: 'default' })
                setModels([])
              }}
            />
          </label>
          <label>
            模型 ID
            <input
              placeholder="手动填写或从列表中选择"
              value={cfg.model}
              list="mk-model-list"
              onChange={(e) => configure({ model: e.target.value })}
            />
          </label>
          <datalist id="mk-model-list">
            {models.map((m) => (
              <option key={m} value={m} />
            ))}
          </datalist>
          <button type="button" onClick={getModels} disabled={!service.baseUrl || loading}>
            {loading ? '正在获取…' : '获取模型列表'}
          </button>
          <label className="mk-check">
            <input
              type="checkbox"
              checked={cfg.stream}
              onChange={(e) => configure({ stream: e.target.checked })}
            />
            流式输出
          </label>
          <div className="mk-fields">
            <Params config={cfg} onChange={(config) => patch({ config })} />
          </div>
          <details>
            <summary>费用与扩展请求体</summary>
            <small>每百万 Token 的参考价格，输入和输出请使用同一币种。</small>
            <div className="mk-fields">
              <NumberField
                label="输入单价"
                value={profile.inputPrice}
                onChange={(inputPrice) => patch({ inputPrice })}
              />
              <NumberField
                label="输出单价"
                value={profile.outputPrice}
                onChange={(outputPrice) => patch({ outputPrice })}
              />
            </div>
            <textarea
              aria-label="扩展请求体"
              value={extra}
              rows={3}
              placeholder={'{"extra_parameter":true}'}
              onChange={(e) => setExtra(e.target.value)}
            />
            <small>只填公开参数，避免与协议字段冲突。</small>
          </details>
          {presetSaved && (
            <button type="button" className="mk-danger" onClick={() => remove(true)}>
              <Trash2 />
              删除预设
            </button>
          )}
        </fieldset>
      </div>
      <div className="mk-save">
        {error ? <span role="alert">{error}</span> : <small role="status">{message}</small>}
        <button type="button" onClick={onClose}>
          关闭
        </button>
        <button className="mk-primary" type="submit">
          {cfg.model.trim() ? '保存并使用' : '保存连接'}
        </button>
      </div>
    </form>
  )
}

export function ConnectionManager({
  workspace,
  onClose,
  create = false,
}: Props & { onClose: () => void; create?: boolean }) {
  const modal = useRef<HTMLDialogElement>(null)
  const services = workspace.connections.filter((c) => !c.demo)
  const initial = create
    ? undefined
    : (services.find((s) => s.id === workspace.connection.id) ?? services[0])
  const [id, select] = useState(() => initial?.id ?? crypto.randomUUID())
  const [pid, setPid] = useState(
    initial?.id === workspace.connection.id ? workspace.profile.id : undefined,
  )
  const saved = services.find((s) => s.id === id)
  const service: Connection = saved ?? { id, name: '', baseUrl: '', defaultApi: 'openai-chat' }
  const presets = workspace.profiles.filter((p) => p.connectionId === id)
  const preset = pid === undefined ? presets[0] : presets.find((p) => p.id === pid)
  useEffect(() => {
    const d = modal.current!
    d.showModal()
    return () => d.close()
  }, [])
  return (
    <dialog className="mk-manager" ref={modal} onCancel={onClose} aria-label="连接与预设">
      <div className="mk-mhead">
        <strong>连接与预设</strong>
        <button type="button" aria-label="关闭管理窗口" onClick={onClose}>
          <X />
        </button>
      </div>
      <div className="mk-mbar">
        <select
          aria-label="选择服务"
          value={saved?.id ?? ''}
          onChange={(e) => {
            select(e.target.value || crypto.randomUUID())
            setPid(undefined)
          }}
        >
          <option value="">＋ 新建连接</option>
          {services.map((s) => (
            <option key={s.id} value={s.id}>
              {s.name}
            </option>
          ))}
        </select>
        <select
          aria-label="选择模型预设"
          value={preset?.id ?? ''}
          onChange={(e) => setPid(e.target.value)}
        >
          <option value="">＋ 新建预设</option>
          {presets.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </select>
      </div>
      <ServiceForm
        key={id + '/' + (preset?.id ?? '') + '/' + (workspace.generation?.get(id) ?? 0)}
        workspace={workspace}
        initial={service}
        initialProfile={preset}
        onClose={onClose}
      />
    </dialog>
  )
}

export function Connections({ workspace, compact }: Props & { compact?: boolean }) {
  const [manager, setManager] = useState<'new' | 'edit'>()
  const { profile, connection, connections, profiles, select, edits, edit, reset } = workspace
  const cfg = profile.config
  function patch(p: Partial<ModelConfig>) {
    edit({ ...profile, config: { ...cfg, ...p } })
  }
  return (
    <div className="mk-conn">
      <div className="mk-cbar">
        <strong>连接与预设</strong>
        <button title="管理连接" aria-label="管理连接" onClick={() => setManager('edit')}>
          <Settings2 />
        </button>
        <button title="新建连接" aria-label="新建连接" onClick={() => setManager('new')}>
          <Plus />
        </button>
      </div>
      {workspace.error && <small role="alert">{workspace.error}</small>}
      {!compact && (
        <>
          <div className="mk-list">
            {connections.map((c) => (
              <div key={c.id}>
                <div className="mk-caption">
                  <Link2 />
                  {c.name}
                  <small>{c.demo ? '示例' : c.localId ? '本地' : '直连'}</small>
                </div>
                {profiles
                  .filter((p) => p.connectionId === c.id)
                  .map((p) => (
                    <button
                      key={p.id}
                      aria-pressed={p.id === profile.id}
                      title={p.config.model}
                      onClick={() => select(p.id)}
                    >
                      <i />
                      <span>{p.name}</span>
                      {edits.has(p.id) && <small>已改</small>}
                    </button>
                  ))}
              </div>
            ))}
          </div>
          <div className="mk-cactive">
            <div className="mk-cbar">
              <strong>当前请求</strong>
              {edits.has(profile.id) && (
                <button aria-label="重置参数" onClick={() => reset(profile.id)}>
                  <RotateCcw />
                </button>
              )}
            </div>
            <label>
              接口协议
              <Protocol value={cfg.api} onChange={(api) => patch({ api, thinking: 'default' })} />
            </label>
            <label>
              模型 ID
              <input value={cfg.model} onChange={(e) => patch({ model: e.target.value })} />
            </label>
            <label className="mk-check">
              <input
                type="checkbox"
                checked={cfg.stream}
                onChange={(e) => patch({ stream: e.target.checked })}
              />
              流式输出
            </label>
            <details>
              <summary>
                生成参数 <ChevronDown />
              </summary>
              <div className="mk-fields">
                <Params config={cfg} onChange={(config) => edit({ ...profile, config })} />
              </div>
            </details>
            {connection.localId && !connection.localTarget && (
              <small role="alert">本地目标不可用，请重新选择连接。</small>
            )}
            {edits.has(profile.id) && (
              <small>
                本次调整仅在当前页面生效。
                {!connection.demo && <button onClick={() => setManager('edit')}>管理并保存</button>}
              </small>
            )}
          </div>
        </>
      )}
      {manager && (
        <ConnectionManager
          workspace={workspace}
          create={manager === 'new'}
          onClose={() => setManager(undefined)}
        />
      )}
    </div>
  )
}
