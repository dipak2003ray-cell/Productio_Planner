import { useCallback, useEffect, useState } from 'react';
import { RefreshCw, Play, Pause, CheckCircle2, AlertTriangle, RotateCcw, Globe } from 'lucide-react';
import { apiFetch, ApiError, formatIstDateTime } from '../lib/api';
import { useAuth } from '../context/AuthContext';
import { Drawer } from '../components/Drawer';
import type { FloorJobCard, FloorMyJobsResponse } from '../shared/apiTypes';
import {
  formatFloorTemplate,
  getFloorStrings,
  translateFloorApiError,
  type OperatorLang,
} from '../shared/floorI18n';

const PAUSE_REASONS = [
  'Breakdown',
  'No material',
  'Tool change',
  'Break',
  'Waiting for operator',
  'Quality check',
  'Other',
] as const;

const PROBLEM_TYPES = [
  'Machine breakdown',
  'Material missing',
  'Quality issue',
  'Need help',
] as const;

type PendingRetryAction = (() => Promise<void>) | null;

export function FloorPage() {
  const { user, canEdit, showToast, setOperatorLanguage } = useAuth();
  const lang: OperatorLang = (user?.operator_language as OperatorLang) || 'en';
  const t = getFloorStrings(lang);

  const [range, setRange] = useState<'today' | 'next_shift'>('today');
  const [data, setData] = useState<FloorMyJobsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [networkError, setNetworkError] = useState<string | null>(null);
  const [retryAction, setRetryAction] = useState<PendingRetryAction>(null);

  // Dialog states
  const [pauseCard, setPauseCard] = useState<FloorJobCard | null>(null);
  const [pauseReason, setPauseReason] = useState<string>('Breakdown');
  const [pauseNote, setPauseNote] = useState('');

  const [qtyCard, setQtyCard] = useState<FloorJobCard | null>(null);
  const [qtyDoneVal, setQtyDoneVal] = useState('');
  const [qtyScrapVal, setQtyScrapVal] = useState('0');
  const [qtyNote, setQtyNote] = useState('');

  const [completeCard, setCompleteCard] = useState<FloorJobCard | null>(null);
  const [completeDoneVal, setCompleteDoneVal] = useState('');
  const [completeScrapVal, setCompleteScrapVal] = useState('0');
  const [completeNote, setCompleteNote] = useState('');
  const [confirmShortOpen, setConfirmShortOpen] = useState(false);

  const [problemCard, setProblemCard] = useState<FloorJobCard | null>(null);
  const [problemType, setProblemType] = useState<(typeof PROBLEM_TYPES)[number]>('Machine breakdown');
  const [problemStopped, setProblemStopped] = useState(true);
  const [problemNote, setProblemNote] = useState('');

  const handleActionError = useCallback(
    (err: unknown, retryFn: () => Promise<void>) => {
      if (err instanceof ApiError) {
        const msg = translateFloorApiError(lang, err.code, err.message);
        showToast(msg, 'error');
      } else {
        setNetworkError(t.networkBanner);
        setRetryAction(() => retryFn);
      }
    },
    [lang, showToast, t.networkBanner],
  );

  const load = useCallback(
    async (targetRange = range) => {
      setLoading(true);
      setNetworkError(null);
      try {
        const res = await apiFetch<FloorMyJobsResponse>(`/api/floor/my-jobs?range=${targetRange}`);
        setData(res);
      } catch (err) {
        handleActionError(err, () => load(targetRange));
      } finally {
        setLoading(false);
      }
    },
    [range, handleActionError],
  );

  useEffect(() => {
    load(range);
  }, [range]);

  const handleLanguageChange = async (nextLang: OperatorLang) => {
    try {
      await setOperatorLanguage(nextLang);
    } catch (err) {
      handleActionError(err, () => handleLanguageChange(nextLang));
    }
  };

  const handleStart = async (card: FloorJobCard) => {
    const exec = async () => {
      setNetworkError(null);
      try {
        await apiFetch(`/api/operations/${card.operation_id}/start`, {
          method: 'POST',
          body: JSON.stringify({}),
        });
        showToast(t.opStartedToast);
        await load(range);
      } catch (err) {
        handleActionError(err, exec);
      }
    };
    await exec();
  };

  const handleResume = async (card: FloorJobCard) => {
    const exec = async () => {
      setNetworkError(null);
      try {
        await apiFetch(`/api/operations/${card.operation_id}/resume`, {
          method: 'POST',
          body: JSON.stringify({}),
        });
        showToast(t.opResumedToast);
        await load(range);
      } catch (err) {
        handleActionError(err, exec);
      }
    };
    await exec();
  };

  const submitPause = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!pauseCard) return;
    const card = pauseCard;
    const exec = async () => {
      setNetworkError(null);
      try {
        await apiFetch(`/api/operations/${card.operation_id}/pause`, {
          method: 'POST',
          body: JSON.stringify({ reason: pauseReason, note: pauseNote.trim() || undefined }),
        });
        setPauseCard(null);
        setPauseNote('');
        showToast(t.opPausedToast);
        await load(range);
      } catch (err) {
        handleActionError(err, exec);
      }
    };
    await exec();
  };

  const submitUpdateQty = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!qtyCard) return;
    const card = qtyCard;
    const qDone = Number(qtyDoneVal);
    const qScrap = Number(qtyScrapVal || 0);
    if (!(qDone >= 0) || qScrap < 0 || qScrap > qDone) {
      showToast(t.apiErrors.invalid_qty, 'error');
      return;
    }
    const exec = async () => {
      setNetworkError(null);
      try {
        await apiFetch(`/api/operations/${card.operation_id}/progress`, {
          method: 'POST',
          body: JSON.stringify({
            event: 'quantity_update',
            qty_done: qDone,
            qty_scrap: qScrap,
            note: qtyNote.trim() || undefined,
          }),
        });
        setQtyCard(null);
        setQtyNote('');
        showToast(t.qtyUpdatedToast);
        await load(range);
      } catch (err) {
        handleActionError(err, exec);
      }
    };
    await exec();
  };

  const submitComplete = async (closeShort: boolean) => {
    if (!completeCard) return;
    const card = completeCard;
    const qDone = Number(completeDoneVal);
    const qScrap = Number(completeScrapVal || 0);
    if (!(qDone > 0) || qScrap < 0 || qScrap > qDone) {
      showToast(t.apiErrors.invalid_qty, 'error');
      return;
    }
    const exec = async () => {
      setNetworkError(null);
      try {
        const res = await apiFetch<{
          completed: boolean;
          status: string;
          next_operation: { name: string; machine_name: string | null } | null;
        }>(`/api/operations/${card.operation_id}/complete`, {
          method: 'POST',
          body: JSON.stringify({
            qty_done: qDone,
            qty_scrap: qScrap,
            note: completeNote.trim() || undefined,
            close_short: closeShort,
          }),
        });
        setConfirmShortOpen(false);
        setCompleteCard(null);
        setCompleteNote('');
        if (res.completed) {
          if (res.next_operation) {
            showToast(
              formatFloorTemplate(t.stepCompletedNext, {
                nextOp: res.next_operation.name,
                machine: res.next_operation.machine_name || '—',
              }),
            );
          } else {
            showToast(t.stepCompletedFinal);
          }
        } else {
          showToast(t.qtyUpdatedToast);
        }
        await load(range);
      } catch (err) {
        handleActionError(err, exec);
      }
    };
    await exec();
  };

  const submitProblem = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!problemCard) return;
    const card = problemCard;
    const exec = async () => {
      setNetworkError(null);
      try {
        await apiFetch(`/api/operations/${card.operation_id}/problem`, {
          method: 'POST',
          body: JSON.stringify({
            type: problemType,
            machine_stopped: problemType === 'Machine breakdown' ? problemStopped : false,
            note: problemNote.trim() || undefined,
          }),
        });
        setProblemCard(null);
        setProblemNote('');
        showToast(t.problemSentToast);
        await load(range);
      } catch (err) {
        handleActionError(err, exec);
      }
    };
    await exec();
  };

  const canAct = canEdit('quantity_update') || canEdit('operator_floor');
  const completeShortDiff = completeCard
    ? Math.max(0, Math.round((completeCard.batch_qty - (Number(completeDoneVal) || 0)) * 1000) / 1000)
    : 0;

  return (
    <div className="font-floor max-w-2xl w-full mx-auto flex flex-col gap-3 pb-[72px] overflow-x-hidden">
      {/* Header bar optimised for 360px phones */}
      <div className="bg-[var(--sf)] border border-[var(--ln)] rounded-md p-3 flex flex-col gap-2.5">
        <div className="flex items-center justify-between gap-2">
          <div className="min-w-0">
            <h1 className="text-base font-bold m-0 truncate">{data?.employee?.name || user?.name || t.title}</h1>
            <div className="text-xs text-[var(--mu)] tabular-nums">{data?.today || '—'}</div>
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            <label className="inline-flex items-center gap-1 border border-[var(--ln)] rounded px-2 min-h-[48px] bg-[var(--sf-2)]">
              <Globe className="w-4 h-4 text-[var(--mu)] shrink-0" />
              <select
                aria-label={t.languageLabel}
                value={lang}
                onChange={(e) => handleLanguageChange(e.target.value as OperatorLang)}
                className="bg-transparent text-xs font-semibold outline-none cursor-pointer min-h-[44px]"
              >
                <option value="en">EN</option>
                <option value="hi">हिन्दी</option>
                <option value="bn">বাংলা</option>
              </select>
            </label>
            <button
              type="button"
              onClick={() => load(range)}
              aria-label={t.refresh}
              className="min-h-[48px] px-3 border border-[var(--ln)] rounded bg-[var(--sf)] hover:bg-[var(--muted-bg)] inline-flex items-center gap-1.5 text-xs font-semibold cursor-pointer"
            >
              <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
              <span className="hidden sm:inline">{t.refresh}</span>
            </button>
          </div>
        </div>

        {/* Today / Next shift segmented control */}
        <div className="grid grid-cols-2 border border-[var(--ln)] rounded overflow-hidden">
          <button
            type="button"
            onClick={() => setRange('today')}
            className={`min-h-[48px] px-3 text-sm font-semibold cursor-pointer ${
              range === 'today' ? 'bg-[var(--ac)] text-[var(--ac-ink)]' : 'bg-[var(--sf-2)] text-[var(--ink)]'
            }`}
          >
            {t.today}
          </button>
          <button
            type="button"
            onClick={() => setRange('next_shift')}
            className={`min-h-[48px] px-3 text-sm font-semibold cursor-pointer ${
              range === 'next_shift' ? 'bg-[var(--ac)] text-[var(--ac-ink)]' : 'bg-[var(--sf-2)] text-[var(--ink)]'
            }`}
          >
            {t.nextShift}
          </button>
        </div>
      </div>

      {/* Offline / Connection error banner */}
      {networkError && (
        <div
          role="alert"
          className="bg-[var(--bad-bg)] border border-[var(--bad)] text-[var(--bad)] rounded-md p-3 flex items-center justify-between gap-2 text-xs font-semibold"
        >
          <span>{networkError}</span>
          {retryAction && (
            <button
              type="button"
              onClick={() => {
                const fn = retryAction;
                setRetryAction(null);
                fn();
              }}
              className="min-h-[48px] px-3 rounded bg-[var(--bad)] text-white font-semibold inline-flex items-center gap-1 cursor-pointer shrink-0"
            >
              <RotateCcw className="w-4 h-4" />
              {t.retry}
            </button>
          )}
        </div>
      )}

      {/* Content */}
      {data && !data.employee && user?.role === 'Operator' ? (
        <div className="bg-[var(--warn-bg)] border border-[var(--warn)] text-[var(--warn)] rounded-md p-4 text-sm font-medium">
          {t.noEmployeeLinked}
        </div>
      ) : loading && !data ? (
        <div className="bg-[var(--sf)] border border-[var(--ln)] rounded-md p-6 text-center text-sm text-[var(--mu)]">
          {t.loading}
        </div>
      ) : !data || data.items.length === 0 ? (
        <div className="bg-[var(--sf)] border border-[var(--ln)] rounded-md p-6 text-center text-sm text-[var(--mu)]">
          {range === 'today' ? t.noJobsToday : t.noJobsNextShift}
        </div>
      ) : (
        <div className="flex flex-col gap-3">
          {data.items.map((card) => {
            const isCompleted = card.status === 'Completed';
            const isRunning = card.status === 'Running';
            const isPaused = card.status === 'Paused';
            const isReady = card.status === 'Scheduled' || card.status === 'Ready';

            const matLabel =
              card.material_state === 'ready'
                ? t.materialReady
                : card.material_state === 'expected'
                  ? `${t.materialExpected} ${card.material_expected_date || ''}`.trim()
                  : t.waitingForMaterial;

            const matClass =
              card.material_state === 'ready'
                ? 'bg-[var(--ok-bg)] text-[var(--ok)] border-[var(--ok)]'
                : card.material_state === 'expected'
                  ? 'bg-[var(--warn-bg)] text-[var(--warn)] border-[var(--warn)]'
                  : 'bg-[var(--bad-bg)] text-[var(--bad)] border-[var(--bad)]';

            let startDisabledText = '';
            if (isReady && !card.can_start) {
              if (card.blocked_code === 'waiting_for_material') {
                startDisabledText = t.waitingForMaterial;
              } else if (card.blocked_code === 'transfer_lot_waiting' && card.blocked_params) {
                startDisabledText = formatFloorTemplate(t.waitingForUnits, {
                  n: card.blocked_params.n ?? '',
                  step: card.blocked_params.step ?? '',
                });
              } else {
                startDisabledText = t.previousNotFinished;
              }
            }

            return (
              <section
                key={card.operation_id}
                className={`border border-[var(--ln)] rounded-md p-3.5 flex flex-col gap-2.5 ${
                  isCompleted ? 'bg-[var(--sf-2)] opacity-70' : 'bg-[var(--sf)]'
                }`}
              >
                {/* Operation + Machine (large) */}
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="text-base font-bold leading-snug">{card.operation_name}</div>
                    <div className="text-sm font-semibold text-[var(--ac)] font-num">
                      {card.machine_name || card.machine_code || '—'}
                    </div>
                  </div>
                  <span className="px-2 py-1 text-xs font-semibold rounded bg-[var(--muted-bg)] shrink-0">
                    {t.statuses[card.status] || card.status}
                  </span>
                </div>

                {/* Details */}
                <div className="grid grid-cols-2 gap-x-3 gap-y-1 text-xs">
                  <div>
                    <span className="text-[var(--mu)]">{t.order}: </span>
                    <strong className="font-num">{card.order_no}</strong>
                  </div>
                  <div>
                    <span className="text-[var(--mu)]">{t.batch}: </span>
                    <span className="font-num">{card.batch_code}</span>
                  </div>
                  <div className="col-span-2 truncate">
                    <span className="text-[var(--mu)]">{t.customer}: </span>
                    <span>{card.customer_name}</span>
                  </div>
                  <div className="col-span-2 truncate">
                    <span className="text-[var(--mu)]">{t.item}: </span>
                    <span>{card.item_code} · {card.item_name}</span>
                  </div>
                  <div>
                    <span className="text-[var(--mu)]">{t.qty}: </span>
                    <strong className="tabular-nums">{card.qty_done} / {card.batch_qty} {card.uom}</strong>
                  </div>
                  <div className="tabular-nums">
                    <span className="text-[var(--mu)]">{t.planned}: </span>
                    <span>
                      {card.planned_start ? formatIstDateTime(card.planned_start).slice(-5) : '—'}
                      –
                      {card.planned_end ? formatIstDateTime(card.planned_end).slice(-5) : '—'}
                    </span>
                  </div>
                  {card.operators_needed > 1 && card.co_workers.length > 0 && (
                    <div className="col-span-2">
                      <span className="text-[var(--mu)]">{t.coWorkers}: </span>
                      <span>{card.co_workers.map((c) => c.name).join(', ')}</span>
                    </div>
                  )}
                </div>

                {/* Material line */}
                <div className={`px-2.5 py-1.5 rounded border text-xs font-semibold w-fit ${matClass}`}>
                  {matLabel}
                </div>

                {/* Card actions (minimum 48px height, Section 16.2) */}
                {isCompleted ? (
                  <div className="text-xs font-semibold text-[var(--mu)] pt-1">
                    {t.doneAt} {formatIstDateTime(card.actual_end)}
                  </div>
                ) : (
                  canAct && (
                    <div className="flex flex-col gap-2 pt-1">
                      {isReady && (
                        <button
                          type="button"
                          disabled={!card.can_start}
                          onClick={() => handleStart(card)}
                          className={`w-full min-h-[48px] px-4 rounded text-sm font-bold inline-flex items-center justify-center gap-2 ${
                            card.can_start
                              ? 'bg-[var(--ac)] text-[var(--ac-ink)] cursor-pointer'
                              : 'bg-[var(--muted-bg)] text-[var(--bad)] border border-[var(--ln)] cursor-not-allowed'
                          }`}
                        >
                          <Play className="w-4 h-4 shrink-0" />
                          <span>{card.can_start ? t.start : startDisabledText}</span>
                        </button>
                      )}

                      {isRunning && (
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                          <button
                            type="button"
                            onClick={() => {
                              setPauseCard(card);
                              setPauseReason('Breakdown');
                              setPauseNote('');
                            }}
                            className="min-h-[48px] px-3 rounded border border-[var(--warn)] bg-[var(--warn-bg)] text-[var(--warn)] text-sm font-bold inline-flex items-center justify-center gap-1.5 cursor-pointer"
                          >
                            <Pause className="w-4 h-4" />
                            {t.pause}
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              setCompleteCard(card);
                              setCompleteDoneVal(String(card.batch_qty));
                              setCompleteScrapVal(String(card.qty_scrap || 0));
                              setCompleteNote('');
                              setConfirmShortOpen(false);
                            }}
                            className="min-h-[48px] px-3 rounded bg-[var(--ok)] text-white text-sm font-bold inline-flex items-center justify-center gap-1.5 cursor-pointer"
                          >
                            <CheckCircle2 className="w-4 h-4" />
                            {t.complete}
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              setQtyCard(card);
                              setQtyDoneVal(String(card.qty_done || 0));
                              setQtyScrapVal(String(card.qty_scrap || 0));
                              setQtyNote('');
                            }}
                            className="min-h-[48px] px-3 rounded border border-[var(--ln)] bg-[var(--sf-2)] text-sm font-semibold inline-flex items-center justify-center cursor-pointer"
                          >
                            {t.updateQty}
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              setProblemCard(card);
                              setProblemType('Machine breakdown');
                              setProblemStopped(true);
                              setProblemNote('');
                            }}
                            className="min-h-[48px] px-3 rounded border border-[var(--bad)] bg-[var(--bad-bg)] text-[var(--bad)] text-sm font-semibold inline-flex items-center justify-center gap-1.5 cursor-pointer"
                          >
                            <AlertTriangle className="w-4 h-4" />
                            {t.reportProblem}
                          </button>
                        </div>
                      )}

                      {isPaused && (
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                          <button
                            type="button"
                            onClick={() => handleResume(card)}
                            className="min-h-[48px] px-3 rounded bg-[var(--ac)] text-[var(--ac-ink)] text-sm font-bold inline-flex items-center justify-center gap-1.5 cursor-pointer"
                          >
                            <Play className="w-4 h-4" />
                            {t.resume}
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              setCompleteCard(card);
                              setCompleteDoneVal(String(card.batch_qty));
                              setCompleteScrapVal(String(card.qty_scrap || 0));
                              setCompleteNote('');
                              setConfirmShortOpen(false);
                            }}
                            className="min-h-[48px] px-3 rounded bg-[var(--ok)] text-white text-sm font-bold inline-flex items-center justify-center gap-1.5 cursor-pointer"
                          >
                            <CheckCircle2 className="w-4 h-4" />
                            {t.complete}
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              setQtyCard(card);
                              setQtyDoneVal(String(card.qty_done || 0));
                              setQtyScrapVal(String(card.qty_scrap || 0));
                              setQtyNote('');
                            }}
                            className="min-h-[48px] px-3 rounded border border-[var(--ln)] bg-[var(--sf-2)] text-sm font-semibold inline-flex items-center justify-center cursor-pointer"
                          >
                            {t.updateQty}
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              setProblemCard(card);
                              setProblemType('Machine breakdown');
                              setProblemStopped(true);
                              setProblemNote('');
                            }}
                            className="min-h-[48px] px-3 rounded border border-[var(--bad)] bg-[var(--bad-bg)] text-[var(--bad)] text-sm font-semibold inline-flex items-center justify-center gap-1.5 cursor-pointer"
                          >
                            <AlertTriangle className="w-4 h-4" />
                            {t.reportProblem}
                          </button>
                        </div>
                      )}
                    </div>
                  )
                )}
              </section>
            );
          })}
        </div>
      )}

      {/* Pause dialog */}
      <Drawer
        open={Boolean(pauseCard)}
        title={t.pauseTitle}
        widthClass="max-w-sm"
        onClose={() => setPauseCard(null)}
        footer={
          pauseCard ? (
            <div className="w-full grid grid-cols-2 gap-2">
              <button type="button" onClick={() => setPauseCard(null)} className="min-h-[48px] border border-[var(--ln)] rounded font-semibold cursor-pointer">
                {t.cancel}
              </button>
              <button type="submit" form="floor-pause-form" className="min-h-[48px] rounded bg-[var(--warn)] text-white font-bold cursor-pointer">
                {t.pause}
              </button>
            </div>
          ) : undefined
        }
      >
        {pauseCard && (
          <form id="floor-pause-form" onSubmit={submitPause} className="font-floor flex flex-col gap-3 text-sm">
            <div className="text-xs text-[var(--mu)]">{pauseCard.order_no} · {pauseCard.operation_name}</div>
            <label className="flex flex-col gap-1">
              <span className="font-semibold text-xs">{t.pauseReasonLabel}</span>
              <select
                required
                value={pauseReason}
                onChange={(e) => setPauseReason(e.target.value)}
                className="min-h-[48px] px-3 border border-[var(--ln)] rounded bg-[var(--sf)] text-sm"
              >
                {PAUSE_REASONS.map((r) => (
                  <option key={r} value={r}>{t.pauseReasons[r] || r}</option>
                ))}
              </select>
            </label>
            <label className="flex flex-col gap-1">
              <span className="font-semibold text-xs">{t.noteOptional}</span>
              <input
                type="text"
                maxLength={200}
                value={pauseNote}
                onChange={(e) => setPauseNote(e.target.value)}
                className="min-h-[48px] px-3 border border-[var(--ln)] rounded bg-[var(--sf)] text-sm"
              />
            </label>
          </form>
        )}
      </Drawer>

      {/* Update Quantity dialog */}
      <Drawer
        open={Boolean(qtyCard)}
        title={t.updateQtyTitle}
        widthClass="max-w-sm"
        onClose={() => setQtyCard(null)}
        footer={
          qtyCard ? (
            <div className="w-full grid grid-cols-2 gap-2">
              <button type="button" onClick={() => setQtyCard(null)} className="min-h-[48px] border border-[var(--ln)] rounded font-semibold cursor-pointer">
                {t.cancel}
              </button>
              <button type="submit" form="floor-qty-form" className="min-h-[48px] rounded bg-[var(--ac)] text-[var(--ac-ink)] font-bold cursor-pointer">
                {t.save}
              </button>
            </div>
          ) : undefined
        }
      >
        {qtyCard && (
          <form id="floor-qty-form" onSubmit={submitUpdateQty} className="font-floor flex flex-col gap-3 text-sm">
            <div className="text-xs text-[var(--mu)]">{qtyCard.order_no} · {qtyCard.operation_name}</div>
            <label className="flex flex-col gap-1">
              <span className="font-semibold text-xs">{t.qtyDoneSoFar} ({qtyCard.uom})</span>
              <input
                type="number"
                step="any"
                min={0}
                required
                value={qtyDoneVal}
                onChange={(e) => setQtyDoneVal(e.target.value)}
                className="min-h-[48px] px-3 border border-[var(--ln)] rounded bg-[var(--sf)] text-base tabular-nums"
              />
            </label>
            <label className="flex flex-col gap-1">
              <span className="font-semibold text-xs">{t.qtyScrapLabel}</span>
              <input
                type="number"
                step="any"
                min={0}
                value={qtyScrapVal}
                onChange={(e) => setQtyScrapVal(e.target.value)}
                className="min-h-[48px] px-3 border border-[var(--ln)] rounded bg-[var(--sf)] text-base tabular-nums"
              />
            </label>
            <label className="flex flex-col gap-1">
              <span className="font-semibold text-xs">{t.noteOptional}</span>
              <input
                type="text"
                maxLength={200}
                value={qtyNote}
                onChange={(e) => setQtyNote(e.target.value)}
                className="min-h-[48px] px-3 border border-[var(--ln)] rounded bg-[var(--sf)] text-sm"
              />
            </label>
          </form>
        )}
      </Drawer>

      {/* Complete dialog (Section 16.2 + T14) */}
      <Drawer
        open={Boolean(completeCard)}
        title={t.completeTitle}
        widthClass="max-w-sm"
        onClose={() => { setCompleteCard(null); setConfirmShortOpen(false); }}
        footer={
          completeCard ? (
            confirmShortOpen ? (
              <div className="w-full grid grid-cols-2 gap-2">
                <button
                  type="button"
                  onClick={() => setConfirmShortOpen(false)}
                  className="min-h-[48px] border border-[var(--ln)] bg-[var(--sf)] rounded font-semibold cursor-pointer"
                >
                  {t.cancel}
                </button>
                <button
                  type="button"
                  onClick={() => submitComplete(true)}
                  className="min-h-[48px] rounded bg-[var(--bad)] text-white font-bold cursor-pointer"
                >
                  {t.complete}
                </button>
              </div>
            ) : (
              <div className="w-full flex flex-col gap-2">
                <div className="grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    onClick={() => setCompleteCard(null)}
                    className="min-h-[48px] border border-[var(--ln)] rounded font-semibold cursor-pointer"
                  >
                    {t.cancel}
                  </button>
                  <button
                    type="button"
                    onClick={() => submitComplete(false)}
                    className="min-h-[48px] rounded bg-[var(--ok)] text-white font-bold cursor-pointer"
                  >
                    {t.complete}
                  </button>
                </div>
                {completeShortDiff > 0 && (
                  <button
                    type="button"
                    onClick={() => setConfirmShortOpen(true)}
                    className="min-h-[48px] px-3 rounded border border-[var(--bad)] text-[var(--bad)] font-semibold cursor-pointer"
                  >
                    {t.completeShortBtn}
                  </button>
                )}
              </div>
            )
          ) : undefined
        }
      >
        {completeCard && (
          <div className="font-floor flex flex-col gap-3 text-sm">
            <div className="text-xs text-[var(--mu)]">
              {completeCard.order_no} · {completeCard.operation_name} ({t.qty}: {completeCard.batch_qty} {completeCard.uom})
            </div>
            <label className="flex flex-col gap-1">
              <span className="font-semibold text-xs">{t.qtyDoneLabel}</span>
              <input
                type="number"
                step="any"
                min={0.001}
                required
                value={completeDoneVal}
                onChange={(e) => {
                  setCompleteDoneVal(e.target.value);
                  setConfirmShortOpen(false);
                }}
                className="min-h-[48px] px-3 border border-[var(--ln)] rounded bg-[var(--sf)] text-base tabular-nums"
              />
            </label>
            <label className="flex flex-col gap-1">
              <span className="font-semibold text-xs">{t.qtyScrapLabel}</span>
              <input
                type="number"
                step="any"
                min={0}
                value={completeScrapVal}
                onChange={(e) => setCompleteScrapVal(e.target.value)}
                className="min-h-[48px] px-3 border border-[var(--ln)] rounded bg-[var(--sf)] text-base tabular-nums"
              />
            </label>
            <label className="flex flex-col gap-1">
              <span className="font-semibold text-xs">{t.noteOptional}</span>
              <input
                type="text"
                maxLength={200}
                value={completeNote}
                onChange={(e) => setCompleteNote(e.target.value)}
                className="min-h-[48px] px-3 border border-[var(--ln)] rounded bg-[var(--sf)] text-sm"
              />
            </label>

            {completeShortDiff > 0 && (
              <div className="p-2.5 rounded border border-[var(--warn)] bg-[var(--warn-bg)] text-[var(--warn)] text-xs font-semibold">
                {t.shortWarning}
              </div>
            )}

            {confirmShortOpen && (
              <div className="p-3 rounded border border-[var(--bad)] bg-[var(--bad-bg)]">
                <div className="text-xs font-bold text-[var(--bad)]">
                  {formatFloorTemplate(t.confirmShortPrompt, { short: completeShortDiff })}
                </div>
              </div>
            )}
          </div>
        )}
      </Drawer>

      {/* Report problem dialog */}
      <Drawer
        open={Boolean(problemCard)}
        title={t.problemTitle}
        widthClass="max-w-sm"
        onClose={() => setProblemCard(null)}
        footer={
          problemCard ? (
            <div className="w-full grid grid-cols-2 gap-2">
              <button type="button" onClick={() => setProblemCard(null)} className="min-h-[48px] border border-[var(--ln)] rounded font-semibold cursor-pointer">
                {t.cancel}
              </button>
              <button type="submit" form="floor-problem-form" className="min-h-[48px] rounded bg-[var(--bad)] text-white font-bold cursor-pointer">
                {t.send}
              </button>
            </div>
          ) : undefined
        }
      >
        {problemCard && (
          <form id="floor-problem-form" onSubmit={submitProblem} className="font-floor flex flex-col gap-3 text-sm">
            <div className="text-xs text-[var(--mu)]">{problemCard.order_no} · {problemCard.operation_name}</div>
            <label className="flex flex-col gap-1">
              <span className="font-semibold text-xs">{t.problemTypeLabel}</span>
              <select
                value={problemType}
                onChange={(e) => {
                  const val = e.target.value as (typeof PROBLEM_TYPES)[number];
                  setProblemType(val);
                  if (val === 'Machine breakdown') setProblemStopped(true);
                }}
                className="min-h-[48px] px-3 border border-[var(--ln)] rounded bg-[var(--sf)] text-sm"
              >
                {PROBLEM_TYPES.map((p) => (
                  <option key={p} value={p}>{t.problemTypes[p] || p}</option>
                ))}
              </select>
            </label>
            {problemType === 'Machine breakdown' && (
              <label className="flex items-center gap-2 min-h-[48px] px-2 border border-[var(--ln)] rounded bg-[var(--sf-2)] cursor-pointer">
                <input
                  type="checkbox"
                  checked={problemStopped}
                  onChange={(e) => setProblemStopped(e.target.checked)}
                  className="w-5 h-5"
                />
                <span className="text-sm font-medium">{t.machineStoppedLabel}</span>
              </label>
            )}
            <label className="flex flex-col gap-1">
              <span className="font-semibold text-xs">{t.noteOptional}</span>
              <input
                type="text"
                maxLength={200}
                value={problemNote}
                onChange={(e) => setProblemNote(e.target.value)}
                className="min-h-[48px] px-3 border border-[var(--ln)] rounded bg-[var(--sf)] text-sm"
              />
            </label>
          </form>
        )}
      </Drawer>
    </div>
  );
}
