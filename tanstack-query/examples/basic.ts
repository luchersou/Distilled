/**
 * The core without React, in Node: run with `npm run example`.
 *
 * A fake "server" with a todo list and some latency stands in for an API.
 */
import { MutationObserver, QueryClient, QueryObserver, queryOptions } from '../src/index.ts'

interface Todo {
  id: number
  title: string
}

const server = { todos: [{ id: 1, title: 'Read the conceptual model' }] as Todo[], requests: 0 }
const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

async function fetchTodos(): Promise<Todo[]> {
  server.requests++
  await delay(50)
  return server.todos.map((todo) => ({ ...todo }))
}

const client = new QueryClient()
const todosQuery = queryOptions({ queryKey: ['todos'], queryFn: fetchTodos })

// 1. Two "components" observe the same key: one request, shared.
const list = new QueryObserver(client, todosQuery)
const counter = new QueryObserver(client, { ...todosQuery, select: (todos) => todos.length })

const unsubscribeList = list.subscribe((result) => {
  console.log(`[list]    ${result.status}/${result.fetchStatus}`, result.data?.map((todo) => todo.title) ?? '')
})
const unsubscribeCounter = counter.subscribe((result) => console.log(`[counter] ${result.data ?? '-'} todos`))

await delay(100)
console.log(`requests so far: ${server.requests}  (two observers, one request)\n`)

// 2. A mutation with an optimistic update, then an invalidation.
const addTodo = new MutationObserver(client, {
  mutationFn: async (title: string) => {
    await delay(50)
    const todo = { id: server.todos.length + 1, title }
    server.todos = [...server.todos, todo]
    return todo
  },
  onMutate: (title) => {
    const previous = client.getQueryData(todosQuery.queryKey) // typed as Todo[] | undefined
    client.setQueryData(todosQuery.queryKey, (old = []) => [...old, { id: -1, title: `${title} (saving...)` }])
    return { previous }
  },
  onError: (_error, _title, context) => client.setQueryData(todosQuery.queryKey, context?.previous),
  onSettled: () => client.invalidateQueries({ queryKey: ['todos'] }),
})

console.log('--- mutate ---')
await addTodo.mutate('Write the README')
console.log(`requests so far: ${server.requests}\n`)

// 3. Structural sharing: a refetch with identical data keeps the same references.
const before = list.getCurrentResult().data
await list.refetch()
console.log('--- refetch with unchanged data ---')
console.log(`same array reference after refetch: ${list.getCurrentResult().data === before}`)

unsubscribeList()
unsubscribeCounter()
client.clear() // stops the garbage collection timers so Node can exit
