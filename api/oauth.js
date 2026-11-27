// Ingreso con Google (OAuth2/OIDC), mismo patron que Finanzas: action=start
// lleva a la pantalla de Google; action=callback valida el id_token con el
// endpoint de Google y abre sesion si el mail esta en ALLOWED_EMAILS.
const { setSessionCookie } = require('../lib/auth');

function baseUrl(req) {
  if (process.env.APP_ORIGIN) return process.env.APP_ORIGIN;
  var proto = req.headers['x-forwarded-proto'] || (process.env.VERCEL ? 'https' : 'http');
  return proto + '://' + req.headers.host;
}

function permitidos() {
  return (process.env.ALLOWED_EMAILS || '').split(',').map(function(s) { return s.trim().toLowerCase(); }).filter(Boolean);
}

module.exports = async function(req, res) {
  const action = (req.query || {}).action;
  const redirectUri = baseUrl(req) + '/api/oauth?action=callback';
  try {
    if (action === 'start') {
      const params = new URLSearchParams({
        client_id: process.env.GOOGLE_CLIENT_ID, redirect_uri: redirectUri,
        response_type: 'code', scope: 'openid email', prompt: 'select_account',
      });
      res.writeHead(302, { Location: 'https://accounts.google.com/o/oauth2/v2/auth?' + params.toString() });
      return res.end();
    }
    if (action === 'callback') {
      const { code, error } = req.query || {};
      if (error || !code) { res.writeHead(302, { Location: '/?error=google_cancelado' }); return res.end(); }
      const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
        method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ code, client_id: process.env.GOOGLE_CLIENT_ID, client_secret: process.env.GOOGLE_CLIENT_SECRET, redirect_uri: redirectUri, grant_type: 'authorization_code' }),
      });
      const tokenData = await tokenRes.json();
      if (!tokenRes.ok || !tokenData.id_token) { res.writeHead(302, { Location: '/?error=google_token' }); return res.end(); }
      const infoRes = await fetch('https://oauth2.googleapis.com/tokeninfo?id_token=' + encodeURIComponent(tokenData.id_token));
      const info = await infoRes.json();
      if (!infoRes.ok || info.aud !== process.env.GOOGLE_CLIENT_ID || info.email_verified !== 'true' || !info.email) {
        res.writeHead(302, { Location: '/?error=google_invalido' }); return res.end();
      }
      if (permitidos().indexOf(info.email.trim().toLowerCase()) < 0) {
        res.writeHead(302, { Location: '/?error=sin_acceso' }); return res.end();
      }
      setSessionCookie(res);
      res.writeHead(302, { Location: '/' });
      return res.end();
    }
    res.status(400).json({ error: 'accion desconocida' });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
};
