import { parseSectionWithCore, parseWithCore } from './core'
import type { ParserWorkerRequest, ParserWorkerResponse } from './protocol'
import type { Video } from '../types'

let worker: Worker

async function onmessage(event: { data: ParserWorkerRequest }): Promise<void> {
  const request = event.data
  const { requestId } = request
  let video: Video
  let trimmed = false
  try {
    if (request.kind === 'section') {
      const { source } = request
      const wasTail = !!source.tail
      video = await parseSectionWithCore(source, true, request.shared)
      trimmed = !wasTail && !!source.tail
    } else {
      video = await parseWithCore(request.url, request.options)
    }
  } catch (error) {
    let errorMessage: string = (error as any).toString()
    if (error instanceof Error) errorMessage = error.message
    const response: ParserWorkerResponse = {
      requestId,
      ok: false,
      failureKind: 'parse',
      error: `[SVGA Parser Error] ${errorMessage}`
    }
    worker.postMessage(response)
    return
  }

  const response: ParserWorkerResponse = trimmed
    ? { requestId, ok: true, video, trimmed: true }
    : { requestId, ok: true, video }
  // Keep structured-clone failures outside the parse catch above. The main
  // thread can recover this request, while a real resource error must not be
  // parsed twice by the same JS core.
  try {
    const transfers: Transferable[] = Object.values(video.images).filter(
      (image): image is ImageBitmap =>
        typeof ImageBitmap !== 'undefined' && image instanceof ImageBitmap
    )
    if (video.sections)
      transfers.push(video.sections.data.buffer as ArrayBuffer)
    worker.postMessage(response, transfers)
  } catch (error) {
    Object.values(video.images).forEach((image) => {
      if (image && typeof image !== 'string' && 'close' in image) {
        try {
          image.close()
        } catch {
          // Ignore already-detached or already-closed bitmaps
        }
      }
    })
    let errorMessage: string = (error as any).toString()
    if (error instanceof Error) errorMessage = error.message
    const channelFailure: ParserWorkerResponse = {
      requestId,
      ok: false,
      failureKind: 'channel',
      error: `[SVGA Parser Channel Error] ${errorMessage}`
    }
    worker.postMessage(channelFailure)
  }
}

// 作为 Worker 入口脚本使用
worker = self as unknown as Worker
worker.onmessage = onmessage
