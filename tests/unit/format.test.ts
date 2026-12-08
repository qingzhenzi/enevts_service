import { describe, expect, it } from 'vitest'
import { formatDuration } from '../../app/utils/format'

describe('formatDuration', () => {
  it('formats seconds, minutes, hours and days', () => {
    expect(formatDuration(0)).toBe('0 秒')
    expect(formatDuration(59)).toBe('59 秒')
    expect(formatDuration(60)).toBe('1 分钟')
    expect(formatDuration(3_600)).toBe('1 小时')
    expect(formatDuration(3_660)).toBe('1 小时 1 分')
    expect(formatDuration(86_400)).toBe('1 天')
    expect(formatDuration(90_000)).toBe('1 天 1 小时')
  })

  it('treats negative/null as zero', () => {
    expect(formatDuration(-5)).toBe('0 秒')
    expect(formatDuration(null)).toBe('0 秒')
  })
})
