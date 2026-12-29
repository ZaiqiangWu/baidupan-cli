import { formatSize } from './index'

function formatDuration(seconds: number): string {
  const hours = Math.floor(seconds / 3600)
  const minutes = Math.floor(seconds / 60) % 60
  return [hours, minutes, seconds % 60].map(n => String(n).padStart(2, '0')).join(':')
}

export function createDownloadProgress(total: number, startedAt: number, offset = 0) {
  const samples = [{ bytes: offset, time: startedAt }]

  return (bytes: number, now: number) => {
    // Average the last five one-second intervals to smooth bursty transfers.
    const first = samples[0]
    const elapsed = (now - first.time) / 1000
    const speed = elapsed > 0 ? (bytes - first.bytes) / elapsed : 0
    samples.push({ bytes, time: now })
    if (samples.length > 5)
      samples.shift()

    const percent = total > 0 ? Math.min(100, Math.floor(bytes / total * 100)) : 100
    let eta = '--:--:--'
    if (bytes >= total)
      eta = '00:00:00'
    else if (speed > 0)
      eta = formatDuration(Math.ceil((total - bytes) / speed))

    return `下载中: ${percent}% (${formatSize(bytes)}/${formatSize(total)}) | ${formatSize(Math.round(speed))}/s | 剩余 ${eta}`
  }
}
