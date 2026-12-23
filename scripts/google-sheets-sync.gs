const RADAR_BASE_URL = 'https://radar-rsy.store';
const RADAR_SYNC_TOKEN = 'REEMPLAZA_CON_EL_TOKEN_DE_RADAR';
const PROTECTED_SPREADSHEET_IDS = {
  '1xKxluRrjCTlu0jaVl6lHlYnejJpFFRbpJXlPBm6H-tc': true,
};

const TAB_PRINCIPAL = 'Principal';
const TAB_HISTORICO = 'Histórico';

const MANUAL_SECTION_ROW = 4;
const MANUAL_HEADER_ROW = 6;
const MANUAL_START_ROW = 7;
const MANUAL_ROWS = 100;
const MANUAL_STATUS_COL = 6;
const MANUAL_APPLIED_COL = 7;

const CURRENT_SECTION_ROW = 108;
const CURRENT_START_ROW = 109;
const CURRENT_ROWS = 18;

const HISTORY_SECTION_ROW = 128;
const HISTORY_HEADER_ROW = 129;
const HISTORY_START_ROW = 130;
const HISTORY_LIMIT = 60;

const COLORS = {
  navy: '#1f2937',
  navyLight: '#374151',
  amber: '#b45309',
  amberBg: '#fef3c7',
  grayBg: '#f3f4f6',
  grayText: '#4b5563',
  greenBg: '#dcfce7',
  greenText: '#166534',
  blueBg: '#dbeafe',
  blueText: '#1e40af',
  redBg: '#fee2e2',
  redText: '#991b1b',
  white: '#ffffff',
  border: '#d1d5db',
};

function onOpen() {
  SpreadsheetApp.getUi()
    .createMenu('Radar')
    .addItem('Sincronizar ahora', 'syncNowFromMenu')
    .addSeparator()
    .addItem('Configurar / reparar sincronización', 'setupFromMenu')
    .addItem('Estado de sincronización', 'showStatusFromMenu')
    .addToUi();
}

function setupFromMenu() {
  try {
    const result = setup();
    SpreadsheetApp.getUi().alert(
      'Radar',
      result && result.ok
        ? `Sincronización configurada y ejecutada.\nEmpleados: ${result.employees}\nEntradas manuales: ${result.entries}`
        : `No se pudo completar: ${result && result.message ? result.message : 'Error desconocido'}`,
      SpreadsheetApp.getUi().ButtonSet.OK
    );
  } catch (err) {
    SpreadsheetApp.getUi().alert('Radar', `No se pudo configurar: ${err && err.message ? err.message : err}`, SpreadsheetApp.getUi().ButtonSet.OK);
  }
}

function showStatusFromMenu() {
  const props = PropertiesService.getScriptProperties();
  const lastSync = props.getProperty('radarLastSync') || 'Nunca';
  const lastError = props.getProperty('radarLastSyncError') || 'Ninguno';
  const token = props.getProperty('RADAR_SYNC_TOKEN') || RADAR_SYNC_TOKEN;
  const configured = Boolean(token && token.indexOf('REEMPLAZA') !== 0);
  const lines = [
    `Archivo: ${SpreadsheetApp.getActiveSpreadsheet().getId()}`,
    `URL Radar: ${getRadarBaseUrl_()}`,
    `Token configurado: ${configured ? 'Sí' : 'No'}`,
    `Última sincronización: ${lastSync}`,
    `Último error: ${lastError}`,
  ];
  SpreadsheetApp.getUi().alert('Radar', lines.join('\n'), SpreadsheetApp.getUi().ButtonSet.OK);
}

function setup() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  assertSafeSpreadsheet_(ss);
  ensureBaseSheets_(ss);
  ensureTriggers_();
  const result = syncNow();
  if (!result || !result.ok) {
    throw new Error(result && result.message ? result.message : 'No se pudo sincronizar con Radar');
  }
  return result;
}

function syncNowFromMenu() {
  const result = syncNow();
  const ui = SpreadsheetApp.getUi();
  if (result && result.ok) {
    ui.alert(
      'Radar',
      `Sincronizado correctamente.\nEmpleados: ${result.employees}\nEntradas manuales: ${result.entries}`,
      ui.ButtonSet.OK
    );
  } else {
    ui.alert('Radar', `No se pudo sincronizar: ${result && result.message ? result.message : 'Error desconocido'}`, ui.ButtonSet.OK);
  }
}

function installTriggers() {
  ensureTriggers_();
  return 'Triggers instalados';
}

function ensureTriggers_() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const triggers = ScriptApp.getProjectTriggers();
  for (const trigger of triggers) {
    const handler = trigger.getHandlerFunction();
    if (handler === 'syncNow' || handler === 'onSheetEdit') {
      ScriptApp.deleteTrigger(trigger);
    }
  }
  ScriptApp.newTrigger('syncNow').timeBased().everyMinutes(5).create();
  ScriptApp.newTrigger('onSheetEdit').forSpreadsheet(ss).onEdit().create();
}

function onSheetEdit(e) {
  if (!e || !e.range) return;
  const sheet = e.range.getSheet();
  if (!sheet) return;
  const sheetName = sheet.getName();
  if (sheetName === TAB_PRINCIPAL || sheetName === TAB_HISTORICO) {
    SpreadsheetApp.getActiveSpreadsheet().toast('Esta hoja es de solo lectura. Edita la tabla manual en la pestaña del empleado.', 'Radar', 4);
    return;
  }
  const tabs = readEmployeeTabs_();
  if (!tabs[sheetName]) return;
  const startRow = e.range.getRow();
  const endRow = startRow + e.range.getNumRows() - 1;
  const startCol = e.range.getColumn();
  const endCol = startCol + e.range.getNumColumns() - 1;
  if (endRow < MANUAL_START_ROW || startRow >= MANUAL_START_ROW + MANUAL_ROWS) return;
  if (endCol < 2 || startCol > 5) return;
  Utilities.sleep(500);
  syncNow();
}

function syncNow() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  assertSafeSpreadsheet_(ss);
  const lock = LockService.getDocumentLock();
  if (!lock.tryLock(30000)) {
    return { ok: false, message: 'Ya hay una sincronización en curso.' };
  }
  try {
    const entries = collectManualEntries_(ss);
    const data = postToRadar_(ss, entries);
    applySnapshot_(ss, data, entries);
    PropertiesService.getScriptProperties().setProperty('radarLastSync', new Date().toISOString());
    PropertiesService.getScriptProperties().deleteProperty('radarLastSyncError');
    return { ok: true, employees: (data.employees || []).length, entries: entries.length };
  } catch (err) {
    const message = err && err.message ? err.message : String(err);
    PropertiesService.getScriptProperties().setProperty('radarLastSyncError', message);
    PropertiesService.getScriptProperties().setProperty('radarLastSync', new Date().toISOString());
    writeSyncErrorBanner_(ss, message);
    console.error('Radar sync error: ' + message);
    return { ok: false, message };
  } finally {
    lock.releaseLock();
  }
}

function assertSafeSpreadsheet_(ss) {
  const id = ss.getId();
  if (PROTECTED_SPREADSHEET_IDS[id]) {
    throw new Error('Este archivo está protegido y no debe modificarse. Usa el archivo nuevo de nómina.');
  }
}

function getRadarBaseUrl_() {
  const fromProps = PropertiesService.getScriptProperties().getProperty('RADAR_BASE_URL');
  const base = (fromProps || RADAR_BASE_URL || '').trim().replace(/\/+$/, '');
  if (!base) throw new Error('Falta configurar RADAR_BASE_URL.');
  return base;
}

function getRadarToken_() {
  const props = PropertiesService.getScriptProperties();
  const token = (props.getProperty('RADAR_SYNC_TOKEN') || RADAR_SYNC_TOKEN || '').trim();
  if (!token || token.indexOf('REEMPLAZA') === 0) {
    throw new Error('Falta configurar el token de sincronización de Radar en el script.');
  }
  return token;
}

function postToRadar_(ss, entries) {
  const url = `${getRadarBaseUrl_()}/api/integrations/google-sheets/sync`;
  const payload = {
    token: getRadarToken_(),
    spreadsheetId: ss.getId(),
    entries,
  };
  const response = UrlFetchApp.fetch(url, {
    method: 'post',
    contentType: 'application/json',
    headers: { Accept: 'application/json' },
    payload: JSON.stringify(payload),
    muteHttpExceptions: true,
  });
  const status = response.getResponseCode();
  const text = response.getContentText();
  let parsed = null;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new Error(`Radar respondió ${status} con una respuesta inválida.`);
  }
  if (status < 200 || status >= 300 || !parsed || !parsed.ok) {
    throw new Error(parsed && parsed.message ? parsed.message : `Radar respondió ${status}.`);
  }
  return parsed;
}

function readEmployeeTabs_() {
  const raw = PropertiesService.getDocumentProperties().getProperty('radarEmployeeTabs');
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch (err) {
    return {};
  }
}

function saveEmployeeTabs_(tabs) {
  PropertiesService.getDocumentProperties().setProperty('radarEmployeeTabs', JSON.stringify(tabs));
}

function collectManualEntries_(ss) {
  const tabs = readEmployeeTabs_();
  const entries = [];
  const seenIds = {};
  const sheetNames = Object.keys(tabs);
  for (const sheetName of sheetNames) {
    const employeeId = Number(tabs[sheetName]);
    if (!employeeId) continue;
    const sheet = ss.getSheetByName(sheetName);
    if (!sheet) continue;
    const values = sheet.getRange(MANUAL_START_ROW, 1, MANUAL_ROWS, 5).getValues();
    for (let i = 0; i < values.length; i++) {
      const rowNumber = MANUAL_START_ROW + i;
      const idValue = String(values[i][0] == null ? '' : values[i][0]).trim();
      const dateValue = values[i][1];
      const typeValue = values[i][2];
      const amountValue = values[i][3];
      const noteValue = values[i][4];
      const hasInput = isFilled_(dateValue) || isFilled_(typeValue) || isFilled_(amountValue) || isFilled_(noteValue);
      if (!hasInput) continue;
      let externalId = idValue;
      if (!externalId || seenIds[externalId]) {
        externalId = `SHEET-${Utilities.getUuid()}`;
        sheet.getRange(rowNumber, 1).setValue(externalId);
      }
      seenIds[externalId] = true;
      entries.push({
        externalId,
        employeeId,
        date: sheetDateToString_(ss, dateValue),
        type: String(typeValue == null ? '' : typeValue).trim(),
        amount: amountValue,
        note: String(noteValue == null ? '' : noteValue).trim(),
        row: rowNumber,
      });
      if (entries.length >= 1000) return entries;
    }
  }
  return entries;
}

function isFilled_(value) {
  if (value === null || value === undefined) return false;
  if (value instanceof Date) return true;
  return String(value).trim() !== '';
}

function sheetDateToString_(ss, value) {
  if (value instanceof Date && !isNaN(value.getTime())) {
    const tz = ss.getSpreadsheetTimeZone() || 'America/Tegucigalpa';
    return Utilities.formatDate(value, tz, 'yyyy-MM-dd');
  }
  const text = String(value == null ? '' : value).trim();
  if (!text) return '';
  const dmy = text.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})$/);
  if (dmy) {
    const day = ('0' + dmy[1]).slice(-2);
    const month = ('0' + dmy[2]).slice(-2);
    return `${dmy[3]}-${month}-${day}`;
  }
  return text.slice(0, 10);
}

function ensureBaseSheets_(ss) {
  const sheets = ss.getSheets();
  let principal = ss.getSheetByName(TAB_PRINCIPAL);
  if (!principal) {
    if (sheets.length === 1) {
      const only = sheets[0];
      const name = only.getName();
      if (/^(Hoja|Sheet)\s*\d*$/i.test(name) && only.getLastRow() <= 1) {
        only.setName(TAB_PRINCIPAL);
        only.clearContents();
        principal = only;
      }
    }
    if (!principal) principal = ss.insertSheet(TAB_PRINCIPAL);
  }
  let historico = ss.getSheetByName(TAB_HISTORICO);
  if (!historico) historico = ss.insertSheet(TAB_HISTORICO);
  principal.activate();
  ss.moveActiveSheet(1);
  historico.activate();
  ss.moveActiveSheet(2);
  initPrincipalLayout_(principal);
  initHistoricoLayout_(historico);
  principal.setTabColor(COLORS.navy);
  historico.setTabColor(COLORS.grayText);
  return { principal, historico };
}

function ensureMerged_(range) {
  try {
    if (!range.isPartOfMerge()) range.merge();
  } catch (err) {
    try {
      range.merge();
    } catch (ignored) {
    }
  }
}

function initPrincipalLayout_(sheet) {
  ensureMerged_(sheet.getRange('A1:M1'));
  ensureMerged_(sheet.getRange('A2:M2'));
  ensureMerged_(sheet.getRange('A3:M3'));
  sheet.setColumnWidth(1, 230);
  sheet.setColumnWidth(2, 60);
  for (let col = 3; col <= 11; col++) sheet.setColumnWidth(col, 130);
  sheet.setColumnWidth(12, 100);
  sheet.setColumnWidth(13, 170);
  sheet.setFrozenRows(5);
}

function initHistoricoLayout_(sheet) {
  ensureMerged_(sheet.getRange('A1:G1'));
  ensureMerged_(sheet.getRange('A2:G2'));
  sheet.setColumnWidth(1, 190);
  for (let col = 2; col <= 7; col++) sheet.setColumnWidth(col, 140);
  sheet.setFrozenRows(2);
}

function initEmployeeLayout_(sheet) {
  ensureMerged_(sheet.getRange('A1:G1'));
  ensureMerged_(sheet.getRange('A2:G2'));
  ensureMerged_(sheet.getRange('A4:G4'));
  ensureMerged_(sheet.getRange('A5:G5'));
  ensureMerged_(sheet.getRange('A108:G108'));
  ensureMerged_(sheet.getRange('A128:G128'));
  sheet.setColumnWidth(1, 240);
  sheet.setColumnWidth(2, 130);
  sheet.setColumnWidth(3, 170);
  sheet.setColumnWidth(4, 120);
  sheet.setColumnWidth(5, 260);
  sheet.setColumnWidth(6, 120);
  sheet.setColumnWidth(7, 130);
  sheet.setFrozenRows(6);
  const typeRule = SpreadsheetApp.newDataValidation()
    .requireValueInList(['Adelanto', 'Pago realizado', 'Pendiente atrasado'], true)
    .setAllowInvalid(false)
    .build();
  sheet.getRange(MANUAL_START_ROW, 3, MANUAL_ROWS, 1).setDataValidation(typeRule);
  sheet.getRange(MANUAL_START_ROW, 2, MANUAL_ROWS, 1).setNumberFormat('yyyy-mm-dd');
  sheet.getRange(MANUAL_START_ROW, 4, MANUAL_ROWS, 1).setNumberFormat('#,##0.00');
  sheet.getRange(MANUAL_START_ROW, MANUAL_APPLIED_COL, MANUAL_ROWS, 1).setNumberFormat('#,##0.00');
}

function applySnapshot_(ss, data, entries) {
  const { principal, historico } = ensureBaseSheets_(ss);
  const employees = Array.isArray(data.employees) ? data.employees : [];
  const tabs = {};
  const syncResultMap = {};
  for (const result of (Array.isArray(data.syncResults) ? data.syncResults : [])) {
    if (result && result.externalId) syncResultMap[result.externalId] = result;
  }

  writePrincipalSheet_(principal, data, employees);
  writeHistoricoSheet_(historico, data);

  for (const employee of employees) {
    const sheetName = employee.sheetName;
    if (!sheetName) continue;
    let sheet = ss.getSheetByName(sheetName);
    if (!sheet) {
      sheet = ss.insertSheet(sheetName);
      initEmployeeLayout_(sheet);
      sheet.setTabColor(COLORS.blueText);
    } else if (!isEmployeeLayoutReady_(sheet)) {
      initEmployeeLayout_(sheet);
    }
    tabs[sheetName] = Number(employee.userId);
    writeEmployeeSheet_(ss, sheet, employee, syncResultMap);
  }
  saveEmployeeTabs_(tabs);
  PropertiesService.getDocumentProperties().setProperty(
    'radarActiveEmployeeIds',
    JSON.stringify(employees.map((employee) => Number(employee.userId)))
  );
}

function isEmployeeLayoutReady_(sheet) {
  return String(sheet.getRange('A6').getValue() || '').trim() === 'ID'
    && String(sheet.getRange('A108').getValue() || '').trim() !== '';
}

function writePrincipalSheet_(sheet, data, employees) {
  const lastRow = Math.max(sheet.getLastRow(), 1);
  sheet.getRange(1, 1, lastRow, 13).clearContent();

  const totals = (data.summary && data.summary.currentTotals) || {};
  const generated = data.generatedAt ? new Date(data.generatedAt) : new Date();
  const tz = SpreadsheetApp.getActiveSpreadsheet().getSpreadsheetTimeZone() || 'America/Tegucigalpa';
  const generatedLabel = Utilities.formatDate(generated, tz, 'yyyy-MM-dd HH:mm');
  const weekLabel = data.period && data.period.weekLabel ? data.period.weekLabel : '';
  const feeRate = Number(data.exchangeFeeRate != null ? data.exchangeFeeRate : 0.05);
  const feePercent = Math.round(feeRate * 10000) / 100;

  sheet.getRange('A1').setValue(`Nómina Radar — Semana ${weekLabel}`);
  sheet.getRange('A1').setFontSize(16).setFontWeight('bold').setFontColor(COLORS.white);
  sheet.getRange('A1:M1').setBackground(COLORS.navy).setVerticalAlignment('middle');
  sheet.setRowHeight(1, 34);

  sheet.getRange('A2').setValue(`Sincronizado: ${generatedLabel} · Comisión de cambio ${feePercent}% a cargo del empleado`);
  sheet.getRange('A2').setFontColor(COLORS.grayText).setFontStyle('italic');
  sheet.getRange('A2:M2').setBackground(COLORS.grayBg);

  sheet.getRange('A3').setValue('Total a pagar = sueldo base + comisiones netas tras deducciones. El pago final resta adelantos/pagos y suma pendientes atrasados.');
  sheet.getRange('A3').setFontColor(COLORS.grayText).setFontSize(9);
  sheet.getRange('A3:M3').setBackground(COLORS.grayBg);

  const headers = [
    'Empleado', 'ID', 'Sueldo base', 'Comisiones pagables', 'Deducciones',
    'Total a pagar', 'Comisión 5%', 'Neto tras comisión', 'Adelantos / pagos',
    'Pendiente atrasado', 'Pago final USDT', 'Estado', 'Hoja',
  ];
  sheet.getRange(5, 1, 1, headers.length).setValues([headers]);
  styleTableHeader_(sheet.getRange(5, 1, 1, headers.length));

  const rows = employees.map((employee) => {
    const current = employee.current || {};
    return [
      employee.name || '',
      employee.userId || '',
      money_(current.weeklySalary),
      money_(current.payableCommissions),
      money_(current.grossDeduction),
      money_(current.netPayout),
      money_(current.exchangeFee),
      money_(current.netAfterExchange),
      money_(current.advancesApplied),
      money_(current.pendingCreditsApplied),
      money_(current.finalPayout),
      current.statusLabel || '',
      employee.sheetName || '',
    ];
  });

  if (rows.length > 0) {
    const bodyRange = sheet.getRange(6, 1, rows.length, headers.length);
    bodyRange.setValues(rows);
    bodyRange.setNumberFormat('#,##0.00');
    sheet.getRange(6, 2, rows.length, 1).setNumberFormat('0');
    sheet.getRange(6, 12, Math.max(rows.length, 1), 1).setFontWeight('bold');
    sheet.getRange(6, 11, rows.length, 1).setFontWeight('bold').setFontColor(COLORS.greenText);
    sheet.getRange(6, 1, rows.length, 13).setVerticalAlignment('middle');
  }

  const totalRow = 6 + rows.length;
  const totalValues = [
    'TOTAL', '',
    money_(totals.salary),
    money_(totals.commissions),
    money_(totals.deductions),
    money_(totals.netPayout),
    money_(totals.exchangeFee),
    money_(totals.netAfterExchange),
    money_(totals.advancesApplied),
    money_(totals.pendingCreditsApplied),
    money_(totals.finalPayout),
    '', '',
  ];
  sheet.getRange(totalRow, 1, 1, 13).setValues([totalValues]);
  sheet.getRange(totalRow, 1, 1, 13)
    .setNumberFormat('#,##0.00')
    .setFontWeight('bold')
    .setBackground(COLORS.greenBg)
    .setFontColor(COLORS.greenText)
    .setBorder(true, true, true, true, false, false, COLORS.border, SpreadsheetApp.BorderStyle.SOLID);
  sheet.getRange(totalRow, 2).setNumberFormat('@');

  let row = totalRow + 2;
  sheet.getRange(row, 1).setValue('RESUMEN DE LA SEMANA');
  styleSectionHeader_(sheet.getRange(row, 1, 1, 13));
  row += 1;
  const summaryItems = [
    ['Gasto semana (sueldo base + comisiones)', totals.totalExpense],
    ['Total a pagar antes de comisión', totals.netPayout],
    [`Comisión de cambio (${feePercent}%)`, totals.exchangeFee],
    ['Neto después de comisión', totals.netAfterExchange],
    ['Adelantos / pagos aplicados', totals.advancesApplied],
    ['Pendiente atrasado aplicado', totals.pendingCreditsApplied],
    ['Pago final USDT de la semana', totals.finalPayout],
  ];
  for (const [label, value] of summaryItems) {
    sheet.getRange(row, 1).setValue(label);
    sheet.getRange(row, 3).setValue(money_(value)).setNumberFormat('#,##0.00');
    sheet.getRange(row, 1, 1, 3).setBackground(COLORS.grayBg);
    if (String(label).indexOf('Pago final') === 0) {
      sheet.getRange(row, 1, 1, 3).setFontWeight('bold').setBackground(COLORS.greenBg).setFontColor(COLORS.greenText);
    }
    row += 1;
  }
}

function writeHistoricoSheet_(sheet, data) {
  const lastRow = Math.max(sheet.getLastRow(), 1);
  sheet.getRange(1, 1, lastRow, 7).clearContent();
  const summary = data.summary || {};
  const months = Array.isArray(summary.historyMonths) ? summary.historyMonths : [];
  const weeks = Array.isArray(summary.historyWeeks) ? summary.historyWeeks : [];
  const total = summary.historyTotal || { salary: 0, commissions: 0, totalExpense: 0, weeks: 0 };

  sheet.getRange('A1').setValue('Histórico de gastos de nómina');
  sheet.getRange('A1').setFontSize(16).setFontWeight('bold').setFontColor(COLORS.white);
  sheet.getRange('A1:G1').setBackground(COLORS.navy).setVerticalAlignment('middle');
  sheet.setRowHeight(1, 34);
  sheet.getRange('A2').setValue('Gasto = sueldo base + comisiones pagables. Sin deducciones ni gastos operativos. Solo semanas cerradas oficialmente.');
  sheet.getRange('A2').setFontColor(COLORS.grayText).setFontStyle('italic');
  sheet.getRange('A2:G2').setBackground(COLORS.grayBg);

  let row = 4;
  sheet.getRange(row, 1).setValue('RESUMEN MENSUAL');
  styleSectionHeader_(sheet.getRange(row, 1, 1, 7));
  row += 1;
  const monthHeaders = ['Mes', 'Sueldos base', 'Comisiones', 'Gasto total', 'Semanas'];
  sheet.getRange(row, 1, 1, 5).setValues([monthHeaders]);
  sheet.getRange(row, 6, 1, 2).setValues([['', '']]);
  styleTableHeader_(sheet.getRange(row, 1, 1, 7));
  row += 1;
  if (months.length === 0) {
    sheet.getRange(row, 1).setValue('Aún no hay semanas cerradas oficialmente.');
    sheet.getRange(row, 1).setFontColor(COLORS.grayText).setFontStyle('italic');
    row += 1;
  } else {
    const monthRows = months.map((month) => [
      month.monthLabel || month.monthKey || '',
      money_(month.salary),
      money_(month.commissions),
      money_(month.totalExpense),
      Number(month.weeks || 0),
      '',
      '',
    ]);
    const range = sheet.getRange(row, 1, monthRows.length, 7);
    range.setValues(monthRows);
    range.setNumberFormat('#,##0.00');
    sheet.getRange(row, 5, monthRows.length, 1).setNumberFormat('0');
    row += monthRows.length;
  }
  sheet.getRange(row, 1, 1, 7).setValues([[
    'TOTAL HISTÓRICO', money_(total.salary), money_(total.commissions), money_(total.totalExpense), Number(total.weeks || 0), '', '',
  ]]);
  sheet.getRange(row, 1, 1, 7)
    .setNumberFormat('#,##0.00')
    .setFontWeight('bold')
    .setBackground(COLORS.greenBg)
    .setFontColor(COLORS.greenText);
  sheet.getRange(row, 5).setNumberFormat('0');
  row += 2;

  sheet.getRange(row, 1).setValue('SEMANAS CERRADAS');
  styleSectionHeader_(sheet.getRange(row, 1, 1, 7));
  row += 1;
  const weekHeaders = ['Semana', 'Inicio', 'Fin', 'Sueldos base', 'Comisiones', 'Gasto total', 'Empleados'];
  sheet.getRange(row, 1, 1, 7).setValues([weekHeaders]);
  styleTableHeader_(sheet.getRange(row, 1, 1, 7));
  row += 1;
  if (weeks.length === 0) {
    sheet.getRange(row, 1).setValue('Aún no hay semanas cerradas oficialmente.');
    sheet.getRange(row, 1).setFontColor(COLORS.grayText).setFontStyle('italic');
    row += 1;
  } else {
    const weekRows = weeks.map((week) => [
      week.weekLabel || '',
      week.periodStart || '',
      week.periodEnd || '',
      money_(week.salary),
      money_(week.commissions),
      money_(week.totalExpense),
      Number(week.employees || 0),
    ]);
    const range = sheet.getRange(row, 1, weekRows.length, 7);
    range.setValues(weekRows);
    sheet.getRange(row, 2, weekRows.length, 2).setNumberFormat('yyyy-mm-dd');
    sheet.getRange(row, 4, weekRows.length, 3).setNumberFormat('#,##0.00');
    sheet.getRange(row, 7, weekRows.length, 1).setNumberFormat('0');
    row += weekRows.length;
  }
  sheet.getRange(row, 1, 1, 7).setValues([[
    'TOTAL HISTÓRICO', '', '', money_(total.salary), money_(total.commissions), money_(total.totalExpense), '',
  ]]);
  sheet.getRange(row, 1, 1, 7)
    .setNumberFormat('#,##0.00')
    .setFontWeight('bold')
    .setBackground(COLORS.greenBg)
    .setFontColor(COLORS.greenText);
  sheet.getRange(row, 1).setNumberFormat('@');
}

function writeEmployeeSheet_(ss, sheet, employee, syncResultMap) {
  const current = employee.current || {};

  sheet.getRange('A1').setValue(`Empleado: ${employee.name || ''}`);
  sheet.getRange('A1').setFontSize(15).setFontWeight('bold').setFontColor(COLORS.white);
  sheet.getRange('A1:G1').setBackground(COLORS.navy).setVerticalAlignment('middle');
  sheet.setRowHeight(1, 32);
  sheet.getRange('A2').setValue(`Radar ID: ${employee.userId} · Puesto: ${employee.role || ''} · Semana: ${current.weekLabel || ''}`);
  sheet.getRange('A2').setFontColor(COLORS.grayText).setFontStyle('italic');
  sheet.getRange('A2:G2').setBackground(COLORS.grayBg);

  sheet.getRange('A4').setValue('REGISTRO MANUAL (Radar lee esta tabla)');
  sheet.getRange('A4:G4')
    .setBackground(COLORS.amberBg)
    .setFontColor(COLORS.amber)
    .setFontWeight('bold')
    .setVerticalAlignment('middle');
  sheet.getRange('A5').setValue('Escribe fecha, tipo, monto USDT y nota. El ID, Estado y Aplicado se actualizan solos. No edites columnas F y G.');
  sheet.getRange('A5').setFontSize(9).setFontColor(COLORS.grayText).setFontStyle('italic');
  sheet.getRange('A5:G5').setBackground(COLORS.amberBg);

  const manualHeaders = ['ID', 'Fecha', 'Tipo', 'Monto USDT', 'Nota', 'Estado', 'Aplicado USDT'];
  sheet.getRange(MANUAL_HEADER_ROW, 1, 1, 7).setValues([manualHeaders]);
  styleTableHeader_(sheet.getRange(MANUAL_HEADER_ROW, 1, 1, 7));
  sheet.getRange(MANUAL_START_ROW, 1, MANUAL_ROWS, 7)
    .setBackground(COLORS.white)
    .setFontSize(10);
  sheet.getRange(MANUAL_START_ROW, 1, MANUAL_ROWS, 1).setFontColor(COLORS.grayText);
  sheet.getRange(MANUAL_START_ROW, MANUAL_STATUS_COL, MANUAL_ROWS, 2)
    .setBackground(COLORS.grayBg)
    .setFontColor(COLORS.grayText);

  const idValues = sheet.getRange(MANUAL_START_ROW, 1, MANUAL_ROWS, 1).getValues();
  const manualMap = {};
  for (const entry of (Array.isArray(employee.manualEntries) ? employee.manualEntries : [])) {
    if (entry && entry.externalId) manualMap[entry.externalId] = entry;
  }
  const statusValues = [];
  for (let i = 0; i < MANUAL_ROWS; i++) {
    const id = String(idValues[i][0] == null ? '' : idValues[i][0]).trim();
    if (!id) {
      statusValues.push(['', '']);
      continue;
    }
    const entry = manualMap[id];
    const result = syncResultMap[id];
    if (entry) {
      statusValues.push([entry.statusLabel || '', money_(entry.appliedAmount)]);
    } else if (result && result.ok === false) {
      statusValues.push([result.statusLabel || 'Error', 0]);
    } else {
      statusValues.push(['', '']);
    }
  }
  sheet.getRange(MANUAL_START_ROW, MANUAL_STATUS_COL, MANUAL_ROWS, 2).setValues(statusValues);
  sheet.getRange(MANUAL_START_ROW, MANUAL_APPLIED_COL, MANUAL_ROWS, 1).setNumberFormat('#,##0.00');

  sheet.getRange(CURRENT_SECTION_ROW, 1).setValue(`LIQUIDACIÓN SEMANA ACTUAL (${current.weekLabel || ''})`);
  sheet.getRange(CURRENT_SECTION_ROW, 1, 1, 7)
    .setBackground(COLORS.blueBg)
    .setFontColor(COLORS.blueText)
    .setFontWeight('bold')
    .setVerticalAlignment('middle');

  const currentRows = [
    ['Semana', current.weekLabel || ''],
    ['Estado', current.statusLabel || ''],
    ['Sueldo base', money_(current.weeklySalary)],
    ['Comisiones pagables', money_(current.payableCommissions)],
    ['Ajustes netos', money_(current.adjustmentsNet)],
    ['Penalizaciones / faltas', money_(current.totalPenalties)],
    ['Arrastre anterior', money_(current.previousCarryoverDebt)],
    ['Deducciones totales', money_(current.grossDeduction)],
    ['Deducción aplicada', money_(current.appliedDeduction)],
    ['Comisiones netas', money_(current.netCommissions)],
    ['Total a pagar antes de comisión', money_(current.netPayout)],
    [`Comisión de cambio (${Math.round(Number(current.exchangeFeeRate != null ? current.exchangeFeeRate : 0.05) * 10000) / 100}%)`, money_(current.exchangeFee)],
    ['Neto después de comisión', money_(current.netAfterExchange)],
    ['Adelantos / pagos aplicados', money_(current.advancesApplied)],
    ['Pendiente atrasado aplicado', money_(current.pendingCreditsApplied)],
    ['PAGO FINAL USDT', money_(current.finalPayout)],
    ['Arrastre próxima semana', money_(current.nextCarryoverDebt)],
    ['Adelantos restantes', money_(current.advancesRemaining)],
  ];
  sheet.getRange(CURRENT_START_ROW, 1, CURRENT_ROWS, 2).setValues(currentRows);
  sheet.getRange(CURRENT_START_ROW, 1, CURRENT_ROWS, 2).setBackground(COLORS.grayBg);
  sheet.getRange(CURRENT_START_ROW, 2, CURRENT_ROWS, 1).setNumberFormat('#,##0.00');
  const finalRow = CURRENT_START_ROW + 15;
  sheet.getRange(finalRow, 1, 1, 2)
    .setBackground(COLORS.greenBg)
    .setFontColor(COLORS.greenText)
    .setFontWeight('bold')
    .setFontSize(12);

  sheet.getRange(HISTORY_SECTION_ROW, 1).setValue('HISTORIAL DE SEMANAS CERRADAS');
  sheet.getRange(HISTORY_SECTION_ROW, 1, 1, 7)
    .setBackground(COLORS.navyLight)
    .setFontColor(COLORS.white)
    .setFontWeight('bold');
  writeEmployeeHistory_(sheet, employee);
  void ss;
}

function writeEmployeeHistory_(sheet, employee) {
  const headers = [
    'Semana', 'Inicio', 'Fin', 'Sueldo base', 'Comisiones', 'Deducciones',
    'Total antes comisión', 'Comisión 5%', 'Adelantos', 'Pendiente atrasado', 'Pago final USDT', 'Estado',
  ];
  sheet.getRange(HISTORY_HEADER_ROW, 1, 1, headers.length).setValues([headers]);
  styleTableHeader_(sheet.getRange(HISTORY_HEADER_ROW, 1, 1, headers.length));

  sheet.getRange(HISTORY_START_ROW, 1, HISTORY_LIMIT, headers.length).clearContent();
  const history = (Array.isArray(employee.history) ? employee.history : []).slice(0, HISTORY_LIMIT);
  const rows = history.map((item) => [
    item.weekLabel || '',
    item.periodStart || '',
    item.periodEnd || '',
    money_(item.salary),
    money_(item.commissions),
    money_(item.deductions),
    money_(item.netPayout),
    money_(item.exchangeFee),
    money_(item.advancesApplied),
    money_(item.pendingCreditsApplied),
    money_(item.finalPayout),
    item.status === 'paid' ? 'Pagada' : 'Cerrada',
  ]);
  if (rows.length > 0) {
    const range = sheet.getRange(HISTORY_START_ROW, 1, rows.length, headers.length);
    range.setValues(rows);
    sheet.getRange(HISTORY_START_ROW, 2, rows.length, 2).setNumberFormat('yyyy-mm-dd');
    sheet.getRange(HISTORY_START_ROW, 4, rows.length, 8).setNumberFormat('#,##0.00');
    range.setBackground(COLORS.white);
  }
}

function styleTableHeader_(range) {
  range
    .setBackground(COLORS.navyLight)
    .setFontColor(COLORS.white)
    .setFontWeight('bold')
    .setVerticalAlignment('middle')
    .setWrap(true);
  range.getSheet().setRowHeight(range.getRow(), 30);
}

function styleSectionHeader_(range) {
  range
    .setBackground(COLORS.navyLight)
    .setFontColor(COLORS.white)
    .setFontWeight('bold')
    .setVerticalAlignment('middle');
}

function money_(value) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.round((number + Number.EPSILON) * 100) / 100 : 0;
}

function writeSyncErrorBanner_(ss, message) {
  const sheet = ss.getSheetByName(TAB_PRINCIPAL);
  if (!sheet) return;
  sheet.getRange('A2').setValue(`Última sincronización falló: ${message}`);
  sheet.getRange('A2').setFontColor(COLORS.redText).setFontWeight('bold');
  sheet.getRange('A2:M2').setBackground(COLORS.redBg);
}
