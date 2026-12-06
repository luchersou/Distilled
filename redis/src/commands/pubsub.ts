/**
 * Publish/Subscribe: fire-and-forget messaging through channels.
 *
 * Nothing is stored: PUBLISH looks up who is subscribed *right now* and
 * pushes the message into their reply buffers. A subscriber that is offline
 * simply misses it. A subscribed connection is in a special mode where the
 * server pushes data to it without being asked, so it may only send
 * (un)subscribe commands and PING (enforced by `processCommand`).
 */
import type { Connection } from '../connection.ts'
import { NO_REPLY, type CommandContext, type CommandResult, type CommandSpec } from './command-table.ts'

/** Channel -> subscribed connections. */
export class PubSub {
  readonly #channels = new Map<string, Set<Connection>>()

  subscribe(client: Connection, channel: string): void {
    let subscribers = this.#channels.get(channel)
    if (!subscribers) {
      subscribers = new Set()
      this.#channels.set(channel, subscribers)
    }
    subscribers.add(client)
    client.subscriptions.add(channel)
  }

  unsubscribe(client: Connection, channel: string): void {
    const subscribers = this.#channels.get(channel)
    subscribers?.delete(client)
    if (subscribers?.size === 0) this.#channels.delete(channel)
    client.subscriptions.delete(channel)
  }

  /** Returns how many clients received the message. */
  publish(channel: string, message: string): number {
    const subscribers = this.#channels.get(channel) ?? new Set()
    for (const client of subscribers) client.write(['message', channel, message])
    return subscribers.size
  }

  /** Called when a connection closes, so no message is pushed to a dead socket. */
  removeClient(client: Connection): void {
    for (const channel of [...client.subscriptions]) this.unsubscribe(client, channel)
  }
}

function subscribe(ctx: CommandContext): CommandResult {
  // One confirmation per channel, each carrying the new subscription count.
  for (const channel of ctx.argv.slice(1)) {
    ctx.server.pubsub.subscribe(ctx.client, channel)
    ctx.client.write(['subscribe', channel, ctx.client.subscriptions.size])
  }
  return NO_REPLY
}

function unsubscribe(ctx: CommandContext): CommandResult {
  const channels = ctx.argv.length > 1 ? ctx.argv.slice(1) : [...ctx.client.subscriptions]
  if (channels.length === 0) {
    ctx.client.write(['unsubscribe', null, 0])
  }
  for (const channel of channels) {
    ctx.server.pubsub.unsubscribe(ctx.client, channel)
    ctx.client.write(['unsubscribe', channel, ctx.client.subscriptions.size])
  }
  return NO_REPLY
}

export const pubsubCommands: CommandSpec[] = [
  { name: 'subscribe', arity: -2, allowedWhileSubscribed: true, handler: subscribe },
  { name: 'unsubscribe', arity: -1, allowedWhileSubscribed: true, handler: unsubscribe },
  { name: 'publish', arity: 3, handler: (ctx) => ctx.server.pubsub.publish(ctx.argv[1]!, ctx.argv[2]!) },
]
