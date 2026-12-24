import { readFileSync } from 'node:fs'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SectionSource } from '../src/parser/sections'
import type { Video } from '../src/types'

const data = new Uint8Array(
  readFileSync(new URL('./svga/headframe_00000.svga', import.meta.url))
)
const flush = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve()
}
const video = (sections?: SectionSource): Video => ({
  version: '2',
  size: { width: 1, height: 1 },
  fps: 10,
  frames: 40,
  images: {},
  replaceElements: {},
  dynamicElements: {},
  sprites: [],
  sections
})

class FakeWorker {
  static instances: FakeWorker[] = []
  onmessage: ((event: MessageEvent<unknown>) => void) | null = null
  onerror: unknown = null
  onmessageerror: unknown = null
  readonly requests: any[] = []
  readonly terminate = vi.fn()
  constructor(readonly url: string | URL) {
    FakeWorker.instances.push(this)
  }
  postMessage(request: unknown): void {
    this.requests.push(request)
  }
  respond(index: number, data: Record<string, unknown>): void {
    const requestId = this.requests[index].requestId
    this.onmessage?.({ data: { requestId, ok: true, ...data } } as MessageEvent)
  }
}

async function section(): Promise<{ source: SectionSource; keys: string[] }> {
  const { parseBufferWithCore } = await import('../src/parser/core')
  const loop = await parseBufferWithCore(data, {
    isDisableImageBitmapShim: true
  })
  return { source: loop.sections!, keys: Object.keys(loop.images) }
}

beforeEach(() => {
  vi.resetModules()
  FakeWorker.instances = []
  vi.stubGlobal('Worker', FakeWorker)
  vi.stubGlobal('location', { hostname: 'localhost' })
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('intro Worker routing', () => {
  async function loadOwned() {
    const { Parser, parseIntro } = await import('../src/parser')
    const { source, keys } = await section()
    const parser = new Parser()
    const loading = parser.load('https://example.com/a.svga')
    await flush()
    const worker = FakeWorker.instances[0]
    worker.respond(0, { video: video(source) })
    const loaded = await loading
    return { parser, parseIntro, worker, source: loaded.sections!, keys }
  }

  it('sends an intro to the Worker that parsed its loop and trims the main-thread source', async () => {
    const { parseIntro, worker, source, keys } = await loadOwned()
    const intro = video()
    const result = parseIntro(source, keys)
    await flush()
    expect(worker.requests[1]).toMatchObject({ kind: 'section', shared: keys })
    expect(worker.requests[1].source).toBe(source)
    worker.respond(1, { video: intro, trimmed: true })
    await expect(result).resolves.toBe(intro)
    expect(source.tail).toBe(true)
    expect(source.data.length).toBe(data.length - source.metadata.spritesOffset)
  })

  it('moves intros to an idle-released fallback Worker once the owner is destroyed', async () => {
    const { parser, parseIntro, worker, source, keys } = await loadOwned()
    vi.useFakeTimers()
    // Destroying the owner mid-request retries on the fallback Worker.
    const result = parseIntro(source, keys)
    await flush()
    parser.destroy()
    await flush()
    expect(worker.terminate).toHaveBeenCalled()
    const fallback = FakeWorker.instances[1]
    expect(fallback.requests[0]).toMatchObject({ kind: 'section' })
    const intro = video()
    fallback.respond(0, { video: intro })
    await expect(result).resolves.toBe(intro)
    const next = parseIntro(source, keys)
    await flush()
    expect(FakeWorker.instances).toHaveLength(2)
    fallback.respond(1, { video: intro })
    await next
    vi.advanceTimersByTime(9999)
    expect(fallback.terminate).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(fallback.terminate).toHaveBeenCalledOnce()
  })

  it('keeps intros on the main thread when the loop was not parsed in a Worker', async () => {
    const { parseIntro } = await import('../src/parser')
    const { source, keys } = await section()
    const intro = await parseIntro(source, keys)
    expect(FakeWorker.instances).toHaveLength(0)
    expect(Object.keys(intro.images)).toHaveLength(20)
    expect(source.tail).toBe(true)
  })

  it('parses section requests in the Worker entry and reports a verified seek', async () => {
    const { source, keys } = await section()
    const responses: any[] = []
    const scope = {
      onmessage: undefined as
        | undefined
        | ((event: { data: unknown }) => Promise<void>),
      postMessage: vi.fn((response: unknown) => responses.push(response))
    }
    vi.stubGlobal('self', scope)
    await import('../src/parser/index')
    // postMessage would copy the source; the Worker trims only its own copy.
    const copy = { ...source, data: source.data.slice() }
    await scope.onmessage!({
      data: { requestId: 3, kind: 'section', source: copy, shared: keys }
    })
    expect(responses[0]).toMatchObject({
      requestId: 3,
      ok: true,
      trimmed: true
    })
    expect(Object.keys(responses[0].video.images)).toHaveLength(20)
    expect(source.tail).toBeUndefined()
  })
})
