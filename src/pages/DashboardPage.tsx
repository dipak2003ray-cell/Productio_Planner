import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { apiFetch } from '../lib/api';
import { useAuth } from '../context/AuthContext';

interface SetupCounts {
  divisions: number;
  departments: number;
  calendars: number;
  skills: number;
  machines: number;
  items: number;
  customers: number;
  stock: number;
}

export function DashboardPage() {
  const { canView } = useAuth();
  const [counts, setCounts] = useState<SetupCounts | null>(null);

  useEffect(() => {
    Promise.all([
      canView('masters_commercial') ? apiFetch<{ items: unknown[] }>('/api/masters/divisions').then((r) => r.items.length).catch(() => 0) : Promise.resolve(0),
      canView('masters_templates') ? apiFetch<{ items: unknown[] }>('/api/masters/departments').then((r) => r.items.length).catch(() => 0) : Promise.resolve(0),
      canView('masters_plant') ? apiFetch<{ items: unknown[] }>('/api/masters/calendars').then((r) => r.items.length).catch(() => 0) : Promise.resolve(0),
      canView('masters_plant') ? apiFetch<{ items: unknown[] }>('/api/masters/skills').then((r) => r.items.length).catch(() => 0) : Promise.resolve(0),
      canView('masters_plant') ? apiFetch<{ items: unknown[] }>('/api/masters/machines').then((r) => r.items.length).catch(() => 0) : Promise.resolve(0),
      canView('masters_commercial') ? apiFetch<{ items: unknown[] }>('/api/masters/items').then((r) => r.items.length).catch(() => 0) : Promise.resolve(0),
      canView('masters_commercial') ? apiFetch<{ items: unknown[] }>('/api/masters/customers').then((r) => r.items.length).catch(() => 0) : Promise.resolve(0),
      canView('materials') ? apiFetch<{ balances: unknown[] }>('/api/masters/stock').then((r) => r.balances.length).catch(() => 0) : Promise.resolve(0),
    ]).then(([divisions, departments, calendars, skills, machines, items, customers, stock]) => {
      setCounts({ divisions, departments, calendars, skills, machines, items, customers, stock });
    });
  }, [canView]);

  const checklist = [
    { level: 1, title: 'Divisions, departments, calendars, skills and pool headcount', count: counts ? `${counts.divisions} divisions · ${counts.departments} departments · ${counts.calendars} calendars · ${counts.skills} skills` : '—', to: '/masters/divisions' },
    { level: 2, title: 'Machine groups, machines and planned downtime', count: counts ? `${counts.machines} machines` : '—', to: '/masters/machines' },
    { level: 3, title: 'Items (finished goods, semi-finished, raw materials)', count: counts ? `${counts.items} items` : '—', to: '/masters/items' },
    { level: 4, title: 'Routings (steps, links, crew) and stage-wise BOMs', count: 'Open item or routing master', to: '/masters/routings' },
    { level: 5, title: 'Customers and price lists', count: counts ? `${counts.customers} customers` : '—', to: '/masters/customers' },
    { level: 6, title: 'Stock balances and open purchase orders', count: counts ? `${counts.stock} stock rows` : '—', to: '/masters/stock' },
    { level: 7, title: 'Open orders and lines', count: 'Available in Stage 3', to: '/import' },
    { level: 8, title: 'Work in progress (cut-over snapshot)', count: 'Available in Stage 6', to: '/import' },
    { level: 9, title: 'Committed load per machine group', count: 'Manage under Machines', to: '/masters/machines' },
  ];

  return (
    <div className="max-w-5xl space-y-4">
      <div className="flex items-center justify-between gap-4">
        <div>
          <h1 className="text-base font-bold m-0">Plant Setup &amp; Dashboard</h1>
          <p className="text-xs text-[var(--mu)] mt-0.5 mb-0">
            Fresh installations start completely empty. Load master data in the order below using Excel templates or manual entry.
          </p>
        </div>
        {canView('masters_plant') && (
          <Link
            to="/import"
            className="px-3 py-1.5 rounded bg-[var(--ac)] text-[var(--ac-ink)] text-xs font-semibold whitespace-nowrap shrink-0"
          >
            Download templates &amp; import
          </Link>
        )}
      </div>

      <div className="bg-[var(--sf)] border border-[var(--ln)] rounded-md overflow-hidden">
        <div className="px-3 py-2 border-b border-[var(--ln)] bg-[var(--sf-2)] text-xs font-semibold">
          Data migration order (Section 17.7)
        </div>
        <table className="pp-table">
          <thead>
            <tr>
              <th className="w-16">Level</th>
              <th>Master data</th>
              <th>Current records</th>
              <th className="w-28 text-right">Action</th>
            </tr>
          </thead>
          <tbody>
            {checklist.map((item) => (
              <tr key={item.level}>
                <td className="num font-semibold">{item.level}</td>
                <td>{item.title}</td>
                <td className="text-[var(--mu)] tabular-nums">{item.count}</td>
                <td className="text-right">
                  <Link to={item.to} className="text-[var(--ac)] hover:underline text-xs font-medium">
                    Open
                  </Link>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
