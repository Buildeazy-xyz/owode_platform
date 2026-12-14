process.env.JWT_SECRET = 'x'.repeat(40)
process.env.FIELD_PAYOUT_CODE = 'off' // the payout code has its own test (payout-code.test.ts)
import assert from 'node:assert/strict'
import express from 'express'
import jwt from 'jsonwebtoken'
import bcrypt from 'bcryptjs'
import { prisma } from '../src/config/database'
import fieldRoutes from '../src/routes/field.routes'
import agentRoutes from '../src/routes/agent.routes'

const app = express()
app.use(express.json({ limit: '10mb' }))
app.use('/api/field', fieldRoutes)
app.use('/api/agent', agentRoutes)
let base = ''
const tok = (u: any) => jwt.sign({ userId: u.id, role: u.role }, process.env.JWT_SECRET!, { expiresIn: '1h' })
const call = async (method: string, p: string, token: string | null, body?: any) => {
  const r = await fetch(base + p, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) }, body: body ? JSON.stringify(body) : undefined })
  return { status: r.status, body: await r.json() }
}
const mkUser = async (name: string, phone: string, role: any, extra: any = {}) =>
  prisma.user.create({ data: { fullName: name, phone, role, pin: '', transactionPin: extra.pin ? await bcrypt.hash(extra.pin, 4) : '', password: 'x', wallet: { create: { balance: extra.balance || 0 } } } })
const JPEG = 'data:image/jpeg;base64,' + Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(2000, 7)]).toString('base64')

const main = async () => {
  const server = app.listen(0); base = 'http://127.0.0.1:' + (server.address() as any).port
  for (const t of ['CardTransfer', 'SaverFix', 'AgentPing', 'AgentShift', 'CashWithdrawal', 'FieldVisit', 'CashCollection', 'CashHandover', 'CashSaver', 'Wallet', 'User']) await prisma.$executeRawUnsafe(`DELETE FROM "${t}"`)
  const admin = await mkUser('Ada Admin', '08000000010', 'ADMIN'), admin2 = await mkUser('Bola Admin', '08000000011', 'ADMIN')
  const agent = await mkUser('Tunde Agent', '08030000001', 'AGENT', { pin: '1234' }), agentB = await mkUser('Kemi Agent', '08030000002', 'AGENT', { pin: '5678' })
  const alajo = await mkUser('Mama Bisi', '08050000001', 'CONTRIBUTOR', { balance: 5000 })
  const A = tok(agent), B = tok(agentB), ADM = tok(admin), ADM2 = tok(admin2), CUS = tok(alajo)

  let r = await call('GET', '/api/field/home', A); assert.equal(r.status, 200); assert.equal(r.body.data.saverCount, 0)
  assert.equal((await call('GET', '/api/field/home', CUS)).status, 403)
  assert.equal((await call('GET', '/api/field/home', null)).status, 401)

  // register: new person, the same again, another agent, an existing Alajo customer, staff number
  r = await call('POST', '/api/field/savers', A, { surname: 'Ade', firstName: 'Kola', phone: '+234 803 111 2222', address: 'Sango market', occupation: 'Trader', planAmount: 1000, frequency: 'daily' })
  assert.equal(r.status, 201, JSON.stringify(r.body)); assert.equal(r.body.data.isNew, true); const kola = r.body.data.id
  assert.equal((await call('POST', '/api/field/savers', A, { surname: 'Ade', firstName: 'Kola', phone: '08031112222', planAmount: 1000 })).status, 409)
  r = await call('POST', '/api/field/savers', B, { surname: 'Ade', firstName: 'Kola', phone: '08031112222', planAmount: 1000 }); assert.equal(r.status, 409); assert.match(r.body.message, /another OWODE agent/)
  r = await call('POST', '/api/field/savers', A, { surname: 'Bisi', firstName: 'Mama', phone: '08050000001', planAmount: 500, frequency: 'weekly' })
  assert.equal(r.status, 201); assert.equal(r.body.data.alreadyOnAlajo, true); const bisi = r.body.data.id
  r = await call('POST', '/api/field/savers', A, { surname: 'X', firstName: 'Y', phone: '08030000001', planAmount: 1000 }); assert.equal(r.status, 403); assert.match(r.body.message, /yourself/)
  assert.equal((await call('POST', '/api/field/savers', A, { surname: 'X', firstName: 'Y', phone: '12345', planAmount: 1000 })).status, 400)
  const kolaUser = await prisma.user.findUnique({ where: { phone: '08031112222' }, include: { wallet: true } })
  assert.equal(kolaUser!.password, null); assert.equal(kolaUser!.wallet!.balance, 0); assert.equal(kolaUser!.role, 'CONTRIBUTOR')

  // the working day: no payments before "Start my day"; start needs a selfie and a location
  r = await call('POST', '/api/field/collections', A, { saverId: kola, amount: 1000, pin: '1234' }); assert.equal(r.status, 409); assert.match(r.body.message, /Start your day/)
  assert.equal((await call('POST', '/api/field/shift/start', A, { latitude: 6.69, longitude: 3.18 })).status, 400)
  assert.equal((await call('POST', '/api/field/shift/start', A, { selfie: JPEG })).status, 400)
  r = await call('POST', '/api/field/shift/start', A, { selfie: JPEG, latitude: 6.69, longitude: 3.18, accuracy: 9 }); assert.equal(r.status, 201, JSON.stringify(r.body)); assert.ok(r.body.data.today.startedAt)
  assert.equal((await call('POST', '/api/field/shift/start', A, { selfie: JPEG, latitude: 6.69, longitude: 3.18 })).body.data.already, true)
  assert.equal((await call('POST', '/api/field/shift/start', B, { selfie: JPEG, latitude: 6.7, longitude: 3.2 })).status, 201)
  r = await call('GET', '/api/field/home', A); assert.ok(r.body.data.shift.startedAt); assert.equal(r.body.data.shift.hasSelfie, true)
  const t0 = Date.now()
  r = await call('POST', '/api/field/shift/pings', A, { tracking: true, points: [
    { latitude: 6.690, longitude: 3.180, accuracy: 10, at: new Date(t0).toISOString() },
    { latitude: 6.695, longitude: 3.185, accuracy: 12, at: new Date(t0 + 60000).toISOString() },
    { latitude: 6.700, longitude: 3.190, accuracy: 15, at: new Date(t0 - 86400000).toISOString() }, // before the day started: dropped
    { latitude: 999, longitude: 3.19, at: new Date(t0).toISOString() }, // nonsense: dropped
  ] }); assert.equal(r.body.data.saved, 2)

  // record: wrong PIN, right PIN, retry with the same clientId, another agent's saver
  assert.equal((await call('POST', '/api/field/collections', A, { saverId: kola, amount: 1000, pin: '0000' })).status, 403)
  r = await call('POST', '/api/field/collections', A, { saverId: kola, amount: 1000, pin: '1234', clientId: 'abc12345xyz', latitude: 6.69, longitude: 3.18, accuracy: 12 })
  assert.equal(r.status, 201, JSON.stringify(r.body)); assert.match(r.body.data.reference, /^CC-[A-Z0-9]{6}$/); assert.equal(r.body.data.balance, 1000)
  r = await call('POST', '/api/field/collections', A, { saverId: kola, amount: 1000, pin: '1234', clientId: 'abc12345xyz' }); assert.equal(r.body.data.repeated, true)
  assert.equal(await prisma.cashCollection.count(), 1)
  assert.equal((await call('POST', '/api/field/collections', B, { saverId: kola, amount: 1000, pin: '5678' })).status, 404)
  assert.equal((await call('POST', '/api/field/collections', A, { saverId: kola, amount: 600000, pin: '1234' })).status, 400)
  assert.equal((await call('POST', '/api/field/collections', A, { saverId: kola, amount: -5, pin: '1234' })).status, 400)
  assert.equal((await call('POST', '/api/field/collections', A, { saverId: kola, amount: 100, method: 'bank_transfer', pin: '1234' })).status, 400)
  r = await call('POST', '/api/field/collections', A, { saverId: bisi, amount: 500, pin: '1234' }); assert.equal(r.status, 201)
  // the Alajo wallet never moves
  assert.equal((await prisma.wallet.findUnique({ where: { userId: alajo.id } }))!.balance, 5000)

  // visited, no payment
  assert.equal((await call('POST', '/api/field/visits', A, { saverId: kola, reason: 'bad' })).status, 400)
  assert.equal((await call('POST', '/api/field/visits', A, { saverId: kola, reason: 'other' })).status, 400)
  r = await call('POST', '/api/field/visits', A, { saverId: kola, reason: 'no_money', latitude: 6.7, longitude: 3.2 }); assert.equal(r.status, 201)

  // home
  r = await call('GET', '/api/field/home', A); const h = r.body.data
  assert.equal(h.today.count, 2); assert.equal(h.today.total, 1500); assert.equal(h.cashInHand, 1500); assert.equal(h.saverCount, 2); assert.equal(h.today.noPayment, 1)
  assert.equal(h.savers.length, 2); assert.equal(h.agent.hasPin, true)

  // a full cycle: 31 payments of the plan → one plan amount of commission at withdrawal
  for (let i = 0; i < 30; i++) await call('POST', '/api/field/collections', A, { saverId: kola, amount: 1000, pin: '1234' })
  r = await call('GET', '/api/field/savers/' + kola, A); const d = r.body.data
  assert.equal(d.balance, 31000); assert.equal(d.cyclesCompleted, 1); assert.equal(d.commissionDue, 1000); assert.equal(d.withdrawable, 30000); assert.equal(d.stampsThisCycle, 0); assert.equal(d.todayCount, 31)
  assert.equal((await call('GET', '/api/field/savers/' + kola, B)).status, 404)
  const wd = { saverId: kola, bankName: 'Wema', accountNumber: '0123456789', accountName: 'Kola Ade', pin: '1234' }
  assert.equal((await call('POST', '/api/field/withdrawals', A, { ...wd, amount: 40000 })).status, 400)
  assert.equal((await call('POST', '/api/field/withdrawals', A, { ...wd, amount: 1000 })).status, 400)
  assert.equal((await call('POST', '/api/field/withdrawals', A, { ...wd, accountNumber: '123', amount: 5000 })).status, 400)
  // two at once: only one may win
  const [w1, w2] = await Promise.all([call('POST', '/api/field/withdrawals', A, { ...wd, amount: 5000 }), call('POST', '/api/field/withdrawals', A, { ...wd, amount: 5000 })])
  assert.deepEqual([w1.status, w2.status].sort(), [201, 409])
  const W = (w1.status === 201 ? w1 : w2).body.data
  assert.equal(W.commission, 1000); assert.equal(W.payout, 4000)
  r = await call('GET', '/api/field/savers/' + kola, A); assert.equal(r.body.data.balance, 26000); assert.equal(r.body.data.commissionDue, 0); assert.equal(r.body.data.bank.accountNumber, '0123456789')

  // hand in cash
  r = await call('GET', '/api/field/cash', A); assert.equal(r.body.data.cashInHand, 31500); assert.equal(r.body.data.count, 32)
  assert.equal((await call('POST', '/api/field/handovers', A, { declaredAmount: 31500, pin: '1234' })).status, 400)
  assert.equal((await call('POST', '/api/field/handovers', A, { declaredAmount: 31500, pin: '1234', slip: 'data:image/jpeg;base64,' + Buffer.alloc(3000, 1).toString('base64') })).status, 400)
  r = await call('POST', '/api/field/handovers', A, { declaredAmount: 31000, bankName: 'Wema', pin: '1234', slip: JPEG })
  assert.equal(r.status, 201, JSON.stringify(r.body)); assert.equal(r.body.data.short, 500); assert.equal(r.body.data.count, 32)
  assert.equal((await call('GET', '/api/field/cash', A)).body.data.cashInHand, 0)
  assert.equal((await call('POST', '/api/field/handovers', A, { declaredAmount: 100, pin: '1234', slip: JPEG })).status, 400)

  // admin
  assert.equal((await call('GET', '/api/field/admin/overview', A)).status, 403)
  r = await call('GET', '/api/field/admin/overview', ADM); const o = r.body.data
  assert.equal(o.totals.handInsWaiting, 1); assert.equal(o.totals.withdrawalsWaiting, 1); assert.equal(o.handovers[0].short, 500); assert.equal(o.agents[0].name, 'Tunde Agent')
  const hid = o.handovers[0].id
  r = await call('GET', `/api/field/admin/handovers/${hid}/slip`, ADM); assert.equal(r.body.data.mime, 'image/jpeg')
  assert.equal((await call('POST', `/api/field/admin/handovers/${hid}/review`, ADM, { action: 'reject' })).status, 400)
  r = await call('POST', `/api/field/admin/handovers/${hid}/review`, ADM, { action: 'reject', note: 'Slip is blurry' }); assert.equal(r.body.data.status, 'REJECTED')
  assert.equal((await call('GET', '/api/field/cash', A)).body.data.cashInHand, 31500) // back in hand
  assert.equal((await call('POST', `/api/field/admin/handovers/${hid}/review`, ADM, { action: 'confirm' })).status, 409)
  r = await call('POST', '/api/field/handovers', A, { declaredAmount: 31500, pin: '1234', slip: JPEG })
  const hid2 = (await call('GET', '/api/field/admin/overview', ADM)).body.data.handovers[0].id
  r = await call('POST', `/api/field/admin/handovers/${hid2}/review`, ADM, { action: 'confirm' }); assert.equal(r.body.data.status, 'CONFIRMED')

  const wid = o.withdrawals[0].id
  r = await call('POST', `/api/field/admin/withdrawals/${wid}/review`, ADM, { action: 'paid' }); assert.equal(r.body.data.status, 'PAID')
  assert.equal((await call('POST', `/api/field/admin/withdrawals/${wid}/review`, ADM, { action: 'paid' })).status, 409)

  // two-admin rule when switched on
  process.env.FIELD_PAYOUT_TWO_ADMINS = 'true'
  r = await call('POST', '/api/field/withdrawals', A, { ...wd, amount: 2000 }); assert.equal(r.status, 201)
  const wid2 = (await call('GET', '/api/field/admin/overview', ADM)).body.data.withdrawals[0].id
  r = await call('POST', `/api/field/admin/withdrawals/${wid2}/review`, ADM, { action: 'paid' }); assert.equal(r.body.data.awaitingSecond, true)
  assert.equal((await call('POST', `/api/field/admin/withdrawals/${wid2}/review`, ADM, { action: 'paid' })).status, 403)
  r = await call('POST', `/api/field/admin/withdrawals/${wid2}/review`, ADM2, { action: 'paid' }); assert.equal(r.body.data.status, 'PAID')
  delete process.env.FIELD_PAYOUT_TWO_ADMINS

  // the saver, from OWODE Alajo
  r = await call('GET', '/api/field/my-cash', CUS); assert.equal(r.body.data.hasCashAjo, true); assert.equal(r.body.data.balance, 500); assert.equal(r.body.data.agentName, 'Tunde')
  const cid = r.body.data.collections[0].id
  r = await call('POST', `/api/field/my-cash/${cid}/dispute`, CUS, { reason: 'I did not pay this' }); assert.equal(r.body.data.status, 'DISPUTED')
  assert.equal((await call('POST', `/api/field/my-cash/${cid}/dispute`, CUS, {})).status, 400)
  assert.equal((await call('GET', '/api/field/my-cash', CUS)).body.data.balance, 0)
  const kolaTok = tok(kolaUser); assert.equal((await call('POST', `/api/field/my-cash/${cid}/dispute`, kolaTok, {})).status, 404)
  assert.equal((await call('GET', '/api/field/admin/overview', ADM)).body.data.totals.disputes, 1)
  r = await call('POST', `/api/field/admin/collections/${cid}/resolve`, ADM, { action: 'keep', note: 'Agent showed the receipt' }); assert.equal(r.body.data.status, 'RECORDED')
  assert.equal((await call('GET', '/api/field/my-cash', CUS)).body.data.balance, 500)
  assert.equal((await call('GET', '/api/field/my-cash', A)).body.data.hasCashAjo, false)

  // admin: add an agent, move a saver, agent detail
  r = await call('POST', '/api/field/admin/agents', ADM, { fullName: 'Segun Agent', phone: '0807 000 0009' }); assert.equal(r.status, 201)
  const seg = await prisma.user.findUnique({ where: { phone: '08070000009' } }); assert.equal(seg!.role, 'AGENT'); assert.equal(seg!.password, null)
  assert.equal((await call('POST', '/api/field/admin/agents', ADM, { fullName: 'Mama', phone: '08050000001' })).status, 409) // saver with money/saver row
  r = await call('POST', `/api/field/admin/savers/${bisi}/move`, ADM, { agentId: agentB.id }); assert.equal(r.status, 200)
  assert.equal((await call('GET', '/api/field/savers/' + bisi, B)).status, 200)
  assert.equal((await call('GET', '/api/field/savers/' + bisi, A)).status, 404)
  r = await call('GET', '/api/field/admin/agents/' + agent.id, ADM); assert.equal(r.body.data.savers.length, 1); assert.ok(r.body.data.collections.length > 10)
  assert.ok(r.body.data.collections.some((c: any) => c.saver === 'Mama Bisi'), 'moved saver keeps their name on old payments')
  assert.ok(r.body.data.collections.every((c: any) => c.saver))

  // end the day, resume it, and the admin views + report
  r = await call('POST', '/api/field/shift/end', A, { latitude: 6.71, longitude: 3.2 }); assert.ok(r.body.data.today.endedAt)
  r = await call('POST', '/api/field/collections', A, { saverId: kola, amount: 1000, pin: '1234' }); assert.equal(r.status, 409); assert.match(r.body.message, /Resume/)
  r = await call('POST', '/api/field/shift/start', A, { latitude: 6.71, longitude: 3.2 }); assert.equal(r.body.data.resumed, true); assert.equal(r.body.data.today.endedAt, null)
  await call('POST', '/api/field/shift/end', A, { latitude: 6.71, longitude: 3.2 })
  assert.equal((await call('GET', '/api/field/admin/day', A)).status, 403)
  r = await call('GET', '/api/field/admin/day', ADM); const day = r.body.data
  const rowA = day.agents.find((x: any) => x.agentId === agent.id)
  assert.equal(day.totals.started, 2); assert.ok(rowA.endedAt); assert.ok(rowA.payments > 30); assert.equal(rowA.trailPoints, 2)
  const segRow = day.agents.find((x: any) => x.name === 'Segun Agent'); assert.equal(segRow.started, false)
  r = await call('GET', `/api/field/admin/agents/${agent.id}/day`, ADM); assert.equal(r.body.data.trail.length, 2); assert.ok(r.body.data.stops.length > 30); assert.ok(r.body.data.distanceKm > 0)
  r = await call('GET', `/api/field/admin/shifts/${rowA.shiftId}/selfie`, ADM); assert.equal(r.body.data.mime, 'image/jpeg')
  const { buildFieldReport } = await import('../src/services/field-report.service')
  const morning = await buildFieldReport('morning'); assert.match(morning.subject, /2 of 3 agents started/); assert.match(morning.html, /Not started/)
  const evening = await buildFieldReport('evening'); assert.match(evening.html, /Tunde Agent/); assert.match(evening.html, /Did not start/)

  // map settings: admins only, key from the environment
  assert.equal((await call('GET', '/api/field/admin/map-config', A)).status, 403)
  delete process.env.ARCGIS_API_KEY; delete process.env.GOOGLE_MAPS_API_KEY
  r = await call('GET', '/api/field/admin/map-config', ADM); assert.equal(r.body.data.arcgisKey, null); assert.equal(r.body.data.googleMapsKey, null)
  process.env.ARCGIS_API_KEY = ' AAPKtest123 '; process.env.GOOGLE_MAPS_API_KEY = ' AIzaTest456 '
  r = await call('GET', '/api/field/admin/map-config', ADM); assert.equal(r.body.data.arcgisKey, 'AAPKtest123'); assert.equal(r.body.data.googleMapsKey, 'AIzaTest456')

  // retired route
  assert.equal((await call('POST', '/api/agent/collect', A, { memberId: alajo.id, amount: 100, description: 'x' })).status, 410)
  assert.equal((await prisma.wallet.findUnique({ where: { userId: alajo.id } }))!.balance, 5000)

  server.close(); await prisma.$disconnect()
  console.log('ALL FIELD TESTS PASSED')
}
main().catch(async (e) => { console.error('FAILED:', e); process.exit(1) })
