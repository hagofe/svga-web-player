import { expect, it, vi } from 'vitest'
import type { SectionSource } from '../src/parser/sections'
import type { Video } from '../src/types'

const pending: Array<() => void> = []
const parseIntro = vi.hoisted(() => vi.fn())
vi.mock('../src/parser', () => ({ parseIntro }))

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

it('bounds concurrent intro parses and drops requests that became obsolete', async () => {
  parseIntro.mockImplementation(
    () => new Promise<Video>((resolve) => pending.push(() => resolve(video())))
  )
  const { introParseQueue } = await import('../src/utils/global-queue')
  const { loadIntro } = await import('../src/player/section-assets')
  introParseQueue.setLimit(1)
  const owner = video({ backend: 'js' } as SectionSource)
  let stale = false
  const first = loadIntro(owner)
  const second = loadIntro(owner, () => stale)
  const third = loadIntro(owner)
  await vi.waitFor(() => expect(parseIntro).toHaveBeenCalledOnce())
  stale = true
  pending.shift()!()
  await expect(first).resolves.toBeTruthy()
  // The obsolete request gives up its turn without parsing.
  await expect(second).resolves.toBeNull()
  await vi.waitFor(() => expect(parseIntro).toHaveBeenCalledTimes(2))
  pending.shift()!()
  await expect(third).resolves.toBeTruthy()
  expect(parseIntro).toHaveBeenCalledTimes(2)
})
