const { google } = require('googleapis');
const { authenticate } = require('./auth');

const SPREADSHEET_ID = '1RRVvrNopcHm-HpKDbUrRE3yMGHNYArNtQNJuvG_-rmE';
const SHEET_NAME = 'Vuelos JetSMART';

// H4BI2C: AEP→FLN 13/12/2024, FLN→AEP 18/12/2024. Múltiples re-confirmaciones = reprogramado.
const NEW_ROW = [
  'H4BI2C',                    // A - Código Reserva
  'Tomado',                    // B - ESTADO
  'Sí',                        // C - ¿Reprogramado?
  'HECTOR SANTIAGO SANCHEZ',   // D - Titular
  2024,                        // E - Año
  'Diciembre',                 // F - Mes
  '13/12/2024',                // G - Fecha Ida
  'JA3820',                    // H - Vuelo Ida
  'Buenos Aires (AEP)',        // I - Origen Ida
  '16:55',                     // J - Salida Ida
  'Florianópolis',             // K - Destino Ida
  '19:00',                     // L - Llegada Ida
  '18/12/2024',                // M - Fecha Vuelta
  'JA3821',                    // N - Vuelo Vuelta
  'Florianópolis',             // O - Origen Vuelta
  '19:50',                     // P - Salida Vuelta
  'Buenos Aires (AEP)',        // Q - Destino Vuelta
  '22:00',                     // R - Llegada Vuelta
  '',                          // S - Tramos adicionales
  1,                           // T - N° reprog.
  '2023-08-01',                // U - Fecha emisión
];

authenticate().then(async auth => {
  const sheets = google.sheets({ version: 'v4', auth });

  const meta = await sheets.spreadsheets.get({
    spreadsheetId: SPREADSHEET_ID,
    fields: 'sheets.properties'
  });
  const sheetProp = meta.data.sheets.find(s => s.properties.title === SHEET_NAME);
  if (!sheetProp) throw new Error(`Hoja "${SHEET_NAME}" no encontrada`);
  const sheetId = sheetProp.properties.sheetId;

  // Find B4YPVS (01/12/2024) — H4BI2C (13/12/2024) goes right before it
  const dataRes = await sheets.spreadsheets.values.get({
    spreadsheetId: SPREADSHEET_ID,
    range: `${SHEET_NAME}!A:A`,
  });
  const codes = dataRes.data.values || [];

  let insertAfterIndex = -1;
  for (let i = 0; i < codes.length; i++) {
    if (codes[i][0] === 'B4YPVS') {
      insertAfterIndex = i - 1; // insert BEFORE B4YPVS
      break;
    }
  }
  if (insertAfterIndex < 0) throw new Error('No se encontró B4YPVS como referencia');

  const insertRowIndex = insertAfterIndex + 1;
  const insertRowNumber = insertRowIndex + 1;
  console.log(`Insertando en fila ${insertRowNumber} (antes de B4YPVS)`);

  // Get formatting from the row above (a "Tomado" row)
  const refRowNum = insertAfterIndex + 1;
  const formatRes = await sheets.spreadsheets.get({
    spreadsheetId: SPREADSHEET_ID,
    ranges: [`${SHEET_NAME}!A${refRowNum}:U${refRowNum}`],
    includeGridData: true,
  });
  const refRowData = formatRes.data.sheets[0].data[0].rowData[0];

  // Insert blank row
  await sheets.spreadsheets.batchUpdate({
    spreadsheetId: SPREADSHEET_ID,
    requestBody: {
      requests: [{
        insertDimension: {
          range: { sheetId, dimension: 'ROWS', startIndex: insertRowIndex, endIndex: insertRowIndex + 1 },
          inheritFromBefore: true,
        }
      }]
    }
  });
  console.log('Fila en blanco insertada');

  // Write values
  const range = `${SHEET_NAME}!A${insertRowNumber}:U${insertRowNumber}`;
  await sheets.spreadsheets.values.update({
    spreadsheetId: SPREADSHEET_ID,
    range,
    valueInputOption: 'USER_ENTERED',
    requestBody: { values: [NEW_ROW] },
  });
  console.log(`Valores escritos en ${range}`);

  // Copy formatting
  if (refRowData && refRowData.values) {
    const formatRequests = refRowData.values.map((cell, colIdx) => {
      if (!cell.effectiveFormat) return null;
      return {
        repeatCell: {
          range: { sheetId, startRowIndex: insertRowIndex, endRowIndex: insertRowIndex + 1, startColumnIndex: colIdx, endColumnIndex: colIdx + 1 },
          cell: { userEnteredFormat: cell.effectiveFormat },
          fields: 'userEnteredFormat(backgroundColor,textFormat,horizontalAlignment,verticalAlignment,borders,numberFormat)',
        }
      };
    }).filter(Boolean);

    if (formatRequests.length > 0) {
      await sheets.spreadsheets.batchUpdate({
        spreadsheetId: SPREADSHEET_ID,
        requestBody: { requests: formatRequests },
      });
      console.log(`Formato copiado (${formatRequests.length} celdas)`);
    }
  }

  console.log('\n✅ H4BI2C agregado exitosamente.');
}).catch(err => {
  console.error('Error:', err.message || err);
  process.exit(1);
});
