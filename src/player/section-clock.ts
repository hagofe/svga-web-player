/** Original-file frame coordinates, with a once-only intro and a repeating tail. */
export class SectionClock {
  constructor(
    readonly total: number,
    readonly cut: number,
    readonly fps: number
  ) {}
  frame(elapsedMs: number, start: number): number {
    const elapsed = Math.max(
      0,
      Math.floor((elapsedMs * this.fps) / 1000 + 1e-7)
    )
    const remaining = this.total - start
    return elapsed < remaining
      ? start + elapsed
      : this.cut + ((elapsed - remaining) % (this.total - this.cut))
  }
}
