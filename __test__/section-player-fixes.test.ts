import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SectionMode } from '../src/index'

const assets = vi.hoisted(() => ({
  loadIntro: vi.fn(),
  disposeIntro: vi.fn(),
  loadBitmaps: vi.fn(async () => ({}))
}))
vi.mock('../src/player/section-assets', () => assets)

class Canvas {
  width = 0
  height = 0
  dataset: Record<string, string> = {}
}

const makeVideo = (overrides: Record<string, unknown> = {}) => ({
  version: '2',
  size: { width: 1, height: 1 },
  fps: 10,
  frames: 40,
  images: {},
  sprites: [],
  dynamicElements: {},
  replaceElements: {},
  loopStartFrame: 20,
  sections: {} as any,
  ...overrides
})

const makeOrdinaryVideo = () => ({
  version: '2',
  size: { width: 1, height: 1 },
  fps: 10,
  frames: 20,
  images: {},
  sprites: [],
  dynamicElements: {},
  replaceElements: {}
})

function renderer(fork = true): any {
  return {
    name: 'canvas',
    init: vi.fn(async () => {}),
    destroy: vi.fn(),
    prepare: vi.fn(),
    clear: vi.fn(),
    drawFrame: vi.fn(),
    fork: fork ? vi.fn(() => renderer()) : undefined
  }
}

async function setup({
  fork = true,
  sectionMode,
  mount = true,
  withIntersectionObserver = true
}: {
  fork?: boolean
  sectionMode?: SectionMode
  mount?: boolean
  withIntersectionObserver?: boolean
} = {}) {
  vi.resetModules()
  let now = 0,
    next = 0
  const raf = new Map<number, FrameRequestCallback>(),
    observers: any[] = []
  const listeners = new Map<string, Set<() => void>>()
  class Observer {
    disconnect = vi.fn()
    observe = vi.fn()
    constructor(readonly callback: any) {
      observers.push(this)
    }
    notify(visible: boolean) {
      this.callback([{ intersectionRatio: visible ? 1 : 0 }])
    }
    notifyEntries(entries: any[]) {
      this.callback(entries)
    }
  }
  const addEventListener = vi.fn((name: string, cb: () => void) => {
    let set = listeners.get(name)
    if (!set) {
      set = new Set()
      listeners.set(name, set)
    }
    set.add(cb)
  })
  const removeEventListener = vi.fn((name: string, cb: () => void) => {
    listeners.get(name)?.delete(cb)
  })
  const doc = {
    hidden: false,
    createElement: () => new Canvas(),
    addEventListener,
    removeEventListener
  }
  const win: Record<string, any> = {
    requestAnimationFrame: (cb: FrameRequestCallback) => {
      raf.set(++next, cb)
      return next
    },
    cancelAnimationFrame: (id: number) => raf.delete(id)
  }
  if (withIntersectionObserver) {
    win.IntersectionObserver = Observer
    vi.stubGlobal('IntersectionObserver', Observer)
  }
  vi.stubGlobal('document', doc)
  vi.stubGlobal('HTMLCanvasElement', Canvas)
  vi.stubGlobal('window', win)
  vi.stubGlobal('performance', { now: () => now })

  const { Player } = await import('../src/player')
  const { SVGAConfig } = await import('../src/config')
  SVGAConfig.enableIntroAnimation = true
  assets.loadIntro.mockImplementation(async () => makeVideo())
  assets.disposeIntro.mockClear()
  assets.loadBitmaps.mockImplementation(async () => ({}))

  const r = renderer(fork)
  const p = new Player({
    container: new Canvas() as any,
    renderers: [r],
    ...(sectionMode !== undefined ? { sectionMode } : {})
  })
  const video = makeVideo()
  if (mount) await p.mount(video)

  const settle = async () => {
    for (let i = 0; i < 12; i++) await Promise.resolve()
  }
  const tick = async (ms: number) => {
    now += ms
    const callbacks = [...raf.values()]
    raf.clear()
    callbacks.forEach((cb) => cb(now))
    await settle()
  }
  return {
    p,
    r,
    video,
    Player,
    SVGAConfig,
    observers,
    raf,
    doc,
    win,
    listeners,
    tick,
    settle
  }
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

describe('sectionMode & resetIntro', () => {
  it('sectionMode="full" loops [0, total) infinitely with full last-frame duration and keeps intro alive', async () => {
    const { p, r, observers, SVGAConfig, tick, settle } = await setup({
      sectionMode: 'full'
    })
    // Must ignore global enableIntroAnimation=false
    SVGAConfig.enableIntroAnimation = false
    observers.at(-1).notify(true)
    p.start()
    await settle()

    expect(assets.loadIntro).toHaveBeenCalledOnce()
    const introRenderer = r.fork.mock.results[0].value
    expect(p.currentFrame).toBe(0)
    expect(introRenderer.drawFrame).toHaveBeenLastCalledWith(0)
    expect(r.drawFrame).not.toHaveBeenCalled()

    // End of intro section
    await tick(1900)
    expect(p.currentFrame).toBe(19)
    expect(introRenderer.drawFrame).toHaveBeenLastCalledWith(19)
    await tick(99)
    expect(p.currentFrame).toBe(19)

    // Cross loopStartFrame (20): draws via main renderer, does NOT release intro
    await tick(1)
    expect(p.currentFrame).toBe(20)
    expect(r.drawFrame).toHaveBeenLastCalledWith(20)
    expect(introRenderer.destroy).not.toHaveBeenCalled()
    expect(assets.disposeIntro).not.toHaveBeenCalled()

    // Last frame (39) must hold its full 100ms interval before wrapping to 0
    await tick(1900)
    expect(p.currentFrame).toBe(39)
    expect(r.drawFrame).toHaveBeenLastCalledWith(39)
    await tick(99)
    expect(p.currentFrame).toBe(39)

    // Wraps back to frame 0 and draws via introRenderer again
    await tick(1)
    expect(p.currentFrame).toBe(0)
    expect(introRenderer.drawFrame).toHaveBeenLastCalledWith(0)
    expect(introRenderer.destroy).not.toHaveBeenCalled()
    expect(assets.disposeIntro).not.toHaveBeenCalled()

    // Second cycle through cut and back to 0
    await tick(2000)
    expect(p.currentFrame).toBe(20)
    expect(r.drawFrame).toHaveBeenLastCalledWith(20)
    await tick(2000)
    expect(p.currentFrame).toBe(0)
    expect(introRenderer.drawFrame).toHaveBeenLastCalledWith(0)
    expect(assets.loadIntro).toHaveBeenCalledOnce()

    p.destroy()
    expect(introRenderer.destroy).toHaveBeenCalledOnce()
    expect(assets.disposeIntro).toHaveBeenCalledOnce()
  })

  it('sectionMode="full" supports pause/resume in loop range and wraps back to frame 0', async () => {
    const { p, r, observers, tick, settle } = await setup({
      sectionMode: 'full'
    })
    observers.at(-1).notify(true)
    p.start()
    await settle()
    const introRenderer = r.fork.mock.results[0].value

    await tick(2550)
    expect(p.currentFrame).toBe(25)
    p.pause()
    await tick(500)
    p.resume()
    await settle()

    // Frame 25 keeps its remaining 50ms
    await tick(49)
    expect(p.currentFrame).toBe(25)
    await tick(1)
    expect(p.currentFrame).toBe(26)

    // Advance to 39 (1300ms) + hold 99ms -> still 39 -> +1ms -> 0
    await tick(1300)
    expect(p.currentFrame).toBe(39)
    await tick(99)
    expect(p.currentFrame).toBe(39)
    await tick(1)
    expect(p.currentFrame).toBe(0)
    expect(introRenderer.drawFrame).toHaveBeenLastCalledWith(0)
    expect(assets.loadIntro).toHaveBeenCalledOnce()
    p.destroy()
  })

  it('sectionMode="full" falls back to loop once on intro failure without infinite retries', async () => {
    const { p, r, observers, settle, tick } = await setup({
      sectionMode: 'full'
    })
    assets.loadIntro.mockRejectedValueOnce(new Error('broken full intro'))
    observers.at(-1).notify(true)
    p.start()
    await settle()

    expect(assets.loadIntro).toHaveBeenCalledOnce()
    expect(p.currentFrame).toBe(20)
    expect(r.drawFrame).toHaveBeenLastCalledWith(20)
    await tick(2000)
    expect(p.currentFrame).toBe(20)
    expect(assets.loadIntro).toHaveBeenCalledOnce()
    p.destroy()
  })

  it('sectionMode="full" works with a non-forking custom renderer', async () => {
    const { p, r, observers, tick, settle } = await setup({
      fork: false,
      sectionMode: 'full'
    })
    observers.at(-1).notify(true)
    p.start()
    await settle()

    expect(p.currentFrame).toBe(0)
    expect(r.drawFrame).toHaveBeenLastCalledWith(0)
    await tick(3999)
    expect(p.currentFrame).toBe(39)
    await tick(1)
    expect(p.currentFrame).toBe(0)
    expect(assets.disposeIntro).not.toHaveBeenCalled()
    p.destroy()
    expect(assets.disposeIntro).toHaveBeenCalledOnce()
  })

  it('sectionMode="loop-only" skips intro per-Player without mutating global SVGAConfig', async () => {
    const { p, r, Player, video, observers, SVGAConfig, settle, tick } =
      await setup({ sectionMode: 'loop-only' })
    expect(SVGAConfig.enableIntroAnimation).toBe(true)

    observers.at(-1).notify(true)
    p.start()
    await settle()

    expect(p.currentFrame).toBe(20)
    expect(r.drawFrame).toHaveBeenLastCalledWith(20)
    expect(assets.loadIntro).not.toHaveBeenCalled()
    expect(SVGAConfig.enableIntroAnimation).toBe(true)

    // Another Player with default 'auto' mode still plays intro
    const autoRenderer = renderer()
    const autoPlayer = new Player({
      container: new Canvas() as any,
      renderers: [autoRenderer]
    })
    await autoPlayer.mount(video)
    observers.at(-1).notify(true)
    autoPlayer.start()
    await settle()

    expect(autoPlayer.currentFrame).toBe(0)
    expect(assets.loadIntro).toHaveBeenCalledOnce()

    await tick(300)
    expect(p.currentFrame).toBe(23)
    expect(autoPlayer.currentFrame).toBe(3)

    // setConfig resets sectionMode to 'auto' when omitted
    p.setConfig({})
    expect(p.config.sectionMode).toBe('auto')

    autoPlayer.destroy()
    p.destroy()
  })

  it('resetIntro() replays intro from frame 0 with full frame interval on reused Player', async () => {
    const { p, r, video, observers, tick, settle } = await setup()
    observers.at(-1).notify(true)
    p.start()
    await settle()

    // Finish intro and enter loop phase at a fractional frame (25.5)
    await tick(2550)
    expect(p.currentFrame).toBe(25)
    expect(assets.disposeIntro).toHaveBeenCalledOnce()

    // Without resetIntro, same-content remount stays in loop phase
    await p.mount(video)
    observers.at(-1).notify(true)
    p.start()
    await settle()
    expect(p.currentFrame).toBe(25)
    expect(assets.loadIntro).toHaveBeenCalledOnce()

    // Advance mid-frame in loop, call resetIntro(), let an rAF tick pass before start()
    await tick(50)
    p.resetIntro()
    await tick(10)
    p.start()
    await settle()

    expect(assets.loadIntro).toHaveBeenCalledTimes(2)
    expect(p.currentFrame).toBe(0)
    const secondIntro = r.fork.mock.results[1].value
    expect(secondIntro.drawFrame).toHaveBeenLastCalledWith(0)
    // Frame 0 must hold its full 100ms interval (sectionRemainder was reset)
    await tick(99)
    expect(p.currentFrame).toBe(0)
    await tick(1)
    expect(p.currentFrame).toBe(1)

    p.destroy()
  })
})

describe('unawaited mount() + start() when needsIntro is false', () => {
  it('waits for mountPending when enableIntroAnimation is false and draws once renderer is ready', async () => {
    const { p, r, video, observers, SVGAConfig, settle, tick } = await setup({
      mount: false
    })
    SVGAConfig.enableIntroAnimation = false

    let releaseBitmaps!: (value: {}) => void
    assets.loadBitmaps.mockImplementationOnce(
      () => new Promise((resolve) => (releaseBitmaps = resolve))
    )

    // Unawaited mount followed immediately by start()
    const mounting = p.mount(video)
    observers.at(-1).notify(true)
    p.start()
    await settle()

    // Must not start ticking or drawing before mount resolves
    expect(r.drawFrame).not.toHaveBeenCalled()
    expect((p as any).sectionTimer).toBeNull()

    releaseBitmaps({})
    await mounting
    await settle()

    expect(p.currentFrame).toBe(20)
    expect(r.drawFrame).toHaveBeenLastCalledWith(20)
    expect((p as any).sectionTimer).not.toBeNull()

    await tick(100)
    expect(p.currentFrame).toBe(21)
    expect(r.drawFrame).toHaveBeenLastCalledWith(21)
    p.destroy()
  })

  it('waits for mountPending in sectionMode="loop-only" and stays idle if mount rejects', async () => {
    const { p, r, video, observers, settle } = await setup({
      mount: false,
      sectionMode: 'loop-only'
    })

    let rejectBitmaps!: (err: Error) => void
    assets.loadBitmaps.mockImplementationOnce(
      () => new Promise((_resolve, reject) => (rejectBitmaps = reject))
    )

    const mounting = p.mount(video)
    const caught = mounting.catch((e) => e)
    observers.at(-1).notify(true)
    p.start()
    await settle()

    expect(r.drawFrame).not.toHaveBeenCalled()
    expect((p as any).sectionTimer).toBeNull()

    rejectBitmaps(new Error('decode failed'))
    expect((await caught).message).toBe('decode failed')
    await settle()

    // Renderer is null so runSection must not start a broken timer
    expect(r.drawFrame).not.toHaveBeenCalled()
    expect((p as any).sectionTimer).toBeNull()
    p.destroy()
  })
})

describe('IntersectionObserver & setConfig visibility sync', () => {
  it('reads the latest batched entry and honors isIntersecting', async () => {
    const { p, observers, raf, settle, tick } = await setup()
    p.start()
    await settle()

    // Batched: old hidden entry followed by latest visible entry (isIntersecting=true, ratio=0)
    observers.at(-1).notifyEntries([
      { isIntersecting: false, intersectionRatio: 0 },
      { isIntersecting: true, intersectionRatio: 0 }
    ])
    await settle()
    expect(p.currentFrame).toBe(0)
    expect(raf.size).toBe(1)

    await tick(200)
    expect(p.currentFrame).toBe(2)

    // Batched: old visible entry followed by latest hidden entry
    observers.at(-1).notifyEntries([
      { isIntersecting: true, intersectionRatio: 1 },
      { isIntersecting: false, intersectionRatio: 0 }
    ])
    await settle()
    expect((p as any).sectionTimer).toBeNull()
    expect(raf.size).toBe(0)

    // Empty entries safely treated as invisible
    observers.at(-1).notifyEntries([])
    await settle()
    expect((p as any).sectionTimer).toBeNull()

    // Legacy mock format without isIntersecting still works
    observers.at(-1).notify(true)
    await settle()
    expect(raf.size).toBe(1)
    p.destroy()
  })

  it('halts active section timer on setConfig() instead of consuming frames invisibly', async () => {
    const { p, observers, raf, tick, settle } = await setup()
    observers.at(-1).notify(true)
    p.start()
    await settle()

    await tick(350)
    expect(p.currentFrame).toBe(3)
    expect((p as any).sectionTimer).not.toBeNull()

    // setConfig recreates IntersectionObserver and resets isCanvasVisible=false
    p.setConfig({ isCacheFrames: true })
    expect((p as any).sectionTimer).toBeNull()
    expect(raf.size).toBe(0)

    // Time passing while invisible must NOT advance frames
    await tick(1000)
    expect(p.currentFrame).toBe(3)

    // New observer notifies visible -> resumes from frame 3 with preserved 50ms remainder
    observers.at(-1).notify(true)
    await settle()
    await tick(49)
    expect(p.currentFrame).toBe(3)
    await tick(1)
    expect(p.currentFrame).toBe(4)

    // Switching out of automatic section halts timer and detaches visibility listener
    p.setConfig({ loop: 1 })
    expect((p as any).sectionTimer).toBeNull()
    p.destroy()
  })

  it('does not auto-start runSection() when setConfig() transitions from explicit playback back to automatic mode', async () => {
    const { p, observers, listeners, settle } = await setup()
    p.setConfig({ loop: 1 })
    p.start()
    await settle()
    expect((p as any).animator.isRunning).toBe(true)

    // Calling setConfig({ isCacheFrames: true }) resets loop to 0 (prevAutomatic: false -> automatic: true)
    p.setConfig({ isCacheFrames: true })
    expect((p as any).sectionTimer).toBeNull()
    expect(listeners.get('visibilitychange')?.size ?? 0).toBe(0)

    // Even after the new IntersectionObserver notifies visible, runSection must NOT start without start()/resume()
    observers.at(-1).notify(true)
    await settle()
    expect((p as any).sectionTimer).toBeNull()
    expect(listeners.get('visibilitychange')?.size ?? 0).toBe(0)

    // Also cancels a pending explicit prepareIntro() when transitioning to automatic mode
    p.stop()
    let resolveIntro!: (v: any) => void
    assets.loadIntro.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveIntro = resolve
        })
    )
    p.setConfig({ loop: 1 })
    p.start()
    await settle()
    p.setConfig({ isCacheFrames: false })
    resolveIntro(makeVideo())
    await settle()
    expect((p as any).animator.isRunning).toBe(false)
    expect((p as any).sectionTimer).toBeNull()
    p.destroy()
  })

  it('cancels and disposes an in-flight intro when setConfig() switches sectionMode to "loop-only"', async () => {
    const { p, r, observers, settle } = await setup({ sectionMode: 'auto' })
    let resolveIntro!: (v: any) => void
    assets.loadIntro.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveIntro = resolve
        })
    )

    observers.at(-1).notify(true)
    p.start()
    await settle()
    expect(assets.loadIntro).toHaveBeenCalledOnce()

    // Switch to 'loop-only' while intro load is still in-flight
    p.setConfig({ sectionMode: 'loop-only' })
    const lateIntro = makeVideo()
    resolveIntro(lateIntro)
    await settle()

    // Late-resolving intro must be disposed, not leaked onto Player
    expect(assets.disposeIntro).toHaveBeenCalledWith(lateIntro)
    expect((p as any).intro).toBeNull()
    expect((p as any).introRenderer).toBeNull()

    // Once new observer notifies visible, Player loops directly from cut=20
    observers.at(-1).notify(true)
    await settle()
    expect(p.currentFrame).toBe(20)
    expect(r.drawFrame).toHaveBeenLastCalledWith(20)
    expect(assets.loadIntro).toHaveBeenCalledOnce()
    p.destroy()
  })
})

describe('reportError globalThis compatibility', () => {
  it('uses window.reportError when globalThis does not exist', async () => {
    const { p, observers, win, settle } = await setup()
    const windowReport = vi.fn()
    win.reportError = windowReport

    const boom = new Error('callback boom')
    p.onProcess = () => {
      throw boom
    }
    const realGlobal = globalThis
    const descriptor = Object.getOwnPropertyDescriptor(realGlobal, 'globalThis')
    try {
      delete (realGlobal as any).globalThis
      observers.at(-1).notify(true)
      p.start()
      await settle()
    } finally {
      if (descriptor) {
        Object.defineProperty(realGlobal, 'globalThis', descriptor)
      }
    }

    expect(windowReport).toHaveBeenCalledOnce()
    expect(windowReport).toHaveBeenCalledWith(boom)
    p.destroy()
  })

  it('falls back to setTimeout when neither globalThis nor window.reportError exists', async () => {
    const { p, observers, settle } = await setup()
    const scheduled: Array<() => void> = []
    vi.stubGlobal('setTimeout', (fn: () => void) => {
      scheduled.push(fn)
      return 1
    })

    const boom = new Error('safari 11 boom')
    p.onProcess = () => {
      throw boom
    }
    const realGlobal = globalThis
    const descriptor = Object.getOwnPropertyDescriptor(realGlobal, 'globalThis')
    try {
      delete (realGlobal as any).globalThis
      observers.at(-1).notify(true)
      p.start()
      await settle()
    } finally {
      if (descriptor) {
        Object.defineProperty(realGlobal, 'globalThis', descriptor)
      }
    }

    expect(scheduled).toHaveLength(1)
    expect(() => scheduled[0]()).toThrow(boom)
    p.destroy()
  })
})

describe('Player cleanup & timing edge cases', () => {
  it('does not attach visibilitychange listener for ordinary SVGA Players', async () => {
    const { p, doc, listeners } = await setup({ mount: false })
    expect(doc.addEventListener).not.toHaveBeenCalled()

    await p.mount(makeOrdinaryVideo())
    expect(doc.addEventListener).not.toHaveBeenCalled()

    p.start()
    p.pause()
    p.stop()
    expect(doc.addEventListener).not.toHaveBeenCalled()
    expect(listeners.get('visibilitychange')?.size ?? 0).toBe(0)
    // Intentionally omit destroy() to mirror callers that forget destroy on ordinary SVGAs
  })

  it('attaches visibilitychange only during active sectioned playback and detaches on pause/remount/destroy', async () => {
    const { p, doc, listeners, observers, settle } = await setup()
    // Not attached after constructor or mount before start
    expect(doc.addEventListener).not.toHaveBeenCalled()

    observers.at(-1).notify(true)
    p.start()
    await settle()
    expect(listeners.get('visibilitychange')?.size).toBe(1)

    p.pause()
    expect(listeners.get('visibilitychange')?.size).toBe(0)

    p.resume()
    await settle()
    expect(listeners.get('visibilitychange')?.size).toBe(1)

    // Mounting an ordinary video detaches the listener
    await p.mount(makeOrdinaryVideo())
    expect(listeners.get('visibilitychange')?.size).toBe(0)

    p.destroy()
  })

  it('destroys main renderer before disposing intro bitmaps on both mount() and destroy()', async () => {
    const order: string[] = []
    const { p, r, video, observers, settle } = await setup({ fork: false })
    r.destroy.mockImplementation(() => order.push('renderer.destroy'))
    assets.disposeIntro.mockImplementation(() => order.push('disposeIntro'))

    observers.at(-1).notify(true)
    p.start()
    await settle()

    // Re-mounting a different video must destroy main renderer before disposeIntro
    await p.mount(makeVideo({ sourceUrl: 'second.svga' }))
    expect(order).toEqual(['renderer.destroy', 'disposeIntro'])

    order.length = 0
    observers.at(-1).notify(true)
    p.start()
    await settle()

    // destroy() must also destroy main renderer before disposeIntro
    p.destroy()
    expect(order).toEqual(['renderer.destroy', 'disposeIntro'])
  })

  it('closes ImageBitmap entries in cacheFrames when releaseIntro() runs', async () => {
    const { p, observers, tick, settle } = await setup()
    observers.at(-1).notify(true)
    p.start()
    await settle()

    const introBitmap0 = { close: vi.fn(), width: 1, height: 1 }
    const introBitmap19 = { close: vi.fn(), width: 1, height: 1 }
    const loopBitmap20 = { close: vi.fn(), width: 1, height: 1 }
    const cache = (p as any).cacheFrames
    cache[0] = introBitmap0
    cache[19] = introBitmap19
    cache[20] = loopBitmap20

    // Crossing cut=20 triggers releaseIntro()
    await tick(2000)
    expect(p.currentFrame).toBe(20)
    expect(introBitmap0.close).toHaveBeenCalledOnce()
    expect(introBitmap19.close).toHaveBeenCalledOnce()
    expect(loopBitmap20.close).not.toHaveBeenCalled()
    expect(cache[0]).toBeUndefined()
    expect(cache[19]).toBeUndefined()
    expect(cache[20]).toBe(loopBitmap20)

    p.destroy()
    expect(loopBitmap20.close).toHaveBeenCalledOnce()
  })

  it('resets sectionRemainder when jumping from < cut to cut so frame cut holds a full interval', async () => {
    const { p, observers, SVGAConfig, tick, settle } = await setup()
    observers.at(-1).notify(true)
    p.start()
    await settle()

    // Advance to frame 3 with 50ms remainder (350ms at 10fps)
    await tick(350)
    expect(p.currentFrame).toBe(3)
    p.pause()

    // Disable intro during pause and resume -> jumps from 3 to cut=20
    SVGAConfig.enableIntroAnimation = false
    p.resume()
    await settle()
    expect(p.currentFrame).toBe(20)
    expect(assets.disposeIntro).toHaveBeenCalledOnce()

    // Frame 20 must hold its full 100ms interval (NOT 50ms from frame 3!)
    await tick(50)
    expect(p.currentFrame).toBe(20)
    await tick(49)
    expect(p.currentFrame).toBe(20)
    await tick(1)
    expect(p.currentFrame).toBe(21)

    p.destroy()
  })
})
