import React, { useState, useEffect, useRef, useMemo } from 'react';
import { MapPin, ChevronDown, Plus, Check, X, AlertCircle } from 'lucide-react';
import { TownRecord } from '../../types/supply';
import { api } from '../../services/api';

interface PartyTownSelectProps {
  towns: TownRecord[];
  selectedTownId: number | null | undefined;
  selectedTownName: string;
  onSelectTown: (town: TownRecord | null) => void;
  onTownCreated: (newTown: TownRecord) => void;
  loading?: boolean;
  placeholder?: string;
  className?: string;
}

function normalizeTownName(raw: string): string {
  return String(raw || '')
    .trim()
    .replace(/\s+/g, ' ');
}

export const PartyTownSelect: React.FC<PartyTownSelectProps> = ({
  towns,
  selectedTownId,
  selectedTownName,
  onSelectTown,
  onTownCreated,
  loading = false,
  placeholder = 'Search or select town...',
  className = '',
}) => {
  const [isOpen, setIsOpen] = useState(false);
  const [searchText, setSearchText] = useState(selectedTownName || '');
  const [highlightedIndex, setHighlightedIndex] = useState<number>(0);

  const [showAddNewBox, setShowAddNewBox] = useState(false);
  const [newTownInput, setNewTownInput] = useState('');
  const [addingTown, setAddingTown] = useState(false);
  const [townError, setTownError] = useState<string | null>(null);

  const containerRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const newTownInputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setSearchText(selectedTownName || '');
  }, [selectedTownName, selectedTownId]);

  useEffect(() => {
    if (!isOpen) return;
    const handleClickOutside = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setIsOpen(false);
        setShowAddNewBox(false);
        setTownError(null);
        setSearchText(selectedTownName || '');
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, [isOpen, selectedTownName]);

  const normalizedQuery = normalizeTownName(searchText);

  const filteredTowns = useMemo(() => {
    // When dropdown first opens showing currently selected town name, show full list unless user typed something different
    if (
      !normalizedQuery ||
      (selectedTownName && normalizedQuery.toLowerCase() === selectedTownName.trim().toLowerCase() && !isOpen)
    ) {
      return towns;
    }
    if (selectedTownName && normalizedQuery.toLowerCase() === selectedTownName.trim().toLowerCase()) {
      return towns;
    }
    const qLower = normalizedQuery.toLowerCase();
    return towns.filter(
      (t) =>
        String(t.town_name || '').toLowerCase().includes(qLower) ||
        String(t.town_code || '').toLowerCase().includes(qLower)
    );
  }, [towns, normalizedQuery, selectedTownName, isOpen]);

  const exactMatchTown = useMemo(() => {
    if (!normalizedQuery) return null;
    const qLower = normalizedQuery.toLowerCase();
    return towns.find((t) => String(t.town_name || '').trim().toLowerCase() === qLower) || null;
  }, [towns, normalizedQuery]);

  useEffect(() => {
    setHighlightedIndex(0);
  }, [filteredTowns.length, normalizedQuery]);

  useEffect(() => {
    if (!isOpen || !listRef.current) return;
    const activeEl = listRef.current.querySelector(
      `[data-town-idx="${highlightedIndex}"]`
    ) as HTMLElement | null;
    if (activeEl) {
      activeEl.scrollIntoView({ block: 'nearest' });
    }
  }, [highlightedIndex, isOpen]);

  const handleChooseTown = (town: TownRecord) => {
    setSearchText(town.town_name);
    onSelectTown(town);
    setIsOpen(false);
    setShowAddNewBox(false);
    setTownError(null);
  };

  const handleSaveNewTown = async (rawCandidate: string) => {
    const candidate = normalizeTownName(rawCandidate);
    setTownError(null);

    if (!candidate) {
      setTownError('Please enter a town name.');
      return;
    }

    const existingDup = towns.find(
      (t) => String(t.town_name || '').trim().toLowerCase() === candidate.toLowerCase()
    );
    if (existingDup) {
      setTownError(`Town "${existingDup.town_name}" already exists.`);
      handleChooseTown(existingDup);
      return;
    }

    try {
      setAddingTown(true);
      const res = await api.saveSupplyTown({ town_name: candidate, status: 'Active' });
      const createdTown: TownRecord = res.town || {
        id: Date.now(),
        town_code: 'TWN-NEW',
        town_name: candidate,
        status: 'Active',
        notes: '',
        areas: [],
        assigned_salesmen: [],
      };
      setNewTownInput('');
      setShowAddNewBox(false);
      onTownCreated(createdTown);
      handleChooseTown(createdTown);
    } catch (err: unknown) {
      setTownError(err instanceof Error ? err.message : String(err));
    } finally {
      setAddingTown(false);
    }
  };

  const handleOpenAddNewBox = () => {
    setTownError(null);
    if (normalizedQuery && !exactMatchTown) {
      handleSaveNewTown(normalizedQuery);
      return;
    }
    setShowAddNewBox(true);
    setNewTownInput('');
    setTimeout(() => {
      newTownInputRef.current?.focus();
    }, 20);
  };

  const totalOptions = filteredTowns.length + 1;
  const addNewOptionIndex = filteredTowns.length;

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (!isOpen) {
        setIsOpen(true);
        setHighlightedIndex(0);
      } else {
        setHighlightedIndex((prev) => (prev + 1) % Math.max(1, totalOptions));
      }
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (!isOpen) {
        setIsOpen(true);
        setHighlightedIndex(0);
      } else {
        setHighlightedIndex(
          (prev) => (prev - 1 + Math.max(1, totalOptions)) % Math.max(1, totalOptions)
        );
      }
    } else if (e.key === 'Enter') {
      if (isOpen) {
        e.preventDefault();
        if (highlightedIndex >= 0 && highlightedIndex < filteredTowns.length) {
          handleChooseTown(filteredTowns[highlightedIndex]);
        } else if (highlightedIndex === addNewOptionIndex) {
          handleOpenAddNewBox();
        } else if (exactMatchTown) {
          handleChooseTown(exactMatchTown);
        }
      }
    } else if (e.key === 'Escape') {
      if (isOpen) {
        e.preventDefault();
        e.stopPropagation();
        setIsOpen(false);
        setShowAddNewBox(false);
        setTownError(null);
        setSearchText(selectedTownName || '');
      }
    } else if (e.key === 'Tab') {
      if (isOpen) {
        setIsOpen(false);
        setShowAddNewBox(false);
      }
    }
  };

  return (
    <div ref={containerRef} className={`relative ${className}`}>
      <div className="relative flex items-center">
        <input
          ref={inputRef}
          type="text"
          value={searchText}
          onChange={(e) => {
            const val = e.target.value;
            setSearchText(val);
            setTownError(null);
            if (!val.trim()) {
              onSelectTown(null);
            }
            if (!isOpen) {
              setIsOpen(true);
            }
          }}
          onClick={() => {
            if (!isOpen) {
              setIsOpen(true);
            }
          }}
          onKeyDown={handleKeyDown}
          placeholder={loading ? 'Loading towns...' : placeholder}
          autoComplete="off"
          className="w-full pl-3 pr-12 py-1.5 text-xs font-medium rounded-lg border border-slate-300 bg-white text-slate-900 focus:outline-none focus:ring-1 focus:ring-emerald-500"
        />
        {searchText && (
          <button
            type="button"
            tabIndex={-1}
            onClick={(e) => {
              e.stopPropagation();
              setSearchText('');
              onSelectTown(null);
              setTownError(null);
              inputRef.current?.focus();
            }}
            className="absolute right-7 p-0.5 text-slate-400 hover:text-slate-600 cursor-pointer"
            title="Clear town"
          >
            <X className="w-3 h-3" />
          </button>
        )}
        <button
          type="button"
          tabIndex={-1}
          onClick={() => {
            setIsOpen((prev) => !prev);
            setShowAddNewBox(false);
            setTownError(null);
          }}
          className="absolute right-1.5 p-1 text-slate-500 hover:text-slate-800 cursor-pointer"
          title="Toggle town list"
        >
          <ChevronDown className={`w-3.5 h-3.5 transition-transform ${isOpen ? 'rotate-180' : ''}`} />
        </button>
      </div>

      {isOpen && (
        <div
          ref={listRef}
          className="absolute left-0 right-0 z-50 mt-1 bg-white rounded-lg border border-slate-300 shadow-xl overflow-hidden"
        >
          <div className="max-h-52 overflow-y-auto divide-y divide-slate-100">
            {filteredTowns.length > 0 ? (
              filteredTowns.map((town, idx) => {
                const isSelected =
                  (selectedTownId && Number(selectedTownId) === Number(town.id)) ||
                  (selectedTownName &&
                    selectedTownName.trim().toLowerCase() === town.town_name.trim().toLowerCase());
                const isHighlighted = idx === highlightedIndex && !showAddNewBox;
                return (
                  <button
                    key={`${town.id}-${town.town_name}`}
                    type="button"
                    data-town-idx={idx}
                    onMouseEnter={() => setHighlightedIndex(idx)}
                    onClick={() => handleChooseTown(town)}
                    className={`w-full px-3 py-1.5 text-left text-xs flex items-center justify-between transition-colors cursor-pointer ${
                      isHighlighted
                        ? 'bg-emerald-600 text-white font-semibold'
                        : isSelected
                        ? 'bg-emerald-50 text-emerald-900 font-semibold'
                        : 'text-slate-800 hover:bg-slate-50'
                    }`}
                  >
                    <span className="flex items-center gap-1.5 truncate">
                      <MapPin
                        className={`w-3 h-3 shrink-0 ${
                          isHighlighted ? 'text-emerald-100' : 'text-emerald-600'
                        }`}
                      />
                      <span className="truncate">{town.town_name}</span>
                      {town.areas && town.areas.length > 0 && (
                        <span
                          className={`text-[10px] shrink-0 ${
                            isHighlighted ? 'text-emerald-100' : 'text-slate-400'
                          }`}
                        >
                          ({town.areas.length} Areas)
                        </span>
                      )}
                    </span>
                    {isSelected && (
                      <Check
                        className={`w-3.5 h-3.5 shrink-0 ${
                          isHighlighted ? 'text-white' : 'text-emerald-600'
                        }`}
                      />
                    )}
                  </button>
                );
              })
            ) : (
              <div className="px-3 py-2 text-[11px] text-slate-500">
                {normalizedQuery
                  ? `No existing town matching "${normalizedQuery}".`
                  : 'No saved towns yet. Click "Add New Town" below.'}
              </div>
            )}
          </div>

          <div className="border-t border-slate-200 bg-slate-50 p-1.5">
            {!showAddNewBox ? (
              <button
                type="button"
                data-town-idx={addNewOptionIndex}
                onMouseEnter={() => setHighlightedIndex(addNewOptionIndex)}
                onClick={handleOpenAddNewBox}
                disabled={addingTown}
                className={`w-full px-2.5 py-1.5 rounded-md text-xs font-bold flex items-center justify-between transition-colors cursor-pointer ${
                  highlightedIndex === addNewOptionIndex
                    ? 'bg-emerald-700 text-white'
                    : 'bg-emerald-50 text-emerald-800 hover:bg-emerald-100 border border-emerald-200'
                }`}
              >
                <span className="flex items-center gap-1.5 truncate">
                  <Plus className="w-3.5 h-3.5 shrink-0" />
                  <span className="truncate">
                    {normalizedQuery && !exactMatchTown
                      ? `Add New Town "${normalizedQuery}"`
                      : 'Add New Town'}
                  </span>
                </span>
                <span className="text-[10px] font-normal opacity-80 shrink-0 ml-2">Save to DB</span>
              </button>
            ) : (
              <div className="space-y-1.5 p-1 bg-white rounded-md border border-emerald-300">
                <div className="text-[10px] font-bold uppercase text-emerald-800">
                  Enter New Town Name
                </div>
                <div className="flex items-center gap-1.5">
                  <input
                    ref={newTownInputRef}
                    type="text"
                    value={newTownInput}
                    onChange={(e) => {
                      setNewTownInput(e.target.value);
                      setTownError(null);
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        e.stopPropagation();
                        handleSaveNewTown(newTownInput);
                      } else if (e.key === 'Escape') {
                        e.preventDefault();
                        e.stopPropagation();
                        setShowAddNewBox(false);
                        setTownError(null);
                      }
                    }}
                    placeholder="e.g. Model Town"
                    className="flex-1 px-2 py-1 text-xs rounded border border-slate-300 focus:outline-none focus:border-emerald-500 text-slate-900"
                  />
                  <button
                    type="button"
                    disabled={addingTown}
                    onClick={() => handleSaveNewTown(newTownInput)}
                    className="px-2.5 py-1 rounded bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-bold cursor-pointer disabled:opacity-50"
                  >
                    {addingTown ? '...' : 'Save'}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setShowAddNewBox(false);
                      setTownError(null);
                    }}
                    className="p-1 rounded text-slate-500 hover:text-slate-800 hover:bg-slate-100 cursor-pointer"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>
            )}

            {townError && (
              <div className="mt-1.5 px-2 py-1 rounded bg-rose-50 border border-rose-200 text-rose-700 text-[11px] flex items-center gap-1.5">
                <AlertCircle className="w-3.5 h-3.5 shrink-0" />
                <span>{townError}</span>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
};
