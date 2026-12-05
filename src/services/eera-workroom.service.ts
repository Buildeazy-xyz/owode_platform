// Read-only data for ÈÈRÀ 02 (Field), 03 (Finance), 04 (Growth) and 05 (Compliance) on OWODE's REAL records.
// Customers appear as a short reference (C-1A2B3C) and first name + initial only.
// Never sent: phone numbers, emails, BVN/NIN values, account numbers, PINs or raw bank payloads.
// Nothing here writes to the database or to Wema.
import { prisma } from '../config/database'
import { shortName, kindOf } from './eera.service'
import { wemaDeposits } from './alatpay.service'
import { buildFieldFeed } from './eera-field.service'

const DAY = 86400_000
const TZ = 'Africa/Lagos'
const lagos = (d: Date) => d.toLocaleDateString('en-CA', { timeZone: TZ })
// Whole Lagos days ago: 0 = today, 1 = yesterday.
const daysAgo = (d: Date | string) => {
  const today = new Date(lagos(new Date()) + 'T00:00:00Z').getTime()
  return Math.round((today - new Date(lagos(new Date(d)) + 'T00:00:00Z').getTime()) / DAY)
}
export const refOf = (id: string) => 'C-' + String(id).replace(/-/g, '').slice(0, 6).toUpperCase()

let cache: { at: number; days: number; data: any } | null = null

export async function buildWorkroom(days = 7) {
  days = Math.min(Math.max(Math.trunc(days) || 7, 1), 14)
  if (cache && cache.days === days && Date.now() - cache.at < 5 * 60_000) return cache.data
  const since = new Date(Date.now() - (days + 1) * DAY)

  const [users, recent, lastTx, firstCredit, events, cycles, members, wema] = await Promise.all([
    prisma.user.findMany({
      where: { role: 'CONTRIBUTOR' },
      select: { id: true, fullName: true, createdAt: true, isVerified: true, bvn: true, nin: true, referralCount: true, alatpayAccountNumber: true, wallet: { select: { id: true, balance: true } }, savingsGoals: { where: { isActive: true, isCompleted: false }, select: { goalAmount: true, currentAmount: true } } },
    }),
    prisma.transaction.findMany({ where: { createdAt: { gte: since } }, select: { type: true, amount: true, reference: true, status: true, createdAt: true, description: true, wallet: { select: { userId: true } } } }),
    prisma.transaction.groupBy({ by: ['walletId'], where: { status: 'SUCCESS' }, _max: { createdAt: true } }),
    prisma.transaction.groupBy({ by: ['walletId'], where: { status: 'SUCCESS', type: 'CREDIT' }, _count: { _all: true } }),
    prisma.paymentEvent.findMany({ where: { createdAt: { gte: since }, status: { notIn: ['IGNORED'] } }, select: { eventId: true, accountNumber: true, amount: true, feeAmount: true, status: true, note: true, userId: true, transactionId: true, createdAt: true } }),
    prisma.ajoCycle.findMany({ where: { status: 'COMPLETED', completedAt: { gte: new Date(Date.now() - 14 * DAY) } }, select: { recipientId: true, completedAt: true } }),
    prisma.ajoMember.findMany({ where: { payoutReceived: false, group: { isActive: true } }, select: { userId: true } }),
    wemaDeposits(days).catch(() => ({ connected: false, wallets: 0, deposits: [] as any[], errors: 1, returned: 0 })),
  ])

  const byId = new Map(users.map((u) => [u.id, u]))
  const byAcct = new Map(users.filter((u) => u.alatpayAccountNumber).map((u) => [u.alatpayAccountNumber as string, u]))
  const walletUser = new Map(users.filter((u) => u.wallet).map((u) => [u.wallet!.id, u.id]))
  const who = (id?: string | null) => { const u = id ? byId.get(id) : null; return u ? { customer: refOf(u.id), name: shortName(u.fullName) } : { customer: 'C-??????', name: 'Unknown account' } }
  const last = new Map(lastTx.map((x) => [walletUser.get(x.walletId), x._max.createdAt]))
  const credited = new Set(firstCredit.filter((x) => x._count._all > 0).map((x) => walletUser.get(x.walletId)))
  const txOf = (uid: string) => recent.filter((t) => t.wallet?.userId === uid && t.status === 'SUCCESS')

  // ---- 03 Finance: bank side (Wema's own history, else the notifications we received) vs wallet credits ----
  const evById = new Map(events.map((e) => [e.eventId, e]))
  const credits = recent.filter((t) => t.type === 'CREDIT' && t.status === 'SUCCESS' && /^ALT-/.test(t.reference) && byId.has(t.wallet?.userId || ''))
  const creditByEvent = new Map(credits.map((t) => [t.reference.slice(4), t]))
  const usedEvents = new Set<string>()
  const bank: any[] = []
  if (wema.connected) {
    for (const d of wema.deposits) {
      const u = d.accountNumber ? byAcct.get(d.accountNumber) : null
      if (!u) continue
      const ev = events.find((e) => !usedEvents.has(e.eventId) && e.accountNumber === d.accountNumber && e.amount === d.amount && Math.abs(e.createdAt.getTime() - Date.parse(d.at)) < 2 * 3600_000)
      if (ev) usedEvents.add(ev.eventId)
      bank.push({ ref: 'WEMA-' + String(d.wemaId).replace(/[^A-Za-z0-9]/g, '').slice(-6).toUpperCase(), day: daysAgo(d.at), amount: d.amount, fee: ev?.feeAmount || 0, from_bank: 'Wema (static account)', ...who(u.id), event: ev?.eventId || null, status: ev?.status || 'NO_NOTIFICATION', note: ev ? ev.note || '' : 'Wema shows this deposit but OWODE never received (or rejected) the notification' })
    }
  }
  // Notifications Wema's history didn't list (or history unavailable): still count them as bank money.
  for (const e of events) {
    if (usedEvents.has(e.eventId) || !['CREDITED', 'UNMATCHED', 'HELD', 'REJECTED', 'RESOLVING'].includes(e.status)) continue
    const u = e.userId ? byId.get(e.userId) : e.accountNumber ? byAcct.get(e.accountNumber) : null
    bank.push({ ref: 'EVT-' + e.eventId.replace(/[^A-Za-z0-9]/g, '').slice(0, 6).toUpperCase(), day: daysAgo(e.createdAt), amount: e.amount, fee: e.feeAmount || 0, from_bank: 'Wema notification', ...who(u?.id), event: e.eventId, status: e.status, note: e.note || '' })
  }
  const ledger = credits.map((t) => {
    const evId = t.reference.slice(4), ev = evById.get(evId)
    const b = bank.find((x) => x.event === evId)
    return { ref: 'W-' + evId.replace(/[^A-Za-z0-9]/g, '').slice(0, 6).toUpperCase(), day: daysAgo(t.createdAt), amount: t.amount, bank_ref: b ? b.ref : null, how: ev ? 'bank notification' : 'no bank notification on record', ...who(t.wallet?.userId) }
  })
  for (const b of bank) if (b.status !== 'CREDITED') b.event = null // not credited: nothing should link to it

  // ---- 05 Compliance + 04 Growth: one row per customer ----
  const customers = users.map((u) => {
    const tx = txOf(u.id)
    const deposits = tx.filter((t) => t.type === 'CREDIT' && ['bank_transfer', 'agent_cash', 'other_in'].includes(kindOf(t.reference, t.type))).map((t) => ({ day: daysAgo(t.createdAt), amount: t.amount }))
    const withdrawals = tx.filter((t) => t.type === 'DEBIT' && kindOf(t.reference, t.type) === 'other_out').map((t) => ({ day: daysAgo(t.createdAt), amount: t.amount }))
    const lastAt = last.get(u.id)
    const goal = u.savingsGoals.sort((a, b) => b.currentAmount / b.goalAmount - a.currentAmount / a.goalAmount)[0]
    const fin = cycles.filter((c) => c.recipientId === u.id).sort((a, b) => +b.completedAt! - +a.completedAt!)[0]
    return {
      ...who(u.id),
      joined_days_ago: daysAgo(u.createdAt), last_active_days_ago: lastAt ? daysAgo(lastAt) : null,
      verified: u.isVerified, bvn: !!u.bvn && u.isVerified, nin: !!u.nin && u.isVerified,
      balance: u.wallet?.balance || 0, deposited: credited.has(u.id),
      deposits, withdrawals,
      goal: goal ? { target: goal.goalAmount, saved_pct: Math.min(99, Math.floor((goal.currentAmount / (goal.goalAmount || 1)) * 100)) } : null,
      ajo_finished_days_ago: fin ? daysAgo(fin.completedAt!) : null,
      in_active_group: members.some((m) => m.userId === u.id),
      referrals: u.referralCount || 0,
    }
  })

  const data = {
    generated_at: new Date().toISOString(), timezone: TZ, days,
    finance: {
      wema: { connected: wema.connected, wallets: wema.wallets, errors: wema.errors, listed: wema.deposits.length, returned: wema.returned },
      bank, ledger,
      money_owed_to_customers: users.reduce((s, u) => s + (u.wallet?.balance || 0), 0),
    },
    customers,
    // ÈÈRÀ 02 Field: Owodeexpress agents, their days, savers missed, cash held and hand-ins.
    field: await buildFieldFeed(days).catch((e) => {
      console.log('eera field feed error:', e?.message)
      return { connected: false }
    }),
  }
  cache = { at: Date.now(), days, data }
  return data
}
