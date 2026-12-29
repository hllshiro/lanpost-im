import { describe, expect, it } from 'vitest'
import {
  applyGroupFileMemberResult,
  applyGroupFileMemberUpdate,
  groupFileMemberResults,
  initialGroupFileMemberResults,
  resolveGroupFileMember,
  type GroupFileMemberCandidate
} from './group-file'

const userA = 'a'.repeat(32)
const userB = 'b'.repeat(32)
const userC = 'c'.repeat(32)

function at(): number {
  return 1_700_000_000_000
}

describe('group file member results', () => {
  it('resolves a receiver by the truncated HELLO user id before falling back to ip', () => {
    const candidates: GroupFileMemberCandidate[] = [
      { userId: userA, name: '甲', ip: '10.0.0.2' },
      { userId: userB, name: '乙', ip: '10.0.0.2' }
    ]
    const resolved = resolveGroupFileMember(candidates, {
      remoteUserId: userB.slice(0, 12),
      remoteIp: '::ffff:10.0.0.2'
    })
    expect(resolved).toEqual({
      key: `user:${userB}`,
      userId: userB,
      name: '乙',
      ip: '10.0.0.2'
    })
  })

  it('falls back to ip when the HELLO user id is absent or does not match', () => {
    const candidates: GroupFileMemberCandidate[] = [
      { userId: userA, name: '甲', ip: '10.0.0.2' },
      { userId: userB, name: '乙' }
    ]
    expect(
      resolveGroupFileMember(candidates, { remoteUserId: '', remoteIp: '::ffff:10.0.0.2' })
    ).toEqual({ key: `user:${userA}`, userId: userA, name: '甲', ip: '10.0.0.2' })
    expect(
      resolveGroupFileMember(candidates, { remoteUserId: 'deadbeef0000', remoteIp: '10.0.0.9' })
    ).toEqual({ key: 'ip:10.0.0.9', userId: 'deadbeef0000', name: '10.0.0.9', ip: '10.0.0.9' })
  })

  it('resolves an unknown receiver by ip when no user id is available', () => {
    expect(resolveGroupFileMember([], { remoteUserId: '', remoteIp: '::ffff:10.0.0.7' })).toEqual({
      key: 'ip:10.0.0.7',
      userId: '',
      name: '10.0.0.7',
      ip: '10.0.0.7'
    })
  })

  it('creates one pending result per target', () => {
    const results = initialGroupFileMemberResults(
      [
        { userId: userA, name: '甲', ip: '10.0.0.2' },
        { userId: userB, name: '乙', ip: '10.0.0.3' },
        { userId: userA, name: '甲', ip: '10.0.0.2' }
      ],
      at()
    )
    expect(results.map((result) => [result.key, result.name, result.state])).toEqual([
      [`user:${userA}`, '甲', 'pending'],
      [`user:${userB}`, '乙', 'pending']
    ])
  })

  it('records mixed success and failure without marking the whole message failed', () => {
    const targets = [
      { userId: userA, name: '甲', ip: '10.0.0.2' },
      { userId: userB, name: '乙', ip: '10.0.0.3' }
    ]
    let message = {
      status: 'sent',
      meta: JSON.stringify({
        source: 'private-group-file',
        shareId: 'share-1',
        fileTaskId: 'pf99',
        nwtPayloadId: 'payload-1',
        memberResults: initialGroupFileMemberResults(targets, at())
      })
    }
    message = applyGroupFileMemberResult(message, {
      key: `user:${userA}`,
      userId: userA,
      name: '甲',
      ip: '10.0.0.2',
      state: 'done',
      received: 1024,
      at: at() + 1
    })
    message = applyGroupFileMemberResult(message, {
      key: `user:${userB}`,
      userId: userB,
      name: '乙',
      ip: '10.0.0.3',
      state: 'failed',
      error: '连接被重置',
      at: at() + 2
    })
    expect(message.status).toBe('sent')
    const meta = JSON.parse(message.meta) as {
      source: string
      shareId: string
      fileTaskId: string
      nwtPayloadId: string
      downloadedBy: string[]
    }
    expect(meta.source).toBe('private-group-file')
    expect(meta.shareId).toBe('share-1')
    expect(meta.fileTaskId).toBe('pf99')
    expect(meta.nwtPayloadId).toBe('payload-1')
    expect(meta.downloadedBy).toEqual(['甲'])
    const results = groupFileMemberResults(message.meta)
    expect(
      results.map((result) => [result.name, result.state, result.received, result.error])
    ).toEqual([
      ['甲', 'done', 1024, ''],
      ['乙', 'failed', 0, '连接被重置']
    ])
  })

  it('keeps a done member result terminal and accepts a later success for a failed member', () => {
    const targets = [
      { userId: userA, name: '甲', ip: '10.0.0.2' },
      { userId: userB, name: '乙', ip: '10.0.0.3' }
    ]
    const base = JSON.stringify({
      source: 'private-group-file',
      memberResults: initialGroupFileMemberResults(targets, at())
    })
    const doneA = applyGroupFileMemberUpdate(base, {
      key: `user:${userA}`,
      userId: userA,
      name: '甲',
      ip: '10.0.0.2',
      state: 'done',
      received: 2048,
      at: at() + 1
    })
    expect(
      applyGroupFileMemberUpdate(doneA, {
        key: `user:${userA}`,
        userId: userA,
        name: '甲',
        ip: '10.0.0.2',
        state: 'failed',
        error: '重复连接',
        at: at() + 2
      })
    ).toBe(doneA)
    expect(
      applyGroupFileMemberUpdate(doneA, {
        key: `user:${userA}`,
        userId: userA,
        name: '甲',
        ip: '10.0.0.2',
        state: 'done',
        received: 2048,
        at: at() + 3
      })
    ).toBe(doneA)

    const transferring = applyGroupFileMemberUpdate(base, {
      key: `user:${userB}`,
      userId: userB,
      name: '乙',
      ip: '10.0.0.3',
      state: 'transferring',
      received: 512,
      at: at() + 1
    })
    const failed = applyGroupFileMemberUpdate(transferring, {
      key: `user:${userB}`,
      userId: userB,
      name: '乙',
      ip: '10.0.0.3',
      state: 'failed',
      error: '超时',
      at: at() + 2
    })
    const failedResult = groupFileMemberResults(failed).find(
      (result) => result.key === `user:${userB}`
    )
    expect(failedResult).toMatchObject({ state: 'failed', received: 512, error: '超时' })
    const recovered = applyGroupFileMemberUpdate(failed, {
      key: `user:${userB}`,
      userId: userB,
      name: '乙',
      ip: '10.0.0.3',
      state: 'done',
      received: 2048,
      at: at() + 3
    })
    expect(JSON.parse(recovered).downloadedBy).toEqual(['乙'])
    expect(
      groupFileMemberResults(recovered).find((result) => result.key === `user:${userB}`)
    ).toMatchObject({
      state: 'done',
      received: 2048,
      error: ''
    })
  })

  it('keeps progress monotonic and preserves existing downloadedBy names without duplicates', () => {
    const targets = [{ userId: userA, name: '甲', ip: '10.0.0.2' }]
    const base = JSON.stringify({
      source: 'private-group-file',
      downloadedBy: ['甲', '旧成员'],
      memberResults: initialGroupFileMemberResults(targets, at())
    })
    const first = applyGroupFileMemberUpdate(base, {
      key: `user:${userA}`,
      userId: userA,
      name: '甲',
      ip: '10.0.0.2',
      state: 'transferring',
      received: 900,
      at: at() + 1
    })
    const second = applyGroupFileMemberUpdate(first, {
      key: `user:${userA}`,
      userId: userA,
      name: '甲',
      ip: '10.0.0.2',
      state: 'transferring',
      received: 300,
      at: at() + 2
    })
    expect(groupFileMemberResults(second)[0]).toMatchObject({
      state: 'transferring',
      received: 900
    })
    const done = applyGroupFileMemberUpdate(second, {
      key: `user:${userA}`,
      userId: userA,
      name: '甲',
      ip: '10.0.0.2',
      state: 'done',
      received: 1200,
      at: at() + 3
    })
    expect(JSON.parse(done).downloadedBy).toEqual(['甲', '旧成员'])
  })

  it('normalizes a failed message status to sent when a member result arrives', () => {
    const targets = [{ userId: userC, name: '丙', ip: '10.0.0.4' }]
    const message = {
      status: 'failed',
      meta: JSON.stringify({
        source: 'private-group-file',
        memberResults: initialGroupFileMemberResults(targets, at())
      })
    }
    const next = applyGroupFileMemberResult(message, {
      key: `user:${userC}`,
      userId: userC,
      name: '丙',
      ip: '10.0.0.4',
      state: 'done',
      received: 10,
      at: at() + 1
    })
    expect(next.status).toBe('sent')
    expect(groupFileMemberResults(next.meta)[0].state).toBe('done')
    expect(
      applyGroupFileMemberUpdate('', {
        key: 'ip:1.2.3.4',
        userId: '',
        name: '1.2.3.4',
        ip: '1.2.3.4',
        state: 'done',
        received: 5,
        at: at()
      }).includes('ip:1.2.3.4')
    ).toBe(true)
  })
})
