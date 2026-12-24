import { ALERT_MESSAGES } from '../../shared/stage5.js';

/**
 * Section 17.6 ERP Integration Contract (disabled stub only in Stage 7; no external calls).
 */
export interface ErpSyncResult<T = unknown> {
  ok: boolean;
  disabled?: boolean;
  records?: T[];
  error?: string;
}

export interface ErpAdapter {
  readonly enabled: boolean;
  readonly name: string;
  pull_customers(since?: string): Promise<ErpSyncResult>;
  pull_items(since?: string): Promise<ErpSyncResult>;
  pull_boms(since?: string): Promise<ErpSyncResult>;
  pull_routings(since?: string): Promise<ErpSyncResult>;
  pull_sales_orders(since?: string): Promise<ErpSyncResult>;
  pull_stock(): Promise<ErpSyncResult>;
  pull_expected_receipts(): Promise<ErpSyncResult>;
  push_order_status(order_no: string, status: string): Promise<ErpSyncResult>;
  push_material_issue(issue: Record<string, unknown>): Promise<ErpSyncResult>;
  push_despatch(despatch: Record<string, unknown>): Promise<ErpSyncResult>;
  push_progress(operation: Record<string, unknown>): Promise<ErpSyncResult>;
}

/**
 * Formats Alert A14 (Section 18.1) when a future live ERP adapter fails.
 */
export function buildErpFailureAlert(errorMessage: string): {
  alert_type: 'A14';
  severity: 'Critical';
  message: string;
} {
  const clean = String(errorMessage || 'Unknown ERP error').trim().replace(/\.$/, '');
  return {
    alert_type: 'A14',
    severity: 'Critical',
    message: ALERT_MESSAGES.A14(clean),
  };
}

/**
 * Disabled stub adapter: performs zero network requests and clearly reports disabled mode.
 */
export class DisabledErpAdapter implements ErpAdapter {
  readonly enabled = false;
  readonly name = 'disabled_stub';

  private disabledResult(): Promise<ErpSyncResult> {
    return Promise.resolve({
      ok: false,
      disabled: true,
      error: 'ERP sync is disabled. No external ERP adapter is configured.',
    });
  }

  pull_customers(_since?: string): Promise<ErpSyncResult> { return this.disabledResult(); }
  pull_items(_since?: string): Promise<ErpSyncResult> { return this.disabledResult(); }
  pull_boms(_since?: string): Promise<ErpSyncResult> { return this.disabledResult(); }
  pull_routings(_since?: string): Promise<ErpSyncResult> { return this.disabledResult(); }
  pull_sales_orders(_since?: string): Promise<ErpSyncResult> { return this.disabledResult(); }
  pull_stock(): Promise<ErpSyncResult> { return this.disabledResult(); }
  pull_expected_receipts(): Promise<ErpSyncResult> { return this.disabledResult(); }
  push_order_status(_order_no: string, _status: string): Promise<ErpSyncResult> { return this.disabledResult(); }
  push_material_issue(_issue: Record<string, unknown>): Promise<ErpSyncResult> { return this.disabledResult(); }
  push_despatch(_despatch: Record<string, unknown>): Promise<ErpSyncResult> { return this.disabledResult(); }
  push_progress(_operation: Record<string, unknown>): Promise<ErpSyncResult> { return this.disabledResult(); }
}

export const defaultErpAdapter: ErpAdapter = new DisabledErpAdapter();

export function getErpAdapterStatus() {
  return {
    enabled: defaultErpAdapter.enabled,
    adapter: defaultErpAdapter.name,
    message: 'ERP integration is disabled. Manual import and export remain active.',
    methods: [
      'pull_customers',
      'pull_items',
      'pull_boms',
      'pull_routings',
      'pull_sales_orders',
      'pull_stock',
      'pull_expected_receipts',
      'push_order_status',
      'push_material_issue',
      'push_despatch',
      'push_progress',
    ],
  };
}
