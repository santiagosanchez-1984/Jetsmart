// Busca en Gmail las devoluciones de JetSMART y las registra en la planilla:
//   columna V «Devolución» = «Gift Card · 176873 ARS · 27/11/2026 · GC 1548…» (o «Dinero …» / «Solicitada …»)
//   estado → «Devuelto» cuando la devolución ya se hizo (salvo reservas marcadas «Tomado»: esas solo se anotan).
// POST. Con ?simular=1 no escribe nada (sirve para revisar antes).
const cors = require('../lib/cors');
const { isAuthenticated } = require('../lib/auth');
const { getSheetsClient, SHEET_ID } = require('../lib/sheets');
const { getGmailClient, responderError } = require('../lib/gmail');
const { buscarDevoluciones, textoDevolucion } = require('../lib/devoluciones');
const { agregarNovedades } = require('../lib/novedades');

const HOJA = 'Vuelos JetSMART';

module.exports = async function(req, res) {
  cors(res);
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (!isAuthenticated(req)) return res.status(401).json({ error: 'No autenticado' });
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  const simular = req.query && req.query.simular === '1';

  try {
    const sheets = getSheetsClient();
    const gmail = await getGmailClient();
    const [devs, hoja] = await Promise.all([
      buscarDevoluciones(gmail),
      sheets.spreadsheets.values.get({ spreadsheetId: SHEET_ID, range: `${HOJA}!A1:V500` }),
    ]);
    const filas = hoja.data.values || [];
    const datos = [];
    const resultado = [];
    const novedades = [];
    if (!simular && (filas[0] || [])[21] !== 'Devolución') datos.push({ range: `${HOJA}!V1`, values: [['Devolución']] });

    filas.forEach((f, i) => {
      if (i === 0) return;
      const codigo = (f[0] || '').trim();
      const d = devs[codigo];
      if (!d) return;
      const texto = textoDevolucion(d);
      const antes = (f[21] || '').trim();
      const estado = (f[1] || '').trim();
      const hecha = d.tipo !== 'solicitada';
      let estadoNuevo = estado;
      if (hecha && estado !== 'Devuelto' && estado !== 'Tomado') estadoNuevo = 'Devuelto';
      // No pisar una devolución ya hecha con una «solicitada» más vieja.
      const escribirTexto = texto !== antes && !(d.tipo === 'solicitada' && /^(Gift Card|Dinero)/.test(antes));
      if (!escribirTexto && estadoNuevo === estado) return;
      const fila = i + 1;
      if (escribirTexto) datos.push({ range: `${HOJA}!V${fila}`, values: [[texto]] });
      if (estadoNuevo !== estado) {
        datos.push({ range: `${HOJA}!B${fila}`, values: [[estadoNuevo]] });
        novedades.push({ codigo, titular: f[3] || '', estadoAntes: estado, estadoAhora: estadoNuevo, eventos: [{ tipo: 'devolucion', detalle: texto }] });
      }
      resultado.push({ codigo, estadoAntes: estado, estadoAhora: estadoNuevo, devolucion: texto, aviso: hecha && estado === 'Tomado' ? 'Figura como volada: revisá si fue devolución de tasas' : '' });
    });

    const sinReserva = Object.values(devs).filter((d) => !filas.some((f) => (f[0] || '').trim() === d.codigo)).map((d) => ({ codigo: d.codigo, devolucion: textoDevolucion(d) }));

    if (!simular && datos.length) {
      await sheets.spreadsheets.values.batchUpdate({ spreadsheetId: SHEET_ID, requestBody: { valueInputOption: 'RAW', data: datos } });
      await agregarNovedades(sheets, novedades);
    }
    res.json({ simulado: simular, reservas: resultado, sinReserva });
  } catch (e) {
    responderError(res, e);
  }
};
