# Redis — conceptual model

A small, readable reimplementation of the core ideas behind
[**Redis**](https://github.com/redis/redis), the in-memory data store, in
TypeScript. It is meant to be studied, not used in production: about 1,600
lines of code (about 2,200 with comments) that show how the real server works. It speaks
the real Redis protocol (RESP2), so a standard Redis client should be able
to connect to it.

Original project: **https://github.com/redis/redis**

## Architecture in one picture

```
TCP client ──► event loop (single thread)       ← node:net plays the role of ae.c
                 │ bytes arrive (maybe half a command, maybe ten)
                 ▼
            Connection: RespParser keeps the partial tail, yields complete commands
                 │
                 ▼
            processCommand: lookup · arity · MULTI queueing · pub/sub mode
                 │ call()
                 ▼
            command handler (strings, lists, hashes, sets, sorted sets...)
                 │                               └─► changed data? → AOF (rewritten if needed)
                 ▼
            Database { keys: Dict, expires: Dict }
                 │   Dict = hash table with incremental rehashing
                 │   values = type + encoding (listpack → hashtable, intset → hashtable...)
                 ▼
            beforeSleep: write AOF, *then* flush every client's reply buffer
            serverCron (10×/s): active expiration by random sampling
```

| Concept | Where |
| --- | --- |
| Server, event loop, `beforeSleep`, cron | [src/server.ts](src/server.ts) |
| Per-client state and reply buffer | [src/connection.ts](src/connection.ts) |
| RESP parsing (incremental) and encoding | [src/protocol/resp-parser.ts](src/protocol/resp-parser.ts), [src/protocol/resp-writer.ts](src/protocol/resp-writer.ts) |
| `processCommand` / `call`, command specs, shared helpers | [src/commands/command-table.ts](src/commands/command-table.ts) |
| Hash table with incremental rehashing | [src/storage/dict.ts](src/storage/dict.ts) |
| Skiplist with spans (ranks) | [src/storage/skiplist.ts](src/storage/skiplist.ts) |
| Value types and encodings | [src/storage/redis-object.ts](src/storage/redis-object.ts) |
| Keyspace, lazy and active expiration | [src/storage/database.ts](src/storage/database.ts) |
| Commands by type | [src/commands/](src/commands/) (`keys`, `strings`, `lists`, `hashes`, `sets`, `sorted-sets`, `transactions`, `pubsub`) |
| Append-only file | [src/persistence/aof.ts](src/persistence/aof.ts) |
| Minimal client | [src/redis-client.ts](src/redis-client.ts) |
| Command-line entry point | [src/main.ts](src/main.ts) |

## Getting started

Requires **Node.js 22.18+**, so that `.ts` files run directly. There are no
runtime dependencies.

```bash
npm install
npm test          # unit + integration tests (over real TCP)
npm run typecheck # tsc --noEmit
npm run example   # starts a server, runs commands, restarts from the AOF
npm start -- --port 6379 --appendonly appendonly.aof   # like redis-server
```

## API

### Running the server

```ts
import { RedisServer } from './src/index.ts'

const server = new RedisServer({ port: 6379, aofPath: 'appendonly.aof' })
const address = await server.listen() // replays the AOF, then accepts connections
// ...
await server.close()
```

| Option | Default | Meaning |
| --- | --- | --- |
| `port` / `host` | `6379` / `127.0.0.1` | Where to listen. Port `0` picks a free port. |
| `databases` | `16` | Number of databases available to `SELECT`. |
| `aofPath` | none | Turns on the append-only file at this path. |
| `hz` | `10` | How many times per second the cron runs (active expiration). |
| `now` | `Date.now` | The clock. Tests inject a fake one to move time forward. |
| `encodingLimits` | `128` / `64` / `512` | `hashMaxListpackEntries`, `hashMaxListpackValue` and `setMaxIntsetEntries`. |

### Talking to it

You can use any RESP client, or the minimal one included:

```ts
import { RedisClient } from './src/index.ts'

const redis = await RedisClient.connect(6379)
await redis.send('SET', 'greeting', 'hello', 'EX', 60)   // 'OK'
await redis.send('GET', 'greeting')                       // 'hello'
await redis.pipeline([['INCR', 'n'], ['INCR', 'n']])      // [1, 2], in one round trip
await redis.subscribe(['news'], (channel, message) => {}) // pub/sub
```

| Client method | Description |
| --- | --- |
| `RedisClient.connect(port, host?)` | Opens a TCP connection. |
| `send(...argv)` | Sends one command. An error reply rejects the promise with a `RespError`. |
| `pipeline(commands)` | Sends many commands in a single write. Error replies come back as values in the array. |
| `subscribe(channels, onMessage)` | Subscribes and routes incoming messages to `onMessage`. |
| `close()` | Closes the connection. |

### Supported commands

| Group | Commands |
| --- | --- |
| Connection & server | `PING [msg]`, `ECHO msg`, `SELECT db`, `DBSIZE`, `FLUSHDB` |
| Keys | `DEL key...`, `EXISTS key...`, `TYPE key`, `OBJECT ENCODING key` |
| Expiration | `EXPIRE key s`, `PEXPIRE key ms`, `PEXPIREAT key ms-ts`, `TTL key`, `PTTL key`, `PERSIST key` |
| Strings | `GET`, `SET key value [NX\|XX] [EX s\|PX ms\|PXAT ms-ts] [KEEPTTL]`, `INCR`, `DECR`, `INCRBY`, `DECRBY`, `APPEND`, `STRLEN` |
| Lists | `LPUSH`, `RPUSH`, `LPOP`, `RPOP`, `LRANGE key start stop`, `LLEN` |
| Hashes | `HSET key field value [field value...]`, `HGET`, `HDEL`, `HGETALL`, `HLEN` |
| Sets | `SADD`, `SREM`, `SMEMBERS`, `SISMEMBER`, `SCARD` |
| Sorted sets | `ZADD key score member [score member...]`, `ZSCORE`, `ZRANK`, `ZREM`, `ZCARD`, `ZRANGE key start stop [WITHSCORES]` |
| Transactions | `MULTI`, `EXEC`, `DISCARD` |
| Pub/Sub | `SUBSCRIBE channel...`, `UNSUBSCRIBE [channel...]`, `PUBLISH channel message` |

Behaviors that match Redis:
- **Ranges:** negative indexes count from the end, so `LRANGE l 0 -1` returns the whole list.
- **Types:** a command on a key of the wrong type fails with `WRONGTYPE`.
- **Empty aggregates:** removing the last element of a list, hash, set or sorted set deletes the key.
- **TTLs:** a plain `SET` clears the key's TTL. `INCR` and `APPEND` keep it.
- **Transactions:** there is no rollback. A command that fails during `EXEC` returns its error in place, and the others still run. An error found while queueing (unknown command, wrong arity) aborts the whole transaction with `EXECABORT`.

### Encodings

`OBJECT ENCODING key` shows how a value is stored. The model converts real
data structures, as Redis does:

| Type | Encodings in this model | Converts when |
| --- | --- | --- |
| string | `int`, `embstr`, `raw` | Based on the content. The name follows Redis, but the model always stores a JS string. |
| list | `array` | Never. Redis uses `listpack` or `quicklist`. |
| hash | `listpack` → `hashtable` | It gets more than 128 fields, or a field or value longer than 64 bytes. |
| set | `intset` → `hashtable` | It gets a non-integer member, or more than 512 members. |
| sorted set | `skiplist` | Never. It is always a skiplist plus a dict. Redis starts small sorted sets as `listpack`. |

### Building blocks

These classes can be used on their own:

| Class | What it shows |
| --- | --- |
| `RespParser` / `encodeReply` | Incremental RESP parsing and encoding |
| `Dict<V>` | Incremental rehashing. `tableSizes` and `isRehashing` show the two tables at work. |
| `SkipList` | `insert`, `delete`, `rank`, `range`, each O(log n) |
| `Database` | `lookup` (lazy expiration) and `activeExpireCycle` (sampling) |
| `AppendOnlyFile` | `append`, `flush` and `load`. `load` trims a truncated tail. |

### Persistence (AOF)

Every command that **changed data** is appended to the file in RESP. On
startup, the file is replayed through the normal command path. Some
commands are rewritten before they are logged, so that replaying them gives
the same result:

- `EXPIRE k 10` is logged as `PEXPIREAT k <absolute ms>`, and `SET ... EX`
  as `SET ... PXAT`. Otherwise a replay an hour later would grant a new TTL.
- A key that expires is logged as `DEL k`, so a replay cannot bring it back.
- A no-op, such as `SET k v NX` on an existing key, is not logged.
- A `SELECT` is written whenever the target database changes.

## What this model leaves out

This model covers only the core of Redis. It does not include:

- RDB snapshots (they rely on `fork()`), AOF rewriting and fsync policies
- replication, Sentinel, Cluster and Lua / Functions
- streams, bitmaps, HyperLogLog, geo, blocking commands (`BLPOP`) and `WATCH`
- `maxmemory` eviction (LRU / LFU), ACLs, modules, I/O threads and client-side caching
- `KEYS` / `SCAN`, pattern subscriptions (`PSUBSCRIBE`) and RESP3
- binary-safe values: the model stores UTF-8 JS strings, while Redis stores raw bytes

## Tests

| File | What it proves |
| --- | --- |
| [test/resp.test.ts](test/resp.test.ts) | Encoding, byte-by-byte partial input, pipelined input, inline commands, malformed input |
| [test/data-structures.test.ts](test/data-structures.test.ts) | `Dict` rehashing (growing, shrinking, both tables live) and `SkipList` against a sorted-array reference |
| [test/expiration.test.ts](test/expiration.test.ts) | Lazy expiration, TTL reset on overwrite, the active sampling cycle |
| [test/commands.test.ts](test/commands.test.ts) | Every command over real TCP: errors, `SELECT`, pipelining, split packets, encoding conversions |
| [test/transactions-pubsub.test.ts](test/transactions-pubsub.test.ts) | Queueing, isolation, no-rollback, `EXECABORT`, message delivery, subscribe mode |
| [test/aof.test.ts](test/aof.test.ts) | Restart and replay, what is (not) logged, TTL rewriting, expired-key `DEL`, truncated tail |
