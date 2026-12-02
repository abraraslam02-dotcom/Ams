import type { NavTabId } from '../components/layout/Sidebar';

export type ShortcutTarget =
  | { kind: 'tab'; tabId: NavTabId }
  | { kind: 'action'; actionId: 'open-sync' };

export type ShortcutIconId =
  | 'shopping-cart'
  | 'shopping-bag'
  | 'wallet'
  | 'database'
  | 'refresh-cw'
  | 'package-plus'
  | 'package'
  | 'user-plus'
  | 'truck'
  | 'book-open'
  | 'file-text'
  | 'bar-chart'
  | 'trending-up'
  | 'boxes'
  | 'warehouse'
  | 'receipt'
  | 'landmark'
  | 'star'
  | 'zap'
  | 'calculator'
  | 'credit-card'
  | 'banknote'
  | 'clipboard-list'
  | 'users'
  | 'shield-check'
  | 'settings'
  | 'printer'
  | 'clock'
  | 'tag'
  | 'percent'
  | 'gift'
  | 'layers'
  | 'calendar'
  | 'briefcase'
  | 'pill'
  | 'heart'
  | 'bookmark'
  | 'search';

export type ShortcutColorId =
  | 'emerald'
  | 'sky'
  | 'amber'
  | 'indigo'
  | 'teal'
  | 'rose'
  | 'violet'
  | 'slate';

export interface QuickShortcutItem {
  id: string;
  label: string;
  category: string;
  target: ShortcutTarget;
  icon: ShortcutIconId;
  color?: ShortcutColorId;
}

export interface QuickAccessConfig {
  version: 1;
  shortcuts: QuickShortcutItem[];
  defaultAfterLogin: boolean;
  updatedAt: string;
}

export interface ErpModuleCatalogEntry {
  key: string;
  defaultLabel: string;
  category: string;
  target: ShortcutTarget;
  defaultIcon: ShortcutIconId;
  defaultColor: ShortcutColorId;
  keywords?: string;
}
