declare module '#auth-utils' {
  interface User extends AppUser {}
}

declare module 'h3' {
  interface H3EventContext {
    user: AppUser | null
  }
}

export {}
