import { useMemo, useRef, useState } from 'react';
import { Lock, AlertTriangle } from 'lucide-react';
import { formatIstDateTimeShort, snapToMinutes, statusColorHex } from '../shared/planning';

export const GANTT_ROW_HEIGHT = 32; // T85 exact row height
export const GANTT_LABEL_WIDTH = 210;

export interface GanttRow {
  id: string;
  label: string;
  sublabel?: string;
  badge?: string;
  isGroupHeader?: boolean;
  isConstraint?: boolean;
  status?: string;
}

export interface GanttBar {
  id: string;
  rowId: string;
  startMs: number;
  endMs: number;
  label: string;
  sublabel?: string;
  status: string;
  locked?: boolean;
  late?: boolean;
  materialShort?: boolean;
  assignedCount?: number;
  operatorsNeeded?: number;
  isGhost?: boolean;
  orderNo?: string;
  batchCode?: string;
  dueMs?: number;
  colorOverride?: string;
}

export interface GanttDowntime {
  id: string;
  rowId: string;
  startMs: number;
  endMs: number;
  reason: string;
}

export interface GanttLink {
  fromId: string;
  toId: string;
}

export interface VisibleWindow {
  startRow: number;
  endRow: number;
  offsetY: number;
  totalHeight: number;
  visibleRowCount: number;
}

/** Pure virtualisation helper (exported for 5,000-op unit testing). */
export function computeVisibleWindow(
  rowCount: number,
  scrollTop: number,
  viewportHeight: number,
  rowHeight = GANTT_ROW_HEIGHT,
  overscan = 6,
): VisibleWindow {
  const safeRows = Math.max(0, rowCount);
  const safeHeight = Math.max(1, viewportHeight);
  const startRow = Math.max(0, Math.floor(Math.max(0, scrollTop) / rowHeight) - overscan);
  const endRow = Math.min(safeRows, Math.ceil((Math.max(0, scrollTop) + safeHeight) / rowHeight) + overscan);
  return {
    startRow,
    endRow,
    offsetY: startRow * rowHeight,
    totalHeight: safeRows * rowHeight,
    visibleRowCount: Math.max(0, endRow - startRow),
  };
}

/** Pure horizontal culling check for Gantt bars. */
export function filterVisibleBars<T extends { startMs: number; endMs: number }>(
  bars: T[],
  windowStartMs: number,
  windowEndMs: number,
  padMs = 0,
): T[] {
  const lo = windowStartMs - padMs;
  const hi = windowEndMs + padMs;
  return bars.filter((b) => b.endMs >= lo && b.startMs <= hi);
}

interface VirtualGanttProps {
  rows: GanttRow[];
  bars: GanttBar[];
  downtime?: GanttDowntime[];
  links?: GanttLink[];
  windowStartMs: number;
  windowEndMs: number;
  pxPerHour?: number;
  snapMinutes?: number;
  heightPx?: number;
  selectedIds?: Set<string>;
  showLinks?: boolean;
  readOnly?: boolean;
  nowMs?: number;
  onSelectBar?: (bar: GanttBar, multi: boolean) => void;
  onDoubleClickBar?: (bar: GanttBar) => void;
  onDropBar?: (bar: GanttBar, targetRowId: string, newStartIso: string) => void;
  onRowClick?: (row: GanttRow) => void;
  emptyMessage?: string;
}

export function VirtualGantt({
  rows,
  bars,
  downtime = [],
  links = [],
  windowStartMs,
  windowEndMs,
  pxPerHour = 24,
  snapMinutes = 15,
  heightPx = 520,
  selectedIds,
  showLinks = false,
  readOnly = false,
  nowMs = Date.now(),
  onSelectBar,
  onDoubleClickBar,
  onDropBar,
  onRowClick,
  emptyMessage = 'No operations in this time window.',
}: VirtualGanttProps) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [scrollLeft, setScrollLeft] = useState(0);
  const [hovered, setHovered] = useState<{ bar: GanttBar; x: number; y: number } | null>(null);
  const [dragBar, setDragBar] = useState<GanttBar | null>(null);
  const [dragPreview, setDragPreview] = useState<{ rowId: string; startMs: number } | null>(null);

  const totalHours = Math.max(1, (windowEndMs - windowStartMs) / 3_600_000);
  const timelineWidth = Math.max(600, Math.round(totalHours * pxPerHour));
  const msToX = (ms: number) => ((ms - windowStartMs) / 3_600_000) * pxPerHour;
  const xToMs = (x: number) => windowStartMs + (x / pxPerHour) * 3_600_000;

  const vis = useMemo(
    () => computeVisibleWindow(rows.length, scrollTop, heightPx - 36, GANTT_ROW_HEIGHT, 8),
    [rows.length, scrollTop, heightPx],
  );

  const visibleRows = useMemo(() => rows.slice(vis.startRow, vis.endRow), [rows, vis.startRow, vis.endRow]);
  const visibleRowIndex = useMemo(() => {
    const map = new Map<string, number>();
    visibleRows.forEach((r, i) => map.set(r.id, vis.startRow + i));
    return map;
  }, [visibleRows, vis.startRow]);

  // Horizontal time culling using current scrollLeft (+ generous overscan)
  const visStartMs = xToMs(Math.max(0, scrollLeft - 300));
  const visEndMs = xToMs(scrollLeft + 1800);

  const barsByRow = useMemo(() => {
    const map = new Map<string, GanttBar[]>();
    const culled = filterVisibleBars(bars, Math.max(windowStartMs, visStartMs), Math.min(windowEndMs, visEndMs), 3_600_000);
    for (const b of culled) {
      if (!visibleRowIndex.has(b.rowId)) continue;
      let list = map.get(b.rowId);
      if (!list) {
        list = [];
        map.set(b.rowId, list);
      }
      list.push(b);
    }
    return map;
  }, [bars, visibleRowIndex, windowStartMs, windowEndMs, visStartMs, visEndMs]);

  const dtByRow = useMemo(() => {
    const map = new Map<string, GanttDowntime[]>();
    for (const d of downtime) {
      if (!visibleRowIndex.has(d.rowId)) continue;
      if (d.endMs < windowStartMs || d.startMs > windowEndMs) continue;
      let list = map.get(d.rowId);
      if (!list) {
        list = [];
        map.set(d.rowId, list);
      }
      list.push(d);
    }
    return map;
  }, [downtime, visibleRowIndex, windowStartMs, windowEndMs]);

  // Day / hour header ticks
  const ticks = useMemo(() => {
    const out: Array<{ x: number; label: string; isDay: boolean }> = [];
    const stepHours = pxPerHour >= 40 ? 2 : pxPerHour >= 20 ? 6 : 24;
    const startIstHour = new Date(windowStartMs);
    const firstTick = Math.ceil(startIstHour.getTime() / (stepHours * 3_600_000)) * stepHours * 3_600_000;
    for (let t = firstTick; t <= windowEndMs; t += stepHours * 3_600_000) {
      const ist = new Date(t + 330 * 60_000);
      const isDay = ist.getUTCHours() === 0;
      const d = formatIstDateTimeShort(new Date(t));
      out.push({ x: msToX(t), label: isDay || stepHours === 24 ? d.slice(0, 6) : d.slice(-5), isDay });
    }
    return out;
  }, [windowStartMs, windowEndMs, pxPerHour]);

  const nowX = msToX(nowMs);
  const selectedBar = useMemo(() => {
    if (!selectedIds || selectedIds.size !== 1) return null;
    const id = Array.from(selectedIds)[0];
    return bars.find((b) => b.id === id) || null;
  }, [bars, selectedIds]);
  const dueX = selectedBar?.dueMs ? msToX(selectedBar.dueMs) : null;

  // Dependency SVG lines (only when enabled and endpoints visible)
  const linkLines = useMemo(() => {
    if (!showLinks || links.length === 0) return [];
    const byId = new Map<string, GanttBar>();
    for (const list of barsByRow.values()) {
      for (const b of list) byId.set(b.id, b);
    }
    const out: Array<{ x1: number; y1: number; x2: number; y2: number; key: string }> = [];
    for (const lk of links) {
      const a = byId.get(lk.fromId);
      const b = byId.get(lk.toId);
      if (!a || !b) continue;
      const ra = visibleRowIndex.get(a.rowId);
      const rb = visibleRowIndex.get(b.rowId);
      if (ra === undefined || rb === undefined) continue;
      out.push({
        key: `${lk.fromId}-${lk.toId}`,
        x1: Math.max(0, msToX(a.endMs)),
        y1: ra * GANTT_ROW_HEIGHT + GANTT_ROW_HEIGHT / 2,
        x2: Math.max(0, msToX(b.startMs)),
        y2: rb * GANTT_ROW_HEIGHT + GANTT_ROW_HEIGHT / 2,
      });
    }
    return out;
  }, [showLinks, links, barsByRow, visibleRowIndex]);

  const handleRowDragOver = (e: React.DragEvent<HTMLDivElement>, rowId: string) => {
    if (readOnly || !dragBar) return;
    e.preventDefault();
    const rect = e.currentTarget.getBoundingClientRect();
    const x = Math.max(0, e.clientX - rect.left);
    const snapped = snapToMinutes(new Date(xToMs(x)), snapMinutes, 'round');
    setDragPreview({ rowId, startMs: snapped.getTime() });
  };

  const handleRowDrop = (e: React.DragEvent<HTMLDivElement>, rowId: string) => {
    if (readOnly || !dragBar || !onDropBar) return;
    e.preventDefault();
    const rect = e.currentTarget.getBoundingClientRect();
    const x = Math.max(0, e.clientX - rect.left);
    const snapped = snapToMinutes(new Date(xToMs(x)), snapMinutes, 'round');
    const bar = dragBar;
    setDragBar(null);
    setDragPreview(null);
    onDropBar(bar, rowId, snapped.toISOString());
  };

  return (
    <div className="relative border border-[var(--ln)] rounded-md bg-[var(--sf)] overflow-hidden select-none">
      <div
        ref={scrollRef}
        onScroll={(e) => {
          setScrollTop(e.currentTarget.scrollTop);
          setScrollLeft(e.currentTarget.scrollLeft);
        }}
        style={{ height: `${heightPx}px` }}
        className="overflow-auto relative"
      >
        <div style={{ width: `${GANTT_LABEL_WIDTH + timelineWidth}px`, minHeight: `${vis.totalHeight + 36}px` }} className="relative">
          {/* Sticky time header */}
          <div className="sticky top-0 z-20 flex bg-[var(--sf-2)] border-b border-[var(--ln)] h-9">
            <div
              style={{ width: `${GANTT_LABEL_WIDTH}px` }}
              className="sticky left-0 z-30 bg-[var(--sf-2)] border-r border-[var(--ln)] px-2.5 flex items-center text-[11px] font-semibold text-[var(--mu)] shrink-0"
            >
              Row ({rows.length})
            </div>
            <div style={{ width: `${timelineWidth}px` }} className="relative shrink-0 overflow-hidden">
              {ticks.map((t, i) => (
                <div
                  key={i}
                  style={{ left: `${t.x}px` }}
                  className={`absolute top-0 bottom-0 border-l ${t.isDay ? 'border-[var(--ln)]' : 'border-[var(--ln)]/50'} pl-1 pt-2 text-[10px] tabular-nums whitespace-nowrap ${
                    t.isDay ? 'font-semibold text-[var(--ink)]' : 'text-[var(--mu)]'
                  }`}
                >
                  {t.label}
                </div>
              ))}
            </div>
          </div>

          {/* Empty state overlay */}
          {rows.length === 0 ? (
            <div className="p-8 text-center text-xs text-[var(--mu)]">{emptyMessage}</div>
          ) : (
            <div className="relative" style={{ height: `${vis.totalHeight}px` }}>
              {/* Vertical Now line */}
              {nowX >= 0 && nowX <= timelineWidth && (
                <div
                  style={{ left: `${GANTT_LABEL_WIDTH + nowX}px` }}
                  className="absolute top-0 bottom-0 w-px bg-[var(--ac)] z-10 pointer-events-none"
                  title={`Now: ${formatIstDateTimeShort(new Date(nowMs))}`}
                />
              )}

              {/* Vertical Due date line for selected bar */}
              {dueX !== null && dueX >= 0 && dueX <= timelineWidth && (
                <div
                  style={{ left: `${GANTT_LABEL_WIDTH + dueX}px` }}
                  className="absolute top-0 bottom-0 w-px bg-[var(--bad)] border-l border-dashed border-[var(--bad)] z-10 pointer-events-none"
                  title="Selected operation due date"
                />
              )}

              {/* Dependency arrows */}
              {showLinks && linkLines.length > 0 && (
                <svg
                  className="absolute top-0 pointer-events-none z-10"
                  style={{ left: `${GANTT_LABEL_WIDTH}px`, width: `${timelineWidth}px`, height: `${vis.totalHeight}px` }}
                >
                  {linkLines.map((lk) => (
                    <path
                      key={lk.key}
                      d={`M ${lk.x1} ${lk.y1} C ${(lk.x1 + lk.x2) / 2} ${lk.y1}, ${(lk.x1 + lk.x2) / 2} ${lk.y2}, ${lk.x2} ${lk.y2}`}
                      fill="none"
                      stroke="#64748b"
                      strokeWidth={1.25}
                      strokeOpacity={0.7}
                    />
                  ))}
                </svg>
              )}

              {/* Virtualised rows */}
              <div style={{ transform: `translateY(${vis.offsetY}px)` }}>
                {visibleRows.map((row) => {
                  const rBars = barsByRow.get(row.id) || [];
                  const rDt = dtByRow.get(row.id) || [];
                  return (
                    <div
                      key={row.id}
                      style={{ height: `${GANTT_ROW_HEIGHT}px` }}
                      className={`flex border-b border-[var(--ln)]/70 ${row.isGroupHeader ? 'bg-[var(--sf-2)] font-semibold' : 'bg-[var(--sf)] hover:bg-[var(--sf-2)]/50'}`}
                    >
                      {/* Sticky left label */}
                      <div
                        style={{ width: `${GANTT_LABEL_WIDTH}px` }}
                        onClick={() => onRowClick?.(row)}
                        className={`sticky left-0 z-10 border-r border-[var(--ln)] px-2.5 flex items-center justify-between gap-1 text-[11px] shrink-0 ${
                          row.isGroupHeader ? 'bg-[var(--sf-2)]' : 'bg-[var(--sf)]'
                        } ${onRowClick ? 'cursor-pointer' : ''}`}
                      >
                        <div className="min-w-0 truncate">
                          <span className="font-medium text-[var(--ink)]">{row.label}</span>
                          {row.sublabel && <span className="text-[var(--mu)] ml-1">{row.sublabel}</span>}
                        </div>
                        {row.isConstraint && (
                          <span className="px-1 py-0.5 text-[9px] font-semibold bg-[var(--warn-bg)] text-[var(--warn)] rounded shrink-0">
                            C
                          </span>
                        )}
                        {row.badge && (
                          <span className="text-[10px] text-[var(--mu)] tabular-nums shrink-0">{row.badge}</span>
                        )}
                      </div>

                      {/* Timeline track */}
                      <div
                        style={{ width: `${timelineWidth}px` }}
                        className="relative shrink-0 h-full overflow-hidden"
                        onDragOver={(e) => handleRowDragOver(e, row.id)}
                        onDrop={(e) => handleRowDrop(e, row.id)}
                      >
                        {/* Hatched downtime blocks */}
                        {rDt.map((d) => {
                          const x = Math.max(0, msToX(d.startMs));
                          const w = Math.max(4, msToX(Math.min(d.endMs, windowEndMs)) - x);
                          return (
                            <div
                              key={d.id}
                              style={{
                                left: `${x}px`,
                                width: `${w}px`,
                                backgroundImage: 'repeating-linear-gradient(45deg, rgba(148,163,184,0.28), rgba(148,163,184,0.28) 4px, transparent 4px, transparent 8px)',
                              }}
                              title={`Downtime: ${d.reason} (${formatIstDateTimeShort(new Date(d.startMs))} – ${formatIstDateTimeShort(new Date(d.endMs))})`}
                              className="absolute top-0 bottom-0 border-x border-[var(--mu)]/40 pointer-events-auto"
                            />
                          );
                        })}

                        {/* Drop preview shadow */}
                        {dragPreview && dragBar && dragPreview.rowId === row.id && (
                          <div
                            style={{
                              left: `${Math.max(0, msToX(dragPreview.startMs))}px`,
                              width: `${Math.max(12, msToX(dragPreview.startMs + (dragBar.endMs - dragBar.startMs)) - msToX(dragPreview.startMs))}px`,
                            }}
                            className="absolute top-1 bottom-1 rounded border-2 border-dashed border-[var(--ac)] bg-[var(--ac)]/15 pointer-events-none z-20"
                          />
                        )}

                        {/* Operation bars (no right-edge resize per spec) */}
                        {rBars.map((b) => {
                          const left = Math.max(0, msToX(b.startMs));
                          const right = Math.min(timelineWidth, msToX(b.endMs));
                          const width = Math.max(8, right - left);
                          const isSelected = Boolean(selectedIds?.has(b.id));
                          const bg = b.colorOverride || statusColorHex(b.status);
                          const canDrag = !readOnly && !b.isGhost && !b.locked && !['Running', 'Paused', 'Completed'].includes(b.status);

                          return (
                            <div
                              key={b.id}
                              draggable={canDrag}
                              onDragStart={(e) => {
                                if (!canDrag) {
                                  e.preventDefault();
                                  return;
                                }
                                setDragBar(b);
                                e.dataTransfer.effectAllowed = 'move';
                                e.dataTransfer.setData('text/plain', b.id);
                              }}
                              onDragEnd={() => {
                                setDragBar(null);
                                setDragPreview(null);
                              }}
                              onClick={(e) => onSelectBar?.(b, e.ctrlKey || e.metaKey || e.shiftKey)}
                              onDoubleClick={() => onDoubleClickBar?.(b)}
                              onMouseEnter={(e) => setHovered({ bar: b, x: e.clientX, y: e.clientY })}
                              onMouseMove={(e) => setHovered({ bar: b, x: e.clientX, y: e.clientY })}
                              onMouseLeave={() => setHovered(null)}
                              style={{
                                left: `${left}px`,
                                width: `${width}px`,
                                backgroundColor: b.isGhost ? 'transparent' : bg,
                                borderColor: b.isGhost ? bg : isSelected ? '#0f172a' : b.late ? '#dc2626' : 'transparent',
                                color: b.isGhost ? bg : '#ffffff',
                              }}
                              className={`absolute top-1 bottom-1 rounded px-1.5 flex items-center gap-1 text-[10px] font-medium overflow-hidden whitespace-nowrap ${
                                b.isGhost ? 'border-2 border-dashed bg-white/80' : 'border'
                              } ${isSelected ? 'ring-2 ring-[var(--ac)]/50 z-10' : ''} ${
                                canDrag ? 'cursor-grab active:cursor-grabbing' : 'cursor-pointer'
                              }`}
                            >
                              {b.locked && <Lock className="w-2.5 h-2.5 shrink-0" />}
                              {b.late && <AlertTriangle className="w-2.5 h-2.5 shrink-0 text-amber-200" />}
                              <span className="truncate">{b.label}</span>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Hover tooltip */}
      {hovered && (
        <div
          style={{ left: `${Math.min(window.innerWidth - 260, hovered.x + 12)}px`, top: `${Math.min(window.innerHeight - 130, hovered.y + 12)}px` }}
          className="fixed z-50 w-60 bg-[var(--ink)] text-[var(--sf)] rounded-md shadow-md px-3 py-2 text-[11px] pointer-events-none"
        >
          <div className="font-semibold truncate">{hovered.bar.label}</div>
          {hovered.bar.sublabel && <div className="text-slate-300 truncate">{hovered.bar.sublabel}</div>}
          <div className="mt-1 tabular-nums text-slate-200">
            {formatIstDateTimeShort(new Date(hovered.bar.startMs))} – {formatIstDateTimeShort(new Date(hovered.bar.endMs))}
          </div>
          <div className="mt-0.5 flex flex-wrap gap-x-2 text-slate-300">
            <span>{hovered.bar.status}</span>
            {hovered.bar.locked && <span>· Locked</span>}
            {hovered.bar.late && <span className="text-red-300">· Late</span>}
            {hovered.bar.materialShort && <span className="text-amber-300">· Material short</span>}
            {typeof hovered.bar.operatorsNeeded === 'number' && (
              <span>· {hovered.bar.assignedCount || 0}/{hovered.bar.operatorsNeeded} ops</span>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
