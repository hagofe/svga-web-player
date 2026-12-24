import { afterEach, describe, expect, it, vi } from 'vitest'
const assets = vi.hoisted(() => ({
  loadIntro: vi.fn(),
  disposeIntro: vi.fn(),
  loadBitmaps: vi.fn(async () => ({}))
}))
vi.mock('../src/player/section-assets', () => assets)
class Canvas {
  width = 0
  height = 0
  dataset = {}
}
const makeVideo = () => ({
  version: '2',
  size: { width: 1, height: 1 },
  fps: 10,
  frames: 40,
  images: {},
  sprites: [],
  dynamicElements: {},
  replaceElements: {},
  loopStartFrame: 20,
  sections: {} as any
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
async function setup({ fork = true } = {}) {
  vi.resetModules()
  let now = 0,
    next = 0
  const raf = new Map<number, FrameRequestCallback>(),
    observers: any[] = []
  const events: Record<string, () => void> = {}
  class Observer {
    constructor(readonly callback: any) {
      observers.push(this)
    }
    observe() {}
    disconnect() {}
    notify(visible: boolean) {
      this.callback([{ intersectionRatio: visible ? 1 : 0 }])
    }
  }
  const doc = {
    hidden: false,
    createElement: () => new Canvas(),
    addEventListener: (name: string, cb: () => void) => {
      events[name] = cb
    },
    removeEventListener: vi.fn()
  }
  vi.stubGlobal('document', doc)
  vi.stubGlobal('HTMLCanvasElement', Canvas)
  vi.stubGlobal('IntersectionObserver', Observer)
  vi.stubGlobal('window', {
    IntersectionObserver: Observer,
    requestAnimationFrame: (cb: FrameRequestCallback) => {
      raf.set(++next, cb)
      return next
    },
    cancelAnimationFrame: (id: number) => raf.delete(id)
  })
  vi.stubGlobal('performance', { now: () => now })
  const { Player } = await import('../src/player')
  const { SVGAConfig } = await import('../src/config')
  assets.loadIntro.mockImplementation(async () => makeVideo())
  assets.disposeIntro.mockClear()
  const r = renderer(fork),
    p = new Player({ container: new Canvas() as any, renderers: [r] })
  const video = makeVideo()
  await p.mount(video)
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
    events,
    tick,
    settle
  }
}
afterEach(() => {
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})
describe('automatic two-stage Player', () => {
  it('waits for visibility, draws frame zero, releases private intro and keeps full frame intervals', async () => {
    const { p, r, observers, tick, settle } = await setup()
    p.start()
    await settle()
    expect(assets.loadIntro).not.toHaveBeenCalled()
    observers.at(-1).notify(true)
    await settle()
    const introRenderer = r.fork.mock.results[0].value
    expect(introRenderer.drawFrame).toHaveBeenLastCalledWith(0)
    await tick(1900)
    expect(p.currentFrame).toBe(19)
    await tick(99)
    expect(p.currentFrame).toBe(19)
    await tick(1)
    expect(p.currentFrame).toBe(20)
    expect(introRenderer.destroy).toHaveBeenCalledOnce()
    expect(assets.disposeIntro).toHaveBeenCalledOnce()
    await tick(1900)
    expect(p.currentFrame).toBe(39)
    await tick(100)
    expect(p.currentFrame).toBe(20)
    p.destroy()
  })
  it('preserves pause subframes, visibility position, and completion across rebind', async () => {
    const { p, video, observers, doc, events, tick, settle } = await setup()
    observers.at(-1).notify(true)
    p.start()
    await settle()
    await tick(350)
    expect(p.currentFrame).toBe(3)
    p.pause()
    await tick(500)
    p.resume()
    await settle()
    await tick(49)
    expect(p.currentFrame).toBe(3)
    await tick(1)
    expect(p.currentFrame).toBe(4)
    doc.hidden = true
    events.visibilitychange()
    await tick(500)
    doc.hidden = false
    events.visibilitychange()
    await settle()
    expect(p.currentFrame).toBe(4)
    await tick(2000)
    expect(p.currentFrame).toBeGreaterThanOrEqual(20)
    await p.mount(video)
    observers.at(-1).notify(true)
    p.start()
    await settle()
    expect(p.currentFrame).toBeGreaterThanOrEqual(20)
    p.destroy()
  })
  it('honors the global switch without intro decode and keeps independent viewers', async () => {
    const { p, r, Player, video, observers, SVGAConfig, settle, tick } =
      await setup()
    SVGAConfig.enableIntroAnimation = false
    observers.at(-1).notify(true)
    p.start()
    await settle()
    expect(p.currentFrame).toBe(20)
    expect(assets.loadIntro).not.toHaveBeenCalled()
    SVGAConfig.enableIntroAnimation = true
    const second = new Player({
      container: new Canvas() as any,
      renderers: [renderer()]
    })
    await second.mount(video)
    observers.at(-1).notify(true)
    second.start()
    await settle()
    expect(second.currentFrame).toBe(0)
    await tick(300)
    expect(p.currentFrame).toBe(23)
    expect(second.currentFrame).toBe(3)
    second.destroy()
    expect(r.destroy).not.toHaveBeenCalled()
    p.destroy()
  })
  it('releases a loaded intro when the global switch is disabled during pause', async () => {
    const { p, observers, SVGAConfig, tick, settle } = await setup()
    observers.at(-1).notify(true)
    p.start()
    await settle()
    await tick(300)
    p.pause()
    SVGAConfig.enableIntroAnimation = false
    p.resume()
    await settle()
    expect(p.currentFrame).toBe(20)
    expect(assets.disposeIntro).toHaveBeenCalledOnce()
    p.destroy()
  })

  it('falls back to the prepared loop on intro failure', async () => {
    const { p, observers, settle } = await setup()
    assets.loadIntro.mockRejectedValue(new Error('broken intro'))
    observers.at(-1).notify(true)
    p.start()
    await settle()
    expect(p.currentFrame).toBe(20)
    p.destroy()
  })

  it('cancels late intro publication after destroy', async () => {
    const { p, observers, settle } = await setup()
    let resolve!: (v: any) => void
    assets.loadIntro.mockImplementation(
      () =>
        new Promise((r) => {
          resolve = r
        })
    )
    observers.at(-1).notify(true)
    p.start()
    await settle()
    p.destroy()
    const intro = makeVideo()
    resolve(intro)
    await settle()
    expect(assets.disposeIntro).toHaveBeenCalledWith(intro)
  })
  it('reports a throwing first frame without retrying it or skipping the intro', async () => {
    const { p, r, observers, settle, tick } = await setup()
    const reported = vi.fn()
    vi.stubGlobal('reportError', reported)
    let calls = 0
    p.onProcess = () => {
      calls++
      if (calls === 1) throw new Error('business callback')
    }
    observers.at(-1).notify(true)
    p.start()
    await settle()
    expect(calls).toBe(1)
    expect(reported).toHaveBeenCalledOnce()
    expect(assets.loadIntro).toHaveBeenCalledOnce()
    expect(p.currentFrame).toBe(0)
    expect(r.fork.mock.results[0].value.destroy).not.toHaveBeenCalled()
    // No stale timer is left behind: a visibility change resumes the same frame.
    observers.at(-1).notify(true)
    await settle()
    await tick(100)
    expect(calls).toBe(3)
    expect(p.currentFrame).toBe(1)
    p.destroy()
  })

  it('keeps a pending mount when stop() runs before it settles', async () => {
    const { p, r, video, observers, settle } = await setup()
    let release!: (value: {}) => void
    assets.loadBitmaps.mockImplementationOnce(
      () => new Promise((resolve) => (release = resolve))
    )
    const mounting = p.mount({ ...video, sourceUrl: 'other.svga' })
    p.stop()
    release({})
    await mounting
    expect((p as any).renderer).toBe(r)
    observers.at(-1).notify(true)
    p.start()
    await settle()
    expect(r.fork.mock.results[0].value.drawFrame).toHaveBeenLastCalledWith(0)
    p.destroy()
  })

  it('waits for a pending mount before preparing the intro', async () => {
    const { p, r, video, observers, settle } = await setup()
    let release!: (value: {}) => void
    assets.loadBitmaps.mockImplementationOnce(
      () => new Promise((resolve) => (release = resolve))
    )
    const mounting = p.mount({ ...video, sourceUrl: 'next.svga' })
    observers.at(-1).notify(true)
    p.start()
    await settle()
    expect(assets.loadIntro).not.toHaveBeenCalled()
    release({})
    await mounting
    await settle()
    expect(assets.loadIntro).toHaveBeenCalledOnce()
    expect(r.fork.mock.results[0].value.drawFrame).toHaveBeenLastCalledWith(0)
    p.destroy()
  })

  it('reuses the parsed intro when the same content is mounted again mid-intro', async () => {
    const { p, r, video, observers, settle, tick } = await setup()
    observers.at(-1).notify(true)
    p.start()
    await settle()
    await tick(500)
    expect(p.currentFrame).toBe(5)
    const first = r.fork.mock.results[0].value
    await p.mount(video)
    expect(first.destroy).toHaveBeenCalledOnce()
    observers.at(-1).notify(true)
    p.resume()
    await settle()
    expect(assets.loadIntro).toHaveBeenCalledOnce()
    expect(assets.disposeIntro).not.toHaveBeenCalled()
    expect(r.fork.mock.results[1].value.drawFrame).toHaveBeenLastCalledWith(5)
    p.destroy()
    expect(assets.disposeIntro).toHaveBeenCalledOnce()
  })

  it('keeps the combined intro of a renderer without fork when stop() lands during its init', async () => {
    const { p, r, observers, settle } = await setup({ fork: false })
    let release!: () => void
    r.init.mockImplementationOnce(
      () => new Promise<void>((resolve) => (release = resolve))
    )
    observers.at(-1).notify(true)
    p.start()
    await settle()
    p.stop()
    release()
    await settle()
    // The live renderer draws the combined timeline, so its intro must stay open.
    expect(assets.disposeIntro).not.toHaveBeenCalled()
    p.start()
    await settle()
    expect(assets.loadIntro).toHaveBeenCalledOnce()
    expect(r.drawFrame).toHaveBeenLastCalledWith(0)
    p.destroy()
    expect(assets.disposeIntro).toHaveBeenCalledOnce()
  })

  it('loads the intro for explicit playback only when the range reaches it', async () => {
    const { p, settle } = await setup()
    p.setConfig({ startFrame: 20, endFrame: 39, loop: false } as any)
    p.start()
    await settle()
    expect(assets.loadIntro).not.toHaveBeenCalled()
    expect((p as any).animator.isRunning).toBe(true)
    p.stop()
    assets.loadIntro.mockRejectedValueOnce(new Error('broken intro'))
    p.setConfig({ loop: 1 } as any)
    p.start()
    await settle()
    expect(assets.loadIntro).toHaveBeenCalledOnce()
    // A failed intro keeps the requested range, its timing and onEnd.
    expect((p as any).animator.isRunning).toBe(true)
    p.destroy()
  })

  it('leaves explicit ranges, reverse, finite loops and business loopStartFrame on the legacy clock', async () => {
    for (const options of [
      { loop: false },
      { loop: 2 },
      { startFrame: 10 },
      { endFrame: 30 },
      { playMode: 'fallbacks' },
      { loopStartFrame: 25 }
    ]) {
      const { p, settle } = await setup()
      p.setConfig(options as any)
      p.start()
      await settle()
      expect((p as any).sectionTimer).toBeNull()
      expect((p as any).animator.isRunning).toBe(true)
      p.destroy()
    }
  })
})
