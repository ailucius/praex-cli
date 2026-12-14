export type ScrollMetrics = {
  scrollTop: number
  scrollHeight: number
  viewportHeight: number
}

export type ScrollFollowState = {
  /** True while the scrollbox should auto-follow new streamed output at the bottom. */
  following: boolean
  /** True when new streamed output arrived while auto-follow was paused away from the bottom. */
  hasNewOutput: boolean
}

export type ScrollFollowEvent =
  | { type: "userScrollUp"; metrics?: ScrollMetrics }
  | { type: "userScrollDown"; metrics: ScrollMetrics }
  | { type: "viewportChange"; metrics: ScrollMetrics }
  | { type: "jumpToBottom" }
  | { type: "streamOutput" }
  | { type: "reset" }

export const INITIAL_SCROLL_FOLLOW_STATE: ScrollFollowState = {
  following: true,
  hasNewOutput: false,
}

export function maxScrollTop(metrics: ScrollMetrics): number {
  return Math.max(0, metrics.scrollHeight - metrics.viewportHeight)
}

export function distanceFromBottom(metrics: ScrollMetrics): number {
  return Math.max(0, maxScrollTop(metrics) - metrics.scrollTop)
}

export function isAtBottom(metrics: ScrollMetrics, threshold = 1): boolean {
  const max = maxScrollTop(metrics)
  if (max <= 0) return true
  return metrics.scrollTop >= max - threshold
}

export function reduceScrollFollow(state: ScrollFollowState, event: ScrollFollowEvent): ScrollFollowState {
  switch (event.type) {
    case "userScrollUp": {
      if (event.metrics && maxScrollTop(event.metrics) <= 0) return state
      if (!state.following) return state
      return { following: false, hasNewOutput: false }
    }
    case "userScrollDown": {
      if (state.following) return state
      if (isAtBottom(event.metrics)) {
        return { following: true, hasNewOutput: false }
      }
      return state
    }
    case "viewportChange": {
      if (state.following && !state.hasNewOutput) return state
      if (maxScrollTop(event.metrics) <= 0) {
        return { following: true, hasNewOutput: false }
      }
      return state
    }
    case "jumpToBottom":
    case "reset": {
      if (state.following && !state.hasNewOutput) return state
      return { following: true, hasNewOutput: false }
    }
    case "streamOutput": {
      if (state.following || state.hasNewOutput) return state
      return { following: false, hasNewOutput: true }
    }
  }
}

export function shouldShowNewOutputPill(state: ScrollFollowState, streaming: boolean): boolean {
  return !state.following && (state.hasNewOutput || streaming)
}

export function normalizeMouseScrollDirection(
  direction: "up" | "down" | "left" | "right" | undefined,
  shift: boolean,
): "up" | "down" | "left" | "right" | undefined {
  if (!direction) return undefined
  if (!shift) return direction
  if (direction === "up") return "left"
  if (direction === "down") return "right"
  return direction
}

export type StreamSegmentLike = {
  type: string
  text: string
  lang?: string
}

/**
 * Reuses object references for unchanged prefix segments across streamed deltas so
 * Solid's `<Index>` skips re-wrapping and re-rendering already completed blocks.
 */
export function reuseSegments<T extends StreamSegmentLike>(previous: readonly T[] | undefined, next: T[]): T[] {
  if (!previous || previous.length === 0) return next
  let same = previous.length === next.length
  const out = next.map((segment, index) => {
    const prev = previous[index]
    if (prev && prev.type === segment.type && prev.text === segment.text && prev.lang === segment.lang) {
      return prev
    }
    same = false
    return segment
  })
  return same ? (previous as T[]) : out
}
