/**
 * MULTI / EXEC / DISCARD (Redis's multi.c).
 *
 * After MULTI, `processCommand` queues commands instead of running them and
 * replies `+QUEUED`. EXEC then runs the whole queue in one go. Atomicity
 * comes for free from the single-threaded design: the loop below never
 * yields, so no other client's command can run in the middle of it.
 *
 * Note what a Redis transaction is *not*: there is no rollback. If one
 * queued command fails at run time (e.g. WRONGTYPE), the others still run,
 * and EXEC returns that error in its place in the reply array. Only errors
 * detected while queueing (unknown command, wrong arity) abort everything.
 */
import { ErrorReply, OK } from '../protocol/resp-writer.ts'
import { call, CommandError, NO_REPLY, type CommandContext, type CommandSpec } from './command-table.ts'

function multi(ctx: CommandContext) {
  if (ctx.client.multi) throw new CommandError('ERR MULTI calls can not be nested')
  ctx.client.multi = { queue: [], aborted: false }
  return OK
}

function exec(ctx: CommandContext) {
  const state = ctx.client.multi
  if (!state) throw new CommandError('ERR EXEC without MULTI')
  ctx.client.multi = undefined
  if (state.aborted) {
    return new ErrorReply('EXECABORT Transaction discarded because of previous errors.')
  }
  return state.queue.map((argv) => {
    const spec = ctx.server.commands.get(argv[0]!.toLowerCase())!
    const result = call(ctx.server, ctx.client, spec, argv)
    return result === NO_REPLY ? null : result
  })
}

function discard(ctx: CommandContext) {
  if (!ctx.client.multi) throw new CommandError('ERR DISCARD without MULTI')
  ctx.client.multi = undefined
  return OK
}

export const transactionCommands: CommandSpec[] = [
  { name: 'multi', arity: 1, handler: multi },
  { name: 'exec', arity: 1, handler: exec },
  { name: 'discard', arity: 1, handler: discard },
]
