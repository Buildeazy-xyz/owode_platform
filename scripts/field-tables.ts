// Adds the Owodeexpress tables to the LIVE database in one transaction.
// Runs every file in prisma/sql in order (each is safe to run again).
// Run it BEFORE deploying the code that uses them (database first, then code).
//   cd ~/Documents/owode/owode-platform && export $(grep -v '^#' .env | grep DATABASE_URL | xargs) && npx tsx scripts/field-tables.ts
// It only creates new tables; it never changes or deletes existing data. Safe to run twice.
import { Client } from 'pg'
import * as fs from 'fs'
import * as path from 'path'

const TABLES = ['CashSaver', 'CashHandover', 'CashCollection', 'FieldVisit', 'CashWithdrawal', 'AgentShift', 'AgentPing', 'CardTransfer', 'SaverFix', 'SaverPhoto']

const main = async () => {
  const url = process.env.DATABASE_URL
  if (!url) { console.error('DATABASE_URL is not set'); process.exit(1) }
  const dir = path.join(__dirname, '../prisma/sql')
  const sql = fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).sort().map((f) => fs.readFileSync(path.join(dir, f), 'utf8')).join('\n')
  const db = new Client({ connectionString: url })
  await db.connect()
  try {
    const users = await db.query('SELECT count(*)::int AS n FROM "User"')
    console.log('Connected. Users in this database:', users.rows[0].n)
    await db.query('BEGIN')
    await db.query(sql)
    const found = await db.query(
      `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_name = ANY($1)`,
      [TABLES]
    )
    const have = new Set(found.rows.map((r: any) => r.table_name))
    const missing = TABLES.filter((t) => !have.has(t))
    if (missing.length) throw new Error('Missing after create: ' + missing.join(', '))
    await db.query('COMMIT')
    const after = await db.query('SELECT count(*)::int AS n FROM "User"')
    if (after.rows[0].n !== users.rows[0].n) throw new Error('User count changed — stop and tell Claude')
    console.log('OK — Owodeexpress tables ready:', TABLES.join(', '))
  } catch (e: any) {
    await db.query('ROLLBACK').catch(() => {})
    console.error('STOPPED, nothing was changed:', e.message)
    process.exitCode = 1
  } finally {
    await db.end()
  }
}
main()
