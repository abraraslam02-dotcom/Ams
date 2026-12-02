import React, { useState, useEffect, useMemo } from 'react';
import {
  ShoppingCart,
  ShoppingBag,
  Wallet,
  Database,
  RefreshCw,
  PackagePlus,
  Package,
  UserPlus,
  Truck,
  BookOpen,
  FileText,
  BarChart3,
  TrendingUp,
  Boxes,
  Warehouse,
  Receipt,
  Landmark,
  Star,
  Zap,
  Calculator,
  CreditCard,
  Banknote,
  ClipboardList,
  Users,
  ShieldCheck,
  Settings,
  Printer,
  Clock,
  Tag,
  Percent,
  Gift,
  Layers,
  Calendar,
  Briefcase,
  Pill,
  Heart,
  Bookmark,
  Search,
  Plus,
  Pencil,
  Trash2,
  GripVertical,
  RotateCcw,
  Check,
  X,
  Home,
  ChevronLeft,
  ChevronRight,
  SlidersHorizontal,
} from 'lucide-react';
import type { NavTabId } from '../layout/Sidebar';
import type {
  ErpModuleCatalogEntry,
  QuickAccessConfig,
  QuickShortcutItem,
  ShortcutColorId,
  ShortcutIconId,
} from '../../types/quickAccess';
import {
  ERP_MODULE_CATALOG,
  SHORTCUT_COLOR_STYLES,
  SHORTCUT_ICON_OPTIONS,
} from '../../utils/quickAccessCatalog';
import {
  createDefaultQuickAccessConfig,
  hydrateQuickAccessConfig,
  loadQuickAccessConfigSync,
  saveQuickAccessConfig,
} from '../../services/quickAccessStorage';

interface QuickAccessViewProps {
  onSelectTab: (tab: NavTabId) => void;
  canAccessTab?: (tab: NavTabId) => boolean;
}

const ICON_COMPONENTS: Record<ShortcutIconId, React.FC<{ className?: string }>> = {
  'shopping-cart': ShoppingCart,
  'shopping-bag': ShoppingBag,
  wallet: Wallet,
  database: Database,
  'refresh-cw': RefreshCw,
  'package-plus': PackagePlus,
  package: Package,
  'user-plus': UserPlus,
  truck: Truck,
  'book-open': BookOpen,
  'file-text': FileText,
  'bar-chart': BarChart3,
  'trending-up': TrendingUp,
  boxes: Boxes,
  warehouse: Warehouse,
  receipt: Receipt,
  landmark: Landmark,
  star: Star,
  zap: Zap,
  calculator: Calculator,
  'credit-card': CreditCard,
  banknote: Banknote,
  'clipboard-list': ClipboardList,
  users: Users,
  'shield-check': ShieldCheck,
  settings: Settings,
  printer: Printer,
  clock: Clock,
  tag: Tag,
  percent: Percent,
  gift: Gift,
  layers: Layers,
  calendar: Calendar,
  briefcase: Briefcase,
  pill: Pill,
  heart: Heart,
  bookmark: Bookmark,
  search: Search,
};

function ShortcutIcon({
  icon,
  className = 'w-5 h-5',
}: {
  icon: ShortcutIconId;
  className?: string;
}) {
  const Comp = ICON_COMPONENTS[icon] || Star;
  return <Comp className={className} />;
}

export const QuickAccessView: React.FC<QuickAccessViewProps> = ({
  onSelectTab,
  canAccessTab,
}) => {
  const [config, setConfig] = useState<QuickAccessConfig>(() => loadQuickAccessConfigSync());
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [customizeMode, setCustomizeMode] = useState<boolean>(false);
  const [confirmRestoreDefaults, setConfirmRestoreDefaults] = useState<boolean>(false);

  // Drag & Drop state
  const [draggedId, setDraggedId] = useState<string | null>(null);
  const [dragOverId, setDragOverId] = useState<string | null>(null);

  // Add Shortcut Modal state
  const [addModalOpen, setAddModalOpen] = useState<boolean>(false);
  const [catalogSearch, setCatalogSearch] = useState<string>('');
  const [selectedCategory, setSelectedCategory] = useState<string>('All');
  const [draftCatalogEntry, setDraftCatalogEntry] = useState<ErpModuleCatalogEntry | null>(null);
  const [draftAddLabel, setDraftAddLabel] = useState<string>('');
  const [draftAddIcon, setDraftAddIcon] = useState<ShortcutIconId>('star');
  const [draftAddColor, setDraftAddColor] = useState<ShortcutColorId>('emerald');

  // Edit Shortcut Modal state
  const [editingShortcut, setEditingShortcut] = useState<QuickShortcutItem | null>(null);
  const [editLabel, setEditLabel] = useState<string>('');
  const [editIcon, setEditIcon] = useState<ShortcutIconId>('star');
  const [editColor, setEditColor] = useState<ShortcutColorId>('emerald');

  // Hydrate from IndexedDB on mount if needed (never overwrites existing local customizations)
  useEffect(() => {
    let active = true;
    hydrateQuickAccessConfig().then((hydrated) => {
      if (active) setConfig(hydrated);
    });
    return () => {
      active = false;
    };
  }, []);

  const persistConfig = (next: QuickAccessConfig) => {
    setConfig(next);
    void saveQuickAccessConfig(next);
  };

  const handleLaunchShortcut = (shortcut: QuickShortcutItem) => {
    if (customizeMode) {
      openEditModal(shortcut);
      return;
    }
    if (shortcut.target.kind === 'action' && shortcut.target.actionId === 'open-sync') {
      window.dispatchEvent(new CustomEvent('ams-open-manual-sync'));
      return;
    }
    if (shortcut.target.kind === 'tab') {
      onSelectTab(shortcut.target.tabId);
    }
  };

  // Permitted ERP catalog entries
  const permittedCatalog = useMemo(() => {
    return ERP_MODULE_CATALOG.filter((entry) => {
      if (entry.target.kind === 'action') return true;
      return canAccessTab ? canAccessTab(entry.target.tabId) : true;
    });
  }, [canAccessTab]);

  const categories = useMemo(() => {
    const seen = new Set<string>();
    const list: string[] = ['All'];
    for (const item of permittedCatalog) {
      if (!seen.has(item.category)) {
        seen.add(item.category);
        list.push(item.category);
      }
    }
    return list;
  }, [permittedCatalog]);

  // Filter current shortcuts
  const visibleShortcuts = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return config.shortcuts;
    return config.shortcuts.filter(
      (s) => s.label.toLowerCase().includes(q) || s.category.toLowerCase().includes(q)
    );
  }, [config.shortcuts, searchQuery]);

  // Matching modules from full ERP catalog when user searches on the main page
  const quickSearchAddSuggestions = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return [];
    return permittedCatalog
      .filter(
        (m) =>
          m.defaultLabel.toLowerCase().includes(q) ||
          m.category.toLowerCase().includes(q) ||
          (m.keywords && m.keywords.toLowerCase().includes(q))
      )
      .slice(0, 8);
  }, [permittedCatalog, searchQuery]);

  // Filtered catalog inside Add Modal
  const filteredCatalogForModal = useMemo(() => {
    const q = catalogSearch.trim().toLowerCase();
    return permittedCatalog.filter((entry) => {
      if (selectedCategory !== 'All' && entry.category !== selectedCategory) return false;
      if (!q) return true;
      return (
        entry.defaultLabel.toLowerCase().includes(q) ||
        entry.category.toLowerCase().includes(q) ||
        (entry.keywords && entry.keywords.toLowerCase().includes(q))
      );
    });
  }, [permittedCatalog, selectedCategory, catalogSearch]);

  const handleToggleDefaultAfterLogin = () => {
    persistConfig({
      ...config,
      defaultAfterLogin: !config.defaultAfterLogin,
      updatedAt: new Date().toISOString(),
    });
  };

  const handleRemoveShortcut = (id: string) => {
    persistConfig({
      ...config,
      shortcuts: config.shortcuts.filter((s) => s.id !== id),
      updatedAt: new Date().toISOString(),
    });
  };

  const handleMoveShortcut = (index: number, direction: -1 | 1) => {
    const targetIdx = index + direction;
    if (targetIdx < 0 || targetIdx >= config.shortcuts.length) return;
    const nextList = [...config.shortcuts];
    const [moved] = nextList.splice(index, 1);
    nextList.splice(targetIdx, 0, moved);
    persistConfig({
      ...config,
      shortcuts: nextList,
      updatedAt: new Date().toISOString(),
    });
  };

  const handleDropReorder = (targetId: string) => {
    if (!draggedId || draggedId === targetId) {
      setDraggedId(null);
      setDragOverId(null);
      return;
    }
    const fromIdx = config.shortcuts.findIndex((s) => s.id === draggedId);
    const toIdx = config.shortcuts.findIndex((s) => s.id === targetId);
    if (fromIdx === -1 || toIdx === -1) {
      setDraggedId(null);
      setDragOverId(null);
      return;
    }
    const nextList = [...config.shortcuts];
    const [moved] = nextList.splice(fromIdx, 1);
    nextList.splice(toIdx, 0, moved);
    persistConfig({
      ...config,
      shortcuts: nextList,
      updatedAt: new Date().toISOString(),
    });
    setDraggedId(null);
    setDragOverId(null);
  };

  const handleQuickAddFromCatalog = (
    entry: ErpModuleCatalogEntry,
    customLabel?: string,
    customIcon?: ShortcutIconId,
    customColor?: ShortcutColorId
  ) => {
    const label = (customLabel || entry.defaultLabel).trim() || entry.defaultLabel;
    const newItem: QuickShortcutItem = {
      id: `sc-${entry.key}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      label,
      category: entry.category,
      target: entry.target,
      icon: customIcon || entry.defaultIcon,
      color: customColor || entry.defaultColor,
    };
    persistConfig({
      ...config,
      shortcuts: [...config.shortcuts, newItem],
      updatedAt: new Date().toISOString(),
    });
  };

  const openAddModal = () => {
    setCatalogSearch('');
    setSelectedCategory('All');
    setDraftCatalogEntry(null);
    setAddModalOpen(true);
  };

  const selectEntryToCustomizeAndAdd = (entry: ErpModuleCatalogEntry) => {
    setDraftCatalogEntry(entry);
    setDraftAddLabel(entry.defaultLabel);
    setDraftAddIcon(entry.defaultIcon);
    setDraftAddColor(entry.defaultColor);
  };

  const handleConfirmCustomAdd = (e: React.FormEvent) => {
    e.preventDefault();
    if (!draftCatalogEntry) return;
    handleQuickAddFromCatalog(draftCatalogEntry, draftAddLabel, draftAddIcon, draftAddColor);
    setDraftCatalogEntry(null);
    setAddModalOpen(false);
  };

  const openEditModal = (shortcut: QuickShortcutItem) => {
    setEditingShortcut(shortcut);
    setEditLabel(shortcut.label);
    setEditIcon(shortcut.icon);
    setEditColor(shortcut.color || 'emerald');
  };

  const handleSaveEdit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingShortcut) return;
    const cleanLabel = editLabel.trim() || editingShortcut.label;
    persistConfig({
      ...config,
      shortcuts: config.shortcuts.map((s) =>
        s.id === editingShortcut.id
          ? { ...s, label: cleanLabel, icon: editIcon, color: editColor }
          : s
      ),
      updatedAt: new Date().toISOString(),
    });
    setEditingShortcut(null);
  };

  const handleRestoreDefaults = () => {
    const restored = createDefaultQuickAccessConfig(config.defaultAfterLogin);
    persistConfig(restored);
    setConfirmRestoreDefaults(false);
  };

  const isDragEnabled = customizeMode && !searchQuery.trim();

  return (
    <div className="space-y-4 font-sans">
      {/* Compact Workspace Toolbar */}
      <div className="bg-white border border-slate-200 rounded-xl p-4 space-y-3">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
          <div>
            <h2 className="text-lg font-bold text-slate-900 tracking-tight">
              My Shortcuts
            </h2>
            <p className="text-xs text-slate-500 mt-0.5 tabular-nums">
              {config.shortcuts.length} shortcuts &middot; Instant offline &amp; online access to daily store operations
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {/* Search Box */}
            <div className="relative w-full sm:w-64">
              <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Search shortcuts or features..."
                className="w-full h-9 pl-8 pr-7 rounded-lg border border-slate-200 bg-slate-50 focus:bg-white text-xs text-slate-900 placeholder-slate-400 outline-none focus:border-emerald-500 focus:ring-2 focus:ring-emerald-500/20"
              />
              {searchQuery && (
                <button
                  type="button"
                  onClick={() => setSearchQuery('')}
                  className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-700 cursor-pointer"
                  aria-label="Clear search"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              )}
            </div>

            {/* Default Landing Page Toggle */}
            <button
              type="button"
              onClick={handleToggleDefaultAfterLogin}
              aria-pressed={config.defaultAfterLogin}
              className={`h-9 px-3 rounded-lg border text-xs font-semibold flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer transition-colors ${
                config.defaultAfterLogin
                  ? 'bg-emerald-50 border-emerald-300 text-emerald-800'
                  : 'bg-white border-slate-200 text-slate-700 hover:bg-slate-50'
              }`}
              title="Open Quick Access automatically after login instead of Dashboard Overview"
            >
              <Home className="w-3.5 h-3.5" />
              <span>
                {config.defaultAfterLogin ? 'Default Page After Login: On' : 'Set as Default Landing Page'}
              </span>
            </button>

            {/* Customize Mode Toggle */}
            <button
              type="button"
              onClick={() => {
                setCustomizeMode((prev) => !prev);
                setConfirmRestoreDefaults(false);
              }}
              aria-pressed={customizeMode}
              className={`h-9 px-3.5 rounded-lg border text-xs font-semibold flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer transition-colors ${
                customizeMode
                  ? 'bg-slate-900 border-slate-900 text-white'
                  : 'bg-white border-slate-200 text-slate-700 hover:bg-slate-50'
              }`}
            >
              <SlidersHorizontal className="w-3.5 h-3.5" />
              <span>{customizeMode ? 'Done Customizing' : 'Customize'}</span>
            </button>

            {/* Add Shortcut (+) Primary CTA */}
            <button
              type="button"
              onClick={openAddModal}
              className="h-9 px-4 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-bold flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer transition-colors"
            >
              <Plus className="w-4 h-4" />
              <span>Add Shortcut</span>
            </button>
          </div>
        </div>

        {/* Customize Mode Secondary Action Strip */}
        {customizeMode && (
          <div className="pt-3 border-t border-slate-100 flex flex-wrap items-center justify-between gap-2 text-xs">
            <span className="text-slate-600">
              {searchQuery.trim()
                ? 'Clear search to drag and reorder tiles, or click Edit / Remove on any shortcut.'
                : 'Drag any tile to rearrange order, or click Edit to rename and change its icon.'}
            </span>

            {!confirmRestoreDefaults ? (
              <button
                type="button"
                onClick={() => setConfirmRestoreDefaults(true)}
                className="px-3 py-1.5 rounded-lg border border-slate-200 text-slate-700 hover:bg-slate-50 text-xs font-semibold flex items-center gap-1.5 cursor-pointer whitespace-nowrap shrink-0"
              >
                <RotateCcw className="w-3.5 h-3.5 text-slate-500" />
                <span>Restore Defaults</span>
              </button>
            ) : (
              <div className="flex items-center gap-2">
                <span className="text-xs font-semibold text-rose-700">
                  Reset shortcuts to original 17 defaults?
                </span>
                <button
                  type="button"
                  onClick={handleRestoreDefaults}
                  className="px-3 py-1 rounded-lg bg-rose-600 hover:bg-rose-500 text-white text-xs font-bold cursor-pointer"
                >
                  Confirm Reset
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmRestoreDefaults(false)}
                  className="px-2.5 py-1 rounded-lg border border-slate-200 text-slate-600 hover:bg-slate-50 text-xs font-semibold cursor-pointer"
                >
                  Cancel
                </button>
              </div>
            )}
          </div>
        )}
      </div>

      {/* Main Shortcuts Grid */}
      {config.shortcuts.length === 0 ? (
        <div className="bg-white border border-slate-200 rounded-xl p-10 text-center space-y-3">
          <div className="w-11 h-11 rounded-xl bg-slate-100 text-slate-500 flex items-center justify-center mx-auto">
            <Star className="w-5 h-5" />
          </div>
          <div className="space-y-1">
            <h3 className="text-sm font-bold text-slate-900">No shortcuts added yet</h3>
            <p className="text-xs text-slate-500 max-w-md mx-auto">
              Add your most used store modules or restore the 17 default daily operation shortcuts.
            </p>
          </div>
          <div className="flex items-center justify-center gap-2 pt-1">
            <button
              type="button"
              onClick={openAddModal}
              className="px-4 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-bold inline-flex items-center gap-1.5 cursor-pointer"
            >
              <Plus className="w-4 h-4" />
              <span>Add Shortcut</span>
            </button>
            <button
              type="button"
              onClick={handleRestoreDefaults}
              className="px-4 py-2 rounded-lg border border-slate-200 text-slate-700 hover:bg-slate-50 text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer"
            >
              <RotateCcw className="w-3.5 h-3.5" />
              <span>Restore Defaults</span>
            </button>
          </div>
        </div>
      ) : visibleShortcuts.length === 0 ? (
        <div className="bg-white border border-slate-200 rounded-xl p-8 text-center space-y-2">
          <p className="text-sm font-semibold text-slate-800">
            No pinned shortcuts match &ldquo;{searchQuery.trim()}&rdquo;
          </p>
          <p className="text-xs text-slate-500">
            Check the matching features below to add one to your Quick Access grid.
          </p>
        </div>
      ) : (
        <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6 gap-2.5">
          {visibleShortcuts.map((shortcut) => {
            const realIndex = config.shortcuts.findIndex((s) => s.id === shortcut.id);
            const colorStyle =
              SHORTCUT_COLOR_STYLES[shortcut.color || 'emerald'] || SHORTCUT_COLOR_STYLES.emerald;
            const isDragging = draggedId === shortcut.id;
            const isDropTarget = dragOverId === shortcut.id && draggedId !== shortcut.id;

            if (customizeMode) {
              return (
                <div
                  key={shortcut.id}
                  draggable={isDragEnabled}
                  onDragStart={(e) => {
                    if (!isDragEnabled) return;
                    setDraggedId(shortcut.id);
                    e.dataTransfer.effectAllowed = 'move';
                    e.dataTransfer.setData('text/plain', shortcut.id);
                  }}
                  onDragOver={(e) => {
                    if (!isDragEnabled) return;
                    e.preventDefault();
                    e.dataTransfer.dropEffect = 'move';
                    if (dragOverId !== shortcut.id) setDragOverId(shortcut.id);
                  }}
                  onDragLeave={() => {
                    if (dragOverId === shortcut.id) setDragOverId(null);
                  }}
                  onDrop={(e) => {
                    if (!isDragEnabled) return;
                    e.preventDefault();
                    handleDropReorder(shortcut.id);
                  }}
                  onDragEnd={() => {
                    setDraggedId(null);
                    setDragOverId(null);
                  }}
                  className={`relative bg-white rounded-xl border p-3 flex flex-col justify-between gap-2.5 transition-all select-none ${
                    isDragging
                      ? 'opacity-50 border-emerald-400'
                      : isDropTarget
                      ? 'border-emerald-500 ring-2 ring-emerald-500/40 bg-emerald-50/30'
                      : 'border-slate-200 hover:border-slate-300'
                  } ${isDragEnabled ? 'cursor-grab active:cursor-grabbing' : ''}`}
                >
                  <div className="flex items-start justify-between gap-2">
                    <div
                      onClick={() => openEditModal(shortcut)}
                      className={`w-9 h-9 rounded-lg border flex items-center justify-center shrink-0 cursor-pointer ${colorStyle.tileBg} ${colorStyle.iconText}`}
                      title="Click to change icon or rename"
                    >
                      <ShortcutIcon icon={shortcut.icon} className="w-4.5 h-4.5" />
                    </div>

                    <div className="flex items-center gap-0.5">
                      {isDragEnabled && (
                        <span
                          className="p-1 text-slate-400"
                          title="Drag tile to reorder"
                          aria-hidden="true"
                        >
                          <GripVertical className="w-3.5 h-3.5" />
                        </span>
                      )}
                      <button
                        type="button"
                        onClick={() => openEditModal(shortcut)}
                        className="p-1.5 rounded-md text-slate-500 hover:text-slate-900 hover:bg-slate-100 cursor-pointer"
                        title={`Edit "${shortcut.label}"`}
                        aria-label={`Edit ${shortcut.label}`}
                      >
                        <Pencil className="w-3.5 h-3.5" />
                      </button>
                      <button
                        type="button"
                        onClick={() => handleRemoveShortcut(shortcut.id)}
                        className="p-1.5 rounded-md text-slate-400 hover:text-rose-600 hover:bg-rose-50 cursor-pointer"
                        title={`Remove "${shortcut.label}"`}
                        aria-label={`Remove ${shortcut.label}`}
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>

                  <div
                    onClick={() => openEditModal(shortcut)}
                    className="min-w-0 cursor-pointer"
                  >
                    <div className="text-[13px] font-semibold text-slate-900 leading-snug line-clamp-2">
                      {shortcut.label}
                    </div>
                    <div className="text-[11px] text-slate-500 truncate mt-0.5">
                      {shortcut.category}
                    </div>
                  </div>

                  {!searchQuery.trim() && (
                    <div className="flex items-center justify-between pt-1.5 border-t border-slate-100">
                      <button
                        type="button"
                        onClick={() => handleMoveShortcut(realIndex, -1)}
                        disabled={realIndex <= 0}
                        className="px-1.5 py-0.5 rounded text-slate-500 hover:bg-slate-100 hover:text-slate-800 disabled:opacity-30 cursor-pointer disabled:cursor-not-allowed"
                        title="Move left"
                        aria-label={`Move ${shortcut.label} earlier`}
                      >
                        <ChevronLeft className="w-3.5 h-3.5" />
                      </button>
                      <span className="text-[10px] font-mono tabular-nums text-slate-400">
                        #{realIndex + 1}
                      </span>
                      <button
                        type="button"
                        onClick={() => handleMoveShortcut(realIndex, 1)}
                        disabled={realIndex >= config.shortcuts.length - 1}
                        className="px-1.5 py-0.5 rounded text-slate-500 hover:bg-slate-100 hover:text-slate-800 disabled:opacity-30 cursor-pointer disabled:cursor-not-allowed"
                        title="Move right"
                        aria-label={`Move ${shortcut.label} later`}
                      >
                        <ChevronRight className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  )}
                </div>
              );
            }

            return (
              <button
                key={shortcut.id}
                type="button"
                onClick={() => handleLaunchShortcut(shortcut)}
                className="group bg-white hover:bg-slate-50/70 rounded-xl border border-slate-200 hover:border-emerald-400 p-3.5 text-left flex flex-col justify-between gap-2.5 transition-all cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-emerald-500"
              >
                <div className="flex items-center justify-between gap-2 w-full">
                  <div
                    className={`w-10 h-10 rounded-lg border flex items-center justify-center shrink-0 transition-transform group-hover:scale-[1.03] ${colorStyle.tileBg} ${colorStyle.iconText}`}
                  >
                    <ShortcutIcon icon={shortcut.icon} className="w-5 h-5" />
                  </div>
                </div>
                <div className="min-w-0 w-full">
                  <div className="text-[13px] font-semibold text-slate-900 group-hover:text-emerald-800 leading-snug line-clamp-2">
                    {shortcut.label}
                  </div>
                  <div className="text-[11px] text-slate-500 truncate mt-0.5">
                    {shortcut.category}
                  </div>
                </div>
              </button>
            );
          })}
        </div>
      )}

      {/* Search-time Quick Add Suggestions from all ERP Modules */}
      {searchQuery.trim() && quickSearchAddSuggestions.length > 0 && (
        <div className="bg-white border border-slate-200 rounded-xl p-4 space-y-2.5">
          <div className="flex items-center justify-between">
            <h3 className="text-xs font-bold text-slate-800">
              Add Matching Features from Abrar Medical Store
            </h3>
            <span className="text-[11px] text-slate-500">
              Click any feature to add a new shortcut
            </span>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2">
            {quickSearchAddSuggestions.map((entry) => {
              const style =
                SHORTCUT_COLOR_STYLES[entry.defaultColor] || SHORTCUT_COLOR_STYLES.emerald;
              return (
                <button
                  key={entry.key}
                  type="button"
                  onClick={() => handleQuickAddFromCatalog(entry)}
                  className="flex items-center gap-2.5 p-2.5 rounded-lg border border-slate-200 hover:border-emerald-400 hover:bg-emerald-50/40 text-left cursor-pointer transition-colors"
                >
                  <div
                    className={`w-8 h-8 rounded-lg border flex items-center justify-center shrink-0 ${style.tileBg} ${style.iconText}`}
                  >
                    <ShortcutIcon icon={entry.defaultIcon} className="w-4 h-4" />
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="text-xs font-semibold text-slate-900 truncate">
                      {entry.defaultLabel}
                    </div>
                    <div className="text-[10px] text-slate-500 truncate">{entry.category}</div>
                  </div>
                  <Plus className="w-4 h-4 text-emerald-600 shrink-0" />
                </button>
              );
            })}
          </div>
        </div>
      )}

      {/* ADD SHORTCUT MODAL */}
      {addModalOpen && (
        <div className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white rounded-xl border border-slate-200 shadow-2xl w-full max-w-4xl max-h-[88vh] flex flex-col overflow-hidden">
            <div className="px-5 py-3.5 border-b border-slate-200 flex items-center justify-between shrink-0">
              <div>
                <h3 className="text-sm font-bold text-slate-900">
                  {draftCatalogEntry
                    ? `Customize Shortcut — ${draftCatalogEntry.defaultLabel}`
                    : 'Add Shortcut from Application Modules'}
                </h3>
                <p className="text-xs text-slate-500 mt-0.5">
                  {draftCatalogEntry
                    ? 'Set your preferred display name, icon, and color before adding.'
                    : `Browse all ${permittedCatalog.length} store features and add unlimited shortcuts.`}
                </p>
              </div>
              <button
                type="button"
                onClick={() => {
                  setAddModalOpen(false);
                  setDraftCatalogEntry(null);
                }}
                className="p-1.5 rounded-lg text-slate-400 hover:text-slate-700 hover:bg-slate-100 cursor-pointer"
                aria-label="Close modal"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {draftCatalogEntry ? (
              <form onSubmit={handleConfirmCustomAdd} className="p-5 space-y-4 overflow-y-auto">
                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1">
                    Shortcut Display Name
                  </label>
                  <input
                    type="text"
                    value={draftAddLabel}
                    onChange={(e) => setDraftAddLabel(e.target.value)}
                    placeholder={draftCatalogEntry.defaultLabel}
                    className="w-full h-9 px-3 rounded-lg border border-slate-300 text-xs text-slate-900 focus:outline-none focus:border-emerald-500 focus:ring-2 focus:ring-emerald-500/20"
                    autoFocus
                    required
                  />
                  <p className="text-[11px] text-slate-500 mt-1">
                    Target module: {draftCatalogEntry.category} &middot; {draftCatalogEntry.defaultLabel}
                  </p>
                </div>

                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1.5">
                    Color Theme
                  </label>
                  <div className="flex flex-wrap gap-2">
                    {(Object.keys(SHORTCUT_COLOR_STYLES) as ShortcutColorId[]).map((cid) => {
                      const c = SHORTCUT_COLOR_STYLES[cid];
                      const active = draftAddColor === cid;
                      return (
                        <button
                          key={cid}
                          type="button"
                          onClick={() => setDraftAddColor(cid)}
                          className={`px-2.5 py-1.5 rounded-lg border text-xs font-medium flex items-center gap-1.5 cursor-pointer ${
                            active
                              ? 'border-slate-900 bg-slate-900 text-white'
                              : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50'
                          }`}
                        >
                          <span className={`w-3 h-3 rounded-full ${c.swatchBg}`} />
                          <span>{c.label}</span>
                        </button>
                      );
                    })}
                  </div>
                </div>

                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1.5">
                    Select Favorite Icon
                  </label>
                  <div className="grid grid-cols-4 sm:grid-cols-6 md:grid-cols-8 gap-1.5 max-h-56 overflow-y-auto p-1">
                    {SHORTCUT_ICON_OPTIONS.map((opt) => {
                      const selected = draftAddIcon === opt.id;
                      const style = SHORTCUT_COLOR_STYLES[draftAddColor];
                      return (
                        <button
                          key={opt.id}
                          type="button"
                          onClick={() => setDraftAddIcon(opt.id)}
                          title={opt.label}
                          className={`p-2 rounded-lg border flex flex-col items-center gap-1 cursor-pointer transition-colors ${
                            selected
                              ? `${style.tileBg} ${style.iconText} ring-2 ring-emerald-500`
                              : 'border-slate-200 bg-white text-slate-600 hover:bg-slate-50'
                          }`}
                        >
                          <ShortcutIcon icon={opt.id} className="w-4 h-4" />
                          <span className="text-[10px] truncate w-full text-center">{opt.label}</span>
                        </button>
                      );
                    })}
                  </div>
                </div>

                <div className="pt-3 border-t border-slate-200 flex items-center justify-between gap-2">
                  <button
                    type="button"
                    onClick={() => setDraftCatalogEntry(null)}
                    className="px-3.5 py-2 rounded-lg border border-slate-200 text-xs font-semibold text-slate-700 hover:bg-slate-50 cursor-pointer"
                  >
                    Back to Feature List
                  </button>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => {
                        setAddModalOpen(false);
                        setDraftCatalogEntry(null);
                      }}
                      className="px-3.5 py-2 rounded-lg border border-slate-200 text-xs font-semibold text-slate-600 hover:bg-slate-50 cursor-pointer"
                    >
                      Cancel
                    </button>
                    <button
                      type="submit"
                      className="px-4 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-bold flex items-center gap-1.5 cursor-pointer"
                    >
                      <Check className="w-3.5 h-3.5" />
                      <span>Add to My Shortcuts</span>
                    </button>
                  </div>
                </div>
              </form>
            ) : (
              <>
                <div className="px-5 py-3 border-b border-slate-100 space-y-2.5 shrink-0">
                  <div className="relative">
                    <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                    <input
                      type="text"
                      value={catalogSearch}
                      onChange={(e) => setCatalogSearch(e.target.value)}
                      placeholder="Search any module, report, voucher, or setting..."
                      className="w-full h-9 pl-9 pr-8 rounded-lg border border-slate-200 bg-slate-50 focus:bg-white text-xs text-slate-900 outline-none focus:border-emerald-500"
                      autoFocus
                    />
                    {catalogSearch && (
                      <button
                        type="button"
                        onClick={() => setCatalogSearch('')}
                        className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-700 cursor-pointer"
                      >
                        <X className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </div>

                  <div className="flex items-center gap-1 overflow-x-auto pb-0.5">
                    {categories.map((cat) => (
                      <button
                        key={cat}
                        type="button"
                        onClick={() => setSelectedCategory(cat)}
                        className={`px-2.5 py-1 rounded-md text-xs font-medium whitespace-nowrap shrink-0 cursor-pointer transition-colors ${
                          selectedCategory === cat
                            ? 'bg-slate-900 text-white'
                            : 'bg-slate-100 text-slate-600 hover:bg-slate-200 hover:text-slate-900'
                        }`}
                      >
                        {cat}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="p-4 overflow-y-auto grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2">
                  {filteredCatalogForModal.length === 0 ? (
                    <div className="col-span-full py-10 text-center text-xs text-slate-500">
                      No matching application feature found.
                    </div>
                  ) : (
                    filteredCatalogForModal.map((entry) => {
                      const style =
                        SHORTCUT_COLOR_STYLES[entry.defaultColor] || SHORTCUT_COLOR_STYLES.emerald;
                      const alreadyCount = config.shortcuts.filter((s) =>
                        s.target.kind === 'tab' && entry.target.kind === 'tab'
                          ? s.target.tabId === entry.target.tabId
                          : s.target.kind === 'action' && entry.target.kind === 'action'
                      ).length;

                      return (
                        <div
                          key={entry.key}
                          className="p-2.5 rounded-lg border border-slate-200 hover:border-slate-300 bg-white flex items-center justify-between gap-2"
                        >
                          <div className="flex items-center gap-2.5 min-w-0">
                            <div
                              className={`w-8 h-8 rounded-lg border flex items-center justify-center shrink-0 ${style.tileBg} ${style.iconText}`}
                            >
                              <ShortcutIcon icon={entry.defaultIcon} className="w-4 h-4" />
                            </div>
                            <div className="min-w-0">
                              <div className="text-xs font-semibold text-slate-900 truncate">
                                {entry.defaultLabel}
                              </div>
                              <div className="text-[10px] text-slate-500 truncate">
                                {entry.category}
                                {alreadyCount > 0 ? ` · Added (${alreadyCount})` : ''}
                              </div>
                            </div>
                          </div>

                          <div className="flex items-center gap-1 shrink-0">
                            <button
                              type="button"
                              onClick={() => selectEntryToCustomizeAndAdd(entry)}
                              className="px-2 py-1 rounded border border-slate-200 hover:bg-slate-100 text-[11px] font-medium text-slate-700 cursor-pointer"
                              title="Customize name & icon before adding"
                            >
                              Custom
                            </button>
                            <button
                              type="button"
                              onClick={() => handleQuickAddFromCatalog(entry)}
                              className="px-2.5 py-1 rounded bg-emerald-600 hover:bg-emerald-500 text-white text-[11px] font-bold flex items-center gap-1 cursor-pointer"
                            >
                              <Plus className="w-3 h-3" />
                              <span>Add</span>
                            </button>
                          </div>
                        </div>
                      );
                    })
                  )}
                </div>
              </>
            )}
          </div>
        </div>
      )}

      {/* EDIT SHORTCUT MODAL (Display Name, Icon, Color) */}
      {editingShortcut && (
        <div className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4">
          <form
            onSubmit={handleSaveEdit}
            className="bg-white rounded-xl border border-slate-200 shadow-2xl w-full max-w-2xl max-h-[88vh] flex flex-col overflow-hidden"
          >
            <div className="px-5 py-3.5 border-b border-slate-200 flex items-center justify-between shrink-0">
              <div>
                <h3 className="text-sm font-bold text-slate-900">Edit Shortcut</h3>
                <p className="text-xs text-slate-500 mt-0.5">
                  Change display name, icon, or color ({editingShortcut.category})
                </p>
              </div>
              <button
                type="button"
                onClick={() => setEditingShortcut(null)}
                className="p-1.5 rounded-lg text-slate-400 hover:text-slate-700 hover:bg-slate-100 cursor-pointer"
                aria-label="Close edit modal"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-5 space-y-4 overflow-y-auto">
              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">
                  Display Name
                </label>
                <input
                  type="text"
                  value={editLabel}
                  onChange={(e) => setEditLabel(e.target.value)}
                  className="w-full h-9 px-3 rounded-lg border border-slate-300 text-xs text-slate-900 focus:outline-none focus:border-emerald-500 focus:ring-2 focus:ring-emerald-500/20"
                  autoFocus
                  required
                />
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1.5">
                  Color Theme
                </label>
                <div className="flex flex-wrap gap-2">
                  {(Object.keys(SHORTCUT_COLOR_STYLES) as ShortcutColorId[]).map((cid) => {
                    const c = SHORTCUT_COLOR_STYLES[cid];
                    const active = editColor === cid;
                    return (
                      <button
                        key={cid}
                        type="button"
                        onClick={() => setEditColor(cid)}
                        className={`px-2.5 py-1.5 rounded-lg border text-xs font-medium flex items-center gap-1.5 cursor-pointer ${
                          active
                            ? 'border-slate-900 bg-slate-900 text-white'
                            : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50'
                        }`}
                      >
                        <span className={`w-3 h-3 rounded-full ${c.swatchBg}`} />
                        <span>{c.label}</span>
                      </button>
                    );
                  })}
                </div>
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1.5">
                  Favorite Icon
                </label>
                <div className="grid grid-cols-4 sm:grid-cols-6 gap-1.5 max-h-56 overflow-y-auto p-1">
                  {SHORTCUT_ICON_OPTIONS.map((opt) => {
                    const selected = editIcon === opt.id;
                    const style = SHORTCUT_COLOR_STYLES[editColor];
                    return (
                      <button
                        key={opt.id}
                        type="button"
                        onClick={() => setEditIcon(opt.id)}
                        title={opt.label}
                        className={`p-2 rounded-lg border flex flex-col items-center gap-1 cursor-pointer transition-colors ${
                          selected
                            ? `${style.tileBg} ${style.iconText} ring-2 ring-emerald-500`
                            : 'border-slate-200 bg-white text-slate-600 hover:bg-slate-50'
                        }`}
                      >
                        <ShortcutIcon icon={opt.id} className="w-4 h-4" />
                        <span className="text-[10px] truncate w-full text-center">{opt.label}</span>
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>

            <div className="px-5 py-3 border-t border-slate-200 flex items-center justify-end gap-2 shrink-0">
              <button
                type="button"
                onClick={() => setEditingShortcut(null)}
                className="px-3.5 py-2 rounded-lg border border-slate-200 text-xs font-semibold text-slate-600 hover:bg-slate-50 cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="submit"
                className="px-4 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-bold flex items-center gap-1.5 cursor-pointer"
              >
                <Check className="w-3.5 h-3.5" />
                <span>Save Changes</span>
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
};
