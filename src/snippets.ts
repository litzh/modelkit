import type { RequestPreview } from './diagnostics.ts'
export type Language = 'curl' | 'javascript' | 'python'
const quote = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'"
const js = (s: unknown) => JSON.stringify(s)
export function snippet(request: RequestPreview, language: Language): string {
  const body = JSON.stringify(request.body, null, 2)
  const auth = (k: string) => /^(authorization|x-api-key|x-goog-api-key)$/i.test(k)
  const prefix = (k: string) => (k.toLowerCase() === 'authorization' ? 'Bearer ' : '')
  const entries = Object.entries(request.headers)
  if (language === 'curl') {
    const headers = entries.map(
      ([k, v]) =>
        '-H ' + (auth(k) ? quote(k + ': ' + prefix(k)) + '"$MODEL_API_KEY"' : quote(k + ': ' + v)),
    )
    return [
      'curl --no-buffer --request POST ' + quote(request.url),
      ...headers,
      '--data-binary ' + quote(body),
    ].join(' ' + String.fromCharCode(92) + '\n  ')
  }
  const python = language === 'python'
  const key = python ? 'os.environ["MODEL_API_KEY"]' : 'process.env.MODEL_API_KEY'
  const headers = entries
    .map(([k, v]) => '  ' + js(k) + ': ' + (auth(k) ? js(prefix(k)) + ' + ' + key : js(v)))
    .join(',\n')
  if (python)
    return (
      'import os, requests\n\nheaders = {\n' +
      headers +
      '\n}\nresponse = requests.post(' +
      js(request.url) +
      ', headers=headers, data=' +
      js(body) +
      '.encode("utf-8"), stream=True, allow_redirects=False, timeout=600)\nresponse.raise_for_status()\nfor line in response.iter_lines():\n    print(line.decode("utf-8"))'
    )
  return (
    'const response = await fetch(' +
    js(request.url) +
    ', {\n  method: "POST", redirect: "error",\n  headers: {\n' +
    headers +
    '\n  },\n  body: ' +
    js(body) +
    '\n})\nif (!response.ok) throw Error("HTTP " + response.status)\nfor await (const text of response.body.pipeThrough(new TextDecoderStream())) process.stdout.write(text)'
  )
}
