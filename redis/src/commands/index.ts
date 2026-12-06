/** The command table: every command the server understands, by lowercase name. */
import type { CommandSpec } from './command-table.ts'
import { hashCommands } from './hashes.ts'
import { keyCommands } from './keys.ts'
import { listCommands } from './lists.ts'
import { pubsubCommands } from './pubsub.ts'
import { setCommands } from './sets.ts'
import { sortedSetCommands } from './sorted-sets.ts'
import { stringCommands } from './strings.ts'
import { transactionCommands } from './transactions.ts'

export const commandTable: ReadonlyMap<string, CommandSpec> = new Map(
  [
    ...keyCommands,
    ...stringCommands,
    ...listCommands,
    ...hashCommands,
    ...setCommands,
    ...sortedSetCommands,
    ...transactionCommands,
    ...pubsubCommands,
  ].map((spec) => [spec.name, spec]),
)
