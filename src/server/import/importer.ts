import ExcelJS from 'exceljs';
import JSZip from 'jszip';
import { withTransaction } from '../db/pool.js';
import { writeAuditLog } from '../audit.js';
import { parseTimeToMinutes, validateRouting, validateShiftBreaks, type RoutingLinkInput, type RoutingStepInput } from '../../shared/validators.js';
import { ITEM_TYPES, UOMS, MACHINE_STATUSES } from '../../shared/constants.js';

export interface ImportError {
  sheet: string;
  row: number;
  column?: string;
  message: string;
}

export interface ReconciliationLine {
  sheet: string;
  rows_read: number;
  rows_saved: number;
  status: 'ok' | 'skipped' | 'error';
  note?: string;
}

export interface ImportResult {
  ok: boolean;
  format: 'template' | 'dataset_05' | 'csv';
  dry_run: boolean;
  saved: boolean;
  errors: ImportError[];
  reconciliation: ReconciliationLine[];
}

const MACRO_PATTERNS = [
  /vbaProject\.bin$/i,
  /^xl\/macrosheets\//i,
  /^xl\/vbaData\.xml$/i,
];

/**
 * Security check (Section 19): reject macro-enabled Excel files.
 */
export async function scanWorkbookForMacros(buffer: Buffer, filename: string): Promise<string | null> {
  const lower = filename.toLowerCase();
  if (lower.endsWith('.xlsm') || lower.endsWith('.xlsb') || lower.endsWith('.xltm')) {
    return 'Macro-enabled Excel files are not allowed. Save as standard .xlsx or .csv.';
  }
  if (!lower.endsWith('.xlsx')) return null;

  try {
    const zip = await JSZip.loadAsync(buffer);
    for (const entryName of Object.keys(zip.files)) {
      if (MACRO_PATTERNS.some((re) => re.test(entryName))) {
        return 'Macro-enabled Excel content detected. Remove macros and re-upload as .xlsx.';
      }
    }
    const ctFile = zip.file('[Content_Types].xml');
    if (ctFile) {
      const ct = await ctFile.async('string');
      if (/macroEnabled/i.test(ct)) {
        return 'Macro-enabled Excel content type detected. Save as standard .xlsx.';
      }
    }
  } catch {
    return 'The uploaded file is not a valid .xlsx workbook.';
  }
  return null;
}

function cellToString(val: unknown): string {
  if (val === null || val === undefined) return '';
  if (val instanceof Date) {
    return val.toISOString();
  }
  if (typeof val === 'object') {
    const obj = val as Record<string, unknown>;
    if ('result' in obj && obj.result !== undefined && obj.result !== null) {
      return cellToString(obj.result);
    }
    if ('text' in obj && obj.text !== undefined) {
      return String(obj.text).trim();
    }
    if ('richText' in obj && Array.isArray(obj.richText)) {
      return obj.richText.map((r) => String((r as { text?: unknown }).text || '')).join('').trim();
    }
    return '';
  }
  return String(val).trim();
}

function excelSerialToIsoDate(val: unknown): string | null {
  if (val instanceof Date && !Number.isNaN(val.getTime())) {
    return val.toISOString().slice(0, 10);
  }
  const s = cellToString(val);
  if (!s) return null;
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
  const n = Number(s);
  if (Number.isFinite(n) && n > 20000 && n < 80000) {
    const ms = Math.round((n - 25569) * 86400 * 1000);
    return new Date(ms).toISOString().slice(0, 10);
  }
  return null;
}

function excelTimeToHHMM(val: unknown): string | null {
  if (val instanceof Date && !Number.isNaN(val.getTime())) {
    const hh = String(val.getUTCHours()).padStart(2, '0');
    const mm = String(val.getUTCMinutes()).padStart(2, '0');
    return `${hh}:${mm}`;
  }
  const s = cellToString(val);
  if (!s) return null;
  if (/^\d{1,2}:\d{2}/.test(s)) {
    const [h, m] = s.split(':');
    return `${h.padStart(2, '0')}:${m.slice(0, 2)}`;
  }
  const n = Number(s);
  if (Number.isFinite(n) && n >= 0 && n < 1.01) {
    const mins = Math.round(n * 1440) % 1440;
    return `${String(Math.floor(mins / 60)).padStart(2, '0')}:${String(mins % 60).padStart(2, '0')}`;
  }
  return null;
}

function readSheetRows(ws: ExcelJS.Worksheet, headerRowIndex: number): { rowNum: number; data: Record<string, unknown> }[] {
  const headerRow = ws.getRow(headerRowIndex);
  const headers: string[] = [];
  headerRow.eachCell({ includeEmpty: true }, (cell, colNumber) => {
    headers[colNumber] = cellToString(cell.value);
  });

  const rows: { rowNum: number; data: Record<string, unknown> }[] = [];
  for (let r = headerRowIndex + 1; r <= ws.rowCount; r++) {
    const row = ws.getRow(r);
    const data: Record<string, unknown> = {};
    let hasValue = false;
    for (let c = 1; c < headers.length; c++) {
      const h = headers[c];
      if (!h) continue;
      const v = row.getCell(c).value;
      if (cellToString(v) !== '') hasValue = true;
      data[h] = v;
    }
    if (hasValue) rows.push({ rowNum: r, data });
  }
  return rows;
}

function detectDataset05HeaderRow(ws: ExcelJS.Worksheet): number {
  for (let r = 1; r <= Math.min(6, ws.rowCount); r++) {
    const row = ws.getRow(r);
    const vals: string[] = [];
    row.eachCell((cell) => vals.push(cellToString(cell.value).toLowerCase()));
    if (
      vals.some((v) =>
        [
          'machine id', 'product id', 'skill code', 'shift', 'material code',
          'order line', 'key (product|op)', 'key', 'machine group', 'code',
        ].includes(v),
      )
    ) {
      return r;
    }
  }
  return 1;
}

function toPaise(inrStr: string): number {
  const n = Number(inrStr || 0);
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.round(n * 100);
}

/**
 * Validates and optionally commits a Go-live Excel workbook.
 * Supports:
 *  - Blank templates from Section 17.7 (header row 1)
 *  - Workbook in the sheet/column layout of 05_Production_Planner_Test_Dataset.xlsx (inputs only; derived sheets skipped)
 * Rule T86: If ANY master validation fails, nothing is saved.
 */
export async function processGoLiveImport(params: {
  buffer: Buffer;
  filename: string;
  userId: string;
  dryRun: boolean;
}): Promise<ImportResult> {
  const { buffer, filename, userId, dryRun } = params;

  const macroError = await scanWorkbookForMacros(buffer, filename);
  if (macroError) {
    return {
      ok: false,
      format: 'template',
      dry_run: dryRun,
      saved: false,
      errors: [{ sheet: 'File', row: 0, message: macroError }],
      reconciliation: [],
    };
  }

  const wb = new ExcelJS.Workbook();
  try {
    await wb.xlsx.load(buffer as unknown as ArrayBuffer);
  } catch {
    return {
      ok: false,
      format: 'template',
      dry_run: dryRun,
      saved: false,
      errors: [{ sheet: 'File', row: 0, message: 'Could not read Excel workbook.' }],
      reconciliation: [],
    };
  }

  const sheetNames = wb.worksheets.map((w) => w.name);
  const isDataset05 =
    sheetNames.includes('Products') &&
    sheetNames.includes('Shifts_Calendar') &&
    sheetNames.includes('Machines');

  const errors: ImportError[] = [];
  const reconciliation: ReconciliationLine[] = [];

  // Normalized staging containers
  const divisions = new Map<string, string>();
  const departments = new Map<string, { name: string; division?: string }>();
  const calendars = new Map<string, string>();
  const shifts: { calendar_code: string; shift_code: string; weekday: number; start_time: string; end_time: string; breaks: { start: string; end: string }[] }[] = [];
  const holidays: { calendar_code: string; date: string; name: string }[] = [];
  const skills = new Map<string, string>();
  const poolHeadcounts: { calendar_code: string; shift_code: string; weekday: number | null; skill_code: string; headcount: number }[] = [];
  const machineGroups = new Map<string, { name: string; division?: string; setup_by_family: boolean }>();
  const machines: { code: string; name: string; group: string; dept: string; cal: string; speed: number; oee: number; info_skill?: string; hourly_cost_paise: number; status: string; location?: string }[] = [];
  const items = new Map<string, { name: string; type: string; division?: string; family?: string; uom: string; std_cost_paise: number; lead_min: number; min_batch_qty: number | null }>();
  const customers = new Map<string, { name: string; city?: string; priority: string; terms: number }>();
  const routingSteps: { item_code: string; step_code: string; seq: number; name: string; group: string; setup_min: number; repeat_setup_min: number; setup_family?: string; run_min: number; yield_pct: number; output_item_code?: string }[] = [];
  const routingLinks: { item_code: string; pred: string; succ: string; type: string; lag_min: number; lag_basis: string; transfer_mode?: string; transfer_qty?: number; transfer_pct?: number; ff_lag_min?: number; release_set_qty?: number; qty_ratio: number }[] = [];
  const stepCrew: { item_code: string; step_code: string; skill_code: string; role: 'Operator' | 'Helper'; count: number; min_level: number }[] = [];
  const bomLines: { item_code: string; step_code: string; mat_code: string; qty_per_unit: number; scrap_pct: number; supply: string; from_step?: string; issue_timing: string }[] = [];
  const stockBalances: { item_code: string; store: string; on_hand: number; avg_cost_paise: number }[] = [];
  const committedLoads: { group: string; from_date: string; to_date: string; hours: number; note?: string }[] = [];

  if (isDataset05) {
    const derivedSkip = new Set(['README', 'Order_Ops', 'Order_Materials', 'Material_Check', 'Group_Load']);
    for (const s of derivedSkip) {
      if (sheetNames.includes(s)) {
        reconciliation.push({ sheet: s, rows_read: 0, rows_saved: 0, status: 'skipped', note: 'Derived/info sheet recalculated by engine' });
      }
    }

    const calCode = 'DEFAULT';
    calendars.set(calCode, 'Imported Plant Calendar');
    divisions.set('GENERAL', 'General');
    departments.set('PROD', { name: 'Production', division: 'GENERAL' });

    const sSkills = wb.getWorksheet('Skills');
    if (sSkills) {
      const rows = readSheetRows(sSkills, detectDataset05HeaderRow(sSkills));
      for (const { rowNum, data } of rows) {
        const code = cellToString(data['Skill code']).toUpperCase();
        const name = cellToString(data['Description']) || code;
        if (!code) { errors.push({ sheet: 'Skills', row: rowNum, column: 'Skill code', message: 'Skill code is required.' }); continue; }
        skills.set(code, name);
        const hA = Number(cellToString(data['Headcount shift A']) || 0);
        const hB = Number(cellToString(data['Headcount shift B']) || 0);
        if (Number.isFinite(hA) && hA >= 0) poolHeadcounts.push({ calendar_code: calCode, shift_code: 'A', weekday: null, skill_code: code, headcount: hA });
        if (Number.isFinite(hB) && hB >= 0) poolHeadcounts.push({ calendar_code: calCode, shift_code: 'B', weekday: null, skill_code: code, headcount: hB });
      }
      reconciliation.push({ sheet: 'Skills', rows_read: rows.length, rows_saved: dryRun ? 0 : skills.size, status: 'ok' });
    }

    const sShifts = wb.getWorksheet('Shifts_Calendar');
    if (sShifts) {
      const rows = readSheetRows(sShifts, detectDataset05HeaderRow(sShifts));
      let parsedShiftCount = 0;
      for (const { rowNum, data } of rows) {
        const sc = cellToString(data['Shift']).toUpperCase();
        const st = excelTimeToHHMM(data['Start']);
        const en = excelTimeToHHMM(data['End']);
        if (!sc || !st || !en) continue;
        const breaks: { start: string; end: string }[] = [];
        for (const k of [1, 2, 3]) {
          const bs = excelTimeToHHMM(data[`Break ${k} start`]);
          const be = excelTimeToHHMM(data[`Break ${k} end`]);
          if (bs && be) breaks.push({ start: bs, end: be });
        }
        const brkErrs = validateShiftBreaks(
          parseTimeToMinutes(st),
          parseTimeToMinutes(en),
          breaks.map((b) => ({ startMin: parseTimeToMinutes(b.start), endMin: parseTimeToMinutes(b.end) })),
        );
        for (const msg of brkErrs) errors.push({ sheet: 'Shifts_Calendar', row: rowNum, message: msg });
        const runsOn = cellToString(data['Runs on']).toLowerCase();
        const days = runsOn.includes('mon-fri') ? [0, 1, 2, 3, 4] : [0, 1, 2, 3, 4, 5];
        for (const wd of days) {
          shifts.push({ calendar_code: calCode, shift_code: sc, weekday: wd, start_time: st, end_time: en, breaks });
        }
        parsedShiftCount++;
      }
      reconciliation.push({ sheet: 'Shifts_Calendar', rows_read: rows.length, rows_saved: dryRun ? 0 : parsedShiftCount, status: 'ok' });
    }

    const sMachines = wb.getWorksheet('Machines');
    if (sMachines) {
      const rows = readSheetRows(sMachines, detectDataset05HeaderRow(sMachines));
      for (const { rowNum, data } of rows) {
        const code = cellToString(data['Machine ID']).toUpperCase();
        const group = cellToString(data['Group']).toUpperCase();
        if (!code || !group) { errors.push({ sheet: 'Machines', row: rowNum, message: 'Machine ID and Group are required.' }); continue; }
        const oeeRaw = Number(cellToString(data['OEE']) || 1);
        const oeePct = oeeRaw <= 1.0001 ? Number((oeeRaw * 100).toFixed(2)) : oeeRaw;
        if (!(oeePct > 0 && oeePct <= 100)) {
          errors.push({ sheet: 'Machines', row: rowNum, column: 'OEE', message: 'OEE must be above 0 and at most 100%.' });
        }
        const speed = Number(cellToString(data['Speed factor']) || 1);
        if (!(speed > 0)) {
          errors.push({ sheet: 'Machines', row: rowNum, column: 'Speed factor', message: 'Speed factor must be > 0.' });
        }
        if (!machineGroups.has(group)) {
          machineGroups.set(group, { name: group, setup_by_family: false });
        }
        machines.push({
          code,
          name: (cellToString(data['Description / capacity']) || code).slice(0, 80),
          group,
          dept: 'PROD',
          cal: calCode,
          speed: speed > 0 ? speed : 1,
          oee: oeePct > 0 && oeePct <= 100 ? oeePct : 100,
          info_skill: cellToString(data['Info skill (information only)']).toUpperCase() || undefined,
          hourly_cost_paise: 0,
          status: 'Available',
        });
      }
      reconciliation.push({ sheet: 'Machines', rows_read: rows.length, rows_saved: dryRun ? 0 : machines.length, status: 'ok' });
    }

    const sProducts = wb.getWorksheet('Products');
    if (sProducts) {
      const rows = readSheetRows(sProducts, detectDataset05HeaderRow(sProducts));
      for (const { rowNum, data } of rows) {
        const code = cellToString(data['Product ID']).toUpperCase();
        if (!code) { errors.push({ sheet: 'Products', row: rowNum, message: 'Product ID is required.' }); continue; }
        const div = cellToString(data['Division']).toUpperCase() || 'GENERAL';
        if (!divisions.has(div)) divisions.set(div, div);
        const uomRaw = cellToString(data['UOM']).toLowerCase();
        const uom = uomRaw === 'pcs' || uomRaw === 'pc' ? 'nos' : (UOMS as readonly string[]).includes(uomRaw) ? uomRaw : 'nos';
        items.set(code, {
          name: cellToString(data['Description']) || code,
          type: 'FG',
          division: div,
          uom,
          std_cost_paise: toPaise(cellToString(data['Material cost / pc (INR, before yield loss)'])),
          lead_min: 0,
          min_batch_qty: Number(cellToString(data['Delivery lot size'])) > 0 ? Number(cellToString(data['Delivery lot size'])) : null,
        });
      }
      reconciliation.push({ sheet: 'Products', rows_read: rows.length, rows_saved: dryRun ? 0 : rows.length, status: 'ok' });
    }

    const sStock = wb.getWorksheet('Stock');
    if (sStock) {
      const rows = readSheetRows(sStock, detectDataset05HeaderRow(sStock));
      for (const { rowNum, data } of rows) {
        const code = cellToString(data['Material code']).toUpperCase();
        if (!code) { errors.push({ sheet: 'Stock', row: rowNum, message: 'Material code is required.' }); continue; }
        const uomRaw = cellToString(data['UOM']).toLowerCase();
        const uom = uomRaw === 'pcs' || uomRaw === 'pc' ? 'nos' : (UOMS as readonly string[]).includes(uomRaw) ? uomRaw : 'kg';
        const costPaise = toPaise(cellToString(data['Unit cost (INR)']));
        if (!items.has(code)) {
          items.set(code, {
            name: cellToString(data['Description']) || code,
            type: 'RM',
            uom,
            std_cost_paise: costPaise,
            lead_min: 0,
            min_batch_qty: null,
          });
        }
        const onHand = Number(cellToString(data['On hand']) || 0);
        if (onHand < 0) errors.push({ sheet: 'Stock', row: rowNum, column: 'On hand', message: 'On hand cannot be negative.' });
        stockBalances.push({ item_code: code, store: 'Main Store', on_hand: Math.max(0, onHand), avg_cost_paise: costPaise });
      }
      reconciliation.push({ sheet: 'Stock', rows_read: rows.length, rows_saved: dryRun ? 0 : stockBalances.length, status: 'ok' });
    }

    const sCommitted = wb.getWorksheet('Committed_Load');
    if (sCommitted) {
      const rows = readSheetRows(sCommitted, detectDataset05HeaderRow(sCommitted));
      for (const { rowNum, data } of rows) {
        const group = cellToString(data['Machine group']).toUpperCase();
        const fromD = excelSerialToIsoDate(data['From date']);
        const toD = excelSerialToIsoDate(data['To date']);
        const hours = Number(cellToString(data['Hours']) || 0);
        if (!group || !fromD || !toD || !(hours > 0)) {
          errors.push({ sheet: 'Committed_Load', row: rowNum, message: 'Machine group, valid dates, and hours > 0 are required.' });
          continue;
        }
        committedLoads.push({ group, from_date: fromD, to_date: toD, hours, note: cellToString(data['Note']) || undefined });
      }
      reconciliation.push({ sheet: 'Committed_Load', rows_read: rows.length, rows_saved: dryRun ? 0 : committedLoads.length, status: 'ok' });
    }
  } else {
    // Blank template layout (Section 17.7, header row 1)
    const get = (name: string) => wb.getWorksheet(name);

    const wDiv = get('Divisions');
    if (wDiv) {
      const rows = readSheetRows(wDiv, 1);
      for (const { rowNum, data } of rows) {
        const code = cellToString(data['Code']).toUpperCase();
        const name = cellToString(data['Name']);
        if (!code || !name) { errors.push({ sheet: 'Divisions', row: rowNum, message: 'Code and Name are required.' }); continue; }
        divisions.set(code, name);
      }
      reconciliation.push({ sheet: 'Divisions', rows_read: rows.length, rows_saved: dryRun ? 0 : divisions.size, status: 'ok' });
    }

    const wDept = get('Departments');
    if (wDept) {
      const rows = readSheetRows(wDept, 1);
      for (const { rowNum, data } of rows) {
        const code = cellToString(data['Code']).toUpperCase();
        const name = cellToString(data['Name']);
        if (!code || !name) { errors.push({ sheet: 'Departments', row: rowNum, message: 'Code and Name are required.' }); continue; }
        departments.set(code, { name, division: cellToString(data['Division Code']).toUpperCase() || undefined });
      }
      reconciliation.push({ sheet: 'Departments', rows_read: rows.length, rows_saved: dryRun ? 0 : departments.size, status: 'ok' });
    }

    const wCal = get('Calendars');
    if (wCal) {
      const rows = readSheetRows(wCal, 1);
      for (const { rowNum, data } of rows) {
        const code = cellToString(data['Code']).toUpperCase();
        const name = cellToString(data['Name']);
        if (!code || !name) { errors.push({ sheet: 'Calendars', row: rowNum, message: 'Code and Name are required.' }); continue; }
        calendars.set(code, name);
      }
      reconciliation.push({ sheet: 'Calendars', rows_read: rows.length, rows_saved: dryRun ? 0 : calendars.size, status: 'ok' });
    }

    const wShift = get('Shifts');
    if (wShift) {
      const rows = readSheetRows(wShift, 1);
      for (const { rowNum, data } of rows) {
        const cal = cellToString(data['Calendar Code']).toUpperCase();
        const sc = cellToString(data['Shift Code']).toUpperCase();
        const wd = Number(cellToString(data['Weekday']));
        const st = excelTimeToHHMM(data['Start Time']);
        const en = excelTimeToHHMM(data['End Time']);
        if (!cal || !sc || !Number.isInteger(wd) || wd < 0 || wd > 6 || !st || !en) {
          errors.push({ sheet: 'Shifts', row: rowNum, message: 'Calendar Code, Shift Code, Weekday (0-6), Start Time and End Time are required.' });
          continue;
        }
        const breaks: { start: string; end: string }[] = [];
        for (const k of [1, 2, 3]) {
          const bs = excelTimeToHHMM(data[`Break ${k} Start`]);
          const be = excelTimeToHHMM(data[`Break ${k} End`]);
          if (bs && be) breaks.push({ start: bs, end: be });
        }
        const brkErrs = validateShiftBreaks(
          parseTimeToMinutes(st),
          parseTimeToMinutes(en),
          breaks.map((b) => ({ startMin: parseTimeToMinutes(b.start), endMin: parseTimeToMinutes(b.end) })),
        );
        for (const msg of brkErrs) errors.push({ sheet: 'Shifts', row: rowNum, message: msg });
        shifts.push({ calendar_code: cal, shift_code: sc, weekday: wd, start_time: st, end_time: en, breaks });
      }
      reconciliation.push({ sheet: 'Shifts', rows_read: rows.length, rows_saved: dryRun ? 0 : shifts.length, status: 'ok' });
    }

    const wHol = get('Holidays');
    if (wHol) {
      const rows = readSheetRows(wHol, 1);
      for (const { rowNum, data } of rows) {
        const cal = cellToString(data['Calendar Code']).toUpperCase();
        const d = excelSerialToIsoDate(data['Date']);
        const name = cellToString(data['Name']);
        if (!cal || !d || !name) { errors.push({ sheet: 'Holidays', row: rowNum, message: 'Calendar Code, Date and Name are required.' }); continue; }
        holidays.push({ calendar_code: cal, date: d, name });
      }
      reconciliation.push({ sheet: 'Holidays', rows_read: rows.length, rows_saved: dryRun ? 0 : holidays.length, status: 'ok' });
    }

    const wSk = get('Skills');
    if (wSk) {
      const rows = readSheetRows(wSk, 1);
      for (const { rowNum, data } of rows) {
        const code = cellToString(data['Code']).toUpperCase();
        const name = cellToString(data['Name']);
        if (!code || !name) { errors.push({ sheet: 'Skills', row: rowNum, message: 'Code and Name are required.' }); continue; }
        skills.set(code, name);
      }
      reconciliation.push({ sheet: 'Skills', rows_read: rows.length, rows_saved: dryRun ? 0 : skills.size, status: 'ok' });
    }

    const wPool = get('Pool_Headcount');
    if (wPool) {
      const rows = readSheetRows(wPool, 1);
      for (const { rowNum, data } of rows) {
        const cal = cellToString(data['Calendar Code']).toUpperCase();
        const sc = cellToString(data['Shift Code']).toUpperCase();
        const sk = cellToString(data['Skill Code']).toUpperCase();
        const wdStr = cellToString(data['Weekday']);
        const wd = wdStr === '' ? null : Number(wdStr);
        const hc = Number(cellToString(data['Headcount']));
        if (!cal || !sc || !sk || !Number.isInteger(hc) || hc < 0) {
          errors.push({ sheet: 'Pool_Headcount', row: rowNum, message: 'Calendar Code, Shift Code, Skill Code and Headcount >= 0 are required.' });
          continue;
        }
        poolHeadcounts.push({ calendar_code: cal, shift_code: sc, weekday: wd, skill_code: sk, headcount: hc });
      }
      reconciliation.push({ sheet: 'Pool_Headcount', rows_read: rows.length, rows_saved: dryRun ? 0 : poolHeadcounts.length, status: 'ok' });
    }

    const wMg = get('Machine_Groups');
    if (wMg) {
      const rows = readSheetRows(wMg, 1);
      for (const { rowNum, data } of rows) {
        const code = cellToString(data['Code']).toUpperCase();
        const name = cellToString(data['Name']);
        if (!code || !name) { errors.push({ sheet: 'Machine_Groups', row: rowNum, message: 'Code and Name are required.' }); continue; }
        const sbf = cellToString(data['Setup By Family']).toLowerCase();
        machineGroups.set(code, { name, division: cellToString(data['Division Code']).toUpperCase() || undefined, setup_by_family: sbf === 'true' || sbf === '1' || sbf === 'yes' });
      }
      reconciliation.push({ sheet: 'Machine_Groups', rows_read: rows.length, rows_saved: dryRun ? 0 : machineGroups.size, status: 'ok' });
    }

    const wM = get('Machines');
    if (wM) {
      const rows = readSheetRows(wM, 1);
      for (const { rowNum, data } of rows) {
        const code = cellToString(data['Code']).toUpperCase();
        const name = cellToString(data['Name']);
        const group = cellToString(data['Group Code']).toUpperCase();
        const dept = cellToString(data['Department Code']).toUpperCase();
        const cal = cellToString(data['Calendar Code']).toUpperCase();
        const speed = Number(cellToString(data['Speed Factor']) || 1);
        const oee = Number(cellToString(data['OEE %']) || 100);
        const statusRaw = cellToString(data['Status']) || 'Available';
        if (!code || !name || !group || !dept || !cal) {
          errors.push({ sheet: 'Machines', row: rowNum, message: 'Code, Name, Group Code, Department Code and Calendar Code are required.' });
          continue;
        }
        if (!(oee > 0 && oee <= 100)) {
          errors.push({ sheet: 'Machines', row: rowNum, column: 'OEE %', message: 'OEE % must be above 0 and at most 100.' });
        }
        if (!(speed > 0)) {
          errors.push({ sheet: 'Machines', row: rowNum, column: 'Speed Factor', message: 'Speed Factor must be > 0.' });
        }
        if (!(MACHINE_STATUSES as readonly string[]).includes(statusRaw)) {
          errors.push({ sheet: 'Machines', row: rowNum, column: 'Status', message: `Invalid status "${statusRaw}".` });
        }
        machines.push({
          code,
          name,
          group,
          dept,
          cal,
          speed,
          oee,
          info_skill: cellToString(data['Info Skill Code']).toUpperCase() || undefined,
          hourly_cost_paise: toPaise(cellToString(data['Hourly Cost (INR)'])),
          status: statusRaw,
          location: cellToString(data['Location']) || undefined,
        });
      }
      reconciliation.push({ sheet: 'Machines', rows_read: rows.length, rows_saved: dryRun ? 0 : machines.length, status: 'ok' });
    }

    const wItem = get('Items');
    if (wItem) {
      const rows = readSheetRows(wItem, 1);
      for (const { rowNum, data } of rows) {
        const code = cellToString(data['Code']).toUpperCase();
        const name = cellToString(data['Name']);
        const type = cellToString(data['Type']).toUpperCase();
        const uom = cellToString(data['UOM']).toLowerCase();
        const div = cellToString(data['Division Code']).toUpperCase() || undefined;
        if (!code || !name || !(ITEM_TYPES as readonly string[]).includes(type) || !(UOMS as readonly string[]).includes(uom)) {
          errors.push({ sheet: 'Items', row: rowNum, message: 'Code, Name, valid Type (FG/SFG/RM) and valid UOM are required.' });
          continue;
        }
        if ((type === 'FG' || type === 'SFG') && !div) {
          errors.push({ sheet: 'Items', row: rowNum, column: 'Division Code', message: 'Division Code is required for FG and SFG items.' });
        }
        items.set(code, {
          name,
          type,
          division: div,
          family: cellToString(data['Product Family']) || undefined,
          uom,
          std_cost_paise: toPaise(cellToString(data['Std Cost (INR)'])),
          lead_min: Math.max(0, Math.round(Number(cellToString(data['Lead Time Buffer (min)']) || 0))),
          min_batch_qty: Number(cellToString(data['Min Batch Qty'])) > 0 ? Number(cellToString(data['Min Batch Qty'])) : null,
        });
      }
      reconciliation.push({ sheet: 'Items', rows_read: rows.length, rows_saved: dryRun ? 0 : items.size, status: 'ok' });
    }

    const wCust = get('Customers');
    if (wCust) {
      const rows = readSheetRows(wCust, 1);
      for (const { rowNum, data } of rows) {
        const code = cellToString(data['Code']).toUpperCase();
        const name = cellToString(data['Name']);
        const priority = cellToString(data['Priority Class']).toUpperCase() || 'B';
        const terms = Number(cellToString(data['Payment Terms Days']) || 30);
        if (!code || !name || !/^[A-Z0-9-]+$/.test(code)) {
          errors.push({ sheet: 'Customers', row: rowNum, message: 'Valid uppercase Code (letters, digits, hyphen) and Name are required.' });
          continue;
        }
        if (!['A', 'B', 'C'].includes(priority)) {
          errors.push({ sheet: 'Customers', row: rowNum, column: 'Priority Class', message: 'Priority Class must be A, B or C.' });
        }
        if (!Number.isInteger(terms) || terms < 0 || terms > 365) {
          errors.push({ sheet: 'Customers', row: rowNum, column: 'Payment Terms Days', message: 'Payment terms must be 0 to 365.' });
        }
        customers.set(code, { name, city: cellToString(data['City']) || undefined, priority, terms });
      }
      reconciliation.push({ sheet: 'Customers', rows_read: rows.length, rows_saved: dryRun ? 0 : customers.size, status: 'ok' });
    }

    const wSteps = get('Routing_Steps');
    if (wSteps) {
      const rows = readSheetRows(wSteps, 1);
      for (const { rowNum, data } of rows) {
        const item_code = cellToString(data['Item Code']).toUpperCase();
        const step_code = cellToString(data['Step Code']).toUpperCase();
        const name = cellToString(data['Name']);
        const group = cellToString(data['Machine Group Code']).toUpperCase();
        const seq = Number(cellToString(data['Seq']) || 10);
        const setup_min = Number(cellToString(data['Setup Min']) || 0);
        const repeatRaw = cellToString(data['Repeat Setup Min']);
        const repeat_setup_min = repeatRaw === '' ? setup_min : Number(repeatRaw);
        const run_min = Number(cellToString(data['Run Min Per Unit']) || 0);
        const yield_pct = Number(cellToString(data['Yield %']) || 100);
        if (!item_code || !step_code || !name || !group || !(run_min > 0)) {
          errors.push({ sheet: 'Routing_Steps', row: rowNum, message: 'Item Code, Step Code, Name, Machine Group Code and Run Min Per Unit > 0 are required.' });
          continue;
        }
        routingSteps.push({
          item_code,
          step_code,
          seq,
          name,
          group,
          setup_min,
          repeat_setup_min,
          setup_family: cellToString(data['Setup Family']) || undefined,
          run_min,
          yield_pct,
          output_item_code: cellToString(data['Output Item Code']).toUpperCase() || undefined,
        });
      }
      reconciliation.push({ sheet: 'Routing_Steps', rows_read: rows.length, rows_saved: dryRun ? 0 : routingSteps.length, status: 'ok' });
    }

    const wLinks = get('Routing_Links');
    if (wLinks) {
      const rows = readSheetRows(wLinks, 1);
      for (const { rowNum, data } of rows) {
        const item_code = cellToString(data['Item Code']).toUpperCase();
        const pred = cellToString(data['Predecessor Step']).toUpperCase();
        const succ = cellToString(data['Successor Step']).toUpperCase();
        const type = cellToString(data['Link Type']).toUpperCase() || 'FS';
        if (!item_code || !pred || !succ) {
          errors.push({ sheet: 'Routing_Links', row: rowNum, message: 'Item Code, Predecessor Step and Successor Step are required.' });
          continue;
        }
        routingLinks.push({
          item_code,
          pred,
          succ,
          type,
          lag_min: Number(cellToString(data['Lag Min']) || 0),
          lag_basis: cellToString(data['Lag Basis']) || 'Working',
          transfer_mode: cellToString(data['Transfer Mode']) || undefined,
          transfer_qty: cellToString(data['Transfer Qty']) ? Number(cellToString(data['Transfer Qty'])) : undefined,
          transfer_pct: cellToString(data['Transfer %']) ? Number(cellToString(data['Transfer %'])) : undefined,
          ff_lag_min: cellToString(data['FF Lag Min']) ? Number(cellToString(data['FF Lag Min'])) : undefined,
          release_set_qty: cellToString(data['Release Set Qty']) ? Number(cellToString(data['Release Set Qty'])) : undefined,
          qty_ratio: Number(cellToString(data['Qty Ratio']) || 1),
        });
      }
      reconciliation.push({ sheet: 'Routing_Links', rows_read: rows.length, rows_saved: dryRun ? 0 : routingLinks.length, status: 'ok' });
    }

    const wCrew = get('Step_Crew');
    if (wCrew) {
      const rows = readSheetRows(wCrew, 1);
      for (const { rowNum, data } of rows) {
        const item_code = cellToString(data['Item Code']).toUpperCase();
        const step_code = cellToString(data['Step Code']).toUpperCase();
        const skill_code = cellToString(data['Skill Code']).toUpperCase();
        const role = cellToString(data['Role']) === 'Helper' ? 'Helper' : 'Operator';
        const count = Number(cellToString(data['Count']) || 1);
        const min_level = Number(cellToString(data['Min Skill Level']) || 1);
        if (!item_code || !step_code || !skill_code || count < 1) {
          errors.push({ sheet: 'Step_Crew', row: rowNum, message: 'Item Code, Step Code, Skill Code and Count >= 1 are required.' });
          continue;
        }
        stepCrew.push({ item_code, step_code, skill_code, role, count, min_level });
      }
      reconciliation.push({ sheet: 'Step_Crew', rows_read: rows.length, rows_saved: dryRun ? 0 : stepCrew.length, status: 'ok' });
    }

    const wBom = get('BOM');
    if (wBom) {
      const rows = readSheetRows(wBom, 1);
      for (const { rowNum, data } of rows) {
        const item_code = cellToString(data['Item Code']).toUpperCase();
        const step_code = cellToString(data['Step Code']).toUpperCase();
        const mat_code = cellToString(data['Material Item Code']).toUpperCase();
        const qty_per_unit = Number(cellToString(data['Qty Per Unit']) || 0);
        if (!item_code || !step_code || !mat_code || !(qty_per_unit > 0)) {
          errors.push({ sheet: 'BOM', row: rowNum, message: 'Item Code, Step Code, Material Item Code and Qty Per Unit > 0 are required.' });
          continue;
        }
        bomLines.push({
          item_code,
          step_code,
          mat_code,
          qty_per_unit,
          scrap_pct: Number(cellToString(data['Scrap %']) || 0),
          supply: cellToString(data['Supply']) || 'Stock',
          from_step: cellToString(data['From Step Code']).toUpperCase() || undefined,
          issue_timing: cellToString(data['Issue Timing']) || 'At step start',
        });
      }
      reconciliation.push({ sheet: 'BOM', rows_read: rows.length, rows_saved: dryRun ? 0 : bomLines.length, status: 'ok' });
    }

    const wStock = get('Stock_Balances');
    if (wStock) {
      const rows = readSheetRows(wStock, 1);
      for (const { rowNum, data } of rows) {
        const item_code = cellToString(data['Item Code']).toUpperCase();
        const store = cellToString(data['Store']) || 'Main Store';
        const on_hand = Number(cellToString(data['On Hand Qty']) || 0);
        if (!item_code || on_hand < 0) {
          errors.push({ sheet: 'Stock_Balances', row: rowNum, message: 'Item Code and On Hand Qty >= 0 are required.' });
          continue;
        }
        stockBalances.push({ item_code, store, on_hand, avg_cost_paise: toPaise(cellToString(data['Avg Cost (INR)'])) });
      }
      reconciliation.push({ sheet: 'Stock_Balances', rows_read: rows.length, rows_saved: dryRun ? 0 : stockBalances.length, status: 'ok' });
    }

    const wCL = get('Committed_Load');
    if (wCL) {
      const rows = readSheetRows(wCL, 1);
      for (const { rowNum, data } of rows) {
        const group = cellToString(data['Machine Group Code']).toUpperCase();
        const fromD = excelSerialToIsoDate(data['From Date']);
        const toD = excelSerialToIsoDate(data['To Date']);
        const hours = Number(cellToString(data['Hours']) || 0);
        if (!group || !fromD || !toD || !(hours > 0)) {
          errors.push({ sheet: 'Committed_Load', row: rowNum, message: 'Machine Group Code, From Date, To Date and Hours > 0 are required.' });
          continue;
        }
        committedLoads.push({ group, from_date: fromD, to_date: toD, hours, note: cellToString(data['Note']) || undefined });
      }
      reconciliation.push({ sheet: 'Committed_Load', rows_read: rows.length, rows_saved: dryRun ? 0 : committedLoads.length, status: 'ok' });
    }
  }

  // Validate routing networks if present (V1–V15)
  if (routingSteps.length > 0) {
    const byItem = new Map<string, RoutingStepInput[]>();
    for (const s of routingSteps) {
      const crew = stepCrew
        .filter((c) => c.item_code === s.item_code && c.step_code === s.step_code)
        .map((c) => ({ skill_id: c.skill_code, skill_name: c.skill_code, role: c.role, count: c.count, min_skill_level: c.min_level }));
      const arr = byItem.get(s.item_code) || [];
      arr.push({
        step_code: s.step_code,
        seq: s.seq,
        name: s.name,
        machine_group_id: s.group,
        machine_group_name: s.group,
        setup_min: s.setup_min,
        repeat_setup_min: s.repeat_setup_min,
        setup_family: s.setup_family,
        run_min_per_unit: s.run_min,
        yield_pct: s.yield_pct,
        crew,
      });
      byItem.set(s.item_code, arr);
    }
    for (const [itemCode, steps] of byItem) {
      const links: RoutingLinkInput[] = routingLinks
        .filter((l) => l.item_code === itemCode)
        .map((l) => ({
          predecessor_step: l.pred,
          successor_step: l.succ,
          link_type: l.type as RoutingLinkInput['link_type'],
          lag_min: l.lag_min,
          lag_basis: l.lag_basis as 'Working' | 'Elapsed',
          transfer_mode: l.transfer_mode as RoutingLinkInput['transfer_mode'],
          transfer_qty: l.transfer_qty,
          transfer_pct: l.transfer_pct,
          ff_lag_min: l.ff_lag_min,
          release_set_qty: l.release_set_qty,
          qty_ratio: l.qty_ratio,
        }));
      for (const verr of validateRouting(steps, links)) {
        errors.push({ sheet: 'Routing_Steps', row: 0, message: `[${itemCode} ${verr.code}] ${verr.message}` });
      }
    }
  }

  // Rule T86: Save NOTHING if any master validation failed
  if (errors.length > 0 || dryRun) {
    return {
      ok: errors.length === 0,
      format: isDataset05 ? 'dataset_05' : 'template',
      dry_run: dryRun,
      saved: false,
      errors,
      reconciliation,
    };
  }

  // Atomic commit inside one PostgreSQL transaction
  await withTransaction(async (client) => {
    const divIdByCode = new Map<string, string>();
    for (const [code, name] of divisions) {
      const r = await client.query<{ id: string }>(
        `INSERT INTO divisions (code, name, created_by, updated_by)
         VALUES ($1, $2, $3, $3)
         ON CONFLICT (UPPER(code)) WHERE is_active = true DO UPDATE SET name = EXCLUDED.name, updated_at = now(), updated_by = $3
         RETURNING id`,
        [code, name, userId],
      );
      divIdByCode.set(code, r.rows[0].id);
    }

    const calIdByCode = new Map<string, string>();
    for (const [code, name] of calendars) {
      const r = await client.query<{ id: string }>(
        `INSERT INTO shift_calendars (code, name, created_by, updated_by)
         VALUES ($1, $2, $3, $3)
         ON CONFLICT (UPPER(code)) WHERE is_active = true DO UPDATE SET name = EXCLUDED.name, updated_at = now(), updated_by = $3
         RETURNING id`,
        [code, name, userId],
      );
      calIdByCode.set(code, r.rows[0].id);
    }

    const deptIdByCode = new Map<string, string>();
    for (const [code, d] of departments) {
      const divId = d.division ? divIdByCode.get(d.division) ?? null : null;
      const r = await client.query<{ id: string }>(
        `INSERT INTO departments (code, name, division_id, created_by, updated_by)
         VALUES ($1, $2, $3, $4, $4)
         ON CONFLICT (UPPER(code)) WHERE is_active = true DO UPDATE SET name = EXCLUDED.name, updated_at = now(), updated_by = $4
         RETURNING id`,
        [code, d.name, divId, userId],
      );
      deptIdByCode.set(code, r.rows[0].id);
    }

    const skillIdByCode = new Map<string, string>();
    for (const [code, name] of skills) {
      const r = await client.query<{ id: string }>(
        `INSERT INTO skills (code, name, created_by, updated_by)
         VALUES ($1, $2, $3, $3)
         ON CONFLICT (UPPER(code)) WHERE is_active = true DO UPDATE SET name = EXCLUDED.name, updated_at = now(), updated_by = $3
         RETURNING id`,
        [code, name, userId],
      );
      skillIdByCode.set(code, r.rows[0].id);
    }

    for (const s of shifts) {
      const calId = calIdByCode.get(s.calendar_code);
      if (!calId) continue;
      const sr = await client.query<{ id: string }>(
        `INSERT INTO shifts (calendar_id, shift_code, weekday, start_time, end_time, created_by, updated_by)
         VALUES ($1, $2, $3, $4::time, $5::time, $6, $6)
         ON CONFLICT (calendar_id, weekday, UPPER(shift_code)) WHERE is_active = true
         DO UPDATE SET start_time = EXCLUDED.start_time, end_time = EXCLUDED.end_time, updated_at = now(), updated_by = $6
         RETURNING id`,
        [calId, s.shift_code, s.weekday, s.start_time, s.end_time, userId],
      );
      await client.query(`DELETE FROM shift_breaks WHERE shift_id = $1`, [sr.rows[0].id]);
      for (const b of s.breaks) {
        await client.query(
          `INSERT INTO shift_breaks (shift_id, break_start, break_end, paid, created_by, updated_by)
           VALUES ($1, $2::time, $3::time, false, $4, $4)`,
          [sr.rows[0].id, b.start, b.end, userId],
        );
      }
    }

    for (const h of holidays) {
      const calId = calIdByCode.get(h.calendar_code);
      if (!calId) continue;
      await client.query(
        `INSERT INTO holidays (calendar_id, holiday_date, name, created_by, updated_by)
         VALUES ($1, $2::date, $3, $4, $4)
         ON CONFLICT (calendar_id, holiday_date) WHERE is_active = true
         DO UPDATE SET name = EXCLUDED.name, updated_at = now(), updated_by = $4`,
        [calId, h.date, h.name, userId],
      );
    }

    for (const p of poolHeadcounts) {
      const calId = calIdByCode.get(p.calendar_code);
      const skillId = skillIdByCode.get(p.skill_code);
      if (!calId || !skillId) continue;
      await client.query(
        `INSERT INTO skill_pool_headcounts (calendar_id, shift_code, weekday, skill_id, headcount, created_by, updated_by)
         VALUES ($1, $2, $3, $4, $5, $6, $6)
         ON CONFLICT (calendar_id, UPPER(shift_code), COALESCE(weekday, -1), skill_id) WHERE is_active = true
         DO UPDATE SET headcount = EXCLUDED.headcount, updated_at = now(), updated_by = $6`,
        [calId, p.shift_code, p.weekday, skillId, p.headcount, userId],
      );
    }

    const mgIdByCode = new Map<string, string>();
    for (const [code, mg] of machineGroups) {
      const divId = mg.division ? divIdByCode.get(mg.division) ?? null : null;
      const r = await client.query<{ id: string }>(
        `INSERT INTO machine_groups (code, name, division_id, setup_by_family, created_by, updated_by)
         VALUES ($1, $2, $3, $4, $5, $5)
         ON CONFLICT (UPPER(code)) WHERE is_active = true
         DO UPDATE SET name = EXCLUDED.name, setup_by_family = EXCLUDED.setup_by_family, updated_at = now(), updated_by = $5
         RETURNING id`,
        [code, mg.name, divId, mg.setup_by_family, userId],
      );
      mgIdByCode.set(code, r.rows[0].id);
    }

    for (const m of machines) {
      const groupId = mgIdByCode.get(m.group);
      const deptId = deptIdByCode.get(m.dept);
      const calId = calIdByCode.get(m.cal);
      const infoSkillId = m.info_skill ? skillIdByCode.get(m.info_skill) ?? null : null;
      if (!groupId || !deptId || !calId) {
        throw new Error(`Missing reference for machine ${m.code} (group/department/calendar).`);
      }
      await client.query(
        `INSERT INTO machines (code, name, machine_group_id, department_id, calendar_id, speed_factor, oee_pct, info_skill_id, hourly_cost_paise, status, location, created_by, updated_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $12)
         ON CONFLICT (UPPER(code)) WHERE is_active = true
         DO UPDATE SET name = EXCLUDED.name, speed_factor = EXCLUDED.speed_factor, oee_pct = EXCLUDED.oee_pct,
                       info_skill_id = EXCLUDED.info_skill_id, status = EXCLUDED.status, updated_at = now(), updated_by = $12`,
        [m.code, m.name, groupId, deptId, calId, m.speed, m.oee, infoSkillId, m.hourly_cost_paise, m.status, m.location ?? null, userId],
      );
    }

    const itemIdByCode = new Map<string, string>();
    for (const [code, it] of items) {
      const divId = it.division ? divIdByCode.get(it.division) ?? null : null;
      const r = await client.query<{ id: string }>(
        `INSERT INTO items (code, name, item_type, division_id, product_family, uom, std_cost_paise, lead_time_buffer_min, min_batch_qty, created_by, updated_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $10)
         ON CONFLICT (UPPER(code)) WHERE is_active = true
         DO UPDATE SET name = EXCLUDED.name, std_cost_paise = EXCLUDED.std_cost_paise, updated_at = now(), updated_by = $10
         RETURNING id`,
        [code, it.name, it.type, divId, it.family ?? null, it.uom, it.std_cost_paise, it.lead_min, it.min_batch_qty, userId],
      );
      itemIdByCode.set(code, r.rows[0].id);
    }

    for (const [code, c] of customers) {
      await client.query(
        `INSERT INTO customers (code, name, city, priority_class, payment_terms_days, created_by, updated_by)
         VALUES ($1, $2, $3, $4, $5, $6, $6)
         ON CONFLICT (UPPER(code)) WHERE is_active = true
         DO UPDATE SET name = EXCLUDED.name, city = EXCLUDED.city, priority_class = EXCLUDED.priority_class,
                       payment_terms_days = EXCLUDED.payment_terms_days, updated_at = now(), updated_by = $6`,
        [code, c.name, c.city ?? null, c.priority, c.terms, userId],
      );
    }

    for (const s of stockBalances) {
      const itemId = itemIdByCode.get(s.item_code);
      if (!itemId) continue;
      await client.query(
        `INSERT INTO stock_balances (item_id, store, on_hand_qty, avg_cost_paise, as_of, created_by, updated_by)
         VALUES ($1, $2, $3, $4, now(), $5, $5)
         ON CONFLICT (item_id, UPPER(store)) WHERE is_active = true
         DO UPDATE SET on_hand_qty = EXCLUDED.on_hand_qty, avg_cost_paise = EXCLUDED.avg_cost_paise, as_of = now(), updated_at = now(), updated_by = $5`,
        [itemId, s.store, s.on_hand, s.avg_cost_paise, userId],
      );
    }

    for (const cl of committedLoads) {
      const groupId = mgIdByCode.get(cl.group);
      if (!groupId) continue;
      await client.query(
        `INSERT INTO committed_loads (machine_group_id, from_date, to_date, hours, note, created_by, updated_by)
         VALUES ($1, $2::date, $3::date, $4, $5, $6, $6)`,
        [groupId, cl.from_date, cl.to_date, cl.hours, cl.note ?? null, userId],
      );
    }

    await writeAuditLog(
      {
        userId,
        entity: 'go_live_import',
        entityId: filename,
        action: 'Create',
        after: { filename, format: isDataset05 ? 'dataset_05' : 'template', reconciliation },
      },
      client,
    );
  });

  return {
    ok: true,
    format: isDataset05 ? 'dataset_05' : 'template',
    dry_run: false,
    saved: true,
    errors: [],
    reconciliation,
  };
}
