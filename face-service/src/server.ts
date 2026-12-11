import { createServer as createHttpServer } from 'node:http'
import { createServer as createHttpsServer } from 'node:https'
import { loadConfig } from './config.ts'
import { FaceStore } from './db.ts'
import { createFaceApp } from './app.ts'

const config = loadConfig()
const store = new FaceStore(config.dbPath, { vacuumOnDelete: config.vacuumOnDelete })
const app = createFaceApp({ config, store })

const server = config.tls
  ? createHttpsServer({ cert: config.tls.cert, key: config.tls.key }, app)
  : createHttpServer(app)

server.requestTimeout = 30_000
server.headersTimeout = 15_000
server.keepAliveTimeout = 5_000

for (const warning of config.warnings) {
  console.warn(JSON.stringify({ ts: new Date().toISOString(), level: 'warn', msg: 'face.startup.warning', warning }))
}

server.on('error', (err) => {
  console.error(JSON.stringify({
    ts: new Date().toISOString(),
    level: 'error',
    msg: 'face.server.error',
    message: err.message,
  }))
  store.close()
  process.exit(1)
})

server.listen(config.port, config.host, () => {
  console.log(JSON.stringify({
    ts: new Date().toISOString(),
    level: 'info',
    msg: 'face.server.started',
    host: config.host,
    port: config.port,
    tls: Boolean(config.tls),
    provider: config.provider,
    dbPath: config.dbPath,
    matchThreshold: config.matchThreshold,
    livenessRequired: config.livenessRequired,
  }))
})

let closing = false

function shutdown(signal: string) {
  if (closing) return
  closing = true
  console.log(JSON.stringify({ ts: new Date().toISOString(), level: 'info', msg: 'face.server.stopping', signal }))

  const force = setTimeout(() => {
    console.error(JSON.stringify({ ts: new Date().toISOString(), level: 'error', msg: 'face.server.force_exit' }))
    process.exit(1)
  }, 10_000)
  force.unref()

  server.close(() => {
    clearTimeout(force)
    store.close()
    process.exit(0)
  })
}

process.on('SIGTERM', () => shutdown('SIGTERM'))
process.on('SIGINT', () => shutdown('SIGINT'))
