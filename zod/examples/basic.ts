/**
 * A tour of the model: run with `npm run example`.
 *
 * The scenario is a small API that receives untrusted JSON: a signup form and
 * a list of events. Each step prints what zod returns.
 */
import { z } from '../src/index.ts'

const section = (title: string) => console.log(`\n── ${title} ${'─'.repeat(60 - title.length)}`)

// 1. One schema gives a validator *and* a type.
section('Schemas and inferred types')

const Signup = z
  .object({
    // Checks run in order: trim first, then validate the trimmed string.
    email: z.string().trim().toLowerCase().email(),
    password: z.string().min(8, 'Use at least 8 characters'),
    confirm: z.string(),
    age: z.coerce.number().int().min(13).optional(),
    plan: z.enum(['free', 'pro']).default('free'),
  })
  .refine((data) => data.password === data.confirm, { error: 'Passwords do not match', path: ['confirm'] })

// { email: string; password: string; confirm: string; age?: number | undefined; plan: 'free' | 'pro' }
type Signup = z.infer<typeof Signup>

const user: Signup = Signup.parse({
  email: '  Ada@Example.com ',
  password: 'correct horse',
  confirm: 'correct horse',
  age: '36', // a form field: coerced to a number
})
console.log(user)

// 2. Every problem is reported at once, with its path.
section('Errors')

const result = Signup.safeParse({ email: 'ada@', password: 'short', confirm: 'nope', age: 9.5 })
if (!result.success) {
  console.log(z.prettifyError(result.error))
  console.log('\nflattenError →', z.flattenError(result.error).fieldErrors)
}

// The refinement on the whole object only runs once its properties are valid:
const mismatch = Signup.safeParse({ email: 'ada@example.com', password: '12345678', confirm: '87654321' })
console.log('\nrefinement →', mismatch.error?.issues)

// 3. Discriminated unions and transforms.
section('Discriminated union + transform')

const Event = z.discriminatedUnion('type', [
  z.object({ type: z.literal('click'), x: z.number(), y: z.number() }),
  z.object({ type: z.literal('scroll'), delta: z.number() }),
  z.object({ type: z.literal('visit'), at: z.coerce.date() }),
])

const Events = z.array(Event).transform((events) => events.filter((event) => event.type !== 'scroll'))

console.log(
  Events.parse([
    { type: 'click', x: 1, y: 2 },
    { type: 'scroll', delta: -40 },
    { type: 'visit', at: '2026-12-06T10:00:00Z' },
  ]),
)
console.log(Events.safeParse([{ type: 'click', x: 1 }, { type: 'drag' }]).error?.issues.map((issue) => issue.path))

// 4. Async refinements need parseAsync.
section('Async')

const registered = new Set(['ada@example.com'])
const NewEmail = z.email().refine(async (email) => !registered.has(email), 'Email already registered')

console.log('safeParseAsync() →', (await NewEmail.safeParseAsync('ada@example.com')).error?.issues)
try {
  NewEmail.parse('bob@example.com')
} catch (error) {
  console.log(`parse() → ${(error as Error).name}: ${(error as Error).message}`)
}
console.log('parseAsync() →', await NewEmail.parseAsync('bob@example.com'))
