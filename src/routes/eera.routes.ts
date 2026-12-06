// ÈÈRÀ 06 reads OWODE's business report here. Read-only, aggregates only.
// Auth: header X-EERA-Reports-Key must equal EERA_REPORTS_KEY (set the same value in ÈÈRÀ).
// If EERA_REPORTS_KEY isn't set (or is short), the route is switched off.
import { Router, Request, Response } from 'express'
import crypto from 'crypto'
import rateLimit, { ipKeyGenerator } from 'express-rate-limit'
import { buildReport } from '../services/eera.service'
import { buildWorkroom } from '../services/eera-workroom.service'
import { protect } from '../middleware/auth.middleware'
import { prisma } from '../config/database'
import { signatureOk, sendSecret, checkInput, deliver, DeliverError } from '../services/eera-deliver.service'
import { buildFieldFeed } from '../services/eera-field.service'
import { requireAgent } from '../services/field.service'

const router = Router()
const limiter = rateLimit({ windowMs: 60_000, limit: 30, keyGenerator: (req: any) => ipKeyGenerator(req.ip || ''), standardHeaders: true, legacyHeaders: false })

const keyOk = (given: string) => {
  const want = process.env.EERA_REPORTS_KEY || ''
  if (want.length < 32 || !given) return false
  const a = crypto.createHash('sha256').update(given).digest(), b = crypto.createHash('sha256').update(want).digest()
  return crypto.timingSafeEqual(a, b)
}

router.get('/report', limiter, async (req: Request, res: Response) => {
  if ((process.env.EERA_REPORTS_KEY || '').length < 32) { res.status(404).json({ success: false, message: 'Not found' }); return }
  if (!keyOk(String(req.header('x-eera-reports-key') || ''))) { res.status(401).json({ success: false, message: 'Invalid reports key' }); return }
  try {
    res.setHeader('Cache-Control', 'no-store')
    res.json({ success: true, data: await buildReport(Number(req.query.days) || 35) })
  } catch (e: any) {
    console.log('eera report error:', e?.message)
    res.status(500).json({ success: false, message: 'Could not build the report' })
  }
})

// ÈÈRÀ 03 / 04 / 05 read OWODE's real records here (same key, same rules: read-only, no phone/BVN/account numbers).
router.get('/workroom', limiter, async (req: Request, res: Response) => {
  if ((process.env.EERA_REPORTS_KEY || '').length < 32) { res.status(404).json({ success: false, message: 'Not found' }); return }
  if (!keyOk(String(req.header('x-eera-reports-key') || ''))) { res.status(401).json({ success: false, message: 'Invalid reports key' }); return }
  try {
    res.setHeader('Cache-Control', 'no-store')
    res.json({ success: true, data: await buildWorkroom(Number(req.query.days) || 7) })
  } catch (e: any) {
    console.log('eera workroom error:', e?.message)
    res.status(500).json({ success: false, message: 'Could not build the workroom data' })
  }
})

// ---------- ÈÈRÀ sends a message a person approved in its Approvals inbox ----------
// Signed with EERA_SEND_SECRET (set the same value in ÈÈRÀ; 32+ characters). Not set = switched off.
// ÈÈRÀ sends references only (A-xxxxxx agents, C-xxxxxx customers); OWODE finds the people and sends by SMS or app notification.
const deliverLimiter = rateLimit({ windowMs: 60_000, limit: 30, keyGenerator: (req: any) => ipKeyGenerator(req.ip || ''), standardHeaders: true, legacyHeaders: false, message: { success: false, message: 'Too many sends from ÈÈRÀ. Wait a minute.' } })
router.post('/deliver', deliverLimiter, async (req: Request, res: Response) => {
  if (sendSecret().length < 32) { res.status(404).json({ success: false, message: 'Not found' }); return }
  const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.from('')
  if (!signatureOk(raw, String(req.header('x-eera-timestamp') || ''), String(req.header('x-eera-signature') || ''))) {
    res.status(401).json({ success: false, message: 'Bad or old signature' }); return
  }
  try {
    let body: any
    try { body = JSON.parse(raw.toString('utf8')) } catch { throw new DeliverError(400, 'Send a JSON body.') }
    res.json({ success: true, data: await deliver(checkInput(body)) })
  } catch (e: any) {
    if (e instanceof DeliverError) { res.status(e.status).json({ success: false, message: e.message }); return }
    console.log('eera deliver error:', e?.message)
    res.status(500).json({ success: false, message: 'Could not send the message' })
  }
})

// ---------- Field agents ask ÈÈRÀ 02 about their OWN work, inside Owodeexpress ----------
// The agent's normal login. This server builds that one agent's records (savers as references and short names,
// no phones) and sends them to ÈÈRÀ with the server-held "Company portal" key. ÈÈRÀ only reads; it never records anything.
const agentChatOn = () => !!process.env.EERA_API_URL && String(process.env.EERA_PORTAL_KEY || '').trim().startsWith('eera_')
const agentLimiter = rateLimit({ windowMs: 60_000, limit: 10, keyGenerator: (req: any) => 'eera-agent:' + (req.user?.userId || ipKeyGenerator(req.ip || '')), standardHeaders: true, legacyHeaders: false, message: { success: false, message: "You're asking too fast. Please wait a minute." } })
const asAgent = async (req: any, res: Response) => {
  try { return await requireAgent(req.user.userId) } catch (e: any) { res.status(e?.status || 403).json({ success: false, message: e?.message || 'Agents only' }); return null }
}
router.get('/agent-chat/status', protect, async (req: any, res: Response) => {
  if (!(await asAgent(req, res))) return
  res.json({ success: true, data: { available: agentChatOn() } })
})
router.post('/agent-chat', protect, agentLimiter, async (req: any, res: Response) => {
  const agent = await asAgent(req, res)
  if (!agent) return
  if (!agentChatOn()) { res.status(404).json({ success: false, message: 'ÈÈRÀ isn’t switched on for agents yet.' }); return }
  const message = String(req.body?.message || '').trim().slice(0, 1000)
  if (!message) { res.status(400).json({ success: false, message: 'Type a question first.' }); return }
  const history = (Array.isArray(req.body?.history) ? req.body.history : []).slice(-10)
    .filter((m: any) => (m?.role === 'user' || m?.role === 'assistant') && typeof m.content === 'string')
    .map((m: any) => ({ role: m.role, content: m.content.slice(0, 3000) }))
  try {
    const field = await buildFieldFeed(7, agent.id)
    const r = await fetch(String(process.env.EERA_API_URL).trim().replace(/\/+$/, '') + '/v1/staff/field-agent/ask', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-EERA-Key': String(process.env.EERA_PORTAL_KEY).trim() },
      body: JSON.stringify({ message, history, field }),
      signal: AbortSignal.timeout(60_000),
    })
    const j: any = await r.json().catch(() => ({}))
    if (!r.ok || j.success === false) {
      console.log('eera agent chat error:', r.status)
      res.status(r.status === 429 ? 429 : 502).json({ success: false, message: r.status === 429 ? "You're asking too fast. Please wait a minute." : "ÈÈRÀ couldn't answer just now. Please try again." })
      return
    }
    res.json({ success: true, data: { reply: String(j.data?.reply || '') } })
  } catch (e: any) {
    console.log('eera agent chat error:', e?.name || e?.message)
    res.status(502).json({ success: false, message: "ÈÈRÀ couldn't answer just now. Check your network and try again." })
  }
})

// ---------- Customers chat with ÈÈRÀ 01 inside the OWODE app ----------
// App → here (customer's normal login) → ÈÈRÀ /v1/chat with the server-held key + the customer's own token.
// ÈÈRÀ then reads ONLY that customer's account through OWODE's normal API (read-only).
// Env: EERA_API_URL (e.g. https://eera-console.onrender.com), EERA_API_KEY (an ÈÈRÀ key marked "Real OWODE customers"),
//      EERA_CHAT_PHONES: "all" for everyone, or a comma list of pilot phone numbers. Empty = off.
const last10 = (p: any) => String(p || '').replace(/\D/g, '').slice(-10)
const chatAllowed = (phone?: string | null) => {
  const v = String(process.env.EERA_CHAT_PHONES || '').trim()
  if (!process.env.EERA_API_URL || !process.env.EERA_API_KEY || !v) return false
  if (v.toLowerCase() === 'all') return true
  return v.split(',').map(last10).filter((x) => x.length === 10).includes(last10(phone))
}
const chatLimiter = rateLimit({ windowMs: 60_000, limit: 12, keyGenerator: (req: any) => 'eera-chat:' + (req.user?.userId || ipKeyGenerator(req.ip || '')), standardHeaders: true, legacyHeaders: false, message: { success: false, message: "You're sending messages too fast. Please wait a minute." } })

const phoneOf = async (userId: string) => (await prisma.user.findUnique({ where: { id: userId }, select: { phone: true } }))?.phone

router.get('/chat/status', protect, async (req: any, res: Response) => {
  res.json({ success: true, data: { available: chatAllowed(await phoneOf(req.user.userId)) } })
})

router.post('/chat', protect, chatLimiter, async (req: any, res: Response) => {
  if (!chatAllowed(await phoneOf(req.user.userId))) { res.status(404).json({ success: false, message: 'ÈÈRÀ chat is coming soon.' }); return }
  const message = String(req.body?.message || '').trim().slice(0, 1000)
  if (!message) { res.status(400).json({ success: false, message: 'Type a message first.' }); return }
  const history = (Array.isArray(req.body?.history) ? req.body.history : []).slice(-10)
    .filter((m: any) => (m?.role === 'user' || m?.role === 'assistant') && typeof m.content === 'string')
    .map((m: any) => ({ role: m.role, content: m.content.slice(0, 2000) }))
  const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim()
  try {
    const r = await fetch(String(process.env.EERA_API_URL).replace(/\/+$/, '') + '/v1/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-EERA-Key': String(process.env.EERA_API_KEY).trim() },
      body: JSON.stringify({ message, history, customerToken: token }),
      signal: AbortSignal.timeout(45_000),
    })
    const j: any = await r.json().catch(() => ({}))
    if (!r.ok || j.success === false) {
      console.log('eera chat error:', r.status)
      res.status(r.status === 429 ? 429 : 502).json({ success: false, message: r.status === 429 ? "You're sending messages too fast. Please wait a minute." : "ÈÈRÀ couldn't answer just now. Please try again, or contact support on WhatsApp." })
      return
    }
    res.json({ success: true, data: { reply: String(j.data?.reply || ''), ticket: j.data?.ticket || null } })
  } catch (e: any) {
    console.log('eera chat error:', e?.name || e?.message)
    res.status(502).json({ success: false, message: "ÈÈRÀ couldn't answer just now. Please try again, or contact support on WhatsApp." })
  }
})

export default router
