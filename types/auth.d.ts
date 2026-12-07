declare module 'h3' {
  interface H3EventContext {
    user: {
      id: string
      provider: 'microsoft'
      name?: string
      email?: string
    } | null
  }
}

export {}