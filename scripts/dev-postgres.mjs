// `npm run dev:pg`: the website on a real PostgreSQL server on this computer, through the same
// driver as production (DATABASE_URL), so you can test sales etc. without touching Supabase.
// Data is kept in ./data-pg between runs. Delete that folder to start empty.
import EmbeddedPostgres from 'embedded-postgres'
import { spawn } from 'node:child_process'
import fs from 'node:fs'

const PORT = Number(process.env.DEV_PG_PORT) || 54329
const fresh = !fs.existsSync('./data-pg/PG_VERSION')
const pg = new EmbeddedPostgres({ databaseDir: './data-pg', user: 'postgres', password: 'localtest', port: PORT, persistent: true })
if (fresh) await pg.initialise()
try {
  await pg.start()
} catch {
  console.error(`\n  Could not start PostgreSQL on port ${PORT}. Is another copy already running? Close it, or run with DEV_PG_PORT=54330.\n`)
  process.exit(1)
}
await pg.createDatabase('shop').catch(() => {}) // already there on later runs
console.log(`\n  Local PostgreSQL ready on port ${PORT} (data in ./data-pg)\n`)

const vite = spawn('npx', ['vite', '--open'], {
  stdio: 'inherit',
  env: { ...process.env, DATABASE_URL: `postgresql://postgres:localtest@127.0.0.1:${PORT}/shop`, DEV_USE_REMOTE_DB: '1' },
})
const stop = async () => { vite.kill(); await pg.stop(); process.exit(0) }
process.on('SIGINT', stop)
process.on('SIGTERM', stop)
vite.on('exit', stop)
