import "server-only"
import { readdirSync, readFileSync } from "node:fs"
import path from "node:path"
import { codeToHtml, createCssVariablesTheme } from "shiki"

/** The site lives in `site/`; the models sit beside it. */
const ROOT = path.join(process.cwd(), "..")

export const REPO_URL = "https://github.com/luchersou/Distilled-"

/** Reads a file from the repository, with Windows line endings normalized. */
export function readRepoFile(relative: string): string {
  return readFileSync(path.join(ROOT, relative), "utf8").replace(/\r\n/g, "\n")
}

export interface Model {
  name: string
  description: string
  folder: string
  modelLines: number
  originalLines: number
  original: string
  originalUrl: string
  ratio: number
}

function parseCount(text: string): number {
  const match = /~?([\d.]+)k/.exec(text)
  if (!match) throw new Error(`Unreadable size: ${text}`)
  return Math.round(Number(match[1]) * 1000)
}

/** The models table in the root README is the source of truth. */
export function readModels(): Model[] {
  const rows = readRepoFile("README.md")
    .split("\n")
    .filter((line) => /^\| .+ \| \[[\w-]+\/\]\([\w-]+\/\)/.test(line))

  const models = rows.map((row) => {
    const [name, description, modelCell, sizeCell, originalCell] = row
      .split("|")
      .slice(1, -1)
      .map((cell) => cell.trim())
    const [modelPart, originalPart] = sizeCell.split(" vs. ")
    const original = /\[([^\]]+)\]\(([^)]+)\)/.exec(originalCell)!
    const modelLines = parseCount(modelPart)
    const originalLines = parseCount(originalPart)
    return {
      name,
      // "(the model is in TypeScript; …)" notes are for the README, not the cards
      description: description.replace(/\s*\(.*\)\s*$/, ""),
      folder: /\[([\w-]+)\/\]/.exec(modelCell)![1],
      modelLines,
      originalLines,
      original: original[1],
      originalUrl: original[2],
      ratio: Math.round(originalLines / modelLines),
    }
  })

  if (models.length === 0) throw new Error("No models found in README.md: did the table format change?")
  return models
}

/** The "Concept | Where" reading-order table of a model's README. */
export function readReadingOrder(folder: string): { concept: string; where: string }[] {
  const lines = readRepoFile(`${folder}/README.md`).split("\n")
  const start = lines.findIndex((line) => line.startsWith("| Concept | Where |"))
  const rows: { concept: string; where: string }[] = []
  for (let i = start + 2; i < lines.length && lines[i].startsWith("|"); i++) {
    const [concept, where] = lines[i].split("|").slice(1, -1).map((cell) => cell.trim())
    rows.push({
      concept: concept.replace(/`/g, ""),
      where: where.replace(/\[([^\]]+)\]\([^)]+\)/g, "$1").replace(/`/g, ""),
    })
  }
  return rows
}

/** Real output of `npx vitest run` in redis/, captured 2026-12-13. */
export const REDIS_TEST_RUN = {
  files: [
    { file: "test/aof.test.ts", tests: 5 },
    { file: "test/commands.test.ts", tests: 25 },
    { file: "test/data-structures.test.ts", tests: 8 },
    { file: "test/expiration.test.ts", tests: 4 },
    { file: "test/resp.test.ts", tests: 9 },
    { file: "test/transactions-pubsub.test.ts", tests: 8 },
  ],
  total: 59,
  duration: "2.35s",
}

const theme = createCssVariablesTheme({ name: "distilled", variablePrefix: "--shiki-", fontStyle: false })

export async function highlight(code: string): Promise<string> {
  return codeToHtml(code, { lang: "ts", theme })
}

/** The first `count` lines of a repository file, highlighted. */
export async function highlightFile(relative: string, count: number): Promise<string> {
  return highlight(readRepoFile(relative).split("\n").slice(0, count).join("\n"))
}

export interface TreeEntry {
  name: string
  depth: number
  isDir: boolean
}

/** A folder's files, directories first, as an editor's sidebar lists them. */
export function readTree(relative: string, depth = 0): TreeEntry[] {
  const entries = readdirSync(path.join(ROOT, relative), { withFileTypes: true }).sort(
    (a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name),
  )
  return entries.flatMap((entry) => [
    { name: entry.name, depth, isDir: entry.isDirectory() },
    ...(entry.isDirectory() ? readTree(`${relative}/${entry.name}`, depth + 1) : []),
  ])
}

export function countLines(relative: string): number {
  return readRepoFile(relative).replace(/\n$/, "").split("\n").length
}
