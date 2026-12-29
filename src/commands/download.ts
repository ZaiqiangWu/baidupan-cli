import type { FileItem, FileMeta } from '../api/types'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { pipeline } from 'node:stream/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { defineCommand } from 'citty'
import { createClient, http, tokenManager } from '../api/client'
import { BaiduPanApi } from '../api/file'
import { FileError } from '../errors'
import { logger } from '../logger'
import { formatSize, normalizePath } from '../utils'
import { createDownloadProgress } from '../utils/download-progress'

export default defineCommand({
  meta: {
    name: 'download',
    description: 'Download file or directory from Baidu Pan',
  },
  args: {
    remote: {
      type: 'positional',
      description: 'Remote file/directory path on Baidu Pan',
      required: true,
    },
    local: {
      type: 'positional',
      description: 'Local save path (optional, defaults to current directory)',
      default: '.',
    },
    recursive: {
      type: 'boolean',
      description: 'Download directory recursively',
      alias: 'r',
      default: false,
    },
  },
  async run({ args }) {
    const client = createClient()
    const api = new BaiduPanApi(client)

    const remotePath = normalizePath(args.remote)
    const localBasePath = args.local || '.'

    // First, get file list to find the file
    const dir = path.dirname(remotePath)
    const fileName = path.basename(remotePath)

    logger.info(`正在查找: ${remotePath}`)

    const listResult = await api.listFiles(dir)
    const file = listResult.list.find(
      f => f.server_filename === fileName || f.path === remotePath,
    )

    if (!file) {
      throw new FileError(`文件不存在: ${remotePath}`)
    }

    // Handle directory download
    if (file.isdir) {
      if (!args.recursive) {
        throw new FileError('无法下载目录，请使用 -r 参数进行递归下载')
      }

      await downloadDirectory(api, remotePath, localBasePath)
      return
    }

    // Handle single file download
    await downloadFile(api, file, localBasePath)
  },
})

async function downloadDirectory(
  api: BaiduPanApi,
  remotePath: string,
  localBasePath: string,
): Promise<void> {
  logger.info(`正在下载目录: ${remotePath}`)

  // Get all files recursively
  const allFiles = await getAllRemoteFiles(api, remotePath)

  if (allFiles.length === 0) {
    logger.info('没有文件需要下载')
    return
  }

  logger.info(`发现 ${allFiles.length} 个文件待下载`)

  let downloaded = 0
  for (const file of allFiles) {
    // Calculate relative path from remote base
    const relativePath = file.path.substring(remotePath.length + 1)
    const localFilePath = path.join(localBasePath, path.basename(remotePath), relativePath)

    // Create parent directory if needed
    const parentDir = path.dirname(localFilePath)
    if (!fs.existsSync(parentDir)) {
      fs.mkdirSync(parentDir, { recursive: true })
    }

    logger.info(`\n正在下载: ${relativePath}`)
    await downloadFile(api, file, localFilePath, true)

    downloaded++
    logger.info(`进度: ${downloaded}/${allFiles.length} 个文件`)
  }

  logger.success(`下载完成！共 ${downloaded} 个文件`)
}

async function getAllRemoteFiles(api: BaiduPanApi, remotePath: string): Promise<FileItem[]> {
  const result: FileItem[] = []
  const dirs: string[] = [remotePath]

  while (dirs.length > 0) {
    const currentDir = dirs.pop()!
    const listResult = await api.listFiles(currentDir)

    for (const item of listResult.list) {
      if (item.isdir) {
        dirs.push(item.path)
      }
      else {
        result.push(item)
      }
    }
  }

  return result
}

async function downloadFile(
  api: BaiduPanApi,
  file: FileItem,
  localPath: string,
  isExactPath: boolean = false,
): Promise<void> {
  // Determine final local path
  let finalLocalPath = localPath
  if (!isExactPath) {
    if (fs.existsSync(localPath) && fs.statSync(localPath).isDirectory()) {
      finalLocalPath = path.join(localPath, file.server_filename)
    }
    else if (!localPath || localPath === '.') {
      finalLocalPath = file.server_filename
    }
  }

  logger.info(`找到文件: ${file.server_filename} (${formatSize(file.size)})`)

  logger.info(`下载到: ${finalLocalPath}`)
  await downloadWithResume(finalLocalPath, async () => {
    const result = await api.getFileMetas([file.fs_id], true)
    const meta = result.list?.[0]
    if (!meta?.dlink)
      throw new FileError('无法获取下载链接')
    const url = new URL(meta.dlink)
    url.searchParams.set('access_token', tokenManager.getAccessToken())
    return { ...meta, url: url.href }
  })
  logger.success('下载完成！')
  logger.info(`保存到: ${path.resolve(finalLocalPath)}`)
}

type Source = Pick<FileMeta, 'fs_id' | 'size' | 'server_mtime' | 'md5'> & { url: string }

async function matchesMd5(file: string, expected: string): Promise<boolean> {
  const hash = createHash('md5')
  for await (const chunk of fs.createReadStream(file))
    hash.update(chunk)
  return hash.digest('hex') === expected
}

export async function downloadWithResume(
  target: string,
  getSource: () => Promise<Source>,
  retryDelay = 5000,
): Promise<void> {
  const retries = 5
  for (let attempt = 0; ; attempt++) {
    try {
      // Refresh expired links and isolate partial files by remote version.
      const source = await getSource()
      const { size, fs_id: id, server_mtime: modified } = source
      if (!Number.isSafeInteger(size) || size < 0)
        throw new FileError('无效的远程文件大小')
      const md5 = /^[a-f\d]{32}$/i.test(source.md5 ?? '') ? source.md5?.toLowerCase() : undefined
      const version = createHash('sha256').update(JSON.stringify([id, size, modified, md5])).digest('hex').slice(0, 16)
      const part = `${target}.${version}.part`
      if (!fs.existsSync(part)) {
        // Older releases wrote incomplete downloads directly to the destination.
        const old = md5 && fs.existsSync(target) ? fs.lstatSync(target) : undefined
        if (md5 && old?.isFile() && old.size === size && await matchesMd5(target, md5)) {
          logger.info('本地文件 MD5 一致，跳过下载')
          return
        }
        if (old?.isFile() && old.size > 0 && old.size < size)
          fs.copyFileSync(target, part, fs.constants.COPYFILE_EXCL)
        else
          fs.writeFileSync(part, '', { flag: 'wx' })
      }

      const stat = fs.lstatSync(part)
      if (!stat.isFile() || stat.nlink !== 1)
        throw new FileError(`无效的临时文件: ${part}`)
      if (stat.size > size)
        fs.truncateSync(part)
      const offset = fs.statSync(part).size
      if (offset < size)
        await transfer(source, part, offset)
      if (fs.statSync(part).size !== size)
        throw new Error('下载大小不符')

      if (md5) {
        logger.info('正在校验 MD5...')
        if (!await matchesMd5(part, md5)) {
          fs.truncateSync(part)
          if (!offset)
            throw new FileError('MD5 校验失败，未替换目标文件')
          throw new Error('MD5 校验失败，将从头下载')
        }
      }
      fs.renameSync(part, target)
      return
    }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (attempt >= retries || error instanceof FileError || ['EACCES', 'EPERM', 'ENOENT', 'ENOSPC', 'EROFS', 'EISDIR', 'EDQUOT'].includes(code ?? ''))
        throw error
      logger.warn(`${(error as Error).message}，${retryDelay / 1000} 秒后重试 (${attempt + 1}/${retries})`)
      await delay(retryDelay)
    }
  }
}

async function transfer(source: Source, part: string, offset: number): Promise<void> {
  const { size, url } = source
  if (offset)
    logger.info(`正在断点续传: ${formatSize(offset)} / ${formatSize(size)}`)
  const response = await http.get(url, {
    'responseType': 'stream',
    'timeout': 60000,
    'axios-retry': { retries: 0 },
    'headers': {
      'Accept-Encoding': 'identity',
      ...(offset ? { Range: `bytes=${offset}-` } : {}),
    },
    'validateStatus': () => true,
  })

  const { status, headers, data } = response
  if (status === 200 && offset) {
    logger.warn('服务器未响应 Range 请求，将从头下载')
    offset = 0
  }
  const expectedRange = `bytes ${offset}-${size - 1}/${size}`
  if (status !== 200 && status !== 206) {
    data.destroy()
    if (status === 416 && offset)
      fs.truncateSync(part)
    throw new Error(`下载请求失败 (HTTP ${status})`)
  }
  if ((status === 206 && headers['content-range'] !== expectedRange)
    || (headers['content-length'] !== undefined && Number(headers['content-length']) !== size - offset)) {
    data.destroy()
    throw new Error('服务器返回的文件范围或长度不符')
  }

  const writer = fs.createWriteStream(part, { flags: offset ? 'a' : 'w' })
  const progress = createDownloadProgress(size, performance.now(), offset)
  function renderProgress(): void {
    const line = progress(offset + writer.bytesWritten, performance.now())
    process.stderr.write(`\r${line}${process.stderr.isTTY ? '\x1B[K' : ''}`)
  }

  // A stalled response can outlive the HTTP request timeout.
  let lastBytes = 0
  let lastChange = performance.now()
  const timer = setInterval(() => {
    if (writer.bytesWritten !== lastBytes) {
      lastBytes = writer.bytesWritten
      lastChange = performance.now()
    }
    else if (performance.now() - lastChange >= 60000) {
      data.destroy(new Error('下载超过 60 秒无进度'))
    }
    renderProgress()
  }, 1000)
  try {
    await pipeline(data, writer)
    renderProgress()
  }
  finally {
    clearInterval(timer)
    process.stderr.write('\n')
  }
}
