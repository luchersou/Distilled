# Kysely — conceptual model

A small, readable reimplementation of the core ideas behind
[**Kysely**](https://github.com/kysely-org/kysely), the type-safe SQL query
builder for TypeScript. It is meant to be studied, not used in production:
about 1,200 lines of code (about 1,700 with comments) that show how the real
library works.

Original project: **https://github.com/kysely-org/kysely**

## Architecture in one picture

```
Kysely<DB> ──creates──► QueryBuilder  (immutable: AST + inferred row type)
                             │ .compile() / .execute()
                             ▼
                        QueryExecutor
                             │ 1. plugins.transformQuery(AST) → AST'
                             │ 2. QueryCompiler(AST')        → { sql, parameters }
                             │ 3. Driver → DatabaseConnection → rows
                             │ 4. plugins.transformResult(rows) → rows'
                             ▼
                          O[]  (the type inferred while building)

Dialect = factory that pairs a QueryCompiler with a Driver
```

| Concept | Where |
| --- | --- |
| Schema types (`Generated`, `Insertable`, ...) | [src/schema-types.ts](src/schema-types.ts) |
| Type-level parsing of `'table.column as alias'` | [src/type-utils.ts](src/type-utils.ts) |
| AST node definitions | [src/operation-node/nodes.ts](src/operation-node/nodes.ts) |
| Runtime parsing of builder arguments into nodes | [src/parser.ts](src/parser.ts) |
| AST rewriting (used by plugins) | [src/operation-node/transformer.ts](src/operation-node/transformer.ts) |
| Immutable builders | [src/query-builder/](src/query-builder/) |
| AST → SQL + parameters | [src/query-compiler/query-compiler.ts](src/query-compiler/query-compiler.ts) |
| Plugins → compiler → driver pipeline | [src/query-executor/query-executor.ts](src/query-executor/query-executor.ts) |
| Dialect / Driver / Connection contracts | [src/dialect/dialect.ts](src/dialect/dialect.ts) |
| SQLite dialect (`node:sqlite`) | [src/dialect/sqlite.ts](src/dialect/sqlite.ts) |
| Compile-only Postgres dialect | [src/dialect/postgres.ts](src/dialect/postgres.ts) |
| Example plugin | [src/plugin/camel-case-plugin.ts](src/plugin/camel-case-plugin.ts) |

## Getting started

Requires **Node.js 22.18+** (for built-in `node:sqlite` and running `.ts`
files directly). There are no runtime dependencies.

```bash
npm install
npm test          # runtime tests + type tests
npm run typecheck # tsc --noEmit
npm run example   # runs examples/basic.ts against in-memory SQLite
```

## API

### Describing the database

```ts
import type { Generated } from './src/index.ts'

interface Database {
  person: {
    id: Generated<number>     // number when read, optional when inserted
    first_name: string
    last_name: string | null  // nullable columns are optional on insert
    age: number
  }
  pet: {
    id: Generated<number>
    name: string
    owner_id: number
  }
}
```

| Type | Meaning |
| --- | --- |
| `ColumnType<Select, Insert, Update>` | A column with a different type for each operation |
| `Generated<T>` | Shorthand for `ColumnType<T, T \| undefined, T>`: filled in by the database |
| `Selectable<Row>` | The row as read from the database |
| `Insertable<Row>` | What `values()` accepts: generated and nullable columns are optional |
| `Updateable<Row>` | What `set()` accepts: every column is optional |

### Creating an instance

```ts
import { DatabaseSync } from 'node:sqlite'
import { Kysely, SqliteDialect, CamelCasePlugin } from './src/index.ts'

const db = new Kysely<Database>({
  dialect: new SqliteDialect({ database: new DatabaseSync(':memory:') }),
  plugins: [],                    // optional
})
```

| Member | Description |
| --- | --- |
| `new Kysely<DB>({ dialect, plugins? })` | Creates the entry point. No I/O happens until the first query runs. |
| `selectFrom(table)` | Starts a `SelectQueryBuilder` |
| `insertInto(table)` | Starts an `InsertQueryBuilder` |
| `updateTable(table)` | Starts an `UpdateQueryBuilder` |
| `deleteFrom(table)` | Starts a `DeleteQueryBuilder` |
| `withPlugin(plugin)` | Returns a **new** `Kysely` with the plugin added. The original instance does not change. |
| `destroy()` | Closes the driver |

### SELECT

```ts
const rows = await db
  .selectFrom('person')
  .innerJoin('pet', 'pet.owner_id', 'person.id')
  .select(['person.first_name', 'pet.name as pet_name'])
  .where('person.age', '>=', 18)
  .orderBy('person.age', 'desc')
  .limit(10)
  .execute()
// rows: { first_name: string; pet_name: string }[]
```

| Method | Description |
| --- | --- |
| `select(expr \| expr[])` | Adds columns. `'col'`, `'table.col'` or `'col as alias'`. Repeated calls add more columns. |
| `selectAll()` | `select *`. The row type includes every column of every table in scope. |
| `innerJoin(table, colA, colB)` | `inner join table on colA = colB`. Adds the table to the scope, so later calls can use its columns. |
| `where(col, op, value)` | Adds a filter. Repeated calls are joined with `and`. |
| `orderBy(col, 'asc' \| 'desc'?)` | Adds an `order by` item |
| `limit(n)` | `limit ?` |

`where` operators: `=`, `<>`, `<`, `<=`, `>`, `>=`, `like`, `in`, `not in`,
`is`, `is not`. The type of `value` comes from the column. `in` and `not in`
require an array, and `is` and `is not` require `null`.

### INSERT

```ts
await db.insertInto('person').values({ first_name: 'Jennifer', age: 30 }).execute()
// → [{ insertId: 1n, numInsertedRows: 1n }]

await db
  .insertInto('person')
  .values([{ first_name: 'A', age: 1 }, { first_name: 'B', last_name: 'C', age: 2 }])
  .returning(['id', 'first_name as name'])
  .execute()
// → { id: number; name: string }[]
```

In a multi-row insert, a column that one row leaves out is filled with
`default` in Postgres and `null` in SQLite.

### UPDATE

```ts
await db.updateTable('person').set({ age: 31 }).where('id', '=', 1).execute()
// → [{ numUpdatedRows: 1n }]
```

### DELETE

```ts
await db.deleteFrom('pet').where('name', '=', 'Doggo').returning('id').execute()
// → { id: number }[]
```

### Methods shared by every builder

| Method | Description |
| --- | --- |
| `compile()` | Returns `{ sql, parameters, query }` without touching the database |
| `execute()` | Runs the query and returns `O[]` |
| `executeTakeFirst()` | Runs the query and returns `O \| undefined` |
| `toOperationNode()` | Returns the raw, frozen AST |
| `returning(expr \| expr[])` | INSERT, UPDATE and DELETE only. Without it, `execute()` returns a count result (`InsertResult`, `UpdateResult` or `DeleteResult`). |

### Immutability

Every builder method returns a **new** builder. The original builder does
not change, so a partial query can be stored and reused as the base of
several queries:

```ts
const adults = db.selectFrom('person').select('first_name').where('age', '>=', 18)
const named = adults.where('first_name', '=', 'Jennifer') // adults is unchanged
const firstFive = adults.limit(5)                          // adults is unchanged
```

AST nodes are frozen with `Object.freeze`, and parts of the tree that a call
does not change are shared between the old builder and the new one.

### Dialects, compilers and drivers

```ts
interface Dialect {
  createDriver(): Driver
  createQueryCompiler(): QueryCompiler
}
```

- `SqliteDialect({ database })` runs queries against a `node:sqlite` `DatabaseSync`.
- `PostgresDialect()` only compiles queries. It uses `$1, $2` placeholders, and
  its `DummyDriver` returns no rows.

A dialect compiler extends `QueryCompiler` and overrides only what is
different in its SQL flavor. The hooks are `quoteIdentifier`,
`parameterPlaceholder`, `visitDefaultInsertValue` and any `visit*` method.

### Plugins

```ts
interface KyselyPlugin {
  transformQuery(args: { node: RootOperationNode }): RootOperationNode
  transformResult(args: { result: QueryResult<UnknownRow> }): Promise<QueryResult<UnknownRow>>
}
```

`CamelCasePlugin` lets the `Database` interface use camelCase while the
tables use snake_case. It does this by extending `OperationNodeTransformer`
and overriding one hook, `transformIdentifier`. Values are never touched,
because they are `ValueNode`s and not identifiers.

```ts
db.withPlugin(new CamelCasePlugin())
  .selectFrom('petOwner').select('firstName as name').compile().sql
// select "first_name" as "name" from "pet_owner"
```

## What this model leaves out

This model covers only the core of Kysely. It does not include:

- the expression builder (`eb`), `or`, subqueries and the `sql` template tag
- left, right and full joins, table aliases, `group by` / `having`, CTEs and unions
- transactions, connection pools, streaming and query cancellation
- migrations, the schema builder, introspection and `DialectAdapter`
- the MySQL and MSSQL dialects, and a real Postgres driver

## Tests

| File | What it proves |
| --- | --- |
| [test/sql-generation.test.ts](test/sql-generation.test.ts) | The exact SQL and parameters for SELECT, JOIN, INSERT, UPDATE and DELETE, in both dialects |
| [test/immutability.test.ts](test/immutability.test.ts) | Builders never mutate, subtrees are shared, nodes are frozen |
| [test/execution.test.ts](test/execution.test.ts) | Queries run against real in-memory SQLite, plus the plugin end to end |
| [test/types.test-d.ts](test/types.test-d.ts) | Type inference with `expectTypeOf`, and `@ts-expect-error` checks that invalid queries do not compile |
