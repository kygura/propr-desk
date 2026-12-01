// Calm price motion (from tradespace): figures ease into their new value instead of jumping or flashing.
import { useEffect, useRef, useState } from 'react'

/** Default length of a price easing into its new value. */
export const EASE_MS = 600

/** Ease-out cubic: fast start, soft landing. t is clamped to [0, 1]. */
export function easeOutCubic(t: number): number {
  const x = Math.min(1, Math.max(0, t))
  return 1 - (1 - x) ** 3
}

/**
 * The value shown `elapsed` ms into a tween from `from` to `to` lasting `ms`. Lands exactly on `to` at or after the
 * end; a non-finite end point or a zero length snaps straight to `to`.
 */
export function tween(from: number, to: number, elapsed: number, ms: number): number {
  if (!Number.isFinite(from) || !Number.isFinite(to) || !(ms > 0) || elapsed >= ms) return to
  if (elapsed <= 0) return from
  return from + (to - from) * easeOutCubic(elapsed / ms)
}

/** True when a change is better shown as a snap than a tween: no previous value, or a jump of 50% or more (a new coin). */
export function shouldSnap(from: number, to: number): boolean {
  if (!Number.isFinite(from) || !Number.isFinite(to) || from === to) return true
  const base = Math.max(Math.abs(from), Math.abs(to))
  return base > 0 && Math.abs(to - from) / base >= 0.5
}

export function prefersReducedMotion(): boolean {
  try {
    return typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches
  } catch {
    return false
  }
}

/**
 * `value`, eased over `ms` with requestAnimationFrame each time it changes. Snaps under prefers-reduced-motion, on
 * the first render, and on a jump too large to read as a move (see shouldSnap).
 */
export function useEased(value: number, ms = EASE_MS): number {
  const [shown, setShown] = useState(value)
  const shownRef = useRef(value)

  useEffect(() => {
    const from = shownRef.current
    const snap = (v: number) => {
      shownRef.current = v
      setShown(v)
    }
    if (shouldSnap(from, value) || !(ms > 0) || typeof requestAnimationFrame !== 'function' || prefersReducedMotion()) {
      snap(value)
      return
    }
    let raf = 0
    let start: number | null = null
    const step = (now: number) => {
      start ??= now
      const elapsed = now - start
      snap(tween(from, value, elapsed, ms))
      if (elapsed < ms) raf = requestAnimationFrame(step)
    }
    raf = requestAnimationFrame(step)
    return () => cancelAnimationFrame(raf)
  }, [value, ms])

  return shown
}
