import type { Video } from '../types'
import type { SectionSource } from './sections'

export interface ParserWorkerLoadRequest {
  requestId: number
  kind?: undefined
  url: string
  options: {
    isDisableImageBitmapShim: boolean
    maxImageDecodeConcurrency?: number
  }
}

/** Reloads one Player's intro from a copy of the main thread's section source. */
export interface ParserWorkerSectionRequest {
  requestId: number
  kind: 'section'
  source: SectionSource
  /** Image keys the loop entity already decoded. */
  shared: string[]
}

export type ParserWorkerRequest =
  | ParserWorkerLoadRequest
  | ParserWorkerSectionRequest

export type ParserWorkerResponse =
  | {
      requestId: number
      ok: true
      video: Video
      /** A section read verified its seek, so the sender may trim its own source. */
      trimmed?: true
    }
  | {
      requestId: number
      ok: false
      failureKind: 'parse' | 'channel'
      error: string
    }
