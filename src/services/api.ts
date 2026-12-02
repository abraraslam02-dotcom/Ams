import { HealthResponse, SettingsResponse } from '../types/system';
import { getPakistanDateISO, getPakistanDateParts } from '../utils/formatters';
import { DatabaseStatusResponse, ModulesResponse } from '../types/database';
import {
  AuthStatusResponse,
  LoginResponse,
  User,
  AuditLog,
} from '../types/auth';
import {
  StockDatasheetItem,
  CurrentStockSummary,
  InventoryOverview,
  ExpiryAlertItem,
  LowStockItem,
  StockAdjustment,
  StockTransfer,
  StockLedgerEntry,
  PhysicalVerification,
} from '../types/inventory';
import {
  offlineStorage,
  isUnsyncedRecordStatus,
  normalizeRecordSyncStatus,
  type RecordSyncStatus,
} from './offlineStorage';
import { offlineSyncManager } from './offlineSyncManager';
import type {
  CompleteItemLogResponse,
  ItemLogPurchaseRow,
  ItemLogSaleRow,
  SalesPriceHistoryEntry,
  SalesPriceHistoryResponse,
} from '../types/sales';
import { resolveLineSequentialDiscounts } from '../utils/taxCalculation';

const LEGACY_TOKEN_KEY = 'ams_session_token';
const LEGACY_CACHED_SESSION_KEY = 'ams_cached_auth_session';
const LEGACY_OFFLINE_VERIFIERS_KEY = 'ams_offline_auth_verifiers';
const ACTIVE_AUTH_SESSION_KEY = 'ams_active_auth_session_v2';
const ACTIVE_TAB_SESSION_KEY = 'ams_active_tab_session_v2';
const OFFLINE_AUTH_VAULT_KEY = 'ams_offline_auth_vault_v2';
const WORKSTATION_AUTHORIZED_KEY = 'ams_workstation_authorized_v2';
const DEVICE_ID_KEY = 'ams_registered_device_id';
const DEVICE_NAME_KEY = 'ams_registered_device_name';

function isOfflineOperatingMode(): boolean {
  try {
    return typeof window !== 'undefined' &&
      window.localStorage.getItem('ams_system_operating_mode') === 'OFFLINE';
  } catch {
    return false;
  }
}

function isOfflineNetworkError(err: unknown): boolean {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return true;
  const msg = String((err as any)?.message || '');
  return (
    msg === 'NON_JSON_HTML_RESPONSE' ||
    msg.includes('Failed to fetch') ||
    msg.includes('NetworkError') ||
    msg.includes('Load failed') ||
    msg.includes('ERR_INTERNET_DISCONNECTED')
  );
}

function isNonPostedInvoiceStatus(status: unknown): boolean {
  const s = String(status ?? '').trim().toLowerCase();
  return (
    s === 'cancelled' ||
    s === 'canceled' ||
    s === 'held' ||
    s === 'hold' ||
    s === 'on_hold' ||
    s === 'on hold' ||
    s === 'draft' ||
    s === 'void' ||
    s === 'voided' ||
    s === 'preview'
  );
}

function purgeLegacyAuthStorage(): void {
  try {
    localStorage.removeItem(LEGACY_TOKEN_KEY);
    localStorage.removeItem(LEGACY_CACHED_SESSION_KEY);
    localStorage.removeItem(LEGACY_OFFLINE_VERIFIERS_KEY);
    sessionStorage.removeItem(LEGACY_TOKEN_KEY);
    sessionStorage.removeItem(LEGACY_CACHED_SESSION_KEY);
  } catch {
    // ignore storage errors
  }
}

async function deriveBrowserPbkdf2Hash(password: string, saltHex: string): Promise<string> {
  if (typeof crypto === 'undefined' || !crypto.subtle) {
    throw new Error('Web Crypto API is unavailable in this browser.');
  }
  const enc = new TextEncoder();
  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    enc.encode(String(password).trim()),
    { name: 'PBKDF2' },
    false,
    ['deriveBits']
  );
  const derivedBits = await crypto.subtle.deriveBits(
    {
      name: 'PBKDF2',
      salt: enc.encode(saltHex),
      iterations: 100000,
      hash: 'SHA-256',
    },
    keyMaterial,
    256
  );
  return Array.from(new Uint8Array(derivedBits))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

async function saveOfflineAuthVault(users: any[]): Promise<void> {
  if (!Array.isArray(users) || users.length === 0) return;
  try {
    await offlineStorage.bulkPut('auth_vault', users);
  } catch {
    // ignore IDB error
  }
  try {
    localStorage.setItem(OFFLINE_AUTH_VAULT_KEY, JSON.stringify(users));
    localStorage.setItem(WORKSTATION_AUTHORIZED_KEY, '1');
  } catch {
    // ignore quota error
  }
}

async function loadOfflineAuthVault(): Promise<any[]> {
  const byId = new Map<number, any>();
  try {
    const raw = localStorage.getItem(OFFLINE_AUTH_VAULT_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        for (const u of parsed) {
          if (u && u.id) byId.set(Number(u.id), u);
        }
      }
    }
  } catch {
    // ignore
  }
  try {
    const idbUsers = await offlineStorage.getAll<any>('auth_vault');
    for (const u of idbUsers) {
      if (u && u.id) byId.set(Number(u.id), u);
    }
  } catch {
    // ignore
  }
  return Array.from(byId.values());
}

async function saveActiveAuthSession(payload: {
  user: User;
  permissions: any;
  rememberMe: boolean;
  offlineLogin?: boolean;
}): Promise<void> {
  const record = {
    ...payload,
    savedAt: new Date().toISOString(),
  };
  try {
    sessionStorage.setItem(ACTIVE_TAB_SESSION_KEY, JSON.stringify(record));
    if (payload.rememberMe) {
      localStorage.setItem(ACTIVE_AUTH_SESSION_KEY, JSON.stringify(record));
    } else {
      localStorage.removeItem(ACTIVE_AUTH_SESSION_KEY);
    }
  } catch {
    // ignore
  }
  try {
    await offlineStorage.setMeta('active_auth_session', record);
  } catch {
    // ignore
  }
}

async function clearActiveAuthSession(): Promise<void> {
  try {
    sessionStorage.removeItem(ACTIVE_TAB_SESSION_KEY);
    localStorage.removeItem(ACTIVE_AUTH_SESSION_KEY);
    localStorage.removeItem('ams_sales_invoice_active_draft');
    localStorage.removeItem('ams_active_sales_invoice_draft_v2');
    localStorage.removeItem('ams_active_purchase_draft');
    localStorage.removeItem('ams_active_purchase_draft_v2');
  } catch {
    // ignore
  }
  try {
    await offlineStorage.setMeta('active_auth_session', null);
  } catch {
    // ignore
  }
}

async function getSavedActiveAuthSession(): Promise<{
  user: User;
  permissions: any;
  rememberMe: boolean;
  offlineLogin?: boolean;
} | null> {
  try {
    const tabRaw = sessionStorage.getItem(ACTIVE_TAB_SESSION_KEY);
    if (tabRaw) {
      const parsed = JSON.parse(tabRaw);
      if (parsed && parsed.user) return parsed;
    }
  } catch {
    // ignore
  }
  try {
    const localRaw = localStorage.getItem(ACTIVE_AUTH_SESSION_KEY);
    if (localRaw) {
      const parsed = JSON.parse(localRaw);
      if (parsed && parsed.user) return parsed;
    }
  } catch {
    // ignore
  }
  try {
    const metaSession = await offlineStorage.getMeta('active_auth_session');
    if (metaSession && metaSession.user && metaSession.rememberMe) {
      return metaSession;
    }
  } catch {
    // ignore
  }
  return null;
}

export function getClientDeviceId(): string {
  try {
    let existing = localStorage.getItem(DEVICE_ID_KEY);
    if (existing && existing.trim()) {
      return existing.trim();
    }
    const randPart =
      typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID().replace(/-/g, '').slice(0, 12).toUpperCase()
        : `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`.toUpperCase();
    existing = `DEV-${randPart}`;
    localStorage.setItem(DEVICE_ID_KEY, existing);
    return existing;
  } catch {
    return 'DEV-LOCAL-WORKSTATION';
  }
}

export function getClientDeviceName(): string {
  try {
    const saved = localStorage.getItem(DEVICE_NAME_KEY);
    if (saved && saved.trim()) return saved.trim();

    const ua = typeof navigator !== 'undefined' ? navigator.userAgent || '' : '';
    let os = 'Workstation';
    if (/Windows/i.test(ua)) os = 'Windows PC';
    else if (/Android/i.test(ua)) os = 'Android Device';
    else if (/iPhone|iPad|iOS/i.test(ua)) os = 'iOS Device';
    else if (/Macintosh|Mac OS/i.test(ua)) os = 'Mac';
    else if (/Linux/i.test(ua)) os = 'Linux PC';

    let browser = 'Browser';
    if (/Edg\//i.test(ua)) browser = 'Edge';
    else if (/Chrome\//i.test(ua)) browser = 'Chrome';
    else if (/Firefox\//i.test(ua)) browser = 'Firefox';
    else if (/Safari\//i.test(ua) && !/Chrome\//i.test(ua)) browser = 'Safari';

    const label = `${os} (${browser})`;
    localStorage.setItem(DEVICE_NAME_KEY, label);
    return label;
  } catch {
    return 'Store Workstation';
  }
}

export function getStoredAuthToken(): string | null {
  if (typeof window === 'undefined') return null;
  try {
    const rawSession =
      window.sessionStorage.getItem('ams_active_tab_session_v2') ||
      window.localStorage.getItem('ams_active_auth_session_v2');
    if (rawSession) {
      const parsed = JSON.parse(rawSession);
      if (parsed?.token) return parsed.token;
    }
    const legacyToken = window.localStorage.getItem('ams_session_token');
    if (legacyToken) return legacyToken;
  } catch {
    // ignore
  }
  return null;
}

export async function authFetch(url: string, init?: RequestInit): Promise<Response> {
  const headers = new Headers(init?.headers);
  if (!headers.has('X-Device-Id')) {
    headers.set('X-Device-Id', getClientDeviceId());
  }
  if (!headers.has('X-Device-Name')) {
    headers.set('X-Device-Name', getClientDeviceName());
  }
  if (!headers.has('Authorization')) {
    const token = getStoredAuthToken();
    if (token) {
      headers.set('Authorization', `Bearer ${token}`);
    }
  }
  const method = String(init?.method || 'GET').toUpperCase();
  let res: Response;
  try {
    res = await fetch(url, {
      ...init,
      cache: init?.cache ?? 'no-store',
      credentials: init?.credentials ?? 'include',
      headers,
    });
  } catch (err) {
    if (typeof window !== 'undefined' && url.startsWith('/api/')) {
      window.dispatchEvent(
        new CustomEvent('ams-db-connection-error', {
          detail: {
            message:
              'Network unavailable — current active database cannot be reached. Reconnect to resume using the same database.',
          },
        })
      );
    }
    throw err;
  }

  // Never automatically purge browser IndexedDB on response headers during container updates/rebuilds.

  const isOfflineModeCached = (() => {
    try {
      return typeof window !== 'undefined' && window.localStorage.getItem('ams_system_operating_mode') === 'OFFLINE';
    } catch {
      return false;
    }
  })();

  if (typeof window !== 'undefined' && res.status === 503 && url.startsWith('/api/') && !isOfflineModeCached) {
    try {
      const errBody = await res.clone().json().catch(() => null);
      if (errBody && (errBody.dbConnectionError || errBody.connectionBlocked)) {
        window.dispatchEvent(
          new CustomEvent('ams-db-connection-error', {
            detail: {
              message:
                errBody.error ||
                errBody.connectionError ||
                'Active database is currently unreachable. Reconnect to resume using the same database.',
              databaseIdentity: errBody.databaseIdentity,
            },
          })
        );
      }
    } catch {
      // ignore clone errors
    }
  } else if (typeof window !== 'undefined' && res.ok && url.startsWith('/api/') && !url.includes('/api/system/health')) {
    window.dispatchEvent(new CustomEvent('ams-db-connection-restored'));
  }

  if (
    res.status === 401 &&
    !url.includes('/api/auth/login') &&
    !url.includes('/api/auth/status') &&
    (typeof navigator === 'undefined' || navigator.onLine !== false)
  ) {
    purgeLegacyAuthStorage();
    window.dispatchEvent(new CustomEvent('ams-session-expired'));
  }

  // Manual Control Policy: Never trigger automatic background sync after API mutations.
  return res;
}

async function parseJsonSafe(res: Response): Promise<any> {
  const contentType = String(res.headers.get('content-type') || '').toLowerCase();
  const rawText = await res.text();
  const trimmed = rawText.trim();
  if (!trimmed) return {};
  const looksLikeHtml = trimmed.startsWith('<!') || trimmed.toLowerCase().startsWith('<html');
  if (looksLikeHtml || (!contentType.includes('application/json') && !contentType.includes('+json') && trimmed.startsWith('<'))) {
    throw new Error('NON_JSON_HTML_RESPONSE');
  }
  try {
    return JSON.parse(trimmed);
  } catch {
    throw new Error(`Invalid JSON response from server (HTTP ${res.status})`);
  }
}

async function authFetchRetryHtml(url: string, init?: RequestInit): Promise<{ res: Response; data: any }> {
  let res = await authFetch(url, init);
  try {
    const data = await parseJsonSafe(res);
    return { res, data };
  } catch (err: any) {
    if (err?.message === 'NON_JSON_HTML_RESPONSE') {
      await new Promise((r) => setTimeout(r, 350));
      res = await authFetch(url, init);
      const data = await parseJsonSafe(res);
      return { res, data };
    }
    throw err;
  }
}

function round2Local(val: number): number {
  return Math.round((Number(val) || 0) * 100) / 100;
}

function getLocalPrefixForAccountGroup(accountGroup: string, mainGroup?: string): string {
  const g = String(accountGroup || '').trim().toLowerCase();
  const m = String(mainGroup || '').trim().toLowerCase();
  if (g === 'customer' || g === 'customers') return 'Cus';
  if (g === 'supplier' || g === 'suppliers' || g === 'customer & supplier') return 'Sup';
  if (g === 'cash in hand' || g === 'cash') return 'Cash';
  if (g === 'bank' || g === 'bank accounts') return 'Bank';
  if (g === 'capital' || g === 'drawings') return 'Cap';
  if (g.includes('income') || g === 'sales income') return 'Inc';
  if (g.includes('salary') || g.includes('employee')) return 'Emp';
  if (
    g.includes('expense') ||
    g === 'electricity' ||
    g === 'rent' ||
    g === 'salaries' ||
    m.includes('expense')
  ) {
    return 'Exp';
  }
  if (m.includes('financial') || g === 'loans' || g === 'assets' || g === 'liabilities') {
    return 'Fin';
  }
  const letters = String(accountGroup || 'Oth').replace(/[^a-zA-Z]/g, '');
  if (letters.length >= 3) {
    return letters.charAt(0).toUpperCase() + letters.slice(1, 3).toLowerCase();
  }
  return 'Oth';
}

export const api = {
  /**
   * Fetch live system health and current active database connectivity (never masks disconnected DBs with cached/fake local DBs)
   */
  async getHealth(): Promise<HealthResponse> {
    try {
      const res = await authFetch('/api/system/health');
      const data = await res.json().catch(() => null);
      if (data && typeof data === 'object') {
        if (typeof window !== 'undefined') {
          if (!data?.database?.connected || data?.connectionBlocked || data?.cloudPersistence?.connectionBlocked) {
            window.dispatchEvent(
              new CustomEvent('ams-db-connection-error', {
                detail: {
                  message:
                    data?.connectionError ||
                    data?.database?.error ||
                    'Current active database cannot be reached. Reconnect to resume using the same database.',
                  databaseIdentity: data?.databaseIdentity || data?.cloudPersistence?.databaseIdentity,
                },
              })
            );
          } else {
            window.dispatchEvent(new CustomEvent('ams-db-connection-restored'));
          }
        }
        return data as HealthResponse;
      }
    } catch {
      // Unreachable
    }
    const errMsg =
      'Network unavailable — current active database cannot be reached. Reconnect to resume using the same database.';
    if (typeof window !== 'undefined') {
      window.dispatchEvent(
        new CustomEvent('ams-db-connection-error', {
          detail: { message: errMsg },
        })
      );
    }
    return {
      status: 'degraded',
      timestamp: new Date().toISOString(),
      service: 'Abrar Medical Store API',
      version: '2.12.0-ERP',
      environment: 'unreachable',
      uptimeSeconds: 0,
      nodeVersion: '',
      database: {
        connected: false,
        driver: 'sqlite3',
        path: 'Current Active Database (Unreachable)',
        latencyMs: 0,
        integrity: 'unknown',
        journalMode: 'WAL',
        foreignKeys: true,
        error: errMsg,
      },
      connectionBlocked: true,
      connectionError: errMsg,
      cloudPersistence: {
        connected: false,
        connectionBlocked: true,
        connectionError: errMsg,
      },
      localization: {
        currency: 'PKR',
        currencySymbol: 'Rs.',
        timezone: 'Asia/Karachi',
        timezoneOffset: '+05:00',
        locale: 'en-PK',
      },
    };
  },

  /**
   * Explicitly reconnect to the SAME current active database without switching databases
   */
  async reconnectDatabase(): Promise<{
    success: boolean;
    connected: boolean;
    blocked: boolean;
    error: string | null;
    status?: Record<string, unknown>;
  }> {
    const res = await fetch('/api/system/reconnect-db', {
      method: 'POST',
      cache: 'no-store',
      credentials: 'include',
      headers: {
        'Content-Type': 'application/json',
        ...(getStoredAuthToken() ? { Authorization: `Bearer ${getStoredAuthToken()}` } : {}),
      },
    });
    const data = await res.json().catch(() => ({
      success: false,
      connected: false,
      blocked: true,
      error: `Reconnect failed (HTTP ${res.status})`,
    }));
    if (typeof window !== 'undefined') {
      if (res.ok && data?.success) {
        window.dispatchEvent(new CustomEvent('ams-db-connection-restored'));
      } else {
        window.dispatchEvent(
          new CustomEvent('ams-db-connection-error', {
            detail: {
              message:
                data?.error ||
                'Unable to reach the current active database. Check network connection and retry.',
              databaseIdentity: data?.status?.databaseIdentity,
            },
          })
        );
      }
    }
    return data;
  },

  /**
   * Fetch comprehensive read-only dashboard analytics with optional date range filtering (with Offline Computation)
   */
  async getDashboardAnalytics(params?: { startDate?: string; endDate?: string }): Promise<any> {
    const qs = new URLSearchParams();
    if (params?.startDate) qs.set('startDate', params.startDate);
    if (params?.endDate) qs.set('endDate', params.endDate);
    const queryStr = qs.toString() ? `?${qs.toString()}` : '';
    try {
      const res = await authFetch(`/api/system/dashboard-analytics${queryStr}`);
      const data = await res.json();
      if (res.ok && data.success) {
        offlineStorage.cacheApiData('dashboard_analytics', data).catch(() => {});
        return data;
      }
    } catch {
      // Offline fallback: compute live metrics from local IndexedDB
    }

    const cached = await offlineStorage.getCachedApiData<any>('dashboard_analytics');
    const [items, accounts, batches, sales, purchases, cashBook, saleReturns] = await Promise.all([
      offlineStorage.getAll<any>('items'),
      offlineStorage.getAll<any>('accounts'),
      offlineStorage.getAll<any>('inventory'),
      offlineStorage.getAll<any>('sales'),
      offlineStorage.getAll<any>('purchases'),
      offlineStorage.getAll<any>('cash_book'),
      offlineStorage.getAll<any>('sale_returns'),
    ]);

    const today = getPakistanDateISO();
    const currentMonthPrefix = today.slice(0, 7);
    const start = params?.startDate || `${currentMonthPrefix}-01`;
    const end = params?.endDate || today;

    const addDaysLocal = (iso: string, days: number) => {
      const [y, m, d] = iso.split('-').map(Number);
      const dt = new Date(Date.UTC(y || 2026, (m || 1) - 1, d || 1));
      dt.setUTCDate(dt.getUTCDate() + days);
      return dt.toISOString().slice(0, 10);
    };
    const yesterday = addDaysLocal(today, -1);
    const nearExpiryCutoff = addDaysLocal(today, 90);

    const isCompleted = (status: any) => {
      const st = String(status || 'completed').toLowerCase();
      return st === 'completed' || st === 'posted';
    };

    const allCompletedSales = sales.filter((s) => isCompleted(s.status));
    const allCompletedPurchases = purchases.filter((p) => isCompleted(p.status));
    const allCompletedReturns = saleReturns.filter((r) => isCompleted(r.status));

    const periodSalesList = allCompletedSales.filter((s) => {
      const d = String(s.invoice_date || today).slice(0, 10);
      return d >= start && d <= end;
    });
    const todaySalesList = allCompletedSales.filter(
      (s) => String(s.invoice_date || '').slice(0, 10) === today
    );
    const yesterdaySalesList = allCompletedSales.filter(
      (s) => String(s.invoice_date || '').slice(0, 10) === yesterday
    );

    const periodPurchasesList = allCompletedPurchases.filter((p) => {
      const d = String(p.bill_date || today).slice(0, 10);
      return d >= start && d <= end;
    });
    const todayPurchasesList = allCompletedPurchases.filter(
      (p) => String(p.bill_date || '').slice(0, 10) === today
    );
    const yesterdayPurchasesList = allCompletedPurchases.filter(
      (p) => String(p.bill_date || '').slice(0, 10) === yesterday
    );

    const sumSales = (arr: any[]) =>
      round2Local(arr.reduce((s, r) => s + Number(r.net_total || 0), 0));
    const sumPurchases = (arr: any[]) =>
      round2Local(arr.reduce((s, r) => s + Number(r.net_total || r.total_payable || 0), 0));

    const cashAccs = accounts.filter(
      (a) => a.account_group === 'Cash in Hand' || a.account_code === '1010'
    );
    const bankAccs = accounts.filter(
      (a) => a.account_group === 'Bank' || a.account_group === 'Bank Accounts'
    );
    const custAccs = accounts.filter((a) =>
      ['Customer', 'Customers', 'Customer & Supplier'].includes(String(a.account_group || ''))
    );
    const supAccs = accounts.filter((a) =>
      ['Supplier', 'Suppliers', 'Customer & Supplier'].includes(String(a.account_group || ''))
    );

    const cashInHand = round2Local(
      cashAccs.reduce(
        (s, a) =>
          s +
          (a.current_balance_type === 'Credit'
            ? -Number(a.current_balance || 0)
            : Number(a.current_balance || 0)),
        0
      )
    );
    const bankBalance = round2Local(
      bankAccs.reduce(
        (s, a) =>
          s +
          (a.current_balance_type === 'Credit'
            ? -Number(a.current_balance || 0)
            : Number(a.current_balance || 0)),
        0
      )
    );
    const customerReceivable = round2Local(
      custAccs.reduce(
        (s, a) =>
          s +
          (['Debit', 'Dr'].includes(String(a.current_balance_type || ''))
            ? Number(a.current_balance || 0)
            : 0),
        0
      )
    );
    const supplierPayable = round2Local(
      supAccs.reduce(
        (s, a) =>
          s +
          (['Credit', 'Cr'].includes(String(a.current_balance_type || ''))
            ? Number(a.current_balance || 0)
            : 0),
        0
      )
    );

    const stockValuationCost = round2Local(
      batches.reduce(
        (s, b) => s + Math.max(0, Number(b.current_pack_qty || 0)) * Number(b.pack_cost || 0),
        0
      )
    );
    const stockValuationRetail = round2Local(
      batches.reduce(
        (s, b) =>
          s +
          Math.max(0, Number(b.current_pack_qty || 0)) *
            Number(b.pack_retail || b.retail_price || 0),
        0
      )
    );

    const activeItems = items.filter((i) => String(i.status || 'Active').toLowerCase() === 'active');
    const stockByItemMap = new Map<number, number>();
    batches.forEach((b) => {
      if (String(b.status || '') !== 'expired') {
        const cur = stockByItemMap.get(Number(b.item_id)) || 0;
        stockByItemMap.set(Number(b.item_id), cur + Number(b.total_stock_units || 0));
      }
    });

    const outOfStockItems = activeItems.filter((i) => (stockByItemMap.get(Number(i.id)) || 0) <= 0);
    const lowStockOnlyItems = activeItems.filter((i) => {
      const stk = stockByItemMap.get(Number(i.id)) || 0;
      const min = Number(i.minimum_stock || 0) > 0 ? Number(i.minimum_stock) : 10;
      return stk > 0 && stk <= min;
    });
    const nearExpiryBatches = batches.filter(
      (b) =>
        Number(b.total_stock_units || 0) > 0 &&
        b.expiry_date &&
        String(b.expiry_date).slice(0, 10) >= today &&
        String(b.expiry_date).slice(0, 10) <= nearExpiryCutoff
    );
    const expiredBatches = batches.filter(
      (b) =>
        Number(b.total_stock_units || 0) > 0 &&
        (String(b.status || '') === 'expired' ||
          (b.expiry_date && String(b.expiry_date).slice(0, 10) < today))
    );

    const accountMap = new Map(accounts.map((a) => [Number(a.id), a]));
    const townMap = new Map<string, { townName: string; invoiceCount: number; totalSales: number }>();
    periodSalesList.forEach((s) => {
      const acc = accountMap.get(Number(s.customer_account_id));
      const town =
        String(s.town_name || acc?.town_name || acc?.city || '').trim() || 'Unspecified Town';
      const entry = townMap.get(town) || { townName: town, invoiceCount: 0, totalSales: 0 };
      entry.invoiceCount += 1;
      entry.totalSales = round2Local(entry.totalSales + Number(s.net_total || 0));
      townMap.set(town, entry);
    });

    const monthlySalesMap = new Map<string, { label: string; sales: number; count: number }>();
    allCompletedSales.forEach((s) => {
      const m = String(s.invoice_date || today).slice(0, 7);
      const cur = monthlySalesMap.get(m) || { label: m, sales: 0, count: 0 };
      cur.sales = round2Local(cur.sales + Number(s.net_total || 0));
      cur.count += 1;
      monthlySalesMap.set(m, cur);
    });
    const monthlyReturnsMap = new Map<string, { returns: number; count: number }>();
    allCompletedReturns.forEach((r) => {
      const m = String(r.return_date || today).slice(0, 7);
      const cur = monthlyReturnsMap.get(m) || { returns: 0, count: 0 };
      cur.returns = round2Local(cur.returns + Number(r.total_refund_amount || 0));
      cur.count += 1;
      monthlyReturnsMap.set(m, cur);
    });
    const monthKeys = Array.from(
      new Set([...monthlySalesMap.keys(), ...monthlyReturnsMap.keys()])
    )
      .sort()
      .slice(-12);

    const salesVsReturnsSeries = monthKeys.map((m) => {
      const s = monthlySalesMap.get(m)?.sales || 0;
      const ret = monthlyReturnsMap.get(m)?.returns || 0;
      return {
        label: m,
        sales: s,
        returns: ret,
        netSales: round2Local(s - ret),
        salesCount: monthlySalesMap.get(m)?.count || 0,
        returnsCount: monthlyReturnsMap.get(m)?.count || 0,
      };
    });

    const cbPosted = cashBook.filter((cb) => cb.status !== 'cancelled');
    const recentReceipts = cbPosted
      .filter((cb) => Number(cb.receipt_amount || 0) > 0)
      .slice(0, 10)
      .map((cb) => ({
        id: cb.id,
        voucherNumber: cb.voucher_number,
        voucherDate: String(cb.voucher_date || today).slice(0, 10),
        partyName: cb.head_account_name || 'Customer',
        modeLabel: cb.cash_bank_account_name || 'Cash',
        category: cb.category,
        amount: Number(cb.receipt_amount || 0),
        narration: cb.narration || '',
        sourceRoute: 'cash-book-unified',
      }));
    const recentPayments = cbPosted
      .filter((cb) => Number(cb.payment_amount || 0) > 0)
      .slice(0, 10)
      .map((cb) => ({
        id: cb.id,
        voucherNumber: cb.voucher_number,
        voucherDate: String(cb.voucher_date || today).slice(0, 10),
        partyName: cb.head_account_name || 'Supplier',
        modeLabel: cb.cash_bank_account_name || 'Cash',
        category: cb.category,
        amount: Number(cb.payment_amount || 0),
        narration: cb.narration || '',
        sourceRoute: 'cash-book-unified',
      }));

    if (cached && cached.success) {
      return {
        ...cached,
        offline: true,
        summaryCards: {
          ...(cached.summaryCards || {}),
          todaySales: sumSales(todaySalesList) || cached.summaryCards?.todaySales || 0,
          todaySalesCount: todaySalesList.length || cached.summaryCards?.todaySalesCount || 0,
          periodSales: sumSales(periodSalesList) || cached.summaryCards?.periodSales || 0,
          periodSalesCount: periodSalesList.length || cached.summaryCards?.periodSalesCount || 0,
          todayPurchases:
            sumPurchases(todayPurchasesList) || cached.summaryCards?.todayPurchases || 0,
          todayPurchasesCount:
            todayPurchasesList.length || cached.summaryCards?.todayPurchasesCount || 0,
          periodPurchases:
            sumPurchases(periodPurchasesList) || cached.summaryCards?.periodPurchases || 0,
          cashInHand: cashInHand || cached.summaryCards?.cashInHand || 0,
          bankBalance: bankBalance || cached.summaryCards?.bankBalance || 0,
          totalReceivables: customerReceivable || cached.summaryCards?.totalReceivables || 0,
          totalPayables: supplierPayable || cached.summaryCards?.totalPayables || 0,
          totalItems: activeItems.length || cached.summaryCards?.totalItems || 0,
          totalStockValuationCost:
            stockValuationCost || cached.summaryCards?.totalStockValuationCost || 0,
          totalStockValuationRetail:
            stockValuationRetail || cached.summaryCards?.totalStockValuationRetail || 0,
        },
      };
    }

    return {
      success: true,
      offline: true,
      filters: {
        startDate: start,
        endDate: end,
        todayIso: today,
        yesterdayIso: yesterday,
        currentMonthPrefix,
      },
      summaryCards: {
        todaySales: sumSales(todaySalesList),
        todaySalesCount: todaySalesList.length,
        yesterdaySales: sumSales(yesterdaySalesList),
        yesterdaySalesCount: yesterdaySalesList.length,
        periodSales: sumSales(periodSalesList),
        periodSalesCount: periodSalesList.length,
        todayPurchases: sumPurchases(todayPurchasesList),
        todayPurchasesCount: todayPurchasesList.length,
        yesterdayPurchases: sumPurchases(yesterdayPurchasesList),
        yesterdayPurchasesCount: yesterdayPurchasesList.length,
        periodPurchases: sumPurchases(periodPurchasesList),
        periodPurchasesCount: periodPurchasesList.length,
        todayGrossProfit: 0,
        periodGrossProfit: 0,
        periodNetRevenue: sumSales(periodSalesList),
        periodCostOfGoods: 0,
        hasReliableCostData: false,
        monthlySales: monthlySalesMap.get(currentMonthPrefix)?.sales || 0,
        monthlySalesCount: monthlySalesMap.get(currentMonthPrefix)?.count || 0,
        monthlyPurchases: 0,
        monthlyPurchasesCount: 0,
        totalReceivables: customerReceivable,
        receivablesCustomerCount: custAccs.filter((a) => Number(a.current_balance || 0) > 0).length,
        totalPayables: supplierPayable,
        payablesSupplierCount: supAccs.filter((a) => Number(a.current_balance || 0) > 0).length,
        cashInHand,
        bankBalance,
        totalStockValuationCost: stockValuationCost,
        totalStockValuationRetail: stockValuationRetail,
        activeBatchesCount: batches.filter((b) => Number(b.current_pack_qty || 0) > 0).length,
        totalItems: activeItems.length,
        lowStockItemsCount: lowStockOnlyItems.length,
        outOfStockItemsCount: outOfStockItems.length,
        nearExpiryItemsCount: nearExpiryBatches.length,
        expiredItemsCount: expiredBatches.length,
      },
      salesGraph: {
        daily: [],
        weekly: [],
        monthly: monthKeys
          .map((m) => monthlySalesMap.get(m))
          .filter(Boolean) as Array<{ label: string; sales: number; count: number }>,
        yearly: [],
      },
      townWiseSales: Array.from(townMap.values())
        .sort((a, b) => b.totalSales - a.totalSales)
        .slice(0, 12),
      purchaseVsSales: [],
      salesVsReturns: salesVsReturnsSeries,
      profitAnalysis: {
        hasReliableCostData: false,
        daily: [],
        monthly: [],
        byAccount: [],
        byItem: [],
      },
      tables: {
        topSellingItems: [],
        slowMovingItems: [],
        recentSales: allCompletedSales.slice(0, 10).map((s) => ({
          id: s.id,
          invoiceNumber: s.invoice_number,
          invoiceDate: String(s.invoice_date || today).slice(0, 10),
          customerName: s.customer_name || 'Walk-in Customer',
          paymentType: s.payment_mode,
          netTotal: Number(s.net_total || 0),
          paidAmount: Number(s.paid_amount || 0),
          status: s.status,
        })),
        recentPurchases: allCompletedPurchases.slice(0, 10).map((p) => ({
          id: p.id,
          billNumber: p.bill_number,
          billDate: String(p.bill_date || today).slice(0, 10),
          supplierName: p.supplier_name || 'Supplier',
          paymentMode: p.payment_mode,
          netTotal: Number(p.net_total || 0),
          paidAmount: Number(p.paid_amount || 0),
          status: p.status,
        })),
        recentReceipts,
        recentPayments,
        lowStockItems: lowStockOnlyItems.slice(0, 15),
        outOfStockItems: outOfStockItems.slice(0, 15),
        nearExpiryItems: nearExpiryBatches.slice(0, 15),
        expiredItems: expiredBatches.slice(0, 15),
        topCustomers: [],
        outstandingCustomers: [],
      },
    };
  },

  /**
   * Fetch detailed database diagnostics and table schemas
   */
  async getDatabaseStatus(): Promise<DatabaseStatusResponse> {
    try {
      const res = await authFetch('/api/system/database');
      const data = await res.json().catch(() => null);
      if (res.ok && data) {
        return data;
      }
      if (data && typeof data === 'object') {
        return data as DatabaseStatusResponse;
      }
    } catch {
      // Unreachable
    }
    return {
      success: false,
      diagnostics: {
        connected: false,
        databasePath: 'Current Active Database (Unreachable)',
        fileSizeBytes: 0,
        journalMode: 'WAL',
        foreignKeysEnabled: true,
        integrityCheck: 'unknown',
        tablesCount: 0,
        error: 'Network unavailable — active database cannot be reached.',
      },
      tables: [],
    } as any;
  },

  /**
   * Fetch company and localization settings (with Offline Local Fallback)
   */
  async getCompanySettings(): Promise<SettingsResponse> {
    try {
      const res = await authFetch('/api/system/settings');
      if (res.ok) {
        const data = await res.json();
        if (data?.data) {
          offlineStorage.put('company_settings', data.data).catch(() => {});
        }
        return data;
      }
    } catch {
      // Offline fallback
    }
    const allSettings = await offlineStorage.getAll<any>('company_settings');
    const localSetting = allSettings[0] || {
      id: 1,
      store_name: 'ABRAR MEDICAL STORE',
      tagline: 'Complete Healthcare & Pharmaceutical Distributors',
      address: 'Main Commercial Market, Lahore',
      phone: '+92 42 35789000',
      currency_code: 'PKR',
      currency_symbol: 'Rs.',
      batch_wise_sales: 1,
      batch_wise_purchase: 1,
      allow_negative_stock: 1,
    };
    return {
      success: true,
      data: localSetting,
    } as any;
  },

  /**
   * Save Store, Printing & Backup Settings permanently
   */
  async updateCompanySettings(payload: Record<string, unknown>): Promise<{
    success: boolean;
    message: string;
    data: any;
  }> {
    const res = await authFetch('/api/system/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = await res.json();
    if (!res.ok || !data.success) {
      throw new Error(data.error || 'Failed to save settings');
    }
    return data;
  },

  /**
   * Save independent Batch-Wise Sales / Batch-Wise Purchase / Negative Stock toggles permanently
   */
  async updateBatchSettings(payload: {
    batch_wise_sales?: number | boolean;
    batch_wise_purchase?: number | boolean;
    allow_negative_stock?: number | boolean;
  }): Promise<{
    success: boolean;
    data: any;
  }> {
    const res = await authFetch('/api/system/batch-settings', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = await res.json();
    if (!res.ok || !data.success) {
      throw new Error(data.error || 'Failed to save batch settings');
    }
    return data;
  },

  /**
   * Backup & Recovery - List all backups and configuration
   */
  async getBackups(): Promise<{
    success: boolean;
    backupDirectory: string;
    configuredDirectory: string;
    autoDailyBackup: boolean;
    autoBackupBeforeChanges: boolean;
    backupRetentionDays: number;
    backups: any[];
  }> {
    const res = await authFetch('/api/system/backups');
    const data = await res.json();
    if (!res.ok || !data.success) {
      throw new Error(data.error || 'Failed to load backup history');
    }
    return data;
  },

  /**
   * Backup & Recovery - Create Manual Backup Now
   */
  async createBackup(notes?: string): Promise<{
    success: boolean;
    message: string;
    backup: any;
  }> {
    const res = await authFetch('/api/system/backups/create', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ notes }),
    });
    const data = await res.json();
    if (!res.ok || !data.success) {
      throw new Error(data.error || 'Failed to create backup');
    }
    return data;
  },

  /**
   * Backup & Recovery - Verify Backup Integrity Before Restoration
   */
  async verifyBackup(backupId: number): Promise<{
    success: boolean;
    verification: any;
  }> {
    const res = await authFetch('/api/system/backups/verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ backupId }),
    });
    const data = await res.json();
    if (!res.ok || !data.success) {
      throw new Error(data.error || 'Backup verification failed');
    }
    return data;
  },

  /**
   * Backup & Recovery - Restore Database from Backup (with automatic pre-restore safety backup)
   */
  async restoreBackup(backupId: number, confirmText: string): Promise<{
    success: boolean;
    safetyBackup: any;
    restoredVerification: any;
    message: string;
  }> {
    const res = await authFetch('/api/system/backups/restore', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ backupId, confirmText }),
    });
    const data = await res.json();
    if (!res.ok || !data.success) {
      throw new Error(data.error || 'Database restoration failed');
    }
    return data;
  },

  /**
   * Backup & Recovery - Download Backup File
   */
  async downloadBackup(backupId: number, filename: string): Promise<void> {
    const res = await authFetch(`/api/system/backups/download/${backupId}`);
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.error || 'Failed to download backup file');
    }
    const blob = await res.blob();
    const url = window.URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.URL.revokeObjectURL(url);
  },

  /**
   * Download Windows Desktop / Local Server Installer (.zip) or Shortcut (.bat)
   */
  async downloadWindowsInstaller(type: 'full' | 'shortcut' = 'full'): Promise<void> {
    const res = await authFetch(`/api/system/windows-installer/download?type=${encodeURIComponent(type)}`);
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.error || 'Failed to generate Windows installation file.');
    }
    const blob = await res.blob();
    const url = window.URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download =
      type === 'shortcut'
        ? 'Install-Abrar-Medical-Store-Shortcut.bat'
        : 'Abrar-Medical-Store-Windows-Installer.zip';
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.URL.revokeObjectURL(url);
  },

  /**
   * System Administration - Get Demo / Testing Data Preview Summary
   */
  async getDemoDataSummary(): Promise<{
    success: boolean;
    demoSummary: {
      demoSales: number;
      demoPurchases: number;
      demoVouchers: number;
      demoStockAdjustments: number;
      expiredSessions: number;
      resolvedErrorLogs: number;
      demoAuditLogs?: number;
      demoItems: number;
      totalDemoRecords: number;
    };
    genuineProtected: {
      genuineItems: number;
      genuineAccounts: number;
      genuineSales: number;
      genuinePurchases: number;
      inventoryBatches: number;
    };
  }> {
    const res = await authFetch('/api/system/demo-data');
    const data = await res.json();
    if (!res.ok || !data.success) {
      throw new Error(data.error || 'Failed to inspect system demo data');
    }
    return data;
  },

  /**
   * System Administration - Clear Temporary / Demo Data
   * Safeguards genuine business records and takes an automatic safety backup
   */
  async clearDemoData(): Promise<{
    success: boolean;
    message: string;
    result: {
      deletedSales: number;
      deletedSaleItems: number;
      deletedPurchases: number;
      deletedPurchaseItems: number;
      deletedVouchers: number;
      deletedAdjustments: number;
      deletedSessions: number;
      deletedResolvedErrors: number;
      deletedDemoItems: number;
      totalCleared: number;
    };
    safetyBackup: {
      filename: string;
      sizeBytes: number;
    };
  }> {
    const res = await authFetch('/api/system/demo-data/clear', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
    });
    const data = await res.json();
    if (!res.ok || !data.success) {
      throw new Error(data.error || 'Failed to clear temporary / demo data');
    }
    return data;
  },

  /**
   * System Administration - Clear Temporary / Demo Logs
   */
  async clearDemoLogs(): Promise<{
    success: boolean;
    message: string;
    result: {
      deletedErrorLogs: number;
      deletedDemoAuditLogs: number;
      deletedExpiredSessions: number;
      totalLogsCleared: number;
    };
  }> {
    const res = await authFetch('/api/system/demo-logs/clear', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
    });
    const data = await res.json();
    if (!res.ok || !data.success) {
      throw new Error(data.error || 'Failed to clear demo logs');
    }
    return data;
  },

  /**
   * System Administration - Fetch Application & Database Error Logs
   */
  async getSystemErrorLogs(): Promise<{ success: boolean; logs: any[] }> {
    const res = await authFetch('/api/system/error-logs');
    const data = await res.json();
    if (!res.ok || !data.success) {
      throw new Error(data.error || 'Failed to fetch error logs');
    }
    return data;
  },

  /**
   * System Administration - Mark Error Log Resolved
   */
  async resolveSystemErrorLog(id: number): Promise<{ success: boolean; message: string }> {
    const res = await authFetch(`/api/system/error-logs/${id}/resolve`, {
      method: 'POST',
    });
    const data = await res.json();
    if (!res.ok || !data.success) {
      throw new Error(data.error || 'Failed to resolve error log');
    }
    return data;
  },

  /**
   * System Administration - Fetch Complete System Information, Version & LAN Readiness
   */
  async getSystemInfo(): Promise<any> {
    const res = await authFetch('/api/system/info');
    const data = await res.json();
    if (!res.ok || !data.success) {
      throw new Error(data.error || 'Failed to load system information');
    }
    return data;
  },

  /**
   * Fetch module catalog and readiness states
   */
  async getModules(): Promise<ModulesResponse> {
    const res = await authFetch('/api/system/modules');
    if (!res.ok) {
      throw new Error(`Module catalog request failed with status: ${res.status}`);
    }
    return res.json();
  },

  /**
   * Run live PRAGMA integrity check on the SQLite file
   */
  async runIntegrityCheck(): Promise<{ success: boolean; result: string; timestamp: string }> {
    const res = await authFetch('/api/system/integrity-check', { method: 'POST' });
    if (!res.ok) {
      throw new Error(`Integrity check request failed with status: ${res.status}`);
    }
    return res.json();
  },

  /**
   * Items Master - Fetch all items with search & filtering
   */
  async getItems(params?: {
    q?: string;
    category?: string;
    company?: string;
    status?: string;
    lowStock?: boolean;
    sortBy?: string;
    sortOrder?: 'asc' | 'desc';
  }) {
    const query = new URLSearchParams();
    if (params?.q) query.append('q', params.q);
    if (params?.category) query.append('category', params.category);
    if (params?.company) query.append('company', params.company);
    if (params?.status) query.append('status', params.status);
    if (params?.lowStock) query.append('lowStock', 'true');
    if (params?.sortBy) query.append('sortBy', params.sortBy);
    if (params?.sortOrder) query.append('sortOrder', params.sortOrder);

    try {
      if (isOfflineOperatingMode()) throw new Error('AMS_OFFLINE_MODE');
      const res = await authFetch(`/api/items?${query.toString()}`);
      if (res.ok) {
        const data = await res.json();
        if (Array.isArray(data.items)) {
          const existingLocal = await offlineStorage.getAll<any>('items').catch(() => []);

          const localById = new Map<number, any>();
          const localByCode = new Map<string, any>();
          for (const loc of existingLocal) {
            if (loc?.id) localById.set(Number(loc.id), loc);
            if (loc?.item_code) localByCode.set(String(loc.item_code).toLowerCase(), loc);
          }

          const toCache: any[] = [];
          const seenIds = new Set<number>();
          const seenCodes = new Set<string>();
          const enrichedItems = data.items.map((srvItem: any) => {
            seenIds.add(Number(srvItem.id));
            if (srvItem?.item_code) seenCodes.add(String(srvItem.item_code).toLowerCase());
            const loc =
              localById.get(Number(srvItem.id)) ||
              localByCode.get(String(srvItem.item_code || '').toLowerCase());
            if (loc && isUnsyncedRecordStatus(loc.sync_status)) {
              return loc;
            }
            const merged = {
              ...srvItem,
              sync_status: 'synced' as const,
              sync_error: null,
              local_modified: false,
            };
            toCache.push(merged);
            return merged;
          });

          let mergedExtraCount = 0;
          const qLower = String(params?.q || '').trim().toLowerCase();
          for (const loc of existingLocal) {
            if (!isUnsyncedRecordStatus(loc?.sync_status)) {
              continue;
            }
            const locCode = String(loc?.item_code || '').toLowerCase();
            if (seenIds.has(Number(loc.id)) || (locCode && seenCodes.has(locCode))) {
              continue;
            }
            if (qLower) {
              const hay = `${loc.item_code || ''} ${loc.item_name || ''} ${loc.generic_name || ''} ${loc.company_name || ''} ${loc.barcode || ''}`.toLowerCase();
              if (!hay.includes(qLower)) continue;
            }
            if (params?.category && params.category !== 'all' && String(loc.category || '') !== params.category) {
              continue;
            }
            if (params?.company && params.company !== 'all' && String(loc.company_name || '') !== params.company) {
              continue;
            }
            if (
              params?.status &&
              params.status !== 'all' &&
              String(loc.status || 'Active').toLowerCase() !== params.status.toLowerCase()
            ) {
              continue;
            }
            if (
              params?.lowStock &&
              Number(loc.opening_stock ?? loc.current_stock ?? 0) >
                Number(loc.minimum_stock ?? loc.reorder_level ?? 10)
            ) {
              continue;
            }
            enrichedItems.push(loc);
            mergedExtraCount++;
          }

          if (toCache.length > 0) {
            offlineStorage.bulkPut('items', toCache).catch(() => {});
          }

          if (mergedExtraCount > 0) {
            const sortKey = params?.sortBy || 'item_name';
            const dir = params?.sortOrder === 'desc' ? -1 : 1;
            enrichedItems.sort((a: any, b: any) => {
              const av = a?.[sortKey];
              const bv = b?.[sortKey];
              if (typeof av === 'number' || typeof bv === 'number') {
                return ((Number(av) || 0) - (Number(bv) || 0)) * dir;
              }
              return String(av || '').localeCompare(String(bv || '')) * dir;
            });

            const allForStats = data.items.length === 0 ? existingLocal : enrichedItems;
            const cats = Array.from(new Set(allForStats.map((i: any) => i.category).filter(Boolean))).sort();
            const comps = Array.from(new Set(allForStats.map((i: any) => i.company_name).filter(Boolean))).sort();
            const computedStats = {
              totalItems: allForStats.length,
              activeItems: allForStats.filter((i: any) => String(i.status || 'Active') === 'Active').length,
              lowStockItems: allForStats.filter(
                (i: any) =>
                  Number(i.opening_stock ?? i.current_stock ?? 0) <=
                  Number(i.minimum_stock ?? i.reorder_level ?? 10)
              ).length,
              totalTradeValue: round2Local(
                allForStats.reduce(
                  (s: number, i: any) =>
                    s + Math.max(0, Number(i.opening_stock ?? i.current_stock ?? 0)) * Number(i.trade_price || i.purchase_price || 0),
                  0
                )
              ),
              totalRetailValue: round2Local(
                allForStats.reduce(
                  (s: number, i: any) =>
                    s + Math.max(0, Number(i.opening_stock ?? i.current_stock ?? 0)) * Number(i.retail_price || 0),
                  0
                )
              ),
              totalStockUnits: round2Local(
                allForStats.reduce(
                  (s: number, i: any) => s + Math.max(0, Number(i.opening_stock ?? i.current_stock ?? 0)),
                  0
                )
              ),
            };
            return {
              ...data,
              items: enrichedItems,
              stats: data.items.length === 0 ? computedStats : data.stats || computedStats,
              filters: {
                categories: cats.length > 0 ? cats : data.filters?.categories || [],
                companies: comps.length > 0 ? comps : data.filters?.companies || [],
              },
            };
          }

          return { ...data, items: enrichedItems };
        }
        return data;
      }
    } catch {
      // Offline fallback: serve directly from latest synchronized IndexedDB
    }
    const [allLocalItems, allBatches] = await Promise.all([
      offlineSyncManager.searchLocalItems(params?.q || '', 0),
      offlineStorage.getAll<any>('inventory'),
    ]);

    const packStockByItemId = new Map<number, number>();
    for (const b of allBatches) {
      const iid = Number(b.item_id || 0);
      if (iid <= 0) continue;
      const upp = Math.max(1, Number(b.units_per_pack || 1));
      const units = Number(b.total_stock_units ?? b.quantity_in_stock ?? b.quantity ?? 0);
      const packs = b.current_pack_qty !== undefined ? Number(b.current_pack_qty) : units / upp;
      packStockByItemId.set(iid, (packStockByItemId.get(iid) || 0) + packs);
    }

    const categoriesSet = new Set<string>();
    const companiesSet = new Set<string>();
    for (const it of allLocalItems) {
      if (it.category) categoriesSet.add(String(it.category));
      if (it.company_name) companiesSet.add(String(it.company_name));
    }

    let filtered = allLocalItems.map((it) => {
      const livePacks = packStockByItemId.has(Number(it.id))
        ? round2Local(packStockByItemId.get(Number(it.id))!)
        : Number(it.opening_stock ?? it.current_stock ?? 0);
      return {
        ...it,
        opening_stock: livePacks,
        current_stock: livePacks,
      };
    });

    if (params?.category && params.category !== 'all') {
      filtered = filtered.filter((i) => String(i.category || '') === params.category);
    }
    if (params?.company && params.company !== 'all') {
      filtered = filtered.filter((i) => String(i.company_name || '') === params.company);
    }
    if (params?.status && params.status !== 'all') {
      filtered = filtered.filter(
        (i) => String(i.status || 'Active').toLowerCase() === params.status!.toLowerCase()
      );
    }
    if (params?.lowStock) {
      filtered = filtered.filter(
        (i) =>
          Number(i.opening_stock || 0) <=
          Number(i.minimum_stock ?? i.reorder_level ?? 10)
      );
    }

    const stats = {
      totalItems: allLocalItems.length,
      activeItems: allLocalItems.filter((i) => String(i.status || 'Active') === 'Active').length,
      lowStockItems: allLocalItems.filter((i) => {
        const st = packStockByItemId.has(Number(i.id))
          ? packStockByItemId.get(Number(i.id))!
          : Number(i.opening_stock || 0);
        return st <= Number(i.minimum_stock ?? i.reorder_level ?? 10);
      }).length,
      totalStockValue: round2Local(
        allLocalItems.reduce((sum, i) => {
          const st = packStockByItemId.has(Number(i.id))
            ? packStockByItemId.get(Number(i.id))!
            : Number(i.opening_stock || 0);
          return sum + Math.max(0, st) * Number(i.purchase_price || 0);
        }, 0)
      ),
    };

    return {
      success: true,
      items: filtered,
      stats,
      categories: Array.from(categoriesSet).sort(),
      companies: Array.from(companiesSet).sort(),
      offline: true,
    };
  },

  /**
   * Items Master - Get Next Automatic Sequential Item Code (from persistent SQLite DB with Offline Support)
   */
  async getNextItemCode(): Promise<{
    success: boolean;
    prefix: string;
    next_number: number;
    next_code: string;
  }> {
    try {
      const res = await authFetch('/api/items/next-code');
      if (res.ok) {
        const data = await res.json();
        if (data && data.next_code) {
          return data;
        }
      }
    } catch {
      // Offline fallback: compute highest numeric item code from local IndexedDB
    }
    const localItems = await offlineStorage.getAll<any>('items');
    let maxNum = 10000;
    let latestPrefix = '';
    for (const it of localItems) {
      const code = String(it?.item_code || '').trim();
      const m = code.match(/^([^\d]*?)(\d+)$/);
      if (m) {
        latestPrefix = m[1] || '';
        const n = parseInt(m[2], 10);
        if (!Number.isNaN(n) && n > maxNum) {
          maxNum = n;
        }
      }
    }
    const nextNum = maxNum + 1;
    const nextCode = `${latestPrefix}${nextNum}`;
    return {
      success: true,
      prefix: latestPrefix,
      next_number: nextNum,
      next_code: nextCode,
    };
  },

  /**
   * Items Master - Check if Item Code exists
   */
  async checkItemCode(code: string, excludeId?: number): Promise<{ exists: boolean }> {
    try {
      const query = excludeId ? `?excludeId=${excludeId}` : '';
      const res = await authFetch(`/api/items/check-code/${encodeURIComponent(code)}${query}`);
      if (res.ok) {
        return await res.json();
      }
    } catch {
      // Offline fallback
    }
    const localItems = await offlineStorage.getAll<any>('items');
    const exists = localItems.some(
      (i) =>
        String(i.item_code || '').toLowerCase() === String(code || '').trim().toLowerCase() &&
        (!excludeId || Number(i.id) !== Number(excludeId))
    );
    return { exists };
  },

  /**
   * Items Master - Fetch all existing Item Companies from database & saved items
   */
  async getItemCompanies(): Promise<{ success: boolean; companies: string[] }> {
    try {
      const res = await authFetch('/api/items/companies');
      if (res.ok) {
        const data = await res.json();
        if (Array.isArray(data.companies)) {
          offlineStorage.cacheApiData('item_companies_list', data.companies).catch(() => {});
          return data;
        }
      }
    } catch {
      // Offline fallback
    }
    const cached = (await offlineStorage.getCachedApiData<string[]>('item_companies_list')) || [];
    const allItems = await offlineStorage.getAll<any>('items').catch(() => []);
    const byKey = new Map<string, string>();
    for (const c of cached) {
      const clean = String(c || '').trim().replace(/\s+/g, ' ');
      if (clean && !byKey.has(clean.toLowerCase())) {
        byKey.set(clean.toLowerCase(), clean);
      }
    }
    for (const it of allItems) {
      const clean = String(it?.company_name || '').trim().replace(/\s+/g, ' ');
      if (clean && !byKey.has(clean.toLowerCase())) {
        byKey.set(clean.toLowerCase(), clean);
      }
    }
    const companies = Array.from(byKey.values()).sort((a, b) =>
      a.localeCompare(b, undefined, { sensitivity: 'base' })
    );
    return { success: true, companies };
  },

  /**
   * Items Master - Permanently add a new Company Name with case-insensitive duplicate prevention
   */
  async createItemCompany(companyName: string): Promise<{
    success: boolean;
    company: string;
    companies: string[];
    message?: string;
  }> {
    const cleanCompany = String(companyName || '').trim().replace(/\s+/g, ' ');
    if (!cleanCompany) {
      throw new Error('Company name is required.');
    }
    try {
      const res = await authFetch('/api/items/companies', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ company_name: cleanCompany }),
      });
      const data = await res.json();
      if (res.ok && data.success) {
        if (Array.isArray(data.companies)) {
          offlineStorage.cacheApiData('item_companies_list', data.companies).catch(() => {});
        }
        return data;
      }
      if (res.status >= 400 && res.status < 500 && data.error) {
        throw new Error(data.error);
      }
    } catch (err: any) {
      if (!isOfflineNetworkError(err)) {
        throw err;
      }
    }

    const current = await this.getItemCompanies();
    const dup = current.companies.find((c) => c.toLowerCase() === cleanCompany.toLowerCase());
    if (dup) {
      throw new Error(`Company "${dup}" already exists. Duplicate company names are not allowed.`);
    }
    const updated = [...current.companies, cleanCompany].sort((a, b) =>
      a.localeCompare(b, undefined, { sensitivity: 'base' })
    );
    await offlineStorage.cacheApiData('item_companies_list', updated).catch(() => {});
    return {
      success: true,
      company: cleanCompany,
      companies: updated,
      message: `Company "${cleanCompany}" added successfully.`,
    };
  },

  /**
   * Items Master - Create Item (with Offline Local Persistence & Sync Queue)
   */
  async createItem(item: any) {
    const nowIso = new Date().toISOString();
    const deviceId = offlineSyncManager.getState().deviceId;
    try {
      const res = await authFetch('/api/items', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(item),
      });
      const data = await res.json();
      if (res.ok && data.success) {
        if (data.item) {
          const syncedItem = {
            ...data.item,
            sync_status: 'synced' as const,
            local_modified: false,
            sync_error: null,
            updated_at: data.item.updated_at || nowIso,
            created_at: data.item.created_at || nowIso,
          };
          await offlineStorage.put('items', syncedItem);
          data.item = syncedItem;
          await offlineSyncManager.refreshPendingCount();
        }
        return data;
      }
      if (res.status >= 400 && res.status < 500 && data.error) {
        throw new Error(data.error);
      }
    } catch (err: any) {
      if (!isOfflineNetworkError(err)) {
        throw err;
      }
    }

    const allItems = await offlineStorage.getAll<any>('items');
    const maxId = allItems.reduce((m, i) => Math.max(m, Number(i.id || 0)), 0);
    const codeInfo = await this.getNextItemCode();
    const nextCode = String(item.item_code || '').trim() || codeInfo.next_code;
    const localItem: any = {
      id: maxId + 1,
      item_code: nextCode,
      barcode: item.barcode || '',
      item_name: String(item.item_name || '').trim(),
      generic_name: item.generic_name || '',
      category: item.category || 'Medicine',
      company_name: item.company_name || '',
      packing: item.packing || '1x1',
      carton: item.carton ? Number(item.carton) : null,
      boxes_per_carton: item.boxes_per_carton ? Number(item.boxes_per_carton) : null,
      strips_per_box: item.strips_per_box ? Number(item.strips_per_box) : null,
      tablets_per_strip: item.tablets_per_strip ? Number(item.tablets_per_strip) : null,
      units_per_strip: item.units_per_strip || item.tablets_per_strip ? Number(item.units_per_strip || item.tablets_per_strip) : 1,
      units_per_pack: item.units_per_pack ? Number(item.units_per_pack) : 1,
      purchase_unit: item.purchase_unit || 'Box',
      purchase_price: round2Local(item.purchase_price || 0),
      trade_price: round2Local(item.trade_price || item.purchase_price || 0),
      wholesale_price: round2Local(item.wholesale_price || item.retail_price || 0),
      retail_price: round2Local(item.retail_price || 0),
      loose_rate: round2Local(item.loose_rate || 0),
      tax_percent: round2Local(item.tax_percent || 0),
      discount_percent: round2Local(item.discount_percent || 0),
      minimum_stock: Number(item.minimum_stock ?? item.reorder_level ?? 10),
      reorder_level: Number(item.reorder_level ?? item.minimum_stock ?? 10),
      opening_stock: Number(item.opening_stock || 0),
      rack_number: item.rack_number || item.rack_location || '',
      rack_location: item.rack_location || item.rack_number || '',
      has_variants: item.has_variants ? 1 : 0,
      image_id: item.image_id || null,
      image_url: item.image_url || '',
      thumbnail_url: item.thumbnail_url || '',
      status: item.status || 'Active',
      sync_status: 'pending',
      local_modified: true,
      sync_error: null,
      created_at: nowIso,
      updated_at: nowIso,
    };
    await offlineStorage.put('items', localItem);
    const txId = `ITEM-CREATE-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    await offlineStorage.enqueueSync({
      client_tx_id: txId,
      device_id: deviceId,
      action: 'CREATE_ITEM',
      entity: 'items',
      local_id: localItem.id,
      payload: localItem,
      created_at: nowIso,
    });
    await offlineSyncManager.refreshPendingCount();
    return {
      success: true,
      offline: true,
      item: localItem,
      data: localItem,
      message: 'Item saved locally (Offline Mode). Saved locally. Use Manual Sync when you are ready.',
    };
  },

  /**
   * Items Master - Update Item (with Offline Local Persistence & Sync Queue)
   */
  async updateItem(id: number, item: any) {
    const nowIso = new Date().toISOString();
    const deviceId = offlineSyncManager.getState().deviceId;
    const prevLocal = await offlineStorage.get<any>('items', Number(id)).catch(() => undefined);
    try {
      const res = await authFetch(`/api/items/${id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(item),
      });
      const data = await res.json();
      if (res.ok && data.success) {
        if (data.item) {
          const syncedItem = {
            ...data.item,
            sync_status: 'synced' as const,
            local_modified: false,
            sync_error: null,
            updated_at: data.item.updated_at || nowIso,
            created_at: prevLocal?.created_at || data.item.created_at || nowIso,
          };
          await offlineStorage.put('items', syncedItem);
          data.item = syncedItem;
          await offlineSyncManager.refreshPendingCount();
        }
        return data;
      }
      if (res.status >= 400 && res.status < 500 && data.error) {
        throw new Error(data.error);
      }
    } catch (err: any) {
      if (!isOfflineNetworkError(err)) {
        throw err;
      }
    }

    const existing = prevLocal || { id: Number(id) };
    const updatedItem: any = {
      ...existing,
      ...item,
      id: Number(id),
      sync_status: 'pending',
      local_modified: true,
      sync_error: null,
      created_at: existing.created_at || nowIso,
      updated_at: nowIso,
    };
    await offlineStorage.put('items', updatedItem);
    const txId = `ITEM-UPD-${id}-${Date.now()}`;
    await offlineStorage.enqueueSync({
      client_tx_id: txId,
      device_id: deviceId,
      action: 'UPDATE_ITEM',
      entity: 'items',
      local_id: id,
      payload: updatedItem,
      created_at: nowIso,
    });
    await offlineSyncManager.refreshPendingCount();
    return {
      success: true,
      offline: true,
      item: updatedItem,
      data: updatedItem,
      message: 'Item updated locally (Offline Mode). Saved locally. Use Manual Sync when you are ready.',
    };
  },

  /**
   * Items Master - Safe Transactional Purchase Price & Retail/Loose Rate Cascade Update (with Offline Support)
   */
  async updateItemPriceCascade(
    id: number,
    payload: {
      new_purchase_price: number;
      update_purchase_price: boolean;
      update_retail_price: boolean;
      new_retail_price?: number;
      new_loose_rate?: number;
    }
  ): Promise<{
    success: boolean;
    item: any;
    cascade: {
      item_id: number;
      item_code: string;
      item_name: string;
      packing: string;
      units_per_pack: number;
      old_purchase_price: number;
      new_purchase_price: number;
      retail_base: number;
      old_retail_price: number;
      new_retail_price: number;
      old_wholesale_price?: number;
      new_wholesale_price?: number;
      old_trade_price?: number;
      new_trade_price?: number;
      old_loose_rate: number;
      new_loose_rate: number;
      updated_purchase_price: boolean;
      updated_retail_price: boolean;
    };
  }> {
    try {
      const res = await authFetch(`/api/items/${id}/price-cascade`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      if (res.ok && data.success) {
        if (data.item) {
          offlineStorage.put('items', data.item).catch(() => {});
        }
        return data;
      }
    } catch {
      // Offline fallback: compute cascade locally, update IndexedDB, and queue sync
    }

    const existing = (await offlineStorage.get<any>('items', Number(id))) || {
      id: Number(id),
      item_code: `MED-${id}`,
      item_name: 'Item',
      packing: '1x1',
      purchase_price: 0,
      wholesale_price: 0,
      trade_price: 0,
      retail_price: 0,
      loose_rate: 0,
    };

    const packingStr = String(existing.packing || '1x1').trim();
    const multMatch = packingStr.match(/^(\d+)\s*[xX*]\s*(\d+)$/);
    const numMatch = packingStr.match(/(\d+)/);
    const unitsPerPack = multMatch
      ? Math.max(1, parseInt(multMatch[1], 10) * parseInt(multMatch[2], 10))
      : numMatch
      ? Math.max(1, parseInt(numMatch[1], 10))
      : 1;

    const oldPur = round2Local(existing.purchase_price || 0);
    const oldRet = round2Local(existing.retail_price || 0);
    const oldWholesale = round2Local(existing.wholesale_price || 0);
    const oldTrade = round2Local(existing.trade_price || 0);
    const oldLoose =
      Number(existing.loose_rate || 0) > 0
        ? round2Local(existing.loose_rate)
        : round2Local(oldRet / unitsPerPack);

    const newPur = round2Local(payload.new_purchase_price);
    const retailBase = newPur > 0 ? round2Local(newPur / 0.85) : 0;
    const calcRetail =
      payload.new_retail_price !== undefined && Number(payload.new_retail_price) > 0
        ? round2Local(payload.new_retail_price)
        : retailBase;

    const shouldUpdatePur = Boolean(payload.update_purchase_price);
    const shouldUpdateRet = shouldUpdatePur && Boolean(payload.update_retail_price);

    const finalPur = shouldUpdatePur ? newPur : oldPur;
    const finalRet = shouldUpdateRet ? calcRetail : oldRet;
    const finalWholesale = shouldUpdateRet ? finalRet : oldWholesale;
    const finalTrade = shouldUpdateRet ? finalRet : oldTrade;
    const finalLoose = shouldUpdateRet
      ? payload.new_loose_rate !== undefined && Number(payload.new_loose_rate) > 0
        ? round2Local(payload.new_loose_rate)
        : round2Local(finalRet / unitsPerPack)
      : oldLoose;

    const updatedItem = {
      ...existing,
      purchase_price: finalPur,
      wholesale_price: finalWholesale,
      trade_price: finalTrade,
      retail_price: finalRet,
      loose_rate: finalLoose,
      updated_at: new Date().toISOString(),
    };

    await offlineStorage.put('items', updatedItem);
    const txId = `ITEM-CASCADE-${id}-${Date.now()}`;
    await offlineStorage.enqueueSync({
      client_tx_id: txId,
      device_id: offlineSyncManager.getState().deviceId,
      action: 'UPDATE_ITEM_PRICE_CASCADE',
      entity: 'items',
      local_id: id,
      payload: { id: Number(id), ...payload },
      created_at: new Date().toISOString(),
    });
    await offlineSyncManager.refreshPendingCount();

    return {
      success: true,
      item: updatedItem,
      cascade: {
        item_id: Number(id),
        item_code: existing.item_code || '',
        item_name: existing.item_name || '',
        packing: packingStr,
        units_per_pack: unitsPerPack,
        old_purchase_price: oldPur,
        new_purchase_price: finalPur,
        retail_base: retailBase,
        old_retail_price: oldRet,
        new_retail_price: finalRet,
        old_wholesale_price: oldWholesale,
        new_wholesale_price: finalWholesale,
        old_trade_price: oldTrade,
        new_trade_price: finalTrade,
        old_loose_rate: oldLoose,
        new_loose_rate: finalLoose,
        updated_purchase_price: shouldUpdatePur,
        updated_retail_price: shouldUpdateRet,
      },
    };
  },

  /**
   * Items Master - Delete Item
   */
  async deleteItem(id: number) {
    const res = await authFetch(`/api/items/${id}`, { method: 'DELETE' });
    const data = await res.json();
    if (!res.ok || !data.success) {
      throw new Error(data.error || 'Failed to delete item');
    }
    await offlineStorage.delete('items', Number(id)).catch(() => {});
    return data;
  },

  /**
   * Items Master - Excel Bulk Import
   */
  async bulkImportItems(items: any[], updateExisting: boolean = false) {
    const res = await authFetch('/api/items/bulk-import', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ items, updateExisting }),
    });
    const data = await res.json();
    if (!res.ok || !data.success) {
      const detailMsg = data.errors ? `\n• ${data.errors.join('\n• ')}` : '';
      throw new Error((data.error || 'Import failed') + detailMsg);
    }
    return data;
  },

  /**
   * Items Master - Controlled Bulk Datasheet Update
   */
  async bulkUpdateItems(
    updates: Array<{
      id: number;
      changes: Record<string, unknown>;
      expected_updated_at?: string;
    }>
  ): Promise<{
    success: boolean;
    partial: boolean;
    updatedCount: number;
    errorCount: number;
    updatedItems: any[];
    errors: Array<{ id: number; item_code: string; item_name: string; error: string }>;
    message?: string;
    error?: string;
  }> {
    const res = await authFetch('/api/items/bulk-update', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ updates }),
    });
    const data = await parseJsonSafe(res);
    if (!res.ok && !Array.isArray(data?.errors)) {
      throw new Error(data?.error || `Bulk update failed (HTTP ${res.status})`);
    }
    if (Array.isArray(data?.updatedItems) && data.updatedItems.length > 0) {
      const nowIso = new Date().toISOString();
      const syncedList = data.updatedItems.map((it: any) => ({
        ...it,
        sync_status: 'synced' as const,
        local_modified: false,
        sync_error: null,
        updated_at: it.updated_at || nowIso,
      }));
      await offlineStorage.bulkPut('items', syncedList).catch(() => {});
      await offlineSyncManager.refreshPendingCount().catch(() => {});
      data.updatedItems = syncedList;
    }
    return {
      success: Boolean(data?.success),
      partial: Boolean(data?.partial),
      updatedCount: Number(data?.updatedCount || 0),
      errorCount: Number(data?.errorCount || (Array.isArray(data?.errors) ? data.errors.length : 0)),
      updatedItems: Array.isArray(data?.updatedItems) ? data.updatedItems : [],
      errors: Array.isArray(data?.errors) ? data.errors : [],
      message: data?.message,
      error: data?.error,
    };
  },

  /**
   * Accounts Master - Fetch all accounts with search, group, hierarchy & ledger filtering
   */
  async getAccounts(params?: {
    q?: string;
    mainGroup?: string;
    accountGroup?: string;
    parentAccountId?: string;
    status?: string;
    ledgerView?: 'all' | 'customer' | 'supplier';
    townId?: string;
    town?: string;
    areaId?: string;
    area?: string;
    sortBy?: string;
    sortOrder?: 'asc' | 'desc';
  }) {
    const query = new URLSearchParams();
    if (params?.q) query.append('q', params.q);
    if (params?.mainGroup) query.append('mainGroup', params.mainGroup);
    if (params?.accountGroup) query.append('accountGroup', params.accountGroup);
    if (params?.parentAccountId) query.append('parentAccountId', params.parentAccountId);
    if (params?.status) query.append('status', params.status);
    if (params?.ledgerView && params.ledgerView !== 'all') query.append('ledgerView', params.ledgerView);
    if (params?.townId) query.append('townId', params.townId);
    if (params?.town) query.append('town', params.town);
    if (params?.areaId) query.append('areaId', params.areaId);
    if (params?.area) query.append('area', params.area);
    if (params?.sortBy) query.append('sortBy', params.sortBy);
    if (params?.sortOrder) query.append('sortOrder', params.sortOrder);

    try {
      if (isOfflineOperatingMode()) throw new Error('AMS_OFFLINE_MODE');
      const res = await authFetch(`/api/accounts?${query.toString()}`);
      if (res.ok) {
        const data = await res.json();
        if (Array.isArray(data.accounts)) {
          const existingLocal = await offlineStorage.getAll<any>('accounts').catch(() => []);
          const seenCodes = new Set<string>(
            data.accounts.map((a: any) => String(a?.account_code || '').toLowerCase()).filter(Boolean)
          );
          const seenIds = new Set<number>(
            data.accounts.map((a: any) => Number(a?.id || 0)).filter((n: number) => n > 0)
          );
          for (const loc of existingLocal) {
            if (!isUnsyncedRecordStatus(loc?.sync_status)) {
              continue;
            }
            const code = String(loc?.account_code || '').toLowerCase();
            if ((code && seenCodes.has(code)) || seenIds.has(Number(loc?.id || 0))) continue;
            data.accounts.push(loc);
          }
          offlineStorage.bulkPut('accounts', data.accounts).catch(() => {});
        }
        return data;
      }
    } catch {
      // Offline fallback: serve directly from latest synchronized IndexedDB
    }
    let localAccounts = await offlineSyncManager.searchLocalAccounts(params?.q || '', 0);
    if (params?.mainGroup && params.mainGroup !== 'all') {
      localAccounts = localAccounts.filter((a) => String(a.main_group || '') === params.mainGroup);
    }
    if (params?.accountGroup && params.accountGroup !== 'all') {
      localAccounts = localAccounts.filter(
        (a) => String(a.account_group || '') === params.accountGroup
      );
    }
    if (params?.parentAccountId && params.parentAccountId !== 'all') {
      localAccounts = localAccounts.filter(
        (a) => String(a.parent_account_id || '') === String(params.parentAccountId)
      );
    }
    if (params?.status && params.status !== 'all') {
      localAccounts = localAccounts.filter(
        (a) => String(a.status || 'Active').toLowerCase() === params.status!.toLowerCase()
      );
    }
    if (params?.ledgerView === 'customer') {
      localAccounts = localAccounts.filter(
        (a) =>
          a.account_group === 'Customer' ||
          a.account_group === 'Customer & Supplier' ||
          Number(a.enable_customer_ledger) === 1
      );
    } else if (params?.ledgerView === 'supplier') {
      localAccounts = localAccounts.filter(
        (a) =>
          a.account_group === 'Supplier' ||
          a.account_group === 'Customer & Supplier' ||
          Number(a.enable_supplier_ledger) === 1
      );
    }
    if (params?.townId && params.townId !== 'all') {
      localAccounts = localAccounts.filter((a) => String(a.town_id || '') === String(params.townId));
    }
    if (params?.town && params.town !== 'all') {
      localAccounts = localAccounts.filter(
        (a) => String(a.town_name || a.city || '').toLowerCase() === params.town!.toLowerCase()
      );
    }
    if (params?.areaId && params.areaId !== 'all') {
      localAccounts = localAccounts.filter((a) => String(a.area_id || '') === String(params.areaId));
    }
    if (params?.area && params.area !== 'all') {
      localAccounts = localAccounts.filter(
        (a) => String(a.area_name || '').toLowerCase() === params.area!.toLowerCase()
      );
    }
    return { success: true, accounts: localAccounts, offline: true };
  },

  /**
   * Accounts Master - Fetch single account details with sub-accounts & protection info
   */
  async getAccountDetails(id: number) {
    try {
      const res = await authFetch(`/api/accounts/${id}`);
      const data = await res.json();
      if (res.ok && data.success) {
        return data;
      }
    } catch {
      // Offline fallback
    }
    const localAcc = await offlineStorage.get<any>('accounts', Number(id));
    return {
      success: true,
      offline: true,
      account: localAcc || { id: Number(id), account_name: 'Account', account_code: '' },
      subAccounts: [],
    };
  },

  /**
   * Accounts Master - Check if Account Code exists
   */
  async checkAccountCode(code: string, excludeId?: number): Promise<{ exists: boolean }> {
    try {
      const query = excludeId ? `?excludeId=${excludeId}` : '';
      const res = await authFetch(`/api/accounts/check-code/${encodeURIComponent(code)}${query}`);
      if (res.ok) {
        return await res.json();
      }
    } catch {
      // Offline fallback
    }
    const allAccs = await offlineStorage.getAll<any>('accounts');
    const exists = allAccs.some(
      (a) =>
        String(a.account_code || '').toLowerCase() === String(code || '').trim().toLowerCase() &&
        (!excludeId || Number(a.id) !== Number(excludeId))
    );
    return { exists };
  },

  /**
   * Accounts Master - Get Next Universal Automatic Account Code (with Offline Support)
   */
  async getNextAccountCode(
    accountGroup: string,
    mainGroup?: string
  ): Promise<{ success: boolean; prefix: string; next_code: string; next_number: number; account_type: string }> {
    try {
      const params = new URLSearchParams();
      if (accountGroup) params.append('account_group', accountGroup);
      if (mainGroup) params.append('main_group', mainGroup);
      const res = await authFetch(`/api/accounts/next-code?${params.toString()}`);
      if (res.ok) {
        return await res.json();
      }
    } catch {
      // Offline fallback: compute highest assigned number for this prefix from local IndexedDB accounts
    }
    const prefix = getLocalPrefixForAccountGroup(accountGroup, mainGroup);
    const allAccs = await offlineStorage.getAll<any>('accounts');
    const regex = new RegExp(`^${prefix}-(\\d+)$`, 'i');
    let maxNum = 0;
    for (const acc of allAccs) {
      const m = String(acc.account_code || '').trim().match(regex);
      if (m) {
        const n = parseInt(m[1], 10);
        if (!Number.isNaN(n) && n > maxNum) maxNum = n;
      }
    }
    const nextNum = maxNum + 1;
    const nextCode = `${prefix}-${String(nextNum).padStart(3, '0')}`;
    return {
      success: true,
      prefix,
      next_code: nextCode,
      next_number: nextNum,
      account_type: accountGroup || 'Customer',
    };
  },

  /**
   * Accounts Master - Fetch all existing Party Cities from database & saved party records
   */
  async getPartyCities(): Promise<{ success: boolean; cities: string[] }> {
    try {
      const res = await authFetch('/api/accounts/cities');
      if (res.ok) {
        const data = await res.json();
        if (Array.isArray(data.cities)) {
          offlineStorage.cacheApiData('party_cities_list', data.cities).catch(() => {});
          return data;
        }
      }
    } catch {
      // Offline fallback
    }
    const cached = (await offlineStorage.getCachedApiData<string[]>('party_cities_list')) || [];
    const allAccs = await offlineStorage.getAll<any>('accounts').catch(() => []);
    const byKey = new Map<string, string>();
    for (const c of cached) {
      const clean = String(c || '').trim().replace(/\s+/g, ' ');
      if (clean && !byKey.has(clean.toLowerCase())) {
        byKey.set(clean.toLowerCase(), clean);
      }
    }
    for (const acc of allAccs) {
      for (const raw of [acc?.city, acc?.town_name]) {
        const clean = String(raw || '').trim().replace(/\s+/g, ' ');
        if (clean && !byKey.has(clean.toLowerCase())) {
          byKey.set(clean.toLowerCase(), clean);
        }
      }
    }
    const cities = Array.from(byKey.values()).sort((a, b) =>
      a.localeCompare(b, undefined, { sensitivity: 'base' })
    );
    return { success: true, cities };
  },

  /**
   * Accounts Master - Permanently add a new Party City to database with duplicate prevention
   */
  async createPartyCity(cityName: string): Promise<{
    success: boolean;
    city: string;
    cities: string[];
    message?: string;
  }> {
    const cleanCity = String(cityName || '').trim().replace(/\s+/g, ' ');
    if (!cleanCity) {
      throw new Error('City name is required.');
    }
    try {
      const res = await authFetch('/api/accounts/cities', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ city_name: cleanCity }),
      });
      const data = await res.json();
      if (res.ok && data.success) {
        if (Array.isArray(data.cities)) {
          offlineStorage.cacheApiData('party_cities_list', data.cities).catch(() => {});
        }
        return data;
      }
      if (res.status >= 400 && res.status < 500 && data.error) {
        throw new Error(data.error);
      }
    } catch (err: any) {
      if (!isOfflineNetworkError(err)) {
        throw err;
      }
    }

    const current = await this.getPartyCities();
    const dup = current.cities.find((c) => c.toLowerCase() === cleanCity.toLowerCase());
    if (dup) {
      throw new Error(`City "${dup}" already exists.`);
    }
    const updated = [...current.cities, cleanCity].sort((a, b) =>
      a.localeCompare(b, undefined, { sensitivity: 'base' })
    );
    await offlineStorage.cacheApiData('party_cities_list', updated).catch(() => {});
    return {
      success: true,
      city: cleanCity,
      cities: updated,
      message: `City "${cleanCity}" added successfully.`,
    };
  },

  /**
   * Accounts Master - Create Account (with Offline Local Persistence & Sync Queue)
   */
  async createAccount(account: any) {
    try {
      const res = await authFetch('/api/accounts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(account),
      });
      const data = await res.json();
      if (res.ok && data.success) {
        if (data.account) {
          offlineStorage.put('accounts', data.account).catch(() => {});
        }
        return data;
      }
      if (res.status >= 400 && res.status < 500 && data.error) {
        throw new Error(data.error);
      }
    } catch (err: any) {
      if (!isOfflineNetworkError(err)) {
        throw err;
      }
    }

    const codeInfo = await this.getNextAccountCode(
      account.account_group || 'Customer',
      account.main_group || 'PARTY ACCOUNTS'
    );
    const allAccs = await offlineStorage.getAll<any>('accounts');
    const maxId = allAccs.reduce((m, a) => Math.max(m, Number(a.id || 0)), 0);
    const openBal = round2Local(account.opening_balance || 0);
    const openType = account.opening_balance_type === 'Credit' ? 'Credit' : 'Debit';

    const localAcc = {
      id: maxId + 1,
      account_code: codeInfo.next_code,
      account_name: String(account.account_name || '').trim(),
      main_group: account.main_group || 'PARTY ACCOUNTS',
      account_group: account.account_group || 'Customer',
      parent_account_id: account.parent_account_id || null,
      opening_balance: openBal,
      opening_balance_type: openType,
      total_debit: openType === 'Debit' ? openBal : 0,
      total_credit: openType === 'Credit' ? openBal : 0,
      current_balance: openBal,
      current_balance_type: openType,
      contact_person: account.contact_person || '',
      phone: account.phone || '',
      email: account.email || '',
      ntn: account.ntn || '',
      strn: account.strn || '',
      filer_status: account.filer_status || 'Non-Filer',
      address: account.address || '',
      city: account.city || '',
      credit_limit: round2Local(account.credit_limit || 0),
      is_system_account: 0,
      status: account.status || 'Active',
      sync_status: 'pending',
      local_modified: true,
      sync_error: null,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };

    await offlineStorage.put('accounts', localAcc);
    const txId = `ACC-CREATE-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    await offlineStorage.enqueueSync({
      client_tx_id: txId,
      device_id: offlineSyncManager.getState().deviceId,
      action: 'CREATE_ACCOUNT',
      entity: 'accounts',
      local_id: localAcc.id,
      payload: localAcc,
      created_at: new Date().toISOString(),
    });
    await offlineSyncManager.refreshPendingCount();

    return {
      success: true,
      offline: true,
      account: localAcc,
      data: localAcc,
      message: `Account ${localAcc.account_code} saved locally (Offline Mode). Synchronization runs only on Super Admin Manual Sync.`,
    };
  },

  /**
   * Accounts Master - Update Account (with Offline Local Persistence & Sync Queue)
   */
  async updateAccount(id: number, account: any) {
    try {
      const res = await authFetch(`/api/accounts/${id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(account),
      });
      const data = await res.json();
      if (res.ok && data.success) {
        if (data.account) {
          offlineStorage.put('accounts', data.account).catch(() => {});
        }
        return data;
      }
      if (res.status >= 400 && res.status < 500 && data.error) {
        throw new Error(data.error);
      }
    } catch (err: any) {
      if (!isOfflineNetworkError(err)) {
        throw err;
      }
    }

    const existing = (await offlineStorage.get<any>('accounts', Number(id))) || { id: Number(id) };
    const updatedAcc = {
      ...existing,
      ...account,
      id: Number(id),
      account_code: existing.account_code || account.account_code,
      sync_status: 'pending',
      local_modified: true,
      sync_error: null,
      updated_at: new Date().toISOString(),
    };
    await offlineStorage.put('accounts', updatedAcc);
    const txId = `ACC-UPD-${id}-${Date.now()}`;
    await offlineStorage.enqueueSync({
      client_tx_id: txId,
      device_id: offlineSyncManager.getState().deviceId,
      action: 'UPDATE_ACCOUNT',
      entity: 'accounts',
      local_id: id,
      payload: updatedAcc,
      created_at: new Date().toISOString(),
    });
    await offlineSyncManager.refreshPendingCount();

    return {
      success: true,
      offline: true,
      account: updatedAcc,
      data: updatedAcc,
      message: 'Account updated locally (Offline Mode). Synchronization runs only on Super Admin Manual Sync.',
    };
  },

  /**
   * Accounts Master - Update single account Opening Balance
   */
  async updateAccountOpeningBalance(
    id: number,
    opening_balance: number,
    opening_balance_type: 'Debit' | 'Credit'
  ) {
    const res = await authFetch(`/api/accounts/${id}/opening-balance`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ opening_balance, opening_balance_type }),
    });
    const data = await res.json();
    if (!res.ok || !data.success) {
      throw new Error(data.error || 'Failed to update opening balance');
    }
    return data;
  },

  /**
   * Accounts Master - Bulk Update Opening Balances
   */
  async bulkUpdateOpeningBalances(
    entries: Array<{ id: number; opening_balance: number; opening_balance_type: 'Debit' | 'Credit' }>
  ) {
    const res = await authFetch('/api/accounts/opening-balances/bulk', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ entries }),
    });
    const data = await res.json();
    if (!res.ok || !data.success) {
      throw new Error(data.error || 'Failed to update opening balances');
    }
    return data;
  },

  /**
   * Accounts Master - Delete Account (with transaction & hierarchy protection)
   */
  async deleteAccount(id: number) {
    const res = await authFetch(`/api/accounts/${id}`, { method: 'DELETE' });
    const data = await res.json();
    if (!res.ok || !data.success) {
      throw new Error(data.error || 'Failed to delete account');
    }
    await offlineStorage.delete('accounts', Number(id)).catch(() => {});
    return data;
  },

  /**
   * Accounts Master - Excel Bulk Import
   */
  async bulkImportAccounts(accounts: any[], updateExisting: boolean = false) {
    const res = await authFetch('/api/accounts/bulk-import', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ accounts, updateExisting }),
    });
    const data = await res.json();
    if (!res.ok || !data.success) {
      const detailMsg = data.errors ? `\n• ${data.errors.join('\n• ')}` : '';
      throw new Error((data.error || 'Accounts import failed') + detailMsg);
    }
    return data;
  },

  /**
   * Advance Tax Settings & Audit History (with Offline Fallback)
   */
  async getAdvanceTaxSettings() {
    try {
      const res = await authFetch('/api/purchases/tax-settings');
      const data = await res.json();
      if (res.ok && data.success) {
        offlineStorage.cacheApiData('advance_tax_settings_resp', data).catch(() => {});
        return data;
      }
    } catch {
      // Offline fallback
    }
    const cached = await offlineStorage.getCachedApiData<any>('advance_tax_settings_resp');
    if (cached) return cached;
    return {
      success: true,
      offline: true,
      settings: {
        id: 1,
        filer_rate: 0.1,
        non_filer_rate: 2.0,
        exempt_rate: 0.0,
        apply_on_purchases: 1,
        apply_on_sales: 0,
      },
      data: {
        id: 1,
        filer_rate: 0.1,
        non_filer_rate: 2.0,
        exempt_rate: 0.0,
        apply_on_purchases: 1,
        apply_on_sales: 0,
      },
      history: [],
    };
  },

  async updateAdvanceTaxSettings(payload: any) {
    const res = await authFetch('/api/purchases/tax-settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = await res.json();
    if (!res.ok || !data.success) {
      throw new Error(data.error || 'Failed to update Advance Tax settings');
    }
    return data;
  },

  /**
   * Purchase Module - Next Auto Numbers (Inv-YYYY-MM-XX) (with Offline Support)
   */
  async getNextPurchaseNumbers(date?: string): Promise<{
    success: boolean;
    nextPurchaseNumber: string;
    nextReturnNumber: string;
  }> {
    try {
      const query = date ? `?date=${encodeURIComponent(date)}` : '';
      const res = await authFetch(`/api/purchases/next-numbers${query}`);
      const data = await res.json();
      if (res.ok && data.success) {
        return data;
      }
    } catch {
      // Offline fallback
    }
    const targetDateIso = String(date || getPakistanDateISO()).slice(0, 10);
    const m = targetDateIso.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    const pkP = getPakistanDateParts();
    const months = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
    const dd = m ? m[3] : String(pkP.day).padStart(2, '0');
    const monNum = m ? Number(m[2]) : pkP.month;
    const mmm = months[monNum - 1] || 'JAN';
    const yyyy = m ? Number(m[1]) : pkP.year;
    const ym = `${yyyy}-${String(monNum).padStart(2, '0')}`;
    const localPurchases = await offlineStorage.getAll<any>('purchases');
    const nextSeq = localPurchases.length + 1;
    return {
      success: true,
      nextPurchaseNumber: `PI-${String(nextSeq).padStart(3, '0')}-${dd}-${mmm}-${yyyy}`,
      nextReturnNumber: `PR-${ym}-${String(nextSeq).padStart(2, '0')}`,
    };
  },

  /**
   * Purchase Module - Fast Search Items (by Item Name, Generic Name, Brand/Category, Company, Item Code, Barcode)
   */
  async fastSearchPurchaseItems(q: string = '', limit: number = 40) {
    const query = new URLSearchParams();
    if (q) query.append('q', q);
    query.append('limit', String(limit));

    try {
      const res = await authFetch(`/api/purchases/fast-search?${query.toString()}`);
      if (res.ok) {
        const data = await res.json();
        if (Array.isArray(data.items)) {
          offlineStorage.bulkPut('items', data.items).catch(() => {});
        }
        return data;
      }
    } catch {
      // Offline fallback
    }
    const localItems = await offlineSyncManager.searchLocalItems(q, limit);
    return { success: true, items: localItems, data: localItems, offline: true };
  },

  /**
   * Purchase Module - Fast Search Suppliers (by Supplier Name, Account Code, Mobile Number)
   */
  async fastSearchPurchaseSuppliers(q: string = '', limit: number = 40) {
    const query = new URLSearchParams();
    if (q) query.append('q', q);
    query.append('limit', String(limit));

    try {
      const res = await authFetch(`/api/purchases/fast-search-suppliers?${query.toString()}`);
      if (res.ok) {
        const data = await res.json();
        if (Array.isArray(data.suppliers)) {
          offlineStorage.bulkPut('accounts', data.suppliers).catch(() => {});
        }
        return data;
      }
    } catch {
      // Offline fallback
    }
    const accounts = await offlineSyncManager.searchLocalAccounts(q, limit);
    const suppliers = accounts.filter(
      (a: any) => a.account_group === 'Supplier' || a.account_group === 'Customer & Supplier'
    );
    return { success: true, suppliers, data: suppliers, offline: true };
  },

  /**
   * Purchase Module - List Purchase Invoices
   */
  async getPurchases(params?: {
    q?: string;
    supplierId?: string;
    filerStatus?: string;
    paymentMode?: string;
    status?: string;
    startDate?: string;
    endDate?: string;
    limit?: number;
    exportAll?: boolean;
  }) {
    const query = new URLSearchParams();
    if (params?.q) query.append('q', params.q);
    if (params?.supplierId) query.append('supplierId', params.supplierId);
    if (params?.filerStatus) query.append('filerStatus', params.filerStatus);
    if (params?.paymentMode) query.append('paymentMode', params.paymentMode);
    if (params?.status) query.append('status', params.status);
    if (params?.startDate) query.append('startDate', params.startDate);
    if (params?.endDate) query.append('endDate', params.endDate);
    if (params?.limit) query.append('limit', String(params.limit));
    if (params?.exportAll) query.append('exportAll', 'true');

    try {
      if (isOfflineOperatingMode()) throw new Error('AMS_OFFLINE_MODE');
      const { res, data } = await authFetchRetryHtml(`/api/purchases?${query.toString()}`);
      if (res.ok) {
        if (data.success) {
          const srvList: any[] = Array.isArray(data.purchases)
            ? data.purchases
            : Array.isArray(data.data)
            ? data.data
            : [];
          const existingLocal = await offlineStorage.getAll<any>('purchases').catch(() => []);
          const seenServerIds = new Set<number>(
            srvList.map((p: any) => Number(p?.id || p?.server_id || 0)).filter((id) => id > 0)
          );
          const seenBills = new Set<string>(
            srvList
              .map((p: any) => String(p?.bill_number || p?.invoice_number || '').toLowerCase())
              .filter(Boolean)
          );

          const normReqStatus = String(params?.status || '').trim().toLowerCase();
          const isHeldQuery = ['held_or_draft', 'held', 'on_hold', 'on hold', 'hold'].includes(normReqStatus);
          const isUnfilteredHeldList =
            isHeldQuery &&
            !params?.q &&
            !params?.supplierId &&
            !params?.paymentMode &&
            !params?.startDate &&
            !params?.endDate;

          // Reconcile stale synced held entries in IndexedDB that are no longer held on active DB
          if (isUnfilteredHeldList) {
            for (const loc of existingLocal) {
              const locSt = String(loc?.status || '').trim().toLowerCase();
              const isHeldLoc = ['held', 'draft', 'on_hold', 'on hold', 'hold'].includes(locSt);
              const isPendingLoc = isUnsyncedRecordStatus(loc?.sync_status);
              const sid = Number(loc?.server_id || loc?.id || 0);
              if (isHeldLoc && !isPendingLoc && sid > 0 && !seenServerIds.has(sid) && loc?.client_tx_id) {
                offlineStorage.delete('purchases', String(loc.client_tx_id)).catch(() => {});
              }
            }
          }

          let extraCount = 0;
          for (const loc of existingLocal) {
            if (!isUnsyncedRecordStatus(loc?.sync_status)) {
              continue;
            }
            const locSt = String(loc?.status || '').trim().toLowerCase();
            if (normReqStatus && normReqStatus !== 'all') {
              if (normReqStatus === 'held_or_draft') {
                if (!['held', 'draft', 'on_hold', 'on hold', 'hold'].includes(locSt)) continue;
              } else if (['held', 'on_hold', 'on hold', 'hold'].includes(normReqStatus)) {
                if (!['held', 'on_hold', 'on hold', 'hold'].includes(locSt)) continue;
              } else if (locSt !== normReqStatus) {
                continue;
              }
            }
            const bNo = String(loc?.bill_number || loc?.invoice_number || '').toLowerCase();
            if (bNo && seenBills.has(bNo)) continue;
            srvList.push({
              ...loc,
              sync_status: normalizeRecordSyncStatus(loc?.sync_status),
            });
            extraCount++;
          }
          if (srvList.length > 0) {
            const localPurByKey = new Map<string, any>();
            const localPurBySrvId = new Map<number, any>();
            for (const loc of existingLocal) {
              if (loc?.client_tx_id) localPurByKey.set(String(loc.client_tx_id), loc);
              const sid = Number(loc?.server_id || loc?.id || 0);
              if (sid > 0 && sid < 1_000_000_000_000) localPurBySrvId.set(sid, loc);
            }
            const cloudFallbackStatus: RecordSyncStatus = data.cloudSync?.status
              ? normalizeRecordSyncStatus(data.cloudSync.status)
              : 'synced';
            const toStore = srvList.map((p: any) => {
              const txKey = String(p.client_tx_id || `PUR-${p.id || p.bill_number || p.invoice_number || Date.now()}`);
              const loc = localPurByKey.get(txKey) || localPurBySrvId.get(Number(p.id));
              if (loc && isUnsyncedRecordStatus(loc.sync_status) && p.sync_status !== 'synced') {
                return {
                  ...p,
                  ...loc,
                  server_id: p.server_id || p.id || loc.server_id,
                  client_tx_id: loc.client_tx_id || txKey,
                  sync_status: p.sync_status
                    ? normalizeRecordSyncStatus(p.sync_status)
                    : normalizeRecordSyncStatus(loc.sync_status),
                };
              }
              const srvItems = Array.isArray(p?.items) ? p.items : Array.isArray(p?.lines) ? p.lines : null;
              const locItems = Array.isArray(loc?.items) && loc.items.length > 0
                ? loc.items
                : Array.isArray(loc?.lines) && loc.lines.length > 0
                ? loc.lines
                : [];
              const preserveLocItems =
                (!srvItems || (srvItems.length === 0 && Number(p?.item_count || 0) > 0)) && locItems.length > 0;
              return {
                ...p,
                ...(preserveLocItems ? { items: locItems, lines: loc?.lines || locItems } : {}),
                server_id: p.server_id || p.id,
                client_tx_id: txKey,
                sync_status: p.sync_status ? normalizeRecordSyncStatus(p.sync_status) : cloudFallbackStatus,
              };
            });
            offlineStorage.bulkPut('purchases', toStore).catch(() => {});
          }
          data.purchases = srvList;
          data.data = srvList;
          return data;
        }
      }
      if (res.status >= 400) {
        throw new Error(data?.error || `Failed to load purchase invoices (HTTP ${res.status})`);
      }
    } catch (err: any) {
      const msg = String(err?.message || '');
      const isTransientHtmlOrNet =
        msg === 'NON_JSON_HTML_RESPONSE' ||
        msg === 'AMS_OFFLINE_MODE' ||
        msg.includes('Failed to fetch') ||
        msg.includes('NetworkError');
      if (
        msg &&
        !isTransientHtmlOrNet &&
        (typeof navigator === 'undefined' || navigator.onLine !== false)
      ) {
        throw err;
      }
      // Offline / transient fallback from IndexedDB
    }
    let localPurchases = await offlineStorage.getAll<any>('purchases');
    if (params?.status && params.status !== 'all') {
      const stFilter = params.status.trim().toLowerCase();
      localPurchases = localPurchases.filter((p) => {
        const st = String(p.status || '').trim().toLowerCase();
        if (stFilter === 'held_or_draft') {
          return ['held', 'draft', 'on_hold', 'on hold', 'hold'].includes(st);
        }
        if (['held', 'on_hold', 'on hold', 'hold'].includes(stFilter)) {
          return ['held', 'on_hold', 'on hold', 'hold'].includes(st);
        }
        if (stFilter === 'register') {
          return ['completed', 'posted', 'cancelled'].includes(st);
        }
        return st === stFilter;
      });
    }
    if (params?.supplierId && params.supplierId !== 'all') {
      localPurchases = localPurchases.filter(
        (p) => String(p.supplier_account_id || '') === String(params.supplierId)
      );
    }
    if (params?.paymentMode && params.paymentMode !== 'all') {
      localPurchases = localPurchases.filter(
        (p) => String(p.payment_mode || '').toLowerCase() === params.paymentMode!.toLowerCase()
      );
    }
    if (params?.startDate) {
      localPurchases = localPurchases.filter(
        (p) => String(p.bill_date || p.invoice_date || '') >= params.startDate!
      );
    }
    if (params?.endDate) {
      localPurchases = localPurchases.filter(
        (p) => String(p.bill_date || p.invoice_date || '') <= params.endDate!
      );
    }
    if (params?.q) {
      const qLower = params.q.toLowerCase();
      localPurchases = localPurchases.filter(
        (p) =>
          String(p.bill_number || p.invoice_number || '').toLowerCase().includes(qLower) ||
          String(p.supplier_name || '').toLowerCase().includes(qLower) ||
          String(p.supplier_invoice_no || '').toLowerCase().includes(qLower)
      );
    }
    localPurchases.sort((a, b) => {
      const da = String(a.bill_date || a.invoice_date || '');
      const db = String(b.bill_date || b.invoice_date || '');
      if (da !== db) return db.localeCompare(da);
      return Number(b.id || 0) - Number(a.id || 0);
    });
    return {
      success: true,
      purchases: localPurchases,
      data: localPurchases,
      summary: {
        totalPurchases: localPurchases.length,
        totalGrossAmount: round2Local(
          localPurchases.reduce((s, p) => s + Number(p.gross_amount ?? p.subtotal_gross ?? 0), 0)
        ),
        totalDiscount: round2Local(
          localPurchases.reduce((s, p) => s + Number(p.discount_amount ?? p.total_discount ?? 0), 0)
        ),
        totalTaxableAmount: round2Local(
          localPurchases.reduce((s, p) => s + Number(p.taxable_amount ?? 0), 0)
        ),
        totalAdvanceTax: round2Local(
          localPurchases.reduce((s, p) => s + Number(p.advance_tax_amount ?? 0), 0)
        ),
        totalGstAmount: round2Local(
          localPurchases.reduce((s, p) => s + Number(p.gst_amount ?? p.tax_total ?? 0), 0)
        ),
        totalPayableAmount: round2Local(
          localPurchases.reduce(
            (s, p) => s + Number(p.total_payable ?? p.net_total ?? p.total_amount ?? 0),
            0
          )
        ),
        totalPaidAmount: round2Local(
          localPurchases.reduce((s, p) => s + Number(p.paid_amount ?? 0), 0)
        ),
        totalBalanceDue: round2Local(
          localPurchases.reduce((s, p) => s + Number(p.balance_due ?? p.balance_amount ?? 0), 0)
        ),
      },
      offline: true,
    };
  },

  /**
   * Purchase Module - Get Single Purchase Invoice with Items & Journal Lines
   */
  async getPurchaseDetails(id: number | string) {
    const deduplicatePurLines = (rawList: any[], purId: number | string) => {
      if (!Array.isArray(rawList)) return [];
      const seenLineIds = new Set<string>();
      const out: any[] = [];
      for (const item of rawList) {
        if (!item || Number(item.item_id || 0) <= 0) continue;
        const lineId = Number(item.id || 0);
        const pId = Number(item.purchase_id || purId || 0);
        if (Number.isInteger(lineId) && lineId > 0) {
          const key = `id:${pId}:${lineId}`;
          if (seenLineIds.has(key)) continue;
          seenLineIds.add(key);
        }
        out.push(item);
      }
      return out;
    };

    try {
      const { res, data } = await authFetchRetryHtml(`/api/purchases/${id}`);
      if (res.ok && data.success) {
        const rawResolvedItems =
          Array.isArray(data.items) && data.items.length > 0
            ? data.items
            : Array.isArray(data.purchase?.items)
            ? data.purchase.items
            : [];
        const resolvedItems = deduplicatePurLines(rawResolvedItems, data.purchase?.id || id);
        const normalizedPurchase = data.purchase
          ? { ...data.purchase, items: resolvedItems }
          : data.data
          ? { ...data.data, items: resolvedItems }
          : undefined;
        const normalizedPayload = {
          ...data,
          ...(normalizedPurchase ? { purchase: normalizedPurchase, data: normalizedPurchase } : {}),
          items: resolvedItems,
        };
        await offlineStorage.cacheApiData(`purchase_details_${id}`, normalizedPayload);
        return normalizedPayload;
      }
    } catch {
      // Offline fallback: combine synchronized IndexedDB purchases store and cached purchase details
    }
    const [allPurchases, cached] = await Promise.all([
      offlineStorage.getAll<any>('purchases'),
      offlineStorage.getCachedApiData<any>(`purchase_details_${id}`),
    ]);
    const found = allPurchases.find(
      (p) =>
        String(p.id) === String(id) ||
        String(p.server_id) === String(id) ||
        String(p.client_tx_id) === String(id)
    );
    if (found || cached) {
      const basePurchase = found || cached?.purchase || cached?.data || {};
      const rawResolvedItems =
        Array.isArray(found?.items) && found.items.length > 0
          ? found.items
          : Array.isArray(found?.lines) && found.lines.length > 0
          ? found.lines
          : Array.isArray(cached?.items) && cached.items.length > 0
          ? cached.items
          : Array.isArray(cached?.purchase?.items) && cached.purchase.items.length > 0
          ? cached.purchase.items
          : [];
      const resolvedItems = deduplicatePurLines(rawResolvedItems, basePurchase?.id || id);
      const normalizedPurchase = {
        ...basePurchase,
        paid_amount: Number(basePurchase.paid_amount ?? 0),
        items: resolvedItems,
      };
      return {
        ...(cached || {}),
        success: true,
        offline: true,
        data: normalizedPurchase,
        purchase: normalizedPurchase,
        items: resolvedItems,
        journalLines: cached?.journalLines || [],
      };
    }
    throw new Error('Purchase invoice details not found in local storage');
  },

  /**
   * Purchase Module - Create Confirmed or Held/Draft Purchase Invoice (with offline fallback)
   */
  async createPurchase(payload: any) {
    const nowIso = new Date().toISOString();
    const syncState = offlineSyncManager.getState();
    const deviceId = syncState.deviceId;
    const isOfflineMode = syncState.operatingMode === 'OFFLINE';
    const clientTxId = String(
      payload.client_request_id ||
        payload.client_tx_id ||
        (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
          ? crypto.randomUUID()
          : `PUR-TX-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`)
    );
    const payloadWithTx = {
      ...payload,
      client_request_id: clientTxId,
      client_tx_id: clientTxId,
    };
    const isHeldOrDraft = ['held', 'hold', 'on_hold', 'on hold', 'draft', 'temp', 'temporary'].includes(
      String(payload.status || '').trim().toLowerCase()
    );

    // Safeguard #1 & #2: Persist permanently in local IndexedDB + sync_queue BEFORE network/server save
    const preSaveRecord = {
      id: Date.now(),
      ...payloadWithTx,
      items: Array.isArray(payload.items) ? payload.items : [],
      client_tx_id: clientTxId,
      client_request_id: clientTxId,
      sync_status: 'local_saved' as RecordSyncStatus,
      local_modified: true,
      sync_error: null,
      created_at: payload.created_at || nowIso,
      updated_at: nowIso,
    };
    await offlineStorage.put('purchases', preSaveRecord);
    await offlineStorage.enqueueSync({
      client_tx_id: clientTxId,
      device_id: deviceId,
      action: isHeldOrDraft ? 'HOLD_PURCHASE' : 'CREATE_PURCHASE',
      entity: 'purchases',
      local_id: clientTxId,
      payload: payloadWithTx,
      status: 'local_saved',
      server_persisted: false,
      cloud_confirmed: false,
      created_at: nowIso,
    });

    try {
      const res = await authFetch('/api/purchases', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payloadWithTx),
      });
      const data = await parseJsonSafe(res);
      if (res.ok && data.success) {
        const savedPur = data.purchase || data.data || {};
        const canonicalId = savedPur.id || data.purchaseId || preSaveRecord.id;
        const canonicalTxId = String(savedPur.client_tx_id || savedPur.client_request_id || clientTxId);
        const cloudConfirmed = Boolean(data.cloudSync?.cloudConfirmed);
        const finalSyncStatus: RecordSyncStatus = cloudConfirmed
          ? 'synced'
          : normalizeRecordSyncStatus(
              data.cloudSync?.status ||
                data.sync_status ||
                (isOfflineMode ? 'local_saved' : 'pending_sync')
            );
        const serverItems =
          Array.isArray(data.items) && data.items.length > 0
            ? data.items
            : Array.isArray(savedPur.items) && savedPur.items.length > 0
            ? savedPur.items
            : Array.isArray(payload.items)
            ? payload.items
            : [];
        const purRecord = {
          ...payloadWithTx,
          ...savedPur,
          id: canonicalId,
          server_id: canonicalId,
          bill_number: savedPur.bill_number || savedPur.invoice_number || data.billNumber || payload.bill_number,
          invoice_number: savedPur.invoice_number || savedPur.bill_number || data.billNumber || payload.invoice_number,
          client_tx_id: canonicalTxId,
          client_request_id: canonicalTxId,
          items: serverItems,
          sync_status: finalSyncStatus,
          local_modified: !cloudConfirmed,
          sync_error: data.cloudSync?.lastError || null,
          updated_at: savedPur.updated_at || nowIso,
        };
        if (canonicalTxId !== clientTxId) {
          await offlineStorage.delete('purchases', clientTxId).catch(() => {});
          await offlineStorage.delete('sync_queue', clientTxId).catch(() => {});
        }
        await offlineStorage.put('purchases', purRecord);
        await offlineStorage
          .cacheApiData(`purchase_details_${canonicalId}`, {
            ...data,
            purchase: purRecord,
            data: purRecord,
            items: serverItems,
          })
          .catch(() => {});

        // Safeguard #3: Never remove sync_queue entry unless Cloud SQL PostgreSQL confirmed server-side persistence
        if (cloudConfirmed) {
          await offlineStorage.updateSyncItemStatus(canonicalTxId, 'synced', {
            server_id: canonicalId,
            server_invoice_number: purRecord.bill_number,
            server_persisted: true,
            cloud_confirmed: true,
          });
        } else {
          await offlineStorage.enqueueSync({
            client_tx_id: canonicalTxId,
            device_id: deviceId,
            action: isHeldOrDraft ? 'HOLD_PURCHASE' : 'CREATE_PURCHASE',
            entity: 'purchases',
            local_id: String(canonicalId),
            payload: purRecord,
            status: finalSyncStatus,
            server_id: canonicalId,
            server_invoice_number: purRecord.bill_number,
            server_persisted: true,
            cloud_confirmed: false,
            error: data.cloudSync?.lastError || null,
            created_at: preSaveRecord.created_at,
          });
        }
        await offlineSyncManager.refreshPendingCount().catch(() => {});
        if (data.purchase) data.purchase = purRecord;
        if (data.data) data.data = purRecord;
        data.sync_status = finalSyncStatus;
        return data;
      }
      if (res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429) {
        // Deterministic validation error: rollback pre-save draft
        await offlineStorage.delete('purchases', clientTxId).catch(() => {});
        await offlineStorage.delete('sync_queue', clientTxId).catch(() => {});
        await offlineSyncManager.refreshPendingCount().catch(() => {});
        throw new Error(data?.error || `Purchase invoice rejected (HTTP ${res.status})`);
      }
    } catch (err: any) {
      const msg = String(err?.message || '');
      const isTransient =
        msg === 'NON_JSON_HTML_RESPONSE' ||
        msg.includes('Failed to fetch') ||
        msg.includes('NetworkError') ||
        (typeof navigator !== 'undefined' && navigator.onLine === false);
      if (msg && !isTransient) {
        throw err;
      }
      // Offline / transient fallback: save locally to IndexedDB & queue for automatic background sync
    }

    const offlineRes = await offlineSyncManager.queueOfflinePurchase(payloadWithTx);
    return {
      ...offlineRes,
      success: true,
      offline: true,
      sync_status: offlineRes.purchase?.sync_status || 'local_saved',
      message:
        'Purchase invoice saved offline in local database. Synchronization runs only on Super Admin Manual Sync.',
      purchase: {
        ...offlineRes.purchase,
        id: offlineRes.purchase?.id || offlineRes.client_tx_id,
        invoice_number: offlineRes.invoice_number,
      },
      data: {
        ...offlineRes.purchase,
        id: offlineRes.purchase?.id || offlineRes.client_tx_id,
        invoice_number: offlineRes.invoice_number,
      },
    };
  },

  /**
   * Purchase Module - Update Purchase Invoice (with Double-Entry Reversal & offline fallback)
   */
  async updatePurchase(id: number | string, payload: any) {
    const nowIso = new Date().toISOString();
    const syncState = offlineSyncManager.getState();
    const deviceId = syncState.deviceId;
    const isOfflineMode = syncState.operatingMode === 'OFFLINE';
    const existingLocalPur = await offlineStorage.getAll<any>('purchases').catch(() => []);
    const existing = existingLocalPur.find(
      (p) =>
        String(p.id) === String(id) ||
        String(p.server_id) === String(id) ||
        String(p.client_tx_id) === String(id)
    );
    const opTxId = String(
      payload.client_request_id ||
        payload.client_tx_id ||
        existing?.client_tx_id ||
        `TX-UPD-PUR-${id}-${Date.now()}`
    );
    const payloadWithTx = {
      ...payload,
      client_request_id: opTxId,
      client_tx_id: opTxId,
    };
    const recordKey = String(existing?.client_tx_id || opTxId);
    const existingQueueEntry = await offlineStorage.get<any>('sync_queue', opTxId).catch(() => undefined);

    // Safeguard #1 & #2: Persist local IndexedDB snapshot BEFORE sending PUT
    const preUpdateRecord = {
      ...(existing || {}),
      ...payloadWithTx,
      id,
      server_id: existing?.server_id || (Number(id) > 0 && Number(id) < 1_000_000_000_000 ? Number(id) : existing?.server_id),
      items: Array.isArray(payload.items) ? payload.items : existing?.items || [],
      client_tx_id: recordKey,
      client_request_id: opTxId,
      sync_status: 'local_saved' as RecordSyncStatus,
      local_modified: true,
      sync_error: null,
      updated_at: nowIso,
    };
    await offlineStorage.put('purchases', preUpdateRecord);
    await offlineStorage.enqueueSync({
      client_tx_id: opTxId,
      device_id: deviceId,
      action: 'UPDATE_PURCHASE',
      entity: 'purchases',
      local_id: String(id),
      payload: { ...payloadWithTx, id },
      status: 'local_saved',
      server_persisted: false,
      cloud_confirmed: false,
      created_at: existingQueueEntry?.created_at || nowIso,
    });

    try {
      const res = await authFetch(`/api/purchases/${id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payloadWithTx),
      });
      const data = await parseJsonSafe(res);
      if (res.ok && data.success) {
        const savedPur = data.purchase || data.data || {};
        const canonicalId = savedPur.id || id;
        const canonicalTxId = String(savedPur.client_tx_id || savedPur.client_request_id || recordKey);
        const cloudConfirmed = Boolean(data.cloudSync?.cloudConfirmed);
        const finalSyncStatus: RecordSyncStatus = cloudConfirmed
          ? 'synced'
          : normalizeRecordSyncStatus(
              data.cloudSync?.status ||
                data.sync_status ||
                (isOfflineMode ? 'local_saved' : 'pending_sync')
            );
        const serverItems =
          Array.isArray(data.items) && data.items.length > 0
            ? data.items
            : Array.isArray(payload.items)
            ? payload.items
            : savedPur.items || [];
        const purRecord = {
          ...payloadWithTx,
          ...savedPur,
          id: canonicalId,
          server_id: canonicalId,
          client_tx_id: canonicalTxId,
          client_request_id: canonicalTxId,
          items: serverItems,
          sync_status: finalSyncStatus,
          local_modified: !cloudConfirmed,
          sync_error: data.cloudSync?.lastError || null,
          updated_at: savedPur.updated_at || nowIso,
        };
        for (const loc of existingLocalPur) {
          const matchesSamePur =
            String(loc.id) === String(canonicalId) || String(loc.server_id) === String(canonicalId);
          if (matchesSamePur && loc.client_tx_id && String(loc.client_tx_id) !== canonicalTxId) {
            await offlineStorage.delete('purchases', String(loc.client_tx_id)).catch(() => {});
          }
        }
        const queuedPurOps = await offlineStorage.getAll<any>('sync_queue').catch(() => []);
        for (const qItem of queuedPurOps) {
          if (qItem?.entity !== 'purchases') continue;
          const qLocalId = String(qItem?.local_id || '');
          const qPayloadId = String(qItem?.payload?.id || '');
          const matchesQueuedPur =
            qLocalId === String(canonicalId) ||
            qLocalId === String(id) ||
            qPayloadId === String(canonicalId) ||
            qPayloadId === String(id) ||
            String(qItem?.client_tx_id) === opTxId;
          if (!matchesQueuedPur || !qItem?.client_tx_id) continue;
          // Only delete queued items when Cloud SQL PostgreSQL confirmed OR it's a superseded op from an older edit
          if (cloudConfirmed || String(qItem.client_tx_id) !== canonicalTxId) {
            await offlineStorage.delete('sync_queue', String(qItem.client_tx_id)).catch(() => {});
          }
        }
        if (!cloudConfirmed) {
          await offlineStorage.enqueueSync({
            client_tx_id: canonicalTxId,
            device_id: deviceId,
            action: 'UPDATE_PURCHASE',
            entity: 'purchases',
            local_id: String(canonicalId),
            payload: purRecord,
            status: finalSyncStatus,
            server_id: canonicalId,
            server_invoice_number: purRecord.bill_number,
            server_persisted: true,
            cloud_confirmed: false,
            error: data.cloudSync?.lastError || null,
            created_at: existingQueueEntry?.created_at || nowIso,
          });
        }
        await offlineStorage.put('purchases', purRecord);
        await offlineStorage
          .cacheApiData(`purchase_details_${canonicalId}`, {
            ...data,
            purchase: purRecord,
            data: purRecord,
            items: serverItems,
          })
          .catch(() => {});
        await offlineSyncManager.refreshPendingCount().catch(() => {});
        if (data.purchase) data.purchase = purRecord;
        if (data.data) data.data = purRecord;
        data.sync_status = finalSyncStatus;
        return data;
      }
      if (res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429) {
        if (existing) {
          await offlineStorage.put('purchases', existing).catch(() => {});
        } else {
          await offlineStorage.delete('purchases', recordKey).catch(() => {});
        }
        if (existingQueueEntry) {
          await offlineStorage.put('sync_queue', existingQueueEntry).catch(() => {});
        } else {
          await offlineStorage.delete('sync_queue', opTxId).catch(() => {});
        }
        await offlineSyncManager.refreshPendingCount().catch(() => {});
        throw new Error(data?.error || `Failed to update purchase invoice (HTTP ${res.status})`);
      }
    } catch (err: any) {
      const msg = String(err?.message || '');
      const isTransient =
        msg === 'NON_JSON_HTML_RESPONSE' ||
        msg.includes('Failed to fetch') ||
        msg.includes('NetworkError') ||
        (typeof navigator !== 'undefined' && navigator.onLine === false);
      if (msg && !isTransient) {
        throw err;
      }
    }

    const offlineStatus: RecordSyncStatus =
      isOfflineMode || (typeof navigator !== 'undefined' && navigator.onLine === false)
        ? 'local_saved'
        : 'pending_sync';
    const updatedRecord = {
      ...preUpdateRecord,
      sync_status: offlineStatus,
      updated_at: new Date().toISOString(),
    };
    await offlineStorage.put('purchases', updatedRecord);
    await offlineStorage
      .cacheApiData(`purchase_details_${id}`, {
        success: true,
        offline: true,
        purchase: updatedRecord,
        data: updatedRecord,
        items: updatedRecord.items,
      })
      .catch(() => {});
    await offlineStorage.enqueueSync({
      client_tx_id: opTxId,
      device_id: deviceId,
      action: 'UPDATE_PURCHASE',
      entity: 'purchases',
      local_id: String(id),
      payload: { ...payloadWithTx, id },
      status: offlineStatus,
      server_persisted: false,
      cloud_confirmed: false,
      created_at: existingQueueEntry?.created_at || nowIso,
    });
    await offlineSyncManager.refreshPendingCount().catch(() => {});
    return {
      success: true,
      offline: true,
      sync_status: offlineStatus,
      purchase: updatedRecord,
      data: updatedRecord,
      message: 'Purchase invoice updated locally (Offline Mode). Will synchronize when online.',
    };
  },

  /**
   * Purchase Module - Cancel Purchase Invoice (with Double-Entry Reversal)
   */
  async cancelPurchase(id: number, reason: string) {
    const res = await authFetch(`/api/purchases/${id}/cancel`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reason }),
    });
    const data = await res.json();
    if (!res.ok || !data.success) {
      throw new Error(data.error || 'Failed to cancel purchase invoice');
    }
    return data;
  },

  /**
   * Purchase Module - Discard Held Draft or Delete Purchase Invoice
   */
  async deletePurchase(id: number, reason?: string) {
    const res = await authFetch(`/api/purchases/${id}`, {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reason }),
    });
    const data = await res.json();
    if (!res.ok || !data.success) {
      throw new Error(data.error || 'Failed to delete purchase invoice');
    }
    return data;
  },

  /**
   * Purchase Returns - List & Get & Create
   */
  async getPurchaseReturns(params?: {
    q?: string;
    supplierId?: string;
    startDate?: string;
    endDate?: string;
    status?: string;
  }) {
    const query = new URLSearchParams();
    if (params?.q) query.append('q', params.q);
    if (params?.supplierId) query.append('supplierId', params.supplierId);
    if (params?.startDate) query.append('startDate', params.startDate);
    if (params?.endDate) query.append('endDate', params.endDate);
    if (params?.status) query.append('status', params.status);

    try {
      const res = await authFetch(`/api/purchases/returns/list?${query.toString()}`);
      const data = await res.json();
      if (res.ok && data.success) {
        await offlineStorage.cacheApiData('purchase_returns_list', data);
        return data;
      }
    } catch {
      // Offline fallback
    }
    const cached = await offlineStorage.getCachedApiData<any>('purchase_returns_list');
    const localReturns = await offlineStorage.getAll<any>('purchase_returns');
    if (cached && Array.isArray(cached.returns)) {
      const merged = [...localReturns, ...cached.returns];
      return { ...cached, returns: merged, data: merged, offline: true };
    }
    return { success: true, offline: true, returns: localReturns, data: localReturns };
  },

  async getPurchaseReturnDetails(id: number) {
    try {
      const res = await authFetch(`/api/purchases/returns/${id}`);
      const data = await res.json();
      if (res.ok && data.success) {
        await offlineStorage.cacheApiData(`purchase_return_${id}`, data);
        return data;
      }
    } catch {
      // Offline fallback
    }
    const cached = await offlineStorage.getCachedApiData<any>(`purchase_return_${id}`);
    if (cached) return { ...cached, offline: true };
    const localReturns = await offlineStorage.getAll<any>('purchase_returns');
    const found = localReturns.find(
      (r) => String(r.id) === String(id) || String(r.client_tx_id) === String(id)
    );
    if (found) {
      return { success: true, offline: true, purchaseReturn: found, items: found.items || [] };
    }
    throw new Error('Purchase return details not found in offline cache');
  },

  async createPurchaseReturn(payload: any) {
    try {
      const res = await authFetch('/api/purchases/returns', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      if (res.ok && data.success) {
        return data;
      }
      if (res.status >= 400 && res.status < 500 && data.error) {
        throw new Error(data.error);
      }
    } catch (err: any) {
      if (!isOfflineNetworkError(err)) {
        throw err;
      }
    }
    const offlineRes = await offlineSyncManager.queueOfflinePurchaseReturn(payload);
    return {
      success: true,
      offline: true,
      return_number: offlineRes.return_number,
      purchaseReturn: offlineRes.purchaseReturn,
      message: `Purchase Return ${offlineRes.return_number} saved locally (Offline Mode). Synchronization runs only on Super Admin Manual Sync.`,
    };
  },

  /**
   * Batch-wise Inventory Stock
   */
  async getInventoryBatches(params?: {
    itemId?: number;
    q?: string;
    status?: string;
    inStockOnly?: boolean;
  }) {
    const query = new URLSearchParams();
    if (params?.itemId) query.append('itemId', String(params.itemId));
    if (params?.q) query.append('q', params.q);
    if (params?.status) query.append('status', params.status);
    if (params?.inStockOnly) query.append('inStockOnly', 'true');

    try {
      if (isOfflineOperatingMode()) throw new Error('AMS_OFFLINE_MODE');
      const res = await authFetch(`/api/purchases/batches?${query.toString()}`);
      if (res.ok) {
        const data = await res.json();
        if (Array.isArray(data.batches)) {
          offlineStorage.bulkPut('inventory', data.batches).catch(() => {});
        }
        return data;
      }
    } catch {
      // Offline fallback
    }
    const allBatches = await offlineStorage.getAll<any>('inventory');
    const filtered = params?.itemId
      ? allBatches.filter((b) => Number(b.item_id) === Number(params.itemId))
      : allBatches;
    return { success: true, batches: filtered, data: filtered, offline: true };
  },

  /**
   * 8 Purchase & Tax Reports
   */
  async getPurchaseReport(
    reportType: string,
    params?: {
      startDate?: string;
      endDate?: string;
      supplierId?: string;
      itemId?: string;
      filerStatus?: string;
    }
  ) {
    const query = new URLSearchParams();
    if (params?.startDate) query.append('startDate', params.startDate);
    if (params?.endDate) query.append('endDate', params.endDate);
    if (params?.supplierId) query.append('supplierId', params.supplierId);
    if (params?.itemId) query.append('itemId', params.itemId);
    if (params?.filerStatus) query.append('filerStatus', params.filerStatus);

    try {
      const res = await authFetch(`/api/purchases/reports/${reportType}?${query.toString()}`);
      const data = await res.json();
      if (res.ok && data.success) {
        await offlineStorage.cacheApiData(`purchase_report_${reportType}_${query.toString()}`, data);
        return data;
      }
    } catch {
      // Offline fallback
    }
    const cached = await offlineStorage.getCachedApiData<any>(`purchase_report_${reportType}_${query.toString()}`);
    if (cached) return { ...cached, offline: true };
    const localPurchases = await offlineStorage.getAll<any>('purchases');
    return {
      success: true,
      offline: true,
      reportType,
      rows: localPurchases,
      data: localPurchases,
      summary: {
        totalInvoices: localPurchases.length,
        totalNetAmount: localPurchases.reduce((s, p) => s + Number(p.net_amount || 0), 0),
      },
    };
  },

  /**
   * Sales & Billing Module - Next Auto Numbers (Inv-YYYY-MM-XX)
   */
  async getNextSalesNumbers(date?: string): Promise<{
    success: boolean;
    nextInvoiceNumber: string;
    nextReturnNumber: string;
    nextVoucherNumber: string;
  }> {
    const query = date ? `?date=${encodeURIComponent(date)}` : '';
    try {
      const res = await authFetch(`/api/sales/next-numbers${query}`);
      if (res.ok) {
        const data = await res.json();
        if (data.success) return data;
      }
    } catch {
      // Offline fallback
    }
    const targetDateIso = String(date || getPakistanDateISO()).slice(0, 10);
    const m = targetDateIso.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    const pkP = getPakistanDateParts();
    const months = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
    const dd = m ? m[3] : String(pkP.day).padStart(2, '0');
    const monNum = m ? Number(m[2]) : pkP.month;
    const mmm = months[monNum - 1] || 'JAN';
    const yyyy = m ? Number(m[1]) : pkP.year;
    const ym = `${yyyy}-${String(monNum).padStart(2, '0')}`;
    const localSales = await offlineStorage.getAll<any>('sales');
    const nextSeq = String(localSales.length + 1).padStart(3, '0');
    return {
      success: true,
      nextInvoiceNumber: `SI-${nextSeq}-${dd}-${mmm}-${yyyy}`,
      nextReturnNumber: `SR-${ym}-01`,
      nextVoucherNumber: `PAY-${ym}-01`,
    };
  },

  /**
   * Sales & Billing Module - Ultra-Fast Item & Batch Search
   */
  async fastSearchSalesItems(q: string = '', limit: number = 30) {
    const query = new URLSearchParams();
    if (q) query.append('q', q);
    query.append('limit', String(limit));
    try {
      const res = await authFetch(`/api/sales/fast-search?${query.toString()}`);
      if (res.ok) {
        const response = await res.json();
        if (response?.success) {
          // Normalize server payloads: the fast-search endpoint may return
          // the item array under data, items, results, or data.items.
          const serverItems = Array.isArray(response.data)
            ? response.data
            : Array.isArray(response.items)
            ? response.items
            : Array.isArray(response.results)
            ? response.results
            : Array.isArray(response.data?.items)
            ? response.data.items
            : Array.isArray(response.data?.data)
            ? response.data.data
            : [];
          if (serverItems.length > 0) {
            return { ...response, data: serverItems, items: serverItems };
          }
        }
      }
    } catch {
      // Offline fallback
    }
    const localItems = await offlineSyncManager.searchLocalItems(q, limit);
    const localBatches = await offlineStorage.getAll<any>('inventory');
    const enriched = localItems.map((item) => {
      const packingStr = String(item.packing || item.pack_size || '1x1').trim();
      const multMatch = packingStr.match(/^(\d+)\s*[xX*]\s*(\d+)$/);
      const numMatch = packingStr.match(/(\d+)/);
      const parsedUpp = multMatch
        ? Math.max(1, parseInt(multMatch[1], 10) * parseInt(multMatch[2], 10))
        : numMatch
        ? Math.max(1, parseInt(numMatch[1], 10))
        : 1;
      const upp = Math.max(1, Number(item.units_per_pack) || parsedUpp);
      const itemBatches = localBatches
        .filter((b) => Number(b.item_id) === Number(item.id))
        .map((b) => {
          const bUpp = Math.max(1, Number(b.units_per_pack) || upp);
          const qtyUnits = Number(b.total_stock_units ?? b.quantity_in_stock ?? b.quantity ?? 0);
          const packSale = Number(
            b.pack_retail ?? b.retail_price ?? b.sale_price ?? item.retail_price ?? item.sale_price ?? 0
          );
          const packPurchase = Number(b.pack_cost ?? b.purchase_price ?? item.purchase_price ?? 0);
          return {
            ...b,
            units_per_pack: bUpp,
            available_units: qtyUnits,
            available_packs: Number((qtyUnits / bUpp).toFixed(2)),
            sale_price: packSale,
            retail_price: packSale,
            purchase_price: packPurchase,
            loose_sale_price: Number((packSale / bUpp).toFixed(2)),
            loose_purchase_price: Number((packPurchase / bUpp).toFixed(2)),
          };
        });
      const totalUnits =
        itemBatches.length > 0
          ? itemBatches.reduce((sum, b) => sum + (Number(b.available_units) || 0), 0)
          : (Number(item.opening_stock ?? item.current_stock ?? 0) || 0) * upp;
      const salePrice = Number(item.retail_price ?? item.sale_price ?? item.wholesale_price ?? 0);
      const retailPrice = Number(item.retail_price ?? item.mrp ?? salePrice);
      const defaultBatch = itemBatches.find((b) => b.available_units > 0) || itemBatches[0] || null;
      const parsedStrips = multMatch
        ? Math.max(1, parseInt(multMatch[1], 10))
        : 1;
      const parsedUnitsPerStrip = multMatch
        ? Math.max(1, parseInt(multMatch[2], 10))
        : numMatch
        ? Math.max(1, parseInt(numMatch[1], 10))
        : 1;
      const stripsPerBox = Math.max(1, Number(item.strips_per_box) || parsedStrips);
      const unitsPerStrip = Math.max(
        1,
        Number(item.tablets_per_strip || item.units_per_strip) || parsedUnitsPerStrip
      );
      return {
        ...item,
        strips_per_box: stripsPerBox,
        tablets_per_strip: unitsPerStrip,
        units_per_strip: unitsPerStrip,
        units_per_pack: upp,
        purchase_unit: item.purchase_unit || 'Box',
        loose_rate: Number(item.loose_rate || (salePrice / upp).toFixed(2)),
        retail_loose_rate: Number((retailPrice / upp).toFixed(2)),
        total_available_units: totalUnits,
        total_available_packs: Number((totalUnits / upp).toFixed(2)),
        default_batch: defaultBatch,
        batches: itemBatches,
      };
    });
    return { success: true, items: enriched, data: enriched, offline: true };
  },

  /**
   * Sales & Billing Module - Get Sales Register / Held & Draft Invoices
   */
  async getSales(params?: {
    q?: string;
    customerId?: string;
    paymentMode?: string;
    invoiceType?: string;
    status?: string;
    salesman?: string;
    startDate?: string;
    endDate?: string;
    page?: number;
    pageSize?: number;
    exportAll?: boolean;
  }) {
    const query = new URLSearchParams();
    if (params?.q) query.append('q', qParam(params.q));
    if (params?.customerId) query.append('customerId', params.customerId);
    if (params?.paymentMode) query.append('paymentMode', params.paymentMode);
    if (params?.invoiceType) query.append('invoiceType', params.invoiceType);
    if (params?.status) query.append('status', params.status);
    if (params?.salesman) query.append('salesman', params.salesman);
    if (params?.startDate) query.append('startDate', params.startDate);
    if (params?.endDate) query.append('endDate', params.endDate);
    if (params?.page) query.append('page', String(params.page));
    if (params?.pageSize) query.append('pageSize', String(params.pageSize));
    if (params?.exportAll) query.append('exportAll', 'true');

    function qParam(v: string) {
      return v;
    }

    try {
      if (isOfflineOperatingMode()) throw new Error('AMS_OFFLINE_MODE');
      const { res, data } = await authFetchRetryHtml(`/api/sales?${query.toString()}`);
      if (res.ok) {
        if (data.success) {
          const rows: any[] = Array.isArray(data.data)
            ? data.data
            : Array.isArray(data.sales)
            ? data.sales
            : [];
          const existingLocal = await offlineStorage.getAll<any>('sales').catch(() => []);

          const localByTx = new Map<string, any>();
          const localBySrvId = new Map<number, any>();
          for (const loc of existingLocal) {
            if (loc?.client_tx_id) localByTx.set(String(loc.client_tx_id), loc);
            const sid = Number(loc?.server_id || loc?.id || 0);
            if (sid > 0 && sid < 1_000_000_000_000) localBySrvId.set(sid, loc);
          }

          const toCache: any[] = [];
          const seenKeys = new Set<string>();
          const seenInvNos = new Set<string>();
          const seenServerIds = new Set<number>(
            rows.map((s: any) => Number(s?.id || s?.server_id || 0)).filter((sid) => sid > 0)
          );
          const cloudFallbackStatus: RecordSyncStatus = data.cloudSync?.status
            ? normalizeRecordSyncStatus(data.cloudSync.status)
            : 'synced';
          const enriched = rows.map((srvSale: any) => {
            const txKey = String(srvSale.client_tx_id || `SRV-SALE-${srvSale.id}`);
            seenKeys.add(txKey);
            if (srvSale.invoice_number) seenInvNos.add(String(srvSale.invoice_number).toLowerCase());
            const loc = localByTx.get(txKey) || localBySrvId.get(Number(srvSale.id));
            if (loc?.client_tx_id) seenKeys.add(String(loc.client_tx_id));
            if (loc && isUnsyncedRecordStatus(loc.sync_status) && srvSale.sync_status !== 'synced') {
              return {
                ...srvSale,
                ...loc,
                sync_status: srvSale.sync_status
                  ? normalizeRecordSyncStatus(srvSale.sync_status)
                  : normalizeRecordSyncStatus(loc.sync_status),
              };
            }
            const srvItems = Array.isArray(srvSale?.items)
              ? srvSale.items
              : Array.isArray(srvSale?.lines)
              ? srvSale.lines
              : null;
            const locItems = Array.isArray(loc?.items) && loc.items.length > 0
              ? loc.items
              : Array.isArray(loc?.lines) && loc.lines.length > 0
              ? loc.lines
              : [];
            const preserveLocItems =
              (!srvItems || (srvItems.length === 0 && Number(srvSale?.item_count || 0) > 0)) && locItems.length > 0;
            const merged = {
              ...srvSale,
              ...(preserveLocItems ? { items: locItems, lines: loc?.lines || locItems } : {}),
              server_id: srvSale.server_id || srvSale.id,
              client_tx_id: loc?.client_tx_id || txKey,
              sync_status: srvSale.sync_status
                ? normalizeRecordSyncStatus(srvSale.sync_status)
                : cloudFallbackStatus,
              sync_error: srvSale.sync_error || null,
            };
            toCache.push(merged);
            return merged;
          });

          const normReqStatus = String(params?.status || '').trim().toLowerCase();
          const isHeldQuery = ['held_or_draft', 'held', 'on_hold', 'on hold', 'hold'].includes(normReqStatus);
          const isUnfilteredHeldList =
            isHeldQuery &&
            !params?.q &&
            !params?.customerId &&
            !params?.paymentMode &&
            !params?.invoiceType &&
            !params?.salesman &&
            !params?.startDate &&
            !params?.endDate;

          // Reconcile stale synced held records in IndexedDB:
          // 1) Any local held/draft record whose server_id matches a completed/posted/cancelled server invoice must be removed
          // 2) On unfiltered held list, remove any genuinely synced local held record no longer present in server held list
          for (const loc of existingLocal) {
            const locSt = String(loc?.status || '').trim().toLowerCase();
            const isHeldLoc = ['held', 'draft', 'on_hold', 'on hold', 'hold'].includes(locSt);
            if (!isHeldLoc || !loc?.client_tx_id) continue;
            const isPendingLoc = isUnsyncedRecordStatus(loc?.sync_status);
            const sid = Number(loc?.server_id || loc?.id || 0);
            const matchedNonHeldServerRow =
              sid > 0
                ? rows.find(
                    (s: any) =>
                      Number(s?.id || s?.server_id || 0) === sid &&
                      !['held', 'draft', 'on_hold', 'on hold', 'hold'].includes(
                        String(s?.status || '').trim().toLowerCase()
                      )
                  )
                : null;
            if (matchedNonHeldServerRow) {
              offlineStorage.delete('sales', String(loc.client_tx_id)).catch(() => {});
              continue;
            }
            if (isUnfilteredHeldList && !isPendingLoc && sid > 0 && !seenServerIds.has(sid)) {
              offlineStorage.delete('sales', String(loc.client_tx_id)).catch(() => {});
            }
          }

          // Include ALL genuinely unsynced offline invoices (local_saved / pending_sync / sync_error) not yet on server
          let mergedExtraCount = 0;
          const qLower = String(params?.q || '').trim().toLowerCase();
          for (const loc of existingLocal) {
            const locSt = String(loc.status || '').trim().toLowerCase();
            if (!isUnsyncedRecordStatus(loc?.sync_status)) {
              continue;
            }
            const key = String(loc?.client_tx_id || '');
            const invNoLower = String(loc?.invoice_number || '').toLowerCase();
            const locSid = Number(loc?.server_id || loc?.id || 0);
            if ((key && seenKeys.has(key)) || (invNoLower && seenInvNos.has(invNoLower)) || (locSid > 0 && seenServerIds.has(locSid))) {
              continue;
            }
            if (params?.status && normReqStatus !== 'all') {
              if (normReqStatus === 'held_or_draft') {
                if (!['held', 'draft', 'on_hold', 'on hold', 'hold'].includes(locSt)) continue;
              } else if (['held', 'on_hold', 'on hold', 'hold'].includes(normReqStatus)) {
                if (!['held', 'on_hold', 'on hold', 'hold'].includes(locSt)) continue;
              } else if (normReqStatus === 'register') {
                if (!['completed', 'posted', 'cancelled'].includes(locSt)) continue;
              } else if (locSt !== normReqStatus) {
                continue;
              }
            }
            if (params?.customerId && params.customerId !== 'All' && params.customerId !== 'all') {
              if (String(loc.customer_account_id || '') !== String(params.customerId)) continue;
            }
            if (params?.paymentMode && params.paymentMode !== 'All' && params.paymentMode !== 'all') {
              if (String(loc.payment_mode || '').toLowerCase() !== params.paymentMode.toLowerCase()) continue;
            }
            if (params?.startDate && String(loc.invoice_date || loc.sale_date || '') < params.startDate) {
              continue;
            }
            if (params?.endDate && String(loc.invoice_date || loc.sale_date || '') > params.endDate) {
              continue;
            }
            if (qLower) {
              const hay = `${loc.invoice_number || ''} ${loc.customer_name || ''} ${loc.salesman || ''}`.toLowerCase();
              if (!hay.includes(qLower)) continue;
            }
            enriched.push({
              ...loc,
              sync_status: normalizeRecordSyncStatus(loc?.sync_status),
            });
            mergedExtraCount++;
          }

          if (toCache.length > 0) {
            offlineStorage.bulkPut('sales', toCache).catch(() => {});
          }

          if (mergedExtraCount > 0) {
            enriched.sort((a: any, b: any) => {
              const da = String(a.invoice_date || a.sale_date || '');
              const db = String(b.invoice_date || b.sale_date || '');
              if (da !== db) return db.localeCompare(da);
              return Number(b.id || 0) - Number(a.id || 0);
            });
            const computedSummary = {
              ...(data.summary || {}),
              totalInvoices: enriched.length,
              totalNet: round2Local(
                enriched.reduce((acc: number, s: any) => acc + Number(s.net_total ?? s.total_amount ?? 0), 0)
              ),
              totalDiscount: round2Local(
                enriched.reduce((acc: number, s: any) => acc + Number(s.discount_total ?? s.discount_amount ?? 0), 0)
              ),
              totalPaid: round2Local(
                enriched.reduce((acc: number, s: any) => acc + Number(s.paid_amount ?? s.received_amount ?? 0), 0)
              ),
              totalBalance: round2Local(
                enriched.reduce((acc: number, s: any) => acc + Number(s.balance_amount ?? s.balance_due ?? 0), 0)
              ),
            };
            return {
              ...data,
              data: enriched,
              sales: enriched,
              summary: rows.length === 0 ? computedSummary : data.summary || computedSummary,
              totalCount: Math.max(Number(data.totalCount || 0), enriched.length),
            };
          }

          return {
            ...data,
            data: enriched,
            sales: enriched,
            totalCount: Math.max(Number(data.totalCount || 0), enriched.length),
          };
        }
      }
      if (res.status >= 400) {
        throw new Error(data?.error || `Failed to load sales invoices (HTTP ${res.status})`);
      }
    } catch (err: any) {
      const msg = String(err?.message || '');
      const isTransientHtmlOrNet =
        msg === 'NON_JSON_HTML_RESPONSE' ||
        msg === 'AMS_OFFLINE_MODE' ||
        msg.includes('Failed to fetch') ||
        msg.includes('NetworkError');
      if (
        msg &&
        !isTransientHtmlOrNet &&
        (typeof navigator === 'undefined' || navigator.onLine !== false)
      ) {
        throw err;
      }
      // Offline / transient fallback from latest synchronized IndexedDB
    }
    let localSales = await offlineStorage.getAll<any>('sales');
    if (params?.status && params.status !== 'all') {
      const stFilter = params.status.trim().toLowerCase();
      localSales = localSales.filter((s) => {
        const st = String(s.status || '').trim().toLowerCase();
        if (stFilter === 'held_or_draft') {
          return ['held', 'draft', 'on_hold', 'on hold', 'hold'].includes(st);
        }
        if (['held', 'on_hold', 'on hold', 'hold'].includes(stFilter)) {
          return ['held', 'on_hold', 'on hold', 'hold'].includes(st);
        }
        if (stFilter === 'register') {
          return ['completed', 'posted', 'cancelled'].includes(st);
        }
        return st === stFilter;
      });
    }
    if (params?.customerId && params.customerId !== 'all') {
      localSales = localSales.filter(
        (s) => String(s.customer_account_id || '') === String(params.customerId)
      );
    }
    if (params?.paymentMode && params.paymentMode !== 'all') {
      localSales = localSales.filter(
        (s) => String(s.payment_mode || '').toLowerCase() === params.paymentMode!.toLowerCase()
      );
    }
    if (params?.startDate) {
      localSales = localSales.filter(
        (s) => String(s.invoice_date || s.sale_date || '') >= params.startDate!
      );
    }
    if (params?.endDate) {
      localSales = localSales.filter(
        (s) => String(s.invoice_date || s.sale_date || '') <= params.endDate!
      );
    }
    if (params?.q) {
      const qLower = params.q.toLowerCase();
      localSales = localSales.filter(
        (s) =>
          String(s.invoice_number || '').toLowerCase().includes(qLower) ||
          String(s.customer_name || '').toLowerCase().includes(qLower)
      );
    }
    localSales.sort((a, b) => {
      const da = String(a.invoice_date || a.sale_date || '');
      const db = String(b.invoice_date || b.sale_date || '');
      if (da !== db) return db.localeCompare(da);
      return Number(b.id || 0) - Number(a.id || 0);
    });
    return {
      success: true,
      sales: localSales,
      data: localSales,
      summary: {
        totalInvoices: localSales.length,
        totalGrossAmount: round2Local(
          localSales.reduce((acc, s) => acc + Number(s.gross_total ?? s.subtotal_gross ?? 0), 0)
        ),
        totalDiscountAmount: round2Local(
          localSales.reduce((acc, s) => acc + Number(s.discount_total ?? s.total_discount ?? 0), 0)
        ),
        totalTaxAmount: round2Local(
          localSales.reduce((acc, s) => acc + Number(s.tax_total ?? s.total_tax ?? 0), 0)
        ),
        totalNetPayable: round2Local(
          localSales.reduce((acc, s) => acc + Number(s.net_total ?? s.total_amount ?? 0), 0)
        ),
        totalReceivedAmount: round2Local(
          localSales.reduce((acc, s) => acc + Number(s.paid_amount ?? s.received_amount ?? 0), 0)
        ),
        totalBalanceDue: round2Local(
          localSales.reduce((acc, s) => acc + Number(s.balance_amount ?? s.balance_due ?? 0), 0)
        ),
        totalProfitAmount: round2Local(
          localSales.reduce((acc, s) => acc + Number(s.total_profit ?? s.invoice_profit ?? 0), 0)
        ),
      },
      offline: true,
    };
  },

  /**
   * Sales & Billing Module - Get Single Sales Invoice with 14-col Items & Journal Lines
   */
  async getSaleDetails(id: number | string) {
    try {
      const { res, data } = await authFetchRetryHtml(`/api/sales/${id}`);
      if (res.ok && data.success) {
        const baseSale = data.data || data.invoice || data.sale || {};
        const resolvedItems =
          Array.isArray(baseSale?.items) && baseSale.items.length > 0
            ? baseSale.items
            : Array.isArray(baseSale?.lines) && baseSale.lines.length > 0
            ? baseSale.lines
            : Array.isArray(data.items)
            ? data.items
            : [];
        const normalizedSale = {
          ...baseSale,
          items: resolvedItems,
        };
        const normalizedPayload = {
          ...data,
          data: normalizedSale,
          invoice: normalizedSale,
          sale: normalizedSale,
          items: resolvedItems,
        };
        await offlineStorage.cacheApiData(`sale_details_${id}`, normalizedPayload);
        return normalizedPayload;
      }
    } catch {
      // Offline fallback: combine synchronized IndexedDB sales store and cached sale details
    }
    const [allSales, cached] = await Promise.all([
      offlineStorage.getAll<any>('sales'),
      offlineStorage.getCachedApiData<any>(`sale_details_${id}`),
    ]);
    const found = allSales.find(
      (s) =>
        String(s.id) === String(id) ||
        String(s.server_id) === String(id) ||
        String(s.client_tx_id) === String(id) ||
        (s.invoice_number && String(s.invoice_number).toLowerCase() === String(id).toLowerCase())
    );
    if (found || cached) {
      const baseSale = found || cached?.data || cached?.invoice || cached?.sale || {};
      const resolvedItems =
        Array.isArray(found?.items) && found.items.length > 0
          ? found.items
          : Array.isArray(found?.lines) && found.lines.length > 0
          ? found.lines
          : Array.isArray(cached?.data?.items) && cached.data.items.length > 0
          ? cached.data.items
          : Array.isArray(cached?.items) && cached.items.length > 0
          ? cached.items
          : [];
      const normalizedSale = {
        ...baseSale,
        paid_amount: Number(baseSale.paid_amount ?? 0),
        buyer_name: String(baseSale.buyer_name ?? ''),
        items: resolvedItems,
      };
      return {
        ...(cached || {}),
        success: true,
        offline: true,
        data: normalizedSale,
        invoice: normalizedSale,
        sale: normalizedSale,
        items: resolvedItems,
        journalLines: cached?.journalLines || baseSale?.journalLines || [],
      };
    }
    throw new Error('Sales invoice details not found in local storage');
  },

  /**
   * Sales & Billing Module - Create Sales Invoice (completed, held, or draft)
   */
  async createSale(payload: any) {
    const nowIso = new Date().toISOString();
    const syncState = offlineSyncManager.getState();
    const deviceId = syncState.deviceId;
    const isOfflineMode = syncState.operatingMode === 'OFFLINE';
    const clientTxId = String(
      payload.client_request_id ||
        payload.client_tx_id ||
        (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
          ? crypto.randomUUID()
          : `TX-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`)
    );
    const payloadWithTx = { ...payload, client_request_id: clientTxId, client_tx_id: clientTxId };
    const isHeldOrDraft = [
      'held',
      'hold',
      'on_hold',
      'on hold',
      'draft',
      'pending',
      'temp',
      'temporary',
    ].includes(String(payload.status || '').trim().toLowerCase());

    // Safeguard #1 & #2: Save permanently in local IndexedDB + sync_queue BEFORE network/server save
    const preSaveRecord = {
      id: Date.now(),
      ...payloadWithTx,
      items: Array.isArray(payload.items) ? payload.items : [],
      client_tx_id: clientTxId,
      client_request_id: clientTxId,
      sync_status: 'local_saved' as RecordSyncStatus,
      local_modified: true,
      sync_error: null,
      created_at: payload.created_at || nowIso,
      updated_at: nowIso,
    };
    await offlineStorage.put('sales', preSaveRecord);
    await offlineStorage.enqueueSync({
      client_tx_id: clientTxId,
      device_id: deviceId,
      action: isHeldOrDraft ? 'HOLD_SALE' : 'CREATE_SALE',
      entity: 'sales',
      local_id: clientTxId,
      payload: payloadWithTx,
      status: 'local_saved',
      server_persisted: false,
      cloud_confirmed: false,
      created_at: nowIso,
    });

    try {
      const res = await authFetch('/api/sales', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payloadWithTx),
      });
      const data = await parseJsonSafe(res);
      if (res.ok && data.success) {
        const savedInvoice = data.invoice || data.data || data.sale;
        const cloudConfirmed = Boolean(data.cloudSync?.cloudConfirmed);
        const finalSyncStatus: RecordSyncStatus = cloudConfirmed
          ? 'synced'
          : normalizeRecordSyncStatus(
              data.cloudSync?.status ||
                data.sync_status ||
                (isOfflineMode ? 'local_saved' : 'pending_sync')
            );
        const canonicalId = savedInvoice?.id || preSaveRecord.id;
        const canonicalTxId = String(savedInvoice?.client_tx_id || savedInvoice?.client_request_id || clientTxId);
        const saleRecord = {
          ...payloadWithTx,
          ...(savedInvoice || {}),
          id: canonicalId,
          server_id: savedInvoice?.id || preSaveRecord.id,
          client_tx_id: canonicalTxId,
          client_request_id: canonicalTxId,
          items: savedInvoice?.items || payload.items || [],
          sync_status: finalSyncStatus,
          local_modified: !cloudConfirmed,
          sync_error: data.cloudSync?.lastError || null,
          created_at: savedInvoice?.created_at || preSaveRecord.created_at,
          updated_at: savedInvoice?.updated_at || nowIso,
        };
        const existingSales = await offlineStorage.getAll<any>('sales').catch(() => []);
        for (const loc of existingSales) {
          const sameServer =
            savedInvoice?.id &&
            (Number(loc?.id) === Number(savedInvoice.id) || Number(loc?.server_id) === Number(savedInvoice.id));
          if (sameServer && loc?.client_tx_id && String(loc.client_tx_id) !== canonicalTxId) {
            await offlineStorage.delete('sales', String(loc.client_tx_id)).catch(() => {});
          }
        }
        if (canonicalTxId !== clientTxId) {
          await offlineStorage.delete('sales', clientTxId).catch(() => {});
          await offlineStorage.delete('sync_queue', clientTxId).catch(() => {});
        }
        await offlineStorage.put('sales', saleRecord);

        // Safeguard #3: Only clear sync_queue once Cloud SQL PostgreSQL confirms persistence
        if (cloudConfirmed) {
          await offlineStorage.updateSyncItemStatus(canonicalTxId, 'synced', {
            server_id: canonicalId,
            server_invoice_number: saleRecord.invoice_number,
            server_persisted: true,
            cloud_confirmed: true,
          });
        } else {
          await offlineStorage.enqueueSync({
            client_tx_id: canonicalTxId,
            device_id: deviceId,
            action: isHeldOrDraft ? 'HOLD_SALE' : 'CREATE_SALE',
            entity: 'sales',
            local_id: String(canonicalId),
            payload: saleRecord,
            status: finalSyncStatus,
            server_id: canonicalId,
            server_invoice_number: saleRecord.invoice_number,
            server_persisted: true,
            cloud_confirmed: false,
            error: data.cloudSync?.lastError || null,
            created_at: preSaveRecord.created_at,
          });
        }

        if (data.invoice) data.invoice = saleRecord;
        if (data.data) data.data = saleRecord;
        data.sync_status = finalSyncStatus;
        await offlineSyncManager.refreshPendingCount().catch(() => {});
        return data;
      }
      if (res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429) {
        await offlineStorage.delete('sales', clientTxId).catch(() => {});
        await offlineStorage.delete('sync_queue', clientTxId).catch(() => {});
        await offlineSyncManager.refreshPendingCount().catch(() => {});
        throw new Error(data?.error || `Sales invoice rejected (HTTP ${res.status})`);
      }
    } catch (err: any) {
      const msg = String(err?.message || '');
      const isTransient =
        msg === 'NON_JSON_HTML_RESPONSE' ||
        msg.includes('Failed to fetch') ||
        msg.includes('NetworkError') ||
        (typeof navigator !== 'undefined' && navigator.onLine === false);
      if (msg && !isTransient) {
        throw err;
      }
      // Offline fallback: save locally to IndexedDB & queue for automatic background sync
    }

    const offlineRes = await offlineSyncManager.queueOfflineSale(payloadWithTx);
    const latestSale =
      (await offlineStorage.get<any>('sales', offlineRes.client_tx_id)) || offlineRes.sale;
    await offlineSyncManager.refreshPendingCount();
    return {
      offline: true,
      sync_status: latestSale?.sync_status || 'local_saved',
      message: 'Invoice saved locally (Offline Mode). Saved locally. Use Manual Sync when you are ready.',
      invoice: {
        ...latestSale,
        id: latestSale.id || offlineRes.client_tx_id,
        invoice_number: offlineRes.invoice_number,
      },
      ...offlineRes,
    };
  },

  /**
   * Sales & Billing Module - Update Sales Invoice
   */
  async updateSale(id: number | string, payload: any) {
    const nowIso = new Date().toISOString();
    const syncState = offlineSyncManager.getState();
    const deviceId = syncState.deviceId;
    const isOfflineMode = syncState.operatingMode === 'OFFLINE';
    const allSales = await offlineStorage.getAll<any>('sales').catch(() => []);
    const existing = allSales.find(
      (s) =>
        String(s.id) === String(id) ||
        String(s.server_id) === String(id) ||
        String(s.client_tx_id) === String(id)
    );
    const opTxId = String(
      payload.client_request_id ||
        payload.client_tx_id ||
        existing?.client_tx_id ||
        `TX-UPD-SALE-${id}-${Date.now()}`
    );
    const payloadWithTx = {
      ...payload,
      client_request_id: opTxId,
      client_tx_id: opTxId,
    };
    const recordKey = String(existing?.client_tx_id || opTxId);
    const existingQueueEntry = await offlineStorage.get<any>('sync_queue', opTxId).catch(() => undefined);

    const normalizedUpdateStatus = String(payload.status || existing?.status || '').trim().toLowerCase();
    const isHeldOrDraftUpdate = ['draft', 'held', 'hold', 'on_hold', 'on hold', 'pending', 'temp', 'temporary'].includes(
      normalizedUpdateStatus
    );
    const preservedHeldOrDraftNumber =
      isHeldOrDraftUpdate &&
      existing?.invoice_number &&
      /^(DRF|HLD|HOLD|DRAFT)-/i.test(String(existing.invoice_number).trim())
        ? String(existing.invoice_number)
        : payloadWithTx.invoice_number;

    // Safeguard #1 & #2: Persist updated invoice locally BEFORE sending PUT
    const preUpdateRecord = {
      ...(existing || {}),
      ...payloadWithTx,
      invoice_number: preservedHeldOrDraftNumber,
      id,
      server_id: existing?.server_id || (Number(id) > 0 && Number(id) < 1_000_000_000_000 ? Number(id) : existing?.server_id),
      client_tx_id: recordKey,
      client_request_id: opTxId,
      items: Array.isArray(payload.items) ? payload.items : existing?.items || [],
      sync_status: 'local_saved' as RecordSyncStatus,
      local_modified: true,
      sync_error: null,
      created_at: existing?.created_at || nowIso,
      updated_at: nowIso,
    };
    await offlineStorage.put('sales', preUpdateRecord);
    await offlineStorage.enqueueSync({
      client_tx_id: opTxId,
      device_id: deviceId,
      action: 'UPDATE_SALE',
      entity: 'sales',
      local_id: String(id),
      payload: { ...payloadWithTx, id },
      status: 'local_saved',
      server_persisted: false,
      cloud_confirmed: false,
      created_at: existingQueueEntry?.created_at || nowIso,
    });

    try {
      const res = await authFetch(`/api/sales/${id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payloadWithTx),
      });
      const data = await parseJsonSafe(res);
      if (res.ok && data.success) {
        const savedInvoice = data.invoice || data.data || data.sale;
        const canonicalId = savedInvoice?.id || existing?.id || id;
        const txKey = String(
          savedInvoice?.client_tx_id ||
            savedInvoice?.client_request_id ||
            recordKey
        );
        const cloudConfirmed = Boolean(data.cloudSync?.cloudConfirmed);
        const finalSyncStatus: RecordSyncStatus = cloudConfirmed
          ? 'synced'
          : normalizeRecordSyncStatus(
              data.cloudSync?.status ||
                data.sync_status ||
                (isOfflineMode ? 'local_saved' : 'pending_sync')
            );
        const saleRecord = {
          ...(existing || {}),
          ...payloadWithTx,
          ...(savedInvoice || {}),
          invoice_number: savedInvoice?.invoice_number || preservedHeldOrDraftNumber,
          id: canonicalId,
          server_id: canonicalId,
          client_tx_id: txKey,
          client_request_id: txKey,
          items: savedInvoice?.items || payload.items || existing?.items || [],
          sync_status: finalSyncStatus,
          local_modified: !cloudConfirmed,
          sync_error: data.cloudSync?.lastError || null,
          created_at: existing?.created_at || savedInvoice?.created_at || nowIso,
          updated_at: savedInvoice?.updated_at || nowIso,
        };
        for (const loc of allSales) {
          const matchesSameSale =
            String(loc.id) === String(canonicalId) ||
            String(loc.server_id) === String(canonicalId) ||
            String(loc.id) === String(id) ||
            (existing?.invoice_number && String(loc.invoice_number) === String(existing.invoice_number));
          if (matchesSameSale && loc.client_tx_id && String(loc.client_tx_id) !== txKey) {
            await offlineStorage.delete('sales', String(loc.client_tx_id)).catch(() => {});
          }
        }
        const queuedOps = await offlineStorage.getAll<any>('sync_queue').catch(() => []);
        for (const qItem of queuedOps) {
          if (qItem?.entity !== 'sales') continue;
          const qLocalId = String(qItem?.local_id || '');
          const qPayloadId = String(qItem?.payload?.id || '');
          const matchesQueuedSale =
            qLocalId === String(canonicalId) ||
            qLocalId === String(id) ||
            qPayloadId === String(canonicalId) ||
            qPayloadId === String(id) ||
            String(qItem?.client_tx_id) === opTxId ||
            (existing?.client_tx_id && String(qItem?.client_tx_id) === String(existing.client_tx_id));
          if (!matchesQueuedSale || !qItem?.client_tx_id) continue;
          if (cloudConfirmed || String(qItem.client_tx_id) !== txKey) {
            await offlineStorage.delete('sync_queue', String(qItem.client_tx_id)).catch(() => {});
          }
        }
        if (!cloudConfirmed) {
          await offlineStorage.enqueueSync({
            client_tx_id: txKey,
            device_id: deviceId,
            action: 'UPDATE_SALE',
            entity: 'sales',
            local_id: String(canonicalId),
            payload: saleRecord,
            status: finalSyncStatus,
            server_id: canonicalId,
            server_invoice_number: saleRecord.invoice_number,
            server_persisted: true,
            cloud_confirmed: false,
            error: data.cloudSync?.lastError || null,
            created_at: existingQueueEntry?.created_at || nowIso,
          });
        }
        await offlineStorage.put('sales', saleRecord);
        if (data.invoice) data.invoice = saleRecord;
        if (data.data) data.data = saleRecord;
        data.sync_status = finalSyncStatus;
        await offlineSyncManager.refreshPendingCount().catch(() => {});
        return data;
      }
      if (res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429) {
        if (existing) {
          await offlineStorage.put('sales', existing).catch(() => {});
        } else {
          await offlineStorage.delete('sales', recordKey).catch(() => {});
        }
        if (existingQueueEntry) {
          await offlineStorage.put('sync_queue', existingQueueEntry).catch(() => {});
        } else {
          await offlineStorage.delete('sync_queue', opTxId).catch(() => {});
        }
        await offlineSyncManager.refreshPendingCount().catch(() => {});
        throw new Error(data?.error || `Failed to update sales invoice (HTTP ${res.status})`);
      }
    } catch (err: any) {
      const msg = String(err?.message || '');
      const isTransient =
        msg === 'NON_JSON_HTML_RESPONSE' ||
        msg.includes('Failed to fetch') ||
        msg.includes('NetworkError') ||
        (typeof navigator !== 'undefined' && navigator.onLine === false);
      if (msg && !isTransient) {
        throw err;
      }
    }

    const offlineStatus: RecordSyncStatus =
      isOfflineMode || (typeof navigator !== 'undefined' && navigator.onLine === false)
        ? 'local_saved'
        : 'pending_sync';
    const updatedRecord = {
      ...preUpdateRecord,
      sync_status: offlineStatus,
      updated_at: new Date().toISOString(),
    };
    await offlineStorage.put('sales', updatedRecord);
    await offlineStorage.enqueueSync({
      client_tx_id: opTxId,
      device_id: deviceId,
      action: 'UPDATE_SALE',
      entity: 'sales',
      local_id: String(id),
      payload: { ...payloadWithTx, id },
      status: offlineStatus,
      server_persisted: false,
      cloud_confirmed: false,
      created_at: existingQueueEntry?.created_at || nowIso,
    });
    await offlineSyncManager.refreshPendingCount().catch(() => {});
    return {
      success: true,
      offline: true,
      sync_status: offlineStatus,
      invoice: updatedRecord,
      data: updatedRecord,
      message: 'Sales invoice updated locally (Offline Mode). Saved locally. Use Manual Sync when you are ready.',
    };
  },

  /**
   * Sales & Billing Module - Delete Draft/Held or Cancel Completed Invoice
   */
  async deleteOrCancelSale(id: number) {
    const res = await authFetch(`/api/sales/${id}`, { method: 'DELETE' });
    const data = await res.json();
    if (!res.ok || !data.success) {
      throw new Error(data.error || 'Failed to discard/cancel invoice');
    }
    return data;
  },

  /**
   * Sales Return Module - List, Get & Create
   */
  async getSaleReturns(params?: {
    q?: string;
    customerId?: string;
    startDate?: string;
    endDate?: string;
  }) {
    const query = new URLSearchParams();
    if (params?.q) query.append('q', params.q);
    if (params?.customerId) query.append('customerId', params.customerId);
    if (params?.startDate) query.append('startDate', params.startDate);
    if (params?.endDate) query.append('endDate', params.endDate);

    try {
      const res = await authFetch(`/api/sales/returns/list?${query.toString()}`);
      const data = await res.json();
      if (res.ok && data.success) {
        await offlineStorage.cacheApiData('sale_returns_list', data);
        return data;
      }
    } catch {
      // Offline fallback
    }
    const cached = await offlineStorage.getCachedApiData<any>('sale_returns_list');
    const localReturns = await offlineStorage.getAll<any>('sale_returns');
    if (cached && Array.isArray(cached.returns)) {
      const merged = [...localReturns, ...cached.returns];
      return { ...cached, returns: merged, data: merged, offline: true };
    }
    return { success: true, offline: true, returns: localReturns, data: localReturns };
  },

  async getSaleReturnDetails(id: number) {
    try {
      const res = await authFetch(`/api/sales/returns/${id}`);
      const data = await res.json();
      if (res.ok && data.success) {
        await offlineStorage.cacheApiData(`sale_return_${id}`, data);
        return data;
      }
    } catch {
      // Offline fallback
    }
    const cached = await offlineStorage.getCachedApiData<any>(`sale_return_${id}`);
    if (cached) return { ...cached, offline: true };
    const localReturns = await offlineStorage.getAll<any>('sale_returns');
    const found = localReturns.find(
      (r) => String(r.id) === String(id) || String(r.client_tx_id) === String(id)
    );
    if (found) {
      return { success: true, offline: true, saleReturn: found, items: found.items || [] };
    }
    throw new Error('Sales return details not found in offline cache');
  },

  async createSaleReturn(payload: any) {
    try {
      const res = await authFetch('/api/sales/returns', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      if (res.ok && data.success) {
        return data;
      }
      if (res.status >= 400 && res.status < 500 && data.error) {
        throw new Error(data.error);
      }
    } catch (err: any) {
      if (!isOfflineNetworkError(err)) {
        throw err;
      }
    }
    const offlineRes = await offlineSyncManager.queueOfflineSaleReturn(payload);
    return {
      success: true,
      offline: true,
      return_number: offlineRes.return_number,
      saleReturn: offlineRes.saleReturn,
      message: `Sales Return ${offlineRes.return_number} saved locally (Offline Mode). Synchronization runs only on Super Admin Manual Sync.`,
    };
  },

  /**
   * Payments & Receipts Vouchers
   */
  async getPaymentVouchers(params?: {
    voucherType?: string;
    partyId?: string;
    startDate?: string;
    endDate?: string;
    q?: string;
  }) {
    const query = new URLSearchParams();
    if (params?.voucherType) query.append('voucherType', params.voucherType);
    if (params?.partyId) query.append('partyId', params.partyId);
    if (params?.startDate) query.append('startDate', params.startDate);
    if (params?.endDate) query.append('endDate', params.endDate);
    if (params?.q) query.append('q', params.q);

    try {
      const res = await authFetch(`/api/sales/payments?${query.toString()}`);
      const data = await res.json();
      if (res.ok && data.success) {
        await offlineStorage.cacheApiData('payment_vouchers_list', data);
        return data;
      }
    } catch {
      // Offline fallback
    }
    const cached = await offlineStorage.getCachedApiData<any>('payment_vouchers_list');
    if (cached) return { ...cached, offline: true };
    const localVouchers = await offlineStorage.getAll<any>('cash_book');
    return { success: true, offline: true, vouchers: localVouchers, data: localVouchers };
  },

  async createPaymentVoucher(payload: any) {
    try {
      const res = await authFetch('/api/sales/payments', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      if (res.ok && data.success) {
        return data;
      }
    } catch {
      // Offline fallback
    }
    const offlineVoucher = await offlineSyncManager.queueOfflineCashBookVoucher({
      voucher_date: payload.voucher_date || getPakistanDateISO(),
      transaction_type: payload.voucher_type === 'Payment' ? 'Payment' : 'Receipt',
      transaction_category: payload.voucher_type === 'Payment' ? 'Supplier Payment' : 'Customer Receipt',
      head_account_id: payload.party_account_id || payload.account_id,
      cash_bank_account_id: payload.payment_account_id || 1,
      receipt_amount: payload.voucher_type === 'Receipt' ? Number(payload.amount || 0) : 0,
      payment_amount: payload.voucher_type === 'Payment' ? Number(payload.amount || 0) : 0,
      narration: payload.narration || payload.notes || 'Offline Payment/Receipt Voucher',
    });
    return {
      success: true,
      offline: true,
      voucher: offlineVoucher.voucher,
      message: 'Payment voucher saved locally (Offline Mode). Will synchronize when online.',
    };
  },

  /**
   * Accounts Ledgers & Account Statements
   */
  async getAccountLedger(params: {
    ledgerType: string;
    accountId?: number | string;
    startDate?: string;
    endDate?: string;
  }) {
    const query = new URLSearchParams();
    query.append('ledgerType', params.ledgerType);
    if (params.accountId) query.append('accountId', String(params.accountId));
    if (params.startDate) query.append('startDate', params.startDate);
    if (params.endDate) query.append('endDate', params.endDate);

    try {
      const res = await authFetch(`/api/sales/ledgers?${query.toString()}`);
      const data = await res.json();
      if (res.ok && data.success) {
        await offlineStorage.cacheApiData(`account_ledger_${query.toString()}`, data);
        return data;
      }
    } catch {
      // Offline fallback
    }
    const cached = await offlineStorage.getCachedApiData<any>(`account_ledger_${query.toString()}`,);
    if (cached) return { ...cached, offline: true };
    const localAccs = await offlineStorage.getAll<any>('accounts');
    return {
      success: true,
      offline: true,
      accounts: localAccs,
      entries: [],
      summary: { openingBalance: 0, totalDebit: 0, totalCredit: 0, closingBalance: 0 },
    };
  },

  /**
   * Sales & Tax Reports
   */
  async getSalesReport(
    reportType: string,
    params?: {
      periodPreset?: string;
      ranking?: string;
      startDate?: string;
      endDate?: string;
      customerId?: string;
      supplierId?: string;
      partyIds?: number[];
      itemId?: string;
      companies?: string[];
      itemIds?: number[];
      itemGroup?: string;
      salesmanId?: string;
      townName?: string;
      areaName?: string;
      invoiceNumber?: string;
      year1?: string;
      year2?: string;
    }
  ) {
    const query = new URLSearchParams();
    if (params?.periodPreset) query.append('periodPreset', params.periodPreset);
    if (params?.ranking) query.append('ranking', params.ranking);
    if (params?.startDate) query.append('startDate', params.startDate);
    if (params?.endDate) query.append('endDate', params.endDate);
    if (params?.customerId) query.append('customerId', params.customerId);
    if (params?.supplierId) query.append('supplierId', params.supplierId);
    if (params?.partyIds && params.partyIds.length > 0) {
      query.append('partyIds', params.partyIds.join(','));
    }
    if (params?.itemId) query.append('itemId', params.itemId);
    if (params?.companies && params.companies.length > 0) {
      query.append('companies', params.companies.join(','));
    }
    if (params?.itemIds && params.itemIds.length > 0) {
      query.append('itemIds', params.itemIds.join(','));
    }
    if (params?.itemGroup && params.itemGroup !== 'ALL') {
      query.append('itemGroup', params.itemGroup);
    }
    if (params?.salesmanId && params.salesmanId !== 'ALL') {
      query.append('salesmanId', params.salesmanId);
    }
    if (params?.townName && params.townName !== 'ALL') {
      query.append('townName', params.townName);
    }
    if (params?.areaName && params.areaName !== 'ALL') {
      query.append('areaName', params.areaName);
    }
    if (params?.invoiceNumber && params.invoiceNumber.trim().length > 0) {
      query.append('invoiceNumber', params.invoiceNumber.trim());
    }
    if (params?.year1) query.append('year1', params.year1);
    if (params?.year2) query.append('year2', params.year2);

    try {
      const res = await authFetch(`/api/sales/reports/${reportType}?${query.toString()}`);
      const data = await res.json();
      if (res.ok && data.success) {
        await offlineStorage.cacheApiData(`sales_report_${reportType}_${query.toString()}`, data);
        return data;
      }
    } catch {
      // Offline fallback
    }
    const cached = await offlineStorage.getCachedApiData<any>(`sales_report_${reportType}_${query.toString()}`);
    if (cached) return { ...cached, offline: true };
    const localSales = await offlineStorage.getAll<any>('sales');
    return {
      success: true,
      offline: true,
      reportType,
      rows: localSales,
      data: localSales,
      summary: {
        totalInvoices: localSales.length,
        totalNetAmount: localSales.reduce((s, inv) => s + Number(inv.total_amount || 0), 0),
      },
    };
  },

  /**
   * Authentication - System status & session verification (HttpOnly Cookie + Offline Session Restoration)
   */
  async getAuthStatus(): Promise<AuthStatusResponse> {
    purgeLegacyAuthStorage();
    try {
      const res = await authFetch('/api/auth/status');
      const data = await res.json();
      if (res.ok && data.authenticated && data.user) {
        if (Array.isArray(data.offlineUsers) && data.offlineUsers.length > 0) {
          await saveOfflineAuthVault(data.offlineUsers);
        }
        await saveActiveAuthSession({
          user: data.user,
          permissions: data.permissions || {},
          rememberMe: Boolean(data.rememberMe ?? true),
          offlineLogin: false,
        });
        return data;
      }
      if (res.ok && data.authenticated === false) {
        // If user logged in while offline during this session, preserve their offline session
        const savedSession = await getSavedActiveAuthSession();
        if (savedSession && savedSession.offlineLogin) {
          return {
            initialized: true,
            authenticated: true,
            rememberMe: savedSession.rememberMe,
            user: savedSession.user,
            permissions: savedSession.permissions,
          };
        }
        await clearActiveAuthSession();
        return data;
      }
    } catch {
      // Offline fallback: restore active session from local storage / IndexedDB without requiring cloud connection
    }

    const savedSession = await getSavedActiveAuthSession();
    if (savedSession && savedSession.user) {
      return {
        initialized: true,
        authenticated: true,
        rememberMe: Boolean(savedSession.rememberMe),
        user: savedSession.user,
        permissions: savedSession.permissions,
      };
    }

    return {
      initialized: true,
      authenticated: false,
      userCount: 1,
    };
  },

  /**
   * Authentication - First-Time Owner & Super Admin Setup
   */
  async setupAdmin(data: {
    username: string;
    password: string;
    full_name: string;
    email?: string;
    phone?: string;
  }): Promise<LoginResponse> {
    purgeLegacyAuthStorage();
    const res = await authFetch('/api/auth/setup-admin', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(data),
    });
    const result = await res.json();
    if (!res.ok || !result.success) {
      throw new Error(result.error || 'Failed to complete Super Admin setup');
    }
    return result;
  },

  /**
   * Authentication - Login with HttpOnly Cookie Session, Remember Me & Secure Offline PBKDF2 Authentication
   */
  async login(data: {
    username: string;
    password: string;
    remember_me?: boolean;
  }): Promise<LoginResponse> {
    purgeLegacyAuthStorage();
    const device_id = getClientDeviceId();
    const device_name = getClientDeviceName();
    const rememberMe = Boolean(data.remember_me);

    try {
      const res = await authFetch('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username: data.username,
          password: data.password,
          remember_me: rememberMe,
          device_id,
          device_name,
        }),
      });
      const result = await res.json();
      if (!res.ok || !result.success) {
        const err: any = new Error(result.error || 'Invalid username/email or password');
        err.code = result.code;
        err.locked = result.locked;
        err.remainingMinutes = result.remainingMinutes;
        err.attemptsRemaining = result.attemptsRemaining;
        err.deviceApprovalRequired = Boolean(result.deviceApprovalRequired);
        err.registeredDeviceId = result.registeredDeviceId;
        err.registeredDeviceName = result.registeredDeviceName;
        err.requestedDeviceId = result.requestedDeviceId || device_id;
        err.requestedDeviceName = result.requestedDeviceName || device_name;
        throw err;
      }

      // Persist offline auth vault & current user's PBKDF2 verifier for future offline logins
      const vaultList = Array.isArray(result.offlineUsers) ? [...result.offlineUsers] : await loadOfflineAuthVault();
      if (result.user) {
        let salt = result.offlineVerifier?.salt;
        let hash = result.offlineVerifier?.hash;
        if (!salt || !hash) {
          try {
            salt = `ams-salt-${result.user.id}`;
            hash = await deriveBrowserPbkdf2Hash(String(data.password), salt);
          } catch {
            // ignore
          }
        }
        const selfVaultRecord = {
          ...result.user,
          offline_verifier_salt: salt,
          offline_verifier_hash: hash,
          permissions: result.permissions || {},
          updated_at: new Date().toISOString(),
        };
        const idx = vaultList.findIndex((u: any) => Number(u.id) === Number(result.user.id));
        if (idx >= 0) {
          vaultList[idx] = { ...vaultList[idx], ...selfVaultRecord };
        } else {
          vaultList.push(selfVaultRecord);
        }
      }
      await saveOfflineAuthVault(vaultList);

      if (result.user) {
        await saveActiveAuthSession({
          user: result.user,
          permissions: result.permissions || {},
          rememberMe,
          offlineLogin: false,
        });
      }

      return result;
    } catch (err: any) {
      // Re-throw explicit HTTP authentication failures (wrong password, locked account, deactivated) when server responded
      const msg = String(err?.message || '');
      const isNetworkOfflineError =
        !err?.code &&
        !err?.locked &&
        err?.attemptsRemaining === undefined &&
        (isOfflineNetworkError(err) || msg.includes('fetch'));

      if (!isNetworkOfflineError) {
        throw err;
      }
    }

    // OFFLINE LOGIN VERIFICATION USING STORED PBKDF2-HMAC-SHA256 AUTH VAULT
    const vaultUsers = await loadOfflineAuthVault();
    const isWorkstationAuthorized =
      vaultUsers.length > 0 || localStorage.getItem(WORKSTATION_AUTHORIZED_KEY) === '1';

    if (!isWorkstationAuthorized || vaultUsers.length === 0) {
      throw new Error(
        'This computer has not been authorized online yet. Please connect to the internet once to sign in and authorize this workstation for offline use.'
      );
    }

    const cleanIdentifier = String(data.username || '').trim().toLowerCase();
    const matchedUser = vaultUsers.find(
      (u: any) =>
        String(u.username || '').trim().toLowerCase() === cleanIdentifier ||
        (u.email && String(u.email).trim().toLowerCase() === cleanIdentifier)
    );

    if (!matchedUser) {
      throw new Error(
        'User account is not cached on this computer. New users must log in with internet connection at least once.'
      );
    }

    if (matchedUser.status && matchedUser.status !== 'Active') {
      throw new Error(
        `Your account is currently ${String(matchedUser.status).toLowerCase()}. Please contact the Super Administrator.`
      );
    }

    if (!matchedUser.offline_verifier_salt || !matchedUser.offline_verifier_hash) {
      throw new Error(
        'Offline security verifier not initialized for this user. Please log in once while connected to the internet.'
      );
    }

    const computedHash = await deriveBrowserPbkdf2Hash(
      String(data.password),
      String(matchedUser.offline_verifier_salt)
    );

    if (computedHash !== String(matchedUser.offline_verifier_hash)) {
      throw new Error('Invalid username/email or password');
    }

    const safeUser: User = {
      id: matchedUser.id,
      username: matchedUser.username,
      full_name: matchedUser.full_name,
      email: matchedUser.email || null,
      phone: matchedUser.phone || null,
      role: matchedUser.role,
      status: matchedUser.status || 'Active',
      failed_login_attempts: 0,
      last_login: new Date().toISOString(),
      created_at: matchedUser.created_at || new Date().toISOString(),
      updated_at: matchedUser.updated_at || new Date().toISOString(),
    };
    const permissions = matchedUser.permissions || {};

    await saveActiveAuthSession({
      user: safeUser,
      permissions,
      rememberMe,
      offlineLogin: true,
    });

    return {
      success: true,
      message: `Welcome back, ${safeUser.full_name} (Offline Mode)!`,
      rememberMe,
      user: safeUser,
      permissions,
    };
  },

  /**
   * Authentication - Voluntary Logout (Supports Offline Logout while preserving Auth Vault for subsequent Offline Login)
   */
  async logout(): Promise<{ success: boolean; message: string }> {
    await clearActiveAuthSession();
    purgeLegacyAuthStorage();
    try {
      const res = await authFetch('/api/auth/logout', { method: 'POST' });
      return await res.json();
    } catch {
      return { success: true, message: 'You have been logged out (Offline Mode).' };
    }
  },

  /**
   * Authentication - Forgot Password Help
   */
  async forgotPassword(username: string): Promise<{ success: boolean; message: string; maskedEmail: string; code?: string; error?: string }> {
    const res = await authFetch('/api/auth/forgot-password', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username }),
    });
    const data = await res.json();
    if (!res.ok || !data.success) {
      throw new Error(data.message || data.error || 'Failed to request password recovery');
    }
    return data;
  },

  /**
   * Authentication - Verify Super Admin code & reset password
   */
  async resetPassword(payload: {
    username: string;
    code: string;
    new_password: string;
  }): Promise<{ success: boolean; message: string }> {
    const res = await authFetch('/api/auth/reset-password', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = await res.json();
    if (!res.ok || !data.success) {
      throw new Error(data.message || data.error || 'Failed to reset password');
    }
    return data;
  },

  /**
   * User Management - Delete user (Super Admin only)
   */
  async deleteUser(id: number): Promise<{ success: boolean; message: string }> {
    const res = await authFetch(`/api/auth/users/${id}`, {
      method: 'DELETE',
    });
    const data = await res.json();
    if (!res.ok || !data.success) {
      throw new Error(data.error || 'Failed to delete user');
    }
    return data;
  },

  /**
   * User Management - Fetch permission modules metadata
   */
  async getPermissionModules(): Promise<{ success: boolean; modules: Array<{ key: string; label: string; description: string }> }> {
    const res = await authFetch('/api/auth/permissions/modules');
    const data = await res.json();
    if (!res.ok || !data.success) {
      throw new Error(data.error || 'Failed to fetch permission modules');
    }
    return data;
  },

  /**
   * User Management - Get Super Admin recovery email
   */
  async getSuperAdminRecoveryEmail(): Promise<{ success: boolean; email: string }> {
    const res = await authFetch('/api/auth/recovery-email');
    const data = await res.json();
    if (!res.ok || !data.success) {
      throw new Error(data.error || 'Failed to fetch recovery email');
    }
    return data;
  },

  /**
   * User Management - Update Super Admin recovery email
   */
  async updateSuperAdminRecoveryEmail(email: string): Promise<{ success: boolean; message: string; email: string }> {
    const res = await authFetch('/api/auth/recovery-email', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email }),
    });
    const data = await res.json();
    if (!res.ok || !data.success) {
      throw new Error(data.error || 'Failed to update recovery email');
    }
    return data;
  },

  /**
   * More Options - Fetch Sales Invoice headings, footer notes & 4-scope visibility
   */
  async getSalesInvoiceMoreOptions(): Promise<{ success: boolean; data: any }> {
    try {
      const res = await authFetch('/api/system/sales-invoice-more-options');
      const data = await res.json();
      if (res.ok && data.success) {
        return data;
      }
    } catch {
      // Offline fallback from synchronized company_settings
    }
    const allSettings = await offlineStorage.getAll<any>('company_settings');
    return {
      success: true,
      data: allSettings[0] || {},
    };
  },

  /**
   * More Options - Save Sales Invoice headings, footer notes & 4-scope visibility (Super Admin only)
   */
  async updateSalesInvoiceMoreOptions(options: any): Promise<{ success: boolean; message: string; data: any }> {
    const res = await authFetch('/api/system/sales-invoice-more-options', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(options),
    });
    const data = await res.json();
    if (!res.ok || !data.success) {
      throw new Error(data.error || 'Failed to save Sales Invoice More Options');
    }
    return data;
  },

  /**
   * User Management - Fetch all staff users (Super Admin only)
   */
  async getUsers(): Promise<{ success: boolean; users: User[] }> {
    try {
      const res = await authFetch('/api/auth/users');
      const data = await res.json();
      if (res.ok && data.success) {
        return data;
      }
    } catch {
      // Offline fallback: load latest synchronized users from auth_vault
    }
    const localUsers = await loadOfflineAuthVault();
    return {
      success: true,
      users: localUsers as User[],
    };
  },

  /**
   * Device Security - Approve a regular user's new device and unregister previous device (Super Admin only)
   */
  async approveUserDevice(
    userId: number,
    payload?: { device_id?: string; device_name?: string }
  ): Promise<{ success: boolean; message: string; user: User }> {
    const res = await authFetch(`/api/auth/users/${userId}/approve-device`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload || {}),
    });
    const data = await res.json();
    if (!res.ok || !data.success) {
      throw new Error(data.error || 'Failed to approve user device');
    }
    return data;
  },

  /**
   * Device Security - Reject pending new-device request (Super Admin only)
   */
  async rejectUserDevice(
    userId: number
  ): Promise<{ success: boolean; message: string; user: User }> {
    const res = await authFetch(`/api/auth/users/${userId}/reject-device`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
    });
    const data = await res.json();
    if (!res.ok || !data.success) {
      throw new Error(data.error || 'Failed to reject device request');
    }
    return data;
  },

  /**
   * Device Security - Unregister current device for a user (Super Admin only)
   */
  async unregisterUserDevice(
    userId: number
  ): Promise<{ success: boolean; message: string; user: User }> {
    const res = await authFetch(`/api/auth/users/${userId}/unregister-device`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
    });
    const data = await res.json();
    if (!res.ok || !data.success) {
      throw new Error(data.error || 'Failed to unregister device');
    }
    return data;
  },

  /**
   * User Management - Create staff user (Super Admin only)
   */
  async createUser(user: any): Promise<{ success: boolean; user: User; message: string }> {
    const res = await authFetch('/api/auth/users', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(user),
    });
    const data = await res.json();
    if (!res.ok || !data.success) {
      throw new Error(data.error || 'Failed to create user');
    }
    return data;
  },

  /**
   * User Management - Update staff user info (Super Admin only)
   */
  async updateUser(id: number, user: any): Promise<{ success: boolean; user: User; message: string }> {
    const res = await authFetch(`/api/auth/users/${id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(user),
    });
    const data = await res.json();
    if (!res.ok || !data.success) {
      throw new Error(data.error || 'Failed to update user');
    }
    return data;
  },

  /**
   * User Management - Activate / Deactivate user (Super Admin only)
   */
  async updateUserStatus(id: number, status: 'Active' | 'Inactive'): Promise<{ success: boolean; user: User; message: string }> {
    const res = await authFetch(`/api/auth/users/${id}/status`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status }),
    });
    const data = await res.json();
    if (!res.ok || !data.success) {
      throw new Error(data.error || 'Failed to update user status');
    }
    return data;
  },

  /**
   * User Management - Reset user password (Super Admin only)
   */
  async resetUserPassword(
    id: number,
    new_password: string,
    force_password_change = false
  ): Promise<{ success: boolean; message: string }> {
    const res = await authFetch(`/api/auth/users/${id}/reset-password`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ new_password, force_password_change }),
    });
    const data = await res.json();
    if (!res.ok || !data.success) {
      throw new Error(data.error || 'Failed to reset user password');
    }
    return data;
  },

  /**
   * User Management - Toggle force password change at next login (Super Admin only)
   */
  async toggleForcePasswordChange(
    id: number,
    force_password_change: boolean
  ): Promise<{ success: boolean; message: string; user?: any }> {
    const res = await authFetch(`/api/auth/users/${id}/force-password-change`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ force_password_change }),
    });
    const data = await res.json();
    if (!res.ok || !data.success) {
      throw new Error(data.error || 'Failed to update forced password change setting');
    }
    return data;
  },

  /**
   * User Authentication - Change own password
   */
  async changeMyPassword(
    current_password: string,
    new_password: string
  ): Promise<{ success: boolean; message: string }> {
    const res = await authFetch('/api/auth/change-my-password', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ current_password, new_password }),
    });
    const data = await res.json();
    if (!res.ok || !data.success) {
      throw new Error(data.error || 'Failed to change password');
    }
    return data;
  },

  /**
   * Security Audit Logs - View authentication and security events
   */
  async getAuditLogs(params?: {
    limit?: number;
    action?: string;
    username?: string;
  }): Promise<{ success: boolean; logs: AuditLog[] }> {
    const query = new URLSearchParams();
    if (params?.limit) query.append('limit', String(params.limit));
    if (params?.action) query.append('action', params.action);
    if (params?.username) query.append('username', params.username);

    const res = await authFetch(`/api/auth/audit-logs?${query.toString()}`);
    const data = await res.json();
    if (!res.ok || !data.success) {
      throw new Error(data.error || 'Failed to fetch audit logs');
    }
    return data;
  },

  /**
   * Security - Get role permissions matrix
   */
  async getRolesPermissions(): Promise<{ success: boolean; permissions: any[] }> {
    const res = await authFetch('/api/auth/roles-permissions');
    const data = await res.json();
    if (!res.ok || !data.success) {
      throw new Error(data.error || 'Failed to fetch permissions matrix');
    }
    return data;
  },

  /**
   * Security - Update role permissions for a module (Super Admin only)
   */
  async updateRolePermission(payload: {
    role: string;
    module_key: string;
    can_view: boolean;
    can_create: boolean;
    can_edit: boolean;
    can_delete: boolean;
    can_export: boolean;
  }): Promise<{ success: boolean; message: string; permissions: any[] }> {
    const res = await authFetch('/api/auth/roles-permissions', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = await res.json();
    if (!res.ok || !data.success) {
      throw new Error(data.error || 'Failed to update role permissions');
    }
    return data;
  },

  // ==========================================
  // INVENTORY MANAGEMENT MODULE (TASK 6)
  // ==========================================

  async getInventoryOverview(): Promise<{ success: boolean; overview: InventoryOverview }> {
    try {
      if (isOfflineOperatingMode()) throw new Error('AMS_OFFLINE_MODE');
      const res = await authFetch('/api/inventory/overview');
      const data = await res.json();
      if (res.ok && data.success) {
        return data;
      }
    } catch {
      // Offline fallback: always compute from latest synchronized IndexedDB items & inventory
    }

    const [items, batches] = await Promise.all([
      offlineStorage.getAll<any>('items'),
      offlineStorage.getAll<any>('inventory'),
    ]);
    const now = getPakistanDateISO();
    let totalCostVal = 0;
    let totalRetailVal = 0;
    let expiredCount = 0;
    let totalUnits = 0;
    let totalPacks = 0;
    const itemPacksMap = new Map<number, number>();

    for (const b of batches) {
      const upp = Math.max(1, Number(b.units_per_pack) || 1);
      const qtyUnits = Math.max(
        0,
        Number(b.total_stock_units ?? b.quantity_in_stock ?? b.quantity ?? 0)
      );
      const packs =
        b.current_pack_qty !== undefined && Number(b.current_pack_qty) >= 0
          ? Number(b.current_pack_qty)
          : qtyUnits / upp;
      const pCost = Number(b.pack_cost ?? b.purchase_price ?? 0);
      const pRetail = Number(b.pack_retail ?? b.retail_price ?? b.sale_price ?? 0);
      totalUnits += qtyUnits;
      totalPacks += packs;
      totalCostVal += packs * pCost;
      totalRetailVal += packs * pRetail;
      if (b.expiry_date && b.expiry_date < now && qtyUnits > 0) expiredCount++;
      const iid = Number(b.item_id || 0);
      if (iid > 0) itemPacksMap.set(iid, (itemPacksMap.get(iid) || 0) + packs);
    }

    let outOfStock = 0;
    let lowStock = 0;
    for (const it of items) {
      const st = itemPacksMap.has(Number(it.id))
        ? itemPacksMap.get(Number(it.id))!
        : Number(it.opening_stock ?? it.current_stock ?? 0);
      const minSt = Number(it.minimum_stock ?? it.reorder_level ?? 10);
      if (st <= 0) outOfStock++;
      else if (st <= minSt) lowStock++;
    }

    return {
      success: true,
      overview: {
        total_items: items.length,
        active_batches: batches.filter(
          (b) => Number(b.total_stock_units ?? b.quantity_in_stock ?? b.quantity ?? 0) > 0
        ).length,
        total_packs: round2Local(totalPacks),
        total_loose_units: totalUnits,
        cost_valuation: round2Local(totalCostVal),
        retail_valuation: round2Local(totalRetailVal),
        potential_profit: round2Local(totalRetailVal - totalCostVal),
        low_stock_count: lowStock,
        out_of_stock_count: outOfStock,
        expired_batches_count: expiredCount,
        near_expiry_30_count: 0,
        near_expiry_60_count: 0,
        near_expiry_90_count: 0,
      } as any,
    };
  },

  async getStockDatasheet(params?: {
    search?: string;
    code?: string;
    barcode?: string;
    company?: string;
    category?: string;
    batch?: string;
    expiry_status?: string;
    sort_by?: string;
    sort_order?: 'asc' | 'desc';
    page?: number;
    limit?: number;
  }): Promise<{
    success: boolean;
    data: StockDatasheetItem[];
    pagination: {
      total: number;
      page: number;
      limit: number;
      totalPages: number;
    };
    summary: {
      total_items: number;
      total_packs: number;
      total_units: number;
      total_cost_valuation: number;
      total_retail_valuation: number;
    };
  }> {
    const query = new URLSearchParams();
    if (params?.search) query.append('search', params.search);
    if (params?.code) query.append('code', params.code);
    if (params?.barcode) query.append('barcode', params.barcode);
    if (params?.company) query.append('company', params.company);
    if (params?.category) query.append('category', params.category);
    if (params?.batch) query.append('batch', params.batch);
    if (params?.expiry_status) query.append('expiry_status', params.expiry_status);
    if (params?.sort_by) query.append('sort_by', params.sort_by);
    if (params?.sort_order) query.append('sort_order', params.sort_order);
    if (params?.page) query.append('page', String(params.page));
    if (params?.limit) query.append('limit', String(params.limit));

    try {
      const res = await authFetch(`/api/inventory/datasheet?${query.toString()}`);
      const data = await res.json();
      if (res.ok && data.success) {
        return data;
      }
    } catch {
      // Offline fallback: always compute from latest synchronized IndexedDB items & inventory
    }

    const [items, batches] = await Promise.all([
      offlineStorage.getAll<any>('items'),
      offlineStorage.getAll<any>('inventory'),
    ]);
    const itemById = new Map<number, any>();
    for (const it of items) {
      itemById.set(Number(it.id), it);
    }

    let rows: StockDatasheetItem[] = batches.map((b) => {
      const it = itemById.get(Number(b.item_id)) || {};
      const upp = Math.max(1, Number(b.units_per_pack || it.units_per_pack || 1));
      const qtyUnits = Number(
        b.total_stock_units ?? b.quantity_in_stock ?? b.quantity ?? 0
      );
      const packs = Math.floor(qtyUnits / upp);
      const loose = qtyUnits % upp;
      const pRate = Number(b.pack_cost ?? b.purchase_price ?? it.purchase_price ?? 0);
      const sRate = Number(
        b.pack_retail ?? b.retail_price ?? b.sale_price ?? it.retail_price ?? it.sale_price ?? 0
      );
      return {
        inventory_id: b.id,
        item_id: b.item_id,
        item_code: it.item_code || b.item_code || '',
        barcode: it.barcode || '',
        item_name: it.item_name || b.item_name || 'Item',
        generic_name: it.generic_name || '',
        company_name: it.company_name || b.company_name || '',
        category: it.category || '',
        pack_size: it.packing || it.pack_size || b.packing || `${upp}'s`,
        units_per_pack: upp,
        batch_number: b.batch_number || 'DEFAULT',
        expiry_date: b.expiry_date || '2027-12-31',
        quantity_packs: packs,
        quantity_loose: loose,
        total_units: qtyUnits,
        purchase_price: pRate,
        sale_price: sRate,
        mrp: Number(b.mrp || it.mrp || sRate),
        cost_valuation: round2Local((qtyUnits / upp) * pRate),
        retail_valuation: round2Local((qtyUnits / upp) * sRate),
        rack_location: b.rack_no || it.rack_location || '',
        expiry_status: 'SAFE',
        days_to_expiry: 365,
      } as any;
    });

    if (params?.search) {
      const qLower = params.search.toLowerCase();
      rows = rows.filter(
        (r: any) =>
          String(r.item_name || '').toLowerCase().includes(qLower) ||
          String(r.item_code || '').toLowerCase().includes(qLower) ||
          String(r.company_name || '').toLowerCase().includes(qLower) ||
          String(r.batch_number || '').toLowerCase().includes(qLower)
      );
    }
    if (params?.company && params.company !== 'ALL') {
      rows = rows.filter((r: any) => String(r.company_name || '') === params.company);
    }
    if (params?.category && params.category !== 'ALL') {
      rows = rows.filter((r: any) => String(r.category || '') === params.category);
    }

    return {
      success: true,
      data: rows,
      pagination: {
        total: rows.length,
        page: 1,
        limit: rows.length || 50,
        totalPages: 1,
      },
      summary: {
        total_items: items.length,
        total_packs: round2Local(rows.reduce((s, r: any) => s + (Number(r.quantity_packs) || 0), 0)),
        total_units: round2Local(rows.reduce((s, r: any) => s + (Number(r.total_units) || 0), 0)),
        total_cost_valuation: round2Local(
          rows.reduce((s, r: any) => s + (Number(r.cost_valuation) || 0), 0)
        ),
        total_retail_valuation: round2Local(
          rows.reduce((s, r: any) => s + (Number(r.retail_valuation) || 0), 0)
        ),
      },
    };
  },

  async getCurrentStock(params?: {
    search?: string;
    company?: string;
    category?: string;
    status?: string;
  }): Promise<{ success: boolean; data: CurrentStockSummary[]; count: number }> {
    const query = new URLSearchParams();
    if (params?.search) query.append('search', params.search);
    if (params?.company) query.append('company', params.company);
    if (params?.category) query.append('category', params.category);
    if (params?.status) query.append('status', params.status);

    try {
      const res = await authFetch(`/api/inventory/current-stock?${query.toString()}`);
      const data = await res.json();
      if (res.ok && data.success) {
        return data;
      }
    } catch {
      // Offline fallback: compute directly from synchronized IndexedDB items & inventory
    }

    const [items, batches] = await Promise.all([
      offlineStorage.getAll<any>('items'),
      offlineStorage.getAll<any>('inventory'),
    ]);
    const batchesByItem = new Map<number, any[]>();
    for (const b of batches) {
      const iid = Number(b.item_id || 0);
      if (iid <= 0) continue;
      if (!batchesByItem.has(iid)) batchesByItem.set(iid, []);
      batchesByItem.get(iid)!.push(b);
    }

    let data: CurrentStockSummary[] = items.map((it) => {
      const packingStr = String(it.packing || it.pack_size || '1x1').trim();
      const multMatch = packingStr.match(/^(\d+)\s*[xX*]\s*(\d+)$/);
      const numMatch = packingStr.match(/(\d+)/);
      const parsedUpp = multMatch
        ? Math.max(1, parseInt(multMatch[1], 10) * parseInt(multMatch[2], 10))
        : numMatch
        ? Math.max(1, parseInt(numMatch[1], 10))
        : 1;
      const upp = Math.max(1, Number(it.units_per_pack) || parsedUpp);
      const itemBatches = batchesByItem.get(Number(it.id)) || [];
      const totalUnits =
        itemBatches.length > 0
          ? itemBatches.reduce(
              (sum, b) =>
                sum + Number(b.total_stock_units ?? b.quantity_in_stock ?? b.quantity ?? 0),
              0
            )
          : Number(it.opening_stock ?? it.current_stock ?? 0) * upp;
      const packs = round2Local(totalUnits / upp);
      const pRate = Number(it.purchase_price || 0);
      const sRate = Number(it.retail_price ?? it.sale_price ?? 0);
      const minSt = Number(it.minimum_stock ?? it.reorder_level ?? 10);
      return {
        item_id: it.id,
        item_code: it.item_code || '',
        item_name: it.item_name || '',
        generic_name: it.generic_name || '',
        company_name: it.company_name || '',
        category: it.category || '',
        pack_size: it.packing || it.pack_size || `${upp}'s`,
        units_per_pack: upp,
        total_packs: packs,
        total_loose_units: totalUnits,
        active_batches_count: itemBatches.filter(
          (b) => Number(b.total_stock_units ?? b.quantity_in_stock ?? b.quantity ?? 0) > 0
        ).length,
        avg_purchase_price: pRate,
        sale_price: sRate,
        cost_valuation: round2Local(packs * pRate),
        retail_valuation: round2Local(packs * sRate),
        reorder_level: minSt,
        stock_status: packs <= 0 ? 'OUT_OF_STOCK' : packs <= minSt ? 'LOW_STOCK' : 'IN_STOCK',
      } as any;
    });

    if (params?.search) {
      const qLower = params.search.toLowerCase();
      data = data.filter(
        (d: any) =>
          String(d.item_name || '').toLowerCase().includes(qLower) ||
          String(d.item_code || '').toLowerCase().includes(qLower) ||
          String(d.company_name || '').toLowerCase().includes(qLower)
      );
    }
    if (params?.company && params.company !== 'ALL') {
      data = data.filter((d: any) => String(d.company_name || '') === params.company);
    }
    if (params?.category && params.category !== 'ALL') {
      data = data.filter((d: any) => String(d.category || '') === params.category);
    }
    if (params?.status && params.status !== 'ALL') {
      data = data.filter((d: any) => String(d.stock_status || '') === params.status);
    }

    return { success: true, data, count: data.length };
  },

  async getExpiryAlerts(params?: {
    filter?: 'ALL' | 'EXPIRED' | '30_DAYS' | '60_DAYS' | '90_DAYS';
    days?: number;
  }): Promise<{
    success: boolean;
    data: ExpiryAlertItem[];
    summary: {
      expired: number;
      days_30: number;
      days_60: number;
      days_90: number;
      total_cost_at_risk: number;
    };
  }> {
    const query = new URLSearchParams();
    if (params?.filter) query.append('filter', params.filter);
    if (params?.days) query.append('days', String(params.days));

    try {
      const res = await authFetch(`/api/inventory/expiry-alerts?${query.toString()}`);
      const data = await res.json();
      if (res.ok && data.success) {
        return data;
      }
    } catch {
      // Offline fallback from IndexedDB inventory
    }
    return {
      success: true,
      data: [],
      summary: { expired: 0, days_30: 0, days_60: 0, days_90: 0, total_cost_at_risk: 0 },
    };
  },

  async getLowStock(params?: {
    search?: string;
    company?: string;
  }): Promise<{
    success: boolean;
    data: LowStockItem[];
    summary: {
      out_of_stock_count: number;
      low_stock_count: number;
      total_reorder_cost_estimate: number;
    };
  }> {
    const query = new URLSearchParams();
    if (params?.search) query.append('search', params.search);
    if (params?.company) query.append('company', params.company);

    try {
      const res = await authFetch(`/api/inventory/low-stock?${query.toString()}`);
      const data = await res.json();
      if (res.ok && data.success) {
        return data;
      }
    } catch {
      // Offline fallback from synchronized IndexedDB items & inventory
    }
    const currentRes = await this.getCurrentStock({
      search: params?.search,
      company: params?.company,
    });
    const lowItems = currentRes.data.filter(
      (i: any) => i.stock_status === 'OUT_OF_STOCK' || i.stock_status === 'LOW_STOCK'
    );
    return {
      success: true,
      data: lowItems as any,
      summary: {
        out_of_stock_count: lowItems.filter((i: any) => i.stock_status === 'OUT_OF_STOCK').length,
        low_stock_count: lowItems.filter((i: any) => i.stock_status === 'LOW_STOCK').length,
        total_reorder_cost_estimate: 0,
      },
    };
  },

  async getStockAdjustments(params?: { limit?: number; offset?: number }): Promise<{
    success: boolean;
    adjustments: StockAdjustment[];
  }> {
    const query = new URLSearchParams();
    if (params?.limit) query.append('limit', String(params.limit));
    if (params?.offset) query.append('offset', String(params.offset));

    try {
      const res = await authFetch(`/api/inventory/adjustments?${query.toString()}`);
      const data = await res.json();
      if (res.ok && data.success) {
        return data;
      }
    } catch {
      // Offline fallback from IndexedDB stock_adjustments
    }
    const localAdj = await offlineStorage.getAll<any>('stock_adjustments');
    return { success: true, adjustments: localAdj as StockAdjustment[] };
  },

  async getStockAdjustmentById(id: number): Promise<{ success: boolean; adjustment: StockAdjustment }> {
    const res = await authFetch(`/api/inventory/adjustments/${id}`);
    const data = await res.json();
    if (!res.ok || !data.success) {
      throw new Error(data.error || 'Failed to fetch stock adjustment');
    }
    return data;
  },

  async createStockAdjustment(payload: {
    adjustment_date: string;
    reason_category: 'INCREASE' | 'DECREASE' | 'DAMAGE' | 'EXPIRED' | 'PHYSICAL_DIFFERENCE' | 'CORRECTION';
    description: string;
    reference_no?: string;
    idempotency_key?: string;
    items: Array<{
      inventory_id: number;
      direction: 'INCREASE' | 'DECREASE';
      quantity_packs: number;
      quantity_loose?: number;
      unit_cost?: number;
      reason_note?: string;
    }>;
  }): Promise<{
    success: boolean;
    adjustment_no: string;
    adjustment_id: number;
    journal_voucher_id: number | null;
    message: string;
  }> {
    try {
      const res = await authFetch('/api/inventory/adjustments', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      if (res.ok && data.success) {
        return data;
      }
      if (res.status >= 400 && res.status < 500 && data.error) {
        throw new Error(data.error);
      }
    } catch (err: any) {
      if (!isOfflineNetworkError(err)) {
        throw err;
      }
    }
    const batches = await offlineStorage.getAll<any>('inventory');
    for (const line of payload.items || []) {
      const batch = batches.find((b) => Number(b.id) === Number(line.inventory_id));
      const upp = Math.max(1, Number(batch?.units_per_pack || 1));
      const deltaUnits =
        (Number(line.quantity_packs || 0) * upp + Number(line.quantity_loose || 0)) *
        (line.direction === 'DECREASE' ? -1 : 1);
      const currentUnits = Number(batch?.total_stock_units ?? batch?.quantity_in_stock ?? 0);
      const newTotalUnits = Math.max(0, currentUnits + deltaUnits);
      await offlineSyncManager.queueOfflineStockAdjustment({
        item_id: batch?.item_id || 0,
        batch_id: line.inventory_id,
        new_total_units: newTotalUnits,
        new_pack_quantity: Math.floor(newTotalUnits / upp),
        new_loose_units: newTotalUnits % upp,
        reason: payload.description || payload.reason_category,
      });
    }
    const adjNo = `ADJ-OFF-${Date.now().toString().slice(-5)}`;
    return {
      success: true,
      adjustment_no: adjNo,
      adjustment_id: Date.now(),
      journal_voucher_id: null,
      message: `Stock adjustment ${adjNo} saved locally (Offline Mode). Synchronization runs only on Super Admin Manual Sync.`,
    };
  },

  async getStockTransfers(params?: { limit?: number; offset?: number }): Promise<{
    success: boolean;
    transfers: StockTransfer[];
  }> {
    const query = new URLSearchParams();
    if (params?.limit) query.append('limit', String(params.limit));
    if (params?.offset) query.append('offset', String(params.offset));

    try {
      const res = await authFetch(`/api/inventory/transfers?${query.toString()}`);
      const data = await res.json();
      if (res.ok && data.success) {
        await offlineStorage.cacheApiData('stock_transfers', data);
        return data;
      }
    } catch {
      // Offline fallback
    }
    const cached = await offlineStorage.getCachedApiData<any>('stock_transfers');
    if (cached) return { ...cached, offline: true };
    return { success: true, transfers: [] };
  },

  async createStockTransfer(payload: {
    transfer_date: string;
    from_location: string;
    to_location: string;
    reference_no?: string;
    remarks?: string;
    idempotency_key?: string;
    items: Array<{
      inventory_id: number;
      quantity_packs: number;
      quantity_loose?: number;
      from_rack?: string;
      to_rack?: string;
    }>;
  }): Promise<{
    success: boolean;
    transfer_no: string;
    transfer_id: number;
    message: string;
  }> {
    const res = await authFetch('/api/inventory/transfers', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = await res.json();
    if (!res.ok || !data.success) {
      throw new Error(data.error || 'Failed to create stock transfer');
    }
    return data;
  },

  async getStockLedger(params: {
    item_id?: number;
    batch_number?: string;
    from_date?: string;
    to_date?: string;
  }): Promise<{
    success: boolean;
    ledger: StockLedgerEntry[];
    summary: {
      total_in_packs: number;
      total_out_packs: number;
      net_change_packs: number;
      closing_pack_balance: number;
    };
  }> {
    const query = new URLSearchParams();
    if (params.item_id) query.append('item_id', String(params.item_id));
    if (params.batch_number) query.append('batch_number', params.batch_number);
    if (params.from_date) query.append('from_date', params.from_date);
    if (params.to_date) query.append('to_date', params.to_date);

    try {
      const res = await authFetch(`/api/inventory/stock-ledger?${query.toString()}`);
      const data = await res.json();
      if (res.ok && data.success) {
        await offlineStorage.cacheApiData(`stock_ledger_${query.toString()}`, data);
        return data;
      }
    } catch {
      // Offline fallback
    }
    const cached = await offlineStorage.getCachedApiData<any>(`stock_ledger_${query.toString()}`);
    if (cached) return { ...cached, offline: true };

    const sales = await offlineStorage.getAll<any>('sales');
    const purchases = await offlineStorage.getAll<any>('purchases');
    const ledger: StockLedgerEntry[] = [];
    let totalIn = 0;
    let totalOut = 0;

    for (const p of purchases) {
      if (isNonPostedInvoiceStatus(p.status)) continue;
      for (const line of p.items || []) {
        if (params.item_id && Number(line.item_id) !== Number(params.item_id)) continue;
        const packs = Number(line.quantity || line.pack_qty || 0) + Number(line.bonus_quantity || line.bonus_qty || 0);
        totalIn += packs;
        ledger.push({
          id: Number(p.id) || Date.now(),
          movement_date: p.invoice_date || p.created_at || getPakistanDateISO(),
          movement_type: 'PURCHASE',
          reference_no: p.invoice_number || 'PUR',
          item_id: Number(line.item_id),
          item_name: line.item_name || 'Item',
          batch_number: line.batch_number || 'DEFAULT',
          qty_in_packs: packs,
          qty_out_packs: 0,
          balance_packs: totalIn - totalOut,
          unit_rate: Number(line.purchase_price || 0),
          party_name: p.supplier_name || 'Supplier',
          remarks: 'Purchase Invoice',
        } as any);
      }
    }

    for (const s of sales) {
      if (isNonPostedInvoiceStatus(s.status)) continue;
      for (const line of s.items || []) {
        if (params.item_id && Number(line.item_id) !== Number(params.item_id)) continue;
        const packs = Number(line.pack_qty || line.quantity || 0) + Number(line.bonus_qty || 0);
        totalOut += packs;
        ledger.push({
          id: Number(s.id) || Date.now(),
          movement_date: s.sale_date || s.created_at || getPakistanDateISO(),
          movement_type: 'SALE',
          reference_no: s.invoice_number || 'INV',
          item_id: Number(line.item_id),
          item_name: line.item_name || 'Item',
          batch_number: line.batch_number || 'DEFAULT',
          qty_in_packs: 0,
          qty_out_packs: packs,
          balance_packs: totalIn - totalOut,
          unit_rate: Number(line.sale_price || 0),
          party_name: s.customer_name || 'Customer',
          remarks: 'Sales Invoice',
        } as any);
      }
    }

    return {
      success: true,
      ledger,
      summary: {
        total_in_packs: totalIn,
        total_out_packs: totalOut,
        net_change_packs: totalIn - totalOut,
        closing_pack_balance: totalIn - totalOut,
      },
    };
  },

  async getPhysicalVerifications(): Promise<{
    success: boolean;
    verifications: PhysicalVerification[];
  }> {
    try {
      const res = await authFetch('/api/inventory/physical-verifications');
      const data = await res.json();
      if (res.ok && data.success) return data;
    } catch {
      // Offline fallback
    }
    return { success: true, verifications: [] };
  },

  async getPhysicalVerificationById(id: number): Promise<{
    success: boolean;
    verification: PhysicalVerification;
  }> {
    const res = await authFetch(`/api/inventory/physical-verifications/${id}`);
    const data = await res.json();
    if (!res.ok || !data.success) {
      throw new Error(data.error || 'Failed to fetch physical verification audit');
    }
    return data;
  },

  async createPhysicalVerification(payload: {
    verification_date: string;
    remarks?: string;
    idempotency_key?: string;
    items: Array<{
      inventory_id: number;
      physical_pack_qty: number;
      physical_loose_qty?: number;
      reason_note?: string;
    }>;
  }): Promise<{
    success: boolean;
    verification_no: string;
    verification_id: number;
    message: string;
  }> {
    const res = await authFetch('/api/inventory/physical-verifications', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = await res.json();
    if (!res.ok || !data.success) {
      throw new Error(data.error || 'Failed to create physical verification');
    }
    return data;
  },

  async reconcilePhysicalVerification(
    id: number,
    payload?: { reason_category?: string; remarks?: string }
  ): Promise<{
    success: boolean;
    adjustment_no: string;
    adjustment_id: number;
    message: string;
  }> {
    const res = await authFetch(`/api/inventory/physical-verifications/${id}/reconcile`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload || {}),
    });
    const data = await res.json();
    if (!res.ok || !data.success) {
      throw new Error(data.error || 'Failed to reconcile physical verification');
    }
    return data;
  },

  async getInventorySettings(): Promise<{ success: boolean; near_expiry_days: number }> {
    try {
      if (isOfflineOperatingMode()) throw new Error('AMS_OFFLINE_MODE');
      const res = await authFetch('/api/inventory/settings');
      const data = await res.json();
      if (res.ok && data.success) return data;
    } catch {
      // Offline fallback
    }
    return { success: true, near_expiry_days: 90 };
  },

  async updateInventorySettings(near_expiry_days: number): Promise<{ success: boolean; near_expiry_days: number }> {
    const res = await authFetch('/api/inventory/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ near_expiry_days }),
    });
    const data = await res.json();
    if (!res.ok || !data.success) {
      throw new Error(data.error || 'Failed to update inventory settings');
    }
    return data;
  },

  async getInventoryCompaniesItemsMeta(): Promise<import('../types/inventory').CompanyItemMetaResponse> {
    try {
      if (isOfflineOperatingMode()) throw new Error('AMS_OFFLINE_MODE');
      const res = await authFetch('/api/inventory/companies-items-meta');
      const data = await res.json();
      if (res.ok && data.success) {
        return data;
      }
    } catch {
      // Offline fallback from latest synchronized IndexedDB items
    }
    const items = await offlineStorage.getAll<any>('items');
    const companiesMap = new Map<string, number>();
    const categoriesSet = new Set<string>();
    for (const it of items) {
      if (it.company_name) {
        const c = String(it.company_name);
        companiesMap.set(c, (companiesMap.get(c) || 0) + 1);
      }
      if (it.category) categoriesSet.add(String(it.category));
    }
    return {
      success: true,
      companies: Array.from(companiesMap.entries()).map(([company_name, item_count]) => ({
        company_name,
        item_count,
      })),
      categories: Array.from(categoriesSet),
      items: items.map((it) => ({
        id: it.id,
        item_code: it.item_code || '',
        item_name: it.item_name || '',
        generic_name: it.generic_name || '',
        company_name: it.company_name || '',
        category: it.category || '',
        pack_size: it.packing || '1x1',
        units_per_pack: Number(it.units_per_pack || 1),
      })),
    } as any;
  },

  async getItemStockReport(params?: {
    fromDate?: string;
    toDate?: string;
    companies?: string[];
    itemIds?: number[];
    itemGroup?: string;
    search?: string;
  }): Promise<{
    success: boolean;
    count: number;
    data: import('../types/inventory').ItemStockReportRow[];
    totals: Record<string, number>;
  }> {
    const query = new URLSearchParams();
    if (params?.fromDate) query.append('fromDate', params.fromDate);
    if (params?.toDate) query.append('toDate', params.toDate);
    if (params?.companies && params.companies.length > 0) query.append('companies', params.companies.join(','));
    if (params?.itemIds && params.itemIds.length > 0) query.append('itemIds', params.itemIds.join(','));
    if (params?.itemGroup && params.itemGroup !== 'ALL') query.append('itemGroup', params.itemGroup);
    if (params?.search) query.append('search', params.search);

    try {
      const res = await authFetch(`/api/inventory/item-stock-report?${query.toString()}`);
      const data = await res.json();
      if (res.ok && data.success) {
        return data;
      }
    } catch {
      // Offline fallback from latest synchronized IndexedDB items & inventory
    }
    const [items, batches] = await Promise.all([
      offlineStorage.getAll<any>('items'),
      offlineStorage.getAll<any>('inventory'),
    ]);
    const packsByItem = new Map<number, number>();
    for (const b of batches) {
      const iid = Number(b.item_id || 0);
      if (iid <= 0) continue;
      const upp = Math.max(1, Number(b.units_per_pack || 1));
      const units = Number(b.total_stock_units ?? b.quantity_in_stock ?? b.quantity ?? 0);
      packsByItem.set(iid, (packsByItem.get(iid) || 0) + units / upp);
    }
    return {
      success: true,
      count: items.length,
      data: items.map((it) => {
        const closingQty = packsByItem.has(Number(it.id))
          ? round2Local(packsByItem.get(Number(it.id))!)
          : Number(it.opening_stock || 0);
        return {
          item_id: it.id,
          item_code: it.item_code || '',
          item_name: it.item_name || '',
          company_name: it.company_name || '',
          category: it.category || '',
          pack_size: it.packing || '1x1',
          opening_qty: Number(it.opening_stock || 0),
          purchased_qty: 0,
          sold_qty: 0,
          closing_qty: closingQty,
          purchase_price: Number(it.purchase_price || 0),
          sale_price: Number(it.retail_price || 0),
          stock_value: round2Local(closingQty * Number(it.purchase_price || 0)),
        };
      }) as any,
      totals: {},
    };
  },

  async getCompanyStockStatement(params?: {
    fromDate?: string;
    toDate?: string;
    companies?: string[];
    itemIds?: number[];
    itemGroup?: string;
  }): Promise<import('../types/inventory').StockStatementResponse> {
    const query = new URLSearchParams();
    if (params?.fromDate) query.append('fromDate', params.fromDate);
    if (params?.toDate) query.append('toDate', params.toDate);
    if (params?.companies && params.companies.length > 0) query.append('companies', params.companies.join(','));
    if (params?.itemIds && params.itemIds.length > 0) query.append('itemIds', params.itemIds.join(','));
    if (params?.itemGroup && params.itemGroup !== 'ALL') query.append('itemGroup', params.itemGroup);

    try {
      const res = await authFetch(`/api/inventory/stock-statement?${query.toString()}`);
      const data = await res.json();
      if (res.ok && data.success) {
        await offlineStorage.cacheApiData(`stock_statement_${query.toString()}`, data);
        return data;
      }
    } catch {
      // Offline fallback
    }
    const cached = await offlineStorage.getCachedApiData<any>(`stock_statement_${query.toString()}`);
    if (cached) return { ...cached, offline: true };
    return { success: true, companies: [], grandTotals: {} } as any;
  },

  async getDetailedItemStockReport(params?: {
    fromDate?: string;
    toDate?: string;
    companies?: string[];
    itemIds?: number[];
    itemGroup?: string;
    search?: string;
  }): Promise<{
    success: boolean;
    count: number;
    data: import('../types/inventory').DetailedItemStockRow[];
    totals: Record<string, number>;
  }> {
    const query = new URLSearchParams();
    if (params?.fromDate) query.append('fromDate', params.fromDate);
    if (params?.toDate) query.append('toDate', params.toDate);
    if (params?.companies && params.companies.length > 0) query.append('companies', params.companies.join(','));
    if (params?.itemIds && params.itemIds.length > 0) query.append('itemIds', params.itemIds.join(','));
    if (params?.itemGroup && params.itemGroup !== 'ALL') query.append('itemGroup', params.itemGroup);
    if (params?.search) query.append('search', params.search);

    try {
      const res = await authFetch(`/api/inventory/detailed-stock-report?${query.toString()}`);
      const data = await res.json();
      if (res.ok && data.success) {
        await offlineStorage.cacheApiData(`detailed_stock_report_${query.toString()}`, data);
        return data;
      }
    } catch {
      // Offline fallback
    }
    const cached = await offlineStorage.getCachedApiData<any>(`detailed_stock_report_${query.toString()}`);
    if (cached) return { ...cached, offline: true };
    return { success: true, count: 0, data: [], totals: {} };
  },

  // ==========================================
  // COMPLETE ACCOUNTING & LEDGER SYSTEM (TASK 7)
  // ==========================================

  async getHierarchicalCOA(params?: { q?: string; pillar?: string; status?: string }) {
    const query = new URLSearchParams();
    if (params?.q) query.append('q', params.q);
    if (params?.pillar) query.append('pillar', params.pillar);
    if (params?.status) query.append('status', params.status);

    try {
      const res = await authFetch(`/api/accounting/coa?${query.toString()}`);
      const data = await res.json();
      if (res.ok && data.success) {
        await offlineStorage.cacheApiData(`accounting_coa_${query.toString()}`, data);
        return data;
      }
    } catch {
      // Offline fallback
    }
    const cached = await offlineStorage.getCachedApiData<any>(`accounting_coa_${query.toString()}`);
    if (cached) return { ...cached, offline: true };
    const accounts = await offlineStorage.getAll<any>('accounts');
    return { success: true, offline: true, accounts, tree: [], summary: {} };
  },

  async createCOAAccount(payload: any) {
    try {
      const res = await authFetch('/api/accounting/coa', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      if (res.ok && data.success) return data;
    } catch {
      // Offline fallback
    }
    return this.createAccount(payload);
  },

  async getNextAccountingVoucherNumber(type: string = 'JV') {
    try {
      const res = await authFetch(`/api/accounting/vouchers/next-number?type=${encodeURIComponent(type)}`);
      const data = await res.json();
      if (res.ok && data.success) return data;
    } catch {
      // Offline fallback
    }
    return { success: true, nextVoucherNumber: `${type}-OFF-${Date.now().toString().slice(-4)}` };
  },

  async getAccountingVouchers(params?: {
    voucherType?: string;
    status?: string;
    startDate?: string;
    endDate?: string;
    q?: string;
    accountId?: string | number;
  }) {
    const query = new URLSearchParams();
    if (params?.voucherType) query.append('voucherType', params.voucherType);
    if (params?.status) query.append('status', params.status);
    if (params?.startDate) query.append('startDate', params.startDate);
    if (params?.endDate) query.append('endDate', params.endDate);
    if (params?.q) query.append('q', params.q);
    if (params?.accountId) query.append('accountId', String(params.accountId));

    try {
      const res = await authFetch(`/api/accounting/vouchers?${query.toString()}`);
      const data = await res.json();
      if (res.ok && data.success) {
        await offlineStorage.cacheApiData(`accounting_vouchers_${query.toString()}`, data);
        return data;
      }
    } catch {
      // Offline fallback
    }
    const cached = await offlineStorage.getCachedApiData<any>(`accounting_vouchers_${query.toString()}`);
    if (cached) return { ...cached, offline: true };
    const vouchers = await offlineStorage.getAll<any>('vouchers');
    return { success: true, offline: true, vouchers, data: vouchers };
  },

  async createAccountingVoucher(payload: any) {
    try {
      const res = await authFetch('/api/accounting/vouchers', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      if (res.ok && data.success) return data;
    } catch {
      // Offline fallback
    }
    const clientTxId = `JV-OFF-${Date.now()}`;
    const record = { id: Date.now(), client_tx_id: clientTxId, ...payload, status: 'posted' };
    await offlineStorage.put('vouchers', record);
    await offlineStorage.enqueueSync({
      client_tx_id: clientTxId,
      device_id: getClientDeviceId(),
      action: 'CREATE_VOUCHER',
      entity: 'vouchers',
      local_id: clientTxId,
      payload: record,
      created_at: new Date().toISOString(),
    });
    return { success: true, offline: true, voucher: record, message: 'Voucher saved offline.' };
  },

  async updateAccountingVoucher(id: number, payload: any) {
    const res = await authFetch(`/api/accounting/vouchers/${id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = await res.json();
    if (!res.ok || !data.success) {
      throw new Error(data.error || 'Failed to update voucher');
    }
    return data;
  },

  async postAccountingVoucher(id: number) {
    const res = await authFetch(`/api/accounting/vouchers/${id}/post`, {
      method: 'POST',
    });
    const data = await res.json();
    if (!res.ok || !data.success) {
      throw new Error(data.error || 'Failed to post voucher');
    }
    return data;
  },

  async reverseAccountingVoucher(id: number, reason: string = 'Authorized Accounting Reversal') {
    const res = await authFetch(`/api/accounting/vouchers/${id}/reverse`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reason }),
    });
    const data = await res.json();
    if (!res.ok || !data.success) {
      throw new Error(data.error || 'Failed to reverse voucher');
    }
    return data;
  },

  async getCustomerLedger(params?: {
    accountId?: number | string;
    startDate?: string;
    endDate?: string;
    q?: string;
  }) {
    const query = new URLSearchParams();
    if (params?.accountId) query.append('accountId', String(params.accountId));
    if (params?.startDate) query.append('startDate', params.startDate);
    if (params?.endDate) query.append('endDate', params.endDate);
    if (params?.q) query.append('q', params.q);

    try {
      const res = await authFetch(`/api/accounting/ledgers/customer?${query.toString()}`);
      const data = await res.json();
      if (res.ok && data.success) {
        return data;
      }
    } catch {
      // Offline fallback: compute directly from latest synchronized IndexedDB accounts, sales & cash_book
    }

    const localAccs = await offlineStorage.getAll<any>('accounts');
    const customerAccs = localAccs.filter(
      (a) =>
        ['Customer', 'Customers', 'Customer & Supplier'].includes(a.account_group) ||
        ['Customer', 'Customers'].includes(a.account_type)
    );
    const selectedAcc = params?.accountId
      ? localAccs.find((a) => String(a.id) === String(params.accountId))
      : null;
    const openingBal = selectedAcc
      ? (selectedAcc.opening_balance_type === 'Credit' ? -1 : 1) *
        Number(selectedAcc.opening_balance || 0)
      : 0;

    const localSales = await offlineStorage.getAll<any>('sales');
    const localVouchers = await offlineStorage.getAll<any>('cash_book');
    const entries: any[] = [];
    let totalDebit = 0;
    let totalCredit = 0;

    for (const s of localSales) {
      if (isNonPostedInvoiceStatus(s.status)) continue;
      if (params?.accountId && String(s.customer_account_id) !== String(params.accountId)) continue;
      const amt = Number(s.net_total ?? s.total_amount ?? 0);
      const rcv = Number(s.paid_amount ?? s.received_amount ?? 0);
      totalDebit += amt;
      totalCredit += rcv;
      entries.push({
        id: s.id || s.client_tx_id,
        entry_date: s.invoice_date || s.sale_date || (s.created_at || '').split('T')[0],
        voucher_number: s.invoice_number,
        voucher_type: 'Sales Invoice',
        narration: `Sales Invoice ${s.invoice_number}`,
        debit: amt,
        credit: rcv,
        running_balance: openingBal + totalDebit - totalCredit,
      });
    }

    for (const v of localVouchers) {
      if (v.status === 'cancelled' || v.status === 'Cancelled') continue;
      if (params?.accountId && String(v.head_account_id) !== String(params.accountId)) continue;
      const dr = Number(v.payment_amount || 0);
      const cr = Number(v.receipt_amount || 0);
      totalDebit += dr;
      totalCredit += cr;
      entries.push({
        id: v.id || v.client_tx_id,
        entry_date: v.voucher_date,
        voucher_number: v.voucher_number,
        voucher_type: v.transaction_type,
        narration: v.narration || v.category || v.transaction_category,
        debit: dr,
        credit: cr,
        running_balance: openingBal + totalDebit - totalCredit,
      });
    }

    return {
      success: true,
      offline: true,
      accounts: customerAccs,
      entries,
      summary: {
        openingBalance: openingBal,
        totalDebit: round2Local(totalDebit),
        totalCredit: round2Local(totalCredit),
        closingBalance: round2Local(openingBal + totalDebit - totalCredit),
      },
    };
  },

  async getSupplierLedger(params?: {
    accountId?: number | string;
    startDate?: string;
    endDate?: string;
    q?: string;
  }) {
    const query = new URLSearchParams();
    if (params?.accountId) query.append('accountId', String(params.accountId));
    if (params?.startDate) query.append('startDate', params.startDate);
    if (params?.endDate) query.append('endDate', params.endDate);
    if (params?.q) query.append('q', params.q);

    try {
      const res = await authFetch(`/api/accounting/ledgers/supplier?${query.toString()}`);
      const data = await res.json();
      if (res.ok && data.success) {
        return data;
      }
    } catch {
      // Offline fallback: compute directly from latest synchronized IndexedDB accounts, purchases & cash_book
    }

    const localAccs = await offlineStorage.getAll<any>('accounts');
    const supplierAccs = localAccs.filter(
      (a) =>
        ['Supplier', 'Suppliers', 'Customer & Supplier'].includes(a.account_group) ||
        ['Supplier', 'Suppliers'].includes(a.account_type)
    );
    const selectedAcc = params?.accountId
      ? localAccs.find((a) => String(a.id) === String(params.accountId))
      : null;
    const openingBal = selectedAcc
      ? (selectedAcc.opening_balance_type === 'Debit' ? -1 : 1) *
        Number(selectedAcc.opening_balance || 0)
      : 0;

    const localPurchases = await offlineStorage.getAll<any>('purchases');
    const localVouchers = await offlineStorage.getAll<any>('cash_book');
    const entries: any[] = [];
    let totalDebit = 0;
    let totalCredit = 0;

    for (const p of localPurchases) {
      if (isNonPostedInvoiceStatus(p.status)) continue;
      if (params?.accountId && String(p.supplier_account_id) !== String(params.accountId)) continue;
      const amt = Number(p.total_payable ?? p.net_total ?? p.net_amount ?? p.total_amount ?? 0);
      const paid = Number(p.paid_amount ?? 0);
      totalCredit += amt;
      totalDebit += paid;
      entries.push({
        id: p.id || p.client_tx_id,
        entry_date: p.bill_date || p.invoice_date || (p.created_at || '').split('T')[0],
        voucher_number: p.bill_number || p.invoice_number,
        voucher_type: 'Purchase Invoice',
        narration: `Purchase Invoice ${p.bill_number || p.invoice_number}`,
        debit: paid,
        credit: amt,
        running_balance: openingBal + totalCredit - totalDebit,
      });
    }

    for (const v of localVouchers) {
      if (v.status === 'cancelled' || v.status === 'Cancelled') continue;
      if (params?.accountId && String(v.head_account_id) !== String(params.accountId)) continue;
      const dr = Number(v.payment_amount || 0);
      const cr = Number(v.receipt_amount || 0);
      totalDebit += dr;
      totalCredit += cr;
      entries.push({
        id: v.id || v.client_tx_id,
        entry_date: v.voucher_date,
        voucher_number: v.voucher_number,
        voucher_type: v.transaction_type,
        narration: v.narration || v.category || v.transaction_category,
        debit: dr,
        credit: cr,
        running_balance: openingBal + totalCredit - totalDebit,
      });
    }

    return {
      success: true,
      offline: true,
      accounts: supplierAccs,
      entries,
      summary: {
        openingBalance: openingBal,
        totalDebit: round2Local(totalDebit),
        totalCredit: round2Local(totalCredit),
        closingBalance: round2Local(openingBal + totalCredit - totalDebit),
      },
    };
  },

  async getGeneralLedger(params?: {
    accountId?: number | string;
    startDate?: string;
    endDate?: string;
    q?: string;
  }) {
    const query = new URLSearchParams();
    if (params?.accountId) query.append('accountId', String(params.accountId));
    if (params?.startDate) query.append('startDate', params.startDate);
    if (params?.endDate) query.append('endDate', params.endDate);
    if (params?.q) query.append('q', params.q);

    try {
      if (isOfflineOperatingMode()) throw new Error('AMS_OFFLINE_MODE');
      const res = await authFetch(`/api/accounting/ledgers/general?${query.toString()}`);
      const data = await res.json();
      if (res.ok && data.success) {
        return data;
      }
    } catch {
      // Offline fallback from latest synchronized IndexedDB accounts
    }
    const localAccs = await offlineStorage.getAll<any>('accounts');
    return {
      success: true,
      offline: true,
      accounts: localAccs,
      entries: [],
      summary: { openingBalance: 0, totalDebit: 0, totalCredit: 0, closingBalance: 0 },
    };
  },

  async getCashBook(params?: {
    accountId?: number | string;
    startDate?: string;
    endDate?: string;
    q?: string;
  }) {
    const query = new URLSearchParams();
    if (params?.accountId) query.append('accountId', String(params.accountId));
    if (params?.startDate) query.append('startDate', params.startDate);
    if (params?.endDate) query.append('endDate', params.endDate);
    if (params?.q) query.append('q', params.q);

    try {
      if (isOfflineOperatingMode()) throw new Error('AMS_OFFLINE_MODE');
      const res = await authFetch(`/api/accounting/ledgers/cash-book?${query.toString()}`);
      const data = await res.json();
      if (res.ok && data.success) return data;
    } catch {
      // Offline fallback
    }
    const localAccs = await offlineStorage.getAll<any>('accounts');
    const localVouchers = await offlineStorage.getAll<any>('cash_book');
    return {
      success: true,
      offline: true,
      accounts: localAccs.filter((a) => a.account_group === 'Cash in Hand' || a.account_type === 'Cash'),
      entries: localVouchers,
      summary: {
        openingBalance: 0,
        totalReceipts: localVouchers.reduce((s, v) => s + (Number(v.receipt_amount) || 0), 0),
        totalPayments: localVouchers.reduce((s, v) => s + (Number(v.payment_amount) || 0), 0),
        closingBalance: 0,
      },
    };
  },

  async getBankBook(params?: {
    accountId?: number | string;
    startDate?: string;
    endDate?: string;
    q?: string;
  }) {
    const query = new URLSearchParams();
    if (params?.accountId) query.append('accountId', String(params.accountId));
    if (params?.startDate) query.append('startDate', params.startDate);
    if (params?.endDate) query.append('endDate', params.endDate);
    if (params?.q) query.append('q', params.q);

    try {
      if (isOfflineOperatingMode()) throw new Error('AMS_OFFLINE_MODE');
      const res = await authFetch(`/api/accounting/ledgers/bank-book?${query.toString()}`);
      const data = await res.json();
      if (res.ok && data.success) return data;
    } catch {
      // Offline fallback
    }
    const localAccs = await offlineStorage.getAll<any>('accounts');
    return {
      success: true,
      offline: true,
      accounts: localAccs.filter((a) => a.account_group === 'Bank Accounts' || a.account_type === 'Bank'),
      entries: [],
      summary: { openingBalance: 0, totalDeposits: 0, totalWithdrawals: 0, closingBalance: 0 },
    };
  },

  async findDuplicateLedgerEntries(params?: {
    q?: string;
    accountId?: number | string;
    startDate?: string;
    endDate?: string;
  }) {
    const query = new URLSearchParams();
    if (params?.q) query.append('q', params.q);
    if (params?.accountId) query.append('accountId', String(params.accountId));
    if (params?.startDate) query.append('startDate', params.startDate);
    if (params?.endDate) query.append('endDate', params.endDate);

    const res = await authFetch(`/api/accounting/ledgers/duplicates?${query.toString()}`);
    const data = await res.json();
    if (!res.ok || !data.success) {
      throw new Error(data.error || 'Failed to scan ledgers for duplicate entries.');
    }
    return data;
  },

  async scanCloudBatchesForDuplicateLedgerEntries(payload: {
    batches: any[];
    q?: string;
    accountId?: number | string;
    startDate?: string;
    endDate?: string;
  }) {
    const res = await authFetch('/api/accounting/ledgers/duplicates/scan-cloud', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = await res.json();
    if (!res.ok || !data.success) {
      throw new Error(data.error || 'Failed to scan Firebase Cloud batches for duplicate entries.');
    }
    return data;
  },

  async resolveDuplicateLedgerEntries(payload: {
    duplicateJournalEntryIds?: number[];
    runAutoReconcile?: boolean;
  }) {
    const res = await authFetch('/api/accounting/ledgers/duplicates/resolve', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = await res.json();
    if (!res.ok || !data.success) {
      throw new Error(data.error || 'Failed to resolve duplicate ledger entries.');
    }
    return data;
  },

  async getAdvanceTaxAccounting(params?: {
    startDate?: string;
    endDate?: string;
    filerStatus?: string;
    q?: string;
  }) {
    const query = new URLSearchParams();
    if (params?.startDate) query.append('startDate', params.startDate);
    if (params?.endDate) query.append('endDate', params.endDate);
    if (params?.filerStatus) query.append('filerStatus', params.filerStatus);
    if (params?.q) query.append('q', params.q);

    const res = await authFetch(`/api/accounting/advance-tax?${query.toString()}`);
    const data = await res.json();
    if (!res.ok || !data.success) {
      throw new Error(data.error || 'Failed to load advance tax accounting');
    }
    return data;
  },

  async getFinancialReport(
    reportType: string,
    params?: {
      startDate?: string;
      endDate?: string;
      accountId?: string | number;
    }
  ) {
    const query = new URLSearchParams();
    if (params?.startDate) query.append('startDate', params.startDate);
    if (params?.endDate) query.append('endDate', params.endDate);
    if (params?.accountId) query.append('accountId', String(params.accountId));

    try {
      const res = await authFetch(`/api/accounting/reports/${reportType}?${query.toString()}`);
      const data = await res.json();
      if (res.ok && data.success) return data;
    } catch {
      // Offline fallback
    }
    return {
      success: true,
      offline: true,
      rows: [],
      summary: {},
    };
  },

  /**
   * Item Sale History & Item Purchase History fetched by unique ItemCode (with itemId fallback)
   */
  async getItemCustomerHistory(
    itemCodeOrId: string | number,
    customerId?: number | null,
    itemCodeOverride?: string,
    options?: { salesOnly?: boolean; variantId?: number | null }
  ) {
    const cleanCode = String(itemCodeOverride || itemCodeOrId || '').trim();
    const numericId = typeof itemCodeOrId === 'number' && itemCodeOrId > 0 ? itemCodeOrId : 0;
    const salesOnly = Boolean(options?.salesOnly);
    const variantId = options?.variantId ? Number(options.variantId) : 0;

    const query = new URLSearchParams();
    if (cleanCode) {
      query.append('itemCode', cleanCode);
    }
    if (numericId > 0) {
      query.append('itemId', String(numericId));
    }
    if (variantId > 0) {
      query.append('variantId', String(variantId));
    }
    if (customerId && customerId > 0) {
      query.append('customerId', String(customerId));
    }
    if (salesOnly) {
      query.append('salesOnly', 'true');
    }

    const pathKey = encodeURIComponent(cleanCode || String(numericId));
    try {
      const { res, data } = await authFetchRetryHtml(`/api/sales/item-history/${pathKey}?${query.toString()}`);
      if (res.ok && data.success) return data;
    } catch {
      // Offline fallback
    }

    const [allSales, allPurchases, allItems, allAccounts] = await Promise.all([
      offlineStorage.getAll<any>('sales').catch(() => []),
      offlineStorage.getAll<any>('purchases').catch(() => []),
      offlineStorage.getAll<any>('items').catch(() => []),
      offlineStorage.getAll<any>('accounts').catch(() => []),
    ]);

    const cleanCodeLower = cleanCode.toLowerCase();
    const item =
      (numericId > 0 ? allItems.find((it) => Number(it.id) === numericId) : undefined) ||
      (cleanCodeLower
        ? allItems.find((it) => String(it.item_code || '').trim().toLowerCase() === cleanCodeLower)
        : undefined) ||
      {};

    const resolvedItemId = Number(item.id || numericId || 0);
    const canonicalItemCode = String(item.item_code || cleanCode || '').trim();
    const canonicalCodeLower = canonicalItemCode.toLowerCase();
    const accMap = new Map<number, any>(allAccounts.map((a) => [Number(a.id), a]));

    const matchesItemLine = (ln: any): boolean => {
      if (variantId > 0 && Number(ln?.variant_id || 0) !== variantId) {
        return false;
      }
      if (resolvedItemId > 0 && Number(ln?.item_id || 0) > 0) {
        return Number(ln.item_id) === resolvedItemId;
      }
      const lnCode = String(ln?.item_code || '').trim().toLowerCase();
      if (lnCode && (lnCode === canonicalCodeLower || (cleanCodeLower && lnCode === cleanCodeLower))) {
        return true;
      }
      return false;
    };

    const allMatchedSales: any[] = [];
    for (const s of allSales) {
      if (String(s.status || 'completed').trim().toLowerCase() !== 'completed') continue;
      const lines = Array.isArray(s.items) ? s.items : Array.isArray(s.lines) ? s.lines : [];
      const custAcc = accMap.get(Number(s.customer_account_id));
      lines.forEach((ln: any, idx: number) => {
        if (!matchesItemLine(ln)) return;
        allMatchedSales.push({
          sale_item_id: Number(ln.id || idx + 1),
          sale_id: Number(s.server_id || s.id || 0),
          item_id: resolvedItemId || Number(ln.item_id || 0),
          item_code: String(ln.item_code || canonicalItemCode || ''),
          item_name: String(ln.item_name || item.item_name || ''),
          packing: String(ln.packing || item.packing || ''),
          batch_number: String(ln.batch_number || ''),
          expiry_date: String(ln.expiry_date || ''),
          quantity: Number(ln.quantity || 0),
          bonus_quantity: Number(ln.bonus_quantity || 0),
          loose_quantity: Number(ln.loose_quantity || 0),
          total_units: Number(ln.total_units || 0),
          unit_price: Number(ln.unit_price || 0),
          loose_rate: Number(ln.loose_rate || 0),
          ...resolveLineSequentialDiscounts(ln, Number(ln.unit_price || 0)),
          discount_amount: Number(ln.discount_amount || 0),
          tax_percent: Number(ln.tax_percent || 0),
          tax_amount: Number(ln.tax_amount || 0),
          line_total: Number(ln.line_total || 0),
          invoice_number: String(s.invoice_number || ''),
          invoice_date: String(s.invoice_date || ''),
          invoice_type: String(s.invoice_type || 'Retail'),
          payment_mode: String(s.payment_mode || 'Cash'),
          customer_account_id: Number(s.customer_account_id || 0),
          customer_name: String(
            custAcc?.account_name || s.customer_name || 'Walk-in Cash Customer'
          ),
          buyer_name: String(s.buyer_name || ''),
          salesman: String(s.salesman || ''),
        });
      });
    }

    allMatchedSales.sort((a, b) => {
      const dCmp = String(b.invoice_date || '').localeCompare(String(a.invoice_date || ''));
      if (dCmp !== 0) return dCmp;
      return String(b.invoice_number || '').localeCompare(String(a.invoice_number || ''), undefined, { numeric: true });
    });

    const customerSalesHistory =
      customerId && customerId > 0
        ? allMatchedSales.filter((row) => Number(row.customer_account_id) === Number(customerId)).slice(0, 25)
        : [];
    const salesHistory = salesOnly ? customerSalesHistory : allMatchedSales.slice(0, 10);

    if (salesOnly) {
      return {
        success: true,
        offline: true,
        itemCode: canonicalItemCode,
        item,
        customerId: customerId && customerId > 0 ? customerId : null,
        hasCustomerHistory: customerSalesHistory.length > 0,
        lastCustomerSale: customerSalesHistory[0] || null,
        previousCustomerSaleBeforeLast: customerSalesHistory[1] || null,
        customerSalesHistory,
        salesHistory: customerSalesHistory,
        lastPurchase: null,
        purchaseHistory: [],
      };
    }

    const allMatchedPurchases: any[] = [];
    for (const p of allPurchases) {
      if (String(p.status || 'completed').trim().toLowerCase() !== 'completed') continue;
      const lines = Array.isArray(p.items) ? p.items : Array.isArray(p.lines) ? p.lines : [];
      const supAcc = accMap.get(Number(p.supplier_account_id));
      lines.forEach((ln: any, idx: number) => {
        if (!matchesItemLine(ln)) return;
        const pRate = Number(ln.purchase_rate ?? ln.purchase_price ?? 0);
        const billNo = String(p.bill_number || p.invoice_number || '');
        const billDt = String(p.bill_date || p.invoice_date || '');
        allMatchedPurchases.push({
          purchase_item_id: Number(ln.id || idx + 1),
          purchase_id: Number(p.server_id || p.id || 0),
          item_id: resolvedItemId || Number(ln.item_id || 0),
          item_code: String(ln.item_code || canonicalItemCode || ''),
          item_name: String(ln.item_name || item.item_name || ''),
          batch_number: String(ln.batch_number || ''),
          manufacturing_date: String(ln.manufacturing_date || ''),
          expiry_date: String(ln.expiry_date || ''),
          packing: String(ln.packing || item.packing || ''),
          quantity: Number(ln.quantity || 0),
          loose_quantity: Number(ln.loose_quantity || 0),
          bonus_quantity: Number(ln.bonus_quantity || 0),
          purchase_price: pRate,
          trade_price: Number(ln.trade_price ?? item.trade_price ?? 0),
          wholesale_price: Number(ln.wholesale_price ?? item.wholesale_price ?? 0),
          retail_price: Number(ln.mrp_rate ?? ln.retail_price ?? item.retail_price ?? 0),
          ...resolveLineSequentialDiscounts(ln, pRate),
          discount_amount: Number(ln.discount_amount || 0),
          tax_percent: Number(ln.tax_percent || 0),
          tax_amount: Number(ln.tax_amount || 0),
          line_total: Number(ln.line_total || 0),
          effective_cost_per_pack: pRate,
          bill_number: billNo,
          invoice_number: billNo,
          supplier_invoice_no: String(p.supplier_invoice_number || ''),
          bill_date: billDt,
          invoice_date: billDt,
          supplier_account_id: Number(p.supplier_account_id || 0),
          supplier_name: String(supAcc?.account_name || p.supplier_name || 'Supplier'),
        });
      });
    }
    allMatchedPurchases.sort((a, b) => {
      const dCmp = String(b.bill_date || '').localeCompare(String(a.bill_date || ''));
      if (dCmp !== 0) return dCmp;
      return String(b.bill_number || '').localeCompare(String(a.bill_number || ''), undefined, { numeric: true });
    });

    const purchaseHistory = allMatchedPurchases.slice(0, 10);

    return {
      success: true,
      offline: true,
      itemCode: canonicalItemCode,
      item,
      customerId: customerId || null,
      hasCustomerHistory: customerSalesHistory.length > 0,
      lastCustomerSale: customerSalesHistory[0] || null,
      previousCustomerSaleBeforeLast: customerSalesHistory[1] || null,
      customerSalesHistory,
      salesHistory,
      lastPurchase: purchaseHistory[0] || null,
      purchaseHistory,
    };
  },

  /**
   * Customer + Item Sales Price & Loose Rate History (Sorted Invoice Date DESC, Transaction ID DESC, Invoice Number DESC)
   */
  async getSalesPriceHistory(
    itemId: number | string,
    customerId?: number | null,
    itemCode?: string,
    excludeSaleId?: number | null
  ): Promise<SalesPriceHistoryResponse> {
    const query = new URLSearchParams();
    if (customerId !== undefined && customerId !== null && Number(customerId) >= 0) {
      query.append('customerId', String(customerId));
    }
    if (itemCode && String(itemCode).trim()) {
      query.append('itemCode', String(itemCode).trim());
    }
    if (excludeSaleId && Number(excludeSaleId) > 0) {
      query.append('excludeSaleId', String(excludeSaleId));
    }
    const pathParam = encodeURIComponent(String(itemId || itemCode || 0));
    try {
      const res = await authFetch(`/api/sales/price-history/${pathParam}?${query.toString()}`);
      const data = await res.json();
      if (res.ok && data.success) {
        return data;
      }
    } catch {
      // Offline fallback below
    }

    const [allSales, allItems, allAccounts] = await Promise.all([
      offlineStorage.getAll<any>('sales').catch(() => []),
      offlineStorage.getAll<any>('items').catch(() => []),
      offlineStorage.getAll<any>('accounts').catch(() => []),
    ]);
    const numericItemId = Number(itemId || 0);
    const cleanCode = String(itemCode || (!numericItemId ? itemId : '') || '').trim();
    const cleanCodeLower = cleanCode.toLowerCase();

    const item =
      (numericItemId > 0 ? allItems.find((it) => Number(it.id) === numericItemId) : undefined) ||
      (cleanCodeLower
        ? allItems.find((it) => String(it.item_code || '').trim().toLowerCase() === cleanCodeLower)
        : undefined);
    const resolvedItemId = Number(item?.id || numericItemId || 0);
    const canonicalCode = String(item?.item_code || cleanCode || '').trim();
    const canonicalCodeLower = canonicalCode.toLowerCase();

    const walkInCustomer = allAccounts.find((a) => String(a.account_code || '').trim() === 'CUS-1001');
    const effectiveCustomerId =
      customerId && Number(customerId) > 0
        ? Number(customerId)
        : Number(walkInCustomer?.id || 0);
    const customer = effectiveCustomerId
      ? allAccounts.find((a) => Number(a.id) === effectiveCustomerId)
      : walkInCustomer || null;

    const records: SalesPriceHistoryEntry[] = [];
    if (effectiveCustomerId > 0) {
      for (const s of allSales) {
        const saleStatus = String(s.status || 'completed').trim().toLowerCase();
        if (saleStatus !== 'completed' && saleStatus !== 'posted') continue;
        const sId = Number(s.server_id || s.id || 0);
        if (excludeSaleId && Number(excludeSaleId) > 0 && sId === Number(excludeSaleId)) continue;
        if (Number(s.customer_account_id || walkInCustomer?.id || 0) !== effectiveCustomerId) continue;
        const lines = Array.isArray(s.items) ? s.items : Array.isArray(s.lines) ? s.lines : [];
        lines.forEach((ln: any, idx: number) => {
          const lnItemId = Number(ln.item_id || 0);
          const lnCode = String(ln.item_code || '').trim().toLowerCase();
          const codeMatches =
            Boolean(lnCode) &&
            (lnCode === canonicalCodeLower || (Boolean(cleanCodeLower) && lnCode === cleanCodeLower));
          const idMatches = resolvedItemId > 0 && lnItemId === resolvedItemId;
          if (!codeMatches && !idMatches) return;
          const unitPrice = round2Local(Number(ln.unit_price || 0));
          const upp = Math.max(1, Number(ln.units_per_pack || item?.units_per_pack || 1));
          const looseRate =
            Number(ln.loose_rate || 0) > 0
              ? round2Local(Number(ln.loose_rate))
              : round2Local(unitPrice / upp);
          records.push({
            sale_item_id: Number(ln.id || idx + 1),
            sale_id: sId,
            invoice_date: String(s.invoice_date || ''),
            invoice_number: String(s.invoice_number || ''),
            item_code: String(ln.item_code || canonicalCode || ''),
            item_name: String(ln.item_name || item?.item_name || ''),
            quantity: round2Local(Number(ln.quantity || 0)),
            loose_quantity: round2Local(Number(ln.loose_quantity || 0)),
            unit_price: unitPrice,
            loose_rate: looseRate,
            ...resolveLineSequentialDiscounts(ln, unitPrice),
            discount_amount: round2Local(Number(ln.discount_amount || 0)),
            line_total: round2Local(Number(ln.line_total || 0)),
          });
        });
      }
      records.sort((a, b) => {
        const dCmp = String(b.invoice_date || '').localeCompare(String(a.invoice_date || ''));
        if (dCmp !== 0) return dCmp;
        const idCmp = Number(b.sale_id || 0) - Number(a.sale_id || 0);
        if (idCmp !== 0) return idCmp;
        const invCmp = String(b.invoice_number || '').localeCompare(
          String(a.invoice_number || ''),
          undefined,
          { numeric: true }
        );
        if (invCmp !== 0) return invCmp;
        return Number(b.sale_item_id || 0) - Number(a.sale_item_id || 0);
      });
    }

    return {
      success: true,
      offline: true,
      itemId: resolvedItemId,
      customerId: effectiveCustomerId > 0 ? effectiveCustomerId : null,
      customerName: String(customer?.account_name || 'Walk-in Cash Customer'),
      itemCode: canonicalCode,
      itemName: String(item?.item_name || ''),
      records,
    };
  },

  /**
   * Complete Item Log across ALL Customers & Suppliers (Online SQLite + Offline IndexedDB)
   */
  async getCompleteItemLog(itemId: number): Promise<CompleteItemLogResponse> {
    try {
      const res = await authFetch(`/api/sales/item-log/${itemId}`);
      const data = await res.json();
      if (res.ok && data.success) {
        return data;
      }
    } catch {
      // Offline fallback below
    }

    const [allItems, allBatches, allAccounts, allSales, allPurchases] = await Promise.all([
      offlineStorage.getAll<any>('items').catch(() => []),
      offlineStorage.getAll<any>('inventory').catch(() => []),
      offlineStorage.getAll<any>('accounts').catch(() => []),
      offlineStorage.getAll<any>('sales').catch(() => []),
      offlineStorage.getAll<any>('purchases').catch(() => []),
    ]);

    const item = allItems.find((it) => Number(it.id) === Number(itemId)) || {};
    const accMap = new Map<number, any>(allAccounts.map((a) => [Number(a.id), a]));
    const itemBatches = allBatches.filter(
      (b) => Number(b.item_id) === Number(itemId) && String(b.status || 'in_stock') !== 'discontinued'
    );
    const unitsPerPack = Math.max(1, Number(itemBatches[0]?.units_per_pack || item.units_per_pack || 1));
    const currentStockPacks =
      itemBatches.length > 0
        ? round2Local(itemBatches.reduce((s, b) => s + Number(b.current_pack_qty || 0), 0))
        : round2Local(Number(item.opening_stock || 0));
    const currentStockUnits =
      itemBatches.length > 0
        ? round2Local(itemBatches.reduce((s, b) => s + Number(b.total_stock_units || 0), 0))
        : round2Local(currentStockPacks * unitsPerPack);

    const salesHistory: ItemLogSaleRow[] = [];
    for (const s of allSales) {
      if (String(s.status || 'completed').toLowerCase() !== 'completed') continue;
      const lines = Array.isArray(s.items) ? s.items : Array.isArray(s.lines) ? s.lines : [];
      const custAcc = accMap.get(Number(s.customer_account_id));
      lines.forEach((ln: any, idx: number) => {
        if (Number(ln.item_id) !== Number(itemId)) return;
        const totalUnits = Number(ln.total_units || 0);
        const costPerUnit = Number(ln.cost_price_per_unit || 0);
        const hasReliableCost = costPerUnit > 0 && totalUnits > 0;
        const lineTotal = round2Local(Number(ln.line_total || 0));
        const taxAmt = round2Local(Number(ln.tax_amount || 0));
        const taxableAmt = round2Local(Number(ln.taxable_amount || 0));
        const netRev = taxableAmt > 0 ? taxableAmt : lineTotal - taxAmt;
        salesHistory.push({
          sale_item_id: Number(ln.id || idx + 1),
          sale_id: Number(s.server_id || s.id || 0),
          invoice_date: String(s.invoice_date || ''),
          invoice_number: String(s.invoice_number || ''),
          customer_name: String(s.customer_name || custAcc?.account_name || 'Walk-in Cash Customer'),
          buyer_name: String(s.buyer_name || ''),
          item_code: String(ln.item_code || item.item_code || ''),
          item_name: String(ln.item_name || item.item_name || ''),
          quantity: round2Local(Number(ln.quantity || 0)),
          loose_quantity: round2Local(Number(ln.loose_quantity || 0)),
          bonus_quantity: round2Local(Number(ln.bonus_quantity || 0)),
          unit_price: round2Local(Number(ln.unit_price || 0)),
          loose_rate: round2Local(Number(ln.loose_rate || 0)),
          ...resolveLineSequentialDiscounts(ln, Number(ln.unit_price || 0)),
          discount_amount: round2Local(Number(ln.discount_amount || 0)),
          tax_amount: taxAmt,
          line_total: lineTotal,
          units_per_pack: Math.max(1, Number(ln.units_per_pack || unitsPerPack)),
          total_units: round2Local(totalUnits),
          cost_price_per_unit: round2Local(costPerUnit),
          has_reliable_cost: hasReliableCost,
          profit: hasReliableCost ? round2Local(netRev - totalUnits * costPerUnit) : null,
        });
      });
    }

    salesHistory.sort((a, b) => {
      const dCmp = String(b.invoice_date || '').localeCompare(String(a.invoice_date || ''));
      if (dCmp !== 0) return dCmp;
      return String(b.invoice_number || '').localeCompare(String(a.invoice_number || ''), undefined, {
        numeric: true,
      });
    });

    const purchaseHistory: ItemLogPurchaseRow[] = [];
    for (const p of allPurchases) {
      if (String(p.status || 'completed').toLowerCase() !== 'completed') continue;
      const lines = Array.isArray(p.items) ? p.items : Array.isArray(p.lines) ? p.lines : [];
      const supAcc = accMap.get(Number(p.supplier_account_id));
      lines.forEach((ln: any, idx: number) => {
        if (Number(ln.item_id) !== Number(itemId)) return;
        purchaseHistory.push({
          purchase_item_id: Number(ln.id || idx + 1),
          purchase_id: Number(p.server_id || p.id || 0),
          purchase_date: String(p.bill_date || p.invoice_date || ''),
          invoice_number: String(p.bill_number || p.invoice_number || ''),
          supplier_invoice_number: String(p.supplier_invoice_number || ''),
          supplier_name: String(p.supplier_name || supAcc?.account_name || 'Supplier'),
          item_code: String(ln.item_code || item.item_code || ''),
          item_name: String(ln.item_name || item.item_name || ''),
          quantity: round2Local(Number(ln.quantity || 0)),
          bonus_quantity: round2Local(Number(ln.bonus_quantity || 0)),
          batch_number: String(ln.batch_number || ''),
          expiry_date: String(ln.expiry_date || ''),
          purchase_price: round2Local(Number(ln.purchase_rate ?? ln.purchase_price ?? 0)),
          trade_price: round2Local(Number(ln.trade_price ?? item.trade_price ?? 0)),
          ...resolveLineSequentialDiscounts(ln, Number(ln.purchase_rate ?? ln.purchase_price ?? 0)),
          discount_amount: round2Local(Number(ln.discount_amount || 0)),
          tax_percent: round2Local(Number(ln.tax_percent || 0)),
          tax_amount: round2Local(Number(ln.tax_amount || 0)),
          line_total: round2Local(Number(ln.line_total || 0)),
        });
      });
    }

    purchaseHistory.sort((a, b) => {
      const dCmp = String(b.purchase_date || '').localeCompare(String(a.purchase_date || ''));
      if (dCmp !== 0) return dCmp;
      return String(b.invoice_number || '').localeCompare(String(a.invoice_number || ''), undefined, {
        numeric: true,
      });
    });

    return {
      success: true,
      offline: true,
      header: {
        id: Number(itemId),
        item_code: String(item.item_code || ''),
        item_name: String(item.item_name || ''),
        company_name: String(item.company_name || ''),
        generic_name: String(item.generic_name || ''),
        barcode: String(item.barcode || ''),
        packing: String(item.packing || '1x1'),
        units_per_pack: unitsPerPack,
        current_stock_packs: currentStockPacks,
        current_stock_units: currentStockUnits,
        purchase_price: round2Local(Number(item.purchase_price || 0)),
        trade_price: round2Local(Number(item.trade_price || 0)),
        wholesale_price: round2Local(Number(item.wholesale_price || 0)),
        retail_price: round2Local(Number(item.retail_price || 0)),
      },
      salesHistory,
      purchaseHistory,
      summary: {
        totalTransactionsCount: salesHistory.length + purchaseHistory.length,
        totalSalesCount: salesHistory.length,
        totalSoldPacks: round2Local(salesHistory.reduce((s, r) => s + Number(r.quantity || 0), 0)),
        totalSoldLooseUnits: round2Local(
          salesHistory.reduce((s, r) => s + Number(r.loose_quantity || 0), 0)
        ),
        totalSoldBonusPacks: round2Local(
          salesHistory.reduce((s, r) => s + Number(r.bonus_quantity || 0), 0)
        ),
        totalPurchasesCount: purchaseHistory.length,
        totalPurchasedPacks: round2Local(
          purchaseHistory.reduce((s, r) => s + Number(r.quantity || 0), 0)
        ),
        totalPurchasedBonusPacks: round2Local(
          purchaseHistory.reduce((s, r) => s + Number(r.bonus_quantity || 0), 0)
        ),
      },
    };
  },

  /**
   * Live Account Balance Summary & Last Payment Info (Customer or Supplier)
   */
  async getAccountBalanceSummary(
    accountId: number,
    params?: {
      role?: 'customer' | 'supplier';
      excludeSaleId?: number | null;
      excludePurchaseId?: number | null;
    }
  ) {
    const query = new URLSearchParams();
    if (params?.role) query.append('role', params.role);
    if (params?.excludeSaleId) query.append('excludeSaleId', String(params.excludeSaleId));
    if (params?.excludePurchaseId) query.append('excludePurchaseId', String(params.excludePurchaseId));

    try {
      const res = await authFetch(`/api/accounts/${accountId}/balance-summary?${query.toString()}`);
      const data = await res.json();
      if (res.ok && data.success) return data;
    } catch {
      // Offline fallback from IndexedDB accounts store
    }
    const allAccs = await offlineStorage.getAll<any>('accounts');
    const localAcc = allAccs.find((a) => Number(a.id) === Number(accountId));
    const bal = Number(localAcc?.current_balance || 0);
    const bType = localAcc?.current_balance_type || 'Debit';
    return {
      success: true,
      offline: true,
      account: localAcc || { id: accountId, account_name: 'Account', account_code: '' },
      totalDebit: Number(localAcc?.total_debit || 0),
      totalCredit: Number(localAcc?.total_credit || 0),
      previousBalance: bal,
      previousBalanceAbs: Math.abs(bal),
      previousBalanceType: bType,
      signedReceivable: bType === 'Debit' ? bal : -bal,
      signedPayable: bType === 'Credit' ? bal : -bal,
      lastPayment: null,
    };
  },

  /**
   * Salesman Management & 6 Salesman Reports
   */
  async getSalesmen(params?: { status?: string; q?: string }) {
    const query = new URLSearchParams();
    if (params?.status) query.append('status', params.status);
    if (params?.q) query.append('q', params.q);
    try {
      const res = await authFetch(`/api/staff/salesmen?${query.toString()}`);
      const data = await res.json();
      if (res.ok && data.success) {
        if (Array.isArray(data.salesmen)) {
          offlineStorage.bulkPut('salesmen', data.salesmen).catch(() => {});
        }
        return data;
      }
    } catch {
      // Offline fallback
    }
    const localSalesmen = await offlineStorage.getAll<any>('salesmen');
    return { success: true, offline: true, salesmen: localSalesmen, data: localSalesmen };
  },

  async createSalesman(payload: any) {
    const res = await authFetch('/api/staff/salesmen', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = await res.json();
    if (!res.ok || !data.success) {
      throw new Error(data.error || 'Failed to create salesman');
    }
    return data;
  },

  async updateSalesman(id: number, payload: any) {
    const res = await authFetch(`/api/staff/salesmen/${id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = await res.json();
    if (!res.ok || !data.success) {
      throw new Error(data.error || 'Failed to update salesman');
    }
    return data;
  },

  async updateSalesmanStatus(id: number, status: 'Active' | 'Inactive') {
    const res = await authFetch(`/api/staff/salesmen/${id}/status`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status }),
    });
    const data = await res.json();
    if (!res.ok || !data.success) {
      throw new Error(data.error || 'Failed to update salesman status');
    }
    return data;
  },

  async deleteSalesman(id: number) {
    const res = await authFetch(`/api/staff/salesmen/${id}`, {
      method: 'DELETE',
    });
    const data = await res.json();
    if (!res.ok || !data.success) {
      throw new Error(data.error || 'Failed to delete salesman');
    }
    return data;
  },

  async paySalesmanCommission(id: number, payload: any) {
    const res = await authFetch(`/api/staff/salesmen/${id}/pay-commission`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = await res.json();
    if (!res.ok || !data.success) {
      throw new Error(data.error || 'Failed to record commission payment');
    }
    return data;
  },

  async getSalesmanReport(
    reportType: string,
    params?: { salesmanId?: string | number; startDate?: string; endDate?: string }
  ) {
    const query = new URLSearchParams();
    if (params?.salesmanId) query.append('salesmanId', String(params.salesmanId));
    if (params?.startDate) query.append('startDate', params.startDate);
    if (params?.endDate) query.append('endDate', params.endDate);
    const res = await authFetch(`/api/staff/salesmen/reports/${reportType}?${query.toString()}`);
    const data = await res.json();
    if (!res.ok || !data.success) {
      throw new Error(data.error || `Failed to load salesman report: ${reportType}`);
    }
    return data;
  },

  /**
   * Deliveryman Management & Delivery Tracking
   */
  async getDeliverymen(params?: { status?: string; q?: string }) {
    const query = new URLSearchParams();
    if (params?.status) query.append('status', params.status);
    if (params?.q) query.append('q', params.q);
    const res = await authFetch(`/api/staff/deliverymen?${query.toString()}`);
    const data = await res.json();
    if (!res.ok || !data.success) {
      throw new Error(data.error || 'Failed to load deliverymen');
    }
    return data;
  },

  async createDeliveryman(payload: any) {
    const res = await authFetch('/api/staff/deliverymen', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = await res.json();
    if (!res.ok || !data.success) {
      throw new Error(data.error || 'Failed to create deliveryman');
    }
    return data;
  },

  async updateDeliveryman(id: number, payload: any) {
    const res = await authFetch(`/api/staff/deliverymen/${id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = await res.json();
    if (!res.ok || !data.success) {
      throw new Error(data.error || 'Failed to update deliveryman');
    }
    return data;
  },

  async updateDeliverymanStatus(id: number, status: 'Active' | 'Inactive') {
    const res = await authFetch(`/api/staff/deliverymen/${id}/status`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status }),
    });
    const data = await res.json();
    if (!res.ok || !data.success) {
      throw new Error(data.error || 'Failed to update deliveryman status');
    }
    return data;
  },

  async getDeliveries(params?: {
    deliveryStatus?: string;
    deliverymanId?: string | number;
    salesmanId?: string | number;
    startDate?: string;
    endDate?: string;
    q?: string;
  }) {
    const query = new URLSearchParams();
    if (params?.deliveryStatus) query.append('deliveryStatus', params.deliveryStatus);
    if (params?.deliverymanId) query.append('deliverymanId', String(params.deliverymanId));
    if (params?.salesmanId) query.append('salesmanId', String(params.salesmanId));
    if (params?.startDate) query.append('startDate', params.startDate);
    if (params?.endDate) query.append('endDate', params.endDate);
    if (params?.q) query.append('q', params.q);
    const res = await authFetch(`/api/staff/deliveries?${query.toString()}`);
    const data = await res.json();
    if (!res.ok || !data.success) {
      throw new Error(data.error || 'Failed to load deliveries');
    }
    return data;
  },

  async updateDeliveryTracking(saleId: number, payload: any) {
    const res = await authFetch(`/api/staff/deliveries/${saleId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = await res.json();
    if (!res.ok || !data.success) {
      throw new Error(data.error || 'Failed to update delivery tracking');
    }
    return data;
  },

  async getDeliveryReport(
    reportType: string,
    params?: { deliverymanId?: string | number; startDate?: string; endDate?: string }
  ) {
    const query = new URLSearchParams();
    if (params?.deliverymanId) query.append('deliverymanId', String(params.deliverymanId));
    if (params?.startDate) query.append('startDate', params.startDate);
    if (params?.endDate) query.append('endDate', params.endDate);
    const res = await authFetch(`/api/staff/deliveries/reports/${reportType}?${query.toString()}`);
    const data = await res.json();
    if (!res.ok || !data.success) {
      throw new Error(data.error || `Failed to load delivery report: ${reportType}`);
    }
    return data;
  },

  /**
   * WhatsApp Integration (Phase 1 Free wa.me + PDF & Phase 2 WhatsApp Business Cloud API)
   */
  async getWhatsAppLogs(params?: { invoiceId?: number; documentNumber?: string }) {
    const query = new URLSearchParams();
    if (params?.invoiceId) query.append('invoiceId', String(params.invoiceId));
    if (params?.documentNumber) query.append('documentNumber', params.documentNumber);
    const res = await authFetch(`/api/whatsapp/logs?${query.toString()}`);
    const data = await res.json();
    if (!res.ok || !data.success) {
      throw new Error(data.error || 'Failed to load WhatsApp logs');
    }
    return data;
  },

  async saveCustomerWhatsAppPhone(accountId: number, phone: string) {
    const res = await authFetch(`/api/whatsapp/customer-phone/${accountId}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone }),
    });
    const data = await res.json();
    if (!res.ok || !data.success) {
      throw new Error(data.error || 'Failed to save customer phone number');
    }
    return data;
  },

  async logWhatsAppSend(payload: {
    invoiceId?: number | null;
    documentType?: string;
    documentNumber: string;
    customerAccountId?: number | null;
    customerName: string;
    number: string;
    mode?: string;
    status: 'Sent' | 'Failed';
    error?: string | null;
  }) {
    const res = await authFetch('/api/whatsapp/log', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = await res.json();
    if (!res.ok || !data.success) {
      throw new Error(data.error || 'Failed to log WhatsApp send');
    }
    return data;
  },

  async sendWhatsAppCloudApi(payload: {
    invoiceId?: number | null;
    reportType: 'invoice' | 'ledger' | 'statement' | 'report';
    params: Record<string, any>;
  }) {
    const res = await authFetch('/api/whatsapp/send', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = await res.json();
    if (!res.ok || !data.success) {
      throw new Error(data.error || 'WhatsApp Cloud API send failed');
    }
    return data;
  },

  // ================= CASH BOOK & CONTINUOUS VOUCHER MODULE =================
  async getCashBookNextNumber() {
    try {
      const res = await authFetch('/api/cash-book/next-number');
      const data = await res.json();
      if (res.ok && data.success) {
        return data;
      }
    } catch {
      // Offline fallback
    }
    const existingVouchers = await offlineStorage.getAll<any>('cash_book');
    let maxNum = 0;
    for (const v of existingVouchers) {
      const m = String(v.voucher_number || '').match(/(\d+)$/);
      if (m) {
        const n = parseInt(m[1], 10);
        if (!isNaN(n) && n > maxNum) maxNum = n;
      }
    }
    const nextNum = String(maxNum + 1).padStart(3, '0');
    return {
      success: true,
      offline: true,
      nextVoucherNumber: nextNum,
      sequenceValue: maxNum + 1,
    };
  },

  async getCashBookAccounts() {
    try {
      if (isOfflineOperatingMode()) throw new Error('AMS_OFFLINE_MODE');
      const res = await authFetch('/api/cash-book/accounts');
      const data = await res.json();
      if (res.ok && data.success) {
        if (Array.isArray(data.allAccounts)) {
          offlineStorage.bulkPut('accounts', data.allAccounts).catch(() => {});
        }
        return data;
      }
    } catch {
      // Offline fallback
    }
    const allAccounts = await offlineStorage.getAll<any>('accounts');
    const cashAccounts = allAccounts.filter(
      (a) =>
        a.account_group === 'Cash in Hand' ||
        a.account_type === 'Cash' ||
        (a.account_name || '').toLowerCase().includes('cash')
    );
    const bankAccounts = allAccounts.filter(
      (a) =>
        a.account_group === 'Bank Accounts' ||
        a.account_type === 'Bank' ||
        (a.account_name || '').toLowerCase().includes('bank')
    );
    const defaultCash =
      cashAccounts.find((a) => (a.account_name || '').toLowerCase() === 'cash in hand') ||
      cashAccounts[0] ||
      null;

    return {
      success: true,
      offline: true,
      allAccounts,
      cashAccounts,
      bankAccounts,
      cashAndBankAccounts: [...cashAccounts, ...bankAccounts],
      defaultCashAccountId: defaultCash ? defaultCash.id : 1,
    };
  },

  async getCashBookSummary(params?: { startDate?: string; endDate?: string }) {
    const query = new URLSearchParams();
    if (params?.startDate) query.append('startDate', params.startDate);
    if (params?.endDate) query.append('endDate', params.endDate);
    try {
      if (isOfflineOperatingMode()) throw new Error('AMS_OFFLINE_MODE');
      const res = await authFetch(`/api/cash-book/summary?${query.toString()}`);
      const data = await res.json();
      if (res.ok && data.success) {
        await offlineStorage.cacheApiData(`cash_book_summary_${query.toString()}`, data);
        return data;
      }
    } catch {
      // Offline fallback
    }
    const cached = await offlineStorage.getCachedApiData<any>(`cash_book_summary_${query.toString()}`);
    if (cached) return { ...cached, offline: true };

    const allAccounts = await offlineStorage.getAll<any>('accounts');
    const allVouchers = await offlineStorage.getAll<any>('cash_book');
    const activeVouchers = allVouchers.filter((v) => v.status !== 'Cancelled');
    const cashAcc =
      allAccounts.find((a) => (a.account_name || '').toLowerCase() === 'cash in hand') ||
      allAccounts.find((a) => a.account_group === 'Cash in Hand' || a.account_type === 'Cash');
    const bankAccs = allAccounts.filter(
      (a) => a.account_group === 'Bank Accounts' || a.account_type === 'Bank'
    );

    const totalCashReceipts = activeVouchers.reduce((s, v) => s + (Number(v.receipt_amount) || 0), 0);
    const totalCashPayments = activeVouchers.reduce((s, v) => s + (Number(v.payment_amount) || 0), 0);
    const closingCashBalance = cashAcc ? Number(cashAcc.current_balance) || 0 : totalCashReceipts - totalCashPayments;
    const openingCashBalance = closingCashBalance - totalCashReceipts + totalCashPayments;
    const totalBankClosingBalance = bankAccs.reduce((s, b) => s + (Number(b.current_balance) || 0), 0);

    return {
      success: true,
      offline: true,
      summary: {
        startDate: params?.startDate || getPakistanDateISO(),
        endDate: params?.endDate || getPakistanDateISO(),
        openingCashBalance,
        totalCashReceipts,
        totalCashPayments,
        closingCashBalance,
        openingBankBalance: totalBankClosingBalance,
        totalBankReceipts: 0,
        totalBankPayments: 0,
        totalBankClosingBalance,
        netCashPlusBankClosing: closingCashBalance + totalBankClosingBalance,
        bankBreakdown: bankAccs.map((b) => ({
          id: b.id,
          account_code: b.account_code,
          account_name: b.account_name,
          openingBalance: Number(b.opening_balance) || 0,
          receipts: 0,
          payments: 0,
          closingBalance: Number(b.current_balance) || 0,
        })),
        categoryTotals: {
          customerReceipts: activeVouchers
            .filter((v) => v.transaction_category === 'Customer Receipt')
            .reduce((s, v) => s + (Number(v.receipt_amount) || 0), 0),
          supplierPayments: activeVouchers
            .filter((v) => v.transaction_category === 'Supplier Payment')
            .reduce((s, v) => s + (Number(v.payment_amount) || 0), 0),
          shopExpenses: activeVouchers
            .filter((v) => v.transaction_type === 'Expense' || v.transaction_category === 'Shop Expense')
            .reduce((s, v) => s + (Number(v.payment_amount) || 0), 0),
          capitalIntroduced: activeVouchers
            .filter((v) => v.transaction_category === 'Owner Capital Introduced')
            .reduce((s, v) => s + (Number(v.receipt_amount) || 0), 0),
          ownerDrawings: activeVouchers
            .filter((v) => v.transaction_category === 'Owner Drawings')
            .reduce((s, v) => s + (Number(v.payment_amount) || 0), 0),
          contraTransfers: activeVouchers
            .filter((v) => v.transaction_type === 'Contra')
            .reduce((s, v) => s + (Number(v.receipt_amount) || Number(v.payment_amount) || 0), 0),
        },
      },
    };
  },

  async getCashBookVouchers(params?: {
    q?: string;
    startDate?: string;
    endDate?: string;
    transactionType?: string;
    category?: string;
    accountId?: string;
    page?: number;
    pageSize?: number;
  }) {
    const query = new URLSearchParams();
    if (params?.q) query.append('q', params.q);
    if (params?.startDate) query.append('startDate', params.startDate);
    if (params?.endDate) query.append('endDate', params.endDate);
    if (params?.transactionType && params.transactionType !== 'all') {
      query.append('transactionType', params.transactionType);
    }
    if (params?.category && params.category !== 'all') {
      query.append('category', params.category);
    }
    if (params?.accountId && params.accountId !== 'all') {
      query.append('accountId', params.accountId);
    }
    if (params?.page) query.append('page', String(params.page));
    if (params?.pageSize) query.append('pageSize', String(params.pageSize));

    try {
      if (isOfflineOperatingMode()) throw new Error('AMS_OFFLINE_MODE');
      const res = await authFetch(`/api/cash-book/vouchers?${query.toString()}`);
      const data = await res.json();
      if (res.ok && data.success) {
        if (Array.isArray(data.vouchers)) {
          const withTxId = data.vouchers.map((v: any) => ({
            ...v,
            client_tx_id: v.client_tx_id || `CB-${v.id}`,
          }));
          offlineStorage.bulkPut('cash_book', withTxId).catch(() => {});

          const existingLocal = await offlineStorage.getAll<any>('cash_book').catch(() => []);
          const seenTx = new Set<string>(
            withTxId.map((v: any) => String(v.client_tx_id || '')).filter(Boolean)
          );
          const seenNums = new Set<string>(
            withTxId.map((v: any) => String(v.voucher_number || '')).filter(Boolean)
          );
          for (const loc of existingLocal) {
            if (!isUnsyncedRecordStatus(loc?.sync_status)) continue;
            const txId = String(loc?.client_tx_id || '');
            const vNum = String(loc?.voucher_number || '');
            if ((txId && seenTx.has(txId)) || (vNum && seenNums.has(vNum))) continue;
            if (params?.startDate && (loc.voucher_date || '') < params.startDate) continue;
            if (params?.endDate && (loc.voucher_date || '') > params.endDate) continue;
            if (params?.transactionType && params.transactionType !== 'all' && loc.transaction_type !== params.transactionType) continue;
            if (params?.category && params.category !== 'all' && loc.transaction_category !== params.category) continue;
            if (
              params?.accountId &&
              params.accountId !== 'all' &&
              String(loc.head_account_id) !== String(params.accountId) &&
              String(loc.cash_bank_account_id) !== String(params.accountId)
            ) {
              continue;
            }
            data.vouchers.unshift(loc);
          }
        }
        return data;
      }
    } catch {
      // Offline fallback
    }

    let vouchers = await offlineStorage.getAll<any>('cash_book');
    if (params?.startDate) {
      vouchers = vouchers.filter((v) => (v.voucher_date || '') >= params.startDate!);
    }
    if (params?.endDate) {
      vouchers = vouchers.filter((v) => (v.voucher_date || '') <= params.endDate!);
    }
    if (params?.transactionType && params.transactionType !== 'all') {
      vouchers = vouchers.filter((v) => v.transaction_type === params.transactionType);
    }
    if (params?.category && params.category !== 'all') {
      vouchers = vouchers.filter((v) => v.transaction_category === params.category);
    }
    if (params?.accountId && params.accountId !== 'all') {
      vouchers = vouchers.filter(
        (v) =>
          String(v.head_account_id) === String(params.accountId) ||
          String(v.cash_bank_account_id) === String(params.accountId)
      );
    }
    if (params?.q) {
      const qLower = params.q.toLowerCase();
      vouchers = vouchers.filter(
        (v) =>
          (v.voucher_number || '').toLowerCase().includes(qLower) ||
          (v.head_account_name || '').toLowerCase().includes(qLower) ||
          (v.cash_bank_account_name || '').toLowerCase().includes(qLower) ||
          (v.narration || '').toLowerCase().includes(qLower)
      );
    }

    vouchers.sort((a, b) => String(b.voucher_number || '').localeCompare(String(a.voucher_number || '')));
    const totalReceipts = vouchers
      .filter((v) => v.status !== 'Cancelled')
      .reduce((s, v) => s + (Number(v.receipt_amount) || 0), 0);
    const totalPayments = vouchers
      .filter((v) => v.status !== 'Cancelled')
      .reduce((s, v) => s + (Number(v.payment_amount) || 0), 0);

    return {
      success: true,
      offline: true,
      vouchers,
      pagination: {
        total: vouchers.length,
        page: 1,
        pageSize: vouchers.length || 50,
        totalPages: 1,
      },
      totals: {
        totalReceipts,
        totalPayments,
        netMovement: totalReceipts - totalPayments,
      },
    };
  },

  async getCashBookVoucher(id: number | string) {
    try {
      if (isOfflineOperatingMode()) throw new Error('AMS_OFFLINE_MODE');
      const res = await authFetch(`/api/cash-book/vouchers/${id}`);
      const data = await res.json();
      if (res.ok && data.success) return data;
    } catch {
      // Offline fallback
    }
    const allVouchers = await offlineStorage.getAll<any>('cash_book');
    const found = allVouchers.find(
      (v) => String(v.id) === String(id) || String(v.client_tx_id) === String(id)
    );
    if (found) {
      return { success: true, offline: true, voucher: found };
    }
    throw new Error('Cash Book voucher details not found locally');
  },

  async createCashBookVoucher(payload: any) {
    try {
      const res = await authFetch('/api/cash-book/vouchers', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      if (res.ok && data.success) {
        if (data.voucher) {
          await offlineStorage.put('cash_book', {
            ...data.voucher,
            client_tx_id: data.voucher.client_tx_id || `CB-${data.voucher.id}`,
          });
        }
        return data;
      }
      if (res.status >= 400 && res.status < 500 && data.error) {
        throw new Error(data.error);
      }
    } catch (err: any) {
      if (!isOfflineNetworkError(err)) {
        throw err;
      }
      // Offline fallback
    }

    const offlineRes = await offlineSyncManager.queueOfflineCashBookVoucher(payload);
    return {
      success: true,
      offline: true,
      voucher: offlineRes.voucher,
      message: `Voucher #${offlineRes.voucher_number} saved locally (Offline Mode). Synchronization runs only on Super Admin Manual Sync.`,
    };
  },

  async updateCashBookVoucher(id: number | string, payload: any) {
    try {
      const res = await authFetch(`/api/cash-book/vouchers/${id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      if (res.ok && data.success) {
        if (data.voucher) {
          await offlineStorage.put('cash_book', {
            ...data.voucher,
            client_tx_id: data.voucher.client_tx_id || `CB-${data.voucher.id}`,
          });
        }
        return data;
      }
      if (res.status >= 400 && res.status < 500 && data.error) {
        throw new Error(data.error);
      }
    } catch (err: any) {
      if (err?.message && !err.message.includes('Failed to fetch') && !err.message.includes('NetworkError')) {
        throw err;
      }
    }

    const allVouchers = await offlineStorage.getAll<any>('cash_book');
    const existing = allVouchers.find(
      (v) => String(v.id) === String(id) || String(v.client_tx_id) === String(id)
    );
    const updated = {
      ...(existing || {}),
      ...payload,
      id,
      client_tx_id: existing?.client_tx_id || `CB-${id}`,
      sync_status: 'pending_sync',
      updated_at: new Date().toISOString(),
    };
    await offlineStorage.put('cash_book', updated);
    return {
      success: true,
      offline: true,
      voucher: updated,
      message: `Voucher #${updated.voucher_number || id} updated locally (Offline Mode).`,
    };
  },

  async deleteCashBookVoucher(id: number) {
    const res = await authFetch(`/api/cash-book/vouchers/${id}`, {
      method: 'DELETE',
    });
    const data = await res.json();
    if (!res.ok || !data.success) {
      throw new Error(data.error || 'Failed to cancel Cash Book voucher');
    }
    return data;
  },

  async getCashBookBreakdown(params?: { startDate?: string; endDate?: string }) {
    const query = new URLSearchParams();
    if (params?.startDate) query.append('startDate', params.startDate);
    if (params?.endDate) query.append('endDate', params.endDate);
    try {
      if (isOfflineOperatingMode()) throw new Error('AMS_OFFLINE_MODE');
      const res = await authFetch(`/api/cash-book/reports/breakdown?${query.toString()}`);
      const data = await res.json();
      if (res.ok && data.success) {
        await offlineStorage.cacheApiData(`cash_book_breakdown_${query.toString()}`, data);
        return data;
      }
    } catch {
      // Offline fallback
    }
    const cached = await offlineStorage.getCachedApiData<any>(`cash_book_breakdown_${query.toString()}`);
    if (cached) return { ...cached, offline: true };
    const vouchers = await offlineStorage.getAll<any>('cash_book');
    return {
      success: true,
      offline: true,
      customerReceipts: vouchers.filter((v) => v.transaction_category === 'Customer Receipt'),
      supplierPayments: vouchers.filter((v) => v.transaction_category === 'Supplier Payment'),
      expensesByHead: [],
      contraEntries: vouchers.filter((v) => v.transaction_type === 'Contra'),
      dailyBook: vouchers,
    };
  },

  async getCashBookAuditHistory(params?: { voucherNumber?: string; limit?: number }) {
    const query = new URLSearchParams();
    if (params?.voucherNumber) query.append('voucherNumber', params.voucherNumber);
    if (params?.limit) query.append('limit', String(params.limit));
    try {
      if (isOfflineOperatingMode()) throw new Error('AMS_OFFLINE_MODE');
      const res = await authFetch(`/api/cash-book/audit-history?${query.toString()}`);
      const data = await res.json();
      if (res.ok && data.success) return data;
    } catch {
      // Offline fallback
    }
    return { success: true, offline: true, logs: [] };
  },

  // ==========================================================================
  // SUPPLY & DISTRIBUTION MANAGEMENT SYSTEM
  // ==========================================================================

  async getSupplyNextNumbers() {
    try {
      const res = await authFetch('/api/supply/next-numbers');
      const data = await res.json();
      if (res.ok && data.success) return data;
    } catch {
      // Offline fallback
    }
    const suffix = Date.now().toString().slice(-4);
    return {
      success: true,
      offline: true,
      nextOrderFormNumber: `OF-OFF-${suffix}`,
      nextBookingNumber: `BK-OFF-${suffix}`,
      nextSupplyNumber: `SUP-OFF-${suffix}`,
      nextDispatchNumber: `DSP-OFF-${suffix}`,
      nextReturnNumber: `SRT-OFF-${suffix}`,
      nextRecoveryNumber: `RCV-OFF-${suffix}`,
    };
  },

  async getSupplyDashboard(date?: string) {
    const q = date ? `?date=${encodeURIComponent(date)}` : '';
    try {
      const res = await authFetch(`/api/supply/dashboard${q}`);
      const data = await res.json();
      if (res.ok && data.success) {
        await offlineStorage.cacheApiData('supply_dashboard', data);
        return data;
      }
    } catch {
      // Offline fallback
    }
    const cached = await offlineStorage.getCachedApiData<any>('supply_dashboard');
    if (cached) return { ...cached, offline: true };
    return { success: true, offline: true, kpis: {}, recentBookings: [], recentSupplies: [] };
  },

  async getSupplySalesmen(params?: { q?: string; status?: string }) {
    const q = new URLSearchParams();
    if (params?.q) q.set('q', params.q);
    if (params?.status) q.set('status', params.status);
    try {
      const res = await authFetch(`/api/supply/salesmen?${q.toString()}`);
      const data = await res.json();
      if (res.ok && data.success) {
        await offlineStorage.cacheApiData('supply_salesmen', data);
        return data;
      }
    } catch {
      // Offline fallback
    }
    const cached = await offlineStorage.getCachedApiData<any>('supply_salesmen');
    if (cached) return { ...cached, offline: true };
    const localSalesmen = await offlineStorage.getAll<any>('salesmen');
    return { success: true, offline: true, salesmen: localSalesmen, data: localSalesmen };
  },

  async saveSupplySalesman(payload: Record<string, unknown>, id?: number) {
    const res = await authFetch(id ? `/api/supply/salesmen/${id}` : '/api/supply/salesmen', {
      method: id ? 'PUT' : 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = await res.json();
    if (!res.ok || !data.success) throw new Error(data.error || 'Failed to save salesman');
    return data;
  },

  async updateSupplySalesmanStatus(id: number, status: 'Active' | 'Inactive') {
    const res = await authFetch(`/api/supply/salesmen/${id}/status`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status }),
    });
    const data = await res.json();
    if (!res.ok || !data.success) throw new Error(data.error || 'Failed to update salesman status');
    return data;
  },

  async deleteSupplySalesman(id: number) {
    const res = await authFetch(`/api/supply/salesmen/${id}`, {
      method: 'DELETE',
    });
    const data = await res.json();
    if (!res.ok || !data.success) throw new Error(data.error || 'Failed to delete salesman');
    return data;
  },

  async getSupplyTowns() {
    try {
      const res = await authFetch('/api/supply/towns');
      const data = await res.json();
      if (res.ok && data.success) {
        await offlineStorage.cacheApiData('supply_towns', data);
        return data;
      }
    } catch {
      // Offline fallback
    }
    const cached = await offlineStorage.getCachedApiData<any>('supply_towns');
    if (cached) return { ...cached, offline: true };
    const snap = await offlineStorage.getCachedApiData<any>('supply_snapshot');
    return {
      success: true,
      offline: true,
      towns: snap?.towns || [],
      areas: snap?.areas || [],
    };
  },

  async saveSupplyTown(payload: Record<string, unknown>, id?: number) {
    const res = await authFetch(id ? `/api/supply/towns/${id}` : '/api/supply/towns', {
      method: id ? 'PUT' : 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = await res.json();
    if (!res.ok || !data.success) throw new Error(data.error || 'Failed to save Town');
    return data;
  },

  async createSupplyArea(payload: Record<string, unknown>) {
    const res = await authFetch('/api/supply/areas', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = await res.json();
    if (!res.ok || !data.success) throw new Error(data.error || 'Failed to create Area');
    return data;
  },

  async assignPartyTerritory(payload: Record<string, unknown>) {
    const res = await authFetch('/api/supply/assign-party', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = await res.json();
    if (!res.ok || !data.success) throw new Error(data.error || 'Failed to assign Party to Town/Area');
    return data;
  },

  async getSupplyOrderFormCatalog(params?: { company?: string; q?: string }) {
    const q = new URLSearchParams();
    if (params?.company) q.set('company', params.company);
    if (params?.q) q.set('q', params.q);
    try {
      const res = await authFetch(`/api/supply/order-forms/catalog?${q.toString()}`);
      const data = await res.json();
      if (res.ok && data.success) {
        await offlineStorage.cacheApiData(`supply_catalog_${q.toString()}`, data);
        return data;
      }
    } catch {
      // Offline fallback
    }
    const cached = await offlineStorage.getCachedApiData<any>(`supply_catalog_${q.toString()}`);
    if (cached) return { ...cached, offline: true };
    const items = await offlineStorage.getAll<any>('items');
    return { success: true, offline: true, items, companies: [] };
  },

  async getSupplyOrderForms(params?: Record<string, string | number | undefined>) {
    const q = new URLSearchParams();
    if (params) {
      Object.entries(params).forEach(([k, v]) => {
        if (v !== undefined && v !== '') q.set(k, String(v));
      });
    }
    try {
      const res = await authFetch(`/api/supply/order-forms?${q.toString()}`);
      const data = await res.json();
      if (res.ok && data.success) {
        await offlineStorage.cacheApiData('supply_order_forms', data);
        return data;
      }
    } catch {
      // Offline fallback
    }
    const cached = await offlineStorage.getCachedApiData<any>('supply_order_forms');
    if (cached) return { ...cached, offline: true };
    return { success: true, offline: true, orderForms: [], data: [] };
  },

  async saveSupplyOrderForm(payload: Record<string, unknown>, id?: number) {
    const res = await authFetch(id ? `/api/supply/order-forms/${id}` : '/api/supply/order-forms', {
      method: id ? 'PUT' : 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = await res.json();
    if (!res.ok || !data.success) throw new Error(data.error || 'Failed to save Order Form');
    return data;
  },

  async convertOrderFormToBooking(id: number, payload: Record<string, unknown>) {
    const res = await authFetch(`/api/supply/order-forms/${id}/convert-to-booking`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = await res.json();
    if (!res.ok || !data.success) throw new Error(data.error || 'Failed to convert Order Form to Booking');
    return data;
  },

  async getSupplyBookings(params?: Record<string, string | number | boolean | undefined>) {
    const q = new URLSearchParams();
    if (params) {
      Object.entries(params).forEach(([k, v]) => {
        if (v !== undefined && v !== '') q.set(k, String(v));
      });
    }
    try {
      const res = await authFetch(`/api/supply/bookings?${q.toString()}`);
      const data = await res.json();
      if (res.ok && data.success) {
        await offlineStorage.cacheApiData('supply_bookings', data);
        return data;
      }
    } catch {
      // Offline fallback
    }
    const cached = await offlineStorage.getCachedApiData<any>('supply_bookings');
    if (cached) return { ...cached, offline: true };
    const snap = await offlineStorage.getCachedApiData<any>('supply_snapshot');
    return { success: true, offline: true, bookings: snap?.bookings || [], data: snap?.bookings || [] };
  },

  async saveSupplyBooking(payload: Record<string, unknown>, id?: number) {
    try {
      const res = await authFetch(id ? `/api/supply/bookings/${id}` : '/api/supply/bookings', {
        method: id ? 'PUT' : 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      if (res.ok && data.success) return data;
      if (res.status >= 400 && res.status < 500 && data.error) throw new Error(data.error);
    } catch (err: any) {
      if (err?.message && !err.message.includes('Failed to fetch') && !err.message.includes('NetworkError')) {
        throw err;
      }
    }
    const clientTxId = `BK-OFF-${Date.now()}`;
    const bookingRecord = { id: id || Date.now(), booking_number: clientTxId, ...payload, status: 'Confirmed' };
    await offlineStorage.enqueueSync({
      client_tx_id: clientTxId,
      device_id: getClientDeviceId(),
      action: 'CREATE_VOUCHER',
      entity: 'vouchers',
      local_id: clientTxId,
      payload: bookingRecord,
      created_at: new Date().toISOString(),
    });
    return { success: true, offline: true, booking: bookingRecord, message: 'Order Booking saved locally (Offline Mode).' };
  },

  async getTownPendingBookings(params: { town_id?: number; town_name?: string; salesman_id?: number; area_id?: number }) {
    const q = new URLSearchParams();
    if (params.town_id) q.set('town_id', String(params.town_id));
    if (params.town_name) q.set('town_name', params.town_name);
    if (params.salesman_id) q.set('salesman_id', String(params.salesman_id));
    if (params.area_id) q.set('area_id', String(params.area_id));
    const res = await authFetch(`/api/supply/town-pending-bookings?${q.toString()}`);
    const data = await res.json();
    if (!res.ok || !data.success) throw new Error(data.error || 'Failed to load pending bookings for Town');
    return data;
  },

  async getTownSupplies(params?: Record<string, string | number | undefined>) {
    const q = new URLSearchParams();
    if (params) {
      Object.entries(params).forEach(([k, v]) => {
        if (v !== undefined && v !== '') q.set(k, String(v));
      });
    }
    const res = await authFetch(`/api/supply/supplies?${q.toString()}`);
    const data = await res.json();
    if (!res.ok || !data.success) throw new Error(data.error || 'Failed to load Town Supplies');
    return data;
  },

  async createTownSupply(payload: Record<string, unknown>) {
    const res = await authFetch('/api/supply/supplies', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = await res.json();
    if (!res.ok || !data.success) throw new Error(data.error || 'Failed to create Town Supply');
    return data;
  },

  async packTownSupply(id: number, payload: Record<string, unknown>) {
    const res = await authFetch(`/api/supply/supplies/${id}/pack`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = await res.json();
    if (!res.ok || !data.success) throw new Error(data.error || 'Failed to update packing');
    return data;
  },

  async getSupplyDispatches(params?: Record<string, string | number | undefined>) {
    const q = new URLSearchParams();
    if (params) {
      Object.entries(params).forEach(([k, v]) => {
        if (v !== undefined && v !== '') q.set(k, String(v));
      });
    }
    const res = await authFetch(`/api/supply/dispatches?${q.toString()}`);
    const data = await res.json();
    if (!res.ok || !data.success) throw new Error(data.error || 'Failed to load Dispatches');
    return data;
  },

  async createSupplyDispatch(payload: Record<string, unknown>) {
    const res = await authFetch('/api/supply/dispatches', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = await res.json();
    if (!res.ok || !data.success) throw new Error(data.error || 'Failed to dispatch supply');
    return data;
  },

  async updateDispatchDeliveryStatus(id: number, payload: { delivery_status: string; party_supply_id?: number }) {
    const res = await authFetch(`/api/supply/dispatches/${id}/delivery`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = await res.json();
    if (!res.ok || !data.success) throw new Error(data.error || 'Failed to update delivery status');
    return data;
  },

  async getSupplyReturns(params?: Record<string, string | number | undefined>) {
    const q = new URLSearchParams();
    if (params) {
      Object.entries(params).forEach(([k, v]) => {
        if (v !== undefined && v !== '') q.set(k, String(v));
      });
    }
    const res = await authFetch(`/api/supply/returns?${q.toString()}`);
    const data = await res.json();
    if (!res.ok || !data.success) throw new Error(data.error || 'Failed to load Salesman Returns');
    return data;
  },

  async createSupplyReturn(payload: Record<string, unknown>) {
    const res = await authFetch('/api/supply/returns', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = await res.json();
    if (!res.ok || !data.success) throw new Error(data.error || 'Failed to record Salesman Return');
    return data;
  },

  async finalizeSupplyBilling(townSupplyId: number, payload: Record<string, unknown>) {
    const res = await authFetch(`/api/supply/supplies/${townSupplyId}/finalize-billing`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = await res.json();
    if (!res.ok || !data.success) throw new Error(data.error || 'Failed to finalize billing');
    return data;
  },

  async getSupplyRecoveries(params?: Record<string, string | number | boolean | undefined>) {
    const q = new URLSearchParams();
    if (params) {
      Object.entries(params).forEach(([k, v]) => {
        if (v !== undefined && v !== '') q.set(k, String(v));
      });
    }
    const res = await authFetch(`/api/supply/recoveries?${q.toString()}`);
    const data = await res.json();
    if (!res.ok || !data.success) throw new Error(data.error || 'Failed to load Recoveries');
    return data;
  },

  async createSupplyRecovery(payload: Record<string, unknown>) {
    const res = await authFetch('/api/supply/recoveries', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = await res.json();
    if (!res.ok || !data.success) throw new Error(data.error || 'Failed to post Recovery');
    return data;
  },

  async getSupplyRecoveryReports(params: {
    type: 'party-wise' | 'town-wise' | 'supply-wise';
    from_date?: string;
    to_date?: string;
    salesman_id?: number;
    town_id?: number;
    party_account_id?: number;
    supply_number?: string;
  }) {
    const q = new URLSearchParams();
    Object.entries(params).forEach(([k, v]) => {
      if (v !== undefined && v !== '') q.set(k, String(v));
    });
    const res = await authFetch(`/api/supply/recovery-reports?${q.toString()}`);
    const data = await res.json();
    if (!res.ok || !data.success) throw new Error(data.error || 'Failed to load Recovery Report');
    return data;
  },

  async previewSalesmanSettlement(params: { salesman_id: number; from_date?: string; to_date?: string }) {
    const q = new URLSearchParams();
    q.set('salesman_id', String(params.salesman_id));
    if (params.from_date) q.set('from_date', params.from_date);
    if (params.to_date) q.set('to_date', params.to_date);
    const res = await authFetch(`/api/supply/settlements/preview?${q.toString()}`);
    const data = await res.json();
    if (!res.ok || !data.success) throw new Error(data.error || 'Failed to preview Salesman Settlement');
    return data;
  },

  async getSalesmanSettlements(salesmanId?: number) {
    const q = salesmanId ? `?salesman_id=${salesmanId}` : '';
    const res = await authFetch(`/api/supply/settlements${q}`);
    const data = await res.json();
    if (!res.ok || !data.success) throw new Error(data.error || 'Failed to load Settlements');
    return data;
  },

  async createSalesmanSettlement(payload: Record<string, unknown>) {
    const res = await authFetch('/api/supply/settlements', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = await res.json();
    if (!res.ok || !data.success) throw new Error(data.error || 'Failed to save Salesman Settlement');
    return data;
  },

  async getSupplyDistributionReport(
    category: string,
    reportKey: string,
    params?: Record<string, string | number | undefined>
  ) {
    const q = new URLSearchParams();
    if (params) {
      Object.entries(params).forEach(([k, v]) => {
        if (v !== undefined && v !== '') q.set(k, String(v));
      });
    }
    const res = await authFetch(`/api/supply/reports/${category}/${reportKey}?${q.toString()}`);
    const data = await res.json();
    if (!res.ok || !data.success) throw new Error(data.error || 'Failed to load distribution report');
    return data;
  },

  // =========================================================================
  // CLOSING & FINANCIAL PERIOD MANAGEMENT MODULE
  // =========================================================================

  async getClosingOverview() {
    const res = await authFetch('/api/closing/overview');
    const data = await res.json();
    if (!res.ok || !data.success) throw new Error(data.error || 'Failed to load Closing Overview');
    return data;
  },

  async previewDailyClosing(date: string) {
    const q = new URLSearchParams({ date });
    const res = await authFetch(`/api/closing/daily/preview?${q.toString()}`);
    const data = await res.json();
    if (!res.ok || !data.success) throw new Error(data.error || 'Failed to preview Daily Closing');
    return data;
  },

  async executeDailyClosing(payload: {
    date: string;
    actual_physical_cash: number;
    discrepancy_explanation?: string;
    cash_discrepancy_reason?: string;
    post_discrepancy_adjustment?: boolean;
    notes?: string;
  }) {
    const body = {
      ...payload,
      discrepancy_explanation:
        payload.discrepancy_explanation ?? payload.cash_discrepancy_reason ?? '',
    };
    const res = await authFetch('/api/closing/daily/execute', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = await res.json();
    if (!res.ok || !data.success) throw new Error(data.error || 'Failed to execute Daily Closing');
    return data;
  },

  async previewMonthlyClosing(params: {
    month?: string;
    startDate?: string;
    endDate?: string;
    start_date?: string;
    end_date?: string;
    periodName?: string;
  }) {
    const q = new URLSearchParams();
    if (params.month) q.set('month', params.month);
    if (params.startDate || params.start_date) q.set('startDate', (params.startDate || params.start_date)!);
    if (params.endDate || params.end_date) q.set('endDate', (params.endDate || params.end_date)!);
    if (params.periodName) q.set('periodName', params.periodName);
    const res = await authFetch(`/api/closing/monthly/preview?${q.toString()}`);
    const data = await res.json();
    if (!res.ok || !data.success) throw new Error(data.error || 'Failed to preview Monthly Closing');
    return data;
  },

  async executeMonthlyClosing(payload: {
    month?: string;
    start_date?: string;
    end_date?: string;
    period_name?: string;
    costing_method?: string;
    lock_period?: boolean;
    notes?: string;
  }) {
    const res = await authFetch('/api/closing/monthly/execute', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = await res.json();
    if (!res.ok || !data.success) throw new Error(data.error || 'Failed to execute Monthly Closing');
    return data;
  },

  async previewStockClosing(params: {
    startDate?: string;
    endDate?: string;
    start_date?: string;
    end_date?: string;
    costing_method?: string;
  }) {
    const q = new URLSearchParams();
    if (params.startDate || params.start_date) q.set('startDate', (params.startDate || params.start_date)!);
    if (params.endDate || params.end_date) q.set('endDate', (params.endDate || params.end_date)!);
    const res = await authFetch(`/api/closing/stock/preview?${q.toString()}`);
    const data = await res.json();
    if (!res.ok || !data.success) throw new Error(data.error || 'Failed to preview Stock Closing');
    return data;
  },

  async executeStockClosing(payload: {
    start_date: string;
    end_date: string;
    costing_method?: string;
    period_name?: string;
    notes?: string;
  }) {
    const res = await authFetch('/api/closing/stock/execute', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = await res.json();
    if (!res.ok || !data.success) throw new Error(data.error || 'Failed to execute Stock Closing');
    return data;
  },

  async previewYearlyClosing(params?: {
    startDate?: string;
    endDate?: string;
    start_date?: string;
    end_date?: string;
    costing_method?: string;
    periodName?: string;
  }) {
    const q = new URLSearchParams();
    if (params?.startDate || params?.start_date) q.set('startDate', (params.startDate || params.start_date)!);
    if (params?.endDate || params?.end_date) q.set('endDate', (params.endDate || params.end_date)!);
    if (params?.periodName) q.set('periodName', params.periodName);
    const res = await authFetch(`/api/closing/yearly/preview?${q.toString()}`);
    const data = await res.json();
    if (!res.ok || !data.success) throw new Error(data.error || 'Failed to preview Yearly Closing');
    return data;
  },

  async executeYearlyClosing(payload: {
    start_date: string;
    end_date: string;
    costing_method?: string;
    period_name?: string;
    lock_period?: boolean;
    advance_financial_year?: boolean;
    advance_financial_year_dates?: boolean;
    notes?: string;
  }) {
    const body = {
      ...payload,
      advance_financial_year_dates:
        payload.advance_financial_year_dates ?? payload.advance_financial_year ?? true,
    };
    const res = await authFetch('/api/closing/yearly/execute', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = await res.json();
    if (!res.ok || !data.success) throw new Error(data.error || 'Failed to execute Yearly Closing');
    return data;
  },

  async updateFinancialYearConfig(payload: {
    current_financial_year_start?: string;
    current_financial_year_end?: string;
    start_date?: string;
    end_date?: string;
    costing_method?: string;
  }) {
    const body = {
      current_financial_year_start:
        payload.current_financial_year_start || payload.start_date || '2025-07-01',
      current_financial_year_end:
        payload.current_financial_year_end || payload.end_date || '2026-06-30',
      costing_method: payload.costing_method || 'Weighted Average / FIFO',
    };
    const res = await authFetch('/api/closing/financial-year-config', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = await res.json();
    if (!res.ok || !data.success) throw new Error(data.error || 'Failed to update Financial Year configuration');
    return data;
  },

  async getClosingHistory(params?: {
    closingType?: string;
    closing_type?: string;
    status?: string;
    startDate?: string;
    endDate?: string;
    start_date?: string;
    end_date?: string;
    q?: string;
    search?: string;
  }) {
    const q = new URLSearchParams();
    if (params?.closingType || params?.closing_type) {
      q.set('closingType', (params.closingType || params.closing_type)!);
    }
    if (params?.status) q.set('status', params.status);
    if (params?.startDate || params?.start_date) {
      q.set('startDate', (params.startDate || params.start_date)!);
    }
    if (params?.endDate || params?.end_date) {
      q.set('endDate', (params.endDate || params.end_date)!);
    }
    if (params?.q || params?.search) {
      q.set('q', (params.q || params.search)!);
    }
    const res = await authFetch(`/api/closing/history?${q.toString()}`);
    const data = await res.json();
    if (!res.ok || !data.success) throw new Error(data.error || 'Failed to load Closing History');
    return data;
  },

  async getClosingDetailById(id: number) {
    const res = await authFetch(`/api/closing/history/${id}`);
    const data = await res.json();
    if (!res.ok || !data.success) throw new Error(data.error || 'Failed to load Closing Detail');
    return data;
  },

  async reopenClosedPeriod(id: number, reason: string) {
    const res = await authFetch(`/api/closing/${id}/reopen`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reason }),
    });
    const data = await res.json();
    if (!res.ok || !data.success) throw new Error(data.error || 'Failed to reopen closed period');
    return data;
  },

  /**
   * Unified Invoice Lookup Module (Sales & Purchase + Item Master criteria)
   */
  async lookupInvoices(params: {
    scope?: 'sales' | 'purchase' | 'all';
    invoiceNumber?: string;
    invoiceDate?: string;
    startDate?: string;
    endDate?: string;
    customerName?: string;
    supplierName?: string;
    buyerName?: string;
    itemCode?: string;
    itemName?: string;
    barcode?: string;
    companyName?: string;
    genericName?: string;
    category?: string;
    packing?: string;
    rackNumber?: string;
    sortBy?: 'invoice_date' | 'invoice_number';
    sortOrder?: 'asc' | 'desc';
    limit?: number;
  }) {
    const q = new URLSearchParams();
    Object.entries(params).forEach(([key, val]) => {
      if (val !== undefined && val !== null && String(val).trim() !== '') {
        q.set(key, String(val).trim());
      }
    });

    try {
      const res = await authFetch(`/api/lookup/invoices?${q.toString()}`);
      const data = await res.json();
      if (res.ok && data.success) {
        return data;
      }
      if (res.status === 403) {
        throw new Error(data.error || 'Access denied');
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('Access denied')) throw err;
    }

    // Offline IndexedDB fallback with single-invoice deduplication
    const [salesRows, purchaseRows, itemsRows] = await Promise.all([
      offlineStorage.getAll<any>('sales').catch(() => []),
      offlineStorage.getAll<any>('purchases').catch(() => []),
      offlineStorage.getAll<any>('items').catch(() => []),
    ]);

    const itemById = new Map<number, any>();
    for (const it of itemsRows) {
      itemById.set(Number(it.id), it);
    }

    const norm = (v: unknown) => String(v ?? '').trim().toLowerCase();
    const scope = params.scope || 'all';
    const fInvNo = norm(params.invoiceNumber);
    const fInvDate = norm(params.invoiceDate);
    const fStartDate = norm(params.startDate);
    const fEndDate = norm(params.endDate);
    const fCustomer = norm(params.customerName);
    const fSupplier = norm(params.supplierName);
    const fBuyer = norm(params.buyerName);

    const fItemCode = norm(params.itemCode);
    const fItemName = norm(params.itemName);
    const fBarcode = norm(params.barcode);
    const fCompany = norm(params.companyName);
    const fGeneric = norm(params.genericName);
    const fCategory = norm(params.category);
    const fPacking = norm(params.packing);
    const fRack = norm(params.rackNumber);

    const hasItemCriteria = Boolean(
      fItemCode || fItemName || fBarcode || fCompany || fGeneric || fCategory || fPacking || fRack
    );

    const lineMatches = (line: any): boolean => {
      const master = itemById.get(Number(line.item_id || 0)) || {};
      const code = norm(line.item_code || master.item_code);
      const name = norm(line.item_name || master.item_name);
      const barcode = norm(master.barcode);
      const company = norm(line.company_name || master.company_name);
      const generic = norm(master.generic_name);
      const category = norm(master.category);
      const packing = norm(line.packing || master.packing);
      const rack = norm(master.rack_number);

      if (fItemCode && !code.includes(fItemCode)) return false;
      if (fItemName && !name.includes(fItemName)) return false;
      if (fBarcode && !barcode.includes(fBarcode)) return false;
      if (fCompany && !company.includes(fCompany)) return false;
      if (fGeneric && !generic.includes(fGeneric)) return false;
      if (fCategory && !category.includes(fCategory)) return false;
      if (fPacking && !packing.includes(fPacking)) return false;
      if (fRack && !rack.includes(fRack)) return false;
      return true;
    };

    const results: any[] = [];

    if ((scope === 'all' || scope === 'sales') && !fSupplier) {
      for (const s of salesRows) {
        const invNo = String(s.invoice_number || '');
        const invDate = String(s.invoice_date || '').slice(0, 10);
        const custName = String(s.customer_name || '');
        const bName = String(s.buyer_name || '');
        if (fInvNo && !invNo.toLowerCase().includes(fInvNo)) continue;
        if (fInvDate && invDate !== fInvDate) continue;
        if (fStartDate && invDate < fStartDate) continue;
        if (fEndDate && invDate > fEndDate) continue;
        if (fCustomer && !custName.toLowerCase().includes(fCustomer)) continue;
        if (fBuyer && !bName.toLowerCase().includes(fBuyer)) continue;

        const lines = Array.isArray(s.items) ? s.items : Array.isArray(s.lines) ? s.lines : [];
        const matchedLines = hasItemCriteria ? lines.filter(lineMatches) : lines;
        if (hasItemCriteria && matchedLines.length === 0) continue;

        const rep = matchedLines[0] || {};
        const repMaster = itemById.get(Number(rep.item_id || 0)) || {};
        const qtySum = matchedLines.reduce((acc: number, l: any) => acc + Number(l.quantity || 0), 0);

        results.push({
          uid: `sale-${s.id}`,
          invoice_id: Number(s.server_id || s.id),
          invoice_type: 'Sales',
          invoice_number: invNo,
          invoice_date: invDate,
          party_name: custName,
          buyer_name: bName,
          item_code: String(rep.item_code || repMaster.item_code || ''),
          item_name: String(rep.item_name || repMaster.item_name || ''),
          company_name: String(rep.company_name || repMaster.company_name || ''),
          quantity: Math.round((qtySum + Number.EPSILON) * 100) / 100,
          invoice_total: Number(s.net_total || 0),
          paid_amount: Number(s.paid_amount ?? 0),
          payment_mode: String(s.payment_mode || ''),
          status: String(s.status || ''),
          matched_item_count: matchedLines.length,
          total_item_count: lines.length,
        });
      }
    }

    if ((scope === 'all' || scope === 'purchase') && !fCustomer && !fBuyer) {
      for (const p of purchaseRows) {
        const invNo = String(p.bill_number || p.invoice_number || '');
        const supInvNo = String(p.supplier_invoice_number || '');
        const invDate = String(p.bill_date || p.invoice_date || '').slice(0, 10);
        const supName = String(p.supplier_name || '');
        if (
          fInvNo &&
          !invNo.toLowerCase().includes(fInvNo) &&
          !supInvNo.toLowerCase().includes(fInvNo)
        ) {
          continue;
        }
        if (fInvDate && invDate !== fInvDate) continue;
        if (fStartDate && invDate < fStartDate) continue;
        if (fEndDate && invDate > fEndDate) continue;
        if (fSupplier && !supName.toLowerCase().includes(fSupplier)) continue;

        const lines = Array.isArray(p.items) ? p.items : [];
        const matchedLines = hasItemCriteria ? lines.filter(lineMatches) : lines;
        if (hasItemCriteria && matchedLines.length === 0) continue;

        const rep = matchedLines[0] || {};
        const repMaster = itemById.get(Number(rep.item_id || 0)) || {};
        const qtySum = matchedLines.reduce((acc: number, l: any) => acc + Number(l.quantity || 0), 0);

        results.push({
          uid: `purchase-${p.id}`,
          invoice_id: Number(p.server_id || p.id),
          invoice_type: 'Purchase',
          invoice_number: invNo,
          invoice_date: invDate,
          party_name: supName,
          buyer_name: '',
          supplier_invoice_number: supInvNo,
          item_code: String(rep.item_code || repMaster.item_code || ''),
          item_name: String(rep.item_name || repMaster.item_name || ''),
          company_name: String(rep.company_name || repMaster.company_name || ''),
          quantity: Math.round((qtySum + Number.EPSILON) * 100) / 100,
          invoice_total: Number(p.net_total || 0),
          paid_amount: Number(p.paid_amount ?? 0),
          payment_mode: String(p.payment_mode || ''),
          status: String(p.status || ''),
          matched_item_count: matchedLines.length,
          total_item_count: lines.length,
        });
      }
    }

    const sortBy = params.sortBy === 'invoice_number' ? 'invoice_number' : 'invoice_date';
    const dir = params.sortOrder === 'asc' ? 1 : -1;
    results.sort((a, b) => {
      if (sortBy === 'invoice_number') {
        const cmp = String(a.invoice_number || '').localeCompare(String(b.invoice_number || ''), undefined, {
          numeric: true,
          sensitivity: 'base',
        });
        if (cmp !== 0) return cmp * dir;
      } else {
        const cmp = String(a.invoice_date || '').localeCompare(String(b.invoice_date || ''));
        if (cmp !== 0) return cmp * dir;
      }
      return Number(b.invoice_id || 0) - Number(a.invoice_id || 0);
    });

    const limit = Math.min(1000, Math.max(10, Number(params.limit || 300)));
    return {
      success: true,
      offline: true,
      count: Math.min(results.length, limit),
      totalCount: results.length,
      data: results.slice(0, limit),
    };
  },

  /**
   * Custom Excel Export Templates (Sales & Purchase) — Database + Local Storage Fallback
   */
  async getExcelExportTemplates(moduleType?: 'SALES' | 'PURCHASE'): Promise<{
    success: boolean;
    templates: Array<{
      id: number;
      module_type: 'SALES' | 'PURCHASE';
      template_name: string;
      fields: string[];
      is_default: boolean;
      created_by?: string;
      updated_at?: string;
    }>;
  }> {
    const query = moduleType ? `?module=${encodeURIComponent(moduleType)}` : '';
    try {
      const res = await authFetch(`/api/system/export-templates${query}`);
      const data = await res.json();
      if (res.ok && data.success && Array.isArray(data.templates)) {
        offlineStorage
          .cacheApiData(`excel_export_templates_${moduleType || 'ALL'}`, data.templates)
          .catch(() => {});
        return data;
      }
    } catch {
      // Offline fallback below
    }
    const cached =
      (await offlineStorage.getCachedApiData<any[]>(
        `excel_export_templates_${moduleType || 'ALL'}`
      )) || [];
    return { success: true, templates: cached };
  },

  async saveExcelExportTemplate(payload: {
    module_type: 'SALES' | 'PURCHASE';
    template_name: string;
    fields: string[];
    is_default?: boolean;
    overwrite?: boolean;
  }): Promise<{
    success: boolean;
    id?: number;
    exists?: boolean;
    existingId?: number;
    message?: string;
    error?: string;
  }> {
    const res = await authFetch('/api/system/export-templates', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = await res.json();
    if (res.status === 409 && data.exists) {
      return data;
    }
    if (!res.ok || !data.success) {
      throw new Error(data.error || 'Failed to save Excel export template.');
    }
    return data;
  },

  async updateExcelExportTemplate(
    id: number,
    payload: {
      template_name?: string;
      fields?: string[];
      is_default?: boolean;
    }
  ): Promise<{ success: boolean; id?: number; message?: string }> {
    const res = await authFetch(`/api/system/export-templates/${id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = await res.json();
    if (!res.ok || !data.success) {
      throw new Error(data.error || 'Failed to update Excel export template.');
    }
    return data;
  },

  async deleteExcelExportTemplate(id: number): Promise<{ success: boolean; message?: string }> {
    const res = await authFetch(`/api/system/export-templates/${id}`, {
      method: 'DELETE',
    });
    const data = await res.json();
    if (!res.ok || !data.success) {
      throw new Error(data.error || 'Failed to delete Excel export template.');
    }
    return data;
  },

  // ============================================================================
  // PRODUCT & VARIANT PICTURES, VARIANT MANAGEMENT & BARCODES
  // ============================================================================

  async uploadProductImage(payload: {
    dataUrl: string;
    thumbnailDataUrl?: string;
    mimeType?: string;
    fileName?: string;
  }): Promise<{
    success: boolean;
    image: { id: number; image_key: string; image_url: string; thumbnail_url: string };
  }> {
    const res = await authFetch('/api/items/images', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = await res.json();
    if (!res.ok || !data.success) {
      throw new Error(data.error || 'Failed to upload product picture.');
    }
    return data;
  },

  async lookupBarcodeExact(code: string): Promise<{
    success: boolean;
    matched: boolean;
    matchType: 'variant' | 'item' | null;
    item: any | null;
    variant: any | null;
  }> {
    const res = await authFetch(`/api/items/lookup-barcode/${encodeURIComponent(code)}`);
    const data = await res.json();
    if (!res.ok || !data.success) {
      throw new Error(data.error || 'Barcode lookup failed.');
    }
    return data;
  },

  async generateUniqueBarcode(variantCode?: string): Promise<{ success: boolean; barcode: string }> {
    const qs = variantCode ? `?variant_code=${encodeURIComponent(variantCode)}` : '';
    const res = await authFetch(`/api/items/generate-barcode${qs}`);
    const data = await res.json();
    if (!res.ok || !data.success) {
      throw new Error(data.error || 'Failed to generate barcode.');
    }
    return data;
  },

  async getAllVariants(params?: {
    parent_item_id?: number;
    include_inactive?: boolean;
    q?: string;
  }): Promise<{ success: boolean; variants: any[]; count: number }> {
    const qs = new URLSearchParams();
    if (params?.parent_item_id) qs.set('parent_item_id', String(params.parent_item_id));
    if (params?.include_inactive !== undefined) qs.set('include_inactive', String(params.include_inactive));
    if (params?.q) qs.set('q', params.q);
    const query = qs.toString() ? `?${qs.toString()}` : '';
    const res = await authFetch(`/api/items/variants${query}`);
    const data = await res.json();
    if (!res.ok || !data.success) {
      throw new Error(data.error || 'Failed to load variants.');
    }
    return data;
  },

  async getItemVariants(itemId: number, includeInactive = true): Promise<{
    success: boolean;
    parent: any;
    variants: any[];
    nextVariantCode: string;
  }> {
    const res = await authFetch(`/api/items/${itemId}/variants?include_inactive=${includeInactive}`);
    const data = await res.json();
    if (!res.ok || !data.success) {
      throw new Error(data.error || 'Failed to load product variants.');
    }
    return data;
  },

  async getNextVariantCode(itemId: number): Promise<{ success: boolean; next_variant_code: string }> {
    const res = await authFetch(`/api/items/${itemId}/variants/next-code`);
    const data = await res.json();
    if (!res.ok || !data.success) {
      throw new Error(data.error || 'Failed to generate next variant code.');
    }
    return data;
  },

  async createItemVariant(itemId: number, payload: Record<string, any>): Promise<{
    success: boolean;
    variant: any;
    message?: string;
  }> {
    const res = await authFetch(`/api/items/${itemId}/variants`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = await res.json();
    if (!res.ok || !data.success) {
      throw new Error(data.error || 'Failed to create variant.');
    }
    return data;
  },

  async updateItemVariant(variantId: number, payload: Record<string, any>): Promise<{
    success: boolean;
    variant: any;
    message?: string;
  }> {
    const res = await authFetch(`/api/items/variants/${variantId}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = await res.json();
    if (!res.ok || !data.success) {
      throw new Error(data.error || 'Failed to update variant.');
    }
    return data;
  },

  async toggleVariantStatus(variantId: number, status?: 'Active' | 'Inactive'): Promise<{
    success: boolean;
    variant: any;
    message?: string;
  }> {
    const res = await authFetch(`/api/items/variants/${variantId}/status`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(status ? { status } : {}),
    });
    const data = await res.json();
    if (!res.ok || !data.success) {
      throw new Error(data.error || 'Failed to update variant status.');
    }
    return data;
  },

  async addVariantBarcode(
    variantId: number,
    payload: { barcode?: string; barcode_type?: 'manufacturer' | 'generated'; is_primary?: boolean; auto_generate?: boolean }
  ): Promise<{ success: boolean; variant: any; addedBarcode: string }> {
    const res = await authFetch(`/api/items/variants/${variantId}/barcodes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = await res.json();
    if (!res.ok || !data.success) {
      throw new Error(data.error || 'Failed to add barcode.');
    }
    return data;
  },

  async deleteVariantBarcode(variantId: number, barcodeId: number): Promise<{ success: boolean; variant: any }> {
    const res = await authFetch(`/api/items/variants/${variantId}/barcodes/${barcodeId}`, {
      method: 'DELETE',
    });
    const data = await res.json();
    if (!res.ok || !data.success) {
      throw new Error(data.error || 'Failed to remove barcode.');
    }
    return data;
  },

  async getVariantReportOverview(params?: { q?: string; itemId?: number }): Promise<any> {
    const qs = new URLSearchParams();
    if (params?.q) qs.set('q', params.q);
    if (params?.itemId) qs.set('itemId', String(params.itemId));
    const q = qs.toString() ? `?${qs.toString()}` : '';
    const res = await authFetch(`/api/inventory/variant-reports/overview${q}`);
    const data = await res.json();
    if (!res.ok || !data.success) throw new Error(data.error || 'Failed to load variant overview report.');
    return data;
  },

  async getVariantReportHistory(params?: {
    itemId?: number;
    variantId?: number;
    startDate?: string;
    endDate?: string;
  }): Promise<any> {
    const qs = new URLSearchParams();
    if (params?.itemId) qs.set('itemId', String(params.itemId));
    if (params?.variantId) qs.set('variantId', String(params.variantId));
    if (params?.startDate) qs.set('startDate', params.startDate);
    if (params?.endDate) qs.set('endDate', params.endDate);
    const q = qs.toString() ? `?${qs.toString()}` : '';
    const res = await authFetch(`/api/inventory/variant-reports/history${q}`);
    const data = await res.json();
    if (!res.ok || !data.success) throw new Error(data.error || 'Failed to load variant transaction history.');
    return data;
  },

  async getVariantReportLedger(params?: {
    itemId?: number;
    variantId?: number;
    startDate?: string;
    endDate?: string;
  }): Promise<any> {
    const qs = new URLSearchParams();
    if (params?.itemId) qs.set('itemId', String(params.itemId));
    if (params?.variantId) qs.set('variantId', String(params.variantId));
    if (params?.startDate) qs.set('startDate', params.startDate);
    if (params?.endDate) qs.set('endDate', params.endDate);
    const q = qs.toString() ? `?${qs.toString()}` : '';
    const res = await authFetch(`/api/inventory/variant-reports/ledger${q}`);
    const data = await res.json();
    if (!res.ok || !data.success) throw new Error(data.error || 'Failed to load variant stock ledger.');
    return data;
  },

  async getVariantDemandAlerts(days: number = 30): Promise<any> {
    const res = await authFetch(`/api/inventory/variant-reports/demand-alerts?days=${days}`);
    const data = await res.json();
    if (!res.ok || !data.success) throw new Error(data.error || 'Failed to load variant demand & alerts report.');
    return data;
  },

  // =========================================================================
  // SUPER ADMIN OPERATING MODE (ONLINE / OFFLINE) & MANUAL BACKUP + CLOUD SYNC
  // =========================================================================
  async getOperatingModeStatus(): Promise<{ success: boolean; data: import('../types/system').OperatingModeStatus }> {
    const { res, data } = await authFetchRetryHtml('/api/system/operating-mode');
    if (!res.ok || !data.success) {
      throw new Error(data.error || 'Failed to load System Operating Mode status.');
    }
    if (data?.data?.mode) {
      offlineSyncManager.setOperatingMode(data.data.mode);
    }
    return data;
  },

  async switchOperatingMode(payload: {
    mode: 'ONLINE' | 'OFFLINE';
    allowWithPendingOfflineChanges?: boolean;
  }): Promise<import('../types/system').SwitchOperatingModeResponse> {
    const res = await authFetch('/api/system/operating-mode/switch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = await parseJsonSafe(res);
    if (data?.status?.mode) {
      offlineSyncManager.setOperatingMode(data.status.mode);
      if (typeof window !== 'undefined') {
        window.dispatchEvent(
          new CustomEvent('ams-operating-mode-changed', {
            detail: { mode: data.status.mode, status: data.status },
          })
        );
      }
    }
    return data;
  },

  async runBackupAndSyncNow(
    notes?: string,
    customDDriveFolder?: string
  ): Promise<import('../types/system').BackupAndSyncNowResponse> {
    const res = await authFetch('/api/system/backup-and-sync-now', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ notes, customDDriveFolder }),
    });
    const data = await parseJsonSafe(res);
    if (data?.status?.mode && typeof window !== 'undefined') {
      window.dispatchEvent(
        new CustomEvent('ams-operating-mode-changed', {
          detail: { mode: data.status.mode, status: data.status },
        })
      );
    }
    return data;
  },

  async runDDriveBackupNow(payload?: {
    customDDriveFolder?: string;
    notes?: string;
  }): Promise<{
    success: boolean;
    backup: {
      id: number;
      filename: string;
      file_path: string;
      file_size_bytes: number;
      integrity_status: string;
      writtenDirectlyToDDrive: boolean;
      requiresBrowserDDriveSave: boolean;
      dDriveTargetFolder: string;
      dDriveExactFilePath: string;
      dDriveError: string | null;
      sha256: string;
    } | null;
    message: string;
    error: string | null;
    status: import('../types/system').OperatingModeStatus;
  }> {
    const res = await authFetch('/api/system/d-drive-backup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload || {}),
    });
    const data = await parseJsonSafe(res);
    if (data?.status?.mode && typeof window !== 'undefined') {
      window.dispatchEvent(
        new CustomEvent('ams-operating-mode-changed', {
          detail: { mode: data.status.mode, status: data.status },
        })
      );
    }
    return data;
  },

  async confirmDDriveBackupSave(payload: {
    success: boolean;
    savedFilePath: string | null;
    configuredFolder?: string;
    error?: string | null;
  }): Promise<{
    success: boolean;
    status: import('../types/system').OperatingModeStatus;
  }> {
    const res = await authFetch('/api/system/d-drive-backup/confirm', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = await parseJsonSafe(res);
    if (data?.status?.mode && typeof window !== 'undefined') {
      window.dispatchEvent(
        new CustomEvent('ams-operating-mode-changed', {
          detail: { mode: data.status.mode, status: data.status },
        })
      );
    }
    return data;
  },

  async runIndependentCloudSyncNow(): Promise<{
    success: boolean;
    cloudSync: import('../types/system').BackupAndSyncNowResponse['step2CloudSync'];
    conflicts: import('../types/system').SyncConflictRecord[];
    status: import('../types/system').OperatingModeStatus;
  }> {
    const res = await authFetch('/api/system/independent-cloud-sync', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    const data = await parseJsonSafe(res);
    if (data?.status?.mode && typeof window !== 'undefined') {
      window.dispatchEvent(
        new CustomEvent('ams-operating-mode-changed', {
          detail: { mode: data.status.mode, status: data.status },
        })
      );
    }
    return data;
  },

  async getSyncConflicts(status: 'unresolved' | 'resolved' | 'all' = 'unresolved'): Promise<{
    success: boolean;
    conflicts: import('../types/system').SyncConflictRecord[];
    count: number;
  }> {
    const { res, data } = await authFetchRetryHtml(`/api/system/sync-conflicts?status=${encodeURIComponent(status)}`);
    if (!res.ok || !data.success) {
      throw new Error(data.error || 'Failed to load sync conflicts.');
    }
    return data;
  },

  async resolveSyncConflict(
    conflictId: number,
    resolution: 'keep_local' | 'keep_cloud'
  ): Promise<{
    success: boolean;
    message: string;
    unresolvedConflictsCount: number;
    status: import('../types/system').OperatingModeStatus;
  }> {
    const res = await authFetch(`/api/system/sync-conflicts/${conflictId}/resolve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ resolution }),
    });
    const data = await parseJsonSafe(res);
    if (!res.ok || !data.success) {
      throw new Error(data.error || 'Failed to resolve sync conflict.');
    }
    if (data?.status?.mode && typeof window !== 'undefined') {
      window.dispatchEvent(
        new CustomEvent('ams-operating-mode-changed', {
          detail: { mode: data.status.mode, status: data.status },
        })
      );
    }
    return data;
  },

  async resolveAllSyncConflicts(
    resolution: 'keep_local' | 'keep_cloud'
  ): Promise<{
    success: boolean;
    resolvedCount: number;
    message: string;
    unresolvedConflictsCount: number;
    status: import('../types/system').OperatingModeStatus;
  }> {
    const res = await authFetch('/api/system/sync-conflicts/resolve-all', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ resolution }),
    });
    const data = await parseJsonSafe(res);
    if (!res.ok || !data.success) {
      throw new Error(data.error || 'Failed to resolve sync conflicts.');
    }
    if (data?.status?.mode && typeof window !== 'undefined') {
      window.dispatchEvent(
        new CustomEvent('ams-operating-mode-changed', {
          detail: { mode: data.status.mode, status: data.status },
        })
      );
    }
    return data;
  },

  async previewSalesExcelImport(invoices: any[]): Promise<{
    success: boolean;
    invoices: any[];
    summary: {
      totalInvoices: number;
      validInvoices: number;
      duplicateInvoices: number;
      invalidInvoices: number;
      missingCustomersCount: number;
      missingItemsCount: number;
      invalidQuantitiesCount: number;
      invalidValuesCount: number;
      totalMismatchesCount: number;
    };
  }> {
    const res = await authFetch('/api/sales/import-excel/preview', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ invoices }),
    });
    const data = await parseJsonSafe(res);
    if (!res.ok || !data.success) {
      throw new Error(data.error || 'Failed to validate Excel invoices for import preview.');
    }
    return data;
  },

  async commitSalesExcelImport(invoices: any[]): Promise<{
    success: boolean;
    summary: {
      totalSubmitted: number;
      successfulCount: number;
      skippedDuplicatesCount: number;
      failedCount: number;
    };
    importedInvoices: Array<{
      id: number;
      invoiceNumber: string;
      invoiceDate: string;
      customerName: string;
      customerCode: string;
      itemsCount: number;
      netTotal: number;
      paidAmount: number;
      paymentMode: string;
    }>;
    skippedDuplicates: Array<{
      invoiceNumber: string;
      invoiceDate: string;
      customerName: string;
      reason: string;
    }>;
    failedInvoices: Array<{
      invoiceNumber: string;
      invoiceDate: string;
      customerName: string;
      errors: string[];
    }>;
  }> {
    const res = await authFetch('/api/sales/import-excel/commit', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ invoices }),
    });
    const data = await parseJsonSafe(res);
    if (!res.ok || !data.success) {
      throw new Error(data.error || 'Failed to import sales invoices from Excel.');
    }
    return data;
  },

  /**
   * Advanced Crosstab & Visual Analytics — Filter Metadata (with Offline Local DB Fallback)
   */
  async getCrosstabAnalyticsMeta(): Promise<any> {
    try {
      const { res, data } = await authFetchRetryHtml('/api/crosstab-analytics/meta');
      if (res.ok && data.success) {
        offlineStorage.cacheApiData('crosstab_analytics_meta', data).catch(() => {});
        return data;
      }
    } catch {
      // Offline fallback below
    }
    const cached = await offlineStorage.getCachedApiData<any>('crosstab_analytics_meta');
    if (cached && cached.success) {
      return { ...cached, offline: true };
    }
    const [items, accounts, sales, purchases] = await Promise.all([
      offlineStorage.getAll<any>('items').catch(() => []),
      offlineStorage.getAll<any>('accounts').catch(() => []),
      offlineStorage.getAll<any>('sales').catch(() => []),
      offlineStorage.getAll<any>('purchases').catch(() => []),
    ]);
    const townSet = new Set<string>();
    const categorySet = new Set<string>();
    const companySet = new Set<string>();
    const salesmanSet = new Set<string>();
    for (const acc of accounts) {
      const t = String(acc?.town_name || acc?.city || '').trim();
      if (t) townSet.add(t);
    }
    for (const s of sales) {
      const t = String(s?.town_name || '').trim();
      if (t) townSet.add(t);
      const sm = String(s?.salesman_name || s?.created_by || '').trim();
      if (sm) salesmanSet.add(sm);
    }
    for (const it of items) {
      const cat = String(it?.category || '').trim();
      if (cat) categorySet.add(cat);
      const comp = String(it?.company_name || '').trim();
      if (comp) companySet.add(comp);
    }
    const dates: string[] = [];
    for (const s of sales) {
      const d = String(s?.invoice_date || '').slice(0, 10);
      if (d) dates.push(d);
    }
    for (const p of purchases) {
      const d = String(p?.bill_date || p?.invoice_date || '').slice(0, 10);
      if (d) dates.push(d);
    }
    dates.sort();
    const todayIso = getPakistanDateISO();
    return {
      success: true,
      offline: true,
      towns: Array.from(townSet).sort(),
      customers: accounts.map((a: any) => ({
        id: Number(a.id || 0),
        account_code: String(a.account_code || ''),
        account_name: String(a.account_name || ''),
        account_group: String(a.account_group || ''),
        town_name: String(a.town_name || a.city || 'Unspecified Town'),
      })),
      items: items.map((i: any) => ({
        id: Number(i.id || 0),
        item_code: String(i.item_code || ''),
        item_name: String(i.item_name || ''),
        item_name_urdu: String(i.item_name_urdu || ''),
        category: String(i.category || 'Uncategorized'),
        company_name: String(i.company_name || 'Unspecified Company'),
        packing_description: String(i.packing_description || ''),
      })),
      categories: Array.from(categorySet).sort(),
      companies: Array.from(companySet).sort(),
      salesmen: Array.from(salesmanSet).sort(),
      invoiceTypes: ['Cash', 'Credit', 'Bank Transfer', 'Mixed'],
      transactionTypes: ['ALL', 'SALE', 'SALE_RETURN', 'PURCHASE', 'PURCHASE_RETURN'],
      dateBounds: {
        min_date: dates[0] || todayIso,
        max_date: dates[dates.length - 1] || todayIso,
      },
    };
  },

  /**
   * Helper: Build unified offline analytics lines from local IndexedDB stores
   */
  async _buildOfflineCrosstabLines(params?: {
    fromDate?: string;
    toDate?: string;
    town?: string;
    customer?: string;
    itemCode?: string;
    itemName?: string;
    category?: string;
    company?: string;
    salesman?: string;
    transactionType?: string;
    invoiceType?: string;
  }): Promise<any[]> {
    const [items, accounts, sales, saleReturns, purchases, purchaseReturns] = await Promise.all([
      offlineStorage.getAll<any>('items').catch(() => []),
      offlineStorage.getAll<any>('accounts').catch(() => []),
      offlineStorage.getAll<any>('sales').catch(() => []),
      offlineStorage.getAll<any>('sale_returns').catch(() => []),
      offlineStorage.getAll<any>('purchases').catch(() => []),
      offlineStorage.getAll<any>('purchase_returns').catch(() => []),
    ]);

    const itemById = new Map<number, any>();
    for (const it of items) {
      if (it?.id) itemById.set(Number(it.id), it);
    }
    const accById = new Map<number, any>();
    for (const ac of accounts) {
      if (ac?.id) accById.set(Number(ac.id), ac);
    }

    const unified: any[] = [];
    const activeStatuses = new Set(['completed', 'posted']);

    // 1. Sales
    for (const s of sales) {
      const st = String(s?.status || 'completed').trim().toLowerCase();
      if (!activeStatuses.has(st)) continue;
      const lines = Array.isArray(s?.items) ? s.items : Array.isArray(s?.lines) ? s.lines : [];
      const acc = accById.get(Number(s?.customer_account_id || 0));
      const txDate = String(s?.invoice_date || '').slice(0, 10);
      const town =
        String(s?.town_name || '').trim() ||
        String(acc?.town_name || acc?.city || '').trim() ||
        'Unspecified Town';
      const customer =
        String(s?.customer_name || '').trim() ||
        String(acc?.account_name || '').trim() ||
        'Walk-in Customer';
      const salesman =
        String(s?.salesman_name || s?.created_by || '').trim() || 'Counter / Direct';
      const invType = String(s?.payment_mode || 'Cash').trim() || 'Cash';

      for (const l of lines) {
        const it = itemById.get(Number(l?.item_id || 0));
        const qty = Number(l?.total_units ?? l?.quantity ?? 0);
        const rate = Number(l?.unit_price ?? l?.rate ?? 0);
        const gross = Number(l?.line_subtotal ?? qty * rate);
        const disc = Number(l?.discount_amount ?? 0);
        const net = Number(l?.line_total ?? gross - disc);
        const unitCost =
          Number(l?.cost_price_per_unit || 0) > 0
            ? Number(l.cost_price_per_unit)
            : Number(it?.purchase_price || 0) / Math.max(Number(it?.units_per_pack || 1), 1);
        const costTotal = qty * unitCost;
        unified.push({
          tx_type: 'SALE',
          invoice_id: Number(s?.id || s?.server_id || 0),
          invoice_number: String(s?.invoice_number || ''),
          tx_date: txDate,
          month_key: txDate ? txDate.slice(0, 7) : 'Unknown',
          invoice_type: invType,
          customer_id: Number(s?.customer_account_id || 0),
          customer_name: customer,
          town_name: town,
          salesman_name: salesman,
          item_id: Number(l?.item_id || 0),
          item_code: String(it?.item_code || l?.item_code || 'N/A'),
          item_name: String(l?.item_name || it?.item_name || 'Unknown Item'),
          item_category: String(it?.category || 'Uncategorized'),
          company_name: String(it?.company_name || 'Unspecified Company'),
          rate,
          sales_qty: qty,
          gross_sales_amount: gross,
          discount_amount: disc,
          net_sales_amount: net,
          purchase_qty: 0,
          purchase_amount: 0,
          sales_return_qty: 0,
          sales_return_amount: 0,
          purchase_return_qty: 0,
          purchase_return_amount: 0,
          net_sales_qty: qty,
          gross_profit: net - costTotal,
          has_reliable_cost: unitCost > 0 ? 1 : 0,
        });
      }
    }

    // 2. Sales Returns
    for (const sr of saleReturns) {
      const st = String(sr?.status || 'completed').trim().toLowerCase();
      if (!activeStatuses.has(st)) continue;
      const lines = Array.isArray(sr?.items) ? sr.items : Array.isArray(sr?.lines) ? sr.lines : [];
      const acc = accById.get(Number(sr?.customer_account_id || 0));
      const txDate = String(sr?.return_date || '').slice(0, 10);
      const town = String(acc?.town_name || acc?.city || '').trim() || 'Unspecified Town';
      const customer =
        String(sr?.customer_name || '').trim() ||
        String(acc?.account_name || '').trim() ||
        'Walk-in Customer';
      const salesman = String(sr?.created_by || '').trim() || 'Counter / Direct';

      for (const l of lines) {
        const it = itemById.get(Number(l?.item_id || 0));
        const qty = Number(l?.return_units ?? l?.return_qty ?? l?.quantity ?? 0);
        const rate = Number(l?.unit_price ?? l?.rate ?? 0);
        const amt = Number(l?.line_total ?? qty * rate);
        const unitCost =
          Number(it?.purchase_price || 0) / Math.max(Number(it?.units_per_pack || 1), 1);
        unified.push({
          tx_type: 'SALE_RETURN',
          invoice_id: Number(sr?.id || 0),
          invoice_number: String(sr?.return_number || ''),
          tx_date: txDate,
          month_key: txDate ? txDate.slice(0, 7) : 'Unknown',
          invoice_type: 'Sales Return',
          customer_id: Number(sr?.customer_account_id || 0),
          customer_name: customer,
          town_name: town,
          salesman_name: salesman,
          item_id: Number(l?.item_id || 0),
          item_code: String(it?.item_code || l?.item_code || 'N/A'),
          item_name: String(l?.item_name || it?.item_name || 'Unknown Item'),
          item_category: String(it?.category || 'Uncategorized'),
          company_name: String(it?.company_name || 'Unspecified Company'),
          rate,
          sales_qty: 0,
          gross_sales_amount: 0,
          discount_amount: 0,
          net_sales_amount: -amt,
          purchase_qty: 0,
          purchase_amount: 0,
          sales_return_qty: qty,
          sales_return_amount: amt,
          purchase_return_qty: 0,
          purchase_return_amount: 0,
          net_sales_qty: -qty,
          gross_profit: -(amt - qty * unitCost),
          has_reliable_cost: unitCost > 0 ? 1 : 0,
        });
      }
    }

    // 3. Purchases
    for (const p of purchases) {
      const st = String(p?.status || 'completed').trim().toLowerCase();
      if (!activeStatuses.has(st)) continue;
      const lines = Array.isArray(p?.items) ? p.items : Array.isArray(p?.lines) ? p.lines : [];
      const acc = accById.get(Number(p?.supplier_account_id || 0));
      const txDate = String(p?.bill_date || p?.invoice_date || '').slice(0, 10);
      const town = String(acc?.town_name || acc?.city || '').trim() || 'Unspecified Town';
      const supplier =
        String(p?.supplier_name || '').trim() ||
        String(acc?.account_name || '').trim() ||
        'General Supplier';
      const salesman = String(p?.created_by || '').trim() || 'Procurement';
      const invType = String(p?.payment_mode || 'Credit').trim() || 'Credit';

      for (const l of lines) {
        const it = itemById.get(Number(l?.item_id || 0));
        const qty = Number(l?.total_units ?? l?.quantity ?? 0);
        const rate = Number(l?.cost_per_unit ?? l?.purchase_price ?? l?.rate ?? 0);
        const amt = Number(l?.line_total ?? qty * rate);
        unified.push({
          tx_type: 'PURCHASE',
          invoice_id: Number(p?.id || p?.server_id || 0),
          invoice_number: String(p?.bill_number || p?.invoice_number || ''),
          tx_date: txDate,
          month_key: txDate ? txDate.slice(0, 7) : 'Unknown',
          invoice_type: invType,
          customer_id: Number(p?.supplier_account_id || 0),
          customer_name: supplier,
          town_name: town,
          salesman_name: salesman,
          item_id: Number(l?.item_id || 0),
          item_code: String(it?.item_code || l?.item_code || 'N/A'),
          item_name: String(l?.item_name || it?.item_name || 'Unknown Item'),
          item_category: String(it?.category || 'Uncategorized'),
          company_name: String(it?.company_name || 'Unspecified Company'),
          rate,
          sales_qty: 0,
          gross_sales_amount: 0,
          discount_amount: 0,
          net_sales_amount: 0,
          purchase_qty: qty,
          purchase_amount: amt,
          sales_return_qty: 0,
          sales_return_amount: 0,
          purchase_return_qty: 0,
          purchase_return_amount: 0,
          net_sales_qty: 0,
          gross_profit: 0,
          has_reliable_cost: 1,
        });
      }
    }

    // 4. Purchase Returns
    for (const pr of purchaseReturns) {
      const st = String(pr?.status || 'completed').trim().toLowerCase();
      if (!activeStatuses.has(st)) continue;
      const lines = Array.isArray(pr?.items) ? pr.items : Array.isArray(pr?.lines) ? pr.lines : [];
      const acc = accById.get(Number(pr?.supplier_account_id || 0));
      const txDate = String(pr?.return_date || '').slice(0, 10);
      const town = String(acc?.town_name || acc?.city || '').trim() || 'Unspecified Town';
      const supplier =
        String(pr?.supplier_name || '').trim() ||
        String(acc?.account_name || '').trim() ||
        'General Supplier';
      const salesman = String(pr?.created_by || '').trim() || 'Procurement';

      for (const l of lines) {
        const it = itemById.get(Number(l?.item_id || 0));
        const qty = Number(l?.return_units ?? l?.return_qty ?? l?.quantity ?? 0);
        const rate = Number(l?.unit_cost ?? l?.rate ?? 0);
        const amt = Number(l?.line_total ?? qty * rate);
        unified.push({
          tx_type: 'PURCHASE_RETURN',
          invoice_id: Number(pr?.id || 0),
          invoice_number: String(pr?.return_number || ''),
          tx_date: txDate,
          month_key: txDate ? txDate.slice(0, 7) : 'Unknown',
          invoice_type: 'Purchase Return',
          customer_id: Number(pr?.supplier_account_id || 0),
          customer_name: supplier,
          town_name: town,
          salesman_name: salesman,
          item_id: Number(l?.item_id || 0),
          item_code: String(it?.item_code || l?.item_code || 'N/A'),
          item_name: String(l?.item_name || it?.item_name || 'Unknown Item'),
          item_category: String(it?.category || 'Uncategorized'),
          company_name: String(it?.company_name || 'Unspecified Company'),
          rate,
          sales_qty: 0,
          gross_sales_amount: 0,
          discount_amount: 0,
          net_sales_amount: 0,
          purchase_qty: 0,
          purchase_amount: 0,
          sales_return_qty: 0,
          sales_return_amount: 0,
          purchase_return_qty: qty,
          purchase_return_amount: amt,
          net_sales_qty: 0,
          gross_profit: 0,
          has_reliable_cost: 1,
        });
      }
    }

    // Apply filters
    const parseList = (v?: string) =>
      String(v || '')
        .split(',')
        .map((s) => s.trim().toLowerCase())
        .filter((s) => s && s !== 'all');

    const towns = parseList(params?.town);
    const customers = parseList(params?.customer);
    const categories = parseList(params?.category);
    const companies = parseList(params?.company);
    const salesmen = parseList(params?.salesman);
    const txTypes = parseList(params?.transactionType);
    const invTypes = parseList(params?.invoiceType);
    const itemCodeQ = String(params?.itemCode || '').trim().toLowerCase();
    const itemNameQ = String(params?.itemName || '').trim().toLowerCase();

    return unified.filter((u) => {
      if (params?.fromDate && u.tx_date < params.fromDate) return false;
      if (params?.toDate && u.tx_date > params.toDate) return false;
      if (towns.length > 0 && !towns.includes(String(u.town_name || '').toLowerCase())) return false;
      if (
        customers.length > 0 &&
        !customers.includes(String(u.customer_name || '').toLowerCase()) &&
        !customers.includes(String(u.customer_id || '').toLowerCase())
      ) {
        return false;
      }
      if (itemCodeQ && itemCodeQ !== 'all') {
        const codes = parseList(params?.itemCode);
        const codeLow = String(u.item_code || '').toLowerCase();
        if (codes.length > 1) {
          if (!codes.includes(codeLow)) return false;
        } else if (!codeLow.includes(itemCodeQ)) {
          return false;
        }
      }
      if (itemNameQ && itemNameQ !== 'all') {
        const names = parseList(params?.itemName);
        const nameLow = String(u.item_name || '').toLowerCase();
        if (names.length > 1) {
          if (!names.includes(nameLow)) return false;
        } else if (!nameLow.includes(itemNameQ)) {
          return false;
        }
      }
      if (categories.length > 0 && !categories.includes(String(u.item_category || '').toLowerCase()))
        return false;
      if (companies.length > 0 && !companies.includes(String(u.company_name || '').toLowerCase()))
        return false;
      if (salesmen.length > 0 && !salesmen.includes(String(u.salesman_name || '').toLowerCase()))
        return false;
      if (txTypes.length > 0 && !txTypes.includes(String(u.tx_type || '').toLowerCase()))
        return false;
      if (invTypes.length > 0 && !invTypes.includes(String(u.invoice_type || '').toLowerCase()))
        return false;
      return true;
    });
  },

  /**
   * Advanced Crosstab & Visual Analytics — Aggregated Matrix & Chart Query (with Offline Fallback)
   */
  async queryCrosstabAnalytics(params: {
    fromDate?: string;
    toDate?: string;
    town?: string;
    customer?: string;
    itemCode?: string;
    itemName?: string;
    category?: string;
    company?: string;
    salesman?: string;
    transactionType?: string;
    invoiceType?: string;
    dimensions?: string;
    comparePreviousPeriod?: boolean;
  }): Promise<any> {
    const query = new URLSearchParams();
    if (params.fromDate) query.append('fromDate', params.fromDate);
    if (params.toDate) query.append('toDate', params.toDate);
    if (params.town) query.append('town', params.town);
    if (params.customer) query.append('customer', params.customer);
    if (params.itemCode) query.append('itemCode', params.itemCode);
    if (params.itemName) query.append('itemName', params.itemName);
    if (params.category) query.append('category', params.category);
    if (params.company) query.append('company', params.company);
    if (params.salesman) query.append('salesman', params.salesman);
    if (params.transactionType) query.append('transactionType', params.transactionType);
    if (params.invoiceType) query.append('invoiceType', params.invoiceType);
    if (params.dimensions) query.append('dimensions', params.dimensions);
    if (params.comparePreviousPeriod) query.append('comparePreviousPeriod', 'true');

    const cacheKey = `crosstab_q_${query.toString()}`;
    try {
      const { res, data } = await authFetchRetryHtml(`/api/crosstab-analytics/query?${query.toString()}`);
      if (res.ok && data.success) {
        offlineStorage.cacheApiData(cacheKey, data).catch(() => {});
        return data;
      }
    } catch {
      // Offline fallback below
    }

    const cached = await offlineStorage.getCachedApiData<any>(cacheKey);
    if (cached && cached.success) {
      return { ...cached, offline: true };
    }

    // Compute directly from IndexedDB offline records
    const filteredLines = await this._buildOfflineCrosstabLines(params);
    const groupMap = new Map<string, any>();
    const summary = {
      tx_count: 0,
      line_count: filteredLines.length,
      sales_qty: 0,
      gross_sales_amount: 0,
      discount_amount: 0,
      net_sales_amount: 0,
      purchase_qty: 0,
      purchase_amount: 0,
      sales_return_qty: 0,
      sales_return_amount: 0,
      purchase_return_qty: 0,
      purchase_return_amount: 0,
      net_sales_qty: 0,
      gross_profit: 0,
      reliable_cost_lines: 0,
      total_sales_lines: 0,
    };
    const seenInvoices = new Set<string>();

    for (const u of filteredLines) {
      const invKey = `${u.tx_type}:${u.invoice_id}`;
      seenInvoices.add(invKey);
      const cellKey = [
        u.item_code,
        u.item_name,
        u.town_name,
        u.month_key,
        u.customer_name,
        u.company_name,
        u.salesman_name,
        u.item_category,
      ].join('||');
      let cell = groupMap.get(cellKey);
      if (!cell) {
        cell = {
          dim_item: `${u.item_code} - ${u.item_name}`,
          item_id: u.item_id,
          item_code: u.item_code,
          item_name: u.item_name,
          dim_town: u.town_name,
          dim_month: u.month_key,
          dim_customer: u.customer_name,
          dim_company: u.company_name,
          dim_salesman: u.salesman_name,
          dim_category: u.item_category,
          tx_count: 0,
          line_count: 0,
          sales_qty: 0,
          gross_sales_amount: 0,
          discount_amount: 0,
          net_sales_amount: 0,
          purchase_qty: 0,
          purchase_amount: 0,
          sales_return_qty: 0,
          sales_return_amount: 0,
          purchase_return_qty: 0,
          purchase_return_amount: 0,
          net_sales_qty: 0,
          gross_profit: 0,
          reliable_cost_lines: 0,
          total_sales_lines: 0,
        };
        groupMap.set(cellKey, cell);
      }
      cell.tx_count += 1;
      cell.line_count += 1;
      cell.sales_qty = round2Local(cell.sales_qty + u.sales_qty);
      cell.gross_sales_amount = round2Local(cell.gross_sales_amount + u.gross_sales_amount);
      cell.discount_amount = round2Local(cell.discount_amount + u.discount_amount);
      cell.net_sales_amount = round2Local(cell.net_sales_amount + u.net_sales_amount);
      cell.purchase_qty = round2Local(cell.purchase_qty + u.purchase_qty);
      cell.purchase_amount = round2Local(cell.purchase_amount + u.purchase_amount);
      cell.sales_return_qty = round2Local(cell.sales_return_qty + u.sales_return_qty);
      cell.sales_return_amount = round2Local(cell.sales_return_amount + u.sales_return_amount);
      cell.purchase_return_qty = round2Local(cell.purchase_return_qty + u.purchase_return_qty);
      cell.purchase_return_amount = round2Local(cell.purchase_return_amount + u.purchase_return_amount);
      cell.net_sales_qty = round2Local(cell.net_sales_qty + u.net_sales_qty);
      cell.gross_profit = round2Local(cell.gross_profit + u.gross_profit);
      if (u.tx_type === 'SALE' || u.tx_type === 'SALE_RETURN') {
        cell.total_sales_lines += 1;
        summary.total_sales_lines += 1;
        if (u.has_reliable_cost) {
          cell.reliable_cost_lines += 1;
          summary.reliable_cost_lines += 1;
        }
      }

      summary.sales_qty = round2Local(summary.sales_qty + u.sales_qty);
      summary.gross_sales_amount = round2Local(summary.gross_sales_amount + u.gross_sales_amount);
      summary.discount_amount = round2Local(summary.discount_amount + u.discount_amount);
      summary.net_sales_amount = round2Local(summary.net_sales_amount + u.net_sales_amount);
      summary.purchase_qty = round2Local(summary.purchase_qty + u.purchase_qty);
      summary.purchase_amount = round2Local(summary.purchase_amount + u.purchase_amount);
      summary.sales_return_qty = round2Local(summary.sales_return_qty + u.sales_return_qty);
      summary.sales_return_amount = round2Local(summary.sales_return_amount + u.sales_return_amount);
      summary.purchase_return_qty = round2Local(summary.purchase_return_qty + u.purchase_return_qty);
      summary.purchase_return_amount = round2Local(summary.purchase_return_amount + u.purchase_return_amount);
      summary.net_sales_qty = round2Local(summary.net_sales_qty + u.net_sales_qty);
      summary.gross_profit = round2Local(summary.gross_profit + u.gross_profit);
    }
    summary.tx_count = seenInvoices.size;

    return {
      success: true,
      offline: true,
      dimensions: ['item', 'town', 'month', 'customer', 'company', 'salesman', 'category'],
      cells: Array.from(groupMap.values()),
      summary,
      previousPeriod: null,
    };
  },

  /**
   * Advanced Crosstab & Visual Analytics — Cell / Chart Drill-Down Transactions (with Offline Fallback)
   */
  async getCrosstabDrilldown(params: {
    fromDate?: string;
    toDate?: string;
    town?: string;
    customer?: string;
    itemCode?: string;
    itemName?: string;
    category?: string;
    company?: string;
    salesman?: string;
    transactionType?: string;
    invoiceType?: string;
    drill_item?: string;
    drill_item_code?: string;
    drill_town?: string;
    drill_month?: string;
    drill_customer?: string;
    drill_company?: string;
    drill_salesman?: string;
    drill_category?: string;
    drill_tx_type?: string;
  }): Promise<any> {
    const query = new URLSearchParams();
    Object.entries(params || {}).forEach(([k, v]) => {
      if (v !== undefined && v !== null && String(v).trim() !== '') {
        query.append(k, String(v));
      }
    });

    try {
      const { res, data } = await authFetchRetryHtml(`/api/crosstab-analytics/drilldown?${query.toString()}`);
      if (res.ok && data.success) {
        return data;
      }
    } catch {
      // Offline fallback below
    }

    let lines = await this._buildOfflineCrosstabLines(params);
    if (params.drill_town) {
      lines = lines.filter((u) => u.town_name === params.drill_town);
    }
    if (params.drill_month) {
      lines = lines.filter((u) => u.month_key === params.drill_month);
    }
    if (params.drill_customer) {
      lines = lines.filter((u) => u.customer_name === params.drill_customer);
    }
    if (params.drill_company) {
      lines = lines.filter((u) => u.company_name === params.drill_company);
    }
    if (params.drill_salesman) {
      lines = lines.filter((u) => u.salesman_name === params.drill_salesman);
    }
    if (params.drill_category) {
      lines = lines.filter((u) => u.item_category === params.drill_category);
    }
    if (params.drill_tx_type) {
      lines = lines.filter((u) => u.tx_type === params.drill_tx_type);
    }
    if (params.drill_item_code) {
      lines = lines.filter((u) => u.item_code === params.drill_item_code);
    } else if (params.drill_item) {
      lines = lines.filter(
        (u) => `${u.item_code} - ${u.item_name}` === params.drill_item || u.item_name === params.drill_item
      );
    }

    const transactions = lines.map((r) => {
      let qty = 0;
      let grossAmt = 0;
      let discAmt = 0;
      let netAmt = 0;
      if (r.tx_type === 'SALE') {
        qty = Number(r.sales_qty || 0);
        grossAmt = Number(r.gross_sales_amount || 0);
        discAmt = Number(r.discount_amount || 0);
        netAmt = Number(r.net_sales_amount || 0);
      } else if (r.tx_type === 'SALE_RETURN') {
        qty = Number(r.sales_return_qty || 0);
        grossAmt = Number(r.sales_return_amount || 0);
        discAmt = 0;
        netAmt = Number(r.sales_return_amount || 0);
      } else if (r.tx_type === 'PURCHASE') {
        qty = Number(r.purchase_qty || 0);
        grossAmt = Number(r.purchase_amount || 0);
        discAmt = 0;
        netAmt = Number(r.purchase_amount || 0);
      } else if (r.tx_type === 'PURCHASE_RETURN') {
        qty = Number(r.purchase_return_qty || 0);
        grossAmt = Number(r.purchase_return_amount || 0);
        discAmt = 0;
        netAmt = Number(r.purchase_return_amount || 0);
      }
      return {
        tx_type: r.tx_type,
        invoice_id: Number(r.invoice_id || 0),
        invoice_date: r.tx_date,
        invoice_number: r.invoice_number,
        invoice_type: r.invoice_type,
        customer_name: r.customer_name,
        town_name: r.town_name,
        salesman_name: r.salesman_name,
        item_id: Number(r.item_id || 0),
        item_code: r.item_code,
        item_name: r.item_name,
        item_category: r.item_category,
        company_name: r.company_name,
        quantity: round2Local(qty),
        rate: round2Local(Number(r.rate || 0)),
        gross_amount: round2Local(grossAmt),
        discount_amount: round2Local(discAmt),
        net_amount: round2Local(netAmt),
        sales_qty: round2Local(Number(r.sales_qty || 0)),
        gross_sales_amount: round2Local(Number(r.gross_sales_amount || 0)),
        net_sales_amount: round2Local(Number(r.net_sales_amount || 0)),
        purchase_qty: round2Local(Number(r.purchase_qty || 0)),
        purchase_amount: round2Local(Number(r.purchase_amount || 0)),
        sales_return_qty: round2Local(Number(r.sales_return_qty || 0)),
        sales_return_amount: round2Local(Number(r.sales_return_amount || 0)),
        purchase_return_qty: round2Local(Number(r.purchase_return_qty || 0)),
        purchase_return_amount: round2Local(Number(r.purchase_return_amount || 0)),
        net_sales_qty: round2Local(Number(r.net_sales_qty || 0)),
        gross_profit: round2Local(Number(r.gross_profit || 0)),
      };
    });

    const totals = transactions.reduce(
      (acc, t) => {
        acc.count += 1;
        acc.quantity = round2Local(acc.quantity + t.quantity);
        acc.gross_amount = round2Local(acc.gross_amount + t.gross_amount);
        acc.discount_amount = round2Local(acc.discount_amount + t.discount_amount);
        acc.net_amount = round2Local(acc.net_amount + t.net_amount);
        acc.sales_qty = round2Local(acc.sales_qty + t.sales_qty);
        acc.gross_sales_amount = round2Local(acc.gross_sales_amount + t.gross_sales_amount);
        acc.net_sales_amount = round2Local(acc.net_sales_amount + t.net_sales_amount);
        acc.purchase_qty = round2Local(acc.purchase_qty + t.purchase_qty);
        acc.purchase_amount = round2Local(acc.purchase_amount + t.purchase_amount);
        acc.sales_return_qty = round2Local(acc.sales_return_qty + t.sales_return_qty);
        acc.sales_return_amount = round2Local(acc.sales_return_amount + t.sales_return_amount);
        acc.purchase_return_qty = round2Local(acc.purchase_return_qty + t.purchase_return_qty);
        acc.purchase_return_amount = round2Local(acc.purchase_return_amount + t.purchase_return_amount);
        acc.net_sales_qty = round2Local(acc.net_sales_qty + t.net_sales_qty);
        acc.gross_profit = round2Local(acc.gross_profit + t.gross_profit);
        return acc;
      },
      {
        count: 0,
        quantity: 0,
        gross_amount: 0,
        discount_amount: 0,
        net_amount: 0,
        sales_qty: 0,
        gross_sales_amount: 0,
        net_sales_amount: 0,
        purchase_qty: 0,
        purchase_amount: 0,
        sales_return_qty: 0,
        sales_return_amount: 0,
        purchase_return_qty: 0,
        purchase_return_amount: 0,
        net_sales_qty: 0,
        gross_profit: 0,
      }
    );

    return {
      success: true,
      offline: true,
      transactions,
      totals,
    };
  },

  // =========================================================================
  // TRADE OFFERS & GIFT ITEMS (ONLINE + OFFLINE)
  // =========================================================================

  async getTradeOffers(): Promise<any> {
    try {
      const res = await authFetch('/api/enhancements/offers');
      const data = await parseJsonSafe(res);
      if (res.ok && data?.success) {
        await offlineStorage.setMeta('trade_offers_cache', {
          offers: data.offers || [],
          discount_stacking_rule: data.discount_stacking_rule || 'higher_only',
          updated_at: new Date().toISOString(),
        }).catch(() => {});
        return data;
      }
    } catch {
      // Offline fallback
    }
    const cached = await offlineStorage.getMeta('trade_offers_cache').catch(() => null);
    const offers = Array.isArray(cached?.offers) ? cached.offers : [];
    return {
      success: true,
      offline: true,
      offers,
      active_offers: offers.filter((o: any) => o.status !== 'Inactive'),
      upcoming_offers: [],
      expired_offers: [],
      discount_stacking_rule: cached?.discount_stacking_rule || 'higher_only',
    };
  },

  async saveTradeOffer(payload: Record<string, any>, editingId?: number | null): Promise<any> {
    const clientTxId =
      payload.client_tx_id ||
      (typeof crypto !== 'undefined' && crypto.randomUUID
        ? crypto.randomUUID()
        : `OFFER-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`);
    const bodyPayload: Record<string, any> = { ...payload, client_tx_id: clientTxId };

    const isOfflineMode =
      (typeof navigator !== 'undefined' && navigator.onLine === false) ||
      offlineSyncManager.getState().operatingMode === 'OFFLINE';

    if (!isOfflineMode) {
      try {
        const url = editingId
          ? `/api/enhancements/offers/${editingId}`
          : '/api/enhancements/offers';
        const res = await authFetch(url, {
          method: editingId ? 'PUT' : 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(bodyPayload),
        });
        const data = await parseJsonSafe(res);
        if (res.ok && data?.success) {
          return data;
        }
        if (res.status < 500) {
          return data;
        }
      } catch {
        // Fall through to offline queue
      }
    }

    const cached = (await offlineStorage.getMeta('trade_offers_cache').catch(() => null)) || {
      offers: [],
      discount_stacking_rule: 'higher_only',
    };
    const existingOffers: any[] = Array.isArray(cached.offers) ? [...cached.offers] : [];
    const localOffer = {
      ...bodyPayload,
      id: editingId || Date.now(),
      offer_code: bodyPayload.offer_code || `OFF-LOC-${Date.now().toString().slice(-4)}`,
      sync_status: 'local_saved',
      updated_at: new Date().toISOString(),
    };
    if (editingId) {
      const idx = existingOffers.findIndex((o) => Number(o.id) === Number(editingId));
      if (idx >= 0) existingOffers[idx] = { ...existingOffers[idx], ...localOffer };
      else existingOffers.unshift(localOffer);
    } else {
      existingOffers.unshift(localOffer);
    }
    await offlineStorage.setMeta('trade_offers_cache', {
      ...cached,
      offers: existingOffers,
      updated_at: new Date().toISOString(),
    });
    await offlineStorage.enqueueSync({
      client_tx_id: clientTxId,
      device_id: offlineSyncManager.getState().deviceId,
      action: 'SAVE_TRADE_OFFER',
      entity: 'trade_offers',
      local_id: localOffer.id,
      payload: bodyPayload,
      status: 'local_saved',
      server_persisted: false,
      cloud_confirmed: false,
      created_at: new Date().toISOString(),
    });
    await offlineSyncManager.refreshPendingCount();
    return { success: true, offline: true, offer: localOffer };
  },

  async deleteTradeOffer(id: number): Promise<any> {
    try {
      const res = await authFetch(`/api/enhancements/offers/${id}`, {
        method: 'DELETE',
      });
      const data = await parseJsonSafe(res);
      if (res.ok && data?.success) {
        const cached = await offlineStorage.getMeta('trade_offers_cache').catch(() => null);
        if (cached && Array.isArray(cached.offers)) {
          await offlineStorage.setMeta('trade_offers_cache', {
            ...cached,
            offers: cached.offers.filter((o: any) => Number(o.id) !== Number(id)),
          });
        }
        return data;
      }
      return data;
    } catch {
      const cached = await offlineStorage.getMeta('trade_offers_cache').catch(() => null);
      if (cached && Array.isArray(cached.offers)) {
        await offlineStorage.setMeta('trade_offers_cache', {
          ...cached,
          offers: cached.offers.filter((o: any) => Number(o.id) !== Number(id)),
        });
      }
      return { success: true, offline: true };
    }
  },

  async getGiftItems(params?: {
    search?: string;
    company_name?: string;
    supplier_account_id?: string | number;
    transaction_type?: string;
    from_date?: string;
    to_date?: string;
  }): Promise<any> {
    const qs = new URLSearchParams();
    if (params?.search) qs.set('search', params.search);
    if (params?.company_name) qs.set('company', params.company_name);
    if (params?.supplier_account_id) qs.set('supplier_id', String(params.supplier_account_id));
    if (params?.transaction_type) qs.set('transaction_type', params.transaction_type);
    if (params?.from_date) qs.set('from_date', params.from_date);
    if (params?.to_date) qs.set('to_date', params.to_date);
    const queryStr = qs.toString() ? `?${qs.toString()}` : '';

    try {
      const res = await authFetch(`/api/enhancements/gift-items${queryStr}`);
      const data = await parseJsonSafe(res);
      if (res.ok && data?.success) {
        if (!queryStr) {
          await offlineStorage.setMeta('gift_items_cache', data).catch(() => {});
        }
        return data;
      }
    } catch {
      // Offline fallback
    }

    const cached = await offlineStorage.getMeta('gift_items_cache').catch(() => null);
    let records: any[] = Array.isArray(cached?.records) ? cached.records : [];
    if (params?.search) {
      const term = params.search.toLowerCase();
      records = records.filter(
        (r) =>
          String(r.gift_item_name || '').toLowerCase().includes(term) ||
          String(r.gift_item_code || '').toLowerCase().includes(term) ||
          String(r.company_name || '').toLowerCase().includes(term) ||
          String(r.supplier_name || '').toLowerCase().includes(term)
      );
    }
    if (params?.company_name && params.company_name !== 'ALL') {
      records = records.filter(
        (r) => String(r.company_name || '').toLowerCase() === params.company_name!.toLowerCase()
      );
    }
    if (params?.supplier_account_id && String(params.supplier_account_id) !== 'ALL') {
      records = records.filter(
        (r) => Number(r.supplier_account_id) === Number(params.supplier_account_id)
      );
    }
    if (params?.transaction_type && params.transaction_type !== 'ALL') {
      records = records.filter(
        (r) => String(r.transaction_type || '').toUpperCase() === params.transaction_type!.toUpperCase()
      );
    }

    return {
      success: true,
      offline: true,
      records,
      ledger: Array.isArray(cached?.ledger) ? cached.ledger : [],
      summary: cached?.summary || {
        total_records: records.length,
        distinct_gift_items: 0,
        total_received_qty: 0,
        total_issued_qty: 0,
        total_available_gift_stock: 0,
        total_gift_cost_value: 0,
      },
    };
  },

  async saveGiftItemRecord(payload: Record<string, any>, editingId?: number | null): Promise<any> {
    const clientTxId =
      payload.client_tx_id ||
      (typeof crypto !== 'undefined' && crypto.randomUUID
        ? crypto.randomUUID()
        : `GIFT-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`);
    const bodyPayload = { ...payload, client_tx_id: clientTxId };

    const isOfflineMode =
      (typeof navigator !== 'undefined' && navigator.onLine === false) ||
      offlineSyncManager.getState().operatingMode === 'OFFLINE';

    if (!isOfflineMode) {
      try {
        const url = editingId
          ? `/api/enhancements/gift-items/${editingId}`
          : '/api/enhancements/gift-items';
        const res = await authFetch(url, {
          method: editingId ? 'PUT' : 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(bodyPayload),
        });
        const data = await parseJsonSafe(res);
        if (res.ok && data?.success) {
          return data;
        }
        if (res.status < 500) {
          return data;
        }
      } catch {
        // Offline fallback
      }
    }

    const cached = (await offlineStorage.getMeta('gift_items_cache').catch(() => null)) || {
      records: [],
      ledger: [],
      summary: {},
    };
    const existingRecords: any[] = Array.isArray(cached.records) ? [...cached.records] : [];
    const localRec = {
      ...bodyPayload,
      id: editingId || Date.now(),
      sync_status: 'local_saved',
    };
    if (editingId) {
      const idx = existingRecords.findIndex((r) => Number(r.id) === Number(editingId));
      if (idx >= 0) existingRecords[idx] = { ...existingRecords[idx], ...localRec };
      else existingRecords.unshift(localRec);
    } else {
      existingRecords.unshift(localRec);
    }
    await offlineStorage.setMeta('gift_items_cache', {
      ...cached,
      records: existingRecords,
    });
    await offlineStorage.enqueueSync({
      client_tx_id: clientTxId,
      device_id: offlineSyncManager.getState().deviceId,
      action: 'SAVE_GIFT_ITEM_RECORD',
      entity: 'gift_item_records',
      local_id: localRec.id,
      payload: bodyPayload,
      status: 'local_saved',
      server_persisted: false,
      cloud_confirmed: false,
      created_at: new Date().toISOString(),
    });
    await offlineSyncManager.refreshPendingCount();
    return {
      success: true,
      offline: true,
      record: localRec,
      message: 'Gift Item record saved locally for synchronization.',
    };
  },

  async deleteGiftItemRecord(id: number): Promise<any> {
    try {
      const res = await authFetch(`/api/enhancements/gift-items/${id}`, {
        method: 'DELETE',
      });
      const data = await parseJsonSafe(res);
      if (res.ok && data?.success) {
        const cached = await offlineStorage.getMeta('gift_items_cache').catch(() => null);
        if (cached && Array.isArray(cached.records)) {
          await offlineStorage.setMeta('gift_items_cache', {
            ...cached,
            records: cached.records.filter((r: any) => Number(r.id) !== Number(id)),
          });
        }
        return data;
      }
      return data;
    } catch {
      const cached = await offlineStorage.getMeta('gift_items_cache').catch(() => null);
      if (cached && Array.isArray(cached.records)) {
        await offlineStorage.setMeta('gift_items_cache', {
          ...cached,
          records: cached.records.filter((r: any) => Number(r.id) !== Number(id)),
        });
      }
      return { success: true, offline: true };
    }
  },

  // =========================================================================
  // 45-DAY INVENTORY DEMAND (ONLINE + OFFLINE)
  // =========================================================================

  async getInventoryDemand45Days(params?: {
    search?: string;
    company?: string;
    category?: string;
    supplier_account_id?: string | number;
    only_needed?: boolean;
    history_days?: number;
  }): Promise<any> {
    const qs = new URLSearchParams();
    if (params?.search) qs.set('search', params.search);
    if (params?.company) qs.set('company', params.company);
    if (params?.category) qs.set('category', params.category);
    if (params?.supplier_account_id) qs.set('supplier_id', String(params.supplier_account_id));
    if (params?.history_days) qs.set('history_days', String(params.history_days));
    const queryStr = qs.toString() ? `?${qs.toString()}` : '';

    const normalizeDemandRow = (r: any, idx: number, itemsMap?: Map<number, any>) => {
      const itemObj = itemsMap?.get(Number(r.item_id));
      const suggestedQty = round2Local(r.suggested_purchase_quantity ?? r.suggested_purchase_qty ?? 0);
      const finalQty = round2Local(
        r.final_demand_quantity ?? r.final_demand_qty ?? suggestedQty
      );
      const unitCost = round2Local(r.unit_cost ?? r.purchase_price ?? itemObj?.purchase_price ?? 0);
      return {
        s_no: idx + 1,
        item_id: Number(r.item_id),
        item_code: String(r.item_code || ''),
        item_name: String(r.item_name || ''),
        generic_name: String(r.generic_name || itemObj?.generic_name || ''),
        company_name: String(r.company_name || ''),
        category: String(r.category || ''),
        packing: String(r.packing || '1x1'),
        units_per_pack: Math.max(1, Number(r.units_per_pack || itemObj?.units_per_pack || 1)),
        current_stock: round2Local(r.current_stock ?? 0),
        gift_stock_packs: round2Local(r.gift_stock_packs ?? 0),
        total_sold_packs_period: round2Local(r.total_sold_packs_period ?? r.sold_packs_period ?? 0),
        history_days: Number(r.history_days || params?.history_days || 45),
        average_daily_sales: round2Local(r.average_daily_sales ?? 0),
        demand_45_days: round2Local(r.demand_45_days ?? 0),
        minimum_stock: round2Local(r.minimum_stock ?? r.safety_stock ?? 0),
        reorder_level: round2Local(r.reorder_level ?? r.safety_stock ?? 0),
        safety_stock: round2Local(r.safety_stock ?? r.minimum_stock ?? 0),
        incoming_stock: round2Local(r.incoming_stock ?? 0),
        suggested_purchase_quantity: suggestedQty,
        final_demand_quantity: finalQty,
        supplier_account_id: r.supplier_account_id ? Number(r.supplier_account_id) : null,
        supplier_name: String(r.supplier_name || 'General Supplier'),
        unit_cost: unitCost,
        estimated_cost: round2Local(r.estimated_cost ?? finalQty * unitCost),
      };
    };

    try {
      const res = await authFetch(`/api/inventory/demand-45-days${queryStr}`);
      const data = await parseJsonSafe(res);
      if (res.ok && data?.success) {
        let rows = (Array.isArray(data.data) ? data.data : []).map((r: any, idx: number) =>
          normalizeDemandRow(r, idx)
        );
        if (params?.only_needed) {
          rows = rows
            .filter((r: any) => r.suggested_purchase_quantity > 0)
            .map((r: any, idx: number) => ({ ...r, s_no: idx + 1 }));
        }
        const companies = Array.from(
          new Set(rows.map((r: any) => r.company_name).filter(Boolean))
        ).sort() as string[];
        const categories = Array.from(
          new Set(rows.map((r: any) => r.category).filter(Boolean))
        ).sort() as string[];
        return {
          ...data,
          data: rows,
          filters: data.filters || {
            suppliers: data.suppliers || [],
            companies,
            categories,
          },
        };
      }
    } catch {
      // Offline calculation fallback from IndexedDB
    }

    const historyDays = Math.min(365, Math.max(1, Number(params?.history_days || 45)));
    const cutoffDate = new Date();
    cutoffDate.setDate(cutoffDate.getDate() - historyDays);
    const cutoffStr = cutoffDate.toISOString().slice(0, 10);

    const [items, batches, sales, purchases, accounts] = await Promise.all([
      offlineStorage.getAll<any>('items'),
      offlineStorage.getAll<any>('inventory'),
      offlineStorage.getAll<any>('sales'),
      offlineStorage.getAll<any>('purchases'),
      offlineStorage.getAll<any>('accounts'),
    ]);

    const suppliers = accounts
      .filter((a) => ['Supplier', 'Customer & Supplier'].includes(String(a.account_group || '')))
      .sort((a, b) => String(a.account_name || '').localeCompare(String(b.account_name || '')));

    const soldByItem = new Map<number, number>();
    for (const s of sales) {
      const st = String(s.status || 'completed').toLowerCase();
      if (!['completed', 'posted'].includes(st)) continue;
      if (String(s.invoice_date || '').slice(0, 10) < cutoffStr) continue;
      const lines = Array.isArray(s.items) ? s.items : Array.isArray(s.lines) ? s.lines : [];
      for (const ln of lines) {
        const iid = Number(ln.item_id || 0);
        if (!iid) continue;
        soldByItem.set(iid, (soldByItem.get(iid) || 0) + Number(ln.quantity || 0));
      }
    }

    const incomingByItem = new Map<number, number>();
    for (const p of purchases) {
      const st = String(p.status || '').toLowerCase();
      if (!['draft', 'held', 'on_hold', 'on hold', 'hold', 'pending'].includes(st)) continue;
      const lines = Array.isArray(p.items) ? p.items : [];
      for (const ln of lines) {
        const iid = Number(ln.item_id || 0);
        if (!iid) continue;
        incomingByItem.set(
          iid,
          (incomingByItem.get(iid) || 0) + Number(ln.quantity || 0) + Number(ln.bonus_quantity || 0)
        );
      }
    }

    let computedRows = items
      .filter((it) => String(it.status || 'Active').toLowerCase() === 'active')
      .map((it, idx) => {
        const itemBatches = batches.filter((b) => Number(b.item_id) === Number(it.id));
        const currentStock =
          itemBatches.length > 0
            ? round2Local(itemBatches.reduce((sum, b) => sum + Number(b.current_pack_qty || 0), 0))
            : round2Local(Number(it.opening_stock || 0));
        const soldPeriod = round2Local(soldByItem.get(Number(it.id)) || 0);
        const avgDaily = round2Local(soldPeriod / historyDays);
        const demand45 = round2Local(avgDaily * 45);
        const safety = round2Local(Number(it.minimum_stock || 0));
        const incoming = round2Local(incomingByItem.get(Number(it.id)) || 0);
        const suggested = Math.max(0, round2Local(demand45 + safety - currentStock - incoming));
        const unitCost = round2Local(Number(it.purchase_price || it.trade_price || 0));
        return normalizeDemandRow(
          {
            item_id: it.id,
            item_code: it.item_code,
            item_name: it.item_name,
            generic_name: it.generic_name,
            company_name: it.company_name,
            category: it.category,
            packing: it.packing,
            units_per_pack: it.units_per_pack,
            current_stock: currentStock,
            sold_packs_period: soldPeriod,
            history_days: historyDays,
            average_daily_sales: avgDaily,
            demand_45_days: demand45,
            safety_stock: safety,
            minimum_stock: safety,
            incoming_stock: incoming,
            suggested_purchase_quantity: suggested,
            final_demand_quantity: suggested,
            supplier_account_id: null,
            supplier_name: it.company_name || 'General Supplier',
            unit_cost: unitCost,
          },
          idx
        );
      });

    if (params?.search) {
      const q = params.search.toLowerCase();
      computedRows = computedRows.filter(
        (r) =>
          r.item_name.toLowerCase().includes(q) ||
          r.item_code.toLowerCase().includes(q) ||
          r.company_name.toLowerCase().includes(q)
      );
    }
    if (params?.company && params.company !== 'ALL') {
      computedRows = computedRows.filter((r) => r.company_name === params.company);
    }
    if (params?.category && params.category !== 'ALL') {
      computedRows = computedRows.filter((r) => r.category === params.category);
    }
    if (params?.only_needed) {
      computedRows = computedRows.filter((r) => r.suggested_purchase_quantity > 0);
    }
    computedRows = computedRows.map((r, idx) => ({ ...r, s_no: idx + 1 }));

    return {
      success: true,
      offline: true,
      data: computedRows,
      filters: {
        suppliers,
        companies: Array.from(new Set(items.map((i) => i.company_name).filter(Boolean))).sort(),
        categories: Array.from(new Set(items.map((i) => i.category).filter(Boolean))).sort(),
      },
    };
  },

  async getInventoryDemands(): Promise<any> {
    try {
      const res = await authFetch('/api/inventory/demands');
      const data = await parseJsonSafe(res);
      if (res.ok && data?.success) {
        await offlineStorage.setMeta('inventory_demands_cache', data.demands || []).catch(() => {});
        return data;
      }
    } catch {
      // Offline fallback
    }
    const cached = (await offlineStorage.getMeta('inventory_demands_cache').catch(() => [])) || [];
    const demands = Array.isArray(cached) ? cached : [];
    return {
      success: true,
      offline: true,
      count: demands.length,
      demands,
    };
  },

  async saveInventoryDemand(payload: Record<string, any>, editingId?: number | null): Promise<any> {
    const clientTxId =
      payload.client_tx_id ||
      (typeof crypto !== 'undefined' && crypto.randomUUID
        ? crypto.randomUUID()
        : `DMD-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`);

    const normalizedItems = Array.isArray(payload.items)
      ? payload.items.map((it: any) => ({
          ...it,
          suggested_purchase_qty: Number(
            it.suggested_purchase_qty ?? it.suggested_purchase_quantity ?? 0
          ),
          final_demand_qty: Number(
            it.final_demand_qty ?? it.final_demand_quantity ?? it.suggested_purchase_quantity ?? 0
          ),
          purchase_price: Number(it.purchase_price ?? it.unit_cost ?? 0),
        }))
      : [];

    const bodyPayload: Record<string, any> = {
      ...payload,
      client_tx_id: clientTxId,
      items: normalizedItems,
    };

    const isOfflineMode =
      (typeof navigator !== 'undefined' && navigator.onLine === false) ||
      offlineSyncManager.getState().operatingMode === 'OFFLINE';

    if (!isOfflineMode) {
      try {
        const url = editingId ? `/api/inventory/demands/${editingId}` : '/api/inventory/demands';
        const res = await authFetch(url, {
          method: editingId ? 'PUT' : 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(bodyPayload),
        });
        const data = await parseJsonSafe(res);
        if (res.ok && data?.success) {
          return {
            ...data,
            demand_number: data.demand_number || data.demand?.demand_number,
          };
        }
        if (res.status < 500) {
          return data;
        }
      } catch {
        // Offline fallback
      }
    }

    const existing = (await offlineStorage.getMeta('inventory_demands_cache').catch(() => [])) || [];
    const list: any[] = Array.isArray(existing) ? [...existing] : [];
    const demandNo =
      bodyPayload.demand_number ||
      `DMD-${new Date().getFullYear()}-${String(list.length + 1).padStart(4, '0')}`;
    const localDemand = {
      ...bodyPayload,
      id: editingId || Date.now(),
      demand_number: demandNo,
      total_items: normalizedItems.length,
      sync_status: 'local_saved',
    };
    if (editingId) {
      const idx = list.findIndex((d) => Number(d.id) === Number(editingId));
      if (idx >= 0) list[idx] = { ...list[idx], ...localDemand };
      else list.unshift(localDemand);
    } else {
      list.unshift(localDemand);
    }
    await offlineStorage.setMeta('inventory_demands_cache', list);
    await offlineStorage.enqueueSync({
      client_tx_id: clientTxId,
      device_id: offlineSyncManager.getState().deviceId,
      action: 'SAVE_INVENTORY_DEMAND',
      entity: 'inventory_demands',
      local_id: localDemand.id,
      payload: { ...bodyPayload, demand_number: demandNo },
      status: 'local_saved',
      server_persisted: false,
      cloud_confirmed: false,
      created_at: new Date().toISOString(),
    });
    await offlineSyncManager.refreshPendingCount();
    return {
      success: true,
      offline: true,
      demand: localDemand,
      demand_number: demandNo,
      message: `45-Day Inventory Demand (${demandNo}) saved locally.`,
    };
  },

  async approveInventoryDemand(id: number, status: 'Approved' | 'Pending' = 'Approved'): Promise<any> {
    try {
      const res = await authFetch(`/api/inventory/demands/${id}/approve`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status }),
      });
      return await parseJsonSafe(res);
    } catch {
      const cached = (await offlineStorage.getMeta('inventory_demands_cache').catch(() => [])) || [];
      if (Array.isArray(cached)) {
        const updated = cached.map((d: any) => (Number(d.id) === Number(id) ? { ...d, status } : d));
        await offlineStorage.setMeta('inventory_demands_cache', updated);
      }
      return { success: true, offline: true };
    }
  },

  async deleteInventoryDemand(id: number): Promise<any> {
    try {
      const res = await authFetch(`/api/inventory/demands/${id}`, {
        method: 'DELETE',
      });
      const data = await parseJsonSafe(res);
      if (res.ok && data?.success) {
        const cached = (await offlineStorage.getMeta('inventory_demands_cache').catch(() => [])) || [];
        if (Array.isArray(cached)) {
          await offlineStorage.setMeta(
            'inventory_demands_cache',
            cached.filter((d: any) => Number(d.id) !== Number(id))
          );
        }
      }
      return data;
    } catch {
      const cached = (await offlineStorage.getMeta('inventory_demands_cache').catch(() => [])) || [];
      if (Array.isArray(cached)) {
        await offlineStorage.setMeta(
          'inventory_demands_cache',
          cached.filter((d: any) => Number(d.id) !== Number(id))
        );
      }
      return { success: true, offline: true };
    }
  },

  // =========================================================================
  // LOCAL UDHAR REGISTER (ONLINE + OFFLINE)
  // =========================================================================

  async getLocalUdharRegister(): Promise<any> {
    try {
      const res = await authFetch('/api/enhancements/local-udhar');
      const data = await parseJsonSafe(res);
      if (res.ok && data?.success) {
        await offlineStorage.setMeta('local_udhar_snapshot', {
          persons: data.persons || [],
          transactions: data.transactions || [],
          cashBankAccounts: data.cashBankAccounts || [],
          receivables: data.receivables || null,
          updated_at: new Date().toISOString(),
        }).catch(() => {});
        return data;
      }
    } catch {
      // Offline fallback
    }

    const snap = (await offlineStorage.getMeta('local_udhar_snapshot').catch(() => null)) || {
      persons: [],
      transactions: [],
      cashBankAccounts: [],
      receivables: null,
    };
    const persons: any[] = Array.isArray(snap.persons) ? snap.persons : [];
    const transactions: any[] = Array.isArray(snap.transactions) ? snap.transactions : [];
    const accounts = await offlineStorage.getAll<any>('accounts').catch(() => []);

    const cashBankAccounts =
      Array.isArray(snap.cashBankAccounts) && snap.cashBankAccounts.length > 0
        ? snap.cashBankAccounts
        : accounts.filter(
            (a) =>
              ['Cash in Hand', 'Bank', 'Bank Accounts'].includes(String(a.account_group || '')) ||
              ['1010', '1020'].includes(String(a.account_code || ''))
          );

    const formalCustomers = accounts.filter(
      (a) =>
        String(a.account_group || '').toLowerCase() === 'customer' &&
        String(a.status || 'Active').toLowerCase() === 'active'
    );
    const monthlyCustomerReceivable = round2Local(
      formalCustomers.reduce((sum, c) => {
        const bal = Number(c.current_balance || 0);
        return c.current_balance_type === 'Credit' ? sum : sum + (bal > 0 ? bal : 0);
      }, 0)
    );
    const localUdharReceivable = round2Local(
      persons.reduce(
        (sum, p) => sum + (Number(p.current_balance || 0) > 0 ? Number(p.current_balance || 0) : 0),
        0
      )
    );
    const localUdharActiveCount = persons.filter((p) => Number(p.current_balance || 0) > 0).length;

    return {
      success: true,
      offline: true,
      persons,
      transactions,
      cashBankAccounts,
      receivables: {
        monthlyCustomerReceivable,
        formalCustomerCount: formalCustomers.length,
        localUdharReceivable,
        localUdharPersonsCount: persons.length,
        localUdharActiveCount,
        grandTotalReceivable: round2Local(monthlyCustomerReceivable + localUdharReceivable),
      },
    };
  },

  async getLocalUdharPersonLedger(personId: number): Promise<any> {
    try {
      const res = await authFetch(`/api/enhancements/local-udhar/persons/${personId}/ledger`);
      const data = await parseJsonSafe(res);
      if (res.ok && data?.success) {
        return data;
      }
    } catch {
      // Offline fallback
    }

    const snap = (await offlineStorage.getMeta('local_udhar_snapshot').catch(() => null)) || {
      persons: [],
      transactions: [],
    };
    const persons: any[] = Array.isArray(snap.persons) ? snap.persons : [];
    const transactions: any[] = Array.isArray(snap.transactions) ? snap.transactions : [];
    const person = persons.find((p) => Number(p.id) === Number(personId)) || null;
    const rawTx = transactions
      .filter((t) => Number(t.person_id) === Number(personId))
      .sort((a, b) =>
        String(a.entry_datetime || a.entry_date || '').localeCompare(
          String(b.entry_datetime || b.entry_date || '')
        )
      );

    let runningBalance = 0;
    const ledger = rawTx.map((tx) => {
      const udhar = round2Local(Number(tx.udhar_amount || 0));
      const received = round2Local(Number(tx.received_amount || 0));
      runningBalance = round2Local(runningBalance + udhar - received);
      let description = '';
      if (tx.entry_type === 'UDHAR') {
        description = tx.remarks ? `Udhar - ${tx.remarks}` : 'Udhar';
      } else {
        const modePart = tx.payment_mode ? ` (${tx.payment_mode})` : '';
        const voucherPart = tx.cash_book_voucher_number
          ? ` [Voucher #${tx.cash_book_voucher_number}]`
          : '';
        description = tx.remarks
          ? `Payment Received${modePart}${voucherPart} - ${tx.remarks}`
          : `Payment Received${modePart}${voucherPart}`;
      }
      return {
        id: tx.id,
        client_tx_id: tx.client_tx_id,
        entry_type: tx.entry_type,
        date: tx.entry_datetime || tx.entry_date,
        entry_date: tx.entry_date,
        entry_datetime: tx.entry_datetime,
        description,
        udhar,
        received,
        balance: runningBalance,
        payment_mode: tx.payment_mode,
        cash_book_voucher_id: tx.cash_book_voucher_id,
        cash_book_voucher_number: tx.cash_book_voucher_number,
        remarks: tx.remarks,
      };
    });

    return {
      success: true,
      offline: true,
      person,
      ledger,
    };
  },

  async addLocalUdharPerson(payload: {
    person_name: string;
    mobile_number?: string;
    client_tx_id?: string;
  }): Promise<any> {
    const clientTxId =
      payload.client_tx_id ||
      (typeof crypto !== 'undefined' && crypto.randomUUID
        ? crypto.randomUUID()
        : `UDH-PER-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`);
    const bodyPayload = {
      ...payload,
      client_tx_id: clientTxId,
    };

    const isOfflineMode =
      (typeof navigator !== 'undefined' && navigator.onLine === false) ||
      offlineSyncManager.getState().operatingMode === 'OFFLINE';

    if (!isOfflineMode) {
      try {
        const res = await authFetch('/api/enhancements/local-udhar/persons', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(bodyPayload),
        });
        const data = await parseJsonSafe(res);
        if (res.ok && data?.success) {
          await this.getLocalUdharRegister().catch(() => null);
          return data;
        }
        if (res.status < 500) {
          throw new Error(data?.error || 'Could not add person.');
        }
      } catch (err: any) {
        if (typeof navigator !== 'undefined' && navigator.onLine !== false && err?.message && !err.message.includes('Failed to fetch')) {
          throw err;
        }
      }
    }

    const snap = (await offlineStorage.getMeta('local_udhar_snapshot').catch(() => null)) || {
      persons: [],
      transactions: [],
      cashBankAccounts: [],
      receivables: null,
    };
    const persons: any[] = Array.isArray(snap.persons) ? [...snap.persons] : [];
    const newPerson = {
      id: Date.now(),
      client_tx_id: clientTxId,
      person_name: String(payload.person_name || '').trim(),
      mobile_number: String(payload.mobile_number || '').trim(),
      total_udhar: 0,
      total_received: 0,
      current_balance: 0,
      status: 'Active',
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      sync_status: 'local_saved',
    };
    persons.push(newPerson);
    persons.sort((a, b) => String(a.person_name || '').localeCompare(String(b.person_name || '')));
    await offlineStorage.setMeta('local_udhar_snapshot', {
      ...snap,
      persons,
      updated_at: new Date().toISOString(),
    });
    await offlineStorage.enqueueSync({
      client_tx_id: clientTxId,
      device_id: offlineSyncManager.getState().deviceId,
      action: 'ADD_LOCAL_UDHAR_PERSON',
      entity: 'local_udhar',
      local_id: newPerson.id,
      payload: bodyPayload,
      status: 'local_saved',
      server_persisted: false,
      cloud_confirmed: false,
      created_at: new Date().toISOString(),
    });
    await offlineSyncManager.refreshPendingCount();
    return { success: true, offline: true, person: newPerson };
  },

  async updateLocalUdharPerson(
    id: number,
    payload: { person_name: string; mobile_number?: string; client_tx_id?: string }
  ): Promise<any> {
    const isOfflineMode =
      (typeof navigator !== 'undefined' && navigator.onLine === false) ||
      offlineSyncManager.getState().operatingMode === 'OFFLINE';

    if (!isOfflineMode) {
      try {
        const res = await authFetch(`/api/enhancements/local-udhar/persons/${id}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
        const data = await parseJsonSafe(res);
        if (res.ok && data?.success) {
          await this.getLocalUdharRegister().catch(() => null);
          return data;
        }
        if (res.status < 500) {
          throw new Error(data?.error || 'Could not update person.');
        }
      } catch (err: any) {
        if (
          typeof navigator !== 'undefined' &&
          navigator.onLine !== false &&
          err?.message &&
          !err.message.includes('Failed to fetch')
        ) {
          throw err;
        }
      }
    }

    const snap = (await offlineStorage.getMeta('local_udhar_snapshot').catch(() => null)) || {
      persons: [],
      transactions: [],
    };
    const persons: any[] = Array.isArray(snap.persons) ? [...snap.persons] : [];
    const target = persons.find((p: any) => Number(p.id) === Number(id));
    const updatedPersons = persons.map((p: any) =>
      Number(p.id) === Number(id)
        ? {
            ...p,
            person_name: String(payload.person_name || p.person_name).trim(),
            mobile_number: payload.mobile_number ?? p.mobile_number,
            updated_at: new Date().toISOString(),
            sync_status: 'local_saved',
          }
        : p
    );
    const updatedTx = (Array.isArray(snap.transactions) ? snap.transactions : []).map((t: any) =>
      Number(t.person_id) === Number(id)
        ? { ...t, person_name: String(payload.person_name || t.person_name).trim() }
        : t
    );
    await offlineStorage.setMeta('local_udhar_snapshot', {
      ...snap,
      persons: updatedPersons,
      transactions: updatedTx,
      updated_at: new Date().toISOString(),
    });
    const queueTxId = `UDH-PER-UPD-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    await offlineStorage.enqueueSync({
      client_tx_id: queueTxId,
      device_id: offlineSyncManager.getState().deviceId,
      action: 'UPDATE_LOCAL_UDHAR_PERSON',
      entity: 'local_udhar',
      local_id: id,
      payload: {
        person_id: id,
        person_client_tx_id: payload.client_tx_id || target?.client_tx_id,
        person_name: String(payload.person_name || '').trim(),
        mobile_number: String(payload.mobile_number || '').trim(),
      },
      status: 'local_saved',
      server_persisted: false,
      cloud_confirmed: false,
      created_at: new Date().toISOString(),
    });
    await offlineSyncManager.refreshPendingCount();
    return {
      success: true,
      offline: true,
      person: updatedPersons.find((p: any) => Number(p.id) === Number(id)) || null,
    };
  },

  async updateLocalUdharTransaction(
    txId: number,
    payload: {
      entry_type?: 'UDHAR' | 'RECEIVE' | string;
      udhar_amount?: number;
      received_amount?: number;
      amount?: number;
      payment_mode?: 'Cash' | 'Bank';
      cash_bank_account_id?: number | null;
      remarks?: string;
      entry_client_tx_id?: string;
    }
  ): Promise<any> {
    const snapBefore = (await offlineStorage.getMeta('local_udhar_snapshot').catch(() => null)) || {
      persons: [],
      transactions: [],
    };
    const existingTx = (Array.isArray(snapBefore.transactions) ? snapBefore.transactions : []).find(
      (t: any) =>
        Number(t.id) === Number(txId) ||
        (payload.entry_client_tx_id && t.client_tx_id === payload.entry_client_tx_id)
    );

    const bodyPayload = {
      ...payload,
      tx_id: txId,
      entry_client_tx_id: payload.entry_client_tx_id || existingTx?.client_tx_id,
    };

    const isOfflineMode =
      (typeof navigator !== 'undefined' && navigator.onLine === false) ||
      offlineSyncManager.getState().operatingMode === 'OFFLINE';

    if (!isOfflineMode) {
      try {
        const res = await authFetch(`/api/enhancements/local-udhar/transactions/${txId}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(bodyPayload),
        });
        const data = await parseJsonSafe(res);
        if (res.ok && data?.success) {
          await this.getLocalUdharRegister().catch(() => null);
          return data;
        }
        if (res.status < 500) {
          throw new Error(data?.error || 'Could not update transaction.');
        }
      } catch (err: any) {
        if (
          typeof navigator !== 'undefined' &&
          navigator.onLine !== false &&
          err?.message &&
          !err.message.includes('Failed to fetch')
        ) {
          throw err;
        }
      }
    }

    // Offline fallback: update transaction in snapshot, recalculate person balance, update local cash_book if RECEIVE
    const transactions: any[] = Array.isArray(snapBefore.transactions)
      ? [...snapBefore.transactions]
      : [];
    const tIdx = transactions.findIndex(
      (t) =>
        Number(t.id) === Number(txId) ||
        (payload.entry_client_tx_id && t.client_tx_id === payload.entry_client_tx_id)
    );
    if (tIdx < 0) {
      throw new Error('Transaction not found in offline cache.');
    }

    const oldTx = transactions[tIdx];
    const entryType = String(oldTx.entry_type || payload.entry_type || 'UDHAR').toUpperCase();
    const nextRemarks =
      payload.remarks !== undefined
        ? String(payload.remarks || '').trim()
        : String(oldTx.remarks || '').trim();
    const nextAmount = round2Local(
      Number(
        payload.amount ??
          (entryType === 'RECEIVE'
            ? payload.received_amount ?? oldTx.received_amount
            : payload.udhar_amount ?? oldTx.udhar_amount)
      )
    );
    if (!Number.isFinite(nextAmount) || nextAmount <= 0) {
      throw new Error('Amount must be greater than 0.');
    }

    const nextMode =
      entryType === 'RECEIVE'
        ? payload.payment_mode || oldTx.payment_mode || 'Cash'
        : oldTx.payment_mode || '';

    const updatedTx = {
      ...oldTx,
      udhar_amount: entryType === 'UDHAR' ? nextAmount : 0,
      received_amount: entryType === 'RECEIVE' ? nextAmount : 0,
      payment_mode: nextMode,
      cash_bank_account_id:
        entryType === 'RECEIVE'
          ? payload.cash_bank_account_id !== undefined
            ? payload.cash_bank_account_id
            : oldTx.cash_bank_account_id
          : null,
      remarks: nextRemarks,
      updated_at: new Date().toISOString(),
      sync_status: 'local_saved',
    };
    transactions[tIdx] = updatedTx;

    const persons: any[] = Array.isArray(snapBefore.persons) ? [...snapBefore.persons] : [];
    const personId = Number(oldTx.person_id);
    let updatedPerson: any = null;
    const pIdx = persons.findIndex((p) => Number(p.id) === personId);
    if (pIdx >= 0) {
      const personTxs = transactions.filter((t) => Number(t.person_id) === personId);
      const totalUdhar = round2Local(
        personTxs.reduce((s, t) => s + Number(t.udhar_amount || 0), 0)
      );
      const totalReceived = round2Local(
        personTxs.reduce((s, t) => s + Number(t.received_amount || 0), 0)
      );
      updatedPerson = {
        ...persons[pIdx],
        total_udhar: totalUdhar,
        total_received: totalReceived,
        current_balance: round2Local(totalUdhar - totalReceived),
        updated_at: new Date().toISOString(),
      };
      persons[pIdx] = updatedPerson;
    }

    if (entryType === 'RECEIVE') {
      try {
        const allCb = await offlineStorage.getAll<any>('cash_book');
        const matchedCb = allCb.find(
          (v) =>
            (oldTx.client_tx_id && v.client_tx_id === `CB-${oldTx.client_tx_id}`) ||
            (oldTx.cash_book_voucher_number &&
              v.voucher_number === oldTx.cash_book_voucher_number)
        );
        if (matchedCb) {
          await offlineStorage.put('cash_book', {
            ...matchedCb,
            payment_mode: nextMode,
            cash_bank_account_id: updatedTx.cash_bank_account_id,
            amount: nextAmount,
            receipt_amount: nextAmount,
            net_amount: nextAmount,
            description: nextRemarks
              ? `Local Udhar Receipt (${oldTx.person_name || 'Local Udhar'}) - ${nextRemarks}`
              : `Local Udhar Receipt (${oldTx.person_name || 'Local Udhar'})`,
            sync_status: 'local_saved',
          });
        }
      } catch {
        // ignore if local cash_book record not cached
      }
    }

    await offlineStorage.setMeta('local_udhar_snapshot', {
      ...snapBefore,
      persons,
      transactions,
      updated_at: new Date().toISOString(),
    });

    const queueTxId = `UDH-UPD-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    await offlineStorage.enqueueSync({
      client_tx_id: queueTxId,
      device_id: offlineSyncManager.getState().deviceId,
      action: 'UPDATE_LOCAL_UDHAR_ENTRY',
      entity: 'local_udhar',
      local_id: updatedTx.id,
      payload: bodyPayload,
      status: 'local_saved',
      server_persisted: false,
      cloud_confirmed: false,
      created_at: new Date().toISOString(),
    });
    await offlineSyncManager.refreshPendingCount();

    return {
      success: true,
      offline: true,
      transaction: updatedTx,
      person: updatedPerson,
    };
  },

  async addLocalUdharEntry(payload: {
    person_id: number;
    person_client_tx_id?: string;
    person_name?: string;
    udhar_amount: number;
    remarks?: string;
    client_tx_id?: string;
  }): Promise<any> {
    const clientTxId =
      payload.client_tx_id ||
      (typeof crypto !== 'undefined' && crypto.randomUUID
        ? crypto.randomUUID()
        : `UDH-ENT-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`);

    const now = new Date();
    const pkt = getPakistanDateParts(now);
    const entryDate = getPakistanDateISO(now);
    const entryDateTime = `${entryDate} ${String(pkt.hour).padStart(2, '0')}:${String(
      pkt.minute
    ).padStart(2, '0')}:${String(pkt.second).padStart(2, '0')}`;

    const snapBefore = (await offlineStorage.getMeta('local_udhar_snapshot').catch(() => null)) || {
      persons: [],
      transactions: [],
    };
    const matchedPerson = (Array.isArray(snapBefore.persons) ? snapBefore.persons : []).find(
      (p: any) => Number(p.id) === Number(payload.person_id)
    );

    const bodyPayload = {
      ...payload,
      amount: payload.udhar_amount,
      person_client_tx_id: payload.person_client_tx_id || matchedPerson?.client_tx_id,
      entry_date: entryDate,
      entry_datetime: entryDateTime,
      client_tx_id: clientTxId,
    };

    const isOfflineMode =
      (typeof navigator !== 'undefined' && navigator.onLine === false) ||
      offlineSyncManager.getState().operatingMode === 'OFFLINE';

    if (!isOfflineMode) {
      try {
        const res = await authFetch('/api/enhancements/local-udhar/udhar', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(bodyPayload),
        });
        const data = await parseJsonSafe(res);
        if (res.ok && data?.success) {
          await this.getLocalUdharRegister().catch(() => null);
          return data;
        }
        if (res.status < 500) {
          throw new Error(data?.error || 'Failed to save Udhar entry.');
        }
      } catch (err: any) {
        if (typeof navigator !== 'undefined' && navigator.onLine !== false && err?.message && !err.message.includes('Failed to fetch')) {
          throw err;
        }
      }
    }

    const persons: any[] = Array.isArray(snapBefore.persons) ? [...snapBefore.persons] : [];
    const transactions: any[] = Array.isArray(snapBefore.transactions)
      ? [...snapBefore.transactions]
      : [];
    const amt = round2Local(payload.udhar_amount);
    let updatedPerson = matchedPerson;
    const pIdx = persons.findIndex((p) => Number(p.id) === Number(payload.person_id));
    if (pIdx >= 0) {
      const p = persons[pIdx];
      updatedPerson = {
        ...p,
        total_udhar: round2Local(Number(p.total_udhar || 0) + amt),
        current_balance: round2Local(Number(p.current_balance || 0) + amt),
        updated_at: entryDateTime,
      };
      persons[pIdx] = updatedPerson;
    }

    const txRecord = {
      id: Date.now(),
      client_tx_id: clientTxId,
      person_id: Number(payload.person_id),
      person_name: updatedPerson?.person_name || payload.person_name || '',
      entry_type: 'UDHAR',
      entry_date: entryDate,
      entry_datetime: entryDateTime,
      udhar_amount: amt,
      received_amount: 0,
      remarks: String(payload.remarks || '').trim(),
      sync_status: 'local_saved',
    };
    transactions.push(txRecord);

    await offlineStorage.setMeta('local_udhar_snapshot', {
      ...snapBefore,
      persons,
      transactions,
      updated_at: new Date().toISOString(),
    });
    await offlineStorage.enqueueSync({
      client_tx_id: clientTxId,
      device_id: offlineSyncManager.getState().deviceId,
      action: 'ADD_LOCAL_UDHAR_ENTRY',
      entity: 'local_udhar',
      local_id: txRecord.id,
      payload: bodyPayload,
      status: 'local_saved',
      server_persisted: false,
      cloud_confirmed: false,
      created_at: new Date().toISOString(),
    });
    await offlineSyncManager.refreshPendingCount();
    return {
      success: true,
      offline: true,
      transaction: txRecord,
      person: updatedPerson,
    };
  },

  async receiveLocalUdharPayment(payload: {
    person_id: number;
    person_client_tx_id?: string;
    person_name?: string;
    received_amount: number;
    payment_mode: 'Cash' | 'Bank';
    cash_bank_account_id?: number | null;
    remarks?: string;
    client_tx_id?: string;
  }): Promise<any> {
    const clientTxId =
      payload.client_tx_id ||
      (typeof crypto !== 'undefined' && crypto.randomUUID
        ? crypto.randomUUID()
        : `UDH-RCV-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`);

    const now = new Date();
    const pkt = getPakistanDateParts(now);
    const entryDate = getPakistanDateISO(now);
    const entryDateTime = `${entryDate} ${String(pkt.hour).padStart(2, '0')}:${String(
      pkt.minute
    ).padStart(2, '0')}:${String(pkt.second).padStart(2, '0')}`;

    const snapBefore = (await offlineStorage.getMeta('local_udhar_snapshot').catch(() => null)) || {
      persons: [],
      transactions: [],
    };
    const matchedPerson = (Array.isArray(snapBefore.persons) ? snapBefore.persons : []).find(
      (p: any) => Number(p.id) === Number(payload.person_id)
    );

    const bodyPayload = {
      ...payload,
      amount: payload.received_amount,
      person_client_tx_id: payload.person_client_tx_id || matchedPerson?.client_tx_id,
      entry_date: entryDate,
      entry_datetime: entryDateTime,
      client_tx_id: clientTxId,
    };

    const isOfflineMode =
      (typeof navigator !== 'undefined' && navigator.onLine === false) ||
      offlineSyncManager.getState().operatingMode === 'OFFLINE';

    if (!isOfflineMode) {
      try {
        const res = await authFetch('/api/enhancements/local-udhar/receive-payment', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(bodyPayload),
        });
        const data = await parseJsonSafe(res);
        if (res.ok && data?.success) {
          await this.getLocalUdharRegister().catch(() => null);
          return {
            ...data,
            voucher_number:
              data.voucher_number ||
              data.cashBookVoucher?.voucher_number ||
              data.transaction?.cash_book_voucher_number ||
              '',
          };
        }
        if (res.status < 500) {
          throw new Error(data?.error || 'Failed to record payment receipt.');
        }
      } catch (err: any) {
        if (typeof navigator !== 'undefined' && navigator.onLine !== false && err?.message && !err.message.includes('Failed to fetch')) {
          throw err;
        }
      }
    }

    // Offline fallback: update local udhar person/tx + record linked receipt in local cash_book store
    const persons: any[] = Array.isArray(snapBefore.persons) ? [...snapBefore.persons] : [];
    const transactions: any[] = Array.isArray(snapBefore.transactions)
      ? [...snapBefore.transactions]
      : [];
    const amt = round2Local(payload.received_amount);
    let updatedPerson = matchedPerson;
    const pIdx = persons.findIndex((p) => Number(p.id) === Number(payload.person_id));
    if (pIdx >= 0) {
      const p = persons[pIdx];
      updatedPerson = {
        ...p,
        total_received: round2Local(Number(p.total_received || 0) + amt),
        current_balance: round2Local(Number(p.current_balance || 0) - amt),
        updated_at: entryDateTime,
      };
      persons[pIdx] = updatedPerson;
    }

    const voucherNo = `CBR-LOC-${Date.now().toString().slice(-6)}`;
    const personLabel = updatedPerson?.person_name || payload.person_name || 'Local Udhar';
    await offlineStorage.put('cash_book', {
      id: Date.now(),
      client_tx_id: `CB-${clientTxId}`,
      voucher_number: voucherNo,
      voucher_date: entryDate,
      transaction_type: 'Receipt',
      payment_mode: payload.payment_mode,
      cash_bank_account_id: payload.cash_bank_account_id || null,
      party_name: `Local Udhar - ${personLabel}`,
      description: payload.remarks
        ? `Local Udhar Receipt (${personLabel}) - ${payload.remarks}`
        : `Local Udhar Receipt (${personLabel})`,
      amount: amt,
      status: 'posted',
      sync_status: 'local_saved',
      created_at: new Date().toISOString(),
    });

    const txRecord = {
      id: Date.now() + 1,
      client_tx_id: clientTxId,
      person_id: Number(payload.person_id),
      person_name: personLabel,
      entry_type: 'RECEIVE',
      entry_date: entryDate,
      entry_datetime: entryDateTime,
      udhar_amount: 0,
      received_amount: amt,
      payment_mode: payload.payment_mode,
      cash_book_voucher_number: voucherNo,
      remarks: String(payload.remarks || '').trim(),
      sync_status: 'local_saved',
    };
    transactions.push(txRecord);

    await offlineStorage.setMeta('local_udhar_snapshot', {
      ...snapBefore,
      persons,
      transactions,
      updated_at: new Date().toISOString(),
    });
    await offlineStorage.enqueueSync({
      client_tx_id: clientTxId,
      device_id: offlineSyncManager.getState().deviceId,
      action: 'RECEIVE_LOCAL_UDHAR_PAYMENT',
      entity: 'local_udhar',
      local_id: txRecord.id,
      payload: bodyPayload,
      status: 'local_saved',
      server_persisted: false,
      cloud_confirmed: false,
      created_at: new Date().toISOString(),
    });
    await offlineSyncManager.refreshPendingCount();
    return {
      success: true,
      offline: true,
      transaction: txRecord,
      person: updatedPerson,
      voucher_number: voucherNo,
    };
  },

  async getCommittees(): Promise<any> {
    const res = await authFetch('/api/committees');
    return await parseJsonSafe(res);
  },
  async addCommittee(payload: any): Promise<any> {
    const res = await authFetch('/api/committees', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    return await parseJsonSafe(res);
  },
  async recordCommitteePayment(payload: any): Promise<any> {
    const res = await authFetch('/api/committees/payment', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    return await parseJsonSafe(res);
  },
  async recordCommitteeReceive(payload: any): Promise<any> {
    const res = await authFetch('/api/committees/receive', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    return await parseJsonSafe(res);
  },
  async getCommitteeLedger(committeeId: number): Promise<any> {
    const res = await authFetch(`/api/committees/${committeeId}/ledger`);
    return await parseJsonSafe(res);
  },
};

