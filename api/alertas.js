// Alertas de precio (ver lib/alertas.js). Un solo endpoint enrutado por
// ?action= para no sumar funciones (limite de 12 en Vercel Hobby).
//
// La accion "cron" la llama GitHub Actions cada 6 horas
// (.github/workflows/alertas-precio.yml) con el header
// "Authorization: Bearer <CRON_SECRET>"; el resto requiere la sesion de la app.
const crypto = require('crypto');
const cors = require('../lib/cors');
const { isAuthenticated } = require('../lib/auth');
const { getSheetsClient, SHEET_ID } = require('../lib/sheets');
const {
  asegurarHojas, leerAlertas, validarAlerta, crearAlerta, editarAlerta, setActiva, eliminarAlerta,
  chequearAlerta, leerHistorial,
} = require('../lib/alertas');

function cronAutorizado(req) {
  const secreto = process.env.CRON_SECRET;
  if (!secreto) return false;
  const recibido = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  const a = Buffer.from(recibido), b = Buffer.from(secreto);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

module.exports = async function(req, res) {
  cors(res);
  if (req.method === 'OPTIONS') return res.status(200).end();
  const action = (req.query || {}).action;

  try {
    const sheets = getSheetsClient();

    if (action === 'cron') {
      if (!cronAutorizado(req)) return res.status(401).json({ error: 'No autorizado' });
      const alertas = (await leerAlertas(sheets, SHEET_ID)).filter(a => a.activa);
      const cache = {};
      const resultados = [];
      for (const a of alertas) resultados.push(await chequearAlerta(sheets, SHEET_ID, a, cache));
      return res.json({ ok: true, chequeadas: resultados.length, resultados });
    }

    if (!isAuthenticated(req)) return res.status(401).json({ error: 'No autenticado' });
    const body = req.body || {};
    const esPost = req.method === 'POST';

    switch (action) {
      case 'listar': {
        const alertas = await leerAlertas(sheets, SHEET_ID);
        return res.json({ alertas, emailPorDefecto: process.env.ALERTAS_EMAIL || '' });
      }
      case 'crear': {
        if (!esPost) return res.status(405).json({ error: 'Method not allowed' });
        const { alerta, error } = validarAlerta(body);
        if (error) return res.json({ ok: false, msg: error });
        const id = await crearAlerta(sheets, SHEET_ID, alerta);
        // Primer chequeo inmediato: deja el precio de partida y manda el mail de "alerta activada".
        const creada = (await leerAlertas(sheets, SHEET_ID)).find(a => a.id === id);
        const resultado = creada ? await chequearAlerta(sheets, SHEET_ID, creada, {}) : null;
        return res.json({ ok: true, id, resultado });
      }
      case 'editar': {
        if (!esPost) return res.status(405).json({ error: 'Method not allowed' });
        const actual = (await leerAlertas(sheets, SHEET_ID)).find(a => a.id === body.id);
        if (!actual) return res.json({ ok: false, msg: 'No se encontró la alerta. Recargá la página.' });
        const { alerta, error } = validarAlerta(body);
        if (error) return res.json({ ok: false, msg: error });
        const id = await editarAlerta(sheets, SHEET_ID, actual.fila, alerta);
        const editada = (await leerAlertas(sheets, SHEET_ID)).find(a => a.id === id);
        const resultado = editada && editada.activa ? await chequearAlerta(sheets, SHEET_ID, editada, {}) : null;
        return res.json({ ok: true, id, resultado });
      }
      case 'pausar': {
        if (!esPost) return res.status(405).json({ error: 'Method not allowed' });
        const actual = (await leerAlertas(sheets, SHEET_ID)).find(a => a.id === body.id);
        if (!actual) return res.json({ ok: false, msg: 'No se encontró la alerta.' });
        await setActiva(sheets, SHEET_ID, actual.fila, !!body.activa);
        return res.json({ ok: true });
      }
      case 'eliminar': {
        if (!esPost) return res.status(405).json({ error: 'Method not allowed' });
        const actual = (await leerAlertas(sheets, SHEET_ID)).find(a => a.id === body.id);
        if (!actual) return res.json({ ok: false, msg: 'No se encontró la alerta.' });
        await eliminarAlerta(sheets, SHEET_ID, actual.fila);
        return res.json({ ok: true });
      }
      case 'chequear': {
        if (!esPost) return res.status(405).json({ error: 'Method not allowed' });
        await asegurarHojas(sheets, SHEET_ID);
        const alertas = (await leerAlertas(sheets, SHEET_ID)).filter(a => body.id ? a.id === body.id : a.activa);
        const cache = {};
        const resultados = [];
        for (const a of alertas) resultados.push(await chequearAlerta(sheets, SHEET_ID, a, cache));
        return res.json({ ok: true, resultados });
      }
      case 'historial': {
        const id = (req.query || {}).id;
        if (!id) return res.status(400).json({ error: 'Falta id' });
        return res.json(await leerHistorial(sheets, SHEET_ID, id));
      }
      default:
        return res.status(400).json({ error: 'accion desconocida: ' + action });
    }
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message, ok: false, msg: e.message });
  }
};
