const cors = require('../lib/cors');
const { isAuthenticated } = require('../lib/auth');
const { getSheetsClient, SHEET_ID } = require('../lib/sheets');
const { abre } = require('../lib/reglaAbierto');
const { agregarNovedades } = require('../lib/novedades');
const { dmyAiso, isoDmy, ciudadAIata, padHora, diffMinutos, fetchDisponibilidad, getHoy } = require('../lib/jetsmart');

const SHEET_VUELOS = 'Vuelos JetSMART';

module.exports = async function(req, res) {
  cors(res);
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (!isAuthenticated(req)) return res.status(401).json({ error: 'No autenticado' });
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  try {
    const sheets = getSheetsClient();
    const resp = await sheets.spreadsheets.values.get({
      spreadsheetId: SHEET_ID,
      range: `${SHEET_VUELOS}!A1:R500`,
    });
    const data  = resp.data.values || [];
    const filaDe = {};
    data.forEach((r, i) => { if (i > 0 && r[0]) filaDe[r[0]] = i + 1; });
    const solo = String((req.query || {}).codigo || '').toUpperCase(); // ?codigo=XXXXXX → una sola reserva
    const filas = data.slice(1).filter(r => r[0] && /^[A-Z0-9]{6}$/.test(r[0]) && (!solo || r[0] === solo));
    const hoy   = getHoy();

    const aChequear = [];
    filas.forEach(f => {
      const est = (f[1] || '').trim();
      if (est === 'Tomado' || est === 'Abierto' || est === 'Perdido' || est === 'Devuelto') return;
      const fechaIda    = dmyAiso(f[6]);
      const fechaVuelta = dmyAiso(f[12]);
      if (fechaIda && fechaIda >= hoy && f[7]) {
        aChequear.push({ fila: filaDe[f[0]], codigo: f[0], leg: 'IDA', vuelo: f[7], origen: ciudadAIata(f[8]),
                         fecha: fechaIda, horaGuardada: padHora(f[9]) });
      }
      if (fechaVuelta && fechaVuelta >= hoy && f[13]) {
        aChequear.push({ fila: filaDe[f[0]], codigo: f[0], leg: 'VUELTA', vuelo: f[13], origen: ciudadAIata(f[14]),
                         fecha: fechaVuelta, horaGuardada: padHora(f[15]) });
      }
    });

    const cacheDisp = {};
    const cambios   = [];
    const abrir     = {};
    for (const item of aChequear) {
      const clave = item.origen + '|' + item.fecha; // un pedido chico por origen y día
      if (!cacheDisp[clave]) cacheDisp[clave] = await fetchDisponibilidad(item.origen, item.fecha);
      const vuelos = cacheDisp[clave];
      const enc = vuelos.find(v => v.fn === item.vuelo && v.fecha === item.fecha);
      if (enc && enc.hora !== item.horaGuardada) {
        const diff = diffMinutos(item.horaGuardada, enc.hora);
        cambios.push({
          codigo: item.codigo, leg: item.leg, vuelo: item.vuelo, fecha: isoDmy(item.fecha),
          horaAntes: item.horaGuardada, horaAhora: enc.hora, diff,
          estado: abre(diff) ? 'Abierto' : 'No abierto',
        });
        if (abre(diff)) abrir[item.fila] = true;
      }
    }

    if (String((req.query || {}).simular || '') === '1') return res.json(cambios); // ?simular=1: no escribe nada

    // «Para revisar»: los tramos que JetSMART movió y abren la reserva (una novedad por reserva).
    const porCod = {};
    cambios.filter(c => c.estado === 'Abierto').forEach(c => {
      const r = filas.find(f => f[0] === c.codigo) || [];
      (porCod[c.codigo] = porCod[c.codigo] || { codigo: c.codigo, titular: r[3] || '', estadoAntes: r[1] || '', estadoAhora: 'Abierto', eventos: [] })
        .eventos.push({ tramo: c.leg === 'IDA' ? 'Ida' : 'Vuelta', antes: c.fecha.slice(0, 5) + ' ' + c.horaAntes, ahora: c.fecha.slice(0, 5) + ' ' + c.horaAhora, minutos: c.diff, abre: true, fuente: 'Horario de JetSMART' });
    });
    await agregarNovedades(sheets, Object.values(porCod));

    // Regla de «Abierto»: se guarda en la planilla (antes solo se mostraba).
    const filasAbrir = Object.keys(abrir);
    if (filasAbrir.length) {
      await sheets.spreadsheets.values.batchUpdate({ spreadsheetId: SHEET_ID, requestBody: { valueInputOption: 'RAW',
        data: filasAbrir.map(fl => ({ range: `${SHEET_VUELOS}!B${fl}`, values: [['Abierto']] })).concat(filasAbrir.map(fl => {
          const txt = cambios.filter(c => c.estado === 'Abierto' && filaDe[c.codigo] === Number(fl))
            .map(c => (c.leg === 'IDA' ? 'Ida' : 'Vuelta') + ' ' + c.fecha.slice(0, 5) + ': ' + c.horaAntes + '→' + c.horaAhora + ' (' + (c.diff > 0 ? '+' : '') + c.diff + ')').join(' | ');
          return { range: `${SHEET_VUELOS}!W${fl}`, values: [[txt]] };
        })) } });
    }

    res.json(cambios);
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message });
  }
};
