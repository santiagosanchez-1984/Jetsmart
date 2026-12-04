// «Verificar cambios en vuelos»: lee en tu Gmail los mails nuevos de cada reserva (confirmaciones de itinerario
// y modificaciones de JetSMART), actualiza los tramos y aplica la regla de «Abierto» (ver lib/reglaAbierto.js).
// No toca el estado salvo para dejarla «Abierto». ?simular=1 muestra qué haría sin escribir nada.
const cors = require('../lib/cors');
const { isAuthenticated } = require('../lib/auth');
const { getSheetsClient, SHEET_ID, getSheetGid } = require('../lib/sheets');
const { getGmailClient, mapConcurrencia, responderError, extraerHtml } = require('../lib/gmail');
const { aplicarMails, norm, textoCambio } = require('../lib/reglaAbierto');
const { agregarNovedades } = require('../lib/novedades');

const SHEET_VUELOS = 'Vuelos JetSMART';
const HOJA_PROCESADOS = 'MailsProcesados';
// Mails tuyos de JetSMART (asunto viejo «Confirmación Itinerario», nuevo «Confirmación de compra», en inglés «Purchase Confirmation»)
// + modificaciones que manda JetSMART.
const Q_MAILS = '((from:jetsmart@mg.jetsmart.com (subject:Itinerario OR subject:"Confirmación de compra" OR subject:"Purchase Confirmation")) OR from:contacto@ai.jetsmart.com)';

async function leerProcesados(sheets) {
  const gid = await getSheetGid(sheets, SHEET_ID, HOJA_PROCESADOS);
  if (gid === null) return null;
  const r = await sheets.spreadsheets.values.get({ spreadsheetId: SHEET_ID, range: HOJA_PROCESADOS + '!A1:A5000' });
  return new Set((r.data.values || []).map((f) => f[0]).filter(Boolean));
}

async function guardarProcesados(sheets, ids) {
  if (!ids.length) return;
  if ((await getSheetGid(sheets, SHEET_ID, HOJA_PROCESADOS)) === null) {
    await sheets.spreadsheets.batchUpdate({ spreadsheetId: SHEET_ID, requestBody: { requests: [
      { addSheet: { properties: { title: HOJA_PROCESADOS, hidden: true } } }] } });
  }
  await sheets.spreadsheets.values.append({
    spreadsheetId: SHEET_ID, range: HOJA_PROCESADOS + '!A:B', valueInputOption: 'RAW',
    requestBody: { values: ids.map((id) => [id, new Date().toISOString()]) },
  });
}

// Gmail limita consultas por minuto: si se pasa, espera y reintenta.
async function conReintento(fn) {
  for (let i = 0; ; i++) {
    try { return await fn(); } catch (e) {
      const cuota = /Quota exceeded|rateLimitExceeded|userRateLimitExceeded|Too Many Requests/i.test(String(e.message)) || e.code === 429;
      if (!cuota || i >= 5) throw e;
      await new Promise((r) => setTimeout(r, 2000 * 2 ** i));
    }
  }
}

async function mailsNuevos(gmail, codigo, procesados) {
  const r = await conReintento(() => gmail.users.messages.list({ userId: 'me', q: `${codigo} ${Q_MAILS}`, maxResults: 30 }));
  const ids = (r.data.messages || []).map((m) => m.id).filter((id) => !procesados.has(id));
  const mails = [];
  for (const id of ids) {
    const msg = await conReintento(() => gmail.users.messages.get({ userId: 'me', id, format: 'full' }));
    const from = ((msg.data.payload.headers || []).find((h) => h.name.toLowerCase() === 'from') || {}).value || '';
    mails.push({ id, ms: Number(msg.data.internalDate), tipo: /contacto@ai\.jetsmart\.com/i.test(from) ? 'modificacion' : 'itinerario', html: extraerHtml(msg.data.payload) });
  }
  return mails.sort((a, b) => a.ms - b.ms);
}

module.exports = async function(req, res) {
  cors(res);
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (!isAuthenticated(req)) return res.status(401).json({ error: 'No autenticado' });
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  const simular = String((req.query || {}).simular || '') === '1';

  try {
    const sheets = getSheetsClient();
    const resp = await sheets.spreadsheets.values.get({ spreadsheetId: SHEET_ID, range: `${SHEET_VUELOS}!A1:R500` });
    const filas = (resp.data.values || []).slice(1);
    const porCodigo = {};
    filas.forEach((f, i) => { const c = (f[0] || '').trim(); if (/^[A-Z0-9]{6}$/.test(c)) porCodigo[c] = { fila: i + 2, row: f }; });
    // ?codigo=XXXXXX revisa una sola reserva; con &todos=1 vuelve a leer también los mails ya procesados.
    const solo = String((req.query || {}).codigo || '').toUpperCase();
    const codigos = solo ? Object.keys(porCodigo).filter((c) => c === solo) : Object.keys(porCodigo);

    const procesados = String((req.query || {}).todos || '') === '1' ? new Set() : ((await leerProcesados(sheets)) || new Set());
    const gmail = await getGmailClient();
    const mailsPorCodigo = await mapConcurrencia(codigos, 3, (c) => mailsNuevos(gmail, c, procesados));

    const resultado = [];
    const data = [];
    const idsNuevos = [];
    codigos.forEach((codigo, i) => {
      const mails = mailsPorCodigo[i];
      mails.forEach((m) => idsNuevos.push(m.id));
      if (!mails.length) return;
      const { fila, row } = porCodigo[codigo];
      const r = aplicarMails(row, codigo, mails);
      for (let col = 1; col < 18; col++) {
        if (norm(r.row[col]) !== norm(row[col])) {
          data.push({ range: `${SHEET_VUELOS}!${String.fromCharCode(65 + col)}${fila}`, values: [[r.row[col] || '']] });
        }
      }
      const cambio = r.row[1] === 'Abierto' ? textoCambio(r.eventos) : '';
      if (cambio || (row[1] === 'Abierto' && r.row[1] !== 'Abierto')) data.push({ range: `${SHEET_VUELOS}!W${fila}`, values: [[cambio]] });
      if (r.eventos.length || r.row[1] !== row[1]) {
        resultado.push({ codigo, titular: row[3] || '', estadoAntes: row[1] || '', estadoAhora: r.row[1] || '', abre: r.abre, eventos: r.eventos, cambio });
      }
    });

    if (!simular) {
      // RAW: los valores ya vienen como deben guardarse (dd/mm/yyyy, HH:MM).
      if (data.length) await sheets.spreadsheets.values.batchUpdate({ spreadsheetId: SHEET_ID, requestBody: { valueInputOption: 'RAW', data } });
      await guardarProcesados(sheets, [...new Set(idsNuevos)]);
      // «Para revisar»: solo los cambios de JetSMART (no tus propias reprogramaciones).
      await agregarNovedades(sheets, resultado
        .map((r) => ({ ...r, eventos: r.eventos.filter((e) => /JetSMART/.test(e.fuente)) }))
        .filter((r) => r.eventos.length || (r.estadoAhora === 'Abierto' && r.estadoAntes !== 'Abierto')));
    }
    res.json({ simulado: simular, mailsLeidos: idsNuevos.length, celdas: simular ? data.map((d) => d.range.split('!')[1] + '=' + d.values[0][0]) : data.length, reservas: resultado });
  } catch (e) {
    responderError(res, e);
  }
};
