"use client"

import { useEffect, useRef } from "react"
import { useScroll } from "motion/react"

interface Dot {
  sx: number
  sy: number
  tx: number
  ty: number
  delay: number
  amber: boolean
}

/**
 * A heading drawn in dots. The dots start scattered and gather into the
 * letters as the section scrolls to the middle of the screen: a cloud of
 * detail condensing into one readable line.
 */
export function ParticleHeading({ lines }: { lines: string[] }) {
  const wrap = useRef<HTMLDivElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const { scrollYProgress } = useScroll({ target: wrap, offset: ["start end", "center 0.55"] })

  useEffect(() => {
    const canvas = canvasRef.current!
    const context = canvas.getContext("2d")!
    const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches
    const style = getComputedStyle(document.documentElement)
    const ink = style.getPropertyValue("--ink").trim()
    const amber = style.getPropertyValue("--amber").trim()
    const family = style.getPropertyValue("--font-geist").trim() || "sans-serif"
    let dots: Dot[] = []
    let width = 0
    let height = 0
    let gap = 4

    function build() {
      const ratio = Math.min(window.devicePixelRatio || 1, 2)
      width = canvas.clientWidth
      height = canvas.clientHeight
      // A hidden or collapsed canvas has nothing to sample yet
      if (!width || !height) {
        dots = []
        return
      }
      canvas.width = width * ratio
      canvas.height = height * ratio
      context.setTransform(ratio, 0, 0, ratio, 0, 0)

      // Draw the text off screen, then keep one dot per grid cell it covers
      const size = Math.min(112, width / (Math.max(...lines.map((l) => l.length)) * 0.52))
      gap = size > 70 ? 4 : 3
      const off = document.createElement("canvas")
      off.width = width
      off.height = height
      const o = off.getContext("2d")!
      o.fillStyle = "#000"
      o.textAlign = "center"
      o.textBaseline = "middle"
      o.font = `600 ${size}px ${family}`
      const lineHeight = size * 1.02
      lines.forEach((line, i) => {
        o.fillText(line, width / 2, height / 2 + (i - (lines.length - 1) / 2) * lineHeight)
      })
      const data = o.getImageData(0, 0, width, height).data
      dots = []
      for (let y = 0; y < height; y += gap) {
        for (let x = 0; x < width; x += gap) {
          if (data[(y * width + x) * 4 + 3] > 140) {
            const angle = Math.random() * Math.PI * 2
            const radius = 120 + Math.random() * Math.max(width, height) * 0.6
            dots.push({
              sx: width / 2 + Math.cos(angle) * radius,
              sy: height / 2 + Math.sin(angle) * radius * 0.55,
              tx: x,
              ty: y,
              delay: Math.random() * 0.35,
              amber: Math.random() < 0.06,
            })
          }
        }
      }
    }

    function draw(progress: number) {
      context.clearRect(0, 0, width, height)
      for (const d of dots) {
        const local = Math.min(1, Math.max(0, (progress - d.delay) / 0.65))
        const t = 1 - (1 - local) ** 3
        const x = d.sx + (d.tx - d.sx) * t
        const y = d.sy + (d.ty - d.sy) * t
        context.globalAlpha = 0.25 + 0.75 * t
        context.fillStyle = d.amber ? amber : ink
        const r = (gap / 2) * (0.55 + 0.25 * t)
        context.beginPath()
        context.arc(x, y, r, 0, Math.PI * 2)
        context.fill()
      }
      context.globalAlpha = 1
    }

    let current = reduced ? 1 : scrollYProgress.get()
    let frame = 0
    const render = () => {
      frame = 0
      draw(current)
    }
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(render)
    }

    document.fonts.ready.then(() => {
      build()
      schedule()
    })
    const stop = scrollYProgress.on("change", (v) => {
      if (reduced) return
      current = v
      schedule()
    })
    const onResize = () => {
      build()
      schedule()
    }
    window.addEventListener("resize", onResize)
    return () => {
      stop()
      cancelAnimationFrame(frame)
      window.removeEventListener("resize", onResize)
    }
  }, [lines, scrollYProgress])

  return (
    <div ref={wrap} className="relative mx-auto max-w-6xl px-6">
      <h2 className="sr-only">{lines.join(" ")}</h2>
      <canvas ref={canvasRef} className="h-[300px] w-full md:h-[380px]" aria-hidden="true" />
    </div>
  )
}
