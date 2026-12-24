import { Root, Field } from 'protobufjs'
import schema from '../src/parser/svga-proto'
import { readFileSync } from 'node:fs'
import zlib from 'node:zlib'
import { describe, it, expect } from 'vitest'
import { unzlibSync, zlibSync } from 'fflate'
import { com } from '../src/parser/svga.pb.js'
import {
  probeSections,
  readSection,
  type SectionMetadata,
  type SectionSource
} from '../src/parser/sections'
import { parseBufferWithCore, parseSectionWithCore } from '../src/parser/core'
import { VideoEntity } from '../src/parser/video-entity'
import { SectionClock } from '../src/player/section-clock'
import type { Movie } from '../src/types'
const proto = com.opensource.svga.MovieEntity
const data = new Uint8Array(
  readFileSync(new URL('./svga/headframe_00000.svga', import.meta.url))
)
const opts = { isDisableImageBitmapShim: true }
const source = (
  bytes: Uint8Array,
  metadata: SectionMetadata = probeSections(bytes)!
): SectionSource => ({
  data: bytes,
  metadata,
  backend: 'js',
  disableBitmap: true
})

describe('single timeline sections', () => {
  it('preserves pixels inputs at every absolute frame through loop-only and lazy intro decode', async () => {
    const full = new VideoEntity(
      proto.decode(unzlibSync(data)) as unknown as Movie
    )
    const loop = await parseBufferWithCore(data, opts)
    expect(loop.loopStartFrame).toBe(20)
    expect(loop.frames).toBe(40)
    expect(Object.keys(loop.images)).toHaveLength(20)
    expect(loop.sprites.reduce((n, s) => n + s.frames.length, 0)).toBe(20)
    expect(loop.sections!.spriteCount).toBe(full.sprites.length)
    expect(loop.sections!.loopImages).toEqual(
      expect.arrayContaining(Object.keys(loop.images))
    )
    const keys = Object.keys(loop.images)
    const intro = await parseSectionWithCore(loop.sections!, true, keys)
    expect(Object.keys(intro.images)).toHaveLength(20)
    // The verified seek leaves only the compressed tail for later intro reloads.
    expect(loop.sections!.tail).toBe(true)
    expect(loop.sections!.data.length).toBe(
      data.length - loop.sections!.metadata.spritesOffset
    )
    const again = await parseSectionWithCore(loop.sections!, true, keys)
    expect(again.sprites).toEqual(intro.sprites)
    expect(again.images).toEqual(intro.images)
    for (let frame = 0; frame < 40; frame++) {
      const active = (frame < 20 ? intro : loop).sprites.flatMap((s) => {
        const f = s.frames[frame - (s.frameOffset ?? 0)]
        return f && f.alpha > 0 ? [[s.imageKey, f]] : []
      })
      const expected = full.sprites.flatMap((s) =>
        s.frames[frame]?.alpha > 0 ? [[s.imageKey, s.frames[frame]]] : []
      )
      expect(active).toEqual(expected)
    }
    const meta = probeSections(data)!
    expect(readSection(source(data, meta), false).inflatedBytes).toBeLessThan(
      unzlibSync(data).length * 0.6
    )
    const seek = readSection(source(data, meta), true, keys)
    const sequential = readSection(
      source(data, { ...meta, spritesOffset: 0 }),
      true,
      keys
    )
    expect(seek.seeked).toBe(true)
    expect(sequential.seeked).toBe(false)
    expect(seek.inflatedBytes).toBeLessThan(sequential.inflatedBytes)
    expect(seek.protobuf).toEqual(sequential.protobuf)
  })
  it('falls back from a broken seek hint and keeps plain/invalid markers ordinary', () => {
    const meta = probeSections(data)!
    const broken = source(data, { ...meta, spritesOffset: 15 })
    const result = readSection(broken, true)
    expect(result.seeked).toBe(false)
    expect(broken.tail).toBeUndefined()
    expect(result.protobuf).toEqual(
      readSection(source(data, { ...meta, spritesOffset: 0 }), true).protobuf
    )
    const plain = new Uint8Array(
      readFileSync(new URL('./svga/angel.svga', import.meta.url))
    )
    expect(probeSections(plain)).toBeUndefined()
    expect(probeSections(data.subarray(0, 3))).toBeUndefined()
  })
  it('holds all frames for 100ms, including section ends and a one-frame loop', () => {
    const clock = new SectionClock(40, 20, 10)
    expect(
      Array.from({ length: 65 }, (_, i) => clock.frame(i * 100, 0))
    ).toEqual([
      ...Array.from({ length: 40 }, (_, i) => i),
      ...Array.from({ length: 25 }, (_, i) => 20 + (i % 20))
    ])
    expect(
      [1899, 1900, 1999, 2000, 3999, 4000].map((t) => clock.frame(t, 0))
    ).toEqual([18, 19, 19, 20, 39, 20])
    expect(new SectionClock(3, 2, 30).frame(9999, 0)).toBe(2)
    expect(clock.frame(300, 25)).toBe(28)
  })
})

// Minimal protobuf writer for ordered AE 1.3.0 layouts:
// params | loop images | FULL_FLUSH, sprites | FULL_FLUSH, intro-only images.
const varint = (v: number) => {
  const b: number[] = []
  do {
    const x = v % 128
    v = Math.floor(v / 128)
    b.push(x | (v ? 128 : 0))
  } while (v)
  return b
}
const cat = (...parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let i = 0
  for (const p of parts) {
    out.set(p, i)
    i += p.length
  }
  return out
}
const ld = (tag: number, v: Uint8Array) =>
  cat(new Uint8Array([...varint(tag * 8 + 2), ...varint(v.length)]), v)
const vi = (tag: number, v: number) =>
  new Uint8Array([...varint(tag * 8), ...varint(v)])
const f32 = (tag: number, v: number) => {
  const b = new Uint8Array(5)
  b[0] = tag * 8 + 5
  new DataView(b.buffer).setFloat32(1, v, true)
  return b
}
const str = (tag: number, s: string) => ld(tag, new TextEncoder().encode(s))
const rect = ld(5, cat(vi(1, 1), ld(3, cat(f32(3, 10), f32(4, 10)))))
const frame = (alpha: number, vector: boolean) =>
  cat(
    f32(1, alpha),
    ld(2, cat(f32(3, 10), f32(4, 10))),
    ...(vector ? [rect] : [])
  )
const sprite = (key: string, alphas: number[], vector = false) =>
  ld(4, cat(str(1, key), ...alphas.map((a) => ld(2, frame(a, vector)))))
const image = (key: string, bytes: Uint8Array) =>
  ld(3, cat(str(1, key), ld(2, bytes)))
const noise = (length: number, seed: number) => {
  const out = new Uint8Array(length)
  for (let i = 0, x = seed; i < length; i++) {
    x = (x * 1103515245 + 12345) >>> 0
    out[i] = x >>> 24
  }
  return out
}
const INTRO = [1, 1, 1, 0, 0, 0]
function build({ vector = false, hidden = false, big = false } = {}) {
  const loopBytes = noise(big ? 300000 : 4000, 7)
  const loopImages = cat(
    image('loopimg', loopBytes),
    // Only an intro sprite shows 'hidden', yet it is stored before the sprites.
    ...(hidden ? [image('hidden', noise(4000, 11))] : [])
  )
  const sprites = cat(
    sprite('loopimg', [1, 1, 1, 1, 1, 1]),
    sprite('introimg', INTRO),
    ...(vector ? [sprite('vector_layer', INTRO, true)] : []),
    ...(hidden ? [sprite('hidden', INTRO)] : [])
  )
  const introImages = image('introimg', noise(4000, 13))
  let offset = 0
  for (let i = 0; i < 5; i++) {
    const params = ld(
      2,
      cat(
        f32(1, 10),
        f32(2, 10),
        vi(3, 10),
        vi(4, 6),
        vi(100, 3),
        vi(101, 1),
        vi(102, offset)
      )
    )
    const head = cat(str(1, '2.0'), params, loopImages)
    const flush = { finishFlush: zlib.constants.Z_FULL_FLUSH }
    const part1 = zlib.deflateRawSync(head, flush)
    const part2 = zlib.deflateRawSync(sprites, flush)
    const part3 = zlib.deflateRawSync(introImages)
    if (2 + part1.length === offset) {
      const adler = zlib
        .deflateSync(cat(head, sprites, introImages))
        .subarray(-4)
      const file = cat(new Uint8Array([0x78, 0x9c]), part1, part2, part3, adler)
      return { file, loopBytes }
    }
    offset = 2 + part1.length
  }
  throw new Error('seek offset did not converge')
}
const decode = (bytes: Uint8Array) => proto.decode(bytes) as unknown as Movie

describe('ordered seek hints', () => {
  it('records the loop segment and seeks past it when the intro has vector layers', () => {
    const { file } = build({ vector: true })
    const loopSource = source(file)
    readSection(loopSource, false)
    expect(loopSource.loopImages).toEqual(['loopimg'])
    expect(loopSource.spriteCount).toBe(3)
    const seek = readSection({ ...loopSource }, true, ['loopimg'])
    const sequential = readSection(
      source(file, { ...loopSource.metadata, spritesOffset: 0 }),
      true,
      ['loopimg']
    )
    expect(seek.seeked).toBe(true)
    expect(seek.inflatedBytes).toBeLessThan(sequential.inflatedBytes)
    expect(seek.protobuf).toEqual(sequential.protobuf)
  })
  it('falls back when the seek would skip a needed image or a sprite', () => {
    const { file } = build({ hidden: true })
    const loopSource = source(file)
    readSection(loopSource, false)
    expect(loopSource.loopImages).toEqual(['loopimg', 'hidden'])
    const result = readSection({ ...loopSource }, true, ['loopimg'])
    expect(result.seeked).toBe(false)
    expect(decode(result.protobuf).images).toHaveProperty('hidden')
    const plain = source(build().file)
    readSection(plain, false)
    expect(
      readSection({ ...plain, spriteCount: 3 }, true, ['loopimg']).seeked
    ).toBe(false)
  })
  it('joins fields that span many pushes', () => {
    const { file, loopBytes } = build({ big: true })
    const loop = readSection(source(file), false)
    expect(decode(loop.protobuf).images['loopimg']).toEqual(loopBytes)
  })
  it('keeps only the compressed tail after the first verified seek', async () => {
    const { file } = build({ vector: true })
    const loop = await parseBufferWithCore(file, opts)
    const keys = Object.keys(loop.images)
    const first = await parseSectionWithCore(loop.sections!, true, keys)
    expect(loop.sections!.tail).toBe(true)
    expect(loop.sections!.data.length).toBe(
      file.length - loop.sections!.metadata.spritesOffset
    )
    const second = await parseSectionWithCore(loop.sections!, true, keys)
    expect(second.sprites).toEqual(first.sprites)
    expect(second.images).toEqual(first.images)
    expect(first.sprites.map((s) => s.imageKey)).toEqual([
      'loopimg',
      'introimg',
      'vector_layer'
    ])
    expect(Object.keys(first.images)).toEqual(['introimg'])
  })
})

// Adds a cut (MovieParams field 100) to an ordinary file: an unordered two-stage file.
function markCut(file: string) {
  const movie = unzlibSync(
    new Uint8Array(readFileSync(new URL(`./svga/${file}`, import.meta.url)))
  )
  const parts: Uint8Array[] = []
  let total = 0
  for (let i = 0; i < movie.length; ) {
    const start = i
    let key = 0
    for (let shift = 0; ; shift += 7) {
      const b = movie[i++]
      key += (b & 127) * 2 ** shift
      if (b < 128) break
    }
    let length = 0
    for (let shift = 0; ; shift += 7) {
      const b = movie[i++]
      length += (b & 127) * 2 ** shift
      if (b < 128) break
    }
    const body = movie.subarray(i, i + length)
    i += length
    if (key >>> 3 !== 2) {
      parts.push(movie.subarray(start, i))
      continue
    }
    total = (proto.decode(movie) as unknown as Movie).params.frames
    parts.push(ld(2, cat(body, vi(100, Math.floor(total / 2)))))
  }
  return { file: zlibSync(cat(...parts)), total }
}

describe('vector files across the cut', () => {
  it.each(['shape-path-undefined.svga', 'loading-1.svga'])(
    'matches a full decode at every frame of %s, KEEP shapes included',
    async (name) => {
      const { file, total } = markCut(name)
      const full = new VideoEntity(decode(unzlibSync(file)))
      const loop = await parseBufferWithCore(file, opts)
      const cut = loop.loopStartFrame!
      const intro = await parseSectionWithCore(
        loop.sections!,
        true,
        Object.keys(loop.images)
      )
      for (let frame = 0; frame < total; frame++) {
        const active = (frame < cut ? intro : loop).sprites.flatMap((s) => {
          const f = s.frames[frame - (s.frameOffset ?? 0)]
          return f && f.alpha > 0 ? [[s.imageKey, f]] : []
        })
        const expected = full.sprites.flatMap((s) =>
          s.frames[frame]?.alpha > 0 ? [[s.imageKey, s.frames[frame]]] : []
        )
        expect(active).toEqual(expected)
      }
    }
  )
})

describe('vector continuity and resource selection', () => {
  it('restores KEEP across a transparent prefix, retains clipPath and shared images', async () => {
    const root = Root.fromJSON(schema)
    root
      .lookupType('com.opensource.svga.MovieParams')
      .add(new Field('loopStartFrame', 100, 'int32'))
    const type = root.lookupType('com.opensource.svga.MovieEntity')
    const shape = {
      type: 1,
      rect: { width: 10, height: 10 },
      styles: { fill: { r: 1, g: 0, b: 0, a: 1 } }
    }
    const keep = { type: 3 }
    const movie = {
      version: '2.0',
      params: {
        fps: 10,
        frames: 6,
        loopStartFrame: 2,
        viewBoxWidth: 10,
        viewBoxHeight: 10
      },
      images: {
        shared: new Uint8Array([1, 2, 3]),
        unused: new Uint8Array([9])
      },
      sprites: [
        {
          imageKey: 'shared',
          frames: [1, 1, 0, 1, 1, 0].map((alpha, i) => ({
            alpha,
            layout: { width: 10, height: 10 },
            clipPath: 'M0 0L10 0L10 10Z',
            shapes: [i === 0 ? shape : keep]
          }))
        }
      ]
    }
    const bytes = zlibSync(type.encode(type.fromObject(movie)).finish())
    const loop = await parseBufferWithCore(bytes, opts)
    const intro = await parseSectionWithCore(
      loop.sections!,
      true,
      Object.keys(loop.images)
    )
    const full = new VideoEntity(
      proto.decode(unzlibSync(bytes)) as unknown as Movie
    )
    expect(loop.sprites[0].frameOffset).toBe(3)
    expect(loop.sprites[0].frames).toHaveLength(2)
    expect(loop.sprites[0].frames[0]).toEqual(full.sprites[0].frames[3])
    expect(loop.sprites[0].frames[0].shapes).toHaveLength(1)
    expect(loop.sprites[0].frames[0].maskPath).not.toBeNull()
    expect(Object.keys(loop.images)).toEqual(['shared'])
    expect(intro.images).toEqual({})
    expect(
      probeSections(
        zlibSync(
          type
            .encode(
              type.fromObject({
                ...movie,
                params: { ...movie.params, loopStartFrame: 6 }
              })
            )
            .finish()
        )
      )
    ).toBeUndefined()
  })
})
