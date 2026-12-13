import "server-only"
import { readdirSync, readFileSync } from "node:fs"
import path from "node:path"
import { codeToHtml, createCssVariablesTheme } from "shiki"

/** The site lives in `site/`; the models sit beside it. */
const ROOT = path.join(process.cwd(), "..")

export const REPO_URL = "https://github.com/luchersou/Distilled"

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

export function countLines(relative: string): number {
  return readRepoFile(relative).replace(/\n$/, "").split("\n").length
}

export interface OutlineItem {
  name: string
  kind: "class" | "function" | "interface" | "type" | "const" | "method"
  line: number
}

/** Top-level declarations and class members, as an editor's outline lists them. */
export function outline(source: string): OutlineItem[] {
  const items: OutlineItem[] = []
  const keywords = new Set(["if", "for", "while", "switch", "return", "catch", "function"])
  source.split("\n").forEach((text, i) => {
    const top = /^(?:export\s+)?(?:default\s+)?(?:abstract\s+)?(class|function|interface|type|const)\s+([\w$]+)/.exec(text)
    if (top) {
      items.push({ name: top[2], kind: top[1] as OutlineItem["kind"], line: i + 1 })
      return
    }
    const member = /^ {2}(?:static\s+|async\s+|readonly\s+)*(?:get\s+|set\s+|\*)?(#?[\w$]+)\s*(?:<[^>]*>)?\(/.exec(text)
    if (member && !keywords.has(member[1])) items.push({ name: member[1], kind: "method", line: i + 1 })
  })
  return items
}

/** The share of non-empty lines that are comments. */
export function commentShare(source: string): number {
  const lines = source.split("\n").filter((l) => l.trim())
  const comments = lines.filter((l) => /^\s*(\/\/|\/\*|\*)/.test(l))
  return Math.round((comments.length / lines.length) * 100)
}

export interface EditorFile {
  /** Path inside the model, e.g. src/storage/dict.ts */
  path: string
  name: string
  lines: number
  html: string
  outline: OutlineItem[]
  comments: number
  concept: string
  original: { path: string; url: string }[]
}

const REDIS_ORIGINAL = "https://github.com/redis/redis/blob/unstable/"

/** The Redis files the hero's editor can open, each with its counterpart in redis/redis. */
const EDITOR_FILES: { path: string; original: string[] }[] = [
  { path: "src/server.ts", original: ["src/server.c", "src/ae.c"] },
  { path: "src/protocol/resp-parser.ts", original: ["src/networking.c"] },
  { path: "src/storage/dict.ts", original: ["src/dict.c"] },
  { path: "src/storage/skiplist.ts", original: ["src/t_zset.c"] },
  { path: "src/storage/database.ts", original: ["src/db.c", "src/expire.c"] },
]

export async function readEditorFiles(): Promise<EditorFile[]> {
  const order = readReadingOrder("redis")
  return Promise.all(
    EDITOR_FILES.map(async ({ path: file, original }) => {
      const source = readRepoFile(`redis/${file}`).replace(/\n$/, "")
      return {
        path: file,
        name: file.split("/").pop()!,
        lines: source.split("\n").length,
        html: await highlight(source),
        outline: outline(source),
        comments: commentShare(source),
        concept: order.find((row) => row.where.includes(file))?.concept ?? "",
        original: original.map((p) => ({ path: p, url: REDIS_ORIGINAL + p })),
      }
    }),
  )
}

export interface TreeFile {
  path: string
  name: string
  depth: number
  isDir: boolean
  lines: number
}

/** The model's source tree with line counts, for the editor's sidebar. */
export function readSourceTree(folder: string, relative = "src", depth = 0): TreeFile[] {
  const entries = readdirSync(path.join(ROOT, folder, relative), { withFileTypes: true }).sort(
    (a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name),
  )
  return entries.flatMap((entry) => {
    const child = `${relative}/${entry.name}`
    return entry.isDirectory()
      ? [{ path: child, name: entry.name, depth, isDir: true, lines: 0 }, ...readSourceTree(folder, child, depth + 1)]
      : [{ path: child, name: entry.name, depth, isDir: false, lines: countLines(`${folder}/${child}`) }]
  })
}

/** The first sentence of a file's opening comment, or "" if it opens with code. */
export function firstComment(source: string): string {
  const block = /^\s*\/\*\*?([\s\S]*?)\*\//.exec(source)
  const text = block
    ? block[1].replace(/^\s*\* ?/gm, " ")
    : source.split("\n").filter((l) => /^\s*\/\//.test(l)).slice(0, 3).join(" ").replace(/\/\/\s?/g, "")
  const flat = text.replace(/\s+/g, " ").replace(/[*`]/g, "").trim()
  return /^(.+?[.:])(\s|$)/.exec(flat)?.[1] ?? flat
}

export interface StudyRow {
  concept: string
  file: string
  lines: number | null
  summary: string
}

export interface StudyData {
  title: string
  intro: string
  diagram: string[]
  rows: StudyRow[]
  pairs: { model: string; lines: number; original: string; url: string }[]
}

/** Everything the "how to study" panels show, read from one model's folder. */
export function readStudyData(folder: string): StudyData {
  const readme = readRepoFile(`${folder}/README.md`)
  const title = readme.split("\n")[0].replace(/^#\s*/, "").replace(/\s+—\s+/, ", ")
  const intro = readme
    .split("\n\n")[1]
    .replace(/\[\*\*([^*]+)\*\*\]\([^)]+\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/\s+/g, " ")
  const diagram = /## Architecture in one picture\s+```\n([\s\S]*?)```/.exec(readme)?.[1].replace(/\n$/, "").split("\n") ?? []

  const rows = readReadingOrder(folder).map(({ concept, where }) => {
    const file = /src\/[\w/.-]+/.exec(where)?.[0] ?? where
    const isFile = file.endsWith(".ts")
    const source = isFile ? readRepoFile(`${folder}/${file}`) : ""
    return {
      concept,
      file,
      lines: isFile ? source.replace(/\n$/, "").split("\n").length : null,
      summary: isFile ? firstComment(source) : "",
    }
  })

  const pairs = [
    ["src/server.ts", "src/server.c"],
    ["src/connection.ts", "src/networking.c"],
    ["src/storage/dict.ts", "src/dict.c"],
    ["src/storage/skiplist.ts", "src/t_zset.c"],
    ["src/storage/database.ts", "src/db.c"],
    ["src/persistence/aof.ts", "src/aof.c"],
  ].map(([model, original]) => ({
    model,
    lines: countLines(`${folder}/${model}`),
    original,
    url: `https://github.com/redis/redis/blob/unstable/${original}`,
  }))

  return { title, intro, diagram, rows, pairs }
}
