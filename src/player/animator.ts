const WORKER =
  'onmessage = function () {setTimeout(function() {postMessage(null)}, 1000 / 60)}'

export class Animator {
  private isRunning = false
  private startTime = 0
  private pausedElapsed: number | null = null
  private currentFrication: number = 0.0
  private worker: Worker | null = null
  private rafId: number | null = null
  private runToken = 0
  public isOpenNoExecutionDelay = false
  public startValue: number = 0
  public endValue: number = 0
  public duration: number = 0
  public loopStart: number = 0
  public loop: number = 1
  public fillRule: number = 0
  public onStart: () => void = () => {}
  public onUpdate: (currentValue: number) => void = () => {}
  public onEnd: () => void = () => {}

  public currentTimeMillsecond: () => number = () => {
    if (typeof window === 'undefined' || window.performance === undefined) {
      return Date.now()
    }
    return performance.now()
  }

  public get running(): boolean {
    return this.isRunning
  }

  public get isPaused(): boolean {
    return !this.isRunning && this.pausedElapsed !== null
  }

  public start(): void {
    this.cancelScheduledFrame()
    this.terminateWorker()
    this.pausedElapsed = null
    this.isRunning = true
    this.startTime = this.currentTimeMillsecond()
    this.currentFrication = 0.0
    const token = ++this.runToken
    this.ensureWorker()
    this.onStart()
    this.doFrame(token)
  }

  public pause(): void {
    if (!this.isRunning) return
    this.pausedElapsed = Math.max(
      0,
      this.currentTimeMillsecond() - this.startTime
    )
    this.isRunning = false
    this.runToken++
    this.cancelScheduledFrame()
    this.terminateWorker()
  }

  public resume(): void {
    if (this.isRunning) return
    if (this.pausedElapsed === null) {
      this.start()
      return
    }
    const elapsed = this.pausedElapsed
    this.pausedElapsed = null
    this.isRunning = true
    this.startTime = this.currentTimeMillsecond() - elapsed
    const token = ++this.runToken
    this.ensureWorker()
    this.doFrame(token)
  }

  public stop(): void {
    this.isRunning = false
    this.pausedElapsed = null
    this.runToken++
    this.cancelScheduledFrame()
    this.terminateWorker()
  }

  public get animatedValue(): number {
    return Math.floor(
      (this.endValue - this.startValue) * this.currentFrication +
        this.startValue
    )
  }

  private ensureWorker(): void {
    if (!this.isOpenNoExecutionDelay || this.worker !== null) return
    const urlApi =
      typeof window !== 'undefined' && window.URL ? window.URL : URL
    const blobUrl = urlApi.createObjectURL(new Blob([WORKER]))
    try {
      this.worker = new Worker(blobUrl)
    } finally {
      urlApi.revokeObjectURL?.(blobUrl)
    }
  }

  private terminateWorker(): void {
    if (this.worker !== null) {
      this.worker.onmessage = null
      this.worker.terminate()
      this.worker = null
    }
  }

  private cancelScheduledFrame(): void {
    if (this.rafId !== null) {
      if (
        typeof window !== 'undefined' &&
        typeof window.cancelAnimationFrame === 'function'
      ) {
        window.cancelAnimationFrame(this.rafId)
      }
      this.rafId = null
    }
  }

  private doFrame(token: number): void {
    if (!this.isRunning || token !== this.runToken) return
    this.rafId = null
    this.doDeltaTime(
      Math.max(0, this.currentTimeMillsecond() - this.startTime),
      token
    )
    if (this.isRunning && token === this.runToken) {
      if (this.worker !== null) {
        this.worker.onmessage = () => this.doFrame(token)
        this.worker.postMessage(null)
      } else {
        const id = window.requestAnimationFrame(() => this.doFrame(token))
        this.rafId = typeof id === 'number' ? id : null
      }
    }
  }

  private doDeltaTime(deltaTime: number, token: number): void {
    if (
      deltaTime >=
      this.loopStart + (this.duration - this.loopStart) * this.loop
    ) {
      this.currentFrication = this.fillRule === 1 ? 0.0 : 1.0
      this.isRunning = false
      this.pausedElapsed = null
    } else {
      this.currentFrication =
        deltaTime <= this.duration
          ? deltaTime / this.duration
          : (((deltaTime - this.loopStart) % (this.duration - this.loopStart)) +
              this.loopStart) /
            this.duration
    }
    this.onUpdate(this.animatedValue)
    if (!this.isRunning && token === this.runToken) {
      this.cancelScheduledFrame()
      this.terminateWorker()
      this.onEnd()
    }
  }
}
