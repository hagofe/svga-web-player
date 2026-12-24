import { SVGAConfig } from '../config'
import { SectionClock } from './section-clock'
import { loadIntro, loadBitmaps, disposeIntro } from './section-assets'
import { logger } from '@/logger'
import {
  PLAYER_FILL_MODE,
  PLAYER_PLAY_MODE,
  PlayerConfigOptions,
  Video,
  BitmapsCache,
  PlayerConfig,
  IRenderer,
  Elements
} from '../types'
import { Animator } from './animator'
import { CanvasRenderer } from './renderers/canvas'

type EventCallback = undefined | (() => void)

function isCanvasContainer(
  options: HTMLCanvasElement | PlayerConfigOptions
): options is HTMLCanvasElement {
  return (
    typeof HTMLCanvasElement !== 'undefined' &&
    options instanceof HTMLCanvasElement
  )
}

/**
 * Surfaces a renderer or business-callback error like an uncaught exception,
 * without letting it reach the Player's own intro-failure handling.
 */
function reportError(error: unknown): void {
  const root =
    typeof globalThis !== 'undefined'
      ? globalThis
      : typeof window !== 'undefined'
        ? window
        : undefined
  const report = (
    root as { reportError?: (error: unknown) => void } | undefined
  )?.reportError
  if (typeof report === 'function') report.call(root, error)
  else
    setTimeout(() => {
      throw error
    })
}

/**
 * SVGA 播放器
 */
export class Player {
  /**
   * 动画当前帧数
   */
  public currentFrame: number = 0
  /**
   * 动画总帧数
   */
  public totalFrames: number = 0
  /**
   * SVGA 数据源
   */
  public videoEntity: Video | undefined = undefined

  /**
   * 当前配置项
   */
  public readonly config: PlayerConfig

  private readonly animator: Animator
  // private readonly ofsCanvas: HTMLCanvasElement | OffscreenCanvas // Handled by renderer
  private renderer: IRenderer | null = null

  private introCompleted = false
  private intro: Video | null = null
  /** Bitmaps decoded from the intro's own images; owned together with `intro`. */
  private introBitmaps: BitmapsCache = {}
  private introRenderer: IRenderer | null = null
  private combinedVideo: Video | null = null
  private elements?: Elements
  /** Advanced only by mount() and destroy(): stop() must not cancel a pending mount. */
  private mountToken = 0
  private mountPending: Promise<void> | null = null
  /** Advanced by mount(), stop() and destroy(): invalidates intro work and section ticks. */
  private generation = 0
  private introPending: Promise<void> | null = null
  private sectionRequested = false
  private sectionStarted = false
  private sectionRemainder = 0
  private playRequest = 0
  private sectionStart = 0
  private sectionEpoch = 0
  private sectionTimer: number | null = null
  private visibilityListening = false
  private resizeListening = false
  private onVisibility = () => {
    if (this.resizeListening && !this.isDocumentHidden()) {
      this.reobserveIntersection()
      return
    }
    this.syncSectionVisibility()
  }
  private onViewportResize = () => {
    if (!this.resizeListening) return
    this.reobserveIntersection()
  }
  private isCanvasVisible = true
  private intersectionObserver: IntersectionObserver | null = null
  private bitmapsCache: BitmapsCache = {}
  private readonly cacheFrames: {
    [key: string]: HTMLImageElement | ImageBitmap
  } = {}

  constructor(options: HTMLCanvasElement | PlayerConfigOptions) {
    this.animator = new Animator()
    this.animator.onEnd = () => {
      if (this.onEnd !== undefined) this.onEnd()
    }
    const container = isCanvasContainer(options) ? options : options.container
    this.config = {
      container: container ?? document.createElement('canvas'),
      loop: 0,
      fillMode: PLAYER_FILL_MODE.FORWARDS,
      playMode: PLAYER_PLAY_MODE.FORWARDS,
      startFrame: 0,
      endFrame: 0,
      loopStartFrame: 0,
      isCacheFrames: false,
      isUseIntersectionObserver: false,
      isAutoVisibilityControl: true,
      isOpenNoExecutionDelay: false,
      sectionMode: 'auto'
    }
    if (!isCanvasContainer(options) && options !== undefined) {
      this.setConfig(options)
    }
  }

  /**
   * 设置配置项
   * @param options 可配置项
   */
  public setConfig(options: PlayerConfigOptions): void {
    if (options.startFrame !== undefined && options.endFrame !== undefined) {
      if (options.startFrame > options.endFrame) {
        throw new Error('StartFrame should <= EndFrame')
      }
    }
    const prevAutomatic = this.isAutomaticSection()
    const prevSectionMode = this.config.sectionMode
    const prevPlayMode = this.config.playMode
    const prevStartFrame = this.config.startFrame
    const prevEndFrame = this.config.endFrame
    const prevLoopStartFrame = this.config.loopStartFrame
    this.config.container = options.container ?? this.config.container
    this.config.loop = options.loop ?? 0
    this.config.fillMode =
      (options.fillMode as PLAYER_FILL_MODE | undefined) ??
      PLAYER_FILL_MODE.FORWARDS
    this.config.playMode =
      (options.playMode as PLAYER_PLAY_MODE | undefined) ??
      PLAYER_PLAY_MODE.FORWARDS
    this.config.startFrame = options.startFrame ?? 0
    this.config.endFrame = options.endFrame ?? 0
    this.config.loopStartFrame = options.loopStartFrame ?? 0
    this.config.isCacheFrames = options.isCacheFrames ?? false
    this.config.isUseIntersectionObserver =
      options.isUseIntersectionObserver ?? false
    this.config.isAutoVisibilityControl =
      options.isAutoVisibilityControl ?? true
    this.config.isOpenNoExecutionDelay = options.isOpenNoExecutionDelay ?? false
    this.config.sectionMode = options.sectionMode ?? 'auto'
    this.config.renderers = options.renderers
    this.animator.isOpenNoExecutionDelay =
      options.isOpenNoExecutionDelay ?? false
    if (
      this.animator.isPaused &&
      (prevPlayMode !== this.config.playMode ||
        prevStartFrame !== this.config.startFrame ||
        prevEndFrame !== this.config.endFrame ||
        prevLoopStartFrame !== this.config.loopStartFrame)
    ) {
      this.animator.stop()
    }
    // 监听容器是否处于浏览器视窗内
    this.setIntersectionObserver()
    const automatic = this.isAutomaticSection()
    if (!automatic) {
      if (prevAutomatic) {
        this.playRequest++
        this.sectionRequested = false
        this.haltSection()
      }
      this.syncVisibilityListener()
      return
    }
    if (!prevAutomatic) {
      this.sectionRequested = false
      this.syncVisibilityListener()
      return
    }
    if (prevSectionMode !== this.config.sectionMode) {
      this.playRequest++
      this.haltSection()
      if (this.config.sectionMode === 'loop-only') {
        this.generation++
        this.introPending = null
        if (!this.combinedVideo) this.releaseIntro()
      }
    }
    this.syncVisibilityListener()
    this.syncSectionVisibility()
  }

  private hasIntersectionObserver(): boolean {
    return (
      typeof window !== 'undefined' &&
      typeof window.IntersectionObserver === 'function'
    )
  }

  private isDocumentHidden(): boolean {
    if (typeof document === 'undefined') return false
    return Boolean(document.hidden || document.visibilityState === 'hidden')
  }

  private isAutoVisibilityEnabled(): boolean {
    return this.isAutomaticSection() && this.config.isAutoVisibilityControl
  }

  private isIntersectionObserverEnabled(): boolean {
    return (
      this.config.isUseIntersectionObserver || this.isAutoVisibilityEnabled()
    )
  }

  private isSectionBlockedByVisibility(): boolean {
    if (this.isIntersectionObserverEnabled() && !this.isCanvasVisible) {
      return true
    }
    if (this.isAutoVisibilityEnabled() && this.isDocumentHidden()) {
      return true
    }
    return false
  }

  private attachResizeListener(): void {
    if (this.resizeListening || typeof window === 'undefined') return
    window.addEventListener?.('resize', this.onViewportResize)
    this.resizeListening = true
  }

  private detachResizeListener(): void {
    if (!this.resizeListening) return
    if (typeof window !== 'undefined') {
      window.removeEventListener?.('resize', this.onViewportResize)
    }
    this.resizeListening = false
  }

  private reobserveIntersection(): void {
    if (!this.isIntersectionObserverEnabled()) {
      this.disconnectIntersectionObserver()
      return
    }
    this.setIntersectionObserver(true)
  }

  private setIntersectionObserver(preserveHidden = false): void {
    this.disconnectIntersectionObserver()

    if (
      this.hasIntersectionObserver() &&
      this.isIntersectionObserverEnabled()
    ) {
      if (preserveHidden || this.isAutoVisibilityEnabled()) {
        this.isCanvasVisible = false
      }
      if (
        typeof window !== 'undefined' &&
        ((typeof window.innerWidth === 'number' && window.innerWidth <= 0) ||
          (typeof window.innerHeight === 'number' && window.innerHeight <= 0))
      ) {
        this.attachResizeListener()
      }
      const observer = new IntersectionObserver(
        (entries) => {
          if (this.intersectionObserver !== observer) return
          const entry = entries[entries.length - 1]
          const rootBounds = entry?.rootBounds
          const isZeroViewport = Boolean(
            rootBounds && (rootBounds.width <= 0 || rootBounds.height <= 0)
          )
          if (isZeroViewport) {
            this.isCanvasVisible = false
            this.attachResizeListener()
          } else {
            this.detachResizeListener()
            this.isCanvasVisible = Boolean(
              entry &&
              (entry.isIntersecting === true || entry.intersectionRatio > 0)
            )
          }
          logger.debug('isCanvasVisible', this.isCanvasVisible)
          this.syncSectionVisibility()
        },
        {
          rootMargin: '0px',
          threshold: [0, 0.5, 1]
        }
      )
      this.intersectionObserver = observer
      observer.observe(this.config.container)
    } else {
      this.config.isUseIntersectionObserver = false
    }
  }

  private syncVisibilityListener(): void {
    if (typeof document === 'undefined') return
    const needed = this.isAutoVisibilityEnabled() && this.sectionRequested
    if (needed === this.visibilityListening) return
    if (needed) {
      document.addEventListener?.('visibilitychange', this.onVisibility)
    } else {
      document.removeEventListener?.('visibilitychange', this.onVisibility)
    }
    this.visibilityListening = needed
  }

  private disconnectIntersectionObserver(): void {
    this.detachResizeListener()
    if (this.intersectionObserver !== null) {
      this.intersectionObserver.disconnect()
      this.intersectionObserver = null
    }
    this.isCanvasVisible = true
  }

  /**
   * 装载 SVGA 数据元
   * @param videoEntity SVGA 数据源
   * @returns Promise<void>
   */
  public mount(videoEntity: Video, elements?: Elements): Promise<void> {
    const pending = this.bind(videoEntity, elements)
    this.mountPending = pending
    const settle = (): void => {
      if (this.mountPending === pending) this.mountPending = null
    }
    pending.then(settle, settle)
    return pending
  }

  private async bind(videoEntity: Video, elements?: Elements): Promise<void> {
    const previous = this.videoEntity
    const same =
      previous === videoEntity ||
      (!!previous?.sourceUrl &&
        previous.sourceUrl === videoEntity.sourceUrl &&
        previous.size.width === videoEntity.size.width &&
        previous.size.height === videoEntity.size.height)
    this.haltSection()
    this.animator.stop()
    const token = ++this.mountToken
    this.generation++
    this.renderer?.destroy()
    this.renderer = null
    // Same content keeps an unfinished intro; its renderer is rebuilt for the new loop resources.
    this.releaseIntro(same && !this.introCompleted)
    this.introPending = null
    this.sectionRemainder = 0
    this.clearFrameCache()
    if (!same) {
      this.introCompleted = false
      this.currentFrame = 0
      this.sectionStarted = false
    }
    this.sectionRequested = false
    this.totalFrames = videoEntity.frames - 1
    this.videoEntity = videoEntity
    this.elements = elements
    this.clearContainer()
    this.setSize()
    if (
      this.isAutoVisibilityEnabled() ||
      !this.isIntersectionObserverEnabled() ||
      this.intersectionObserver === null
    ) {
      this.setIntersectionObserver()
    }
    this.syncVisibilityListener()
    const bitmaps = await loadBitmaps(videoEntity.images)
    if (token !== this.mountToken) return
    this.bitmapsCache = bitmaps
    let lastError: unknown
    for (const renderer of this.config.renderers ?? [new CanvasRenderer()]) {
      try {
        await renderer.init(this.rendererOptions(videoEntity, bitmaps))
        if (token !== this.mountToken) {
          renderer.destroy()
          return
        }
        this.renderer = renderer
        this.config.container.dataset['renderer'] = renderer.name
        return
      } catch (error) {
        renderer.destroy()
        lastError = error
      }
    }
    throw lastError ?? new Error('[SVGA] No supported renderer found')
  }

  /**
   * 开始播放事件回调
   */
  public onStart: EventCallback
  /**
   * 重新播放事件回调
   */
  public onResume: EventCallback
  /**
   * 暂停播放事件回调
   */
  public onPause: EventCallback
  /**
   * 停止播放事件回调
   */
  public onStop: EventCallback
  /**
   * 播放中事件回调
   */
  public onProcess: EventCallback
  /**
   * 播放结束事件回调
   */
  public onEnd: EventCallback

  private clearContainer(): void {
    const width = this.config.container.width
    this.config.container.width = width
  }

  /**
   * 开始播放
   */
  public start(): void {
    if (this.videoEntity === undefined) throw new Error('videoEntity undefined')
    logger.debug('start: animation')
    this.clearContainer()
    this.beginPlayback(false)
    if (this.onStart !== undefined) this.onStart()
  }

  /**
   * 重新播放
   */
  public resume(): void {
    logger.debug('resume: animation')
    this.beginPlayback(true)
    if (this.onResume !== undefined) this.onResume()
  }

  /**
   * 暂停播放
   */
  public pause(): void {
    this.playRequest++
    logger.debug('pause: animation')
    this.sectionRequested = false
    this.haltSection()
    this.syncVisibilityListener()
    this.animator.pause()
    if (this.onPause !== undefined) this.onPause()
  }

  /**
   * 停止播放
   */
  public stop(): void {
    this.playRequest++
    logger.debug('stop: animation')
    this.sectionRequested = false
    this.haltSection()
    this.syncVisibilityListener()
    this.generation++
    this.introPending = null
    this.sectionStarted = false
    this.sectionRemainder = 0
    if (!this.combinedVideo) this.releaseIntro()
    this.animator.stop()
    this.currentFrame = 0
    this.clearContainer()
    if (this.onStop !== undefined) this.onStop()
  }

  /**
   * 重置进场动画完成状态，使复用 Player 在下次播放同一资源时重播进场
   */
  public resetIntro(): void {
    this.introCompleted = false
    this.sectionStarted = false
    this.sectionRemainder = 0
  }

  /**
   * 清理容器画布
   */
  public clear(): void {
    this.clearContainer()
  }

  /**
   * 销毁实例
   */
  public destroy(): void {
    this.playRequest++
    this.mountToken++
    this.mountPending = null
    this.generation++
    this.sectionRequested = false
    this.haltSection()
    this.syncVisibilityListener()
    this.disconnectIntersectionObserver()
    this.animator.stop()
    if (this.renderer) {
      this.renderer.destroy()
      this.renderer = null
    }
    this.releaseIntro()
    this.clearFrameCache()
    this.bitmapsCache = {}
    this.clearContainer()
    ;(this.animator as any) = null
    ;(this.videoEntity as any) = null
  }

  private isAutomaticSection(): boolean {
    const c = this.config
    return (
      !!this.videoEntity?.sections &&
      c.playMode === PLAYER_PLAY_MODE.FORWARDS &&
      c.startFrame === 0 &&
      c.endFrame === 0 &&
      c.loopStartFrame === 0 &&
      (c.loop === true || (typeof c.loop === 'number' && c.loop <= 0))
    )
  }

  /** Explicit playback visits frames from startFrame onwards in either direction. */
  private explicitRangeNeedsIntro(): boolean {
    const video = this.videoEntity
    if (!video?.sections) return false
    const start = this.config.startFrame > 0 ? this.config.startFrame : 0
    return start < (video.loopStartFrame ?? 0)
  }

  private rendererOptions(videoEntity: Video, bitmapsCache: BitmapsCache) {
    return {
      canvas: this.config.container,
      videoEntity,
      bitmapsCache,
      dynamicElements:
        this.elements?.dynamicElements ?? this.videoEntity!.dynamicElements,
      replaceElements:
        this.elements?.replaceElements ?? this.videoEntity!.replaceElements
    }
  }

  private async prepareIntro(): Promise<void> {
    if (this.intro && (this.introRenderer || this.combinedVideo)) return
    if (this.introPending) return this.introPending
    const pending = this.buildIntro(this.generation)
    this.introPending = pending
    try {
      await pending
    } finally {
      if (this.introPending === pending) this.introPending = null
    }
  }

  /** Loads the intro, or reuses one kept by a same-content mount, and renders it for the current loop. */
  private async buildIntro(generation: number): Promise<void> {
    const stale = () => generation !== this.generation
    // start() may run before mount() settles; the intro needs the loop renderer and bitmaps.
    if (this.mountPending) await this.mountPending.catch(() => {})
    if (stale()) return
    const video = this.videoEntity!
    const main = this.renderer
    if (!main) throw new Error('[SVGA] Player has no renderer for the intro')
    // This call owns the intro until it publishes it, so stop() cannot dispose it mid-build.
    let intro = this.intro
    let own = this.introBitmaps
    this.intro = null
    this.introBitmaps = {}
    if (!intro) {
      const loaded = await loadIntro(video, stale)
      if (!loaded) return
      if (stale()) return disposeIntro(loaded)
      try {
        own = await loadBitmaps(loaded.images)
      } catch (error) {
        disposeIntro(loaded)
        throw error
      }
      if (stale()) return disposeIntro(loaded)
      intro = loaded
    }
    const allBitmaps = { ...this.bitmapsCache, ...own }
    const renderer = main.fork?.()
    if (!renderer) {
      // Custom renderers without fork retain the combined resources until unmount.
      const combined = {
        ...video,
        sprites: [...intro.sprites, ...video.sprites]
      }
      try {
        await main.init(this.rendererOptions(combined, allBitmaps))
      } catch (error) {
        disposeIntro(intro)
        throw error
      }
      if (this.renderer !== main) {
        // A newer mount or destroy released this renderer while init was pending.
        main.destroy()
        disposeIntro(intro)
        return
      }
      // The live renderer now draws the intro, so it stays owned even if stop() ran meanwhile.
      this.intro = intro
      this.introBitmaps = own
      this.combinedVideo = combined
      return
    }
    const bitmaps: BitmapsCache = {}
    for (const sprite of intro.sprites) {
      const key = sprite.imageKey.replace(/\.matte$/, '')
      if (allBitmaps[key]) bitmaps[key] = allBitmaps[key]
    }
    let ready = false
    try {
      await renderer.init(this.rendererOptions(intro, bitmaps))
      ready = !stale()
    } finally {
      if (!ready) {
        renderer.destroy()
        disposeIntro(intro)
      }
    }
    if (!ready) return
    this.intro = intro
    this.introBitmaps = own
    this.introRenderer = renderer
  }

  /** `keepEntity` keeps the parsed intro and its bitmaps for a same-content mount. */
  private releaseIntro(keepEntity = false): void {
    this.introRenderer?.destroy()
    this.introRenderer = null
    this.combinedVideo = null
    if (!keepEntity) {
      if (this.intro) disposeIntro(this.intro)
      this.intro = null
      this.introBitmaps = {}
    }
    const cut = this.videoEntity?.loopStartFrame ?? 0
    for (const key of Object.keys(this.cacheFrames)) {
      if (+key < cut) {
        const image = this.cacheFrames[+key]
        if (image && 'close' in image) image.close()
        delete this.cacheFrames[+key]
      }
    }
  }

  private clearFrameCache(): void {
    for (const key of Object.keys(this.cacheFrames)) {
      const image = this.cacheFrames[+key]
      if (image && 'close' in image) image.close()
      delete this.cacheFrames[+key]
    }
  }

  private beginPlayback(fromResume = false): void {
    if (this.isAutomaticSection()) {
      this.playRequest++
      this.animator.stop()
      this.haltSection()
      this.sectionRequested = true
      this.syncVisibilityListener()
      this.syncSectionVisibility()
      return
    }
    if (fromResume && this.animator.running) {
      return
    }
    this.playRequest++
    if (!fromResume) {
      this.animator.stop()
    }
    this.haltSection()
    if (!this.explicitRangeNeedsIntro()) {
      this.startAnimation(fromResume)
      return
    }
    // An explicit range that reaches the intro restores the full timeline first.
    const generation = this.generation,
      request = this.playRequest
    this.sectionRequested = true
    const start = (): void => {
      if (
        generation === this.generation &&
        request === this.playRequest &&
        this.sectionRequested
      )
        this.startAnimation(fromResume)
    }
    void this.prepareIntro()
      .then(start, (error) => {
        // Keep the requested range and its callbacks; frames before the cut stay empty.
        logger.warn('Cannot prepare intro; playing without it', error)
        start()
      })
      .catch(reportError)
  }

  private syncSectionVisibility(): void {
    if (!this.isAutomaticSection() || !this.sectionRequested) return
    if (this.isSectionBlockedByVisibility()) {
      this.playRequest++
      this.haltSection()
      return
    }
    if (this.sectionTimer !== null) return
    const generation = this.generation,
      request = this.playRequest
    const mode = this.config.sectionMode
    const needsIntro =
      mode === 'full'
        ? true
        : mode === 'loop-only'
          ? false
          : !this.introCompleted && SVGAConfig.enableIntroAnimation
    const ready = needsIntro
      ? this.prepareIntro()
      : this.mountPending
        ? this.mountPending.catch(() => {})
        : Promise.resolve()
    // Only a failed intro falls back to the loop; drawing errors are reported, not retried.
    void ready
      .then(
        () => this.runSection(generation, request, needsIntro),
        (error) => {
          if (generation !== this.generation || !this.renderer) return
          logger.warn('Cannot load intro; playing loop', error)
          if (mode === 'auto') this.introCompleted = true
          this.runSection(generation, request, false)
        }
      )
      .catch(reportError)
  }

  private runSection(
    generation: number,
    request: number,
    needsIntro: boolean
  ): void {
    if (
      generation !== this.generation ||
      request !== this.playRequest ||
      !this.sectionRequested ||
      this.isSectionBlockedByVisibility() ||
      this.sectionTimer !== null ||
      !this.renderer ||
      !this.videoEntity
    )
      return
    const video = this.videoEntity
    const cut = video.loopStartFrame ?? 0
    const mode = this.config.sectionMode
    const fullLoop = mode === 'full' && needsIntro
    if (!needsIntro) {
      if (mode === 'auto') this.introCompleted = true
      if (!this.combinedVideo) this.releaseIntro()
    }
    const skipIntro = !fullLoop && (this.introCompleted || !needsIntro)
    this.sectionStart = this.sectionStarted
      ? this.currentFrame
      : skipIntro
        ? cut
        : 0
    if (skipIntro && this.sectionStart < cut) {
      this.sectionStart = cut
      this.sectionRemainder = 0
    }
    this.sectionStarted = true
    this.sectionEpoch = performance.now() - this.sectionRemainder
    const clock = new SectionClock(video.frames, fullLoop ? 0 : cut, video.fps)
    const active = () =>
      this.sectionRequested &&
      generation === this.generation &&
      request === this.playRequest
    let first = true
    let introDone = !needsIntro
    const tick = () => {
      // The scheduled frame has fired; a tick that stops must not leave a stale timer.
      this.sectionTimer = null
      if (!active()) return
      const frame = clock.frame(
        performance.now() - this.sectionEpoch,
        this.sectionStart
      )
      const changed = this.currentFrame !== frame
      this.currentFrame = frame
      if (!fullLoop && !introDone && frame >= cut) {
        introDone = true
        this.introCompleted = true
        if (!this.combinedVideo) this.releaseIntro()
      }
      if (first || changed) {
        first = false
        try {
          this.drawFrame(frame)
          this.onProcess?.()
        } catch (error) {
          // Like the legacy animator, a throwing frame stops scheduling; start(),
          // resume() or a visibility change continues from the current frame.
          reportError(error)
          return
        }
      }
      if (active()) this.sectionTimer = window.requestAnimationFrame(tick)
    }
    tick()
  }

  private haltSection(): void {
    if (this.sectionTimer !== null) {
      if (this.sectionStarted && this.videoEntity)
        this.sectionRemainder =
          Math.max(0, performance.now() - this.sectionEpoch) %
          (1000 / this.videoEntity.fps)
      window.cancelAnimationFrame(this.sectionTimer)
    }
    this.sectionTimer = null
  }

  private startAnimation(resume = false): void {
    if (this.videoEntity === undefined) throw new Error('videoEntity undefined')

    const { config, totalFrames, videoEntity } = this
    const { playMode, startFrame, endFrame, loopStartFrame, fillMode, loop } =
      config

    const canResume = resume && this.animator.isPaused

    // 如果开始动画的当前帧是最后一帧，重置为第 0 帧
    if (!canResume && this.currentFrame === totalFrames) {
      this.currentFrame = startFrame > 0 ? startFrame : 0
    }

    if (playMode === PLAYER_PLAY_MODE.FORWARDS) {
      this.animator.startValue = startFrame > 0 ? startFrame : 0
      this.animator.endValue = endFrame > 0 ? endFrame : totalFrames
    } else {
      // 倒播
      this.animator.startValue = endFrame > 0 ? endFrame : totalFrames
      this.animator.endValue = startFrame > 0 ? startFrame : 0
    }

    logger.debug('startAnimation: config', {
      playMode,
      startFrame: this.animator.startValue,
      endFrame: this.animator.endValue,
      loop,
      fps: videoEntity.fps
    })

    let frames = videoEntity.frames

    if (endFrame > 0 && endFrame > startFrame) {
      frames = endFrame - startFrame
    } else if (endFrame <= 0 && startFrame > 0) {
      frames = videoEntity.frames - startFrame
    }

    this.animator.duration = frames * (1.0 / videoEntity.fps) * 1000
    this.animator.loopStart =
      loopStartFrame > startFrame
        ? (loopStartFrame - startFrame) * (1.0 / videoEntity.fps) * 1000
        : 0
    this.animator.loop =
      loop === true || (typeof loop === 'number' && loop <= 0)
        ? Infinity
        : loop === false
          ? 1
          : (loop as number)
    this.animator.fillRule = fillMode === 'backwards' ? 1 : 0

    this.animator.onUpdate = (value: number) => {
      if (this.currentFrame === value) return
      this.currentFrame = value
      this.drawFrame(this.currentFrame)
      if (this.onProcess !== undefined) this.onProcess()
    }

    if (canResume) {
      this.animator.resume()
    } else {
      this.animator.start()
    }
  }

  private setSize(): void {
    if (this.videoEntity === undefined) throw new Error('videoEntity undefined')
    const size = this.videoEntity.size
    this.config.container.width = size.width
    this.config.container.height = size.height
  }

  /// ----------- 描绘一帧 -----------
  private drawFrame(frame: number): void {
    if (this.videoEntity === undefined)
      throw new Error('Player VideoEntity undefined')
    if (this.isIntersectionObserverEnabled() && !this.isCanvasVisible) return

    // Note: Calling clearContainer() here effectively clears the main canvas.
    // If renderer handles it (like CanvasRenderer does via blit), we might redundant clear.
    // But it's safer to keep for now unless it causes flicker.
    // Actually, CanvasRenderer blits the whole canvas, so it overwrites.
    // Providing 'container' to renderer means it outputs to it.

    // Check Cache
    if (this.config.isCacheFrames && this.cacheFrames[frame] !== undefined) {
      this.clearContainer() // Clear before drawing cache
      const context = this.config.container.getContext('2d')
      if (context) {
        const ofsFrame = this.cacheFrames[frame]
        context.drawImage(ofsFrame, 0, 0, ofsFrame.width, ofsFrame.height)
      }
      return
    }

    if (this.renderer) {
      const active =
        frame < (this.videoEntity.loopStartFrame ?? 0) && this.introRenderer
          ? this.introRenderer
          : this.renderer
      active.drawFrame(frame)
    }

    if (this.config.isCacheFrames) {
      // Cache logic
      // We assume renderer has drawn to config.container
      if (this.config.container.toDataURL) {
        // HTMLCanvasElement
        const img = new Image()
        img.src = this.config.container.toDataURL()
        this.cacheFrames[frame] = img
      }
    }
  }
}
