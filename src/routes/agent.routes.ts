import { Router, Request, Response } from 'express'
import { assignAgentRole, getAgentSummary } from '../services/agent.service'
import { protect } from '../middleware/auth.middleware'

const router = Router()

// POST /api/agent/assign — assign agent role to a user (admin only)
router.post('/assign', protect, async (req: any, res: Response) => {
  try {
    if (req.user.role !== 'ADMIN') {
      res.status(403).json({ success: false, message: 'Only admins can assign agent roles' })
      return
    }

    const { userId } = req.body
    if (!userId) {
      res.status(400).json({ success: false, message: 'userId is required' })
      return
    }

    const user = await assignAgentRole(userId)
    res.status(200).json({
      success: true,
      message: 'Agent role assigned successfully',
      data: user
    })

  } catch (error: any) {
    res.status(400).json({ success: false, message: error.message })
  }
})

// POST /api/agent/collect and GET /api/agent/members are retired.
// They let an agent put cash straight into a customer's wallet (as if it had reached the bank)
// and showed every customer's phone to any agent. Agent cash is now a record only: /api/field.
router.post('/collect', protect, (req: any, res: Response) => {
  res.status(410).json({ success: false, message: 'Agent cash is now recorded in Owodeexpress and never changes a wallet.' })
})
router.get('/members', protect, (req: any, res: Response) => {
  res.status(410).json({ success: false, message: 'Use Owodeexpress (/api/field) for an agent’s savers.' })
})

// GET /api/agent/summary — get agent collection summary
router.get('/summary', protect, async (req: any, res: Response) => {
  try {
    if (req.user.role !== 'AGENT' && req.user.role !== 'ADMIN') {
      res.status(403).json({ success: false, message: 'Unauthorized' })
      return
    }

    const summary = await getAgentSummary(req.user.userId)
    res.status(200).json({ success: true, data: summary })

  } catch (error: any) {
    res.status(400).json({ success: false, message: error.message })
  }
})

export default router