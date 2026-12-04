// Ingreso con Google (OAuth2/OIDC), mismo patron que Finanzas: action=start
// lleva a la pantalla de Google; action=callback valida el id_token con el
// endpoint de Google y abre sesion si el mail esta en ALLOWED_EMAILS.
//
// Ademas: action=gmail renueva desde la app el permiso para leer/enviar con tu Gmail
// (cuando vence), y action=gmail-estado dice si el permiso actual anda.
const crypto = require('crypto');
const { setSessionCookie, isAuthenticated } = require('../lib/auth');
const { getGmailClient, guardarPermiso, esPermisoVencido } = require('../lib/gmail');

const COOKIE_ESTADO = 'vuelos_oauth_gmail';
const SCOPES_GMAIL = 'openid email https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/gmail.send';

function leerCookie(req, nombre) {
  const m = (req.headers.cookie || '').split(';').map(s => s.trim()).find(s => s.startsWith(nombre + '='));
  return m ? decodeURIComponent(m.slice(nombre.length + 1)) : '';
}
function volver(res, query) { res.writeHead(302, { Location: '/?' + query }); return res.end(); }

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
    if (action === 'gmail-estado') {
      if (!isAuthenticated(req)) return res.status(401).json({ error: 'No autenticado' });
      try {
        const gmail = await getGmailClient();
        await gmail.users.messages.list({ userId: 'me', maxResults: 1 });
        return res.json({ ok: true });
      } catch (e) {
        return res.json({ ok: false, vencido: esPermisoVencido(e) });
      }
    }
    if (action === 'gmail') {
      if (!isAuthenticated(req)) return volver(res, 'error=sesion');
      const nonce = crypto.randomBytes(16).toString('hex');
      const secure = process.env.VERCEL ? ' Secure;' : '';
      res.setHeader('Set-Cookie', COOKIE_ESTADO + '=' + nonce + '; Max-Age=600; Path=/; HttpOnly;' + secure + ' SameSite=Lax');
      const params = new URLSearchParams({
        client_id: process.env.GOOGLE_CLIENT_ID, redirect_uri: redirectUri, response_type: 'code',
        scope: SCOPES_GMAIL, access_type: 'offline', prompt: 'consent', state: 'gmail.' + nonce,
      });
      const hint = permitidos()[0];
      if (hint) params.set('login_hint', hint);
      res.writeHead(302, { Location: 'https://accounts.google.com/o/oauth2/v2/auth?' + params.toString() });
      return res.end();
    }
    if (action === 'callback' && String((req.query || {}).state || '').startsWith('gmail.')) {
      const { code, error, state, scope } = req.query || {};
      if (!isAuthenticated(req)) return volver(res, 'gmail=error&m=sesion');
      const nonce = leerCookie(req, COOKIE_ESTADO);
      if (!nonce || state !== 'gmail.' + nonce) return volver(res, 'gmail=error&m=estado');
      if (error || !code) return volver(res, 'gmail=cancelado');
      if (!/gmail\.readonly/.test(scope || '') || !/gmail\.send/.test(scope || '')) return volver(res, 'gmail=error&m=permisos');
      const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
        method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ code, client_id: process.env.GOOGLE_CLIENT_ID, client_secret: process.env.GOOGLE_CLIENT_SECRET, redirect_uri: redirectUri, grant_type: 'authorization_code' }),
      });
      const t = await tokenRes.json();
      if (!tokenRes.ok || !t.refresh_token || !t.id_token) return volver(res, 'gmail=error&m=token');
      const infoRes = await fetch('https://oauth2.googleapis.com/tokeninfo?id_token=' + encodeURIComponent(t.id_token));
      const info = await infoRes.json();
      if (!infoRes.ok || info.aud !== process.env.GOOGLE_CLIENT_ID || permitidos().indexOf(String(info.email || '').toLowerCase()) < 0) {
        return volver(res, 'gmail=error&m=cuenta');
      }
      await guardarPermiso(t.refresh_token);
      return volver(res, 'gmail=ok');
    }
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
