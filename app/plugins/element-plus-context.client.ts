import {
  ElLoading,
  ElMessage,
  ElMessageBox,
  ElNotification,
} from 'element-plus'

/**
 * Element Plus 的服务式组件（ElMessage / ElMessageBox / ElNotification）被调用时
 * 默认拿不到应用的 appContext，各自维护一套独立的 z-index 计数器；
 * 结果是对话框里的确认框/提示（2001 左右）会比已打开的 el-dialog（200x+）低，
 * 被压在下面看不见。
 *
 * 把主应用的 appContext 交给它们，让所有弹层共用 nuxt 模块注入的同一个
 * ZINDEX_INJECTION_KEY 计数器。
 */
export default defineNuxtPlugin((nuxtApp) => {
  const context = nuxtApp.vueApp._context
  ;(ElMessage as any)._context = context
  ;(ElMessageBox as any)._context = context
  ;(ElNotification as any)._context = context
  ;(ElLoading.service as any)._context = context
  ;(ElLoading.directive as any)._context = context
})
