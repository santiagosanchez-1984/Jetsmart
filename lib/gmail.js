const crypto = require('crypto');
const { google } = require('googleapis');
const { getSheetsClient, SHEET_ID, getSheetGid } = require('./sheets');

// ── Permiso de Gmail ──────────────────────────────────────────────
// El permiso (refresh token) puede vencer. Cuando pasa, la app avisa y deja renovarlo
// desde la misma pantalla (api/oauth.js?action=gmail). El permiso renovado se guarda
// CIFRADO en una hoja oculta "Config" de la planilla; si no hay, se usa el del .env.
const HOJA_CONFIG = 'Config';
let guardado; // cache: { token } | null (undefined = sin leer)

function claveCifrado() { return crypto.createHash('sha256').update('gmail-token:' + process.env.AUTH_SECRET).digest(); }
function cifrar(texto) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', claveCifrado(), iv);
  const enc = Buffer.concat([c.update(texto, 'utf8'), c.final()]);
  return [iv, c.getAuthTag(), enc].map(b => b.toString('base64')).join('.');
}
function descifrar(s) {
  const [iv, tag, enc] = s.split('.').map(x => Buffer.from(x, 'base64'));
  const d = crypto.createDecipheriv('aes-256-gcm', claveCifrado(), iv);
  d.setAuthTag(tag);
  return Buffer.concat([d.update(enc), d.final()]).toString('utf8');
}

async function leerPermisoGuardado() {
  if (guardado !== undefined) return guardado;
  guardado = null;
  try {
    const r = await getSheetsClient().spreadsheets.values.get({ spreadsheetId: SHEET_ID, range: HOJA_CONFIG + '!A1:B10' });
    const fila = (r.data.values || []).find(f => f[0] === 'gmail_token');
    if (fila && fila[1]) guardado = { token: descifrar(fila[1]) };
  } catch (e) { /* sin hoja Config todavia */ }
  return guardado;
}

async function guardarPermiso(refreshToken) {
  const sheets = getSheetsClient();
  let gid = await getSheetGid(sheets, SHEET_ID, HOJA_CONFIG);
  if (gid === null) {
    const r = await sheets.spreadsheets.batchUpdate({ spreadsheetId: SHEET_ID, requestBody: { requests: [
      { addSheet: { properties: { title: HOJA_CONFIG, hidden: true } } }] } });
    gid = r.data.replies[0].addSheet.properties.sheetId;
  }
  await sheets.spreadsheets.values.update({
    spreadsheetId: SHEET_ID, range: HOJA_CONFIG + '!A1:C1', valueInputOption: 'RAW',
    requestBody: { values: [['gmail_token', cifrar(refreshToken), new Date().toISOString()]] },
  });
  guardado = { token: refreshToken };
}

async function getGmailClient() {
  const g = await leerPermisoGuardado();
  let auth;
  if (g && process.env.GOOGLE_CLIENT_ID) {
    // Renovado desde la app: es del mismo cliente OAuth que el "Ingresar con Google".
    auth = new google.auth.OAuth2(process.env.GOOGLE_CLIENT_ID, process.env.GOOGLE_CLIENT_SECRET);
    auth.setCredentials({ refresh_token: g.token });
  } else {
    auth = new google.auth.OAuth2(process.env.GMAIL_CLIENT_ID, process.env.GMAIL_CLIENT_SECRET);
    auth.setCredentials({ refresh_token: process.env.GMAIL_REFRESH_TOKEN });
  }
  return google.gmail({ version: 'v1', auth });
}

/** ¿El error es porque venció (o se revocó) el permiso de Gmail? */
function esPermisoVencido(e) {
  const d = e && e.response && e.response.data;
  const msg = String((e && e.message) || '');
  if (/invalid_grant|invalid_client|unauthorized_client|Insufficient Permission|insufficient authentication scopes/i.test(msg) ||
      (d && /invalid_grant|unauthorized_client/.test(String(d.error)))) {
    guardado = undefined; // por si otra instancia lo renovo: volver a leer
    return true;
  }
  return false;
}

const MSG_VENCIDO = 'Venció el permiso para leer tu Gmail. Tocá «Renovar permiso de Gmail».';

/** Responde 409 con gmailVencido si corresponde; si no, el error comun. */
function responderError(res, e) {
  if (esPermisoVencido(e)) return res.status(409).json({ error: MSG_VENCIDO, gmailVencido: true });
  return res.status(e.status || 500).json({ error: e.message });
}

function extraerHtml(payload) {
  function walk(part) {
    if (part.mimeType === 'text/html' && part.body && part.body.data) {
      return Buffer.from(part.body.data, 'base64url').toString('utf8');
    }
    if (part.parts) {
      for (const p of part.parts) {
        const found = walk(p);
        if (found) return found;
      }
    }
    return null;
  }
  return walk(payload) || '';
}

// Equivalente a GmailApp.search('from:jetsmart@mg.jetsmart.com subject:Itinerario newer_than:365d', 0, 50)
// Mails de compra de JetSMART. Asuntos posibles: «Confirmación Itinerario» (viejo), «Confirmación de compra»
// (desde nov-2026), «Purchase Confirmation» (en inglés) y reenvíos de otras personas («Fwd: Confirmación de compra»).
const Q_COMPRAS = 'jetsmart (subject:Itinerario OR subject:"Confirmación de compra" OR subject:"Purchase Confirmation") -from:contacto@ai.jetsmart.com newer_than:365d';
async function buscarEmailsItinerario() {
  const gmail = await getGmailClient();
  const messages = [];
  let pageToken;
  do {
    const listRes = await conReintento(() => gmail.users.messages.list({ userId: 'me', q: Q_COMPRAS, maxResults: 100, pageToken }));
    messages.push(...(listRes.data.messages || []));
    pageToken = listRes.data.nextPageToken;
  } while (pageToken && messages.length < 300);
  const bodies = await mapConcurrencia(messages, 3, async (m) => {
    const msg = await conReintento(() => gmail.users.messages.get({ userId: 'me', id: m.id, format: 'full' }));
    return extraerHtml(msg.data.payload);
  });
  return bodies.filter(Boolean); // del más nuevo al más viejo
}

// Busca el email de itinerario MAS RECIENTE para un codigo de reserva puntual.
// A diferencia de buscarEmailsItinerario() (que trae solo los ultimos N emails
// del buzon), esta busqueda es dirigida por codigo, asi que siempre encuentra
// el estado mas actual de esa reserva sin importar cuantos emails mas nuevos
// de OTRAS reservas haya en el medio.
async function buscarEmailPorCodigo(gmail, codigo) {
  const listRes = await gmail.users.messages.list({
    userId: 'me',
    q: `from:jetsmart@mg.jetsmart.com subject:Itinerario ${codigo}`,
    maxResults: 1,
  });
  const messages = listRes.data.messages || [];
  if (!messages.length) return null;
  const msg = await gmail.users.messages.get({ userId: 'me', id: messages[0].id, format: 'full' });
  return extraerHtml(msg.data.payload) || null;
}

// Corre `fn` sobre `items` con a lo sumo `concurrencia` en simultaneo.
// Si Gmail dice «esperá» (cuota por minuto), reintenta con pausas crecientes.
async function conReintento(fn) {
  for (let i = 0; ; i++) {
    try { return await fn(); } catch (e) {
      const cuota = /Quota exceeded|rateLimitExceeded|userRateLimitExceeded|Too Many Requests/i.test(String(e.message)) || e.code === 429;
      if (!cuota || i >= 5) throw e;
      await new Promise((r) => setTimeout(r, 2000 * 2 ** i));
    }
  }
}

async function mapConcurrencia(items, concurrencia, fn) {
  const resultados = new Array(items.length);
  let siguiente = 0;
  async function trabajador() {
    while (siguiente < items.length) {
      const i = siguiente++;
      resultados[i] = await fn(items[i], i);
    }
  }
  await Promise.all(new Array(Math.min(concurrencia, items.length)).fill(0).map(trabajador));
  return resultados;
}

module.exports = { extraerHtml, getGmailClient, guardarPermiso, esPermisoVencido, responderError, buscarEmailsItinerario, buscarEmailPorCodigo, mapConcurrencia, conReintento };
