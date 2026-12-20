// Email notifications for the Cloudflare Worker via Gmail SMTP (worker-mailer).
//
// Contract every function keeps:
//   - never throws: a notification problem must never undo or hide a saved booking
//   - returns { status, sent } where status is 'not_configured' | 'sent' | 'partial' | 'failed'
//     and sent lists who actually received it ('team', 'customer').

export const NOT_CONFIGURED = Object.freeze({ status: 'not_configured', sent: [] });

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const inr = n => '₹' + Math.round(Number(n) || 0).toLocaleString('en-IN');

function dayLabel(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(iso || ''));
  if (!m) return String(iso || '');
  return `${Number(m[3])} ${MONTHS[Number(m[2]) - 1] || m[2]} ${m[1]}`;
}

function slotLabel(hm) {
  const m = /^(\d{2}):(\d{2})$/.exec(String(hm || ''));
  if (!m) return String(hm || '');
  const h = Number(m[1]);
  const ap = h >= 12 ? 'pm' : 'am';
  const h12 = h % 12 || 12;
  return `${h12}:${m[2]} ${ap}`;
}

function smtpConfig(env) {
  const pass = String((env && env.SMTP_PASS) || '').replace(/\s+/g, '').trim();
  const user = String((env && env.SMTP_USER) || 'healthylifepathlabs@gmail.com').trim();
  const host = String((env && env.SMTP_HOST) || 'smtp.gmail.com').trim();
  const port = Number((env && env.SMTP_PORT) || 465) || 465;
  const secure = String((env && env.SMTP_SECURE) || 'true') !== 'false';
  const mailName = String((env && env.MAIL_NAME) || 'HealthyLife Labs').trim();
  const teamTo = String((env && env.BOOKINGS_EMAIL_TO) || '')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean);
  const contactPhone = String((env && env.CONTACT_PHONE) || '+91 72497 03817').trim();
  return { host, port, secure, user, pass, mailName, teamTo, contactPhone };
}

export function emailConfigured(env) {
  const c = smtpConfig(env);
  return Boolean(c.pass && c.user && c.host);
}

async function openMailer(c) {
  const { WorkerMailer } = await import('worker-mailer');
  return WorkerMailer.connect({
    host: c.host,
    port: c.port,
    secure: c.secure,
    credentials: { username: c.user, password: c.pass },
    authType: 'plain',
    socketTimeoutMs: 12000,
    responseTimeoutMs: 12000
  });
}

function bookingHtml(b, c, forTeam) {
  const p = b.patient;
  const details = [
    ['Patient', `${p.name} (${p.age} yrs, ${p.gender})`],
    ...(p.height || p.weight ? [['Measurements', [p.height ? `${p.height} cm` : '', p.weight ? `${p.weight} kg` : ''].filter(Boolean).join(' · ')]] : []),
    ['Date', dayLabel(b.day)],
    ['Time', slotLabel(b.slot)],
    ['Collection', b.mode === 'home' ? 'Home collection' : 'Lab visit'],
    ...(b.mode === 'home' && b.addr ? [['Address', `${b.addr.line}${b.addr.land ? ', near ' + b.addr.land : ''} — ${b.addr.pin}`]] : []),
    ['Mobile', p.phone],
    ...(forTeam ? [['Email', p.email || '—']] : []),
    ['Payment', `${inr(b.total)} payable at collection`]
  ];
  const rows = details.map(([k, v]) => `<tr><td style="padding:8px 14px 8px 0;color:#6D787D;white-space:nowrap;border-bottom:1px solid #EAEAEA">${esc(k)}</td><td style="padding:8px 0;color:#253858;font-weight:600;border-bottom:1px solid #EAEAEA">${esc(v)}</td></tr>`).join('');
  const tests = (b.tests || []).map(t => `<tr><td style="padding:7px 14px 7px 0;color:#323232">${esc(t.name)}</td><td style="padding:7px 0;text-align:right;color:#6D787D;white-space:nowrap">${inr(t.price)}</td></tr>`).join('');
  const title = forTeam ? 'New booking' : 'Appointment confirmed';
  const intro = forTeam
    ? 'Payment is to be collected at sample collection.'
    : `Dear ${p.name}, your appointment with ${c.mailName} is confirmed. Please keep your Booking ID handy at sample collection.`;
  return `<!doctype html><html><body style="margin:0;padding:24px 12px;background:#F8F9FA;font-family:'Segoe UI',Roboto,Arial,sans-serif">
<div style="max-width:580px;margin:0 auto;background:#FFFFFF;border-radius:16px;overflow:hidden;border:1px solid #EAEAEA">
  <div style="background:#00A0A8;padding:20px 26px;color:#FFFFFF">
    <div style="font-size:21px;font-weight:800">${esc(c.mailName)}</div>
    <div style="font-size:13px;opacity:.92;margin-top:2px">Jahan har boond kuch kehti hai.</div>
  </div>
  <div style="padding:26px">
    <h1 style="margin:0 0 8px;font-size:22px;color:#253858">${esc(title)}</h1>
    <p style="margin:0 0 18px;color:#393939;font-size:14.5px;line-height:1.55">${esc(intro)}</p>
    <div style="border:2px dashed #00A0A8;border-radius:12px;padding:14px;text-align:center;background:#EFFBFB">
      <div style="font-size:11px;letter-spacing:2px;text-transform:uppercase;color:#007076;font-weight:700">Booking ID</div>
      <div style="font-size:24px;font-weight:800;color:#253858;margin-top:4px;font-family:Consolas,monospace">${esc(b.id)}</div>
      <div style="font-size:13px;color:#6D787D;margin-top:4px">${esc(dayLabel(b.day))} &middot; ${esc(slotLabel(b.slot))}</div>
    </div>
    <table style="width:100%;border-collapse:collapse;font-size:14px;margin-top:16px">${rows}</table>
    <div style="margin:22px 0 6px;font-size:11.5px;letter-spacing:1.6px;text-transform:uppercase;color:#6D787D;font-weight:700">Tests</div>
    <table style="width:100%;border-collapse:collapse;font-size:14px">${tests}
      ${b.discount ? `<tr><td style="padding:9px 14px 0 0;border-top:1px solid #EAEAEA;color:#6D787D">Price</td><td style="padding:9px 0 0;border-top:1px solid #EAEAEA;text-align:right;color:#6D787D">${inr(b.subtotal)}</td></tr>
      <tr><td style="padding:4px 14px 6px 0;color:#007076;font-weight:600">${b.discountPercent}% off</td><td style="padding:4px 0 6px;text-align:right;color:#007076;font-weight:600">-${inr(b.discount)}</td></tr>` : ''}
      <tr><td style="padding:9px 14px 0 0;border-top:1px solid #EAEAEA;font-weight:800;font-size:15.5px;color:#253858">Payable at collection</td><td style="padding:9px 0 0;border-top:1px solid #EAEAEA;text-align:right;font-weight:800;font-size:15.5px;color:#253858">${inr(b.total)}</td></tr>
    </table>
    ${forTeam ? '' : `<p style="margin:18px 0 0;font-size:13.5px;color:#6D787D">Questions or need to reschedule? Call or WhatsApp us on <b>${esc(c.contactPhone)}</b>.</p>`}
  </div>
</div></body></html>`;
}

function bookingText(b, c, forTeam) {
  const p = b.patient;
  return [
    forTeam ? 'New booking' : `Appointment confirmed — ${c.mailName}`,
    '',
    `Booking ID: ${b.id}`,
    `Patient: ${p.name} (${p.age} yrs, ${p.gender})`,
    ...(p.height || p.weight ? [`Measurements: ${[p.height ? `${p.height} cm` : '', p.weight ? `${p.weight} kg` : ''].filter(Boolean).join(' · ')}`] : []),
    `Date: ${dayLabel(b.day)}`,
    `Time: ${slotLabel(b.slot)}`,
    `Collection: ${b.mode === 'home' ? 'Home collection' : 'Lab visit'}`,
    ...(b.mode === 'home' && b.addr ? [`Address: ${b.addr.line}${b.addr.land ? ', near ' + b.addr.land : ''} — ${b.addr.pin}`] : []),
    `Mobile: ${p.phone}`,
    ...(forTeam && p.email ? [`Email: ${p.email}`] : []),
    '',
    'Tests:',
    ...(b.tests || []).map(t => `- ${t.name}: ${inr(t.price)}`),
    `Payable at collection: ${inr(b.total)}`
  ].join('\n');
}

function cancelHtml(row, c, forTeam) {
  const note = row.cancel_note ? ` — ${row.cancel_note}` : '';
  return `<!doctype html><html><body style="margin:0;padding:24px 12px;background:#F8F9FA;font-family:'Segoe UI',Roboto,Arial,sans-serif">
<div style="max-width:560px;margin:0 auto;background:#FFFFFF;border-radius:16px;overflow:hidden;border:1px solid #EAEAEA">
  <div style="background:#F16948;padding:18px 24px;color:#FFFFFF">
    <div style="font-size:20px;font-weight:800">${esc(c.mailName)}</div>
    <div style="font-size:13px;opacity:.92">Booking cancelled</div>
  </div>
  <div style="padding:24px;color:#323232;font-size:14.5px;line-height:1.6">
    <p>${forTeam ? 'A booking has been cancelled on the website.' : `Dear ${esc(row.patient_name)}, your booking has been cancelled.`}</p>
    <p style="margin-top:12px"><b>Booking ID:</b> ${esc(row.id)}<br>
    <b>Patient:</b> ${esc(row.patient_name)} (${esc(row.patient_phone)})<br>
    <b>Slot:</b> ${esc(dayLabel(row.appointment_day))} · ${esc(slotLabel(row.appointment_slot))}<br>
    <b>Reason:</b> ${esc(row.cancel_reason)}${esc(note)}</p>
  </div>
</div></body></html>`;
}

function cancelText(row) {
  return [
    `Booking cancelled: ${row.id}`,
    `Patient: ${row.patient_name} (${row.patient_phone})`,
    `Slot: ${dayLabel(row.appointment_day)} · ${slotLabel(row.appointment_slot)}`,
    `Reason: ${row.cancel_reason}${row.cancel_note ? ' — ' + row.cancel_note : ''}`
  ].join('\n');
}

async function dispatchTasks(env, tasks) {
  if (!emailConfigured(env)) return NOT_CONFIGURED;
  if (!tasks.length) return { status: 'sent', sent: [] };
  const c = smtpConfig(env);
  const sent = [];
  let failed = 0;
  let mailer;
  try {
    mailer = await openMailer(c);
    for (const t of tasks) {
      try {
        await mailer.send({
          from: { name: c.mailName, email: c.user },
          to: t.to,
          reply: t.reply,
          subject: t.subject,
          text: t.text,
          html: t.html
        });
        sent.push(t.who);
      } catch (err) {
        failed++;
        console.error('[mail]', t.who, err && err.message ? err.message : String(err));
      }
    }
  } catch (err) {
    failed += tasks.length - sent.length;
    console.error('[mail] connect', err && err.message ? err.message : String(err));
  } finally {
    if (mailer) {
      try { await mailer.close(); } catch (_) {}
    }
  }
  const status = sent.length === 0 ? 'failed' : failed > 0 ? 'partial' : 'sent';
  return { status, sent };
}

export async function notifyBooking(env, booking) {
  if (!emailConfigured(env)) return NOT_CONFIGURED;
  const c = smtpConfig(env);
  const slot = `${dayLabel(booking.day)}, ${slotLabel(booking.slot)}`;
  const tasks = [];
  if (c.teamTo.length) {
    tasks.push({
      who: 'team',
      to: c.teamTo,
      reply: booking.patient.email || undefined,
      subject: `New booking ${booking.id} — ${booking.patient.name}, ${slot}`,
      text: bookingText(booking, c, true),
      html: bookingHtml(booking, c, true)
    });
  }
  if (booking.patient && booking.patient.email) {
    tasks.push({
      who: 'customer',
      to: { name: booking.patient.name, email: booking.patient.email },
      reply: c.teamTo[0] || c.user,
      subject: `Appointment confirmed — ${booking.id} · ${slot} | ${c.mailName}`,
      text: bookingText(booking, c, false),
      html: bookingHtml(booking, c, false)
    });
  }
  return dispatchTasks(env, tasks);
}

export async function notifyCancellation(env, row) {
  if (!emailConfigured(env)) return NOT_CONFIGURED;
  const c = smtpConfig(env);
  const slot = `${dayLabel(row.appointment_day)}, ${slotLabel(row.appointment_slot)}`;
  const tasks = [];
  if (c.teamTo.length) {
    tasks.push({
      who: 'team',
      to: c.teamTo,
      reply: row.patient_email || undefined,
      subject: `Booking cancelled ${row.id} — ${row.patient_name}, ${slot}`,
      text: cancelText(row),
      html: cancelHtml(row, c, true)
    });
  }
  if (row.patient_email) {
    tasks.push({
      who: 'customer',
      to: { name: row.patient_name, email: row.patient_email },
      reply: c.teamTo[0] || c.user,
      subject: `Booking cancelled — ${row.id} | ${c.mailName}`,
      text: cancelText(row),
      html: cancelHtml(row, c, false)
    });
  }
  return dispatchTasks(env, tasks);
}

export async function notifyCallback(env, cb) {
  if (!emailConfigured(env)) return NOT_CONFIGURED;
  const c = smtpConfig(env);
  if (!c.teamTo.length) return { status: 'failed', sent: [] };
  const text = [
    `Call back request (${cb.id})`,
    `Type: ${cb.kindLabel || cb.kind}`,
    `Phone: ${cb.phone}`,
    ...(cb.name ? [`Name: ${cb.name}`] : []),
    `Requested at: ${cb.at}`
  ].join('\n');
  const html = `<div style="font-family:Arial,sans-serif;font-size:14.5px;color:#253858;line-height:1.6">
    <h2 style="margin:0 0 10px;color:#007076">Call back request (${esc(cb.id)})</h2>
    <p><b>Type:</b> ${esc(cb.kindLabel || cb.kind)}<br>
    <b>Phone:</b> ${esc(cb.phone)}<br>
    ${cb.name ? `<b>Name:</b> ${esc(cb.name)}<br>` : ''}
    <b>Requested at:</b> ${esc(cb.at)}</p>
  </div>`;
  return dispatchTasks(env, [{
    who: 'team',
    to: c.teamTo,
    subject: `Call back request — ${cb.phone}${cb.name ? ` (${cb.name})` : ''}`,
    text,
    html
  }]);
}
