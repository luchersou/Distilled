"use client"

import { useEffect, useRef } from "react"
import { motion } from "motion/react"
import { GitHubMark } from "@/components/hero"
import { buttonVariants } from "@/components/ui/button"
import { cn } from "@/lib/utils"

/**
 * A field of small squares that light up and fade, denser at the edges and
 * quiet in the middle where the call to action sits.
 */
function DotMatrix({ className }: { className?: string }) {
  const ref = useRef<HTMLCanvasElement>(null)

  useEffect(() => {
    const canvas = ref.current!
    const context = canvas.getContext("2d")!
    const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches
    const style = getComputedStyle(document.documentElement)
    const amber = style.getPropertyValue("--amber").trim()
    const ink = style.getPropertyValue("--ink").trim()
    const CELL = 12
    let cols = 0
    let rows = 0
    let level: Float32Array
    let weight: Float32Array
    let frame = 0
    let visible = false

    function resize() {
      const ratio = Math.min(window.devicePixelRatio || 1, 2)
      canvas.width = canvas.clientWidth * ratio
      canvas.height = canvas.clientHeight * ratio
      context.setTransform(ratio, 0, 0, ratio, 0, 0)
      cols = Math.ceil(canvas.clientWidth / CELL)
      rows = Math.ceil(canvas.clientHeight / CELL)
      level = new Float32Array(cols * rows)
      weight = new Float32Array(cols * rows)
      for (let r = 0; r < rows; r++) {
        for (let c = 0; c < cols; c++) {
          // Distance from the centre, stretched so the quiet zone is a wide ellipse
          const dx = (c / cols - 0.5) * 2
          const dy = (r / rows - 0.5) * 2.6
          weight[r * cols + c] = Math.min(1, Math.max(0, Math.hypot(dx, dy) - 0.55) * 1.4)
          level[r * cols + c] = Math.random() * weight[r * cols + c]
        }
      }
    }

    function draw() {
      context.clearRect(0, 0, canvas.clientWidth, canvas.clientHeight)
      for (let i = 0; i < level.length; i++) {
        const w = weight[i]
        if (w === 0) continue
        if (!reduced && Math.random() < 0.012 * w) level[i] = w
        level[i] *= reduced ? 1 : 0.975
        const a = level[i]
        if (a < 0.04) continue
        const x = (i % cols) * CELL
        const y = Math.floor(i / cols) * CELL
        context.globalAlpha = a * 0.9
        context.fillStyle = a > 0.55 ? amber : ink
        context.fillRect(x + 2, y + 2, CELL - 5, CELL - 5)
      }
      context.globalAlpha = 1
    }

    function loop() {
      if (visible) draw()
      frame = requestAnimationFrame(loop)
    }

    resize()
    draw()
    if (!reduced) frame = requestAnimationFrame(loop)
    const observer = new IntersectionObserver(([e]) => (visible = e.isIntersecting))
    observer.observe(canvas)
    window.addEventListener("resize", resize)
    return () => {
      cancelAnimationFrame(frame)
      observer.disconnect()
      window.removeEventListener("resize", resize)
    }
  }, [])

  return <canvas ref={ref} className={className} aria-hidden="true" />
}

export function Cta({ repoUrl }: { repoUrl: string }) {
  return (
    <section className="relative overflow-hidden border-t border-line">
      <DotMatrix className="absolute inset-0 h-full w-full opacity-70" />
      <motion.div
        initial={{ opacity: 0, y: 30 }}
        whileInView={{ opacity: 1, y: 0 }}
        viewport={{ once: true, margin: "-20% 0px" }}
        transition={{ duration: 0.9, ease: [0.16, 1, 0.3, 1] }}
        className="relative mx-auto flex max-w-4xl flex-col items-center px-6 py-40 text-center md:py-52"
      >
        <h2 className="text-[clamp(2.5rem,6vw,5rem)] leading-[1] font-semibold tracking-[-0.045em] text-balance">
          Learn the idea first.
          <span className="block text-faint">The codebase will follow.</span>
        </h2>
        <div className="mt-10 flex flex-wrap justify-center gap-3">
          <a href={repoUrl} className={cn(buttonVariants({ size: "lg" }), "h-12 gap-2 rounded-full px-6 text-[15px]")}>
            <GitHubMark className="size-4" />
            Read on GitHub
          </a>
          <a
            href="#models"
            className={cn(buttonVariants({ variant: "outline", size: "lg" }), "h-12 rounded-full bg-paper px-6 text-[15px]")}
          >
            Pick a model
          </a>
        </div>
      </motion.div>
    </section>
  )
}
