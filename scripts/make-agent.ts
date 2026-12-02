// Makes an Owodeexpress field agent from your Mac (until the dashboard has its own button).
//   cd ~/Documents/owode/owode-platform && export $(grep -v '^#' .env | grep DATABASE_URL | xargs) && npx tsx scripts/make-agent.ts
// The agent then opens Owodeexpress, taps "Forgot password" and sets their own password with the SMS code.
import { prisma } from '../src/config/database'
import * as readline from 'readline'

const ask = (q: string): Promise<string> => {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout })
  return new Promise((res) => rl.question(q, (a) => { rl.close(); res(a.trim()) }))
}
const norm = (p: string) => { const s = p.replace(/\D/g, ''); return s.startsWith('234') ? '0' + s.slice(3) : s.startsWith('0') ? s : '0' + s }

const main = async () => {
  const fullName = await ask('Agent full name: ')
  const phone = norm(await ask('Agent phone: '))
  if (!fullName || !/^0[789][01]\d{8}$/.test(phone)) { console.log('Enter a name and a valid 11-digit number'); process.exit(1) }
  const existing = await prisma.user.findUnique({ where: { phone }, include: { wallet: true } })
  if (existing) {
    if (existing.role === 'AGENT') { console.log('Already an agent:', existing.fullName); process.exit(0) }
    if (existing.role !== 'CONTRIBUTOR') { console.log('That number is another staff account. Use a different number.'); process.exit(1) }
    if ((existing.wallet?.balance || 0) > 0) { console.log('That OWODE account has money in its wallet. Use a different number.'); process.exit(1) }
    if (await prisma.cashSaver.findUnique({ where: { userId: existing.id } })) { console.log('That number is a saver. Use a different number.'); process.exit(1) }
    await prisma.user.update({ where: { id: existing.id }, data: { role: 'AGENT', fullName } })
    console.log('Done: existing account is now an agent —', fullName, '(they sign in with their usual password)')
    process.exit(0)
  }
  await prisma.user.create({ data: { fullName, phone, password: null, pin: '', transactionPin: '', role: 'AGENT', isVerified: true, wallet: { create: { balance: 0 } } } })
  console.log('Done: agent created —', fullName, '. They tap "Forgot password" in Owodeexpress to set a password.')
  process.exit(0)
}
main().catch((e) => { console.error('ERROR:', e.message); process.exit(1) })
