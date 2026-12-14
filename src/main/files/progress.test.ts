import { describe, expect, it } from 'vitest'
import { monotonicProgress } from './progress'

describe('monotonicProgress', () => {
  it('keeps the previous value when the peer reports a smaller offset', () => {
    expect(monotonicProgress(120, 80, 1000)).toBe(120)
  })

  it('advances when a larger offset arrives', () => {
    expect(monotonicProgress(120, 240, 1000)).toBe(240)
  })

  it('caps progress at the known file size', () => {
    expect(monotonicProgress(120, 5000, 1000)).toBe(1000)
  })

  it('accepts progress before the size is known', () => {
    expect(monotonicProgress(0, 32768, 0)).toBe(32768)
  })

  it('ignores invalid offsets', () => {
    expect(monotonicProgress(120, Number.NaN, 1000)).toBe(120)
    expect(monotonicProgress(120, -1, 1000)).toBe(120)
  })
})
