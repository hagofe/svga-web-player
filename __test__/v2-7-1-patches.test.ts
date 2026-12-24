import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, expectTypeOf, it, vi } from 'vitest'
import { AssetManager } from '../src/asset-manager'
import { Animator } from '../src/player/animator'
import { CanvasRenderer } from '../src/player/renderers/canvas'
import {
  PLAYER_FILL_MODE,
  PLAYER_PLAY_MODE,
  type DynamicElement,
  type PlayerConfig,
  type PlayerConfigOptions,
  type ReplaceElement,
  type Video
} from '../src/types'

class FakeCanvas {
  public width = 0
  public height = 0
  public readonly dataset: Record<string, string> = {}
  public readonly ctx: Record<string, unknown>

  constructor(ctx: Record<string, unknown> = {}) {
    this.ctx = ctx
  }

  getContext() {
    return this.ctx
  }
}

function makeOrdinaryVideo(overrides: Partial<Video> = {}): Video {
  return {
    version: '2.0',
    size: { width: 100, height: 100 },
    fps: 10,
    frames: 10,
    images: {},
    replaceElements: {},
    dynamicElements: {},
    sprites: [],
    ...overrides
  }
}

function makeSectionVideo(overrides: Partial<Video> = {}): Video {
  return {
    version: '2.0',
    size: { width: 100, height: 100 },
    fps: 10,
    frames: 40,
    images: {},
    replaceElements: {},
    dynamicElements: {},
    sprites: [],
    loopStartFrame: 20,
    sections: {} as Video['sections'],
    ...overrides
  }
}

function makeFakeRenderer(fork = true): any {
  return {
    name: 'canvas' as const,
    init: vi.fn(async () => {}),
    drawFrame: vi.fn(),
    prepare: vi.fn(),
    clear: vi.fn(),
    destroy: vi.fn(),
    fork: fork ? vi.fn(() => makeFakeRenderer()) : undefined
  }
}

function createRecordingContext() {
  const calls: Array<{ op: string; args: unknown[] }> = []
  const ctx = {
    globalAlpha: 1,
    strokeStyle: '',
    fillStyle: '',
    lineWidth: 1,
    miterLimit: 10,
    lineCap: 'butt',
    lineJoin: 'miter',
    save: vi.fn(() => calls.push({ op: 'save', args: [] })),
    restore: vi.fn(() => calls.push({ op: 'restore', args: [] })),
    transform: vi.fn((...args: unknown[]) =>
      calls.push({ op: 'transform', args })
    ),
    clearRect: vi.fn((...args: unknown[]) =>
      calls.push({ op: 'clearRect', args })
    ),
    beginPath: vi.fn(() => calls.push({ op: 'beginPath', args: [] })),
    moveTo: vi.fn((...args: unknown[]) => calls.push({ op: 'moveTo', args })),
    lineTo: vi.fn((...args: unknown[]) => calls.push({ op: 'lineTo', args })),
    closePath: vi.fn(() => calls.push({ op: 'closePath', args: [] })),
    fill: vi.fn(() => calls.push({ op: 'fill', args: [] })),
    stroke: vi.fn(() => calls.push({ op: 'stroke', args: [] })),
    clip: vi.fn(() => calls.push({ op: 'clip', args: [] })),
    setLineDash: vi.fn((...args: unknown[]) =>
      calls.push({ op: 'setLineDash', args })
    ),
    drawImage: vi.fn((...args: unknown[]) =>
      calls.push({ op: 'drawImage', args })
    )
  }
  return { ctx, calls }
}

function createClockEnv() {
  let now = 0
  let nextRafId = 0
  const rafCallbacks = new Map<number, FrameRequestCallback>()
  const windowListeners = new Map<string, Set<() => void>>()
  const docListeners = new Map<string, Set<() => void>>()
  const observers: FakeObserver[] = []

  class FakeObserver {
    public readonly observe = vi.fn()
    public readonly disconnect = vi.fn()
    constructor(public readonly callback: IntersectionObserverCallback) {
      observers.push(this)
    }
    notifyEntries(entries: Array<Partial<IntersectionObserverEntry>>): void {
      this.callback(
        entries as IntersectionObserverEntry[],
        this as unknown as IntersectionObserver
      )
    }
  }

  const addListener = (
    map: Map<string, Set<() => void>>,
    event: string,
    cb: () => void
  ) => {
    let set = map.get(event)
    if (!set) {
      set = new Set()
      map.set(event, set)
    }
    set.add(cb)
  }
  const removeListener = (
    map: Map<string, Set<() => void>>,
    event: string,
    cb: () => void
  ) => {
    map.get(event)?.delete(cb)
  }

  const createElement = vi.fn((tag: string) => {
    if (tag === 'canvas') return new FakeCanvas()
    throw new Error(`Unexpected tag: ${tag}`)
  })

  const doc = {
    hidden: false,
    visibilityState: 'visible' as DocumentVisibilityState,
    createElement,
    addEventListener: vi.fn((name: string, cb: () => void) =>
      addListener(docListeners, name, cb)
    ),
    removeEventListener: vi.fn((name: string, cb: () => void) =>
      removeListener(docListeners, name, cb)
    )
  }

  const perf = { now: () => now }

  const win: Record<string, any> = {
    performance: perf,
    IntersectionObserver: FakeObserver,
    requestAnimationFrame: vi.fn((cb: FrameRequestCallback) => {
      const id = ++nextRafId
      rafCallbacks.set(id, cb)
      return id
    }),
    cancelAnimationFrame: vi.fn((id: number) => {
      rafCallbacks.delete(id)
    }),
    addEventListener: vi.fn((name: string, cb: () => void) =>
      addListener(windowListeners, name, cb)
    ),
    removeEventListener: vi.fn((name: string, cb: () => void) =>
      removeListener(windowListeners, name, cb)
    )
  }

  vi.stubGlobal('window', win)
  vi.stubGlobal('document', doc)
  vi.stubGlobal('performance', perf)
  vi.stubGlobal('HTMLCanvasElement', FakeCanvas)
  vi.stubGlobal('IntersectionObserver', FakeObserver)

  const settle = async () => {
    for (let i = 0; i < 12; i++) await Promise.resolve()
  }

  const advance = async (ms: number) => {
    now += ms
    const callbacks = [...rafCallbacks.values()]
    rafCallbacks.clear()
    callbacks.forEach((cb) => cb(now))
    await settle()
  }

  const emitWindow = (name: string) => {
    for (const cb of [...(windowListeners.get(name) ?? [])]) cb()
  }

  const emitDocument = (name: string) => {
    for (const cb of [...(docListeners.get(name) ?? [])]) cb()
  }

  return {
    win,
    doc,
    observers,
    rafCallbacks,
    windowListeners,
    docListeners,
    createElement,
    settle,
    advance,
    emitWindow,
    emitDocument,
    setNow: (value: number) => {
      now = value
    }
  }
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  vi.doUnmock('../src/player/section-assets')
  vi.doUnmock('../src/wasm-parser/wasm-loader')
  vi.doUnmock('../src/wasm-parser')
  vi.resetModules()
})

describe('Patch 1 & 2: CanvasRenderer missing bitmap replaceElement with maskPath and ImageBitmap types', () => {
  it('draws replaceElement clipped by maskPath even when bitmap is absent in bitmapsCache', async () => {
    const offscreen = createRecordingContext()
    const main = createRecordingContext()
    vi.stubGlobal('document', {
      createElement: () => new FakeCanvas(offscreen.ctx)
    })

    const fakeImageBitmap = {
      width: 64,
      height: 64,
      close: vi.fn()
    } as unknown as ImageBitmap

    const mainCanvas = new FakeCanvas(main.ctx) as unknown as HTMLCanvasElement
    mainCanvas.width = 200
    mainCanvas.height = 200

    const video: Video = makeOrdinaryVideo({
      size: { width: 200, height: 200 },
      sprites: [
        {
          imageKey: 'missing_slot',
          frames: [
            {
              alpha: 1,
              transform: null,
              nx: 0,
              ny: 0,
              layout: { x: 0, y: 0, width: 120, height: 80 },
              clipPath: '',
              maskPath: {
                commands: [[0, 0, 0], [2, 120, 0], [2, 120, 80], [14]],
                transform: undefined,
                styles: {
                  fill: 'rgba(0, 0, 0, 0)',
                  stroke: null,
                  strokeWidth: null,
                  lineCap: null,
                  lineJoin: null,
                  miterLimit: null,
                  lineDash: null
                }
              },
              shapes: []
            }
          ]
        }
      ]
    })

    const renderer = new CanvasRenderer()
    await renderer.init({
      canvas: mainCanvas,
      videoEntity: video,
      bitmapsCache: {},
      replaceElements: { missing_slot: fakeImageBitmap },
      dynamicElements: {}
    })

    renderer.drawFrame(0)

    const clipIndex = offscreen.calls.findIndex((call) => call.op === 'clip')
    const drawIndex = offscreen.calls.findIndex(
      (call) => call.op === 'drawImage'
    )
    expect(clipIndex).toBeGreaterThan(-1)
    expect(drawIndex).toBeGreaterThan(clipIndex)
    expect(offscreen.ctx.drawImage).toHaveBeenCalledWith(
      fakeImageBitmap,
      0,
      0,
      120,
      80
    )
  })

  it('prefers replaceElement over bitmap when both exist and draws dynamicElement ImageBitmap centered', async () => {
    const offscreen = createRecordingContext()
    const main = createRecordingContext()
    vi.stubGlobal('document', {
      createElement: () => new FakeCanvas(offscreen.ctx)
    })

    const originalBitmap = { width: 100, height: 100, close: vi.fn() } as any
    const replacement = {
      width: 50,
      height: 50,
      close: vi.fn()
    } as unknown as ImageBitmap
    const dynamicBitmap = {
      width: 40,
      height: 20,
      close: vi.fn()
    } as unknown as ImageBitmap

    const mainCanvas = new FakeCanvas(main.ctx) as unknown as HTMLCanvasElement
    mainCanvas.width = 100
    mainCanvas.height = 100

    const video: Video = makeOrdinaryVideo({
      sprites: [
        {
          imageKey: 'avatar',
          frames: [
            {
              alpha: 1,
              transform: null,
              nx: 0,
              ny: 0,
              layout: { x: 0, y: 0, width: 100, height: 60 },
              clipPath: '',
              maskPath: null,
              shapes: []
            }
          ]
        }
      ]
    })

    const renderer = new CanvasRenderer()
    await renderer.init({
      canvas: mainCanvas,
      videoEntity: video,
      bitmapsCache: { avatar: originalBitmap },
      replaceElements: { avatar: replacement },
      dynamicElements: { avatar: dynamicBitmap }
    })

    renderer.drawFrame(0)

    expect(offscreen.ctx.drawImage).toHaveBeenNthCalledWith(
      1,
      replacement,
      0,
      0,
      100,
      60
    )
    expect(offscreen.ctx.drawImage).toHaveBeenNthCalledWith(
      2,
      dynamicBitmap,
      30,
      20
    )
  })

  it('skips mask clip and sprite drawImage when both bitmap and replaceElement are absent', async () => {
    const offscreen = createRecordingContext()
    const main = createRecordingContext()
    vi.stubGlobal('document', {
      createElement: () => new FakeCanvas(offscreen.ctx)
    })

    const mainCanvas = new FakeCanvas(main.ctx) as unknown as HTMLCanvasElement
    mainCanvas.width = 100
    mainCanvas.height = 100

    const video: Video = makeOrdinaryVideo({
      sprites: [
        {
          imageKey: 'empty_slot',
          frames: [
            {
              alpha: 1,
              transform: null,
              nx: 0,
              ny: 0,
              layout: { x: 0, y: 0, width: 100, height: 100 },
              clipPath: '',
              maskPath: {
                commands: [[0, 0, 0], [2, 50, 50], [14]],
                transform: undefined,
                styles: {
                  fill: 'rgba(0, 0, 0, 0)',
                  stroke: null,
                  strokeWidth: null,
                  lineCap: null,
                  lineJoin: null,
                  miterLimit: null,
                  lineDash: null
                }
              },
              shapes: []
            }
          ]
        }
      ]
    })

    const renderer = new CanvasRenderer()
    await renderer.init({
      canvas: mainCanvas,
      videoEntity: video,
      bitmapsCache: {},
      replaceElements: {},
      dynamicElements: {}
    })

    renderer.drawFrame(0)
    expect(offscreen.ctx.clip).not.toHaveBeenCalled()
    expect(offscreen.ctx.drawImage).not.toHaveBeenCalled()
  })

  it('accepts ImageBitmap in ReplaceElement and DynamicElement types', () => {
    expectTypeOf<ImageBitmap>().toExtend<ReplaceElement>()
    expectTypeOf<ImageBitmap>().toExtend<DynamicElement>()
    expectTypeOf<HTMLImageElement>().toExtend<ReplaceElement>()
    expectTypeOf<HTMLCanvasElement>().toExtend<ReplaceElement>()
    expectTypeOf<OffscreenCanvas>().toExtend<ReplaceElement>()
    expectTypeOf<HTMLImageElement>().toExtend<DynamicElement>()
    expectTypeOf<HTMLCanvasElement>().toExtend<DynamicElement>()
    expectTypeOf<OffscreenCanvas>().toExtend<DynamicElement>()
  })
})

describe('Patch 3: Ordinary Animator true frame-level pause() and resume()', () => {
  it('pauses at the current frame elapsed time and resumes from that exact frame without restarting', async () => {
    const env = createClockEnv()
    const { Player } = await import('../src/player')
    const renderer = makeFakeRenderer()
    const onEnd = vi.fn()
    const onPause = vi.fn()
    const onResume = vi.fn()

    const player = new Player({
      container: new FakeCanvas() as unknown as HTMLCanvasElement,
      loop: 1,
      fillMode: 'forwards',
      renderers: [renderer]
    })
    player.onEnd = onEnd
    player.onPause = onPause
    player.onResume = onResume

    await player.mount(makeOrdinaryVideo({ fps: 10, frames: 10 }))
    player.start()
    expect(player.currentFrame).toBe(0)

    await env.advance(350)
    expect(player.currentFrame).toBe(3)

    player.pause()
    expect(onPause).toHaveBeenCalledOnce()
    expect(env.rafCallbacks.size).toBe(0)

    // Repeated pause() must not overwrite saved elapsed time
    await env.advance(500)
    player.pause()
    await env.advance(1500)
    expect(player.currentFrame).toBe(3)
    expect(onEnd).not.toHaveBeenCalled()

    player.resume()
    expect(onResume).toHaveBeenCalledOnce()
    expect(player.currentFrame).toBe(3)
    expect(env.rafCallbacks.size).toBe(1)

    // Calling resume() while already running must not restart or double-schedule rAF
    player.resume()
    expect(player.currentFrame).toBe(3)
    expect(env.rafCallbacks.size).toBe(1)

    // +100ms advances total elapsed from 350ms to 450ms -> frame 4
    await env.advance(100)
    expect(player.currentFrame).toBe(4)

    // +550ms reaches total elapsed 1000ms -> final frame 9 and onEnd
    await env.advance(550)
    expect(player.currentFrame).toBe(9)
    expect(onEnd).toHaveBeenCalledOnce()
    player.destroy()
  })

  it('keeps start() restarting from frame 0 and supports resume() before start() or after stop()', async () => {
    const env = createClockEnv()
    const { Player } = await import('../src/player')
    const renderer = makeFakeRenderer()
    const player = new Player({
      container: new FakeCanvas() as unknown as HTMLCanvasElement,
      loop: 1,
      renderers: [renderer]
    })

    await player.mount(makeOrdinaryVideo({ fps: 10, frames: 10 }))

    // resume() before ever calling start() starts cleanly from 0
    player.resume()
    await env.advance(400)
    expect(player.currentFrame).toBe(3)

    // start() after pause() must restart from frame 0, not frame 3
    player.pause()
    await env.advance(500)
    player.start()
    expect(player.currentFrame).toBe(0)
    await env.advance(200)
    expect(player.currentFrame).toBe(1)

    // stop() resets elapsed state so resume() starts from frame 0
    player.stop()
    expect(player.currentFrame).toBe(0)
    player.resume()
    await env.advance(200)
    expect(player.currentFrame).toBe(1)
    player.destroy()
  })

  it('preserves reverse playMode and does not emit onEnd when onProcess calls pause()', async () => {
    const env = createClockEnv()
    const { Player } = await import('../src/player')
    const renderer = makeFakeRenderer()
    const onEnd = vi.fn()
    const player = new Player({
      container: new FakeCanvas() as unknown as HTMLCanvasElement,
      loop: 1,
      playMode: 'fallbacks',
      fillMode: 'forwards',
      renderers: [renderer]
    })
    player.onEnd = onEnd
    let pausedOnce = false
    player.onProcess = () => {
      if (!pausedOnce && player.currentFrame === 6) {
        pausedOnce = true
        player.pause()
      }
    }

    await player.mount(makeOrdinaryVideo({ fps: 10, frames: 10 }))
    player.start()
    expect(player.currentFrame).toBe(9)

    await env.advance(300)
    expect(player.currentFrame).toBe(6)
    expect(pausedOnce).toBe(true)
    expect(onEnd).not.toHaveBeenCalled()

    await env.advance(1000)
    expect(player.currentFrame).toBe(6)

    player.resume()
    await env.advance(100)
    expect(player.currentFrame).toBe(5)

    await env.advance(600)
    expect(player.currentFrame).toBe(0)
    expect(onEnd).toHaveBeenCalledOnce()
    player.destroy()
  })

  it('preserves multi-loop and loopStartFrame progress across pause() and resume()', async () => {
    const env = createClockEnv()
    const { Player } = await import('../src/player')
    const renderer = makeFakeRenderer()
    const onEnd = vi.fn()
    const player = new Player({
      container: new FakeCanvas() as unknown as HTMLCanvasElement,
      loop: 2,
      loopStartFrame: 4,
      fillMode: 'forwards',
      renderers: [renderer]
    })
    player.onEnd = onEnd

    // 10 frames @ 10fps -> duration 1000ms, loopStart 400ms
    // total duration = 400 + (1000 - 400) * 2 = 1600ms
    await player.mount(makeOrdinaryVideo({ fps: 10, frames: 10 }))
    player.start()

    // Advance into second loop: 1200ms -> ((1200 - 400) % 600) + 400 = 600ms -> floor(9 * 0.6) = 5
    await env.advance(1200)
    expect(player.currentFrame).toBe(5)
    expect(onEnd).not.toHaveBeenCalled()

    player.pause()
    await env.advance(3000)
    expect(player.currentFrame).toBe(5)
    expect(onEnd).not.toHaveBeenCalled()

    player.resume()
    // +300ms -> total elapsed 1500ms -> 900ms -> floor(9 * 0.9) = 8
    await env.advance(300)
    expect(player.currentFrame).toBe(8)
    expect(onEnd).not.toHaveBeenCalled()

    // +100ms -> total elapsed 1600ms -> completes and emits onEnd
    await env.advance(100)
    expect(player.currentFrame).toBe(9)
    expect(onEnd).toHaveBeenCalledOnce()
    player.destroy()
  })
})

describe('Patch 4: isAutoVisibilityControl, 0x0 rootBounds guard, resize re-observe, and legacy compatibility', () => {
  async function setupSectionPlayer(config: PlayerConfigOptions = {}) {
    vi.resetModules()
    const env = createClockEnv()
    const assets = {
      loadIntro: vi.fn(async () => makeSectionVideo()),
      disposeIntro: vi.fn(),
      loadBitmaps: vi.fn(async () => ({}))
    }
    vi.doMock('../src/player/section-assets', () => assets)
    const { Player } = await import('../src/player')
    const renderer = makeFakeRenderer()
    const player = new Player({
      container: new FakeCanvas() as unknown as HTMLCanvasElement,
      renderers: [renderer],
      ...config
    })
    await player.mount(makeSectionVideo())
    return { env, assets, Player, renderer, player }
  }

  it('disables built-in IO and visibilitychange gating in automatic two-stage mode when isAutoVisibilityControl is false', async () => {
    const { env, assets, renderer, player } = await setupSectionPlayer({
      isUseIntersectionObserver: false,
      isAutoVisibilityControl: false
    })

    expect(player.config.isAutoVisibilityControl).toBe(false)
    expect(env.observers).toHaveLength(0)
    expect(env.docListeners.get('visibilitychange')?.size ?? 0).toBe(0)
    expect(env.windowListeners.get('resize')?.size ?? 0).toBe(0)

    // Even when document is hidden and no IO exists, playback starts immediately under external control
    env.doc.hidden = true
    env.doc.visibilityState = 'hidden'
    player.start()
    await env.settle()

    expect(assets.loadIntro).toHaveBeenCalledOnce()
    expect(env.docListeners.get('visibilitychange')?.size ?? 0).toBe(0)
    const introRenderer = renderer.fork.mock.results[0].value
    expect(introRenderer.drawFrame).toHaveBeenLastCalledWith(0)

    await env.advance(200)
    expect(player.currentFrame).toBe(2)
    player.destroy()
  })

  it('preserves legacy isUseIntersectionObserver: false behavior in automatic two-stage mode', async () => {
    const { env, assets, player } = await setupSectionPlayer({
      isUseIntersectionObserver: false
    })

    expect(player.config.isAutoVisibilityControl).toBe(true)
    expect(env.observers.length).toBeGreaterThan(0)

    // Copying player.config like legacy callers must preserve automatic visibility control
    player.setConfig({ ...player.config })
    expect(player.config.isAutoVisibilityControl).toBe(true)

    player.start()
    await env.settle()
    expect(assets.loadIntro).not.toHaveBeenCalled()
    expect(env.docListeners.get('visibilitychange')?.size).toBe(1)

    env.observers.at(-1)!.notifyEntries([
      {
        isIntersecting: true,
        intersectionRatio: 1,
        rootBounds: { width: 375, height: 812 } as DOMRectReadOnly
      }
    ])
    await env.settle()
    expect(assets.loadIntro).toHaveBeenCalledOnce()
    player.destroy()
  })

  it('guards against 0x0 rootBounds and re-observes on window resize in automatic mode', async () => {
    const { env, assets, renderer, player } = await setupSectionPlayer()

    player.start()
    await env.settle()

    const firstObserver = env.observers.at(-1)!
    firstObserver.notifyEntries([
      {
        isIntersecting: true,
        intersectionRatio: 1,
        rootBounds: { width: 0, height: 0 } as DOMRectReadOnly
      }
    ])
    await env.settle()

    // 0x0 viewport must NOT start intro or draw frames, and must listen for resize
    expect(assets.loadIntro).not.toHaveBeenCalled()
    expect(env.windowListeners.get('resize')?.size).toBe(1)

    // Window resize disconnects old observer and creates a fresh observer
    const beforeCount = env.observers.length
    env.emitWindow('resize')
    expect(firstObserver.disconnect).toHaveBeenCalledOnce()
    expect(env.observers.length).toBe(beforeCount + 1)
    expect(env.windowListeners.get('resize')?.size ?? 0).toBe(0)

    // Half-collapsed 375x0 viewport stays blocked and re-attaches resize
    const secondObserver = env.observers.at(-1)!
    secondObserver.notifyEntries([
      {
        isIntersecting: true,
        intersectionRatio: 1,
        rootBounds: { width: 375, height: 0 } as DOMRectReadOnly
      }
    ])
    await env.settle()
    expect(assets.loadIntro).not.toHaveBeenCalled()
    expect(env.windowListeners.get('resize')?.size).toBe(1)

    // Next resize + real viewport wakes playback
    env.emitWindow('resize')
    const thirdObserver = env.observers.at(-1)!
    thirdObserver.notifyEntries([
      {
        isIntersecting: true,
        intersectionRatio: 1,
        rootBounds: { width: 375, height: 812 } as DOMRectReadOnly
      }
    ])
    await env.settle()

    expect(assets.loadIntro).toHaveBeenCalledOnce()
    const introRenderer = renderer.fork.mock.results[0].value
    expect(introRenderer.drawFrame).toHaveBeenLastCalledWith(0)
    expect(env.windowListeners.get('resize')?.size ?? 0).toBe(0)

    player.destroy()
  })

  it('guards against 0x0 rootBounds in ordinary mode with isUseIntersectionObserver and cleans resize listener on destroy()', async () => {
    const env = createClockEnv()
    const { Player } = await import('../src/player')
    const renderer = makeFakeRenderer()
    const player = new Player({
      container: new FakeCanvas() as unknown as HTMLCanvasElement,
      isUseIntersectionObserver: true,
      renderers: [renderer]
    })
    await player.mount(makeOrdinaryVideo())

    env.observers.at(-1)!.notifyEntries([
      {
        isIntersecting: true,
        intersectionRatio: 1,
        rootBounds: { width: 0, height: 0 } as DOMRectReadOnly
      }
    ])
    expect(env.windowListeners.get('resize')?.size).toBe(1)

    player.currentFrame = -1
    player.start()
    expect(renderer.drawFrame).not.toHaveBeenCalled()

    env.emitWindow('resize')
    env.observers.at(-1)!.notifyEntries([
      {
        isIntersecting: true,
        intersectionRatio: 1,
        rootBounds: { width: 375, height: 812 } as DOMRectReadOnly
      }
    ])
    await env.advance(200)
    expect(renderer.drawFrame).toHaveBeenCalled()

    // Re-enter 0x0 then destroy: resize listener must be cleaned up
    env.observers.at(-1)!.notifyEntries([
      {
        isIntersecting: true,
        intersectionRatio: 1,
        rootBounds: { width: 0, height: 0 } as DOMRectReadOnly
      }
    ])
    expect(env.windowListeners.get('resize')?.size).toBe(1)
    player.destroy()
    expect(env.windowListeners.get('resize')?.size ?? 0).toBe(0)
  })

  it('disconnects built-in visibility listeners and starts pending playback when setConfig disables isAutoVisibilityControl', async () => {
    const { env, assets, player } = await setupSectionPlayer()
    player.start()
    await env.settle()

    expect(assets.loadIntro).not.toHaveBeenCalled()
    expect(env.observers.length).toBeGreaterThan(0)
    expect(env.docListeners.get('visibilitychange')?.size).toBe(1)

    const prevObserver = env.observers.at(-1)!
    player.setConfig({
      isAutoVisibilityControl: false,
      isUseIntersectionObserver: false
    })
    await env.settle()

    expect(prevObserver.disconnect).toHaveBeenCalledOnce()
    expect(env.docListeners.get('visibilitychange')?.size ?? 0).toBe(0)
    expect(assets.loadIntro).toHaveBeenCalledOnce()
    player.destroy()
  })
})

describe('Patch 5: PlayerConfigOptions fillMode/playMode string literal unions', () => {
  it('accepts both enum members and string literals while keeping PlayerConfig strongly typed', () => {
    expectTypeOf<'forwards'>().toExtend<PlayerConfigOptions['fillMode']>()
    expectTypeOf<'backwards'>().toExtend<PlayerConfigOptions['fillMode']>()
    expectTypeOf<PLAYER_FILL_MODE>().toExtend<PlayerConfigOptions['fillMode']>()
    expectTypeOf<'forwards'>().toExtend<PlayerConfigOptions['playMode']>()
    expectTypeOf<'fallbacks'>().toExtend<PlayerConfigOptions['playMode']>()
    expectTypeOf<PLAYER_PLAY_MODE>().toExtend<PlayerConfigOptions['playMode']>()
    expectTypeOf<PlayerConfig['fillMode']>().toEqualTypeOf<PLAYER_FILL_MODE>()
    expectTypeOf<PlayerConfig['playMode']>().toEqualTypeOf<PLAYER_PLAY_MODE>()
  })

  it('applies string literal fillMode and playMode accurately at runtime', async () => {
    const env = createClockEnv()
    const { Player } = await import('../src/player')
    const renderer = makeFakeRenderer()
    const player = new Player({
      container: new FakeCanvas() as unknown as HTMLCanvasElement,
      loop: 1,
      fillMode: 'backwards',
      playMode: 'forwards',
      renderers: [renderer]
    })

    await player.mount(makeOrdinaryVideo({ fps: 10, frames: 10 }))
    player.start()
    await env.advance(500)
    expect(player.currentFrame).toBe(4)

    // fillMode: 'backwards' stops on first frame (0) at completion
    await env.advance(500)
    expect(player.currentFrame).toBe(0)

    // fillMode: 'forwards' stops on last frame (9) at completion
    player.setConfig({
      loop: 1,
      fillMode: 'forwards',
      playMode: 'forwards',
      renderers: [renderer]
    })
    player.start()
    await env.advance(1000)
    expect(player.currentFrame).toBe(9)
    player.destroy()
  })
})

describe('Patch 6: AssetManager.preload() failure self-cleanup', () => {
  it('clears cache and refCount on rejection so retries succeed', async () => {
    const manager = new AssetManager()
    const url = 'https://example.com/retry.svga'

    let rejectFirst!: (error: Error) => void
    const firstLoad = vi.fn(
      () =>
        new Promise<Video>((_resolve, reject) => {
          rejectFirst = reject
        })
    )

    // Two concurrent callers share the in-flight promise (refCount = 2)
    const p1 = manager.preload(url, firstLoad)
    const p2 = manager.preload(url, firstLoad)
    expect(firstLoad).toHaveBeenCalledOnce()
    expect(manager.has(url)).toBe(true)
    expect(manager.getRefCount(url)).toBe(2)

    rejectFirst(new Error('network timeout'))
    await expect(p1).rejects.toThrow('network timeout')
    await expect(p2).rejects.toThrow('network timeout')

    expect(manager.has(url)).toBe(false)
    expect(manager.get(url)).toBeUndefined()
    expect(manager.getRefCount(url)).toBe(0)
    expect(manager.getStats()).toEqual({
      videoCount: 0,
      bitmapCount: 0,
      totalRefCount: 0
    })

    // Retry succeeds and caches cleanly
    const recoveredVideo = makeOrdinaryVideo({ sourceUrl: url })
    const secondLoad = vi.fn(async () => recoveredVideo)
    await expect(manager.preload(url, secondLoad)).resolves.toBe(recoveredVideo)
    expect(secondLoad).toHaveBeenCalledOnce()
    expect(manager.has(url)).toBe(true)
    expect(manager.getRefCount(url)).toBe(1)
  })

  it('does not evict a newer cache entry when an earlier cleared preload rejects late', async () => {
    const manager = new AssetManager()
    const url = 'https://example.com/race.svga'

    let rejectStale!: (error: Error) => void
    const stalePromise = manager.preload(
      url,
      () =>
        new Promise<Video>((_resolve, reject) => {
          rejectStale = reject
        })
    )

    manager.clear()
    const freshVideo = makeOrdinaryVideo({ sourceUrl: url })
    const freshPromise = manager.preload(url, async () => freshVideo)

    rejectStale(new Error('stale failure'))
    await expect(stalePromise).rejects.toThrow('stale failure')
    await expect(freshPromise).resolves.toBe(freshVideo)

    expect(manager.has(url)).toBe(true)
    expect(manager.getRefCount(url)).toBe(1)
  })
})

describe('Patch 7 & 8: WasmParser non-2xx rejection and HybridParser option forwarding', () => {
  it('throws on non-2xx HTTP response in WasmParser.load() and prevents redundant JS fallback in HybridParser', async () => {
    vi.resetModules()
    const arrayBuffer = vi.fn(async () => new ArrayBuffer(0))
    const fetchMock = vi.fn(async () => ({
      ok: false,
      status: 404,
      statusText: 'Not Found',
      arrayBuffer
    }))
    const WorkerMock = vi.fn()
    const XhrMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    vi.stubGlobal('Worker', WorkerMock)
    vi.stubGlobal('XMLHttpRequest', XhrMock)
    vi.stubGlobal('location', { hostname: 'localhost' })

    vi.doMock('../src/wasm-parser/wasm-loader', () => ({
      initWasm: vi.fn(async () => {}),
      wasm: {}
    }))

    const { WasmParser } = await import('../src/wasm-parser')
    const wasmParser = new WasmParser()

    await expect(
      wasmParser.load('https://example.com/missing.svga')
    ).rejects.toThrow(/HTTP 404 Not Found/)
    expect(arrayBuffer).not.toHaveBeenCalled()

    // HybridParser in auto strategy must NOT fall back to JS on HTTP 404/500
    fetchMock.mockClear()
    fetchMock.mockResolvedValueOnce({
      ok: false,
      status: 500,
      statusText: 'Internal Server Error',
      arrayBuffer
    })
    const { HybridParser } = await import('../src/hybrid-parser')
    const hybrid = new HybridParser({ parserStrategy: 'auto' })

    await expect(
      hybrid.load('https://example.com/server-error.svga')
    ).rejects.toThrow(/HTTP 500 Internal Server Error/)
    expect(fetchMock).toHaveBeenCalledOnce()
    expect(WorkerMock).not.toHaveBeenCalled()
    expect(XhrMock).not.toHaveBeenCalled()
  })

  it('still falls back to JS in auto strategy on non-HTTP WASM parse failure', async () => {
    vi.resetModules()
    const jsFallbackVideo = makeOrdinaryVideo({ version: 'js-fallback' })
    const wasmError = new Error('[WasmParser] Failed to parse SVGA')

    vi.doMock('../src/wasm-parser', () => ({
      getWasmParser: () => ({
        init: vi.fn(async () => {}),
        isWasmSupported: vi.fn(() => true),
        load: vi.fn(async () => {
          throw wasmError
        })
      })
    }))
    vi.doMock('../src/parser', () => ({
      Parser: class FakeJsParser {
        load = vi.fn(async () => jsFallbackVideo)
        destroy = vi.fn()
      }
    }))

    const { HybridParser } = await import('../src/hybrid-parser')
    const hybrid = new HybridParser({ parserStrategy: 'auto' })
    await expect(
      hybrid.load('https://example.com/corrupt-wasm.svga')
    ).resolves.toBe(jsFallbackVideo)

    vi.doUnmock('../src/parser')
  })

  it('forwards HybridParser options to WasmParser.load() and honors isDisableImageBitmapShim', async () => {
    vi.resetModules()
    const createImageBitmapMock = vi.fn()
    vi.stubGlobal('createImageBitmap', createImageBitmapMock)
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        status: 200,
        statusText: 'OK',
        arrayBuffer: async () => new Uint8Array([1, 2, 3, 4]).buffer
      }))
    )

    class FakeSvgaDocument {
      version = '2.0'
      width = 100
      height = 100
      fps = 30
      frames = 1
      sprite_count = 0
      get_images() {
        return { img0: new Uint8Array([65, 66, 67]) }
      }
      release_images() {}
      free() {}
    }

    vi.doMock('../src/wasm-parser/wasm-loader', () => ({
      initWasm: vi.fn(async () => {}),
      wasm: {
        SvgaDocument: FakeSvgaDocument,
        wasm_memory: () => new WebAssembly.Memory({ initial: 1 }),
        raw_frame_size: () => 40,
        raw_shape_size: () => 40,
        raw_style_size: () => 40
      }
    }))

    const { HybridParser } = await import('../src/hybrid-parser')
    const { getWasmParser } = await import('../src/wasm-parser')
    const loadSpy = vi.spyOn(getWasmParser(), 'load')

    const options = {
      parserStrategy: 'auto' as const,
      isDisableImageBitmapShim: true,
      maxImageDecodeConcurrency: 2
    }
    const hybrid = new HybridParser(options)
    const video = await hybrid.load('https://example.com/with-options.svga')

    expect(loadSpy).toHaveBeenCalledWith(
      'https://example.com/with-options.svga',
      options
    )
    expect(createImageBitmapMock).not.toHaveBeenCalled()
    expect(video.images.img0).toBe(btoa('ABC'))
    video.destroy?.()
  })
})

describe('Patch 9: Player constructor lazy offscreen canvas creation', () => {
  it('does not call document.createElement when a container canvas is supplied (including SSR without document/window)', async () => {
    // Case 1: HTMLCanvasElement passed directly
    const env = createClockEnv()
    const { Player } = await import('../src/player')
    const directCanvas = new FakeCanvas() as unknown as HTMLCanvasElement
    const p1 = new Player(directCanvas)
    expect(p1.config.container).toBe(directCanvas)
    expect(env.createElement).not.toHaveBeenCalled()

    // Case 2: Options object with container
    const optionCanvas = new FakeCanvas() as unknown as HTMLCanvasElement
    const p2 = new Player({ container: optionCanvas })
    expect(p2.config.container).toBe(optionCanvas)
    expect(env.createElement).not.toHaveBeenCalled()

    // Case 3: Options object without container lazily creates offscreen canvas
    const p3 = new Player({})
    expect(env.createElement).toHaveBeenCalledOnce()
    expect(env.createElement).toHaveBeenCalledWith('canvas')
    expect(p3.config.container).toBeInstanceOf(FakeCanvas)

    p1.destroy()
    p2.destroy()
    p3.destroy()

    // Case 4: Pure Node / SSR with document, window, and HTMLCanvasElement undefined
    vi.unstubAllGlobals()
    vi.resetModules()
    const { Player: SsrPlayer } = await import('../src/player')
    const ssrCanvas = {
      width: 0,
      height: 0,
      dataset: {}
    } as unknown as HTMLCanvasElement
    const p4 = new SsrPlayer({ container: ssrCanvas })
    expect(p4.config.container).toBe(ssrCanvas)
  })
})

describe('Patch 10: Animator revokes Worker Blob URL immediately', () => {
  it('revokes Blob URL right after constructing Worker on start(), resume(), and when Worker throws', () => {
    let now = 0
    const createdWorkers: Array<{
      url: string
      onmessage: (() => void) | null
      postMessage: ReturnType<typeof vi.fn>
      terminate: ReturnType<typeof vi.fn>
    }> = []
    let blobSeq = 0
    const createObjectURL = vi.fn(() => `blob:svga-test-${++blobSeq}`)
    const revokeObjectURL = vi.fn()

    class FakeWorker {
      public onmessage: (() => void) | null = null
      public readonly postMessage = vi.fn()
      public readonly terminate = vi.fn()
      constructor(public readonly url: string) {
        createdWorkers.push(this)
      }
    }

    vi.stubGlobal('window', {
      performance: { now: () => now },
      URL: { createObjectURL, revokeObjectURL },
      requestAnimationFrame: vi.fn(),
      cancelAnimationFrame: vi.fn()
    })
    vi.stubGlobal('performance', { now: () => now })
    vi.stubGlobal('Worker', FakeWorker)

    const animator = new Animator()
    animator.isOpenNoExecutionDelay = true
    animator.startValue = 0
    animator.endValue = 10
    animator.duration = 1000
    animator.loop = 1

    animator.start()
    expect(createObjectURL).toHaveBeenCalledTimes(1)
    expect(createdWorkers[0].url).toBe('blob:svga-test-1')
    expect(revokeObjectURL).toHaveBeenCalledTimes(1)
    expect(revokeObjectURL).toHaveBeenLastCalledWith('blob:svga-test-1')

    // Pause terminates worker; resume creates a new worker and revokes its URL too
    now = 300
    animator.pause()
    expect(createdWorkers[0].terminate).toHaveBeenCalledOnce()

    now = 800
    animator.resume()
    expect(createObjectURL).toHaveBeenCalledTimes(2)
    expect(createdWorkers[1].url).toBe('blob:svga-test-2')
    expect(revokeObjectURL).toHaveBeenCalledTimes(2)
    expect(revokeObjectURL).toHaveBeenLastCalledWith('blob:svga-test-2')
    animator.stop()

    // Even when Worker construction throws, Blob URL is still revoked in finally
    class ThrowingWorker {
      constructor() {
        throw new Error('CSP blocked blob worker')
      }
    }
    vi.stubGlobal('Worker', ThrowingWorker)
    expect(() => animator.start()).toThrow('CSP blocked blob worker')
    expect(revokeObjectURL).toHaveBeenCalledTimes(3)
    expect(revokeObjectURL).toHaveBeenLastCalledWith('blob:svga-test-3')
  })
})

describe('Patch 11: startFrame > endFrame message, PLAYER_FILL_MODE JSDoc, and DB @deprecated', () => {
  it('throws the corrected error message when startFrame > endFrame and allows startFrame === endFrame', async () => {
    createClockEnv()
    const { Player } = await import('../src/player')
    const player = new Player({
      container: new FakeCanvas() as unknown as HTMLCanvasElement
    })

    expect(() => player.setConfig({ startFrame: 10, endFrame: 5 })).toThrow(
      'StartFrame should <= EndFrame'
    )
    expect(() => player.setConfig({ startFrame: 5, endFrame: 5 })).not.toThrow()
    player.destroy()
  })

  it('fixes inverted PLAYER_FILL_MODE JSDoc and marks DB @deprecated without changing DB behavior', () => {
    const typesSource = readFileSync(
      fileURLToPath(new URL('../src/types.ts', import.meta.url)),
      'utf8'
    )
    expect(typesSource).toMatch(
      /播放完成后停在尾帧[\s\S]*?FORWARDS\s*=\s*'forwards'/
    )
    expect(typesSource).toMatch(
      /播放完成后停在首帧[\s\S]*?BACKWARDS\s*=\s*'backwards'/
    )

    const dbSource = readFileSync(
      fileURLToPath(new URL('../src/db.ts', import.meta.url)),
      'utf8'
    )
    expect(dbSource).toMatch(/@deprecated[\s\S]*?export class DB/)
  })
})
