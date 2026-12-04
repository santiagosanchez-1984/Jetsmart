// Regla de «Abierto» (definida por Santiago, 04/12/2026):
//   si un tramo que todavía no voló cambia de horario —se ADELANTA 15 minutos o más,
//   o se ATRASA más de 59 minutos (60 o más)— la reserva queda «Abierto»
//   (JetSMART da cambio de fecha sin costo o devolución). Vale para la ida o la vuelta.
//
// Fuentes de cambios en el Gmail, procesadas en orden de llegada:
//   1. «Confirmación Itinerario» (jetsmart@mg.jetsmart.com): el itinerario vigente. Puede ser un cambio
//      que hiciste vos, así que actualiza los datos SIN aplicar la regla.
//   2. «Modificación de Itinerario» (contacto@ai.jetsmart.com): cambio de JetSMART. Aplica la regla.
//      Viene en dos formatos: lista de tramos ("JA3061 - RES (RES) - 29/01/2027 21:11 - → - ...")
//      o campos "custom2: 3065 custom3: RES custom11: 2026-10-05 custom12: 23:10" (reprogramación de un tramo).
// Cada mail se procesa una sola vez (ids en la hoja oculta "MailsProcesados").

const { dmyAiso, isoDmy, padHora, iataACiudad, ciudadAIata, MESES, parsearConfirmacion } = require('./jetsmart');

const ADELANTO_ABRE = 15; // minutos (15 justos abre)
const ATRASO_ABRE = 60;   // minutos (más de 59)

/** ¿Este cambio (en minutos; negativo = adelanto) deja la reserva abierta? */
function abre(min) { return min >= ATRASO_ABRE || min <= -ADELANTO_ABRE; }

/** dd/mm/yyyy + HH:MM (hora argentina) → milisegundos UTC. */
function salidaMs(fecha, hora) {
  const iso = dmyAiso(fecha);
  const h = padHora(hora);
  if (!iso || !/^\d{2}:\d{2}$/.test(h)) return null;
  const [y, m, d] = iso.split('-').map(Number);
  const [hh, mm] = h.split(':').map(Number);
  return Date.UTC(y, m - 1, d, hh + 3, mm); // Argentina = UTC-3
}

const COLS = {
  ida:    { fecha: 6,  vuelo: 7,  origen: 8,  salida: 9,  destino: 10, llegada: 11 },
  vuelta: { fecha: 12, vuelo: 13, origen: 14, salida: 15, destino: 16, llegada: 17 },
};

function htmlATexto(html) {
  return String(html || '').replace(/<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ').replace(/&rarr;/g, '→').replace(/&#8594;/g, '→').replace(/&[a-z#0-9]+;/gi, ' ').replace(/\s+/g, ' ');
}

/** Formato 1 de «Modificación de Itinerario»: lista de tramos. */
function parsearModificacionTramos(texto) {
  const re = /((?:JA|WJ)\d{3,4})\s*-\s*[^→]*?\(([A-Z]{3})\)\s*-\s*(\d{2}\/\d{2}\/\d{4})\s+(\d{1,2}:\d{2})\s*-\s*→\s*-\s*[^→]*?\(([A-Z]{3})\)\s*-\s*(\d{2}\/\d{2}\/\d{4})\s+(\d{1,2}:\d{2})/g;
  const tramos = [];
  let m;
  while ((m = re.exec(texto)) !== null) {
    tramos.push({ vuelo: m[1], origen: m[2], fecha: m[3], salida: padHora(m[4]), destino: m[5], llegada: padHora(m[7]), fechaLlegada: m[6] });
  }
  return tramos;
}

/** Formato 2: campos customN (reprogramación de un tramo puntual). */
function parsearModificacionCampos(texto) {
  const c = {};
  const re = /custom(\d+):\s*(.*?)(?=\s*custom\d+:|$)/g;
  let m;
  while ((m = re.exec(texto)) !== null) c[m[1]] = m[2].trim();
  if (!c['2'] || !c['3'] || !/^\d{4}-\d{2}-\d{2}$/.test(c['11'] || '') || !/^\d{1,2}:\d{2}$/.test(c['12'] || '')) return null;
  return { codigo: c['6'] || '', numero: c['2'].replace(/\D/g, ''), origen: c['3'], destino: c['4'] || '', fecha: isoDmy(c['11']), salida: padHora(c['12']) };
}

function leerTramo(row, k) {
  const c = COLS[k];
  return { fecha: (row[c.fecha] || '').trim(), vuelo: (row[c.vuelo] || '').trim(), origen: (row[c.origen] || '').trim(),
           salida: padHora((row[c.salida] || '').trim()), destino: (row[c.destino] || '').trim(), llegada: padHora((row[c.llegada] || '').trim()) };
}

// Mismo valor "en sustancia": sin tildes/mayúsculas y horas con o sin cero adelante.
const norm = (v) => String(v || '').trim().toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/^0(\d:)/, '$1');
function poner(row, col, valor) { if (valor && norm(row[col]) !== norm(valor)) row[col] = valor; }

function escribirTramo(row, k, t) {
  const c = COLS[k];
  poner(row, c.fecha, t.fecha);
  poner(row, c.vuelo, t.vuelo);
  if (t.origen) poner(row, c.origen, iataACiudad(t.origen));
  poner(row, c.salida, padHora(t.salida));
  if (t.destino) poner(row, c.destino, iataACiudad(t.destino));
  poner(row, c.llegada, padHora(t.llegada));
}

/** ¿A qué tramo de la fila corresponde este tramo del mail? Por origen; si no, por orden. */
function tramoDe(row, origenIata, indice) {
  if (ciudadAIata(leerTramo(row, 'ida').origen) === origenIata) return 'ida';
  if (ciudadAIata(leerTramo(row, 'vuelta').origen) === origenIata) return 'vuelta';
  return indice === 0 ? 'ida' : 'vuelta';
}

const corto = (t) => (t.fecha ? t.fecha.slice(0, 5) : '') + ' ' + (t.salida || '') + (t.vuelo ? ' · ' + t.vuelo : '');

/**
 * Aplica sobre una copia de la fila los mails nuevos de esa reserva (ya ordenados del más viejo al más nuevo).
 * mails: [{ id, ms, tipo: 'itinerario'|'modificacion', html }]
 * Devuelve { row, eventos, abre }.
 */
function aplicarMails(rowOriginal, codigo, mails) {
  const row = rowOriginal.slice();
  while (row.length < 18) row.push('');
  const estado = (row[1] || '').trim();
  const eventos = [];
  let abrio = false;
  let reprogramo = false; // la reprogramaste vos (mail de confirmación con otra fecha/hora)

  // Aplica un tramo nuevo con la regla: el cambio tiene que haber llegado antes de que saliera el vuelo.
  function conRegla(k, nuevo, ms, fuente) {
    const antes = leerTramo(row, k);
    const a = salidaMs(antes.fecha, antes.salida), b = salidaMs(nuevo.fecha, nuevo.salida);
    if (a !== null && b !== null && a !== b) {
      const min = Math.round((b - a) / 60000);
      const aplica = ms < a && estado !== 'Tomado';
      const abreAhora = aplica && abre(min);
      if (abreAhora) abrio = true;
      eventos.push({ tramo: k === 'ida' ? 'Ida' : 'Vuelta', antes: corto(antes), ahora: corto(nuevo), minutos: min, abre: abreAhora, fuente });
    }
    escribirTramo(row, k, nuevo);
  }

  for (const m of mails) {
    const texto = htmlATexto(m.html);
    if (m.tipo === 'itinerario') {
      const p = parsearConfirmacion(m.html);
      if (!p || p.codigo !== codigo) continue;
      ['ida', 'vuelta'].forEach((k) => {
        const nuevo = p[k];
        if (!nuevo) return;
        const antes = leerTramo(row, k);
        const a = salidaMs(antes.fecha, antes.salida), b = salidaMs(nuevo.fecha, nuevo.salida);
        if (a !== null && b !== null && a !== b) {
          // Si JetSMART la había abierto y después la reprogramaste vos, ya usaste el cambio: deja de estar abierta.
          const usado = abrio || estado === 'Abierto';
          if (usado) abrio = false;
          reprogramo = true;
          eventos.push({ tramo: k === 'ida' ? 'Ida' : 'Vuelta', antes: corto(antes), ahora: corto(nuevo), minutos: Math.round((b - a) / 60000), abre: false, fuente: usado ? 'La reprogramaste (usaste el cambio)' : 'Confirmación de itinerario' });
        }
        escribirTramo(row, k, nuevo);
      });
      continue;
    }
    // Modificación de JetSMART
    if (!new RegExp('\\b' + codigo + '\\b').test(texto)) continue;
    const tramos = parsearModificacionTramos(texto);
    if (tramos.length) {
      tramos.forEach((t, i) => conRegla(tramoDe(row, t.origen, i), t, m.ms, 'Modificación de JetSMART'));
      continue;
    }
    const c = parsearModificacionCampos(texto);
    if (c && (!c.codigo || c.codigo === codigo)) {
      // Reprogramación de un tramo: solo si es el mismo vuelo y el mismo día que tenemos guardado.
      ['ida', 'vuelta'].forEach((k) => {
        const t = leerTramo(row, k);
        if (t.vuelo.replace(/\D/g, '') === c.numero && ciudadAIata(t.origen) === c.origen && t.fecha === c.fecha) {
          conRegla(k, { fecha: c.fecha, salida: c.salida }, m.ms, 'Reprogramación de JetSMART');
        }
      });
    }
  }

  // «Tomado» (ya voladas) y «Devuelto» no cambian. «Abierto» solo cambia si la reprogramaste vos:
  // ahí usaste el cambio → toma la fecha nueva y vuelve a Pendiente (o queda Abierta si JetSMART la movió otra vez después).
  if (estado === 'Tomado' || estado === 'Devuelto') return { row: rowOriginal.slice(), eventos: [], abre: false };
  if (estado === 'Abierto' && !reprogramo) return { row: rowOriginal.slice(), eventos: [], abre: false };
  if (estado === 'Abierto' && reprogramo) { row[1] = abrio ? 'Abierto' : 'Pendiente'; row[2] = 'Si'; }

  // Año y mes salen de la fecha de ida (solo si cambió la fecha).
  const fi = (row[COLS.ida.fecha] || '').split('/');
  if (fi.length === 3 && row[COLS.ida.fecha] !== rowOriginal[COLS.ida.fecha]) { row[4] = fi[2]; row[5] = MESES[parseInt(fi[1], 10) - 1] || row[5]; }
  if (abrio && estado !== 'Abierto' && estado !== 'Tomado') row[1] = 'Abierto';
  return { row, eventos, abre: abrio };
}

module.exports = { norm, abre, salidaMs, aplicarMails, parsearModificacionTramos, parsearModificacionCampos, htmlATexto, ADELANTO_ABRE, ATRASO_ABRE };
