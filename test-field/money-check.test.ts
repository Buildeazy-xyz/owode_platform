// Money check: owed to contributors - cash with agents = what the bank should hold at least.
process.env.JWT_SECRET = 'x'.repeat(40)
process.env.FIELD_PAYOUT_CODE = 'off'
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import express from 'express'
import jwt from 'jsonwebtoken'
import bcrypt from 'bcryptjs'
import { prisma } from '../src/config/database'
import fieldRoutes from '../src/routes/field.routes'
import { bankAmount } from '../src/services/money-check.service'

const app = express()
app.use(express.json({ limit: '10mb' }))
app.use('/api/field', fieldRoutes)
let base = ''
const tok = (u: any) => jwt.sign({ userId: u.id, role: u.role }, process.env.JWT_SECRET!, { expiresIn: '1h' })
const call = async (method: string, p: string, token: string | null, body?: any) => {
  const r = await fetch(base + p, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) }, body: body ? JSON.stringify(body) : undefined })
  return { status: r.status, body: await r.json() }
}
const PIN = bcrypt.hashSync('1234', 4)
const mkUser = (name: string, phone: string, role: any) => prisma.user.create({ data: { fullName: name, phone, role, pin: '', transactionPin: PIN, password: 'x', wallet: { create: { balance: 0 } } } })
const mkSaver = async (name: string, phone: string, agentId: string, planAmount: number) => prisma.cashSaver.create({ data: { userId: (await mkUser(name, phone, 'CONTRIBUTOR')).id, agentId, planAmount } })
const JPEG = 'data:image/jpeg;base64,' + Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(2000, 7)]).toString('base64')
const wipe = async () => { for (const t of ['MoneyCheck', 'CardTransfer', 'SaverFix', 'AgentPing', 'AgentShift', 'CashWithdrawal', 'FieldVisit', 'CashCollection', 'CashHandover', 'SaverPhoto', 'CashSaver', 'Wallet', 'User']) await prisma.$executeRawUnsafe(`DELETE FROM "${t}"`) }
let n = 0
const pay = (saver: any, amount: number, count = 1, extra: any = {}) =>
  prisma.cashCollection.createMany({ data: Array.from({ length: count }, () => ({ reference: 'T' + ++n, saverId: saver.id, agentId: saver.agentId, amount, ...extra })) })
const handIn = (agentId: string, expectedAmount: number, declaredAmount: number, status: string) =>
  prisma.cashHandover.create({ data: { reference: 'H' + ++n, agentId, expectedAmount, declaredAmount, collectionCount: 1, status } })
const wd = (saver: any, amount: number, commission: number, cyclesCharged: number, status: string) =>
  prisma.cashWithdrawal.create({ data: { reference: 'W' + ++n, saverId: saver.id, agentId: saver.agentId, amount, commission, payout: amount - commission, cyclesCharged, bankName: 'Wema', accountNumber: '0123456789', accountName: 'X', status } })

const byHand = async () => {
  await wipe()
  const admin = await mkUser('Ada Admin', '08000000010', 'ADMIN')
  const mary = await mkUser('AGENT MARY', '08030000001', 'AGENT'), rash = await mkUser('AGENT RASHIDAT', '08030000002', 'AGENT')
  const ADM = tok(admin)
  const s1 = await mkSaver('One', '08031110001', mary.id, 1000)
  const s2 = await mkSaver('Two', 'nophone:two', mary.id, 500)
  const s3 = await mkSaver('Three', '08031110003', rash.id, 1000)
  const s4 = await mkSaver('Four', '08031110004', rash.id, 2000)
  const s5 = await mkSaver('Five', '08031110005', rash.id, 1000)
  // Mary: 31 x N1,000 cash from One. 20 handed in N2,000 short (confirmed), 5 handed in and waiting, 6 still with her.
  const short = await handIn(mary.id, 20000, 18000, 'CONFIRMED'), wait = await handIn(mary.id, 5000, 5000, 'SUBMITTED')
  await pay(s1, 1000, 20, { handoverId: short.id }); await pay(s1, 1000, 5, { handoverId: wait.id }); await pay(s1, 1000, 6)
  // Two: 10 transfers of N500, one disputed cash payment, one voided one.
  await pay(s2, 500, 10, { method: 'bank_transfer' }); await pay(s2, 500, 1, { status: 'DISPUTED' }); await pay(s2, 500, 1, { status: 'VOIDED' })
  // Three: a paper card of 62 payments, then N20,000 withdrawn and paid (N2,000 commission for 2 cycles).
  await prisma.cardTransfer.create({ data: { reference: 'C1', saverId: s3.id, agentId: rash.id, payments: 62, perPayment: 1000, total: 62000, firstDate: '2026-09-01', lastDate: '2026-11-30', status: 'APPROVED' } })
  await pay(s3, 1000, 62, { method: 'card', createdAt: new Date(Date.now() - 60 * 86400000) }); await wd(s3, 20000, 2000, 2, 'PAID')
  // Four: 5 x N2,000 cash and a withdrawal still waiting (so still owed). Five: paid out N1,000 more than saved.
  await pay(s4, 2000, 5); await wd(s4, 4000, 0, 0, 'PENDING'); await wd(s4, 1000, 0, 0, 'REJECTED')
  await pay(s5, 1000, 2); await wd(s5, 3000, 0, 0, 'PAID')
  // Rashidat once paid in N500 too much: never shown as short. A rejected hand-in counts for nothing.
  await handIn(rash.id, 3000, 3500, 'CONFIRMED'); await handIn(rash.id, 9000, 1000, 'REJECTED')
  await prisma.cardTransfer.create({ data: { reference: 'C2', saverId: s1.id, agentId: mary.id, payments: 9, perPayment: 1000, total: 9000, firstDate: '2026-11-01', lastDate: '2026-11-09', status: 'SUBMITTED' } })

  assert.equal((await call('GET', '/api/field/admin/money', null)).status, 401)
  assert.equal((await call('GET', '/api/field/admin/money', tok(mary))).status, 403)
  assert.equal((await call('POST', '/api/field/admin/money', tok(mary), { bankBalance: 5 })).status, 403)
  let r = await call('GET', '/api/field/admin/money', ADM)
  assert.equal(r.status, 200, JSON.stringify(r.body))
  const f = r.body.data.now
  // One 31,000 - 1,000 commission; Two 5,000 + 500 disputed; Three 62,000 - 20,000; Four 10,000; Five 0
  assert.equal(f.owed, 30000 + 5500 + 42000 + 10000)
  assert.equal(f.withAgents, 6500 + 12000)
  assert.equal(f.shouldBeInBank, 69000)
  assert.equal(f.shortHandIns, 2000)
  assert.deepEqual([f.overpaid, f.overpaidPeople, f.disputed], [1000, 1, 500])
  assert.deepEqual(f.handIns, { count: 1, expected: 5000, declared: 5000 })
  assert.deepEqual(f.withdrawals, { count: 1, payout: 4000 })
  assert.deepEqual(f.cards, { none: 3, waiting: 1, waitingTotal: 9000 })
  assert.deepEqual(f.commission, { taken: 2000, waiting: 1000 })
  assert.deepEqual([f.contributors, f.noPhone], [5, 1])
  const M = f.agents.find((a: any) => a.name === 'AGENT MARY'), Ra = f.agents.find((a: any) => a.name === 'AGENT RASHIDAT')
  assert.deepEqual([M.contributors, M.owed, M.cash, M.short, M.collected, M.share, M.noCard, M.noPhone], [2, 35500, 6500, 2000, 36500, 1177.42, 1, 1])
  assert.deepEqual([Ra.contributors, Ra.owed, Ra.cash, Ra.short, Ra.collected, Ra.share, Ra.noCard, Ra.noPhone], [3, 52000, 12000, 0, 12000, 387.1, 2, 0]) // paper cards are not this month's collecting

  // saving a check
  for (const bad of ['', 'abc', '-5', '1e9', '12.345', null, '999999999999']) assert.equal((await call('POST', '/api/field/admin/money', ADM, { bankBalance: bad })).status, 400, String(bad))
  r = await call('POST', '/api/field/admin/money', ADM, { bankBalance: '₦60,000.00', note: '  Wema   Sango-Ota ' })
  assert.equal(r.status, 201, JSON.stringify(r.body))
  let c = r.body.data.checks[0]
  assert.deepEqual([c.bankBalance, c.shouldBeInBank, c.gap, c.shortHandIns, c.overpaid, c.handInsWaiting, c.noCard, c.note, c.createdByName], [60000, 69000, -9000, 2000, 1000, 5000, 3, 'Wema Sango-Ota', 'Ada Admin'])
  assert.equal((await call('POST', '/api/field/admin/money', ADM, { bankBalance: 69000 })).body.data.checks[0].gap, 0)
  assert.equal((await call('POST', '/api/field/admin/money', ADM, { bankBalance: 0 })).body.data.checks[0].gap, -69000)
  // a saved check keeps its own figures
  await pay(s4, 2000, 1, { method: 'bank_transfer' })
  r = await call('GET', '/api/field/admin/money', ADM)
  assert.equal(r.body.data.now.shouldBeInBank, 71000); assert.equal(r.body.data.checks.length, 3); assert.equal(r.body.data.checks[2].shouldBeInBank, 69000)

  // the code goes live before the SQL is run: the page still works, saving says what to do
  await prisma.$executeRawUnsafe('DROP TABLE "MoneyCheck"')
  r = await call('GET', '/api/field/admin/money', ADM); assert.equal(r.status, 200); assert.equal(r.body.data.ready, false); assert.equal(r.body.data.now.shouldBeInBank, 71000)
  r = await call('POST', '/api/field/admin/money', ADM, { bankBalance: 1 }); assert.equal(r.status, 503); assert.match(r.body.message, /Supabase/)
  for (const q of fs.readFileSync('prisma/sql/20261223_money_check.sql', 'utf8').replace(/^--.*$/gm, '').split(';').map((x) => x.trim()).filter(Boolean)) await prisma.$executeRawUnsafe(q)
  assert.equal((await call('POST', '/api/field/admin/money', ADM, { bankBalance: 1 })).status, 201)
}

// Random weeks of real use through the app's own API, with a pretend bank account kept on the side. With honest
// agents the bank must hold exactly what is needed plus OWODE's commission; every naira an agent keeps back must
// show up as missing, no more and no less.
const simulate = async (seed: number) => {
  await wipe()
  let x = seed >>> 0
  const rnd = (k: number) => { x = (x + 0x6d2b79f5) >>> 0; let t = Math.imul(x ^ (x >>> 15), 1 | x); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) % k } // mulberry32
  const admin = await mkUser('Ada Admin', '08000000010', 'ADMIN'), ADM = tok(admin)
  const agents = [await mkUser('Agent A', '08030000001', 'AGENT'), await mkUser('Agent B', '08030000002', 'AGENT')]
  const plans = [300, 500, 1000, 2000]
  const savers: any[] = []
  for (let i = 0; i < 8; i++) savers.push(await mkSaver('S' + i, '0803111000' + i, agents[i % 2].id, plans[rnd(4)]))
  for (const a of agents) assert.equal((await call('POST', '/api/field/shift/start', tok(a), { selfie: JPEG, latitude: 6.69, longitude: 3.18 })).status, 201)
  let bank = 0, kept = 0
  const count = { pay: 0, handIn: 0, withdrawal: 0, card: 0, rejected: 0, disputed: 0, blocked: 0 }
  for (let step = 0; step < 120; step++) {
    const s = savers[rnd(savers.length)], a = agents.find((q) => q.id === s.agentId)!, A = tok(a), k = rnd(100)
    if (k < 62) {
      const transfer = rnd(4) === 0, amount = s.planAmount * (1 + rnd(12))
      const r = await call('POST', '/api/field/collections', A, { saverId: s.id, amount, pin: '1234', ...(transfer ? { method: 'bank_transfer', bankReference: 'B' + step } : {}) })
      if (r.status === 403 && /Hand it in/.test(r.body.message)) { count.blocked++; continue } // the cash limit doing its job
      assert.equal(r.status, 201, JSON.stringify(r.body)); if (transfer) bank += amount; count.pay++
      if (rnd(12) === 0) { const row = await prisma.cashCollection.findFirst({ where: { reference: r.body.data.reference } }); const d = await call('POST', `/api/field/my-cash/${row!.id}/dispute`, tok(await prisma.user.findUnique({ where: { id: s.userId } })), { reason: 'wrong' }); assert.equal(d.status, 200, JSON.stringify(d.body)); count.disputed++ }
    } else if (k < 80) {
      const cash = (await call('GET', '/api/field/cash', A)).body.data
      const inHand = Number(cash.cashInHand ?? cash.total ?? cash.amount ?? 0)
      if (!inHand) continue
      const keep = rnd(3) === 0 ? Math.min(inHand - 1, 100 * (1 + rnd(20))) : 0
      const r = await call('POST', '/api/field/handovers', A, { declaredAmount: inHand - keep, bankName: 'Wema', slip: JPEG, pin: '1234' })
      assert.equal(r.status, 201, JSON.stringify(r.body))
      const h = await prisma.cashHandover.findFirst({ where: { reference: r.body.data.reference } })
      const reject = rnd(6) === 0
      assert.equal((await call('POST', `/api/field/admin/handovers/${h!.id}/review`, ADM, reject ? { action: 'reject', note: 'no slip' } : { action: 'confirm' })).status, 200)
      if (reject) count.rejected++; else { bank += inHand - keep; kept += keep; count.handIn++ }
    } else if (k < 93) {
      const d = (await call('GET', '/api/field/savers/' + s.id, A)).body.data
      const most = Number(d.saver?.balance ?? d.balance ?? 0), due = Number(d.saver?.commissionDue ?? d.commissionDue ?? 0)
      const amount = Math.max(0, Math.floor(most * (0.3 + rnd(70) / 100)))
      if (amount <= due || amount < 100) continue
      const r = await call('POST', '/api/field/withdrawals', A, { saverId: s.id, amount, bankName: 'Wema', accountNumber: '0123456789', accountName: 'S', pin: '1234' })
      if (r.status !== 201) { assert.ok([400, 409].includes(r.status), JSON.stringify(r.body)); continue }
      const w = await prisma.cashWithdrawal.findFirst({ where: { reference: r.body.data.reference } })
      if (rnd(4) === 0) { assert.equal((await call('POST', `/api/field/admin/withdrawals/${w!.id}/review`, ADM, { action: 'reject', reason: 'x' })).status, 200); continue }
      if (rnd(5) === 0) continue // left waiting: still owed
      assert.equal((await call('POST', `/api/field/admin/withdrawals/${w!.id}/review`, ADM, { action: 'paid' })).status, 200)
      bank -= w!.payout; count.withdrawal++
    } else if (!(await prisma.cardTransfer.count({ where: { saverId: s.id } }))) {
      const r = await call('POST', `/api/field/savers/${s.id}/card`, A, { months: rnd(3), days: 1 + rnd(28), perPayment: s.planAmount, pin: '1234', lastDate: new Date(Date.now() - 40 * 86400000).toISOString().slice(0, 10) })
      assert.equal(r.status, 201, JSON.stringify(r.body))
      const card = await prisma.cardTransfer.findFirst({ where: { saverId: s.id } })
      assert.equal((await call('POST', `/api/field/admin/cards/${card!.id}/review`, ADM, { action: 'approve' })).status, 200)
      bank += card!.total; count.card++ // the old savings were in the account before the app
    }
  }
  const { now } = (await call('GET', '/api/field/admin/money', ADM)).body.data
  const commission = now.commission.taken + now.commission.waiting
  const r = await call('POST', '/api/field/admin/money', ADM, { bankBalance: bank })
  assert.equal(r.status, 201, JSON.stringify(r.body) + ' bank ' + bank)
  assert.equal(now.overpaid, 0)
  assert.ok(Math.abs(r.body.data.checks[0].gap - (commission - kept)) < 0.01, `seed ${seed}: gap ${r.body.data.checks[0].gap}, commission ${commission}, kept ${kept}`)
  assert.ok(Math.abs(now.shortHandIns - kept) < 0.01, `seed ${seed}: short ${now.shortHandIns}, kept ${kept}`)
  return { ...count, kept, commission, owed: now.owed }
}

const main = async () => {
  const server = app.listen(0); base = 'http://127.0.0.1:' + (server.address() as any).port
  const log = console.log; console.log = (...a: any[]) => { if (!String(a[0]).includes('SMS')) log(...a) }
  assert.equal(bankAmount('₦1,250,000.50'), 1250000.5); assert.equal(bankAmount(0), 0); assert.equal(bankAmount(' 5 000 '), 5000)
  await byHand(); log('worked-out example: ok')
  for (const seed of [1, 7, 42, 99, 2026, 31337]) log('simulation', seed, JSON.stringify(await simulate(seed)))
  server.close(); await prisma.$disconnect()
  log('MONEY CHECK TESTS PASSED')
}
main().catch(async (e) => { console.error(e); await prisma.$disconnect(); process.exit(1) })
