import { createModelClient, modelConfigSchema } from 'modelkit'
import { demoFetch } from 'modelkit/demo'
import { debugRequest } from 'modelkit/diagnostics'

const connection = { baseUrl: 'https://demo.invalid/v1', send: demoFetch }
const client = createModelClient(connection)
const config = modelConfigSchema.parse({ model: 'demo-chat' })
const request = { config, messages: [{ role: 'user', content: '你好' }] }

for await (const event of client.stream(request)) {
  if (event.type === 'text') process.stdout.write(event.text)
  if (event.type === 'error') throw event.error
  if (event.type === 'usage') console.log('\n', event.usage)
}

const body = { model: 'demo-chat', stream: false, messages: request.messages, top_p: 0.9 }
const record = await debugRequest(connection, request, { body })
console.log(record.request, record.result?.reply)
