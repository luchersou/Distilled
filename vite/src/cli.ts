// The command line: `vite [root]` starts the dev server, `vite build [root]` builds.

import { build } from './build.ts'
import { createServer } from './server/index.ts'

const [command, ...rest] = process.argv.slice(2)
const isBuild = command === 'build'
const root = (isBuild ? rest[0] : command) ?? process.cwd()

if (isBuild) {
  await build({ root })
} else {
  const server = await createServer({ root })
  await server.listen()
}
