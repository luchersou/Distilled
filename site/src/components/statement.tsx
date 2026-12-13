"use client"

import { useRef } from "react"
import { motion, useScroll, useTransform, type MotionValue } from "motion/react"

function Word({ word, progress, range }: { word: string; progress: MotionValue<number>; range: [number, number] }) {
  const opacity = useTransform(progress, range, [0.16, 1])
  return (
    <motion.span style={{ opacity }} className="inline-block whitespace-pre">
      {word}{" "}
    </motion.span>
  )
}

/** A paragraph that lights up word by word as it crosses the screen. */
export function Statement({ lead, text }: { lead: string; text: string }) {
  const ref = useRef<HTMLParagraphElement>(null)
  const { scrollYProgress } = useScroll({ target: ref, offset: ["start 0.85", "end 0.45"] })
  const words = text.split(" ")

  return (
    <section className="mx-auto max-w-5xl px-6 py-32 md:py-44">
      <p
        ref={ref}
        className="text-center text-[clamp(1.6rem,3.2vw,2.6rem)] leading-[1.25] font-medium tracking-[-0.025em] text-balance"
      >
        <span className="text-ink">{lead} </span>
        {words.map((word, i) => (
          <Word
            key={i}
            word={word}
            progress={scrollYProgress}
            range={[i / words.length, Math.min(1, (i + 3) / words.length)]}
          />
        ))}
      </p>
    </section>
  )
}
