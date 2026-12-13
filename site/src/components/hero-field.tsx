"use client"

import { useEffect, useRef } from "react"

interface Particle {
  /** Horizontal position, 0 (left edge) to 1 (right edge). */
  x: number
  /** Lane, -1 to 1: where in the stream the line travels. */
  lane: number
  /** Lane it settles into after the neck, for the lines that survive. */
  target: number
  speed: number
  length: number
  keep: boolean
  shade: number
}

/** The few lanes the distilled lines leave on, like the handful of lines a model keeps. */
const OUT_LANES = [-0.75, -0.42, -0.12, 0.18, 0.5, 0.82]
const NECK = 0.5

function spawn(randomX: boolean): Particle {
  const keep = Math.random() < 0.11
  return {
    x: randomX ? Math.random() : -0.05 - Math.random() * 0.1,
    lane: Math.random() * 2 - 1,
    target: OUT_LANES[Math.floor(Math.random() * OUT_LANES.length)],
    speed: 0.0007 + Math.random() * 0.0011,
    length: 6 + Math.random() ** 2 * 46,
    keep,
    shade: Math.random(),
  }
}

/** Half-height of the stream at x: wide on the left, a narrow neck, a modest spread on the right. */
function envelope(x: number, height: number): number {
  const wide = height * 0.46
  const neck = height * 0.035
  const out = height * 0.2
  if (x < NECK) {
    const t = x / NECK
    return neck + (wide - neck) * (1 - t) ** 2.2
  }
  const t = (x - NECK) / (1 - NECK)
  return neck + (out - neck) * (1 - (1 - t) ** 2)
}

/**
 * The hero background: an endless codebase streaming in from the left,
 * squeezed through a neck, and leaving as a few amber lines. It is the
 * project's own drawing (assets/distilled.svg), set in motion.
 */
export function HeroField({ className }: { className?: string }) {
  const ref = useRef<HTMLCanvasElement>(null)

  useEffect(() => {
    const canvas = ref.current!
    const context = canvas.getContext("2d")!
    const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches
    let width = 0
    let height = 0
    let particles: Particle[] = []
    let frame = 0
    let visible = true

    const style = getComputedStyle(document.documentElement)
    const ink = style.getPropertyValue("--ink").trim()
    const amber = style.getPropertyValue("--amber").trim()

    function resize() {
      const ratio = Math.min(window.devicePixelRatio || 1, 2)
      width = canvas.clientWidth
      height = canvas.clientHeight
      canvas.width = width * ratio
      canvas.height = height * ratio
      context.setTransform(ratio, 0, 0, ratio, 0, 0)
      const count = Math.round(Math.min(900, (width * height) / 1400))
      particles = Array.from({ length: count }, () => spawn(true))
    }

    // Lines are grouped by colour and alpha step, so a frame is a few strokes, not hundreds
    const BUCKETS = 8
    const inkPaths: Path2D[] = []
    const amberPaths: Path2D[] = []

    function draw(step: number) {
      context.clearRect(0, 0, width, height)
      const centre = height * 0.5
      for (let b = 0; b < BUCKETS; b++) {
        inkPaths[b] = new Path2D()
        amberPaths[b] = new Path2D()
      }
      for (const p of particles) {
        p.x += p.speed * step * (p.x > NECK ? 0.8 : 1)
        if (p.x > 1.08) Object.assign(p, spawn(false))

        const after = p.x > NECK
        // Past the neck, the survivors drift into their lanes; the rest evaporate
        if (after && p.keep) p.lane += (p.target - p.lane) * 0.035 * step
        const fade = after && !p.keep ? Math.max(0, 1 - (p.x - NECK) / 0.06) : 1
        if (fade <= 0) continue

        const lit = after && p.keep
        const y = centre + p.lane * envelope(p.x, height)
        const x = p.x * width
        const edge = Math.min(1, p.x / 0.12, (1.05 - p.x) / 0.12)
        const length = lit ? p.length * 1.8 + 18 : p.length
        const alpha = Math.max(0, edge) * fade * (lit ? 0.95 : 0.14 + p.shade * 0.3)
        if (alpha <= 0.01) continue

        const bucket = Math.min(BUCKETS - 1, Math.floor(alpha * BUCKETS))
        const path = (lit ? amberPaths : inkPaths)[bucket]
        path.moveTo(x, y)
        path.lineTo(x + length, y)
      }
      for (let b = 0; b < BUCKETS; b++) {
        context.globalAlpha = (b + 0.5) / BUCKETS
        context.strokeStyle = ink
        context.lineWidth = 1.6
        context.stroke(inkPaths[b])
        context.strokeStyle = amber
        context.lineWidth = 2.2
        context.stroke(amberPaths[b])
      }
      context.globalAlpha = 1
    }

    let last = performance.now()
    function loop(now: number) {
      const step = Math.min(3, (now - last) / 16.7)
      last = now
      if (visible) draw(step)
      frame = requestAnimationFrame(loop)
    }

    resize()
    if (reduced) {
      // One still frame, advanced so the right side already holds its amber lines
      for (let i = 0; i < 600; i++) draw(1)
    } else {
      frame = requestAnimationFrame(loop)
    }

    const observer = new IntersectionObserver(([entry]) => (visible = entry.isIntersecting))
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
