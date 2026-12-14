// Cash limit: over ₦50,000 held, or cash held over 48 hours, blocks new live cash payments until hand-in.
process.env.JWT_SECRET = 'x'.repeat(40)
import assert from 'node:assert/strict'
import express from 'express'
import jwt from 'jsonwebtoken'
import bcrypt from 'bcryptjs'
import { prisma } from '../src/config/database'
import fieldRoutes from '../src/routes/field.routes'

const app = express()
app.use(express.json({ limit: '10mb' }))
app.use('/api/field', fieldRoutes)
let base = ''
const tok = (u: any) => jwt.sign({ userId: u.id, role: u.role }, process.env.JWT_SECRET!, { expiresIn: '1h' })
const call = async (method: string, p: string, token: string | null, body?: any) => {
  const r = await fetch(base + p, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) }, body: body ? JSON.stringify(body) : undefined })
  return { status: r.status, body: await r.json() }
}
const mkUser = async (name: string, phone: string, role: any, pin = '') =>
  prisma.user.create({ data: { fullName: name, phone, role, pin: '', transactionPin: pin ? await bcrypt.hash(pin, 4) : '', password: 'x', wallet: { create: { balance: 0 } } } })
const JPEG = 'data:image/jpeg;base64,' + Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(2000, 7)]).toString('base64')

const main = async () => {
  const server = app.listen(0); base = 'http://127.0.0.1:' + (server.address() as any).port
  for (const t of ['CardTransfer', 'SaverFix', 'AgentPing', 'AgentShift', 'CashWithdrawal', 'FieldVisit', 'CashCollection', 'CashHandover', 'CashSaver', 'Wallet', 'User']) await prisma.$executeRawUnsafe(`DELETE FROM "${t}"`)
  const admin = await mkUser('Ada Admin', '08000000010', 'ADMIN')
  const agent = await mkUser('Tunde Agent', '08030000001', 'AGENT', '1234')
  const A = tok(agent), ADM = tok(admin)
  let r = await call('POST', '/api/field/savers', A, { surname: 'Ade', firstName: 'Kola', phone: '08031112222', planAmount: 1000, frequency: 'daily' })
  const kola = r.body.data.id
  assert.equal((await call('POST', '/api/field/shift/start', A, { selfie: JPEG, latitude: 6.69, longitude: 3.18 })).status, 201)

  // under the limit: fine; reaching ₦50,000 is allowed, the next cash payment is blocked
  assert.equal((await call('POST', '/api/field/collections', A, { saverId: kola, amount: 30000, pin: '1234' })).status, 201)
  assert.equal((await call('POST', '/api/field/collections', A, { saverId: kola, amount: 20000, pin: '1234' })).status, 201)
  r = await call('GET', '/api/field/home', A); assert.equal(r.body.data.cashRule.blocked, true); assert.equal(r.body.data.cashRule.limit, 50000)
  r = await call('POST', '/api/field/collections', A, { saverId: kola, amount: 1000, pin: '1234' })
  assert.equal(r.status, 403, JSON.stringify(r.body)); assert.match(r.body.message, /Hand it in/)
  // bank transfers still go through
  assert.equal((await call('POST', '/api/field/collections', A, { saverId: kola, amount: 1000, pin: '1234', method: 'bank_transfer', bankReference: 'TRF1' })).status, 201)
  // a payment saved offline earlier still syncs (the cash was already taken)
  await prisma.agentShift.updateMany({ where: { agentId: agent.id }, data: { startedAt: new Date(Date.now() - 2 * 3600_000) } })
  r = await call('POST', '/api/field/collections', A, { saverId: kola, amount: 500, pin: '1234', queued: true, deviceTime: new Date(Date.now() - 30 * 60000).toISOString(), clientId: 'offline00001' })
  assert.equal(r.status, 201, JSON.stringify(r.body))
  // admin sees the agent as blocked
  r = await call('GET', '/api/field/admin/overview', ADM); assert.equal(r.body.data.agents[0].cashBlocked, true)

  // hand in: cash payments work again
  r = await call('POST', '/api/field/handovers', A, { declaredAmount: 50500, bankName: 'Wema', depositReference: 'DEP1', slip: JPEG, pin: '1234' })
  assert.equal(r.status, 201, JSON.stringify(r.body))
  assert.equal((await call('POST', '/api/field/collections', A, { saverId: kola, amount: 1000, pin: '1234' })).status, 201)
  r = await call('GET', '/api/field/admin/overview', ADM); assert.equal(r.body.data.agents[0].cashBlocked, false)

  // held for more than 48 hours: blocked even under ₦50,000
  await prisma.cashCollection.updateMany({ where: { agentId: agent.id, handoverId: null, method: 'cash' }, data: { createdAt: new Date(Date.now() - 49 * 3600_000) } })
  r = await call('POST', '/api/field/collections', A, { saverId: kola, amount: 1000, pin: '1234' })
  assert.equal(r.status, 403); assert.match(r.body.message, /held cash since/)

  server.close(); await prisma.$disconnect()
  console.log('CASH LIMIT TESTS PASSED')
}
main().catch(async (e) => { console.error(e); await prisma.$disconnect(); process.exit(1) })
