declare module '#auth-utils' {
  interface User extends AppUser {}
}

declare module 'h3' {
  interface H3EventContext {
    user: AppUser | null
    /** 只有通过 requireDevice() 的请求才有值 */
    device?: DevicePrincipal | null
  }
}

export {}
