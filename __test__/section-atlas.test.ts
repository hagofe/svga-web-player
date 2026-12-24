import { afterEach, expect, it, vi } from 'vitest'
import { TextureAtlas } from '../src/player/renderers/shared/texture-atlas'
afterEach(() => vi.unstubAllGlobals())
it('shares only identical bitmap objects and releases atlas storage at the final owner', () => {
  class Canvas {
    constructor(
      public width: number,
      public height: number
    ) {}
    getContext() {
      return { drawImage() {}, clearRect() {} }
    }
  }
  vi.stubGlobal('OffscreenCanvas', Canvas)
  const image = { width: 10, height: 10 } as any,
    other = { width: 10, height: 10 } as any
  const a = TextureAtlas.getOrCreate({ same: image }),
    shared = TextureAtlas.getOrCreate({ same: image }),
    b = TextureAtlas.getOrCreate({ same: other })
  expect(a).toBe(shared)
  expect(a).not.toBe(b)
  a.release()
  expect(a.canvas.width).toBeGreaterThan(0)
  shared.release()
  expect(a.canvas.width).toBe(0)
  b.release()
})
