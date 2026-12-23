// Owodeexpress — the field agents' side of OWODE.
//
// Cash an agent collects is a RECORD only. Nothing in this file reads or writes
// Wallet or Transaction, so cash can never become Alajo money.
//
// Commission: OWODE earns one plan amount for every 31 plan amounts a saver
// pays in (a completed cycle). It is only taken when the saver withdraws.
import crypto from 'crypto'
import { prisma } from '../config/database'
import { toAmount } from '../utils/money'
import { alertAdmins } from './whatsapp.service'
import { sendPush } from '../utils/push'
import { sendSMS } from './notification.service'
import { verifyTransactionPinOrThrow } from '../utils/pinGuard'

export class FieldError extends Error {
  status: number
  constructor(message: string, status = 400) { super(message); this.status = status }
}

export const CYCLE = 31
const MAX_COLLECTION = 500_000
const MAX_SLIP_BYTES = 3 * 1024 * 1024
// Cash limit: an agent holding this much cash, or holding cash for longer than this, can't record more cash
// until they hand in. Bank transfers still work. Change with AGENT_CASH_LIMIT / AGENT_CASH_HOURS on Render.
export const CASH_LIMIT = Number(process.env.AGENT_CASH_LIMIT) || 50_000
export const CASH_HOURS = Number(process.env.AGENT_CASH_HOURS) || 48
export const cashRule = (held: number, since: Date | null, now = Date.now()) => {
  const dueBy = since ? new Date(since.getTime() + CASH_HOURS * 3_600_000) : null
  const overAmount = held > 0 && held >= CASH_LIMIT
  const overTime = held > 0 && !!dueBy && now > dueBy.getTime()
  return { limit: CASH_LIMIT, hours: CASH_HOURS, blocked: overAmount || overTime, overAmount, overTime, dueBy }
}
const FREQUENCIES = ['daily', 'weekly', 'monthly']
export const NO_PAYMENT_REASONS: Record<string, string> = {
  no_money: 'No money today',
  not_around: 'Not around',
  shop_closed: 'Shop closed',
  will_pay_later: 'Will pay later today',
  refused: 'Refused to pay',
  other: 'Other',
}

const DAY = 86_400_000
const round2 = (n: number) => Math.round((Number(n) || 0) * 100) / 100
const naira = (n: number) => 'NGN ' + round2(n).toLocaleString('en-NG') // plain text keeps SMS cheap
const lagosDate = (d: Date = new Date()) => d.toLocaleDateString('en-CA', { timeZone: 'Africa/Lagos' })
// Lagos has no daylight saving, so midnight is always 00:00 +01:00.
export const lagosMidnight = (daysAgo = 0) => new Date(new Date(lagosDate() + 'T00:00:00+01:00').getTime() - daysAgo * DAY)
const shortDate = (d: Date) => d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'Africa/Lagos' })
// "AGENT MARY" → "Mary": a leading "Agent" in the account name is a title, not their name.
const firstName = (s: string) => {
  const w = String(s || '').trim().split(/\s+/).filter(Boolean)
  const n = w.length > 1 && /^agent$/i.test(w[0]) ? w[1] : w[0]
  return n ? n.charAt(0).toUpperCase() + n.slice(1).toLowerCase() : 'your agent'
}
const newRef = (prefix: string) => prefix + '-' + crypto.randomBytes(5).toString('base64').replace(/[^A-Z0-9]/gi, '').toUpperCase().slice(0, 6).padEnd(6, 'X')

export const normalizePhone = (phone: string): string => {
  const s = String(phone || '').replace(/[\s-]+/g, '').trim()
  if (s.startsWith('+234')) return '0' + s.substring(4)
  if (s.startsWith('234')) return '0' + s.substring(3)
  if (s.startsWith('0')) return s
  return '0' + s
}
// Savers brought in from an agent's paper book may have no phone number yet. Their User.phone holds a
// placeholder ("nophone:…") so the unique phone rule still holds; it is never shown, texted or used to sign in.
export const NO_PHONE = 'nophone:'
export const hasPhone = (p: string | null | undefined) => !!p && !String(p).startsWith(NO_PHONE)
const shownPhone = (p: string | null | undefined) => (hasPhone(p) ? String(p) : '')
const cleanText = (v: unknown, max = 120) => {
  const s = String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max)
  return s || null
}
const coord = (v: unknown, lim: number) => {
  if (v === null || v === undefined || v === '') return null
  const n = Number(v)
  return Number.isFinite(n) && Math.abs(n) <= lim ? n : null
}
const where = (b: any) => ({ latitude: coord(b?.latitude, 90), longitude: coord(b?.longitude, 180), accuracy: coord(b?.accuracy, 100_000) })
const clientIdOf = (v: unknown) => {
  const s = String(v ?? '').trim()
  return /^[A-Za-z0-9_-]{8,64}$/.test(s) ? s : null
}

// ---------- who is asking ----------
export const requireAgent = async (userId: string) => {
  const u = await prisma.user.findUnique({ where: { id: userId } })
  if (!u || u.role !== 'AGENT') throw new FieldError('This is not an agent account', 403)
  if (!u.isActive) throw new FieldError('This agent account is switched off. Contact OWODE.', 403)
  return u
}
export const requireAdmin = async (userId: string) => {
  const u = await prisma.user.findUnique({ where: { id: userId } })
  if (!u || u.role !== 'ADMIN') throw new FieldError('Admins only', 403)
  return u
}
// OWODE staff can save too, but never through themselves: an agent can't collect, record or pay out their own
// savings, and an admin can't approve their own card or withdrawal. Another agent or admin has to do it.
const OWN_SAVINGS = 'You can’t handle your own savings. Another OWODE agent must collect from you.'
const mySaver = async (agentId: string, saverId: string) => {
  const s = await prisma.cashSaver.findUnique({ where: { id: String(saverId || '') } })
  if (!s || s.agentId !== agentId) throw new FieldError('Saver not found', 404)
  if (s.userId === agentId) throw new FieldError(OWN_SAVINGS, 403)
  if (!s.isActive) throw new FieldError('This saver has been switched off', 400)
  return s
}
const checkPin = async (user: any, pin: unknown) => {
  try { await verifyTransactionPinOrThrow(user, pin) } catch (e: any) { throw new FieldError(e.message, 403) }
}

// ---------- money per saver (all from records) ----------
type Money = {
  collected: number; payments: number; disputed: number; lastPaidAt: Date | null
  withdrawn: number; cyclesCharged: number; openWithdrawal: boolean
}
export const emptyMoney = (): Money => ({ collected: 0, payments: 0, disputed: 0, lastPaidAt: null, withdrawn: 0, cyclesCharged: 0, openWithdrawal: false })

export const moneyFor = async (saverIds: string[]) => {
  const out = new Map<string, Money>(saverIds.map((id) => [id, emptyMoney()]))
  if (!saverIds.length) return out
  const [paid, disputed, wd, open] = await Promise.all([
    prisma.cashCollection.groupBy({ by: ['saverId'], where: { saverId: { in: saverIds }, status: 'RECORDED' }, _sum: { amount: true }, _count: { _all: true }, _max: { createdAt: true } }),
    prisma.cashCollection.groupBy({ by: ['saverId'], where: { saverId: { in: saverIds }, status: 'DISPUTED' }, _sum: { amount: true } }),
    prisma.cashWithdrawal.groupBy({ by: ['saverId'], where: { saverId: { in: saverIds }, status: { not: 'REJECTED' } }, _sum: { amount: true, cyclesCharged: true } }),
    prisma.cashWithdrawal.groupBy({ by: ['saverId'], where: { saverId: { in: saverIds }, status: { in: ['PENDING', 'APPROVED'] } }, _count: { _all: true } }),
  ])
  for (const r of paid) Object.assign(out.get(r.saverId)!, { collected: round2(r._sum.amount || 0), payments: r._count._all, lastPaidAt: r._max.createdAt })
  for (const r of disputed) out.get(r.saverId)!.disputed = round2(r._sum.amount || 0)
  for (const r of wd) Object.assign(out.get(r.saverId)!, { withdrawn: round2(r._sum.amount || 0), cyclesCharged: r._sum.cyclesCharged || 0 })
  for (const r of open) out.get(r.saverId)!.openWithdrawal = r._count._all > 0
  return out
}

// Balance, cycle progress and the commission a withdrawal would take today.
export const position = (planAmount: number, m: Money) => {
  const plan = Number(planAmount) || 0
  const units = plan > 0 ? Math.floor(round2(m.collected) / plan + 1e-9) : 0
  const cycles = Math.floor(units / CYCLE)
  const dueCycles = Math.max(0, cycles - m.cyclesCharged)
  const commissionDue = round2(dueCycles * plan)
  const balance = round2(m.collected - m.withdrawn)
  return {
    balance,
    totalCollected: m.collected,
    payments: m.payments,
    disputed: m.disputed,
    stampsThisCycle: units % CYCLE,
    cyclesCompleted: cycles,
    commissionDue,
    dueCycles,
    withdrawable: round2(Math.max(0, balance - commissionDue)),
    openWithdrawal: m.openWithdrawal,
    lastPaidAt: m.lastPaidAt,
  }
}

// ---------- telling the saver ----------
const tellSaver = async (userId: string, title: string, push: string, sms: string) => {
  try {
    const u = await prisma.user.findUnique({ where: { id: userId }, select: { phone: true, pushToken: true } })
    if (!u) return
    const pushed = u.pushToken ? await sendPush([u.pushToken], title, push, { type: 'cash_ajo' }) : 0
    if (!pushed && hasPhone(u.phone)) await sendSMS({ to: u.phone, message: sms })
  } catch (e: any) {
    console.log('cash receipt not sent:', e?.message)
  }
}

// ---------- the agent's working day ----------
// "Start my day" needs a selfie and a location; "End my day" a location. Payments and
// visits can only be recorded while the day is open. The live trail (pings) is only
// accepted between start and end.
export const todayKey = () => lagosDate()

const shiftView = (sh: any) =>
  sh
    ? {
        id: sh.id, day: sh.day, startedAt: sh.startedAt, endedAt: sh.endedAt,
        start: sh.startLat != null ? { latitude: sh.startLat, longitude: sh.startLng, accuracy: sh.startAcc } : null,
        end: sh.endLat != null ? { latitude: sh.endLat, longitude: sh.endLng, accuracy: sh.endAcc } : null,
        trackingOn: sh.trackingOn, hasSelfie: !!sh.selfieMime,
      }
    : null

// Saved on the phone with no network, sent later ("queued"). It counts at the time it really happened, as long as
// that was within the last 3 days and inside one of the agent's working days (between Start and End my day).
const LATE_LIMIT_MS = 72 * 3600_000
const lateTime = (b: any) => {
  if (b?.queued !== true || !b?.deviceTime) return null
  const t = new Date(b.deviceTime)
  if (isNaN(t.getTime())) throw new FieldError('This saved item has no valid time. Tell OWODE.', 400)
  const age = Date.now() - t.getTime()
  if (age < 60_000) return null // it is now: the normal rules apply
  if (age > LATE_LIMIT_MS) throw new FieldError('This was saved on the phone more than 3 days ago, so it can’t be sent now. Tell OWODE.', 400)
  return t
}
const shiftCovering = async (agentId: string, t: Date) => {
  const sh = await prisma.agentShift.findFirst({ where: { agentId, startedAt: { lte: t }, OR: [{ endedAt: null }, { endedAt: { gte: t } }] } })
  if (!sh) throw new FieldError('This was saved at a time your working day wasn’t started, so it can’t be recorded. Tell OWODE.', 409)
  return sh
}

const openShiftOrThrow = async (agentId: string) => {
  const sh = await prisma.agentShift.findUnique({ where: { agentId_day: { agentId, day: todayKey() } } })
  if (!sh) throw new FieldError('Start your day first: tap “Start my day” on the home screen.', 409)
  if (sh.endedAt) throw new FieldError('You ended your day. Tap “Resume my day” to record more.', 409)
  return sh
}

const photoFrom = (v: unknown, what: string, max = 2 * 1024 * 1024) => {
  const str = String(v || '')
  const m = /^data:(image\/(?:jpeg|jpg|png|webp));base64,(.+)$/i.exec(str)
  const raw = m ? m[2] : str
  const name = what.replace(/^a /, '')
  if (!raw || !/^[A-Za-z0-9+/=\s]+$/.test(raw)) throw new FieldError(`Take ${what}`)
  const buf = Buffer.from(raw, 'base64')
  if (buf.length < 1000) throw new FieldError(`The ${name} did not come through. Take it again.`)
  if (buf.length > max) throw new FieldError(`The ${name} is too large`)
  const isJpeg = buf[0] === 0xff && buf[1] === 0xd8
  const isPng = buf[0] === 0x89 && buf[1] === 0x50
  const isWebp = buf.slice(8, 12).toString() === 'WEBP'
  if (!isJpeg && !isPng && !isWebp) throw new FieldError(`The ${name} must be a photo`)
  return { mime: isPng ? 'image/png' : isWebp ? 'image/webp' : 'image/jpeg', buf }
}

export const myShift = async (agentUserId: string) => {
  const agent = await requireAgent(agentUserId)
  const sh = await prisma.agentShift.findUnique({ where: { agentId_day: { agentId: agent.id, day: todayKey() } } })
  return { today: shiftView(sh) }
}

export const startShift = async (agentUserId: string, b: any) => {
  const agent = await requireAgent(agentUserId)
  const loc = where(b)
  if (loc.latitude == null || loc.longitude == null) throw new FieldError('Turn on location to start your day', 400)
  const day = todayKey()
  const existing = await prisma.agentShift.findUnique({ where: { agentId_day: { agentId: agent.id, day } } })
  if (existing && !existing.endedAt) return { today: shiftView(existing), already: true }
  if (existing && existing.endedAt) {
    // Resuming the same day: keep the first start, clear the end.
    const sh = await prisma.agentShift.update({ where: { id: existing.id }, data: { endedAt: null, endLat: null, endLng: null, endAcc: null, endNote: null } })
    return { today: shiftView(sh), resumed: true }
  }
  const selfie = photoFrom(b?.selfie, 'a selfie')
  try {
    const sh = await prisma.agentShift.create({
      data: { agentId: agent.id, day, startLat: loc.latitude, startLng: loc.longitude, startAcc: loc.accuracy, selfieMime: selfie.mime, selfieData: selfie.buf },
    })
    return { today: shiftView(sh) }
  } catch (e: any) {
    if (e?.code === 'P2002') return { today: shiftView(await prisma.agentShift.findUnique({ where: { agentId_day: { agentId: agent.id, day } } })), already: true }
    throw e
  }
}

export const endShift = async (agentUserId: string, b: any) => {
  const agent = await requireAgent(agentUserId)
  const sh = await prisma.agentShift.findUnique({ where: { agentId_day: { agentId: agent.id, day: todayKey() } } })
  if (!sh) throw new FieldError('You have not started today', 400)
  if (sh.endedAt) return { today: shiftView(sh), already: true }
  const loc = where(b)
  const done = await prisma.agentShift.update({
    where: { id: sh.id },
    data: { endedAt: new Date(), endLat: loc.latitude, endLng: loc.longitude, endAcc: loc.accuracy, endNote: cleanText(b?.note, 300), trackingOn: false },
  })
  return { today: shiftView(done) }
}

export const addPings = async (agentUserId: string, b: any) => {
  const agent = await requireAgent(agentUserId)
  const sh = await prisma.agentShift.findUnique({ where: { agentId_day: { agentId: agent.id, day: todayKey() } } })
  if (!sh) return { saved: 0, reason: 'no day started' }
  const list: any[] = Array.isArray(b?.points) ? b.points.slice(0, 500) : []
  const now = Date.now()
  const endAt = sh.endedAt ? sh.endedAt.getTime() + 60_000 : now + 120_000
  const rows = list
    .map((p) => ({ ...where(p), at: new Date(p?.at) }))
    .filter((p) => p.latitude != null && p.longitude != null && !isNaN(p.at.getTime()))
    .filter((p) => p.at.getTime() >= sh.startedAt.getTime() - 60_000 && p.at.getTime() <= endAt)
    .map((p) => ({ shiftId: sh.id, agentId: agent.id, latitude: p.latitude as number, longitude: p.longitude as number, accuracy: p.accuracy, at: p.at }))
  if (rows.length) await prisma.agentPing.createMany({ data: rows })
  if (b?.tracking !== undefined && !!b.tracking !== sh.trackingOn) await prisma.agentShift.update({ where: { id: sh.id }, data: { trackingOn: !!b.tracking } })
  return { saved: rows.length }
}

// ---------- agent: home / today's list ----------
const dueNow = (frequency: string, lastPaidAt: Date | null) => {
  if (!lastPaidAt) return true
  if (frequency === 'weekly') return lastPaidAt < lagosMidnight(6)
  if (frequency === 'monthly') return lastPaidAt < lagosMidnight(29)
  return lastPaidAt < lagosMidnight(0)
}

export const agentHome = async (agentUserId: string) => {
  const agent = await requireAgent(agentUserId)
  const today = lagosMidnight(0), yesterday = lagosMidnight(1)
  const savers = await prisma.cashSaver.findMany({ where: { agentId: agent.id, isActive: true }, orderBy: { createdAt: 'asc' } })
  const ids = savers.map((s) => s.id)
  const [users, money, todayRows, yRows, visitsToday, inHand, pendingHandovers, wds, allTime] = await Promise.all([
    prisma.user.findMany({ where: { id: { in: savers.map((s) => s.userId) } }, select: { id: true, fullName: true, phone: true } }),
    moneyFor(ids),
    prisma.cashCollection.findMany({ where: { agentId: agent.id, createdAt: { gte: today }, status: { not: 'VOIDED' }, method: { not: 'card' } }, select: { saverId: true, amount: true } }),
    prisma.cashCollection.findMany({ where: { saverId: { in: ids }, createdAt: { gte: yesterday, lt: today }, status: { not: 'VOIDED' } }, select: { saverId: true } }),
    prisma.fieldVisit.findMany({ where: { agentId: agent.id, createdAt: { gte: today } }, orderBy: { createdAt: 'desc' }, select: { saverId: true, reason: true } }),
    prisma.cashCollection.aggregate({ where: { agentId: agent.id, method: 'cash', status: { not: 'VOIDED' }, handoverId: null }, _sum: { amount: true }, _count: { _all: true }, _min: { createdAt: true } }),
    prisma.cashHandover.findMany({ where: { agentId: agent.id, status: 'SUBMITTED' }, orderBy: { createdAt: 'desc' }, select: { reference: true, declaredAmount: true, createdAt: true } }),
    prisma.cashWithdrawal.findMany({ where: { agentId: agent.id }, orderBy: { createdAt: 'desc' }, take: 10 }),
    prisma.cashCollection.aggregate({ where: { agentId: agent.id, status: 'RECORDED' }, _sum: { amount: true } }),
  ])
  const userOf = new Map(users.map((u) => [u.id, u]))
  const paidToday = new Map<string, { count: number; total: number }>()
  for (const r of todayRows) { const p = paidToday.get(r.saverId) || { count: 0, total: 0 }; p.count++; p.total = round2(p.total + r.amount); paidToday.set(r.saverId, p) }
  const paidYesterday = new Set(yRows.map((r) => r.saverId))
  const visitOf = new Map<string, string>()
  for (const v of visitsToday) if (!visitOf.has(v.saverId)) visitOf.set(v.saverId, NO_PAYMENT_REASONS[v.reason] || v.reason)
  const nameOf = new Map(savers.map((s) => [s.id, userOf.get(s.userId)?.fullName || 'Saver']))

  const list = savers.map((s) => {
    const u = userOf.get(s.userId)
    const pos = position(s.planAmount, money.get(s.id)!)
    const today = paidToday.get(s.id)
    const missedYesterday = s.frequency === 'daily' && s.createdAt < yesterday && !paidYesterday.has(s.id)
    return {
      id: s.id, name: u?.fullName || 'Saver', phone: shownPhone(u?.phone), noPhone: !hasPhone(u?.phone), planAmount: s.planAmount, frequency: s.frequency,
      area: s.area, address: s.address,
      paidToday: today?.count || 0, todayTotal: today?.total || 0,
      due: !today && dueNow(s.frequency, pos.lastPaidAt), missedYesterday,
      noPaymentToday: today ? null : visitOf.get(s.id) || null,
      lastPaidAt: pos.lastPaidAt, balance: pos.balance, stampsThisCycle: pos.stampsThisCycle,
    }
  })
  // Who to visit first: missed yesterday, then due, then "no payment" visits, then already paid.
  const rank = (x: any) => (x.paidToday ? 3 : x.noPaymentToday ? 2 : x.missedYesterday ? 0 : x.due ? 1 : 2.5)
  list.sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name))

  const shift = await prisma.agentShift.findUnique({ where: { agentId_day: { agentId: agent.id, day: todayKey() } } })
  return {
    shift: shiftView(shift),
    agent: { id: agent.id, name: agent.fullName, phone: agent.phone, hasPin: !!agent.transactionPin },
    today: { count: todayRows.length, total: round2(todayRows.reduce((t, r) => t + r.amount, 0)), noPayment: visitsToday.length, toVisit: list.filter((x) => !x.paidToday && !x.noPaymentToday && x.due).length },
    cashInHand: round2(inHand._sum.amount || 0), cashCount: inHand._count._all, cashSince: inHand._min.createdAt,
    cashRule: cashRule(round2(inHand._sum.amount || 0), inHand._min.createdAt),
    handoversWaiting: pendingHandovers.map((h) => ({ reference: h.reference, amount: h.declaredAmount, at: h.createdAt })),
    allTimeTotal: round2(allTime._sum.amount || 0),
    saverCount: savers.length,
    savers: list,
    withdrawals: wds.map((w) => ({ id: w.id, reference: w.reference, name: nameOf.get(w.saverId) || 'Saver', amount: w.amount, commission: w.commission, payout: w.payout, status: w.status, bankName: w.bankName, at: w.createdAt })),
  }
}

// ---------- agent: one saver ----------
export const saverDetail = async (agentUserId: string, saverId: string) => {
  const agent = await requireAgent(agentUserId)
  const s = await mySaver(agent.id, saverId)
  const today = lagosMidnight(0)
  const [u, money, recent, visits, wds, card, photo] = await Promise.all([
    prisma.user.findUnique({ where: { id: s.userId }, select: { fullName: true, phone: true, email: true, password: true } }),
    moneyFor([s.id]),
    prisma.cashCollection.findMany({ where: { saverId: s.id }, orderBy: { createdAt: 'desc' }, take: 40 }),
    prisma.fieldVisit.findMany({ where: { saverId: s.id }, orderBy: { createdAt: 'desc' }, take: 10 }),
    prisma.cashWithdrawal.findMany({ where: { saverId: s.id }, orderBy: { createdAt: 'desc' }, take: 10 }),
    prisma.cardTransfer.findFirst({ where: { saverId: s.id }, orderBy: { createdAt: 'desc' }, select: { reference: true, payments: true, perPayment: true, total: true, firstDate: true, lastDate: true, status: true, reviewNote: true, createdAt: true } }),
    prisma.saverPhoto.findUnique({ where: { saverId: s.id }, select: { updatedAt: true } }),
  ])
  const pos = position(s.planAmount, money.get(s.id)!)
  const todays = recent.filter((r) => r.createdAt >= today && r.status !== 'VOIDED' && r.method !== 'card')
  return {
    id: s.id, name: u?.fullName || 'Saver', phone: shownPhone(u?.phone), noPhone: !hasPhone(u?.phone), email: u?.email || null,
    // The agent can correct the name only while the saver has no OWODE Alajo login (then the name is theirs).
    canFixName: !u?.password,
    hasPhoto: !!photo, photoAt: photo?.updatedAt || null,
    card: card ? { ...card, at: card.createdAt } : null,
    address: s.address, occupation: s.occupation, area: s.area,
    planAmount: s.planAmount, frequency: s.frequency,
    bank: s.accountNumber ? { bankName: s.bankName, accountNumber: s.accountNumber, accountName: s.accountName } : null,
    ...pos,
    todayCount: todays.length, todayTotal: round2(todays.reduce((t, r) => t + r.amount, 0)),
    recent: recent.map((r) => ({ id: r.id, reference: r.reference, amount: r.amount, method: r.method, status: r.status, at: r.createdAt, note: r.note })),
    visits: visits.map((v) => ({ id: v.id, reason: NO_PAYMENT_REASONS[v.reason] || v.reason, note: v.note, at: v.createdAt })),
    withdrawals: wds.map((w) => ({ id: w.id, reference: w.reference, amount: w.amount, commission: w.commission, payout: w.payout, status: w.status, at: w.createdAt })),
  }
}

// ---------- agent: register a saver ----------
export const registerSaver = async (agentUserId: string, b: any) => {
  const agent = await requireAgent(agentUserId)
  const surname = cleanText(b?.surname, 40), first = cleanText(b?.firstName, 40)
  if (!surname || !first) throw new FieldError('Enter the saver’s surname and first name')
  const phone = normalizePhone(b?.phone)
  if (!/^0[789][01]\d{8}$/.test(phone)) throw new FieldError('Enter a valid 11-digit Nigerian phone number')
  const planAmount = toAmount(b?.planAmount)
  if (planAmount < 50 || planAmount > 1_000_000) throw new FieldError('Plan amount must be between NGN 50 and NGN 1,000,000')
  const frequency = String(b?.frequency || 'daily').toLowerCase()
  if (!FREQUENCIES.includes(frequency)) throw new FieldError('Choose daily, weekly or monthly')
  const photo = b?.photo ? photoFrom(b.photo, 'a photo of the saver', MAX_SAVER_PHOTO) : null

  let user = await prisma.user.findUnique({ where: { phone } })
  let isNew = false
  if (user) {
    if (user.id === agent.id) throw new FieldError('You can’t add yourself as your own saver. Another OWODE agent must add you.', 403)
    const existing = await prisma.cashSaver.findUnique({ where: { userId: user.id } })
    if (existing) {
      throw new FieldError(existing.agentId === agent.id ? 'This person is already one of your savers' : 'This person is already saving with another OWODE agent. Ask OWODE to move them to you.', 409)
    }
  } else {
    isNew = true
    user = await prisma.user.create({
      data: {
        fullName: `${first} ${surname}`, phone, password: null, pin: '', transactionPin: '', role: 'CONTRIBUTOR',
        wallet: { create: { balance: 0, totalSaved: 0, totalPayout: 0 } },
      },
    })
    await prisma.user.update({ where: { id: user.id }, data: { referralCode: 'OWD' + user.id.substring(0, 5).toUpperCase() } }).catch(() => {})
  }
  const saver = await prisma.cashSaver.create({
    data: {
      userId: user.id, agentId: agent.id, planAmount, frequency,
      address: cleanText(b?.address, 160), occupation: cleanText(b?.occupation, 60), area: cleanText(b?.area, 60),
    },
  })
  if (photo) await prisma.saverPhoto.create({ data: { saverId: saver.id, mime: photo.mime, data: photo.buf, takenBy: agent.id } })
  const per = frequency === 'daily' ? 'daily' : frequency === 'weekly' ? 'weekly' : 'monthly'
  tellSaver(user.id, 'Welcome to OWODE Ajo',
    `${firstName(agent.fullName)} has registered you for OWODE Ajo, ${naira(planAmount)} ${per}. Every payment will be confirmed to you.`,
    `OWODE: Welcome ${first}. Agent ${firstName(agent.fullName)} registered you for Ajo, ${naira(planAmount)} ${per}. You will get a text for every payment you make.`)
  return { id: saver.id, name: user.fullName, isNew, alreadyOnAlajo: !isNew }
}

// ---------- agent: record a payment ----------
export const recordCollection = async (agentUserId: string, b: any) => {
  const agent = await requireAgent(agentUserId)
  await checkPin(agent, b?.pin)
  const clientId = clientIdOf(b?.clientId)
  if (clientId) {
    const again = await prisma.cashCollection.findUnique({ where: { clientId } })
    if (again) {
      if (again.agentId !== agent.id) throw new FieldError('Duplicate request', 409)
      return { reference: again.reference, amount: again.amount, at: again.createdAt, repeated: true }
    }
  }
  const s = await mySaver(agent.id, b?.saverId)
  const late = lateTime(b)
  if (late) await shiftCovering(agent.id, late)
  else await openShiftOrThrow(agent.id)
  const amount = toAmount(b?.amount)
  if (amount > MAX_COLLECTION) throw new FieldError(`One payment can’t be more than ${naira(MAX_COLLECTION)}. Check the amount.`)
  const method = b?.method === 'bank_transfer' ? 'bank_transfer' : 'cash'
  // Live cash payments stop once the agent is over the cash limit. Payments saved offline earlier (late) still
  // go through: that cash was already taken, so the record must not be lost.
  if (method === 'cash' && !late) {
    const held = await prisma.cashCollection.aggregate({ where: { agentId: agent.id, method: 'cash', status: { not: 'VOIDED' }, handoverId: null }, _sum: { amount: true }, _min: { createdAt: true } })
    const cash = round2(held._sum.amount || 0)
    const rule = cashRule(cash, held._min.createdAt)
    if (rule.blocked)
      throw new FieldError(
        rule.overAmount
          ? `You are holding ${naira(cash)} cash. Hand it in to OWODE before you collect more cash. Bank transfers still work.`
          : `You have held cash since ${shortDate(held._min.createdAt!)} (${naira(cash)}). Hand it in to OWODE before you collect more cash. Bank transfers still work.`,
        403,
      )
  }
  const bankReference = cleanText(b?.bankReference, 60)
  if (method === 'bank_transfer' && !bankReference) throw new FieldError('Enter the transfer reference')
  const dt = b?.deviceTime ? new Date(b.deviceTime) : null

  let row: any = null
  for (let i = 0; i < 3 && !row; i++) {
    try {
      row = await prisma.cashCollection.create({
        data: {
          reference: newRef('CC'), clientId, saverId: s.id, agentId: agent.id, amount, method, bankReference,
          note: cleanText(b?.note, 200), ...where(b),
          deviceTime: dt && !isNaN(dt.getTime()) ? dt : null,
          ...(late ? { createdAt: late } : {}),
        },
      })
    } catch (e: any) {
      if (e?.code !== 'P2002') throw e
      if (clientId) {
        const again = await prisma.cashCollection.findUnique({ where: { clientId } })
        if (again && again.agentId === agent.id) return { reference: again.reference, amount: again.amount, at: again.createdAt, repeated: true }
      }
    }
  }
  if (!row) throw new FieldError('Could not save the payment. Please try again.', 500)

  const pos = position(s.planAmount, (await moneyFor([s.id])).get(s.id)!)
  tellSaver(s.userId, 'Payment received',
    `${naira(amount)} received by your agent ${firstName(agent.fullName)}. Cash Ajo total: ${naira(pos.balance)}. Ref ${row.reference}.`,
    `OWODE: ${naira(amount)} ${method === 'cash' ? 'cash ' : ''}received by agent ${firstName(agent.fullName)} on ${shortDate(row.createdAt)}. Your Ajo total: ${naira(pos.balance)}. Ref ${row.reference}`)
  return { reference: row.reference, amount, at: row.createdAt, balance: pos.balance, stampsThisCycle: pos.stampsThisCycle }
}

// ---------- agent: visited, no payment ----------
export const recordNoPayment = async (agentUserId: string, b: any) => {
  const agent = await requireAgent(agentUserId)
  const clientId = clientIdOf(b?.clientId)
  if (clientId) {
    const again = await prisma.fieldVisit.findUnique({ where: { clientId } })
    if (again && again.agentId === agent.id) return { id: again.id, repeated: true }
  }
  const s = await mySaver(agent.id, b?.saverId)
  const late = lateTime(b)
  if (late) await shiftCovering(agent.id, late)
  else await openShiftOrThrow(agent.id)
  const reason = String(b?.reason || '')
  if (!NO_PAYMENT_REASONS[reason]) throw new FieldError('Pick a reason')
  const note = cleanText(b?.note, 200)
  if (reason === 'other' && !note) throw new FieldError('Say what happened')
  try {
    const v = await prisma.fieldVisit.create({ data: { clientId, saverId: s.id, agentId: agent.id, reason, note, ...where(b), ...(late ? { createdAt: late } : {}) } })
    return { id: v.id }
  } catch (e: any) {
    if (e?.code === 'P2002' && clientId) return { id: (await prisma.fieldVisit.findUnique({ where: { clientId } }))?.id, repeated: true }
    throw e
  }
}

// ---------- agent: cash in hand + hand-ins ----------
export const cashInHand = async (agentUserId: string) => {
  const agent = await requireAgent(agentUserId)
  const [rows, handovers] = await Promise.all([
    prisma.cashCollection.findMany({ where: { agentId: agent.id, method: 'cash', status: { not: 'VOIDED' }, handoverId: null }, orderBy: { createdAt: 'asc' }, take: 500 }),
    prisma.cashHandover.findMany({ where: { agentId: agent.id }, orderBy: { createdAt: 'desc' }, take: 15, select: { id: true, reference: true, expectedAmount: true, declaredAmount: true, collectionCount: true, bankName: true, status: true, reviewNote: true, createdAt: true, reviewedAt: true } }),
  ])
  const savers = await prisma.cashSaver.findMany({ where: { id: { in: [...new Set(rows.map((r) => r.saverId))] } }, select: { id: true, userId: true } })
  const users = await prisma.user.findMany({ where: { id: { in: savers.map((s) => s.userId) } }, select: { id: true, fullName: true } })
  const nm = new Map(savers.map((s) => [s.id, users.find((u) => u.id === s.userId)?.fullName || 'Saver']))
  return {
    cashInHand: round2(rows.reduce((t, r) => t + r.amount, 0)),
    count: rows.length,
    since: rows[0]?.createdAt || null,
    collections: rows.map((r) => ({ reference: r.reference, name: nm.get(r.saverId), amount: r.amount, at: r.createdAt })),
    handovers,
  }
}

const slipFrom = (v: unknown) => {
  const s = String(v || '')
  const m = /^data:(image\/(?:jpeg|jpg|png|webp));base64,(.+)$/i.exec(s)
  const mime = m ? m[1].toLowerCase().replace('jpg', 'jpeg') : 'image/jpeg'
  const raw = m ? m[2] : s
  if (!raw || !/^[A-Za-z0-9+/=\s]+$/.test(raw)) throw new FieldError('Add a photo of the bank slip')
  const buf = Buffer.from(raw, 'base64')
  if (buf.length < 1000) throw new FieldError('The slip photo did not come through. Take it again.')
  if (buf.length > MAX_SLIP_BYTES) throw new FieldError('The slip photo is too large')
  const isJpeg = buf[0] === 0xff && buf[1] === 0xd8
  const isPng = buf[0] === 0x89 && buf[1] === 0x50
  const isWebp = buf.slice(8, 12).toString() === 'WEBP'
  if (!isJpeg && !isPng && !isWebp) throw new FieldError('The slip must be a photo')
  return { mime: isPng ? 'image/png' : isWebp ? 'image/webp' : mime, buf }
}

export const submitHandover = async (agentUserId: string, b: any) => {
  const agent = await requireAgent(agentUserId)
  await checkPin(agent, b?.pin)
  const declared = toAmount(b?.declaredAmount)
  const slip = slipFrom(b?.slip)
  const result = await prisma.$transaction(async (tx) => {
    const rows = await tx.cashCollection.findMany({ where: { agentId: agent.id, method: 'cash', status: { not: 'VOIDED' }, handoverId: null }, select: { id: true, amount: true } })
    if (!rows.length) throw new FieldError('You have no cash in hand to hand in')
    const expected = round2(rows.reduce((t, r) => t + r.amount, 0))
    const h = await tx.cashHandover.create({
      data: {
        reference: newRef('HI'), agentId: agent.id, expectedAmount: expected, declaredAmount: declared, collectionCount: rows.length,
        bankName: cleanText(b?.bankName, 60), depositReference: cleanText(b?.depositReference, 60),
        slipMime: slip.mime, slipData: slip.buf,
      },
    })
    const moved = await tx.cashCollection.updateMany({ where: { id: { in: rows.map((r) => r.id) }, handoverId: null }, data: { handoverId: h.id } })
    if (moved.count !== rows.length) throw new FieldError('Your cash changed while sending. Please try again.', 409)
    return { reference: h.reference, expected, declared, count: rows.length }
  })
  return { ...result, short: round2(result.expected - result.declared) }
}

// ---------- agent: withdrawal for a saver ----------
export const requestWithdrawal = async (agentUserId: string, b: any) => {
  const agent = await requireAgent(agentUserId)
  await checkPin(agent, b?.pin)
  const s = await mySaver(agent.id, b?.saverId)
  const amount = toAmount(b?.amount)
  const bankName = cleanText(b?.bankName, 60), accountName = cleanText(b?.accountName, 80)
  const accountNumber = String(b?.accountNumber || '').replace(/\D/g, '')
  if (!bankName) throw new FieldError('Enter the bank name')
  if (accountNumber.length !== 10) throw new FieldError('Enter the 10-digit account number')
  if (!accountName) throw new FieldError('Enter the account name')

  const r = await prisma.$transaction(async (tx) => {
    // Lock the saver row so two requests can't both spend the same balance.
    await tx.$queryRaw`SELECT 1 FROM "CashSaver" WHERE "id" = ${s.id} FOR UPDATE`
    const open = await tx.cashWithdrawal.count({ where: { saverId: s.id, status: { in: ['PENDING', 'APPROVED'] } } })
    if (open) throw new FieldError('This saver already has a withdrawal waiting. Wait for OWODE to pay or decline it.', 409)
    const [paid, wd] = await Promise.all([
      tx.cashCollection.aggregate({ where: { saverId: s.id, status: 'RECORDED' }, _sum: { amount: true }, _count: { _all: true }, _max: { createdAt: true } }),
      tx.cashWithdrawal.aggregate({ where: { saverId: s.id, status: { not: 'REJECTED' } }, _sum: { amount: true, cyclesCharged: true } }),
    ])
    const pos = position(s.planAmount, { ...emptyMoney(), collected: round2(paid._sum.amount || 0), payments: paid._count._all, withdrawn: round2(wd._sum.amount || 0), cyclesCharged: wd._sum.cyclesCharged || 0 })
    if (amount > pos.balance) throw new FieldError(`The most this saver can withdraw is ${naira(pos.balance)}`)
    if (amount <= pos.commissionDue) throw new FieldError(`The amount must be more than OWODE’s commission of ${naira(pos.commissionDue)}`)
    const w = await tx.cashWithdrawal.create({
      data: {
        reference: newRef('WD'), saverId: s.id, agentId: agent.id, amount, commission: pos.commissionDue,
        payout: round2(amount - pos.commissionDue), cyclesCharged: pos.dueCycles,
        bankName, accountNumber, accountName, note: cleanText(b?.note, 200),
      },
    })
    await tx.cashSaver.update({ where: { id: s.id }, data: { bankName, accountNumber, accountName } })
    return { reference: w.reference, amount: w.amount, commission: w.commission, payout: w.payout }
  })
  // Tell the admins on WhatsApp straight away; never holds up or fails the agent's request.
  void tellAdminsWithdrawal(agent.fullName, s.userId, r, bankName, accountNumber)
  // The payout code goes to the contributor's own phone, never to the agent.
  if (payoutCodeOn()) await sendPayoutCode(r.reference).catch((e) => console.error('❌ payout code:', e?.message || e))
  return r
}

// ---------- payout code ----------
// No withdrawal is approved or paid until an admin enters the code that went to the contributor's phone.
// Contributors with no phone: the code goes to the admins, who must see or call the contributor first.
const payoutCodeOn = () => process.env.FIELD_PAYOUT_CODE !== 'off'
const CODE_HOURS = 72
const MAX_CODE_SENDS = 5
const MAX_CODE_TRIES = 5
const codeHashOf = (withdrawalId: string, code: string) => crypto.createHash('sha256').update(withdrawalId + ':' + code).digest('hex')
const SUPPORT = process.env.SUPPORT_PHONE || ''

const sendPayoutCode = async (reference: string) => {
  const w = await prisma.cashWithdrawal.findUnique({ where: { reference } })
  if (!w) throw new FieldError('Withdrawal not found', 404)
  if (w.confirmedAt) throw new FieldError('Already confirmed', 409)
  if (!['PENDING', 'APPROVED'].includes(w.status)) throw new FieldError('This withdrawal was already ' + w.status.toLowerCase(), 409)
  if (w.codeSends >= MAX_CODE_SENDS) throw new FieldError('The code has been sent too many times. Decline this withdrawal and ask the agent to start again.', 429)
  const cs = await prisma.cashSaver.findUnique({ where: { id: w.saverId }, select: { userId: true } })
  const u = cs ? await prisma.user.findUnique({ where: { id: cs.userId }, select: { fullName: true, phone: true } }) : null
  const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0')
  const toSaver = hasPhone(u?.phone)
  const now = new Date()
  await prisma.cashWithdrawal.update({
    where: { id: w.id },
    data: { codeHash: codeHashOf(w.id, code), codeTo: toSaver ? 'saver' : 'admins', codeSentAt: now, codeExpiresAt: new Date(now.getTime() + CODE_HOURS * 3_600_000), codeSends: { increment: 1 }, codeTries: 0 },
  })
  const where = `${w.bankName} ****${w.accountNumber.slice(-4)}`
  if (toSaver) {
    await sendSMS({
      to: u!.phone,
      message: `OWODE: A withdrawal of ${naira(w.amount)} to ${where} was requested for you. Code ${code}. Give it only to OWODE staff when they call you. Did not ask for this? ${SUPPORT ? 'Call ' + SUPPORT : 'Tell OWODE now'}.`,
    })
  } else {
    const admins = await prisma.user.findMany({ where: { role: 'ADMIN', isActive: true }, select: { phone: true } })
    for (const a of admins)
      if (hasPhone(a.phone))
        await sendSMS({ to: a.phone, message: `OWODE: Withdrawal ${w.reference} for ${u?.fullName || 'a contributor'} (no phone), ${naira(w.amount)} to ${where}. Code ${code}. Enter it only after you have seen or called the contributor.` }).catch(() => {})
  }
  return { reference: w.reference, sentTo: toSaver ? 'saver' : 'admins' }
}

export const resendPayoutCode = async (adminUserId: string, id: string) => {
  await requireAdmin(adminUserId)
  const w = await prisma.cashWithdrawal.findUnique({ where: { id: String(id || '') }, select: { reference: true } })
  if (!w) throw new FieldError('Withdrawal not found', 404)
  return sendPayoutCode(w.reference)
}

export const confirmPayoutCode = async (adminUserId: string, id: string, b: any) => {
  const admin = await requireAdmin(adminUserId)
  const w = await prisma.cashWithdrawal.findUnique({ where: { id: String(id || '') } })
  if (!w) throw new FieldError('Withdrawal not found', 404)
  if (w.confirmedAt) return { reference: w.reference, confirmed: true }
  const ws = await prisma.cashSaver.findUnique({ where: { id: w.saverId }, select: { userId: true } })
  if (ws?.userId === admin.id) throw new FieldError('This is your own withdrawal. Another admin must handle it.', 403)
  if (!['PENDING', 'APPROVED'].includes(w.status)) throw new FieldError('This withdrawal was already ' + w.status.toLowerCase(), 409)
  if (!w.codeHash || !w.codeExpiresAt) throw new FieldError('No code has been sent yet. Tap “Send code”.', 409)
  if (w.codeExpiresAt.getTime() < Date.now()) throw new FieldError('This code has expired. Tap “Send new code”.', 409)
  if (w.codeTries >= MAX_CODE_TRIES) throw new FieldError('Too many wrong codes. Tap “Send new code”.', 429)
  const code = String(b?.code || '').replace(/\D/g, '')
  if (code.length !== 6) throw new FieldError('Enter the 6-digit code')
  const a = Buffer.from(codeHashOf(w.id, code)), e = Buffer.from(w.codeHash)
  if (a.length !== e.length || !crypto.timingSafeEqual(a, e)) {
    await prisma.cashWithdrawal.update({ where: { id: w.id }, data: { codeTries: { increment: 1 } } })
    const left = MAX_CODE_TRIES - w.codeTries - 1
    throw new FieldError(left > 0 ? `Wrong code. ${left} tr${left === 1 ? 'y' : 'ies'} left.` : 'Wrong code. Tap “Send new code”.', 400)
  }
  await prisma.cashWithdrawal.update({ where: { id: w.id }, data: { confirmedAt: new Date(), confirmedBy: admin.id, codeHash: null } })
  return { reference: w.reference, confirmed: true }
}

const DASHBOARD = (process.env.DASHBOARD_URL || 'https://owodeagent.com').replace(/\/+$/, '')
const tellAdminsWithdrawal = async (agentName: string, saverUserId: string, r: { reference: string; amount: number; commission: number; payout: number }, bankName: string, accountNumber: string) => {
  try {
    const u = await prisma.user.findUnique({ where: { id: saverUserId }, select: { fullName: true } })
    const agent = firstName(agentName), saver = u?.fullName || 'a saver'
    await alertAdmins({
      title: 'OWODE: withdrawal request',
      lines: [
        `Agent: ${agent}`,
        `Saver: ${saver}`,
        `Amount: ${naira(r.amount)}` + (r.commission > 0 ? ` (pay ${naira(r.payout)} after ${naira(r.commission)} commission)` : ''),
        `Bank: ${bankName} ****${accountNumber.slice(-4)}`,
        `Ref: ${r.reference}`,
      ],
      link: `${DASHBOARD}/dashboard/agents?tab=withdrawals`,
      template: { params: [agent, saver, naira(r.amount), r.reference] },
    })
  } catch (e: any) {
    console.error('❌ WhatsApp withdrawal alert:', e?.message || e)
  }
}

// Admin: send a test WhatsApp to every admin on the list, to check the setup.
export const whatsappTest = async (adminUserId: string) => {
  const admin = await requireAdmin(adminUserId)
  const r = await alertAdmins({
    title: 'OWODE: WhatsApp alerts are working',
    lines: [`Test sent by ${firstName(admin.fullName)}. You will get a message like this when an agent asks for a withdrawal.`],
    template: { params: ['Test', 'Test saver', naira(0), 'TEST'] },
  })
  if (!r.ready) throw new FieldError('WhatsApp alerts are not set up yet. Add WHATSAPP_PROVIDER and WHATSAPP_ADMINS on Render.', 400)
  return r
}

// ---------- the saver (OWODE Alajo account) ----------
export const myCash = async (userId: string) => {
  const s = await prisma.cashSaver.findUnique({ where: { userId } })
  if (!s) return { hasCashAjo: false }
  const [agent, money, rows, wds] = await Promise.all([
    prisma.user.findUnique({ where: { id: s.agentId }, select: { fullName: true } }),
    moneyFor([s.id]),
    prisma.cashCollection.findMany({ where: { saverId: s.id, status: { not: 'VOIDED' } }, orderBy: { createdAt: 'desc' }, take: 60 }),
    prisma.cashWithdrawal.findMany({ where: { saverId: s.id }, orderBy: { createdAt: 'desc' }, take: 10 }),
  ])
  const pos = position(s.planAmount, money.get(s.id)!)
  return {
    hasCashAjo: true, agentName: firstName(agent?.fullName || ''), planAmount: s.planAmount, frequency: s.frequency,
    ...pos,
    collections: rows.map((r) => ({ id: r.id, reference: r.reference, amount: r.amount, method: r.method, status: r.status, at: r.createdAt, canDispute: r.status === 'RECORDED' && Date.now() - r.createdAt.getTime() < 30 * DAY })),
    withdrawals: wds.map((w) => ({ reference: w.reference, amount: w.amount, commission: w.commission, payout: w.payout, status: w.status, at: w.createdAt, paidAt: w.paidAt })),
  }
}

export const disputeCollection = async (userId: string, collectionId: string, reason: unknown) => {
  const s = await prisma.cashSaver.findUnique({ where: { userId } })
  const c = s ? await prisma.cashCollection.findUnique({ where: { id: String(collectionId || '') } }) : null
  if (!s || !c || c.saverId !== s.id) throw new FieldError('Payment not found', 404)
  if (c.status !== 'RECORDED') throw new FieldError('This payment is already being looked at')
  if (Date.now() - c.createdAt.getTime() > 30 * DAY) throw new FieldError('Payments older than 30 days can’t be disputed here. Contact OWODE.')
  await prisma.cashCollection.update({ where: { id: c.id }, data: { status: 'DISPUTED', disputedAt: new Date(), disputeReason: cleanText(reason, 300) || 'Saver says this payment is not right' } })
  return { reference: c.reference, status: 'DISPUTED' }
}

// ---------- admin ----------
// Map settings for the dashboard. Keys live in Render (GOOGLE_MAPS_API_KEY, optional ARCGIS_API_KEY),
// never in code, and are only handed to signed-in admins. Restrict each key to the dashboard's address.
export const mapConfig = async (adminUserId: string) => {
  await requireAdmin(adminUserId)
  return {
    googleMapsKey: process.env.GOOGLE_MAPS_API_KEY?.trim() || null,
    arcgisKey: process.env.ARCGIS_API_KEY?.trim() || null,
  }
}

export const adminOverview = async (adminUserId: string) => {
  await requireAdmin(adminUserId)
  const today = lagosMidnight(0)
  const [agents, savers, todayRows, inHand, oldest, visits, handovers, withdrawals, disputes, cards] = await Promise.all([
    prisma.user.findMany({ where: { role: 'AGENT' }, select: { id: true, fullName: true, phone: true, isActive: true, createdAt: true } }),
    prisma.cashSaver.groupBy({ by: ['agentId'], where: { isActive: true }, _count: { _all: true } }),
    prisma.cashCollection.groupBy({ by: ['agentId'], where: { createdAt: { gte: today }, status: { not: 'VOIDED' }, method: { not: 'card' } }, _sum: { amount: true }, _count: { _all: true } }),
    prisma.cashCollection.groupBy({ by: ['agentId'], where: { method: 'cash', status: { not: 'VOIDED' }, handoverId: null }, _sum: { amount: true }, _count: { _all: true }, _min: { createdAt: true } }),
    prisma.cashHandover.groupBy({ by: ['agentId'], where: { status: 'CONFIRMED' }, _max: { createdAt: true } }),
    prisma.fieldVisit.groupBy({ by: ['agentId'], where: { createdAt: { gte: today } }, _count: { _all: true } }),
    prisma.cashHandover.findMany({ where: { status: 'SUBMITTED' }, orderBy: { createdAt: 'asc' }, select: { id: true, reference: true, agentId: true, expectedAmount: true, declaredAmount: true, collectionCount: true, bankName: true, depositReference: true, createdAt: true } }),
    prisma.cashWithdrawal.findMany({ where: { status: { in: ['PENDING', 'APPROVED'] } }, orderBy: { createdAt: 'asc' } }),
    prisma.cashCollection.findMany({ where: { status: 'DISPUTED' }, orderBy: { disputedAt: 'asc' } }),
    prisma.cardTransfer.findMany({ where: { status: 'SUBMITTED' }, orderBy: { createdAt: 'asc' }, select: { id: true, reference: true, saverId: true, agentId: true, payments: true, perPayment: true, total: true, firstDate: true, lastDate: true, note: true, createdAt: true, photoMime: true } }),
  ])
  const by = (rows: any[]) => new Map(rows.map((r) => [r.agentId, r]))
  const S = by(savers), T = by(todayRows), H = by(inHand), O = by(oldest), V = by(visits)
  const nameOfAgent = new Map(agents.map((a) => [a.id, a.fullName]))
  const saverIds = [...new Set([...withdrawals.map((w) => w.saverId), ...disputes.map((d) => d.saverId), ...cards.map((c) => c.saverId)])]
  const sv = await prisma.cashSaver.findMany({ where: { id: { in: saverIds } }, select: { id: true, userId: true } })
  const su = await prisma.user.findMany({ where: { id: { in: sv.map((s) => s.userId) } }, select: { id: true, fullName: true, phone: true } })
  const saverName = new Map(sv.map((s) => [s.id, su.find((u) => u.id === s.userId)]))
  const twoAdmins = process.env.FIELD_PAYOUT_TWO_ADMINS === 'true'
  const list = agents.map((a) => ({
    id: a.id, name: a.fullName, phone: a.phone, isActive: a.isActive,
    savers: S.get(a.id)?._count._all || 0,
    todayTotal: round2(T.get(a.id)?._sum.amount || 0), todayCount: T.get(a.id)?._count._all || 0,
    noPaymentToday: V.get(a.id)?._count._all || 0,
    cashInHand: round2(H.get(a.id)?._sum.amount || 0), cashSince: H.get(a.id)?._min.createdAt || null,
    cashBlocked: cashRule(round2(H.get(a.id)?._sum.amount || 0), H.get(a.id)?._min.createdAt || null).blocked,
    lastConfirmedHandIn: O.get(a.id)?._max.createdAt || null,
  })).sort((a, b) => b.cashInHand - a.cashInHand)
  return {
    twoAdmins,
    totals: {
      agents: agents.length, savers: list.reduce((t, a) => t + a.savers, 0),
      todayTotal: round2(list.reduce((t, a) => t + a.todayTotal, 0)), cashInHand: round2(list.reduce((t, a) => t + a.cashInHand, 0)),
      handInsWaiting: handovers.length, withdrawalsWaiting: withdrawals.length, disputes: disputes.length, cardsWaiting: cards.length,
    },
    agents: list,
    handovers: handovers.map((h) => ({ ...h, agent: nameOfAgent.get(h.agentId), short: round2(h.expectedAmount - h.declaredAmount) })),
    withdrawals: withdrawals.map((w) => ({ id: w.id, reference: w.reference, saver: saverName.get(w.saverId)?.fullName, agent: nameOfAgent.get(w.agentId), amount: w.amount, commission: w.commission, payout: w.payout, bankName: w.bankName, accountNumber: w.accountNumber, accountName: w.accountName, status: w.status, firstApprovedBy: w.firstApprovedBy, at: w.createdAt,
      codeOn: payoutCodeOn(), codeTo: w.codeTo, codeSentAt: w.codeSentAt, codeExpired: !!w.codeExpiresAt && w.codeExpiresAt.getTime() < Date.now(), confirmedAt: w.confirmedAt,
      saverPhone: shownPhone(saverName.get(w.saverId)?.phone) })),
    disputes: disputes.map((d) => ({ id: d.id, reference: d.reference, saver: saverName.get(d.saverId)?.fullName, agent: nameOfAgent.get(d.agentId), amount: d.amount, reason: d.disputeReason, at: d.createdAt, disputedAt: d.disputedAt, latitude: d.latitude, longitude: d.longitude })),
    cards: cards.map(({ photoMime, ...c }) => ({ ...c, hasPhoto: !!photoMime, saver: saverName.get(c.saverId)?.fullName, agent: nameOfAgent.get(c.agentId), at: c.createdAt })),
  }
}

export const handoverSlip = async (adminUserId: string, id: string) => {
  await requireAdmin(adminUserId)
  const h = await prisma.cashHandover.findUnique({ where: { id: String(id || '') }, select: { slipMime: true, slipData: true } })
  if (!h || !h.slipData) throw new FieldError('No slip', 404)
  return { mime: h.slipMime || 'image/jpeg', data: Buffer.from(h.slipData).toString('base64') }
}

export const reviewHandover = async (adminUserId: string, id: string, b: any) => {
  const admin = await requireAdmin(adminUserId)
  const action = b?.action
  if (action !== 'confirm' && action !== 'reject') throw new FieldError('action must be confirm or reject')
  const note = cleanText(b?.note, 300)
  if (action === 'reject' && !note) throw new FieldError('Say why it is rejected')
  return prisma.$transaction(async (tx) => {
    const h = await tx.cashHandover.findUnique({ where: { id: String(id || '') } })
    if (!h) throw new FieldError('Hand-in not found', 404)
    if (h.status !== 'SUBMITTED') throw new FieldError('This hand-in was already ' + h.status.toLowerCase(), 409)
    const done = await tx.cashHandover.updateMany({ where: { id: h.id, status: 'SUBMITTED' }, data: { status: action === 'confirm' ? 'CONFIRMED' : 'REJECTED', reviewedBy: admin.id, reviewedAt: new Date(), reviewNote: note } })
    if (done.count !== 1) throw new FieldError('Someone else just reviewed this', 409)
    // Rejected: the cash goes back to the agent's cash in hand.
    if (action === 'reject') await tx.cashCollection.updateMany({ where: { handoverId: h.id }, data: { handoverId: null } })
    return { reference: h.reference, status: action === 'confirm' ? 'CONFIRMED' : 'REJECTED', agentId: h.agentId }
  }).then(async (r) => {
    const a = await prisma.user.findUnique({ where: { id: r.agentId }, select: { pushToken: true } })
    if (a?.pushToken) sendPush([a.pushToken], r.status === 'CONFIRMED' ? 'Hand-in confirmed' : 'Hand-in rejected', r.status === 'CONFIRMED' ? `OWODE confirmed hand-in ${r.reference}.` : `Hand-in ${r.reference} was rejected: ${note}. The cash is back in your cash in hand.`, { type: 'handover' }).catch(() => {})
    return { reference: r.reference, status: r.status }
  })
}

export const reviewWithdrawal = async (adminUserId: string, id: string, b: any) => {
  const admin = await requireAdmin(adminUserId)
  const action = b?.action
  if (!['approve', 'paid', 'reject'].includes(action)) throw new FieldError('action must be approve, paid or reject')
  const twoAdmins = process.env.FIELD_PAYOUT_TWO_ADMINS === 'true'
  const w = await prisma.cashWithdrawal.findUnique({ where: { id: String(id || '') } })
  if (!w) throw new FieldError('Withdrawal not found', 404)
  const ws = await prisma.cashSaver.findUnique({ where: { id: w.saverId }, select: { userId: true } })
  if (ws?.userId === admin.id) throw new FieldError('This is your own withdrawal. Another admin must handle it.', 403)
  if (!['PENDING', 'APPROVED'].includes(w.status)) throw new FieldError('This withdrawal was already ' + w.status.toLowerCase(), 409)
  const now = new Date()
  let data: any
  if (action === 'reject') {
    const reason = cleanText(b?.reason, 300)
    if (!reason) throw new FieldError('Say why it is declined')
    data = { status: 'REJECTED', rejectedBy: admin.id, rejectedAt: now, rejectReason: reason }
  } else if (payoutCodeOn() && !w.confirmedAt) {
    throw new FieldError('Enter the contributor’s payout code first. It proves they asked for this withdrawal.', 409)
  } else if (action === 'approve' || (action === 'paid' && twoAdmins && w.status === 'PENDING')) {
    if (w.status === 'APPROVED') throw new FieldError('Already approved. A different admin now marks it paid.', 409)
    data = { status: 'APPROVED', firstApprovedBy: admin.id, firstApprovedAt: now }
  } else {
    if (twoAdmins && w.firstApprovedBy === admin.id) throw new FieldError('A different admin must mark this paid', 403)
    data = { status: 'PAID', paidBy: admin.id, paidAt: now }
  }
  const done = await prisma.cashWithdrawal.updateMany({ where: { id: w.id, status: w.status }, data })
  if (done.count !== 1) throw new FieldError('Someone else just changed this withdrawal', 409)
  const s = await prisma.cashSaver.findUnique({ where: { id: w.saverId }, select: { userId: true } })
  if (s && data.status === 'PAID') {
    tellSaver(s.userId, 'Ajo withdrawal paid', `${naira(w.payout)} has been paid to your ${w.bankName} account.`, `OWODE: ${naira(w.payout)} from your Ajo has been paid to your ${w.bankName} account ending ${w.accountNumber.slice(-4)}. Ref ${w.reference}`)
  }
  if (s && data.status === 'REJECTED') {
    tellSaver(s.userId, 'Ajo withdrawal declined', `Your withdrawal ${w.reference} was declined: ${data.rejectReason}`, `OWODE: Your Ajo withdrawal ${w.reference} was declined. Your agent will explain. Your savings are safe.`)
  }
  return { reference: w.reference, status: data.status, awaitingSecond: data.status === 'APPROVED' }
}

export const resolveCollection = async (adminUserId: string, id: string, b: any) => {
  const admin = await requireAdmin(adminUserId)
  const action = b?.action
  if (action !== 'void' && action !== 'keep') throw new FieldError('action must be void or keep')
  const note = cleanText(b?.note, 300)
  if (!note) throw new FieldError('Add a short note')
  const c = await prisma.cashCollection.findUnique({ where: { id: String(id || '') } })
  if (!c) throw new FieldError('Payment not found', 404)
  if (c.status === 'VOIDED') throw new FieldError('Already voided', 409)
  if (action === 'keep' && c.status !== 'DISPUTED') throw new FieldError('Only disputed payments can be kept', 400)
  const status = action === 'void' ? 'VOIDED' : 'RECORDED'
  await prisma.cashCollection.update({ where: { id: c.id }, data: { status, resolvedBy: admin.id, resolvedAt: new Date(), resolutionNote: note } })
  return { reference: c.reference, status }
}

export const moveSaver = async (adminUserId: string, saverId: string, b: any) => {
  await requireAdmin(adminUserId)
  const to = await prisma.user.findUnique({ where: { id: String(b?.agentId || '') } })
  if (!to || to.role !== 'AGENT') throw new FieldError('Pick an agent')
  const s = await prisma.cashSaver.findUnique({ where: { id: String(saverId || '') } })
  if (!s) throw new FieldError('Saver not found', 404)
  if (s.userId === to.id) throw new FieldError('An agent can’t collect their own savings. Pick a different agent.', 409)
  await prisma.cashSaver.update({ where: { id: s.id }, data: { agentId: to.id } })
  return { saverId: s.id, agent: to.fullName }
}

// An admin adds an agent. No password is chosen for them: they set their own
// with "Forgot password" (SMS code) in Owodeexpress.
export const createAgent = async (adminUserId: string, b: any) => {
  await requireAdmin(adminUserId)
  const fullName = cleanText(b?.fullName, 80)
  const phone = normalizePhone(b?.phone)
  if (!fullName) throw new FieldError('Enter the agent’s full name')
  if (!/^0[789][01]\d{8}$/.test(phone)) throw new FieldError('Enter a valid 11-digit Nigerian phone number')
  const existing = await prisma.user.findUnique({ where: { phone } })
  if (existing) {
    if (existing.role === 'AGENT') throw new FieldError('This number is already an agent', 409)
    if (existing.role !== 'CONTRIBUTOR') throw new FieldError('That number belongs to another staff account', 409)
    const own = await prisma.cashSaver.findUnique({ where: { userId: existing.id }, select: { agentId: true } })
    if (own && own.agentId === existing.id) throw new FieldError('An agent can’t collect their own savings.', 409)
    const w = await prisma.wallet.findUnique({ where: { userId: existing.id } })
    if (w && w.balance > 0) throw new FieldError('This OWODE account has money in its wallet. Use a different number for the agent.', 409)
    await prisma.user.update({ where: { id: existing.id }, data: { role: 'AGENT', fullName } })
    sendSMS({ to: phone, message: 'OWODE: You are now an OWODE field agent. Open Owodeexpress and sign in with this number.' }).catch(() => {})
    return { id: existing.id, name: fullName, phone, hadAccount: true }
  }
  const u = await prisma.user.create({ data: { fullName, phone, password: null, pin: '', transactionPin: '', role: 'AGENT', isVerified: true, wallet: { create: { balance: 0 } } } })
  sendSMS({ to: phone, message: 'OWODE: You have been added as an OWODE field agent. Open Owodeexpress, tap Forgot password and use this number to set your password.' }).catch(() => {})
  return { id: u.id, name: fullName, phone, hadAccount: false }
}

// Switch an agent off (left OWODE, lost their phone) or back on. Off: they can't sign in or record anything
// (every agent action checks this), and app notifications to them stop. Their savers, payments and cash
// records all stay; move their savers to another agent, and get any cash they hold handed in.
export const setAgentActive = async (adminUserId: string, agentId: string, b: any) => {
  await requireAdmin(adminUserId)
  const active = b?.active === true ? true : b?.active === false ? false : null
  if (active === null) throw new FieldError('Say whether to switch the agent on or off')
  const a = await prisma.user.findUnique({ where: { id: String(agentId || '') }, select: { id: true, fullName: true, role: true, isActive: true } })
  if (!a || a.role !== 'AGENT') throw new FieldError('Agent not found', 404)
  if (a.isActive !== active) await prisma.user.update({ where: { id: a.id }, data: { isActive: active, ...(active ? {} : { pushToken: null }) } })
  const [held, savers] = await Promise.all([
    prisma.cashCollection.aggregate({ where: { agentId: a.id, method: 'cash', status: { not: 'VOIDED' }, handoverId: null }, _sum: { amount: true } }),
    prisma.cashSaver.count({ where: { agentId: a.id, isActive: true } }),
  ])
  console.log(`field: agent ${a.id} switched ${active ? 'on' : 'off'} by admin ${adminUserId}`)
  return { id: a.id, name: a.fullName, isActive: active, changed: a.isActive !== active, cashInHand: round2(held._sum.amount || 0), savers }
}

export const agentDetail = async (adminUserId: string, agentId: string) => {
  await requireAdmin(adminUserId)
  const a = await prisma.user.findUnique({ where: { id: String(agentId || '') }, select: { id: true, fullName: true, phone: true, role: true, isActive: true } })
  if (!a || a.role !== 'AGENT') throw new FieldError('Agent not found', 404)
  const savers = await prisma.cashSaver.findMany({ where: { agentId: a.id }, orderBy: { createdAt: 'asc' } })
  const [users, money, recent, visits, handovers, fixes] = await Promise.all([
    prisma.user.findMany({ where: { id: { in: savers.map((s) => s.userId) } }, select: { id: true, fullName: true, phone: true } }),
    moneyFor(savers.map((s) => s.id)),
    prisma.cashCollection.findMany({ where: { agentId: a.id }, orderBy: { createdAt: 'desc' }, take: 60 }),
    prisma.fieldVisit.findMany({ where: { agentId: a.id }, orderBy: { createdAt: 'desc' }, take: 30 }),
    prisma.cashHandover.findMany({ where: { agentId: a.id }, orderBy: { createdAt: 'desc' }, take: 20, select: { id: true, reference: true, expectedAmount: true, declaredAmount: true, collectionCount: true, status: true, reviewNote: true, createdAt: true } }),
    prisma.saverFix.findMany({ where: { agentId: a.id }, orderBy: { createdAt: 'desc' }, take: 50 }),
  ])
  for (const u of users) u.phone = shownPhone(u.phone)
  // Savers since moved to another agent keep their name on this agent's old records.
  const movedIds = [...new Set([...recent.map((r) => r.saverId), ...visits.map((v) => v.saverId)])].filter((sid) => !savers.some((s) => s.id === sid))
  const moved = movedIds.length ? await prisma.cashSaver.findMany({ where: { id: { in: movedIds } }, select: { id: true, userId: true } }) : []
  const movedUsers = moved.length ? await prisma.user.findMany({ where: { id: { in: moved.map((m) => m.userId) } }, select: { id: true, fullName: true } }) : []
  const nm = new Map<string, string>([
    ...savers.map((s) => [s.id, users.find((u) => u.id === s.userId)?.fullName || 'Saver'] as [string, string]),
    ...moved.map((m) => [m.id, movedUsers.find((u) => u.id === m.userId)?.fullName || 'Saver'] as [string, string]),
  ])
  return {
    agent: a,
    savers: savers.map((s) => { const u = users.find((x) => x.id === s.userId); return { id: s.id, name: u?.fullName, phone: u?.phone, planAmount: s.planAmount, frequency: s.frequency, area: s.area, isActive: s.isActive, ...position(s.planAmount, money.get(s.id)!) } }),
    collections: recent.map((r) => ({ id: r.id, reference: r.reference, saver: nm.get(r.saverId), amount: r.amount, method: r.method, status: r.status, at: r.createdAt, latitude: r.latitude, longitude: r.longitude, handedIn: !!r.handoverId })),
    visits: visits.map((v) => ({ saver: nm.get(v.saverId), reason: NO_PAYMENT_REASONS[v.reason] || v.reason, note: v.note, at: v.createdAt, latitude: v.latitude, longitude: v.longitude })),
    handovers,
    fixes: fixes.map((f) => ({ saver: nm.get(f.saverId), field: f.field, oldValue: f.field === 'phone' ? shownPhone(f.oldValue) : f.oldValue, newValue: f.newValue, at: f.createdAt })),
  }
}

// ---------- admin: agents' days ----------
const dayRange = (day: string) => {
  const start = new Date(day + 'T00:00:00+01:00')
  return { gte: start, lt: new Date(start.getTime() + DAY) }
}
const okDay = (v: unknown) => (/^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) ? String(v) : todayKey())
const km = (a: { latitude: number; longitude: number }, b: { latitude: number; longitude: number }) => {
  const R = 6371, rad = Math.PI / 180
  const dLat = (b.latitude - a.latitude) * rad, dLng = (b.longitude - a.longitude) * rad
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.latitude * rad) * Math.cos(b.latitude * rad) * Math.sin(dLng / 2) ** 2
  return 2 * R * Math.asin(Math.sqrt(h))
}
const shiftSelect = { id: true, agentId: true, day: true, startedAt: true, startLat: true, startLng: true, startAcc: true, selfieMime: true, endedAt: true, endLat: true, endLng: true, endAcc: true, endNote: true, trackingOn: true }

// Every agent's day: started, ended, hours, visits, collected, cash still held.
export const daySummary = async (dayIn?: string) => {
  const day = okDay(dayIn)
  const range = dayRange(day)
  const [agents, shifts, cols, visits, inHand] = await Promise.all([
    prisma.user.findMany({ where: { role: 'AGENT', isActive: true }, select: { id: true, fullName: true, phone: true } }),
    prisma.agentShift.findMany({ where: { day }, select: shiftSelect }),
    prisma.cashCollection.groupBy({ by: ['agentId'], where: { createdAt: range, status: { not: 'VOIDED' }, method: { not: 'card' } }, _sum: { amount: true }, _count: { _all: true }, _min: { createdAt: true }, _max: { createdAt: true } }),
    prisma.fieldVisit.groupBy({ by: ['agentId'], where: { createdAt: range }, _count: { _all: true }, _max: { createdAt: true } }),
    prisma.cashCollection.groupBy({ by: ['agentId'], where: { method: 'cash', status: { not: 'VOIDED' }, handoverId: null }, _sum: { amount: true } }),
  ])
  const pingCounts = shifts.length
    ? await prisma.agentPing.groupBy({ by: ['shiftId'], where: { shiftId: { in: shifts.map((x) => x.id) } }, _count: { _all: true }, _max: { at: true } })
    : []
  const S = new Map(shifts.map((x) => [x.agentId, x]))
  const C2 = new Map(cols.map((x) => [x.agentId, x]))
  const V = new Map(visits.map((x) => [x.agentId, x]))
  const H = new Map(inHand.map((x) => [x.agentId, x]))
  const P = new Map(pingCounts.map((x) => [x.shiftId, x]))
  const rows = agents.map((a) => {
    const sh = S.get(a.id), c = C2.get(a.id), v = V.get(a.id)
    const seen = [c?._max.createdAt, v?._max.createdAt, sh ? P.get(sh.id)?._max.at : null, sh?.endedAt].filter(Boolean).map((d) => new Date(d as Date).getTime())
    const lastSeen = seen.length ? Math.max(...seen) : null
    const until = sh?.endedAt ? sh.endedAt.getTime() : lastSeen ?? (sh ? Date.now() : 0)
    const hours = sh ? Math.max(0, Math.round(((until - sh.startedAt.getTime()) / 3_600_000) * 10) / 10) : 0
    return {
      agentId: a.id, name: a.fullName, phone: a.phone,
      started: !!sh, startedAt: sh?.startedAt ?? null, endedAt: sh?.endedAt ?? null, shiftId: sh?.id ?? null,
      start: sh && sh.startLat != null ? { latitude: sh.startLat, longitude: sh.startLng } : null,
      end: sh && sh.endLat != null ? { latitude: sh.endLat, longitude: sh.endLng } : null,
      hours, trackingOn: !!sh?.trackingOn, trailPoints: sh ? P.get(sh.id)?._count._all || 0 : 0,
      payments: c?._count._all || 0, collected: round2(c?._sum.amount || 0), noPayment: v?._count._all || 0,
      firstPaymentAt: c?._min.createdAt ?? null,
      lastSeenAt: lastSeen ? new Date(lastSeen) : null,
      cashInHand: round2(H.get(a.id)?._sum.amount || 0),
    }
  }).sort((x, y) => Number(y.started) - Number(x.started) || (x.startedAt?.getTime() ?? 0) - (y.startedAt?.getTime() ?? 0))
  return {
    day,
    totals: {
      agents: rows.length, started: rows.filter((r) => r.started).length, ended: rows.filter((r) => r.endedAt).length,
      collected: round2(rows.reduce((t, r) => t + r.collected, 0)), payments: rows.reduce((t, r) => t + r.payments, 0),
      cashInHand: round2(rows.reduce((t, r) => t + r.cashInHand, 0)),
    },
    agents: rows,
  }
}

export const adminDay = async (adminUserId: string, day?: string) => {
  await requireAdmin(adminUserId)
  return daySummary(day)
}

// One agent's day for the map: start, trail, every payment and visit, end.
export const adminAgentDay = async (adminUserId: string, agentId: string, dayIn?: string) => {
  await requireAdmin(adminUserId)
  const day = okDay(dayIn)
  const range = dayRange(day)
  const a = await prisma.user.findUnique({ where: { id: String(agentId || '') }, select: { id: true, fullName: true, phone: true, role: true } })
  if (!a || a.role !== 'AGENT') throw new FieldError('Agent not found', 404)
  const sh = await prisma.agentShift.findUnique({ where: { agentId_day: { agentId: a.id, day } }, select: shiftSelect })
  const [pings, cols, visits] = await Promise.all([
    sh ? prisma.agentPing.findMany({ where: { shiftId: sh.id }, orderBy: { at: 'asc' }, take: 3000, select: { latitude: true, longitude: true, accuracy: true, at: true } }) : Promise.resolve([]),
    prisma.cashCollection.findMany({ where: { agentId: a.id, createdAt: range, method: { not: 'card' } }, orderBy: { createdAt: 'asc' } }),
    prisma.fieldVisit.findMany({ where: { agentId: a.id, createdAt: range }, orderBy: { createdAt: 'asc' } }),
  ])
  const saverIds = [...new Set([...cols.map((c) => c.saverId), ...visits.map((v) => v.saverId)])]
  const sv = await prisma.cashSaver.findMany({ where: { id: { in: saverIds } }, select: { id: true, userId: true } })
  const su = await prisma.user.findMany({ where: { id: { in: sv.map((x) => x.userId) } }, select: { id: true, fullName: true } })
  const nm = new Map(sv.map((x) => [x.id, su.find((u) => u.id === x.userId)?.fullName || 'Saver']))
  let distance = 0
  for (let i = 1; i < pings.length; i++) distance += km(pings[i - 1], pings[i])
  return {
    day, agent: { id: a.id, name: a.fullName, phone: a.phone },
    shift: shiftView(sh),
    distanceKm: Math.round(distance * 10) / 10,
    trail: pings,
    stops: [
      ...cols.map((c) => ({ kind: 'payment', saver: nm.get(c.saverId), amount: c.amount, status: c.status, at: c.createdAt, latitude: c.latitude, longitude: c.longitude })),
      ...visits.map((v) => ({ kind: 'no_payment', saver: nm.get(v.saverId), reason: NO_PAYMENT_REASONS[v.reason] || v.reason, at: v.createdAt, latitude: v.latitude, longitude: v.longitude })),
    ].sort((x, y) => new Date(x.at).getTime() - new Date(y.at).getTime()),
  }
}

export const shiftSelfie = async (adminUserId: string, shiftId: string) => {
  await requireAdmin(adminUserId)
  const sh = await prisma.agentShift.findUnique({ where: { id: String(shiftId || '') }, select: { selfieMime: true, selfieData: true } })
  if (!sh || !sh.selfieData) throw new FieldError('No selfie', 404)
  return { mime: sh.selfieMime || 'image/jpeg', data: Buffer.from(sh.selfieData).toString('base64') }
}

// ---------- agent: correct a saver's name or add their phone number ----------
// Savers typed from a paper book often have a misspelt name and no phone. The agent fixes it on the spot;
// OWODE keeps the old and new value (SaverFix) and sees them on the agent's page.
export const fixSaverDetails = async (agentUserId: string, saverId: string, b: any) => {
  const agent = await requireAgent(agentUserId)
  const s = await mySaver(agent.id, saverId)
  const u = await prisma.user.findUnique({ where: { id: s.userId }, select: { id: true, fullName: true, phone: true, password: true } })
  if (!u) throw new FieldError('Saver not found', 404)
  const name = cleanText(b?.fullName, 80)?.replace(/\s+/g, ' ')
  const wantsName = !!name && name !== u.fullName
  const phoneIn = String(b?.phone ?? '').trim()
  const phone = phoneIn ? normalizePhone(phoneIn) : ''
  const wantsPhone = !!phone && phone !== u.phone
  if (!wantsName && !wantsPhone) throw new FieldError('Nothing to change')
  if (wantsName) {
    if (name!.length < 3 || !/\p{L}{2,}/u.test(name!)) throw new FieldError('Enter the saver’s full name')
    if (u.password) throw new FieldError('This saver uses OWODE Alajo, so their name can only be changed by OWODE. Report it to OWODE.', 409)
  }
  if (wantsPhone) {
    if (hasPhone(u.phone)) throw new FieldError('This saver already has a phone number. Ask OWODE to change it.', 409)
    if (!/^0[789][01]\d{8}$/.test(phone)) throw new FieldError('Enter a valid 11-digit Nigerian phone number')
    if (await prisma.user.findUnique({ where: { phone } })) throw new FieldError('That number is already on OWODE. Ask OWODE to link it to this saver.', 409)
  }
  await prisma.$transaction(async (tx) => {
    await tx.user.update({ where: { id: u.id }, data: { ...(wantsName ? { fullName: name! } : {}), ...(wantsPhone ? { phone } : {}) } })
    if (wantsName) await tx.saverFix.create({ data: { saverId: s.id, agentId: agent.id, field: 'name', oldValue: u.fullName, newValue: name! } })
    if (wantsPhone) await tx.saverFix.create({ data: { saverId: s.id, agentId: agent.id, field: 'phone', oldValue: u.phone, newValue: phone } })
  })
  if (wantsPhone) {
    const first = firstName(wantsName ? name! : u.fullName)
    const per = s.frequency === 'daily' ? 'daily' : s.frequency === 'weekly' ? 'weekly' : 'monthly'
    tellSaver(u.id, 'Welcome to OWODE Ajo', '',
      `OWODE: Welcome ${first}. Your Ajo with agent ${firstName(agent.fullName)} (${naira(s.planAmount)} ${per}) is now on OWODE. You will get a text for every payment you make.`)
  }
  return { id: s.id, name: wantsName ? name : u.fullName, phone: wantsPhone ? phone : shownPhone(u.phone), changed: [...(wantsName ? ['name'] : []), ...(wantsPhone ? ['phone'] : [])] }
}

// ---------- agent: bring in a saver's paper Ajo card ----------
// The agent types how long the saver has already paid on paper (daily: months and days; weekly: weeks;
// monthly: months) and the date of the last payment (before today: today's payment is recorded in the app as
// usual). OWODE checks it; only then are the records added, so no one can add old payments that never happened.
// A saver's card is brought in once. A photo of the card is no longer needed (older app builds still send one).
const MAX_CARD_PAYMENTS = 400
export const PAYMENTS_PER_MONTH = 31 // one Ajo cycle of daily payments
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`
// How many payments are already on paper, from what the agent typed. Old builds send "payments" directly.
export const cardPayments = (frequency: string, b: any): { payments: number; how: string } => {
  const typed = ['months', 'days', 'weeks'].some((k) => b?.[k] != null && b?.[k] !== '')
  if (!typed) {
    const payments = Math.trunc(Number(b?.payments))
    return { payments, how: Number.isFinite(payments) ? plural(payments, 'payment') : '' }
  }
  const n = (k: string) => {
    const v = b?.[k]
    if (v == null || v === '') return 0
    const x = Number(v)
    if (!Number.isInteger(x) || x < 0 || x > 1000) throw new FieldError('Enter whole numbers for months, weeks and days')
    return x
  }
  if (frequency === 'weekly') { const w = n('weeks'); return { payments: w, how: plural(w, 'week') } }
  if (frequency === 'monthly') { const m = n('months'); return { payments: m, how: plural(m, 'month') } }
  const m = n('months'), d = n('days')
  return { payments: m * PAYMENTS_PER_MONTH + d, how: [m ? plural(m, 'month') : '', d ? plural(d, 'day') : ''].filter(Boolean).join(' and ') }
}
const addDays = (day: string, n: number) => new Date(new Date(day + 'T12:00:00+01:00').getTime() + n * DAY).toLocaleDateString('en-CA', { timeZone: 'Africa/Lagos' })
const addMonths = (day: string, n: number) => {
  const [y, m, d] = day.split('-').map(Number)
  const t = new Date(Date.UTC(y, m - 1 + n, 1))
  const last = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth() + 1, 0)).getUTCDate()
  return `${t.getUTCFullYear()}-${String(t.getUTCMonth() + 1).padStart(2, '0')}-${String(Math.min(d, last)).padStart(2, '0')}`
}
// The dates of a card's payments, oldest first, ending on lastDate.
export const cardDates = (frequency: string, payments: number, lastDate: string) =>
  Array.from({ length: payments }, (_, i) => {
    const back = payments - 1 - i
    return frequency === 'monthly' ? addMonths(lastDate, -back) : addDays(lastDate, -back * (frequency === 'weekly' ? 7 : 1))
  })
const fmtDay = (day: string) => new Date(day + 'T12:00:00+01:00').toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Africa/Lagos' })

export const submitCard = async (agentUserId: string, saverId: string, b: any) => {
  const agent = await requireAgent(agentUserId)
  await checkPin(agent, b?.pin)
  const s = await mySaver(agent.id, saverId)
  const { payments, how } = cardPayments(s.frequency, b)
  if (!Number.isFinite(payments) || payments < 1) throw new FieldError(s.frequency === 'weekly' ? 'Enter how many weeks they have paid' : s.frequency === 'monthly' ? 'Enter how many months they have paid' : 'Enter how many months and days they have paid')
  if (payments > MAX_CARD_PAYMENTS) throw new FieldError(`That is ${payments} payments. The most is ${MAX_CARD_PAYMENTS}; check the numbers.`)
  const perPayment = b?.perPayment != null && b?.perPayment !== '' ? toAmount(b.perPayment) : s.planAmount
  if (perPayment < 50 || perPayment > 1_000_000) throw new FieldError('The amount for each payment must be between NGN 50 and NGN 1,000,000')
  const lastDate = String(b?.lastDate || '')
  if (!/^\d{4}-\d{2}-\d{2}$/.test(lastDate) || isNaN(new Date(lastDate + 'T12:00:00+01:00').getTime())) throw new FieldError('Enter the date of the last payment on the card')
  const today = todayKey()
  if (lastDate >= today) throw new FieldError('The last card payment must be before today. Record today’s payment in the app as usual.')
  const dates = cardDates(s.frequency, payments, lastDate)
  if (dates[0] < addDays(today, -800)) throw new FieldError('That goes back more than two years. Check the number of payments and the date.')
  const photo = b?.photo ? photoFrom(b.photo, 'a photo of the card', MAX_SLIP_BYTES) : null
  const [open, firstApp] = await Promise.all([
    prisma.cardTransfer.findFirst({ where: { saverId: s.id, status: { in: ['SUBMITTED', 'APPROVED'] } } }),
    prisma.cashCollection.findFirst({ where: { saverId: s.id, method: { not: 'card' } }, orderBy: { createdAt: 'asc' }, select: { createdAt: true } }),
  ])
  if (open) throw new FieldError(open.status === 'APPROVED' ? 'This saver’s paper card is already in OWODE' : 'This saver’s paper card is already waiting for OWODE to check', 409)
  if (firstApp && lastDate >= firstApp.createdAt.toLocaleDateString('en-CA', { timeZone: 'Africa/Lagos' }))
    throw new FieldError(`The card must end before the first payment recorded in the app (${shortDate(firstApp.createdAt)}).`)
  const total = round2(perPayment * payments)
  let row: any = null
  for (let i = 0; i < 3 && !row; i++) {
    try {
      row = await prisma.cardTransfer.create({
        data: { reference: newRef('PC'), saverId: s.id, agentId: agent.id, payments, perPayment, total, firstDate: dates[0], lastDate, photoMime: photo?.mime || null, photoData: photo?.buf || null, note: cleanText([`Paid already: ${how}`, cleanText(b?.note, 150)].filter(Boolean).join('. '), 200) },
      })
    } catch (e: any) { if (e?.code !== 'P2002') throw e }
  }
  if (!row) throw new FieldError('Could not save the card. Please try again.', 500)
  return { reference: row.reference, payments, how, perPayment, total, firstDate: dates[0], lastDate, status: row.status }
}

export const cardPhoto = async (adminUserId: string, id: string) => {
  await requireAdmin(adminUserId)
  const c = await prisma.cardTransfer.findUnique({ where: { id: String(id || '') }, select: { photoMime: true, photoData: true } })
  if (!c || !c.photoData) throw new FieldError('No photo', 404)
  return { mime: c.photoMime || 'image/jpeg', data: Buffer.from(c.photoData).toString('base64') }
}

export const reviewCard = async (adminUserId: string, id: string, b: any) => {
  const admin = await requireAdmin(adminUserId)
  const action = b?.action
  if (action !== 'approve' && action !== 'reject') throw new FieldError('action must be approve or reject')
  const note = cleanText(b?.note, 300)
  if (action === 'reject' && !note) throw new FieldError('Say why it is rejected')
  const r = await prisma.$transaction(async (tx) => {
    const c = await tx.cardTransfer.findUnique({ where: { id: String(id || '') }, select: { id: true, reference: true, saverId: true, agentId: true, payments: true, perPayment: true, total: true, lastDate: true, status: true } })
    if (!c) throw new FieldError('Card not found', 404)
    const cs = await tx.cashSaver.findUnique({ where: { id: c.saverId }, select: { userId: true } })
    if (cs?.userId === admin.id) throw new FieldError('This is your own paper card. Another admin must check it.', 403)
    if (c.status !== 'SUBMITTED') throw new FieldError('This card was already ' + c.status.toLowerCase(), 409)
    const done = await tx.cardTransfer.updateMany({ where: { id: c.id, status: 'SUBMITTED' }, data: { status: action === 'approve' ? 'APPROVED' : 'REJECTED', reviewedBy: admin.id, reviewedAt: new Date(), reviewNote: note } })
    if (done.count !== 1) throw new FieldError('Someone else just reviewed this', 409)
    const s = await tx.cashSaver.findUnique({ where: { id: c.saverId }, select: { userId: true, frequency: true } })
    if (action === 'approve') {
      // One record per card payment, at midday Lagos time on its date. Method "card": never cash in hand,
      // never in a day's collections; it counts in the saver's balance and stamps like any payment.
      const dates = cardDates(s!.frequency, c.payments, c.lastDate)
      await tx.cashCollection.createMany({
        data: dates.map((d, i) => ({
          reference: `${c.reference}-${String(i + 1).padStart(3, '0')}`, saverId: c.saverId, agentId: c.agentId, amount: c.perPayment,
          method: 'card', note: `From paper card ${c.reference}`, createdAt: new Date(d + 'T12:00:00+01:00'),
        })),
      })
    }
    return { ...c, userId: s!.userId }
  }, { timeout: 30_000 })
  const a = await prisma.user.findUnique({ where: { id: r.agentId }, select: { pushToken: true } })
  if (action === 'approve') {
    const pos = position((await prisma.cashSaver.findUnique({ where: { id: r.saverId } }))!.planAmount, (await moneyFor([r.saverId])).get(r.saverId)!)
    tellSaver(r.userId, 'Paper card added',
      `Your paper Ajo card (${r.payments} payments, ${naira(r.total)} up to ${fmtDay(r.lastDate)}) is now in OWODE. Cash Ajo total: ${naira(pos.balance)}.`,
      `OWODE: Your paper Ajo card (${r.payments} payments, ${naira(r.total)} up to ${fmtDay(r.lastDate)}) is now on OWODE. Your Ajo total: ${naira(pos.balance)}.`)
    if (a?.pushToken) sendPush([a.pushToken], 'Paper card approved', `OWODE added ${r.payments} payments from card ${r.reference}.`, { type: 'card' }).catch(() => {})
  } else if (a?.pushToken) sendPush([a.pushToken], 'Paper card rejected', `Card ${r.reference} was rejected: ${note}`, { type: 'card' }).catch(() => {})
  return { reference: r.reference, status: action === 'approve' ? 'APPROVED' : 'REJECTED', payments: r.payments, total: r.total }
}

// ---------- saver photos and OLCB (OWODE Local Contributors Database) ----------
const MAX_SAVER_PHOTO = 1_500_000
const photoOut = (p: { mime: string; data: any; updatedAt: Date } | null) => {
  if (!p) throw new FieldError('No photo yet', 404)
  return { mime: p.mime, data: Buffer.from(p.data).toString('base64'), at: p.updatedAt }
}

// The agent takes (or retakes) a photo of one of their savers.
export const setSaverPhoto = async (agentUserId: string, saverId: string, b: any) => {
  const agent = await requireAgent(agentUserId)
  const s = await mySaver(agent.id, saverId)
  const photo = photoFrom(b?.photo, 'a photo of the saver', MAX_SAVER_PHOTO)
  const row = await prisma.saverPhoto.upsert({
    where: { saverId: s.id },
    create: { saverId: s.id, mime: photo.mime, data: photo.buf, takenBy: agent.id },
    update: { mime: photo.mime, data: photo.buf, takenBy: agent.id },
    select: { updatedAt: true },
  })
  return { saverId: s.id, hasPhoto: true, photoAt: row.updatedAt }
}

export const saverPhotoForAgent = async (agentUserId: string, saverId: string) => {
  const agent = await requireAgent(agentUserId)
  const s = await mySaver(agent.id, saverId)
  return photoOut(await prisma.saverPhoto.findUnique({ where: { saverId: s.id }, select: { mime: true, data: true, updatedAt: true } }))
}

export const saverPhotoForAdmin = async (adminUserId: string, saverId: string) => {
  await requireAdmin(adminUserId)
  return photoOut(await prisma.saverPhoto.findUnique({ where: { saverId: String(saverId || '') }, select: { mime: true, data: true, updatedAt: true } }))
}

// Every Owodeexpress contributor: name, occupation, address, agent and whether there's a photo. Search by
// name, phone, occupation, address or area; filter by agent or "no photo yet". 50 a page, newest first.
export const olcb = async (adminUserId: string, q: any) => {
  await requireAdmin(adminUserId)
  const PAGE = 50
  const page = Math.max(1, Math.min(1000, Math.trunc(Number(q?.page)) || 1))
  const text = cleanText(q?.q, 60)
  const agentId = cleanText(q?.agent, 60)
  const photo = q?.photo === 'yes' || q?.photo === 'no' ? q.photo : null
  const where: any = {}
  if (agentId) where.agentId = agentId
  if (photo === 'yes') where.photo = { isNot: null }
  if (photo === 'no') where.photo = { is: null }
  if (text) {
    const like = { contains: text, mode: 'insensitive' as const }
    const users = await prisma.user.findMany({ where: { role: 'CONTRIBUTOR', OR: [{ fullName: like }, { phone: { contains: text.replace(/\s+/g, '') } }] }, select: { id: true }, take: 2000 })
    where.OR = [{ userId: { in: users.map((u) => u.id) } }, { occupation: like }, { address: like }, { area: like }]
  }
  const [total, withPhoto, rows, agents] = await Promise.all([
    prisma.cashSaver.count({ where }),
    prisma.saverPhoto.count(),
    prisma.cashSaver.findMany({
      where, orderBy: { createdAt: 'desc' }, skip: (page - 1) * PAGE, take: PAGE,
      select: { id: true, userId: true, agentId: true, occupation: true, address: true, area: true, planAmount: true, frequency: true, isActive: true, createdAt: true, photo: { select: { updatedAt: true } } },
    }),
    prisma.user.findMany({ where: { role: 'AGENT' }, select: { id: true, fullName: true }, orderBy: { fullName: 'asc' } }),
  ])
  const us = await prisma.user.findMany({ where: { id: { in: rows.map((r) => r.userId) } }, select: { id: true, fullName: true, phone: true } })
  const U = new Map(us.map((u) => [u.id, u]))
  const A = new Map(agents.map((a) => [a.id, a.fullName]))
  const all = await prisma.cashSaver.count()
  return {
    total, page, pages: Math.max(1, Math.ceil(total / PAGE)),
    counts: { contributors: all, withPhoto, noPhoto: all - withPhoto },
    agents: agents.map((a) => ({ id: a.id, name: a.fullName })),
    contributors: rows.map((r) => ({
      id: r.id, name: U.get(r.userId)?.fullName || 'Saver', phone: shownPhone(U.get(r.userId)?.phone), noPhone: !hasPhone(U.get(r.userId)?.phone),
      occupation: r.occupation, address: r.address, area: r.area, agent: A.get(r.agentId) || null, agentId: r.agentId,
      planAmount: r.planAmount, frequency: r.frequency, isActive: r.isActive, joined: r.createdAt,
      hasPhoto: !!r.photo, photoAt: r.photo?.updatedAt || null,
    })),
  }
}
