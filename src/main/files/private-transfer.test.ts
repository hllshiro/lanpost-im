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
import { PrivateFileTransfer, type PrivateTransferConnection } from './private-transfer'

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
  callbacks: {
    userId?: string
    onProgress?(fileId: number, received: number, connection: PrivateTransferConnection): void
    onDone?(fileId: number, path: string, connection: PrivateTransferConnection): void
    onError?(fileId: number, error: Error, connection: PrivateTransferConnection): void
  } = {}
): PrivateFileTransfer {
  const transfer = new PrivateFileTransfer({
    bindAddr: '127.0.0.1',
    port,
    localUserId: callbacks.userId ?? '0123456789abcdef0123456789abcdef',
    localIp: '127.0.0.1',
    localName: '本机',
    callbacks: {
      onProgress: (fileId, received, connection) => {
        events.push(`progress:${fileId}:${received}`)
        callbacks.onProgress?.(fileId, received, connection)
      },
      onDone: (fileId, path, connection) => {
        events.push(`done:${fileId}:${path}`)
        callbacks.onDone?.(fileId, path, connection)
      },
      onError: (fileId, error, connection) => {
        events.push(`error:${fileId}:${error.message}`)
        callbacks.onError?.(fileId, error, connection)
      }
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

  it('serves one reusable outgoing file to two receivers in sequence', async () => {
    const dir = tempDir()
    const source = join(dir, 'shared.bin')
    const content = Buffer.alloc(150_000)
    for (let index = 0; index < content.length; index += 1) content[index] = (index * 7) % 251
    writeFileSync(source, content)

    const senderPort = await freeTcpPort()
    const senderEvents: string[] = []
    const senderDone: PrivateTransferConnection[] = []
    const sender = makeTransfer(senderPort, senderEvents, {
      onDone: (_fileId, _path, connection) => senderDone.push(connection)
    })
    const firstEvents: string[] = []
    const secondEvents: string[] = []
    const first = makeTransfer(await freeTcpPort(), firstEvents, { userId: 'a'.repeat(12) })
    const second = makeTransfer(await freeTcpPort(), secondEvents, { userId: 'b'.repeat(12) })
    await sender.start()
    await first.start()
    await second.start()

    const fileId = 71001
    sender.registerOutgoing({ fileId, path: source, size: content.length, reusable: true })
    const firstTarget = join(dir, 'first.bin')
    const secondTarget = join(dir, 'second.bin')
    first.registerIncoming({
      fileId,
      name: 'first.bin',
      size: content.length,
      savePath: firstTarget,
      saveDir: dir
    })
    second.registerIncoming({
      fileId,
      name: 'second.bin',
      size: content.length,
      savePath: secondTarget,
      saveDir: dir
    })

    await first.receive('127.0.0.1', senderPort, fileId, 'peer-sender')
    await second.receive('127.0.0.1', senderPort, fileId, 'peer-sender')

    expect(readFileSync(firstTarget).equals(content)).toBe(true)
    expect(readFileSync(secondTarget).equals(content)).toBe(true)
    expect(senderEvents.filter((event) => event === `done:${fileId}:${source}`)).toHaveLength(2)
    expect(senderDone.map((connection) => connection.remoteUserId).sort()).toEqual([
      'a'.repeat(12),
      'b'.repeat(12)
    ])
    for (const connection of senderDone) {
      expect(connection.remoteIp).toBe('127.0.0.1')
    }
  })

  it('streams a reusable file to two concurrent receivers with independent progress', async () => {
    const dir = tempDir()
    const source = join(dir, 'concurrent.bin')
    const content = Buffer.alloc(2 * 1024 * 1024)
    for (let index = 0; index < content.length; index += 1) content[index] = (index * 13) % 251
    writeFileSync(source, content)

    const senderPort = await freeTcpPort()
    const senderEvents: string[] = []
    const senderDone: PrivateTransferConnection[] = []
    const progressByUser = new Map<string, number>()
    const sender = makeTransfer(senderPort, senderEvents, {
      onProgress: (_fileId, received, connection) => {
        progressByUser.set(
          connection.remoteUserId,
          Math.max(progressByUser.get(connection.remoteUserId) ?? 0, received)
        )
      },
      onDone: (_fileId, _path, connection) => senderDone.push(connection)
    })
    const userIds = ['c'.repeat(12), 'd'.repeat(12)]
    const receivers = [
      makeTransfer(await freeTcpPort(), [], { userId: userIds[0] }),
      makeTransfer(await freeTcpPort(), [], { userId: userIds[1] })
    ]
    await sender.start()
    for (const receiver of receivers) await receiver.start()

    const fileId = 82001
    sender.registerOutgoing({ fileId, path: source, size: content.length, reusable: true })
    const targets = [join(dir, 'c.bin'), join(dir, 'd.bin')]
    receivers.forEach((receiver, index) => {
      receiver.registerIncoming({
        fileId,
        name: `member-${index}.bin`,
        size: content.length,
        savePath: targets[index],
        saveDir: dir
      })
    })

    await Promise.all(
      receivers.map((receiver, index) =>
        receiver.receive('127.0.0.1', senderPort, fileId, `peer-${index}`)
      )
    )

    targets.forEach((target) => {
      expect(readFileSync(target).equals(content)).toBe(true)
    })
    expect(senderDone.map((connection) => connection.remoteUserId).sort()).toEqual(
      [...userIds].sort()
    )
    expect(progressByUser.get(userIds[0])).toBe(content.length)
    expect(progressByUser.get(userIds[1])).toBe(content.length)
  })

  it('keeps a reusable file available after one receiver drops out', async () => {
    const dir = tempDir()
    const source = join(dir, 'keep.bin')
    const content = Buffer.alloc(3 * 1024 * 1024, 9)
    writeFileSync(source, content)

    const senderPort = await freeTcpPort()
    const senderEvents: string[] = []
    const senderErrors: PrivateTransferConnection[] = []
    const senderDone: PrivateTransferConnection[] = []
    const sender = makeTransfer(senderPort, senderEvents, {
      onError: (_fileId, _error, connection) => senderErrors.push(connection),
      onDone: (_fileId, _path, connection) => senderDone.push(connection)
    })
    const holder: { receiver: PrivateFileTransfer | null } = { receiver: null }
    const dropping = makeTransfer(await freeTcpPort(), [], {
      userId: 'e'.repeat(12),
      onProgress: (fileId) => {
        holder.receiver?.cancel(fileId)
      }
    })
    holder.receiver = dropping
    const healthy = makeTransfer(await freeTcpPort(), [], { userId: 'f'.repeat(12) })
    await sender.start()
    await dropping.start()
    await healthy.start()

    const fileId = 93001
    sender.registerOutgoing({ fileId, path: source, size: content.length, reusable: true })
    dropping.registerIncoming({
      fileId,
      name: 'drop.bin',
      size: content.length,
      savePath: join(dir, 'drop.bin'),
      saveDir: dir
    })

    await expect(dropping.receive('127.0.0.1', senderPort, fileId, 'peer')).rejects.toThrow()
    await waitForEvent(senderEvents, `error:${fileId}:`)
    expect(senderErrors.map((connection) => connection.remoteUserId)).toEqual(['e'.repeat(12)])

    const target = join(dir, 'healthy.bin')
    healthy.registerIncoming({
      fileId,
      name: 'healthy.bin',
      size: content.length,
      savePath: target,
      saveDir: dir
    })
    await healthy.receive('127.0.0.1', senderPort, fileId, 'peer')

    expect(readFileSync(target).equals(content)).toBe(true)
    expect(existsSync(source)).toBe(true)
    expect(senderDone.map((connection) => connection.remoteUserId)).toEqual(['f'.repeat(12)])
  })

  it('suppresses cancel errors for concurrent connections and allows re-registering the file', async () => {
    const dir = tempDir()
    const source = join(dir, 'cancel.bin')
    const content = Buffer.alloc(4 * 1024 * 1024, 5)
    writeFileSync(source, content)

    const senderPort = await freeTcpPort()
    const senderEvents: string[] = []
    let canceled = false
    const sender = makeTransfer(senderPort, senderEvents, {
      onProgress: (fileId) => {
        if (canceled) return
        canceled = true
        sender.cancel(fileId)
      }
    })
    const receivers = [
      makeTransfer(await freeTcpPort(), [], { userId: '1'.repeat(12) }),
      makeTransfer(await freeTcpPort(), [], { userId: '2'.repeat(12) })
    ]
    await sender.start()
    for (const receiver of receivers) await receiver.start()

    const fileId = 87001
    sender.registerOutgoing({ fileId, path: source, size: content.length, reusable: true })
    receivers.forEach((receiver, index) => {
      receiver.registerIncoming({
        fileId,
        name: `cancel-${index}.bin`,
        size: content.length,
        savePath: join(dir, `cancel-${index}.bin`),
        saveDir: dir
      })
    })

    const results = await Promise.allSettled(
      receivers.map((receiver) => receiver.receive('127.0.0.1', senderPort, fileId, 'peer'))
    )
    expect(results.map((result) => result.status)).toEqual(['rejected', 'rejected'])
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(senderEvents.some((event) => event.startsWith(`error:${fileId}:`))).toBe(false)

    sender.registerOutgoing({ fileId, path: source, size: content.length, reusable: true })
    const again = makeTransfer(await freeTcpPort(), [], { userId: '3'.repeat(12) })
    await again.start()
    const target = join(dir, 'again.bin')
    again.registerIncoming({
      fileId,
      name: 'again.bin',
      size: content.length,
      savePath: target,
      saveDir: dir
    })
    await again.receive('127.0.0.1', senderPort, fileId, 'peer')
    expect(readFileSync(target).equals(content)).toBe(true)
  })

  it('rejects a second download of a one-shot outgoing file', async () => {
    const dir = tempDir()
    const source = join(dir, 'once.bin')
    const content = Buffer.alloc(40_000, 4)
    writeFileSync(source, content)

    const senderPort = await freeTcpPort()
    const senderEvents: string[] = []
    const sender = makeTransfer(senderPort, senderEvents)
    const first = makeTransfer(await freeTcpPort(), [], { userId: '4'.repeat(12) })
    const second = makeTransfer(await freeTcpPort(), [], { userId: '5'.repeat(12) })
    await sender.start()
    await first.start()
    await second.start()

    const fileId = 66001
    sender.registerOutgoing({ fileId, path: source, size: content.length })
    const firstTarget = join(dir, 'once-first.bin')
    first.registerIncoming({
      fileId,
      name: 'once-first.bin',
      size: content.length,
      savePath: firstTarget,
      saveDir: dir
    })
    await first.receive('127.0.0.1', senderPort, fileId, 'peer')
    expect(readFileSync(firstTarget).equals(content)).toBe(true)

    second.registerIncoming({
      fileId,
      name: 'once-second.bin',
      size: content.length,
      savePath: join(dir, 'once-second.bin'),
      saveDir: dir
    })
    await expect(second.receive('127.0.0.1', senderPort, fileId, 'peer')).rejects.toThrow()
    expect(senderEvents.filter((event) => event === `done:${fileId}:${source}`)).toHaveLength(1)
  })
})
