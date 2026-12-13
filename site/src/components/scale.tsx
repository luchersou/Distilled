"use client"

import { useRef } from "react"
import { motion, useScroll, useTransform } from "motion/react"

export interface ScaleRow {
  name: string
  folder: string
  modelLines: number
  originalLines: number
}

function k(lines: number) {
  return `${(lines / 1000).toLocaleString("en-US", { maximumFractionDigits: 1 })}k`
}

/**
 * The size argument. A pinned counter runs Git's line count down to its
 * model's as you scroll; then every model is drawn against its original.
 */
export function Scale({ rows, featured }: { rows: ScaleRow[]; featured: ScaleRow }) {
  const track = useRef<HTMLDivElement>(null)
  const { scrollYProgress } = useScroll({ target: track, offset: ["start start", "end end"] })
  const count = useTransform(scrollYProgress, [0.15, 0.75], [featured.originalLines, featured.modelLines], {
    clamp: true,
  })
  const shown = useTransform(count, (v) => Math.round(v).toLocaleString("en-US"))
  const neck = useTransform(scrollYProgress, [0.15, 0.75], [1, featured.modelLines / featured.originalLines])
  const caption = useTransform(scrollYProgress, [0.7, 0.8], [0, 1])
  const max = Math.max(...rows.map((r) => r.originalLines))

  return (
    <section id="scale" className="scroll-mt-24">
      <div ref={track} className="relative h-[220svh]">
        <div className="sticky top-0 flex h-[100svh] flex-col items-center justify-center px-6 text-center">
          <p className="text-sm font-medium text-amber-deep">The {featured.name} model</p>
          <motion.p className="mt-4 font-mono text-[clamp(3.5rem,11vw,9.5rem)] leading-none font-medium tracking-[-0.06em] tabular-nums">
            {shown}
          </motion.p>
          <p className="mt-4 text-lg text-ink-2">lines of code</p>
          <div className="mt-12 h-3 w-full max-w-3xl overflow-hidden rounded-full bg-paper-2">
            <motion.div style={{ scaleX: neck }} className="h-full origin-left rounded-full bg-amber" />
          </div>
          <motion.p style={{ opacity: caption }} className="mt-8 max-w-xl text-xl text-pretty text-ink-2">
            {featured.name} is about {featured.originalLines.toLocaleString("en-US")} lines of C. The idea fits in{" "}
            {featured.modelLines.toLocaleString("en-US")} lines of TypeScript, tests beside it.
          </motion.p>
        </div>
      </div>

      <div className="mx-auto max-w-6xl px-6 pb-32">
        <div className="frame bg-paper">
          <span className="cross cross-tl" />
          <span className="cross cross-tr" />
          <span className="cross cross-bl" />
          <span className="cross cross-br" />
          <div className="border-b border-line px-6 py-5 text-center md:px-10">
            <h2 className="text-2xl font-semibold tracking-tight md:text-3xl">Every model, against its original</h2>
            <p className="mt-2 text-ink-2">
              Grey is the original repository. Amber is the model. Line counts include comments.
            </p>
          </div>
          <ul className="divide-y divide-line">
            {rows.map((row, i) => (
              <li
                key={row.folder}
                className="grid grid-cols-[7.5rem_minmax(0,1fr)_4.5rem] items-center gap-4 px-6 py-3 md:grid-cols-[11rem_minmax(0,1fr)_9rem] md:px-10"
              >
                <span className="truncate text-sm font-medium">{row.name}</span>
                <span className="relative h-2.5 rounded-full bg-paper-2">
                  <motion.span
                    initial={{ scaleX: 0 }}
                    whileInView={{ scaleX: row.originalLines / max }}
                    viewport={{ once: true, margin: "-10% 0px" }}
                    transition={{ duration: 1.1, delay: i * 0.04, ease: [0.16, 1, 0.3, 1] }}
                    className="absolute inset-0 origin-left rounded-full bg-[oklch(82%_0.01_70)]"
                  />
                  <motion.span
                    initial={{ scaleX: 0 }}
                    whileInView={{ scaleX: Math.max(row.modelLines / max, 0.006) }}
                    viewport={{ once: true, margin: "-10% 0px" }}
                    transition={{ duration: 0.8, delay: 0.5 + i * 0.04, ease: [0.16, 1, 0.3, 1] }}
                    className="absolute inset-0 origin-left rounded-full bg-amber"
                  />
                </span>
                <span className="text-right font-mono text-xs text-ink-2 tabular-nums">
                  {k(row.modelLines)}
                  <span className="hidden text-faint md:inline"> of {k(row.originalLines)}</span>
                </span>
              </li>
            ))}
          </ul>
        </div>
      </div>
    </section>
  )
}
