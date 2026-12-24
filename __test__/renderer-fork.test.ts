import { afterEach, describe, expect, it, vi } from 'vitest'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.doUnmock('../src/player/renderers/webgl/shared-context')
  vi.resetModules()
})

describe('intro renderers', () => {
  it('forks the same renderer subclass', async () => {
    const { CanvasRenderer } = await import('../src/player/renderers/canvas')
    const { WebGLRenderer } = await import('../src/player/renderers/webgl')
    class BusinessCanvas extends CanvasRenderer {}
    class BusinessWebGL extends WebGLRenderer {}
    expect(new BusinessCanvas().fork()).toBeInstanceOf(BusinessCanvas)
    expect(new BusinessWebGL().fork()).toBeInstanceOf(BusinessWebGL)
  })

  it('gives WebGL the Player elements instead of the intro entity maps', async () => {
    const shared = {
      register: vi.fn(),
      unregister: vi.fn(),
      renderFrame: vi.fn()
    }
    vi.doMock('../src/player/renderers/webgl/shared-context', () => ({
      SharedWebGLRenderer: { getInstance: () => shared }
    }))
    class Canvas {}
    vi.stubGlobal('HTMLCanvasElement', Canvas)
    const { WebGLRenderer } = await import('../src/player/renderers/webgl')
    const replaceElements = { avatar: {} as any }
    const dynamicElements = { name: {} as any }
    // A parsed intro entity has its own, empty element maps.
    const intro = { replaceElements: {}, dynamicElements: {} } as any
    await new WebGLRenderer().fork().init({
      canvas: new Canvas() as any,
      videoEntity: intro,
      bitmapsCache: {},
      replaceElements,
      dynamicElements
    })
    expect(shared.register.mock.calls[0][4]).toMatchObject({
      replaceElements,
      dynamicElements
    })
  })
})
