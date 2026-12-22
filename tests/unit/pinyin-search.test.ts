import { describe, expect, it } from 'vitest'
import { highlightSegments, matchSearchText, matchesSearch } from '../../app/utils/pinyin-search'

describe('matchSearchText', () => {
  it('matches Chinese substrings and reports ranges', () => {
    expect(matchSearchText('叶', '叶彪')).toEqual({ matched: true, ranges: [[0, 1]] })
    expect(matchSearchText('彪', '叶彪')).toEqual({ matched: true, ranges: [[1, 2]] })
  })

  it('matches full pinyin across syllable boundaries', () => {
    expect(matchSearchText('yebiao', '叶彪')).toEqual({ matched: true, ranges: [[0, 2]] })
    expect(matchSearchText('bia', '叶彪')).toEqual({ matched: true, ranges: [[1, 2]] })
    expect(matchSearchText('ye biao', '叶彪')).toEqual({ matched: true, ranges: [[0, 2]] })
  })

  it('matches pinyin initials case-insensitively', () => {
    expect(matchSearchText('yb', '叶彪')).toEqual({ matched: true, ranges: [[0, 2]] })
    expect(matchSearchText('ZW', '张伟')).toEqual({ matched: true, ranges: [[0, 2]] })
    expect(matchSearchText('zge', '张伟').matched).toBe(true)
  })

  it('falls back to loose subsequence matching', () => {
    expect(matchSearchText('yba', '叶彪')).toEqual({ matched: true, ranges: [[0, 2]] })
    expect(matchSearchText('ybw', '叶彪').matched).toBe(false)
    expect(matchSearchText('xyz', '张伟').matched).toBe(false)
  })

  it('matches latin text such as uids', () => {
    expect(matchSearchText('FE42', 'u_fe428ff224bc')).toEqual({ matched: true, ranges: [[2, 6]] })
  })

  it('accepts alternate readings of polyphonic surnames', () => {
    expect(matchSearchText('danwei', '单伟')).toEqual({ matched: true, ranges: [[0, 2]] })
    expect(matchSearchText('shanwei', '单伟')).toEqual({ matched: true, ranges: [[0, 2]] })
  })

  it('treats an empty query as matching everything', () => {
    expect(matchSearchText('', '叶彪')).toEqual({ matched: true, ranges: [] })
    expect(matchesSearch('  ', ['张伟'])).toBe(true)
  })
})

describe('matchesSearch / highlightSegments', () => {
  it('matches when any field matches', () => {
    expect(matchesSearch('yb', ['叶彪', 'u_fe428ff224bc', ''])).toBe(true)
    expect(matchesSearch('fe42', ['叶彪', 'u_fe428ff224bc'])).toBe(true)
    expect(matchesSearch('renshi', ['叶彪', '人事部'])).toBe(true)
    expect(matchesSearch('nope', ['叶彪', 'u_x'])).toBe(false)
  })

  it('splits text into hit and plain segments', () => {
    expect(highlightSegments('叶彪（u_fe42）', 'yb')).toEqual([
      { text: '叶彪', hit: true },
      { text: '（u_fe42）', hit: false },
    ])
    expect(highlightSegments('叶彪', 'xyz')).toEqual([{ text: '叶彪', hit: false }])
  })
})
