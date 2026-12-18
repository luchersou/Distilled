"use client"

import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react"
import { AnimatePresence, motion, useInView, useScroll, useTransform, type MotionValue } from "motion/react"
import { ArrowUpRight, BookOpen, FolderTree, GitFork, Terminal } from "lucide-react"
import { Logo } from "@/components/logo"
import type { StudyData } from "@/lib/content"
import { cn } from "@/lib/utils"

type TestRun = { files: { file: string; tests: number }[]; total: number; duration: string }

const EASE = [0.16, 1, 0.3, 1] as const
const dim = "text-[oklch(58%_0.01_65)]"
const bright = "text-[oklch(92%_0.01_80)]"
const warm = "text-[oklch(86%_0.1_75)]"
const green = "text-[oklch(74%_0.15_150)]"

/* ---------- Step 1: the README ---------- */

function ReadmePanel({ data, active }: { data: StudyData; active: boolean }) {
  return (
    <div className="flex h-full flex-col gap-4 overflow-hidden p-5">
      <div>
        <p className={cn("text-lg font-semibold tracking-tight", bright)}>{data.title}</p>
        <p className={cn("mt-1.5 line-clamp-2 text-[13px] leading-relaxed", dim)}>{data.intro}</p>
      </div>
      <div className="min-h-0 flex-1 overflow-hidden rounded-lg bg-[oklch(16%_0.011_60)] p-4 ring-1 ring-night-line">
        <p className={cn("mb-2 font-mono text-[11px]", warm)}>## Architecture in one picture</p>
        <pre className="overflow-x-auto font-mono text-[10px] leading-[1.55] text-[oklch(80%_0.01_75)] [scrollbar-width:none] [mask-image:linear-gradient(to_right,black_85%,transparent)]">
          {data.diagram.map((line, i) => (
            <motion.span
              key={i}
              className="block"
              initial={{ opacity: 0, x: -6 }}
              animate={active ? { opacity: 1, x: 0 } : { opacity: 0, x: -6 }}
              transition={{ delay: active ? 0.15 + i * 0.05 : 0, duration: 0.4, ease: EASE }}
            >
              {line || " "}
            </motion.span>
          ))}
        </pre>
      </div>
    </div>
  )
}

/* ---------- Step 2: the tests ---------- */

const SPINNER = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏"

function TestsPanel({ run, active }: { run: TestRun; active: boolean }) {
  // 0: typing the command, then one tick per test file, then the summary
  const [tick, setTick] = useState(0)
  const [frame, setFrame] = useState(0)
  const command = "npm install && npm test"
  const typed = Math.min(command.length, tick)
  const done = Math.max(0, Math.floor((tick - command.length) / 4))
  const finished = done >= run.files.length
  const passed = run.files.slice(0, done).reduce((sum, f) => sum + f.tests, 0)

  useEffect(() => {
    // The panel mounts fresh each time its step becomes active, so it starts at 0
    if (!active) return
    const id = setInterval(() => setTick((t) => t + 1), 45)
    const spin = setInterval(() => setFrame((f) => (f + 1) % SPINNER.length), 80)
    return () => {
      clearInterval(id)
      clearInterval(spin)
    }
  }, [active])

  return (
    <div className="flex h-full flex-col p-5 font-mono text-[12.5px] leading-6">
      <p>
        <span className="text-amber">redis</span> <span className={dim}>$</span>{" "}
        <span className={bright}>{command.slice(0, typed)}</span>
        {typed < command.length && <span className="ml-px inline-block h-3.5 w-[7px] translate-y-0.5 bg-amber" />}
      </p>
      {typed >= command.length && (
        <>
          <p className={cn("mt-3", dim)}>RUN v5.1.2 redis</p>
          <div className="mt-2 space-y-0.5">
            {run.files.map((f, i) => {
              const state = i < done ? "pass" : i === done && !finished ? "run" : "wait"
              return (
                <p key={f.file} className={cn("flex items-center gap-2", state === "wait" && "opacity-30")}>
                  <span className={cn("w-3", state === "pass" ? green : "text-amber")}>
                    {state === "pass" ? "✓" : state === "run" ? SPINNER[frame] : "·"}
                  </span>
                  <span className={state === "pass" ? bright : dim}>{f.file}</span>
                  {state === "pass" && <span className={dim}>{f.tests} tests</span>}
                </p>
              )
            })}
          </div>
          <div className="mt-auto">
            <div className="mb-3 h-1.5 overflow-hidden rounded-full bg-night-2">
              <motion.div
                className="h-full origin-left rounded-full bg-[oklch(74%_0.15_150)]"
                animate={{ scaleX: passed / run.total }}
                transition={{ duration: 0.3 }}
              />
            </div>
            <div className="flex flex-wrap items-center gap-2 text-[11.5px]">
              <span className={cn("rounded-md bg-night-2 px-2 py-0.5 ring-1 ring-night-line", finished ? green : dim)}>
                {finished ? `${run.files.length} files passed` : `${done} of ${run.files.length} files`}
              </span>
              <span className={cn("rounded-md bg-night-2 px-2 py-0.5 ring-1 ring-night-line tabular-nums", finished ? green : dim)}>
                {passed} of {run.total} tests
              </span>
              {finished && <span className={cn("rounded-md bg-night-2 px-2 py-0.5 ring-1 ring-night-line", dim)}>{run.duration}</span>}
            </div>
          </div>
        </>
      )}
    </div>
  )
}

/* ---------- Step 3: the source, in order ---------- */

function SourcePanel({ data, active }: { data: StudyData; active: boolean }) {
  const rows = data.rows.filter((r) => r.lines !== null)
  const [current, setCurrent] = useState(0)
  useEffect(() => {
    if (!active) return
    const id = setInterval(() => setCurrent((c) => (c + 1) % rows.length), 1500)
    return () => clearInterval(id)
  }, [active, rows.length])
  const row = rows[current]
  const readSoFar = rows.slice(0, current + 1).reduce((sum, r) => sum + (r.lines ?? 0), 0)
  const total = rows.reduce((sum, r) => sum + (r.lines ?? 0), 0)

  return (
    <div className="flex h-full flex-col p-5">
      <ol className="relative space-y-0.5 font-mono text-[12px]">
        {rows.map((r, i) => (
          <li
            key={r.file}
            className={cn(
              "relative flex items-center gap-3 rounded-md px-2.5 py-1 transition-colors duration-300",
              i === current ? bright : i < current ? "text-[oklch(68%_0.01_70)]" : "text-[oklch(50%_0.01_65)]",
            )}
          >
            {i === current && (
              <motion.span
                layoutId="source-cursor"
                className="absolute inset-0 rounded-md bg-night-2 ring-1 ring-amber/40"
                transition={{ type: "spring", stiffness: 380, damping: 34 }}
              />
            )}
            <span className={cn("relative w-4 text-right tabular-nums", i <= current ? "text-amber" : undefined)}>{i + 1}</span>
            <span className="relative truncate">{r.file}</span>
            <span className="relative ml-auto text-[10.5px] tabular-nums opacity-70">{r.lines}</span>
          </li>
        ))}
      </ol>
      <div className="mt-auto rounded-lg bg-[oklch(16%_0.011_60)] p-3.5 ring-1 ring-night-line">
        <AnimatePresence mode="wait">
          <motion.div
            key={row.file}
            initial={{ opacity: 0, y: 6 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -6 }}
            transition={{ duration: 0.25 }}
          >
            <p className={cn("text-[13px] font-medium", bright)}>{row.concept}</p>
            <p className={cn("mt-1 line-clamp-2 font-mono text-[11.5px] leading-relaxed", warm)}>{row.summary}</p>
          </motion.div>
        </AnimatePresence>
        <div className="mt-3 flex items-center gap-3">
          <div className="h-1 flex-1 overflow-hidden rounded-full bg-night-2">
            <motion.div className="h-full origin-left bg-amber" animate={{ scaleX: readSoFar / total }} transition={{ duration: 0.5, ease: EASE }} />
          </div>
          <span className={cn("font-mono text-[10.5px] tabular-nums", dim)}>
            {readSoFar.toLocaleString("en-US")} of {total.toLocaleString("en-US")} lines
          </span>
        </div>
      </div>
    </div>
  )
}

/* ---------- Step 4: the original ---------- */

function OriginalPanel({ data, active }: { data: StudyData; active: boolean }) {
  const ROW = 42
  const height = data.pairs.length * ROW
  return (
    <div className="flex h-full flex-col p-5">
      <div className={cn("mb-3 grid grid-cols-[minmax(0,1fr)_28px_minmax(0,1fr)] text-[11px] sm:grid-cols-[minmax(0,1fr)_64px_minmax(0,1fr)]", dim)}>
        <span>Distilled, redis/</span>
        <span />
        <span className="text-right">redis/redis</span>
      </div>
      <div className="relative grid grid-cols-[minmax(0,1fr)_28px_minmax(0,1fr)] sm:grid-cols-[minmax(0,1fr)_64px_minmax(0,1fr)]" style={{ height }}>
        <div>
          {data.pairs.map((p, i) => (
            <motion.div
              key={p.model}
              initial={{ opacity: 0, x: -10 }}
              animate={active ? { opacity: 1, x: 0 } : { opacity: 0, x: -10 }}
              transition={{ delay: active ? i * 0.08 : 0, ease: EASE, duration: 0.5 }}
              style={{ height: ROW }}
              className="flex items-center"
            >
              <span className="flex w-full min-w-0 items-center justify-between gap-2 rounded-md bg-night-2 px-2 py-1.5 font-mono text-[11px] ring-1 ring-night-line sm:px-2.5 sm:text-[11.5px]">
                <span className={cn("truncate", bright)}>{p.model.replace("src/", "")}</span>
                <span className={cn("hidden text-[10px] tabular-nums sm:inline", dim)}>{p.lines}</span>
              </span>
            </motion.div>
          ))}
        </div>
        <svg className="h-full w-full" viewBox={`0 0 64 ${height}`} preserveAspectRatio="none" aria-hidden="true">
          {data.pairs.map((p, i) => {
            const y = i * ROW + ROW / 2
            return (
              <motion.path
                key={p.model}
                d={`M0 ${y} C 32 ${y}, 32 ${y}, 64 ${y}`}
                stroke="var(--amber)"
                strokeWidth="1.5"
                strokeDasharray="3 3"
                fill="none"
                initial={{ pathLength: 0 }}
                animate={{ pathLength: active ? 1 : 0 }}
                transition={{ delay: active ? 0.4 + i * 0.1 : 0, duration: 0.6 }}
              />
            )
          })}
        </svg>
        <div>
          {data.pairs.map((p, i) => (
            <motion.a
              key={p.original}
              href={p.url}
              initial={{ opacity: 0, x: 10 }}
              animate={active ? { opacity: 1, x: 0 } : { opacity: 0, x: 10 }}
              transition={{ delay: active ? 0.7 + i * 0.1 : 0, ease: EASE, duration: 0.5 }}
              style={{ height: ROW }}
              className="group flex items-center"
            >
              <span className="flex w-full min-w-0 items-center justify-between gap-2 rounded-md px-2 py-1.5 font-mono text-[11px] ring-1 ring-amber/35 transition-colors group-hover:bg-amber/10 sm:px-2.5 sm:text-[11.5px]">
                <span className={cn("truncate", warm)}>{p.original}</span>
                <ArrowUpRight className="size-3 shrink-0 text-amber opacity-0 transition-opacity group-hover:opacity-100" aria-hidden="true" />
              </span>
            </motion.a>
          ))}
        </div>
      </div>
      <p className={cn("mt-auto pt-4 text-[13px] leading-relaxed", dim)}>
        Same names, same boundaries. Open the original with the map already in hand.
      </p>
    </div>
  )
}

/* ---------- The section ---------- */

interface StepDef {
  tab: string
  icon: typeof BookOpen
  title: string
  body: string
  panel: (active: boolean) => ReactNode
}

/** The window the panels live in, with one tab per step. */
function StudyWindow({
  steps,
  active,
  onSelect,
  progress,
  only,
}: {
  steps: StepDef[]
  active: number
  onSelect?: (i: number) => void
  progress?: MotionValue<number>
  only?: boolean
}) {
  const ref = useRef<HTMLDivElement>(null)
  const onScreen = useInView(ref)
  // A step's own window (phones) plays once, the first time it is seen
  const seen = useInView(ref, { once: true, amount: 0.35 })
  const live = only ? seen : onScreen
  return (
    <div
      ref={ref}
      className={cn(
        "glow-border rounded-[18px] p-px shadow-[0_40px_100px_-40px_oklch(30%_0.08_50/0.5)]",
        !onScreen && "is-still",
      )}
    >
      <div className="overflow-hidden rounded-[17px] bg-night text-[oklch(80%_0.01_70)]">
        <div className="flex items-center gap-3 border-b border-night-line bg-[oklch(21%_0.012_60)] px-3">
          <Logo className="size-4 shrink-0 text-[oklch(90%_0.01_80)]" />
          <div role={only ? undefined : "tablist"} aria-label="Steps" className="flex min-w-0 overflow-x-auto [scrollbar-width:none]">
            {steps.map((step, i) => {
              if (only && i !== active) return null
              const Icon = step.icon
              return (
                <button
                  key={step.tab}
                  type="button"
                  role={only ? undefined : "tab"}
                  aria-selected={only ? undefined : i === active}
                  onClick={() => onSelect?.(i)}
                  className={cn(
                    "relative flex shrink-0 items-center gap-1.5 px-3 py-2.5 font-mono text-[11.5px] transition-colors",
                    i === active ? bright : "text-[oklch(56%_0.01_65)] hover:text-[oklch(85%_0.01_80)]",
                  )}
                >
                  <Icon className={cn("size-3.5", i === active ? "text-amber" : undefined)} aria-hidden="true" />
                  {step.tab}
                  {i === active && !only && (
                    <motion.span layoutId="study-tab" className="absolute inset-x-2 bottom-0 h-0.5 rounded-full bg-amber" />
                  )}
                </button>
              )
            })}
          </div>
          <span className={cn("ml-auto shrink-0 font-mono text-[11px] tabular-nums", dim)}>
            {active + 1} / {steps.length}
          </span>
        </div>
        {progress && (
          <div className="h-px bg-night-line">
            <motion.div style={{ scaleX: progress }} className="h-full origin-left bg-amber" />
          </div>
        )}
        {/* The sticky window shrinks on short screens so it always fits below the nav */}
        <div className={cn("relative", only ? "h-[460px]" : "h-[clamp(400px,calc(100svh-11.5rem),460px)]")}>
          {only ? (
            steps[active].panel(live)
          ) : (
            <AnimatePresence mode="wait">
              <motion.div
                key={active}
                initial={{ opacity: 0, y: 14, filter: "blur(6px)" }}
                animate={{ opacity: 1, y: 0, filter: "blur(0px)" }}
                exit={{ opacity: 0, y: -14, filter: "blur(6px)" }}
                transition={{ duration: 0.4, ease: EASE }}
                className="absolute inset-0"
              >
                {steps[active].panel(live)}
              </motion.div>
            </AnimatePresence>
          )}
        </div>
      </div>
    </div>
  )
}

function Step({
  index,
  step,
  active,
  onActive,
  steps,
  last,
}: {
  index: number
  step: StepDef
  active: boolean
  onActive: (i: number) => void
  steps: StepDef[]
  last?: boolean
}) {
  const ref = useRef<HTMLDivElement>(null)
  const centred = useInView(ref, { margin: "-45% 0px -45% 0px" })
  useEffect(() => {
    if (centred) onActive(index)
  }, [centred, index, onActive])

  return (
    <div
      ref={ref}
      id={`study-step-${index}`}
      className={cn(
        "flex scroll-mt-32 flex-col justify-center gap-8 py-10 lg:min-h-[72svh]",
        // The last step ends exactly one window below its title, so the sticky
        // window lets go only once this title has climbed level with its top
        last && "lg:min-h-[calc(var(--study-window,500px)+2.5rem)] lg:justify-start lg:pb-0",
      )}
    >
      <div className={cn("transition-opacity duration-500 lg:opacity-30", active && "lg:opacity-100")}>
        <span className="font-mono text-sm text-amber-deep">0{index + 1}</span>
        <h3 className="mt-3 text-[clamp(1.6rem,3vw,2.4rem)] leading-tight font-semibold tracking-[-0.03em]">{step.title}</h3>
        <p className="mt-4 max-w-md text-lg leading-relaxed text-ink-2">{step.body}</p>
      </div>
      {/* Below the two-column layout each step carries its own window */}
      <div className="min-w-0 lg:hidden">
        <StudyWindow steps={steps} active={index} only />
      </div>
    </div>
  )
}

export function Study({ data, testRun }: { data: StudyData; testRun: TestRun }) {
  const [active, setActive] = useState(0)
  const section = useRef<HTMLDivElement>(null)
  const { scrollYProgress } = useScroll({ target: section, offset: ["start 0.5", "end 0.5"] })
  const progress = useTransform(scrollYProgress, [0, 1], [0, 1])
  const windowRef = useRef<HTMLDivElement>(null)
  const [windowHeight, setWindowHeight] = useState<number>()
  useEffect(() => {
    const el = windowRef.current
    if (!el) return
    const observer = new ResizeObserver(() => setWindowHeight(el.offsetHeight))
    observer.observe(el)
    return () => observer.disconnect()
  }, [])

  const steps: StepDef[] = [
    {
      tab: "README.md",
      icon: BookOpen,
      title: "Read the README",
      body: "Every model opens with its API, a picture of the architecture and a table that says which file holds which idea.",
      panel: (on) => <ReadmePanel data={data} active={on} />,
    },
    {
      tab: "npm test",
      icon: Terminal,
      title: "Run the tests",
      body: "Each model proves itself. One install, one command, and you watch the idea work before you read a line of it.",
      panel: (on) => <TestsPanel run={testRun} active={on} />,
    },
    {
      tab: "src/",
      icon: FolderTree,
      title: "Read the source in order",
      body: "Follow the table from the first file to the last. Each file is short and explains one idea, so the order is the lesson.",
      panel: (on) => <SourcePanel data={data} active={on} />,
    },
    {
      tab: "redis/redis",
      icon: GitFork,
      title: "Then open the original",
      body: "Go to the real repository last. The modules, the names and the trade-offs will already be familiar.",
      panel: (on) => <OriginalPanel data={data} active={on} />,
    },
  ]

  const select = (i: number) =>
    document.getElementById(`study-step-${i}`)?.scrollIntoView({ behavior: "smooth", block: "center" })

  return (
    <section id="study" className="scroll-mt-24 border-y border-line bg-paper-2">
      <div className="mx-auto max-w-6xl px-6 pt-28 md:pt-36">
        <h2 className="max-w-2xl text-[clamp(2rem,4.5vw,3.5rem)] leading-[1.05] font-semibold tracking-[-0.04em] text-balance">
          Four steps, one folder at a time
        </h2>
        <p className="mt-4 max-w-xl text-lg text-ink-2">Shown here with the Redis model. Every folder works the same way.</p>
      </div>
      <div
        ref={section}
        style={windowHeight ? ({ "--study-window": `${windowHeight}px` } as CSSProperties) : undefined}
        className="mx-auto grid max-w-6xl grid-cols-[minmax(0,1fr)] gap-12 px-6 pb-20 lg:grid-cols-[minmax(0,0.9fr)_minmax(0,1.1fr)]"
      >
        <div>
          {steps.map((step, i) => (
            <Step
              key={step.tab}
              index={i}
              step={step}
              active={active === i}
              onActive={setActive}
              steps={steps}
              last={i === steps.length - 1}
            />
          ))}
        </div>
        <div className="hidden pt-12 lg:block">
          {/* Centred in the viewport, but never higher than the floating nav allows */}
          <div ref={windowRef} className="sticky top-[max(6rem,calc(50svh-var(--study-window,500px)/2))]">
            <StudyWindow steps={steps} active={active} onSelect={select} progress={progress} />
          </div>
        </div>
      </div>
    </section>
  )
}
