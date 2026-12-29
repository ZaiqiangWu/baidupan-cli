import { expect, it } from 'vitest'
import { createDownloadProgress } from '../src/utils/download-progress'

it('estimates remaining time from recent throughput and expires stalled samples', () => {
  const progress = createDownloadProgress(3662 * 1024, 0)
  expect(progress(0, 0)).toContain('0 B/s | 剩余 --:--:--')
  expect(progress(1024, 1000)).toContain('1.0 KB/s | 剩余 01:01:01')
  for (let second = 2; second <= 5; second++)
    progress(1024, second * 1000)
  expect(progress(1024, 6000)).toContain('0 B/s | 剩余 --:--:--')
  expect(progress(6144, 7000)).toContain('1.0 KB/s')
})

it('reports completion even for an empty file', () => {
  expect(createDownloadProgress(0, 0)(0, 0)).toContain('100% (0 B/0 B) | 0 B/s | 剩余 00:00:00')
  expect(createDownloadProgress(1024, 0)(1024, 500)).toContain('2.0 KB/s | 剩余 00:00:00')
})

it('excludes previously downloaded bytes from the current speed', () => {
  const progress = createDownloadProgress(4096, 0, 2048)
  expect(progress(3072, 1000)).toContain('75% (3.0 KB/4.0 KB) | 1.0 KB/s | 剩余 00:00:01')
})
