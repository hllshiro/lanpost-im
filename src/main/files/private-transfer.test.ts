import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createConnection, createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  FILE_CHUNK_SIZE,
  FILE_FRAME_ACK,
  FILE_FRAME_DATA,
  FILE_FRAME_WINDOW,
  FileFrameReader,
  buildAck,
  buildData,
  buildWindow,
  encodeFileFrame,
  parseHello,
  parsePath,
  type FileFrame
} from './private-wire'
import { PrivateFileTransfer } from './private-transfer'

const dirs: string[] = []
const transfers: PrivateFileTransfer[] = []

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'lanpost-private-file-'))
  dirs.push(dir)
  return dir
}

async function freeTcpPort(): Promise<number> {
  const server = createServer()
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })
  const address = server.address()
  const port = address !== null && typeof address === 'object' ? address.port : 0
  await new Promise<void>((resolve) => server.close(() => resolve()))
  return port
}

function makeTransfer(
  port: number,
  events: string[],
  callbacks: { onProgress?(fileId: number, received: number): void } = {}
): PrivateFileTransfer {
  const transfer = new PrivateFileTransfer({
    bindAddr: '127.0.0.1',
    port,
    localUserId: '0123456789abcdef0123456789abcdef',
    localIp: '127.0.0.1',
    localName: '本机',
    callbacks: {
      onProgress: (fileId, received) => {
        events.push(`progress:${fileId}:${received}`)
        callbacks.onProgress?.(fileId, received)
      },
      onDone: (fileId, path) => events.push(`done:${fileId}:${path}`),
      onError: (fileId, error) => events.push(`error:${fileId}:${error.message}`)
    },
    onLog: (message) => events.push(`log:${message}`)
  })
  transfers.push(transfer)
  return transfer
}

async function waitForEvent(events: string[], prefix: string): Promise<void> {
  for (let index = 0; index < 300; index += 1) {
    if (events.some((event) => event === prefix || event.startsWith(prefix))) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error(`等待事件超时: ${prefix}`)
}

// 模拟真实内网通的反向推送：窗口帧里的推送号是对方任务号，和本机文件号无关
async function pushReverse(
  port: number,
  pushedId: number,
  content: Buffer
): Promise<{ pathName: string; fileId: number }> {
  const socket = createConnection({ host: '127.0.0.1', port })
  await new Promise<void>((resolve, reject) => {
    socket.once('connect', () => resolve())
    socket.once('error', reject)
  })
  const reader = new FileFrameReader()
  const queue: FileFrame[] = []
  const waiters: Array<(frame: FileFrame) => void> = []
  socket.on('data', (chunk: Buffer) => {
    for (const frame of reader.push(chunk)) {
      const waiter = waiters.shift()
      if (waiter === undefined) queue.push(frame)
      else waiter(frame)
    }
  })
  const next = (): Promise<FileFrame> =>
    queue.length > 0
      ? Promise.resolve(queue.shift() as FileFrame)
      : new Promise((resolve) => waiters.push(resolve))
  socket.write(encodeFileFrame(FILE_FRAME_WINDOW, buildWindow({ fileId: pushedId, value: '1' })))
  const hello = parseHello((await next()).body)
  socket.write(
    encodeFileFrame(
      FILE_FRAME_ACK,
      buildAck({ fileId: hello.fileId, size: content.length, time: 1_700_000_000 })
    )
  )
  const path = (await next()).body
  expect(parsePath(path).fileId).toBe(hello.fileId)
  for (let offset = 0; offset < content.length; offset += FILE_CHUNK_SIZE) {
    const chunk = content.subarray(offset, offset + FILE_CHUNK_SIZE)
    socket.write(
      encodeFileFrame(
        FILE_FRAME_DATA,
        buildData({ fileId: hello.fileId, size: content.length, offset, chunk })
      )
    )
  }
  await new Promise<void>((resolve) => socket.end(() => resolve()))
  return { pathName: parsePath(path).name, fileId: hello.fileId }
}

afterEach(async () => {
  await Promise.all(transfers.splice(0).map((transfer) => transfer.stop()))
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('private file transfer', () => {
  it('sends a file to a receiver that dials the sender', async () => {
    const dir = tempDir()
    const source = join(dir, 'source.bin')
    const target = join(dir, 'target.bin')
    const content = Buffer.alloc(90_000)
    for (let index = 0; index < content.length; index += 1) {
      content[index] = index % 251
    }
    writeFileSync(source, content)

    const senderPort = await freeTcpPort()
    const receiverPort = await freeTcpPort()
    const senderEvents: string[] = []
    const receiverEvents: string[] = []
    const sender = makeTransfer(senderPort, senderEvents)
    const receiver = makeTransfer(receiverPort, receiverEvents)
    await sender.start()
    await receiver.start()

    const fileId = 10932
    sender.registerOutgoing({ fileId, path: source, size: content.length })
    receiver.registerIncoming({
      fileId,
      name: 'target.bin',
      size: content.length,
      savePath: target,
      saveDir: dir
    })

    await receiver.receive('127.0.0.1', senderPort, fileId, 'fedcba9876543210fedcba9876543210')

    expect(readFileSync(target).equals(content)).toBe(true)
    expect(statSync(target).size).toBe(content.length)
    expect(senderEvents).toContain(`done:${fileId}:${source}`)
    expect(receiverEvents).toContain(`done:${fileId}:${target}`)
    const lastProgress = receiverEvents
      .filter((event) => event.startsWith(`progress:${fileId}:`))
      .pop()
    expect(lastProgress).toBe(`progress:${fileId}:${content.length}`)
  })

  it('sends a file when the sender dials the receiver reverse port', async () => {
    const dir = tempDir()
    const source = join(dir, 'source.bin')
    const target = join(dir, 'target.bin')
    const content = Buffer.alloc(70_000, 0x5a)
    writeFileSync(source, content)

    const senderPort = await freeTcpPort()
    const receiverPort = await freeTcpPort()
    const sender = makeTransfer(senderPort, [])
    const receiverEvents: string[] = []
    const receiver = makeTransfer(receiverPort, receiverEvents)
    await sender.start()
    await receiver.start()

    const fileId = 28314
    sender.registerOutgoing({ fileId, path: source, size: content.length })
    receiver.registerIncoming({
      fileId,
      name: 'target.bin',
      size: content.length,
      savePath: target,
      saveDir: dir
    })

    await sender.sendReverse('127.0.0.1', receiverPort, fileId)

    await waitForEvent(receiverEvents, `done:${fileId}:${target}`)
    expect(readFileSync(target).equals(content)).toBe(true)
    expect(receiverEvents).toContain(`done:${fileId}:${target}`)
  })

  it('matches concurrent reverse pushes by peer task id', async () => {
    const dir = tempDir()
    const receiverEvents: string[] = []
    const receiver = makeTransfer(await freeTcpPort(), receiverEvents)
    await receiver.start()
    const port = receiver.port

    const entries = [
      { fileId: 50031, peerTaskId: 1, name: 'first.bin', content: Buffer.alloc(40_000, 1) },
      { fileId: 50032, peerTaskId: 2, name: 'second.bin', content: Buffer.alloc(50_000, 2) },
      { fileId: 50033, peerTaskId: 3, name: 'third.bin', content: Buffer.alloc(60_000, 3) }
    ]
    for (const entry of entries) {
      receiver.registerIncoming({
        fileId: entry.fileId,
        name: entry.name,
        size: entry.content.length,
        savePath: join(dir, entry.name),
        saveDir: dir,
        peerTaskId: entry.peerTaskId
      })
    }

    await Promise.all(entries.map((entry) => pushReverse(port, entry.peerTaskId, entry.content)))

    for (const entry of entries) {
      const target = join(dir, entry.name)
      await waitForEvent(receiverEvents, `done:${entry.fileId}:${target}`)
      expect(readFileSync(target).equals(entry.content)).toBe(true)
    }
  })

  it('assigns reverse pushes without a peer task id to distinct waiting tasks', async () => {
    const dir = tempDir()
    const receiverEvents: string[] = []
    const receiver = makeTransfer(await freeTcpPort(), receiverEvents)
    await receiver.start()
    const port = receiver.port

    const entries = [
      { fileId: 60001, name: 'left.bin', content: Buffer.alloc(30_000, 7) },
      { fileId: 60002, name: 'right.bin', content: Buffer.alloc(45_000, 8) }
    ]
    for (const entry of entries) {
      receiver.registerIncoming({
        fileId: entry.fileId,
        name: entry.name,
        size: entry.content.length,
        savePath: join(dir, entry.name),
        saveDir: dir
      })
    }

    await pushReverse(port, 9_001, entries[0].content)
    await pushReverse(port, 9_002, entries[1].content)

    for (const entry of entries) {
      const target = join(dir, entry.name)
      await waitForEvent(receiverEvents, `done:${entry.fileId}:${target}`)
      expect(readFileSync(target).equals(entry.content)).toBe(true)
    }
  })

  it('rejects receiving a file that was never registered', async () => {
    const port = await freeTcpPort()
    const events: string[] = []
    const receiver = makeTransfer(port, events)
    await receiver.start()
    await expect(receiver.receive('127.0.0.1', port, 7, 'peer')).rejects.toThrow(/没有待接收的文件/)
  })

  it('completes an empty file without waiting for data frames', async () => {
    const dir = tempDir()
    const source = join(dir, 'empty.bin')
    const target = join(dir, 'empty-target.bin')
    writeFileSync(source, '')

    const senderPort = await freeTcpPort()
    const senderEvents: string[] = []
    const receiverEvents: string[] = []
    const sender = makeTransfer(senderPort, senderEvents)
    const receiver = makeTransfer(await freeTcpPort(), receiverEvents)
    await sender.start()
    await receiver.start()

    const fileId = 4410
    sender.registerOutgoing({ fileId, path: source, size: 0 })
    receiver.registerIncoming({
      fileId,
      name: 'empty-target.bin',
      size: 0,
      savePath: target,
      saveDir: dir
    })

    await receiver.receive('127.0.0.1', senderPort, fileId, 'peer')
    await waitForEvent(receiverEvents, `done:${fileId}:${target}`)
    expect(statSync(target).size).toBe(0)
  })

  it('removes the partial file when receiving is canceled', async () => {
    const dir = tempDir()
    const source = join(dir, 'big.bin')
    const target = join(dir, 'big-target.bin')
    writeFileSync(source, Buffer.alloc(4 * 1024 * 1024, 3))

    const senderPort = await freeTcpPort()
    const senderEvents: string[] = []
    const receiverEvents: string[] = []
    const sender = makeTransfer(senderPort, senderEvents)
    const holder: { receiver: PrivateFileTransfer | null } = { receiver: null }
    const receiver = makeTransfer(await freeTcpPort(), receiverEvents, {
      onProgress: (fileId) => {
        if (fileId === 9001) holder.receiver?.cancel(9001)
      }
    })
    holder.receiver = receiver
    await sender.start()
    await receiver.start()

    const fileId = 9001
    const size = statSync(source).size
    sender.registerOutgoing({ fileId, path: source, size })
    receiver.registerIncoming({
      fileId,
      name: 'big-target.bin',
      size,
      savePath: target,
      saveDir: dir
    })

    await expect(receiver.receive('127.0.0.1', senderPort, fileId, 'peer')).rejects.toThrow()
    await waitForEvent(senderEvents, 'error:')
    expect(existsSync(target)).toBe(false)
    expect(receiverEvents.some((event) => event.startsWith(`done:${fileId}:`))).toBe(false)
  })
})
