"use client"

import { useEffect, useRef, useState, type ReactNode } from "react"
import { AnimatePresence, motion, useInView } from "motion/react"
import { cn } from "@/lib/utils"

interface StudyProps {
  readingOrder: { concept: string; where: string }[]
  testRun: { files: { file: string; tests: number }[]; total: number; duration: string }
}

function Step({ index, active, onActive, title, body }: { index: number; active: boolean; onActive: (i: number) => void; title: string; body: string }) {
  const ref = useRef<HTMLDivElement>(null)
  const inView = useInView(ref, { margin: "-45% 0px -45% 0px" })
  useEffect(() => {
    if (inView) onActive(index)
  }, [inView, index, onActive])

  return (
    <div ref={ref} className="flex min-h-[60svh] items-center">
      <div className={cn("transition-opacity duration-500", active ? "opacity-100" : "opacity-30")}>
        <span className="font-mono text-sm text-amber-deep">0{index + 1}</span>
        <h3 className="mt-3 text-[clamp(1.6rem,3vw,2.4rem)] leading-tight font-semibold tracking-[-0.03em]">{title}</h3>
        <p className="mt-4 max-w-md text-lg leading-relaxed text-ink-2">{body}</p>
      </div>
    </div>
  )
}

function Panel({ title, children }: { title: string; children: ReactNode }) {
  return (
    <motion.div
      initial={{ opacity: 0, y: 16, filter: "blur(6px)" }}
      animate={{ opacity: 1, y: 0, filter: "blur(0px)" }}
      exit={{ opacity: 0, y: -16, filter: "blur(6px)" }}
      transition={{ duration: 0.45, ease: [0.16, 1, 0.3, 1] }}
      className="absolute inset-0 flex flex-col"
    >
      <div className="border-b border-night-line px-5 py-3 font-mono text-xs text-[oklch(58%_0.01_65)]">{title}</div>
      <div className="min-h-0 flex-1 overflow-hidden p-5 font-mono text-[13px] leading-relaxed">{children}</div>
    </motion.div>
  )
}

export function Study({ readingOrder, testRun }: StudyProps) {
  const [active, setActive] = useState(0)

  const steps = [
    {
      title: "Read the README",
      body: "Every model opens with its API, an architecture diagram and a table that tells you which file holds which idea.",
      panel: (
        <Panel key="readme" title="redis/README.md">
          <p className="mb-3 text-[oklch(86%_0.1_75)]">## Where each idea lives</p>
          <div className="divide-y divide-night-line">
            {readingOrder.slice(0, 9).map((row, i) => (
              <motion.div
                key={row.concept}
                initial={{ opacity: 0, x: -8 }}
                animate={{ opacity: 1, x: 0 }}
                transition={{ delay: 0.1 + i * 0.05 }}
                className="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)] gap-4 py-1.5"
              >
                <span className="truncate text-[oklch(88%_0.01_80)]">{row.concept}</span>
                <span className="truncate text-[oklch(60%_0.01_65)]">{row.where}</span>
              </motion.div>
            ))}
          </div>
        </Panel>
      ),
    },
    {
      title: "Run the tests",
      body: "Each model proves itself. One install, one command, and you watch the idea work before you read a line of it.",
      panel: (
        <Panel key="tests" title="redis $ npm install && npm test">
          <p className="text-[oklch(60%_0.01_65)]">RUN  v5.1.2 redis</p>
          <div className="mt-3 space-y-1">
            {testRun.files.map((f, i) => (
              <motion.p
                key={f.file}
                initial={{ opacity: 0 }}
                animate={{ opacity: 1 }}
                transition={{ delay: 0.15 + i * 0.18 }}
                className="text-[oklch(85%_0.01_80)]"
              >
                <span className="text-[oklch(72%_0.15_150)]">✓</span> {f.file}{" "}
                <span className="text-[oklch(58%_0.01_65)]">({f.tests} tests)</span>
              </motion.p>
            ))}
          </div>
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            transition={{ delay: 0.15 + testRun.files.length * 0.18 }}
            className="mt-5 space-y-1"
          >
            <p>
              <span className="text-[oklch(60%_0.01_65)]">Test Files </span>
              <span className="text-[oklch(72%_0.15_150)]">{testRun.files.length} passed</span>
            </p>
            <p>
              <span className="text-[oklch(60%_0.01_65)]">     Tests </span>
              <span className="text-[oklch(72%_0.15_150)]">{testRun.total} passed</span>
            </p>
            <p className="text-[oklch(60%_0.01_65)]">  Duration {testRun.duration}</p>
          </motion.div>
        </Panel>
      ),
    },
    {
      title: "Read the source in order",
      body: "Follow the table from the first file to the last. Each file is short and explains one idea, so the order is the lesson.",
      panel: (
        <Panel key="source" title="redis/src, in reading order">
          <ol className="space-y-1.5">
            {readingOrder.slice(0, 9).map((row, i) => (
              <motion.li
                key={row.where}
                initial={{ opacity: 0.25 }}
                animate={{ opacity: [0.25, 1, 0.55] }}
                transition={{ delay: i * 0.22, duration: 0.9, times: [0, 0.3, 1] }}
                className="flex gap-3"
              >
                <span className="w-5 text-right text-amber">{i + 1}</span>
                <span className="truncate text-[oklch(88%_0.01_80)]">{row.where}</span>
              </motion.li>
            ))}
          </ol>
        </Panel>
      ),
    },
    {
      title: "Then open the original",
      body: "Go to the real repository last. The modules, the names and the trade-offs will already be familiar. You will know your way around.",
      panel: (
        <Panel key="original" title="github.com/redis/redis">
          <p className="text-[oklch(60%_0.01_65)]">The model taught you the map. Here is the territory:</p>
          <div className="mt-4 space-y-2">
            {[
              ["src/server.c", "the event loop you met in server.ts"],
              ["src/networking.c", "clients and replies, as in connection.ts"],
              ["src/dict.c", "incremental rehashing, as in dict.ts"],
              ["src/t_zset.c", "the skiplist with spans, as in skiplist.ts"],
              ["src/aof.c", "the append-only file, as in aof.ts"],
            ].map(([file, note], i) => (
              <motion.p
                key={file}
                initial={{ opacity: 0, y: 6 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ delay: 0.1 + i * 0.12 }}
              >
                <span className="text-[oklch(86%_0.1_75)]">{file}</span>
                <span className="text-[oklch(60%_0.01_65)]">  {note}</span>
              </motion.p>
            ))}
          </div>
        </Panel>
      ),
    },
  ]

  return (
    <section id="study" className="scroll-mt-24 border-y border-line bg-paper-2">
      <div className="mx-auto max-w-6xl px-6 pt-28 md:pt-36">
        <h2 className="max-w-2xl text-[clamp(2rem,4.5vw,3.5rem)] leading-[1.05] font-semibold tracking-[-0.04em] text-balance">
          Four steps, one folder at a time
        </h2>
      </div>
      <div className="mx-auto grid max-w-6xl gap-12 px-6 pb-16 md:grid-cols-2">
        <div>
          {steps.map((step, i) => (
            <Step key={step.title} index={i} active={active === i} onActive={setActive} title={step.title} body={step.body} />
          ))}
        </div>
        <div className="hidden md:block">
          <div className="sticky top-[calc(50svh-200px)] h-[400px] overflow-hidden rounded-2xl border border-night-line bg-night shadow-[0_30px_80px_-30px_oklch(30%_0.06_50/0.4)]">
            <AnimatePresence mode="wait">{steps[active].panel}</AnimatePresence>
          </div>
        </div>
      </div>
    </section>
  )
}
