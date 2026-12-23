// Owodeexpress API: field agents, their savers' cash records, and the admin side.
// Cash here is a record only — it never touches an Alajo wallet.
import { Router, Response } from 'express'
import { protect } from '../middleware/auth.middleware'
import * as F from '../services/field.service'
import * as M from '../services/money-check.service'

const router = Router()

const run = (fn: (req: any) => Promise<any>, ok = 200) => async (req: any, res: Response) => {
  try {
    res.status(ok).json({ success: true, data: await fn(req) })
  } catch (e: any) {
    const status = e instanceof F.FieldError ? e.status : /must be greater than 0/.test(e?.message || '') ? 400 : 500
    if (status === 500) console.error('[field]', req.method, req.path, e?.message)
    res.status(status).json({ success: false, message: status === 500 ? 'Something went wrong. Please try again.' : e.message })
  }
}
const uid = (req: any) => req.user.userId

// ----- agent (Owodeexpress app) -----
router.get('/home', protect, run((req) => F.agentHome(uid(req))))
router.get('/reasons', protect, run(async () => F.NO_PAYMENT_REASONS))
router.post('/savers', protect, run((req) => F.registerSaver(uid(req), req.body), 201))
router.get('/savers/:id', protect, run((req) => F.saverDetail(uid(req), req.params.id)))
router.post('/savers/:id/details', protect, run((req) => F.fixSaverDetails(uid(req), req.params.id, req.body)))
router.post('/savers/:id/card', protect, run((req) => F.submitCard(uid(req), req.params.id, req.body), 201))
router.post('/savers/:id/photo', protect, run((req) => F.setSaverPhoto(uid(req), req.params.id, req.body)))
router.get('/savers/:id/photo', protect, run((req) => F.saverPhotoForAgent(uid(req), req.params.id)))
router.post('/collections', protect, run((req) => F.recordCollection(uid(req), req.body), 201))
router.post('/visits', protect, run((req) => F.recordNoPayment(uid(req), req.body), 201))
router.get('/cash', protect, run((req) => F.cashInHand(uid(req))))
router.post('/handovers', protect, run((req) => F.submitHandover(uid(req), req.body), 201))
router.post('/withdrawals', protect, run((req) => F.requestWithdrawal(uid(req), req.body), 201))
router.get('/shift', protect, run((req) => F.myShift(uid(req))))
router.post('/shift/start', protect, run((req) => F.startShift(uid(req), req.body), 201))
router.post('/shift/end', protect, run((req) => F.endShift(uid(req), req.body)))
router.post('/shift/pings', protect, run((req) => F.addPings(uid(req), req.body)))

// ----- the saver, from their OWODE Alajo account -----
router.get('/my-cash', protect, run((req) => F.myCash(uid(req))))
router.post('/my-cash/:id/dispute', protect, run((req) => F.disputeCollection(uid(req), req.params.id, req.body?.reason)))

// ----- admin (OWODE dashboard) -----
router.get('/admin/overview', protect, run((req) => F.adminOverview(uid(req))))
router.post('/admin/agents', protect, run((req) => F.createAgent(uid(req), req.body), 201))
router.get('/admin/agents/:id', protect, run((req) => F.agentDetail(uid(req), req.params.id)))
router.post('/admin/agents/:id/active', protect, run((req) => F.setAgentActive(uid(req), req.params.id, req.body)))
router.get('/admin/handovers/:id/slip', protect, run((req) => F.handoverSlip(uid(req), req.params.id)))
router.post('/admin/handovers/:id/review', protect, run((req) => F.reviewHandover(uid(req), req.params.id, req.body)))
router.post('/admin/withdrawals/:id/review', protect, run((req) => F.reviewWithdrawal(uid(req), req.params.id, req.body)))
router.post('/admin/withdrawals/:id/code', protect, run((req) => F.resendPayoutCode(uid(req), req.params.id)))
router.post('/admin/withdrawals/:id/confirm', protect, run((req) => F.confirmPayoutCode(uid(req), req.params.id, req.body)))
router.post('/admin/collections/:id/resolve', protect, run((req) => F.resolveCollection(uid(req), req.params.id, req.body)))
router.post('/admin/savers/:id/move', protect, run((req) => F.moveSaver(uid(req), req.params.id, req.body)))
router.get('/admin/day', protect, run((req) => F.adminDay(uid(req), req.query.date as string)))
router.get('/admin/agents/:id/day', protect, run((req) => F.adminAgentDay(uid(req), req.params.id, req.query.date as string)))
router.get('/admin/shifts/:id/selfie', protect, run((req) => F.shiftSelfie(uid(req), req.params.id)))
router.get('/admin/cards/:id/photo', protect, run((req) => F.cardPhoto(uid(req), req.params.id)))
router.get('/admin/olcb', protect, run((req) => F.olcb(uid(req), req.query)))
router.post('/admin/whatsapp-test', protect, run((req) => F.whatsappTest(uid(req))))
router.get('/admin/savers/:id/photo', protect, run((req) => F.saverPhotoForAdmin(uid(req), req.params.id)))
router.post('/admin/cards/:id/review', protect, run((req) => F.reviewCard(uid(req), req.params.id, req.body)))
router.get('/admin/money', protect, run((req) => M.moneyCheck(uid(req))))
router.post('/admin/money', protect, run((req) => M.saveMoneyCheck(uid(req), req.body), 201))
router.get('/admin/map-config', protect, run((req) => F.mapConfig(uid(req))))

export default router
