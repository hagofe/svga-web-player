import { Inflate, Unzlib } from 'fflate'

/** Private MovieParams tags written by AE 1.3.0. Offsets address compressed bytes. */
export interface SectionMetadata {
  cut: number
  total: number
  ordered: boolean
  spritesOffset: number
  header: Uint8Array
}
export interface SectionSource {
  /** The compressed file, or only its tail from `spritesOffset` once `tail` is set. */
  data: Uint8Array
  metadata: SectionMetadata
  backend: 'js' | 'wasm'
  disableBitmap: boolean
  imageConcurrency?: number
  /** Image keys stored before the first sprite; recorded by the loop read. */
  loopImages?: string[]
  /** Number of sprites in the file; recorded by the loop read. */
  spriteCount?: number
  /** `data` holds only the raw-deflate tail at `spritesOffset`, kept after a verified seek. */
  tail?: boolean
}
interface Field {
  tag: number
  wire: number
  start: number
  value: number
  end: number
}
const text = new TextDecoder()
/**
 * Compressed bytes per push. fflate copies its 32 KiB window on every push, so
 * small pushes dominate the cost; the loop read stops early and keeps pushes
 * small enough to bound what it inflates past its stop point.
 */
const LOOP_CHUNK = 65536
const INTRO_CHUNK = 1048576
function varint(data: Uint8Array, start: number): [number, number] | undefined {
  let value = 0
  for (let i = 0; i < 10; i++) {
    if (start + i >= data.length) return
    const b = data[start + i]
    value += (b & 127) * 2 ** (i * 7)
    if (!(b & 128)) return [value, start + i + 1]
  }
  throw new Error('Invalid protobuf varint')
}
function fieldAt(data: Uint8Array, start: number): Field | undefined {
  const key = varint(data, start)
  if (!key) return
  const tag = Math.floor(key[0] / 8),
    wire = key[0] % 8
  if (!tag) throw new Error('Invalid protobuf tag')
  let value = key[1],
    end: number
  if (wire === 2) {
    const size = varint(data, value)
    if (!size) return
    value = size[1]
    end = value + size[0]
  } else if (wire === 0) {
    const v = varint(data, value)
    if (!v) return
    end = v[1]
  } else if (wire === 5 || wire === 1) end = value + (wire === 5 ? 4 : 8)
  else throw new Error('Unsupported protobuf wire type')
  if (end > data.length) return
  return { tag, wire, start, value, end }
}
/** Bytes needed to complete the field at the start of `data`; one more byte while its header is partial. */
function fieldEnd(data: Uint8Array): number {
  const key = varint(data, 0)
  if (!key) return data.length + 1
  const wire = key[0] % 8
  if (wire === 2) {
    const size = varint(data, key[1])
    return size ? size[1] + size[0] : data.length + 1
  }
  if (wire === 5) return key[1] + 4
  if (wire === 1) return key[1] + 8
  return data.length + 1
}
function fields(data: Uint8Array): Field[] {
  const result: Field[] = []
  for (let p = 0; p < data.length; ) {
    const f = fieldAt(data, p)
    if (!f) throw new Error('Truncated protobuf field')
    result.push(f)
    p = f.end
  }
  return result
}
function join(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let offset = 0
  for (const p of parts) {
    out.set(p, offset)
    offset += p.length
  }
  return out
}
function encodeVarint(value: number): number[] {
  const bytes: number[] = []
  do {
    const b = value % 128
    value = Math.floor(value / 128)
    bytes.push(b | (value ? 128 : 0))
  } while (value)
  return bytes
}
function number(data: Uint8Array, f: Field): number {
  if (f.wire === 0) return varint(data, f.value)![0]
  if (f.wire === 5)
    return new DataView(data.buffer, data.byteOffset + f.value, 4).getUint32(
      0,
      true
    )
  return 0
}
/** Bounded lookahead: ordinary files retain their original parser path. */
export function probeSections(data: Uint8Array): SectionMetadata | undefined {
  let pending: Uint8Array = new Uint8Array(0),
    done = false,
    metadata: SectionMetadata | undefined
  const header: Uint8Array[] = []
  try {
    const stream = new Unzlib((chunk) => {
      if (done) return
      pending = join([pending, chunk])
      for (let f: Field | undefined; (f = fieldAt(pending, 0)); ) {
        if (f.tag === 1) header.push(pending.slice(0, f.end))
        if (f.tag === 2) {
          const params = pending.subarray(f.value, f.end)
          const values = new Map(
            fields(params).map((p) => [p.tag, number(params, p)])
          )
          const cut = values.get(100) ?? 0,
            total = values.get(4) ?? 0
          if (cut > 0 && cut < total && Number.isSafeInteger(total)) {
            header.push(pending.slice(0, f.end))
            metadata = {
              cut,
              total,
              ordered: !!((values.get(101) ?? 0) & 1),
              spritesOffset: values.get(102) ?? 0,
              header: join(header)
            }
          }
          done = true
          return
        }
        if (f.tag >= 3) {
          done = true
          return
        }
        pending = pending.slice(f.end)
      }
      if (pending.length > 65536) done = true
    })
    for (let i = 0; i < Math.min(data.length, 65536) && !done; i += 1024)
      stream.push(
        data.subarray(i, Math.min(i + 1024, data.length)),
        i + 1024 >= data.length
      )
  } catch {
    return
  }
  return metadata
}

/**
 * Inflates `data` from `start` and passes each complete top-level field to
 * `visit`, which returns false to stop. A partial field waits in a chunk list
 * and is joined once, when its last byte arrives.
 */
function streamFields(
  data: Uint8Array,
  start: number,
  raw: boolean,
  chunkSize: number,
  visit: (field: Field, bytes: Uint8Array) => boolean
): { inflated: number; stopped: boolean; rest: number } {
  let parts: Uint8Array[] = [],
    buffered = 0,
    need = 0,
    inflated = 0,
    stopped = false
  // fflate hands each push's output to ondata as a fresh copy, so chunks can be kept.
  const ondata = (chunk: Uint8Array) => {
    if (stopped) return
    inflated += chunk.length
    parts.push(chunk)
    buffered += chunk.length
    if (buffered < need) return
    const pending = parts.length === 1 ? parts[0] : join(parts)
    let consumed = 0
    let f = fieldAt(pending, 0)
    while (f) {
      if (!visit(f, pending)) {
        stopped = true
        return
      }
      consumed = f.end
      f = fieldAt(pending, consumed)
    }
    const rest = pending.subarray(consumed)
    parts = rest.length ? [rest] : []
    buffered = rest.length
    need = fieldEnd(rest)
  }
  const stream = raw ? new Inflate(ondata) : new Unzlib(ondata)
  for (let i = start; i < data.length && !stopped; i += chunkSize)
    stream.push(
      data.subarray(i, Math.min(i + chunkSize, data.length)),
      i + chunkSize >= data.length
    )
  return { inflated, stopped, rest: buffered }
}

/** Header of a length-delimited field: tag and body length. */
function header(tag: number, length: number): Uint8Array {
  return new Uint8Array([...encodeVarint(tag * 8 + 2), ...encodeVarint(length)])
}
function shapeType(shape: Uint8Array): number | undefined {
  for (let p = 0; p < shape.length; ) {
    const f = fieldAt(shape, p)
    if (!f) return
    if (f.tag === 1) return number(shape, f)
    p = f.end
  }
}

/**
 * Selects frames [start, end) of one sprite and trims its transparent prefix and
 * suffix (not for mattes). Only the first kept frame needs a KEEP resolved, since
 * its resolving frame may lie outside the selection; later KEEP frames follow a kept
 * predecessor, which VideoEntity resolves exactly as in the full file. Returns the
 * sprite field as parts for the caller to join once.
 */
function cropSprite(
  bytes: Uint8Array,
  start: number,
  end: number
):
  | { parts: Uint8Array[]; offset: number; key: string; count: number }
  | undefined {
  const fs = fields(bytes)
  const keyField = fs.find((f) => f.tag === 1)
  const key = keyField
    ? text.decode(bytes.subarray(keyField.value, keyField.end))
    : ''
  const matte =
    key.endsWith('.matte') || fs.some((f) => f.tag === 3 && f.end > f.value)
  const selected: {
    frame: Uint8Array
    index: number
    visible: boolean
    keep: boolean
    shapes: Uint8Array[]
  }[] = []
  let index = 0,
    lastShapes: Uint8Array[] = []
  for (const f of fs) {
    if (f.tag !== 2) continue
    if (index >= end) break
    const frame = bytes.subarray(f.value, f.end)
    const ff = fields(frame),
      shapes = ff.filter((s) => s.tag === 5)
    const keep =
      !!shapes[0] &&
      shapeType(frame.subarray(shapes[0].value, shapes[0].end)) === 3
    if (!keep) lastShapes = shapes.map((s) => frame.subarray(s.start, s.end))
    if (index >= start) {
      const alpha = ff.find((s) => s.tag === 1 && s.wire === 5)
      const visible =
        !!alpha &&
        new DataView(
          frame.buffer,
          frame.byteOffset + alpha.value,
          4
        ).getFloat32(0, true) > 0
      selected.push({ frame, index, visible, keep, shapes: lastShapes })
    }
    index++
  }
  const first = matte ? 0 : selected.findIndex((f) => f.visible)
  if (first < 0 || !selected.length) return
  let last = selected.length - 1
  if (!matte) while (last >= first && !selected[last].visible) last--
  const kept = selected.slice(first, last + 1)
  const head = kept[0]
  if (head.keep)
    head.frame = join([
      ...fields(head.frame)
        .filter((s) => s.tag !== 5)
        .map((s) => head.frame.subarray(s.start, s.end)),
      ...head.shapes
    ])
  const body = fs
    .filter((f) => f.tag !== 2)
    .map((f) => bytes.subarray(f.start, f.end))
  for (const f of kept) body.push(header(2, f.frame.length), f.frame)
  const length = body.reduce((n, p) => n + p.length, 0)
  return {
    parts: [header(4, length), ...body],
    offset: head.index,
    key,
    count: kept.length
  }
}

/** Keeps only the compressed tail from `spritesOffset`: verified seeks never read the loop images. */
export function trimSection(source: SectionSource): void {
  if (source.tail) return
  source.data = source.data.slice(source.metadata.spritesOffset)
  source.tail = true
}

/**
 * Inflates incrementally and keeps only the selected frames; never builds a full Movie.
 * The loop read records the image keys stored before the sprites and the sprite count
 * on `source`. An intro read seeks to the sprites when the hints allow, checks the seek
 * against those records, falls back to a sequential read, and trims `source` to its
 * tail after the first verified seek.
 */
export function readSection(
  source: SectionSource,
  intro: boolean,
  sharedKeys: string[] = []
) {
  const meta = source.metadata
  const shared = new Set(sharedKeys)
  function read(start: number, raw: boolean) {
    const images = new Map<string, Uint8Array>(),
      imageKeys: string[] = [],
      sprites: Uint8Array[] = [],
      offsets: number[] = [],
      needed = new Set<string>()
    let spriteCount = 0,
      frameCount = 0
    const result = streamFields(
      source.data,
      start,
      raw,
      intro ? INTRO_CHUNK : LOOP_CHUNK,
      (f, bytes) => {
        const value = bytes.subarray(f.value, f.end)
        if (f.tag === 3) {
          // Ordered files store intro-only images after the sprites.
          if (!intro && meta.ordered && spriteCount) return false
          const key = fields(value).find((p) => p.tag === 1)
          if (key) {
            const name = text.decode(value.subarray(key.value, key.end))
            imageKeys.push(name)
            if (!shared.has(name)) images.set(name, bytes.slice(f.start, f.end))
          }
        } else if (f.tag === 4) {
          spriteCount++
          const sprite = cropSprite(
            value,
            intro ? 0 : meta.cut,
            intro ? meta.cut : meta.total
          )
          if (sprite) {
            for (const part of sprite.parts) sprites.push(part)
            offsets.push(sprite.offset)
            needed.add(sprite.key.replace(/\.matte$/, ''))
            frameCount += sprite.count
          }
        }
        // Audio is intentionally not decoded: neither existing Web backend plays it.
        return true
      }
    )
    if (!result.stopped && result.rest && !(raw && result.rest === 4))
      throw new Error('Truncated section')
    return {
      images,
      imageKeys,
      sprites,
      offsets,
      needed,
      spriteCount,
      frameCount,
      inflatedBytes: result.inflated
    }
  }
  function seek(start: number) {
    const r = read(start, true)
    if (!r.spriteCount) throw new Error('Invalid section seek offset')
    if (
      source.spriteCount !== undefined &&
      r.spriteCount !== source.spriteCount
    )
      throw new Error('Seek skipped sprites')
    // A needed key found neither in the tail nor among the shared loop images is
    // fine only if the loop read never saw it before the sprites (a vector layer);
    // otherwise the seek skipped an image this intro needs.
    const before = source.loopImages && new Set(source.loopImages)
    for (const key of r.needed)
      if (
        !r.images.has(key) &&
        !shared.has(key) &&
        (!before || before.has(key))
      )
        throw new Error('Seek omitted an image')
    return r
  }
  let r: ReturnType<typeof read> | undefined
  let seeked = false
  if (intro && source.tail) {
    r = seek(0)
    seeked = true
  } else if (
    intro &&
    meta.ordered &&
    meta.spritesOffset > 2 &&
    meta.spritesOffset < source.data.length - 4
  ) {
    try {
      r = seek(meta.spritesOffset)
      seeked = true
    } catch {
      /* Safe sequential fallback for optional hints. */
    }
  }
  if (!r) r = read(0, false)
  if (!intro) {
    source.loopImages = r.imageKeys
    source.spriteCount = r.spriteCount
  } else if (seeked) trimSection(source)
  const { images, needed } = r
  return {
    protobuf: join([
      meta.header,
      ...[...images]
        .filter(([key]) => needed.has(key))
        .map(([, value]) => value),
      ...r.sprites
    ]),
    offsets: r.offsets,
    frameCount: r.frameCount,
    inflatedBytes: r.inflatedBytes,
    seeked
  }
}
