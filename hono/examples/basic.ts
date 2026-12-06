/**
 * A tour of the model: build an app, serve it with the Node adapter, and
 * call it through the typed RPC client.
 * Run it with `npm run example` (Node 24 runs TypeScript files directly).
 */
import type { AddressInfo } from 'node:net'
import { serve } from '../src/adapter/node-server.ts'
import { hc, Hono, HTTPException, logger } from '../src/index.ts'

interface Todo {
  id: number
  title: string
  done: boolean
}

const todos: Todo[] = [{ id: 1, title: 'Read the conceptual model', done: true }]

// 1. A sub-app. Chaining the calls keeps every route in the type.
const todoRoutes = new Hono()
  .get('/', (c) => c.json(todos))
  .get('/:id', (c) => {
    const todo = todos.find((t) => t.id === Number(c.req.param('id')))
    if (!todo) throw new HTTPException(404, { message: 'Todo not found' })
    return c.json(todo)
  })
  .post('/', async (c) => {
    const { title } = await c.req.json<{ title: string }>()
    const todo: Todo = { id: todos.length + 1, title, done: false }
    todos.push(todo)
    return c.json(todo, 201)
  })

// 2. The main app: middleware first (they run in registration order), then routes.
const app = new Hono()
app.use(logger())
app.use(async (c, next) => {
  await next()
  c.header('X-Powered-By', 'conceptual-hono')
})
const api = app.route('/todos', todoRoutes)

// 3. Serve it. `app.fetch` is all the adapter needs.
const server = serve(app, { port: 0, hostname: '127.0.0.1' }, async ({ port }: AddressInfo) => {
  const baseUrl = `http://127.0.0.1:${port}`
  console.log(`Listening on ${baseUrl}\n`)

  // 4. The client's types come from `typeof api`; nothing is generated.
  const client = hc<typeof api>(baseUrl)

  const created = await client.todos.$post({ json: { title: 'Write the Hono model' } })
  console.log('Created:', await created.json()) // typed as Todo

  const one = await client.todos[':id'].$get({ param: { id: '2' } })
  console.log('Fetched:', await one.json(), '| X-Powered-By:', one.headers.get('X-Powered-By'))

  const missing = await client.todos[':id'].$get({ param: { id: '99' } })
  console.log('Missing:', missing.status, await missing.text())

  const all = await client.todos.$get()
  console.log('All:', (await all.json()).map((todo) => todo.title))

  server.close()
})
