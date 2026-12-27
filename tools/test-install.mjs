import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = realpathSync(mkdtempSync(join(tmpdir(), 'modelkit-install-')))
const sdk = fileURLToPath(new URL('../', import.meta.url))
const cwd = join(root, 'consumer')
const env = { ...process.env, NODE_PATH: '', NODE_OPTIONS: '' }
function npm(dir, args) {
  return execFileSync(
    'npm',
    [
      ...args,
      '--cache',
      join(root, 'cache'),
      '--ignore-scripts',
      '--offline',
      '--no-audit',
      '--no-fund',
    ],
    { cwd: dir, encoding: 'utf8', env, timeout: 90000 },
  )
}
const archives = new Map()
function pack(dir) {
  const file = join(dir, 'package.json')
  const { name, dependencies } = JSON.parse(readFileSync(file, 'utf8'))
  if (archives.has(name)) return
  const result = JSON.parse(npm(dir, ['pack', '--pack-destination', root, '--json']))
  const pkg = Array.isArray(result) ? result[0] : result[name]
  assert.equal(pkg.name, name)
  archives.set(name, join(root, pkg.filename))
  for (const dep of Object.keys(dependencies ?? {})) {
    let folder = dirname(createRequire(file).resolve(dep))
    while (
      !existsSync(join(folder, 'package.json')) ||
      JSON.parse(readFileSync(join(folder, 'package.json'), 'utf8')).name !== dep
    ) {
      assert.notEqual(folder, dirname(folder), dep)
      folder = dirname(folder)
    }
    pack(folder)
  }
}
try {
  mkdirSync(cwd)
  writeFileSync(join(cwd, 'package.json'), JSON.stringify({ private: true, type: 'module' }))
  pack(sdk)
  npm(cwd, ['install', '--no-save', ...archives.values()])
  const copy = join(cwd, 'node_modules', 'modelkit')
  assert.equal(realpathSync(copy), copy)
  assert.ok(!existsSync(join(copy, 'src')))
  assert.ok(!existsSync(join(cwd, 'node_modules', 'react')))
  for (const item of Object.values(
    JSON.parse(readFileSync(join(copy, 'package.json'), 'utf8')).exports,
  )) {
    for (const path of typeof item === 'string' ? [item] : Object.values(item))
      assert.ok(existsSync(join(copy, path)), path)
  }
  writeFileSync(
    join(cwd, 'consumer.mts'),
    `
    import {createModelClient,modelConfigSchema,type ModelRequest} from 'modelkit'
    import {demoFetch} from 'modelkit/demo'
    import {prepareRequest,debugRequest} from 'modelkit/diagnostics'
    import {snippet} from 'modelkit/snippets'
    import {probeModel} from 'modelkit/probes'
    import {clientOptions} from 'modelkit/session'
    import {demoBook} from 'modelkit/connections'
    import {protocols} from 'modelkit/protocols'
    import {discoverLocal} from 'modelkit/local'
    const options=clientOptions(demoBook().connections[0])
    if (options.send!==demoFetch || (await discoverLocal()).length || !protocols.gemini) throw Error()
    const client=createModelClient(options)
    const config=modelConfigSchema.parse({model:'mock',stream:false})
    const request:ModelRequest={config,messages:[{role:'user',content:'只回复 OK。'}]}
    const {reply}=await client.generate(request)
    if (reply.status!=='ok' || reply.response!=='OK') throw Error()
    if ((await probeModel(client,config,'text')).status!=='passed') throw Error()
    const preview=prepareRequest(options,request)
    if (!snippet(preview,'curl').includes('/chat/completions')) throw Error()
    if ((await debugRequest(options,request)).status!==200) throw Error()
  `,
  )
  execFileSync(
    process.execPath,
    [
      fileURLToPath(import.meta.resolve('typescript/bin/tsc')),
      '--noEmit',
      '--strict',
      '--module',
      'NodeNext',
      '--target',
      'ES2023',
      '--typeRoots',
      join(cwd, 'empty-types'),
      'consumer.mts',
    ],
    { cwd, env, stdio: 'inherit' },
  )
  execFileSync(process.execPath, ['consumer.mts'], { cwd, env, stdio: 'inherit' })
  const bin = join(copy, 'dist/server/cli.js')
  assert.match(
    execFileSync(process.execPath, [bin, '--help'], { cwd, env, encoding: 'utf8' }),
    /modelkit/,
  )
  if (existsSync(join(sdk, 'apps/web/dist/index.html'))) {
    assert.ok(existsSync(join(copy, 'apps/web/dist/index.html')))
  }
  console.log('ModelKit 独立安装验收通过，空缓存、无 React，SDK 类型、协议、调试与 CLI 均可用。')
} finally {
  rmSync(root, { recursive: true, force: true })
}
