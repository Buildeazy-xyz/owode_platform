// Payout code: a withdrawal can't be approved or paid until an admin enters the code sent to the
// contributor's phone (or, for a contributor with no phone, to the admins).
process.env.JWT_SECRET = 'x'.repeat(40)
import assert from 'node:assert/strict'
import express from 'express'
import jwt from 'jsonwebtoken'
import bcrypt from 'bcryptjs'
import { prisma } from '../src/config/database'
import fieldRoutes from '../src/routes/field.routes'

// Catch the SMS text (Termii isn't configured in tests, so it is printed).
const texts: string[] = []
const log = console.log
console.log = (...a: any[]) => { const m = a.join(' '); if (m.includes('SMS')) texts.push(m); else log(...a) }
const lastCode = () => { const m = /Code (\d{6})/.exec(texts[texts.length - 1] || ''); assert.ok(m, 'no code SMS: ' + texts.slice(-1)); return m![1] }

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
  const admin = await mkUser('Ada Admin', '08000000010', 'ADMIN'), admin2 = await mkUser('Bola Admin', '08000000011', 'ADMIN')
  const agent = await mkUser('Tunde Agent', '08030000001', 'AGENT', '1234')
  const A = tok(agent), ADM = tok(admin), ADM2 = tok(admin2)
  let r = await call('POST', '/api/field/savers', A, { surname: 'Ade', firstName: 'Kola', phone: '08031112222', planAmount: 1000, frequency: 'daily' })
  const kola = r.body.data.id
  assert.equal((await call('POST', '/api/field/shift/start', A, { selfie: JPEG, latitude: 6.69, longitude: 3.18 })).status, 201)
  for (let i = 0; i < 10; i++) assert.equal((await call('POST', '/api/field/collections', A, { saverId: kola, amount: 1000, pin: '1234', method: 'bank_transfer', bankReference: 'T' + i })).status, 201)

  // request: the code goes to the contributor's phone, not to the agent
  texts.length = 0
  r = await call('POST', '/api/field/withdrawals', A, { saverId: kola, amount: 5000, bankName: 'Wema', accountNumber: '0123456789', accountName: 'Kola Ade', pin: '1234' })
  assert.equal(r.status, 201, JSON.stringify(r.body)); assert.equal(r.body.data.code, undefined)
  assert.ok(texts.some((t) => t.includes('Code ') && t.includes('NGN 5,000')), 'code SMS to the saver')
  const code1 = lastCode()
  let o = (await call('GET', '/api/field/admin/overview', ADM)).body.data
  const w = o.withdrawals[0]; assert.equal(w.codeTo, 'saver'); assert.equal(w.confirmedAt, null); assert.equal(w.saverPhone, '08031112222')

  // approve and paid are blocked until the code is entered; decline still works any time
  r = await call('POST', `/api/field/admin/withdrawals/${w.id}/review`, ADM, { action: 'approve' }); assert.equal(r.status, 409); assert.match(r.body.message, /payout code/)
  r = await call('POST', `/api/field/admin/withdrawals/${w.id}/review`, ADM, { action: 'paid' }); assert.equal(r.status, 409)
  // wrong code, then a new code makes the old one useless
  r = await call('POST', `/api/field/admin/withdrawals/${w.id}/confirm`, ADM, { code: '000000' === code1 ? '111111' : '000000' }); assert.equal(r.status, 400); assert.match(r.body.message, /4 tries left/)
  assert.equal((await call('POST', `/api/field/admin/withdrawals/${w.id}/code`, ADM)).status, 200)
  const code2 = lastCode()
  if (code2 !== code1) assert.equal((await call('POST', `/api/field/admin/withdrawals/${w.id}/confirm`, ADM, { code: code1 })).status, 400)
  // the agent can't confirm
  assert.equal((await call('POST', `/api/field/admin/withdrawals/${w.id}/confirm`, A, { code: code2 })).status, 403)
  r = await call('POST', `/api/field/admin/withdrawals/${w.id}/confirm`, ADM, { code: code2 }); assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.data.confirmed, true)
  r = await call('POST', `/api/field/admin/withdrawals/${w.id}/review`, ADM, { action: 'paid' }); assert.equal(r.status, 200, JSON.stringify(r.body))
  r = await call('GET', '/api/field/admin/overview', ADM2); assert.equal(r.body.data.withdrawals.length, 0)

  // too many wrong tries locks the code until a new one is sent
  r = await call('POST', '/api/field/withdrawals', A, { saverId: kola, amount: 2000, bankName: 'Wema', accountNumber: '0123456789', accountName: 'Kola Ade', pin: '1234' }); assert.equal(r.status, 201)
  const w2 = (await call('GET', '/api/field/admin/overview', ADM)).body.data.withdrawals[0]
  const good = lastCode(), bad = good === '123456' ? '654321' : '123456'
  for (let i = 0; i < 5; i++) assert.equal((await call('POST', `/api/field/admin/withdrawals/${w2.id}/confirm`, ADM, { code: bad })).status, 400)
  assert.equal((await call('POST', `/api/field/admin/withdrawals/${w2.id}/confirm`, ADM, { code: good })).status, 429)
  // expired code
  await call('POST', `/api/field/admin/withdrawals/${w2.id}/code`, ADM); const fresh = lastCode()
  await prisma.cashWithdrawal.update({ where: { id: w2.id }, data: { codeExpiresAt: new Date(Date.now() - 1000) } })
  r = await call('POST', `/api/field/admin/withdrawals/${w2.id}/confirm`, ADM, { code: fresh }); assert.equal(r.status, 409); assert.match(r.body.message, /expired/)
  assert.equal((await call('POST', `/api/field/admin/withdrawals/${w2.id}/review`, ADM, { action: 'reject', reason: 'test' })).status, 200)

  // contributor with no phone: the code goes to the admins
  const nophone = await prisma.user.findUnique({ where: { phone: '08031112222' } })
  await prisma.user.update({ where: { id: nophone!.id }, data: { phone: 'nophone:test1' } })
  texts.length = 0
  r = await call('POST', '/api/field/withdrawals', A, { saverId: kola, amount: 2000, bankName: 'Wema', accountNumber: '0123456789', accountName: 'Kola Ade', pin: '1234' }); assert.equal(r.status, 201)
  assert.ok(texts.length >= 2 && texts.every((t) => !t.includes('nophone')), 'code SMS to each admin')
  assert.ok(texts.some((t) => t.includes('08000000010')) || texts.some((t) => /no phone/.test(t)))
  const w3 = (await call('GET', '/api/field/admin/overview', ADM)).body.data.withdrawals[0]; assert.equal(w3.codeTo, 'admins')
  r = await call('POST', `/api/field/admin/withdrawals/${w3.id}/confirm`, ADM, { code: lastCode() }); assert.equal(r.status, 200)

  // switched off on Render: works like before
  process.env.FIELD_PAYOUT_CODE = 'off'
  await call('POST', `/api/field/admin/withdrawals/${w3.id}/review`, ADM, { action: 'reject', reason: 'test' })
  r = await call('POST', '/api/field/withdrawals', A, { saverId: kola, amount: 1000.5, bankName: 'Wema', accountNumber: '0123456789', accountName: 'Kola Ade', pin: '1234' }); assert.equal(r.status, 201)
  const w4 = (await call('GET', '/api/field/admin/overview', ADM)).body.data.withdrawals[0]
  assert.equal((await call('POST', `/api/field/admin/withdrawals/${w4.id}/review`, ADM, { action: 'paid' })).status, 200)

  server.close(); await prisma.$disconnect()
  log('PAYOUT CODE TESTS PASSED')
}
main().catch(async (e) => { console.error(e); await prisma.$disconnect(); process.exit(1) })
