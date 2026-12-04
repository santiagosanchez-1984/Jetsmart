// Revisión automática (GitHub Actions, cada 12 hs): hace lo mismo que «Revisar Gmail» y, si hubo algo nuevo,
// manda un mail a tu propia casilla de Gmail con el resumen. Si no hubo nada, no manda nada.
// Requiere el header "Authorization: Bearer <CRON_SECRET>". Con ?simular=1 no escribe ni manda: devuelve lo que mandaría.
const crypto = require('crypto');
const { getGmailClient } = require('../lib/gmail');
const { enviarMail } = require('../lib/alertas');

function cronAutorizado(req) {
  const secreto = process.env.CRON_SECRET;
  const h = (req.headers && req.headers.authorization) || '';
  if (!secreto || !h.startsWith('Bearer ')) return false;
  const a = Buffer.from(h.slice(7)), b = Buffer.from(secreto);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// Llama a otra función de la app como si fuera la app logueada (sesión firmada con AUTH_SECRET, válida 10 min).
function llamar(archivo, query, body) {
  const exp = String(Date.now() + 600e3);
  const cookie = 'vuelos_session=' + exp + '.' + crypto.createHmac('sha256', process.env.AUTH_SECRET).update(exp).digest('hex');
  return new Promise((ok, mal) => {
    const res = { _c: 200, setHeader() {}, status(c) { this._c = c; return this; }, end() { ok(null); },
      json(o) { if (this._c >= 400) mal(new Error((o && (o.error || o.msg)) || 'error ' + this._c)); else ok(o); } };
    Promise.resolve(require('./' + archivo)({ method: 'POST', query: query || {}, body: body || {}, headers: { cookie } }, res)).catch(mal);
  });
}

const esc = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

module.exports = async function(req, res) {
  if (!cronAutorizado(req)) return res.status(401).json({ error: 'No autorizado' });
  const simular = String((req.query || {}).simular || '') === '1';
  const q = simular ? { simular: '1' } : {};
  const r = {}, errores = [];
  const paso = async (k, archivo, query, body) => { try { r[k] = await llamar(archivo, query, body); } catch (e) { errores.push(k + ': ' + e.message); } };

  if (!simular) await paso('nuevas', 'importar-gmail');
  await paso('cambios', 'verificar-cambios-vuelos', q);
  await paso('devs', 'verificar-devoluciones', q);
  if (!simular) await paso('noEnt', 'mails-no-entendidos', {}, { escanear: true });
  await paso('horarios', 'verificar-horarios', q);

  // ── Qué hay para avisar ──
  const items = [];
  const nuevas = (r.nuevas && r.nuevas.added) || 0;
  if (nuevas) items.push('📥 <b>' + nuevas + (nuevas === 1 ? ' reserva nueva' : ' reservas nuevas') + '</b> cargada' + (nuevas === 1 ? '' : 's') + ' desde tu Gmail.');
  ((r.cambios && r.cambios.reservas) || []).forEach((x) => {
    const ev = (x.eventos || []).filter((e) => /JetSMART/.test(e.fuente || ''));
    const abrio = x.estadoAhora === 'Abierto' && x.estadoAntes !== 'Abierto';
    if (!ev.length && !abrio) return;
    items.push((abrio ? '🔓 <b>' + esc(x.codigo) + ' quedó ABIERTA</b>' : '✏️ <b>' + esc(x.codigo) + '</b>: JetSMART cambió el horario') +
      ev.map((e) => '<br>&nbsp;&nbsp;' + esc(e.tramo) + ': <s>' + esc(e.antes) + '</s> → <b>' + esc(e.ahora) + '</b>').join(''));
  });
  (Array.isArray(r.horarios) ? r.horarios : []).forEach((c) => {
    items.push((c.estado === 'Abierto' ? '🔓 <b>' + esc(c.codigo) + ' quedó ABIERTA</b>' : '✏️ <b>' + esc(c.codigo) + '</b>: cambió el horario') +
      '<br>&nbsp;&nbsp;' + (c.leg === 'IDA' ? 'Ida' : 'Vuelta') + ' ' + esc(c.fecha) + ' ' + esc(c.vuelo) + ': <s>' + esc(c.horaAntes) + '</s> → <b>' + esc(c.horaAhora) + '</b>');
  });
  ((r.devs && r.devs.reservas) || []).filter((x) => x.estadoAhora === 'Devuelto' && x.estadoAntes !== 'Devuelto')
    .forEach((x) => items.push('↩ <b>' + esc(x.codigo) + '</b> devuelta: ' + esc(x.devolucion.replace(/ · GC \d+/, ''))));
  const noEnt = (r.noEnt && r.noEnt.nuevos) || 0;
  if (noEnt) items.push('📭 <b>' + noEnt + (noEnt === 1 ? ' mail de JetSMART que no entendí' : ' mails de JetSMART que no entendí') + '</b>: miralos en la app y elegí qué hacer.');
  if (errores.length) items.push('⚠️ No pude completar todo: ' + esc(errores.join(' · ')));

  const html = '<div style="font-family:Arial,sans-serif;font-size:15px;color:#0f1b2d">' +
    '<h2 style="color:#0b2e59;margin:0 0 12px">✈️ Mis Vuelos: hubo novedades</h2>' +
    items.map((t) => '<p style="margin:0 0 12px;padding:10px 12px;background:#f4f7fb;border-radius:8px">' + t + '</p>').join('') +
    '<p><a href="https://vuelos.zetawap.com.ar" style="background:#e8590c;color:#fff;padding:10px 16px;border-radius:8px;text-decoration:none;font-weight:bold">Abrir Mis Vuelos</a></p>' +
    '<p style="color:#8a96a8;font-size:12px">Revisión automática de cada 12 horas. Si no hay novedades, no te llega nada.</p></div>';
  const asunto = '✈️ Mis Vuelos: ' + (items.some((t) => /ABIERTA/.test(t)) ? 'un vuelo quedó abierto' : items.length + (items.length === 1 ? ' novedad' : ' novedades'));

  let enviado = false, para = '';
  if (items.length && !simular) {
    try {
      para = (await (await getGmailClient()).users.getProfile({ userId: 'me' })).data.emailAddress;
      await enviarMail(para, asunto, html);
      enviado = true;
    } catch (e) { errores.push('mail: ' + e.message); }
  }
  res.status(errores.length && !items.length ? 500 : 200).json({ simulado: simular, novedades: items.length, enviado, asunto: items.length ? asunto : '', errores, ...(simular ? { html } : {}) });
};
