const { google } = require('googleapis');
const { authenticate } = require('./auth');

const SPREADSHEET_ID = '1RRVvrNopcHm-HpKDbUrRE3yMGHNYArNtQNJuvG_-rmE';
const SHEET_NAME = 'Vuelos JetSMART';

const NEW_ROW = [
  'WYQTSG',          // A - Código Reserva
  'Pendiente',        // B - ESTADO
  'No',               // C - ¿Reprogramado?
  'HECTOR SANTIAGO SANCHEZ', // D - Titular
  2026,               // E - Año
  'Junio',            // F - Mes
  '08/06/2026',       // G - Fecha Ida
  'JA3065',           // H - Vuelo Ida
  'Resistencia',      // I - Origen Ida
  '22:58',            // J - Salida Ida
  'Buenos Aires (AEP)', // K - Destino Ida
  '00:29',            // L - Llegada Ida
  '13/06/2026',       // M - Fecha Vuelta
  'JA3064',           // N - Vuelo Vuelta
  'Buenos Aires (AEP)', // O - Origen Vuelta
  '16:51',            // P - Salida Vuelta
  'Resistencia',      // Q - Destino Vuelta
  '18:26',            // R - Llegada Vuelta
  '',                 // S - Tramos adicionales
  0,                  // T - N° reprog.
  '2025-10-08',       // U - Fecha emisión
];

authenticate().then(async auth => {
  const sheets = google.sheets({ version: 'v4', auth });

  // 1. Get sheet metadata to find sheetId
  const meta = await sheets.spreadsheets.get({
    spreadsheetId: SPREADSHEET_ID,
    fields: 'sheets.properties'
  });
  const sheetProp = meta.data.sheets.find(s => s.properties.title === SHEET_NAME);
  if (!sheetProp) throw new Error(`Hoja "${SHEET_NAME}" no encontrada`);
  const sheetId = sheetProp.properties.sheetId;
  console.log(`Hoja "${SHEET_NAME}" encontrada, sheetId=${sheetId}`);

  // 2. Read column A to find codes and locate insert position
  const dataRes = await sheets.spreadsheets.values.get({
    spreadsheetId: SPREADSHEET_ID,
    range: `${SHEET_NAME}!A:A`,
  });
  const codes = dataRes.data.values || [];
  console.log(`Total filas con datos en col A: ${codes.length}`);

  // Find row of V1R85B (05/06) - WYQTSG (08/06) goes right after it
  let insertAfterIndex = -1;
  for (let i = 0; i < codes.length; i++) {
    if (codes[i][0] === 'V1R85B') {
      insertAfterIndex = i; // 0-based index
      break;
    }
  }
  if (insertAfterIndex === -1) {
    // fallback: insert after M6YYRS (11/06)
    for (let i = 0; i < codes.length; i++) {
      if (codes[i][0] === 'M6YYRS') {
        insertAfterIndex = i;
        break;
      }
    }
  }
  if (insertAfterIndex === -1) throw new Error('No se encontró fila de referencia para insertar');

  const insertRowIndex = insertAfterIndex + 1; // 0-based row to insert at (pushes existing down)
  const insertRowNumber = insertRowIndex + 1;   // 1-based for display
  console.log(`Insertando en fila ${insertRowNumber} (después de fila ${insertAfterIndex + 1} = ${codes[insertAfterIndex][0]})`);

  // 3. Get formatting from the reference row (insertAfterIndex, 0-based = row after header)
  const refRowNum = insertAfterIndex + 1; // 1-based
  const formatRes = await sheets.spreadsheets.get({
    spreadsheetId: SPREADSHEET_ID,
    ranges: [`${SHEET_NAME}!A${refRowNum}:U${refRowNum}`],
    includeGridData: true,
  });
  const refRowData = formatRes.data.sheets[0].data[0].rowData[0];

  // 4. Insert blank row at position
  await sheets.spreadsheets.batchUpdate({
    spreadsheetId: SPREADSHEET_ID,
    requestBody: {
      requests: [{
        insertDimension: {
          range: {
            sheetId,
            dimension: 'ROWS',
            startIndex: insertRowIndex,
            endIndex: insertRowIndex + 1,
          },
          inheritFromBefore: true,
        }
      }]
    }
  });
  console.log('Fila en blanco insertada');

  // 5. Write values into the new row
  const newRowRange = `${SHEET_NAME}!A${insertRowNumber}:U${insertRowNumber}`;
  await sheets.spreadsheets.values.update({
    spreadsheetId: SPREADSHEET_ID,
    range: newRowRange,
    valueInputOption: 'USER_ENTERED',
    requestBody: { values: [NEW_ROW] },
  });
  console.log(`Valores escritos en ${newRowRange}`);

  // 6. Copy cell format from reference row into new row
  if (refRowData && refRowData.values) {
    const formatRequests = refRowData.values.map((cell, colIdx) => {
      if (!cell.effectiveFormat) return null;
      return {
        repeatCell: {
          range: {
            sheetId,
            startRowIndex: insertRowIndex,
            endRowIndex: insertRowIndex + 1,
            startColumnIndex: colIdx,
            endColumnIndex: colIdx + 1,
          },
          cell: {
            userEnteredFormat: cell.effectiveFormat,
          },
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

  console.log('\n✅ WYQTSG agregado exitosamente a la planilla.');
}).catch(err => {
  console.error('Error:', err.message || err);
  process.exit(1);
});
