import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { InventoryPart } from '../types';
import { inventoryApi } from '../services/inventoryApi';
import { MAKE_MODEL_MAP } from '../data/vehicleData';
import { filterInventory, inventoryCsv } from '../utils/inventoryExport';
import { useFeedback } from './FeedbackProvider';
import { LabelPreviewModal, PrintQueueModal } from './PrintLabelButton';
import { buildInventoryPrintPayload } from '../services/printJobsApi';
import { InventoryPrintModal } from './InventoryPrintModal';
import {
  formatInventoryDisplayId,
  InvPortalUser,
  offlineInventoryStore,
  useOfflineInventorySync,
} from '../services/offlineInventoryStore';
import { OfflineSyncBanner } from './OfflineSyncBanner';

export interface InventoryMobileAppProps {
  onLogout: () => void;
  canInstallPwa?: boolean;
  onInstallPwa?: () => void;
  viewer?: InvPortalUser | null;
}

type StatusTab = 'all' | 'disponible' | 'reservado' | 'vendido';
type PartTypeFilter = 'all' | 'Motor' | 'Transmisión' | 'Transfer Case' | 'Diferencial';

const PART_TYPES = ['Motor', 'Transmisión', 'Transfer Case', 'Diferencial'] as const;
const QUICK_ENGINE_SIZES = [
  '1.5L', '1.8L', '2.0L', '2.4L', '2.5L', '3.0L', '3.5L', '3.6L',
  '4.0L', '4.3L', '5.0L', '5.3L', '5.7L', '6.0L', '6.2L', '6.7L',
] as const;
const QUICK_TRACTIONS = ['4x4', '4x2', 'FWD', 'AWD', 'RWD'] as const;

const STATUS_OPTIONS = [
  { value: 'disponible', label: 'Disponible' },
  { value: 'reservado', label: 'En HOLD' },
  { value: 'vendido', label: 'Vendida' },
] as const;

const resolveCatalogMake = (nhtsaMake: string): string => {
  const normalized = nhtsaMake.trim().toLowerCase();
  const keys = Object.keys(MAKE_MODEL_MAP);
  const exact = keys.find((k) => k.toLowerCase() === normalized);
  if (exact) return exact;
  const starts = keys.find((k) => normalized.startsWith(k.toLowerCase()) || k.toLowerCase().startsWith(normalized));
  if (starts) return starts;
  return nhtsaMake
    .trim()
    .toLowerCase()
    .replace(/\b\w/g, (c) => c.toUpperCase());
};

const statusBadgeMeta = (status?: string) => {
  const s = (status || 'disponible').toLowerCase();
  if (s === 'disponible') {
    return {
      label: 'Disponible',
      className: 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border-emerald-500/35',
      dotClass: 'bg-emerald-500',
    };
  }
  if (s === 'reservado') {
    return {
      label: 'HOLD',
      className: 'bg-amber-500/15 text-amber-700 dark:text-amber-300 border-amber-500/35',
      dotClass: 'bg-amber-500',
    };
  }
  return {
    label: 'Vendida',
    className: 'bg-blue-500/15 text-blue-700 dark:text-blue-300 border-blue-500/35',
    dotClass: 'bg-blue-500',
  };
};

export const InventoryMobileApp: React.FC<InventoryMobileAppProps> = ({
  onLogout,
  canInstallPwa = false,
  onInstallPwa,
  viewer = null,
}) => {
  const { toast } = useFeedback();
  const syncState = useOfflineInventorySync();
  const canDelete = viewer?.role === 'admin';

  // Data state
  const [items, setItems] = useState<InventoryPart[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  // Filters & navigation
  const [statusTab, setStatusTab] = useState<StatusTab>('all');
  const [typeFilter, setTypeFilter] = useState<PartTypeFilter>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [showToolsMenu, setShowToolsMenu] = useState(false);
  const [isExporting, setIsExporting] = useState(false);
  const [isCatalogPrintOpen, setIsCatalogPrintOpen] = useState(false);

  // Modals / Bottom sheets
  const [detailItem, setDetailItem] = useState<InventoryPart | null>(null);
  const [labelPreviewItem, setLabelPreviewItem] = useState<InventoryPart | null>(null);
  const [isQueueOpen, setIsQueueOpen] = useState(false);
  const [statusConfirmItem, setStatusConfirmItem] = useState<{ item: InventoryPart; nextStatus: 'vendido' | 'disponible' } | null>(null);
  const [isUpdatingStatus, setIsUpdatingStatus] = useState(false);
  const [deleteConfirmItem, setDeleteConfirmItem] = useState<InventoryPart | null>(null);
  const [isDeleting, setIsDeleting] = useState(false);

  // Add / Edit form state
  const [isEditorOpen, setIsEditorOpen] = useState(false);
  const [editorMode, setEditorMode] = useState<'create' | 'edit'>('create');
  const [editingItem, setEditingItem] = useState<Partial<InventoryPart>>({});
  const [manualVehicleInput, setManualVehicleInput] = useState(false);
  const [showCompatSection, setShowCompatSection] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [vinStatus, setVinStatus] = useState<'idle' | 'loading' | 'success' | 'error'>('idle');
  const [vinMessage, setVinMessage] = useState('');

  const toolsMenuRef = useRef<HTMLDivElement>(null);

  const yearOptions = useMemo(() => {
    const currentYear = new Date().getFullYear() + 1;
    const years: string[] = [];
    for (let y = currentYear; y >= 1980; y -= 1) years.push(String(y));
    return years;
  }, []);

  const brandOptions = useMemo(() => Object.keys(MAKE_MODEL_MAP).sort((a, b) => a.localeCompare(b)), []);

  const modelOptions = useMemo(() => {
    const brand = editingItem.brand || '';
    return brand && MAKE_MODEL_MAP[brand] ? MAKE_MODEL_MAP[brand] : [];
  }, [editingItem.brand]);

  const fetchInventory = useCallback(async (silent = false) => {
    if (silent) setRefreshing(true);
    else setLoading(true);
    setErrorMessage(null);
    try {
      // Pintar inmediatamente copia local en IndexedDB mientras refresca online
      const hydrated = await offlineInventoryStore.hydrate();
      if (hydrated.items.length > 0) {
        setItems(hydrated.items);
        setLoading(false);
      }
      const { items: nextItems } = await offlineInventoryStore.loadInventory();
      setItems(nextItems);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'No se pudo cargar el inventario.');
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    void fetchInventory(false);
    const onRefresh = () => { void fetchInventory(true); };
    const onOfflineChanged = () => {
      void offlineInventoryStore.hydrate().then(({ items: hydratedItems }) => {
        setItems(hydratedItems);
      });
    };
    window.addEventListener('radar:inventory-updated', onRefresh);
    window.addEventListener('radar:offline-inventory-changed', onOfflineChanged);
    return () => {
      window.removeEventListener('radar:inventory-updated', onRefresh);
      window.removeEventListener('radar:offline-inventory-changed', onOfflineChanged);
    };
  }, [fetchInventory]);

  useEffect(() => {
    if (!showToolsMenu) return;
    const onClickOutside = (e: MouseEvent) => {
      if (toolsMenuRef.current && !toolsMenuRef.current.contains(e.target as Node)) {
        setShowToolsMenu(false);
      }
    };
    document.addEventListener('mousedown', onClickOutside);
    return () => document.removeEventListener('mousedown', onClickOutside);
  }, [showToolsMenu]);

  // Counts
  const stats = useMemo(() => {
    let available = 0;
    let held = 0;
    let sold = 0;
    let motors = 0;
    let transmissions = 0;
    for (const item of items) {
      const st = (item.status || 'disponible').toLowerCase();
      if (st === 'disponible') available += 1;
      else if (st === 'reservado') held += 1;
      else if (st === 'vendido') sold += 1;

      const pt = (item.partType || '').toLowerCase();
      if (pt.includes('motor')) motors += 1;
      else if (pt.includes('transm')) transmissions += 1;
    }
    return { total: items.length, available, held, sold, motors, transmissions };
  }, [items]);

  const filteredItems = useMemo(
    () =>
      filterInventory(items, {
        query: searchQuery,
        type: typeFilter,
        status: statusTab,
      }),
    [items, searchQuery, typeFilter, statusTab],
  );

  const hasActiveFilters = Boolean(searchQuery.trim() || typeFilter !== 'all' || statusTab !== 'all');

  const clearFilters = () => {
    setSearchQuery('');
    setTypeFilter('all');
    setStatusTab('all');
  };

  // Copy helper
  const handleCopy = async (value: string, label: string) => {
    try {
      await navigator.clipboard.writeText(value);
      toast({ title: `${label} copiado`, message: value, tone: 'success' });
    } catch {
      toast({ title: 'No se pudo copiar', message: value, tone: 'error' });
    }
  };

  // Export CSV (funciona también offline desde copia local)
  const handleExportCsv = async () => {
    setShowToolsMenu(false);
    setIsExporting(true);
    try {
      if (!syncState.isOnline) {
        const csvContent = inventoryCsv(hasActiveFilters ? filteredItems : items, false);
        const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        try {
          const link = document.createElement('a');
          link.href = url;
          link.download = `inventario-offline-${new Date().toISOString().slice(0, 10)}.csv`;
          document.body.append(link);
          link.click();
          link.remove();
        } finally {
          URL.revokeObjectURL(url);
        }
        toast({ title: 'CSV descargado (offline)', message: 'Generado desde tu copia local.', tone: 'success' });
        return;
      }
      await inventoryApi.download(
        hasActiveFilters ? { query: searchQuery, type: typeFilter, status: statusTab } : {},
      );
      toast({ title: 'CSV descargado', message: 'Archivo de inventario listo.', tone: 'success' });
    } catch (err) {
      toast({
        title: 'No se pudo exportar',
        message: err instanceof Error ? err.message : 'Intenta nuevamente.',
        tone: 'error',
      });
    } finally {
      setIsExporting(false);
    }
  };

  // VIN decoder
  const decodeVin = async (rawVin: string) => {
    const clean = rawVin.trim().toUpperCase();
    if (clean.length !== 17) {
      setVinStatus('error');
      setVinMessage('El VIN debe tener 17 caracteres.');
      return;
    }
    if (!syncState.isOnline) {
      setVinStatus('error');
      setVinMessage('Sin conexión: completa Año, Marca y Modelo manualmente.');
      return;
    }
    setVinStatus('loading');
    setVinMessage('Buscando datos del vehículo…');
    try {
      const response = await fetch(
        `https://vpic.nhtsa.dot.gov/api/vehicles/DecodeVinValuesExtended/${encodeURIComponent(clean)}?format=json`,
      );
      if (!response.ok) throw new Error('NHTSA no respondió');
      const payload = await response.json();
      const result = payload.Results?.[0];
      if (!result || result.ErrorCode === '1' || (!result.Make && !result.Model)) {
        throw new Error('VIN no encontrado');
      }
      const resolvedMake = result.Make ? resolveCatalogMake(result.Make) : '';
      const resolvedYear = result.ModelYear && /^\d{4}$/.test(result.ModelYear) ? result.ModelYear : '';
      const resolvedModel = result.Model || '';
      const displacement = result.DisplacementL ? `${parseFloat(result.DisplacementL).toFixed(1)}L` : '';

      const isCustom = Boolean(
        (resolvedMake && !MAKE_MODEL_MAP[resolvedMake]) ||
        (resolvedMake && resolvedModel && !MAKE_MODEL_MAP[resolvedMake]?.includes(resolvedModel)),
      );
      if (isCustom) setManualVehicleInput(true);

      setEditingItem((prev) => ({
        ...prev,
        vin: clean,
        year: resolvedYear || prev.year,
        brand: resolvedMake || prev.brand,
        model: resolvedModel || prev.model,
        engineSpecs: (prev.partType || 'Motor') === 'Motor' && displacement ? displacement : prev.engineSpecs,
      }));
      setVinStatus('success');
      setVinMessage('Vehículo completado automáticamente');
    } catch {
      setVinStatus('error');
      setVinMessage('No se pudo decodificar este VIN');
    }
  };

  // Open Create
  const openCreateSheet = () => {
    setEditorMode('create');
    setManualVehicleInput(false);
    setShowCompatSection(false);
    setVinStatus('idle');
    setVinMessage('');
    setEditingItem({
      year: '',
      brand: '',
      model: '',
      partType: typeFilter !== 'all' ? typeFilter : 'Motor',
      engineSpecs: '',
      vin: '',
      palletNumber: '',
      status: 'disponible',
      price: undefined,
      notes: '',
      yearFrom: '',
      yearTo: '',
      isExactYearOnly: false,
    });
    setIsEditorOpen(true);
  };

  // Open Edit
  const openEditSheet = (item: InventoryPart) => {
    setDetailItem(null);
    setEditorMode('edit');
    const isCustom = Boolean(
      (item.brand && !MAKE_MODEL_MAP[item.brand]) ||
      (item.brand && item.model && !MAKE_MODEL_MAP[item.brand]?.includes(item.model)),
    );
    setManualVehicleInput(isCustom);
    setShowCompatSection(Boolean(item.yearFrom || item.yearTo || item.isExactYearOnly));
    setVinStatus('idle');
    setVinMessage('');
    setEditingItem({
      ...item,
      yearFrom: item.yearFrom || '',
      yearTo: item.yearTo || '',
      isExactYearOnly: Boolean(item.isExactYearOnly),
      status: (item.status || 'disponible').toLowerCase(),
    });
    setIsEditorOpen(true);
  };

  // Save part (optionally open label preview right after)
  const savePart = async (openLabelAfter: boolean) => {
    if (isSaving) return;
    const year = String(editingItem.year || '').trim();
    const brand = String(editingItem.brand || '').trim();
    if (!year || !brand) {
      toast({
        title: 'Faltan datos obligatorios',
        message: 'Indica al menos el Año y la Marca del vehículo.',
        tone: 'error',
      });
      return;
    }

    const parsedPrice =
      editingItem.price !== undefined && editingItem.price !== null && String(editingItem.price) !== ''
        ? Number(editingItem.price)
        : 0;

    const payload: Partial<InventoryPart> = {
      year,
      brand,
      model: String(editingItem.model || '').trim(),
      partType: String(editingItem.partType || 'Motor').trim(),
      engineSpecs: String(editingItem.engineSpecs || '').trim() || undefined,
      vin: String(editingItem.vin || '').trim().toUpperCase() || undefined,
      palletNumber: String(editingItem.palletNumber || '').trim() || undefined,
      status: (editingItem.status || 'disponible').toLowerCase(),
      price: Number.isFinite(parsedPrice) && parsedPrice >= 0 ? parsedPrice : 0,
      notes: String(editingItem.notes || '').trim(),
      yearFrom: editingItem.isExactYearOnly ? '' : String(editingItem.yearFrom || '').trim(),
      yearTo: editingItem.isExactYearOnly ? '' : String(editingItem.yearTo || '').trim(),
      isExactYearOnly: Boolean(editingItem.isExactYearOnly),
    };

    setIsSaving(true);
    try {
      let saved: InventoryPart;
      let queued = false;
      if (editorMode === 'create') {
        const res = await offlineInventoryStore.createPart(payload);
        saved = res.item;
        queued = res.queued;
        setItems((prev) => [saved, ...prev.filter((it) => it.id !== saved.id)]);
        toast({
          title: queued ? 'Guardada offline (pendiente sync)' : 'Pieza agregada',
          message: queued
            ? `${saved.year} ${saved.brand} ${saved.model || ''} se subirá al volver internet.`.trim()
            : `${saved.year} ${saved.brand} ${saved.model || ''}`.trim(),
          tone: queued ? 'info' : 'success',
        });
      } else {
        const existing = items.find((it) => it.id === editingItem.id) || null;
        const res = await offlineInventoryStore.updatePart(editingItem.id!, payload, existing);
        saved = res.item;
        queued = res.queued;
        setItems((prev) => prev.map((it) => (it.id === saved.id ? saved : it)));
        toast({
          title: queued ? 'Cambio guardado offline' : 'Pieza actualizada',
          message: queued
            ? `#${formatInventoryDisplayId(saved.id)} se sincronizará al volver la conexión.`
            : `#${formatInventoryDisplayId(saved.id)} guardada correctamente.`,
          tone: queued ? 'info' : 'success',
        });
      }
      setIsEditorOpen(false);
      if (openLabelAfter) {
        setLabelPreviewItem(saved);
      }
    } catch (err) {
      toast({
        title: 'No se pudo guardar',
        message: err instanceof Error ? err.message : 'Intenta nuevamente.',
        tone: 'error',
      });
    } finally {
      setIsSaving(false);
    }
  };

  // Toggle sold / available
  const confirmStatusChange = async () => {
    if (!statusConfirmItem || isUpdatingStatus) return;
    setIsUpdatingStatus(true);
    try {
      const { item, nextStatus } = statusConfirmItem;
      const { item: updated, queued } = await offlineInventoryStore.updatePart(
        item.id,
        {
          status: nextStatus,
          soldAt: nextStatus === 'vendido' ? new Date().toISOString() : null,
        },
        item,
      );
      setItems((prev) => prev.map((it) => (it.id === updated.id ? updated : it)));
      if (detailItem?.id === updated.id) setDetailItem(updated);
      toast({
        title: queued
          ? 'Estado guardado offline'
          : nextStatus === 'vendido'
            ? 'Marcada como vendida'
            : 'Devuelta a disponible',
        message: queued
          ? 'Se sincronizará automáticamente al volver internet.'
          : `${updated.year} ${updated.brand} ${updated.model || ''}`.trim(),
        tone: queued ? 'info' : 'success',
      });
      setStatusConfirmItem(null);
    } catch (err) {
      toast({
        title: 'No se pudo cambiar el estado',
        message: err instanceof Error ? err.message : 'Intenta nuevamente.',
        tone: 'error',
      });
    } finally {
      setIsUpdatingStatus(false);
    }
  };

  // Admin-only: delete a part added by mistake / for testing
  const confirmDeleteItem = async () => {
    if (!deleteConfirmItem || isDeleting) return;
    setIsDeleting(true);
    try {
      const target = deleteConfirmItem;
      const { queued } = await offlineInventoryStore.deletePart(target.id, target);
      setItems((prev) => prev.filter((it) => String(it.id) !== String(target.id)));
      if (detailItem && String(detailItem.id) === String(target.id)) setDetailItem(null);
      setDeleteConfirmItem(null);
      toast({
        title: queued ? 'Eliminación en cola' : 'Pieza eliminada',
        message: queued
          ? 'Se eliminará del inventario al volver internet.'
          : `${target.year} ${target.brand} ${target.model || ''}`.trim(),
        tone: queued ? 'info' : 'success',
      });
    } catch (err) {
      toast({
        title: 'No se pudo eliminar',
        message: err instanceof Error ? err.message : 'Intenta nuevamente.',
        tone: 'error',
      });
    } finally {
      setIsDeleting(false);
    }
  };

  // Helper to toggle AT/MT or traction in transmission specs cleanly
  const applyTransmissionChip = (chip: string, mode: 'type' | 'traction') => {
    const current = String(editingItem.engineSpecs || '').trim();
    if (mode === 'type') {
      const rest = current.replace(/\b(AT|MT)\b/gi, '').replace(/\s+/g, ' ').trim();
      const next = rest ? `${chip} ${rest}` : chip;
      setEditingItem((prev) => ({ ...prev, engineSpecs: next }));
    } else {
      const rest = current.replace(/\b(4x4|4x2|FWD|AWD|RWD)\b/gi, '').replace(/\s+/g, ' ').trim();
      const next = rest ? `${rest} ${chip}` : chip;
      setEditingItem((prev) => ({ ...prev, engineSpecs: next }));
    }
  };

  const editorIsMotor = (editingItem.partType || 'Motor').toLowerCase().includes('motor');
  const editorIsTrans = (editingItem.partType || '').toLowerCase().includes('transm');

  return (
    <div
      data-testid="inventory-mobile-app"
      className="min-h-screen min-h-[100dvh] w-full bg-[var(--bg-primary)] text-[var(--text-primary)] flex flex-col"
    >
      {/* 1. Compact Sticky Mobile App Header */}
      <header className="sticky top-0 z-30 border-b border-[var(--border-subtle)] bg-[var(--bg-card)]/95 backdrop-blur-xl pt-[env(safe-area-inset-top)]">
        <div className="h-14 max-w-[1440px] mx-auto px-3.5 sm:px-6 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-9 h-9 rounded-xl bg-cyan-500/15 border border-cyan-500/35 text-cyan-500 dark:text-cyan-400 flex items-center justify-center shrink-0">
              <span aria-hidden="true" className="material-symbols-outlined text-[20px]">inventory_2</span>
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <h1 className="text-sm sm:text-base font-black text-[var(--text-heading)] truncate leading-tight">
                  Inventario
                </h1>
                <span className="rounded-full bg-cyan-500/15 border border-cyan-500/30 px-2 py-0.5 text-[10px] font-mono font-bold text-cyan-600 dark:text-cyan-300 shrink-0 tabular-nums">
                  {stats.total}
                </span>
              </div>
              <p className="text-[10.5px] text-[var(--text-secondary)] truncate leading-tight">
                {stats.available} disp. · {stats.held} HOLD · {stats.sold} vend.
              </p>
            </div>
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            {canInstallPwa && onInstallPwa && (
              <button
                type="button"
                onClick={onInstallPwa}
                aria-label="Instalar App"
                className="h-9 px-2.5 rounded-xl border border-cyan-500/35 bg-cyan-500/15 text-cyan-600 dark:text-cyan-300 text-xs font-bold flex items-center gap-1 cursor-pointer active:scale-95 transition-transform"
              >
                <span aria-hidden="true" className="material-symbols-outlined text-[17px]">install_mobile</span>
                <span className="hidden sm:inline">Instalar</span>
              </button>
            )}

            <button
              type="button"
              onClick={() => void fetchInventory(true)}
              disabled={refreshing || loading}
              aria-label="Actualizar inventario"
              title="Actualizar"
              className="w-9 h-9 rounded-xl border border-[var(--border-color)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] flex items-center justify-center cursor-pointer active:scale-95 transition-all disabled:opacity-50"
            >
              <span aria-hidden="true" className={`material-symbols-outlined text-[18px] ${refreshing || loading ? 'animate-spin' : ''}`}>refresh</span>
            </button>

            {/* Overflow tools menu (Queue, Catalog Print, CSV Export) */}
            <div ref={toolsMenuRef} className="relative">
              <button
                type="button"
                onClick={() => setShowToolsMenu((v) => !v)}
                aria-label="Más opciones"
                aria-expanded={showToolsMenu}
                className="w-9 h-9 rounded-xl border border-[var(--border-color)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] flex items-center justify-center cursor-pointer active:scale-95 transition-all"
              >
                <span aria-hidden="true" className="material-symbols-outlined text-[19px]">more_vert</span>
              </button>
              {showToolsMenu && (
                <div className="absolute right-0 mt-2 w-56 rounded-2xl border border-[var(--border-color)] bg-[var(--bg-card)] shadow-2xl p-1.5 z-50 space-y-1">
                  <button
                    type="button"
                    onClick={() => { setShowToolsMenu(false); setIsQueueOpen(true); }}
                    className="w-full flex items-center gap-2.5 rounded-xl px-3 py-2.5 text-xs font-bold text-[var(--text-primary)] hover:bg-[var(--bg-card-subtle)] cursor-pointer text-left"
                  >
                    <span aria-hidden="true" className="material-symbols-outlined text-[18px] text-[var(--brand)]">queue</span>
                    <span>Cola de impresión (QL-800)</span>
                  </button>
                  <button
                    type="button"
                    disabled={items.length === 0}
                    onClick={() => { setShowToolsMenu(false); setIsCatalogPrintOpen(true); }}
                    className="w-full flex items-center gap-2.5 rounded-xl px-3 py-2.5 text-xs font-bold text-[var(--text-primary)] hover:bg-[var(--bg-card-subtle)] cursor-pointer text-left disabled:opacity-40"
                  >
                    <span aria-hidden="true" className="material-symbols-outlined text-[18px] text-cyan-500">print</span>
                    <span>Reporte por marcas</span>
                  </button>
                  <button
                    type="button"
                    disabled={isExporting || items.length === 0}
                    onClick={() => { void handleExportCsv(); }}
                    className="w-full flex items-center gap-2.5 rounded-xl px-3 py-2.5 text-xs font-bold text-[var(--text-primary)] hover:bg-[var(--bg-card-subtle)] cursor-pointer text-left disabled:opacity-40"
                  >
                    <span aria-hidden="true" className="material-symbols-outlined text-[18px] text-emerald-500">download</span>
                    <span>{isExporting ? 'Exportando…' : 'Exportar CSV'}</span>
                  </button>
                  <div className="my-1 border-t border-[var(--border-subtle)]" />
                  {viewer && (
                    <div className="px-3 py-1.5 text-[11px] text-[var(--text-muted)] leading-snug">
                      Sesión: <span className="font-bold text-[var(--text-primary)]">{viewer.name || viewer.email}</span>
                      <span className="block">{canDelete ? 'Administrador · puede eliminar piezas' : 'Usuario de inventario'}</span>
                    </div>
                  )}
                  <button
                    type="button"
                    onClick={() => { setShowToolsMenu(false); onLogout(); }}
                    className="w-full flex items-center gap-2.5 rounded-xl px-3 py-2.5 text-xs font-bold text-rose-500 hover:bg-rose-500/10 cursor-pointer text-left"
                  >
                    <span aria-hidden="true" className="material-symbols-outlined text-[18px]">lock</span>
                    <span>Bloquear / Salir</span>
                  </button>
                </div>
              )}
            </div>

            {/* Desktop Add Button (hidden on mobile because mobile has the center bottom FAB) */}
            <button
              type="button"
              onClick={openCreateSheet}
              className="hidden sm:inline-flex items-center gap-1.5 h-9 px-3.5 rounded-xl bg-[var(--brand-solid)] hover:bg-[var(--brand-hover)] !text-white text-xs font-bold cursor-pointer active:scale-95 transition-all"
            >
              <span aria-hidden="true" className="material-symbols-outlined text-[18px]">add</span>
              <span>Agregar pieza</span>
            </button>
          </div>
        </div>

        {/* 2. Sticky Search + Scrollable Type Filter Pills */}
        <div className="max-w-[1440px] mx-auto px-3.5 sm:px-6 pb-2.5 pt-1.5 space-y-2 border-t border-[var(--border-subtle)]/60">
          <div className="relative flex items-center">
            <span
              aria-hidden="true"
              className="material-symbols-outlined text-[20px] text-[var(--text-secondary)] absolute left-3.5 pointer-events-none"
            >
              search
            </span>
            <input
              type="search"
              inputMode="search"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Buscar año, marca, modelo, VIN o paleta…"
              aria-label="Buscar piezas en inventario"
              className="w-full h-11 rounded-2xl border border-[var(--border-color)] bg-[var(--bg-primary)] pl-10 pr-10 text-[16px] sm:text-sm text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none focus:border-[var(--brand-solid)]"
            />
            {searchQuery && (
              <button
                type="button"
                onClick={() => setSearchQuery('')}
                aria-label="Limpiar búsqueda"
                className="absolute right-2.5 w-7 h-7 rounded-full bg-[var(--bg-card-subtle)] text-[var(--text-secondary)] flex items-center justify-center cursor-pointer"
              >
                <span aria-hidden="true" className="material-symbols-outlined text-[16px]">close</span>
              </button>
            )}
          </div>

          <div className="flex items-center gap-1.5 overflow-x-auto no-scrollbar pb-0.5 -mx-1 px-1">
            {([
              { id: 'all', label: 'Todos', count: stats.total },
              { id: 'Motor', label: 'Motores', count: stats.motors },
              { id: 'Transmisión', label: 'Transmisiones', count: stats.transmissions },
              { id: 'Transfer Case', label: 'Transfer Case', count: null },
              { id: 'Diferencial', label: 'Diferencial', count: null },
            ] as const).map((chip) => {
              const active = typeFilter === chip.id;
              return (
                <button
                  key={chip.id}
                  type="button"
                  onClick={() => setTypeFilter(chip.id)}
                  className={`shrink-0 h-8 px-3 rounded-full text-xs font-bold border transition-all cursor-pointer flex items-center gap-1.5 ${
                    active
                      ? 'bg-[var(--brand-solid)] border-[var(--brand-solid)] !text-white shadow-sm'
                      : 'bg-[var(--bg-surface)] border-[var(--border-color)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                  }`}
                >
                  <span>{chip.label}</span>
                  {chip.count !== null && (
                    <span className={`font-mono text-[10.5px] ${active ? 'text-white/90' : 'text-[var(--text-muted)]'}`}>
                      {chip.count}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        </div>
      </header>

      {/* 3. Main Card Feed */}
      <main className="flex-1 max-w-[1440px] w-full mx-auto px-3.5 sm:px-6 pt-3 pb-[calc(6rem+env(safe-area-inset-bottom))] space-y-3">
        <OfflineSyncBanner
          snapshot={syncState}
          onSynced={() => { void fetchInventory(true); }}
          compact
        />

        {errorMessage && (
          <div
            role="alert"
            className="rounded-2xl border border-rose-500/40 bg-rose-500/10 px-4 py-3 text-xs font-semibold text-rose-500 dark:text-rose-300 flex items-center justify-between gap-2"
          >
            <div className="flex items-center gap-2 min-w-0">
              <span aria-hidden="true" className="material-symbols-outlined text-[18px] shrink-0">error</span>
              <span className="truncate">{errorMessage}</span>
            </div>
            <button
              type="button"
              onClick={() => void fetchInventory(false)}
              className="shrink-0 px-2.5 py-1 rounded-lg bg-rose-500/20 text-xs font-bold cursor-pointer"
            >
              Reintentar
            </button>
          </div>
        )}

        {/* Active filter bar summary */}
        {!loading && (
          <div className="flex items-center justify-between gap-2 px-0.5 text-xs text-[var(--text-secondary)]">
            <span className="font-semibold">
              {filteredItems.length === 1 ? '1 pieza' : `${filteredItems.length} piezas`}
              {statusTab !== 'all' && ` · ${STATUS_OPTIONS.find((s) => s.value === statusTab)?.label || statusTab}`}
            </span>
            {hasActiveFilters && (
              <button
                type="button"
                onClick={clearFilters}
                className="text-xs font-bold text-[var(--brand)] hover:underline cursor-pointer"
              >
                Limpiar filtros
              </button>
            )}
          </div>
        )}

        {/* Loading Skeleton */}
        {loading && (
          <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-3">
            {[1, 2, 3, 4].map((n) => (
              <div
                key={n}
                className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-card)] p-4 space-y-3 animate-pulse"
              >
                <div className="flex justify-between">
                  <div className="h-6 w-24 rounded-lg bg-[var(--bg-card-subtle)]" />
                  <div className="h-6 w-20 rounded-full bg-[var(--bg-card-subtle)]" />
                </div>
                <div className="h-6 w-3/4 rounded-lg bg-[var(--bg-card-subtle)]" />
                <div className="h-9 w-full rounded-xl bg-[var(--bg-card-subtle)]" />
                <div className="grid grid-cols-3 gap-2">
                  <div className="h-10 rounded-xl bg-[var(--bg-card-subtle)]" />
                  <div className="h-10 rounded-xl bg-[var(--bg-card-subtle)]" />
                  <div className="h-10 rounded-xl bg-[var(--bg-card-subtle)]" />
                </div>
              </div>
            ))}
          </div>
        )}

        {/* Empty State */}
        {!loading && filteredItems.length === 0 && (
          <div className="rounded-3xl border border-[var(--border-subtle)] bg-[var(--bg-card)] px-6 py-12 text-center space-y-3">
            <div className="mx-auto w-14 h-14 rounded-2xl bg-cyan-500/10 border border-cyan-500/25 text-cyan-500 flex items-center justify-center">
              <span aria-hidden="true" className="material-symbols-outlined text-[30px]">inventory_2</span>
            </div>
            <div className="space-y-1">
              <h2 className="text-base font-black text-[var(--text-heading)]">
                {hasActiveFilters ? 'Sin coincidencias' : 'Aún no hay piezas registradas'}
              </h2>
              <p className="text-xs text-[var(--text-secondary)] max-w-xs mx-auto">
                {hasActiveFilters
                  ? 'Prueba con otro año, marca, VIN o limpia los filtros activos.'
                  : 'Toca "+ Agregar" para registrar tu primer motor o transmisión.'}
              </p>
            </div>
            <div className="flex items-center justify-center gap-2 pt-2">
              {hasActiveFilters && (
                <button
                  type="button"
                  onClick={clearFilters}
                  className="h-10 px-4 rounded-xl border border-[var(--border-color)] bg-[var(--bg-surface)] text-xs font-bold text-[var(--text-primary)] cursor-pointer"
                >
                  Ver todo
                </button>
              )}
              <button
                type="button"
                onClick={openCreateSheet}
                className="h-10 px-4 rounded-xl bg-[var(--brand-solid)] !text-white text-xs font-bold flex items-center gap-1.5 cursor-pointer"
              >
                <span aria-hidden="true" className="material-symbols-outlined text-[18px]">add</span>
                <span>Agregar pieza</span>
              </button>
            </div>
          </div>
        )}

        {/* Mobile-First Piece Cards Grid */}
        {!loading && filteredItems.length > 0 && (
          <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-3">
            {filteredItems.map((item) => {
              const isMotor = (item.partType || '').toLowerCase().includes('motor');
              const isTrans = (item.partType || '').toLowerCase().includes('transm');
              const isSold = (item.status || 'disponible').toLowerCase() === 'vendido';
              const badge = statusBadgeMeta(item.status);

              return (
                <article
                  key={item.id}
                  onClick={() => setDetailItem(item)}
                  className="rounded-2xl border border-[var(--border-color)] bg-[var(--bg-card)] p-3.5 sm:p-4 flex flex-col justify-between gap-3 shadow-xs active:scale-[0.995] transition-all cursor-pointer hover:border-cyan-500/50"
                >
                  <div className="space-y-2.5">
                    {/* Top Row: Fila / Paleta + ID + Sync Badge + Status */}
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-1.5 min-w-0 flex-wrap">
                        <span className="inline-flex items-center gap-1 rounded-xl bg-slate-900 dark:bg-white px-2.5 py-1 text-xs font-black font-mono text-white dark:text-slate-950 shrink-0">
                          <span aria-hidden="true" className="material-symbols-outlined text-[14px]">pallet</span>
                          <span>{item.palletNumber || 'S/P'}</span>
                        </span>
                        <span className="text-[11px] font-mono font-bold text-[var(--text-muted)]">
                          #{formatInventoryDisplayId(item.id)}
                        </span>
                        {syncState.failedIds.has(String(item.id)) ? (
                          <span className="inline-flex items-center gap-0.5 rounded-full border border-rose-500/40 bg-rose-500/12 px-2 py-0.5 text-[10px] font-bold text-rose-600 dark:text-rose-300">
                            <span aria-hidden="true" className="material-symbols-outlined text-[12px]">sync_problem</span>
                            <span>Error sync</span>
                          </span>
                        ) : syncState.pendingIds.has(String(item.id)) ? (
                          <span className="inline-flex items-center gap-0.5 rounded-full border border-amber-500/40 bg-amber-500/12 px-2 py-0.5 text-[10px] font-bold text-amber-700 dark:text-amber-300">
                            <span aria-hidden="true" className="material-symbols-outlined text-[12px]">cloud_upload</span>
                            <span>Pendiente</span>
                          </span>
                        ) : null}
                      </div>
                      <span className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[11px] font-bold shrink-0 ${badge.className}`}>
                        <span className={`w-1.5 h-1.5 rounded-full ${badge.dotClass}`} />
                        <span>{badge.label}</span>
                      </span>
                    </div>

                    {/* Hero: Year, Make, Model */}
                    <div>
                      <h2 className="text-[17px] sm:text-base font-black text-[var(--text-heading)] uppercase tracking-tight leading-snug break-words">
                        {item.year} {item.brand} {item.model || ''}
                      </h2>

                      <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                        <span
                          className={`inline-flex items-center gap-1 rounded-lg border px-2 py-0.5 text-xs font-extrabold ${
                            isMotor
                              ? 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-300 border-emerald-500/35'
                              : isTrans
                                ? 'bg-amber-500/12 text-amber-700 dark:text-amber-300 border-amber-500/35'
                                : 'bg-cyan-500/12 text-cyan-700 dark:text-cyan-300 border-cyan-500/35'
                          }`}
                        >
                          <span aria-hidden="true" className="material-symbols-outlined text-[14px]">
                            {isMotor ? 'settings' : isTrans ? 'swap_driving_apps' : 'handyman'}
                          </span>
                          <span>{item.partType}</span>
                          {item.engineSpecs && <span>· {item.engineSpecs}</span>}
                        </span>

                        {item.price ? (
                          <span className="inline-flex items-center rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-2 py-0.5 font-mono text-xs font-black text-emerald-700 dark:text-emerald-300">
                            ${Number(item.price).toLocaleString('en-US', { minimumFractionDigits: 2 })}
                          </span>
                        ) : null}

                        {item.isExactYearOnly ? (
                          <span className="inline-flex items-center gap-0.5 rounded-lg border border-amber-500/30 bg-amber-500/10 px-2 py-0.5 font-mono text-[11px] font-bold text-amber-700 dark:text-amber-300">
                            Solo {item.year}
                          </span>
                        ) : (item.yearFrom || item.yearTo) ? (
                          <span className="inline-flex items-center rounded-lg border border-cyan-500/30 bg-cyan-500/10 px-2 py-0.5 font-mono text-[11px] font-bold text-cyan-700 dark:text-cyan-300">
                            {item.yearFrom && item.yearTo ? `${item.yearFrom}–${item.yearTo}` : item.yearFrom ? `Desde ${item.yearFrom}` : `Hasta ${item.yearTo}`}
                          </span>
                        ) : null}
                      </div>
                    </div>

                    {/* VIN Row */}
                    <div
                      onClick={(e) => e.stopPropagation()}
                      className="flex items-center justify-between gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-primary)] px-2.5 py-2"
                    >
                      <div className="flex items-center gap-1.5 min-w-0 font-mono text-xs font-semibold text-[var(--text-primary)]">
                        <span className="text-[10px] font-bold uppercase text-[var(--text-muted)] shrink-0">VIN</span>
                        <span className="truncate">{item.vin || 'Sin VIN'}</span>
                      </div>
                      {item.vin && (
                        <button
                          type="button"
                          onClick={() => void handleCopy(item.vin!, 'VIN')}
                          className="shrink-0 rounded-lg border border-[var(--border-color)] bg-[var(--bg-card)] px-2.5 py-1 text-[11px] font-bold text-[var(--text-primary)] active:scale-95 cursor-pointer"
                        >
                          Copiar
                        </button>
                      )}
                    </div>

                    {/* Notes preview */}
                    {item.notes && (
                      <p className="text-xs text-[var(--text-secondary)] line-clamp-2 leading-relaxed">
                        <span className="font-bold text-[var(--text-primary)]">Nota:</span> {item.notes}
                      </p>
                    )}
                  </div>

                  {/* Action Bar (Large Touch Buttons) */}
                  <div
                    onClick={(e) => e.stopPropagation()}
                    className="grid grid-cols-3 gap-2 pt-2.5 border-t border-[var(--border-subtle)]"
                  >
                    <button
                      type="button"
                      onClick={() => setLabelPreviewItem(item)}
                      className="h-10 rounded-xl bg-[var(--brand-soft)] border border-[var(--brand-solid)]/35 text-[var(--brand)] font-bold text-xs flex items-center justify-center gap-1.5 active:scale-95 transition-transform cursor-pointer"
                    >
                      <span aria-hidden="true" className="material-symbols-outlined text-[17px]">print</span>
                      <span>Etiqueta</span>
                    </button>

                    <button
                      type="button"
                      onClick={() => openEditSheet(item)}
                      className="h-10 rounded-xl border border-[var(--border-color)] bg-[var(--bg-surface)] text-[var(--text-primary)] font-bold text-xs flex items-center justify-center gap-1.5 active:scale-95 transition-transform cursor-pointer"
                    >
                      <span aria-hidden="true" className="material-symbols-outlined text-[17px]">edit</span>
                      <span>Editar</span>
                    </button>

                    <button
                      type="button"
                      onClick={() =>
                        setStatusConfirmItem({
                          item,
                          nextStatus: isSold ? 'disponible' : 'vendido',
                        })
                      }
                      className={`h-10 rounded-xl border font-bold text-xs flex items-center justify-center gap-1 active:scale-95 transition-transform cursor-pointer ${
                        isSold
                          ? 'border-emerald-500/35 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
                          : 'border-blue-500/35 bg-blue-500/10 text-blue-700 dark:text-blue-300'
                      }`}
                    >
                      <span aria-hidden="true" className="material-symbols-outlined text-[17px]">
                        {isSold ? 'undo' : 'check_circle'}
                      </span>
                      <span>{isSold ? 'Disponible' : 'Vendida'}</span>
                    </button>
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </main>

      {/* 4. Native-Style Bottom Navigation Bar (with elevated center "+ Agregar") */}
      <nav
        aria-label="Navegación de Inventario"
        className="fixed bottom-0 inset-x-0 z-30 border-t border-[var(--border-subtle)] bg-[var(--bg-card)]/95 backdrop-blur-xl pb-[env(safe-area-inset-bottom)]"
      >
        <div className="h-16 max-w-xl mx-auto grid grid-cols-5 items-center px-1">
          <button
            type="button"
            onClick={() => setStatusTab('all')}
            className={`flex flex-col items-center justify-center gap-0.5 text-[10.5px] font-bold cursor-pointer ${
              statusTab === 'all' ? 'text-[var(--brand)]' : 'text-[var(--text-secondary)]'
            }`}
          >
            <span className={`px-3 py-0.5 rounded-full ${statusTab === 'all' ? 'bg-[var(--brand-soft)]' : ''}`}>
              <span aria-hidden="true" className="material-symbols-outlined text-[20px] block">inventory_2</span>
            </span>
            <span>Todo ({stats.total})</span>
          </button>

          <button
            type="button"
            onClick={() => setStatusTab('disponible')}
            className={`flex flex-col items-center justify-center gap-0.5 text-[10.5px] font-bold cursor-pointer ${
              statusTab === 'disponible' ? 'text-emerald-500' : 'text-[var(--text-secondary)]'
            }`}
          >
            <span className={`px-3 py-0.5 rounded-full ${statusTab === 'disponible' ? 'bg-emerald-500/15' : ''}`}>
              <span aria-hidden="true" className="material-symbols-outlined text-[20px] block">check_circle</span>
            </span>
            <span>Disp. ({stats.available})</span>
          </button>

          {/* Center Primary FAB: + Agregar */}
          <div className="flex items-center justify-center">
            <button
              type="button"
              onClick={openCreateSheet}
              aria-label="Agregar nueva pieza"
              className="-mt-5 h-14 w-14 rounded-2xl bg-[var(--brand-solid)] hover:bg-[var(--brand-hover)] !text-white shadow-[0_8px_24px_rgba(79,70,229,0.45)] flex flex-col items-center justify-center active:scale-95 transition-transform cursor-pointer border-4 border-[var(--bg-card)]"
            >
              <span aria-hidden="true" className="material-symbols-outlined text-[26px] leading-none">add</span>
            </button>
          </div>

          <button
            type="button"
            onClick={() => setStatusTab('reservado')}
            className={`flex flex-col items-center justify-center gap-0.5 text-[10.5px] font-bold cursor-pointer ${
              statusTab === 'reservado' ? 'text-amber-500' : 'text-[var(--text-secondary)]'
            }`}
          >
            <span className={`px-3 py-0.5 rounded-full ${statusTab === 'reservado' ? 'bg-amber-500/15' : ''}`}>
              <span aria-hidden="true" className="material-symbols-outlined text-[20px] block">lock</span>
            </span>
            <span>HOLD ({stats.held})</span>
          </button>

          <button
            type="button"
            onClick={() => setStatusTab('vendido')}
            className={`flex flex-col items-center justify-center gap-0.5 text-[10.5px] font-bold cursor-pointer ${
              statusTab === 'vendido' ? 'text-blue-500' : 'text-[var(--text-secondary)]'
            }`}
          >
            <span className={`px-3 py-0.5 rounded-full ${statusTab === 'vendido' ? 'bg-blue-500/15' : ''}`}>
              <span aria-hidden="true" className="material-symbols-outlined text-[20px] block">sell</span>
            </span>
            <span>Vend. ({stats.sold})</span>
          </button>
        </div>
      </nav>

      {/* 5. Detail Bottom Sheet */}
      {detailItem && (
        <div
          className="horizon-modal fixed inset-0 z-50 bg-black/70 backdrop-blur-xs flex items-end sm:items-center justify-center p-0 sm:p-4"
          onClick={(e) => { if (e.target === e.currentTarget) setDetailItem(null); }}
        >
          <div className="w-full sm:max-w-lg max-h-[90dvh] rounded-t-3xl sm:rounded-3xl bg-[var(--bg-card)] border border-[var(--border-color)] flex flex-col overflow-hidden shadow-2xl">
            <div className="pt-2.5 pb-1 flex justify-center sm:hidden" aria-hidden="true">
              <div className="w-10 h-1.5 rounded-full bg-[var(--border-color)]" />
            </div>

            <div className="px-5 py-3.5 border-b border-[var(--border-subtle)] flex items-start justify-between gap-3">
              <div className="min-w-0">
                <div className="flex items-center gap-2 mb-1">
                  <span className="rounded-lg bg-slate-900 dark:bg-white px-2 py-0.5 font-mono text-xs font-black text-white dark:text-slate-950">
                    FILA / PALETA: {detailItem.palletNumber || 'S/P'}
                  </span>
                  <span className={`rounded-full border px-2 py-0.5 text-[11px] font-bold ${statusBadgeMeta(detailItem.status).className}`}>
                    {statusBadgeMeta(detailItem.status).label}
                  </span>
                </div>
                <h2 className="text-lg font-black text-[var(--text-heading)] uppercase leading-tight">
                  {detailItem.year} {detailItem.brand} {detailItem.model || ''}
                </h2>
              </div>
              <button
                type="button"
                onClick={() => setDetailItem(null)}
                aria-label="Cerrar ficha"
                className="w-9 h-9 rounded-xl bg-[var(--bg-surface)] border border-[var(--border-color)] flex items-center justify-center text-[var(--text-secondary)] shrink-0 cursor-pointer"
              >
                <span aria-hidden="true" className="material-symbols-outlined text-[19px]">close</span>
              </button>
            </div>

            <div className="flex-1 overflow-y-auto px-5 py-4 space-y-3 text-sm">
              <div className="grid grid-cols-2 gap-2.5">
                <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-primary)] p-3">
                  <span className="block text-[10px] font-bold uppercase text-[var(--text-muted)]">Tipo de pieza</span>
                  <span className="mt-0.5 block font-black text-[var(--text-heading)]">{detailItem.partType}</span>
                </div>
                <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-primary)] p-3">
                  <span className="block text-[10px] font-bold uppercase text-[var(--text-muted)]">
                    {(detailItem.partType || '').toLowerCase().includes('transm') ? 'Transmisión' : 'Tamaño / Espec.'}
                  </span>
                  <span className="mt-0.5 block font-black text-[var(--text-heading)]">{detailItem.engineSpecs || 'N/A'}</span>
                </div>
              </div>

              <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-primary)] p-3 flex items-center justify-between gap-2">
                <div className="min-w-0">
                  <span className="block text-[10px] font-bold uppercase text-[var(--text-muted)]">VIN</span>
                  <span className="mt-0.5 block font-mono font-bold text-[var(--text-heading)] break-all">
                    {detailItem.vin || 'Sin VIN registrado'}
                  </span>
                </div>
                {detailItem.vin && (
                  <button
                    type="button"
                    onClick={() => void handleCopy(detailItem.vin!, 'VIN')}
                    className="shrink-0 h-9 px-3 rounded-xl border border-[var(--border-color)] bg-[var(--bg-card)] text-xs font-bold text-[var(--text-primary)] cursor-pointer"
                  >
                    Copiar
                  </button>
                )}
              </div>

              <div className="grid grid-cols-2 gap-2.5">
                <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-primary)] p-3">
                  <span className="block text-[10px] font-bold uppercase text-[var(--text-muted)]">Precio venta</span>
                  <span className="mt-0.5 block font-mono font-black text-emerald-600 dark:text-emerald-400">
                    {detailItem.price ? `$${Number(detailItem.price).toLocaleString('en-US', { minimumFractionDigits: 2 })}` : 'Sin precio'}
                  </span>
                </div>
                <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-primary)] p-3">
                  <span className="block text-[10px] font-bold uppercase text-[var(--text-muted)]">Compatibilidad</span>
                  <span className="mt-0.5 block font-bold text-[var(--text-heading)]">
                    {detailItem.isExactYearOnly
                      ? `Solo ${detailItem.year}`
                      : detailItem.yearFrom && detailItem.yearTo
                        ? `${detailItem.yearFrom} – ${detailItem.yearTo}`
                        : detailItem.yearFrom
                          ? `Desde ${detailItem.yearFrom}`
                          : detailItem.yearTo
                            ? `Hasta ${detailItem.yearTo}`
                            : 'Estándar'}
                  </span>
                </div>
              </div>

              <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-primary)] p-3">
                <span className="block text-[10px] font-bold uppercase text-[var(--text-muted)]">Nota</span>
                <p className="mt-0.5 text-sm text-[var(--text-primary)] whitespace-pre-wrap">
                  {detailItem.notes || 'Sin notas registradas.'}
                </p>
              </div>
            </div>

            <div className="p-4 border-t border-[var(--border-subtle)] bg-[var(--bg-card)] pb-[calc(1rem+env(safe-area-inset-bottom))] grid grid-cols-2 gap-2.5">
              <button
                type="button"
                onClick={() => {
                  const target = detailItem;
                  setDetailItem(null);
                  setLabelPreviewItem(target);
                }}
                className="h-12 rounded-2xl bg-[var(--brand-solid)] !text-white font-bold text-sm flex items-center justify-center gap-2 cursor-pointer active:scale-95 transition-transform col-span-2"
              >
                <span aria-hidden="true" className="material-symbols-outlined text-[20px]">print</span>
                <span>Ver / Imprimir Etiqueta</span>
              </button>
              <button
                type="button"
                onClick={() => openEditSheet(detailItem)}
                className="h-11 rounded-2xl border border-[var(--border-color)] bg-[var(--bg-surface)] text-[var(--text-primary)] font-bold text-xs flex items-center justify-center gap-1.5 cursor-pointer"
              >
                <span aria-hidden="true" className="material-symbols-outlined text-[18px]">edit</span>
                <span>Editar</span>
              </button>
              <button
                type="button"
                onClick={() =>
                  setStatusConfirmItem({
                    item: detailItem,
                    nextStatus: (detailItem.status || '').toLowerCase() === 'vendido' ? 'disponible' : 'vendido',
                  })
                }
                className="h-11 rounded-2xl border border-blue-500/35 bg-blue-500/10 text-blue-600 dark:text-blue-300 font-bold text-xs flex items-center justify-center gap-1.5 cursor-pointer"
              >
                <span aria-hidden="true" className="material-symbols-outlined text-[18px]">
                  {(detailItem.status || '').toLowerCase() === 'vendido' ? 'undo' : 'check_circle'}
                </span>
                <span>{(detailItem.status || '').toLowerCase() === 'vendido' ? 'Disponible' : 'Marcar vendida'}</span>
              </button>
              {canDelete && (
                <button
                  type="button"
                  onClick={() => setDeleteConfirmItem(detailItem)}
                  className="h-11 rounded-2xl border border-rose-500/35 bg-rose-500/10 text-rose-600 dark:text-rose-300 font-bold text-xs flex items-center justify-center gap-1.5 cursor-pointer col-span-2"
                >
                  <span aria-hidden="true" className="material-symbols-outlined text-[18px]">delete</span>
                  <span>Eliminar pieza (error o prueba)</span>
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      {/* 6. Mobile-First Add / Edit Piece Sheet */}
      {isEditorOpen && (
        <div
          className="horizon-modal fixed inset-0 z-50 bg-black/75 backdrop-blur-xs flex items-end sm:items-center justify-center p-0 sm:p-4"
          onClick={(e) => { if (e.target === e.currentTarget && !isSaving) setIsEditorOpen(false); }}
        >
          <div className="w-full sm:max-w-xl h-[94dvh] sm:h-auto sm:max-h-[90dvh] rounded-t-3xl sm:rounded-3xl bg-[var(--bg-card)] border border-[var(--border-color)] flex flex-col overflow-hidden shadow-2xl">
            {/* Sheet Header */}
            <div className="px-4 py-3.5 border-b border-[var(--border-subtle)] flex items-center justify-between gap-2 shrink-0">
              <div className="flex items-center gap-2.5 min-w-0">
                <div className="w-9 h-9 rounded-xl bg-[var(--brand-soft)] text-[var(--brand)] flex items-center justify-center shrink-0">
                  <span aria-hidden="true" className="material-symbols-outlined text-[20px]">
                    {editorMode === 'create' ? 'add_circle' : 'edit'}
                  </span>
                </div>
                <div className="min-w-0">
                  <h2 className="text-base font-black text-[var(--text-heading)] leading-tight">
                    {editorMode === 'create' ? 'Nueva Pieza' : `Editar Pieza #${editingItem.id}`}
                  </h2>
                  <p className="text-[11px] text-[var(--text-secondary)]">
                    Completa los datos o decodifica el VIN
                  </p>
                </div>
              </div>
              <button
                type="button"
                disabled={isSaving}
                onClick={() => setIsEditorOpen(false)}
                aria-label="Cerrar formulario"
                className="w-9 h-9 rounded-xl bg-[var(--bg-surface)] border border-[var(--border-color)] flex items-center justify-center text-[var(--text-secondary)] cursor-pointer"
              >
                <span aria-hidden="true" className="material-symbols-outlined text-[19px]">close</span>
              </button>
            </div>

            {/* Scrollable Mobile Form Body */}
            <form
              onSubmit={(e) => { e.preventDefault(); void savePart(false); }}
              className="flex-1 min-h-0 flex flex-col overflow-hidden"
            >
              <div className="flex-1 overflow-y-auto px-4 py-4 space-y-4">
                {/* A. VIN Quick-Decode Box */}
                <div className="rounded-2xl border border-cyan-500/30 bg-cyan-500/5 p-3 space-y-2">
                  <label className="block text-[11px] font-bold uppercase tracking-wider text-cyan-700 dark:text-cyan-300">
                    VIN (Autocompletar vehículo)
                  </label>
                  <div className="flex items-center gap-2">
                    <input
                      type="text"
                      maxLength={50}
                      value={editingItem.vin || ''}
                      onChange={(e) => {
                        const val = e.target.value.toUpperCase();
                        setEditingItem((prev) => ({ ...prev, vin: val }));
                        if (val.trim().length === 17) void decodeVin(val);
                      }}
                      placeholder="Ej. 4T1BG22K3XU123456"
                      className="flex-1 min-w-0 h-11 rounded-xl border border-[var(--border-color)] bg-[var(--bg-card)] px-3 font-mono text-[16px] sm:text-sm uppercase text-[var(--text-primary)] focus:outline-none focus:border-cyan-500"
                    />
                    <button
                      type="button"
                      disabled={vinStatus === 'loading' || !(editingItem.vin || '').trim()}
                      onClick={() => void decodeVin(editingItem.vin || '')}
                      className="h-11 px-3.5 rounded-xl bg-cyan-600 hover:bg-cyan-500 !text-white text-xs font-bold shrink-0 disabled:opacity-40 cursor-pointer flex items-center gap-1"
                    >
                      <span aria-hidden="true" className={`material-symbols-outlined text-[17px] ${vinStatus === 'loading' ? 'animate-spin' : ''}`}>
                        {vinStatus === 'loading' ? 'sync' : 'search'}
                      </span>
                      <span>VIN</span>
                    </button>
                  </div>
                  {vinMessage && (
                    <p className={`text-[11px] font-semibold ${
                      vinStatus === 'success' ? 'text-emerald-600 dark:text-emerald-400' :
                      vinStatus === 'error' ? 'text-rose-500' : 'text-cyan-600 dark:text-cyan-300'
                    }`}>
                      {vinMessage}
                    </p>
                  )}
                </div>

                {/* B. Tipo de Pieza (Big Tap Buttons) */}
                <div className="space-y-1.5">
                  <span className="block text-[11px] font-bold uppercase tracking-wider text-[var(--text-secondary)]">
                    Tipo de pieza
                  </span>
                  <div className="grid grid-cols-2 gap-2">
                    {PART_TYPES.map((type) => {
                      const active = (editingItem.partType || 'Motor') === type;
                      return (
                        <button
                          key={type}
                          type="button"
                          onClick={() => setEditingItem((prev) => ({ ...prev, partType: type }))}
                          className={`h-11 rounded-xl border text-xs font-black transition-all cursor-pointer ${
                            active
                              ? 'border-[var(--brand-solid)] bg-[var(--brand-solid)] !text-white shadow-sm'
                              : 'border-[var(--border-color)] bg-[var(--bg-surface)] text-[var(--text-primary)]'
                          }`}
                        >
                          {type}
                        </button>
                      );
                    })}
                  </div>
                </div>

                {/* C. Año, Marca, Modelo */}
                <div className="space-y-3">
                  <div className="flex items-center justify-between">
                    <span className="text-[11px] font-bold uppercase tracking-wider text-[var(--text-secondary)]">
                      Vehículo (Año, Marca, Modelo)
                    </span>
                    <button
                      type="button"
                      onClick={() => setManualVehicleInput((v) => !v)}
                      className="text-xs font-bold text-[var(--brand)] cursor-pointer"
                    >
                      {manualVehicleInput ? 'Usar lista' : 'Escribir manual'}
                    </button>
                  </div>

                  <div className="grid grid-cols-2 gap-2.5">
                    <label className="block space-y-1">
                      <span className="text-[11px] font-bold text-[var(--text-secondary)]">Año *</span>
                      <select
                        required
                        value={editingItem.year || ''}
                        onChange={(e) => setEditingItem((prev) => ({ ...prev, year: e.target.value }))}
                        className="w-full h-11 rounded-xl border border-[var(--border-color)] bg-[var(--bg-primary)] px-3 text-[16px] sm:text-sm font-semibold text-[var(--text-primary)] focus:outline-none focus:border-[var(--brand-solid)]"
                      >
                        <option value="">Año…</option>
                        {yearOptions.map((y) => (
                          <option key={y} value={y}>{y}</option>
                        ))}
                      </select>
                    </label>

                    <label className="block space-y-1">
                      <span className="text-[11px] font-bold text-[var(--text-secondary)]">Marca *</span>
                      {manualVehicleInput ? (
                        <input
                          type="text"
                          required
                          value={editingItem.brand || ''}
                          onChange={(e) => setEditingItem((prev) => ({ ...prev, brand: e.target.value }))}
                          placeholder="Ej. Toyota"
                          className="w-full h-11 rounded-xl border border-[var(--border-color)] bg-[var(--bg-primary)] px-3 text-[16px] sm:text-sm font-semibold text-[var(--text-primary)] focus:outline-none focus:border-[var(--brand-solid)]"
                        />
                      ) : (
                        <select
                          required
                          value={editingItem.brand || ''}
                          onChange={(e) => setEditingItem((prev) => ({ ...prev, brand: e.target.value, model: '' }))}
                          className="w-full h-11 rounded-xl border border-[var(--border-color)] bg-[var(--bg-primary)] px-3 text-[16px] sm:text-sm font-semibold text-[var(--text-primary)] focus:outline-none focus:border-[var(--brand-solid)]"
                        >
                          <option value="">Marca…</option>
                          {brandOptions.map((b) => (
                            <option key={b} value={b}>{b}</option>
                          ))}
                        </select>
                      )}
                    </label>
                  </div>

                  <label className="block space-y-1">
                    <span className="text-[11px] font-bold text-[var(--text-secondary)]">Modelo</span>
                    {manualVehicleInput || modelOptions.length === 0 ? (
                      <input
                        type="text"
                        value={editingItem.model || ''}
                        onChange={(e) => setEditingItem((prev) => ({ ...prev, model: e.target.value }))}
                        placeholder="Ej. Camry, F-150, Civic…"
                        className="w-full h-11 rounded-xl border border-[var(--border-color)] bg-[var(--bg-primary)] px-3 text-[16px] sm:text-sm font-semibold text-[var(--text-primary)] focus:outline-none focus:border-[var(--brand-solid)]"
                      />
                    ) : (
                      <select
                        value={editingItem.model || ''}
                        onChange={(e) => setEditingItem((prev) => ({ ...prev, model: e.target.value }))}
                        className="w-full h-11 rounded-xl border border-[var(--border-color)] bg-[var(--bg-primary)] px-3 text-[16px] sm:text-sm font-semibold text-[var(--text-primary)] focus:outline-none focus:border-[var(--brand-solid)]"
                      >
                        <option value="">Selecciona modelo…</option>
                        {modelOptions.map((m) => (
                          <option key={m} value={m}>{m}</option>
                        ))}
                      </select>
                    )}
                  </label>
                </div>

                {/* D. Conditional Spec: Motor Size vs Transmission AT/MT */}
                <div className="space-y-2">
                  <label className="block space-y-1">
                    <span className="text-[11px] font-bold uppercase tracking-wider text-[var(--text-secondary)]">
                      {editorIsMotor
                        ? 'Tamaño del Motor (Ej. 2.2L, 3.5L, 5.3L)'
                        : editorIsTrans
                          ? 'Transmisión (AT / MT)'
                          : 'Especificación'}
                    </span>
                    <input
                      type="text"
                      value={editingItem.engineSpecs || ''}
                      onChange={(e) => setEditingItem((prev) => ({ ...prev, engineSpecs: e.target.value }))}
                      placeholder={editorIsMotor ? 'Ej. 2.4L, 5.3L V8' : editorIsTrans ? 'Ej. AT o MT' : 'Especificación…'}
                      className="w-full h-11 rounded-xl border border-[var(--border-color)] bg-[var(--bg-primary)] px-3 text-[16px] sm:text-sm font-semibold text-[var(--text-primary)] focus:outline-none focus:border-[var(--brand-solid)]"
                    />
                  </label>

                  {editorIsMotor && (
                    <div className="flex items-center gap-1.5 overflow-x-auto no-scrollbar pb-1">
                      {QUICK_ENGINE_SIZES.map((size) => {
                        const active = (editingItem.engineSpecs || '').toLowerCase() === size.toLowerCase();
                        return (
                          <button
                            key={size}
                            type="button"
                            onClick={() => setEditingItem((prev) => ({ ...prev, engineSpecs: size }))}
                            className={`shrink-0 h-8 px-3 rounded-full border font-mono text-xs font-bold cursor-pointer ${
                              active
                                ? 'bg-emerald-600 border-emerald-600 !text-white'
                                : 'bg-[var(--bg-surface)] border-[var(--border-color)] text-[var(--text-primary)]'
                            }`}
                          >
                            {size}
                          </button>
                        );
                      })}
                    </div>
                  )}

                  {editorIsTrans && (
                    <div className="space-y-2">
                      <div className="grid grid-cols-2 gap-2">
                        {(['AT', 'MT'] as const).map((mode) => {
                          const active = new RegExp(`\\b${mode}\\b`, 'i').test(editingItem.engineSpecs || '');
                          return (
                            <button
                              key={mode}
                              type="button"
                              onClick={() => applyTransmissionChip(mode, 'type')}
                              className={`h-11 rounded-xl border text-xs font-black cursor-pointer ${
                                active
                                  ? 'bg-amber-500 border-amber-500 !text-slate-950'
                                  : 'bg-[var(--bg-surface)] border-[var(--border-color)] text-[var(--text-primary)]'
                              }`}
                            >
                              {mode === 'AT' ? 'AT (Automática)' : 'MT (Manual)'}
                            </button>
                          );
                        })}
                      </div>
                      <div className="flex items-center gap-1.5 overflow-x-auto no-scrollbar">
                        {QUICK_TRACTIONS.map((tr) => {
                          const active = new RegExp(`\\b${tr}\\b`, 'i').test(editingItem.engineSpecs || '');
                          return (
                            <button
                              key={tr}
                              type="button"
                              onClick={() => applyTransmissionChip(tr, 'traction')}
                              className={`shrink-0 h-8 px-3 rounded-full border font-mono text-xs font-bold cursor-pointer ${
                                active
                                  ? 'bg-[var(--brand-solid)] border-[var(--brand-solid)] !text-white'
                                  : 'bg-[var(--bg-surface)] border-[var(--border-color)] text-[var(--text-secondary)]'
                              }`}
                            >
                              {tr}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  )}
                </div>

                {/* E. Fila / Paleta + Precio */}
                <div className="grid grid-cols-2 gap-2.5">
                  <label className="block space-y-1">
                    <span className="text-[11px] font-bold uppercase tracking-wider text-[var(--text-secondary)]">
                      Fila / Paleta
                    </span>
                    <input
                      type="text"
                      maxLength={50}
                      value={editingItem.palletNumber || ''}
                      onChange={(e) => setEditingItem((prev) => ({ ...prev, palletNumber: e.target.value }))}
                      placeholder="Ej. Fila 2 / P-6"
                      className="w-full h-11 rounded-xl border border-[var(--border-color)] bg-[var(--bg-primary)] px-3 font-mono text-[16px] sm:text-sm font-bold text-[var(--text-primary)] focus:outline-none focus:border-[var(--brand-solid)]"
                    />
                  </label>

                  <label className="block space-y-1">
                    <span className="text-[11px] font-bold uppercase tracking-wider text-[var(--text-secondary)]">
                      Precio ($)
                    </span>
                    <input
                      type="number"
                      inputMode="decimal"
                      min="0"
                      step="0.01"
                      value={editingItem.price ?? ''}
                      onChange={(e) =>
                        setEditingItem((prev) => ({
                          ...prev,
                          price: e.target.value === '' ? undefined : Number(e.target.value),
                        }))
                      }
                      placeholder="0.00"
                      className="w-full h-11 rounded-xl border border-[var(--border-color)] bg-[var(--bg-primary)] px-3 font-mono text-[16px] sm:text-sm font-bold text-[var(--text-primary)] focus:outline-none focus:border-[var(--brand-solid)]"
                    />
                  </label>
                </div>

                {/* F. Estado */}
                <div className="space-y-1.5">
                  <span className="block text-[11px] font-bold uppercase tracking-wider text-[var(--text-secondary)]">
                    Estado
                  </span>
                  <div className="grid grid-cols-3 gap-2">
                    {STATUS_OPTIONS.map((opt) => {
                      const active = (editingItem.status || 'disponible') === opt.value;
                      return (
                        <button
                          key={opt.value}
                          type="button"
                          onClick={() => setEditingItem((prev) => ({ ...prev, status: opt.value }))}
                          className={`h-10 rounded-xl border text-xs font-bold cursor-pointer ${
                            active
                              ? 'border-[var(--brand-solid)] bg-[var(--brand-soft)] text-[var(--brand)]'
                              : 'border-[var(--border-color)] bg-[var(--bg-surface)] text-[var(--text-secondary)]'
                          }`}
                        >
                          {opt.label}
                        </button>
                      );
                    })}
                  </div>
                </div>

                {/* G. Nota */}
                <label className="block space-y-1">
                  <span className="text-[11px] font-bold uppercase tracking-wider text-[var(--text-secondary)]">
                    Nota (se imprime en la etiqueta)
                  </span>
                  <textarea
                    rows={2}
                    value={editingItem.notes || ''}
                    onChange={(e) => setEditingItem((prev) => ({ ...prev, notes: e.target.value }))}
                    placeholder="Ej. Motor completo, probado en patio, sin fugas…"
                    className="w-full rounded-xl border border-[var(--border-color)] bg-[var(--bg-primary)] p-3 text-[16px] sm:text-sm text-[var(--text-primary)] focus:outline-none focus:border-[var(--brand-solid)]"
                  />
                </label>

                {/* H. Optional Compatibility Years (Collapsible) */}
                <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-primary)] p-3">
                  <button
                    type="button"
                    onClick={() => setShowCompatSection((v) => !v)}
                    className="w-full flex items-center justify-between text-xs font-bold text-[var(--text-secondary)] cursor-pointer"
                  >
                    <span>Compatibilidad de años (opcional)</span>
                    <span aria-hidden="true" className="material-symbols-outlined text-[18px]">
                      {showCompatSection ? 'expand_less' : 'expand_more'}
                    </span>
                  </button>

                  {showCompatSection && (
                    <div className="mt-3 space-y-3">
                      <label className="flex items-center gap-2 text-xs font-semibold text-[var(--text-primary)] cursor-pointer">
                        <input
                          type="checkbox"
                          checked={Boolean(editingItem.isExactYearOnly)}
                          onChange={(e) =>
                            setEditingItem((prev) => ({
                              ...prev,
                              isExactYearOnly: e.target.checked,
                              yearFrom: e.target.checked ? '' : prev.yearFrom,
                              yearTo: e.target.checked ? '' : prev.yearTo,
                            }))
                          }
                          className="w-4 h-4 rounded"
                        />
                        <span>Compatible solo con el año exacto ({editingItem.year || '—'})</span>
                      </label>

                      {!editingItem.isExactYearOnly && (
                        <div className="grid grid-cols-2 gap-2.5">
                          <select
                            value={editingItem.yearFrom || ''}
                            onChange={(e) => setEditingItem((prev) => ({ ...prev, yearFrom: e.target.value }))}
                            className="h-10 rounded-xl border border-[var(--border-color)] bg-[var(--bg-card)] px-2.5 text-sm text-[var(--text-primary)]"
                          >
                            <option value="">Desde año…</option>
                            {yearOptions.map((y) => (
                              <option key={y} value={y}>{y}</option>
                            ))}
                          </select>
                          <select
                            value={editingItem.yearTo || ''}
                            onChange={(e) => setEditingItem((prev) => ({ ...prev, yearTo: e.target.value }))}
                            className="h-10 rounded-xl border border-[var(--border-color)] bg-[var(--bg-card)] px-2.5 text-sm text-[var(--text-primary)]"
                          >
                            <option value="">Hasta año…</option>
                            {yearOptions.map((y) => (
                              <option key={y} value={y}>{y}</option>
                            ))}
                          </select>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              </div>

              {/* Sticky Footer: Guardar + Guardar y Etiqueta */}
              <div className="p-3.5 border-t border-[var(--border-subtle)] bg-[var(--bg-card)] pb-[calc(0.875rem+env(safe-area-inset-bottom))] grid grid-cols-2 gap-2.5 shrink-0">
                <button
                  type="submit"
                  disabled={isSaving}
                  className="h-12 rounded-2xl border border-[var(--border-color)] bg-[var(--bg-surface)] text-[var(--text-primary)] font-bold text-sm flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-50"
                >
                  <span aria-hidden="true" className="material-symbols-outlined text-[19px]">save</span>
                  <span>{isSaving ? 'Guardando…' : 'Guardar'}</span>
                </button>

                <button
                  type="button"
                  disabled={isSaving}
                  onClick={() => void savePart(true)}
                  className="h-12 rounded-2xl bg-[var(--brand-solid)] hover:bg-[var(--brand-hover)] !text-white font-bold text-sm flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-50"
                >
                  <span aria-hidden="true" className="material-symbols-outlined text-[19px]">print</span>
                  <span>Guardar y Etiqueta</span>
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* 7. Quick Status Confirm Dialog */}
      {statusConfirmItem && (
        <div
          className="horizon-modal fixed inset-0 z-[60] bg-black/75 backdrop-blur-xs flex items-end sm:items-center justify-center p-0 sm:p-4"
          onClick={(e) => { if (e.target === e.currentTarget && !isUpdatingStatus) setStatusConfirmItem(null); }}
        >
          <div className="w-full sm:max-w-sm rounded-t-3xl sm:rounded-3xl bg-[var(--bg-card)] border border-[var(--border-color)] p-5 pb-[calc(1.25rem+env(safe-area-inset-bottom))] space-y-4 shadow-2xl">
            <div className="space-y-1">
              <h3 className="text-base font-black text-[var(--text-heading)]">
                {statusConfirmItem.nextStatus === 'vendido' ? '¿Marcar pieza como vendida?' : '¿Volver pieza a disponible?'}
              </h3>
              <p className="text-xs text-[var(--text-secondary)]">
                {statusConfirmItem.item.year} {statusConfirmItem.item.brand} {statusConfirmItem.item.model || ''} · Paleta {statusConfirmItem.item.palletNumber || 'S/P'}
              </p>
            </div>
            <div className="grid grid-cols-2 gap-2.5">
              <button
                type="button"
                disabled={isUpdatingStatus}
                onClick={() => setStatusConfirmItem(null)}
                className="h-11 rounded-xl border border-[var(--border-color)] bg-[var(--bg-surface)] text-xs font-bold text-[var(--text-primary)] cursor-pointer"
              >
                Cancelar
              </button>
              <button
                type="button"
                disabled={isUpdatingStatus}
                onClick={() => void confirmStatusChange()}
                className="h-11 rounded-xl bg-[var(--brand-solid)] !text-white text-xs font-bold cursor-pointer disabled:opacity-50"
              >
                {isUpdatingStatus ? 'Actualizando…' : 'Confirmar'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 7b. Admin Delete Confirm Dialog */}
      {deleteConfirmItem && (
        <div
          className="horizon-modal fixed inset-0 z-[60] bg-black/75 backdrop-blur-xs flex items-end sm:items-center justify-center p-0 sm:p-4"
          onClick={(e) => { if (e.target === e.currentTarget && !isDeleting) setDeleteConfirmItem(null); }}
        >
          <div className="w-full sm:max-w-sm rounded-t-3xl sm:rounded-3xl bg-[var(--bg-card)] border border-[var(--border-color)] p-5 pb-[calc(1.25rem+env(safe-area-inset-bottom))] space-y-4 shadow-2xl">
            <div className="space-y-1">
              <h3 className="text-base font-black text-[var(--text-heading)]">¿Eliminar esta pieza?</h3>
              <p className="text-xs text-[var(--text-secondary)]">
                {deleteConfirmItem.year} {deleteConfirmItem.brand} {deleteConfirmItem.model || ''} · Paleta {deleteConfirmItem.palletNumber || 'S/P'}
              </p>
              <p className="text-[11px] text-[var(--text-muted)]">
                Úsalo solo para piezas agregadas por error o de prueba. Si la pieza está vinculada a una orden activa, el sistema no la dejará eliminar.
              </p>
            </div>
            <div className="grid grid-cols-2 gap-2.5">
              <button
                type="button"
                disabled={isDeleting}
                onClick={() => setDeleteConfirmItem(null)}
                className="h-11 rounded-xl border border-[var(--border-color)] bg-[var(--bg-surface)] text-xs font-bold text-[var(--text-primary)] cursor-pointer"
              >
                Cancelar
              </button>
              <button
                type="button"
                disabled={isDeleting}
                onClick={() => void confirmDeleteItem()}
                className="h-11 rounded-xl bg-rose-600 hover:bg-rose-700 !text-white text-xs font-bold cursor-pointer disabled:opacity-50"
              >
                {isDeleting ? 'Eliminando…' : 'Eliminar'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 8. Thermal Label Preview Modal (MUNBYN ST425 · 4×6 → MUNBYN Print) */}
      {labelPreviewItem && (
        <LabelPreviewModal
          open={Boolean(labelPreviewItem)}
          onClose={() => setLabelPreviewItem(null)}
          data={buildInventoryPrintPayload(labelPreviewItem)}
        />
      )}

      {/* 9. Print Queue Modal */}
      <PrintQueueModal
        open={isQueueOpen}
        onClose={() => setIsQueueOpen(false)}
      />

      {/* 10. Catalog Print Modal */}
      {isCatalogPrintOpen && (
        <InventoryPrintModal
          isOpen={isCatalogPrintOpen}
          onClose={() => setIsCatalogPrintOpen(false)}
          items={items}
        />
      )}
    </div>
  );
};
