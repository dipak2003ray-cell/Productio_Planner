import { Navigate, Route, Routes, useLocation } from 'react-router-dom';
import { useAuth } from './context/AuthContext';
import { AppShell } from './components/AppShell';
import { LoginPage } from './pages/LoginPage';
import { SetPasswordPage } from './pages/SetPasswordPage';
import { DashboardPage } from './pages/DashboardPage';
import { CalendarsPage } from './pages/CalendarsPage';
import { ImportPage } from './pages/ImportPage';
import { AuditPage, SettingsPage, UsersPage } from './pages/AdminPages';
import {
  CustomersPage,
  DepartmentsPage,
  DivisionsPage,
  EmployeesPage,
  ItemsPage,
  MachinesPage,
  RoutingsPage,
  RoutingTemplatesPage,
  StockPage,
} from './pages/MastersPages';
import { OrdersPage } from './pages/OrdersPage';
import { OrderFormPage } from './pages/OrderFormPage';
import { MachineViewPage } from './pages/MachineViewPage';
import { OrderViewPage } from './pages/OrderViewPage';
import { ScheduleBoardPage } from './pages/ScheduleBoardPage';
import { PlanningWorkspacePage } from './pages/PlanningWorkspacePage';
import { MaterialsPage } from './pages/MaterialsPage';
import { PeoplePage } from './pages/PeoplePage';
import { ConstraintPage } from './pages/ConstraintPage';
import { CampaignsPage } from './pages/CampaignsPage';
import { FloorPage } from './pages/FloorPage';
import { MetricsPage } from './pages/MetricsPage';
import type { Capability } from './shared/rbac';

function Guarded({ cap, children }: { cap: Capability; children: React.ReactNode }) {
  const { canView } = useAuth();
  if (!canView(cap)) {
    return (
      <div className="p-6 bg-[var(--sf)] border border-[var(--ln)] rounded-md text-xs max-w-lg">
        <h2 className="text-sm font-semibold m-0 mb-1">Access restricted</h2>
        <p className="text-[var(--mu)] m-0">Your role does not have permission to view this screen.</p>
      </div>
    );
  }
  return <>{children}</>;
}

export function App() {
  const { user, loading } = useAuth();
  const location = useLocation();

  if (location.pathname === '/set-password') {
    return <SetPasswordPage />;
  }

  if (loading) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-[var(--bg)] text-xs text-[var(--mu)]">
        Loading Production Planner...
      </div>
    );
  }

  if (!user) {
    return <LoginPage />;
  }

  const homeElement = user.role === 'Operator' ? <Navigate to="/floor" replace /> : <DashboardPage />;

  return (
    <AppShell>
      <Routes>
        <Route path="/" element={homeElement} />
        <Route path="/floor" element={<Guarded cap="operator_floor"><FloorPage /></Guarded>} />
        <Route path="/metrics" element={<Guarded cap="metrics"><MetricsPage /></Guarded>} />
        <Route path="/planning" element={<Guarded cap="planning_workspace"><PlanningWorkspacePage /></Guarded>} />
        <Route path="/schedule" element={<Guarded cap="schedule_board"><ScheduleBoardPage /></Guarded>} />
        <Route path="/machines" element={<Guarded cap="machine_view"><MachineViewPage /></Guarded>} />
        <Route path="/machines/:machineCode" element={<Guarded cap="machine_view"><MachineViewPage /></Guarded>} />
        <Route path="/orders" element={<Navigate to="/orders/list" replace />} />
        <Route path="/orders/list" element={<Guarded cap="order_view"><OrdersPage /></Guarded>} />
        <Route path="/orders/new" element={<Guarded cap="orders_edit"><OrderFormPage /></Guarded>} />
        <Route path="/orders/:orderNo" element={<Guarded cap="order_view"><OrderViewPage /></Guarded>} />
        <Route path="/orders/:orderNo/edit" element={<Guarded cap="order_view"><OrderFormPage /></Guarded>} />
        <Route path="/materials" element={<Guarded cap="materials"><MaterialsPage /></Guarded>} />
        <Route path="/people" element={<Guarded cap="people"><PeoplePage /></Guarded>} />
        <Route path="/constraint" element={<Guarded cap="constraint_view"><ConstraintPage /></Guarded>} />
        <Route path="/campaigns" element={<Guarded cap="planning_workspace"><CampaignsPage /></Guarded>} />
        <Route path="/import" element={<Guarded cap="masters_plant"><ImportPage /></Guarded>} />
        <Route path="/masters/divisions" element={<Guarded cap="masters_plant"><DivisionsPage /></Guarded>} />
        <Route path="/masters/departments" element={<Guarded cap="masters_templates"><DepartmentsPage /></Guarded>} />
        <Route path="/masters/calendars" element={<Guarded cap="masters_plant"><CalendarsPage /></Guarded>} />
        <Route path="/masters/machines" element={<Guarded cap="masters_plant"><MachinesPage /></Guarded>} />
        <Route path="/masters/employees" element={<Guarded cap="masters_plant"><EmployeesPage /></Guarded>} />
        <Route path="/masters/customers" element={<Guarded cap="masters_commercial"><CustomersPage /></Guarded>} />
        <Route path="/masters/items" element={<Guarded cap="masters_commercial"><ItemsPage /></Guarded>} />
        <Route path="/masters/routings" element={<Guarded cap="masters_commercial"><RoutingsPage /></Guarded>} />
        <Route path="/masters/routing-templates" element={<Guarded cap="masters_templates"><RoutingTemplatesPage /></Guarded>} />
        <Route path="/masters/stock" element={<Guarded cap="materials"><StockPage /></Guarded>} />
        <Route path="/admin/users" element={<Guarded cap="settings_users"><UsersPage /></Guarded>} />
        <Route path="/settings" element={<Guarded cap="settings_users"><SettingsPage /></Guarded>} />
        <Route path="/audit" element={<Guarded cap="audit_log"><AuditPage /></Guarded>} />
        <Route path="*" element={<Navigate to={user.role === 'Operator' ? '/floor' : '/'} replace />} />
      </Routes>
    </AppShell>
  );
}

export default App;
