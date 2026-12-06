// Sends a message that a person approved in ÈÈRÀ's Approvals inbox.
// ÈÈRÀ never holds phone numbers: it sends references (A-1A2B3C for an agent, C-1A2B3C for a customer),
// and OWODE looks the people up here and sends by SMS (Termii) or app notification (Expo push).
// Each ÈÈRÀ draft is sent once: once anyone got it, a repeat with the same send_key gets the first result back and sends nothing.
import crypto from 'crypto'
import { Prisma } from '@prisma/client'
import { prisma } from '../config/database'
import { sendSMS } from './notification.service'
import { sendPush } from '../utils/push'

export const MAX_RECIPIENTS = 300
const CHANNELS = ['sms', 'push'] as const
type Channel = (typeof CHANNELS)[number]
type Recipient = { ref: string; vars?: Record<string, string> }
export type DeliverInput = { draft_id: string; send_key: string; kind: 'agent_reminder' | 'campaign'; channel: string; text: string; recipients: Recipient[] }

export class DeliverError extends Error { status: number; constructor(status: number, message: string) { super(message); this.status = status } }

// ---- signature: X-EERA-Signature: sha256=<hex HMAC of "<timestamp>.<raw body>">, X-EERA-Timestamp: <ms> ----
export const sendSecret = () => String(process.env.EERA_SEND_SECRET || '').trim()
export function signatureOk(raw: Buffer, ts: string, sig: string, now = Date.now()) {
  const secret = sendSecret()
  if (secret.length < 32 || !/^\d{10,14}$/.test(ts) || !/^sha256=[0-9a-f]{64}$/.test(sig)) return false
  if (Math.abs(now - Number(ts)) > 5 * 60_000) return false
  const want = 'sha256=' + crypto.createHmac('sha256', secret).update(ts + '.').update(raw).digest('hex')
  return crypto.timingSafeEqual(Buffer.from(want), Buffer.from(sig))
}

// ---- checking what ÈÈRÀ sent ----
export function checkInput(b: any): DeliverInput {
  const bad = (m: string) => { throw new DeliverError(400, m) }
  if (!b || typeof b !== 'object') bad('Send a JSON body.')
  if (!/^D-\d{4,8}$/.test(String(b.draft_id || ''))) bad('draft_id must look like D-0001.')
  if (!/^[0-9a-f]{32}$/.test(String(b.send_key || ''))) bad('send_key must be 32 hex characters.')
  if (!['agent_reminder', 'campaign'].includes(b.kind)) bad('kind must be agent_reminder or campaign.')
  if (b.channel === 'whatsapp') throw new DeliverError(400, "WhatsApp isn't set up at OWODE yet. Send it by SMS or app notification instead.")
  if (!CHANNELS.includes(b.channel)) bad('channel must be sms or push.')
  const text = String(b.text || '').trim()
  if (text.length < 10 || text.length > 600) bad('The message must be 10 to 600 characters.')
  if (!Array.isArray(b.recipients) || !b.recipients.length) bad('Say who to send it to.')
  if (b.recipients.length > MAX_RECIPIENTS) bad(`At most ${MAX_RECIPIENTS} people at once.`)
  const prefix = b.kind === 'agent_reminder' ? 'A' : 'C'
  if (b.kind === 'agent_reminder' && b.recipients.length !== 1) bad('An agent reminder goes to one agent.')
  const recipients: Recipient[] = b.recipients.map((r: any) => {
    const ref = String(r?.ref || '')
    if (!new RegExp(`^${prefix}-[0-9A-F]{6}$`).test(ref)) bad(`Each recipient must be a reference like ${prefix}-1A2B3C.`)
    const vars: Record<string, string> = {}
    for (const [k, v] of Object.entries(r?.vars || {})) {
      if (!/^[a-z_]{1,20}$/.test(k) || k === 'first_name' || typeof v !== 'string' || v.length > 40) bad('Bad message details for ' + ref + '.')
      vars[k] = v as string
    }
    return { ref, vars }
  })
  return { draft_id: b.draft_id, send_key: b.send_key, kind: b.kind, channel: b.channel, text, recipients }
}

const firstName = (full?: string | null) => {
  const f = String(full || '').trim().split(/\s+/)[0] || ''
  return f ? f[0].toUpperCase() + f.slice(1).toLowerCase() : 'there'
}
export const fill = (text: string, name: string | null, vars: Record<string, string> = {}) =>
  text.replace(/\{([a-z_]{1,20})\}/g, (m, k) => (k === 'first_name' ? firstName(name) : vars[k] ?? m))

// ---- send once per draft ----
const done = new Map<string, { at: number; result: any }>()
const busy = new Set<string>()
const DAY = 86_400_000

export async function deliver(input: DeliverInput) {
  for (const [k, v] of done) if (Date.now() - v.at > DAY) done.delete(k)
  // send_key is unique per ÈÈRÀ draft (draft ids alone can repeat if ÈÈRÀ's store is ever reset).
  const key = input.send_key
  const prior = done.get(key)
  if (prior) return { ...prior.result, duplicate: true }
  if (busy.has(key)) throw new DeliverError(409, 'This draft is being sent right now.')
  busy.add(key)
  try {
    const result = await send(input)
    // Remember it once anyone got it, so nobody gets it twice. If nobody got it (e.g. no SMS credit), it can be tried again.
    if (result.sent > 0) done.set(key, { at: Date.now(), result })
    console.log(`eera deliver ${input.draft_id} ${input.kind} by ${input.channel}: sent ${result.sent} of ${result.total}, failed ${result.failed}`)
    return result
  } finally {
    busy.delete(key)
  }
}

async function send({ kind, channel, text, recipients }: DeliverInput) {
  const role = kind === 'agent_reminder' ? 'AGENT' : 'CONTRIBUTOR'
  const prefixes = [...new Set(recipients.map((r) => r.ref.slice(2)))]
  const rows: { id: string; fullName: string; phone: string; pushToken: string | null; role: string; isActive: boolean; p: string }[] = await prisma.$queryRaw`
    SELECT id, "fullName", phone, "pushToken", role::text AS role, "isActive", upper(substr(replace(id, '-', ''), 1, 6)) AS p
    FROM "User" WHERE upper(substr(replace(id, '-', ''), 1, 6)) IN (${Prisma.join(prefixes)})`
  const byPrefix = new Map<string, typeof rows>()
  for (const r of rows) byPrefix.set(r.p, [...(byPrefix.get(r.p) || []), r])

  const skipped = { not_found: 0, more_than_one_match: 0, not_active: 0, no_app: 0, could_not_fill: 0 }
  const jobs: { to: (typeof rows)[number]; msg: string }[] = []
  const seen = new Set<string>()
  for (const r of recipients) {
    const hits = (byPrefix.get(r.ref.slice(2)) || []).filter((u) => u.role === role)
    if (!hits.length) { skipped.not_found++; continue }
    if (hits.length > 1) { skipped.more_than_one_match++; continue }
    const u = hits[0]
    if (seen.has(u.id)) continue
    seen.add(u.id)
    if (!u.isActive) { skipped.not_active++; continue }
    if (channel === 'push' && !u.pushToken) { skipped.no_app++; continue }
    const msg = fill(text, u.fullName, r.vars)
    if (/\{[a-z_]{1,20}\}/.test(msg)) { skipped.could_not_fill++; continue }
    jobs.push({ to: u, msg })
  }

  let sent = 0, failed = 0
  const reasons: Record<string, number> = {}
  for (let i = 0; i < jobs.length; i += 5) {
    await Promise.all(jobs.slice(i, i + 5).map(async ({ to, msg }) => {
      try {
        if (channel === 'sms') {
          const r: any = await sendSMS({ to: to.phone, message: msg })
          if (r?.success) sent++
          else { failed++; const k = String(r?.error || 'SMS failed').slice(0, 60); reasons[k] = (reasons[k] || 0) + 1 }
        } else {
          const n = await sendPush([to.pushToken], 'OWODE', msg, { type: 'eera_message' })
          if (n > 0) sent++
          else { failed++; reasons['App notification refused'] = (reasons['App notification refused'] || 0) + 1 }
        }
      } catch (e: any) {
        failed++
        const k = String(e?.message || 'error').slice(0, 60)
        reasons[k] = (reasons[k] || 0) + 1
      }
    }))
  }
  return { total: recipients.length, sent, failed, skipped, ...(failed ? { failure_reasons: reasons } : {}), channel: channel as Channel }
}

export const _resetDeliverForTests = () => { done.clear(); busy.clear() }
