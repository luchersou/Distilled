import { describe, expect, it } from 'vitest'
import { createSqliteDb } from './fixtures.ts'

const db = createSqliteDb()

describe('immutable builders', () => {
  it('returns a new builder from every method', () => {
    const base = db.selectFrom('person')
    const withSelect = base.select('id')
    const withWhere = withSelect.where('age', '>', 18)

    expect(withSelect).not.toBe(base)
    expect(withWhere).not.toBe(withSelect)
  })

  it('leaves the original query unchanged', () => {
    const base = db.selectFrom('person').select('id')
    const before = base.compile().sql

    base.where('age', '>', 18)
    base.orderBy('age')
    base.limit(1)

    expect(base.compile().sql).toBe(before)
  })

  it('lets one base query branch into independent queries', () => {
    const adults = db.selectFrom('person').select('first_name').where('age', '>=', 18)

    const named = adults.where('first_name', '=', 'Jennifer')
    const limited = adults.limit(5)

    expect(adults.compile().sql).toBe('select "first_name" from "person" where "age" >= ?')
    expect(named.compile().sql).toBe('select "first_name" from "person" where "age" >= ? and "first_name" = ?')
    expect(limited.compile().sql).toBe('select "first_name" from "person" where "age" >= ? limit ?')
  })

  it('shares untouched subtrees between builders', () => {
    const base = db.selectFrom('person').select('id')
    const derived = base.where('age', '>', 18)

    // Same object, not a copy: unchanged parts of the tree are reused.
    expect(derived.toOperationNode().from).toBe(base.toOperationNode().from)
    expect(derived.toOperationNode().selections).toBe(base.toOperationNode().selections)
  })

  it('freezes AST nodes', () => {
    const node = db.selectFrom('person').select('id').where('age', '>', 18).toOperationNode()

    expect(Object.isFrozen(node)).toBe(true)
    expect(Object.isFrozen(node.from)).toBe(true)
    expect(Object.isFrozen(node.where)).toBe(true)
    expect(() => {
      ;(node as { limit?: unknown }).limit = 'nope'
    }).toThrow(TypeError)
  })

  it('applies to insert, update and delete builders too', () => {
    const insert = db.insertInto('person')
    insert.values({ first_name: 'A', age: 1 })
    expect(insert.compile().sql).toBe('insert into "person"')

    const update = db.updateTable('person').set({ age: 1 })
    update.where('id', '=', 1)
    expect(update.compile().sql).toBe('update "person" set "age" = ?')

    const del = db.deleteFrom('person')
    del.where('id', '=', 1)
    expect(del.compile().sql).toBe('delete from "person"')
  })
})
