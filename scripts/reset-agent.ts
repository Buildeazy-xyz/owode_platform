// Clears ONE field agent's Owodeexpress work so they start like a new agent: their savers, payments,
// no-payment visits, hand-ins, withdrawals, paper cards, name/phone fixes, working days and location trail.
// The agent's own login, password, PIN and name stay. Other agents are never touched.
// A saver's OWODE account is removed too only if it was made just for this (never signed in to OWODE Alajo,
// no money and no other OWODE records); any other account is kept and only loses its Cash Ajo.
//
// Take a backup first, then look (changes nothing):
//   cd ~/Documents/owode/owode-platform && export $(grep -v '^#' .env | grep DATABASE_URL | xargs) && npx tsx scripts/dump.ts && npx tsx scripts/reset-agent.ts --agent 080XXXXXXXX
// Then clear: the same reset command with --apply at the end. This cannot be undone (the backup can restore it).
import { prisma } from '../src/config/database'

const arg = (name: string) => {
  const i = process.argv.indexOf('--' + name)
  return i > 0 ? process.argv[i + 1] : undefined
}
const norm = (p: string) => { const s = String(p || '').replace(/\D/g, ''); return s.startsWith('234') ? '0' + s.slice(3) : s.startsWith('0') ? s : '0' + s }
const naira = (n: number) => '₦' + Math.round(n).toLocaleString('en-NG')

const main = async () => {
  const phone = norm(arg('agent') || '')
  const apply = process.argv.includes('--apply')
  if (!/^0[789][01]\d{8}$/.test(phone)) {
    console.log('Usage: npx tsx scripts/reset-agent.ts --agent 080XXXXXXXX [--apply]')
    process.exit(1)
  }
  const agent = await prisma.user.findUnique({ where: { phone }, select: { id: true, fullName: true, role: true } })
  if (!agent || agent.role !== 'AGENT') { console.log(`No field agent with the number ${phone}.`); process.exit(1) }

  const savers = await prisma.cashSaver.findMany({ where: { agentId: agent.id }, select: { id: true, userId: true } })
  const S = savers.map((s) => s.id)
  const mine = { saverId: { in: S } }
  const [cards, fixes, wds, visits, pays, money] = await Promise.all([
    prisma.cardTransfer.count({ where: mine }), prisma.saverFix.count({ where: mine }), prisma.cashWithdrawal.count({ where: mine }),
    prisma.fieldVisit.count({ where: mine }), prisma.cashCollection.count({ where: mine }),
    prisma.cashCollection.aggregate({ where: { ...mine, status: { not: 'VOIDED' } }, _sum: { amount: true } }),
  ])
  // Work this agent did on savers who now belong to another agent stays with those savers.
  const elsewhere = { agentId: agent.id, saverId: { notIn: S } }
  const [keptPays, keptVisits, keptWds] = await Promise.all([
    prisma.cashCollection.count({ where: elsewhere }), prisma.fieldVisit.count({ where: elsewhere }), prisma.cashWithdrawal.count({ where: elsewhere }),
  ])
  const [handovers, shifts, pings] = await Promise.all([
    prisma.cashHandover.findMany({ where: { agentId: agent.id }, select: { id: true } }),
    prisma.agentShift.count({ where: { agentId: agent.id } }), prisma.agentPing.count({ where: { agentId: agent.id } }),
  ])

  // Savers' accounts made only for this agent: never signed in to Alajo, no money, nothing else on OWODE.
  const removable: string[] = []
  for (const s of savers) {
    const u = await prisma.user.findUnique({ where: { id: s.userId }, select: { id: true, password: true, role: true, wallet: { select: { id: true, balance: true } } } })
    if (!u || u.password || u.role !== 'CONTRIBUTOR' || (u.wallet && u.wallet.balance !== 0)) continue
    // If any check can't run, the account is kept (never removed on a guess).
    const n = (p: Promise<number>) => p.catch(() => 1)
    const [tx, ajo, dflt, goals, events, other] = await Promise.all([
      u.wallet ? n(prisma.transaction.count({ where: { walletId: u.wallet.id } })) : 0,
      n(prisma.ajoMember.count({ where: { userId: u.id } })), n(prisma.defaultRecord.count({ where: { userId: u.id } })),
      n(prisma.savingsGoal.count({ where: { userId: u.id } })), n(prisma.paymentEvent.count({ where: { userId: u.id } })),
      n(prisma.cashCollection.count({ where: { agentId: u.id } })),
    ])
    if (!tx && !ajo && !dflt && !goals && !events && !other) removable.push(u.id)
  }

  console.log(`${apply ? '' : 'LOOKING ONLY (add --apply to clear). '}Agent: ${agent.fullName} (${phone})`)
  console.log(`  savers ${savers.length} (OWODE accounts removed with them: ${removable.length}; kept: ${savers.length - removable.length})`)
  console.log(`  payments ${pays} (${naira(money._sum.amount || 0)}), no-payment visits ${visits}, withdrawals ${wds}, paper cards ${cards}, name/phone fixes ${fixes}`)
  console.log(`  hand-ins ${handovers.length}, working days ${shifts}, trail points ${pings}`)
  if (keptPays + keptVisits + keptWds) console.log(`  kept: ${keptPays} payments, ${keptVisits} visits, ${keptWds} withdrawals on savers now with other agents`)
  if (!apply) { console.log('Nothing changed. Run the same command with --apply to clear it.'); process.exit(0) }

  await prisma.$transaction(async (tx) => {
    await tx.cardTransfer.deleteMany({ where: mine })
    await tx.saverFix.deleteMany({ where: mine })
    await tx.cashWithdrawal.deleteMany({ where: mine })
    await tx.fieldVisit.deleteMany({ where: mine })
    await tx.cashCollection.deleteMany({ where: mine })
    // A hand-in still holding a payment for another agent's saver is kept.
    const held = new Set((await tx.cashCollection.findMany({ where: { handoverId: { in: handovers.map((h) => h.id) } }, select: { handoverId: true } })).map((c) => c.handoverId))
    await tx.cashHandover.deleteMany({ where: { id: { in: handovers.map((h) => h.id).filter((id) => !held.has(id)) } } })
    await tx.agentPing.deleteMany({ where: { agentId: agent.id } })
    await tx.agentShift.deleteMany({ where: { agentId: agent.id } })
    await tx.cashSaver.deleteMany({ where: { id: { in: S } } })
    if (removable.length) {
      await tx.wallet.deleteMany({ where: { userId: { in: removable }, balance: 0 } })
      await tx.user.deleteMany({ where: { id: { in: removable }, password: null, role: 'CONTRIBUTOR' } })
    }
  }, { timeout: 120_000 })
  console.log(`Cleared. ${agent.fullName} now starts like a new agent: no savers, no payments, no days.`)
  process.exit(0)
}
main().catch((e) => { console.error('STOPPED (nothing was cleared):', e.message); process.exit(1) })
