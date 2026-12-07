interface AppUser {
  id: string
  provider: 'microsoft'
  name: string
  email: string
  avatar?: string

  // 用户偏好
  locale?: string
  timezone?: string

  // 联系方式
  phone?: string
  phoneVerified?: boolean
}
