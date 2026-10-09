// Alertas de precio: el usuario define origen, destino y rangos de fechas de
// ida (y opcionalmente vuelta); cada chequeo consulta la API publica de
// JetSMART, guarda el resultado en la planilla y, si el precio bajo, manda un
// mail via Gmail con la variacion y una recomendacion de compra.
//
// Hojas (en la planilla SHEET_ID):
//   Alertas          configuracion + estado del ultimo chequeo (una fila por alerta)
//   AlertasChequeos  un resumen por chequeo (alimenta el grafico de evolucion)
//   AlertasPrecios   precio minimo por fecha de vuelo, solo cuando cambia
const { google } = require('googleapis');
const { getSheetGid, ensureSheetExists } = require('./sheets');
const { getHoy, ahoraStr, numARS, iataACiudad } = require('./jetsmart');

const SHEET_ALERTAS   = 'Alertas';
const SHEET_CHEQUEOS  = 'AlertasChequeos';
const SHEET_PRECIOS   = 'AlertasPrecios';

const HEADER_ALERTAS = [
  'ID', 'Nombre', 'Origen', 'Destino', 'IdaDesde', 'IdaHasta', 'VueltaDesde', 'VueltaHasta',
  'Pasajeros', 'PrecioObjetivo', 'Email', 'Activa', 'Creada',
  'UltimoChequeo', 'UltimoTotal', 'MinHistorico', 'FechaMinHistorico', 'UltimoDetalle', 'UltimoEstado',
];
const HEADER_CHEQUEOS = [
  'Fecha', 'AlertaID', 'MinIda', 'FechaIda', 'VueloIda', 'MinVuelta', 'FechaVuelta', 'VueloVuelta',
  'TotalViaje', 'Variacion', 'Aviso',
];
const HEADER_PRECIOS = ['Fecha', 'AlertaID', 'Tramo', 'FechaVuelo', 'Origen', 'Destino', 'Vuelo', 'Hora', 'Precio'];

// Codigos de "ciudad" que agrupan varios aeropuertos.
const GRUPOS = { BUE: ['AEP', 'EZE'] };
const NOMBRE_GRUPO = { BUE: 'Buenos Aires (AEP + EZE)' };

// Baja minima (relativa) para considerar que el precio "bajo" y avisar:
// evita mails por variaciones de centavos en el tipo de cambio.
const UMBRAL_BAJA = 0.005;

function aeropuertos(codigo) { return GRUPOS[codigo] || [codigo]; }
function nombreLugar(codigo) { return NOMBRE_GRUPO[codigo] || iataACiudad(codigo); }
function num(v) { const n = parseFloat(v); return isFinite(n) ? n : null; }
function fmt(n) { return n === null || n === undefined ? '–' : '$' + numARS(Math.round(n)); }
function isoValido(s) { return /^\d{4}-\d{2}-\d{2}$/.test(String(s || '')); }
function addDias(iso, n) {
  const d = new Date(iso + 'T12:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
function diasEntre(a, b) {
  return Math.round((new Date(b + 'T12:00:00Z') - new Date(a + 'T12:00:00Z')) / 86400000);
}
function fechaCorta(iso) {
  if (!iso) return '';
  const dias = ['dom', 'lun', 'mar', 'mié', 'jue', 'vie', 'sáb'];
  const d = new Date(iso + 'T12:00:00Z');
  return dias[d.getUTCDay()] + ' ' + iso.slice(8, 10) + '/' + iso.slice(5, 7);
}

async function safeGet(sheets, spreadsheetId, range) {
  try {
    const resp = await sheets.spreadsheets.values.get({ spreadsheetId, range, valueRenderOption: 'UNFORMATTED_VALUE' });
    return resp.data.values || [];
  } catch (e) {
    if (String(e.message || '').indexOf('Unable to parse range') >= 0) return [];
    throw e;
  }
}

async function asegurarHojas(sheets, SHEET_ID) {
  for (const [nombre, header] of [[SHEET_ALERTAS, HEADER_ALERTAS], [SHEET_CHEQUEOS, HEADER_CHEQUEOS], [SHEET_PRECIOS, HEADER_PRECIOS]]) {
    await ensureSheetExists(sheets, SHEET_ID, nombre);
    const a1 = await safeGet(sheets, SHEET_ID, `'${nombre}'!A1:A1`);
    if (!a1.length || !a1[0][0]) {
      await sheets.spreadsheets.values.update({
        spreadsheetId: SHEET_ID, range: `'${nombre}'!A1`, valueInputOption: 'RAW',
        requestBody: { values: [header] },
      });
    }
  }
}

// ── Alertas (CRUD) ──────────────────────────────────────────────
function filaAAlerta(r, fila) {
  let detalle = null;
  try { detalle = r[17] ? JSON.parse(r[17]) : null; } catch (e) { detalle = null; }
  return {
    fila,
    id:             String(r[0] || ''),
    nombre:         String(r[1] || ''),
    origen:         String(r[2] || ''),
    destino:        String(r[3] || ''),
    idaDesde:       String(r[4] || ''),
    idaHasta:       String(r[5] || ''),
    vueltaDesde:    String(r[6] || ''),
    vueltaHasta:    String(r[7] || ''),
    pasajeros:      parseInt(r[8], 10) || 1,
    precioObjetivo: num(r[9]),
    email:          String(r[10] || ''),
    activa:         String(r[11] || 'SI').toUpperCase() !== 'NO',
    creada:         String(r[12] || ''),
    ultimoChequeo:  String(r[13] || ''),
    ultimoTotal:    num(r[14]),
    minHistorico:   num(r[15]),
    fechaMinHistorico: String(r[16] || ''),
    detalle,
    ultimoEstado:   String(r[18] || ''),
  };
}

async function leerAlertas(sheets, SHEET_ID) {
  const data = await safeGet(sheets, SHEET_ID, `'${SHEET_ALERTAS}'!A2:S500`);
  return data.map((r, i) => filaAAlerta(r, i + 2)).filter(a => a.id);
}

function validarAlerta(b) {
  const a = {
    nombre:         String(b.nombre || '').trim().slice(0, 80),
    origen:         String(b.origen || '').trim().toUpperCase(),
    destino:        String(b.destino || '').trim().toUpperCase(),
    idaDesde:       String(b.idaDesde || ''),
    idaHasta:       String(b.idaHasta || ''),
    vueltaDesde:    String(b.vueltaDesde || ''),
    vueltaHasta:    String(b.vueltaHasta || ''),
    pasajeros:      Math.min(9, Math.max(1, parseInt(b.pasajeros, 10) || 1)),
    precioObjetivo: num(b.precioObjetivo),
    email:          String(b.email || '').trim(),
  };
  if (!/^[A-Z]{3}$/.test(a.origen) || !/^[A-Z]{3}$/.test(a.destino)) return { error: 'Elegí origen y destino' };
  if (a.origen === a.destino) return { error: 'Origen y destino no pueden ser iguales' };
  if (!isoValido(a.idaDesde) || !isoValido(a.idaHasta)) return { error: 'Completá el rango de fechas de ida' };
  if (a.idaHasta < a.idaDesde) return { error: 'En la ida, la fecha "hasta" es anterior a "desde"' };
  const conVuelta = a.vueltaDesde || a.vueltaHasta;
  if (conVuelta) {
    if (!isoValido(a.vueltaDesde) || !isoValido(a.vueltaHasta)) return { error: 'Completá el rango de vuelta (o dejalo vacío para solo ida)' };
    if (a.vueltaHasta < a.vueltaDesde) return { error: 'En la vuelta, la fecha "hasta" es anterior a "desde"' };
    if (a.vueltaHasta <= a.idaDesde) return { error: 'La vuelta tiene que ser posterior a la ida' };
  }
  if (a.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(a.email)) return { error: 'Email inválido' };
  if (a.precioObjetivo !== null && a.precioObjetivo <= 0) a.precioObjetivo = null;
  return { alerta: a };
}

function filaConfig(a) {
  return [a.nombre, a.origen, a.destino, a.idaDesde, a.idaHasta, a.vueltaDesde, a.vueltaHasta,
    a.pasajeros, a.precioObjetivo === null ? '' : a.precioObjetivo, a.email];
}

async function crearAlerta(sheets, SHEET_ID, a) {
  await asegurarHojas(sheets, SHEET_ID);
  const id = 'AL' + Date.now().toString(36).toUpperCase();
  await sheets.spreadsheets.values.append({
    spreadsheetId: SHEET_ID, range: `'${SHEET_ALERTAS}'!A:S`,
    valueInputOption: 'RAW', insertDataOption: 'INSERT_ROWS',
    requestBody: { values: [[id].concat(filaConfig(a), ['SI', ahoraStr(), '', '', '', '', '', ''])] },
  });
  return id;
}

// Al editar se resetea el estado y se le da un ID nuevo: si cambio la ruta o
// las fechas, los precios anteriores ya no son comparables y el historial
// arranca de cero (los chequeos viejos quedan en la planilla con el ID viejo).
async function editarAlerta(sheets, SHEET_ID, fila, a) {
  const id = 'AL' + Date.now().toString(36).toUpperCase();
  await sheets.spreadsheets.values.batchUpdate({
    spreadsheetId: SHEET_ID,
    requestBody: { valueInputOption: 'RAW', data: [
      { range: `'${SHEET_ALERTAS}'!A${fila}:K${fila}`, values: [[id].concat(filaConfig(a))] },
      { range: `'${SHEET_ALERTAS}'!N${fila}:S${fila}`, values: [['', '', '', '', '', '']] },
    ] },
  });
  return id;
}

async function setActiva(sheets, SHEET_ID, fila, activa) {
  await sheets.spreadsheets.values.update({
    spreadsheetId: SHEET_ID, range: `'${SHEET_ALERTAS}'!L${fila}`, valueInputOption: 'RAW',
    requestBody: { values: [[activa ? 'SI' : 'NO']] },
  });
}

async function eliminarAlerta(sheets, SHEET_ID, fila) {
  const gid = await getSheetGid(sheets, SHEET_ID, SHEET_ALERTAS);
  if (gid === null) return;
  await sheets.spreadsheets.batchUpdate({
    spreadsheetId: SHEET_ID,
    requestBody: { requests: [{ deleteDimension: { range: { sheetId: gid, dimension: 'ROWS', startIndex: fila - 1, endIndex: fila } } }] },
  });
}

// ── Consulta de precios ─────────────────────────────────────────
// A diferencia de fetchJetsmart (lib/jetsmart.js), si la API falla tira error:
// en una alerta, "sin vuelos" y "no se pudo consultar" no son lo mismo.
async function fetchVuelosAeropuerto(origen, hasta) {
  const url = 'https://origin.jsrtff.it.jetsm.art/availability/plain?_agg=&_meta=' +
    '&bt_date=' + encodeURIComponent(getHoy() + ' 00:00:00') +
    '&bt_date=' + encodeURIComponent(hasta + ' 24:00:00') +
    '&pov_c=AR&dep=' + origen;
  const r = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0', 'Accept': 'application/json', 'Referer': 'https://jetsmart.com/' } });
  if (!r.ok) throw new Error('API JetSMART respondió ' + r.status + ' para ' + origen);
  const data = await r.json();
  return data.availability || [];
}

// Precio minimo por fecha (por persona) para un tramo.
async function preciosTramo(desde, hasta, origenes, destinos, cache) {
  const hoy = getHoy();
  const ini = desde < hoy ? hoy : desde;
  if (hasta < ini) return {};
  const porFecha = {};
  for (const o of origenes) {
    const key = o + '|' + hasta;
    if (!cache[key]) cache[key] = fetchVuelosAeropuerto(o, hasta);
    const vuelos = await cache[key];
    vuelos.forEach(f => {
      const fecha = String(f.date || '').slice(0, 10);
      if (fecha < ini || fecha > hasta || destinos.indexOf(f.arr) < 0) return;
      const precio = f.pi && f.pi.ars ? Math.round(f.pi.ars) : null;
      if (!precio) return;
      const actual = porFecha[fecha];
      if (!actual || precio < actual.precio) {
        porFecha[fecha] = {
          fecha, precio, origen: o, destino: f.arr,
          vuelo: (f.cc || 'JA') + f.fn, hora: String(f.date).slice(11, 16), asientos: f.s || null,
        };
      }
    });
  }
  return porFecha;
}

function topFechas(porFecha, n) {
  return Object.values(porFecha).sort((a, b) => a.precio - b.precio).slice(0, n);
}

// Mejor combinacion ida + vuelta (vuelta al menos un dia despues de la ida).
function mejorCombinacion(idas, vueltas) {
  let mejor = null;
  Object.values(idas).forEach(i => {
    Object.values(vueltas).forEach(v => {
      if (v.fecha <= i.fecha) return;
      const t = i.precio + v.precio;
      if (!mejor || t < mejor.total) mejor = { ida: i, vuelta: v, total: t };
    });
  });
  return mejor;
}

async function consultarAlerta(a, cache) {
  const ori = aeropuertos(a.origen), des = aeropuertos(a.destino);
  const idas = await preciosTramo(a.idaDesde, a.idaHasta, ori, des, cache);
  const conVuelta = !!(a.vueltaDesde && a.vueltaHasta);
  const vueltas = conVuelta ? await preciosTramo(a.vueltaDesde, a.vueltaHasta, des, ori, cache) : {};

  let ida = null, vuelta = null, porPersona = null;
  if (conVuelta) {
    const m = mejorCombinacion(idas, vueltas);
    if (m) { ida = m.ida; vuelta = m.vuelta; porPersona = m.total; }
  } else {
    ida = topFechas(idas, 1)[0] || null;
    porPersona = ida ? ida.precio : null;
  }
  return {
    conVuelta, idas, vueltas, ida, vuelta,
    porPersona, total: porPersona === null ? null : porPersona * a.pasajeros,
    topIdas: topFechas(idas, 5), topVueltas: topFechas(vueltas, 5),
  };
}

// ── Recomendacion ───────────────────────────────────────────────
// Heuristica simple sobre el historial de chequeos de la alerta. No es una
// prediccion: sirve para tener una referencia de "esta caro o barato".
function recomendar(a, total, historialTotales) {
  const hoy = getHoy();
  const faltan = diasEntre(hoy, a.idaDesde);
  const hist = historialTotales.filter(x => x !== null);
  if (total === null) return { nivel: 'gris', texto: 'No hay vuelos con precio en el rango elegido.' };
  if (a.precioObjetivo && total <= a.precioObjetivo) {
    return { nivel: 'verde', texto: 'Llegó a tu precio objetivo (' + fmt(a.precioObjetivo) + '): es buen momento para comprar.' };
  }
  if (faltan <= 14) {
    return { nivel: 'naranja', texto: 'Faltan ' + Math.max(faltan, 0) + ' días: cerca de la fecha los precios suelen subir. Si te sirve, comprá.' };
  }
  if (hist.length < 4) {
    return { nivel: 'gris', texto: 'Todavía hay pocos datos (' + hist.length + ' chequeos) para recomendar. Seguimos mirando.' };
  }
  const min = Math.min.apply(null, hist), max = Math.max.apply(null, hist);
  const prom = hist.reduce((s, x) => s + x, 0) / hist.length;
  if (total <= min) return { nivel: 'verde', texto: 'Es el precio más bajo desde que lo seguimos: buen momento para comprar.' };
  if (total <= prom * 0.95) {
    return { nivel: 'verde', texto: 'Está ' + Math.round((1 - total / prom) * 100) + '% por debajo del promedio (' + fmt(prom) + '): conviene comprar.' };
  }
  const ult = hist.slice(-4);
  const bajando = ult.every((x, i) => i === 0 || x <= ult[i - 1]) && ult[ult.length - 1] < ult[0];
  if (bajando && faltan > 30) return { nivel: 'amarillo', texto: 'Viene bajando en los últimos chequeos y falta más de un mes: podés esperar un poco.' };
  if (total >= max * 0.97) return { nivel: 'rojo', texto: 'Está cerca del máximo registrado (' + fmt(max) + '): conviene esperar.' };
  return { nivel: 'amarillo', texto: 'Está en el promedio (' + fmt(prom) + '). Si no te urge, esperá a una baja.' };
}

// ── Mail ────────────────────────────────────────────────────────
function getGmailEnvio() {
  const auth = new google.auth.OAuth2(process.env.GMAIL_CLIENT_ID, process.env.GMAIL_CLIENT_SECRET);
  auth.setCredentials({ refresh_token: process.env.GMAIL_REFRESH_TOKEN });
  return google.gmail({ version: 'v1', auth });
}

async function enviarMail(para, asunto, html) {
  const gmail = getGmailEnvio();
  const mensaje = [
    'To: ' + para,
    'Subject: =?UTF-8?B?' + Buffer.from(asunto, 'utf8').toString('base64') + '?=',
    'MIME-Version: 1.0',
    'Content-Type: text/html; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    Buffer.from(html, 'utf8').toString('base64'),
  ].join('\r\n');
  const raw = Buffer.from(mensaje).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  await gmail.users.messages.send({ userId: 'me', requestBody: { raw } });
}

function escHtml(s) {
  return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function htmlMail(a, r, info) {
  const ruta = nombreLugar(a.origen) + ' → ' + nombreLugar(a.destino);
  const colores = { verde: '#2E7D32', amarillo: '#B7791F', naranja: '#E65100', rojo: '#C62828', gris: '#666' };
  const tramo = (t, titulo) => t
    ? '<tr><td style="padding:8px 12px;color:#666">' + titulo + '</td><td style="padding:8px 12px"><b>' + fechaCorta(t.fecha) + '</b> · ' +
      escHtml(t.vuelo) + ' ' + escHtml(t.hora) + ' · ' + t.origen + '→' + t.destino + '</td><td style="padding:8px 12px;text-align:right"><b>' + fmt(t.precio) + '</b></td></tr>'
    : '';
  const lista = (arr) => arr.map(t => '<li>' + fechaCorta(t.fecha) + ' — <b>' + fmt(t.precio) + '</b> (' + escHtml(t.vuelo) + ' ' + escHtml(t.hora) + ', ' + t.origen + ')</li>').join('');
  const base = process.env.APP_URL || 'https://jetsmart-three.vercel.app';
  return '<div style="font-family:Arial,Helvetica,sans-serif;max-width:620px;margin:0 auto;color:#1a1a2e">' +
    '<div style="background:linear-gradient(135deg,#0A3560,#1a5a9a);color:#fff;padding:20px 24px;border-radius:10px 10px 0 0">' +
      '<div style="font-size:13px;opacity:.8">🔔 Alerta de precio' + (a.nombre ? ' · ' + escHtml(a.nombre) : '') + '</div>' +
      '<div style="font-size:21px;font-weight:bold;margin-top:4px">✈️ ' + escHtml(ruta) + '</div>' +
      '<div style="font-size:12px;opacity:.8;margin-top:4px">Ida ' + fechaCorta(a.idaDesde) + ' a ' + fechaCorta(a.idaHasta) +
        (r.conVuelta ? ' · Vuelta ' + fechaCorta(a.vueltaDesde) + ' a ' + fechaCorta(a.vueltaHasta) : ' · Solo ida') +
        ' · ' + a.pasajeros + (a.pasajeros === 1 ? ' pasajero' : ' pasajeros') + '</div>' +
    '</div>' +
    '<div style="background:#fff;border:1px solid #e3e9f0;border-top:none;padding:20px 24px;border-radius:0 0 10px 10px">' +
      '<div style="font-size:15px;font-weight:bold;color:' + (info.titulo.indexOf('🎯') === 0 ? '#2E7D32' : '#0A3560') + '">' + info.titulo + '</div>' +
      '<table style="width:100%;border-collapse:separate;border-spacing:8px 0;margin:14px -8px"><tr>' +
        '<td style="width:33%;vertical-align:top;background:#E8F5E9;border-radius:8px;padding:12px 14px"><div style="font-size:11px;color:#666;text-transform:uppercase">Precio ahora</div><div style="font-size:24px;font-weight:bold;color:#2E7D32">' + fmt(r.total) + '</div>' +
          (a.pasajeros > 1 ? '<div style="font-size:11px;color:#666">' + fmt(r.porPersona) + ' por persona</div>' : '') + '</td>' +
        (info.anterior !== null ? '<td style="width:33%;vertical-align:top;background:#f5f7fa;border-radius:8px;padding:12px 14px"><div style="font-size:11px;color:#666;text-transform:uppercase">Antes</div><div style="font-size:24px;font-weight:bold;color:#888;text-decoration:line-through">' + fmt(info.anterior) + '</div>' +
          '<div style="font-size:12px;color:#2E7D32;font-weight:bold">' + (info.anterior > r.total ? '▼ ' + fmt(info.anterior - r.total) + ' (−' + ((1 - r.total / info.anterior) * 100).toFixed(1).replace('.', ',') + '%)' : '') + '</div></td>' : '') +
        '<td style="width:33%;vertical-align:top;background:#FFF8E1;border-radius:8px;padding:12px 14px"><div style="font-size:11px;color:#666;text-transform:uppercase">Mínimo histórico</div><div style="font-size:24px;font-weight:bold;color:#B7791F">' + fmt(info.minHistorico) + '</div>' +
          (info.nuevoMinimo ? '<div style="font-size:12px;color:#E65100;font-weight:bold">🔥 ¡Es el más bajo!</div>' : '') + '</td>' +
      '</tr></table>' +
      '<div style="background:#f5f7fa;border-left:4px solid ' + colores[info.reco.nivel] + ';padding:10px 14px;border-radius:6px;font-size:14px;margin-bottom:16px">' +
        '<b>¿Conviene comprar?</b> ' + escHtml(info.reco.texto) + '</div>' +
      '<div style="font-size:13px;font-weight:bold;color:#0A3560;margin-bottom:6px">Mejor opción</div>' +
      '<table style="width:100%;border-collapse:collapse;font-size:13px;background:#fafcff;border:1px solid #e3e9f0;border-radius:6px">' +
        tramo(r.ida, '🛫 Ida') + tramo(r.vuelta, '🛬 Vuelta') + '</table>' +
      (r.topIdas.length > 1 ? '<div style="font-size:13px;font-weight:bold;color:#0A3560;margin:16px 0 4px">Fechas de ida más baratas</div><ul style="font-size:13px;margin:0;padding-left:18px">' + lista(r.topIdas) + '</ul>' : '') +
      (r.topVueltas.length > 1 ? '<div style="font-size:13px;font-weight:bold;color:#0A3560;margin:16px 0 4px">Fechas de vuelta más baratas</div><ul style="font-size:13px;margin:0;padding-left:18px">' + lista(r.topVueltas) + '</ul>' : '') +
      '<div style="margin-top:20px;text-align:center"><a href="' + base + '" style="background:#0A3560;color:#fff;padding:10px 20px;border-radius:8px;text-decoration:none;font-weight:bold;font-size:13px">Ver estadísticas de la alerta</a> ' +
      '<a href="https://jetsmart.com/ar/es/" style="background:#E65100;color:#fff;padding:10px 20px;border-radius:8px;text-decoration:none;font-weight:bold;font-size:13px">Ir a JetSMART</a></div>' +
      '<div style="font-size:11px;color:#aaa;margin-top:16px;text-align:center">Precios de la API pública de JetSMART, tarifa base por persona con impuestos. Chequeado el ' + ahoraStr() + '.</div>' +
    '</div></div>';
}

// ── Chequeo completo de una alerta ──────────────────────────────
async function chequearAlerta(sheets, SHEET_ID, a, cache, opciones) {
  opciones = opciones || {};
  const ahora = ahoraStr();
  const hoy = getHoy();

  // Alerta vencida: el rango de ida ya paso. Se pausa sola.
  if (a.idaHasta < hoy) {
    await setActiva(sheets, SHEET_ID, a.fila, false);
    await sheets.spreadsheets.values.update({
      spreadsheetId: SHEET_ID, range: `'${SHEET_ALERTAS}'!S${a.fila}`, valueInputOption: 'RAW',
      requestBody: { values: [['Vencida: el rango de ida ya pasó']] },
    });
    return { id: a.id, estado: 'vencida' };
  }

  let r;
  try {
    r = await consultarAlerta(a, cache);
  } catch (e) {
    await sheets.spreadsheets.values.update({
      spreadsheetId: SHEET_ID, range: `'${SHEET_ALERTAS}'!N${a.fila}:S${a.fila}`, valueInputOption: 'RAW',
      requestBody: { values: [[ahora, a.ultimoTotal ?? '', a.minHistorico ?? '', a.fechaMinHistorico, a.detalle ? JSON.stringify(a.detalle) : '', 'Error: ' + e.message]] },
    });
    return { id: a.id, estado: 'error', error: e.message };
  }

  const anterior = a.ultimoTotal;
  const total = r.total;
  const primerChequeo = anterior === null && a.minHistorico === null;
  const bajo = total !== null && anterior !== null && total < anterior * (1 - UMBRAL_BAJA);
  const nuevoMinimo = total !== null && a.minHistorico !== null && total < a.minHistorico;
  const llegoObjetivo = total !== null && a.precioObjetivo && total <= a.precioObjetivo &&
    (anterior === null || anterior > a.precioObjetivo);
  const minHistorico = total === null ? a.minHistorico : (a.minHistorico === null ? total : Math.min(a.minHistorico, total));
  const fechaMin = (total !== null && minHistorico === total && (nuevoMinimo || a.minHistorico === null)) ? ahora : a.fechaMinHistorico;

  // Historial de totales (para la recomendacion)
  const chequeos = await safeGet(sheets, SHEET_ID, `'${SHEET_CHEQUEOS}'!A2:K20000`);
  const historial = chequeos.filter(c => c[1] === a.id).map(c => num(c[8]));
  historial.push(total);
  const reco = recomendar(a, total, historial);

  let aviso = '';
  if (llegoObjetivo) aviso = 'objetivo';
  else if (bajo) aviso = nuevoMinimo ? 'nuevo-minimo' : 'baja';
  else if (primerChequeo && total !== null) aviso = 'inicio';

  let mailEnviado = false, mailError = '';
  const para = a.email || process.env.ALERTAS_EMAIL;
  if (aviso && para && !opciones.sinMail) {
    const ruta = a.origen + '→' + a.destino;
    const titulos = {
      objetivo:       ['🎯 ¡Llegó a tu precio objetivo!', '🎯 ' + ruta + ' llegó a ' + fmt(total)],
      'nuevo-minimo': ['🔥 Bajó ' + fmt(anterior - total) + ': es el precio más bajo desde que lo seguimos', '🔥 Bajó ' + ruta + ': ' + fmt(total) + ' (mínimo histórico)'],
      baja:           ['⬇️ Bajó ' + fmt(anterior - total) + ' desde el último chequeo', '⬇️ Bajó ' + ruta + ': ' + fmt(total)],
      inicio:         ['✅ Alerta activada. Este es el precio de partida; te aviso cuando baje.', '✅ Alerta activada ' + ruta + ': ' + fmt(total)],
    };
    try {
      await enviarMail(para, titulos[aviso][1], htmlMail(a, r, {
        titulo: titulos[aviso][0], anterior, minHistorico, nuevoMinimo, reco,
      }));
      mailEnviado = true;
    } catch (e) {
      mailError = e.message;
    }
  }

  const variacion = (total !== null && anterior !== null) ? total - anterior : '';
  const detalle = { ida: r.ida, vuelta: r.vuelta, porPersona: r.porPersona, reco, topIdas: r.topIdas, topVueltas: r.topVueltas };
  const estado = total === null ? 'Sin vuelos con precio en el rango'
    : 'OK' + (aviso ? ' · aviso: ' + aviso + (mailEnviado ? ' (mail enviado)' : mailError ? ' (mail falló: ' + mailError + ')' : para ? '' : ' (sin email configurado)') : '');

  await sheets.spreadsheets.values.update({
    spreadsheetId: SHEET_ID, range: `'${SHEET_ALERTAS}'!N${a.fila}:S${a.fila}`, valueInputOption: 'RAW',
    requestBody: { values: [[ahora, total ?? '', minHistorico ?? '', fechaMin || '', JSON.stringify(detalle), estado]] },
  });
  await sheets.spreadsheets.values.append({
    spreadsheetId: SHEET_ID, range: `'${SHEET_CHEQUEOS}'!A:K`, valueInputOption: 'RAW', insertDataOption: 'INSERT_ROWS',
    requestBody: { values: [[
      ahora, a.id,
      r.ida ? r.ida.precio : '', r.ida ? r.ida.fecha : '', r.ida ? r.ida.vuelo + ' ' + r.ida.hora + ' ' + r.ida.origen : '',
      r.vuelta ? r.vuelta.precio : '', r.vuelta ? r.vuelta.fecha : '', r.vuelta ? r.vuelta.vuelo + ' ' + r.vuelta.hora + ' ' + r.vuelta.origen : '',
      total ?? '', variacion, aviso + (mailEnviado ? ' (mail)' : ''),
    ]] },
  });

  // Precio por fecha: solo se guarda cuando cambia respecto del ultimo registrado.
  const precios = await safeGet(sheets, SHEET_ID, `'${SHEET_PRECIOS}'!A2:I100000`);
  const ultimoPorFecha = {};
  precios.filter(p => p[1] === a.id).forEach(p => { ultimoPorFecha[p[2] + '|' + p[3]] = num(p[8]); });
  const nuevas = [];
  [['IDA', r.idas], ['VUELTA', r.vueltas]].forEach(([tramo, porFecha]) => {
    Object.values(porFecha).forEach(p => {
      if (ultimoPorFecha[tramo + '|' + p.fecha] !== p.precio) {
        nuevas.push([ahora, a.id, tramo, p.fecha, p.origen, p.destino, p.vuelo, p.hora, p.precio]);
      }
    });
  });
  if (nuevas.length) {
    await sheets.spreadsheets.values.append({
      spreadsheetId: SHEET_ID, range: `'${SHEET_PRECIOS}'!A:I`, valueInputOption: 'RAW', insertDataOption: 'INSERT_ROWS',
      requestBody: { values: nuevas },
    });
  }

  return { id: a.id, estado: 'ok', total, anterior, aviso, mailEnviado, mailError, reco };
}

async function leerHistorial(sheets, SHEET_ID, id) {
  const [chequeos, precios] = await Promise.all([
    safeGet(sheets, SHEET_ID, `'${SHEET_CHEQUEOS}'!A2:K20000`),
    safeGet(sheets, SHEET_ID, `'${SHEET_PRECIOS}'!A2:I100000`),
  ]);
  return {
    chequeos: chequeos.filter(c => c[1] === id).map(c => ({
      fecha: c[0], minIda: num(c[2]), fechaIda: c[3] || '', vueloIda: c[4] || '',
      minVuelta: num(c[5]), fechaVuelta: c[6] || '', vueloVuelta: c[7] || '',
      total: num(c[8]), variacion: num(c[9]), aviso: c[10] || '',
    })),
    precios: precios.filter(p => p[1] === id).map(p => ({
      fecha: p[0], tramo: p[2], fechaVuelo: p[3], origen: p[4], destino: p[5], vuelo: p[6], hora: p[7], precio: num(p[8]),
    })),
  };
}

module.exports = {
  GRUPOS, NOMBRE_GRUPO,
  asegurarHojas, leerAlertas, validarAlerta, crearAlerta, editarAlerta, setActiva, eliminarAlerta,
  chequearAlerta, leerHistorial, consultarAlerta, recomendar, htmlMail, mejorCombinacion,
};
