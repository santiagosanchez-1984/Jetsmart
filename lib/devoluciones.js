// Devoluciones de JetSMART: lee los mails y arma, por reserva, qué se devolvió (Gift Card o dinero), cuánto y cuándo.
// Mails que manda JetSMART:
//   «Tu devolución con Gift Card ha sido realizada» (noreply@vuelasmart.cl) → trae reserva, código Gift Card y monto.
//   «JetSMART ha realizado tu devolución» (noreply@vuelasmart.cl)            → devolución en dinero.
//   «Confirmación de solicitud de devolución…» (sender@mret.jetsmart.com)     → pedida, falta confirmar / procesar.
// En la planilla se guarda en la columna V («Devolución») como texto legible, separado por « · ».
const { extraerHtml, conReintento, mapConcurrencia } = require('./gmail');
const { htmlATexto } = require('./reglaAbierto');

const Q_DEVOLUCIONES = '(from:noreply@vuelasmart.cl OR from:sender@mret.jetsmart.com) devolución';

function fechaDmy(ms) {
  const d = new Date(ms - 3 * 3600e3); // hora Argentina
  return String(d.getUTCDate()).padStart(2, '0') + '/' + String(d.getUTCMonth() + 1).padStart(2, '0') + '/' + d.getUTCFullYear();
}

/** De un mail → { codigo, tipo:'giftcard'|'dinero'|'solicitada', monto, moneda, giftcard, fecha, ms } o null. */
function parsearDevolucion(asunto, html, ms) {
  const t = htmlATexto(html || '').replace(/\s+/g, ' ');
  const cod = (t.match(/reserva\s+([A-Z0-9]{6})\b/i) || asunto.match(/\b([A-Z0-9]{6})\b/) || [])[1];
  if (!cod) return null;
  let tipo;
  if (/Gift ?Card ha sido realizada/i.test(asunto)) tipo = 'giftcard';
  else if (/ha realizado tu devoluci/i.test(asunto)) tipo = 'dinero';
  else if (/solicitud de devoluci/i.test(asunto)) tipo = 'solicitada';
  else return null;
  const m = t.match(/Monto\s*:?\s*(?:[A-Z]{3}\s*)?\$?\s*([\d.,]+)\s*([A-Z]{3})?/i) || t.match(/([A-Z]{3})\s*\$\s*([\d.,]+)/);
  let monto = '', moneda = '';
  if (m) { if (/^[A-Z]{3}$/.test(m[1])) { moneda = m[1]; monto = m[2]; } else { monto = m[1]; moneda = m[2] || ''; } }
  const gc = (t.match(/c[oó]digo Gift ?Card es\s*(\d{8,})/i) || [])[1] || '';
  return { codigo: cod.toUpperCase(), tipo, monto, moneda, giftcard: gc, fecha: fechaDmy(ms), ms };
}

/** Texto para la columna V. */
function textoDevolucion(d) {
  const partes = [d.tipo === 'giftcard' ? 'Gift Card' : d.tipo === 'dinero' ? 'Dinero' : 'Solicitada'];
  if (d.monto) partes.push(d.monto + (d.moneda ? ' ' + d.moneda : ''));
  partes.push(d.fecha);
  if (d.giftcard) partes.push('GC ' + d.giftcard);
  return partes.join(' · ');
}

/** Lee todos los mails de devolución y devuelve un mapa codigo → la más «fuerte» (realizada gana a solicitada; la más nueva). */
async function buscarDevoluciones(gmail) {
  const ids = [];
  let pageToken;
  do {
    const r = await conReintento(() => gmail.users.messages.list({ userId: 'me', q: Q_DEVOLUCIONES, maxResults: 100, pageToken }));
    ids.push(...(r.data.messages || []).map((m) => m.id));
    pageToken = r.data.nextPageToken;
  } while (pageToken && ids.length < 300);
  const lista = await mapConcurrencia(ids, 3, async (id) => {
    const msg = await conReintento(() => gmail.users.messages.get({ userId: 'me', id, format: 'full' }));
    const asunto = ((msg.data.payload.headers || []).find((h) => h.name.toLowerCase() === 'subject') || {}).value || '';
    return parsearDevolucion(asunto, extraerHtml(msg.data.payload) || msg.data.snippet, Number(msg.data.internalDate));
  });
  const porCodigo = {};
  for (const d of lista.filter(Boolean)) {
    const prev = porCodigo[d.codigo];
    const peso = (x) => (x.tipo === 'solicitada' ? 0 : 1);
    if (!prev || peso(d) > peso(prev) || (peso(d) === peso(prev) && d.ms > prev.ms)) porCodigo[d.codigo] = d;
  }
  return porCodigo;
}

module.exports = { Q_DEVOLUCIONES, parsearDevolucion, textoDevolucion, buscarDevoluciones };
