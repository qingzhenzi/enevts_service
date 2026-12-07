interface AppUser {
  id: string
  dbId: number
  username: string
  provider: 'microsoft'
  name: string
  email: string
  avatar: string | null

  // 用户偏好
  locale: string | null
  timezone: string | null

  // 联系方式
  phone: string | null
  phoneVerified: boolean
}
