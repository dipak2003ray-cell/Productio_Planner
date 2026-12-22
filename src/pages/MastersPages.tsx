import { useCallback, useEffect, useMemo, useState } from 'react';
import { Plus, Search, GitBranch, Layers, Trash2, CheckCircle2, AlertCircle, Copy, ArrowUp, ArrowDown, Link2 } from 'lucide-react';
import { apiFetch, formatIstDateTime, formatPaiseToInr } from '../lib/api';
import { useAuth } from '../context/AuthContext';
import { DataTable, type ColumnDef } from '../components/DataTable';
import { Drawer } from '../components/Drawer';
import { RoutingGraphPreview } from '../components/RoutingGraphPreview';
import {
  autoLinkStepsInOrder,
  computeRoutingSummary,
  countTouchingLinks,
  duplicateStepAt,
  formatDeleteStepConfirm,
  moveStepInList,
  nextStepCode,
} from '../shared/routingGraph';
import {
  BOM_SUPPLIES,
  CREW_ROLES,
  DOWNTIME_REASONS,
  EMPLOYEE_STATUSES,
  ISSUE_TIMINGS,
  ITEM_TYPES,
  LAG_BASES,
  LINK_TYPES,
  MACHINE_STATUSES,
  PO_STATUSES,
  PRIORITY_CLASSES,
  TRANSFER_MODES,
  UOMS,
} from '../shared/constants';
import {
  validateBom,
  validateRouting,
  type BomLineInput,
  type RoutingLinkInput,
  type RoutingStepInput,
} from '../shared/validators';

// ============================================================
// Shared helpers
// ============================================================
interface Division {
  id: string;
  code: string;
  name: string;
  is_active: boolean;
}
interface Department {
  id: string;
  code: string;
  name: string;
  division_id: string | null;
  division_name?: string | null;
  supervisor_employee_id?: string | null;
  supervisor_name?: string | null;
  machine_count?: number;
  employee_count?: number;
  is_active: boolean;
}
interface Customer {
  id: string;
  code: string;
  name: string;
  city: string | null;
  priority_class: string;
  payment_terms_days: number;
  open_orders?: number;
  is_active: boolean;
}
interface Item {
  id: string;
  code: string;
  name: string;
  item_type: string;
  division_id: string | null;
  division_name?: string | null;
  product_family: string | null;
  uom: string;
  std_cost_paise: number;
  lead_time_buffer_min: number;
  min_batch_qty: number | null;
  has_routing?: boolean;
  has_bom?: boolean;
  is_active: boolean;
}
interface MachineGroup {
  id: string;
  code: string;
  name: string;
  division_id: string | null;
  division_name?: string | null;
  setup_by_family: boolean;
  available_machines?: number;
  is_active: boolean;
}
interface Machine {
  id: string;
  code: string;
  name: string;
  machine_group_id: string;
  group_name?: string;
  department_id: string;
  department_name?: string;
  calendar_id: string;
  calendar_name?: string;
  speed_factor: number;
  oee_pct: number;
  info_skill_id: string | null;
  info_skill_code?: string | null;
  hourly_cost_paise: number;
  status: string;
  location: string | null;
  is_active: boolean;
}
interface ShiftCalendarRef {
  id: string;
  code: string;
  name: string;
}
interface Skill {
  id: string;
  code: string;
  name: string;
  is_active: boolean;
}
interface Employee {
  id: string;
  code: string;
  name: string;
  division_id: string | null;
  division_name?: string | null;
  department_id: string | null;
  department_name?: string | null;
  calendar_id: string;
  calendar_name?: string;
  hourly_cost_paise: number;
  phone: string | null;
  status: string;
  is_supervisor: boolean;
  supervisor_id: string | null;
  is_active: boolean;
  skills: { skill_id: string; code: string; name: string; level: number }[];
}

function StatusTag({ active }: { active: boolean }) {
  return (
    <span className={active ? 'text-[var(--ok)] font-medium' : 'text-[var(--mu)]'}>
      {active ? 'Active' : 'Inactive'}
    </span>
  );
}

function PageToolbar({
  title,
  search,
  onSearch,
  showInactive,
  onToggleInactive,
  canAdd,
  addLabel,
  onAdd,
  extra,
}: {
  title: string;
  search: string;
  onSearch: (v: string) => void;
  showInactive?: boolean;
  onToggleInactive?: (v: boolean) => void;
  canAdd?: boolean;
  addLabel?: string;
  onAdd?: () => void;
  extra?: React.ReactNode;
}) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 mb-3">
      <h1 className="text-[18px] font-bold tracking-tight m-0">{title}</h1>
      <div className="flex flex-wrap items-center gap-2">
        <div className="relative">
          <Search className="w-3.5 h-3.5 text-[var(--mu)] absolute left-2 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            type="search"
            value={search}
            onChange={(e) => onSearch(e.target.value)}
            placeholder="Filter table"
            className="h-8 pl-7 pr-2 text-xs border border-[var(--ln)] rounded bg-[var(--sf)] w-48"
          />
        </div>
        {onToggleInactive !== undefined && (
          <label className="inline-flex items-center gap-1.5 text-xs text-[var(--mu)] px-2 h-8 border border-[var(--ln)] rounded bg-[var(--sf)] cursor-pointer whitespace-nowrap">
            <input
              type="checkbox"
              checked={Boolean(showInactive)}
              onChange={(e) => onToggleInactive(e.target.checked)}
            />
            Show inactive
          </label>
        )}
        {extra}
        {canAdd && onAdd && (
          <button
            type="button"
            onClick={onAdd}
            className="h-8 px-3 inline-flex items-center gap-1.5 rounded bg-[var(--ac)] text-[var(--ac-ink)] text-xs font-semibold whitespace-nowrap shrink-0 cursor-pointer"
          >
            <Plus className="w-3.5 h-3.5" />
            {addLabel || 'Add'}
          </button>
        )}
      </div>
    </div>
  );
}

const inputCls = 'h-8 px-2 text-xs border border-[var(--ln)] rounded bg-[var(--sf)] text-[var(--ink)] w-full';
const btnPrimaryCls = 'px-3 py-1.5 text-xs font-semibold rounded bg-[var(--ac)] text-[var(--ac-ink)] cursor-pointer disabled:opacity-50 whitespace-nowrap';
const btnSecondaryCls = 'px-3 py-1.5 text-xs border border-[var(--ln)] rounded bg-[var(--sf)] hover:bg-[var(--muted-bg)] cursor-pointer whitespace-nowrap';

function inrToPaise(val: string | number): number {
  const n = Number(val);
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.round(n * 100);
}

function paiseToInrInput(paise: number | null | undefined): string {
  return String(Number(paise || 0) / 100);
}

// ============================================================
// Routing Editor Drawer (Section 22, V1–V15)
// ============================================================
interface CrewDraft {
  skill_id: string;
  role: 'Operator' | 'Helper';
  count: number;
  min_skill_level: number;
}
interface StepDraft {
  step_code: string;
  seq: number;
  name: string;
  machine_group_id: string;
  setup_min: number;
  repeat_setup_min: number;
  setup_family: string;
  run_min_per_unit: number;
  yield_pct: number;
  output_item_id: string;
  crew: CrewDraft[];
}
interface LinkDraft {
  predecessor_step: string;
  successor_step: string;
  link_type: 'FS' | 'SS' | 'FF' | 'OVERLAP' | 'SS_FF';
  lag_min: number;
  lag_basis: 'Working' | 'Elapsed';
  transfer_mode: 'After units' | 'After percent' | 'End of each shift' | '';
  transfer_qty: string;
  transfer_pct: string;
  ff_lag_min: string;
  release_set_qty: string;
  qty_ratio: number;
}

export function RoutingEditorDrawer({
  open,
  ownerType,
  ownerId,
  title,
  onClose,
  onSaved,
}: {
  open: boolean;
  ownerType: 'Item' | 'Template' | 'OrderLine';
  ownerId: string;
  title: string;
  onClose: () => void;
  onSaved: () => void;
}) {
  const { canEdit, showToast } = useAuth();
  const editable = canEdit(
    ownerType === 'Template' ? 'masters_templates' : ownerType === 'OrderLine' ? 'custom_routing_bom' : 'masters_commercial',
  );

  const [steps, setSteps] = useState<StepDraft[]>([]);
  const [links, setLinks] = useState<LinkDraft[]>([]);
  const [groups, setGroups] = useState<MachineGroup[]>([]);
  const [skills, setSkills] = useState<Skill[]>([]);
  const [sfgItems, setSfgItems] = useState<Item[]>([]);
  const [templates, setTemplates] = useState<{ id: string; code: string; name: string }[]>([]);
  const [selectedStepIdx, setSelectedStepIdx] = useState<number | null>(null);
  const [dirty, setDirty] = useState(false);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [checkErrors, setCheckErrors] = useState<{ code: string; message: string }[] | null>(null);
  const [serverError, setServerError] = useState('');
  const [confirmAutoLink, setConfirmAutoLink] = useState(false);
  const [pendingDeleteIdx, setPendingDeleteIdx] = useState<number | null>(null);
  const [pendingTemplateId, setPendingTemplateId] = useState<string>('');
  const [showSaveTplDialog, setShowSaveTplDialog] = useState(false);
  const [tplForm, setTplForm] = useState({ code: '', name: '' });
  const [tplSaving, setTplSaving] = useState(false);
  const [confirmDiscard, setConfirmDiscard] = useState(false);

  const canSaveTemplate = canEdit('masters_templates');
  const markDirty = () => setDirty(true);

  useEffect(() => {
    if (!open || !ownerId) return;
    setLoading(true);
    setCheckErrors(null);
    setServerError('');
    setDirty(false);
    setSelectedStepIdx(null);
    setConfirmAutoLink(false);
    setPendingDeleteIdx(null);
    setPendingTemplateId('');
    setShowSaveTplDialog(false);
    setConfirmDiscard(false);
    Promise.all([
      apiFetch<{ steps: (StepDraft & { crew: CrewDraft[] })[]; links: LinkDraft[] }>(`/api/masters/routings/${ownerType}/${ownerId}`),
      apiFetch<{ items: MachineGroup[] }>('/api/masters/machine-groups'),
      apiFetch<{ items: Skill[] }>('/api/masters/skills'),
      apiFetch<{ items: Item[] }>('/api/masters/items'),
      apiFetch<{ items: { id: string; code: string; name: string }[] }>('/api/masters/routing-templates').catch(() => ({ items: [] })),
    ])
      .then(([r, g, sk, it, tpl]) => {
        setSteps(
          (r.steps || []).map((s) => ({
            step_code: s.step_code,
            seq: Number(s.seq || 10),
            name: s.name || '',
            machine_group_id: s.machine_group_id || '',
            setup_min: Number(s.setup_min || 0),
            repeat_setup_min: Number(s.repeat_setup_min ?? s.setup_min ?? 0),
            setup_family: s.setup_family || '',
            run_min_per_unit: Number(s.run_min_per_unit || 1),
            yield_pct: Number(s.yield_pct || 100),
            output_item_id: s.output_item_id || '',
            crew: (s.crew || []).map((c) => ({
              skill_id: c.skill_id,
              role: c.role === 'Helper' ? 'Helper' : 'Operator',
              count: Number(c.count || 1),
              min_skill_level: Number(c.min_skill_level || 1),
            })),
          })),
        );
        setLinks(
          (r.links || []).map((l) => ({
            predecessor_step: l.predecessor_step,
            successor_step: l.successor_step,
            link_type: l.link_type || 'FS',
            lag_min: Number(l.lag_min || 0),
            lag_basis: l.lag_basis || 'Working',
            transfer_mode: l.transfer_mode || '',
            transfer_qty: l.transfer_qty ? String(l.transfer_qty) : '',
            transfer_pct: l.transfer_pct ? String(l.transfer_pct) : '',
            ff_lag_min: l.ff_lag_min !== null && l.ff_lag_min !== undefined ? String(l.ff_lag_min) : '',
            release_set_qty: l.release_set_qty ? String(l.release_set_qty) : '',
            qty_ratio: Number(l.qty_ratio || 1),
          })),
        );
        setGroups(g.items);
        setSkills(sk.items);
        setSfgItems(it.items.filter((x) => x.item_type === 'SFG' || x.item_type === 'FG'));
        setTemplates(tpl.items || []);
      })
      .catch((err) => setServerError(err instanceof Error ? err.message : 'Failed to load routing.'))
      .finally(() => setLoading(false));
  }, [open, ownerType, ownerId]);

  const routingSummary = useMemo(() => computeRoutingSummary(steps, links), [steps, links]);
  const graphSteps = useMemo(() => {
    const gMap = new Map(groups.map((g) => [g.id, g.name]));
    return steps.map((s) => ({
      step_code: s.step_code,
      seq: s.seq,
      name: s.name,
      machine_group_id: s.machine_group_id,
      machine_group_name: gMap.get(s.machine_group_id) || '',
      run_min_per_unit: s.run_min_per_unit,
      setup_min: s.setup_min,
    }));
  }, [steps, groups]);

  const toInputs = (): { stepInputs: RoutingStepInput[]; linkInputs: RoutingLinkInput[] } => {
    const gMap = new Map(groups.map((g) => [g.id, g]));
    const skMap = new Map(skills.map((s) => [s.id, s.name]));
    return {
      stepInputs: steps.map((s) => {
        const g = gMap.get(s.machine_group_id);
        return {
          step_code: s.step_code.trim().toUpperCase(),
          seq: Number(s.seq),
          name: s.name.trim(),
          machine_group_id: s.machine_group_id || null,
          machine_group_name: g?.name,
          machine_group_available_count: g ? Number(g.available_machines ?? 0) : 0,
          setup_min: Number(s.setup_min),
          repeat_setup_min: Number(s.repeat_setup_min),
          setup_family: s.setup_family || null,
          run_min_per_unit: Number(s.run_min_per_unit),
          yield_pct: Number(s.yield_pct),
          output_item_id: s.output_item_id || null,
          crew: s.crew.map((c) => ({
            skill_id: c.skill_id,
            skill_name: skMap.get(c.skill_id) || c.skill_id,
            role: c.role,
            count: Number(c.count),
            min_skill_level: Number(c.min_skill_level),
          })),
        };
      }),
      linkInputs: links.map((l) => ({
        predecessor_step: l.predecessor_step.trim().toUpperCase(),
        successor_step: l.successor_step.trim().toUpperCase(),
        link_type: l.link_type,
        lag_min: Number(l.lag_min || 0),
        lag_basis: l.lag_basis,
        transfer_mode: l.transfer_mode || null,
        transfer_qty: l.transfer_qty ? Number(l.transfer_qty) : null,
        transfer_pct: l.transfer_pct ? Number(l.transfer_pct) : null,
        ff_lag_min: l.ff_lag_min !== '' ? Number(l.ff_lag_min) : null,
        release_set_qty: l.release_set_qty ? Number(l.release_set_qty) : null,
        qty_ratio: Number(l.qty_ratio || 1),
      })),
    };
  };

  const handleCheck = () => {
    const { stepInputs, linkInputs } = toInputs();
    const errs = validateRouting(stepInputs, linkInputs);
    setCheckErrors(errs);
  };

  const handleSave = async () => {
    setServerError('');
    const { stepInputs, linkInputs } = toInputs();
    const errs = validateRouting(stepInputs, linkInputs);
    setCheckErrors(errs);
    if (errs.length > 0) return;
    setSaving(true);
    try {
      await apiFetch(`/api/masters/routings/${ownerType}/${ownerId}`, {
        method: 'PUT',
        body: JSON.stringify({ steps: stepInputs, links: linkInputs }),
      });
      showToast('Routing saved.');
      onSaved();
      onClose();
    } catch (err) {
      setServerError(err instanceof Error ? err.message : 'Unable to save routing.');
    } finally {
      setSaving(false);
    }
  };

  const addStep = () => {
    const code = nextStepCode(steps);
    const nextSeq = (steps.length + 1) * 10;
    setSteps((prev) => [
      ...prev,
      {
        step_code: code,
        seq: nextSeq,
        name: '',
        machine_group_id: groups[0]?.id || '',
        setup_min: 0,
        repeat_setup_min: 0,
        setup_family: '',
        run_min_per_unit: 1,
        yield_pct: 100,
        output_item_id: '',
        crew: skills[0] ? [{ skill_id: skills[0].id, role: 'Operator', count: 1, min_skill_level: 1 }] : [],
      },
    ]);
    setSelectedStepIdx(steps.length);
    markDirty();
  };

  const handleDuplicateStep = (idx: number) => {
    const res = duplicateStepAt(steps, idx);
    if (res.newIndex >= 0) {
      setSteps(res.steps);
      setSelectedStepIdx(res.newIndex);
      markDirty();
    }
  };

  const handleMoveStep = (idx: number, dir: -1 | 1) => {
    const res = moveStepInList(steps, idx, dir);
    setSteps(res.steps);
    setSelectedStepIdx(res.newIndex);
    markDirty();
  };

  const executeDeleteStep = (idx: number) => {
    const target = steps[idx];
    if (!target) return;
    const norm = target.step_code.trim().toUpperCase();
    setSteps((prev) => prev.filter((_, i) => i !== idx));
    setLinks((prev) =>
      prev.filter(
        (l) => l.predecessor_step.trim().toUpperCase() !== norm && l.successor_step.trim().toUpperCase() !== norm,
      ),
    );
    setPendingDeleteIdx(null);
    setSelectedStepIdx(null);
    markDirty();
  };

  const requestDeleteStep = (idx: number) => {
    const target = steps[idx];
    if (!target) return;
    const touching = countTouchingLinks(links, target.step_code);
    if (touching > 0) {
      setPendingDeleteIdx(idx);
    } else {
      executeDeleteStep(idx);
    }
  };

  const handleAutoLinkConfirm = () => {
    const nextLinks = autoLinkStepsInOrder(steps).map((l) => ({
      predecessor_step: l.predecessor_step,
      successor_step: l.successor_step,
      link_type: l.link_type,
      lag_min: Number(l.lag_min || 0),
      lag_basis: (l.lag_basis === 'Elapsed' ? 'Elapsed' : 'Working') as 'Working' | 'Elapsed',
      transfer_mode: '' as const,
      transfer_qty: '',
      transfer_pct: '',
      ff_lag_min: '',
      release_set_qty: '',
      qty_ratio: 1,
    }));
    setLinks(nextLinks);
    setConfirmAutoLink(false);
    markDirty();
    showToast('Steps linked in order.');
  };

  const handleApplyTemplate = async (templateId: string) => {
    if (!templateId) return;
    try {
      const r = await apiFetch<{ steps: (StepDraft & { crew: CrewDraft[] })[]; links: LinkDraft[] }>(
        `/api/masters/routings/Template/${templateId}`,
      );
      setSteps(
        (r.steps || []).map((s) => ({
          step_code: s.step_code,
          seq: Number(s.seq || 10),
          name: s.name || '',
          machine_group_id: s.machine_group_id || '',
          setup_min: Number(s.setup_min || 0),
          repeat_setup_min: Number(s.repeat_setup_min ?? s.setup_min ?? 0),
          setup_family: s.setup_family || '',
          run_min_per_unit: Number(s.run_min_per_unit || 1),
          yield_pct: Number(s.yield_pct || 100),
          output_item_id: s.output_item_id || '',
          crew: (s.crew || []).map((c) => ({
            skill_id: c.skill_id,
            role: c.role === 'Helper' ? 'Helper' : 'Operator',
            count: Number(c.count || 1),
            min_skill_level: Number(c.min_skill_level || 1),
          })),
        })),
      );
      setLinks(
        (r.links || []).map((l) => ({
          predecessor_step: l.predecessor_step,
          successor_step: l.successor_step,
          link_type: l.link_type || 'FS',
          lag_min: Number(l.lag_min || 0),
          lag_basis: l.lag_basis || 'Working',
          transfer_mode: l.transfer_mode || '',
          transfer_qty: l.transfer_qty ? String(l.transfer_qty) : '',
          transfer_pct: l.transfer_pct ? String(l.transfer_pct) : '',
          ff_lag_min: l.ff_lag_min !== null && l.ff_lag_min !== undefined ? String(l.ff_lag_min) : '',
          release_set_qty: l.release_set_qty ? String(l.release_set_qty) : '',
          qty_ratio: Number(l.qty_ratio || 1),
        })),
      );
      setPendingTemplateId('');
      setSelectedStepIdx(null);
      markDirty();
      showToast('Template applied.');
    } catch (err) {
      setServerError(err instanceof Error ? err.message : 'Unable to load template.');
      setPendingTemplateId('');
    }
  };

  const handleSaveAsTemplate = async () => {
    setServerError('');
    const { stepInputs, linkInputs } = toInputs();
    const errs = validateRouting(stepInputs, linkInputs);
    setCheckErrors(errs);
    if (errs.length > 0) return;
    if (!tplForm.code.trim() || !tplForm.name.trim()) {
      setServerError('Template code and name are required.');
      return;
    }
    setTplSaving(true);
    try {
      const res = await apiFetch<{ item: { id: string; code: string; name: string } }>(
        '/api/masters/routing-templates/from-routing',
        {
          method: 'POST',
          body: JSON.stringify({
            code: tplForm.code.trim(),
            name: tplForm.name.trim(),
            steps: stepInputs,
            links: linkInputs,
          }),
        },
      );
      setTemplates((prev) => [...prev, res.item]);
      setShowSaveTplDialog(false);
      setTplForm({ code: '', name: '' });
      showToast(`Template ${res.item.code} saved.`);
    } catch (err) {
      setServerError(err instanceof Error ? err.message : 'Unable to save template.');
    } finally {
      setTplSaving(false);
    }
  };

  const addLink = () => {
    const a = steps[0]?.step_code || '';
    const b = steps[1]?.step_code || '';
    setLinks((prev) => [
      ...prev,
      {
        predecessor_step: a,
        successor_step: b,
        link_type: 'FS',
        lag_min: 0,
        lag_basis: 'Working',
        transfer_mode: '',
        transfer_qty: '',
        transfer_pct: '',
        ff_lag_min: '',
        release_set_qty: '',
        qty_ratio: 1,
      },
    ]);
    markDirty();
  };

  const requestClose = () => {
    if (dirty && editable) {
      setConfirmDiscard(true);
    } else {
      onClose();
    }
  };

  const pendingDeleteStep = pendingDeleteIdx !== null ? steps[pendingDeleteIdx] : null;
  const pendingDeleteCount = pendingDeleteStep ? countTouchingLinks(links, pendingDeleteStep.step_code) : 0;

  return (
    <Drawer
      open={open}
      title={`Routing — ${title}`}
      widthClass="max-w-[1100px]"
      onClose={requestClose}
      footer={
        <>
          <button type="button" onClick={handleCheck} className={btnSecondaryCls}>
            Check routing
          </button>
          {editable && canSaveTemplate && ownerType !== 'Template' && (
            <button
              type="button"
              onClick={() => setShowSaveTplDialog(true)}
              className={btnSecondaryCls}
            >
              Save as template
            </button>
          )}
          <button type="button" onClick={requestClose} className={btnSecondaryCls}>
            Cancel
          </button>
          {editable && (
            <button type="button" disabled={saving} onClick={handleSave} className={btnPrimaryCls}>
              {saving ? 'Saving...' : 'Save routing'}
            </button>
          )}
        </>
      }
    >
      {loading ? (
        <div className="text-xs text-[var(--mu)] py-8 text-center">Loading routing...</div>
      ) : (
        <div className="flex flex-col gap-4 text-xs">
          {serverError && (
            <div className="p-2.5 rounded border border-[var(--bad)] bg-[var(--bad-bg)] text-[var(--bad)]">{serverError}</div>
          )}
          {checkErrors !== null && (
            <div
              className={`p-2.5 rounded border ${
                checkErrors.length === 0
                  ? 'border-[var(--ok)] bg-[var(--ok-bg)] text-[var(--ok)]'
                  : 'border-[var(--bad)] bg-[var(--bad-bg)] text-[var(--bad)]'
              }`}
            >
              {checkErrors.length === 0 ? (
                <span className="inline-flex items-center gap-1.5 font-medium">
                  <CheckCircle2 className="w-4 h-4" /> Routing is valid.
                </span>
              ) : (
                <ul className="m-0 pl-4 space-y-1">
                  {checkErrors.map((e, i) => (
                    <li key={i}>
                      <span className="font-num font-semibold">{e.code}:</span> {e.message}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}

          {/* Inline dialogs for Section 22.4 actions */}
          {confirmDiscard && (
            <div className="p-3 rounded border border-[var(--warn)] bg-[var(--warn-bg)] flex items-center justify-between gap-2">
              <span className="font-medium">Discard your changes?</span>
              <div className="flex gap-2">
                <button type="button" onClick={() => setConfirmDiscard(false)} className={btnSecondaryCls}>Keep editing</button>
                <button type="button" onClick={() => { setConfirmDiscard(false); setDirty(false); onClose(); }} className={btnPrimaryCls}>Discard</button>
              </div>
            </div>
          )}

          {confirmAutoLink && (
            <div className="p-3 rounded border border-[var(--warn)] bg-[var(--warn-bg)] flex items-center justify-between gap-2">
              <span className="font-medium">Replace all links with a simple chain in the order shown?</span>
              <div className="flex gap-2">
                <button type="button" onClick={() => setConfirmAutoLink(false)} className={btnSecondaryCls}>Cancel</button>
                <button type="button" onClick={handleAutoLinkConfirm} className={btnPrimaryCls}>Replace links</button>
              </div>
            </div>
          )}

          {pendingDeleteStep && (
            <div className="p-3 rounded border border-[var(--bad)] bg-[var(--bad-bg)] flex items-center justify-between gap-2">
              <span className="font-medium text-[var(--bad)]">
                {formatDeleteStepConfirm(pendingDeleteStep.step_code, pendingDeleteCount)}
              </span>
              <div className="flex gap-2">
                <button type="button" onClick={() => setPendingDeleteIdx(null)} className={btnSecondaryCls}>Cancel</button>
                <button type="button" onClick={() => executeDeleteStep(pendingDeleteIdx!)} className="px-3 py-1.5 rounded bg-[var(--bad)] text-white font-semibold cursor-pointer">Delete</button>
              </div>
            </div>
          )}

          {pendingTemplateId && (
            <div className="p-3 rounded border border-[var(--warn)] bg-[var(--warn-bg)] flex items-center justify-between gap-2">
              <span className="font-medium">Replace the current steps?</span>
              <div className="flex gap-2">
                <button type="button" onClick={() => setPendingTemplateId('')} className={btnSecondaryCls}>Cancel</button>
                <button type="button" onClick={() => handleApplyTemplate(pendingTemplateId)} className={btnPrimaryCls}>Replace</button>
              </div>
            </div>
          )}

          {showSaveTplDialog && (
            <div className="p-3 rounded border border-[var(--ln)] bg-[var(--sf-2)] flex flex-wrap items-end gap-2">
              <label className="flex flex-col gap-1">
                <span>Template code</span>
                <input
                  value={tplForm.code}
                  onChange={(e) => setTplForm((p) => ({ ...p, code: e.target.value.toUpperCase() }))}
                  placeholder="TPL-01"
                  className={`${inputCls} w-32 font-num`}
                />
              </label>
              <label className="flex flex-col gap-1 flex-1 min-w-44">
                <span>Template name</span>
                <input
                  value={tplForm.name}
                  onChange={(e) => setTplForm((p) => ({ ...p, name: e.target.value }))}
                  placeholder="Laser > Bend > Weld"
                  className={inputCls}
                />
              </label>
              <button type="button" onClick={() => setShowSaveTplDialog(false)} className={btnSecondaryCls}>Cancel</button>
              <button type="button" disabled={tplSaving} onClick={handleSaveAsTemplate} className={btnPrimaryCls}>
                {tplSaving ? 'Saving...' : 'Save template'}
              </button>
            </div>
          )}

          <div className="grid grid-cols-1 lg:grid-cols-[minmax(0,7fr)_minmax(240px,3fr)] gap-4 items-start">
            <div className="flex flex-col gap-4 min-w-0">
              {/* Steps */}
              <section>
                <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
                  <h3 className="text-sm font-semibold m-0">Steps ({steps.length})</h3>
                  {editable && (
                    <div className="flex flex-wrap items-center gap-1.5">
                      {ownerType !== 'Template' && (
                        <select
                          aria-label="Use template"
                          value=""
                          onChange={(e) => {
                            if (e.target.value) setPendingTemplateId(e.target.value);
                          }}
                          className="h-7 px-2 border border-[var(--ln)] rounded bg-[var(--sf)] text-xs"
                        >
                          <option value="">Use template…</option>
                          {templates.map((t) => (
                            <option key={t.id} value={t.id}>{t.code} — {t.name}</option>
                          ))}
                        </select>
                      )}
                      {steps.length >= 2 && (
                        <button
                          type="button"
                          onClick={() => setConfirmAutoLink(true)}
                          className={`${btnSecondaryCls} inline-flex items-center gap-1`}
                        >
                          <Link2 className="w-3 h-3" /> Auto-link in order
                        </button>
                      )}
                      <button type="button" onClick={addStep} className={btnSecondaryCls}>
                        + Add step
                      </button>
                    </div>
                  )}
                </div>
                {steps.length === 0 ? (
                  <div className="p-4 border border-[var(--ln)] rounded text-[var(--mu)] text-center">
                    No routing steps yet. Add the first step to begin.
                  </div>
                ) : (
                  <div className="flex flex-col gap-3">
                    {steps.map((s, idx) => (
                      <div
                        key={idx}
                        onClick={() => setSelectedStepIdx(idx)}
                        className={`border rounded p-3 bg-[var(--sf-2)] flex flex-col gap-2 ${
                          selectedStepIdx === idx ? 'border-[var(--info)] ring-1 ring-[var(--info)]' : 'border-[var(--ln)]'
                        }`}
                      >
                    <div className="grid grid-cols-2 sm:grid-cols-6 gap-2">
                      <label className="flex flex-col gap-1">
                        <span>Step code</span>
                        <input
                          disabled={!editable}
                          value={s.step_code}
                          onChange={(e) => {
                            const val = e.target.value.toUpperCase();
                            setSteps((prev) => prev.map((x, i) => (i === idx ? { ...x, step_code: val } : x)));
                          }}
                          className={`${inputCls} font-num`}
                        />
                      </label>
                      <label className="flex flex-col gap-1">
                        <span>Seq</span>
                        <input
                          type="number"
                          disabled={!editable}
                          value={s.seq}
                          onChange={(e) => setSteps((prev) => prev.map((x, i) => (i === idx ? { ...x, seq: Number(e.target.value) } : x)))}
                          className={`${inputCls} num`}
                        />
                      </label>
                      <label className="flex flex-col gap-1 sm:col-span-2">
                        <span>Name</span>
                        <input
                          disabled={!editable}
                          value={s.name}
                          onChange={(e) => setSteps((prev) => prev.map((x, i) => (i === idx ? { ...x, name: e.target.value } : x)))}
                          className={inputCls}
                        />
                      </label>
                      <label className="flex flex-col gap-1 sm:col-span-2">
                        <span>Machine group</span>
                        <select
                          disabled={!editable}
                          value={s.machine_group_id}
                          onChange={(e) => setSteps((prev) => prev.map((x, i) => (i === idx ? { ...x, machine_group_id: e.target.value } : x)))}
                          className={inputCls}
                        >
                          <option value="">Select group</option>
                          {groups.map((g) => (
                            <option key={g.id} value={g.id}>
                              {g.code} — {g.name} ({g.available_machines ?? 0} avail)
                            </option>
                          ))}
                        </select>
                      </label>
                    </div>
                    <div className="grid grid-cols-2 sm:grid-cols-6 gap-2 items-end">
                      <label className="flex flex-col gap-1">
                        <span>Setup (min)</span>
                        <input
                          type="number"
                          min={0}
                          disabled={!editable}
                          value={s.setup_min}
                          onChange={(e) => setSteps((prev) => prev.map((x, i) => (i === idx ? { ...x, setup_min: Number(e.target.value) } : x)))}
                          className={`${inputCls} num`}
                        />
                      </label>
                      <label className="flex flex-col gap-1">
                        <span>Repeat setup</span>
                        <input
                          type="number"
                          min={0}
                          disabled={!editable}
                          value={s.repeat_setup_min}
                          onChange={(e) => setSteps((prev) => prev.map((x, i) => (i === idx ? { ...x, repeat_setup_min: Number(e.target.value) } : x)))}
                          className={`${inputCls} num`}
                        />
                      </label>
                      <label className="flex flex-col gap-1">
                        <span>Setup family</span>
                        <input
                          disabled={!editable}
                          value={s.setup_family}
                          onChange={(e) => setSteps((prev) => prev.map((x, i) => (i === idx ? { ...x, setup_family: e.target.value } : x)))}
                          className={inputCls}
                        />
                      </label>
                      <label className="flex flex-col gap-1">
                        <span>Run min/unit</span>
                        <input
                          type="number"
                          step="0.001"
                          min={0.001}
                          disabled={!editable}
                          value={s.run_min_per_unit}
                          onChange={(e) => setSteps((prev) => prev.map((x, i) => (i === idx ? { ...x, run_min_per_unit: Number(e.target.value) } : x)))}
                          className={`${inputCls} num`}
                        />
                      </label>
                      <label className="flex flex-col gap-1">
                        <span>Yield %</span>
                        <input
                          type="number"
                          step="0.1"
                          min={0.1}
                          max={100}
                          disabled={!editable}
                          value={s.yield_pct}
                          onChange={(e) => setSteps((prev) => prev.map((x, i) => (i === idx ? { ...x, yield_pct: Number(e.target.value) } : x)))}
                          className={`${inputCls} num`}
                        />
                      </label>
                      <label className="flex flex-col gap-1">
                        <span>Output SFG</span>
                        <select
                          disabled={!editable}
                          value={s.output_item_id}
                          onChange={(e) => setSteps((prev) => prev.map((x, i) => (i === idx ? { ...x, output_item_id: e.target.value } : x)))}
                          className={inputCls}
                        >
                          <option value="">None</option>
                          {sfgItems.map((it) => (
                            <option key={it.id} value={it.id}>{it.code} — {it.name}</option>
                          ))}
                        </select>
                      </label>
                    </div>

                    {/* Crew rows */}
                    <div className="pt-2 border-t border-[var(--ln)]">
                      <div className="flex items-center justify-between mb-1.5">
                        <span className="font-semibold text-[var(--mu)]">Crew</span>
                        <div className="flex flex-wrap items-center gap-2">
                          {editable && (
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                markDirty();
                                setSteps((prev) =>
                                  prev.map((x, i) =>
                                    i === idx
                                      ? { ...x, crew: [...x.crew, { skill_id: skills[0]?.id || '', role: 'Operator', count: 1, min_skill_level: 1 }] }
                                      : x,
                                  ),
                                );
                              }}
                              className="text-[var(--info)] hover:underline cursor-pointer"
                            >
                              + Add crew row
                            </button>
                          )}
                          {editable && (
                            <>
                              <button
                                type="button"
                                disabled={idx === 0}
                                onClick={(e) => { e.stopPropagation(); handleMoveStep(idx, -1); }}
                                title="Move up"
                                className="inline-flex items-center gap-0.5 text-[var(--mu)] hover:text-[var(--ink)] disabled:opacity-30 cursor-pointer"
                              >
                                <ArrowUp className="w-3 h-3" /> Move up
                              </button>
                              <button
                                type="button"
                                disabled={idx === steps.length - 1}
                                onClick={(e) => { e.stopPropagation(); handleMoveStep(idx, 1); }}
                                title="Move down"
                                className="inline-flex items-center gap-0.5 text-[var(--mu)] hover:text-[var(--ink)] disabled:opacity-30 cursor-pointer"
                              >
                                <ArrowDown className="w-3 h-3" /> Move down
                              </button>
                              <button
                                type="button"
                                onClick={(e) => { e.stopPropagation(); handleDuplicateStep(idx); }}
                                title="Duplicate step"
                                className="inline-flex items-center gap-0.5 text-[var(--info)] hover:underline cursor-pointer"
                              >
                                <Copy className="w-3 h-3" /> Duplicate step
                              </button>
                              <button
                                type="button"
                                onClick={(e) => { e.stopPropagation(); requestDeleteStep(idx); }}
                                className="text-[var(--bad)] inline-flex items-center gap-1 cursor-pointer"
                              >
                                <Trash2 className="w-3 h-3" /> Delete step
                              </button>
                            </>
                          )}
                        </div>
                      </div>
                      {s.crew.map((c, ci) => (
                        <div key={ci} className="grid grid-cols-2 sm:grid-cols-5 gap-2 mb-1.5 items-center">
                          <select
                            disabled={!editable}
                            value={c.skill_id}
                            onChange={(e) =>
                              setSteps((prev) =>
                                prev.map((x, i) =>
                                  i === idx ? { ...x, crew: x.crew.map((cr, j) => (j === ci ? { ...cr, skill_id: e.target.value } : cr)) } : x,
                                ),
                              )
                            }
                            className={inputCls}
                          >
                            <option value="">Select skill</option>
                            {skills.map((sk) => (
                              <option key={sk.id} value={sk.id}>{sk.code} — {sk.name}</option>
                            ))}
                          </select>
                          <select
                            disabled={!editable}
                            value={c.role}
                            onChange={(e) =>
                              setSteps((prev) =>
                                prev.map((x, i) =>
                                  i === idx ? { ...x, crew: x.crew.map((cr, j) => (j === ci ? { ...cr, role: e.target.value as 'Operator' | 'Helper' } : cr)) } : x,
                                ),
                              )
                            }
                            className={inputCls}
                          >
                            {CREW_ROLES.map((r) => (
                              <option key={r} value={r}>{r}</option>
                            ))}
                          </select>
                          <input
                            type="number"
                            min={1}
                            disabled={!editable}
                            value={c.count}
                            onChange={(e) =>
                              setSteps((prev) =>
                                prev.map((x, i) =>
                                  i === idx ? { ...x, crew: x.crew.map((cr, j) => (j === ci ? { ...cr, count: Number(e.target.value) } : cr)) } : x,
                                ),
                              )
                            }
                            className={`${inputCls} num`}
                            title="Count"
                          />
                          <select
                            disabled={!editable}
                            value={c.min_skill_level}
                            onChange={(e) =>
                              setSteps((prev) =>
                                prev.map((x, i) =>
                                  i === idx ? { ...x, crew: x.crew.map((cr, j) => (j === ci ? { ...cr, min_skill_level: Number(e.target.value) } : cr)) } : x,
                                ),
                              )
                            }
                            className={inputCls}
                            title="Min skill level"
                          >
                            <option value={1}>Level 1</option>
                            <option value={2}>Level 2</option>
                            <option value={3}>Level 3</option>
                          </select>
                          {editable && (
                            <button
                              type="button"
                              onClick={() =>
                                setSteps((prev) =>
                                  prev.map((x, i) => (i === idx ? { ...x, crew: x.crew.filter((_, j) => j !== ci) } : x)),
                                )
                              }
                              className="text-[var(--bad)] text-left cursor-pointer"
                            >
                              Remove
                            </button>
                          )}
                        </div>
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>

          {/* Links */}
          <section>
            <div className="flex items-center justify-between mb-2">
              <h3 className="text-sm font-semibold m-0">Links ({links.length})</h3>
              {editable && steps.length >= 2 && (
                <button type="button" onClick={addLink} className={btnSecondaryCls}>
                  + Add link
                </button>
              )}
            </div>
            {links.length === 0 ? (
              <div className="p-3 border border-[var(--ln)] rounded text-[var(--mu)] text-center">
                No links defined. Multi-step routings require links connecting all steps.
              </div>
            ) : (
              <div className="overflow-x-auto border border-[var(--ln)] rounded">
                <table className="pp-table">
                  <thead>
                    <tr>
                      <th>From</th>
                      <th>To</th>
                      <th>Type</th>
                      <th>Lag</th>
                      <th>Basis</th>
                      <th>Transfer mode</th>
                      <th>Qty / %</th>
                      <th>FF lag</th>
                      <th>Set qty</th>
                      <th></th>
                    </tr>
                  </thead>
                  <tbody>
                    {links.map((l, idx) => (
                      <tr key={idx}>
                        <td>
                          <select
                            disabled={!editable}
                            value={l.predecessor_step}
                            onChange={(e) => setLinks((prev) => prev.map((x, i) => (i === idx ? { ...x, predecessor_step: e.target.value } : x)))}
                            className="border border-[var(--ln)] rounded px-1 py-0.5 text-xs bg-[var(--sf)]"
                          >
                            {steps.map((s) => <option key={s.step_code} value={s.step_code}>{s.step_code}</option>)}
                          </select>
                        </td>
                        <td>
                          <select
                            disabled={!editable}
                            value={l.successor_step}
                            onChange={(e) => setLinks((prev) => prev.map((x, i) => (i === idx ? { ...x, successor_step: e.target.value } : x)))}
                            className="border border-[var(--ln)] rounded px-1 py-0.5 text-xs bg-[var(--sf)]"
                          >
                            {steps.map((s) => <option key={s.step_code} value={s.step_code}>{s.step_code}</option>)}
                          </select>
                        </td>
                        <td>
                          <select
                            disabled={!editable}
                            value={l.link_type}
                            onChange={(e) => setLinks((prev) => prev.map((x, i) => (i === idx ? { ...x, link_type: e.target.value as LinkDraft['link_type'] } : x)))}
                            className="border border-[var(--ln)] rounded px-1 py-0.5 text-xs bg-[var(--sf)]"
                          >
                            {LINK_TYPES.map((t) => <option key={t} value={t}>{t}</option>)}
                          </select>
                        </td>
                        <td>
                          <input
                            type="number"
                            disabled={!editable}
                            value={l.lag_min}
                            onChange={(e) => setLinks((prev) => prev.map((x, i) => (i === idx ? { ...x, lag_min: Number(e.target.value) } : x)))}
                            className="w-16 border border-[var(--ln)] rounded px-1 py-0.5 text-xs bg-[var(--sf)] num"
                          />
                        </td>
                        <td>
                          <select
                            disabled={!editable}
                            value={l.lag_basis}
                            onChange={(e) => setLinks((prev) => prev.map((x, i) => (i === idx ? { ...x, lag_basis: e.target.value as 'Working' | 'Elapsed' } : x)))}
                            className="border border-[var(--ln)] rounded px-1 py-0.5 text-xs bg-[var(--sf)]"
                          >
                            {LAG_BASES.map((b) => <option key={b} value={b}>{b}</option>)}
                          </select>
                        </td>
                        <td>
                          <select
                            disabled={!editable}
                            value={l.transfer_mode}
                            onChange={(e) => setLinks((prev) => prev.map((x, i) => (i === idx ? { ...x, transfer_mode: e.target.value as LinkDraft['transfer_mode'] } : x)))}
                            className="border border-[var(--ln)] rounded px-1 py-0.5 text-xs bg-[var(--sf)]"
                          >
                            <option value="">—</option>
                            {TRANSFER_MODES.map((m) => <option key={m} value={m}>{m}</option>)}
                          </select>
                        </td>
                        <td>
                          {l.transfer_mode === 'After percent' ? (
                            <input
                              type="number"
                              disabled={!editable}
                              placeholder="%"
                              value={l.transfer_pct}
                              onChange={(e) => setLinks((prev) => prev.map((x, i) => (i === idx ? { ...x, transfer_pct: e.target.value } : x)))}
                              className="w-16 border border-[var(--ln)] rounded px-1 py-0.5 text-xs bg-[var(--sf)] num"
                            />
                          ) : (
                            <input
                              type="number"
                              disabled={!editable}
                              placeholder="Qty"
                              value={l.transfer_qty}
                              onChange={(e) => setLinks((prev) => prev.map((x, i) => (i === idx ? { ...x, transfer_qty: e.target.value } : x)))}
                              className="w-16 border border-[var(--ln)] rounded px-1 py-0.5 text-xs bg-[var(--sf)] num"
                            />
                          )}
                        </td>
                        <td>
                          <input
                            type="number"
                            disabled={!editable}
                            value={l.ff_lag_min}
                            onChange={(e) => setLinks((prev) => prev.map((x, i) => (i === idx ? { ...x, ff_lag_min: e.target.value } : x)))}
                            className="w-16 border border-[var(--ln)] rounded px-1 py-0.5 text-xs bg-[var(--sf)] num"
                          />
                        </td>
                        <td>
                          <input
                            type="number"
                            disabled={!editable}
                            value={l.release_set_qty}
                            onChange={(e) => setLinks((prev) => prev.map((x, i) => (i === idx ? { ...x, release_set_qty: e.target.value } : x)))}
                            className="w-16 border border-[var(--ln)] rounded px-1 py-0.5 text-xs bg-[var(--sf)] num"
                          />
                        </td>
                        <td>
                          {editable && (
                            <button
                              type="button"
                              onClick={() => setLinks((prev) => prev.filter((_, i) => i !== idx))}
                              className="text-[var(--bad)] cursor-pointer"
                            >
                              Remove
                            </button>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          {/* Summary line (Section 22.4) */}
          <div className="flex flex-wrap items-center gap-4 px-3 py-2 rounded border border-[var(--ln)] bg-[var(--sf-2)] text-xs font-medium">
            <span className="font-num">Total standard minutes for 1 unit: {routingSummary.totalStdMinPerUnit}</span>
            <span className="text-[var(--mu)]">|</span>
            <span className="font-num">Longest chain: {routingSummary.longestChainSteps} steps</span>
          </div>
            </div>

            {/* Visual Graph Preview (Section 22.4) */}
            <div className="lg:sticky lg:top-0">
              <RoutingGraphPreview
                steps={graphSteps}
                links={links}
                selectedStepCode={selectedStepIdx !== null ? steps[selectedStepIdx]?.step_code : null}
                onSelectStep={(code) => {
                  const found = steps.findIndex((s) => s.step_code.trim().toUpperCase() === code.trim().toUpperCase());
                  if (found >= 0) setSelectedStepIdx(found);
                }}
              />
            </div>
          </div>
        </div>
      )}
    </Drawer>
  );
}

// ============================================================
// Stage-wise BOM Editor Drawer (Section 24.1)
// ============================================================
interface BomDraftLine {
  step_code: string;
  material_item_id: string;
  qty_per_unit: number;
  scrap_pct: number;
  supply: 'Stock' | 'Earlier step';
  from_step_code: string;
  issue_timing: 'At step start' | 'In daily lots';
}

function BomEditorDrawer({
  open,
  item,
  onClose,
  onSaved,
}: {
  open: boolean;
  item: Item | null;
  onClose: () => void;
  onSaved: () => void;
}) {
  const { canEdit, showToast } = useAuth();
  const editable = canEdit('masters_commercial');
  const [lines, setLines] = useState<BomDraftLine[]>([]);
  const [steps, setSteps] = useState<{ step_code: string; name: string; output_item_id: string | null }[]>([]);
  const [links, setLinks] = useState<{ predecessor_step: string; successor_step: string }[]>([]);
  const [materials, setMaterials] = useState<Item[]>([]);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [errors, setErrors] = useState<string[]>([]);

  useEffect(() => {
    if (!open || !item) return;
    setLoading(true);
    setErrors([]);
    Promise.all([
      apiFetch<{ items: BomDraftLine[] }>(`/api/masters/boms/Item/${item.id}`),
      apiFetch<{ steps: { step_code: string; name: string; output_item_id: string | null }[]; links: { predecessor_step: string; successor_step: string }[] }>(`/api/masters/routings/Item/${item.id}`),
      apiFetch<{ items: Item[] }>('/api/masters/items'),
    ])
      .then(([b, r, it]) => {
        setLines(
          (b.items || []).map((l) => ({
            step_code: l.step_code,
            material_item_id: l.material_item_id,
            qty_per_unit: Number(l.qty_per_unit),
            scrap_pct: Number(l.scrap_pct || 0),
            supply: l.supply === 'Earlier step' ? 'Earlier step' : 'Stock',
            from_step_code: l.from_step_code || '',
            issue_timing: l.issue_timing === 'In daily lots' ? 'In daily lots' : 'At step start',
          })),
        );
        setSteps(r.steps || []);
        setLinks(r.links || []);
        setMaterials(it.items.filter((x) => x.id !== item.id));
      })
      .catch((err) => setErrors([err instanceof Error ? err.message : 'Failed to load BOM.']))
      .finally(() => setLoading(false));
  }, [open, item]);

  const handleSave = async () => {
    if (!item) return;
    const matMap = new Map(materials.map((m) => [m.id, `${m.code}`]));
    const inputs: BomLineInput[] = lines.map((l) => ({
      step_code: l.step_code,
      material_item_id: l.material_item_id,
      material_label: matMap.get(l.material_item_id),
      qty_per_unit: Number(l.qty_per_unit),
      scrap_pct: Number(l.scrap_pct || 0),
      supply: l.supply,
      from_step_code: l.supply === 'Earlier step' ? l.from_step_code : null,
      issue_timing: l.issue_timing,
    }));
    const errs = validateBom(inputs, steps, links);
    setErrors(errs);
    if (errs.length > 0) return;

    setSaving(true);
    try {
      await apiFetch(`/api/masters/boms/Item/${item.id}`, {
        method: 'PUT',
        body: JSON.stringify({ lines: inputs }),
      });
      showToast('BOM saved.');
      onSaved();
      onClose();
    } catch (err) {
      setErrors([err instanceof Error ? err.message : 'Unable to save BOM.']);
    } finally {
      setSaving(false);
    }
  };

  return (
    <Drawer
      open={open}
      title={item ? `Stage-wise BOM — ${item.code}` : 'BOM'}
      widthClass="max-w-4xl"
      onClose={onClose}
      footer={
        <>
          <button type="button" onClick={onClose} className={btnSecondaryCls}>Close</button>
          {editable && (
            <button type="button" disabled={saving} onClick={handleSave} className={btnPrimaryCls}>
              {saving ? 'Saving...' : 'Save BOM'}
            </button>
          )}
        </>
      }
    >
      {loading ? (
        <div className="text-xs text-[var(--mu)] py-8 text-center">Loading BOM...</div>
      ) : (
        <div className="flex flex-col gap-3 text-xs">
          {steps.length === 0 && (
            <div className="p-2.5 rounded border border-[var(--warn)] bg-[var(--warn-bg)] text-[var(--warn)] flex items-center gap-2">
              <AlertCircle className="w-4 h-4 shrink-0" />
              Save a routing for this item first so BOM lines can link to routing steps.
            </div>
          )}
          {errors.length > 0 && (
            <div className="p-2.5 rounded border border-[var(--bad)] bg-[var(--bad-bg)] text-[var(--bad)]">
              <ul className="m-0 pl-4 space-y-1">
                {errors.map((e, i) => <li key={i}>{e}</li>)}
              </ul>
            </div>
          )}
          <div className="flex justify-end">
            {editable && steps.length > 0 && (
              <button
                type="button"
                onClick={() =>
                  setLines((prev) => [
                    ...prev,
                    {
                      step_code: steps[0]?.step_code || '',
                      material_item_id: materials[0]?.id || '',
                      qty_per_unit: 1,
                      scrap_pct: 0,
                      supply: 'Stock',
                      from_step_code: '',
                      issue_timing: 'At step start',
                    },
                  ])
                }
                className={btnSecondaryCls}
              >
                + Add material line
              </button>
            )}
          </div>
          {lines.length === 0 ? (
            <div className="p-6 border border-[var(--ln)] rounded text-center text-[var(--mu)]">
              No BOM lines recorded yet.
            </div>
          ) : (
            <div className="overflow-x-auto border border-[var(--ln)] rounded">
              <table className="pp-table">
                <thead>
                  <tr>
                    <th>Step</th>
                    <th>Material</th>
                    <th>Qty / unit</th>
                    <th>Scrap %</th>
                    <th>Supply</th>
                    <th>From step</th>
                    <th>Issue timing</th>
                    <th></th>
                  </tr>
                </thead>
                <tbody>
                  {lines.map((l, idx) => (
                    <tr key={idx}>
                      <td>
                        <select
                          disabled={!editable}
                          value={l.step_code}
                          onChange={(e) => setLines((prev) => prev.map((x, i) => (i === idx ? { ...x, step_code: e.target.value } : x)))}
                          className="border border-[var(--ln)] rounded px-1 py-0.5 text-xs bg-[var(--sf)]"
                        >
                          {steps.map((s) => <option key={s.step_code} value={s.step_code}>{s.step_code}</option>)}
                        </select>
                      </td>
                      <td>
                        <select
                          disabled={!editable}
                          value={l.material_item_id}
                          onChange={(e) => setLines((prev) => prev.map((x, i) => (i === idx ? { ...x, material_item_id: e.target.value } : x)))}
                          className="border border-[var(--ln)] rounded px-1 py-0.5 text-xs bg-[var(--sf)] max-w-52"
                        >
                          {materials.map((m) => (
                            <option key={m.id} value={m.id}>{m.code} — {m.name} ({m.uom})</option>
                          ))}
                        </select>
                      </td>
                      <td>
                        <input
                          type="number"
                          step="0.0001"
                          min={0.0001}
                          disabled={!editable}
                          value={l.qty_per_unit}
                          onChange={(e) => setLines((prev) => prev.map((x, i) => (i === idx ? { ...x, qty_per_unit: Number(e.target.value) } : x)))}
                          className="w-20 border border-[var(--ln)] rounded px-1 py-0.5 text-xs bg-[var(--sf)] num"
                        />
                      </td>
                      <td>
                        <input
                          type="number"
                          step="0.1"
                          min={0}
                          disabled={!editable}
                          value={l.scrap_pct}
                          onChange={(e) => setLines((prev) => prev.map((x, i) => (i === idx ? { ...x, scrap_pct: Number(e.target.value) } : x)))}
                          className="w-16 border border-[var(--ln)] rounded px-1 py-0.5 text-xs bg-[var(--sf)] num"
                        />
                      </td>
                      <td>
                        <select
                          disabled={!editable}
                          value={l.supply}
                          onChange={(e) => setLines((prev) => prev.map((x, i) => (i === idx ? { ...x, supply: e.target.value as 'Stock' | 'Earlier step' } : x)))}
                          className="border border-[var(--ln)] rounded px-1 py-0.5 text-xs bg-[var(--sf)]"
                        >
                          {BOM_SUPPLIES.map((s) => <option key={s} value={s}>{s}</option>)}
                        </select>
                      </td>
                      <td>
                        {l.supply === 'Earlier step' ? (
                          <select
                            disabled={!editable}
                            value={l.from_step_code}
                            onChange={(e) => setLines((prev) => prev.map((x, i) => (i === idx ? { ...x, from_step_code: e.target.value } : x)))}
                            className="border border-[var(--ln)] rounded px-1 py-0.5 text-xs bg-[var(--sf)]"
                          >
                            <option value="">Select</option>
                            {steps.map((s) => <option key={s.step_code} value={s.step_code}>{s.step_code}</option>)}
                          </select>
                        ) : '—'}
                      </td>
                      <td>
                        <select
                          disabled={!editable}
                          value={l.issue_timing}
                          onChange={(e) => setLines((prev) => prev.map((x, i) => (i === idx ? { ...x, issue_timing: e.target.value as 'At step start' | 'In daily lots' } : x)))}
                          className="border border-[var(--ln)] rounded px-1 py-0.5 text-xs bg-[var(--sf)]"
                        >
                          {ISSUE_TIMINGS.map((t) => <option key={t} value={t}>{t}</option>)}
                        </select>
                      </td>
                      <td>
                        {editable && (
                          <button type="button" onClick={() => setLines((prev) => prev.filter((_, i) => i !== idx))} className="text-[var(--bad)] cursor-pointer">
                            Remove
                          </button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}
    </Drawer>
  );
}

// ============================================================
// Divisions Page
// ============================================================
export function DivisionsPage() {
  const { canEdit, showToast } = useAuth();
  const [rows, setRows] = useState<Division[]>([]);
  const [loading, setLoading] = useState(true);
  const [showInactive, setShowInactive] = useState(false);
  const [search, setSearch] = useState('');
  const [editing, setEditing] = useState<Division | null>(null);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [form, setForm] = useState({ code: '', name: '' });
  const [err, setErr] = useState('');

  const load = useCallback(() => {
    setLoading(true);
    apiFetch<{ items: Division[] }>(`/api/masters/divisions?show_inactive=${showInactive}`)
      .then((r) => setRows(r.items))
      .catch((e) => showToast(e.message, 'error'))
      .finally(() => setLoading(false));
  }, [showInactive, showToast]);

  useEffect(() => { load(); }, [load]);

  const openAdd = () => { setEditing(null); setForm({ code: '', name: '' }); setErr(''); setDrawerOpen(true); };
  const openEdit = (d: Division) => { setEditing(d); setForm({ code: d.code, name: d.name }); setErr(''); setDrawerOpen(true); };

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    setErr('');
    try {
      if (editing) {
        await apiFetch(`/api/masters/divisions/${editing.id}`, { method: 'PATCH', body: JSON.stringify({ name: form.name }) });
        showToast('Division updated.');
      } else {
        await apiFetch('/api/masters/divisions', { method: 'POST', body: JSON.stringify(form) });
        showToast('Division created.');
      }
      setDrawerOpen(false);
      load();
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : 'Save failed.');
    }
  };

  const toggleActive = async (d: Division) => {
    try {
      await apiFetch(`/api/masters/divisions/${d.id}/toggle-active`, { method: 'POST', body: JSON.stringify({ is_active: !d.is_active }) });
      setDrawerOpen(false);
      load();
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : 'Action failed.');
    }
  };

  const columns: ColumnDef<Division>[] = [
    { key: 'code', label: 'Code', render: (r) => <span className="font-num font-medium">{r.code}</span> },
    { key: 'name', label: 'Name' },
    { key: 'is_active', label: 'Status', render: (r) => <StatusTag active={r.is_active} />, csvValue: (r) => (r.is_active ? 'Active' : 'Inactive') },
  ];

  return (
    <div>
      <PageToolbar
        title="Divisions"
        search={search}
        onSearch={setSearch}
        showInactive={showInactive}
        onToggleInactive={setShowInactive}
        canAdd={canEdit('masters_plant')}
        addLabel="Add division"
        onAdd={openAdd}
      />
      <DataTable
        rows={rows}
        columns={columns}
        loading={loading}
        filterText={search}
        exportFilename="divisions.csv"
        emptyText="No divisions yet. Add your first division to organize departments, machines, and orders."
        emptyActionLabel={canEdit('masters_plant') ? 'Add division' : undefined}
        onEmptyAction={openAdd}
        onRowClick={openEdit}
      />
      <Drawer
        open={drawerOpen}
        title={editing ? `Edit division — ${editing.code}` : 'New division'}
        widthClass="max-w-md"
        onClose={() => setDrawerOpen(false)}
        footer={
          <>
            {editing && canEdit('masters_plant') && (
              <button type="button" onClick={() => toggleActive(editing)} className={`${btnSecondaryCls} mr-auto`}>
                {editing.is_active ? 'Deactivate' : 'Reactivate'}
              </button>
            )}
            <button type="button" onClick={() => setDrawerOpen(false)} className={btnSecondaryCls}>Cancel</button>
            {canEdit('masters_plant') && <button type="submit" form="div-form" className={btnPrimaryCls}>Save</button>}
          </>
        }
      >
        <form id="div-form" onSubmit={save} className="flex flex-col gap-3 text-xs">
          <label className="flex flex-col gap-1">
            <span>Code (uppercase, immutable after save)</span>
            <input required disabled={Boolean(editing) || !canEdit('masters_plant')} value={form.code} onChange={(e) => setForm((p) => ({ ...p, code: e.target.value.toUpperCase() }))} className={`${inputCls} font-num`} />
          </label>
          <label className="flex flex-col gap-1">
            <span>Name</span>
            <input required disabled={!canEdit('masters_plant')} value={form.name} onChange={(e) => setForm((p) => ({ ...p, name: e.target.value }))} className={inputCls} />
          </label>
          {err && <p className="text-[var(--bad)] m-0">{err}</p>}
        </form>
      </Drawer>
    </div>
  );
}

// ============================================================
// Departments Page (27.1)
// ============================================================
export function DepartmentsPage() {
  const { canEdit, showToast } = useAuth();
  const [rows, setRows] = useState<Department[]>([]);
  const [divisions, setDivisions] = useState<Division[]>([]);
  const [employees, setEmployees] = useState<Employee[]>([]);
  const [loading, setLoading] = useState(true);
  const [showInactive, setShowInactive] = useState(false);
  const [search, setSearch] = useState('');
  const [editing, setEditing] = useState<Department | null>(null);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [form, setForm] = useState({ code: '', name: '', division_id: '', supervisor_employee_id: '' });
  const [err, setErr] = useState('');

  const load = useCallback(() => {
    setLoading(true);
    Promise.all([
      apiFetch<{ items: Department[] }>(`/api/masters/departments?show_inactive=${showInactive}`),
      apiFetch<{ items: Division[] }>('/api/masters/divisions'),
      apiFetch<{ items: Employee[] }>('/api/masters/employees').catch(() => ({ items: [] })),
    ])
      .then(([d, dv, em]) => { setRows(d.items); setDivisions(dv.items); setEmployees(em.items.filter((x) => x.is_supervisor)); })
      .catch((e) => showToast(e.message, 'error'))
      .finally(() => setLoading(false));
  }, [showInactive, showToast]);

  useEffect(() => { load(); }, [load]);

  const openAdd = () => {
    setEditing(null);
    setForm({ code: '', name: '', division_id: '', supervisor_employee_id: '' });
    setErr('');
    setDrawerOpen(true);
  };
  const openEdit = (d: Department) => {
    setEditing(d);
    setForm({ code: d.code, name: d.name, division_id: d.division_id || '', supervisor_employee_id: d.supervisor_employee_id || '' });
    setErr('');
    setDrawerOpen(true);
  };

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    setErr('');
    const payload = {
      code: form.code,
      name: form.name,
      division_id: form.division_id || null,
      supervisor_employee_id: form.supervisor_employee_id || null,
    };
    try {
      if (editing) {
        await apiFetch(`/api/masters/departments/${editing.id}`, { method: 'PATCH', body: JSON.stringify(payload) });
        showToast('Department updated.');
      } else {
        await apiFetch('/api/masters/departments', { method: 'POST', body: JSON.stringify(payload) });
        showToast('Department created.');
      }
      setDrawerOpen(false);
      load();
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : 'Save failed.');
    }
  };

  const toggleActive = async (d: Department) => {
    try {
      await apiFetch(`/api/masters/departments/${d.id}/toggle-active`, { method: 'POST', body: JSON.stringify({ is_active: !d.is_active }) });
      setDrawerOpen(false);
      load();
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : 'Action failed.');
    }
  };

  const columns: ColumnDef<Department>[] = [
    { key: 'code', label: 'Code', render: (r) => <span className="font-num font-medium">{r.code}</span> },
    { key: 'name', label: 'Name' },
    { key: 'division_name', label: 'Division', render: (r) => r.division_name || 'Shared' },
    { key: 'supervisor_name', label: 'Supervisor', render: (r) => r.supervisor_name || '—' },
    { key: 'machine_count', label: 'Machines', align: 'right' },
    { key: 'employee_count', label: 'Employees', align: 'right' },
    { key: 'is_active', label: 'Status', render: (r) => <StatusTag active={r.is_active} />, csvValue: (r) => (r.is_active ? 'Active' : 'Inactive') },
  ];

  return (
    <div>
      <PageToolbar
        title="Departments"
        search={search}
        onSearch={setSearch}
        showInactive={showInactive}
        onToggleInactive={setShowInactive}
        canAdd={canEdit('masters_templates')}
        addLabel="Add department"
        onAdd={openAdd}
      />
      <DataTable
        rows={rows}
        columns={columns}
        loading={loading}
        filterText={search}
        exportFilename="departments.csv"
        emptyText="No departments yet. Create departments to group machines and operators."
        emptyActionLabel={canEdit('masters_templates') ? 'Add department' : undefined}
        onEmptyAction={openAdd}
        onRowClick={openEdit}
      />
      <Drawer
        open={drawerOpen}
        title={editing ? `Edit department — ${editing.code}` : 'New department'}
        widthClass="max-w-md"
        onClose={() => setDrawerOpen(false)}
        footer={
          <>
            {editing && canEdit('masters_templates') && (
              <button type="button" onClick={() => toggleActive(editing)} className={`${btnSecondaryCls} mr-auto`}>
                {editing.is_active ? 'Deactivate' : 'Reactivate'}
              </button>
            )}
            <button type="button" onClick={() => setDrawerOpen(false)} className={btnSecondaryCls}>Cancel</button>
            {canEdit('masters_templates') && <button type="submit" form="dept-form" className={btnPrimaryCls}>Save</button>}
          </>
        }
      >
        <form id="dept-form" onSubmit={save} className="flex flex-col gap-3 text-xs">
          <label className="flex flex-col gap-1">
            <span>Code</span>
            <input required disabled={Boolean(editing) || !canEdit('masters_templates')} value={form.code} onChange={(e) => setForm((p) => ({ ...p, code: e.target.value.toUpperCase() }))} className={`${inputCls} font-num`} />
          </label>
          <label className="flex flex-col gap-1">
            <span>Name</span>
            <input required disabled={!canEdit('masters_templates')} value={form.name} onChange={(e) => setForm((p) => ({ ...p, name: e.target.value }))} className={inputCls} />
          </label>
          <label className="flex flex-col gap-1">
            <span>Division (blank = shared across divisions)</span>
            <select disabled={!canEdit('masters_templates')} value={form.division_id} onChange={(e) => setForm((p) => ({ ...p, division_id: e.target.value }))} className={inputCls}>
              <option value="">Shared</option>
              {divisions.map((dv) => <option key={dv.id} value={dv.id}>{dv.code} — {dv.name}</option>)}
            </select>
          </label>
          <label className="flex flex-col gap-1">
            <span>Supervisor (employees marked as Supervisor)</span>
            <select disabled={!canEdit('masters_templates')} value={form.supervisor_employee_id} onChange={(e) => setForm((p) => ({ ...p, supervisor_employee_id: e.target.value }))} className={inputCls}>
              <option value="">None</option>
              {employees.map((em) => <option key={em.id} value={em.id}>{em.code} — {em.name}</option>)}
            </select>
          </label>
          {err && <p className="text-[var(--bad)] m-0">{err}</p>}
        </form>
      </Drawer>
    </div>
  );
}

// ============================================================
// Customers Page (4.1)
// ============================================================
export function CustomersPage() {
  const { canEdit, showToast } = useAuth();
  const [rows, setRows] = useState<Customer[]>([]);
  const [loading, setLoading] = useState(true);
  const [showInactive, setShowInactive] = useState(false);
  const [search, setSearch] = useState('');
  const [editing, setEditing] = useState<Customer | null>(null);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [form, setForm] = useState({ code: '', name: '', city: '', priority_class: 'B', payment_terms_days: '30' });
  const [err, setErr] = useState('');

  const load = useCallback(() => {
    setLoading(true);
    apiFetch<{ items: Customer[] }>(`/api/masters/customers?show_inactive=${showInactive}`)
      .then((r) => setRows(r.items))
      .catch((e) => showToast(e.message, 'error'))
      .finally(() => setLoading(false));
  }, [showInactive, showToast]);

  useEffect(() => { load(); }, [load]);

  const openAdd = () => {
    setEditing(null);
    setForm({ code: '', name: '', city: '', priority_class: 'B', payment_terms_days: '30' });
    setErr('');
    setDrawerOpen(true);
  };
  const openEdit = (c: Customer) => {
    setEditing(c);
    setForm({ code: c.code, name: c.name, city: c.city || '', priority_class: c.priority_class, payment_terms_days: String(c.payment_terms_days) });
    setErr('');
    setDrawerOpen(true);
  };

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    setErr('');
    const payload = {
      code: form.code,
      name: form.name,
      city: form.city || null,
      priority_class: form.priority_class,
      payment_terms_days: Number(form.payment_terms_days),
    };
    try {
      if (editing) {
        await apiFetch(`/api/masters/customers/${editing.id}`, { method: 'PATCH', body: JSON.stringify(payload) });
        showToast('Customer updated.');
      } else {
        await apiFetch('/api/masters/customers', { method: 'POST', body: JSON.stringify(payload) });
        showToast('Customer created.');
      }
      setDrawerOpen(false);
      load();
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : 'Save failed.');
    }
  };

  const toggleActive = async (c: Customer) => {
    try {
      await apiFetch(`/api/masters/customers/${c.id}/toggle-active`, { method: 'POST', body: JSON.stringify({ is_active: !c.is_active }) });
      setDrawerOpen(false);
      load();
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : 'Action failed.');
    }
  };

  const columns: ColumnDef<Customer>[] = [
    { key: 'code', label: 'Code', render: (r) => <span className="font-num font-medium">{r.code}</span> },
    { key: 'name', label: 'Name' },
    { key: 'city', label: 'City', render: (r) => r.city || '—' },
    { key: 'priority_class', label: 'Class' },
    { key: 'payment_terms_days', label: 'Terms (days)', align: 'right' },
    { key: 'open_orders', label: 'Open orders', align: 'right' },
    { key: 'is_active', label: 'Status', render: (r) => <StatusTag active={r.is_active} />, csvValue: (r) => (r.is_active ? 'Active' : 'Inactive') },
  ];

  return (
    <div>
      <PageToolbar
        title="Customers"
        search={search}
        onSearch={setSearch}
        showInactive={showInactive}
        onToggleInactive={setShowInactive}
        canAdd={canEdit('masters_commercial')}
        addLabel="Add customer"
        onAdd={openAdd}
      />
      <DataTable
        rows={rows}
        columns={columns}
        loading={loading}
        filterText={search}
        exportFilename="customers.csv"
        emptyText="No customers yet. Add your first customer or import Level 5 template."
        emptyActionLabel={canEdit('masters_commercial') ? 'Add customer' : undefined}
        onEmptyAction={openAdd}
        onRowClick={openEdit}
      />
      <Drawer
        open={drawerOpen}
        title={editing ? `Edit customer — ${editing.code}` : 'New customer'}
        widthClass="max-w-md"
        onClose={() => setDrawerOpen(false)}
        footer={
          <>
            {editing && canEdit('masters_commercial') && (
              <button type="button" onClick={() => toggleActive(editing)} className={`${btnSecondaryCls} mr-auto`}>
                {editing.is_active ? 'Deactivate' : 'Reactivate'}
              </button>
            )}
            <button type="button" onClick={() => setDrawerOpen(false)} className={btnSecondaryCls}>Cancel</button>
            {canEdit('masters_commercial') && <button type="submit" form="cust-form" className={btnPrimaryCls}>Save</button>}
          </>
        }
      >
        <form id="cust-form" onSubmit={save} className="flex flex-col gap-3 text-xs">
          <label className="flex flex-col gap-1">
            <span>Code (up to 20 letters, digits, hyphens)</span>
            <input required disabled={Boolean(editing) || !canEdit('masters_commercial')} value={form.code} onChange={(e) => setForm((p) => ({ ...p, code: e.target.value.toUpperCase() }))} className={`${inputCls} font-num`} />
          </label>
          <label className="flex flex-col gap-1">
            <span>Name</span>
            <input required disabled={!canEdit('masters_commercial')} value={form.name} onChange={(e) => setForm((p) => ({ ...p, name: e.target.value }))} className={inputCls} />
          </label>
          <label className="flex flex-col gap-1">
            <span>City</span>
            <input disabled={!canEdit('masters_commercial')} value={form.city} onChange={(e) => setForm((p) => ({ ...p, city: e.target.value }))} className={inputCls} />
          </label>
          <div className="grid grid-cols-2 gap-3">
            <label className="flex flex-col gap-1">
              <span>Priority class</span>
              <select disabled={!canEdit('masters_commercial')} value={form.priority_class} onChange={(e) => setForm((p) => ({ ...p, priority_class: e.target.value }))} className={inputCls}>
                {PRIORITY_CLASSES.map((c) => <option key={c} value={c}>{c}</option>)}
              </select>
            </label>
            <label className="flex flex-col gap-1">
              <span>Payment terms (days)</span>
              <input type="number" min={0} max={365} disabled={!canEdit('masters_commercial')} value={form.payment_terms_days} onChange={(e) => setForm((p) => ({ ...p, payment_terms_days: e.target.value }))} className={`${inputCls} num`} />
            </label>
          </div>
          {err && <p className="text-[var(--bad)] m-0">{err}</p>}
        </form>
      </Drawer>
    </div>
  );
}

// ============================================================
// Items & BOMs Page (4.2)
// ============================================================
export function ItemsPage() {
  const { canEdit, showToast } = useAuth();
  const [rows, setRows] = useState<Item[]>([]);
  const [divisions, setDivisions] = useState<Division[]>([]);
  const [loading, setLoading] = useState(true);
  const [showInactive, setShowInactive] = useState(false);
  const [search, setSearch] = useState('');
  const [editing, setEditing] = useState<Item | null>(null);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [routingItem, setRoutingItem] = useState<Item | null>(null);
  const [bomItem, setBomItem] = useState<Item | null>(null);
  const [form, setForm] = useState({
    code: '', name: '', item_type: 'FG', division_id: '', product_family: '',
    uom: 'nos', std_cost_inr: '0', lead_time_buffer_min: '0', min_batch_qty: '',
  });
  const [err, setErr] = useState('');

  const load = useCallback(() => {
    setLoading(true);
    Promise.all([
      apiFetch<{ items: Item[] }>(`/api/masters/items?show_inactive=${showInactive}`),
      apiFetch<{ items: Division[] }>('/api/masters/divisions'),
    ])
      .then(([i, d]) => { setRows(i.items); setDivisions(d.items); })
      .catch((e) => showToast(e.message, 'error'))
      .finally(() => setLoading(false));
  }, [showInactive, showToast]);

  useEffect(() => { load(); }, [load]);

  const openAdd = () => {
    setEditing(null);
    setForm({ code: '', name: '', item_type: 'FG', division_id: divisions[0]?.id || '', product_family: '', uom: 'nos', std_cost_inr: '0', lead_time_buffer_min: '0', min_batch_qty: '' });
    setErr('');
    setDrawerOpen(true);
  };
  const openEdit = (it: Item) => {
    setEditing(it);
    setForm({
      code: it.code, name: it.name, item_type: it.item_type, division_id: it.division_id || '',
      product_family: it.product_family || '', uom: it.uom, std_cost_inr: paiseToInrInput(it.std_cost_paise),
      lead_time_buffer_min: String(it.lead_time_buffer_min || 0), min_batch_qty: it.min_batch_qty ? String(it.min_batch_qty) : '',
    });
    setErr('');
    setDrawerOpen(true);
  };

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    setErr('');
    const payload = {
      code: form.code,
      name: form.name,
      item_type: form.item_type,
      division_id: form.division_id || null,
      product_family: form.product_family || null,
      uom: form.uom,
      std_cost_paise: inrToPaise(form.std_cost_inr),
      lead_time_buffer_min: Number(form.lead_time_buffer_min || 0),
      min_batch_qty: form.min_batch_qty ? Number(form.min_batch_qty) : null,
    };
    try {
      if (editing) {
        await apiFetch(`/api/masters/items/${editing.id}`, { method: 'PATCH', body: JSON.stringify(payload) });
        showToast('Item updated.');
      } else {
        await apiFetch('/api/masters/items', { method: 'POST', body: JSON.stringify(payload) });
        showToast('Item created.');
      }
      setDrawerOpen(false);
      load();
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : 'Save failed.');
    }
  };

  const toggleActive = async (it: Item) => {
    try {
      await apiFetch(`/api/masters/items/${it.id}/toggle-active`, { method: 'POST', body: JSON.stringify({ is_active: !it.is_active }) });
      setDrawerOpen(false);
      load();
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : 'Action failed.');
    }
  };

  const columns: ColumnDef<Item>[] = [
    { key: 'code', label: 'Code', render: (r) => <span className="font-num font-medium">{r.code}</span> },
    { key: 'name', label: 'Name' },
    { key: 'item_type', label: 'Type' },
    { key: 'division_name', label: 'Division', render: (r) => r.division_name || '—' },
    { key: 'uom', label: 'UOM' },
    { key: 'std_cost_paise', label: 'Std cost', align: 'right', render: (r) => formatPaiseToInr(r.std_cost_paise), csvValue: (r) => Number(r.std_cost_paise || 0) / 100 },
    { key: 'has_routing', label: 'Routing', render: (r) => (r.item_type === 'RM' ? '—' : r.has_routing ? 'Defined' : 'Missing') },
    { key: 'has_bom', label: 'BOM', render: (r) => (r.item_type === 'RM' ? '—' : r.has_bom ? 'Defined' : 'Missing') },
    { key: 'is_active', label: 'Status', render: (r) => <StatusTag active={r.is_active} />, csvValue: (r) => (r.is_active ? 'Active' : 'Inactive') },
  ];

  return (
    <div>
      <PageToolbar
        title="Items & BOMs"
        search={search}
        onSearch={setSearch}
        showInactive={showInactive}
        onToggleInactive={setShowInactive}
        canAdd={canEdit('masters_commercial')}
        addLabel="Add item"
        onAdd={openAdd}
      />
      <DataTable
        rows={rows}
        columns={columns}
        loading={loading}
        filterText={search}
        exportFilename="items.csv"
        emptyText="No items yet. Add finished goods, semi-finished goods, or raw materials."
        emptyActionLabel={canEdit('masters_commercial') ? 'Add item' : undefined}
        onEmptyAction={openAdd}
        onRowClick={openEdit}
      />
      <Drawer
        open={drawerOpen}
        title={editing ? `Edit item — ${editing.code}` : 'New item'}
        widthClass="max-w-lg"
        onClose={() => setDrawerOpen(false)}
        footer={
          <>
            {editing && canEdit('masters_commercial') && (
              <button type="button" onClick={() => toggleActive(editing)} className={`${btnSecondaryCls} mr-auto`}>
                {editing.is_active ? 'Deactivate' : 'Reactivate'}
              </button>
            )}
            <button type="button" onClick={() => setDrawerOpen(false)} className={btnSecondaryCls}>Cancel</button>
            {canEdit('masters_commercial') && <button type="submit" form="item-form" className={btnPrimaryCls}>Save</button>}
          </>
        }
      >
        <form id="item-form" onSubmit={save} className="flex flex-col gap-3 text-xs">
          {editing && editing.item_type !== 'RM' && (
            <div className="flex items-center gap-2 pb-2 border-b border-[var(--ln)]">
              <button type="button" onClick={() => setRoutingItem(editing)} className={`${btnSecondaryCls} inline-flex items-center gap-1.5`}>
                <GitBranch className="w-3.5 h-3.5" /> Edit routing
              </button>
              <button type="button" onClick={() => setBomItem(editing)} className={`${btnSecondaryCls} inline-flex items-center gap-1.5`}>
                <Layers className="w-3.5 h-3.5" /> Edit BOM
              </button>
            </div>
          )}
          <div className="grid grid-cols-2 gap-3">
            <label className="flex flex-col gap-1">
              <span>Code</span>
              <input required disabled={Boolean(editing) || !canEdit('masters_commercial')} value={form.code} onChange={(e) => setForm((p) => ({ ...p, code: e.target.value.toUpperCase() }))} className={`${inputCls} font-num`} />
            </label>
            <label className="flex flex-col gap-1">
              <span>Type</span>
              <select disabled={Boolean(editing) || !canEdit('masters_commercial')} value={form.item_type} onChange={(e) => setForm((p) => ({ ...p, item_type: e.target.value }))} className={inputCls}>
                {ITEM_TYPES.map((t) => <option key={t} value={t}>{t}</option>)}
              </select>
            </label>
          </div>
          <label className="flex flex-col gap-1">
            <span>Name</span>
            <input required disabled={!canEdit('masters_commercial')} value={form.name} onChange={(e) => setForm((p) => ({ ...p, name: e.target.value }))} className={inputCls} />
          </label>
          <div className="grid grid-cols-2 gap-3">
            <label className="flex flex-col gap-1">
              <span>Division {form.item_type !== 'RM' ? '(required)' : ''}</span>
              <select required={form.item_type !== 'RM'} disabled={!canEdit('masters_commercial')} value={form.division_id} onChange={(e) => setForm((p) => ({ ...p, division_id: e.target.value }))} className={inputCls}>
                <option value="">None</option>
                {divisions.map((d) => <option key={d.id} value={d.id}>{d.code} — {d.name}</option>)}
              </select>
            </label>
            <label className="flex flex-col gap-1">
              <span>UOM</span>
              <select disabled={!canEdit('masters_commercial')} value={form.uom} onChange={(e) => setForm((p) => ({ ...p, uom: e.target.value }))} className={inputCls}>
                {UOMS.map((u) => <option key={u} value={u}>{u}</option>)}
              </select>
            </label>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <label className="flex flex-col gap-1">
              <span>Product family</span>
              <input disabled={!canEdit('masters_commercial')} value={form.product_family} onChange={(e) => setForm((p) => ({ ...p, product_family: e.target.value }))} className={inputCls} />
            </label>
            <label className="flex flex-col gap-1">
              <span>Standard cost (INR)</span>
              <input type="number" step="0.01" min={0} disabled={!canEdit('masters_commercial')} value={form.std_cost_inr} onChange={(e) => setForm((p) => ({ ...p, std_cost_inr: e.target.value }))} className={`${inputCls} num`} />
            </label>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <label className="flex flex-col gap-1">
              <span>Lead time buffer (min)</span>
              <input type="number" min={0} disabled={!canEdit('masters_commercial')} value={form.lead_time_buffer_min} onChange={(e) => setForm((p) => ({ ...p, lead_time_buffer_min: e.target.value }))} className={`${inputCls} num`} />
            </label>
            <label className="flex flex-col gap-1">
              <span>Min batch qty</span>
              <input type="number" step="0.01" min={0.01} disabled={!canEdit('masters_commercial')} value={form.min_batch_qty} onChange={(e) => setForm((p) => ({ ...p, min_batch_qty: e.target.value }))} className={`${inputCls} num`} />
            </label>
          </div>
          {err && <p className="text-[var(--bad)] m-0">{err}</p>}
        </form>
      </Drawer>
      <RoutingEditorDrawer
        open={Boolean(routingItem)}
        ownerType="Item"
        ownerId={routingItem?.id || ''}
        title={routingItem ? `${routingItem.code} — ${routingItem.name}` : ''}
        onClose={() => setRoutingItem(null)}
        onSaved={load}
      />
      <BomEditorDrawer
        open={Boolean(bomItem)}
        item={bomItem}
        onClose={() => setBomItem(null)}
        onSaved={load}
      />
    </div>
  );
}

// ============================================================
// Routings & Routing Templates Pages (22)
// ============================================================
export function RoutingsPage() {
  const { showToast } = useAuth();
  const [rows, setRows] = useState<{ item_id: string; item_code: string; item_name: string; step_count: number; total_std_min: number }[]>([]);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState('');
  const [selected, setSelected] = useState<{ item_id: string; item_code: string; item_name: string } | null>(null);

  const load = useCallback(() => {
    setLoading(true);
    apiFetch<{ items: { item_id: string; item_code: string; item_name: string; step_count: number; total_std_min: number }[] }>('/api/masters/routings')
      .then((r) => setRows(r.items))
      .catch((e) => showToast(e.message, 'error'))
      .finally(() => setLoading(false));
  }, [showToast]);

  useEffect(() => { load(); }, [load]);

  const columns: ColumnDef<(typeof rows)[number]>[] = [
    { key: 'item_code', label: 'Item code', render: (r) => <span className="font-num font-medium">{r.item_code}</span> },
    { key: 'item_name', label: 'Item name' },
    { key: 'step_count', label: 'Steps', align: 'right' },
    { key: 'total_std_min', label: 'Total run min/unit', align: 'right', render: (r) => Number(r.total_std_min || 0).toFixed(2) },
  ];

  return (
    <div>
      <PageToolbar title="Routings" search={search} onSearch={setSearch} />
      <DataTable
        rows={rows.map((r) => ({ ...r, id: r.item_id }))}
        columns={columns}
        loading={loading}
        filterText={search}
        exportFilename="routings.csv"
        emptyText="No FG or SFG items yet. Add items under Items & BOMs to define their routings."
        onRowClick={(r) => setSelected(r)}
      />
      <RoutingEditorDrawer
        open={Boolean(selected)}
        ownerType="Item"
        ownerId={selected?.item_id || ''}
        title={selected ? `${selected.item_code} — ${selected.item_name}` : ''}
        onClose={() => setSelected(null)}
        onSaved={load}
      />
    </div>
  );
}

export function RoutingTemplatesPage() {
  const { canEdit, showToast } = useAuth();
  const [rows, setRows] = useState<{ id: string; code: string; name: string; step_count: number; total_run_min: number; is_active: boolean }[]>([]);
  const [loading, setLoading] = useState(true);
  const [showInactive, setShowInactive] = useState(false);
  const [search, setSearch] = useState('');
  const [addOpen, setAddOpen] = useState(false);
  const [editingTpl, setEditingTpl] = useState<{ id: string; code: string; name: string; is_active: boolean } | null>(null);
  const [form, setForm] = useState({ code: '', name: '' });
  const [err, setErr] = useState('');
  const [selected, setSelected] = useState<{ id: string; code: string; name: string } | null>(null);

  const load = useCallback(() => {
    setLoading(true);
    apiFetch<{ items: typeof rows }>(`/api/masters/routing-templates?show_inactive=${showInactive}`)
      .then((r) => setRows(r.items))
      .catch((e) => showToast(e.message, 'error'))
      .finally(() => setLoading(false));
  }, [showInactive, showToast]);

  useEffect(() => { load(); }, [load]);

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    setErr('');
    try {
      if (editingTpl) {
        await apiFetch(`/api/masters/routing-templates/${editingTpl.id}`, {
          method: 'PATCH',
          body: JSON.stringify({ name: form.name }),
        });
        showToast('Routing template updated.');
      } else {
        await apiFetch('/api/masters/routing-templates', { method: 'POST', body: JSON.stringify(form) });
        showToast('Routing template created.');
      }
      setAddOpen(false);
      setEditingTpl(null);
      setForm({ code: '', name: '' });
      load();
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : 'Unable to save template.');
    }
  };

  const toggleActive = async () => {
    if (!editingTpl) return;
    setErr('');
    try {
      await apiFetch(`/api/masters/routing-templates/${editingTpl.id}/toggle-active`, {
        method: 'POST',
        body: JSON.stringify({ is_active: !editingTpl.is_active }),
      });
      setAddOpen(false);
      setEditingTpl(null);
      showToast(editingTpl.is_active ? 'Template deactivated.' : 'Template reactivated.');
      load();
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : 'Action failed.');
    }
  };

  const columns: ColumnDef<(typeof rows)[number]>[] = [
    { key: 'code', label: 'Code', render: (r) => <span className="font-num font-medium">{r.code}</span> },
    { key: 'name', label: 'Name' },
    { key: 'step_count', label: 'Steps', align: 'right' },
    { key: 'total_run_min', label: 'Total run min/unit', align: 'right', render: (r) => Number(r.total_run_min || 0).toFixed(2) },
    { key: 'is_active', label: 'Status', render: (r) => <StatusTag active={r.is_active} />, csvValue: (r) => (r.is_active ? 'Active' : 'Inactive') },
    ...(canEdit('masters_templates')
      ? [
          {
            key: 'id',
            label: 'Details',
            sortable: false,
            csvValue: () => '',
            render: (r: (typeof rows)[number]) => (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  setErr('');
                  setEditingTpl(r);
                  setForm({ code: r.code, name: r.name });
                  setAddOpen(true);
                }}
                className="px-2 py-0.5 text-[11px] border border-[var(--ln)] rounded hover:bg-[var(--muted-bg)] cursor-pointer"
              >
                Edit
              </button>
            ),
          } as ColumnDef<(typeof rows)[number]>,
        ]
      : []),
  ];

  return (
    <div>
      <PageToolbar
        title="Routing templates"
        search={search}
        onSearch={setSearch}
        showInactive={showInactive}
        onToggleInactive={setShowInactive}
        canAdd={canEdit('masters_templates')}
        addLabel="Add template"
        onAdd={() => { setErr(''); setEditingTpl(null); setForm({ code: '', name: '' }); setAddOpen(true); }}
      />
      <DataTable
        rows={rows}
        columns={columns}
        loading={loading}
        filterText={search}
        exportFilename="routing_templates.csv"
        emptyText="No routing templates yet. Create reusable routing templates to speed up custom orders."
        emptyActionLabel={canEdit('masters_templates') ? 'Add template' : undefined}
        onEmptyAction={() => { setErr(''); setEditingTpl(null); setForm({ code: '', name: '' }); setAddOpen(true); }}
        onRowClick={(r) => setSelected(r)}
      />
      <Drawer
        open={addOpen}
        title={editingTpl ? `Edit template — ${editingTpl.code}` : 'New routing template'}
        widthClass="max-w-md"
        onClose={() => setAddOpen(false)}
        footer={
          <>
            {editingTpl && canEdit('masters_templates') && (
              <button type="button" onClick={toggleActive} className={`${btnSecondaryCls} mr-auto text-[var(--bad)] border-[var(--bad)]`}>
                {editingTpl.is_active ? 'Deactivate' : 'Reactivate'}
              </button>
            )}
            <button type="button" onClick={() => setAddOpen(false)} className={btnSecondaryCls}>Cancel</button>
            {canEdit('masters_templates') && (
              <button type="submit" form="tpl-form" className={btnPrimaryCls}>{editingTpl ? 'Save' : 'Create'}</button>
            )}
          </>
        }
      >
        <form id="tpl-form" onSubmit={save} className="flex flex-col gap-3 text-xs">
          <label className="flex flex-col gap-1">
            <span>Code</span>
            <input required disabled={Boolean(editingTpl)} value={form.code} onChange={(e) => setForm((p) => ({ ...p, code: e.target.value.toUpperCase() }))} className={`${inputCls} font-num disabled:opacity-60`} />
          </label>
          <label className="flex flex-col gap-1">
            <span>Name</span>
            <input required value={form.name} onChange={(e) => setForm((p) => ({ ...p, name: e.target.value }))} className={inputCls} />
          </label>
          {err && <p className="text-[var(--bad)] m-0">{err}</p>}
        </form>
      </Drawer>
      <RoutingEditorDrawer
        open={Boolean(selected)}
        ownerType="Template"
        ownerId={selected?.id || ''}
        title={selected ? `${selected.code} — ${selected.name}` : ''}
        onClose={() => setSelected(null)}
        onSaved={load}
      />
    </div>
  );
}

function toDatetimeLocalValue(iso: string): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso.slice(0, 16);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

// ============================================================
// Machines Page (Tabs: Machines, Groups, Committed Load, Downtime)
// ============================================================
export function MachinesPage() {
  const { canEdit, showToast } = useAuth();
  const [tab, setTab] = useState<'machines' | 'groups' | 'committed' | 'downtime'>('machines');
  const [machines, setMachines] = useState<Machine[]>([]);
  const [groups, setGroups] = useState<MachineGroup[]>([]);
  const [committed, setCommitted] = useState<{ id: string; machine_group_id: string; group_code: string; group_name: string; from_date: string; to_date: string; hours: number; note: string | null; is_active: boolean }[]>([]);
  const [downtime, setDowntime] = useState<{ id: string; machine_id: string; machine_code: string; machine_name: string; start_at: string; end_at: string; reason: string; note: string | null; is_active: boolean }[]>([]);
  const [depts, setDepts] = useState<Department[]>([]);
  const [divisions, setDivisions] = useState<Division[]>([]);
  const [cals, setCals] = useState<ShiftCalendarRef[]>([]);
  const [skills, setSkills] = useState<Skill[]>([]);
  const [loading, setLoading] = useState(true);
  const [showInactive, setShowInactive] = useState(false);
  const [search, setSearch] = useState('');
  const [err, setErr] = useState('');

  // Drawers
  const [editingMachine, setEditingMachine] = useState<Machine | null>(null);
  const [mDrawer, setMDrawer] = useState(false);
  const [mForm, setMForm] = useState({ code: '', name: '', machine_group_id: '', department_id: '', calendar_id: '', speed_factor: '1', oee_pct: '100', info_skill_id: '', hourly_cost_inr: '0', status: 'Available', location: '' });

  const [editingGroup, setEditingGroup] = useState<MachineGroup | null>(null);
  const [gDrawer, setGDrawer] = useState(false);
  const [gForm, setGForm] = useState({ code: '', name: '', division_id: '', setup_by_family: false });

  const [editingCl, setEditingCl] = useState<(typeof committed)[number] | null>(null);
  const [clDrawer, setClDrawer] = useState(false);
  const [clForm, setClForm] = useState({ machine_group_id: '', from_date: '', to_date: '', hours: '8', note: '' });

  const [editingDt, setEditingDt] = useState<(typeof downtime)[number] | null>(null);
  const [dtDrawer, setDtDrawer] = useState(false);
  const [dtForm, setDtForm] = useState({ machine_id: '', start_at: '', end_at: '', reason: 'Planned maintenance', note: '' });

  const load = useCallback(() => {
    setLoading(true);
    Promise.all([
      apiFetch<{ items: Machine[] }>(`/api/masters/machines?show_inactive=${showInactive}`),
      apiFetch<{ items: MachineGroup[] }>(`/api/masters/machine-groups?show_inactive=${showInactive}`),
      apiFetch<{ items: typeof committed }>(`/api/masters/committed-loads?show_inactive=${showInactive}`),
      apiFetch<{ items: typeof downtime }>(`/api/masters/downtime?show_inactive=${showInactive}`),
      apiFetch<{ items: Department[] }>('/api/masters/departments'),
      apiFetch<{ items: Division[] }>('/api/masters/divisions'),
      apiFetch<{ items: ShiftCalendarRef[] }>('/api/masters/calendars'),
      apiFetch<{ items: Skill[] }>('/api/masters/skills'),
    ])
      .then(([m, g, cl, dt, dp, dv, c, sk]) => {
        setMachines(m.items);
        setGroups(g.items);
        setCommitted(cl.items);
        setDowntime(dt.items);
        setDepts(dp.items);
        setDivisions(dv.items);
        setCals(c.items);
        setSkills(sk.items);
      })
      .catch((e) => showToast(e.message, 'error'))
      .finally(() => setLoading(false));
  }, [showInactive, showToast]);

  useEffect(() => { load(); }, [load]);

  const tabCls = (t: typeof tab) =>
    `px-3 py-1.5 text-xs font-medium border-b-2 cursor-pointer whitespace-nowrap ${
      tab === t ? 'border-[var(--ac)] text-[var(--ink)]' : 'border-transparent text-[var(--mu)] hover:text-[var(--ink)]'
    }`;

  const saveMachine = async (e: React.FormEvent) => {
    e.preventDefault();
    setErr('');
    const payload = {
      code: mForm.code, name: mForm.name, machine_group_id: mForm.machine_group_id, department_id: mForm.department_id,
      calendar_id: mForm.calendar_id, speed_factor: Number(mForm.speed_factor), oee_pct: Number(mForm.oee_pct),
      info_skill_id: mForm.info_skill_id || null, hourly_cost_paise: inrToPaise(mForm.hourly_cost_inr),
      status: mForm.status, location: mForm.location || null,
    };
    try {
      if (editingMachine) await apiFetch(`/api/masters/machines/${editingMachine.id}`, { method: 'PATCH', body: JSON.stringify(payload) });
      else await apiFetch('/api/masters/machines', { method: 'POST', body: JSON.stringify(payload) });
      setMDrawer(false);
      showToast(editingMachine ? 'Machine updated.' : 'Machine created.');
      load();
    } catch (ex) { setErr(ex instanceof Error ? ex.message : 'Save failed.'); }
  };

  const saveGroup = async (e: React.FormEvent) => {
    e.preventDefault();
    setErr('');
    const payload = { code: gForm.code, name: gForm.name, division_id: gForm.division_id || null, setup_by_family: gForm.setup_by_family };
    try {
      if (editingGroup) await apiFetch(`/api/masters/machine-groups/${editingGroup.id}`, { method: 'PATCH', body: JSON.stringify(payload) });
      else await apiFetch('/api/masters/machine-groups', { method: 'POST', body: JSON.stringify(payload) });
      setGDrawer(false);
      showToast(editingGroup ? 'Machine group updated.' : 'Machine group created.');
      load();
    } catch (ex) { setErr(ex instanceof Error ? ex.message : 'Save failed.'); }
  };

  const saveCommitted = async (e: React.FormEvent) => {
    e.preventDefault();
    setErr('');
    const payload = { ...clForm, hours: Number(clForm.hours) };
    try {
      if (editingCl) await apiFetch(`/api/masters/committed-loads/${editingCl.id}`, { method: 'PATCH', body: JSON.stringify(payload) });
      else await apiFetch('/api/masters/committed-loads', { method: 'POST', body: JSON.stringify(payload) });
      setClDrawer(false);
      setEditingCl(null);
      showToast(editingCl ? 'Committed load updated.' : 'Committed load recorded.');
      load();
    } catch (ex) { setErr(ex instanceof Error ? ex.message : 'Save failed.'); }
  };

  const saveDowntime = async (e: React.FormEvent) => {
    e.preventDefault();
    setErr('');
    const payload = {
      ...dtForm,
      start_at: dtForm.start_at ? new Date(dtForm.start_at).toISOString() : dtForm.start_at,
      end_at: dtForm.end_at ? new Date(dtForm.end_at).toISOString() : dtForm.end_at,
    };
    try {
      if (editingDt) await apiFetch(`/api/masters/downtime/${editingDt.id}`, { method: 'PATCH', body: JSON.stringify(payload) });
      else await apiFetch('/api/masters/downtime', { method: 'POST', body: JSON.stringify(payload) });
      setDtDrawer(false);
      setEditingDt(null);
      showToast(editingDt ? 'Downtime updated.' : 'Downtime recorded.');
      load();
    } catch (ex) { setErr(ex instanceof Error ? ex.message : 'Save failed.'); }
  };

  return (
    <div>
      <PageToolbar
        title="Machines & Capacity"
        search={search}
        onSearch={setSearch}
        showInactive={showInactive}
        onToggleInactive={setShowInactive}
        canAdd={tab === 'downtime' ? canEdit('machine_view') : canEdit('masters_plant')}
        addLabel={tab === 'machines' ? 'Add machine' : tab === 'groups' ? 'Add group' : tab === 'committed' ? 'Add committed load' : 'Record downtime'}
        onAdd={() => {
          setErr('');
          if (tab === 'machines') {
            setEditingMachine(null);
            setMForm({ code: '', name: '', machine_group_id: groups[0]?.id || '', department_id: depts[0]?.id || '', calendar_id: cals[0]?.id || '', speed_factor: '1', oee_pct: '100', info_skill_id: '', hourly_cost_inr: '0', status: 'Available', location: '' });
            setMDrawer(true);
          } else if (tab === 'groups') {
            setEditingGroup(null);
            setGForm({ code: '', name: '', division_id: '', setup_by_family: false });
            setGDrawer(true);
          } else if (tab === 'committed') {
            setEditingCl(null);
            setClForm({ machine_group_id: groups[0]?.id || '', from_date: '', to_date: '', hours: '8', note: '' });
            setClDrawer(true);
          } else {
            setEditingDt(null);
            setDtForm({ machine_id: machines[0]?.id || '', start_at: '', end_at: '', reason: 'Planned maintenance', note: '' });
            setDtDrawer(true);
          }
        }}
      />

      <div className="flex border-b border-[var(--ln)] mb-3 gap-1">
        <button type="button" onClick={() => setTab('machines')} className={tabCls('machines')}>Machines ({machines.length})</button>
        <button type="button" onClick={() => setTab('groups')} className={tabCls('groups')}>Machine groups ({groups.length})</button>
        <button type="button" onClick={() => setTab('committed')} className={tabCls('committed')}>Committed load ({committed.length})</button>
        <button type="button" onClick={() => setTab('downtime')} className={tabCls('downtime')}>Downtime ({downtime.length})</button>
      </div>

      {tab === 'machines' && (
        <DataTable
          rows={machines}
          loading={loading}
          filterText={search}
          exportFilename="machines.csv"
          emptyText="No machines yet. Create a machine group, department, and calendar first, then add machines."
          onRowClick={(m) => {
            setEditingMachine(m);
            setMForm({
              code: m.code, name: m.name, machine_group_id: m.machine_group_id, department_id: m.department_id,
              calendar_id: m.calendar_id, speed_factor: String(m.speed_factor), oee_pct: String(m.oee_pct),
              info_skill_id: m.info_skill_id || '', hourly_cost_inr: paiseToInrInput(m.hourly_cost_paise),
              status: m.status, location: m.location || '',
            });
            setErr('');
            setMDrawer(true);
          }}
          columns={[
            { key: 'code', label: 'Code', render: (r) => <span className="font-num font-medium">{r.code}</span> },
            { key: 'name', label: 'Name' },
            { key: 'group_name', label: 'Group' },
            { key: 'department_name', label: 'Department' },
            { key: 'calendar_name', label: 'Calendar' },
            { key: 'speed_factor', label: 'Speed', align: 'right' },
            { key: 'oee_pct', label: 'OEE %', align: 'right' },
            { key: 'hourly_cost_paise', label: 'Cost/hr', align: 'right', render: (r) => formatPaiseToInr(r.hourly_cost_paise), csvValue: (r) => Number(r.hourly_cost_paise || 0) / 100 },
            { key: 'status', label: 'Status' },
          ]}
        />
      )}

      {tab === 'groups' && (
        <DataTable
          rows={groups}
          loading={loading}
          filterText={search}
          exportFilename="machine_groups.csv"
          emptyText="No machine groups yet."
          onRowClick={(g) => {
            setEditingGroup(g);
            setGForm({ code: g.code, name: g.name, division_id: g.division_id || '', setup_by_family: g.setup_by_family });
            setErr('');
            setGDrawer(true);
          }}
          columns={[
            { key: 'code', label: 'Code', render: (r) => <span className="font-num font-medium">{r.code}</span> },
            { key: 'name', label: 'Name' },
            { key: 'division_name', label: 'Division', render: (r) => r.division_name || 'Shared' },
            { key: 'setup_by_family', label: 'Setup by family', render: (r) => (r.setup_by_family ? 'Yes' : 'No') },
            { key: 'available_machines', label: 'Available machines', align: 'right' },
            { key: 'is_active', label: 'Active', render: (r) => <StatusTag active={r.is_active} /> },
          ]}
        />
      )}

      {tab === 'committed' && (
        <DataTable
          rows={committed}
          loading={loading}
          filterText={search}
          exportFilename="committed_load.csv"
          emptyText="No committed load entries yet."
          onRowClick={(cl) => {
            setEditingCl(cl);
            setClForm({
              machine_group_id: cl.machine_group_id,
              from_date: String(cl.from_date).slice(0, 10),
              to_date: String(cl.to_date).slice(0, 10),
              hours: String(cl.hours),
              note: cl.note || '',
            });
            setErr('');
            setClDrawer(true);
          }}
          columns={[
            { key: 'group_code', label: 'Group', render: (r) => <span className="font-num font-medium">{r.group_code}</span> },
            { key: 'group_name', label: 'Group name' },
            { key: 'from_date', label: 'From', render: (r) => String(r.from_date).slice(0, 10) },
            { key: 'to_date', label: 'To', render: (r) => String(r.to_date).slice(0, 10) },
            { key: 'hours', label: 'Hours', align: 'right' },
            { key: 'note', label: 'Note', render: (r) => r.note || '—' },
            { key: 'is_active', label: 'Status', render: (r) => <StatusTag active={r.is_active} />, csvValue: (r) => (r.is_active ? 'Active' : 'Inactive') },
          ]}
        />
      )}

      {tab === 'downtime' && (
        <DataTable
          rows={downtime}
          loading={loading}
          filterText={search}
          exportFilename="downtime.csv"
          emptyText="No downtime entries recorded."
          onRowClick={(dt) => {
            setEditingDt(dt);
            setDtForm({
              machine_id: dt.machine_id,
              start_at: toDatetimeLocalValue(dt.start_at),
              end_at: toDatetimeLocalValue(dt.end_at),
              reason: dt.reason,
              note: dt.note || '',
            });
            setErr('');
            setDtDrawer(true);
          }}
          columns={[
            { key: 'machine_code', label: 'Machine', render: (r) => <span className="font-num font-medium">{r.machine_code}</span> },
            { key: 'start_at', label: 'Start (IST)', render: (r) => formatIstDateTime(r.start_at) },
            { key: 'end_at', label: 'End (IST)', render: (r) => formatIstDateTime(r.end_at) },
            { key: 'reason', label: 'Reason' },
            { key: 'note', label: 'Note', render: (r) => r.note || '—' },
            { key: 'is_active', label: 'Status', render: (r) => <StatusTag active={r.is_active} />, csvValue: (r) => (r.is_active ? 'Active' : 'Inactive') },
          ]}
        />
      )}

      {/* Machine Drawer */}
      <Drawer
        open={mDrawer}
        title={editingMachine ? `Edit machine — ${editingMachine.code}` : 'New machine'}
        onClose={() => setMDrawer(false)}
        footer={
          <>
            {editingMachine && canEdit('masters_plant') && (
              <button
                type="button"
                onClick={async () => {
                  try {
                    await apiFetch(`/api/masters/machines/${editingMachine.id}/toggle-active`, { method: 'POST', body: JSON.stringify({ is_active: !editingMachine.is_active }) });
                    setMDrawer(false);
                    load();
                  } catch (ex) { setErr(ex instanceof Error ? ex.message : 'Action failed.'); }
                }}
                className={`${btnSecondaryCls} mr-auto`}
              >
                {editingMachine.is_active ? 'Deactivate' : 'Reactivate'}
              </button>
            )}
            <button type="button" onClick={() => setMDrawer(false)} className={btnSecondaryCls}>Cancel</button>
            {canEdit('masters_plant') && <button type="submit" form="m-form" className={btnPrimaryCls}>Save</button>}
          </>
        }
      >
        <form id="m-form" onSubmit={saveMachine} className="flex flex-col gap-3 text-xs">
          <div className="grid grid-cols-2 gap-3">
            <label className="flex flex-col gap-1">
              <span>Code</span>
              <input required disabled={Boolean(editingMachine)} value={mForm.code} onChange={(e) => setMForm((p) => ({ ...p, code: e.target.value.toUpperCase() }))} className={`${inputCls} font-num`} />
            </label>
            <label className="flex flex-col gap-1">
              <span>Status</span>
              <select value={mForm.status} onChange={(e) => setMForm((p) => ({ ...p, status: e.target.value }))} className={inputCls}>
                {MACHINE_STATUSES.map((s) => <option key={s} value={s}>{s}</option>)}
              </select>
            </label>
          </div>
          <label className="flex flex-col gap-1">
            <span>Name</span>
            <input required value={mForm.name} onChange={(e) => setMForm((p) => ({ ...p, name: e.target.value }))} className={inputCls} />
          </label>
          <div className="grid grid-cols-2 gap-3">
            <label className="flex flex-col gap-1">
              <span>Machine group</span>
              <select required value={mForm.machine_group_id} onChange={(e) => setMForm((p) => ({ ...p, machine_group_id: e.target.value }))} className={inputCls}>
                <option value="">Select</option>
                {groups.map((g) => <option key={g.id} value={g.id}>{g.code} — {g.name}</option>)}
              </select>
            </label>
            <label className="flex flex-col gap-1">
              <span>Department</span>
              <select required value={mForm.department_id} onChange={(e) => setMForm((p) => ({ ...p, department_id: e.target.value }))} className={inputCls}>
                <option value="">Select</option>
                {depts.map((d) => <option key={d.id} value={d.id}>{d.code} — {d.name}</option>)}
              </select>
            </label>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <label className="flex flex-col gap-1">
              <span>Calendar</span>
              <select required value={mForm.calendar_id} onChange={(e) => setMForm((p) => ({ ...p, calendar_id: e.target.value }))} className={inputCls}>
                <option value="">Select</option>
                {cals.map((c) => <option key={c.id} value={c.id}>{c.code} — {c.name}</option>)}
              </select>
            </label>
            <label className="flex flex-col gap-1">
              <span>Info skill (information only)</span>
              <select value={mForm.info_skill_id} onChange={(e) => setMForm((p) => ({ ...p, info_skill_id: e.target.value }))} className={inputCls}>
                <option value="">None</option>
                {skills.map((sk) => <option key={sk.id} value={sk.id}>{sk.code} — {sk.name}</option>)}
              </select>
            </label>
          </div>
          <div className="grid grid-cols-3 gap-3">
            <label className="flex flex-col gap-1">
              <span>Speed factor</span>
              <input type="number" step="0.01" min={0.01} value={mForm.speed_factor} onChange={(e) => setMForm((p) => ({ ...p, speed_factor: e.target.value }))} className={`${inputCls} num`} />
            </label>
            <label className="flex flex-col gap-1">
              <span>OEE %</span>
              <input type="number" step="0.1" min={0.1} max={100} value={mForm.oee_pct} onChange={(e) => setMForm((p) => ({ ...p, oee_pct: e.target.value }))} className={`${inputCls} num`} />
            </label>
            <label className="flex flex-col gap-1">
              <span>Cost/hr (INR)</span>
              <input type="number" step="0.01" min={0} value={mForm.hourly_cost_inr} onChange={(e) => setMForm((p) => ({ ...p, hourly_cost_inr: e.target.value }))} className={`${inputCls} num`} />
            </label>
          </div>
          <label className="flex flex-col gap-1">
            <span>Location</span>
            <input value={mForm.location} onChange={(e) => setMForm((p) => ({ ...p, location: e.target.value }))} className={inputCls} />
          </label>
          {err && <p className="text-[var(--bad)] m-0">{err}</p>}
        </form>
      </Drawer>

      {/* Group Drawer */}
      <Drawer
        open={gDrawer}
        title={editingGroup ? `Edit group — ${editingGroup.code}` : 'New machine group'}
        widthClass="max-w-md"
        onClose={() => setGDrawer(false)}
        footer={
          <>
            {editingGroup && canEdit('masters_plant') && (
              <button
                type="button"
                onClick={async () => {
                  try {
                    await apiFetch(`/api/masters/machine-groups/${editingGroup.id}/toggle-active`, { method: 'POST', body: JSON.stringify({ is_active: !editingGroup.is_active }) });
                    setGDrawer(false);
                    load();
                  } catch (ex) { setErr(ex instanceof Error ? ex.message : 'Action failed.'); }
                }}
                className={`${btnSecondaryCls} mr-auto`}
              >
                {editingGroup.is_active ? 'Deactivate' : 'Reactivate'}
              </button>
            )}
            <button type="button" onClick={() => setGDrawer(false)} className={btnSecondaryCls}>Cancel</button>
            <button type="submit" form="g-form" className={btnPrimaryCls}>Save</button>
          </>
        }
      >
        <form id="g-form" onSubmit={saveGroup} className="flex flex-col gap-3 text-xs">
          <label className="flex flex-col gap-1">
            <span>Code</span>
            <input required disabled={Boolean(editingGroup)} value={gForm.code} onChange={(e) => setGForm((p) => ({ ...p, code: e.target.value.toUpperCase() }))} className={`${inputCls} font-num`} />
          </label>
          <label className="flex flex-col gap-1">
            <span>Name</span>
            <input required value={gForm.name} onChange={(e) => setGForm((p) => ({ ...p, name: e.target.value }))} className={inputCls} />
          </label>
          <label className="flex flex-col gap-1">
            <span>Division</span>
            <select value={gForm.division_id} onChange={(e) => setGForm((p) => ({ ...p, division_id: e.target.value }))} className={inputCls}>
              <option value="">Shared</option>
              {divisions.map((d) => <option key={d.id} value={d.id}>{d.code} — {d.name}</option>)}
            </select>
          </label>
          <label className="inline-flex items-center gap-2">
            <input type="checkbox" checked={gForm.setup_by_family} onChange={(e) => setGForm((p) => ({ ...p, setup_by_family: e.target.checked }))} />
            <span>Setup by family (share setup across items in same setup family)</span>
          </label>
          {err && <p className="text-[var(--bad)] m-0">{err}</p>}
        </form>
      </Drawer>

      {/* Committed Load Drawer */}
      <Drawer
        open={clDrawer}
        title={editingCl ? `Edit committed load — ${editingCl.group_code}` : 'Add committed load'}
        widthClass="max-w-md"
        onClose={() => setClDrawer(false)}
        footer={
          <>
            {editingCl && canEdit('masters_plant') && (
              <button
                type="button"
                onClick={async () => {
                  try {
                    await apiFetch(`/api/masters/committed-loads/${editingCl.id}/toggle-active`, { method: 'POST', body: JSON.stringify({ is_active: !editingCl.is_active }) });
                    setClDrawer(false);
                    setEditingCl(null);
                    showToast(editingCl.is_active ? 'Committed load deactivated.' : 'Committed load reactivated.');
                    load();
                  } catch (ex) { setErr(ex instanceof Error ? ex.message : 'Action failed.'); }
                }}
                className={`${btnSecondaryCls} mr-auto text-[var(--bad)] border-[var(--bad)]`}
              >
                {editingCl.is_active ? 'Deactivate' : 'Reactivate'}
              </button>
            )}
            <button type="button" onClick={() => setClDrawer(false)} className={btnSecondaryCls}>Cancel</button>
            {canEdit('masters_plant') && <button type="submit" form="cl-form" className={btnPrimaryCls}>Save</button>}
          </>
        }
      >
        <form id="cl-form" onSubmit={saveCommitted} className="flex flex-col gap-3 text-xs">
          <label className="flex flex-col gap-1">
            <span>Machine group</span>
            <select required disabled={Boolean(editingCl)} value={clForm.machine_group_id} onChange={(e) => setClForm((p) => ({ ...p, machine_group_id: e.target.value }))} className={`${inputCls} disabled:opacity-60`}>
              <option value="">Select</option>
              {groups.map((g) => <option key={g.id} value={g.id}>{g.code} — {g.name}</option>)}
            </select>
          </label>
          <div className="grid grid-cols-2 gap-3">
            <label className="flex flex-col gap-1"><span>From date</span><input type="date" required value={clForm.from_date} onChange={(e) => setClForm((p) => ({ ...p, from_date: e.target.value }))} className={inputCls} /></label>
            <label className="flex flex-col gap-1"><span>To date</span><input type="date" required value={clForm.to_date} onChange={(e) => setClForm((p) => ({ ...p, to_date: e.target.value }))} className={inputCls} /></label>
          </div>
          <label className="flex flex-col gap-1"><span>Hours</span><input type="number" step="0.5" min={0.5} required value={clForm.hours} onChange={(e) => setClForm((p) => ({ ...p, hours: e.target.value }))} className={`${inputCls} num`} /></label>
          <label className="flex flex-col gap-1"><span>Note</span><input value={clForm.note} onChange={(e) => setClForm((p) => ({ ...p, note: e.target.value }))} className={inputCls} /></label>
          {err && <p className="text-[var(--bad)] m-0">{err}</p>}
        </form>
      </Drawer>

      {/* Downtime Drawer */}
      <Drawer
        open={dtDrawer}
        title={editingDt ? `Edit downtime — ${editingDt.machine_code}` : 'Record machine downtime'}
        widthClass="max-w-md"
        onClose={() => setDtDrawer(false)}
        footer={
          <>
            {editingDt && canEdit('machine_view') && (
              <button
                type="button"
                onClick={async () => {
                  try {
                    await apiFetch(`/api/masters/downtime/${editingDt.id}/toggle-active`, { method: 'POST', body: JSON.stringify({ is_active: !editingDt.is_active }) });
                    setDtDrawer(false);
                    setEditingDt(null);
                    showToast(editingDt.is_active ? 'Downtime deactivated.' : 'Downtime reactivated.');
                    load();
                  } catch (ex) { setErr(ex instanceof Error ? ex.message : 'Action failed.'); }
                }}
                className={`${btnSecondaryCls} mr-auto text-[var(--bad)] border-[var(--bad)]`}
              >
                {editingDt.is_active ? 'Deactivate' : 'Reactivate'}
              </button>
            )}
            <button type="button" onClick={() => setDtDrawer(false)} className={btnSecondaryCls}>Cancel</button>
            {canEdit('machine_view') && <button type="submit" form="dt-form" className={btnPrimaryCls}>Save</button>}
          </>
        }
      >
        <form id="dt-form" onSubmit={saveDowntime} className="flex flex-col gap-3 text-xs">
          <label className="flex flex-col gap-1">
            <span>Machine</span>
            <select required disabled={Boolean(editingDt)} value={dtForm.machine_id} onChange={(e) => setDtForm((p) => ({ ...p, machine_id: e.target.value }))} className={`${inputCls} disabled:opacity-60`}>
              <option value="">Select</option>
              {machines.map((m) => <option key={m.id} value={m.id}>{m.code} — {m.name}</option>)}
            </select>
          </label>
          <label className="flex flex-col gap-1"><span>Start</span><input type="datetime-local" required value={dtForm.start_at} onChange={(e) => setDtForm((p) => ({ ...p, start_at: e.target.value }))} className={inputCls} /></label>
          <label className="flex flex-col gap-1"><span>End</span><input type="datetime-local" required value={dtForm.end_at} onChange={(e) => setDtForm((p) => ({ ...p, end_at: e.target.value }))} className={inputCls} /></label>
          <label className="flex flex-col gap-1">
            <span>Reason</span>
            <select value={dtForm.reason} onChange={(e) => setDtForm((p) => ({ ...p, reason: e.target.value }))} className={inputCls}>
              {DOWNTIME_REASONS.map((r) => <option key={r} value={r}>{r}</option>)}
            </select>
          </label>
          <label className="flex flex-col gap-1"><span>Note</span><input value={dtForm.note} onChange={(e) => setDtForm((p) => ({ ...p, note: e.target.value }))} className={inputCls} /></label>
          {err && <p className="text-[var(--bad)] m-0">{err}</p>}
        </form>
      </Drawer>
    </div>
  );
}

// ============================================================
// Employees, Skills & Pool Headcount Page
// ============================================================
export function EmployeesPage() {
  const { canEdit, showToast } = useAuth();
  const [tab, setTab] = useState<'employees' | 'skills' | 'pools'>('employees');
  const [employees, setEmployees] = useState<Employee[]>([]);
  const [skills, setSkills] = useState<Skill[]>([]);
  const [pools, setPools] = useState<{ id: string; calendar_id: string; calendar_code: string; shift_code: string; weekday: number | null; skill_id: string; skill_code: string; skill_name: string; headcount: number; is_active: boolean }[]>([]);
  const [depts, setDepts] = useState<Department[]>([]);
  const [divisions, setDivisions] = useState<Division[]>([]);
  const [cals, setCals] = useState<ShiftCalendarRef[]>([]);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState('');
  const [showInactive, setShowInactive] = useState(false);
  const [err, setErr] = useState('');

  const [editingEmployee, setEditingEmployee] = useState<Employee | null>(null);
  const [eDrawer, setEDrawer] = useState(false);
  const [eForm, setEForm] = useState({
    code: '',
    name: '',
    division_id: '',
    department_id: '',
    calendar_id: '',
    hourly_cost_inr: '0',
    phone: '',
    status: 'Active',
    is_supervisor: false,
    skills: [] as { skill_id: string; level: number }[],
  });

  const [editingSkill, setEditingSkill] = useState<Skill | null>(null);
  const [skDrawer, setSkDrawer] = useState(false);
  const [skForm, setSkForm] = useState({ code: '', name: '' });

  const [editingPool, setEditingPool] = useState<(typeof pools)[number] | null>(null);
  const [pDrawer, setPDrawer] = useState(false);
  const [pForm, setPForm] = useState({ calendar_id: '', shift_code: 'A', weekday: '', skill_id: '', headcount: '1' });

  const load = useCallback(() => {
    setLoading(true);
    Promise.all([
      apiFetch<{ items: Employee[] }>(`/api/masters/employees?show_inactive=${showInactive}`),
      apiFetch<{ items: Skill[] }>(`/api/masters/skills?show_inactive=${showInactive}`),
      apiFetch<{ items: typeof pools }>(`/api/masters/pool-headcounts?show_inactive=${showInactive}`),
      apiFetch<{ items: Department[] }>('/api/masters/departments'),
      apiFetch<{ items: Division[] }>('/api/masters/divisions'),
      apiFetch<{ items: ShiftCalendarRef[] }>('/api/masters/calendars'),
    ])
      .then(([em, sk, p, dp, dv, c]) => {
        setEmployees(em.items); setSkills(sk.items); setPools(p.items);
        setDepts(dp.items); setDivisions(dv.items); setCals(c.items);
      })
      .catch((e) => showToast(e.message, 'error'))
      .finally(() => setLoading(false));
  }, [showInactive, showToast]);

  useEffect(() => { load(); }, [load]);

  const tabCls = (t: typeof tab) =>
    `px-3 py-1.5 text-xs font-medium border-b-2 cursor-pointer whitespace-nowrap ${
      tab === t ? 'border-[var(--ac)] text-[var(--ink)]' : 'border-transparent text-[var(--mu)] hover:text-[var(--ink)]'
    }`;

  const saveEmployee = async (e: React.FormEvent) => {
    e.preventDefault();
    setErr('');
    const payload = {
      code: eForm.code,
      name: eForm.name,
      division_id: eForm.division_id || null,
      department_id: eForm.department_id || null,
      calendar_id: eForm.calendar_id,
      hourly_cost_paise: inrToPaise(eForm.hourly_cost_inr),
      phone: eForm.phone || null,
      status: eForm.status,
      is_supervisor: eForm.is_supervisor,
      skills: eForm.skills.filter((s) => s.skill_id),
    };
    try {
      if (editingEmployee) {
        await apiFetch(`/api/masters/employees/${editingEmployee.id}`, { method: 'PATCH', body: JSON.stringify(payload) });
        showToast('Employee updated.');
      } else {
        await apiFetch('/api/masters/employees', { method: 'POST', body: JSON.stringify(payload) });
        showToast('Employee created.');
      }
      setEDrawer(false);
      setEditingEmployee(null);
      load();
    } catch (ex) { setErr(ex instanceof Error ? ex.message : 'Save failed.'); }
  };

  const saveSkill = async (e: React.FormEvent) => {
    e.preventDefault();
    setErr('');
    try {
      if (editingSkill) {
        await apiFetch(`/api/masters/skills/${editingSkill.id}`, { method: 'PATCH', body: JSON.stringify({ name: skForm.name }) });
        showToast('Skill updated.');
      } else {
        await apiFetch('/api/masters/skills', { method: 'POST', body: JSON.stringify(skForm) });
        showToast('Skill created.');
      }
      setSkDrawer(false);
      setEditingSkill(null);
      load();
    } catch (ex) { setErr(ex instanceof Error ? ex.message : 'Save failed.'); }
  };

  const savePool = async (e: React.FormEvent) => {
    e.preventDefault();
    setErr('');
    try {
      await apiFetch('/api/masters/pool-headcounts', {
        method: 'POST',
        body: JSON.stringify({
          calendar_id: pForm.calendar_id,
          shift_code: pForm.shift_code,
          weekday: pForm.weekday === '' ? null : Number(pForm.weekday),
          skill_id: pForm.skill_id,
          headcount: Number(pForm.headcount),
        }),
      });
      setPDrawer(false);
      setEditingPool(null);
      showToast('Pool headcount saved.');
      load();
    } catch (ex) { setErr(ex instanceof Error ? ex.message : 'Save failed.'); }
  };

  return (
    <div>
      <PageToolbar
        title="Employees & Skills"
        search={search}
        onSearch={setSearch}
        showInactive={showInactive}
        onToggleInactive={setShowInactive}
        canAdd={canEdit('masters_plant')}
        addLabel={tab === 'employees' ? 'Add employee' : tab === 'skills' ? 'Add skill' : 'Set pool headcount'}
        onAdd={() => {
          setErr('');
          if (tab === 'employees') {
            setEditingEmployee(null);
            setEForm({ code: '', name: '', division_id: '', department_id: depts[0]?.id || '', calendar_id: cals[0]?.id || '', hourly_cost_inr: '0', phone: '', status: 'Active', is_supervisor: false, skills: [] });
            setEDrawer(true);
          } else if (tab === 'skills') {
            setEditingSkill(null);
            setSkForm({ code: '', name: '' });
            setSkDrawer(true);
          } else {
            setEditingPool(null);
            setPForm({ calendar_id: cals[0]?.id || '', shift_code: 'A', weekday: '', skill_id: skills[0]?.id || '', headcount: '1' });
            setPDrawer(true);
          }
        }}
      />

      <div className="flex border-b border-[var(--ln)] mb-3 gap-1">
        <button type="button" onClick={() => setTab('employees')} className={tabCls('employees')}>Employees ({employees.length})</button>
        <button type="button" onClick={() => setTab('skills')} className={tabCls('skills')}>Skills ({skills.length})</button>
        <button type="button" onClick={() => setTab('pools')} className={tabCls('pools')}>Pool headcount ({pools.length})</button>
      </div>

      {tab === 'employees' && (
        <DataTable
          rows={employees}
          loading={loading}
          filterText={search}
          exportFilename="employees.csv"
          emptyText="No employees yet. Add employees for Named mode or Supervisor assignments."
          onRowClick={(emp) => {
            setEditingEmployee(emp);
            setEForm({
              code: emp.code,
              name: emp.name,
              division_id: emp.division_id || '',
              department_id: emp.department_id || '',
              calendar_id: emp.calendar_id,
              hourly_cost_inr: paiseToInrInput(emp.hourly_cost_paise),
              phone: emp.phone || '',
              status: emp.status,
              is_supervisor: emp.is_supervisor,
              skills: (emp.skills || []).map((s) => ({ skill_id: s.skill_id, level: s.level })),
            });
            setErr('');
            setEDrawer(true);
          }}
          columns={[
            { key: 'code', label: 'Code', render: (r) => <span className="font-num font-medium">{r.code}</span> },
            { key: 'name', label: 'Name' },
            { key: 'department_name', label: 'Department', render: (r) => r.department_name || '—' },
            { key: 'calendar_name', label: 'Calendar' },
            { key: 'is_supervisor', label: 'Supervisor', render: (r) => (r.is_supervisor ? 'Yes' : 'No') },
            { key: 'skills', label: 'Skills', render: (r) => r.skills.map((s) => `${s.code}(L${s.level})`).join(', ') || '—', csvValue: (r) => r.skills.map((s) => `${s.code}(L${s.level})`).join('; ') },
            { key: 'status', label: 'Status' },
            { key: 'is_active', label: 'Active', render: (r) => <StatusTag active={r.is_active} />, csvValue: (r) => (r.is_active ? 'Active' : 'Inactive') },
          ]}
        />
      )}

      {tab === 'skills' && (
        <DataTable
          rows={skills}
          loading={loading}
          filterText={search}
          exportFilename="skills.csv"
          emptyText="No skills yet."
          onRowClick={(sk) => {
            setEditingSkill(sk);
            setSkForm({ code: sk.code, name: sk.name });
            setErr('');
            setSkDrawer(true);
          }}
          columns={[
            { key: 'code', label: 'Code', render: (r) => <span className="font-num font-medium">{r.code}</span> },
            { key: 'name', label: 'Name' },
            { key: 'is_active', label: 'Active', render: (r) => <StatusTag active={r.is_active} /> },
          ]}
        />
      )}

      {tab === 'pools' && (
        <DataTable
          rows={pools}
          loading={loading}
          filterText={search}
          exportFilename="pool_headcounts.csv"
          emptyText="No shift pool headcounts configured yet."
          onRowClick={(p) => {
            setEditingPool(p);
            setPForm({
              calendar_id: p.calendar_id,
              shift_code: p.shift_code,
              weekday: p.weekday === null ? '' : String(p.weekday),
              skill_id: p.skill_id,
              headcount: String(p.headcount),
            });
            setErr('');
            setPDrawer(true);
          }}
          columns={[
            { key: 'calendar_code', label: 'Calendar', render: (r) => <span className="font-num">{r.calendar_code}</span> },
            { key: 'shift_code', label: 'Shift' },
            { key: 'weekday', label: 'Weekday', render: (r) => (r.weekday === null ? 'Every day' : ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'][r.weekday]) },
            { key: 'skill_code', label: 'Skill', render: (r) => `${r.skill_code} — ${r.skill_name}` },
            { key: 'headcount', label: 'Headcount', align: 'right' },
            { key: 'is_active', label: 'Status', render: (r) => <StatusTag active={r.is_active} />, csvValue: (r) => (r.is_active ? 'Active' : 'Inactive') },
          ]}
        />
      )}

      <Drawer
        open={eDrawer}
        title={editingEmployee ? `Edit employee — ${editingEmployee.code}` : 'New employee'}
        onClose={() => setEDrawer(false)}
        footer={
          <>
            {editingEmployee && canEdit('masters_plant') && (
              <button
                type="button"
                onClick={async () => {
                  try {
                    await apiFetch(`/api/masters/employees/${editingEmployee.id}/toggle-active`, { method: 'POST', body: JSON.stringify({ is_active: !editingEmployee.is_active }) });
                    setEDrawer(false);
                    setEditingEmployee(null);
                    showToast(editingEmployee.is_active ? 'Employee deactivated.' : 'Employee reactivated.');
                    load();
                  } catch (ex) { setErr(ex instanceof Error ? ex.message : 'Action failed.'); }
                }}
                className={`${btnSecondaryCls} mr-auto text-[var(--bad)] border-[var(--bad)]`}
              >
                {editingEmployee.is_active ? 'Deactivate' : 'Reactivate'}
              </button>
            )}
            <button type="button" onClick={() => setEDrawer(false)} className={btnSecondaryCls}>Cancel</button>
            {canEdit('masters_plant') && <button type="submit" form="em-form" className={btnPrimaryCls}>Save</button>}
          </>
        }
      >
        <form id="em-form" onSubmit={saveEmployee} className="flex flex-col gap-3 text-xs">
          <div className="grid grid-cols-2 gap-3">
            <label className="flex flex-col gap-1"><span>Code</span><input required disabled={Boolean(editingEmployee)} value={eForm.code} onChange={(e) => setEForm((p) => ({ ...p, code: e.target.value.toUpperCase() }))} className={`${inputCls} font-num disabled:opacity-60`} /></label>
            <label className="flex flex-col gap-1"><span>Status</span><select value={eForm.status} onChange={(e) => setEForm((p) => ({ ...p, status: e.target.value }))} className={inputCls}>{EMPLOYEE_STATUSES.map((s) => <option key={s} value={s}>{s}</option>)}</select></label>
          </div>
          <label className="flex flex-col gap-1"><span>Name</span><input required value={eForm.name} onChange={(e) => setEForm((p) => ({ ...p, name: e.target.value }))} className={inputCls} /></label>
          <div className="grid grid-cols-2 gap-3">
            <label className="flex flex-col gap-1"><span>Division</span><select value={eForm.division_id} onChange={(e) => setEForm((p) => ({ ...p, division_id: e.target.value }))} className={inputCls}><option value="">Shared</option>{divisions.map((d) => <option key={d.id} value={d.id}>{d.code}</option>)}</select></label>
            <label className="flex flex-col gap-1"><span>Department</span><select value={eForm.department_id} onChange={(e) => setEForm((p) => ({ ...p, department_id: e.target.value }))} className={inputCls}><option value="">None</option>{depts.map((d) => <option key={d.id} value={d.id}>{d.code} — {d.name}</option>)}</select></label>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <label className="flex flex-col gap-1"><span>Calendar</span><select required value={eForm.calendar_id} onChange={(e) => setEForm((p) => ({ ...p, calendar_id: e.target.value }))} className={inputCls}><option value="">Select</option>{cals.map((c) => <option key={c.id} value={c.id}>{c.code} — {c.name}</option>)}</select></label>
            <label className="flex flex-col gap-1"><span>Hourly cost (INR)</span><input type="number" step="0.01" min={0} value={eForm.hourly_cost_inr} onChange={(e) => setEForm((p) => ({ ...p, hourly_cost_inr: e.target.value }))} className={`${inputCls} num`} /></label>
          </div>
          <label className="flex flex-col gap-1"><span>Phone</span><input value={eForm.phone} onChange={(e) => setEForm((p) => ({ ...p, phone: e.target.value }))} className={inputCls} /></label>

          <div className="space-y-1.5 border border-[var(--ln)] rounded p-2">
            <div className="flex items-center justify-between">
              <span className="font-semibold">Skills</span>
              <button
                type="button"
                onClick={() => setEForm((p) => ({ ...p, skills: [...p.skills, { skill_id: skills[0]?.id || '', level: 1 }] }))}
                className="inline-flex items-center gap-1 px-2 py-0.5 border border-[var(--ln)] rounded hover:bg-[var(--muted-bg)] cursor-pointer"
              >
                <Plus className="w-3 h-3" /> Add skill
              </button>
            </div>
            {eForm.skills.length === 0 ? (
              <div className="text-[var(--mu)]">No skills assigned.</div>
            ) : (
              eForm.skills.map((row, idx) => (
                <div key={idx} className="flex items-center gap-2">
                  <select
                    value={row.skill_id}
                    onChange={(e) => setEForm((p) => ({ ...p, skills: p.skills.map((s, i) => (i === idx ? { ...s, skill_id: e.target.value } : s)) }))}
                    className={`${inputCls} flex-1`}
                  >
                    <option value="">Select skill</option>
                    {skills.map((sk) => <option key={sk.id} value={sk.id}>{sk.code} — {sk.name}</option>)}
                  </select>
                  <select
                    value={String(row.level)}
                    onChange={(e) => setEForm((p) => ({ ...p, skills: p.skills.map((s, i) => (i === idx ? { ...s, level: Number(e.target.value) } : s)) }))}
                    className={`${inputCls} w-20`}
                  >
                    <option value="1">L1</option>
                    <option value="2">L2</option>
                    <option value="3">L3</option>
                  </select>
                  <button
                    type="button"
                    aria-label="Remove skill"
                    onClick={() => setEForm((p) => ({ ...p, skills: p.skills.filter((_, i) => i !== idx) }))}
                    className="p-1 text-[var(--bad)] cursor-pointer"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              ))
            )}
          </div>

          <label className="inline-flex items-center gap-2"><input type="checkbox" checked={eForm.is_supervisor} onChange={(e) => setEForm((p) => ({ ...p, is_supervisor: e.target.checked }))} /><span>Mark as Supervisor</span></label>
          {err && <p className="text-[var(--bad)] m-0">{err}</p>}
        </form>
      </Drawer>

      <Drawer
        open={skDrawer}
        title={editingSkill ? `Edit skill — ${editingSkill.code}` : 'New skill'}
        widthClass="max-w-md"
        onClose={() => setSkDrawer(false)}
        footer={
          <>
            {editingSkill && canEdit('masters_plant') && (
              <button
                type="button"
                onClick={async () => {
                  try {
                    await apiFetch(`/api/masters/skills/${editingSkill.id}/toggle-active`, { method: 'POST', body: JSON.stringify({ is_active: !editingSkill.is_active }) });
                    setSkDrawer(false);
                    setEditingSkill(null);
                    showToast(editingSkill.is_active ? 'Skill deactivated.' : 'Skill reactivated.');
                    load();
                  } catch (ex) { setErr(ex instanceof Error ? ex.message : 'Action failed.'); }
                }}
                className={`${btnSecondaryCls} mr-auto text-[var(--bad)] border-[var(--bad)]`}
              >
                {editingSkill.is_active ? 'Deactivate' : 'Reactivate'}
              </button>
            )}
            <button type="button" onClick={() => setSkDrawer(false)} className={btnSecondaryCls}>Cancel</button>
            {canEdit('masters_plant') && <button type="submit" form="sk-form" className={btnPrimaryCls}>Save</button>}
          </>
        }
      >
        <form id="sk-form" onSubmit={saveSkill} className="flex flex-col gap-3 text-xs">
          <label className="flex flex-col gap-1"><span>Code</span><input required disabled={Boolean(editingSkill)} value={skForm.code} onChange={(e) => setSkForm((p) => ({ ...p, code: e.target.value.toUpperCase() }))} className={`${inputCls} font-num disabled:opacity-60`} /></label>
          <label className="flex flex-col gap-1"><span>Name</span><input required value={skForm.name} onChange={(e) => setSkForm((p) => ({ ...p, name: e.target.value }))} className={inputCls} /></label>
          {err && <p className="text-[var(--bad)] m-0">{err}</p>}
        </form>
      </Drawer>

      <Drawer
        open={pDrawer}
        title={editingPool ? `Edit pool headcount — ${editingPool.calendar_code}/${editingPool.shift_code}` : 'Set pool headcount'}
        widthClass="max-w-md"
        onClose={() => setPDrawer(false)}
        footer={
          <>
            {editingPool && canEdit('masters_plant') && (
              <button
                type="button"
                onClick={async () => {
                  try {
                    await apiFetch(`/api/masters/pool-headcounts/${editingPool.id}/toggle-active`, { method: 'POST', body: JSON.stringify({ is_active: !editingPool.is_active }) });
                    setPDrawer(false);
                    setEditingPool(null);
                    showToast(editingPool.is_active ? 'Pool headcount deactivated.' : 'Pool headcount reactivated.');
                    load();
                  } catch (ex) { setErr(ex instanceof Error ? ex.message : 'Action failed.'); }
                }}
                className={`${btnSecondaryCls} mr-auto text-[var(--bad)] border-[var(--bad)]`}
              >
                {editingPool.is_active ? 'Deactivate' : 'Reactivate'}
              </button>
            )}
            <button type="button" onClick={() => setPDrawer(false)} className={btnSecondaryCls}>Cancel</button>
            {canEdit('masters_plant') && <button type="submit" form="p-form" className={btnPrimaryCls}>Save</button>}
          </>
        }
      >
        <form id="p-form" onSubmit={savePool} className="flex flex-col gap-3 text-xs">
          <label className="flex flex-col gap-1"><span>Calendar</span><select required disabled={Boolean(editingPool)} value={pForm.calendar_id} onChange={(e) => setPForm((p) => ({ ...p, calendar_id: e.target.value }))} className={`${inputCls} disabled:opacity-60`}><option value="">Select</option>{cals.map((c) => <option key={c.id} value={c.id}>{c.code} — {c.name}</option>)}</select></label>
          <div className="grid grid-cols-2 gap-3">
            <label className="flex flex-col gap-1"><span>Shift code</span><input required disabled={Boolean(editingPool)} value={pForm.shift_code} onChange={(e) => setPForm((p) => ({ ...p, shift_code: e.target.value.toUpperCase() }))} className={`${inputCls} font-num disabled:opacity-60`} /></label>
            <label className="flex flex-col gap-1"><span>Weekday (blank = all)</span><select disabled={Boolean(editingPool)} value={pForm.weekday} onChange={(e) => setPForm((p) => ({ ...p, weekday: e.target.value }))} className={`${inputCls} disabled:opacity-60`}><option value="">Every day</option>{['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].map((d, i) => <option key={d} value={i}>{d}</option>)}</select></label>
          </div>
          <label className="flex flex-col gap-1"><span>Skill</span><select required disabled={Boolean(editingPool)} value={pForm.skill_id} onChange={(e) => setPForm((p) => ({ ...p, skill_id: e.target.value }))} className={`${inputCls} disabled:opacity-60`}><option value="">Select</option>{skills.map((s) => <option key={s.id} value={s.id}>{s.code} — {s.name}</option>)}</select></label>
          <label className="flex flex-col gap-1"><span>Headcount</span><input type="number" min={0} required value={pForm.headcount} onChange={(e) => setPForm((p) => ({ ...p, headcount: e.target.value }))} className={`${inputCls} num`} /></label>
          {err && <p className="text-[var(--bad)] m-0">{err}</p>}
        </form>
      </Drawer>
    </div>
  );
}

// ============================================================
// Stock & Expected Purchase Receipts Page (4.8)
// ============================================================
export function StockPage() {
  const { canEdit, showToast } = useAuth();
  const [tab, setTab] = useState<'stock' | 'po'>('stock');
  const [balances, setBalances] = useState<{ id: string; item_id: string; item_code: string; item_name: string; uom: string; store: string; on_hand_qty: number; avg_cost_paise: number; open_po_count: number; as_of: string }[]>([]);
  const [pos, setPos] = useState<{ id: string; item_id: string; item_code: string; item_name: string; uom: string; po_no: string; supplier: string; qty: number; expected_date: string; status: string; is_active: boolean }[]>([]);
  const [items, setItems] = useState<Item[]>([]);
  const [loading, setLoading] = useState(true);
  const [showInactive, setShowInactive] = useState(false);
  const [search, setSearch] = useState('');
  const [editingStock, setEditingStock] = useState<(typeof balances)[number] | null>(null);
  const [stDrawer, setStDrawer] = useState(false);
  const [editingPo, setEditingPo] = useState<(typeof pos)[number] | null>(null);
  const [poDrawer, setPoDrawer] = useState(false);
  const [stForm, setStForm] = useState({ item_id: '', store: '', on_hand_qty: '0', avg_cost_inr: '0' });
  const [poForm, setPoForm] = useState({ item_id: '', po_no: '', supplier: '', qty: '1', expected_date: '', status: 'Open' });
  const [err, setErr] = useState('');

  const load = useCallback(() => {
    setLoading(true);
    Promise.all([
      apiFetch<{ balances: typeof balances; purchase_receipts: typeof pos }>(`/api/masters/stock?show_inactive=${showInactive}`),
      apiFetch<{ items: Item[] }>('/api/masters/items'),
    ])
      .then(([s, it]) => { setBalances(s.balances); setPos(s.purchase_receipts); setItems(it.items); })
      .catch((e) => showToast(e.message, 'error'))
      .finally(() => setLoading(false));
  }, [showInactive, showToast]);

  useEffect(() => { load(); }, [load]);

  const tabCls = (t: typeof tab) =>
    `px-3 py-1.5 text-xs font-medium border-b-2 cursor-pointer whitespace-nowrap ${
      tab === t ? 'border-[var(--ac)] text-[var(--ink)]' : 'border-transparent text-[var(--mu)] hover:text-[var(--ink)]'
    }`;

  const saveStock = async (e: React.FormEvent) => {
    e.preventDefault();
    setErr('');
    try {
      await apiFetch('/api/masters/stock', {
        method: 'POST',
        body: JSON.stringify({ item_id: stForm.item_id, store: stForm.store, on_hand_qty: Number(stForm.on_hand_qty), avg_cost_paise: inrToPaise(stForm.avg_cost_inr) }),
      });
      setStDrawer(false);
      setEditingStock(null);
      showToast('Stock balance updated.');
      load();
    } catch (ex) { setErr(ex instanceof Error ? ex.message : 'Save failed.'); }
  };

  const savePo = async (e: React.FormEvent) => {
    e.preventDefault();
    setErr('');
    try {
      if (editingPo) {
        await apiFetch(`/api/masters/purchase-receipts/${editingPo.id}`, {
          method: 'PATCH',
          body: JSON.stringify({ supplier: poForm.supplier, qty: Number(poForm.qty), expected_date: poForm.expected_date, status: poForm.status }),
        });
        showToast('Purchase receipt updated.');
      } else {
        await apiFetch('/api/masters/purchase-receipts', {
          method: 'POST',
          body: JSON.stringify({ ...poForm, qty: Number(poForm.qty) }),
        });
        showToast('Purchase receipt added.');
      }
      setPoDrawer(false);
      setEditingPo(null);
      load();
    } catch (ex) { setErr(ex instanceof Error ? ex.message : 'Save failed.'); }
  };

  return (
    <div>
      <PageToolbar
        title="Stock & Purchases"
        search={search}
        onSearch={setSearch}
        showInactive={showInactive}
        onToggleInactive={setShowInactive}
        canAdd={tab === 'stock' ? canEdit('stock_adjust') : canEdit('purchase_process')}
        addLabel={tab === 'stock' ? 'Set stock balance' : 'Add expected PO'}
        onAdd={() => {
          setErr('');
          if (tab === 'stock') {
            setEditingStock(null);
            setStForm({ item_id: items[0]?.id || '', store: '', on_hand_qty: '0', avg_cost_inr: '0' });
            setStDrawer(true);
          } else {
            setEditingPo(null);
            setPoForm({ item_id: items[0]?.id || '', po_no: '', supplier: '', qty: '1', expected_date: '', status: 'Open' });
            setPoDrawer(true);
          }
        }}
      />

      <div className="flex border-b border-[var(--ln)] mb-3 gap-1">
        <button type="button" onClick={() => setTab('stock')} className={tabCls('stock')}>Stock balances ({balances.length})</button>
        <button type="button" onClick={() => setTab('po')} className={tabCls('po')}>Expected purchase receipts ({pos.length})</button>
      </div>

      {tab === 'stock' ? (
        <DataTable
          rows={balances}
          loading={loading}
          filterText={search}
          exportFilename="stock_balances.csv"
          emptyText="No stock balances yet. Add balances or import Level 6 template."
          onRowClick={(b) => {
            setEditingStock(b);
            setStForm({
              item_id: b.item_id,
              store: b.store,
              on_hand_qty: String(b.on_hand_qty),
              avg_cost_inr: paiseToInrInput(b.avg_cost_paise),
            });
            setErr('');
            setStDrawer(true);
          }}
          columns={[
            { key: 'item_code', label: 'Item', render: (r) => <span className="font-num font-medium">{r.item_code}</span> },
            { key: 'item_name', label: 'Name' },
            { key: 'store', label: 'Store' },
            { key: 'on_hand_qty', label: 'On hand', align: 'right' },
            { key: 'uom', label: 'UOM' },
            { key: 'avg_cost_paise', label: 'Avg cost', align: 'right', render: (r) => formatPaiseToInr(r.avg_cost_paise), csvValue: (r) => Number(r.avg_cost_paise || 0) / 100 },
            { key: 'open_po_count', label: 'Open POs', align: 'right' },
            { key: 'as_of', label: 'As of (IST)', render: (r) => formatIstDateTime(r.as_of) },
          ]}
        />
      ) : (
        <DataTable
          rows={pos}
          loading={loading}
          filterText={search}
          exportFilename="purchase_receipts.csv"
          emptyText="No expected purchase receipts recorded."
          onRowClick={(p) => {
            setEditingPo(p);
            setPoForm({
              item_id: p.item_id,
              po_no: p.po_no,
              supplier: p.supplier,
              qty: String(p.qty),
              expected_date: String(p.expected_date).slice(0, 10),
              status: p.status,
            });
            setErr('');
            setPoDrawer(true);
          }}
          columns={[
            { key: 'po_no', label: 'PO no', render: (r) => <span className="font-num font-medium">{r.po_no}</span> },
            { key: 'item_code', label: 'Item', render: (r) => <span className="font-num">{r.item_code}</span> },
            { key: 'supplier', label: 'Supplier' },
            { key: 'qty', label: 'Qty', align: 'right' },
            { key: 'uom', label: 'UOM' },
            { key: 'expected_date', label: 'Expected date', render: (r) => String(r.expected_date).slice(0, 10) },
            { key: 'status', label: 'Status' },
            { key: 'is_active', label: 'Active', render: (r) => <StatusTag active={r.is_active} />, csvValue: (r) => (r.is_active ? 'Active' : 'Inactive') },
          ]}
        />
      )}

      <Drawer
        open={stDrawer}
        title={editingStock ? `Edit stock balance — ${editingStock.item_code} (${editingStock.store})` : 'Set stock balance'}
        widthClass="max-w-md"
        onClose={() => setStDrawer(false)}
        footer={
          <>
            <button type="button" onClick={() => setStDrawer(false)} className={btnSecondaryCls}>Cancel</button>
            {canEdit('stock_adjust') && <button type="submit" form="st-form" className={btnPrimaryCls}>Save</button>}
          </>
        }
      >
        <form id="st-form" onSubmit={saveStock} className="flex flex-col gap-3 text-xs">
          <label className="flex flex-col gap-1"><span>Item</span><select required disabled={Boolean(editingStock)} value={stForm.item_id} onChange={(e) => setStForm((p) => ({ ...p, item_id: e.target.value }))} className={`${inputCls} disabled:opacity-60`}><option value="">Select</option>{items.map((it) => <option key={it.id} value={it.id}>{it.code} — {it.name}</option>)}</select></label>
          <label className="flex flex-col gap-1"><span>Store</span><input required disabled={Boolean(editingStock)} value={stForm.store} onChange={(e) => setStForm((p) => ({ ...p, store: e.target.value }))} className={`${inputCls} disabled:opacity-60`} /></label>
          <div className="grid grid-cols-2 gap-3">
            <label className="flex flex-col gap-1"><span>On-hand qty</span><input type="number" step="0.001" min={0} required value={stForm.on_hand_qty} onChange={(e) => setStForm((p) => ({ ...p, on_hand_qty: e.target.value }))} className={`${inputCls} num`} /></label>
            <label className="flex flex-col gap-1"><span>Avg cost (INR)</span><input type="number" step="0.01" min={0} value={stForm.avg_cost_inr} onChange={(e) => setStForm((p) => ({ ...p, avg_cost_inr: e.target.value }))} className={`${inputCls} num`} /></label>
          </div>
          {err && <p className="text-[var(--bad)] m-0">{err}</p>}
        </form>
      </Drawer>

      <Drawer
        open={poDrawer}
        title={editingPo ? `Edit purchase receipt — ${editingPo.po_no}` : 'Add expected purchase receipt'}
        widthClass="max-w-md"
        onClose={() => setPoDrawer(false)}
        footer={
          <>
            {editingPo && canEdit('purchase_process') && (
              <button
                type="button"
                onClick={async () => {
                  try {
                    await apiFetch(`/api/masters/purchase-receipts/${editingPo.id}/toggle-active`, { method: 'POST', body: JSON.stringify({ is_active: !editingPo.is_active }) });
                    setPoDrawer(false);
                    setEditingPo(null);
                    showToast(editingPo.is_active ? 'Purchase receipt deactivated.' : 'Purchase receipt reactivated.');
                    load();
                  } catch (ex) { setErr(ex instanceof Error ? ex.message : 'Action failed.'); }
                }}
                className={`${btnSecondaryCls} mr-auto text-[var(--bad)] border-[var(--bad)]`}
              >
                {editingPo.is_active ? 'Deactivate' : 'Reactivate'}
              </button>
            )}
            <button type="button" onClick={() => setPoDrawer(false)} className={btnSecondaryCls}>Cancel</button>
            {canEdit('purchase_process') && <button type="submit" form="po-form" className={btnPrimaryCls}>Save</button>}
          </>
        }
      >
        <form id="po-form" onSubmit={savePo} className="flex flex-col gap-3 text-xs">
          <label className="flex flex-col gap-1"><span>Item</span><select required disabled={Boolean(editingPo)} value={poForm.item_id} onChange={(e) => setPoForm((p) => ({ ...p, item_id: e.target.value }))} className={`${inputCls} disabled:opacity-60`}><option value="">Select</option>{items.map((it) => <option key={it.id} value={it.id}>{it.code} — {it.name}</option>)}</select></label>
          <div className="grid grid-cols-2 gap-3">
            <label className="flex flex-col gap-1"><span>PO no</span><input required disabled={Boolean(editingPo)} value={poForm.po_no} onChange={(e) => setPoForm((p) => ({ ...p, po_no: e.target.value }))} className={`${inputCls} font-num disabled:opacity-60`} /></label>
            <label className="flex flex-col gap-1"><span>Status</span><select value={poForm.status} onChange={(e) => setPoForm((p) => ({ ...p, status: e.target.value }))} className={inputCls}>{PO_STATUSES.map((s) => <option key={s} value={s}>{s}</option>)}</select></label>
          </div>
          <label className="flex flex-col gap-1"><span>Supplier</span><input required value={poForm.supplier} onChange={(e) => setPoForm((p) => ({ ...p, supplier: e.target.value }))} className={inputCls} /></label>
          <div className="grid grid-cols-2 gap-3">
            <label className="flex flex-col gap-1"><span>Qty</span><input type="number" step="0.001" min={0.001} required value={poForm.qty} onChange={(e) => setPoForm((p) => ({ ...p, qty: e.target.value }))} className={`${inputCls} num`} /></label>
            <label className="flex flex-col gap-1"><span>Expected date</span><input type="date" required value={poForm.expected_date} onChange={(e) => setPoForm((p) => ({ ...p, expected_date: e.target.value }))} className={inputCls} /></label>
          </div>
          {err && <p className="text-[var(--bad)] m-0">{err}</p>}
        </form>
      </Drawer>
    </div>
  );
}
