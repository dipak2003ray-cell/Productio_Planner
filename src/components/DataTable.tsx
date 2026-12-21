import { useMemo, useState } from 'react';
import { ArrowUpDown, Download, Columns3 } from 'lucide-react';
import { exportRowsToCsv } from '../lib/api';

export interface ColumnDef<T> {
  key: string;
  label: string;
  align?: 'left' | 'right';
  render?: (row: T) => React.ReactNode;
  csvValue?: (row: T) => string | number | boolean | null | undefined;
  sortValue?: (row: T) => string | number | boolean | null | undefined;
}

interface DataTableProps<T extends { id?: string }> {
  rows: T[];
  columns: ColumnDef<T>[];
  loading?: boolean;
  emptyText: string;
  emptyActionLabel?: string;
  onEmptyAction?: () => void;
  onRowClick?: (row: T) => void;
  exportFilename?: string;
  filterText?: string;
  pageSizeDefault?: number;
}

export function DataTable<T extends { id?: string }>({
  rows,
  columns,
  loading,
  emptyText,
  emptyActionLabel,
  onEmptyAction,
  onRowClick,
  exportFilename = 'export.csv',
  filterText = '',
  pageSizeDefault = 25,
}: DataTableProps<T>) {
  const [sortKey, setSortKey] = useState<string | null>(null);
  const [sortDir, setSortDir] = useState<'asc' | 'desc' | null>(null);
  const [hiddenCols, setHiddenCols] = useState<Set<string>>(new Set());
  const [showColPicker, setShowColPicker] = useState(false);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(pageSizeDefault);

  const visibleCols = useMemo(
    () => columns.filter((c) => !hiddenCols.has(c.key)),
    [columns, hiddenCols],
  );

  const filtered = useMemo(() => {
    const q = filterText.trim().toLowerCase();
    if (!q) return rows;
    return rows.filter((r) =>
      columns.some((c) => {
        const val = c.sortValue
          ? c.sortValue(r)
          : (r as Record<string, unknown>)[c.key];
        return String(val ?? '').toLowerCase().includes(q);
      }),
    );
  }, [rows, columns, filterText]);

  const sorted = useMemo(() => {
    if (!sortKey || !sortDir) return filtered;
    const col = columns.find((c) => c.key === sortKey);
    if (!col) return filtered;
    return [...filtered].sort((a, b) => {
      const av = col.sortValue ? col.sortValue(a) : (a as Record<string, unknown>)[sortKey];
      const bv = col.sortValue ? col.sortValue(b) : (b as Record<string, unknown>)[sortKey];
      const as = av === null || av === undefined ? '' : av;
      const bs = bv === null || bv === undefined ? '' : bv;
      let cmp = 0;
      if (typeof as === 'number' && typeof bs === 'number') cmp = as - bs;
      else cmp = String(as).localeCompare(String(bs));
      return sortDir === 'asc' ? cmp : -cmp;
    });
  }, [filtered, columns, sortKey, sortDir]);

  const totalPages = Math.max(1, Math.ceil(sorted.length / pageSize));
  const safePage = Math.min(page, totalPages);
  const paged = sorted.slice((safePage - 1) * pageSize, safePage * pageSize);

  const cycleSort = (key: string) => {
    if (sortKey !== key) {
      setSortKey(key);
      setSortDir('asc');
    } else if (sortDir === 'asc') {
      setSortDir('desc');
    } else {
      setSortKey(null);
      setSortDir(null);
    }
  };

  const handleExport = () => {
    exportRowsToCsv(
      exportFilename,
      visibleCols.map((c) => c.label),
      sorted.map((r) =>
        visibleCols.map((c) =>
          c.csvValue ? c.csvValue(r) : ((r as Record<string, unknown>)[c.key] as string | number | null),
        ),
      ),
    );
  };

  const toggleCol = (key: string) => {
    setHiddenCols((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else if (visibleCols.length > 1) next.add(key);
      return next;
    });
  };

  return (
    <div className="bg-[var(--sf)] border border-[var(--ln)] rounded-md overflow-hidden">
      <div className="flex items-center justify-end gap-2 px-2 py-1.5 border-b border-[var(--ln)] bg-[var(--sf-2)] relative">
        <button
          type="button"
          onClick={() => setShowColPicker((s) => !s)}
          className="inline-flex items-center gap-1.5 px-2.5 py-1 text-xs border border-[var(--ln)] rounded bg-[var(--sf)] hover:bg-[var(--muted-bg)] whitespace-nowrap shrink-0 cursor-pointer"
        >
          <Columns3 className="w-3.5 h-3.5" />
          Columns
        </button>
        <button
          type="button"
          onClick={handleExport}
          className="inline-flex items-center gap-1.5 px-2.5 py-1 text-xs border border-[var(--ln)] rounded bg-[var(--sf)] hover:bg-[var(--muted-bg)] whitespace-nowrap shrink-0 cursor-pointer"
        >
          <Download className="w-3.5 h-3.5" />
          Export CSV
        </button>
        {showColPicker && (
          <div className="absolute right-2 top-9 z-20 w-48 bg-[var(--sf)] border border-[var(--ln)] rounded-md p-2 shadow-sm">
            {columns.map((c) => (
              <label key={c.key} className="flex items-center gap-2 py-1 text-xs cursor-pointer">
                <input
                  type="checkbox"
                  checked={!hiddenCols.has(c.key)}
                  onChange={() => toggleCol(c.key)}
                />
                <span>{c.label}</span>
              </label>
            ))}
          </div>
        )}
      </div>

      <div className="overflow-x-auto">
        <table className="pp-table">
          <thead>
            <tr>
              {visibleCols.map((c) => (
                <th
                  key={c.key}
                  onClick={() => cycleSort(c.key)}
                  className={`cursor-pointer ${c.align === 'right' ? 'text-right' : ''}`}
                >
                  <span className={`inline-flex items-center gap-1 ${c.align === 'right' ? 'flex-row-reverse' : ''}`}>
                    {c.label}
                    <ArrowUpDown className="w-3 h-3 opacity-60" />
                    {sortKey === c.key && (
                      <span className="text-[10px]">{sortDir === 'asc' ? '▲' : '▼'}</span>
                    )}
                  </span>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {loading ? (
              Array.from({ length: 5 }).map((_, i) => (
                <tr key={i}>
                  {visibleCols.map((c) => (
                    <td key={c.key}>
                      <div className="h-3.5 bg-[var(--muted-bg)] rounded animate-pulse w-3/4" />
                    </td>
                  ))}
                </tr>
              ))
            ) : paged.length === 0 ? (
              <tr>
                <td colSpan={visibleCols.length} className="text-center py-8 text-[var(--mu)] whitespace-normal">
                  <div className="max-w-md mx-auto">
                    <p className="mb-3">{emptyText}</p>
                    {emptyActionLabel && onEmptyAction && (
                      <button
                        type="button"
                        onClick={onEmptyAction}
                        className="px-3 py-1.5 text-xs font-semibold rounded bg-[var(--ac)] text-[var(--ac-ink)] cursor-pointer whitespace-nowrap"
                      >
                        {emptyActionLabel}
                      </button>
                    )}
                  </div>
                </td>
              </tr>
            ) : (
              paged.map((row, idx) => (
                <tr
                  key={row.id || idx}
                  onClick={() => onRowClick?.(row)}
                  className={onRowClick ? 'cursor-pointer' : ''}
                >
                  {visibleCols.map((c) => (
                    <td key={c.key} className={c.align === 'right' ? 'num' : ''}>
                      {c.render
                        ? c.render(row)
                        : String((row as Record<string, unknown>)[c.key] ?? '—')}
                    </td>
                  ))}
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>

      <div className="flex items-center justify-between px-3 py-1.5 border-t border-[var(--ln)] text-xs text-[var(--mu)] bg-[var(--sf-2)]">
        <span className="tabular-nums">
          {sorted.length} row{sorted.length === 1 ? '' : 's'}
        </span>
        <div className="flex items-center gap-3">
          <label className="inline-flex items-center gap-1.5">
            Rows per page
            <select
              value={pageSize}
              onChange={(e) => { setPageSize(Number(e.target.value)); setPage(1); }}
              className="border border-[var(--ln)] bg-[var(--sf)] text-[var(--ink)] rounded px-1.5 py-0.5 text-xs"
            >
              {[25, 50, 100].map((n) => (
                <option key={n} value={n}>{n}</option>
              ))}
            </select>
          </label>
          <div className="flex items-center gap-1.5 tabular-nums">
            <button
              type="button"
              disabled={safePage <= 1}
              onClick={() => setPage((p) => Math.max(1, p - 1))}
              className="px-2 py-0.5 border border-[var(--ln)] rounded bg-[var(--sf)] disabled:opacity-40 cursor-pointer"
            >
              Prev
            </button>
            <span>Page {safePage} / {totalPages}</span>
            <button
              type="button"
              disabled={safePage >= totalPages}
              onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
              className="px-2 py-0.5 border border-[var(--ln)] rounded bg-[var(--sf)] disabled:opacity-40 cursor-pointer"
            >
              Next
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
