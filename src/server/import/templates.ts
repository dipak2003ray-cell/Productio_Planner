import ExcelJS from 'exceljs';

export interface TemplateColumn {
  key: string;
  header: string;
  required: boolean;
  type: string;
  rule: string;
}

export interface TemplateDefinition {
  level: number;
  id: string;
  title: string;
  filename: string;
  sheets: {
    name: string;
    columns: TemplateColumn[];
  }[];
}

/**
 * Blank Excel templates for every level of Section 17.7, in order.
 * Strictly NO sample business rows — headers + Column guide sheet only.
 */
export const IMPORT_TEMPLATES: TemplateDefinition[] = [
  {
    level: 1,
    id: 'level1-org-calendars-skills',
    title: 'Level 1 — Divisions, Departments, Calendars, Shifts, Holidays, Skills & Pools',
    filename: 'template_level_1_org_calendars_skills.xlsx',
    sheets: [
      {
        name: 'Divisions',
        columns: [
          { key: 'code', header: 'Code', required: true, type: 'text(20)', rule: 'Unique uppercase code' },
          { key: 'name', header: 'Name', required: true, type: 'text(120)', rule: 'Division display name' },
        ],
      },
      {
        name: 'Departments',
        columns: [
          { key: 'code', header: 'Code', required: true, type: 'text(20)', rule: 'Unique uppercase code' },
          { key: 'name', header: 'Name', required: true, type: 'text(120)', rule: 'Department name' },
          { key: 'division_code', header: 'Division Code', required: false, type: 'text(20)', rule: 'Blank if shared across divisions' },
        ],
      },
      {
        name: 'Calendars',
        columns: [
          { key: 'code', header: 'Code', required: true, type: 'text(20)', rule: 'Unique calendar code' },
          { key: 'name', header: 'Name', required: true, type: 'text(120)', rule: 'Calendar name' },
        ],
      },
      {
        name: 'Shifts',
        columns: [
          { key: 'calendar_code', header: 'Calendar Code', required: true, type: 'text(20)', rule: 'Must exist in Calendars' },
          { key: 'shift_code', header: 'Shift Code', required: true, type: 'text(5)', rule: 'e.g. A, B' },
          { key: 'weekday', header: 'Weekday', required: true, type: 'integer 0-6', rule: '0=Monday, 6=Sunday' },
          { key: 'start_time', header: 'Start Time', required: true, type: 'HH:MM', rule: '24-hour IST' },
          { key: 'end_time', header: 'End Time', required: true, type: 'HH:MM', rule: 'If <= Start Time, ends next day' },
          { key: 'break_1_start', header: 'Break 1 Start', required: false, type: 'HH:MM', rule: 'Inside shift, non-overlapping' },
          { key: 'break_1_end', header: 'Break 1 End', required: false, type: 'HH:MM', rule: 'Inside shift, non-overlapping' },
          { key: 'break_2_start', header: 'Break 2 Start', required: false, type: 'HH:MM', rule: 'Optional' },
          { key: 'break_2_end', header: 'Break 2 End', required: false, type: 'HH:MM', rule: 'Optional' },
          { key: 'break_3_start', header: 'Break 3 Start', required: false, type: 'HH:MM', rule: 'Optional' },
          { key: 'break_3_end', header: 'Break 3 End', required: false, type: 'HH:MM', rule: 'Optional' },
        ],
      },
      {
        name: 'Holidays',
        columns: [
          { key: 'calendar_code', header: 'Calendar Code', required: true, type: 'text(20)', rule: 'Must exist in Calendars' },
          { key: 'holiday_date', header: 'Date', required: true, type: 'YYYY-MM-DD', rule: 'Calendar holiday date' },
          { key: 'name', header: 'Name', required: true, type: 'text(120)', rule: 'Holiday description' },
        ],
      },
      {
        name: 'Skills',
        columns: [
          { key: 'code', header: 'Code', required: true, type: 'text(20)', rule: 'Unique skill code' },
          { key: 'name', header: 'Name', required: true, type: 'text(120)', rule: 'Skill description' },
        ],
      },
      {
        name: 'Pool_Headcount',
        columns: [
          { key: 'calendar_code', header: 'Calendar Code', required: true, type: 'text(20)', rule: 'Must exist in Calendars' },
          { key: 'shift_code', header: 'Shift Code', required: true, type: 'text(5)', rule: 'Shift code' },
          { key: 'weekday', header: 'Weekday', required: false, type: 'integer 0-6', rule: 'Blank = every weekday' },
          { key: 'skill_code', header: 'Skill Code', required: true, type: 'text(20)', rule: 'Must exist in Skills' },
          { key: 'headcount', header: 'Headcount', required: true, type: 'integer >= 0', rule: 'People per shift' },
        ],
      },
    ],
  },
  {
    level: 2,
    id: 'level2-machines',
    title: 'Level 2 — Machine Groups, Machines & Planned Downtime',
    filename: 'template_level_2_machines.xlsx',
    sheets: [
      {
        name: 'Machine_Groups',
        columns: [
          { key: 'code', header: 'Code', required: true, type: 'text(20)', rule: 'Unique group code' },
          { key: 'name', header: 'Name', required: true, type: 'text(120)', rule: 'Group name' },
          { key: 'division_code', header: 'Division Code', required: false, type: 'text(20)', rule: 'Blank if shared' },
          { key: 'setup_by_family', header: 'Setup By Family', required: false, type: 'boolean', rule: 'true or false (default false)' },
        ],
      },
      {
        name: 'Machines',
        columns: [
          { key: 'code', header: 'Code', required: true, type: 'text(20)', rule: 'Unique machine code' },
          { key: 'name', header: 'Name', required: true, type: 'text(80)', rule: 'Machine name' },
          { key: 'machine_group_code', header: 'Group Code', required: true, type: 'text(20)', rule: 'Must exist in Machine_Groups' },
          { key: 'department_code', header: 'Department Code', required: true, type: 'text(20)', rule: 'Must exist in Departments' },
          { key: 'calendar_code', header: 'Calendar Code', required: true, type: 'text(20)', rule: 'Must exist in Calendars' },
          { key: 'speed_factor', header: 'Speed Factor', required: true, type: 'decimal > 0', rule: 'Default 1.00' },
          { key: 'oee_pct', header: 'OEE %', required: true, type: 'decimal 1-100', rule: 'Above 0 and at most 100' },
          { key: 'info_skill_code', header: 'Info Skill Code', required: false, type: 'text(20)', rule: 'Information only (D23)' },
          { key: 'hourly_cost_inr', header: 'Hourly Cost (INR)', required: false, type: 'decimal >= 0', rule: 'Stored as integer paise' },
          { key: 'status', header: 'Status', required: false, type: 'enum', rule: 'Available | Under maintenance | Retired' },
          { key: 'location', header: 'Location', required: false, type: 'text(60)', rule: 'Optional bay/floor location' },
        ],
      },
      {
        name: 'Downtime',
        columns: [
          { key: 'machine_code', header: 'Machine Code', required: true, type: 'text(20)', rule: 'Must exist in Machines' },
          { key: 'start_at', header: 'Start (ISO IST/UTC)', required: true, type: 'datetime', rule: 'e.g. 2026-12-20T09:00+05:30' },
          { key: 'end_at', header: 'End (ISO IST/UTC)', required: true, type: 'datetime', rule: 'Must be after start_at' },
          { key: 'reason', header: 'Reason', required: true, type: 'enum', rule: 'Breakdown | Planned maintenance | Power cut | No operator | Other' },
          { key: 'note', header: 'Note', required: false, type: 'text(200)', rule: 'Optional' },
        ],
      },
    ],
  },
  {
    level: 3,
    id: 'level3-items',
    title: 'Level 3 — Items (Finished, Semi-finished & Raw Materials)',
    filename: 'template_level_3_items.xlsx',
    sheets: [
      {
        name: 'Items',
        columns: [
          { key: 'code', header: 'Code', required: true, type: 'text(30)', rule: 'Unique item code' },
          { key: 'name', header: 'Name', required: true, type: 'text(150)', rule: 'Item description' },
          { key: 'item_type', header: 'Type', required: true, type: 'enum', rule: 'FG | SFG | RM' },
          { key: 'division_code', header: 'Division Code', required: false, type: 'text(20)', rule: 'Required for FG and SFG' },
          { key: 'product_family', header: 'Product Family', required: false, type: 'text(60)', rule: 'Optional' },
          { key: 'uom', header: 'UOM', required: true, type: 'enum', rule: 'kg | nos | m | sqm | set | ltr' },
          { key: 'std_cost_inr', header: 'Std Cost (INR)', required: false, type: 'decimal >= 0', rule: 'Stored as integer paise' },
          { key: 'lead_time_buffer_min', header: 'Lead Time Buffer (min)', required: false, type: 'integer >= 0', rule: 'Default 0' },
          { key: 'min_batch_qty', header: 'Min Batch Qty', required: false, type: 'decimal > 0', rule: 'Optional' },
        ],
      },
    ],
  },
  {
    level: 4,
    id: 'level4-routings-bom',
    title: 'Level 4 — Routings, Links, Step Crew & Stage-wise BOM',
    filename: 'template_level_4_routings_bom.xlsx',
    sheets: [
      {
        name: 'Routing_Steps',
        columns: [
          { key: 'item_code', header: 'Item Code', required: true, type: 'text(30)', rule: 'Must exist in Items' },
          { key: 'step_code', header: 'Step Code', required: true, type: 'text(10)', rule: 'Unique per item' },
          { key: 'seq', header: 'Seq', required: true, type: 'integer', rule: 'Display order (10, 20...)' },
          { key: 'name', header: 'Name', required: true, type: 'text(60)', rule: 'Operation name' },
          { key: 'machine_group_code', header: 'Machine Group Code', required: true, type: 'text(20)', rule: 'Must exist in Machine_Groups' },
          { key: 'setup_min', header: 'Setup Min', required: true, type: 'integer >= 0', rule: 'Default 0' },
          { key: 'repeat_setup_min', header: 'Repeat Setup Min', required: false, type: 'integer >= 0', rule: 'Must not exceed Setup Min' },
          { key: 'setup_family', header: 'Setup Family', required: false, type: 'text(30)', rule: 'Used when group has setup_by_family' },
          { key: 'run_min_per_unit', header: 'Run Min Per Unit', required: true, type: 'decimal > 0', rule: 'Minutes per started unit' },
          { key: 'yield_pct', header: 'Yield %', required: true, type: 'decimal 0-100', rule: 'Above 0, at most 100' },
          { key: 'output_item_code', header: 'Output Item Code', required: false, type: 'text(30)', rule: 'Optional SFG produced' },
        ],
      },
      {
        name: 'Routing_Links',
        columns: [
          { key: 'item_code', header: 'Item Code', required: true, type: 'text(30)', rule: 'Item code' },
          { key: 'predecessor_step', header: 'Predecessor Step', required: true, type: 'text(10)', rule: 'Step code' },
          { key: 'successor_step', header: 'Successor Step', required: true, type: 'text(10)', rule: 'Step code' },
          { key: 'link_type', header: 'Link Type', required: true, type: 'enum', rule: 'FS | SS | FF | OVERLAP | SS_FF' },
          { key: 'lag_min', header: 'Lag Min', required: false, type: 'integer >= 0', rule: 'Default 0' },
          { key: 'lag_basis', header: 'Lag Basis', required: false, type: 'enum', rule: 'Working | Elapsed' },
          { key: 'transfer_mode', header: 'Transfer Mode', required: false, type: 'enum', rule: 'After units | After percent | End of each shift' },
          { key: 'transfer_qty', header: 'Transfer Qty', required: false, type: 'decimal > 0', rule: 'For After units or SS_FF' },
          { key: 'transfer_pct', header: 'Transfer %', required: false, type: 'decimal 1-99', rule: 'For After percent' },
          { key: 'ff_lag_min', header: 'FF Lag Min', required: false, type: 'decimal >= 0', rule: 'For SS_FF only' },
          { key: 'release_set_qty', header: 'Release Set Qty', required: false, type: 'decimal > 0', rule: 'Optional join release set (D29)' },
          { key: 'qty_ratio', header: 'Qty Ratio', required: false, type: 'decimal > 0', rule: 'Default 1' },
        ],
      },
      {
        name: 'Step_Crew',
        columns: [
          { key: 'item_code', header: 'Item Code', required: true, type: 'text(30)', rule: 'Item code' },
          { key: 'step_code', header: 'Step Code', required: true, type: 'text(10)', rule: 'Step code' },
          { key: 'skill_code', header: 'Skill Code', required: true, type: 'text(20)', rule: 'Must exist in Skills' },
          { key: 'role', header: 'Role', required: true, type: 'enum', rule: 'Operator | Helper' },
          { key: 'count', header: 'Count', required: true, type: 'integer >= 1', rule: 'People required' },
          { key: 'min_skill_level', header: 'Min Skill Level', required: false, type: 'integer 1-3', rule: 'Default 1' },
        ],
      },
      {
        name: 'BOM',
        columns: [
          { key: 'item_code', header: 'Item Code', required: true, type: 'text(30)', rule: 'Parent FG/SFG code' },
          { key: 'step_code', header: 'Step Code', required: true, type: 'text(10)', rule: 'Consuming step code' },
          { key: 'material_item_code', header: 'Material Item Code', required: true, type: 'text(30)', rule: 'RM or SFG code' },
          { key: 'qty_per_unit', header: 'Qty Per Unit', required: true, type: 'decimal > 0', rule: 'Per unit entering step' },
          { key: 'scrap_pct', header: 'Scrap %', required: false, type: 'decimal >= 0', rule: 'Default 0' },
          { key: 'supply', header: 'Supply', required: false, type: 'enum', rule: 'Stock | Earlier step' },
          { key: 'from_step_code', header: 'From Step Code', required: false, type: 'text(10)', rule: 'Required if Earlier step' },
          { key: 'issue_timing', header: 'Issue Timing', required: false, type: 'enum', rule: 'At step start | In daily lots' },
        ],
      },
    ],
  },
  {
    level: 5,
    id: 'level5-customers-prices',
    title: 'Level 5 — Customers & Price Lists',
    filename: 'template_level_5_customers_prices.xlsx',
    sheets: [
      {
        name: 'Customers',
        columns: [
          { key: 'code', header: 'Code', required: true, type: 'text(20)', rule: 'Uppercase letters, digits, hyphen' },
          { key: 'name', header: 'Name', required: true, type: 'text(120)', rule: 'Customer name' },
          { key: 'city', header: 'City', required: false, type: 'text(60)', rule: 'Optional' },
          { key: 'priority_class', header: 'Priority Class', required: true, type: 'enum', rule: 'A | B | C' },
          { key: 'payment_terms_days', header: 'Payment Terms Days', required: true, type: 'integer 0-365', rule: 'Default 30' },
        ],
      },
      {
        name: 'Price_Lists',
        columns: [
          { key: 'customer_code', header: 'Customer Code', required: false, type: 'text(20)', rule: 'Blank = standard list' },
          { key: 'item_code', header: 'Item Code', required: true, type: 'text(30)', rule: 'Must exist in Items' },
          { key: 'unit_price_inr', header: 'Unit Price (INR)', required: true, type: 'decimal >= 0', rule: 'Stored as integer paise' },
          { key: 'valid_from', header: 'Valid From', required: false, type: 'YYYY-MM-DD', rule: 'Optional' },
          { key: 'valid_to', header: 'Valid To', required: false, type: 'YYYY-MM-DD', rule: 'Optional' },
        ],
      },
    ],
  },
  {
    level: 6,
    id: 'level6-stock-po',
    title: 'Level 6 — Raw Material Stock & Open Purchase Orders',
    filename: 'template_level_6_stock_po.xlsx',
    sheets: [
      {
        name: 'Stock_Balances',
        columns: [
          { key: 'item_code', header: 'Item Code', required: true, type: 'text(30)', rule: 'RM or SFG code' },
          { key: 'store', header: 'Store', required: true, type: 'text(40)', rule: 'Store location name' },
          { key: 'on_hand_qty', header: 'On Hand Qty', required: true, type: 'decimal >= 0', rule: 'Current stock balance' },
          { key: 'avg_cost_inr', header: 'Avg Cost (INR)', required: false, type: 'decimal >= 0', rule: 'Stored as integer paise' },
        ],
      },
      {
        name: 'Purchase_Orders',
        columns: [
          { key: 'item_code', header: 'Item Code', required: true, type: 'text(30)', rule: 'Must exist in Items' },
          { key: 'po_no', header: 'PO No', required: true, type: 'text(30)', rule: 'Purchase order number' },
          { key: 'supplier', header: 'Supplier', required: true, type: 'text(100)', rule: 'Supplier name' },
          { key: 'qty', header: 'Qty', required: true, type: 'decimal > 0', rule: 'Open quantity' },
          { key: 'expected_date', header: 'Expected Date', required: true, type: 'YYYY-MM-DD', rule: 'Expected receipt date' },
          { key: 'status', header: 'Status', required: false, type: 'enum', rule: 'Open | Received | Cancelled' },
        ],
      },
    ],
  },
  {
    level: 7,
    id: 'level7-open-orders',
    title: 'Level 7 — Open Orders & Order Lines',
    filename: 'template_level_7_open_orders.xlsx',
    sheets: [
      {
        name: 'Orders',
        columns: [
          { key: 'order_no', header: 'Order No', required: true, type: 'text(30)', rule: 'Unique order number' },
          { key: 'customer_code', header: 'Customer Code', required: true, type: 'text(20)', rule: 'Must exist in Customers' },
          { key: 'division_code', header: 'Division Code', required: true, type: 'text(20)', rule: 'Must exist in Divisions' },
          { key: 'order_date', header: 'Order Date', required: true, type: 'YYYY-MM-DD', rule: 'Order received date' },
          { key: 'line_no', header: 'Line No', required: true, type: 'integer >= 1', rule: 'Line sequence' },
          { key: 'item_code', header: 'Item Code', required: true, type: 'text(30)', rule: 'FG or SFG code' },
          { key: 'qty', header: 'Open Qty', required: true, type: 'decimal > 0', rule: 'Ordered minus despatched' },
          { key: 'due_date', header: 'Due Date', required: true, type: 'YYYY-MM-DD', rule: 'Must not be before Order Date' },
          { key: 'delivery_mode', header: 'Delivery Mode', required: false, type: 'enum', rule: 'Single | Fixed batch size | Number of batches | Custom schedule' },
          { key: 'priority', header: 'Priority', required: false, type: 'enum', rule: 'Urgent | High | Normal | Low' },
          { key: 'unit_price_inr', header: 'Unit Price (INR)', required: false, type: 'decimal >= 0', rule: 'Optional' },
        ],
      },
    ],
  },
  {
    level: 8,
    id: 'level8-wip',
    title: 'Level 8 — Work in Progress (Cut-over Snapshot)',
    filename: 'template_level_8_wip.xlsx',
    sheets: [
      {
        name: 'WIP',
        columns: [
          { key: 'order_no', header: 'Order No', required: true, type: 'text(30)', rule: 'Existing open order' },
          { key: 'batch_code', header: 'Batch Code', required: true, type: 'text(40)', rule: 'Batch code' },
          { key: 'step_code', header: 'Step Code', required: true, type: 'text(10)', rule: 'Step code' },
          { key: 'qty_done', header: 'Qty Done', required: true, type: 'decimal >= 0', rule: 'Must not exceed batch qty' },
          { key: 'qty_scrap', header: 'Qty Scrap', required: false, type: 'decimal >= 0', rule: 'Default 0' },
          { key: 'status', header: 'Status', required: true, type: 'enum', rule: 'Running | Completed' },
          { key: 'actual_start', header: 'Actual Start', required: false, type: 'datetime', rule: 'Required if Running' },
        ],
      },
    ],
  },
  {
    level: 9,
    id: 'level9-committed-load',
    title: 'Level 9 — Committed Load per Machine Group',
    filename: 'template_level_9_committed_load.xlsx',
    sheets: [
      {
        name: 'Committed_Load',
        columns: [
          { key: 'machine_group_code', header: 'Machine Group Code', required: true, type: 'text(20)', rule: 'Must exist in Machine_Groups' },
          { key: 'from_date', header: 'From Date', required: true, type: 'YYYY-MM-DD', rule: 'Start of period' },
          { key: 'to_date', header: 'To Date', required: true, type: 'YYYY-MM-DD', rule: 'Must be >= From Date' },
          { key: 'hours', header: 'Hours', required: true, type: 'decimal > 0', rule: 'Committed hours' },
          { key: 'note', header: 'Note', required: false, type: 'text(200)', rule: 'Optional' },
        ],
      },
    ],
  },
];

export async function generateBlankTemplateBuffer(templateId: string): Promise<{
  filename: string;
  buffer: Buffer;
} | null> {
  const def = IMPORT_TEMPLATES.find((t) => t.id === templateId || String(t.level) === templateId);
  if (!def) return null;

  const wb = new ExcelJS.Workbook();
  wb.creator = 'Production Planner';
  wb.created = new Date();

  for (const sheet of def.sheets) {
    const ws = wb.addWorksheet(sheet.name);
    ws.addRow(sheet.columns.map((c) => c.header));
    const headerRow = ws.getRow(1);
    headerRow.font = { bold: true };
    ws.columns = sheet.columns.map((c) => ({ width: Math.max(16, c.header.length + 4) }));
  }

  // Always include a Column Guide sheet (no sample business data!)
  const guide = wb.addWorksheet('Column_Guide');
  guide.addRow(['Sheet', 'Column', 'Required', 'Format / Type', 'Rule']);
  guide.getRow(1).font = { bold: true };
  for (const sheet of def.sheets) {
    for (const col of sheet.columns) {
      guide.addRow([
        sheet.name,
        col.header,
        col.required ? 'Yes' : 'No',
        col.type,
        col.rule,
      ]);
    }
  }
  guide.columns = [
    { width: 20 },
    { width: 24 },
    { width: 10 },
    { width: 20 },
    { width: 46 },
  ];

  const arr = await wb.xlsx.writeBuffer();
  return { filename: def.filename, buffer: Buffer.from(arr) };
}
