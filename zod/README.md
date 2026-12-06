# Zod — conceptual model

A small, readable reimplementation of the core ideas behind
[**Zod**](https://github.com/colinhacks/zod) 4, the TypeScript-first schema
validation library. It is meant to be studied, not used in production: about
1,900 lines of code (about 2,500 with comments) that show how the real library
works.

Original project: **https://github.com/colinhacks/zod**

## Architecture in one picture

```
z.object({ name: z.string().min(2) })      factories only build a def; schemas are immutable
   │
   ▼
schema.parse(input)
   │  run({ value: input, issues: [] }, ctx)          a payload, not exceptions
   ▼
_zod.run = _zod.parse + checks
   │   parse   "is it an object?"  → for each key: child._zod.run(fresh payload)
   │                                  child issues come back with the key added to their path
   │   checks  .min() .email() .refine() ... run only if the type was right,
   │           and keep running after a failure (continue: true) to report everything
   ▼
payload.issues empty? ── yes ──► payload.value (the *output*: defaults, transforms applied)
   │ no
   ▼
finalizeIssue: message from the first error map that answers
   check → schema → parse call → z.config() → locale (en)
   ▼
throw new ZodError(issues)   (safeParse returns it instead)

Types: each class declares phantom _zod.output / _zod.input built from its
       children's → z.infer<typeof schema> reads _zod.output
```

| Concept | Where |
| --- | --- |
| Payload, parse context, `ZodAsyncError`, `NEVER`, `z.config()` | [src/core.ts](src/core.ts) |
| `parse` / `safeParse` / `parseAsync` / `safeParseAsync` | [src/parse.ts](src/parse.ts) |
| `ZodType`: `_zod.run`, check runner, immutable fluent methods, Standard Schema | [src/schemas.ts](src/schemas.ts) (top) |
| Primitives, literals and enums | [src/schemas.ts](src/schemas.ts) (`ZodString` … `ZodEnum`) |
| Arrays, tuples, objects (with output/input type inference), records | [src/schemas.ts](src/schemas.ts) (`ZodArray` … `ZodRecord`) |
| Unions, discriminated unions, intersections | [src/schemas.ts](src/schemas.ts) (`ZodUnion` … `ZodIntersection`) |
| Wrappers: optional, nullable, default, catch | [src/schemas.ts](src/schemas.ts) (`ZodOptional` … `ZodCatch`) |
| Transforms, pipes, lazy and custom schemas | [src/schemas.ts](src/schemas.ts) (`ZodTransform` … `ZodCustom`) |
| Checks: sizes, numbers, string formats, overwrite, refine | [src/checks.ts](src/checks.ts) |
| Issue types, `ZodError`, error map chain, `flattenError` / `treeifyError` / `prettifyError` | [src/errors.ts](src/errors.ts) |
| Default English messages | [src/locales/en.ts](src/locales/en.ts) |
| The `z` namespace: factories and exports | [src/external.ts](src/external.ts), [src/coerce.ts](src/coerce.ts) |

All schema classes are in one file, as in the original, because they refer to
each other: `ZodType.optional()` builds a `ZodOptional`, which extends `ZodType`.

## Getting started

Requires **Node.js 22.18+**, so that `.ts` files run directly. There are no
runtime dependencies.

```bash
npm install
npm test          # runtime tests + type tests
npm run typecheck # tsc --noEmit
npm run example   # validates a signup form, events and an async rule
```

## API

### Schemas and types

```ts
import { z } from './src/index.ts'

const User = z.object({
  name: z.string().min(2),
  email: z.email(),
  age: z.number().int().optional(),
  role: z.enum(['admin', 'user']).default('user'),
})

type User = z.infer<typeof User>
// { name: string; email: string; age?: number | undefined; role: 'admin' | 'user' }
type UserInput = z.input<typeof User>
// same, but role?: ... (a default makes the key optional in the input only)

User.parse(data)            // returns the output or throws ZodError
User.safeParse(data)        // { success: true, data } | { success: false, error }
await User.parseAsync(data) // needed when a refinement or transform is async
```

| Factory | Notes |
| --- | --- |
| `z.string()`, `z.number()`, `z.bigint()`, `z.boolean()`, `z.date()` | `z.number()` rejects `NaN` and `±Infinity`. `z.date()` rejects invalid dates. |
| `z.null()`, `z.undefined()`, `z.any()`, `z.unknown()`, `z.never()` | |
| `z.email()`, `z.url()`, `z.uuid()`, `z.int()` | Shortcuts for `z.string().email()` etc. and `z.number().int()`. |
| `z.literal(value \| values[])`, `z.enum([...])` | Enums expose `.enum` (`Role.enum.admin`) and `.options`. |
| `z.array(schema)`, `z.tuple([...])` | Trailing optional tuple items may be left out. |
| `z.object(shape)`, `z.strictObject(shape)`, `z.looseObject(shape)` | Unknown keys are dropped, rejected, or kept. |
| `z.record(keySchema, valueSchema)` | With an enum or literal key schema the record is exhaustive. |
| `z.union([...])`, `z.discriminatedUnion(key, [...])`, `z.intersection(a, b)` | |
| `z.optional(s)`, `z.nullable(s)`, `z.lazy(() => s)` | |
| `z.transform(fn)`, `z.pipe(a, b)`, `z.preprocess(fn, s)` | |
| `z.custom<T>(fn?)`, `z.instanceof(Class)` | |
| `z.coerce.string()` / `.number()` / `.bigint()` / `.boolean()` / `.date()` | Converts the input with the JS constructor before checking it. `Boolean('false')` is `true`. |

### Methods

Every method returns a **new** schema. The original is never modified.

| Method | On | Description |
| --- | --- | --- |
| `min`, `max`, `length`, `nonempty` | strings, arrays | Length checks |
| `regex`, `includes`, `startsWith`, `endsWith`, `email`, `url`, `uuid` | strings | Format checks (`invalid_format`) |
| `trim`, `toLowerCase`, `toUpperCase` | strings | Change the value but keep it a `ZodString`, so more checks can follow |
| `gt`, `gte`/`min`, `lt`, `lte`/`max`, `positive`, `nonnegative`, `negative`, `nonpositive`, `multipleOf`, `int` | numbers | `min`/`max` on bigints too |
| `strict`, `strip`, `loose`, `catchall(schema)` | objects | What to do with unknown keys |
| `extend`, `pick`, `omit`, `partial`, `required`, `keyof`, `.shape` | objects | New objects from the shape |
| `optional`, `nullable`, `nullish`, `default(value \| fn)`, `catch(value \| fn)` | all | Wrappers |
| `array`, `or`, `and` | all | `z.array(this)`, `z.union([this, s])`, `z.intersection(this, s)` |
| `refine(fn, params?)`, `superRefine(fn)`, `check(...checks)` | all | Custom rules |
| `transform(fn)`, `pipe(schema)` | all | Change the output type |
| `brand<'Name'>()` | all | Type-only tag: a plain `string` is no longer assignable |
| `parse`, `safeParse`, `parseAsync`, `safeParseAsync`, `['~standard']` | all | Parsing, and the [Standard Schema](https://standardschema.dev) interface |

**Order matters.** Checks run in the order they were added, and each sees the
value the previous one left. `z.string().trim().email()` trims and then
validates; `z.email().trim()` validates the untrimmed string.

**Defaults are outputs.** `.default(v)` returns `v` when the input is
`undefined`, without parsing it. A function default (`.default(() => [])`) is
called on every parse; an object or array default is shallow-copied each time.

### Refinements and transforms

```ts
const Signup = z
  .object({ password: z.string().min(8), confirm: z.string() })
  .refine((d) => d.password === d.confirm, { error: 'Passwords do not match', path: ['confirm'] })

const Tags = z.array(z.string()).superRefine((tags, ctx) => {
  if (new Set(tags).size !== tags.length) ctx.addIssue('No duplicates')
})

const Port = z.string().transform((s, ctx) => {
  const n = Number(s)
  if (!Number.isInteger(n)) {
    ctx.addIssue('Not a port')
    return z.NEVER
  }
  return n
}).pipe(z.number().min(1).max(65535))
```

| `refine` option | Meaning |
| --- | --- |
| `error` | Message string or error map |
| `path` | Where to report the issue, relative to the refined value |
| `abort` | Stop the remaining checks if this one fails |
| `params` | Extra data copied onto the `custom` issue |

A refinement on an object does not run if one of its properties failed: it
would receive a value of the wrong type.

### Errors

An issue is plain data. The `message` is added at the end:

```ts
{ code: 'too_small', origin: 'string', minimum: 2, inclusive: true, path: ['name'], message: '...' }
```

| Code | Raised by |
| --- | --- |
| `invalid_type` | Wrong type (`expected: 'string'`), and `.int()` |
| `too_small` / `too_big` | Lengths, number bounds, tuple length |
| `invalid_format` | String formats (`format: 'email'`, `'regex'`, `'starts_with'`…) |
| `not_multiple_of` | `.multipleOf()` |
| `invalid_value` | Literals and enums (`values: [...]`) |
| `unrecognized_keys` | Strict objects, exhaustive records |
| `invalid_union` | Unions (`errors`: the issues of each option) and unknown discriminators |
| `invalid_key` | Record keys that fail the key schema |
| `custom` | `refine`, `superRefine`, `z.custom`, `addIssue` |

**Custom messages.** The message comes from the first error map that returns
something, from the most specific to the least:

```ts
z.string().min(3, 'Too short')                       // 1. the check
z.string({ error: (iss) => iss.input === undefined ? 'Required' : undefined })
                                                     // 2. the schema (also covers its checks)
schema.safeParse(data, { error: () => '...' })       // 3. the parse call
z.config({ customError: (iss) => ... })              // 4. the app
z.config({ localeError: myLocale })                  // 5. the locale (English by default)
```

A schema's map only covers the issues it raises: `z.object({...}, 'Expected an
object')` does not change the messages of its properties.

**Formatting.**

| Function | Returns |
| --- | --- |
| `z.flattenError(error)` | `{ formErrors, fieldErrors }`: messages by top-level key, typed from the schema. For flat forms. |
| `z.treeifyError(error)` | `{ errors, properties?, items? }`, nested like the data. Union failures are expanded into their options' issues. |
| `z.prettifyError(error)` | One `✖ message` line per issue, with `→ at user.tags[0]`. |

`input` is removed from issues unless the parse is called with
`{ reportInput: true }`, because it can contain secrets.

### Recursive schemas

```ts
// With a getter: read only when parsing.
const Category = z.object({
  name: z.string(),
  get children(): z.ZodArray<typeof Category> {
    return z.array(Category)
  },
})

// Or with z.lazy, which needs an explicit type.
interface Node {
  value: number
  next?: Node | undefined
}
const Node: z.ZodType<Node> = z.object({
  value: z.number(),
  next: z.lazy(() => Node).optional(),
})
```

## How the types work

Each schema class declares two **phantom** properties, `_zod.output` and
`_zod.input`, which never exist at runtime. `z.infer<T>` is
`T['_zod']['output']`. Each class computes its own from its children's: a
`ZodArray<T>` outputs `T['_zod']['output'][]`, a `ZodPipe<A, B>` takes `A`'s
input and returns `B`'s output.

Optional keys come from two more flags. `optout: 'optional'` (set by
`.optional()`) makes the key optional in the output type; `optin: 'optional'`
(also set by `.default()`) makes it optional in the input type. That is why a
`.default()` key is required in `z.infer` but optional in `z.input`.

Two details make recursion work. The output types live in the `Internals`
interface rather than in the class's `extends` clause, so TypeScript evaluates
them lazily. And object shapes accept `Record<string, any>`, so TypeScript does
not check a getter's type while it is still inferring it.

## What this model leaves out

This model covers only the core of Zod 4. It does not include:

- `$constructor` and the split between core, Zod Classic and Zod Mini: the
  original builds every schema from composable trait initializers so that two
  APIs can share one engine. This model uses plain classes.
- codecs (`encode`/`decode`), `z.toJSONSchema()`, `.meta()`/`.describe()` and registries
- ISO date/time strings, `cuid`/`ulid`/`ipv4`…, template literals, `z.stringbool()`
- maps, sets, promises, functions, files, symbols, `z.nativeEnum`-style objects in `z.enum`
- `z.prefault`, `.nonoptional()`, `.readonly()`, `z.partialRecord`, rest elements in tuples
- `when` on refinements, float-safe `multipleOf`, date min/max, safe-integer bounds on `.int()`
- the JIT-compiled fast path for objects, and the 40+ locales

## Tests

| File | What it proves |
| --- | --- |
| [test/primitives.test.ts](test/primitives.test.ts) | Type checks and their messages, literals, enums, string and number checks, check order and abort, coercion |
| [test/objects.test.ts](test/objects.test.ts) | Paths through nested data, missing vs. undefined keys, strip/strict/loose/catchall, shape helpers, defaults, arrays, tuples, records |
| [test/unions.test.ts](test/unions.test.ts) | First match wins, `invalid_union`, discriminated unions, intersection merging, recursion with `lazy` and getters |
| [test/refinements.test.ts](test/refinements.test.ts) | `refine` with paths, `superRefine`, transforms that fail, pipes, `preprocess`, `catch`, async parsing and `ZodAsyncError`, `custom`, `instanceof` |
| [test/errors.test.ts](test/errors.test.ts) | Error map priority, locales, `reportInput`, `flattenError`, `treeifyError`, `prettifyError`, Standard Schema |
| [test/types.test-d.ts](test/types.test-d.ts) | Inferred output and input types, optional keys, transforms, shape helpers, brands, recursive types, with `expectTypeOf` and `@ts-expect-error` |
