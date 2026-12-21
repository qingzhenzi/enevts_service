import { afterAll, describe, expect, it } from 'vitest'
import { setup, fetch as nuxtFetch } from '@nuxt/test-utils/e2e'
import Database from 'better-sqlite3'
import { mkdirSync, rmSync } from 'node:fs'
import { resolve } from 'node:path'

const dbPath = resolve('data/e2e-admin-users.db')
mkdirSync('data', { recursive: true })
for (const suffix of ['', '-wal', '-shm']) rmSync(dbPath + suffix, { force: true })

await setup({
  server: true,
  port: 3195,
  env: {
    NUXT_APP_SECRET: 'e2e-admin-users-app-secret-0123456789',
    DATABASE_URL: dbPath,
    DB_DIALECT: 'sqlite',
    LOG_TO_FILE: 'false',
    NUXT_TELEMETRY_DISABLED: '1',
    SETUP_TOKEN: '',
    DEVICE_RATE_LIMIT_PER_MIN: '1000',
    DEVICE_AUTH_FAILURE_LIMIT_PER_MIN: '1000',
  },
})

const db = new Database(dbPath)

function sessionCookie(response: Response) {
  const cookies = response.headers.getSetCookie?.() ?? [response.headers.get('set-cookie') ?? '']
  return cookies
    .map(cookie => cookie.split(';')[0])
    .find(cookie => cookie.startsWith('nuxt-auth-session='))
}

async function jsonPost(path: string, body: unknown, cookie?: string) {
  const response = await nuxtFetch(path, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(cookie ? { cookie } : {}),
    },
    body: JSON.stringify(body),
  })
  const text = await response.text()
  let data: any = null
  try { data = text ? JSON.parse(text) : null } catch { data = text }
  return { status: response.status, data, cookie: sessionCookie(response) }
}

afterAll(() => {
  db.close()
  for (const suffix of ['', '-wal', '-shm']) rmSync(dbPath + suffix, { force: true })
})

describe('admin user creation', () => {
  let adminCookie = ''

  it('sets up the first admin and creates a local user', async () => {
    const setupRes = await jsonPost('/api/auth/setup', {
      email: 'admin@example.com',
      password: 'Admin-Pass-1234',
      name: 'Admin',
    })
    expect(setupRes.status).toBe(200)
    expect(setupRes.data.user.role).toBe('superadmin')
    adminCookie = setupRes.cookie ?? ''
    expect(adminCookie).toContain('nuxt-auth-session=')

    const created = await jsonPost('/api/admin/users', {
      username: 'alice',
      name: 'Alice',
      email: 'alice@example.com',
      password: 'Alice-Pass-1234',
    }, adminCookie)
    expect(created.status).toBe(200)
    expect(created.data.user.username).toBe('alice')
    expect(created.data.user.role).toBe('user')
    expect(created.data.user.email).toBe('alice@example.com')

    const row = db.prepare('select provider, external_id, password_hash, role, status from users where username = ?').get('alice') as any
    expect(row.provider).toBe('local')
    expect(row.external_id).toBe('alice')
    expect(row.role).toBe('user')
    expect(row.status).toBe('active')
    expect(String(row.password_hash).startsWith('scrypt$')).toBe(true)
  })

  it('rejects duplicates, weak passwords and unauthenticated calls', async () => {
    const duplicate = await jsonPost('/api/admin/users', {
      username: 'alice',
      password: 'Another-Pass-1234',
    }, adminCookie)
    expect(duplicate.status).toBe(409)

    const weak = await jsonPost('/api/admin/users', {
      username: 'bob',
      password: 'short',
    }, adminCookie)
    expect(weak.status).toBe(400)

    const noAuth = await jsonPost('/api/admin/users', {
      username: 'carol',
      password: 'Carol-Pass-1234',
    })
    expect(noAuth.status).toBe(401)
  })

  it('lets the created user log in with the new password', async () => {
    const login = await jsonPost('/api/auth/password/login', {
      login: 'alice',
      password: 'Alice-Pass-1234',
    })
    expect(login.status).toBe(200)
    expect(login.cookie).toContain('nuxt-auth-session=')

    const forbidden = await nuxtFetch('/api/admin/users', {
      headers: { cookie: login.cookie ?? '' },
    })
    expect(forbidden.status).toBe(403)
  })

  it('lets a user update their display name without changing the unique username', async () => {
    const login = await jsonPost('/api/auth/password/login', {
      login: 'alice',
      password: 'Alice-Pass-1234',
    })
    expect(login.status).toBe(200)
    const cookie = login.cookie ?? ''

    const patchRes = await nuxtFetch('/api/me', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ name: '  Alice Display  ' }),
    })
    expect(patchRes.status).toBe(200)
    const patched = await patchRes.json() as any
    expect(patched.user.name).toBe('Alice Display')
    expect(patched.user.username).toBe('alice')
    expect(patched.user.email).toBe('alice@example.com')

    const meRes = await nuxtFetch('/api/me', { headers: { cookie } })
    expect(meRes.status).toBe(200)
    const me = await meRes.json() as any
    expect(me.user.name).toBe('Alice Display')
    expect(me.user.username).toBe('alice')

    const row = db.prepare('select username, name, email from users where username = ?').get('alice') as any
    expect(row.username).toBe('alice')
    expect(row.name).toBe('Alice Display')
    expect(row.email).toBe('alice@example.com')

    const emptyName = await nuxtFetch('/api/me', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ name: '   ' }),
    })
    expect(emptyName.status).toBe(400)

    const tooLong = await nuxtFetch('/api/me', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ name: 'a'.repeat(65) }),
    })
    expect(tooLong.status).toBe(400)
  })

  it('records admin and login operations in the audit log', async () => {
    const response = await nuxtFetch('/api/admin/audit?limit=100', {
      headers: { cookie: adminCookie },
    })
    expect(response.status).toBe(200)
    const data = await response.json() as any
    const events = data.items.map((item: any) => `${item.action}:${item.outcome}`)
    expect(events).toContain('auth.setup:success')
    expect(events).toContain('user.create:success')
    expect(events).toContain('auth.login:success')

    const created = data.items.find((item: any) => item.action === 'user.create' && item.outcome === 'success')
    expect(created.actorEmail).toBe('admin@example.com')
    expect(created.targetType).toBe('user')
    expect(created.targetId).toBeTruthy()

    const filtered = await nuxtFetch('/api/admin/audit?action=auth.login&outcome=success', {
      headers: { cookie: adminCookie },
    })
    expect(filtered.status).toBe(200)
    const filteredData = await filtered.json() as any
    expect(filteredData.items.length).toBeGreaterThan(0)
    expect(filteredData.items.every((item: any) => item.action === 'auth.login')).toBe(true)

    const noAuth = await nuxtFetch('/api/admin/audit')
    expect(noAuth.status).toBe(401)
  })
})
