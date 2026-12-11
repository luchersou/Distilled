/**
 * Prettier's ideas, one at a time: run with `npm run example`.
 *
 * 1. Messy code in, the same output however it was written.
 * 2. The Doc behind a line of code: groups and lines, no decisions yet.
 * 3. The same Doc printed at three widths: the printer decides.
 * 4. Hugging, member chains and the "fluid" assignment.
 * 5. Comments and blank lines survive; JSON goes through the same printer.
 */
import { format, printDocToDebug, printToDoc } from '../src/index.ts'

const section = (title: string) => console.log(`\n── ${title} ${'─'.repeat(Math.max(0, 68 - title.length))}\n`)
const ruler = (width: number) => console.log('·'.repeat(width) + '|')

section('1. Messy in, consistent out')
const messy = `import {useState,useEffect} from 'react'
const   API_URL='https://api.example.com/v1'
export   default function   TodoList( {userId,filter='all'} ){
const [todos,setTodos]=useState([ ])
useEffect(()=>{fetch(API_URL+'/users/'+userId+'/todos').then(res=>res.json()).then(data=>setTodos(data))},[userId])
const visible=todos.filter(todo=>filter==='all'||filter==='done'&&todo.done||filter==='open'&&!todo.done)
return visible.length===0?null:visible.map(todo=>({id:todo.id,label:todo.title.trim(),done:Boolean(todo.done)}))
}`
console.log(format(messy))

section('2. The Doc for one line (what --debug-print-doc shows)')
// The debug output is JavaScript, so the formatter formats it, as Prettier does.
const line = 'const total = price * quantity + shipping'
console.log(`${line}\n`)
console.log(format(printDocToDebug(printToDoc(line)), { printWidth: 60 }))

section('3. One Doc, three widths')
const call = 'const user = await createUser({ name: "Ada Lovelace", email: "ada@example.com", role: "admin" })'
// At 30 columns even `createUser({` does not fit: the last layout, one argument per line.
for (const printWidth of [100, 60, 30]) {
  ruler(printWidth)
  console.log(format(call, { printWidth }))
}

section('4. Hugging, member chains, fluid assignments')
console.log(
  format(`app.get("/users/:id", async (req, res) => { const user = await db.users.findById(req.params.id); res.json(user) })
setTimeout(() => { console.log("tick") }, 1000)
const names = users.filter(isActive).map(getName)
const report = orders.filter((order) => order.paid).map((order) => order.total).reduce((sum, total) => sum + total, 0)
const shortName = someFunction(argumentNumberOne, argumentNumberTwo, argumentNumberThree)
const isEligible = customer.age >= 18 && customer.country === "BR" && !customer.flags.includes("blocked")`),
)

section('5. Comments, blank lines and JSON')
console.log(
  format(`/**
     * Retries a request.
       * @param fn the request
     */
async function retry(fn, times = 3) { // three is enough
  for (let i = 0; i < times; i++) {
    try { return await fn() } catch (error) { /* try again */ }


    await sleep(2 ** i * 100)
  }
}`),
)
console.log(format('{"name":"distilled","private":true,"scripts":{"test":"vitest run","typecheck":"tsc --noEmit"},"files":["src","README.md"]}', { parser: 'json' }))
