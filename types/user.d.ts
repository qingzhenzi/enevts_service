type UserRole = 'user' | 'admin' | 'superadmin'
type UserStatus = 'active' | 'disabled'

interface AppUser {
  id: string
  dbId: number
  username: string
  provider: string
  name: string
  email: string
  avatar: string | null

  // 权限。superadmin 由 SUPER_ADMIN_EMAILS 或数据库保留值产生，系统内不可修改
  role: UserRole
  status: UserStatus

  // 用户偏好
  locale: string | null
  timezone: string | null

  // 联系方式
  phone: string | null
  phoneVerified: boolean
}
