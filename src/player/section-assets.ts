import type { RawImages, Video, BitmapsCache } from '../types'
import { introParseQueue } from '../utils/global-queue'

/**
 * Parses one Player's private intro. Requests share an app-wide queue; a source
 * whose loop was parsed in a Worker goes back to a Worker, while WASM sources stay
 * on the main thread like their loop parse. Resolves null when `cancelled()`
 * reports the request obsolete before its turn in the queue.
 */
export function loadIntro(
  video: Video,
  cancelled: () => boolean = () => false
): Promise<Video | null> {
  const source = video.sections!
  const shared = Object.keys(video.images)
  return introParseQueue.add(async () => {
    if (cancelled()) return null
    if (source.backend === 'wasm') {
      const { getWasmParser } = await import('../wasm-parser')
      return getWasmParser().parseSection(source, true, shared)
    }
    const { parseIntro } = await import('../parser')
    return parseIntro(source, shared)
  })
}

export async function loadBitmaps(images: RawImages): Promise<BitmapsCache> {
  const cache: BitmapsCache = {}
  await Promise.all(
    Object.entries(images).map(async ([key, image]) => {
      if (typeof image !== 'string') {
        cache[key] = image
        return
      }
      cache[key] = await new Promise<HTMLImageElement>((resolve, reject) => {
        const img = new Image()
        img.onload = () => resolve(img)
        img.onerror = () =>
          reject(new Error(`Cannot decode SVGA image: ${key}`))
        img.src = 'data:image/png;base64,' + image
      })
    })
  )
  return cache
}

/** Only for privately owned intro entities, never for shared loop images. */
export function disposeIntro(video: Video): void {
  Object.values(video.images).forEach((image) => {
    if (typeof image !== 'string' && 'close' in image) image.close()
  })
  video.destroy?.()
  video.images = {}
  video.sprites = []
}
