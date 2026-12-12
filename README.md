# Distilled

<p align="center">
  <img src="assets/distilled.svg" width="800" alt="Many lines of code flowing through a narrow neck and condensing into a few lines">
</p>

> **Don't read the whole codebase. Read the idea behind it.**
>
> Large open source projects hide a small, elegant core under years of edge
> cases. This repository extracts that core.

Each folder is a **conceptual model**: a small, readable reimplementation of a
large open source project. It keeps the architecture and the key ideas, drops
everything else, and explains *why* in the comments. Every model is written in
TypeScript, has tests that prove it works, and has its own README describing
its API.

## Models

| Project | What it is | Conceptual model | Size, comments included (model vs. original) | Original repository |
| --- | --- | --- | --- | --- |
| Kysely | Type-safe SQL query builder for TypeScript | [kysely/](kysely/) | ~1.7k vs. ~46k lines | [kysely-org/kysely](https://github.com/kysely-org/kysely) |
| Hono | Web framework built on Web Standards | [hono/](hono/) | ~1.1k vs. ~27k lines | [honojs/hono](https://github.com/honojs/hono) |
| Redis | In-memory data store (the model is in TypeScript; the original is in C) | [redis/](redis/) | ~2.2k vs. ~230k lines | [redis/redis](https://github.com/redis/redis) |
| TanStack Query | Server-state fetching and caching (core + React adapter) | [tanstack-query/](tanstack-query/) | ~2.0k vs. ~15.6k lines | [TanStack/query](https://github.com/TanStack/query) |
| Zod | TypeScript-first schema validation with static type inference | [zod/](zod/) | ~2.5k vs. ~24k lines (Zod 4) | [colinhacks/zod](https://github.com/colinhacks/zod) |
| Git | Distributed version control (the model is in TypeScript; the original is in C) | [git/](git/) | ~2.4k vs. ~420k lines | [git/git](https://github.com/git/git) |
| XState | State machines, statecharts and actors (core) | [xstate/](xstate/) | ~2.4k vs. ~18k lines (XState 5) | [statelyai/xstate](https://github.com/statelyai/xstate) |
| BullMQ | Redis-based job queue for Node.js (the model runs on an in-memory stand-in for Redis) | [bullmq/](bullmq/) | ~2.7k vs. ~34k lines (TypeScript + Lua) | [taskforcesh/bullmq](https://github.com/taskforcesh/bullmq) |
| tRPC | End-to-end typesafe APIs (server, client, HTTP batching, SSE subscriptions) | [trpc/](trpc/) | ~2.6k vs. ~18k lines (server + client) | [trpc/trpc](https://github.com/trpc/trpc) |
| Preact Signals | Fine-grained reactive state (core + a React adapter) | [signals/](signals/) | ~1.0k vs. ~2.1k lines (core + React adapter) | [preactjs/signals](https://github.com/preactjs/signals) |
| Apache Kafka | Distributed event streaming: replicated logs, consumer groups, transactions (the model is in TypeScript; the original is in Java and Scala) | [kafka/](kafka/) | ~4.2k vs. ~430k lines (broker + clients, without Streams and Connect) | [apache/kafka](https://github.com/apache/kafka) |
| Tailwind CSS | Utility-first CSS framework: the v4 compiler, from class names to CSS | [tailwind/](tailwind/) | ~3.1k vs. ~51k lines (TypeScript compiler + Rust scanner) | [tailwindlabs/tailwindcss](https://github.com/tailwindlabs/tailwindcss) |
| Prettier | Opinionated code formatter: the Doc IR, the line-fitting printer, comments, and JSON plus a subset of JavaScript | [prettier/](prettier/) | ~3.4k vs. ~27k lines (doc printer, core and the JavaScript printer, without the parsers; ~50k with every language) | [prettier/prettier](https://github.com/prettier/prettier) |
| Vitest | Test framework: collector and runner, expect, spies, fake timers, snapshots, worker pool and watch mode | [vitest/](vitest/) | ~3.6k vs. ~79k lines (vitest, expect, spy, snapshot, pretty-format and utils, without Vite, browser mode, coverage and the UI) | [vitest-dev/vitest](https://github.com/vitest-dev/vitest) |

## How to study a model

1. Read the model's README to learn its API and see the architecture diagram.
2. Run its tests (`npm install && npm test` inside the folder) and its example.
3. Read the source in the order the README's table lists. Each file is short
   and explains one idea.
4. Then open the original repository. You will already know your way around.
