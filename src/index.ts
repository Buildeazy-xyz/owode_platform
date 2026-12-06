
import express, { Response } from 'express'
import cors from 'cors'
import helmet from 'helmet'
import userRoutes from './routes/user.routes'
import walletRoutes from './routes/wallet.routes'
import ajoRoutes from './routes/ajo.routes'
import agentRoutes from './routes/agent.routes'
import kycRoutes from './routes/kyc.routes'
import notificationRoutes from './routes/notification.routes'
import adminRoutes from './routes/admin.routes'
import guaranteedAjoRoutes from './routes/guaranteed-ajo.routes'
import trustRoutes from './routes/trust.routes'
import recoveryRoutes from './routes/recovery.routes'
import faceVerificationRoutes from './routes/face-verification.routes'
import savingsRoutes from './routes/savings.routes'
import userAjoRoutes from './routes/user-ajo.routes'
import cronRoutes from './routes/cron.routes'
import alatpayRoutes from './routes/alatpay.routes'
import eeraRoutes from './routes/eera.routes'
import eeraPortalRoutes from './routes/eera-portal.routes'
import fieldRoutes from './routes/field.routes'
import { startFieldReports } from './services/field-report.service'
import { checkJwtSecretAtStartup } from './config/jwt'
import { shieldContext } from './services/shield.service'
const app = express()

app.use(helmet())
app.use(cors({
  origin: [
    'http://localhost:3000',
    'https://owodeagent.com',
    'https://www.owodeagent.com',
    'http://localhost:3001',
    'https://owode.xyz',
    'https://www.owode.xyz',
    'https://owode-platform.onrender.com'
  ],
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'X-Device-Id']
}))
// ALATPay webhook needs the exact raw bytes to check its signature, so it is
// parsed as raw BEFORE the JSON parser runs (express.json then skips it).
app.use('/api/alatpay/webhook', express.raw({ type: '*/*', limit: '1mb' }))
// ÈÈRÀ's approved messages are signed over the exact bytes too.
app.use('/api/eera/deliver', express.raw({ type: '*/*', limit: '256kb' }))
app.use(express.json({ limit: '10mb' }))
app.use(express.urlencoded({ extended: true }))
// OWODE Shield: remembers each request's network + phone id so security events sent to ÈÈRÀ 07 carry them.
app.use(shieldContext)

app.use('/api/users', userRoutes)
app.use('/api/wallet', walletRoutes)
app.use('/api/ajo', ajoRoutes)
app.use('/api/agent', agentRoutes)
app.use('/api/kyc', kycRoutes)
app.use('/api/notifications', notificationRoutes)
// ÈÈRÀ pages in the admin dashboard (admins only; forwards to ÈÈRÀ with the server-held portal key).
app.use('/api/admin/eera', eeraPortalRoutes)
app.use('/api/admin', adminRoutes)
app.use('/api/guaranteed-ajo', guaranteedAjoRoutes)
app.use('/api/trust', trustRoutes)
app.use('/api/recovery', recoveryRoutes)
    app.use('/api/providus', require('./routes/providus.routes').default)
app.use('/api/face', faceVerificationRoutes)
app.use('/api/savings', savingsRoutes)
app.use('/api/cron', cronRoutes)
app.use('/api/user-ajo', userAjoRoutes)
app.use('/api/alatpay', alatpayRoutes)
app.use('/api/eera', eeraRoutes)
app.use('/api/field', fieldRoutes)

app.get('/health', (req, res) => {
  res.json({ status: 'healthy', timestamp: new Date().toISOString() })
})
app.get('/', (req, res) => {
  res.json({
    message: '🚀 OWODE Alajo Platform API is running!',
    version: '2.0.0',
    status: 'healthy'
  })
})

app.get('/health', async (req, res) => {
  res.json({ status: 'healthy', timestamp: new Date().toISOString() })
})

checkJwtSecretAtStartup()
const PORT = process.env.PORT || 3000
startFieldReports()
app.listen(PORT, () => {
  console.log(`✅ OWODE Server running on port ${PORT}`)
})


console.log('Database configured:', Boolean(process.env.DATABASE_URL))

export default app