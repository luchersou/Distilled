"use client"

import { useEffect, useRef, useState } from "react"
import { motion, useInView } from "motion/react"

/** The Redis model's real modules, in the order a command travels through them. */
const MODULES = ["protocol", "commands", "storage", "persistence"]

function Architecture() {
  const ref = useRef<SVGSVGElement>(null)
  const inView = useInView(ref, { once: true, margin: "-20% 0px" })
  return (
    <svg ref={ref} viewBox="0 0 320 200" className="h-full w-full" role="img" aria-label="Diagram: a command flows through the protocol, commands, storage and persistence modules">
      {MODULES.map((name, i) => {
        // protocol and commands on top; storage under commands, persistence beside it, so the path reads as a U
        const x = i === 0 || i === 3 ? 20 : 180
        const y = 24 + Math.floor(i / 2) * 100
        return (
          <motion.g
            key={name}
            initial={{ opacity: 0, y: 10 }}
            animate={inView ? { opacity: 1, y: 0 } : {}}
            transition={{ delay: i * 0.25, duration: 0.6 }}
          >
            <rect x={x} y={y} width="120" height="52" rx="8" fill="var(--paper)" stroke="var(--line)" />
            <text x={x + 60} y={y + 31} textAnchor="middle" fontSize="13" fontFamily="var(--font-geist-mono)" fill="var(--ink)">
              {name}/
            </text>
          </motion.g>
        )
      })}
      <motion.path
        d="M140 50 H180 M240 76 V124 M180 150 H140"
        fill="none"
        stroke="var(--amber)"
        strokeWidth="2"
        strokeLinecap="round"
        initial={{ pathLength: 0 }}
        animate={inView ? { pathLength: 1 } : {}}
        transition={{ delay: 0.9, duration: 1.4, ease: "easeInOut" }}
      />
      {inView && (
        <circle r="4" fill="var(--amber)">
          <animateMotion dur="3.2s" repeatCount="indefinite" path="M80 50 H240 V150 H80" begin="2.2s" />
        </circle>
      )}
    </svg>
  )
}

const LINES = [0.9, 0.55, 0.7, 0.35, 0.8, 0.6, 0.45, 0.75, 0.5, 0.65, 0.4, 0.85]
const KEPT = new Set([1, 6, 9])

function EdgeCases() {
  const ref = useRef<HTMLDivElement>(null)
  const inView = useInView(ref, { margin: "-20% 0px" })
  const [dropped, setDropped] = useState(false)
  useEffect(() => {
    if (!inView) return
    const id = setInterval(() => setDropped((d) => !d), 2600)
    return () => clearInterval(id)
  }, [inView])

  return (
    <div ref={ref} className="flex h-full flex-col justify-center gap-2 px-8" aria-hidden="true">
      {LINES.map((w, i) => {
        const kept = KEPT.has(i)
        return (
          <motion.span
            key={i}
            animate={
              dropped && !kept
                ? { opacity: 0.12, scaleX: 0.3 }
                : { opacity: kept && dropped ? 1 : 0.55, scaleX: 1 }
            }
            transition={{ duration: 0.7, delay: (i % 6) * 0.04, ease: [0.16, 1, 0.3, 1] }}
            style={{ width: `${w * 100}%` }}
            className={`h-2 origin-left rounded-full ${kept && dropped ? "bg-amber" : "bg-[oklch(80%_0.01_70)]"}`}
          />
        )
      })}
    </div>
  )
}

/** A real comment from redis/src/storage/dict.ts. */
const COMMENT =
  "// While rehashing, new keys go straight to the new table, so the old one only ever shrinks and the rehash is guaranteed to finish."

function Why() {
  const ref = useRef<HTMLDivElement>(null)
  const inView = useInView(ref, { once: true, margin: "-20% 0px" })
  const [count, setCount] = useState(0)
  useEffect(() => {
    if (!inView) return
    // Under reduced motion the whole comment appears on the first tick
    const step = matchMedia("(prefers-reduced-motion: reduce)").matches ? COMMENT.length : 1
    const id = setInterval(() => setCount((c) => Math.min(COMMENT.length, c + step)), 28)
    return () => clearInterval(id)
  }, [inView])

  return (
    <div ref={ref} className="flex h-full items-center px-6">
      <div className="w-full rounded-xl bg-night p-5 font-mono text-[13px] leading-relaxed">
        <span className="text-[oklch(86%_0.1_75)]">{COMMENT.slice(0, count)}</span>
        <span className="ml-0.5 inline-block h-4 w-[7px] translate-y-0.5 animate-pulse bg-amber" aria-hidden="true" />
        <span className="sr-only">{COMMENT}</span>
        <p className="mt-3 text-[oklch(74%_0.01_70)]">const table = this.#tables[1] ?? this.#tables[0]</p>
      </div>
    </div>
  )
}

const PRINCIPLES = [
  {
    title: "It keeps the architecture",
    body: "The same modules, the same boundaries, the same path a request takes. Learn the shape once and the original reads like a map you already hold.",
    visual: <Architecture />,
  },
  {
    title: "It drops the edge cases",
    body: "Years of platform quirks, flags and fallbacks are left behind. What stays is the handful of lines that carry the idea.",
    visual: <EdgeCases />,
  },
  {
    title: "It explains the why",
    body: "Comments say why the code is shaped the way it is, what the original does differently, and what a shortcut would cost.",
    visual: <Why />,
  },
]

export function Principles() {
  return (
    <section className="mx-auto max-w-6xl px-6 pb-32 md:pb-44">
      <div className="mb-14 text-center">
        <h2 className="text-[clamp(2rem,4.5vw,3.5rem)] leading-[1.05] font-semibold tracking-[-0.04em] text-balance">
          What every model keeps, and what it leaves
        </h2>
      </div>
      <div className="frame grid md:grid-cols-3">
        <span className="cross cross-tl" />
        <span className="cross cross-tr" />
        <span className="cross cross-bl" />
        <span className="cross cross-br" />
        {PRINCIPLES.map((p, i) => (
          <motion.article
            key={p.title}
            initial={{ opacity: 0, y: 30 }}
            whileInView={{ opacity: 1, y: 0 }}
            viewport={{ once: true, margin: "-15% 0px" }}
            transition={{ duration: 0.8, delay: i * 0.12, ease: [0.16, 1, 0.3, 1] }}
            className="flex flex-col border-line max-md:border-b max-md:last:border-b-0 md:border-r md:last:border-r-0"
          >
            <div className="dots h-56 border-b border-line">{p.visual}</div>
            <div className="p-7">
              <h3 className="text-lg font-semibold tracking-tight">{p.title}</h3>
              <p className="mt-2 leading-relaxed text-ink-2">{p.body}</p>
            </div>
          </motion.article>
        ))}
      </div>
    </section>
  )
}
