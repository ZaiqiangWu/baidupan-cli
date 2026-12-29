import { parseArgs } from 'citty'
import { expect, it } from 'vitest'
import download from '../src/commands/download'

it('defaults downloads to the current directory and respects explicit destinations', async () => {
  const args = await (typeof download.args === 'function' ? download.args() : download.args) ?? {}
  expect(parseArgs(['/file.mp4'], args).local).toBe('.')
  expect(parseArgs(['/file.mp4', './videos'], args).local).toBe('./videos')
})
