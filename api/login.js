const cors = require('../lib/cors');
const { checkCredenciales, setSessionCookie, clearSessionCookie } = require('../lib/auth');

// Login y logout comparten funcion (?action=logout) para no sumar una
// Serverless Function mas (limite de 12 en Vercel Hobby).
module.exports = async function(req, res) {
  cors(res);
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ ok: false, msg: 'Method not allowed' });

  if ((req.query || {}).action === 'logout') {
    clearSessionCookie(res);
    return res.json({ ok: true });
  }

  const { usuario, clave } = req.body || {};
  if (checkCredenciales(usuario, clave)) {
    setSessionCookie(res);
    return res.json({ ok: true });
  }
  res.status(401).json({ ok: false, msg: 'Usuario o contraseña incorrectos' });
};
