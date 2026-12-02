import type { NavTabId } from '../components/layout/Sidebar';
import type { QuickAccessConfig, QuickShortcutItem } from '../types/quickAccess';
import { buildDefaultQuickShortcuts } from '../utils/quickAccessCatalog';
import { offlineStorage } from './offlineStorage';

const QUICK_ACCESS_STORAGE_KEY = 'ams_quick_access_shortcuts_v1';

function sanitizeShortcut(raw: any, idx: number): QuickShortcutItem | null {
  if (!raw || typeof raw !== 'object') return null;
  const label = String(raw.label || '').trim();
  const target = raw.target;
  if (!label || !target || typeof target !== 'object') return null;
  if (target.kind === 'tab' && typeof target.tabId === 'string' && target.tabId.trim()) {
    return {
      id: String(raw.id || `sc-${idx}-${Date.now()}`),
      label,
      category: String(raw.category || 'Workspace'),
      target: { kind: 'tab', tabId: target.tabId as NavTabId },
      icon: raw.icon || 'star',
      color: raw.color || 'emerald',
    };
  }
  if (target.kind === 'action' && target.actionId === 'open-sync') {
    return {
      id: String(raw.id || `sc-${idx}-${Date.now()}`),
      label,
      category: String(raw.category || 'System & Settings'),
      target: { kind: 'action', actionId: 'open-sync' },
      icon: raw.icon || 'refresh-cw',
      color: raw.color || 'sky',
    };
  }
  return null;
}

function normalizeConfig(raw: any): QuickAccessConfig | null {
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.shortcuts)) {
    return null;
  }
  const shortcuts = raw.shortcuts
    .map((item: any, idx: number) => sanitizeShortcut(item, idx))
    .filter((item: QuickShortcutItem | null): item is QuickShortcutItem => item !== null);
  return {
    version: 1,
    shortcuts,
    defaultAfterLogin: Boolean(raw.defaultAfterLogin),
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : new Date().toISOString(),
  };
}

export function createDefaultQuickAccessConfig(defaultAfterLogin = false): QuickAccessConfig {
  return {
    version: 1,
    shortcuts: buildDefaultQuickShortcuts(),
    defaultAfterLogin,
    updatedAt: new Date().toISOString(),
  };
}

export function loadQuickAccessConfigSync(): QuickAccessConfig {
  if (typeof window !== 'undefined') {
    try {
      const raw = window.localStorage.getItem(QUICK_ACCESS_STORAGE_KEY);
      if (raw) {
        const parsed = normalizeConfig(JSON.parse(raw));
        if (parsed) return parsed;
      }
    } catch {
      // ignore storage read errors
    }
  }
  return createDefaultQuickAccessConfig(false);
}

export async function hydrateQuickAccessConfig(): Promise<QuickAccessConfig> {
  // Prefer localStorage if present; otherwise check IndexedDB sync_meta; only seed defaults if neither exists
  if (typeof window !== 'undefined') {
    try {
      const rawLocal = window.localStorage.getItem(QUICK_ACCESS_STORAGE_KEY);
      if (rawLocal) {
        const parsedLocal = normalizeConfig(JSON.parse(rawLocal));
        if (parsedLocal) {
          // Ensure IndexedDB mirror is up-to-date without overwriting local customizations
          try {
            const dbMeta = await offlineStorage.getMeta(QUICK_ACCESS_STORAGE_KEY);
            if (!dbMeta) {
              await offlineStorage.setMeta(QUICK_ACCESS_STORAGE_KEY, parsedLocal);
            }
          } catch {
            // ignore IndexedDB unavailability
          }
          return parsedLocal;
        }
      }
    } catch {
      // ignore localStorage read errors
    }
  }

  try {
    const dbVal = await offlineStorage.getMeta(QUICK_ACCESS_STORAGE_KEY);
    const parsedDb = normalizeConfig(dbVal);
    if (parsedDb) {
      if (typeof window !== 'undefined') {
        try {
          window.localStorage.setItem(QUICK_ACCESS_STORAGE_KEY, JSON.stringify(parsedDb));
        } catch {
          // ignore
        }
      }
      return parsedDb;
    }
  } catch {
    // ignore IndexedDB unavailability
  }

  const initial = createDefaultQuickAccessConfig(false);
  await saveQuickAccessConfig(initial);
  return initial;
}

export async function saveQuickAccessConfig(config: QuickAccessConfig): Promise<QuickAccessConfig> {
  const toSave: QuickAccessConfig = {
    version: 1,
    shortcuts: config.shortcuts,
    defaultAfterLogin: Boolean(config.defaultAfterLogin),
    updatedAt: new Date().toISOString(),
  };

  if (typeof window !== 'undefined') {
    try {
      window.localStorage.setItem(QUICK_ACCESS_STORAGE_KEY, JSON.stringify(toSave));
    } catch {
      // ignore localStorage quota/availability errors
    }
  }

  try {
    await offlineStorage.setMeta(QUICK_ACCESS_STORAGE_KEY, toSave);
  } catch {
    // ignore IndexedDB errors
  }

  return toSave;
}

export function getInitialLandingTab(): NavTabId {
  const cfg = loadQuickAccessConfigSync();
  return cfg.defaultAfterLogin ? 'quick-access' : 'dashboard';
}
