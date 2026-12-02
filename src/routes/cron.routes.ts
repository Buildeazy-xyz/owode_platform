import { Router, Request, Response } from 'express'
import { runAutoDebits } from '../services/savings.service'
import { runAjoReminders } from '../services/user-ajo.service'
import { alatpayConfigured, reconcile } from '../services/alatpay.service'
import { sendFieldReport, buildFieldReport } from '../services/field-report.service'

const router = Router()

router.post('/auto-debit', async (req: Request, res: Response) => {
  const secret = req.header('x-cron-secret')
  if (!process.env.CRON_SECRET || secret !== process.env.CRON_SECRET) {
    res.status(401).json({ success: false, message: 'Unauthorized' })
    return
  }
  try {
    const data = await runAutoDebits()
    let reminders = null
    try { reminders = await runAjoReminders() }
    catch (e: any) { console.log('ajo reminders failed:', e?.message) }
    // Daily read-only check that every Wema deposit was credited. Never credits by itself.
    let alatpay = null
    if (alatpayConfigured()) {
      try {
        const r = await reconcile(2)
        alatpay = { wallets: r.wallets, deposits: r.deposits, notCredited: r.notCredited }
        if (r.notCredited) console.log('ALATPAY RECONCILE: deposits not credited:', JSON.stringify(r.problems).slice(0, 2000))
      } catch (e: any) { console.log('alatpay reconcile failed:', e?.message) }
    }
    res.status(200).json({ success: true, data, reminders, alatpay })
  } catch (error: any) {
    console.log('cron auto-debit error:', error?.message)
    res.status(500).json({ success: false, message: error?.message })
  }
})

// Owodeexpress day report on demand: POST /api/cron/field-report?when=morning|evening[&preview=1]
router.post('/field-report', async (req: Request, res: Response) => {
  const secret = req.header('x-cron-secret')
  if (!process.env.CRON_SECRET || secret !== process.env.CRON_SECRET) {
    res.status(401).json({ success: false, message: 'Unauthorized' })
    return
  }
  const when = req.query.when === 'morning' ? 'morning' : 'evening'
  try {
    if (req.query.preview) {
      const r = await buildFieldReport(when)
      res.status(200).type('html').send(r.html)
      return
    }
    res.status(200).json({ success: true, data: await sendFieldReport(when) })
  } catch (error: any) {
    res.status(500).json({ success: false, message: error?.message })
  }
})

export default router
