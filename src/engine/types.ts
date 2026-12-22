export type LinkRelation = 'Start' | 'FS' | 'SS' | 'FF' | 'OVERLAP' | 'SS_FF';

export type OverlapRule = 'After units' | 'After percent' | 'End of each shift';

export type LagBasis = 'Working' | 'Elapsed';

export type PriorityCode = 'A' | 'B' | 'C';

export type OrderPriorityLevel = 'Urgent' | 'High' | 'Normal' | 'Low';

export type MachineStatus = 'Available' | 'Under maintenance' | 'Retired';

export type ConstraintPriorityRule =
  | 'Due date'
  | 'Throughput per constraint hour'
  | 'Customer priority';

export type SchedulingRule = 'R14' | 'DUE_DATE';

export type CalendarExceptionType = 'Extra time' | 'Closed';

export type BufferZone = 'Green' | 'Yellow' | 'Red';

export type ResourceLoadFlag = 'CONSTRAINT' | 'NEAR-CONSTRAINT' | 'OK';

/**
 * A shift window in minutes since midnight (0..1439).
 * If endMin <= startMin, the shift crosses midnight and ends on the next day (+1440).
 * weekdays uses ISO day numbers: 0 = Monday .. 6 = Sunday.
 */
export interface ShiftDefinition {
  code: string;
  startMin: number;
  endMin: number;
  breaks: Array<[number, number]>;
  weekdays?: number[];
}

export interface DowntimeWindow {
  machineId: string;
  day: number; // day offset from baseDate (0 = planning start day)
  startMin: number;
  endMin: number;
  reason?: string;
}

export interface CalendarException {
  machineId?: string;
  machineGroup?: string;
  day: number; // day offset from baseDate
  startMin: number;
  endMin: number;
  type: CalendarExceptionType;
  reason?: string;
}

/**
 * All calendar inputs must be explicitly supplied to the engine.
 * Nothing is hard-coded to a particular date, shift table, break pattern, or holiday list.
 */
export interface CalendarConfig {
  /** Planning start date as ISO date string 'YYYY-MM-DD' (day 0, 00:00). */
  baseDate: string;
  /** Calculation horizon length in calendar days. */
  horizonDays: number;
  /** Shift definitions keyed by shift code order. */
  shifts: ShiftDefinition[];
  /** Plant holiday day offsets from baseDate (e.g. 11 for 2026-12-25 when baseDate is 2026-12-14). */
  holidays: number[];
  /** Planned machine downtime entries. */
  downtime: DowntimeWindow[];
  /** Optional calendar exceptions (Extra time / Closed) per machine or machine group (Section 26.7). */
  exceptions?: CalendarException[];
  /** Optional R21d flag: when true, constraint machines do not stop during breaks. */
  constraintRunsThroughBreaks?: boolean;
  /** Optional machine group currently marked as constraint (used when constraintRunsThroughBreaks is true). */
  constraintGroupForBreaks?: string | null;
}

export interface MachineInput {
  id: string;
  group: string;
  /** Active shift codes on this machine (e.g. ['A', 'B'] or ['A']). */
  activeShifts: string[];
  /** Optional per-shift weekday overrides (ISO 0=Mon..6=Sun). */
  shiftWeekdays?: Record<string, number[]>;
  /** Planning OEE (0 < oee <= 1). */
  oee: number;
  /** Speed factor (> 0, default 1.0). */
  speedFactor: number;
  /** Information-only skill column (ignored by scheduler, D23). */
  infoSkill?: string | null;
  /** R4: Machine status; defaults to 'Available'. Only Available machines are scheduled. */
  status?: MachineStatus;
}

export interface SkillPoolInput {
  skill: string;
  /** Headcount per shift code (e.g. { A: 2, B: 1 }). */
  capacityByShift: Record<string, number>;
}

export interface CrewRequirement {
  productId: string;
  opNo: number;
  skill: string;
  role: string;
  count: number;
  minLevel?: number | null;
}

export interface BomLine {
  productId: string;
  consumedAtOp: number;
  materialCode: string;
  uom?: string;
  qtyPerPiece: number;
  unitCost?: number;
}

export interface RoutingLink {
  predecessorOp: number;
  relation: LinkRelation;
  transferBatch?: number | null;
  transferPct?: number | null;
  overlapRule?: OverlapRule | null;
  ffLagMin?: number | null;
  lagMin?: number | null;
  lagBasis?: LagBasis;
  qtyRatio?: number | null;
  releaseSetQty?: number | null;
}

export interface RoutingStepInput {
  productId: string;
  opNo: number;
  name: string;
  group: string;
  eligibleMachines: string[];
  setupMin: number;
  repeatSetupMin: number;
  setupFamily?: string | null;
  runMinPerUnit: number;
  yieldPct: number; // 0 < yieldPct <= 1
  predecessors: number[];
  relation: LinkRelation;
  transferBatch?: number | null;
  ffLagMin?: number | null;
  releaseSetQty?: number | null;
  /** Optional detailed per-predecessor links (for SS, FF, OVERLAP, lag_basis, qtyRatio). */
  links?: RoutingLink[];
  notes?: string;
}

export interface StockItem {
  materialCode: string;
  available: number;
  openPoQty?: number | null;
  /** Day offset from baseDate when PO arrives. */
  poDueDay?: number | null;
  /** Time of day (minutes since midnight) when PO is received; defaults to earliest shift start. */
  poDueTimeMin?: number | null;
  unitCost?: number;
}

export interface CommittedLoadRow {
  group: string;
  fromDay?: number;
  toDay?: number;
  hours: number;
  note?: string;
}

export interface OrderLineInput {
  orderLine: string;
  orderId: string;
  customer: string;
  productId: string;
  qty: number;
  /** Due day offset from baseDate (due instant is dueDay * 1440 + 1439). */
  dueDay: number;
  priority: PriorityCode;
  releaseDay?: number;
  /** Optional net selling price per good unit (for R24 throughput priority). */
  unitPrice?: number | null;
  /** Optional R14 order priority (Urgent, High, Normal, Low). */
  orderPriority?: OrderPriorityLevel;
  /** Optional R14 confirmation timestamp (minutes from baseDate 00:00). */
  confirmedAtMin?: number;
  /** Optional R12 item lead-time buffer (minutes added to last op end for late check). */
  leadTimeBufferMin?: number;
  /** Optional remark / note. */
  remark?: string;
}

export interface SchedulerSettings {
  operatorMode: 'Pool' | 'Named';
  setupByFamilyGroups: string[];
  minSplitLotQty: number;
  splitMinGainMin: number;
  splitShowGainMin: number;
  releaseLeadWorkingDays: number;
  campaignWindowDays: number;
  despatchPrepDays: number;
  planningHorizonDays: number;
  snapMinutes: number;
  solverTickMin: number;
  wWaitConstraint: number;
  wWait: number;
  constraintLoadThresholdPct: number;
  nearConstraintLoadPct: number;
  constraintBufferHours: number;
  shippingBufferHours: number;
  assemblyBufferHours: number;
  materialBufferHours: number;
  frozenWindowHours: number;
  atRiskBufferHours: number;
  capitalCostRatePct: number;
  solverEnabled: boolean;
  /** Optional R16 objective weights (defaults follow spec Section 31.2 / R16). */
  wLateHour?: number;
  wShortMaterial?: number;
  wUnderstaffed?: number;
  wMachineChange?: number;
  wSetupHour?: number;
  wIdleHour?: number;
  wConstraintIdleHour?: number;
  wMakespanHour?: number;
  /** Optional decimal rounding overrides per product or UOM (e.g. 3 decimals for kg/m/sqm/ltr). */
  qtyPrecisionByProduct?: Record<string, number>;
  /** R24: Ordering rule when constraint load >= 100% (default 'Due date'). */
  constraintPriorityRule?: ConstraintPriorityRule;
}

export interface ScheduleInput {
  calendar: CalendarConfig;
  settings: SchedulerSettings;
  machines: MachineInput[];
  skills: SkillPoolInput[];
  routing: RoutingStepInput[];
  crew: CrewRequirement[];
  bom: BomLine[];
  stock: StockItem[];
  committedLoad: CommittedLoadRow[];
  orders: OrderLineInput[];
  /** Optional label or external fingerprint (e.g. dataset hash) used only for display; inputHash is always computed canonically from inputs. */
  sourceLabel?: string;
  /** Optional pinned constraint group override (Section 26.2). */
  pinnedConstraintGroup?: string | null;
}

export interface PlanOptions {
  oeeOn?: boolean;
  rule?: SchedulingRule;
  /** Optional background load ratios (0..1) reducing effective OEE (scenario sensitivity only). */
  bgLoadRatioByGroup?: Record<string, number>;
  /** Accepted operation splits: key `${orderLine}|${opNo}` -> nParts. */
  splits?: Record<string, number>;
  /** Accepted splits by available material: orderLine -> [goodA, goodB]. */
  matSplits?: Record<string, [number, number]>;
  /** Overrides for Release set qty: key `${productId}|${opNo}` -> setQty. */
  sets?: Record<string, number>;
  /** Not-before constraints (minutes from baseDate 00:00) per orderLine (rope release gate). */
  notBefore?: Record<string, number>;
  /** Explicit job ordering override (list of job IDs) used by local search optimiser. */
  jobOrderOverride?: string[];
  /** Explicit preferred machine override per `${jobId}|${opNo}` used by local search optimiser. */
  machineOverride?: Record<string, string>;
  /** Optional campaign window pull-forward (D38). */
  applyCampaignWindow?: boolean;
  /** Optional per-job-op upper bound on start time (used in DBR backward pass). */
  backwardTargets?: Record<string, number>;
  /** Optional per-job-op min start time (used for assembly buffer in DBR pass 3). */
  opNotBefore?: Record<string, number>;
  /** Optional R18 current time (minutes from baseDate 00:00); operations cannot start earlier. */
  nowMin?: number;
  /** Optional R9/R10 fixed (frozen, locked, running, completed) operations pinned before scheduling. */
  fixedOps?: FixedOperation[];
  /** Optional R21b: reserve operators with this constraint group's skill for constraint ops before non-constraint ops. */
  protectConstraintCrewGroup?: string | null;
}

export interface FixedOperation {
  jobId: string;
  opNo: number;
  machineId: string;
  start: number;
  end: number;
  setup?: number;
  qty?: number;
  locked?: boolean;
  frozen?: boolean;
  status?: 'Scheduled' | 'Running' | 'Paused' | 'Completed';
}

export type Segment = [number, number];

export interface MachineBooking {
  start: number;
  end: number;
  jobId: string;
  opNo: number;
  productId: string;
  family: string | null;
}

export interface BuiltStep {
  opNo: number;
  name: string;
  group: string;
  eligibleMachines: string[];
  setupMin: number;
  repeatSetupMin: number;
  family: string | null;
  runMinPerUnit: number;
  crew: Record<string, number>;
  yieldPct: number;
  predecessors: number[];
  relation: LinkRelation;
  transferBatch: number | null;
  ffLagMin: number;
  releaseSetQty: number | null;
  links: RoutingLink[];
  notes: string;
  factor: number;
  startQtyUnrounded: number;
  startQty: number;
  mats: Array<{ code: string; qty: number }>;
  matsPerPiece: Array<{ code: string; qtyPerPiece: number }>;
}

export interface BuiltJob {
  id: string;
  orderId: string;
  customer: string;
  productId: string;
  qty: number;
  dueDay: number;
  priority: PriorityCode;
  releaseDay: number;
  unitPrice: number | null;
  orderPriority?: OrderPriorityLevel;
  confirmedAtMin?: number;
  leadTimeBufferMin?: number;
  steps: Record<number, BuiltStep>;
  ops: Record<number, ScheduledOp>;
  notBefore: number;
}

export interface MaterialShortageInfo {
  code: string;
  need: number;
  have: number;
  poTime: number;
  poQty: number;
}

export interface OpPlacementPart {
  machineId: string;
  prefIndex: number;
  start: number;
  end: number;
  setup: number;
  setupEff: number;
  minutes: number;
  segs: Segment[];
  qty: number;
  block: number;
  wait: number;
  prodStart: number;
}

export interface ScheduledOp {
  machine: string | null;
  machineIds: string[];
  start: number | null;
  end: number | null;
  setupEff: number;
  prodStart: number | null;
  minutes: number;
  setup: number;
  wait: number;
  block: number;
  parts: OpPlacementPart[] | null;
  cands: OpPlacementPart[];
  qty: number;
  mat: MaterialShortageInfo[];
  note: string;
  bufferPenetrated?: boolean;
  backwardTarget?: number | null;
}

export interface JobSummary {
  job: string;
  productId: string;
  priority: PriorityCode;
  due: string;
  finish: string;
  lateDays: number;
  fin: number | null;
  dueEnd: number;
  release: number | null;
  despatchDay: number | null;
  firstStart: number | null;
  atRisk: boolean;
}

export interface GroupLoadRow {
  group: string;
  rawMin: number;
  bookedMin: number;
  committedMin: number;
  testRatio: number;
  ratio: number;
  flag: ResourceLoadFlag;
}

export interface WaitingPenaltyResult {
  constraint: string | null;
  waitHours: number;
  penalty: number;
}

export interface SplitSuggestion {
  line: string;
  product: string;
  op: number;
  step: string;
  parts: number;
  machines: string[];
  qty: number;
  partQty: number[];
  wholeMachine: string;
  wholeEnd: number;
  splitEnd: number;
  gainMin: number;
  lineFinishBefore: number | null;
  lineFinishAfter: number | null;
}

export interface VisibleSplitSuggestion extends SplitSuggestion {
  shownInWorkspace: boolean;
  reason: string;
}

export interface MaterialSplitSuggestion {
  line: string;
  product: string;
  op: number;
  step: string;
  material: string;
  have: number;
  need: number;
  poTime: number;
  startUnits: number;
  goodAfterStep: number;
  goodFinal: number;
  restGood: number;
  finishBefore: number | null;
  finishAfter: number | null;
  gainMin: number;
  partBStart: number | null;
}

export interface ValidationIssue {
  rule: string;
  jobId: string;
  opNo?: number;
  machineId?: string;
  message: string;
}

export interface ObjectiveBreakdown {
  total: number;
  lateHours: number;
  shortMaterialOps: number;
  understaffedOps: number;
  machineChanges: number;
  setupHours: number;
  constraintSetupHours: number;
  idleHours: number;
  constraintIdleHours: number;
  makespanHours: number;
  waitHours: number;
  constraintWaitHours: number;
}

export interface BufferStatusRow {
  jobId: string;
  orderId: string;
  constraintOpNo: number | null;
  constraintPenetration: number;
  shippingPenetration: number;
  penetration: number;
  zone: BufferZone;
  bufferPenetrated: boolean;
}

export interface PlanRunRecord {
  engineVersion: string;
  inputHash: string;
  label: string;
  parameters: Record<string, unknown>;
  settings: SchedulerSettings;
  deterministic: true;
  note: string;
}

export interface MachineStateSnapshot {
  id: string;
  group: string;
  oee: number;
  speedFactor: number;
  infoSkill: string | null;
  activeShifts: string[];
  bookings: MachineBooking[];
  segs: Segment[];
}

export interface PlanResult {
  jobs: BuiltJob[];
  machines: Record<string, MachineStateSnapshot>;
  usedSkills: string[];
  poolReservations: Record<string, Array<{ start: number; end: number; count: number }>>;
  summaries: JobSummary[];
  groupLoads: GroupLoadRow[];
  waitingPenalty: WaitingPenaltyResult;
  validationIssues: ValidationIssue[];
  objective: ObjectiveBreakdown;
  planRun: PlanRunRecord;
}

export interface DbrPlanResult extends PlanResult {
  constraintGroup: string | null;
  pinned: boolean;
  drumOrder: string[];
  reverseDrumOrder: string[];
  feedbackIterations: number;
  buffers: BufferStatusRow[];
  ropeGates: Record<string, number>;
  ropeRelease: Record<string, number>;
  throughputPerConstraintHour: Record<string, number | null>;
}

export interface LocalSearchResult extends PlanResult {
  heuristicObjective: number;
  optimisedObjective: number;
  improved: boolean;
  iterations: number;
  acceptedMoves: number;
  bestJobOrder: string[];
  bestMachineOverrides: Record<string, string>;
}

export interface RopePlanResult {
  plan: PlanResult;
  gates: Record<string, number>;
  release: Record<string, number>;
}
