import { prisma } from '../src/config/database'
import * as fs from 'fs'

const main = async () => {
  const out: any = {}
  out.users = await prisma.user.findMany()
  out.wallets = await prisma.wallet.findMany()
  out.transactions = await prisma.transaction.findMany()
  out.savingsGoals = await prisma.savingsGoal.findMany()
  out.savingsContributions = await prisma.savingsContribution.findMany()
  out.ajoGroups = await prisma.ajoGroup.findMany()
  out.ajoMembers = await prisma.ajoMember.findMany()
  out.ajoCycles = await prisma.ajoCycle.findMany()
  out.defaultRecords = await prisma.defaultRecord.findMany()
  out.guaranteePools = await prisma.guaranteePool.findMany()
  out.paymentEvents = await prisma.paymentEvent.findMany()
  // Owodeexpress records (skipped quietly before their tables exist). Slip photos are left out to keep the file small.
  const opt = async (f: () => Promise<any[]>) => { try { return await f() } catch { return [] } }
  out.cashSavers = await opt(() => prisma.cashSaver.findMany())
  out.cashCollections = await opt(() => prisma.cashCollection.findMany())
  out.fieldVisits = await opt(() => prisma.fieldVisit.findMany())
  out.cashHandovers = await opt(() => prisma.cashHandover.findMany({ omit: { slipData: true } } as any))
  out.cashWithdrawals = await opt(() => prisma.cashWithdrawal.findMany())
  out.cardTransfers = await opt(() => prisma.cardTransfer.findMany({ omit: { photoData: true } } as any))
  out.saverFixes = await opt(() => prisma.saverFix.findMany())
  out.moneyChecks = await opt(() => prisma.moneyCheck.findMany())
  out.saverPhotos = await opt(() => prisma.saverPhoto.findMany({ omit: { data: true } } as any))
  const f = `../backups/owode-data-${new Date().toISOString().slice(0,16).replace(/[:T-]/g,'')}.json`
  fs.writeFileSync(f, JSON.stringify(out, null, 2))
  for (const k of Object.keys(out)) console.log(' ', k, out[k].length)
  console.log('written', f)
  process.exit(0)
}
main().catch(e => { console.error('ERROR:', e.message); process.exit(1) })
