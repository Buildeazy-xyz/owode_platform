// Brings a field agent's paper book into Owodeexpress: one saver per line of the book, all under that agent.
// Most book savers have no phone number yet, so each gets a "no phone yet" placeholder; the agent adds the
// real number (and fixes any misspelt name) from the saver's page in Owodeexpress. Nobody is texted.
//
// 1. Add the agent first on owodeagent.com → Field agents → Add agent.
// 2. Look first (changes nothing):
//      cd ~/Documents/owode/owode-platform && export $(grep -v '^#' .env | grep DATABASE_URL | xargs) && npx tsx scripts/import-agent-book.ts --agent 080XXXXXXXX --file ../agent-books/mary.json
// 3. Then add them: the same command with --apply at the end.
// Safe to run twice: savers already brought in from the same book line are skipped.
// --undo (with --apply) removes savers this book brought in, but only those with no records at all yet.
import crypto from 'crypto'
import * as fs from 'fs'
import { prisma } from '../src/config/database'
import { NO_PHONE } from '../src/services/field.service'

type Line = { key: string; name: string; amount: number | null; occupation?: string | null; area?: string | null; frequency?: string }

const arg = (name: string) => {
  const i = process.argv.indexOf('--' + name)
  return i > 0 ? process.argv[i + 1] : undefined
}
const flag = (name: string) => process.argv.includes('--' + name)
const norm = (p: string) => { const s = String(p || '').replace(/\D/g, ''); return s.startsWith('234') ? '0' + s.slice(3) : s.startsWith('0') ? s : '0' + s }
const clean = (v: unknown, max: number) => { const s = String(v ?? '').replace(/\s+/g, ' ').trim(); return s ? s.slice(0, max) : null }
const naira = (n: number) => '₦' + n.toLocaleString('en-NG')

const main = async () => {
  const phone = norm(arg('agent') || '')
  const file = arg('file')
  const apply = flag('apply'), undo = flag('undo')
  if (!/^0[789][01]\d{8}$/.test(phone) || !file) {
    console.log('Usage: npx tsx scripts/import-agent-book.ts --agent 080XXXXXXXX --file ../agent-books/mary.json [--apply] [--undo]')
    process.exit(1)
  }
  const agent = await prisma.user.findUnique({ where: { phone } })
  if (!agent || agent.role !== 'AGENT') {
    console.log(`No agent with the number ${phone}. Add them first on owodeagent.com → Field agents → Add agent.`)
    process.exit(1)
  }
  const book = JSON.parse(fs.readFileSync(file, 'utf8')) as { book: string; lines: Line[] }
  if (!book?.book || !Array.isArray(book.lines) || !book.lines.length) { console.log('That file has no book lines.'); process.exit(1) }
  // The same book line for the same agent always gets the same placeholder, so a second run skips it.
  const placeholder = (key: string) => NO_PHONE + crypto.createHash('sha256').update(`${agent.id}|${book.book}|${key}`).digest('hex').slice(0, 16)

  console.log(`${apply ? '' : 'LOOKING ONLY (add --apply to make changes). '}Agent: ${agent.fullName} (${phone}). Book: ${book.book}, ${book.lines.length} lines.`)

  if (undo) {
    const phones = book.lines.map((l) => placeholder(l.key))
    const users = await prisma.user.findMany({ where: { phone: { in: phones } }, select: { id: true, fullName: true } })
    const savers = await prisma.cashSaver.findMany({ where: { userId: { in: users.map((u) => u.id) } }, select: { id: true, userId: true } })
    const busy = new Set<string>()
    for (const s of savers) {
      const [c, v, w, k, f] = await Promise.all([
        prisma.cashCollection.count({ where: { saverId: s.id } }), prisma.fieldVisit.count({ where: { saverId: s.id } }),
        prisma.cashWithdrawal.count({ where: { saverId: s.id } }), prisma.cardTransfer.count({ where: { saverId: s.id } }), prisma.saverFix.count({ where: { saverId: s.id } }),
      ])
      const ph = await prisma.saverPhoto.count({ where: { saverId: s.id } }).catch(() => 1)
      if (c + v + w + k + f + ph) busy.add(s.userId)
    }
    const removable = users.filter((u) => !busy.has(u.id))
    console.log(`${removable.length} savers from this book can be removed; ${busy.size} kept because they already have records.`)
    if (apply && removable.length) {
      const ids = removable.map((u) => u.id)
      await prisma.$transaction(async (tx) => {
        await tx.cashSaver.deleteMany({ where: { userId: { in: ids } } })
        await tx.wallet.deleteMany({ where: { userId: { in: ids }, balance: 0 } })
        await tx.user.deleteMany({ where: { id: { in: ids }, phone: { startsWith: NO_PHONE }, password: null } })
      }, { timeout: 60_000 })
      console.log(`Removed ${removable.length}.`)
    }
    process.exit(0)
  }

  const skipped: string[] = []
  const toAdd: (Line & { phone: string; plan: number; frequency: string })[] = []
  let already = 0
  const seen = new Set<string>()
  for (const l of book.lines) {
    const key = String(l.key || '').trim()
    const name = clean(l.name, 80)
    if (!key || !name) { skipped.push(`${key || '?'}: no name`); continue }
    if (seen.has(key)) { skipped.push(`${key}: line repeated in the file`); continue }
    seen.add(key)
    const plan = Number(l.amount)
    if (!Number.isFinite(plan) || plan < 50 || plan > 1_000_000) { skipped.push(`${key} ${name}: no amount in the book — add them in the app once you know it`); continue }
    const frequency = ['daily', 'weekly', 'monthly'].includes(String(l.frequency)) ? String(l.frequency) : 'daily'
    const ph = placeholder(key)
    if (await prisma.user.findUnique({ where: { phone: ph }, select: { id: true } })) { already++; continue }
    toAdd.push({ ...l, name, phone: ph, plan, frequency })
  }

  const total = toAdd.reduce((t, l) => t + l.plan, 0)
  console.log(`To add: ${toAdd.length} savers (plans add up to ${naira(total)} a day). Already in: ${already}. Skipped: ${skipped.length}.`)
  for (const l of toAdd.slice(0, 5)) console.log(`  e.g. ${l.key}  ${l.name}  ${naira(l.plan)} ${l.frequency}${l.area ? '  · ' + l.area : ''}`)
  if (skipped.length) console.log('Skipped:\n  ' + skipped.join('\n  '))
  if (!apply) { console.log('Nothing changed. Run the same command with --apply to add them.'); process.exit(0) }

  let added = 0
  for (let i = 0; i < toAdd.length; i += 25) {
    const batch = toAdd.slice(i, i + 25)
    await prisma.$transaction(async (tx) => {
      for (const l of batch) {
        const u = await tx.user.create({
          data: { fullName: l.name, phone: l.phone, password: null, pin: '', transactionPin: '', role: 'CONTRIBUTOR', wallet: { create: { balance: 0, totalSaved: 0, totalPayout: 0 } } },
        })
        await tx.cashSaver.create({
          data: { userId: u.id, agentId: agent.id, planAmount: l.plan, frequency: l.frequency, occupation: clean(l.occupation, 60), area: clean(l.area, 60) },
        })
        added++
      }
    }, { timeout: 60_000 })
  }
  console.log(`Done: ${added} savers added to ${agent.fullName}. They show on ${agent.fullName.split(' ')[0]}'s round in Owodeexpress with "No phone yet".`)
  process.exit(0)
}
main().catch((e) => { console.error('STOPPED:', e.message); process.exit(1) })
