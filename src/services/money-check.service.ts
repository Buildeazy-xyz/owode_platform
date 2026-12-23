// Money check: what OWODE owes its Owodeexpress contributors against what it really holds.
//
// Contributors' money can only be in two places: with an agent (cash not handed in yet) or in OWODE's bank
// account. So the bank should hold at least  owed to contributors - cash with agents,  and anything less is
// missing. An admin types the bank balance; every check is saved with its figures frozen.
//
// Only agents' contributors are counted. OWODE Alajo wallets are separate and never appear here.
import { prisma } from '../config/database'
import { CYCLE, FieldError, NO_PHONE, emptyMoney, position, requireAdmin } from './field.service'

const round2 = (n: number) => Math.round((Number(n) || 0) * 100) / 100
const DAY = 86_400_000
const MAX_BANK = 100_000_000_000
const LIST = 24

type AgentRow = {
  id: string; name: string; contributors: number
  owed: number // to this agent's contributors
  cash: number; cashSince: Date | null // still with the agent
  short: number // paid in less than collected, on confirmed hand-ins, all time
  collected: number // last 31 days, cash and transfers (paper cards left out)
  share: number // OWODE's 1 in 31 of that
  noCard: number; noPhone: number
}

const figures = async () => {
  const since = new Date(Date.now() - CYCLE * DAY)
  // One snapshot, so a hand-in sent half way through can't be counted twice or missed.
  const [savers, recorded, disputed, paidOut, open, inHand, handIns, recent, cards] = await prisma.$transaction(
    [
      prisma.cashSaver.findMany({ select: { id: true, userId: true, agentId: true, planAmount: true } }),
      prisma.cashCollection.groupBy({ by: ['saverId'], orderBy: { saverId: 'asc' }, where: { status: 'RECORDED' }, _sum: { amount: true } }),
      prisma.cashCollection.groupBy({ by: ['saverId'], orderBy: { saverId: 'asc' }, where: { status: 'DISPUTED' }, _sum: { amount: true } }),
      prisma.cashWithdrawal.groupBy({ by: ['saverId'], orderBy: { saverId: 'asc' }, where: { status: 'PAID' }, _sum: { amount: true, commission: true, cyclesCharged: true } }),
      prisma.cashWithdrawal.findMany({ where: { status: { in: ['PENDING', 'APPROVED'] } }, select: { payout: true } }),
      prisma.cashCollection.groupBy({ by: ['agentId'], orderBy: { agentId: 'asc' }, where: { method: 'cash', status: { not: 'VOIDED' }, handoverId: null }, _sum: { amount: true }, _min: { createdAt: true } }),
      prisma.cashHandover.findMany({ where: { status: { in: ['SUBMITTED', 'CONFIRMED'] } }, select: { agentId: true, status: true, expectedAmount: true, declaredAmount: true } }),
      prisma.cashCollection.groupBy({ by: ['agentId'], orderBy: { agentId: 'asc' }, where: { createdAt: { gte: since }, status: { not: 'VOIDED' }, method: { not: 'card' } }, _sum: { amount: true } }),
      prisma.cardTransfer.findMany({ where: { status: { in: ['SUBMITTED', 'APPROVED'] } }, select: { saverId: true, status: true, total: true } }),
    ],
    { isolationLevel: 'RepeatableRead' },
  )

  const agentIds = [...new Set([...savers, ...inHand, ...handIns, ...recent].map((r) => r.agentId))]
  const [agents, noPhoneUsers] = await Promise.all([
    prisma.user.findMany({ where: { OR: [{ role: 'AGENT' }, { id: { in: agentIds } }] }, select: { id: true, fullName: true } }),
    prisma.user.findMany({ where: { phone: { startsWith: NO_PHONE } }, select: { id: true } }),
  ])
  const rows = new Map<string, AgentRow>(agents.map((a) => [a.id, { id: a.id, name: a.fullName, contributors: 0, owed: 0, cash: 0, cashSince: null, short: 0, collected: 0, share: 0, noCard: 0, noPhone: 0 }]))

  const sum = (list: { saverId: string; _sum?: { amount?: number | null } }[]) => new Map(list.map((r) => [r.saverId, r._sum?.amount || 0]))
  const R = sum(recorded as any), D = sum(disputed as any)
  const W = new Map((paidOut as any[]).map((r) => [r.saverId as string, r._sum as { amount: number | null; commission: number | null; cyclesCharged: number | null }]))
  const hasCard = new Set(cards.map((c) => c.saverId))
  const noPhone = new Set(noPhoneUsers.map((u) => u.id))

  let owed = 0, commissionWaiting = 0, overpaid = 0, overpaidPeople = 0, noCard = 0, noPhones = 0
  for (const s of savers) {
    const rec = R.get(s.id) || 0, dis = D.get(s.id) || 0, w = W.get(s.id)
    const out = w?.amount || 0
    // Disputed payments stay in "owed" until an admin settles them: better to set aside too much than too little.
    const held = round2(rec + dis - out)
    const a = rows.get(s.agentId)
    if (a) a.contributors++
    if (!hasCard.has(s.id)) { noCard++; if (a) a.noCard++ }
    if (noPhone.has(s.userId)) { noPhones++; if (a) a.noPhone++ }
    if (held < 0) { overpaid += -held; overpaidPeople++; continue }
    // The same commission rule as a withdrawal today.
    const due = Math.min(held, position(s.planAmount, { ...emptyMoney(), collected: rec, withdrawn: out, cyclesCharged: w?.cyclesCharged || 0 }).commissionDue)
    owed += held - due
    commissionWaiting += due
    if (a) a.owed += held - due
  }

  for (const r of inHand as any[]) {
    const a = rows.get(r.agentId)
    if (a) { a.cash = round2(r._sum?.amount || 0); a.cashSince = r._min?.createdAt || null }
  }
  for (const r of recent as any[]) {
    const a = rows.get(r.agentId)
    if (a) { a.collected = round2(r._sum?.amount || 0); a.share = round2(a.collected / CYCLE) }
  }
  const waiting = handIns.filter((h) => h.status === 'SUBMITTED')
  for (const h of handIns) {
    const a = rows.get(h.agentId)
    if (a && h.status === 'CONFIRMED') a.short += h.expectedAmount - h.declaredAmount
  }
  const list = [...rows.values()]
    // Paying in extra later makes up for an earlier short hand-in.
    .map((a) => ({ ...a, owed: round2(a.owed), short: Math.max(0, round2(a.short)) }))
    .filter((a) => a.contributors || a.cash || a.short || a.collected)
    .sort((a, b) => b.owed - a.owed || a.name.localeCompare(b.name))

  owed = round2(owed)
  const withAgents = round2(list.reduce((t, a) => t + a.cash, 0))
  return {
    contributors: savers.length,
    owed, withAgents,
    shouldBeInBank: Math.max(0, round2(owed - withAgents)),
    shortHandIns: round2(list.reduce((t, a) => t + a.short, 0)),
    overpaid: round2(overpaid), overpaidPeople,
    disputed: round2([...D.values()].reduce((t, n) => t + n, 0)),
    handIns: { count: waiting.length, expected: round2(waiting.reduce((t, h) => t + h.expectedAmount, 0)), declared: round2(waiting.reduce((t, h) => t + h.declaredAmount, 0)) },
    withdrawals: { count: open.length, payout: round2(open.reduce((t, w) => t + w.payout, 0)) },
    cards: { none: noCard, waiting: cards.filter((c) => c.status === 'SUBMITTED').length, waitingTotal: round2(cards.filter((c) => c.status === 'SUBMITTED').reduce((t, c) => t + c.total, 0)) },
    noPhone: noPhones,
    commission: { taken: round2((paidOut as any[]).reduce((t, r) => t + (r._sum?.commission || 0), 0)), waiting: round2(commissionWaiting) },
    agents: list,
  }
}

const noTable = (e: any) => e?.code === 'P2021' || /MoneyCheck.*does not exist/i.test(String(e?.message || ''))

export const moneyCheck = async (adminUserId: string) => {
  await requireAdmin(adminUserId)
  const now = await figures()
  try {
    const checks = await prisma.moneyCheck.findMany({ orderBy: { createdAt: 'desc' }, take: LIST })
    return { now, checks, ready: true }
  } catch (e) {
    // The figures still show if the new table hasn't been added to the database yet; only saving waits.
    if (noTable(e)) return { now, checks: [], ready: false }
    throw e
  }
}

// "1,250,000.50", "₦1250000" or a number. Zero is allowed: an empty account is an answer too.
export const bankAmount = (v: unknown) => {
  const s = String(v ?? '').replace(/[₦,\s]/g, '')
  if (!/^\d{1,15}(\.\d{1,2})?$/.test(s)) throw new FieldError('Enter the bank balance in naira, for example 1,250,000')
  const n = round2(Number(s))
  if (n > MAX_BANK) throw new FieldError('That balance looks too large. Check the figure.')
  return n
}

export const saveMoneyCheck = async (adminUserId: string, b: any) => {
  const admin = await requireAdmin(adminUserId)
  const bankBalance = bankAmount(b?.bankBalance)
  const note = String(b?.note ?? '').replace(/\s+/g, ' ').trim().slice(0, 200) || null
  const f = await figures()
  try {
    await prisma.moneyCheck.create({
      data: {
        bankBalance, note, owed: f.owed, withAgents: f.withAgents, handInsWaiting: f.handIns.expected, shortHandIns: f.shortHandIns, overpaid: f.overpaid,
        shouldBeInBank: f.shouldBeInBank, gap: round2(bankBalance - f.shouldBeInBank), contributors: f.contributors, noCard: f.cards.none,
        createdBy: admin.id, createdByName: admin.fullName,
      },
    })
  } catch (e) {
    if (noTable(e)) throw new FieldError('The database is not ready to save checks yet. Run the Money check SQL in Supabase first.', 503)
    throw e
  }
  return moneyCheck(adminUserId)
}
