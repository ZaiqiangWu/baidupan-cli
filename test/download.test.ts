import type { RequestListener } from 'node:http'
import fs from 'node:fs'
import { createServer } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { parseArgs } from 'citty'
import { afterEach, expect, it } from 'vitest'
import download, { downloadWithResume } from '../src/commands/download'

it('defaults downloads to the current directory and respects explicit destinations', async () => {
  const args = await (typeof download.args === 'function' ? download.args() : download.args) ?? {}
  expect(parseArgs(['/file.mp4'], args).local).toBe('.')
  expect(parseArgs(['/file.mp4', './videos'], args).local).toBe('./videos')
})

const cleanup: (() => void)[] = []
afterEach(() => {
  for (const fn of cleanup.splice(0))
    fn()
})

async function fixture(handler: RequestListener) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'download-'))
  const target = path.join(dir, 'file')
  const server = createServer(handler)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  cleanup.push(() => {
    server.close()
    server.closeAllConnections()
    fs.rmSync(dir, { recursive: true, force: true })
  })
  const address = server.address()
  if (!address || typeof address === 'string')
    throw new Error('Missing test server address')
  const source = {
    url: `http://127.0.0.1:${address.port}/`,
    fs_id: 1,
    server_mtime: 2,
    size: 6,
    md5: 'e80b5017098950fc58aad83c8c14978e',
  }
  const run = () => downloadWithResume(target, async () => source, 0)
  return { target, run, dir, source }
}

it('resumes after a socket closes and publishes only the verified file', async () => {
  const ranges: (string | undefined)[] = []
  const { run, target, dir } = await fixture((req, res) => {
    ranges.push(req.headers.range)
    if (ranges.length === 1) {
      res.writeHead(200, { 'Content-Length': 6 })
      res.write('abc')
      setTimeout(() => res.destroy(), 100)
    }
    else {
      res.writeHead(206, { 'Content-Range': 'bytes 3-5/6' })
      res.end('def')
    }
  })
  await run()
  expect(ranges).toEqual([undefined, 'bytes=3-'])
  expect(fs.readFileSync(target, 'utf8')).toBe('abcdef')
  expect(fs.readdirSync(dir)).toEqual(['file'])
})

it('keeps partial data across invocations and rejects mismatched ranges', async () => {
  let requests = 0
  const { target, run, source } = await fixture((req, res) => {
    requests++
    if (!req.headers.range) {
      res.write('abc')
      res.end()
      return
    }
    res.writeHead(206, { 'Content-Range': requests <= 6 ? 'bytes 0-2/6' : 'bytes 3-5/6' })
    res.end('def')
  })
  source.md5 = ''
  await expect(run()).rejects.toThrow('范围')
  expect(requests).toBe(6)
  expect(fs.existsSync(target)).toBe(false)
  await run()
  expect(fs.readFileSync(target, 'utf8')).toBe('abcdef')
})

it('restarts safely when a server ignores Range for a legacy partial file', async () => {
  let range
  const { target, run } = await fixture((req, res) => {
    range = req.headers.range
    res.end('abcdef')
  })
  fs.writeFileSync(target, 'abc')
  await run()
  expect(range).toBe('bytes=3-')
  expect(fs.readFileSync(target, 'utf8')).toBe('abcdef')
})

it('preserves the destination when a full download fails verification', async () => {
  const { target, run } = await fixture((_, res) => res.end('xxxxxx'))
  fs.writeFileSync(target, 'original')
  await expect(run()).rejects.toThrow('MD5')
  expect(fs.readFileSync(target, 'utf8')).toBe('original')
})

it('restarts after a bad legacy prefix and skips the verified result on rerun', async () => {
  const ranges: (string | undefined)[] = []
  const { target, run } = await fixture((req, res) => {
    ranges.push(req.headers.range)
    if (req.headers.range) {
      res.writeHead(206, { 'Content-Range': 'bytes 3-5/6' })
      res.end('def')
    }
    else {
      res.end('abcdef')
    }
  })
  fs.writeFileSync(target, 'xxx')
  await run()
  await run()
  expect(ranges).toEqual(['bytes=3-', undefined])
  expect(fs.readFileSync(target, 'utf8')).toBe('abcdef')
})
