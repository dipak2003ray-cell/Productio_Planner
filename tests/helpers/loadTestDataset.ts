import path from 'node:path';
import ExcelJS from 'exceljs';
import type {
  BomLine,
  CommittedLoadRow,
  CrewRequirement,
  DowntimeWindow,
  LinkRelation,
  MachineInput,
  OrderLineInput,
  PriorityCode,
  RoutingStepInput,
  ScheduleInput,
  SchedulerSettings,
  ShiftDefinition,
  SkillPoolInput,
  StockItem,
} from '../../src/engine/index.js';

/**
 * TEST-ONLY loader for /docs/05_Production_Planner_Test_Dataset.xlsx.
 * Never imported by runtime application code (src/).
 * Reads planning start date, shifts, breaks, holidays, downtime, settings,
 * and all tables directly from the workbook and passes them as explicit inputs.
 */

function unwrapCell(val: ExcelJS.CellValue): unknown {
  if (val === null || val === undefined) return null;
  if (typeof val === 'object') {
    if (val instanceof Date) return val;
    if ('result' in val) return (val as { result?: unknown }).result ?? null;
    if ('text' in val) return (val as { text?: unknown }).text ?? null;
  }
  return val;
}

function toIsoDate(v: unknown): string {
  if (v instanceof Date) {
    return v.toISOString().slice(0, 10);
  }
  if (typeof v === 'string') {
    return v.slice(0, 10);
  }
  if (typeof v === 'number') {
    // Excel serial date relative to 1899-12-30
    const ms = Date.UTC(1899, 11, 30) + Math.round(v) * 86_400_000;
    return new Date(ms).toISOString().slice(0, 10);
  }
  throw new Error(`Cannot parse date value: ${String(v)}`);
}

function dayDiffFromBase(isoDate: string, baseIso: string): number {
  const [y1, m1, d1] = isoDate.split('-').map(Number);
  const [y0, m0, d0] = baseIso.split('-').map(Number);
  return Math.round((Date.UTC(y1, m1 - 1, d1) - Date.UTC(y0, m0 - 1, d0)) / 86_400_000);
}

function timeToMin(v: unknown): number {
  if (v instanceof Date) {
    return v.getUTCHours() * 60 + v.getUTCMinutes();
  }
  if (typeof v === 'number') {
    return Math.round(v * 1440);
  }
  if (typeof v === 'string') {
    const m = /(\d{1,2}):(\d{2})/.exec(v);
    if (m) return Number(m[1]) * 60 + Number(m[2]);
  }
  throw new Error(`Cannot parse time value: ${String(v)}`);
}

function readTable(ws: ExcelJS.Worksheet, firstHeader: string): Record<string, unknown>[] {
  let headerRowIdx = -1;
  for (let r = 1; r <= ws.rowCount; r++) {
    const v = unwrapCell(ws.getRow(r).getCell(1).value);
    if (v === firstHeader) {
      headerRowIdx = r;
      break;
    }
  }
  if (headerRowIdx < 0) {
    throw new Error(`Header '${firstHeader}' not found on sheet '${ws.name}'`);
  }
  const headers: string[] = [];
  const headerRow = ws.getRow(headerRowIdx);
  for (let c = 1; c <= ws.columnCount; c++) {
    const h = unwrapCell(headerRow.getCell(c).value);
    headers.push(h === null ? '' : String(h));
  }
  const rows: Record<string, unknown>[] = [];
  for (let r = headerRowIdx + 1; r <= ws.rowCount; r++) {
    const row = ws.getRow(r);
    const first = unwrapCell(row.getCell(1).value);
    if (first === null || first === '') break;
    const rec: Record<string, unknown> = {};
    for (let c = 1; c <= headers.length; c++) {
      if (headers[c - 1]) {
        rec[headers[c - 1]] = unwrapCell(row.getCell(c).value);
      }
    }
    rows.push(rec);
  }
  return rows;
}

export interface LoadedTestDataset {
  input: ScheduleInput;
  rawPath: string;
}

export async function loadTestDataset(
  datasetPath = process.env.PLANNER_DATASET ??
    path.resolve(process.cwd(), 'docs/05_Production_Planner_Test_Dataset.xlsx'),
  horizonDays = 90,
): Promise<LoadedTestDataset> {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(datasetPath);

  const settingsRows = readTable(wb.getWorksheet('Settings')!, 'Key');
  const sMap: Record<string, unknown> = {};
  for (const r of settingsRows) {
    sMap[String(r['Key'])] = r['Value'];
  }

  const orderRows = readTable(wb.getWorksheet('Orders')!, 'Order line');
  // Derive planning start date from the earliest Release date in the Orders sheet.
  const baseDate = orderRows
    .map((r) => toIsoDate(r['Release date']))
    .sort()[0];

  // Parse Shifts_Calendar sheet dynamically (no hard-coded shift times or breaks).
  const scSheet = wb.getWorksheet('Shifts_Calendar')!;
  const shifts: ShiftDefinition[] = [];
  const holidays: number[] = [];
  const downtime: DowntimeWindow[] = [];
  let mode: 'shifts' | 'holidays' | 'downtime' | null = null;

  for (let r = 1; r <= scSheet.rowCount; r++) {
    const row = scSheet.getRow(r);
    const c1 = unwrapCell(row.getCell(1).value);
    if (c1 === 'Shift') {
      mode = 'shifts';
      continue;
    }
    if (c1 === 'Date') {
      mode = 'holidays';
      continue;
    }
    if (c1 === 'Machine') {
      mode = 'downtime';
      continue;
    }
    if (c1 === null || c1 === '') {
      if (mode === 'shifts') mode = null;
      continue;
    }
    if (mode === 'shifts' && typeof c1 === 'string') {
      const breaks: Array<[number, number]> = [];
      for (const [sc, ec] of [
        [4, 5],
        [6, 7],
        [8, 9],
      ]) {
        const bv1 = unwrapCell(row.getCell(sc).value);
        const bv2 = unwrapCell(row.getCell(ec).value);
        if (bv1 !== null && bv2 !== null) {
          breaks.push([timeToMin(bv1), timeToMin(bv2)]);
        }
      }
      const runsOn = String(unwrapCell(row.getCell(13).value) ?? '');
      // Parse Mon-Fri vs Mon-Sat from the shift description text.
      const weekdays = /mon\s*-\s*fri/i.test(runsOn)
        ? [0, 1, 2, 3, 4]
        : [0, 1, 2, 3, 4, 5];
      shifts.push({
        code: c1.trim(),
        startMin: timeToMin(unwrapCell(row.getCell(2).value)),
        endMin: timeToMin(unwrapCell(row.getCell(3).value)),
        breaks,
        weekdays,
      });
    } else if (mode === 'holidays' && c1 instanceof Date) {
      holidays.push(dayDiffFromBase(toIsoDate(c1), baseDate));
    } else if (mode === 'downtime' && typeof c1 === 'string') {
      const dtDate = unwrapCell(row.getCell(2).value);
      const fromV = unwrapCell(row.getCell(3).value);
      const toV = unwrapCell(row.getCell(4).value);
      if (dtDate && fromV !== null && toV !== null) {
        downtime.push({
          machineId: c1.trim(),
          day: dayDiffFromBase(toIsoDate(dtDate), baseDate),
          startMin: timeToMin(fromV),
          endMin: timeToMin(toV),
          reason: String(unwrapCell(row.getCell(5).value) ?? ''),
        });
      }
    }
  }

  const defaultShiftStart = Math.min(...shifts.map((s) => s.startMin));

  const settings: SchedulerSettings = {
    operatorMode: (String(sMap['operator_mode'] ?? 'Pool') as 'Pool' | 'Named'),
    setupByFamilyGroups: String(sMap['setup_by_family_groups'] ?? '')
      .split(',')
      .map((x) => x.trim())
      .filter(Boolean),
    minSplitLotQty: Number(sMap['min_split_lot_qty'] ?? 25),
    splitMinGainMin: Number(sMap['split_min_gain_min'] ?? 15),
    splitShowGainMin: Number(sMap['split_show_gain_min'] ?? 60),
    releaseLeadWorkingDays: Number(sMap['release_lead_working_days'] ?? 1),
    campaignWindowDays: Number(sMap['campaign_window_days'] ?? 3),
    despatchPrepDays: Number(sMap['despatch_prep_days'] ?? 1),
    planningHorizonDays: Number(sMap['planning_horizon_days'] ?? 28),
    snapMinutes: Number(sMap['snap_minutes'] ?? 15),
    solverTickMin: Number(sMap['solver_tick_min'] ?? 15),
    wWaitConstraint: Number(sMap['w_wait_constraint'] ?? 10),
    wWait: Number(sMap['w_wait'] ?? 2),
    constraintLoadThresholdPct: Number(sMap['constraint_load_threshold_pct'] ?? 90),
    nearConstraintLoadPct: Number(sMap['near_constraint_load_pct'] ?? 80),
    constraintBufferHours: Number(sMap['constraint_buffer_hours'] ?? 16),
    shippingBufferHours: Number(sMap['shipping_buffer_hours'] ?? 16),
    assemblyBufferHours: Number(sMap['assembly_buffer_hours'] ?? 8),
    materialBufferHours: Number(sMap['material_buffer_hours'] ?? 4),
    frozenWindowHours: Number(sMap['frozen_window_hours'] ?? 24),
    atRiskBufferHours: Number(sMap['at_risk_buffer_hours'] ?? 8),
    capitalCostRatePct: Number(sMap['capital_cost_rate_pct'] ?? 12),
    solverEnabled: false,
  };

  const machineRows = readTable(wb.getWorksheet('Machines')!, 'Machine ID');
  const machines: MachineInput[] = machineRows.map((r) => {
    const activeShifts: string[] = [];
    if (Number(r['Shift A']) === 1) activeShifts.push('A');
    if (Number(r['Shift B']) === 1) activeShifts.push('B');
    return {
      id: String(r['Machine ID']),
      group: String(r['Group']),
      activeShifts,
      oee: Number(r['OEE']),
      speedFactor: Number(r['Speed factor'] ?? 1.0),
      infoSkill: r['Info skill (information only)']
        ? String(r['Info skill (information only)'])
        : null,
    };
  });

  const skillRows = readTable(wb.getWorksheet('Skills')!, 'Skill code');
  const skills: SkillPoolInput[] = skillRows.map((r) => ({
    skill: String(r['Skill code']),
    capacityByShift: {
      A: Number(r['Headcount shift A'] ?? 0),
      B: Number(r['Headcount shift B'] ?? 0),
    },
  }));

  const routingRows = readTable(wb.getWorksheet('Routing')!, 'Key');
  const routing: RoutingStepInput[] = routingRows.map((r) => {
    const predRaw = r['Predecessor ops'];
    const preds =
      predRaw === null || predRaw === undefined || String(predRaw).trim() === ''
        ? []
        : String(predRaw)
            .replace(/\s+/g, '')
            .split(',')
            .map(Number);
    const rawRel = String(r['Relation'] ?? 'FS').trim();
    const rel: LinkRelation =
      rawRel === 'SS+FF' || rawRel === 'SS_FF'
        ? 'SS_FF'
        : rawRel === 'Start'
          ? 'Start'
          : (rawRel as LinkRelation);
    const setQtyRaw = r['Release set qty (v1.3)'];
    return {
      productId: String(r['Product ID']),
      opNo: Number(r['Op no']),
      name: String(r['Step name']),
      group: String(r['Machine group']),
      eligibleMachines: String(r['Eligible machines (preferred first)'])
        .split(',')
        .map((x) => x.trim())
        .filter(Boolean),
      setupMin: Number(r['Setup min']),
      repeatSetupMin: Number(r['Repeat setup min (v1.3)']),
      setupFamily: r['Setup family (v1.3)'] ? String(r['Setup family (v1.3)']) : null,
      runMinPerUnit: Number(r['Run min/pc']),
      yieldPct: Number(r['Yield %']),
      predecessors: preds,
      relation: rel,
      transferBatch:
        r['Transfer batch (pcs)'] !== null && r['Transfer batch (pcs)'] !== undefined
          ? Number(r['Transfer batch (pcs)'])
          : null,
      ffLagMin:
        r['FF lag (min)'] !== null && r['FF lag (min)'] !== undefined
          ? Number(r['FF lag (min)'])
          : 0,
      releaseSetQty:
        setQtyRaw !== null && setQtyRaw !== undefined && Number(setQtyRaw) > 0
          ? Number(setQtyRaw)
          : null,
      notes: r['Notes / overlap rule'] ? String(r['Notes / overlap rule']) : '',
    };
  });

  const crewRows = readTable(wb.getWorksheet('Step_Crew')!, 'Key (product|op)');
  const crew: CrewRequirement[] = crewRows.map((r) => {
    const [productId, opStr] = String(r['Key (product|op)']).split('|');
    return {
      productId,
      opNo: Number(opStr),
      skill: String(r['Skill']),
      role: String(r['Role']),
      count: Number(r['Count']),
      minLevel: r['Min level'] !== null ? Number(r['Min level']) : null,
    };
  });

  const bomRows = readTable(wb.getWorksheet('BOM')!, 'Product ID');
  const bom: BomLine[] = bomRows.map((r) => ({
    productId: String(r['Product ID']),
    consumedAtOp: Number(r['Consumed at op']),
    materialCode: String(r['Material code']),
    uom: String(r['UOM'] ?? ''),
    qtyPerPiece: Number(r['Qty per piece']),
    unitCost: r['Unit cost (INR)'] !== null ? Number(r['Unit cost (INR)']) : 0,
  }));

  const stockRows = readTable(wb.getWorksheet('Stock')!, 'Material code');
  const stock: StockItem[] = stockRows.map((r) => ({
    materialCode: String(r['Material code']),
    available: Number(r['Available']),
    openPoQty: r['Open PO qty'] !== null ? Number(r['Open PO qty']) : null,
    poDueDay: r['PO due date'] ? dayDiffFromBase(toIsoDate(r['PO due date']), baseDate) : null,
    poDueTimeMin: r['PO due date'] ? defaultShiftStart : null,
    unitCost: r['Unit cost (INR)'] !== null ? Number(r['Unit cost (INR)']) : 0,
  }));

  const committedRows = readTable(wb.getWorksheet('Committed_Load')!, 'Machine group');
  const committedLoad: CommittedLoadRow[] = committedRows.map((r) => ({
    group: String(r['Machine group']),
    fromDay: r['From date'] ? dayDiffFromBase(toIsoDate(r['From date']), baseDate) : undefined,
    toDay: r['To date'] ? dayDiffFromBase(toIsoDate(r['To date']), baseDate) : undefined,
    hours: Number(r['Hours']),
    note: r['Note'] ? String(r['Note']) : '',
  }));

  const orders: OrderLineInput[] = orderRows.map((r) => ({
    orderLine: String(r['Order line']),
    orderId: String(r['Order ID']),
    customer: String(r['Customer']),
    productId: String(r['Product ID']),
    qty: Number(r['Qty (good pcs)']),
    dueDay: dayDiffFromBase(toIsoDate(r['Due date']), baseDate),
    priority: String(r['Customer priority']) as PriorityCode,
    releaseDay: dayDiffFromBase(toIsoDate(r['Release date']), baseDate),
    remark: r['Remark'] ? String(r['Remark']) : '',
  }));

  return {
    rawPath: datasetPath,
    input: {
      calendar: {
        baseDate,
        horizonDays,
        shifts,
        holidays,
        downtime,
      },
      settings,
      machines,
      skills,
      routing,
      crew,
      bom,
      stock,
      committedLoad,
      orders,
      sourceLabel: path.basename(datasetPath),
    },
  };
}
