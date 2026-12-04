// «Para revisar»: cambios de JetSMART que la app detectó (hoja oculta "Novedades").
// Columnas: A fecha ISO | B código | C titular | D estado antes | E estado ahora | F detalle (JSON de eventos) | G visto (vacío o fecha)
const { SHEET_ID, getSheetGid } = require('./sheets');

const HOJA = 'Novedades';

async function asegurarHoja(sheets) {
  if ((await getSheetGid(sheets, SHEET_ID, HOJA)) !== null) return;
  await sheets.spreadsheets.batchUpdate({ spreadsheetId: SHEET_ID, requestBody: { requests: [
    { addSheet: { properties: { title: HOJA, hidden: true } } }] } });
}

/** items: [{ codigo, titular, estadoAntes, estadoAhora, eventos }] */
async function agregarNovedades(sheets, items) {
  if (!items.length) return;
  await asegurarHoja(sheets);
  const ahora = new Date().toISOString();
  await sheets.spreadsheets.values.append({
    spreadsheetId: SHEET_ID, range: HOJA + '!A:G', valueInputOption: 'RAW',
    requestBody: { values: items.map((n) => [ahora, n.codigo, n.titular || '', n.estadoAntes || '', n.estadoAhora || '', JSON.stringify(n.eventos || []), '']) },
  });
}

/** Las que todavía no marcaste como vistas (las más nuevas primero). */
async function listarNovedades(sheets, todas) {
  if ((await getSheetGid(sheets, SHEET_ID, HOJA)) === null) return [];
  const r = await sheets.spreadsheets.values.get({ spreadsheetId: SHEET_ID, range: HOJA + '!A1:G2000' });
  return (r.data.values || []).map((f, i) => ({ fila: i + 1, fecha: f[0], codigo: f[1], titular: f[2], estadoAntes: f[3], estadoAhora: f[4], eventos: safeJson(f[5]), visto: f[6] || '' }))
    .filter((n) => n.codigo && !/^anulado/.test(n.visto) && (todas || !n.visto)).reverse().slice(0, todas ? 2000 : 30);
}

async function marcarVista(sheets, fila) {
  const n = parseInt(fila, 10);
  if (!Number.isInteger(n) || n < 1) throw Object.assign(new Error('fila inválida'), { status: 400 });
  await sheets.spreadsheets.values.update({ spreadsheetId: SHEET_ID, range: `${HOJA}!G${n}`, valueInputOption: 'RAW', requestBody: { values: [[new Date().toISOString()]] } });
}

function safeJson(s) { try { return JSON.parse(s || '[]'); } catch (e) { return []; } }

module.exports = { agregarNovedades, listarNovedades, marcarVista };
