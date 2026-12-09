// WhatsApp alerts to OWODE admins (not to customers). Two ways, chosen with Render environment variables:
//
//   Quick (CallMeBot, free, admin-only):
//     WHATSAPP_PROVIDER=callmebot
//     WHATSAPP_ADMINS=2348020973590:APIKEY1,2348085806038:APIKEY2      (each admin's own CallMeBot key)
//
//   Official (Meta WhatsApp Cloud API, from OWODE's own business number):
//     WHATSAPP_PROVIDER=meta
//     WHATSAPP_ADMINS=2348020973590,2348085806038
//     META_WA_TOKEN=...   META_WA_PHONE_ID=...
//     META_WA_TEMPLATE=owode_withdrawal_request (default)   META_WA_LANG=en (default)
//
// The approved Meta template must have 4 body variables: {{1}} agent, {{2}} saver, {{3}} amount, {{4}} reference.
// Alerts never block or fail what the agent is doing: problems are only logged.

type Alert = { title: string; lines: string[]; link?: string; template?: { name?: string; params: string[] } }

const TIMEOUT_MS = 10_000

const admins = () =>
  String(process.env.WHATSAPP_ADMINS || '')
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean)
    .map((x) => {
      const [phone, key] = x.split(':').map((p) => p.trim())
      return { phone: phone.replace(/\D/g, ''), key: key || '' }
    })
    .filter((a) => /^\d{10,15}$/.test(a.phone))

export const whatsappReady = () => {
  const p = (process.env.WHATSAPP_PROVIDER || '').toLowerCase()
  if (!admins().length) return false
  if (p === 'callmebot') return admins().every((a) => a.key)
  if (p === 'meta') return !!(process.env.META_WA_TOKEN && process.env.META_WA_PHONE_ID)
  return false
}

const timed = async (url: string, init?: RequestInit) => {
  const ctrl = new AbortController()
  const t = setTimeout(() => ctrl.abort(), TIMEOUT_MS)
  try {
    return await fetch(url, { ...init, signal: ctrl.signal })
  } finally {
    clearTimeout(t)
  }
}

const viaCallMeBot = async (phone: string, key: string, text: string) => {
  const url = `https://api.callmebot.com/whatsapp.php?phone=${encodeURIComponent('+' + phone)}&text=${encodeURIComponent(text)}&apikey=${encodeURIComponent(key)}`
  const r = await timed(url)
  const body = await r.text().catch(() => '')
  if (!r.ok || /error|invalid|not\s+active|wrong/i.test(body.slice(0, 400))) throw new Error(`CallMeBot ${r.status}: ${body.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 160)}`)
}

const viaMeta = async (phone: string, a: Alert) => {
  const params = a.template?.params || []
  const r = await timed(`https://graph.facebook.com/v21.0/${process.env.META_WA_PHONE_ID}/messages`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${process.env.META_WA_TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      messaging_product: 'whatsapp',
      to: phone,
      type: 'template',
      template: {
        name: a.template?.name || process.env.META_WA_TEMPLATE || 'owode_withdrawal_request',
        language: { code: process.env.META_WA_LANG || 'en' },
        components: params.length ? [{ type: 'body', parameters: params.map((text) => ({ type: 'text', text: text.slice(0, 200) })) }] : [],
      },
    }),
  })
  if (!r.ok) {
    const j: any = await r.json().catch(() => null)
    throw new Error(`Meta ${r.status}: ${j?.error?.message || 'send failed'}`)
  }
}

// Send one alert to every admin. Resolves to how many got it; never throws.
export const alertAdmins = async (a: Alert): Promise<{ sent: number; failed: number; ready: boolean }> => {
  if (!whatsappReady()) return { sent: 0, failed: 0, ready: false }
  const provider = (process.env.WHATSAPP_PROVIDER || '').toLowerCase()
  const text = [`*${a.title}*`, ...a.lines, ...(a.link ? ['', a.link] : [])].join('\n')
  let sent = 0, failed = 0
  for (const ad of admins()) {
    try {
      if (provider === 'meta') await viaMeta(ad.phone, a)
      else await viaCallMeBot(ad.phone, ad.key, text)
      sent++
    } catch (e: any) {
      failed++
      console.error(`❌ WhatsApp alert to …${ad.phone.slice(-4)} failed: ${e?.message || e}`)
    }
  }
  console.log(`[whatsapp] "${a.title}" sent=${sent} failed=${failed}`)
  return { sent, failed, ready: true }
}
