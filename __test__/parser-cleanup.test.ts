import { readFileSync } from 'node:fs'
import { afterEach, describe, expect, it, vi } from 'vitest'

const imageFixtureBuffer = readFileSync(
  new URL('./svga/dragon.svga', import.meta.url)
)

class FakeXMLHttpRequest {
  public response: ArrayBuffer | undefined
  public status = 200
  public statusText = 'OK'
  public responseType: XMLHttpRequestResponseType = ''
  public onloadend: ((event: ProgressEvent) => void) | null = null

  open(): void {}

  send(): void {
    this.response = imageFixtureBuffer.buffer.slice(
      imageFixtureBuffer.byteOffset,
      imageFixtureBuffer.byteOffset + imageFixtureBuffer.byteLength
    )
    this.onloadend?.({} as ProgressEvent)
  }
}

class FakeImageBitmap {
  public closed = false
  public readonly close = vi.fn(() => {
    this.closed = true
  })
}

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe('parser ImageBitmap cleanup', () => {
  afterEach(() => {
    vi.doUnmock('../src/wasm-parser/wasm-loader')
    vi.resetModules()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  describe('Worker postMessage failure cleanup', () => {
    it('closes all decoded ImageBitmaps before posting channelFailure on postMessage error', async () => {
      const bitmaps: FakeImageBitmap[] = []
      let closedCountAtChannelFailure = -1
      const responses: Array<{ response: any; transfers?: Transferable[] }> = []

      const workerScope = {
        onmessage: undefined as
          | ((event: { data: Record<string, unknown> }) => Promise<void>)
          | undefined,
        postMessage: vi.fn((response: any, transfers?: Transferable[]) => {
          responses.push({ response, transfers })
          if (response.ok) {
            throw new Error('DataCloneError')
          }
          closedCountAtChannelFailure = bitmaps.filter((b) => b.closed).length
        })
      }

      vi.stubGlobal('self', workerScope)
      vi.stubGlobal('XMLHttpRequest', FakeXMLHttpRequest)
      vi.stubGlobal('ImageBitmap', FakeImageBitmap)
      vi.stubGlobal(
        'createImageBitmap',
        vi.fn(async () => {
          const bitmap = new FakeImageBitmap()
          bitmaps.push(bitmap)
          return bitmap
        })
      )

      await import('../src/parser/index')
      await workerScope.onmessage?.({
        data: {
          requestId: 11,
          url: 'https://example.com/dragon.svga',
          options: { isDisableImageBitmapShim: false }
        }
      })

      expect(bitmaps.length).toBeGreaterThan(0)
      expect(responses).toHaveLength(2)
      expect(responses[0].transfers).toEqual(bitmaps)
      expect(closedCountAtChannelFailure).toBe(bitmaps.length)
      for (const bitmap of bitmaps) {
        expect(bitmap.close).toHaveBeenCalledTimes(1)
      }
      expect(responses[1].response).toEqual({
        requestId: 11,
        ok: false,
        failureKind: 'channel',
        error: '[SVGA Parser Channel Error] DataCloneError'
      })
    })

    it('still closes remaining bitmaps and posts channelFailure when a bitmap close() throws', async () => {
      const bitmaps: FakeImageBitmap[] = []
      const responses: any[] = []

      const workerScope = {
        onmessage: undefined as
          | ((event: { data: Record<string, unknown> }) => Promise<void>)
          | undefined,
        postMessage: vi.fn((response: any) => {
          responses.push(response)
          if (response.ok) {
            throw new Error('DataCloneError')
          }
        })
      }

      vi.stubGlobal('self', workerScope)
      vi.stubGlobal('XMLHttpRequest', FakeXMLHttpRequest)
      vi.stubGlobal('ImageBitmap', FakeImageBitmap)
      vi.stubGlobal(
        'createImageBitmap',
        vi.fn(async () => {
          const bitmap = new FakeImageBitmap()
          if (bitmaps.length === 0) {
            bitmap.close.mockImplementation(() => {
              throw new Error('Already detached')
            })
          }
          bitmaps.push(bitmap)
          return bitmap
        })
      )

      await import('../src/parser/index')
      await expect(
        workerScope.onmessage?.({
          data: {
            requestId: 12,
            url: 'https://example.com/dragon.svga',
            options: { isDisableImageBitmapShim: false }
          }
        })
      ).resolves.toBeUndefined()

      expect(bitmaps.length).toBeGreaterThan(1)
      expect(bitmaps[0].close).toHaveBeenCalledTimes(1)
      for (const bitmap of bitmaps.slice(1)) {
        expect(bitmap.close).toHaveBeenCalledTimes(1)
        expect(bitmap.closed).toBe(true)
      }
      expect(responses).toHaveLength(2)
      expect(responses[1]).toEqual({
        requestId: 12,
        ok: false,
        failureKind: 'channel',
        error: '[SVGA Parser Channel Error] DataCloneError'
      })
    })
  })

  describe('WasmParser.decodeDocument concurrent failure cleanup', () => {
    it('closes already-stored and late-resolving bitmaps, skips queued keys, and frees doc', async () => {
      const free = vi.fn()
      const releaseImages = vi.fn()
      const rawImages: Record<string, Uint8Array> = {
        img1: new Uint8Array([1]),
        img2: new Uint8Array([2]),
        img3: new Uint8Array([3]),
        img4: new Uint8Array([4])
      }

      class FakeSvgaDocument {
        version = '2.0'
        width = 100
        height = 100
        fps = 20
        frames = 10
        sprite_count = 0
        free = free
        release_images = releaseImages
        get_images = () => rawImages
        get_sprite_image_key = () => ''
        get_sprite_frame_count = () => 0
      }

      vi.doMock('../src/wasm-parser/wasm-loader', () => ({
        initWasm: vi.fn(async () => undefined),
        wasm: {
          init: vi.fn(),
          SvgaDocument: FakeSvgaDocument,
          wasm_memory: () => new WebAssembly.Memory({ initial: 1 }),
          raw_frame_size: () => 64,
          raw_shape_size: () => 64,
          raw_style_size: () => 64,
          get_frames_ptr: () => 0,
          get_shapes_ptr: () => 0,
          get_styles_ptr: () => 0,
          get_strings_ptr: () => 0,
          get_floats_ptr: () => 0,
          clear_frame_arena: vi.fn()
        }
      }))

      const bitmap1 = new FakeImageBitmap()
      const bitmap2 = new FakeImageBitmap()
      const slowBitmap = createDeferred<FakeImageBitmap>()
      let decodeCall = 0
      const createBitmapMock = vi.fn(() => {
        decodeCall += 1
        if (decodeCall === 1) return Promise.resolve(bitmap1)
        if (decodeCall === 2) return slowBitmap.promise
        return Promise.reject(new Error('decode failed'))
      })
      const btoaMock = vi.fn(() => {
        throw new Error('btoa failed')
      })

      vi.stubGlobal('createImageBitmap', createBitmapMock)
      vi.stubGlobal('btoa', btoaMock)

      const { WasmParser } = await import('../src/wasm-parser')
      const { setLogLevel } = await import('../src/logger')
      setLogLevel('none')
      const parser = new WasmParser()
      await parser.init()

      const result = await parser.parseWithWasm(new ArrayBuffer(8), 'test', {
        maxImageDecodeConcurrency: 2
      })

      expect(result).toBeNull()
      expect(releaseImages).toHaveBeenCalledTimes(1)
      expect(bitmap1.close).toHaveBeenCalledTimes(1)
      expect(free).toHaveBeenCalledTimes(1)
      expect(bitmap2.close).not.toHaveBeenCalled()

      // Resolve the in-flight decode after decodeDocument already failed.
      slowBitmap.resolve(bitmap2)
      await new Promise((resolve) => setTimeout(resolve, 0))

      expect(bitmap2.close).toHaveBeenCalledTimes(1)
      // img4 must be skipped once failed === true.
      expect(createBitmapMock).toHaveBeenCalledTimes(3)
      expect(btoaMock).toHaveBeenCalledTimes(1)
    })

    it('skips fallback work when an in-flight createImageBitmap rejects after failure', async () => {
      const free = vi.fn()
      const rawImages: Record<string, Uint8Array> = {
        img1: new Uint8Array([1]),
        img2: new Uint8Array([2]),
        img3: new Uint8Array([3])
      }

      class FakeSvgaDocument {
        version = '2.0'
        width = 100
        height = 100
        fps = 20
        frames = 10
        sprite_count = 0
        free = free
        release_images = vi.fn()
        get_images = () => rawImages
        get_sprite_image_key = () => ''
        get_sprite_frame_count = () => 0
      }

      vi.doMock('../src/wasm-parser/wasm-loader', () => ({
        initWasm: vi.fn(async () => undefined),
        wasm: {
          init: vi.fn(),
          SvgaDocument: FakeSvgaDocument,
          wasm_memory: () => new WebAssembly.Memory({ initial: 1 }),
          raw_frame_size: () => 64,
          raw_shape_size: () => 64,
          raw_style_size: () => 64,
          get_frames_ptr: () => 0,
          get_shapes_ptr: () => 0,
          get_styles_ptr: () => 0,
          get_strings_ptr: () => 0,
          get_floats_ptr: () => 0,
          clear_frame_arena: vi.fn()
        }
      }))

      const slowBitmap = createDeferred<FakeImageBitmap>()
      let decodeCall = 0
      const createBitmapMock = vi.fn(() => {
        decodeCall += 1
        if (decodeCall === 1) return slowBitmap.promise
        return Promise.reject(new Error('decode failed'))
      })
      const btoaMock = vi.fn(() => {
        throw new Error('btoa failed')
      })

      vi.stubGlobal('createImageBitmap', createBitmapMock)
      vi.stubGlobal('btoa', btoaMock)

      const { WasmParser } = await import('../src/wasm-parser')
      const { setLogLevel } = await import('../src/logger')
      setLogLevel('none')
      const parser = new WasmParser()
      await parser.init()

      const result = await parser.parseWithWasm(new ArrayBuffer(8), 'test', {
        maxImageDecodeConcurrency: 2
      })

      expect(result).toBeNull()
      expect(free).toHaveBeenCalledTimes(1)
      expect(btoaMock).toHaveBeenCalledTimes(1)

      // Rejecting after failure should return early without falling back to btoa or decoding img3.
      slowBitmap.reject(new Error('late decode rejection'))
      await new Promise((resolve) => setTimeout(resolve, 0))

      expect(btoaMock).toHaveBeenCalledTimes(1)
      expect(createBitmapMock).toHaveBeenCalledTimes(2)
    })
  })
})
