import { Root } from 'protobufjs'
import { zlibSync, unzlibSync } from 'fflate'
import schema from '../src/parser/svga-proto'
import { com } from '../src/parser/svga.pb.js'
import { parseBufferWithCore } from '../src/parser/core'
import { Parser as JsParser } from '../src/parser'
import { getWasmParser } from '../src/wasm-parser'
import { CanvasRenderer } from '../src/player/renderers/canvas'
import { WebGLRenderer } from '../src/player/renderers/webgl'
import { loadIntro } from '../src/player/section-assets'
import { Player } from '../src/player'
import { SVGAConfig } from '../src/config'
import type { Video } from '../src/types'
const assert = (v: unknown, m: string) => {
  if (!v) throw new Error(m)
}
const log: unknown[] = []
const resourceUrl = new URL(
  new URLSearchParams(location.search).get('resource') ??
    './svga/headframe_00000.svga',
  location.href
).href
async function compare(video: Video, full: Video, backend: string) {
  const intro = (await loadIntro(video))!
  for (const Renderer of [CanvasRenderer, WebGLRenderer]) {
    const a = document.createElement('canvas'),
      b = document.createElement('canvas')
    a.width = b.width = 255
    a.height = b.height = 255
    const actual = new Renderer(),
      expected = new Renderer()
    const options = (canvas: HTMLCanvasElement, v: Video) => ({
      canvas,
      videoEntity: v,
      bitmapsCache: { ...video.images, ...v.images } as any,
      dynamicElements: {},
      replaceElements: {}
    })
    await expected.init(options(b, full))
    await actual.init(options(a, intro))
    for (let frame = 0; frame < 40; frame++) {
      if (frame === 20) {
        actual.destroy()
        await actual.init(options(a, video))
      }
      actual.drawFrame(frame)
      expected.drawFrame(frame)
      const aa = a.getContext('2d')!.getImageData(0, 0, 255, 255).data,
        bb = b.getContext('2d')!.getImageData(0, 0, 255, 255).data
      assert(
        aa.every((v, i) => v === bb[i]),
        `${backend}/${actual.name} frame ${frame} mismatch`
      )
    }
    actual.destroy()
    expected.destroy()
    log.push({ backend, renderer: actual.name, pixels: '40/40 exact' })
  }
  intro.destroy?.()
  Object.values(intro.images).forEach((i: any) => i.close?.())
  assert(
    Object.keys(video.images).length === 20,
    backend + ': loop image count'
  )
  assert(
    video.sprites.reduce((n, s) => n + s.frames.length, 0) === 20,
    backend + ': loop frame object count'
  )
  log.push({
    backend,
    loopImages: Object.keys(video.images).length,
    loopFrames: video.sprites.reduce((n, s) => n + s.frames.length, 0)
  })
}
async function run() {
  const bytes = new Uint8Array(await (await fetch(resourceUrl)).arrayBuffer())
  const sha256 = Array.from(
    new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))
  )
    .map((v) => v.toString(16).padStart(2, '0'))
    .join('')
  log.push({ resourceUrl, bytes: bytes.length, sha256 })
  const movie = com.opensource.svga.MovieEntity.decode(unzlibSync(bytes))
  const type = Root.fromJSON(schema).lookupType(
    'com.opensource.svga.MovieEntity'
  )
  const plain = zlibSync(type.encode(movie).finish())
  const full = await parseBufferWithCore(plain, {
    isDisableImageBitmapShim: false
  })
  const js = await parseBufferWithCore(bytes, {
    isDisableImageBitmapShim: false
  })
  assert(
    js.frames === 40 && js.fps === 10 && js.loopStartFrame === 20,
    'Unexpected resource timeline'
  )
  await compare(js, full, 'js-main')
  const worker = new JsParser()
  const workerVideo = await worker.load(resourceUrl)
  assert(worker.worker, 'Worker channel not used')
  await compare(workerVideo, full, 'js-worker')
  worker.destroy()
  const wasm = getWasmParser()
  await wasm.init()
  assert(wasm.isWasmSupported(), 'WASM unavailable')
  const native = await wasm.parseWithWasm(bytes.buffer, 'headframe')
  assert(native, 'WASM parse failed')
  await compare(native!, full, 'wasm')
  assert(
    Object.keys((native as any)._doc.get_images()).length === 0,
    'WASM image bytes retained'
  )
  const player = new Player(
    document.querySelector('#play')! as HTMLCanvasElement
  )
  await player.mount(js)
  const frames: number[] = []
  const timestamps: number[] = []
  player.onProcess = () => {
    frames.push(player.currentFrame)
    timestamps.push(performance.now())
  }
  player.start()
  await new Promise((r) => setTimeout(r, 6300))
  assert(frames.includes(19) && frames.includes(39), 'Missing final frame')
  const cut = frames.findIndex((f) => f >= 20)
  assert(cut >= 0 && frames.slice(cut).every((f) => f >= 20), 'Intro repeated')
  assert(
    (player as any).intro === null && (player as any).introRenderer === null,
    'Intro not released'
  )
  assert(
    frames.slice(0, 40).every((f, i) => f === i),
    'Initial timeline skipped a frame'
  )
  assert(
    frames.slice(40, 60).length === 20 &&
      frames.slice(40, 60).every((f, i) => f === i + 20),
    'Loop skipped a frame'
  )
  const lastIntroIndex = frames.indexOf(19),
    lastLoopIndex = frames.indexOf(39)
  const introLastFrameMs =
    timestamps[lastIntroIndex + 1] - timestamps[lastIntroIndex]
  const loopLastFrameMs =
    timestamps[lastLoopIndex + 1] - timestamps[lastLoopIndex]
  assert(
    introLastFrameMs >= 70 && introLastFrameMs <= 150,
    'Intro last-frame duration outside 70..150 ms'
  )
  assert(
    loopLastFrameMs >= 70 && loopLastFrameMs <= 150,
    'Loop last-frame duration outside 70..150 ms'
  )
  log.push({ introLastFrameMs, loopLastFrameMs, privateIntroReleased: true })
  player.pause()
  const paused = player.currentFrame
  await new Promise((r) => setTimeout(r, 250))
  assert(player.currentFrame === paused, 'Pause advanced')
  player.resume()
  await new Promise((r) => setTimeout(r, 250))
  assert(player.currentFrame >= 20, 'Resume replayed intro')
  log.push({
    playback:
      'intro once, full tail loops, pause/resume, private intro released',
    frames
  })
  const baselineBytes = Object.values(full.images).reduce(
    (n, i: any) => n + i.width * i.height * 4,
    0
  )
  const loopBytes = Object.values(js.images).reduce(
    (n, i: any) => n + i.width * i.height * 4,
    0
  )
  assert(
    baselineBytes === 10664100 && loopBytes === 5202000,
    'Unexpected bitmap allocation'
  )
  log.push({ baselineBytes, loopBytes })
  player.destroy()
  const enabled = SVGAConfig.enableIntroAnimation
  const disabled = new Player(
    document.querySelector('#play')! as HTMLCanvasElement
  )
  const disabledFrames: number[] = []
  try {
    SVGAConfig.enableIntroAnimation = false
    await disabled.mount(js)
    disabled.onProcess = () => disabledFrames.push(disabled.currentFrame)
    disabled.start()
    await new Promise((r) => setTimeout(r, 2300))
    assert(
      disabledFrames[0] === 20 &&
        disabledFrames.includes(39) &&
        disabledFrames.every((f) => f >= 20 && f < 40),
      'Global switch did not skip intro'
    )
    assert(
      (disabled as any).intro === null &&
        (disabled as any).introRenderer === null,
      'Disabled intro allocated resources'
    )
    log.push({ globalIntroDisabled: 'PASS', frames: disabledFrames })
  } finally {
    disabled.destroy()
    SVGAConfig.enableIntroAnimation = enabled
  }
  native!.destroy?.()
  // Production bundles must also locate their classic Worker, lazy chunks and WASM.
  const published = await import(/* @vite-ignore */ '/dist/index.mjs')
  for (const strategy of ['js', 'wasm']) {
    const parser = new published.Parser({ parserStrategy: strategy })
    const v = await parser.load(resourceUrl)
    assert(
      v.sections?.backend === strategy,
      `Production ${strategy} backend mismatch`
    )
    const p = new published.Player(document.querySelector('#play'))
    await p.mount(v)
    p.start()
    await new Promise((r) => setTimeout(r, 2300))
    assert(
      p.currentFrame >= 20 && (p as any).intro === null,
      `Production ${strategy} transition failed`
    )
    p.destroy()
    parser.destroy()
    v.destroy?.()
    log.push({ production: strategy, transition: 'PASS' })
  }
  return log
}
run()
  .then((result) => {
    ;(window as any).__result = result
    document.querySelector('#result')!.textContent = JSON.stringify(
      result,
      null,
      2
    )
  })
  .catch((error) => {
    ;(window as any).__error = error.stack
    document.querySelector('#result')!.textContent = error.stack
  })
