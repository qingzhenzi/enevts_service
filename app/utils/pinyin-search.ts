import { parse } from 'tiny-pinyin'

export interface HighlightSegment {
  text: string
  hit: boolean
}

interface BuiltText {
  lower: string
  /** per-character lowercase pinyin syllable (latin chars map to themselves) */
  syllables: string[]
  /** concatenated syllables */
  full: string
  /** first letter of each syllable */
  initials: string
  /** start offset of each syllable inside `full` */
  offsets: number[]
}

const cache = new Map<string, BuiltText>()

/** Common polyphonic surnames: alternate reading for the leading character. */
const SURNAME_ALTERNATES: Record<string, string[]> = {
  '单': ['dan', 'shan'],
  '解': ['xie', 'jie'],
  '查': ['zha', 'cha'],
  '盖': ['ge', 'gai'],
  '仇': ['qiu'],
  '朴': ['pu'],
  '都': ['dou'],
  '折': ['she'],
  '阚': ['han'],
  '区': ['ou'],
  '尉': ['yu'],
  '繁': ['po'],
}

function build(text: string): BuiltText {
  const cached = cache.get(text)
  if (cached) return cached
  const syllables: string[] = []
  const tokens = parse(text) as Array<{ source: string; target: string; type: number }>
  for (const token of tokens) {
    const source = token.source ?? ''
    const target = (token.target ?? '').toLowerCase()
    if (source.length === 1) {
      if (token.type === 2 && target && /^[a-z]+$/.test(target)) {
        syllables.push(target)
      } else {
        syllables.push(source.toLowerCase())
      }
    } else {
      // multi-char latin runs: one syllable slot per character
      for (const char of source) syllables.push(char.toLowerCase())
    }
  }
  while (syllables.length < text.length) syllables.push(text[syllables.length]?.toLowerCase() ?? '')
  const offsets: number[] = []
  let full = ''
  let initials = ''
  for (const syllable of syllables) {
    offsets.push(full.length)
    full += syllable
    initials += syllable.charAt(0)
  }
  const built: BuiltText = { lower: text.toLowerCase(), syllables, full, initials, offsets }
  cache.set(text, built)
  return built
}

function normalizeQuery(query: string) {
  return query.toLowerCase().replace(/\s+/g, '')
}

/** char indexes in `text` covered by interval [start, end) of the concatenated syllables. */
function charsInRange(built: BuiltText, start: number, end: number, syllables = built.syllables, offsets = built.offsets) {
  const chars = new Set<number>()
  for (let i = 0; i < syllables.length; i += 1) {
    const from = offsets[i] ?? 0
    const to = from + syllables[i].length
    if (to > start && from < end) chars.add(i)
  }
  return chars
}

function rangesFromChars(text: string, chars: Set<number>): Array<[number, number]> {
  if (!chars.size) return []
  const sorted = [...chars].sort((a, b) => a - b)
  const ranges: Array<[number, number]> = []
  let start = sorted[0]!
  let prev = sorted[0]!
  for (const index of sorted.slice(1)) {
    if (index === prev + 1) {
      prev = index
      continue
    }
    ranges.push([start, prev + 1])
    start = index
    prev = index
  }
  ranges.push([start, prev + 1])
  return ranges.filter(([from, to]) => from < text.length && to > from)
}

function subsequenceChars(built: BuiltText, query: string): Set<number> {
  const chars = new Set<number>()
  let position = 0
  for (const char of query) {
    const found = built.full.indexOf(char, position)
    if (found < 0) return new Set()
    for (const index of charsInRange(built, found, found + 1)) chars.add(index)
    position = found + 1
  }
  return chars
}

/**
 * Match a search query against one text with Chinese substring, full-pinyin,
 * pinyin-initials and loose subsequence ("fuzzy") matching.
 * Returns matched char ranges ([start, end) indexes into `text`) for highlighting.
 */
export function matchSearchText(query: string, text: string): { matched: boolean; ranges: Array<[number, number]> } {
  const rawQuery = query.trim().toLowerCase()
  const normalized = normalizeQuery(query)
  if (!normalized) return { matched: true, ranges: [] }
  if (!text) return { matched: false, ranges: [] }
  const built = build(text)

  const direct = built.lower.indexOf(rawQuery)
  if (direct >= 0) return { matched: true, ranges: [[direct, direct + rawQuery.length]] }

  const fullIndex = built.full.indexOf(normalized)
  if (fullIndex >= 0) {
    return { matched: true, ranges: rangesFromChars(text, charsInRange(built, fullIndex, fullIndex + normalized.length)) }
  }

  const initialsIndex = built.initials.indexOf(normalized)
  if (initialsIndex >= 0) {
    const chars = new Set<number>()
    for (let i = initialsIndex; i < initialsIndex + normalized.length; i += 1) chars.add(i)
    return { matched: true, ranges: rangesFromChars(text, chars) }
  }

  const alternate = SURNAME_ALTERNATES[text.charAt(0)]
  if (alternate?.length) {
    const restFull = built.full.slice(built.syllables[0]?.length ?? 0)
    const restOffsets = built.offsets.slice(1).map(offset => offset - (built.syllables[0]?.length ?? 0))
    for (const reading of alternate) {
      const altFull = reading + restFull
      const at = altFull.indexOf(normalized)
      if (at >= 0) {
        const altSyllables = [reading, ...built.syllables.slice(1)]
        const altOffsets = [0, ...restOffsets.map(offset => offset + reading.length)]
        return { matched: true, ranges: rangesFromChars(text, charsInRange(built, at, at + normalized.length, altSyllables, altOffsets)) }
      }
    }
  }

  const fuzzy = subsequenceChars(built, normalized)
  if (fuzzy.size) return { matched: true, ranges: rangesFromChars(text, fuzzy) }

  if (alternate?.length) {
    const restFull = built.full.slice(built.syllables[0]?.length ?? 0)
    for (const reading of alternate) {
      const altBuilt: BuiltText = {
        ...built,
        syllables: [reading, ...built.syllables.slice(1)],
        full: reading + restFull,
        offsets: [0, ...built.offsets.slice(1).map(offset => offset - (built.syllables[0]?.length ?? 0) + reading.length)],
      }
      const chars = subsequenceChars(altBuilt, normalized)
      if (chars.size) return { matched: true, ranges: rangesFromChars(text, chars) }
    }
  }

  return { matched: false, ranges: [] }
}

export function matchesSearch(query: string, texts: Array<string | null | undefined>): boolean {
  if (!normalizeQuery(query)) return true
  return texts.some(text => text != null && matchSearchText(query, String(text)).matched)
}

export function highlightSegments(text: string, query: string): HighlightSegment[] {
  if (!text) return []
  const { ranges } = matchSearchText(query, text)
  if (!ranges.length) return [{ text, hit: false }]
  const segments: HighlightSegment[] = []
  let cursor = 0
  for (const [from, to] of ranges) {
    if (from > cursor) segments.push({ text: text.slice(cursor, from), hit: false })
    segments.push({ text: text.slice(from, to), hit: true })
    cursor = to
  }
  if (cursor < text.length) segments.push({ text: text.slice(cursor), hit: false })
  return segments.filter(segment => segment.text)
}

export function filterBySearch<T>(
  items: T[],
  query: string,
  textsOf: (item: T) => Array<string | null | undefined>,
): T[] {
  if (!normalizeQuery(query)) return items
  return items.filter(item => matchesSearch(query, textsOf(item)))
}
