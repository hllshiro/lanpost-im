import { describe, expect, it } from 'vitest'
import { formatRemaining, outgoingStatusDisplay } from './format'

describe('formatRemaining', () => {
  it('按秒显示一分钟内的时间', () => {
    expect(formatRemaining(8.4)).toBe('剩余 9 秒')
    expect(formatRemaining(59.1)).toBe('剩余 60 秒')
  })

  it('按分秒显示一小时内的时间', () => {
    expect(formatRemaining(90)).toBe('剩余 1 分 30 秒')
    expect(formatRemaining(120)).toBe('剩余 2 分')
  })

  it('按小时分钟显示更久的时间', () => {
    expect(formatRemaining(3600)).toBe('剩余 1 小时 0 分')
    expect(formatRemaining(5460)).toBe('剩余 1 小时 31 分')
  })

  it('速度未知或没有剩余量时返回空串', () => {
    expect(formatRemaining(0)).toBe('')
    expect(formatRemaining(-5)).toBe('')
    expect(formatRemaining(Number.NaN)).toBe('')
  })
})

describe('outgoingStatusDisplay', () => {
  it('仅显示已送达 when the read receipt switch is off', () => {
    const delivered = outgoingStatusDisplay('delivered', {
      group: false,
      requestReadReceipts: false,
      receiptRequested: true
    })
    expect(delivered).toEqual({
      visible: true,
      status: 'delivered',
      label: '已送达',
      showsReceipt: false
    })
    const read = outgoingStatusDisplay('read', {
      group: false,
      requestReadReceipts: false,
      receiptRequested: true
    })
    expect(read).toEqual({
      visible: true,
      status: 'delivered',
      label: '已送达',
      showsReceipt: false
    })
  })

  it('shows unread and read states for requested private messages when the switch is on', () => {
    expect(
      outgoingStatusDisplay('delivered', {
        group: false,
        requestReadReceipts: true,
        receiptRequested: true
      })
    ).toEqual({
      visible: true,
      status: 'delivered',
      label: '未读',
      showsReceipt: true
    })
    expect(
      outgoingStatusDisplay('read', {
        group: false,
        requestReadReceipts: true,
        receiptRequested: true
      })
    ).toEqual({
      visible: true,
      status: 'read',
      label: '已读',
      showsReceipt: true
    })
  })

  it('keeps messages sent without a receipt request as delivered', () => {
    expect(
      outgoingStatusDisplay('read', {
        group: false,
        requestReadReceipts: true,
        receiptRequested: false
      })
    ).toEqual({
      visible: true,
      status: 'delivered',
      label: '已送达',
      showsReceipt: false
    })
  })

  it('keeps progress and error states and group labels', () => {
    expect(
      outgoingStatusDisplay('sending', {
        group: false,
        requestReadReceipts: true,
        receiptRequested: true
      })
    ).toEqual({
      visible: true,
      status: 'sending',
      label: '发送中',
      showsReceipt: false
    })
    expect(
      outgoingStatusDisplay('failed', {
        group: false,
        requestReadReceipts: true,
        receiptRequested: true
      })
    ).toEqual({
      visible: true,
      status: 'failed',
      label: '发送失败',
      showsReceipt: false
    })
    expect(
      outgoingStatusDisplay('delivered', {
        group: true,
        requestReadReceipts: false,
        receiptRequested: true
      })
    ).toEqual({
      visible: true,
      status: 'delivered',
      label: '已送达',
      showsReceipt: false
    })
  })
})
