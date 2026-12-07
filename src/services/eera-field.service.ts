// Read-only field data for ÈÈRÀ 02 (Field Operations), from Owodeexpress.
// Agents appear as a reference (A-1A2B3C) and first name + initial; savers as C-1A2B3C and first name + initial.
// Never sent: phone numbers, addresses, bank details, selfies, GPS points or slip photos.
// Nothing here writes anything.
import { prisma } from '../config/database'
import { shortName } from './eera.service'
import { NO_PAYMENT_REASONS } from './field.service'

const DAY = 86400_000
const TZ = 'Africa/Lagos'
const lagosDay = (d: Date | number) => new Date(d).toLocaleDateString('en-CA', { timeZone: TZ })
const hhmm = (d?: Date | null) => (d ? new Date(d).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: TZ }) : null)
const minutesOf = (d: Date) => { const [h, m] = hhmm(d)!.split(':').map(Number); return h * 60 + m }
const r2 = (n: number) => Math.round(n * 100) / 100
const r1 = (n: number) => Math.round(n * 10) / 10
export const agentRef = (id: string) => 'A-' + String(id).replace(/-/g, '').slice(0, 6).toUpperCase()
const saverRef = (userId: string) => 'C-' + String(userId).replace(/-/g, '').slice(0, 6).toUpperCase()
// Start of a Lagos day (UTC+1, no daylight saving).
const dayStart = (key: string) => new Date(key + 'T00:00:00+01:00')

export const FIELD_RULES = {
  cash_flag_hours: 48,
  late_start_minutes: 60,
  missed_means: 'a daily saver with no payment and no "no payment" visit recorded that day',
  late_means: "started the day more than 60 minutes after the agent's own usual start time",
}
const REASONS: Record<string, string> = NO_PAYMENT_REASONS

// onlyAgentId: just one agent's own work (for that agent's Ask ÈÈRÀ in Owodeexpress). Built fresh each time.
export async function buildFieldFeed(days = 7, onlyAgentId?: string) {
  days = Math.min(Math.max(Math.trunc(days) || 7, 1), 14)
  const mine = onlyAgentId ? { agentId: onlyAgentId } : {}
  const now = Date.now()
  const keys = Array.from({ length: days + 1 }, (_, i) => lagosDay(now - i * DAY)) // 0 = today … days
  const since = dayStart(keys[days])

  const [agents, savers, shifts, cols, visits, held, handovers, disputes, waiting, lastPaid] = await Promise.all([
    prisma.user.findMany({ where: { role: 'AGENT', ...(onlyAgentId ? { id: onlyAgentId } : {}) }, select: { id: true, fullName: true, isActive: true } }),
    prisma.cashSaver.findMany({ where: mine, select: { id: true, userId: true, agentId: true, frequency: true, isActive: true, createdAt: true, area: true } }),
    prisma.agentShift.findMany({ where: { day: { in: keys }, ...mine }, select: { id: true, agentId: true, day: true, startedAt: true, endedAt: true, trackingOn: true } }),
    prisma.cashCollection.findMany({ where: { createdAt: { gte: since }, status: { not: 'VOIDED' }, method: { not: 'card' }, ...mine }, select: { saverId: true, agentId: true, amount: true, method: true, createdAt: true } }),
    prisma.fieldVisit.findMany({ where: { createdAt: { gte: since }, ...mine }, select: { saverId: true, agentId: true, reason: true, createdAt: true } }),
    prisma.cashCollection.findMany({ where: { method: 'cash', status: { not: 'VOIDED' }, handoverId: null, ...mine }, select: { agentId: true, amount: true, createdAt: true } }),
    prisma.cashHandover.findMany({ where: { createdAt: { gte: since }, ...mine }, orderBy: { createdAt: 'desc' }, select: { reference: true, agentId: true, expectedAmount: true, declaredAmount: true, collectionCount: true, status: true, createdAt: true, collections: { select: { createdAt: true } } } }),
    prisma.cashCollection.groupBy({ by: ['agentId'], where: { status: 'DISPUTED', ...mine }, _count: { _all: true } }),
    prisma.cashWithdrawal.groupBy({ by: ['agentId'], where: { status: { in: ['PENDING', 'APPROVED'] }, ...mine }, _count: { _all: true } }),
    prisma.cashCollection.groupBy({ by: ['saverId'], where: { status: { not: 'VOIDED' }, ...mine }, _max: { createdAt: true } }),
  ])
  const shiftIds = shifts.map((s) => s.id)
  const [pings, saverUsers] = await Promise.all([
    shiftIds.length ? prisma.agentPing.groupBy({ by: ['shiftId'], where: { shiftId: { in: shiftIds } }, _count: { _all: true }, _max: { at: true } }) : Promise.resolve([] as any[]),
    prisma.user.findMany({ where: { id: { in: savers.map((s) => s.userId) } }, select: { id: true, fullName: true } }),
  ])

  const nameOfUser = new Map(saverUsers.map((u) => [u.id, u.fullName]))
  const pingOf = new Map(pings.map((p: any) => [p.shiftId, p]))
  const agentOf = new Map(agents.map((a) => [a.id, a]))
  const ref = (agentId: string) => agentRef(agentId)
  const who = (s: { userId: string }) => ({ customer: saverRef(s.userId), name: shortName(nameOfUser.get(s.userId)) })

  // Usual start time: the median start over the days each agent worked.
  const usual = new Map<string, number>()
  for (const a of agents) {
    const mins = shifts.filter((s) => s.agentId === a.id).map((s) => minutesOf(s.startedAt)).sort((x, y) => x - y)
    if (mins.length >= 3) usual.set(a.id, mins[Math.floor(mins.length / 2)])
  }

  const dayRows: any[] = []
  for (let d = 0; d <= days; d++) {
    const key = keys[d]
    const from = dayStart(key).getTime(), to = from + DAY
    const inDay = (t: Date) => t.getTime() >= from && t.getTime() < to
    for (const a of agents) {
      const sh = shifts.find((s) => s.agentId === a.id && s.day === key)
      const myCols = cols.filter((c) => c.agentId === a.id && inDay(c.createdAt))
      const myVisits = visits.filter((v) => v.agentId === a.id && inDay(v.createdAt))
      const touched = new Set([...myCols.map((c) => c.saverId), ...myVisits.map((v) => v.saverId)])
      // Daily savers due: joined before this day, or joined this day and already paid or visited.
      const dailyDue = savers.filter((s) => s.agentId === a.id && s.isActive && s.frequency === 'daily' && s.createdAt.getTime() < to && (s.createdAt.getTime() < from || touched.has(s.id)))
      const missed = dailyDue.filter((s) => !touched.has(s.id))
      if (!sh && !myCols.length && !myVisits.length && !dailyDue.length) continue
      const reasons: Record<string, number> = {}
      for (const v of myVisits) { const k = REASONS[v.reason] || v.reason; reasons[k] = (reasons[k] || 0) + 1 }
      const p = sh ? pingOf.get(sh.id) : null
      const seen = [...myCols.map((c) => c.createdAt.getTime()), ...myVisits.map((v) => v.createdAt.getTime()), p?._max?.at ? new Date(p._max.at).getTime() : 0, sh?.endedAt?.getTime() || 0].filter(Boolean)
      // Hours: to End my day; today, to now; a past day never ended, to the last thing the app saw.
      const until = !sh ? 0 : sh.endedAt ? sh.endedAt.getTime() : d === 0 ? now : Math.max(sh.startedAt.getTime(), ...seen)
      const u = usual.get(a.id)
      const lateBy = sh && u != null ? minutesOf(sh.startedAt) - u : null
      dayRows.push({
        day: d, date: key, agent: ref(a.id),
        worked: !!sh || myCols.length > 0 || myVisits.length > 0,
        started: hhmm(sh?.startedAt), ended: hhmm(sh?.endedAt),
        ended_day: !!sh?.endedAt, hours: sh ? r1(Math.max(0, (until - sh.startedAt.getTime()) / 3_600_000)) : 0,
        late_start_by_min: lateBy != null && lateBy > FIELD_RULES.late_start_minutes ? lateBy : null,
        trail_points: p?._count?._all || 0,
        payments: myCols.length, collected: r2(myCols.reduce((t, c) => t + c.amount, 0)),
        cash_collected: r2(myCols.filter((c) => c.method === 'cash').reduce((t, c) => t + c.amount, 0)),
        no_payment: myVisits.length, reasons,
        daily_due: dailyDue.length, daily_visited: dailyDue.length - missed.length,
        missed_count: missed.length, missed: missed.slice(0, 15).map(who),
      })
    }
  }

  const agentRows = agents.map((a) => {
    const mine = savers.filter((s) => s.agentId === a.id && s.isActive)
    const cash = held.filter((h) => h.agentId === a.id)
    const oldest = cash.length ? Math.min(...cash.map((c) => c.createdAt.getTime())) : null
    const myHandovers = handovers.filter((h) => h.agentId === a.id && h.collections.length)
    const holdHours = myHandovers.flatMap((h) => h.collections.map((c) => (h.createdAt.getTime() - c.createdAt.getTime()) / 3_600_000))
    const areas = mine.map((s) => s.area).filter(Boolean) as string[]
    const area = areas.sort((x, y) => areas.filter((v) => v === y).length - areas.filter((v) => v === x).length)[0] || null
    const u = usual.get(a.id)
    return {
      agent: ref(a.id), name: shortName(a.fullName), active: a.isActive, area,
      savers: mine.length, daily_savers: mine.filter((s) => s.frequency === 'daily').length,
      cash_in_hand: r2(cash.reduce((t, c) => t + c.amount, 0)),
      cash_held_hours: oldest ? r1((now - oldest) / 3_600_000) : 0,
      open_disputes: disputes.find((x) => x.agentId === a.id)?._count._all || 0,
      withdrawals_waiting: waiting.find((x) => x.agentId === a.id)?._count._all || 0,
      usual_start: u != null ? `${String(Math.floor(u / 60)).padStart(2, '0')}:${String(u % 60).padStart(2, '0')}` : null,
      avg_hours_to_hand_in: holdHours.length ? r1(holdHours.reduce((t, h) => t + h, 0) / holdHours.length) : null,
    }
  })

  const handins = handovers.map((h) => {
    const hrs = h.collections.map((c) => (h.createdAt.getTime() - c.createdAt.getTime()) / 3_600_000)
    return {
      ref: h.reference, agent: ref(h.agentId), day: keys.indexOf(lagosDay(h.createdAt)), date: lagosDay(h.createdAt),
      expected: r2(h.expectedAmount), declared: r2(h.declaredAmount), short: r2(Math.max(0, h.expectedAmount - h.declaredAmount)),
      status: h.status.toLowerCase(), payments: h.collectionCount,
      avg_hours_held: hrs.length ? r1(hrs.reduce((t, x) => t + x, 0) / hrs.length) : null,
    }
  })

  // Savers who haven't paid for a while (daily: 3+ days, weekly: 8+, monthly: 32+), or never paid after a week.
  const last = new Map(lastPaid.map((l) => [l.saverId, l._max.createdAt]))
  const limit: Record<string, number> = { daily: 3, weekly: 8, monthly: 32 }
  const overdue = savers
    .filter((s) => s.isActive && agentOf.has(s.agentId))
    .map((s) => {
      const lp = last.get(s.id)
      const since = lp ? Math.floor((now - new Date(lp).getTime()) / DAY) : null
      const joined = Math.floor((now - s.createdAt.getTime()) / DAY)
      return { s, since, joined }
    })
    .filter(({ s, since, joined }) => (since == null ? joined >= 7 : since >= (limit[s.frequency] ?? 3)))
    .sort((x, y) => (y.since ?? y.joined) - (x.since ?? x.joined))
    .slice(0, 50)
    .map(({ s, since }) => ({ ...who(s), agent: ref(s.agentId), frequency: s.frequency, last_paid_days_ago: since }))

  return {
    connected: true, today: keys[0], period_days: days, rules: FIELD_RULES,
    totals: {
      agents: agents.filter((a) => a.isActive).length, savers: savers.filter((s) => s.isActive).length,
      cash_in_hand: r2(held.reduce((t, c) => t + c.amount, 0)),
      open_disputes: disputes.reduce((t, x) => t + x._count._all, 0),
      withdrawals_waiting: waiting.reduce((t, x) => t + x._count._all, 0),
    },
    agents: agentRows, days: dayRows, handins, overdue_savers: overdue,
  }
}
