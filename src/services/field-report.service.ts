// Daily Owodeexpress reports for OWODE: who started their day and when, and at night
// each agent's start, end, hours, visits, money collected and cash still held.
// Sent by email (FIELD_REPORT_EMAILS, comma-separated) at FIELD_REPORT_MORNING (default 09:00)
// and FIELD_REPORT_EVENING (default 19:00), Lagos time. WhatsApp comes later (needs a
// WhatsApp Business number). The same numbers are on the dashboard at any time.
import { Resend } from 'resend'
import { daySummary, todayKey } from './field.service'

type When = 'morning' | 'evening'
const TZ = 'Africa/Lagos'
const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] as string))
const ngn = (n: number) => '&#8358;' + (Math.round(n * 100) / 100).toLocaleString('en-NG')
const time = (d: Date | string | null) => (d ? new Date(d).toLocaleTimeString('en-NG', { timeZone: TZ, hour: 'numeric', minute: '2-digit' }) : '—')
const longDay = (day: string) => new Date(day + 'T12:00:00+01:00').toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: TZ })

export const recipients = () =>
  String(process.env.FIELD_REPORT_EMAILS || '')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s))

export const buildFieldReport = async (when: When, day = todayKey()) => {
  const d = await daySummary(day)
  const started = d.agents.filter((a) => a.started)
  const notStarted = d.agents.filter((a) => !a.started)
  const th = (t: string, right = false) => `<th style="text-align:${right ? 'right' : 'left'};padding:8px 10px;font-size:12px;color:#64748b;border-bottom:1px solid #e2e8f0">${t}</th>`
  const td = (t: string, right = false, bold = false) => `<td style="text-align:${right ? 'right' : 'left'};padding:9px 10px;font-size:14px;color:#0f172a;border-bottom:1px solid #eef2f7;${bold ? 'font-weight:700;' : ''}">${t}</td>`

  const subject = when === 'morning'
    ? `Owodeexpress: ${started.length} of ${d.agents.length} agents started today`
    : `Owodeexpress day report: ${ngn(d.totals.collected).replace('&#8358;', 'NGN ')} collected by ${started.length} agents`

  let body = ''
  if (when === 'morning') {
    body += `<p style="font-size:15px;color:#334155">${started.length} of ${d.agents.length} agents have started their day.</p>`
    body += `<table style="width:100%;border-collapse:collapse">${'<tr>' + th('Agent') + th('Started') + th('Payments so far', true) + th('Cash in hand', true) + '</tr>'}`
    for (const a of started) body += `<tr>${td(esc(a.name), false, true)}${td(time(a.startedAt))}${td(String(a.payments), true)}${td(ngn(a.cashInHand), true)}</tr>`
    for (const a of notStarted) body += `<tr>${td(esc(a.name), false, true)}${td('<span style="color:#e11d2e;font-weight:700">Not started</span>')}${td('—', true)}${td(ngn(a.cashInHand), true)}</tr>`
    body += '</table>'
  } else {
    body += `<p style="font-size:15px;color:#334155">${started.length} of ${d.agents.length} agents worked today. ${d.totals.payments} payments, ${ngn(d.totals.collected)} collected. Cash still with agents: <b>${ngn(d.totals.cashInHand)}</b>.</p>`
    body += `<table style="width:100%;border-collapse:collapse"><tr>${th('Agent')}${th('Start')}${th('End')}${th('Hours', true)}${th('Paid', true)}${th('No pay', true)}${th('Collected', true)}${th('Cash held', true)}</tr>`
    for (const a of d.agents) {
      const end = a.endedAt ? time(a.endedAt) : a.started ? `<span style="color:#b45309">Not ended${a.lastSeenAt ? ', last seen ' + time(a.lastSeenAt) : ''}</span>` : '—'
      body += `<tr>${td(esc(a.name), false, true)}${td(a.started ? time(a.startedAt) : '<span style="color:#e11d2e">Did not start</span>')}${td(end)}${td(a.started ? String(a.hours) : '—', true)}${td(String(a.payments), true)}${td(String(a.noPayment), true)}${td(ngn(a.collected), true, true)}${td(ngn(a.cashInHand), true)}</tr>`
    }
    body += '</table>'
  }
  const html = `<div style="font-family:Arial,Helvetica,sans-serif;max-width:720px;margin:0 auto;background:#fff">
  <div style="background:#11244a;padding:22px 24px"><div style="color:#d4a017;font-weight:800;letter-spacing:2px;font-size:13px">OWODE</div>
  <div style="color:#fff;font-size:22px;font-weight:800;margin-top:4px">${when === 'morning' ? 'Morning: who started' : 'End of day'}</div>
  <div style="color:rgba(255,255,255,.7);font-size:13px;margin-top:2px">${esc(longDay(d.day))}</div></div>
  <div style="padding:20px 24px">${body}
  <p style="font-size:12px;color:#94a3b8;margin-top:18px">Each agent's route, selfie and stops are on the OWODE dashboard. Times are Lagos time.</p></div></div>`
  const text = when === 'morning'
    ? `OWODE ${d.day}: ${started.length}/${d.agents.length} agents started. ` + started.map((a) => `${a.name} ${time(a.startedAt)}`).join('; ') + (notStarted.length ? `. Not started: ${notStarted.map((a) => a.name).join(', ')}` : '')
    : `OWODE ${d.day}: NGN ${d.totals.collected.toLocaleString('en-NG')} collected, ${d.totals.payments} payments, cash with agents NGN ${d.totals.cashInHand.toLocaleString('en-NG')}.`
  return { subject, html, text, day: d.day }
}

export const sendFieldReport = async (when: When) => {
  const to = recipients()
  const r = await buildFieldReport(when)
  if (!to.length) return { sent: false, reason: 'FIELD_REPORT_EMAILS is not set', subject: r.subject }
  if (!process.env.RESEND_API_KEY || process.env.RESEND_API_KEY === 'placeholder') return { sent: false, reason: 'Resend is not set up', subject: r.subject }
  const resend = new Resend(process.env.RESEND_API_KEY)
  const res = await resend.emails.send({ from: `OWODE Field <${process.env.RESEND_FROM_EMAIL || 'onboarding@resend.dev'}>`, to, subject: r.subject.replace(/&#8358;/g, 'NGN '), html: r.html, text: r.text })
  if ((res as any)?.error) return { sent: false, reason: (res as any).error?.message || 'email failed', subject: r.subject }
  return { sent: true, to: to.length, subject: r.subject }
}

// Checks the Lagos clock once a minute and sends each report once a day.
const done = new Set<string>()
export const startFieldReports = () => {
  const at = { morning: process.env.FIELD_REPORT_MORNING || '09:00', evening: process.env.FIELD_REPORT_EVENING || '19:00' }
  setInterval(() => {
    const hm = new Date().toLocaleTimeString('en-GB', { timeZone: TZ, hour: '2-digit', minute: '2-digit', hour12: false })
    for (const when of ['morning', 'evening'] as When[]) {
      const key = todayKey() + ':' + when
      if (hm === at[when] && !done.has(key)) {
        done.add(key)
        sendFieldReport(when).then((r) => console.log('[field report]', when, JSON.stringify(r))).catch((e) => console.log('[field report] failed', e?.message))
      }
    }
  }, 60_000).unref?.()
}
