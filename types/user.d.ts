type UserRole = 'user' | 'admin'

interface AppUser {
  id: string
  dbId: number
  username: string
  provider: string
  name: string
  email: string
  avatar: string | null

  // 权限
  role: UserRole

  // 用户偏好
  locale: string | null
  timezone: string | null

  // 联系方式
  phone: string | null
  phoneVerified: boolean
}
