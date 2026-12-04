// GET: cambios de JetSMART sin revisar (para «Para revisar» del Inicio). POST { fila }: marcar como visto.
const cors = require('../lib/cors');
const { isAuthenticated } = require('../lib/auth');
const { getSheetsClient } = require('../lib/sheets');
const { listarNovedades, marcarVista } = require('../lib/novedades');

module.exports = async function(req, res) {
  cors(res);
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (!isAuthenticated(req)) return res.status(401).json({ error: 'No autenticado' });
  try {
    const sheets = getSheetsClient();
    if (req.method === 'POST') {
      await marcarVista(sheets, (req.body || {}).fila);
      return res.json({ ok: true });
    }
    res.json(await listarNovedades(sheets, req.query && req.query.todas === '1'));
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message });
  }
};
