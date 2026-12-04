// «Mails que no entendí»: revisa los mails de JetSMART (no promociones) y prueba si la app sabe leerlos.
// Los que no, quedan en la hoja oculta "NoEntendidos" para que Santiago los vea y la app se pueda mejorar.
// Aprende: si marcás un tipo de mail como «No importa», los mails con ese mismo asunto ya no se muestran.
//
// Hoja "NoEntendidos": A fecha mail ISO | B id Gmail | C de | D asunto | E código reserva | F motivo | G estado (''|'visto'|'ignorar') | H patrón
// Hoja "MailsClasificados": A id Gmail (todos los ya revisados, entendidos o no, para no volver a leerlos)
const { SHEET_ID, getSheetGid } = require('./sheets');
const { extraerHtml, conReintento, mapConcurrencia } = require('./gmail');
const { parsearConfirmacion } = require('./jetsmart');
const { htmlATexto, parsearModificacionTramos, parsearModificacionCampos } = require('./reglaAbierto');
const { parsearDevolucion } = require('./devoluciones');

const HOJA = 'NoEntendidos', HOJA_IDS = 'MailsClasificados';
const Q = '(from:jetsmart.com OR from:vuelasmart.cl) -from:marketing.jetsmart.com newer_than:60d';

// Mails informativos que no cambian nada de tus reservas.
const INFORMATIVOS = [
  /queda poco para tu viaje/i, /complet(ar|a) tu informaci[oó]n/i, /check.?in/i, /tarjeta de embarque|boarding pass/i,
  /encuesta|cu[eé]ntanos|tu opini[oó]n/i, /bienvenid/i, /recordatorio/i, /c[oó]digo de verificaci[oó]n|verification code/i,
  /informaci[oó]n sobre el proceso de devoluci[oó]n/i, /a[uú]n no has confirmado tu solicitud/i, /newsletter/i,
  /espera tu respuesta/i, /prep[aá]rate para tu viaje/i,
];

/** Patrón de un asunto (sin códigos ni números), para «aprender» los que no importan. */
function patron(asunto) {
  return String(asunto || '').replace(/^(re|fwd?|rv):\s*/i, '').replace(/\b[A-Z0-9]{6}\b/g, '#').replace(/\d+/g, '#').replace(/\s+/g, ' ').trim().toLowerCase();
}

/** ¿La app entiende este mail? → { ok, tipo } o { ok:false, motivo } */
function entender(de, asunto, html, ms) {
  const texto = htmlATexto(html || '').replace(/\s+/g, ' ');
  if (INFORMATIVOS.some((r) => r.test(asunto))) return { ok: true, tipo: 'informativo' };
  if (/Itinerario|Confirmaci[oó]n de compra|Purchase Confirmation/i.test(asunto) && /jetsmart@mg\.jetsmart\.com/i.test(de)) {
    if (parsearConfirmacion(html || '')) return { ok: true, tipo: 'compra' };
    if (!/Hora de salida|Time of departure/i.test(html || '')) return { ok: true, tipo: 'compra de extras (sin vuelos)' };
    return { ok: false, motivo: 'Compra o cambio tuyo que no pude leer (formato nuevo)' };
  }
  if (/contacto@ai\.jetsmart\.com/i.test(de)) {
    if (parsearModificacionTramos(texto).length || parsearModificacionCampos(texto)) return { ok: true, tipo: 'modificación de JetSMART' };
    return { ok: false, motivo: 'Cambio de JetSMART que no pude leer' };
  }
  if (/devoluci[oó]n/i.test(asunto)) {
    if (parsearDevolucion(asunto, html, ms)) return { ok: true, tipo: 'devolución' };
    return { ok: false, motivo: 'Devolución que no pude leer' };
  }
  if (/reprogramad|cambio de (horario|itinerario)|modificaci[oó]n/i.test(asunto)) return { ok: false, motivo: 'JetSMART cambió un vuelo y este tipo de aviso todavía no lo sé leer' };
  if (/cancelad/i.test(asunto)) return { ok: false, motivo: 'Posible cancelación: todavía no la sé leer' };
  return { ok: false, motivo: 'Tipo de mail nuevo de JetSMART' };
}

async function asegurarHoja(sheets, titulo) {
  if ((await getSheetGid(sheets, SHEET_ID, titulo)) !== null) return;
  await sheets.spreadsheets.batchUpdate({ spreadsheetId: SHEET_ID, requestBody: { requests: [{ addSheet: { properties: { title: titulo, hidden: true } } }] } });
}

async function leerTodo(sheets) {
  await asegurarHoja(sheets, HOJA);
  await asegurarHoja(sheets, HOJA_IDS);
  const [a, b] = await Promise.all([
    sheets.spreadsheets.values.get({ spreadsheetId: SHEET_ID, range: HOJA + '!A1:H3000' }),
    sheets.spreadsheets.values.get({ spreadsheetId: SHEET_ID, range: HOJA_IDS + '!A1:A20000' }),
  ]);
  const filas = (a.data.values || []).map((f, i) => ({ fila: i + 1, fecha: f[0], id: f[1], de: f[2], asunto: f[3], codigo: f[4], motivo: f[5], estado: f[6] || '', patron: f[7] || '' }));
  const ids = new Set((b.data.values || []).map((f) => f[0]));
  return { filas, ids };
}

/** Revisa los mails nuevos. Devuelve cuántos nuevos no entendió. */
async function escanear(sheets, gmail) {
  const { filas, ids } = await leerTodo(sheets);
  const ignorados = new Set(filas.filter((f) => f.estado === 'ignorar').map((f) => f.patron));
  const lista = [];
  let pageToken;
  do {
    const r = await conReintento(() => gmail.users.messages.list({ userId: 'me', q: Q, maxResults: 100, pageToken }));
    lista.push(...(r.data.messages || []).map((m) => m.id).filter((id) => !ids.has(id)));
    pageToken = r.data.nextPageToken;
  } while (pageToken && lista.length < 300);
  if (!lista.length) return { revisados: 0, nuevos: 0 };

  const res = await mapConcurrencia(lista, 3, async (id) => {
    const msg = await conReintento(() => gmail.users.messages.get({ userId: 'me', id, format: 'full' }));
    const hs = Object.fromEntries((msg.data.payload.headers || []).map((h) => [h.name.toLowerCase(), h.value]));
    const de = hs.from || '', asunto = hs.subject || '', ms = Number(msg.data.internalDate);
    const html = extraerHtml(msg.data.payload) || msg.data.snippet || '';
    const e = entender(de, asunto, html, ms);
    const pat = patron(asunto);
    if (e.ok || ignorados.has(pat)) return { id };
    const cod = (htmlATexto(html).match(/\b(?=[A-Z0-9]{6}\b)(?=[A-Z0-9]*\d)(?=[A-Z0-9]*[A-Z])[A-Z0-9]{6}\b/) || [''])[0];
    return { id, fila: [new Date(ms).toISOString(), id, de.replace(/"/g, ''), asunto, cod, e.motivo, '', pat] };
  });
  const nuevas = res.filter((r) => r.fila).map((r) => r.fila);
  if (nuevas.length) await sheets.spreadsheets.values.append({ spreadsheetId: SHEET_ID, range: HOJA + '!A:H', valueInputOption: 'RAW', requestBody: { values: nuevas } });
  await sheets.spreadsheets.values.append({ spreadsheetId: SHEET_ID, range: HOJA_IDS + '!A:A', valueInputOption: 'RAW', requestBody: { values: lista.map((id) => [id]) } });
  return { revisados: lista.length, nuevos: nuevas.length };
}

/** Los pendientes de ver (más nuevos primero). */
async function listar(sheets) {
  const { filas } = await leerTodo(sheets);
  const ignorados = new Set(filas.filter((f) => f.estado === 'ignorar').map((f) => f.patron));
  return filas.filter((f) => f.id && !f.estado && !ignorados.has(f.patron)).sort((a, b) => (a.fecha < b.fecha ? 1 : -1)).slice(0, 30);
}

/** accion: 'visto' (ya lo revisé) | 'ignorar' (no me muestres más mails como este) */
async function marcar(sheets, fila, accion) {
  const n = parseInt(fila, 10);
  if (!Number.isInteger(n) || n < 1 || !['visto', 'ignorar'].includes(accion)) throw Object.assign(new Error('datos inválidos'), { status: 400 });
  await sheets.spreadsheets.values.update({ spreadsheetId: SHEET_ID, range: `${HOJA}!G${n}`, valueInputOption: 'RAW', requestBody: { values: [[accion]] } });
}

module.exports = { entender, patron, escanear, listar, marcar };
