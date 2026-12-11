import { describe, expect, it } from 'vitest'
import {
  FILE_DATA_HEADER_SIZE,
  FILE_FRAME_DATA,
  FILE_FRAME_HELLO,
  FILE_WINDOW_BODY_SIZE,
  FileFrameReader,
  buildAck,
  buildData,
  buildHello,
  buildPath,
  buildWindow,
  encodeFileFrame,
  parseAck,
  parseDataHeader,
  parseHello,
  parsePath
} from './private-wire'

describe('private file wire', () => {
  it('writes the frame header the sample uses', () => {
    const body = buildAck({ fileId: 10932, size: 2441, time: 1789438756 })
    const frame = encodeFileFrame(2, body)
    expect(frame.readUInt32BE(0)).toBe(frame.length)
    expect(frame.readUInt32BE(4)).toBe(1)
    expect(frame.readUInt32BE(8)).toBe(2)
    // 抓包里 FILE_ID/SIZE/时间都是 64 位大端字段，偏移 40/48/56；这里读低 32 位验证小值
    expect(frame.readUInt32BE(12 + 44)).toBe(10932)
    expect(frame.readUInt32BE(12 + 52)).toBe(2441)
    expect(frame.readUInt32BE(12 + 60)).toBe(1789438756)
  })

  it('keeps hello fields at the captured offsets', () => {
    const body = buildHello({
      selfId: '68e24da0fa70',
      peerId: '1775dd7dbfb7c6f',
      fileId: 10932,
      xml: '<U><Name>上网机 3</Name></U>'
    })
    expect(body.length).toBe(488)
    expect(body.readUInt32BE(44)).toBe(10932)
    expect(parseHello(body).selfId).toBe('68e24da0fa70')
    expect(parseHello(body).peerId).toBe('1775dd7dbfb7c6f')
    expect(parseHello(body).xml).toBe('<U><Name>上网机 3</Name></U>')
  })

  it('keeps a 12-character hello id when byte 40 is shared with the file id', () => {
    const body = buildHello({
      selfId: '0123456789ab',
      peerId: '1775dd7dbfb7c6f',
      fileId: 28314,
      xml: ''
    })
    // 第 40 字节是 selfId 第 12 个字符的高字节，也是 u64 文件号的最高字节；
    // ASCII 标识高字节为 0，写文件号不会破坏 selfId
    expect(body.readUInt8(40)).toBe(0)
    expect(parseHello(body).selfId).toBe('0123456789ab')
    expect(parseHello(body).fileId).toBe(28314)
  })

  it('keeps path fields at the captured offsets', () => {
    const body = buildPath({ dir: 'D:\\recv\\上网机', fileId: 10932, name: '流程.txt' })
    expect(body.readUInt32BE(44)).toBe(10932)
    const parsed = parsePath(body)
    expect(parsed.dir).toBe('D:\\recv\\上网机')
    expect(parsed.fileId).toBe(10932)
    expect(parsed.offset).toBe(0)
    expect(parsed.name).toBe('流程.txt')
  })

  it('round-trips a 64-bit path resume offset', () => {
    const offset = 5_000_000_000
    const body = buildPath({
      dir: 'D:\\recv',
      fileId: 10932,
      name: '流程.txt',
      offset
    })
    expect(body.readBigUInt64BE(40)).toBe(10932n)
    expect(body.readBigUInt64BE(48)).toBe(BigInt(offset))
    expect(parsePath(body)).toEqual({
      dir: 'D:\\recv',
      fileId: 10932,
      offset,
      name: '流程.txt'
    })
  })

  it('carries file id, total size, offset and chunk size in a data frame', () => {
    const chunk = Buffer.from('abcdef')
    const body = buildData({ fileId: 28314, size: 19901144, offset: 32768, chunk })
    expect(body.readUInt32BE(44)).toBe(28314)
    expect(body.readUInt32BE(52)).toBe(19901144)
    expect(body.readUInt32BE(60)).toBe(32768)
    expect(body.readUInt32BE(64)).toBe(6)
    expect(body.subarray(FILE_DATA_HEADER_SIZE).toString()).toBe('abcdef')
    expect(parseDataHeader(body)).toEqual({
      fileId: 28314,
      size: 19901144,
      offset: 32768,
      chunkSize: 6
    })
  })

  it('keeps 64-bit size and offset for files above 4 GB', () => {
    // 小值抓包的高 32 位为 0，无法单独区分 u32@44 与 u64@40；这里按真实客户端
    // FUN_00646d80 / FUN_00646c70 的反编译布局构造 >4GB 值，验证高 32 位没有被丢掉。
    const size = 6_101_684_224
    const offset = 5_000_000_000
    const body = buildData({ fileId: 28314, size, offset, chunk: Buffer.from('x') })
    expect(body.readBigUInt64BE(40)).toBe(28314n)
    expect(body.readBigUInt64BE(48)).toBe(BigInt(size))
    expect(body.readBigUInt64BE(56)).toBe(BigInt(offset))
    expect(parseDataHeader(body)).toEqual({
      fileId: 28314,
      size,
      offset,
      chunkSize: 1
    })

    const ack = buildAck({ fileId: 28314, size, time: 1789438756 })
    expect(ack.readBigUInt64BE(40)).toBe(28314n)
    expect(ack.readBigUInt64BE(48)).toBe(BigInt(size))
    expect(ack.readBigUInt64BE(56)).toBe(1789438756n)
    expect(parseAck(ack)).toEqual({ fileId: 28314, size, time: 1789438756 })

    const hello = buildHello({ selfId: '', peerId: '', fileId: 28314, xml: '' })
    expect(hello.readBigUInt64BE(40)).toBe(28314n)
    expect(parseHello(hello).fileId).toBe(28314)
  })

  it('keeps a twenty-character path separate from the 64-bit file id', () => {
    const dir = 'D:\\recv\\一二三四五六七八九十二三'
    expect(Array.from(dir)).toHaveLength(20)
    const body = buildPath({ dir, fileId: 28314, name: '流程.txt' })
    expect(body.readBigUInt64BE(40)).toBe(28314n)
    expect(parsePath(body)).toEqual({ dir, fileId: 28314, offset: 0, name: '流程.txt' })
  })

  it('parses real 3.4.3055 ACK and DATA header bytes', () => {
    // 来自真实客户端抓包（session1.pcapng）：
    // DATA 头文件号 10932、总大小 2441、偏移 0、本片长度 2441；
    // ACK 头文件号 10932、大小 2441、时间 1789438756。
    // 两个样本的高 32 位都是 0，不能单独证明 64 位宽度，只用于锁定字段偏移。
    const ack = Buffer.from(
      '4f0077006e006500000000000700000020226474000000006c0073006500000022000000000000000000000000002ab40000000000000989000000006aa8ab2400000000070000006e6f726d000000000a202020202020202020202000000000',
      'hex'
    )
    expect(ack.length).toBe(96)
    expect(parseAck(ack)).toEqual({ fileId: 10932, size: 2441, time: 1789438756 })

    const data = Buffer.from(
      '000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000002ab400000000000009890000000000000000000009890000000000000000000000000000000000000000',
      'hex'
    )
    expect(data.length).toBe(88)
    expect(parseDataHeader(data)).toEqual({
      fileId: 10932,
      size: 2441,
      offset: 0,
      chunkSize: 2441
    })
  })

  it('reassembles frames split across tcp chunks', () => {
    const reader = new FileFrameReader()
    const one = encodeFileFrame(
      FILE_FRAME_HELLO,
      buildHello({ selfId: '', peerId: '', fileId: 1, xml: '' })
    )
    const two = encodeFileFrame(
      FILE_FRAME_DATA,
      buildData({ fileId: 1, size: 1, offset: 0, chunk: Buffer.from('z') })
    )
    const all = Buffer.concat([one, two])
    expect(reader.push(all.subarray(0, 7))).toEqual([])
    const first = reader.push(all.subarray(7, 510))
    expect(first.map((frame) => frame.type)).toEqual([FILE_FRAME_HELLO])
    const rest = reader.push(all.subarray(510))
    expect(rest.map((frame) => frame.type)).toEqual([FILE_FRAME_DATA])
  })

  it('builds the reverse window message with the file id at offset 40', () => {
    const body = buildWindow({ fileId: 5728, value: '5728|062a99702965417116db64d5ba75fdb1' })
    expect(body.length).toBe(FILE_WINDOW_BODY_SIZE)
    expect(body.readBigUInt64BE(40)).toBe(5728n)
    const text = body.toString('utf16le')
    expect(text.startsWith('app" : "shiyeline",')).toBe(true)
    expect(text).toContain('"retrieve"')
    expect(text).toContain('"v" : "5728|062a99702965417116db64d5ba75fdb1"')
  })

  it('rejects a bogus frame length', () => {
    const reader = new FileFrameReader()
    const bad = Buffer.alloc(12)
    bad.writeUInt32BE(4, 0)
    expect(() => reader.push(bad)).toThrow(/帧长度异常/)
  })
})
