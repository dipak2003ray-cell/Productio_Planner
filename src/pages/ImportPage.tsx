import { useEffect, useState } from 'react';
import { Download, Upload } from 'lucide-react';
import { apiFetch, downloadWithAuth } from '../lib/api';
import { useAuth } from '../context/AuthContext';

interface TemplateInfo {
  level: number;
  id: string;
  title: string;
  filename: string;
  sheets: string[];
}

interface ImportReport {
  ok: boolean;
  format: string;
  dry_run: boolean;
  saved: boolean;
  errors: { sheet: string; row: number; column?: string; message: string }[];
  reconciliation: { sheet: string; rows_read: number; rows_saved: number; status: string; note?: string }[];
}

export function ImportPage() {
  const { canEdit, showToast } = useAuth();
  const [templates, setTemplates] = useState<TemplateInfo[]>([]);
  const [file, setFile] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const [report, setReport] = useState<ImportReport | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    apiFetch<{ items?: TemplateInfo[] }>('/api/masters/import/templates')
      .then((r) => setTemplates(Array.isArray(r?.items) ? r.items : []))
      .catch(() => {});
  }, []);

  const runImport = async (dryRun: boolean) => {
    if (!file) {
      setError('Select an .xlsx file first.');
      return;
    }
    setError('');
    setBusy(true);
    setReport(null);
    try {
      const form = new FormData();
      form.append('file', file);
      form.append('dry_run', String(dryRun));
      const res = await apiFetch<Partial<ImportReport>>('/api/masters/import/go-live', {
        method: 'POST',
        body: form,
      });
      if (!res || typeof res !== 'object' || (!('ok' in res) && !Array.isArray(res.errors))) {
        throw new Error('Unexpected response from server while processing import.');
      }
      const normalized: ImportReport = {
        ok: Boolean(res.ok),
        format: res.format || 'template',
        dry_run: Boolean(res.dry_run),
        saved: Boolean(res.saved),
        errors: Array.isArray(res.errors) ? res.errors : [],
        reconciliation: Array.isArray(res.reconciliation) ? res.reconciliation : [],
      };
      setReport(normalized);
      if (normalized.saved) showToast('Import saved successfully.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Import failed.');
    } finally {
      setBusy(false);
    }
  };

  const reportErrors = Array.isArray(report?.errors) ? report.errors : [];
  const reportReconciliation = Array.isArray(report?.reconciliation) ? report.reconciliation : [];

  return (
    <div className="max-w-5xl space-y-4">
      <div>
        <h1 className="text-base font-bold m-0">Templates &amp; Go-live Import</h1>
        <p className="text-xs text-[var(--mu)] mt-0.5 mb-0">
          Download blank Excel templates for Levels 1 to 9 (Section 17.7). Upload a completed template or a workbook matching the input sheets of the test dataset layout. Macro-enabled files are refused. If any master row fails validation, nothing is saved (T86).
        </p>
      </div>

      {/* Upload box */}
      {canEdit('masters_plant') && (
        <div className="bg-[var(--sf)] border border-[var(--ln)] rounded-md p-4 space-y-3 text-xs">
          <div className="font-semibold">Upload workbook (.xlsx or .csv, max 5 MB)</div>
          <div className="flex flex-wrap items-center gap-3">
            <input
              type="file"
              accept=".xlsx,.csv"
              onChange={(e) => {
                setFile(e.target.files?.[0] || null);
                setReport(null);
                setError('');
              }}
              className="text-xs"
            />
            <button
              type="button"
              disabled={busy || !file}
              onClick={() => runImport(true)}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 border border-[var(--ln)] rounded bg-[var(--sf)] hover:bg-[var(--muted-bg)] font-medium disabled:opacity-50 cursor-pointer"
            >
              Validate only
            </button>
            <button
              type="button"
              disabled={busy || !file}
              onClick={() => runImport(false)}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded bg-[var(--ac)] text-[var(--ac-ink)] font-semibold disabled:opacity-50 cursor-pointer"
            >
              <Upload className="w-3.5 h-3.5" />
              {busy ? 'Processing...' : 'Validate & import'}
            </button>
          </div>
          {error && <p className="text-[var(--bad)] m-0">{error}</p>}
        </div>
      )}

      {/* Report */}
      {report && (
        <div className="bg-[var(--sf)] border border-[var(--ln)] rounded-md overflow-hidden text-xs">
          <div className={`px-3 py-2 border-b border-[var(--ln)] font-semibold ${report.ok ? 'bg-[var(--ok-bg)] text-[var(--ok)]' : 'bg-[var(--bad-bg)] text-[var(--bad)]'}`}>
            {report.ok
              ? report.saved
                ? `Import completed (${report.format})`
                : `Validation passed (${report.format}) — dry run, nothing saved`
              : `Validation failed — nothing saved (${reportErrors.length} error${reportErrors.length === 1 ? '' : 's'})`}
          </div>

          {reportErrors.length > 0 && (
            <table className="pp-table">
              <thead>
                <tr>
                  <th>Sheet</th>
                  <th className="w-16 text-right">Row</th>
                  <th>Column</th>
                  <th>Error message</th>
                </tr>
              </thead>
              <tbody>
                {reportErrors.map((err, i) => (
                  <tr key={i}>
                    <td className="font-num">{err.sheet}</td>
                    <td className="num">{err.row}</td>
                    <td>{err.column || '—'}</td>
                    <td className="text-[var(--bad)] whitespace-normal">{err.message}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}

          {reportReconciliation.length > 0 && (
            <table className="pp-table">
              <thead>
                <tr>
                  <th>Sheet</th>
                  <th className="text-right">Rows read</th>
                  <th className="text-right">Rows saved</th>
                  <th>Status</th>
                  <th>Note</th>
                </tr>
              </thead>
              <tbody>
                {reportReconciliation.map((rec, i) => (
                  <tr key={i}>
                    <td className="font-num">{rec.sheet}</td>
                    <td className="num">{rec.rows_read}</td>
                    <td className="num">{rec.rows_saved}</td>
                    <td>{rec.status}</td>
                    <td className="text-[var(--mu)]">{rec.note || '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      )}

      {/* Blank templates list */}
      <div className="bg-[var(--sf)] border border-[var(--ln)] rounded-md overflow-hidden">
        <div className="px-3 py-2 border-b border-[var(--ln)] bg-[var(--sf-2)] text-xs font-semibold">
          Blank Excel templates (with Column_Guide sheet)
        </div>
        <table className="pp-table">
          <thead>
            <tr>
              <th className="w-16">Level</th>
              <th>Template</th>
              <th>Sheets</th>
              <th className="w-32 text-right">Download</th>
            </tr>
          </thead>
          <tbody>
            {templates.map((t) => (
              <tr key={t.id}>
                <td className="num font-semibold">{t.level}</td>
                <td className="whitespace-normal">{t.title}</td>
                <td className="text-[var(--mu)] text-xs">{(t.sheets || []).join(', ')}</td>
                <td className="text-right">
                  <button
                    type="button"
                    onClick={() => downloadWithAuth(`/api/masters/import/templates/${t.id}/download`, t.filename)}
                    className="inline-flex items-center gap-1 text-[var(--ac)] hover:underline text-xs font-medium cursor-pointer"
                  >
                    <Download className="w-3.5 h-3.5" />
                    Blank .xlsx
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
