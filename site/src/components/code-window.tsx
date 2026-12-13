"use client"

import { useCallback, useEffect, useRef, useState } from "react"
import { AnimatePresence, motion, useInView, useScroll, useTransform } from "motion/react"
import { Box, Braces, ChevronDown, FileCode2, FunctionSquare, Hash, SquareFunction, Terminal, Type, X } from "lucide-react"
import { Logo } from "@/components/logo"
import type { EditorFile, OutlineItem, TreeFile } from "@/lib/content"
import { cn } from "@/lib/utils"

interface CodeWindowProps {
  files: EditorFile[]
  tree: TreeFile[]
  testRun: { files: { file: string; tests: number }[]; total: number; duration: string }
  repoUrl: string
}

type Mode = "source" | "idea"

/** In dict.ts, `set()`: code with the comment that explains it, a good place to show "The idea". */
const DEMO_LINE = 81

const KIND_ICON: Record<OutlineItem["kind"], typeof Box> = {
  class: Box,
  interface: Braces,
  type: Type,
  const: Hash,
  function: FunctionSquare,
  method: SquareFunction,
}

/** Source or only the comments: the toggle that states the project's thesis. */
function ModeToggle({ mode, onChange }: { mode: Mode; onChange: (m: Mode) => void }) {
  return (
    <div role="radiogroup" aria-label="View" className="flex rounded-lg bg-night-2 p-0.5 ring-1 ring-night-line">
      {(["source", "idea"] as const).map((m) => (
        <button
          key={m}
          type="button"
          role="radio"
          aria-checked={mode === m}
          onClick={() => onChange(m)}
          className={cn(
            "relative rounded-md px-3 py-1 text-xs font-medium transition-colors",
            mode === m ? "text-night" : "text-[oklch(66%_0.01_65)] hover:text-[oklch(90%_0.01_80)]",
          )}
        >
          {mode === m && (
            <motion.span
              layoutId="mode-pill"
              className="absolute inset-0 rounded-md bg-[oklch(92%_0.04_80)]"
              transition={{ type: "spring", stiffness: 420, damping: 34 }}
            />
          )}
          <span className="relative">{m === "source" ? "Source" : "The idea"}</span>
        </button>
      ))}
    </div>
  )
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="border-b border-night-line px-4 py-4 last:border-b-0">
      <p className="mb-2.5 text-[11px] font-medium text-[oklch(58%_0.01_65)]">{title}</p>
      {children}
    </div>
  )
}

/** The tests panel: the Redis model's real test run, printed line by line once it is seen. */
function TestPanel({ run, start }: { run: CodeWindowProps["testRun"]; start: boolean }) {
  const [shown, setShown] = useState(0)
  const total = run.files.length + 2
  useEffect(() => {
    if (!start) return
    const id = setInterval(() => setShown((n) => (n >= total ? n : n + 1)), 260)
    return () => clearInterval(id)
  }, [start, total])

  return (
    <div className="border-t border-night-line bg-[oklch(16.5%_0.011_60)]">
      <div className="flex items-center gap-2 border-b border-night-line px-4 py-2 text-[11px] text-[oklch(62%_0.01_65)]">
        <Terminal className="size-3.5" aria-hidden="true" />
        <span className="text-[oklch(88%_0.01_80)]">Terminal</span>
        <span className="font-mono">redis $ npm test</span>
      </div>
      <div className="grid gap-x-8 gap-y-1 px-4 py-3 font-mono text-[12px] leading-5 sm:grid-cols-2">
        {run.files.map((f, i) => (
          <motion.p
            key={f.file}
            initial={false}
            animate={{ opacity: shown > i ? 1 : 0, y: shown > i ? 0 : 4 }}
            className="truncate text-[oklch(82%_0.01_80)]"
          >
            <span className="text-[oklch(74%_0.15_150)]">✓</span> {f.file}{" "}
            <span className="text-[oklch(55%_0.01_65)]">({f.tests})</span>
          </motion.p>
        ))}
        <motion.p
          initial={false}
          animate={{ opacity: shown > run.files.length ? 1 : 0 }}
          className="text-[oklch(62%_0.01_65)] sm:col-span-2"
        >
          Tests <span className="text-[oklch(74%_0.15_150)]">{run.total} passed</span> ({run.files.length} files) in{" "}
          {run.duration}
        </motion.p>
      </div>
    </div>
  )
}

/**
 * The product, shown as it is: the Redis model in an editor. Five of its
 * files open in tabs; the outline jumps to a line; "The idea" dims the code
 * and leaves the comments lit; the terminal replays the real test run.
 */
export function CodeWindow({ files, tree, testRun, repoUrl }: CodeWindowProps) {
  const frame = useRef<HTMLDivElement>(null)
  const codeRef = useRef<HTMLDivElement>(null)
  const { scrollYProgress } = useScroll({ target: frame, offset: ["start end", "start 0.2"] })
  const rotateX = useTransform(scrollYProgress, [0, 1], [24, 0])
  const scale = useTransform(scrollYProgress, [0, 1], [0.88, 1])
  const y = useTransform(scrollYProgress, [0, 1], [80, 0])
  const seen = useInView(frame, { once: true, amount: 0.45 })
  const onScreen = useInView(frame)

  const [openPaths, setOpenPaths] = useState(() => files.slice(0, 3).map((f) => f.path))
  const [activePath, setActivePath] = useState(files[2].path)
  const [mode, setMode] = useState<Mode>("source")
  const [cursor, setCursor] = useState(1)
  // Any click in the editor stops the self-running demo
  const touched = useRef(false)
  const file = files.find((f) => f.path === activePath)!
  const byPath = new Map(files.map((f) => [f.path, f]))

  const open = (path: string) => {
    setOpenPaths((paths) => (paths.includes(path) ? paths : [...paths, path]))
    setActivePath(path)
    setCursor(1)
    codeRef.current?.scrollTo({ top: 0 })
  }

  const close = (path: string) => {
    const next = openPaths.filter((p) => p !== path)
    if (next.length === 0) return
    setOpenPaths(next)
    if (path === activePath) open(next[next.length - 1])
  }

  const jump = useCallback((line: number) => {
    const container = codeRef.current
    const el = container?.querySelectorAll<HTMLElement>(".line")[line - 1]
    if (!container || !el) return
    container.scrollTo({ top: el.offsetTop - 72, behavior: "smooth" })
    el.classList.remove("is-hit")
    void el.offsetWidth
    el.classList.add("is-hit")
    setTimeout(() => el.classList.remove("is-hit"), 1800)
    setCursor(line)
  }, [])

  // Show the idea once, by itself, the first time the editor is in view: jump
  // to where code and comments mix, dim the code, then bring it back
  useEffect(() => {
    if (!seen || matchMedia("(prefers-reduced-motion: reduce)").matches) return
    const steps = [
      setTimeout(() => !touched.current && jump(DEMO_LINE), 1400),
      setTimeout(() => !touched.current && setMode("idea"), 2300),
      setTimeout(() => !touched.current && setMode("source"), 6200),
    ]
    return () => steps.forEach(clearTimeout)
  }, [seen, jump])

  const segments = ["redis", ...file.path.split("/")]

  return (
    <div ref={frame} className="relative [perspective:1600px]">
      {/* Warm light under the window */}
      <div
        aria-hidden="true"
        className="pointer-events-none absolute -inset-x-16 top-24 bottom-0 rounded-[50%] bg-amber/25 blur-[90px]"
      />
      <motion.div
        style={{ rotateX, scale, y }}
        initial={{ opacity: 0 }}
        animate={{ opacity: 1 }}
        transition={{ duration: 1, delay: 0.5 }}
        className={cn(
          "glow-border origin-top rounded-[18px] p-px shadow-[0_50px_140px_-40px_oklch(30%_0.08_50/0.55)] will-change-transform",
          !onScreen && "is-still",
        )}
      >
        <div
          onPointerDown={() => (touched.current = true)}
          className="overflow-hidden rounded-[17px] bg-night text-[13px] text-[oklch(80%_0.01_70)]"
        >
          {/* Title bar */}
          <div className="flex items-center gap-4 border-b border-night-line bg-[oklch(21%_0.012_60)] px-4 py-2.5">
            <div className="flex min-w-0 flex-1 items-center gap-2 text-xs">
              <Logo className="size-4 shrink-0 text-[oklch(90%_0.01_80)]" />
              <nav aria-label="File path" className="flex min-w-0 items-center gap-1.5 truncate font-mono text-[oklch(60%_0.01_65)]">
                {segments.map((part, i) => (
                  <span key={i} className="flex items-center gap-1.5">
                    {i > 0 && <span className="text-[oklch(40%_0.01_65)]">/</span>}
                    <span className={i === segments.length - 1 ? "text-[oklch(92%_0.01_80)]" : undefined}>{part}</span>
                  </span>
                ))}
              </nav>
            </div>
            <ModeToggle
              mode={mode}
              onChange={(m) => {
                touched.current = true
                setMode(m)
              }}
            />
            <a
              href={`${repoUrl}/blob/main/redis/${file.path}`}
              className="hidden rounded-md px-2.5 py-1 text-xs text-[oklch(70%_0.01_65)] ring-1 ring-night-line transition-colors hover:text-[oklch(94%_0.01_80)] hover:ring-[oklch(45%_0.01_65)] sm:block"
            >
              Open on GitHub
            </a>
          </div>

          <div className="grid md:grid-cols-[216px_minmax(0,1fr)] lg:grid-cols-[216px_minmax(0,1fr)_248px]">
            {/* Explorer */}
            <aside className="hidden border-r border-night-line bg-[oklch(17.5%_0.011_60)] md:block" aria-label="Files of the Redis model">
              <p className="px-4 pt-3.5 pb-2 text-[11px] font-medium text-[oklch(58%_0.01_65)]">Redis model</p>
              <ul className="h-[440px] overflow-auto pb-3 font-mono text-[12px] [scrollbar-width:none]">
                {tree.map((entry) => {
                  const openable = byPath.has(entry.path)
                  const active = entry.path === activePath
                  const row = (
                    <>
                      {entry.isDir ? (
                        <ChevronDown className="size-3.5 shrink-0 text-[oklch(52%_0.01_65)]" aria-hidden="true" />
                      ) : (
                        <FileCode2
                          className={cn("size-3.5 shrink-0", openable ? "text-amber" : "text-[oklch(46%_0.01_65)]")}
                          aria-hidden="true"
                        />
                      )}
                      <span className="truncate">{entry.name}</span>
                      {!entry.isDir && (
                        <span className="ml-auto pl-2 text-[10px] text-[oklch(46%_0.01_65)] tabular-nums">{entry.lines}</span>
                      )}
                    </>
                  )
                  const pad = { paddingLeft: 14 + entry.depth * 12 }
                  return (
                    <li key={entry.path} className="relative">
                      {active && <motion.span layoutId="tree-active" className="absolute inset-y-0 left-0 w-0.5 bg-amber" />}
                      {openable ? (
                        <button
                          type="button"
                          onClick={() => open(entry.path)}
                          style={pad}
                          className={cn(
                            "flex w-full items-center gap-1.5 py-[3px] pr-3 text-left transition-colors",
                            active
                              ? "bg-night-2 text-[oklch(94%_0.01_80)]"
                              : "text-[oklch(78%_0.01_75)] hover:bg-night-2/60 hover:text-[oklch(94%_0.01_80)]",
                          )}
                        >
                          {row}
                        </button>
                      ) : (
                        <div
                          style={pad}
                          className={cn(
                            "flex items-center gap-1.5 py-[3px] pr-3",
                            entry.isDir ? "text-[oklch(70%_0.01_65)]" : "text-[oklch(50%_0.01_65)]",
                          )}
                        >
                          {row}
                        </div>
                      )}
                    </li>
                  )
                })}
              </ul>
            </aside>

            {/* Editor */}
            <div className="min-w-0">
              <div role="tablist" aria-label="Open files" className="flex overflow-x-auto border-b border-night-line [scrollbar-width:none]">
                {openPaths.map((path) => {
                  const f = byPath.get(path)!
                  const active = path === activePath
                  return (
                    <div
                      key={path}
                      className={cn(
                        "group relative flex shrink-0 items-center border-r border-night-line",
                        active ? "bg-night" : "bg-[oklch(17.5%_0.011_60)]",
                      )}
                    >
                      {active && <motion.span layoutId="tab-active" className="absolute inset-x-0 top-0 h-0.5 bg-amber" />}
                      <button
                        type="button"
                        role="tab"
                        aria-selected={active}
                        onClick={() => open(path)}
                        className={cn(
                          "flex items-center gap-2 py-2.5 pr-1 pl-3.5 font-mono text-xs transition-colors",
                          active ? "text-[oklch(94%_0.01_80)]" : "text-[oklch(60%_0.01_65)] hover:text-[oklch(88%_0.01_80)]",
                        )}
                      >
                        <FileCode2 className="size-3.5 text-amber" aria-hidden="true" />
                        {f.name}
                      </button>
                      <button
                        type="button"
                        aria-label={`Close ${f.name}`}
                        onClick={() => close(path)}
                        className="mr-2 rounded p-0.5 text-[oklch(50%_0.01_65)] opacity-0 transition hover:bg-night-2 hover:text-[oklch(90%_0.01_80)] group-hover:opacity-100 focus-visible:opacity-100"
                      >
                        <X className="size-3" aria-hidden="true" />
                      </button>
                    </div>
                  )
                })}
              </div>

              <AnimatePresence mode="wait" initial={false}>
                <motion.div
                  key={file.path}
                  ref={codeRef}
                  initial={{ opacity: 0, y: 6 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{ opacity: 0, y: -6 }}
                  transition={{ duration: 0.25 }}
                  className={cn(
                    "code relative h-[400px] overflow-auto py-3 [scrollbar-color:oklch(35%_0.01_60)_transparent] md:h-[402px]",
                    mode === "idea" && "idea",
                  )}
                  dangerouslySetInnerHTML={{ __html: file.html }}
                />
              </AnimatePresence>
            </div>

            {/* Inspector */}
            <aside className="hidden border-l border-night-line bg-[oklch(17.5%_0.011_60)] lg:block" aria-label="About this file">
              <AnimatePresence mode="wait" initial={false}>
                <motion.div
                  key={file.path}
                  initial={{ opacity: 0, x: 8 }}
                  animate={{ opacity: 1, x: 0 }}
                  exit={{ opacity: 0, x: -8 }}
                  transition={{ duration: 0.25 }}
                  className="flex h-[476px] flex-col"
                >
                  <Section title="The idea in this file">
                    <p className="text-[13px] leading-snug text-[oklch(92%_0.01_80)]">{file.concept}</p>
                  </Section>
                  <Section title="Comments">
                    <div className="flex items-baseline justify-between">
                      <span className="font-mono text-2xl text-[oklch(94%_0.01_80)] tabular-nums">{file.comments}%</span>
                      <span className="text-[11px] text-[oklch(58%_0.01_65)]">of {file.lines} lines</span>
                    </div>
                    <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-night-2">
                      <motion.div
                        key={file.path}
                        initial={{ scaleX: 0 }}
                        animate={{ scaleX: seen ? file.comments / 100 : 0 }}
                        transition={{ duration: 1, ease: [0.16, 1, 0.3, 1] }}
                        className="h-full origin-left rounded-full bg-[oklch(86%_0.1_75)]"
                      />
                    </div>
                  </Section>
                  <div className="min-h-0 flex-1 border-b border-night-line px-2 py-3">
                    <p className="mb-1.5 px-2 text-[11px] font-medium text-[oklch(58%_0.01_65)]">Outline</p>
                    <ul className="h-[calc(100%-24px)] overflow-auto [scrollbar-width:none]">
                      {file.outline.map((item) => {
                        const Icon = KIND_ICON[item.kind]
                        return (
                          <li key={`${item.name}-${item.line}`}>
                            <button
                              type="button"
                              onClick={() => jump(item.line)}
                              className={cn(
                                "flex w-full items-center gap-2 rounded-md px-2 py-1 text-left font-mono text-[12px] transition-colors hover:bg-night-2",
                                item.kind === "method" && "pl-5",
                                cursor === item.line ? "bg-night-2 text-[oklch(94%_0.01_80)]" : "text-[oklch(74%_0.01_75)]",
                              )}
                            >
                              <Icon
                                className={cn("size-3.5 shrink-0", item.kind === "method" ? "text-[oklch(60%_0.01_65)]" : "text-amber")}
                                aria-hidden="true"
                              />
                              <span className="truncate">{item.name}</span>
                              <span className="ml-auto text-[10px] text-[oklch(46%_0.01_65)] tabular-nums">{item.line}</span>
                            </button>
                          </li>
                        )
                      })}
                    </ul>
                  </div>
                  <div className="px-4 py-3">
                    <p className="mb-1.5 text-[11px] font-medium text-[oklch(58%_0.01_65)]">In redis/redis</p>
                    {file.original.map((o) => (
                      <a
                        key={o.path}
                        href={o.url}
                        className="block font-mono text-[12px] text-[oklch(86%_0.1_75)] underline-offset-2 hover:underline"
                      >
                        {o.path}
                      </a>
                    ))}
                  </div>
                </motion.div>
              </AnimatePresence>
            </aside>
          </div>

          <TestPanel run={testRun} start={seen} />

          {/* Status bar */}
          <div className="flex items-center justify-between gap-4 bg-amber px-4 py-1 font-mono text-[11px] text-[oklch(20%_0.03_50)]">
            <span className="flex items-center gap-3">
              <span>TypeScript</span>
              <span className="hidden sm:inline">Ln {cursor}</span>
            </span>
            <span className="flex items-center gap-3">
              <span>{file.lines} lines</span>
              <span>{file.comments}% comments</span>
              <span className="hidden sm:inline">{testRun.total} tests passing</span>
            </span>
          </div>
        </div>
      </motion.div>
    </div>
  )
}
