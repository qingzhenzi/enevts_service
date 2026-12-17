export const DEFAULT_TERMINAL_BRAND = 'Powered by QEStudio'

export function normalizeTerminalBrandExtra(extra?: string | null) {
  const value = typeof extra === 'string' ? extra.trim() : ''
  if (!value || value === DEFAULT_TERMINAL_BRAND) return ''
  if (value.startsWith(DEFAULT_TERMINAL_BRAND)) {
    return value.slice(DEFAULT_TERMINAL_BRAND.length).replace(/^\s*×\s*/, '').trim()
  }
  return value.replace(/^×\s*/, '')
}

/** 显示用品牌标识：固定前缀 + 后台配置的附加内容。 */
export function formatTerminalBrand(extra?: string | null) {
  const value = normalizeTerminalBrandExtra(extra)
  if (!value) return DEFAULT_TERMINAL_BRAND
  return `${DEFAULT_TERMINAL_BRAND} × ${value}`
}
