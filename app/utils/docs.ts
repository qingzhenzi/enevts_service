import { marked } from 'marked'
import integrationMarkdown from '../../docs/device-integration.md?raw'
import apiMarkdown from '../../docs/device-api.md?raw'
import faceMarkdown from '../../docs/face-service.md?raw'
import faceDesignMarkdown from '../../docs/face-platform-design.md?raw'

export const DOCS = {
  integration: {
    title: '设备接入完整指南',
    description: '凭据、签名协议、心跳、打卡、重试、错误码和固件示例。',
    content: integrationMarkdown,
  },
  api: {
    title: 'API 参考',
    description: '设备接口与后台管理接口的字段、错误码和权限说明。',
    content: apiMarkdown,
  },
  face: {
    title: '人脸服务分离',
    description: '控制面与人脸服务的信任边界、登记/验证/删除流程、密钥与合规。',
    content: faceMarkdown,
  },
  design: {
    title: '独立人脸服务器设计',
    description: 'Server-first 架构、SeetaFace6 引擎、部署、安全合规与实施路线。',
    content: faceDesignMarkdown,
  },
} as const

export type DocSlug = keyof typeof DOCS

/** Markdown 里的相对链接在网页版里改成站内路由 */
export function rewriteDocLinks(html: string) {
  return html
    .replace(/href="device-api\.md(#[^"]*)?"/g, (_match, hash = '') => `href="/docs/api${hash}"`)
    .replace(/href="device-integration\.md(#[^"]*)?"/g, (_match, hash = '') => `href="/docs/integration${hash}"`)
    .replace(/href="face-service\.md(#[^"]*)?"/g, (_match, hash = '') => `href="/docs/face${hash}"`)
    .replace(/href="face-platform-design\.md(#[^"]*)?"/g, (_match, hash = '') => `href="/docs/design${hash}"`)
}

export function renderDoc(slug: DocSlug) {
  const doc = DOCS[slug]
  if (!doc) return ''

  const html = marked.parse(doc.content, { gfm: true, breaks: false })
  return rewriteDocLinks(typeof html === 'string' ? html : '')
}
