import { describe, expect, it } from 'vitest'
import { matchImageReverse, type ImageReversePush } from './image-reverse'

describe('matchImageReverse', () => {
  const pushes = new Map<number, ImageReversePush[]>([
    [101, [{ ip: '10.0.0.2', taskId: 'a1' }]],
    [102, [{ ip: '10.0.0.2', taskId: 'a2' }]],
    [201, [{ ip: '10.0.0.3', taskId: 'b1' }]]
  ])

  it('matches each member by its own reverse task id', () => {
    expect(matchImageReverse(pushes, '10.0.0.2', 'a2', new Set())).toBe(102)
    expect(matchImageReverse(pushes, '10.0.0.3', 'b1', new Set())).toBe(201)
  })

  it('matches native clients that send the local file id', () => {
    expect(matchImageReverse(pushes, '10.0.0.3', '201', new Set())).toBe(201)
    expect(matchImageReverse(pushes, '10.0.0.3', 'pf201', new Set())).toBe(201)
  })

  it('assigns unknown task ids to the next image of that member only', () => {
    expect(matchImageReverse(pushes, '10.0.0.2', 'native-1', new Set())).toBe(101)
    expect(matchImageReverse(pushes, '10.0.0.2', 'native-1', new Set(['101:10.0.0.2']))).toBe(102)
    expect(
      matchImageReverse(pushes, '10.0.0.2', 'native-2', new Set(['101:10.0.0.2', '102:10.0.0.2']))
    ).toBeNull()
    expect(matchImageReverse(pushes, '10.0.0.9', 'unknown', new Set())).toBeNull()
  })
})
