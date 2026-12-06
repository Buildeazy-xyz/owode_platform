// ÈÈRÀ inside the OWODE admin dashboard (owodeagent.com → ÈÈRÀ).
// Admins only. This server holds ÈÈRÀ's "Company portal" key and forwards to ÈÈRÀ's /v1/staff API,
// saying which admin is acting, so ÈÈRÀ's Approvals shows e.g. "approved by Adeola (portal)".
// The key never reaches the browser.
// Env: EERA_API_URL (e.g. https://eera-console.onrender.com) and EERA_PORTAL_KEY (a "Company portal" key from ÈÈRÀ Console → API).
import { Router, Response } from 'express'
import rateLimit from 'express-rate-limit'
import { protect } from '../middleware/auth.middleware'
import { prisma } from '../config/database'

const router = Router()
const adminOnly = (req: any, res: Response, next: any) => {
  if (req.user?.role !== 'ADMIN') { res.status(403).json({ success: false, message: 'Admin access required' }); return }
  next()
}
const limiter = rateLimit({ windowMs: 60_000, limit: 60, keyGenerator: (req: any) => 'eera-portal:' + req.user.userId, standardHeaders: true, legacyHeaders: false, message: { success: false, message: 'Too many requests. Please wait a minute.' } })
router.use(protect, adminOnly, limiter)

const base = () => String(process.env.EERA_API_URL || '').trim().replace(/\/+$/, '')
const key = () => String(process.env.EERA_PORTAL_KEY || '').trim()
const PAGE = /^(exec|field|finance|growth|compliance|security)$/
const DRAFT = /^D-\d{4,8}$/
const adminName = async (req: any) => (await prisma.user.findUnique({ where: { id: req.user.userId }, select: { fullName: true } }))?.fullName || 'Admin'

async function forward(res: Response, path: string, body?: any) {
  if (!base() || !key().startsWith('eera_')) {
    res.status(503).json({ success: false, message: "ÈÈRÀ isn't connected yet. Set EERA_API_URL and EERA_PORTAL_KEY on the OWODE server." })
    return
  }
  try {
    const r = await fetch(base() + '/v1/staff' + path, {
      method: body ? 'POST' : 'GET',
      headers: { 'X-EERA-Key': key(), ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(90_000),
    })
    const j: any = await r.json().catch(() => null)
    if (r.status === 401 || r.status === 403) { res.status(502).json({ success: false, message: "ÈÈRÀ refused OWODE's portal key. Check EERA_PORTAL_KEY on the OWODE server." }); return }
    if (!j) { res.status(502).json({ success: false, message: "ÈÈRÀ didn't answer properly. Try again in a moment." }); return }
    res.status(r.status).json(j)
  } catch (e: any) {
    console.log('eera portal error:', e?.name || e?.message)
    res.status(502).json({ success: false, message: "Couldn't reach ÈÈRÀ right now. Try again in a moment." })
  }
}
const bad = (res: Response, m: string) => res.status(400).json({ success: false, message: m })

router.get('/pages', (_req, res) => forward(res, '/pages'))
router.get('/approvals', (req, res) => {
  const status = ['pending', 'approved', 'rejected', 'all'].includes(String(req.query.status)) ? String(req.query.status) : 'pending'
  return forward(res, '/approvals?status=' + status)
})
router.post('/approvals/:id', async (req, res) => {
  if (!DRAFT.test(req.params.id)) return bad(res, 'Unknown draft.')
  const decision = req.body?.decision === 'approve' ? 'approve' : req.body?.decision === 'reject' ? 'reject' : ''
  if (!decision) return bad(res, 'Choose approve or reject.')
  return forward(res, '/approvals/' + req.params.id, { decision, note: String(req.body?.note || '').slice(0, 200), by: await adminName(req) })
})
router.get('/approvals/:id/send', (req, res) => (DRAFT.test(req.params.id) ? forward(res, `/approvals/${req.params.id}/send`) : bad(res, 'Unknown draft.')))
router.post('/approvals/:id/send', async (req, res) => {
  if (!DRAFT.test(req.params.id)) return bad(res, 'Unknown draft.')
  const channel = String(req.body?.channel || '')
  if (!['sms', 'push'].includes(channel)) return bad(res, 'Choose SMS or app notification.')
  return forward(res, `/approvals/${req.params.id}/send`, { channel, by: await adminName(req) })
})
router.get('/:page/briefing', (req, res) => (PAGE.test(req.params.page) ? forward(res, `/${req.params.page}/briefing${req.query.refresh === '1' ? '?refresh=1' : ''}`) : bad(res, 'No such page.')))
router.post('/:page/ask', (req, res) => {
  if (!PAGE.test(req.params.page)) return bad(res, 'No such page.')
  const message = String(req.body?.message || '').trim().slice(0, 1000)
  if (!message) return bad(res, 'Type a question first.')
  const history = (Array.isArray(req.body?.history) ? req.body.history : []).slice(-10)
    .filter((m: any) => (m?.role === 'user' || m?.role === 'assistant') && typeof m.content === 'string')
    .map((m: any) => ({ role: m.role, content: m.content.slice(0, 3000) }))
  return forward(res, `/${req.params.page}/ask`, { message, history })
})

export default router
