// «Mails que no entendí». GET: los pendientes. POST {escanear:true}: revisa Gmail. POST {fila, accion:'visto'|'ignorar'}: marca.
const cors = require('../lib/cors');
const { isAuthenticated } = require('../lib/auth');
const { getSheetsClient } = require('../lib/sheets');
const { getGmailClient, responderError } = require('../lib/gmail');
const { escanear, listar, marcar } = require('../lib/entender');

module.exports = async function(req, res) {
  cors(res);
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (!isAuthenticated(req)) return res.status(401).json({ error: 'No autenticado' });
  try {
    const sheets = getSheetsClient();
    if (req.method === 'POST') {
      const b = req.body || {};
      if (b.escanear) return res.json(await escanear(sheets, await getGmailClient()));
      await marcar(sheets, b.fila, b.accion);
      return res.json({ ok: true });
    }
    res.json(await listar(sheets));
  } catch (e) {
    responderError(res, e);
  }
};
