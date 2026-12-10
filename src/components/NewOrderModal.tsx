import React, { Component, useState, useEffect, useMemo, useRef, useCallback, useDeferredValue, type ErrorInfo, type ReactNode } from 'react';
import { Order, OrderStatus, PrefillOrderData, Customer } from '../types';
import { MAKE_MODEL_MAP } from '../data/vehicleData';
import { apiFetch } from '../services/apiFetch';
import { useDialogAccessibility } from '../hooks/useDialogAccessibility';
import { useFeedback } from './FeedbackProvider';

interface NewOrderModalProps {
  isOpen: boolean;
  onClose: () => void;
  onCreateOrder: (newOrder: Order) => Promise<Order | void>;
  onUpdateOrder?: (order: Order) => Promise<Order | void>;
  editingOrder?: Order | null;
  initialPrefillData?: PrefillOrderData | null;
  existingCustomers?: Customer[];
  currentUser?: { id?: number; name?: string; email?: string; role?: string } | null;
  currentUserName?: string;
}

interface ModalErrorBoundaryProps {
  children: ReactNode;
}

interface ModalErrorBoundaryState {
  hasError: boolean;
  error?: Error;
}

export class ModalErrorBoundary extends (React.Component as any) {
  state: ModalErrorBoundaryState = { hasError: false };

  static getDerivedStateFromError(error: Error): ModalErrorBoundaryState {
    return { hasError: true, error };
  }

  componentDidCatch(error: Error, errorInfo: any) {
    console.error('[ModalErrorBoundary] Error capturado en NewOrderModal:', error, errorInfo);
  }

  handleRecovery = () => {
    (this as any).setState({ hasError: false, error: undefined });
  };

  render() {
    if ((this.state as ModalErrorBoundaryState).hasError) {
      return (
        <div className="horizon-modal fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/85 backdrop-blur-xl animate-fade-in">
          <div className="bg-[#070c18] border border-cyan-500/50 rounded-2xl p-6 max-w-md w-full shadow-2xl text-slate-100 flex flex-col gap-4">
            <div className="flex items-center gap-3 text-cyan-400">
              <span aria-hidden="true" className="material-symbols-outlined text-[28px]">shield</span>
              <h3 className="font-bold text-base">Sesión de Orden Protegida</h3>
            </div>
            <p className="text-xs text-slate-300 leading-relaxed">
              Ocurrió un error temporal al procesar la vista. Tus datos y el borrador de la orden han sido resguardados en memoria y almacenamiento local.
            </p>
            <div className="flex justify-end gap-2 mt-2">
              <button
                type="button"
                onClick={this.handleRecovery}
                className="px-4 py-2 bg-gradient-to-r from-cyan-500 to-blue-600 hover:from-cyan-400 hover:to-blue-500 text-slate-950 font-bold rounded-xl text-xs shadow-lg cursor-pointer"
              >
                Reanudar formulario
              </button>
            </div>
          </div>
        </div>
      );
    }
    return (this.props as any).children;
  }
}

const getClipboardText = (e: React.ClipboardEvent): string => {
  try {
    if (!e || !e.clipboardData) return '';
    return (
      e.clipboardData.getData('text/plain') ||
      e.clipboardData.getData('text') ||
      ''
    );
  } catch {
    return '';
  }
};

const insertAtSelection = (
  target: HTMLInputElement | HTMLTextAreaElement,
  currentValue: string,
  replacement: string
): string => {
  try {
    const start = target.selectionStart ?? currentValue.length;
    const end = target.selectionEnd ?? currentValue.length;
    return currentValue.slice(0, start) + replacement + currentValue.slice(end);
  } catch {
    return currentValue ? `${currentValue} ${replacement}` : replacement;
  }
};

let inMemoryOrderDraft: Record<string, any> | null = null;

const NewOrderModalContent: React.FC<NewOrderModalProps> = ({
  isOpen,
  onClose,
  onCreateOrder,
  onUpdateOrder,
  editingOrder,
  initialPrefillData,
  existingCustomers = [],
  currentUser,
  currentUserName,
}) => {
  const { confirm } = useFeedback();
  const defaultAdvisor = currentUserName || currentUser?.name || 'Operador';
  const isSuperAdmin = currentUser?.role?.toLowerCase() === 'admin';
  const [deliveredAtDate, setDeliveredAtDate] = useState<string | undefined>(editingOrder?.deliveredAt);
  // Stepper State (1: Vehículo & Pieza, 2: Datos del Cliente, 3: Finanzas & Envío)
  const [currentStep, setCurrentStep] = useState<number>(1);
  const [stepError, setStepError] = useState<string | null>(null);
  const [touchedFields, setTouchedFields] = useState<Record<string, boolean>>({});
  const [lastDraftSavedAt, setLastDraftSavedAt] = useState<number | null>(null);
  const [clockNow, setClockNow] = useState<number>(() => Date.now());
  const [isSaving, setIsSaving] = useState(false);
  const savingRef = useRef(false);
  const idempotencyKeyRef = useRef<string | null>(null);
  const inventoryPartIdRef = useRef<string | number | undefined>(initialPrefillData?.inventoryPartId);

  // 1. Customer Dimensions & CRM Selection State
  const [clientMode, setClientMode] = useState<'search' | 'manual'>('search');
  const [clientSearchQuery, setClientSearchQuery] = useState('');
  const [selectedCategoryFilter, setSelectedCategoryFilter] = useState<string>('all');
  const [selectedCustomerId, setSelectedCustomerId] = useState<string | null>(null);

  const [customerName, setCustomerName] = useState('');
  const [customerPhone, setCustomerPhone] = useState('');
  const [customerEmail, setCustomerEmail] = useState('');
  const [customerType, setCustomerType] = useState<'Particular' | 'Empresa' | 'Flota Mantenimiento' | 'VIP' | 'Taller Mecánico'>('Particular');
  const [shippingAddress, setShippingAddress] = useState('');
  const [zipCode, setZipCode] = useState('27520');
  const [customerLanguage, setCustomerLanguage] = useState<'es' | 'en'>('es');
  const [showAddressDetails, setShowAddressDetails] = useState(true);

  // 2. Vehicle Dimensions
  const [vehicleMake, setVehicleMake] = useState('');
  const [vehicleModel, setVehicleModel] = useState('');
  const [vehicleYear, setVehicleYear] = useState<number | ''>('');
  const [vehicleTransmission, setVehicleTransmission] = useState('');
  const [vehicleVIN, setVehicleVIN] = useState('');
  const [vinDecodeStatus, setVinDecodeStatus] = useState<'idle' | 'loading' | 'success' | 'error'>('idle');
  const [vinDecodeMessage, setVinDecodeMessage] = useState('');
  const [vehicleMileage, setVehicleMileage] = useState('');
  const [vehicleColor, setVehicleColor] = useState('Gris Grafito');

  // 3. Part & Yard Dimensions
  const [mainPart, setMainPart] = useState('');
  const [productSpecs, setProductSpecs] = useState('');
  const [stockNumber, setStockNumber] = useState('');
  const [notes, setNotes] = useState('');

  // 4. Financial Dimensions & Equations
  const [partPrice, setPartPrice] = useState('');
  const [downPayment, setDownPayment] = useState('');
  const [deliveryFee, setDeliveryFee] = useState('');
  const [coreFee, setCoreFee] = useState('');
  const [deliveryType, setDeliveryType] = useState<'retiro_tienda' | 'envio_domicilio'>('retiro_tienda');

  // 5. Warranty & Workflow
  const [warrantyDays, setWarrantyDays] = useState(30);
  const [status, setStatus] = useState<OrderStatus>('cotizacion');
  const [advisor, setAdvisor] = useState(defaultAdvisor);
  const [usersList, setUsersList] = useState<Array<{ id: number; name: string; role: string; active: number }>>([]);
  const [isYardSaleToggle, setIsYardSaleToggle] = useState<boolean>(Boolean(editingOrder?.isYardSale || editingOrder?.advisorRole === 'vendedor_yarda'));
  const [auctionActiveToggle, setAuctionActiveToggle] = useState<boolean>(
    Boolean(editingOrder?.auctionActive || (editingOrder?.auctionLinks && editingOrder.auctionLinks.length > 0))
  );
  const [assignedUserId, setAssignedUserId] = useState<number | undefined>(editingOrder?.userId ? Number(editingOrder.userId) : undefined);

  useEffect(() => {
    if (!isOpen) return;
    apiFetch('/users')
      .then((res) => (res.ok ? res.json() : []))
      .then((data) => {
        if (Array.isArray(data)) {
          setUsersList(data.filter((u: any) => Boolean(u.active)));
        }
      })
      .catch(() => {});
  }, [isOpen]);

  const yardSellers = useMemo(() => {
    return usersList.filter((u) => u.role === 'vendedor_yarda');
  }, [usersList]);

  const yearOptions = useMemo(
    () => Array.from({ length: 37 }, (_, index) => 2026 - index),
    []
  );
  const makeOptions = useMemo(() => Object.keys(MAKE_MODEL_MAP).sort(), []);
  const modelOptions = useMemo(
    () => (vehicleYear !== '' && vehicleMake ? MAKE_MODEL_MAP[vehicleMake] || [] : []),
    [vehicleYear, vehicleMake]
  );
  const resolveCatalogMake = (make: string) =>
    makeOptions.find((option) => option.toLowerCase() === make.toLowerCase()) || make;

  const normalizePartType = (value?: string): 'Engine' | 'Transmission' | 'Transfer Case' | 'Differential' => {
    const v = value || '';
    if (/transfer\s*case|caja de transferencia|transfer/i.test(v)) return 'Transfer Case';
    if (/diferencial|differential|diff\b/i.test(v)) return 'Differential';
    if (/transmi|transmission|gearbox|caja de cambios/i.test(v)) return 'Transmission';
    return 'Engine';
  };

  // Calculate Warranty Days automatically based on price
  const calculateAutoWarranty = (priceNum: number): number => {
    if (priceNum >= 1500) return 90;
    if (priceNum >= 1000) return 60;
    return 30;
  };

  // Filtered Customers for Step 2 CRM Selector (con deferral y límite de 50 para máxima fluidez)
  const deferredClientSearchQuery = useDeferredValue(clientSearchQuery);
  const filteredCustomers = useMemo(() => {
    const trimmed = deferredClientSearchQuery.trim().toLowerCase();
    const results: Customer[] = [];
    for (let i = 0; i < existingCustomers.length; i++) {
      const cust = existingCustomers[i];
      if (!cust) continue;
      // Category filter
      if (selectedCategoryFilter !== 'all' && cust.type !== selectedCategoryFilter) {
        continue;
      }
      // Query filter
      if (trimmed) {
        const name = String(cust.name || `${cust.first_name || ''} ${cust.last_name || ''}`.trim()).toLowerCase();
        const company = String(cust.company || '').toLowerCase();
        const allPhones = Array.from(new Set([cust.phone, cust.whatsapp, ...(cust.phones || [])].filter(Boolean))).join(' ').toLowerCase();
        const allEmails = Array.from(new Set([cust.email, ...(cust.emails || [])].filter(Boolean))).join(' ').toLowerCase();
        const loc = String(cust.shippingAddress || cust.address_shipping || cust.location || '').toLowerCase();
        const id = String(cust.id || '').toLowerCase();
        if (
          !name.includes(trimmed) &&
          !company.includes(trimmed) &&
          !allPhones.includes(trimmed) &&
          !allEmails.includes(trimmed) &&
          !loc.includes(trimmed) &&
          !id.includes(trimmed)
        ) {
          continue;
        }
      }
      results.push(cust);
      if (results.length >= 50) break;
    }
    return results;
  }, [existingCustomers, selectedCategoryFilter, deferredClientSearchQuery]);

  // Selected customer object
  const selectedCustomerObj = useMemo(() => {
    if (!selectedCustomerId) return null;
    return existingCustomers.find((c) => c.id === selectedCustomerId) || null;
  }, [existingCustomers, selectedCustomerId]);

  // Keep customer language synchronized whenever a customer is selected or resolves from existingCustomers
  const lastSyncedCustomerIdRef = useRef<string | null>(null);
  useEffect(() => {
    if (selectedCustomerObj && selectedCustomerObj.id !== lastSyncedCustomerIdRef.current) {
      lastSyncedCustomerIdRef.current = selectedCustomerObj.id;
      const lang = selectedCustomerObj.language || 'es';
      setCustomerLanguage(lang);
      activeFormRef.current.customerLanguage = lang;
      syncField('customerLanguage', lang);
    } else if (!selectedCustomerId) {
      lastSyncedCustomerIdRef.current = null;
    }
  }, [selectedCustomerObj, selectedCustomerId]);

  const handleSelectCustomer = (customer: Customer) => {
    setSelectedCustomerId(customer.id);
    syncField('selectedCustomerId', customer.id);
    const fullName = customer.name || `${customer.first_name || ''} ${customer.last_name || ''}`.trim();
    setCustomerName(fullName);
    syncField('customerName', fullName);
    const phone = customer.phone || customer.whatsapp || '';
    setCustomerPhone(phone);
    syncField('customerPhone', phone);
    const email = customer.email || '';
    setCustomerEmail(email);
    syncField('customerEmail', email);
    const type = customer.type || 'Particular';
    setCustomerType(type);
    syncField('customerType', type);
    const addr = customer.shippingAddress || customer.address_shipping || customer.location || '';
    setShippingAddress(addr);
    syncField('shippingAddress', addr);
    const zip = customer.zip_code || '27520';
    setZipCode(zip);
    syncField('zipCode', zip);
    const lang = customer.language || 'es';
    setCustomerLanguage(lang);
    syncField('customerLanguage', lang);
    setStepError(null);
  };

  const handleClearCustomerSelection = () => {
    setSelectedCustomerId(null);
    syncField('selectedCustomerId', null);
    setCustomerName('');
    syncField('customerName', '');
    setCustomerPhone('');
    syncField('customerPhone', '');
    setCustomerEmail('');
    syncField('customerEmail', '');
    setCustomerType('Particular');
    syncField('customerType', 'Particular');
    setShippingAddress('');
    syncField('shippingAddress', '');
    setZipCode('27520');
    syncField('zipCode', '27520');
    setCustomerLanguage('es');
    syncField('customerLanguage', 'es');
  };

  const DRAFT_STORAGE_KEY = 'radar_new_order_draft';

  // Immediate synchronous in-memory ref tracking live values to prevent React batching / closure staleness
  const activeFormRef = useRef<Record<string, any>>({
    vehicleYear: '',
    vehicleMake: '',
    vehicleModel: '',
    vehicleVIN: '',
    vehicleMileage: '',
    vehicleTransmission: '',
    vehicleColor: 'Gris Grafito',
    mainPart: '',
    productSpecs: '',
    stockNumber: '',
    notes: '',
    customerName: '',
    customerPhone: '',
    customerEmail: '',
    customerType: 'Particular',
    shippingAddress: '',
    zipCode: '27520',
    partPrice: '',
    downPayment: '',
    deliveryFee: '',
    coreFee: '',
    deliveryType: 'retiro_tienda',
    warrantyDays: 30,
    status: 'cotizacion',
    currentStep: 1,
  });

  const saveOrderDraft = useCallback((draft: Record<string, unknown>) => {
    draft = { ...draft, idempotencyKey: (idempotencyKeyRef.current ??= crypto.randomUUID()),
      inventoryPartId: draft.inventoryPartId ?? inventoryPartIdRef.current,
      selectedCustomerId: draft.selectedCustomerId ?? initialPrefillData?.customerId };
    try {
      inMemoryOrderDraft = { ...draft };
      const serialized = JSON.stringify(draft);
      if (typeof sessionStorage !== 'undefined') sessionStorage.setItem(DRAFT_STORAGE_KEY, serialized);
      if (typeof localStorage !== 'undefined') localStorage.setItem(DRAFT_STORAGE_KEY, serialized);
      setLastDraftSavedAt(Date.now());
    } catch {
      // ignore quota errors
    }
  }, [initialPrefillData?.customerId]);

  const loadOrderDraft = useCallback((): Record<string, any> | null => {
    try {
      let draftSession: Record<string, any> | null = null;
      let draftLocal: Record<string, any> | null = null;
      try {
        const sessionRaw = typeof sessionStorage !== 'undefined' ? sessionStorage.getItem(DRAFT_STORAGE_KEY) : null;
        if (sessionRaw) {
          const parsed = JSON.parse(sessionRaw);
          if (parsed && typeof parsed === 'object') draftSession = parsed;
        }
      } catch {}
      try {
        const localRaw = typeof localStorage !== 'undefined' ? localStorage.getItem(DRAFT_STORAGE_KEY) : null;
        if (localRaw) {
          const parsed = JSON.parse(localRaw);
          if (parsed && typeof parsed === 'object') draftLocal = parsed;
        }
      } catch {}

      let storageDraft: Record<string, any> | null = null;
      if (draftSession && draftLocal) {
        const timeSession = Number(draftSession.savedAt) || 0;
        const timeLocal = Number(draftLocal.savedAt) || 0;
        storageDraft = timeLocal > timeSession ? { ...draftSession, ...draftLocal } : { ...draftLocal, ...draftSession };
      } else {
        storageDraft = draftSession || draftLocal;
      }

      let restored = inMemoryOrderDraft || storageDraft || null;
      if (inMemoryOrderDraft && storageDraft) {
        const timeMem = Number(inMemoryOrderDraft.savedAt) || 0;
        const timeStore = Number(storageDraft.savedAt) || 0;
        restored = timeMem >= timeStore
          ? { ...storageDraft, ...inMemoryOrderDraft }
          : { ...inMemoryOrderDraft, ...storageDraft };
      }

      if (restored?.idempotencyKey) idempotencyKeyRef.current = restored.idempotencyKey;
      if (restored?.inventoryPartId) inventoryPartIdRef.current = restored.inventoryPartId;
      return restored;
    } catch {
      return null;
    }
  }, []);

  const clearOrderDraft = useCallback(() => {
    idempotencyKeyRef.current = null;
    inMemoryOrderDraft = null;
    try {
      if (typeof sessionStorage !== 'undefined') sessionStorage.removeItem(DRAFT_STORAGE_KEY);
    } catch {}
    try {
      if (typeof localStorage !== 'undefined') localStorage.removeItem(DRAFT_STORAGE_KEY);
    } catch {}
  }, []);

  const syncField = useCallback((field: string, value: any) => {
    activeFormRef.current[field] = value;
    if (inMemoryOrderDraft) inMemoryOrderDraft[field] = value;
    if (isOpen && !editingOrder) {
      saveOrderDraft({ ...activeFormRef.current, savedAt: Date.now() });
    }
  }, [isOpen, editingOrder, saveOrderDraft]);

  const handleManualYearChange = (value: string) => {
    const y = value ? Number(value) : '';
    setVehicleYear(y);
    syncField('vehicleYear', y);
    setVehicleMake('');
    syncField('vehicleMake', '');
    setVehicleModel('');
    syncField('vehicleModel', '');
    if (stepError) setStepError(null);
  };

  const handleManualMakeChange = (value: string) => {
    setVehicleMake(value);
    syncField('vehicleMake', value);
    setVehicleModel('');
    syncField('vehicleModel', '');
    if (stepError) setStepError(null);
  };

  const decodeVin = async (vin: string) => {
    const normalizedVin = vin.trim().toUpperCase();
    if (normalizedVin.length !== 17) {
      setVinDecodeStatus('idle');
      setVinDecodeMessage('');
      return;
    }

    setVinDecodeStatus('loading');
    setVinDecodeMessage('Consultando NHTSA...');
    try {
      const response = await fetch(
        `https://vpic.nhtsa.dot.gov/api/vehicles/DecodeVinValuesExtended/${encodeURIComponent(normalizedVin)}?format=json`
      );
      if (!response.ok) throw new Error('NHTSA no respondió');
      const payload = await response.json();
      const result = payload.Results?.[0];
      // Note: ErrorCode '1' is only a check-digit warning in VPIC; do not reject if Make or Model exists
      if (!result || (!result.Make && !result.Model)) {
        throw new Error('VIN no encontrado');
      }

      if (result.Make) {
        const resolved = resolveCatalogMake(result.Make);
        setVehicleMake(resolved);
        syncField('vehicleMake', resolved);
      }
      if (result.Model) {
        setVehicleModel(result.Model);
        syncField('vehicleModel', result.Model);
      }
      if (result.ModelYear && /^\d{4}$/.test(result.ModelYear)) {
        const yr = Number(result.ModelYear);
        setVehicleYear(yr);
        syncField('vehicleYear', yr);
      }
      if (result.TransmissionStyle) {
        setVehicleTransmission(result.TransmissionStyle);
        syncField('vehicleTransmission', result.TransmissionStyle);
      }
      setVinDecodeStatus('success');
      setVinDecodeMessage('Datos del vehículo actualizados desde NHTSA');
    } catch {
      setVinDecodeStatus('error');
      setVinDecodeMessage('No se pudo decodificar este VIN');
    }
  };

  // Refs to track modal lifecycle and avoid resetting input values when switching tabs
  const wasOpenRef = useRef(false);
  const lastEditingOrderIdRef = useRef<string | null>(null);
  const lastPrefillKeyRef = useRef<string | null>(null);
  const [hasRestoredDraft, setHasRestoredDraft] = useState(false);

  const resetFormToEmpty = useCallback(() => {
    setCurrentStep(1);
    setStepError(null);
    setSelectedCustomerId(null);
    setCustomerName('');
    setCustomerPhone('');
    setCustomerEmail('');
    setCustomerType('Particular');
    setShippingAddress('');
    setZipCode('27520');
    setCustomerLanguage('es');
    setVehicleMake('');
    setVehicleModel('');
    setVehicleYear('');
    setVehicleTransmission('');
    setVehicleVIN('');
    setVinDecodeStatus('idle');
    setVinDecodeMessage('');
    setVehicleMileage('');
    setVehicleColor('Gris Grafito');
    setMainPart('');
    setProductSpecs('');
    setStockNumber('');
    setNotes('');
    setPartPrice('');
    setDownPayment('');
    setDeliveryFee('');
    setCoreFee('');
    setDeliveryType('retiro_tienda');
    setWarrantyDays(30);
    setStatus('cotizacion');
    setAdvisor(defaultAdvisor);
    setDeliveredAtDate(undefined);
  }, [defaultAdvisor]);

  const handleDiscardDraft = () => {
    clearOrderDraft();
    activeFormRef.current = {};
    setHasRestoredDraft(false);
    resetFormToEmpty();
  };

  // Handle Prefill from Car-Part Scraper, Call Center or CRM & Draft recovery
  useEffect(() => {
    if (!isOpen) {
      wasOpenRef.current = false;
      return;
    }

    const currentEditingId = editingOrder?.id || null;
    const currentPrefillKey = initialPrefillData
      ? `${initialPrefillData.vin || ''}-${initialPrefillData.make || ''}-${initialPrefillData.model || ''}-${initialPrefillData.partPrice || ''}`
      : null;

    const justOpened = !wasOpenRef.current && isOpen;
    const editingTargetChanged = currentEditingId !== lastEditingOrderIdRef.current;
    const prefillTargetChanged = currentPrefillKey !== lastPrefillKeyRef.current;

    wasOpenRef.current = true;
    lastEditingOrderIdRef.current = currentEditingId;
    lastPrefillKeyRef.current = currentPrefillKey;

    // CRITICAL: If modal was already open and neither editing target nor prefill target changed,
    // DO NOT TOUCH OR RESET ANY FIELD. This preserves all user-entered data when switching tabs,
    // window blur/focus events, or background customer re-fetches!
    if (!justOpened && !editingTargetChanged && !prefillTargetChanged) {
      return;
    }

    if (editingOrder) {
      setHasRestoredDraft(false);
      setCurrentStep(1);
      setSelectedCustomerId(editingOrder.customer.id || null);
      setCustomerName(editingOrder.customer.name);
      setCustomerPhone(editingOrder.customer.phone || '');
      setCustomerEmail(editingOrder.customer.email || '');
      setCustomerType(editingOrder.customer.type || 'Particular');
      setShippingAddress(editingOrder.customer.shippingAddress || editingOrder.customer.address_shipping || '');
      setZipCode(editingOrder.customer.zip_code || '27520');
      const lang = (editingOrder as any).customerLanguage || editingOrder.customer.language || 'es';
      setCustomerLanguage(lang);
      setVehicleMake(editingOrder.vehicle.make || 'Ford');
      setVehicleModel(editingOrder.vehicle.model || 'F-150');
      setVehicleYear(editingOrder.vehicle.year || 2023);
      setVehicleTransmission(editingOrder.vehicle.transmission || '');
      setVehicleVIN(editingOrder.vehicle.vin || '');
      const reportedMileage = editingOrder.vehicle?.mileage !== undefined && editingOrder.vehicle?.mileage !== null
        ? String(editingOrder.vehicle.mileage)
        : '';
      setVehicleMileage(reportedMileage);
      setVehicleColor(editingOrder.vehicle.color || '');
      setMainPart(normalizePartType(editingOrder.mainPart));
      setProductSpecs(editingOrder.productSpecs || '');
      setStockNumber(editingOrder.stockNumber || '');
      setNotes(editingOrder.notes || '');
      setPartPrice(String(editingOrder.financials.partPrice ?? editingOrder.financials.baseMSRP ?? 0));
      setDownPayment(String(editingOrder.financials.downPayment ?? editingOrder.financials.advancePayment ?? 0));
      setDeliveryFee(String(editingOrder.financials.deliveryFee ?? 0));
      setCoreFee(String(editingOrder.financials.coreFee ?? 0));
      setDeliveryType(editingOrder.deliveryType || 'retiro_tienda');
      setWarrantyDays(editingOrder.warrantyDays ?? 60);
      setStatus(editingOrder.status);
      setDeliveredAtDate(editingOrder.deliveredAt);
      setAdvisor(editingOrder.advisor || defaultAdvisor);
      setIsYardSaleToggle(Boolean(editingOrder.isYardSale || editingOrder.advisorRole === 'vendedor_yarda'));
      setAuctionActiveToggle(Boolean(editingOrder.auctionActive || (editingOrder.auctionLinks && editingOrder.auctionLinks.length > 0)));
      setAssignedUserId(editingOrder.userId ? Number(editingOrder.userId) : undefined);
      setStepError(null);
    } else if (initialPrefillData) {
      // First check if there is an in-progress draft so we never wipe user-typed modifications
      const draft = loadOrderDraft();
      inventoryPartIdRef.current = initialPrefillData.inventoryPartId ?? draft?.inventoryPartId;
      const prefilledCustomerId = draft?.selectedCustomerId ?? initialPrefillData.customerId;
      if (prefilledCustomerId) {
        setSelectedCustomerId(String(prefilledCustomerId));
        activeFormRef.current.selectedCustomerId = String(prefilledCustomerId);
      }
      if (draft && typeof draft === 'object') {
        setHasRestoredDraft(true);
      }
      
      const resolvedMake = draft?.vehicleMake || initialPrefillData.make;
      if (resolvedMake) { setVehicleMake(resolvedMake); activeFormRef.current.vehicleMake = resolvedMake; }
      
      const resolvedModel = draft?.vehicleModel || initialPrefillData.model;
      if (resolvedModel) { setVehicleModel(resolvedModel); activeFormRef.current.vehicleModel = resolvedModel; }
      
      const resolvedYear = draft?.vehicleYear || initialPrefillData.year;
      if (resolvedYear) { setVehicleYear(resolvedYear); activeFormRef.current.vehicleYear = resolvedYear; }
      
      const resolvedVin = draft?.vehicleVIN || initialPrefillData.vin;
      if (resolvedVin) { setVehicleVIN(resolvedVin); activeFormRef.current.vehicleVIN = resolvedVin; }
      
      const resolvedPart = draft?.mainPart || (initialPrefillData.mainPart ? normalizePartType(initialPrefillData.mainPart) : '');
      if (resolvedPart) { setMainPart(resolvedPart); activeFormRef.current.mainPart = resolvedPart; }
      
      const resolvedSpecs = draft?.productSpecs || initialPrefillData.productSpecs;
      if (resolvedSpecs) { setProductSpecs(resolvedSpecs); activeFormRef.current.productSpecs = resolvedSpecs; }
      
      const resolvedStock = draft?.stockNumber || initialPrefillData.stockNumber;
      if (resolvedStock) { setStockNumber(resolvedStock); activeFormRef.current.stockNumber = resolvedStock; }
      
      const resolvedMileage = draft?.vehicleMileage || '';
      if (resolvedMileage) { setVehicleMileage(resolvedMileage); activeFormRef.current.vehicleMileage = resolvedMileage; }

      const supplierNotes = initialPrefillData.dealerName 
        ? `Cotizado vía Car-Part: ${initialPrefillData.dealerName} (${initialPrefillData.dealerLocation || ''}) Tel: ${initialPrefillData.dealerPhone || ''}. ${initialPrefillData.notes || ''}`
        : initialPrefillData.notes || '';
      const resolvedNotes = draft?.notes || supplierNotes;
      if (resolvedNotes) { setNotes(resolvedNotes); activeFormRef.current.notes = resolvedNotes; }

      const resolvedPrice = draft?.partPrice !== undefined ? draft.partPrice : (initialPrefillData.partPrice !== undefined ? initialPrefillData.partPrice.toString() : '');
      if (resolvedPrice) {
        setPartPrice(resolvedPrice);
        activeFormRef.current.partPrice = resolvedPrice;
        const autoDays = calculateAutoWarranty(parseFloat(resolvedPrice) || 0);
        const resolvedWarranty = draft?.warrantyDays ?? initialPrefillData.warrantyDays ?? autoDays;
        setWarrantyDays(resolvedWarranty);
        activeFormRef.current.warrantyDays = resolvedWarranty;
      }

      if (draft?.customerName || initialPrefillData.customerName) {
        const cName = draft?.customerName || initialPrefillData.customerName!;
        setCustomerName(cName);
        activeFormRef.current.customerName = cName;
        const match = existingCustomers.find((c) =>
          String(c?.name || `${c?.first_name || ''} ${c?.last_name || ''}`.trim()).toLowerCase() === String(cName || '').toLowerCase()
        );
        if (match && !prefilledCustomerId) {
          setSelectedCustomerId(match.id);
          const lang = match.language || 'es';
          setCustomerLanguage(lang);
          activeFormRef.current.customerLanguage = lang;
          syncField('customerLanguage', lang);
        }
      }
      if (draft?.customerPhone || initialPrefillData.customerPhone) {
        const cPhone = draft?.customerPhone || initialPrefillData.customerPhone!;
        setCustomerPhone(cPhone);
        activeFormRef.current.customerPhone = cPhone;
      }
      if (draft?.customerEmail || initialPrefillData.customerEmail) {
        const cEmail = draft?.customerEmail || initialPrefillData.customerEmail!;
        setCustomerEmail(cEmail);
        activeFormRef.current.customerEmail = cEmail;
      }
      if (draft?.customerType || initialPrefillData.customerType) {
        const cType = draft?.customerType || initialPrefillData.customerType!;
        setCustomerType(cType);
        activeFormRef.current.customerType = cType;
      }
      if (draft?.shippingAddress || initialPrefillData.customerAddress) {
        const cAddress = draft?.shippingAddress || initialPrefillData.customerAddress!;
        setShippingAddress(cAddress);
        activeFormRef.current.shippingAddress = cAddress;
      }
      if (draft?.zipCode || initialPrefillData.customerZipCode) {
        const cZip = draft?.zipCode || initialPrefillData.customerZipCode!;
        setZipCode(cZip);
        activeFormRef.current.zipCode = cZip;
      }
      if (draft?.customerLanguage || initialPrefillData.customerLanguage) {
        const cLang = draft?.customerLanguage || initialPrefillData.customerLanguage!;
        setCustomerLanguage(cLang);
        activeFormRef.current.customerLanguage = cLang;
      }

      setCurrentStep(draft?.currentStep || 1);
      saveOrderDraft({ ...activeFormRef.current, savedAt: Date.now() });
    } else {
      // Check for saved in-progress draft in storage
      let loadedFromDraft = false;
      try {
        const draft = loadOrderDraft();
        if (draft && typeof draft === 'object') {
          if (draft.currentStep) setCurrentStep(draft.currentStep);
          if (draft.clientMode) setClientMode(draft.clientMode);
          if (draft.clientSearchQuery !== undefined) setClientSearchQuery(draft.clientSearchQuery);
          if (draft.selectedCategoryFilter) setSelectedCategoryFilter(draft.selectedCategoryFilter);
          if (draft.selectedCustomerId !== undefined) setSelectedCustomerId(draft.selectedCustomerId);
          if (draft.customerName !== undefined) setCustomerName(draft.customerName);
          if (draft.customerPhone !== undefined) setCustomerPhone(draft.customerPhone);
          if (draft.customerEmail !== undefined) setCustomerEmail(draft.customerEmail);
          if (draft.customerType) setCustomerType(draft.customerType);
          if (draft.shippingAddress !== undefined) setShippingAddress(draft.shippingAddress);
          if (draft.zipCode !== undefined) setZipCode(draft.zipCode);
          if (draft.customerLanguage) setCustomerLanguage(draft.customerLanguage);
          if (draft.showAddressDetails !== undefined) setShowAddressDetails(draft.showAddressDetails);
          if (draft.vehicleMake !== undefined) setVehicleMake(draft.vehicleMake);
          if (draft.vehicleModel !== undefined) setVehicleModel(draft.vehicleModel);
          if (draft.vehicleYear !== undefined) setVehicleYear(draft.vehicleYear);
          if (draft.vehicleTransmission !== undefined) setVehicleTransmission(draft.vehicleTransmission);
          if (draft.vehicleVIN !== undefined) setVehicleVIN(draft.vehicleVIN);
          if (draft.vehicleMileage !== undefined) setVehicleMileage(draft.vehicleMileage);
          if (draft.vehicleColor !== undefined) setVehicleColor(draft.vehicleColor);
          if (draft.mainPart !== undefined) setMainPart(draft.mainPart);
          if (draft.productSpecs !== undefined) setProductSpecs(draft.productSpecs);
          if (draft.stockNumber !== undefined) setStockNumber(draft.stockNumber);
          if (draft.notes !== undefined) setNotes(draft.notes);
          if (draft.partPrice !== undefined) setPartPrice(draft.partPrice);
          if (draft.downPayment !== undefined) setDownPayment(draft.downPayment);
          if (draft.deliveryFee !== undefined) setDeliveryFee(draft.deliveryFee);
          if (draft.coreFee !== undefined) setCoreFee(draft.coreFee);
          if (draft.deliveryType !== undefined) setDeliveryType(draft.deliveryType);
          if (draft.warrantyDays !== undefined) setWarrantyDays(draft.warrantyDays);
          if (draft.status !== undefined) setStatus(draft.status);
          if (draft.advisor !== undefined) setAdvisor(draft.advisor);
          setStepError(null);
          setHasRestoredDraft(true);
          loadedFromDraft = true;
          activeFormRef.current = { ...activeFormRef.current, ...draft };
        }
      } catch {
        loadedFromDraft = false;
      }

      // DO NOT call resetFormToEmpty here! Initial state already starts empty.
      // Calling resetFormToEmpty here caused accidental data wipes.
      if (loadedFromDraft) {
        setHasRestoredDraft(true);
      }
    }
  }, [editingOrder, initialPrefillData, isOpen, loadOrderDraft, saveOrderDraft, existingCustomers, defaultAdvisor]);

  // Real-time draft auto-save to storage so typed data is NEVER lost across tab changes
  useEffect(() => {
    if (!isOpen || editingOrder) return;

    const hasData = Boolean(
      vehicleMake ||
      vehicleModel ||
      vehicleYear ||
      vehicleVIN ||
      vehicleMileage ||
      mainPart ||
      productSpecs ||
      stockNumber ||
      notes ||
      partPrice ||
      downPayment ||
      customerName ||
      customerPhone ||
      customerEmail ||
      shippingAddress
    );

    if (!hasData) return;

    const mem = activeFormRef.current || {};
    const draft = {
      currentStep,
      clientMode,
      clientSearchQuery,
      selectedCategoryFilter,
      selectedCustomerId,
      customerName: mem.customerName !== undefined && mem.customerName !== '' ? mem.customerName : customerName,
      customerPhone: mem.customerPhone !== undefined && mem.customerPhone !== '' ? mem.customerPhone : customerPhone,
      customerEmail: mem.customerEmail !== undefined && mem.customerEmail !== '' ? mem.customerEmail : customerEmail,
      customerType: mem.customerType || customerType,
      shippingAddress: mem.shippingAddress !== undefined && mem.shippingAddress !== '' ? mem.shippingAddress : shippingAddress,
      zipCode: mem.zipCode || zipCode,
      customerLanguage: mem.customerLanguage || customerLanguage,
      showAddressDetails,
      vehicleMake: mem.vehicleMake !== undefined && mem.vehicleMake !== '' ? mem.vehicleMake : vehicleMake,
      vehicleModel: mem.vehicleModel !== undefined && mem.vehicleModel !== '' ? mem.vehicleModel : vehicleModel,
      vehicleYear: mem.vehicleYear !== undefined && mem.vehicleYear !== '' ? mem.vehicleYear : vehicleYear,
      vehicleTransmission: mem.vehicleTransmission || vehicleTransmission,
      vehicleVIN: mem.vehicleVIN !== undefined && mem.vehicleVIN !== '' ? mem.vehicleVIN : vehicleVIN,
      vehicleMileage: mem.vehicleMileage !== undefined && mem.vehicleMileage !== '' ? mem.vehicleMileage : vehicleMileage,
      vehicleColor: mem.vehicleColor || vehicleColor,
      mainPart: mem.mainPart !== undefined && mem.mainPart !== '' ? mem.mainPart : mainPart,
      productSpecs: mem.productSpecs !== undefined && mem.productSpecs !== '' ? mem.productSpecs : productSpecs,
      stockNumber: mem.stockNumber !== undefined && mem.stockNumber !== '' ? mem.stockNumber : stockNumber,
      notes: mem.notes !== undefined && mem.notes !== '' ? mem.notes : notes,
      partPrice: mem.partPrice !== undefined && mem.partPrice !== '' ? mem.partPrice : partPrice,
      downPayment: mem.downPayment !== undefined && mem.downPayment !== '' ? mem.downPayment : downPayment,
      deliveryFee: mem.deliveryFee !== undefined && mem.deliveryFee !== '' ? mem.deliveryFee : deliveryFee,
      coreFee: mem.coreFee !== undefined && mem.coreFee !== '' ? mem.coreFee : coreFee,
      deliveryType: mem.deliveryType || deliveryType,
      warrantyDays: mem.warrantyDays !== undefined ? mem.warrantyDays : warrantyDays,
      status: mem.status || status,
      advisor: mem.advisor || advisor,
      ...mem,
      savedAt: Date.now(),
    };

    activeFormRef.current = draft;
    saveOrderDraft(draft);
  }, [
    isOpen,
    editingOrder,
    currentStep,
    clientMode,
    clientSearchQuery,
    selectedCategoryFilter,
    selectedCustomerId,
    customerName,
    customerPhone,
    customerEmail,
    customerType,
    shippingAddress,
    zipCode,
    showAddressDetails,
    vehicleMake,
    vehicleModel,
    vehicleYear,
    vehicleTransmission,
    vehicleVIN,
    vehicleMileage,
    vehicleColor,
    mainPart,
    productSpecs,
    stockNumber,
    notes,
    partPrice,
    downPayment,
    deliveryFee,
    coreFee,
    deliveryType,
    warrantyDays,
    status,
    advisor,
    saveOrderDraft,
  ]);

  // Bidirectional Tab Sync & Protection on tab switch / window blur / return
  useEffect(() => {
    if (!isOpen || editingOrder) return;

    const flushDraft = () => {
      const mem = activeFormRef.current || {};
      const draft = {
        currentStep,
        clientMode,
        clientSearchQuery,
        selectedCategoryFilter,
        selectedCustomerId,
        customerName: mem.customerName !== undefined && mem.customerName !== '' ? mem.customerName : customerName,
        customerPhone: mem.customerPhone !== undefined && mem.customerPhone !== '' ? mem.customerPhone : customerPhone,
        customerEmail: mem.customerEmail !== undefined && mem.customerEmail !== '' ? mem.customerEmail : customerEmail,
        customerType: mem.customerType || customerType,
        shippingAddress: mem.shippingAddress !== undefined && mem.shippingAddress !== '' ? mem.shippingAddress : shippingAddress,
        zipCode: mem.zipCode || zipCode,
        showAddressDetails,
        vehicleMake: mem.vehicleMake !== undefined && mem.vehicleMake !== '' ? mem.vehicleMake : vehicleMake,
        vehicleModel: mem.vehicleModel !== undefined && mem.vehicleModel !== '' ? mem.vehicleModel : vehicleModel,
        vehicleYear: mem.vehicleYear !== undefined && mem.vehicleYear !== '' ? mem.vehicleYear : vehicleYear,
        vehicleTransmission: mem.vehicleTransmission || vehicleTransmission,
        vehicleVIN: mem.vehicleVIN !== undefined && mem.vehicleVIN !== '' ? mem.vehicleVIN : vehicleVIN,
        vehicleMileage: mem.vehicleMileage !== undefined && mem.vehicleMileage !== '' ? mem.vehicleMileage : vehicleMileage,
        vehicleColor: mem.vehicleColor || vehicleColor,
        mainPart: mem.mainPart !== undefined && mem.mainPart !== '' ? mem.mainPart : mainPart,
        productSpecs: mem.productSpecs !== undefined && mem.productSpecs !== '' ? mem.productSpecs : productSpecs,
        stockNumber: mem.stockNumber !== undefined && mem.stockNumber !== '' ? mem.stockNumber : stockNumber,
        notes: mem.notes !== undefined && mem.notes !== '' ? mem.notes : notes,
        partPrice: mem.partPrice !== undefined && mem.partPrice !== '' ? mem.partPrice : partPrice,
        downPayment: mem.downPayment !== undefined && mem.downPayment !== '' ? mem.downPayment : downPayment,
        deliveryFee: mem.deliveryFee !== undefined && mem.deliveryFee !== '' ? mem.deliveryFee : deliveryFee,
        coreFee: mem.coreFee !== undefined && mem.coreFee !== '' ? mem.coreFee : coreFee,
        deliveryType: mem.deliveryType || deliveryType,
        warrantyDays: mem.warrantyDays !== undefined ? mem.warrantyDays : warrantyDays,
        status: mem.status || status,
        advisor: mem.advisor || advisor,
        ...mem,
        savedAt: Date.now(),
      };
      activeFormRef.current = draft;
      saveOrderDraft(draft);
    };

    const restoreFromMemoryOrStorage = () => {
      const draft = loadOrderDraft();
      const mem = activeFormRef.current || {};
      const source = { ...draft, ...mem };

      if (!source) return;

      // Re-populate if state was blanked
      if (source.stockNumber !== undefined && source.stockNumber !== '' && !stockNumber) setStockNumber(source.stockNumber);
      if (source.productSpecs !== undefined && source.productSpecs !== '' && !productSpecs) setProductSpecs(source.productSpecs);
      if (source.notes !== undefined && source.notes !== '' && !notes) setNotes(source.notes);
      if (source.vehicleVIN !== undefined && source.vehicleVIN !== '' && !vehicleVIN) setVehicleVIN(source.vehicleVIN);
      if (source.vehicleMileage !== undefined && source.vehicleMileage !== '' && !vehicleMileage) setVehicleMileage(source.vehicleMileage);
      if (source.mainPart !== undefined && source.mainPart !== '' && !mainPart) setMainPart(source.mainPart);
      if (source.vehicleMake !== undefined && source.vehicleMake !== '' && !vehicleMake) setVehicleMake(source.vehicleMake);
      if (source.vehicleModel !== undefined && source.vehicleModel !== '' && !vehicleModel) setVehicleModel(source.vehicleModel);
      if (source.vehicleYear !== undefined && source.vehicleYear !== '' && !vehicleYear) setVehicleYear(source.vehicleYear);
      if (source.customerName !== undefined && source.customerName !== '' && !customerName) setCustomerName(source.customerName);
      if (source.customerPhone !== undefined && source.customerPhone !== '' && !customerPhone) setCustomerPhone(source.customerPhone);
      if (source.shippingAddress !== undefined && source.shippingAddress !== '' && !shippingAddress) setShippingAddress(source.shippingAddress);
      if (source.partPrice !== undefined && source.partPrice !== '' && !partPrice) setPartPrice(source.partPrice);
      if (source.downPayment !== undefined && source.downPayment !== '' && !downPayment) setDownPayment(source.downPayment);

      activeFormRef.current = { ...source, ...activeFormRef.current };
    };

    const handleVisibility = () => {
      if (document.visibilityState === 'hidden') {
        flushDraft();
      } else if (document.visibilityState === 'visible') {
        restoreFromMemoryOrStorage();
      }
    };

    const handleWindowBlur = () => {
      flushDraft();
    };

    const handleWindowFocus = () => {
      restoreFromMemoryOrStorage();
    };

    window.addEventListener('beforeunload', flushDraft);
    window.addEventListener('blur', handleWindowBlur);
    window.addEventListener('focus', handleWindowFocus);
    document.addEventListener('visibilitychange', handleVisibility);

    return () => {
      window.removeEventListener('beforeunload', flushDraft);
      window.removeEventListener('blur', handleWindowBlur);
      window.removeEventListener('focus', handleWindowFocus);
      document.removeEventListener('visibilitychange', handleVisibility);
    };
  }, [
    isOpen,
    editingOrder,
    currentStep,
    clientMode,
    clientSearchQuery,
    selectedCategoryFilter,
    selectedCustomerId,
    customerName,
    customerPhone,
    customerEmail,
    customerType,
    shippingAddress,
    zipCode,
    showAddressDetails,
    vehicleMake,
    vehicleModel,
    vehicleYear,
    vehicleTransmission,
    vehicleVIN,
    vehicleMileage,
    vehicleColor,
    mainPart,
    productSpecs,
    stockNumber,
    notes,
    partPrice,
    downPayment,
    deliveryFee,
    coreFee,
    deliveryType,
    warrantyDays,
    status,
    advisor,
    saveOrderDraft,
    loadOrderDraft,
    stockNumber,
    productSpecs,
    notes,
    vehicleVIN,
    vehicleMileage,
    mainPart,
    vehicleMake,
    vehicleModel,
    vehicleYear,
    customerName,
    customerPhone,
    shippingAddress,
  ]);

  // Real-time financial calculations
  const numPart = Math.max(0, parseFloat(partPrice) || 0);
  const numDown = Math.max(0, parseFloat(downPayment) || 0);
  const numDelivery = deliveryType === 'retiro_tienda' ? 0 : Math.max(0, parseFloat(deliveryFee) || 0);
  const numCore = Math.max(0, parseFloat(coreFee) || 0);
  
  // Total Bruto = Monto Parte + Monto Delivery + Monto Core
  const grossSubtotal = numPart + numDelivery + numCore;
  // Saldo Pendiente a Cobrar = Subtotal - Abono / Anticipo
  const balanceDue = Math.max(0, grossSubtotal - numDown);

  const handlePriceChange = (val: string) => {
    setPartPrice(val);
    syncField('partPrice', val);
    const parsed = parseFloat(val) || 0;
    const w = calculateAutoWarranty(parsed);
    setWarrantyDays(w);
    syncField('warrantyDays', w);
    if (stepError) setStepError(null);
  };

  const hasEnteredData = Boolean(
    customerName.trim() || customerPhone.trim() || customerEmail.trim() || shippingAddress.trim() ||
    vehicleVIN.trim() || vehicleMileage.trim() || vehicleColor.trim() || stockNumber.trim() ||
    productSpecs.trim() || notes.trim() || partPrice.trim() || downPayment.trim() ||
    deliveryFee.trim() || coreFee.trim() || vehicleYear || vehicleMake || vehicleModel || mainPart,
  );
  useEffect(() => {
    if (!isOpen) return;
    const timer = window.setInterval(() => setClockNow(Date.now()), 15000);
    return () => window.clearInterval(timer);
  }, [isOpen]);

  if (!isOpen) return null;

  const fieldErrors: Record<string, string> = {};
  if (!vehicleYear) fieldErrors.vehicleYear = 'Selecciona el año del vehículo.';
  if (!vehicleMake.trim()) fieldErrors.vehicleMake = 'Selecciona la marca.';
  if (!vehicleModel.trim()) fieldErrors.vehicleModel = 'Selecciona el modelo.';
  if (!vehicleMileage.trim() || isNaN(Number(vehicleMileage)) || Number(vehicleMileage) <= 0) fieldErrors.vehicleMileage = 'El millaje debe ser mayor a 0.';
  if (!mainPart.trim()) fieldErrors.mainPart = 'Selecciona la pieza solicitada.';
  if (!stockNumber.trim()) fieldErrors.stockNumber = 'Registra el stock de yarda o proveedor.';
  if (!customerName.trim()) fieldErrors.customerName = 'Ingresa el nombre del cliente.';
  if (!partPrice.trim()) fieldErrors.partPrice = 'Registra el monto de la pieza.';
  if (!downPayment.trim()) fieldErrors.downPayment = 'Registra el anticipo (puede ser 0).';
  if (deliveryType === 'envio_domicilio' && !deliveryFee.trim()) fieldErrors.deliveryFee = 'Registra el costo de flete.';
  if (!coreFee.trim()) fieldErrors.coreFee = 'Registra el depósito core (puede ser 0).';
  const fieldError = (name: string) => (touchedFields[name] ? fieldErrors[name] : undefined);
  const touchField = (name: string) => setTouchedFields((prev) => (prev[name] ? prev : { ...prev, [name]: true }));
  const focusField = (name: string) => {
    window.requestAnimationFrame(() => {
      document.querySelector<HTMLElement>(`[data-field="${name}"]`)?.focus({ preventScroll: false });
    });
  };
  const stepFieldOrder: Record<number, string[]> = {
    1: ['vehicleYear', 'vehicleMake', 'vehicleModel', 'vehicleMileage', 'mainPart', 'stockNumber'],
    2: ['customerName'],
    3: ['partPrice', 'downPayment', 'deliveryFee', 'coreFee'],
  };
  // Validación de paso para avanzar (3 pasos)
  const validateAndNext = () => {
    setStepError(null);
    const missing = (stepFieldOrder[currentStep] || []).filter((name) => fieldErrors[name]);
    if (missing.length) {
      setTouchedFields((prev) => missing.reduce((acc, name) => ({ ...acc, [name]: true }), prev));
      setStepError(fieldErrors[missing[0]]);
      focusField(missing[0]);
      return;
    }
    if (currentStep < 3) setCurrentStep(currentStep + 1);
  };

  const handlePrev = () => {
    setStepError(null);
    if (currentStep > 1) {
      setCurrentStep(currentStep - 1);
    }
  };

  const handleFormSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (currentStep < 3) {
      validateAndNext();
    }
  };

  const handleSubmit = async () => {
    if (savingRef.current) return;
    const orderedFields = [...stepFieldOrder[1], ...stepFieldOrder[2], ...stepFieldOrder[3]];
    const firstMissing = orderedFields.find((name) => fieldErrors[name]);
    if (firstMissing) {
      const targetStep = stepFieldOrder[1].includes(firstMissing) ? 1 : stepFieldOrder[2].includes(firstMissing) ? 2 : 3;
      setCurrentStep(targetStep);
      setTouchedFields((prev) => ({ ...prev, [firstMissing]: true }));
      setStepError(fieldErrors[firstMissing]);
      focusField(firstMissing);
      return;
    }
    if (!vehicleYear) {
      setCurrentStep(1);
      setStepError('El año del vehículo es obligatorio.');
      return;
    }
    if (!vehicleMake.trim()) {
      setCurrentStep(1);
      setStepError('La marca del vehículo es obligatoria.');
      return;
    }
    if (!vehicleModel.trim()) {
      setCurrentStep(1);
      setStepError('El modelo del vehículo es obligatorio.');
      return;
    }
    if (!vehicleMileage.trim() || isNaN(Number(vehicleMileage)) || Number(vehicleMileage) <= 0) {
      setCurrentStep(1);
      setStepError('El millaje reportado debe ser mayor a 0.');
      return;
    }
    if (!mainPart.trim()) {
      setCurrentStep(1);
      setStepError('La pieza solicitada es obligatoria.');
      return;
    }
    if (!stockNumber.trim()) {
      setCurrentStep(1);
      setStepError('El stock de la yarda o proveedor es obligatorio.');
      return;
    }
    if (!customerName.trim()) {
      setCurrentStep(2);
      setStepError('El nombre del cliente es obligatorio.');
      return;
    }
    if (!partPrice.trim()) {
      setCurrentStep(3);
      setStepError('El monto de la parte es obligatorio.');
      return;
    }
    if (!downPayment.trim()) {
      setCurrentStep(3);
      setStepError('El abono / downpayment es obligatorio.');
      return;
    }
    if (deliveryType === 'envio_domicilio' && !deliveryFee.trim()) {
      setCurrentStep(3);
      setStepError('El flete / delivery es obligatorio.');
      return;
    }
    if (!coreFee.trim()) {
      setCurrentStep(3);
      setStepError('El depósito core fee es obligatorio.');
      return;
    }
    const isEnteringPaid = status === 'pagado' && editingOrder?.status !== 'pagado';
    const isEnteringDelivered = status === 'entregado' && editingOrder?.status !== 'entregado';
    if (isEnteringPaid && numDown <= 0) {
      setCurrentStep(3);
      setStepError('Para iniciar el procesamiento, registra el downpayment recibido.');
      return;
    }
    if (isEnteringDelivered && Math.round(numDown * 100) !== Math.round(grossSubtotal * 100)) {
      setCurrentStep(3);
      setStepError('Para marcar Entregado, registra el saldo restante; el total debe estar liquidado.');
      return;
    }
    if (deliveryType === 'envio_domicilio' && !shippingAddress.trim()) {
      setCurrentStep(3);
      setStepError('La dirección de envío es obligatoria cuando la entrega es a domicilio.');
      return;
    }

    const randomIdNumber = Math.floor(100000 + Math.random() * 900000);
    const code = editingOrder?.code || `ORD-2026-${randomIdNumber.toString().slice(-4)}`;
    const initials = customerName
      .trim()
      .split(' ')
      .map((n) => n[0])
      .join('')
      .substring(0, 2)
      .toUpperCase() || 'CL';

    const savedOrder: Order = {
      ...(editingOrder || {}),
      id: editingOrder?.id || code,
      inventoryPartId: editingOrder?.inventoryPartId ?? inventoryPartIdRef.current,
      idempotencyKey: editingOrder ? undefined : (idempotencyKeyRef.current ??= crypto.randomUUID()),
      code: code,
      createdAt: editingOrder?.createdAt || 'Hoy, ' + new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
      advisor: advisor || editingOrder?.advisor || currentUser?.name || currentUserName || 'Operador',
      userId: assignedUserId || (editingOrder?.userId ? Number(editingOrder.userId) : currentUser?.id),
      isYardSale: isYardSaleToggle,
      auctionActive: status === 'pagado' ? auctionActiveToggle : false,
      advisorRole: (assignedUserId ? usersList.find((u) => u.id === assignedUserId)?.role : undefined) || (isYardSaleToggle ? 'vendedor_yarda' : editingOrder?.advisorRole),
      status: editingOrder?.status || 'cotizacion',
      mainPart: mainPart.trim(),
      productSpecs: productSpecs.trim(),
      stockNumber: stockNumber.trim(),
      workflowStep: editingOrder?.workflowStep || 1,
      warrantyDays: warrantyDays,
      saleNotified: editingOrder?.status === 'pagado',
      customerLanguage: customerLanguage,
      customer: {
        id: selectedCustomerId || (initialPrefillData?.customerId ? String(initialPrefillData.customerId) : undefined),
        name: customerName.trim(),
        company: selectedCustomerObj?.company || (customerType === 'Empresa' || customerType === 'Flota Mantenimiento' || customerType === 'Taller Mecánico' ? customerName.trim() : undefined),
        type: customerType,
        email: customerEmail.trim() || `${String(customerName || '').toLowerCase().replace(/[^a-z0-9]/g, '.')}@ejemplo.com`,
        phone: customerPhone.trim() || '+1 (919) 555-0188',
        location: shippingAddress.trim() ? `${shippingAddress.trim()}, ZIP ${zipCode}` : (selectedCustomerObj?.location || 'Raleigh, NC, USA'),
        shippingAddress: shippingAddress.trim(),
        address_shipping: shippingAddress.trim(),
        zip_code: zipCode.trim(),
        language: customerLanguage,
        initials: initials,
      },
      vehicle: {
        vin: vehicleVIN.trim().toUpperCase() || '',
        plate: editingOrder?.vehicle.plate || '',
        make: vehicleMake.trim(),
        model: vehicleModel.trim(),
        year: Number(vehicleYear),
        trim: '',
        transmission: vehicleTransmission.trim() || undefined,
        mileage: vehicleMileage.trim(),
        color: vehicleColor.trim() || 'Gris Grafito',
        colorHex: '#4b5563',
      },
      financials: {
        partPrice: numPart,
        baseMSRP: numPart,
        downPayment: numDown,
        advancePayment: numDown,
        deliveryFee: numDelivery,
        coreFee: numCore,
        subtotal: grossSubtotal,
        total: grossSubtotal,
        balanceDue: balanceDue,
      },
      deliveryType: deliveryType,
      notes: notes.trim(),
    };

    savingRef.current = true;
    setIsSaving(true);
    setStepError(null);
    try {
      if (editingOrder) {
        if (!onUpdateOrder) throw new Error('No hay un guardado disponible para esta orden.');
        await onUpdateOrder(savedOrder);
      } else {
        await onCreateOrder(savedOrder);
        clearOrderDraft();
        idempotencyKeyRef.current = null;
      }
      setHasRestoredDraft(false);
      onClose();
    } catch (error) {
      setStepError(error instanceof Error ? error.message : 'No se pudo guardar la orden. El borrador se conserva.');
    } finally {
      savingRef.current = false;
      setIsSaving(false);
    }
  };

  const stepsConfig = [
    { num: 1, label: 'Vehículo & Pieza', icon: 'directions_car', desc: 'Ficha y refacción solicitada' },
    { num: 2, label: 'Datos del Cliente', icon: 'person', desc: 'Contacto, taller y despacho' },
    { num: 3, label: 'Finanzas y Envío', icon: 'account_balance_wallet', desc: 'Liquidación, flete y garantía' },
  ];

  const dialogRef = useRef<HTMLDivElement>(null);
  const handleRequestClose = useCallback(async () => {
    const draftHasData = Object.entries(activeFormRef.current || {}).some(([key, value]) =>
      !['currentStep', 'zipCode', 'warrantyDays', 'status', 'deliveryType', 'advisor', 'savedAt', 'idempotencyKey'].includes(key) &&
      value !== '' && value !== null && value !== undefined,
    );
    if (editingOrder || (!editingOrder && draftHasData)) {
      const confirmed = await confirm({
        title: editingOrder ? '¿Cerrar la edición?' : '¿Descartar el borrador?',
        message: editingOrder ? 'Los cambios no guardados se perderán.' : 'Los datos capturados en esta orden no guardada se perderán.',
        confirmLabel: editingOrder ? 'Descartar cambios' : 'Descartar borrador',
        tone: 'danger',
      });
      if (!confirmed) return;
      if (!editingOrder) clearOrderDraft();
    }
    onClose();
  }, [clearOrderDraft, confirm, editingOrder, onClose]);
  useDialogAccessibility({ open: isOpen, dialogRef, onEscape: handleRequestClose });

  return (
    <div className="horizon-modal fixed inset-0 z-50 flex items-center justify-center p-2.5 sm:p-4 bg-black/85 backdrop-blur-xl animate-fade-in">
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="new-order-title"
        tabIndex={-1}
        className="horizon-order-dialog bg-[#070c18]/95 backdrop-blur-2xl border border-cyan-500/30 rounded-3xl w-full max-w-[1120px] max-h-[min(94vh,860px)] shadow-[0_20px_60px_rgba(0,0,0,0.85)] flex flex-col relative overflow-hidden outline-none"
      >
        {/* Laser Hairline */}
        <div className="cyber-laser-bar absolute top-0 left-0 right-0 z-30" />

        {/* Header con Título y Botón Cerrar */}
        <div className="p-3 sm:p-4 border-b border-cyan-500/20 flex justify-between items-center bg-[#0a1022]/90 backdrop-blur-md shrink-0">
          <div className="flex items-center gap-2.5 sm:gap-3">
            <div className="w-8 h-8 sm:w-9 sm:h-9 rounded-xl bg-cyan-500/15 text-cyan-400 flex items-center justify-center border border-cyan-500/30 shadow-[0_0_12px_rgba(6,182,212,0.25)] shrink-0">
              <span aria-hidden="true" className="material-symbols-outlined text-[18px] sm:text-[20px]">add_shopping_cart</span>
            </div>
            <div>
              <div className="flex items-center gap-2">
                <h3 id="new-order-title" className="font-bold text-sm sm:text-base text-slate-100 tracking-tight">
                  {editingOrder ? 'Editar Orden de Trabajo' : 'Crear Nueva Orden de Trabajo'}
                </h3>
              </div>
              <p className="text-[11px] text-slate-400 hidden xs:block">
                Asistente guiado: 1. Vehículo y Pieza → 2. Cliente → 3. Finanzas y Envío
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={handleRequestClose}
            aria-label="Cerrar nueva orden"
            className="text-slate-400 hover:text-white p-1.5 rounded-lg hover:bg-slate-800 transition-colors cursor-pointer"
          >
            <span aria-hidden="true" className="material-symbols-outlined text-[20px]">close</span>
          </button>
        </div>

        {/* Banner de Borrador Restaurado */}
        {hasRestoredDraft && !editingOrder && (
          <div className="bg-amber-500/10 border-b border-amber-500/25 px-3 py-1.5 sm:px-4 sm:py-2 flex items-center justify-between text-xs text-amber-300 font-mono shrink-0">
            <div className="flex items-center gap-1.5">
              <span aria-hidden="true" className="material-symbols-outlined text-[16px]">edit_note</span>
              <span className="text-[11px] sm:text-xs">Borrador en progreso recuperado automáticamente</span>
            </div>
            <button
              type="button"
              onClick={handleDiscardDraft}
              className="text-[11px] text-amber-400 hover:text-amber-200 underline font-semibold cursor-pointer ml-2"
            >
              Descartar borrador
            </button>
          </div>
        )}

        {/* STEPPER NAVIGATION BAR */}
        <div className="horizon-order-steps bg-[#050914]/90 border-b border-cyan-500/20 px-3 py-2 sm:px-5 sm:py-2.5 shrink-0 lg:hidden">
          <div className="grid grid-cols-3 gap-1.5 sm:gap-2 relative">
            {stepsConfig.map((s) => {
              const isCompleted = s.num < currentStep;
              const isCurrent = s.num === currentStep;

              return (
                <button
                  type="button"
                  key={s.num}
                  aria-current={isCurrent ? 'step' : undefined}
                  aria-label={`Paso ${s.num}: ${s.label}`}
                  aria-disabled={s.num > currentStep}
                  onClick={() => {
                    if (s.num <= currentStep) {
                      setStepError(null);
                      setCurrentStep(s.num);
                    }
                  }}
                  className={`flex flex-col sm:flex-row items-center sm:items-start gap-2 p-2 sm:p-2.5 rounded-xl transition-all text-left ${
                    isCurrent
                      ? 'bg-cyan-950/40 border border-cyan-500/60 shadow-[0_0_15px_rgba(6,182,212,0.15)]'
                      : isCompleted
                      ? 'bg-emerald-950/20 border border-emerald-500/30 hover:bg-emerald-950/30 cursor-pointer'
                      : 'bg-transparent border border-transparent opacity-40 cursor-not-allowed'
                  }`}
                >
                  <div
                    className={`w-6 h-6 sm:w-7 sm:h-7 rounded-lg flex items-center justify-center shrink-0 text-xs font-bold font-mono transition-all ${
                      isCurrent
                        ? 'bg-gradient-to-r from-cyan-500 to-blue-600 text-slate-950 shadow-[0_0_10px_rgba(6,182,212,0.5)]'
                        : isCompleted
                        ? 'bg-emerald-500 text-slate-950'
                        : 'bg-slate-800 text-slate-400'
                    }`}
                  >
                    {isCompleted ? (
                      <span aria-hidden="true" className="material-symbols-outlined text-[15px]">check</span>
                    ) : (
                      <span>{s.num}</span>
                    )}
                  </div>

                  <div className="hidden sm:block min-w-0">
                    <div className={`text-xs font-bold truncate ${isCurrent ? 'text-cyan-300' : isCompleted ? 'text-emerald-300' : 'text-slate-400'}`}>
                      {s.label}
                    </div>
                    <div className="text-[9.5px] text-slate-500 truncate">{s.desc}</div>
                  </div>
                </button>
              );
            })}
          </div>

          {/* Progress Line */}
          <div className="w-full bg-slate-900 h-1 rounded-full mt-2 overflow-hidden">
            <div
              className="bg-gradient-to-r from-cyan-400 via-blue-500 to-emerald-400 h-full transition-all duration-300 rounded-full"
              style={{ width: `${(currentStep / 3) * 100}%` }}
            />
          </div>
        </div>

        <div className="flex min-h-0 flex-1">
          <aside aria-label="Pasos del asistente" className="hidden w-[240px] shrink-0 flex-col gap-2 border-r border-cyan-500/20 bg-[#050914]/60 p-4 lg:flex">
            <p className="mb-1 text-[10px] font-mono font-bold uppercase tracking-wider text-slate-500">Asistente de orden</p>
            {stepsConfig.map((s) => {
              const isCompleted = s.num < currentStep;
              const isCurrent = s.num === currentStep;
              return (
                <button
                  key={s.num}
                  type="button"
                  aria-current={isCurrent ? 'step' : undefined}
                  aria-disabled={s.num > currentStep}
                  onClick={() => {
                    if (s.num <= currentStep) {
                      setStepError(null);
                      setCurrentStep(s.num);
                    }
                  }}
                  className={`flex items-start gap-3 rounded-xl border p-3 text-left transition-all ${
                    isCurrent
                      ? 'border-cyan-500/60 bg-cyan-950/40'
                      : isCompleted
                      ? 'border-emerald-500/30 bg-emerald-950/20 cursor-pointer hover:bg-emerald-950/30'
                      : 'border-transparent opacity-40 cursor-not-allowed'
                  }`}
                >
                  <span className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-xs font-bold font-mono ${
                    isCurrent ? 'bg-gradient-to-r from-cyan-500 to-blue-600 text-slate-950' : isCompleted ? 'bg-emerald-500 text-slate-950' : 'bg-slate-800 text-slate-400'
                  }`}>
                    {isCompleted ? <span aria-hidden="true" className="material-symbols-outlined text-[15px]">check</span> : s.num}
                  </span>
                  <span className="min-w-0">
                    <span className={`block text-xs font-bold ${isCurrent ? 'text-cyan-300' : isCompleted ? 'text-emerald-300' : 'text-slate-400'}`}>{s.label}</span>
                    <span className="mt-0.5 block text-[10px] leading-snug text-slate-500">{s.desc}</span>
                  </span>
                </button>
              );
            })}
            <div className="mt-auto rounded-xl border border-cyan-500/20 bg-[#070e1c] p-3">
              <p className="flex items-center gap-1.5 text-[10px] font-bold uppercase tracking-wider text-slate-400">
                <span aria-hidden="true" className="material-symbols-outlined text-[14px]">save</span>
                Borrador
              </p>
              <p className="mt-1 text-[11px] font-semibold text-slate-200">
                {lastDraftSavedAt && hasEnteredData
                  ? `Guardado hace ${Math.max(0, Math.round((clockNow - lastDraftSavedAt) / 1000))} s`
                  : 'Se guarda automáticamente al escribir'}
              </p>
            </div>
          </aside>

          <div className="flex min-h-0 min-w-0 flex-1 flex-col">

        {/* Error Alert if any */}
        {stepError && (
          <div role="alert" className="mx-4 mt-3 p-2.5 bg-amber-500/10 border border-amber-500/35 rounded-xl flex items-center gap-2.5 text-xs text-amber-200 shrink-0">
            <span aria-hidden="true" className="material-symbols-outlined text-[18px] text-amber-400">warning</span>
            <span>{stepError}</span>
          </div>
        )}

        {/* Car-Part Auto-Import Alert Banner (Si existe prefill) */}
        {initialPrefillData && currentStep === 1 && (
          <div className="mx-4 mt-3 bg-emerald-950/30 border border-emerald-500/30 rounded-xl p-2.5 flex items-start gap-2.5 shadow-lg animate-fade-in shrink-0">
            <span aria-hidden="true" className="material-symbols-outlined text-emerald-400 text-[18px] shrink-0 mt-0.5">
              bolt
            </span>
            <div className="flex-1 text-xs">
              <strong className="text-emerald-300 font-bold block text-[11px]">
                Datos Pre-cargados desde Car-Part / Registro
              </strong>
              <p className="text-[10.5px] text-slate-300 mt-0.5">
                Vehículo ({vehicleMake} {vehicleModel} {vehicleYear}), pieza cotizada (${partPrice}), VIN y stock #{stockNumber || 'STK'}.
              </p>
            </div>
          </div>
        )}

        {/* Form Body */}
        <form onSubmit={handleFormSubmit} className="p-3.5 sm:p-5 flex-1 min-h-0 overflow-y-auto custom-scrollbar flex flex-col gap-4 sm:gap-5 text-xs text-slate-300">
          {/* ========================================================================= */}
          {/* ========================================================================= */}
          {/* PASO 1: SOLICITUD DE DATOS DEL VEHÍCULO Y PIEZA */}
          {/* ========================================================================= */}
          {currentStep === 1 && (
            <div className="flex flex-col gap-5 animate-fade-in">
              <div className="flex items-center justify-between bg-[#080e1c] p-3.5 rounded-2xl border border-cyan-500/20">
                <div className="flex items-center gap-2.5 text-cyan-400">
                  <span aria-hidden="true" className="material-symbols-outlined text-[20px]">directions_car</span>
                  <span className="font-bold text-xs uppercase tracking-wider font-mono">Datos del Vehículo & Pieza Solicitada</span>
                </div>
              </div>

              {/* Ficha Técnica del Vehículo */}
              <div className="horizon-order-fieldset bg-[#050914] p-5 rounded-2xl border border-cyan-500/20 flex flex-col gap-3.5 shadow-sm">
                <div className="flex items-center gap-2 text-xs font-bold text-slate-100 border-b border-cyan-500/20 pb-2.5">
                  <span aria-hidden="true" className="material-symbols-outlined text-[17px] text-cyan-400">garage</span>
                  <span>Ficha Técnica del Vehículo</span>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                  <div>
                    <label className="block mb-1 text-slate-400 font-medium text-[11px]">Año *</label>
                    <select
                      data-field="vehicleYear"
                      aria-invalid={Boolean(fieldError('vehicleYear'))}
                      onBlur={() => touchField('vehicleYear')}
                      value={vehicleYear}
                      onChange={(e) => handleManualYearChange(e.target.value)}
                      className="w-full bg-[#070e1c] border border-cyan-500/30 rounded-xl p-2.5 text-slate-100 font-mono focus:outline-none focus:border-cyan-400 focus:ring-1 focus:ring-cyan-400 cursor-pointer text-xs"
                    >
                      <option value="">Selecciona año</option>
                      {yearOptions.map((year) => (
                        <option key={year} value={year}>{year}</option>
                      ))}
                    </select>
                    {fieldError('vehicleYear') && <p className="mt-1 text-[11px] font-semibold text-amber-400">{fieldError('vehicleYear')}</p>}
                  </div>

                  <div>
                    <label className="block mb-1 text-slate-400 font-medium text-[11px]">Marca *</label>
                    <select
                      data-field="vehicleMake"
                      aria-invalid={Boolean(fieldError('vehicleMake'))}
                      onBlur={() => touchField('vehicleMake')}
                      value={vehicleMake}
                      onChange={(e) => handleManualMakeChange(e.target.value)}
                      disabled={!vehicleYear}
                      className="w-full bg-[#070e1c] border border-cyan-500/30 rounded-xl p-2.5 text-slate-100 focus:outline-none focus:border-cyan-400 focus:ring-1 focus:ring-cyan-400 disabled:opacity-40 cursor-pointer text-xs"
                    >
                      <option value="">Selecciona marca</option>
                      {vehicleMake && !makeOptions.includes(vehicleMake) && (
                        <option value={vehicleMake}>{vehicleMake}</option>
                      )}
                      {makeOptions.map((make) => (
                        <option key={make} value={make}>{make}</option>
                      ))}
                    </select>
                    {fieldError('vehicleMake') && <p className="mt-1 text-[11px] font-semibold text-amber-400">{fieldError('vehicleMake')}</p>}
                  </div>

                  <div>
                    <label className="block mb-1 text-slate-400 font-medium text-[11px]">Modelo *</label>
                    <select
                      required
                      data-field="vehicleModel"
                      aria-invalid={Boolean(fieldError('vehicleModel'))}
                      onBlur={() => touchField('vehicleModel')}
                      value={vehicleModel}
                      onChange={(e) => {
                        setVehicleModel(e.target.value);
                        syncField('vehicleModel', e.target.value);
                        if (stepError) setStepError(null);
                      }}
                      disabled={!vehicleMake}
                      className="w-full bg-[#070e1c] border border-cyan-500/30 rounded-xl p-2.5 text-slate-100 focus:outline-none focus:border-cyan-400 focus:ring-1 focus:ring-cyan-400 disabled:opacity-40 cursor-pointer text-xs"
                    >
                      <option value="">Selecciona modelo</option>
                      {vehicleModel && !modelOptions.includes(vehicleModel) && (
                        <option value={vehicleModel}>{vehicleModel}</option>
                      )}
                      {modelOptions.map((model) => (
                        <option key={model} value={model}>{model}</option>
                      ))}
                    </select>
                    {fieldError('vehicleModel') && <p className="mt-1 text-[11px] font-semibold text-amber-400">{fieldError('vehicleModel')}</p>}
                  </div>

                  <div className="sm:col-span-2">
                    <label className="block mb-1 text-slate-400 font-medium text-[11px]">Número de Serie (VIN - 17 Dígitos)</label>
                    <input
                      type="text"
                      value={vehicleVIN}
                      maxLength={17}
                      onPaste={(e) => {
                        try {
                          e.preventDefault();
                          const raw = getClipboardText(e);
                          const cleaned = raw.toUpperCase().replace(/[^A-Z0-9]/g, '');
                          const nextVin = insertAtSelection(e.currentTarget, vehicleVIN, cleaned).slice(0, 17);
                          setVehicleVIN(nextVin);
                          syncField('vehicleVIN', nextVin);
                          if (nextVin.length === 17) void decodeVin(nextVin);
                          else {
                            setVinDecodeStatus('idle');
                            setVinDecodeMessage('');
                          }
                        } catch (err) {
                          console.warn('[NewOrderModal] Error en onPaste VIN:', err);
                        }
                      }}
                      onChange={(e) => {
                        const nextVin = e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 17);
                        setVehicleVIN(nextVin);
                        syncField('vehicleVIN', nextVin);
                        if (nextVin.length === 17) void decodeVin(nextVin);
                        else {
                          setVinDecodeStatus('idle');
                          setVinDecodeMessage('');
                        }
                      }}
                      onBlur={() => {
                        if (typeof document !== 'undefined' && document.visibilityState === 'visible' && vehicleVIN.length === 17) {
                          void decodeVin(vehicleVIN);
                        }
                      }}
                      placeholder="1FTEW1EP5KFB81920"
                      className="w-full bg-[#070e1c] border border-cyan-500/30 rounded-xl p-2.5 text-slate-100 font-mono uppercase tracking-wider focus:outline-none focus:border-cyan-400 focus:ring-1 focus:ring-cyan-400 text-xs shadow-inner"
                    />
                    <span className={`mt-1 block text-[10px] font-medium ${
                      vinDecodeStatus === 'error' ? 'text-rose-400' : vinDecodeStatus === 'success' ? 'text-emerald-400' : 'text-slate-500'
                    }`}>
                      {vinDecodeMessage || 'Se decodifica automáticamente al completar 17 caracteres'}
                    </span>
                  </div>

                  <div>
                    <label className="block mb-1 text-slate-400 font-medium text-[11px]">Millaje Reportado *</label>
                    <input
                      type="text"
                      inputMode="numeric"
                      required
                      data-field="vehicleMileage"
                      aria-invalid={Boolean(fieldError('vehicleMileage'))}
                      onBlur={() => touchField('vehicleMileage')}
                      value={vehicleMileage}
                      onPaste={(e) => {
                        try {
                          e.preventDefault();
                          const raw = getClipboardText(e);
                          const cleaned = raw.replace(/[^0-9]/g, '');
                          if (cleaned) {
                            const nextMileage = insertAtSelection(e.currentTarget, vehicleMileage, cleaned);
                            setVehicleMileage(nextMileage);
                            syncField('vehicleMileage', nextMileage);
                            if (stepError) setStepError(null);
                          }
                        } catch (err) {
                          console.warn('[NewOrderModal] Error en onPaste Mileage:', err);
                        }
                      }}
                      onChange={(e) => {
                        const cleaned = e.target.value.replace(/[^0-9]/g, '');
                        setVehicleMileage(cleaned);
                        syncField('vehicleMileage', cleaned);
                        if (stepError) setStepError(null);
                      }}
                      placeholder="0"
                      className="w-full bg-[#070e1c] border border-cyan-500/30 rounded-xl p-2.5 text-slate-100 font-mono focus:outline-none focus:border-cyan-400 focus:ring-1 focus:ring-cyan-400 text-xs shadow-inner"
                    />
                    {fieldError('vehicleMileage') && <p className="mt-1 text-[11px] font-semibold text-amber-400">{fieldError('vehicleMileage')}</p>}
                  </div>
                </div>
              </div>

              {/* Pieza & Refacción Solicitada */}
              <div className="horizon-order-fieldset bg-[#050914] p-5 rounded-2xl border border-cyan-500/20 flex flex-col gap-3.5 shadow-sm">
                <div className="flex items-center gap-2 text-xs font-bold text-slate-100 border-b border-cyan-500/20 pb-2.5">
                  <span aria-hidden="true" className="material-symbols-outlined text-[17px] text-amber-400">settings</span>
                  <span>Pieza Solicitada & Datos de Yarda / Stock</span>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                  <div className="sm:col-span-2">
                    <label className="block mb-1 text-slate-400 font-medium text-[11px]">Pieza Principal Solicitada *</label>
                    <select
                      required
                      data-field="mainPart"
                      aria-invalid={Boolean(fieldError('mainPart'))}
                      onBlur={() => touchField('mainPart')}
                      value={mainPart}
                      onChange={(e) => {
                        setMainPart(e.target.value);
                        syncField('mainPart', e.target.value);
                        if (stepError) setStepError(null);
                      }}
                      className="w-full bg-[#070e1c] border border-cyan-500/30 rounded-xl p-2.5 text-slate-100 font-medium focus:outline-none focus:border-cyan-400 focus:ring-1 focus:ring-cyan-400 text-xs cursor-pointer"
                    >
                      <option value="">Seleccionar tipo</option>
                      <option value="Engine">Engine (Motor)</option>
                      <option value="Transmission">Transmission (Transmisión)</option>
                      <option value="Transfer Case">Transfer Case (Caja de Transferencia)</option>
                      <option value="Differential">Differential (Diferencial)</option>
                    </select>
                    {fieldError('mainPart') && <p className="mt-1 text-[11px] font-semibold text-amber-400">{fieldError('mainPart')}</p>}
                  </div>

                  <div>
                    <label className="block mb-1 text-slate-400 font-medium text-[11px]">Stock # (Yarda / Proveedor) *</label>
                    <input
                      type="text"
                      required
                      data-field="stockNumber"
                      aria-invalid={Boolean(fieldError('stockNumber'))}
                      onBlur={() => touchField('stockNumber')}
                      value={stockNumber}
                      onPaste={(e) => {
                        try {
                          e.preventDefault();
                          const raw = getClipboardText(e);
                          const cleaned = raw
                            .replace(/^(stock\s*#?:?|stk\s*#?:?)/i, '')
                            .replace(/[\r\n\t]+/g, ' ')
                            .trim();
                          if (cleaned) {
                            const nextStock = insertAtSelection(e.currentTarget, stockNumber, cleaned);
                            setStockNumber(nextStock);
                            syncField('stockNumber', nextStock);
                            if (stepError) setStepError(null);
                          }
                        } catch (err) {
                          console.warn('[NewOrderModal] Error en onPaste StockNumber:', err);
                        }
                      }}
                      onChange={(e) => {
                        setStockNumber(e.target.value);
                        syncField('stockNumber', e.target.value);
                        if (stepError) setStepError(null);
                      }}
                      placeholder="STK-RDZ-4491"
                      className="w-full bg-[#070e1c] border border-cyan-500/30 rounded-xl p-2.5 text-slate-100 font-mono focus:outline-none focus:border-cyan-400 focus:ring-1 focus:ring-cyan-400 text-xs shadow-inner"
                    />
                    {fieldError('stockNumber') && <p className="mt-1 text-[11px] font-semibold text-amber-400">{fieldError('stockNumber')}</p>}
                  </div>

                  <div className="sm:col-span-3">
                    <label className="block mb-1 text-slate-400 font-medium text-[11px]">Especificaciones Técnicas / Interchange Notes</label>
                    <input
                      type="text"
                      value={productSpecs}
                      onPaste={(e) => {
                        try {
                          e.preventDefault();
                          const raw = getClipboardText(e);
                          const singleLine = raw.replace(/[\r\n\t]+/g, ' - ').replace(/\s+-\s+-\s+/g, ' - ').trim();
                          if (singleLine) {
                            const nextSpecs = insertAtSelection(e.currentTarget, productSpecs, singleLine);
                            setProductSpecs(nextSpecs);
                            syncField('productSpecs', nextSpecs);
                            if (stepError) setStepError(null);
                          }
                        } catch (err) {
                          console.warn('[NewOrderModal] Error en onPaste ProductSpecs:', err);
                        }
                      }}
                      onChange={(e) => {
                        setProductSpecs(e.target.value);
                        syncField('productSpecs', e.target.value);
                      }}
                      placeholder="Ej. 2.7L Turbo VIN P, RUNS GREAT TESTED, COMPRESSION 175 PSI, OEM spec"
                      className="w-full bg-[#070e1c] border border-cyan-500/30 rounded-xl p-2.5 text-slate-100 text-xs focus:outline-none focus:border-cyan-400 focus:ring-1 focus:ring-cyan-400 shadow-inner"
                    />
                  </div>

                  <div className="sm:col-span-3">
                    <label className="block mb-1 text-slate-400 font-medium text-[11px]">Notas de Búsqueda / Yarda / Instrucciones Internas</label>
                    <textarea
                      rows={2}
                      value={notes}
                      onPaste={(e) => {
                        try {
                          e.preventDefault();
                          const raw = getClipboardText(e);
                          const cleaned = raw.replace(/\t/g, '  ').trim();
                          if (cleaned) {
                            const nextNotes = insertAtSelection(e.currentTarget, notes, cleaned);
                            setNotes(nextNotes);
                            syncField('notes', nextNotes);
                          }
                        } catch (err) {
                          console.warn('[NewOrderModal] Error en onPaste Notes:', err);
                        }
                      }}
                      onChange={(e) => {
                        setNotes(e.target.value);
                        syncField('notes', e.target.value);
                      }}
                      placeholder="Observaciones de compra, contacto del desguace, instrucciones de embalaje..."
                      className="w-full bg-[#070e1c] border border-cyan-500/30 rounded-xl p-2.5 text-slate-100 text-xs focus:outline-none focus:border-cyan-400 focus:ring-1 focus:ring-cyan-400 shadow-inner"
                    />
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* ========================================================================= */}
          {/* ========================================================================= */}
          {/* PASO 2: LLENAR DATOS DEL CLIENTE / SELECCIONAR CLIENTE EXISTENTE */}
          {/* ========================================================================= */}
          {currentStep === 2 && (
            <div className="flex flex-col gap-4 animate-fade-in">
              {/* Header del Paso 2 */}
              <div className="flex items-center justify-between bg-[#080e1c] p-3.5 rounded-2xl border border-cyan-500/20">
                <div className="flex items-center gap-2.5 text-emerald-400">
                  <span aria-hidden="true" className="material-symbols-outlined text-[20px]">person</span>
                  <span className="font-bold text-xs uppercase tracking-wider font-mono">Datos del Cliente & Despacho</span>
                </div>
              </div>

              {/* Selector de Modo: Buscar Existente vs Nuevo Manual */}
              <div className="flex items-center bg-[#050914] p-1.5 rounded-2xl border border-cyan-500/20 gap-1.5 shadow-inner">
                <button
                  type="button"
                  onClick={() => {
                    setClientMode('search');
                    if (stepError) setStepError(null);
                  }}
                  className={`flex-1 py-2 px-3 rounded-xl text-xs font-bold flex items-center justify-center gap-2 transition-all cursor-pointer ${
                    clientMode === 'search'
                      ? 'bg-gradient-to-r from-cyan-500 to-blue-600 text-slate-950 shadow-[0_0_12px_rgba(6,182,212,0.35)]'
                      : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800/40'
                  }`}
                >
                  <span aria-hidden="true" className="material-symbols-outlined text-[16px]">contacts</span>
                  <span>Seleccionar Cliente Existente (CRM)</span>
                  <span className={`text-[10px] px-1.5 py-0.5 rounded-full font-mono font-bold ${
                    clientMode === 'search' ? 'bg-black/30 text-slate-950' : 'bg-slate-800 text-slate-400'
                  }`}>
                    {existingCustomers.length}
                  </span>
                </button>

                <button
                  type="button"
                  onClick={() => {
                    setClientMode('manual');
                    setSelectedCustomerId(null);
                    if (stepError) setStepError(null);
                  }}
                  className={`flex-1 py-2 px-3 rounded-xl text-xs font-bold flex items-center justify-center gap-2 transition-all cursor-pointer ${
                    clientMode === 'manual'
                      ? 'bg-gradient-to-r from-cyan-500 to-blue-600 text-slate-950 shadow-[0_0_12px_rgba(6,182,212,0.35)]'
                      : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800/40'
                  }`}
                >
                  <span aria-hidden="true" className="material-symbols-outlined text-[16px]">person_add</span>
                  <span>Registrar Nuevo Cliente Manual</span>
                </button>
              </div>

              {/* MODO 1: SELECCIONAR CLIENTE EXISTENTE */}
              {clientMode === 'search' && (
                <div className="flex flex-col gap-3">
                  {/* SI YA HAY UN CLIENTE SELECCIONADO: Tarjeta de Cliente Vinculado */}
                  {selectedCustomerId && selectedCustomerObj ? (
                    <div className="horizon-order-fieldset bg-[#050914] border-2 border-cyan-500/50 rounded-2xl p-5 flex flex-col gap-3.5 shadow-lg relative overflow-hidden">
                      <div className="flex items-start justify-between">
                        <div className="flex items-center gap-3">
                          <div className="w-12 h-12 rounded-2xl bg-gradient-to-br from-cyan-500 to-emerald-500 text-slate-950 font-black text-base flex items-center justify-center shadow-[0_0_15px_rgba(6,182,212,0.4)]">
                            {selectedCustomerObj.initials || (selectedCustomerObj.name ? selectedCustomerObj.name.substring(0, 2).toUpperCase() : 'CL')}
                          </div>
                          <div>
                            <div className="flex items-center gap-2">
                              <h4 className="font-bold text-sm text-slate-100">
                                {selectedCustomerObj.name || `${selectedCustomerObj.first_name || ''} ${selectedCustomerObj.last_name || ''}`.trim() || 'Cliente'}
                              </h4>
                              <span className="text-[10px] bg-emerald-950/50 text-emerald-300 border border-emerald-500/40 px-2 py-0.5 rounded-full font-mono font-bold flex items-center gap-1">
                                <span aria-hidden="true" className="material-symbols-outlined text-[12px] text-emerald-400">verified</span>
                                Cliente CRM Vinculado
                              </span>
                            </div>
                            {selectedCustomerObj.company && (
                              <p className="text-xs text-slate-400 font-medium flex items-center gap-1 mt-0.5">
                                <span aria-hidden="true" className="material-symbols-outlined text-[13px] text-amber-400">domain</span>
                                {selectedCustomerObj.company}
                              </p>
                            )}
                          </div>
                        </div>

                        <div className="flex items-center gap-2">
                          <button
                            type="button"
                            onClick={() => setSelectedCustomerId(null)}
                            className="px-2.5 py-1.5 text-xs bg-slate-800 hover:bg-slate-700 text-slate-200 rounded-xl border border-slate-700 flex items-center gap-1 cursor-pointer transition-colors font-semibold"
                          >
                            <span aria-hidden="true" className="material-symbols-outlined text-[14px]">swap_horiz</span>
                            <span>Cambiar</span>
                          </button>
                          <button
                            type="button"
                            onClick={handleClearCustomerSelection}
                            className="p-1.5 text-xs bg-rose-950/30 hover:bg-rose-950/60 text-rose-400 rounded-xl border border-rose-500/30 cursor-pointer transition-colors"
                            title="Desvincular cliente"
                          >
                            <span aria-hidden="true" className="material-symbols-outlined text-[16px]">close</span>
                          </button>
                        </div>
                      </div>

                      {/* Detalles de Contacto Resumidos */}
                      <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 bg-[#070e1c] p-3 rounded-xl border border-cyan-500/20 text-xs">
                        <div className="flex items-center gap-2">
                          <span aria-hidden="true" className="material-symbols-outlined text-[15px] text-emerald-400">call</span>
                          <span className="font-mono text-slate-200 font-medium">{customerPhone || 'Sin teléfono'}</span>
                        </div>
                        <div className="flex items-center gap-2">
                          <span aria-hidden="true" className="material-symbols-outlined text-[15px] text-cyan-400">mail</span>
                          <span className="text-slate-300 truncate">{customerEmail || 'Sin email'}</span>
                        </div>
                        <div className="flex items-center gap-2">
                          <span aria-hidden="true" className="material-symbols-outlined text-[15px] text-amber-400">badge</span>
                          <span className="text-slate-200 font-medium">{customerType}</span>
                        </div>
                      </div>

                      {/* Dirección de despacho editable */}
                      <div className="bg-[#070e1c] p-3.5 rounded-xl border border-cyan-500/20 flex flex-col gap-2">
                        <div className="flex items-center justify-between">
                          <div className="flex items-center gap-1.5 text-xs font-bold text-slate-100">
                            <span aria-hidden="true" className="material-symbols-outlined text-[15px] text-rose-400">local_shipping</span>
                            <span>Dirección de Despacho para esta Orden</span>
                          </div>
                          <span className="text-[10px] text-slate-400">(Editable para este pedido)</span>
                        </div>

                        <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                          <div className="sm:col-span-2">
                            <input
                              type="text"
                              value={shippingAddress}
                              onChange={(e) => {
                                setShippingAddress(e.target.value);
                                syncField('shippingAddress', e.target.value);
                              }}
                              placeholder="Dirección completa de entrega o taller"
                              className="w-full bg-[#050914] border border-cyan-500/30 rounded-xl p-2.5 text-slate-100 text-xs focus:outline-none focus:border-cyan-400 focus:ring-1 focus:ring-cyan-400"
                            />
                          </div>
                          <div>
                            <input
                              type="text"
                              value={zipCode}
                              onChange={(e) => {
                                setZipCode(e.target.value);
                                syncField('zipCode', e.target.value);
                              }}
                              placeholder="ZIP (Ej. 27520)"
                              className="w-full bg-[#050914] border border-cyan-500/30 rounded-xl p-2.5 text-slate-100 font-mono text-xs focus:outline-none focus:border-cyan-400 focus:ring-1 focus:ring-cyan-400"
                            />
                          </div>
                        </div>
                      </div>

                      {/* Idioma de Habla del Cliente */}
                      <div className="bg-[#070e1c] p-3.5 rounded-xl border border-cyan-500/20 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-2.5">
                        <div className="flex flex-col">
                          <div className="flex items-center gap-1.5 text-xs font-bold text-slate-100">
                            <span aria-hidden="true" className="material-symbols-outlined text-[15px] text-cyan-400">translate</span>
                            <span>Idioma de Habla del Cliente</span>
                          </div>
                          <span className="text-[10px] text-slate-400">
                            Define el idioma de los mensajes de texto y llamadas de seguimiento
                          </span>
                        </div>

                        <div className="flex items-center gap-1.5 bg-[#050914] p-1 rounded-xl border border-cyan-500/30">
                          <button
                            type="button"
                            onClick={() => {
                              setCustomerLanguage('es');
                              syncField('customerLanguage', 'es');
                            }}
                            className={`px-3 py-1.5 rounded-lg text-xs font-mono font-bold flex items-center gap-1.5 transition-all cursor-pointer ${
                              customerLanguage === 'es'
                                ? 'bg-amber-500 text-slate-950 shadow-md font-black'
                                : 'text-slate-400 hover:text-slate-200'
                            }`}
                          >
                            <span>🇪🇸</span>
                            <span>Español</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              setCustomerLanguage('en');
                              syncField('customerLanguage', 'en');
                            }}
                            className={`px-3 py-1.5 rounded-lg text-xs font-mono font-bold flex items-center gap-1.5 transition-all cursor-pointer ${
                              customerLanguage === 'en'
                                ? 'bg-indigo-600 text-white shadow-md font-black'
                                : 'text-slate-400 hover:text-slate-200'
                            }`}
                          >
                            <span>🇺🇸</span>
                            <span>Inglés</span>
                          </button>
                        </div>
                      </div>
                    </div>
                  ) : (
                    /* SI NO HAY CLIENTE SELECCIONADO: Buscador & Lista de Clientes */
                    <div className="horizon-order-fieldset bg-[#050914] p-5 rounded-2xl border border-cyan-500/20 flex flex-col gap-3.5 shadow-sm">
                      {/* Barra de Búsqueda */}
                      <div className="relative">
                        <span aria-hidden="true" className="material-symbols-outlined absolute left-3.5 top-3 text-cyan-400 text-[18px]">
                          search
                        </span>
                        <input
                          type="text"
                          autoFocus
                          value={clientSearchQuery}
                          onChange={(e) => {
                            setClientSearchQuery(e.target.value);
                            if (stepError) setStepError(null);
                          }}
                          placeholder="Buscar cliente por nombre, empresa, teléfono, email, ciudad o ZIP..."
                          className="w-full bg-[#070e1c] border border-cyan-500/30 rounded-xl py-2.5 pl-10 pr-8 text-xs text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-cyan-400 focus:ring-1 focus:ring-cyan-400 shadow-inner"
                        />
                        {clientSearchQuery && (
                          <button
                            type="button"
                            onClick={() => setClientSearchQuery('')}
                            className="absolute right-2.5 top-2.5 text-slate-400 hover:text-white cursor-pointer"
                          >
                            <span aria-hidden="true" className="material-symbols-outlined text-[16px]">cancel</span>
                          </button>
                        )}
                      </div>

                      {/* Filtros de Categoría */}
                      <div className="flex items-center gap-1.5 overflow-x-auto pb-1 custom-scrollbar">
                        {[
                          { id: 'all', label: 'Todos' },
                          { id: 'Taller Mecánico', label: 'Talleres Mecánicos' },
                          { id: 'VIP', label: 'VIP' },
                          { id: 'Flota Mantenimiento', label: 'Flotas' },
                          { id: 'Empresa', label: 'Empresas' },
                          { id: 'Particular', label: 'Particulares' },
                        ].map((cat) => (
                          <button
                            key={cat.id}
                            type="button"
                            onClick={() => setSelectedCategoryFilter(cat.id)}
                            className={`px-3 py-1 rounded-xl text-[11px] font-semibold whitespace-nowrap transition-all cursor-pointer ${
                              selectedCategoryFilter === cat.id
                                ? 'bg-cyan-950/60 border border-cyan-500/60 text-cyan-300 shadow-[0_0_10px_rgba(6,182,212,0.2)]'
                                : 'bg-[#070e1c] text-slate-400 hover:text-slate-200 border border-slate-800'
                            }`}
                          >
                            {cat.label}
                          </button>
                        ))}
                      </div>

                      {/* Clientes Frecuentes / Atajos Rápidos */}
                      {!clientSearchQuery && (
                        <div className="flex flex-col gap-1.5 pt-1">
                          <span className="text-[10px] text-cyan-400 uppercase tracking-wider font-mono font-bold">
                            Clientes Frecuentes Sugeridos:
                          </span>
                          <div className="flex flex-wrap gap-1.5">
                            {existingCustomers.slice(0, 5).map((quickCust) => (
                              <button
                                key={quickCust.id}
                                type="button"
                                onClick={() => handleSelectCustomer(quickCust)}
                                className="px-3 py-1.5 rounded-xl bg-[#070e1c] hover:bg-cyan-950/40 hover:border-cyan-500/50 border border-slate-800 text-slate-200 text-[11px] flex items-center gap-2 transition-all cursor-pointer"
                              >
                                <span className="w-2 h-2 rounded-full bg-emerald-400 animate-pulse" />
                                <span className="font-semibold">{quickCust.name || `${quickCust.first_name || ''} ${quickCust.last_name || ''}`.trim() || 'Cliente'}</span>
                                <span className="text-[9px] text-slate-400 font-mono">({quickCust.type})</span>
                                <span className="text-[9px] font-mono px-1 py-0.5 bg-black/40 rounded border border-slate-700 text-slate-300 font-bold">
                                  {quickCust.language === 'en' ? '🇺🇸 EN' : '🇪🇸 ES'}
                                </span>
                              </button>
                            ))}
                          </div>
                        </div>
                      )}

                      {/* Lista Interactiva de Resultados */}
                      <div className="max-h-56 overflow-y-auto flex flex-col gap-1.5 pr-1 custom-scrollbar mt-1">
                        {filteredCustomers.length > 0 ? (
                          filteredCustomers.map((cust) => {
                            const isSelected = selectedCustomerId === cust.id;
                            return (
                              <div
                                key={cust.id}
                                onClick={() => handleSelectCustomer(cust)}
                                className={`p-3 rounded-2xl border flex items-center justify-between gap-3 cursor-pointer transition-all ${
                                  isSelected
                                    ? 'bg-cyan-950/40 border-cyan-500 text-white shadow-[0_0_15px_rgba(6,182,212,0.2)]'
                                    : 'bg-[#070e1c]/80 hover:bg-[#070e1c] border-slate-800 hover:border-cyan-500/30 text-slate-300'
                                }`}
                              >
                                <div className="flex items-center gap-2.5 min-w-0">
                                  <div className="w-8 h-8 rounded-xl bg-[#0a1428] border border-cyan-500/30 text-cyan-400 font-bold text-xs flex items-center justify-center shrink-0 shadow-inner">
                                    {cust.initials || (cust.name ? cust.name.substring(0, 2).toUpperCase() : 'CL')}
                                  </div>
                                  <div className="min-w-0">
                                    <div className="flex items-center gap-2">
                                      <span className="font-bold text-xs text-slate-100 truncate">
                                        {cust.name || `${cust.first_name || ''} ${cust.last_name || ''}`.trim() || 'Cliente'}
                                      </span>
                                      <span className={`text-[9px] px-2 py-0.5 rounded-full font-bold shrink-0 font-mono ${
                                        cust.type === 'VIP'
                                          ? 'bg-purple-950/40 text-purple-300 border border-purple-500/30'
                                          : cust.type === 'Taller Mecánico'
                                          ? 'bg-emerald-950/40 text-emerald-300 border border-emerald-500/30'
                                          : cust.type === 'Flota Mantenimiento'
                                          ? 'bg-amber-950/40 text-amber-300 border border-amber-500/30'
                                          : 'bg-slate-800 text-slate-300'
                                      }`}>
                                        {cust.type}
                                      </span>
                                      <span className={`text-[9px] font-mono font-bold px-1.5 py-0.5 rounded-md border flex items-center gap-1 shrink-0 ${
                                        cust.language === 'en'
                                          ? 'bg-indigo-950/60 text-indigo-300 border-indigo-500/30'
                                          : 'bg-amber-950/60 text-amber-300 border-amber-500/30'
                                      }`}>
                                        <span>{cust.language === 'en' ? '🇺🇸 EN' : '🇪🇸 ES'}</span>
                                      </span>
                                    </div>
                                    <div className="text-[11px] text-slate-400 flex items-center gap-2 truncate mt-0.5">
                                      {cust.company && <span className="text-slate-200">{cust.company} •</span>}
                                      <span className="font-mono text-slate-300">{cust.phone}</span>
                                      {cust.location && <span>• {cust.location}</span>}
                                    </div>
                                  </div>
                                </div>

                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    handleSelectCustomer(cust);
                                  }}
                                  className="px-3.5 py-1.5 bg-cyan-500/15 hover:bg-cyan-500 text-cyan-400 hover:text-slate-950 rounded-xl text-xs font-bold border border-cyan-500/40 transition-all shrink-0 cursor-pointer flex items-center gap-1.5"
                                >
                                  <span aria-hidden="true" className="material-symbols-outlined text-[15px]">check</span>
                                  <span>Seleccionar</span>
                                </button>
                              </div>
                            );
                          })
                        ) : (
                          <div className="p-6 text-center text-slate-400 flex flex-col items-center gap-2 bg-[#070e1c]/40 rounded-2xl border border-dashed border-slate-800">
                            <span aria-hidden="true" className="material-symbols-outlined text-[28px] text-slate-600">person_search</span>
                            <p className="text-xs">
                              No se encontraron clientes con el criterio &quot;{clientSearchQuery}&quot;.
                            </p>
                            <button
                              type="button"
                              onClick={() => {
                                setCustomerName(clientSearchQuery);
                                setClientMode('manual');
                              }}
                              className="mt-1 px-4 py-2 bg-gradient-to-r from-cyan-500 to-blue-600 text-slate-950 rounded-xl text-xs font-black flex items-center gap-1.5 cursor-pointer shadow-[0_0_12px_rgba(6,182,212,0.35)] active:scale-95"
                            >
                              <span aria-hidden="true" className="material-symbols-outlined text-[15px]">person_add</span>
                              <span>Registrar &quot;{clientSearchQuery}&quot; como nuevo</span>
                            </button>
                          </div>
                        )}
                      </div>
                    </div>
                  )}
                </div>
              )}

              {/* MODO 2: REGISTRAR NUEVO CLIENTE MANUAL */}
              {clientMode === 'manual' && (
                <div className="horizon-order-fieldset grid grid-cols-1 sm:grid-cols-2 gap-3.5 bg-[#050914] p-5 rounded-2xl border border-cyan-500/20 shadow-sm">
                  <div>
                    <label className="block mb-1 text-slate-400 font-medium text-[11px]">Nombre Completo / Razón Social *</label>
                    <input
                      type="text"
                      required
                      autoFocus
                      data-field="customerName"
                      aria-invalid={Boolean(fieldError('customerName'))}
                      onBlur={() => touchField('customerName')}
                      value={customerName}
                      onChange={(e) => {
                        setCustomerName(e.target.value);
                        syncField('customerName', e.target.value);
                        if (stepError) setStepError(null);
                      }}
                      placeholder="Ej. Roberto Sánchez o Taller Hermanos Gómez"
                      className="w-full bg-[#070e1c] border border-cyan-500/30 rounded-xl p-2.5 text-slate-100 text-xs focus:outline-none focus:border-cyan-400 focus:ring-1 focus:ring-cyan-400 shadow-inner"
                    />
                    {fieldError('customerName') && <p className="mt-1 text-[11px] font-semibold text-amber-400">{fieldError('customerName')}</p>}
                  </div>

                  <div>
                    <label className="block mb-1 text-slate-400 font-medium text-[11px]">Tipo de Cliente</label>
                    <select
                      value={customerType}
                      onChange={(e) => {
                        setCustomerType(e.target.value as any);
                        syncField('customerType', e.target.value);
                      }}
                      className="w-full bg-[#070e1c] border border-cyan-500/30 rounded-xl p-2.5 text-slate-100 text-xs focus:outline-none focus:border-cyan-400 focus:ring-1 focus:ring-cyan-400 cursor-pointer"
                    >
                      <option value="Particular">Particular (Cliente Directo)</option>
                      <option value="Taller Mecánico">Taller Mecánico Aliado</option>
                      <option value="Empresa">Empresa / Corporativo</option>
                      <option value="Flota Mantenimiento">Flota Mantenimiento</option>
                      <option value="VIP">Cliente VIP (Trato Preferencial)</option>
                    </select>
                  </div>

                  <div>
                    <label className="block mb-1 text-slate-400 font-medium text-[11px]">Teléfono de Contacto *</label>
                    <input
                      type="text"
                      value={customerPhone}
                      onChange={(e) => {
                        setCustomerPhone(e.target.value);
                        syncField('customerPhone', e.target.value);
                      }}
                      placeholder="+1 (919) 555-0188"
                      className="w-full bg-[#070e1c] border border-cyan-500/30 rounded-xl p-2.5 text-slate-100 font-mono text-xs focus:outline-none focus:border-cyan-400 focus:ring-1 focus:ring-cyan-400 shadow-inner"
                    />
                  </div>

                  <div>
                    <label className="block mb-1 text-slate-400 font-medium text-[11px]">Correo Electrónico (Notificaciones)</label>
                    <input
                      type="email"
                      value={customerEmail}
                      onChange={(e) => {
                        setCustomerEmail(e.target.value);
                        syncField('customerEmail', e.target.value);
                      }}
                      placeholder="cliente@ejemplo.com"
                      className="w-full bg-[#070e1c] border border-cyan-500/30 rounded-xl p-2.5 text-slate-100 text-xs focus:outline-none focus:border-cyan-400 focus:ring-1 focus:ring-cyan-400 shadow-inner"
                    />
                  </div>

                  <div className="sm:col-span-2 grid grid-cols-1 sm:grid-cols-3 gap-3 pt-1">
                    <div className="sm:col-span-2">
                      <label className="block mb-1 text-slate-400 font-medium text-[11px]">Dirección de Despacho / Taller</label>
                      <input
                        type="text"
                        value={shippingAddress}
                        onChange={(e) => {
                          setShippingAddress(e.target.value);
                          syncField('shippingAddress', e.target.value);
                        }}
                        placeholder="Calle, Número, Taller / Local, Ciudad"
                        className="w-full bg-[#070e1c] border border-cyan-500/30 rounded-xl p-2.5 text-slate-100 text-xs focus:outline-none focus:border-cyan-400 focus:ring-1 focus:ring-cyan-400 shadow-inner"
                      />
                    </div>
                    <div>
                      <label className="block mb-1 text-slate-400 font-medium text-[11px]">Código Postal (ZIP)</label>
                      <input
                        type="text"
                        value={zipCode}
                        onChange={(e) => {
                          setZipCode(e.target.value);
                          syncField('zipCode', e.target.value);
                        }}
                        placeholder="Ej. 27520"
                        className="w-full bg-[#070e1c] border border-cyan-500/30 rounded-xl p-2.5 text-slate-100 font-mono text-xs focus:outline-none focus:border-cyan-400 focus:ring-1 focus:ring-cyan-400 shadow-inner"
                      />
                    </div>
                  </div>

                  {/* Idioma de Habla del Cliente (Modo Manual) */}
                  <div className="sm:col-span-2 bg-[#070e1c] p-3 rounded-xl border border-cyan-500/20 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-2.5">
                    <div>
                      <label className="block text-slate-200 font-bold text-xs flex items-center gap-1.5">
                        <span aria-hidden="true" className="material-symbols-outlined text-[15px] text-cyan-400">translate</span>
                        <span>Idioma de Habla del Cliente *</span>
                      </label>
                      <span className="text-[10px] text-slate-400">
                        Los mensajes y textos de seguimiento se generarán automáticamente en este idioma
                      </span>
                    </div>

                    <div className="flex items-center gap-1.5 bg-[#050914] p-1 rounded-xl border border-cyan-500/30">
                      <button
                        type="button"
                        onClick={() => {
                          setCustomerLanguage('es');
                          syncField('customerLanguage', 'es');
                        }}
                        className={`px-3 py-1.5 rounded-lg text-xs font-mono font-bold flex items-center gap-1.5 transition-all cursor-pointer ${
                          customerLanguage === 'es'
                            ? 'bg-amber-500 text-slate-950 shadow-md font-black'
                            : 'text-slate-400 hover:text-slate-200'
                        }`}
                      >
                        <span>🇪🇸</span>
                        <span>Español</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setCustomerLanguage('en');
                          syncField('customerLanguage', 'en');
                        }}
                        className={`px-3 py-1.5 rounded-lg text-xs font-mono font-bold flex items-center gap-1.5 transition-all cursor-pointer ${
                          customerLanguage === 'en'
                            ? 'bg-indigo-600 text-white shadow-md font-black'
                            : 'text-slate-400 hover:text-slate-200'
                        }`}
                      >
                        <span>🇺🇸</span>
                        <span>Inglés</span>
                      </button>
                    </div>
                  </div>
                </div>
              )}
            </div>
          )}

          {/* ========================================================================= */}
          {/* ========================================================================= */}
          {/* PASO 3: FINANZAS Y ENVÍO */}
          {/* ========================================================================= */}
          {currentStep === 3 && (
            <div className="flex flex-col gap-4 animate-fade-in">
              <div className="flex items-center justify-between bg-[#080e1c] p-3.5 rounded-2xl border border-cyan-500/20">
                <div className="flex items-center gap-2.5 text-purple-400">
                  <span aria-hidden="true" className="material-symbols-outlined text-[20px]">account_balance_wallet</span>
                  <span className="font-bold text-xs uppercase tracking-wider font-mono">Finanzas, Envío & Liquidación</span>
                </div>
              </div>

              {/* Inputs de Desglose */}
              <div className="horizon-order-fieldset grid grid-cols-2 sm:grid-cols-4 gap-3.5 bg-[#050914] p-5 rounded-2xl border border-cyan-500/20 shadow-sm">
                <div>
                  <label className="block mb-1 text-cyan-400 font-bold text-[11px] font-mono">1. Monto Parte ($ USD) *</label>
                  <div className="relative">
                    <span className="absolute left-3 top-1/2 -translate-y-1/2 text-cyan-400 font-bold text-xs font-mono">$</span>
                    <input
                      type="number"
                      min={0}
                      step="any"
                      autoFocus
                      data-field="partPrice"
                      aria-invalid={Boolean(fieldError('partPrice'))}
                      onBlur={() => touchField('partPrice')}
                      value={partPrice}
                      onChange={(e) => handlePriceChange(e.target.value)}
                      placeholder="0.00"
                      className="w-full bg-[#070e1c] border border-cyan-500/40 rounded-xl py-2.5 pl-7 pr-2 font-mono text-cyan-300 font-bold text-xs focus:outline-none focus:border-cyan-400 focus:ring-1 focus:ring-cyan-400 shadow-inner"
                    />
                    {fieldError('partPrice') && <p className="mt-1 text-[11px] font-semibold text-amber-400">{fieldError('partPrice')}</p>}
                  </div>
                </div>

                <div>
                  <label className="block mb-1 text-amber-400 font-bold text-[11px] font-mono">2. Abono / Anticipo ($)</label>
                  <div className="relative">
                    <span className="absolute left-3 top-1/2 -translate-y-1/2 text-amber-400 font-bold text-xs font-mono">$</span>
                    <input
                      type="number"
                      min={0}
                      step="any"
                      data-field="downPayment"
                      aria-invalid={Boolean(fieldError('downPayment'))}
                      onBlur={() => touchField('downPayment')}
                      value={downPayment}
                      readOnly={Boolean(editingOrder) && !isSuperAdmin}
                      onChange={(e) => {
                        setDownPayment(e.target.value);
                        syncField('downPayment', e.target.value);
                        if (stepError) setStepError(null);
                      }}
                      placeholder="0.00"
                      className="w-full bg-[#070e1c] border border-amber-500/40 rounded-xl py-2.5 pl-7 pr-2 font-mono text-amber-300 font-bold text-xs focus:outline-none focus:border-amber-400 focus:ring-1 focus:ring-amber-400 shadow-inner"
                    />
                    {fieldError('downPayment') && <p className="mt-1 text-[11px] font-semibold text-amber-400">{fieldError('downPayment')}</p>}
                  </div>
                  {editingOrder && !isSuperAdmin && <p className="text-[11px] mt-1 text-[var(--text-secondary)]">Para registrar dinero recibido, abre la orden y usa Registrar cobro / ver pagos y core.</p>}
                  {editingOrder && isSuperAdmin && <p className="text-[11px] mt-1 text-[var(--text-secondary)]">Como administrador puedes corregir el abono por errores de captura; el cambio se asienta como ajuste en finanzas.</p>}
                </div>

                <div>
                  <label className="block mb-1 text-slate-400 font-medium text-[11px] font-mono">3. Flete / Delivery ($)</label>
                  <div className="relative">
                    <span className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400 font-bold text-xs font-mono">$</span>
                    <input
                      type="number"
                      min={0}
                      step="any"
                      data-field="deliveryFee"
                      aria-invalid={Boolean(fieldError('deliveryFee'))}
                      onBlur={() => touchField('deliveryFee')}
                      value={deliveryFee}
                      onChange={(e) => {
                        setDeliveryFee(e.target.value);
                        syncField('deliveryFee', e.target.value);
                        if (stepError) setStepError(null);
                      }}
                      placeholder="0.00"
                      className="w-full bg-[#070e1c] border border-cyan-500/30 rounded-xl py-2.5 pl-7 pr-2 font-mono text-slate-100 font-bold text-xs focus:outline-none focus:border-cyan-400 focus:ring-1 focus:ring-cyan-400 disabled:opacity-40 shadow-inner"
                    />
                    {fieldError('deliveryFee') && <p className="mt-1 text-[11px] font-semibold text-amber-400">{fieldError('deliveryFee')}</p>}
                  </div>
                </div>

                <div>
                  <label className="block mb-1 text-slate-400 font-medium text-[11px] font-mono">4. Depósito Core Fee ($)</label>
                  <div className="relative">
                    <span className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400 font-bold text-xs font-mono">$</span>
                    <input
                      type="number"
                      min={0}
                      step="any"
                      data-field="coreFee"
                      aria-invalid={Boolean(fieldError('coreFee'))}
                      onBlur={() => touchField('coreFee')}
                      value={coreFee}
                      readOnly={Boolean(editingOrder?.financials.coreReceivedAt)}
                      onChange={(e) => {
                        setCoreFee(e.target.value);
                        syncField('coreFee', e.target.value);
                        if (stepError) setStepError(null);
                      }}
                      placeholder="0.00"
                      className="w-full bg-[#070e1c] border border-cyan-500/30 rounded-xl py-2.5 pl-7 pr-2 font-mono text-slate-100 font-bold text-xs focus:outline-none focus:border-cyan-400 focus:ring-1 focus:ring-cyan-400 shadow-inner"
                    />
                    {fieldError('coreFee') && <p className="mt-1 text-[11px] font-semibold text-amber-400">{fieldError('coreFee')}</p>}
                  </div>
                </div>
              </div>

              {/* Total Balance Calculation Bar */}
              <div className="horizon-order-fieldset bg-[#060c1a] p-5 rounded-2xl border border-cyan-500/40 flex flex-col sm:flex-row items-center justify-between gap-3 shadow-[0_0_20px_rgba(6,182,212,0.15)] relative overflow-hidden">
                <div className="flex items-center gap-4 text-xs">
                  <div>
                    <span className="text-slate-400 block text-[10px] uppercase font-mono">Subtotal Bruto:</span>
                    <span className="font-mono font-bold text-slate-100 text-sm">${grossSubtotal.toFixed(2)}</span>
                  </div>
                  <span className="text-slate-600 text-lg font-light">-</span>
                  <div>
                    <span className="text-amber-400 block text-[10px] uppercase font-mono">Anticipo Pagado:</span>
                    <span className="font-mono font-bold text-amber-400 text-sm">${numDown.toFixed(2)}</span>
                  </div>
                  <span className="text-slate-600 text-lg font-light">=</span>
                </div>

                <div className="text-right">
                  <span className="text-[10px] text-emerald-400 uppercase font-bold tracking-wider block font-mono">
                    Saldo Restante al Despachar (Balance Due):
                  </span>
                  <span className="text-xl sm:text-2xl font-black font-mono text-cyan-300 drop-shadow-[0_0_12px_rgba(6,182,212,0.6)]">
                    ${balanceDue.toFixed(2)} <span className="text-xs font-normal text-slate-400">USD</span>
                  </span>
                </div>
              </div>

              {/* Políticas de Entrega y Garantía */}
              <div className="horizon-order-fieldset grid grid-cols-1 sm:grid-cols-2 gap-4 bg-[#050914] p-5 rounded-2xl border border-cyan-500/20 shadow-sm">
                <div>
                  <label className="block mb-1.5 text-slate-300 font-semibold text-xs">Tipo de Entrega / Despacho</label>
                  <div className="grid grid-cols-2 gap-2">
                    <button
                      type="button"
                      onClick={() => {
                        setDeliveryType('retiro_tienda');
                        syncField('deliveryType', 'retiro_tienda');
                      }}
                      className={`py-2.5 px-3 rounded-xl border text-xs font-bold flex items-center justify-center gap-2 transition-all cursor-pointer ${
                        deliveryType === 'retiro_tienda'
                          ? 'bg-emerald-950/40 border-emerald-500 text-emerald-300 shadow-[0_0_12px_rgba(16,185,129,0.25)]'
                          : 'bg-[#070e1c] border-slate-800 text-slate-400 hover:text-slate-200'
                      }`}
                    >
                      <span aria-hidden="true" className="material-symbols-outlined text-[17px]">storefront</span>
                      <span>Retiro en Patio ($0)</span>
                    </button>

                    <button
                      type="button"
                      onClick={() => {
                        setDeliveryType('envio_domicilio');
                        syncField('deliveryType', 'envio_domicilio');
                      }}
                      className={`py-2.5 px-3 rounded-xl border text-xs font-bold flex items-center justify-center gap-2 transition-all cursor-pointer ${
                        deliveryType === 'envio_domicilio'
                          ? 'bg-cyan-950/40 border-cyan-500 text-cyan-300 shadow-[0_0_12px_rgba(6,182,212,0.25)]'
                          : 'bg-[#070e1c] border-slate-800 text-slate-400 hover:text-slate-200'
                      }`}
                    >
                      <span aria-hidden="true" className="material-symbols-outlined text-[17px]">local_shipping</span>
                      <span>Envío a Domicilio</span>
                    </button>
                  </div>
                </div>

                {deliveryType === 'envio_domicilio' && (
                  <div className="sm:col-span-2 order-last">
                    <label className="block mb-1 text-cyan-400 font-semibold text-xs">Dirección de Envío a Domicilio *</label>
                    <div className="grid grid-cols-1 sm:grid-cols-[1fr_130px] gap-2">
                      <input
                        type="text"
                        value={shippingAddress}
                        onChange={(e) => {
                          setShippingAddress(e.target.value);
                          syncField('shippingAddress', e.target.value);
                          if (stepError) setStepError(null);
                        }}
                        placeholder="Calle, número, ciudad, estado"
                        className="w-full bg-[#070e1c] border border-cyan-500/40 rounded-xl p-2.5 text-slate-100 text-xs focus:outline-none focus:border-cyan-400 focus:ring-1 focus:ring-cyan-400 shadow-inner"
                      />
                      <input
                        type="text"
                        value={zipCode}
                        onChange={(e) => {
                          setZipCode(e.target.value);
                          syncField('zipCode', e.target.value);
                        }}
                        placeholder="ZIP"
                        className="w-full bg-[#070e1c] border border-cyan-500/30 rounded-xl p-2.5 text-slate-100 font-mono text-xs focus:outline-none focus:border-cyan-400 focus:ring-1 focus:ring-cyan-400 shadow-inner"
                      />
                    </div>
                    <p className="mt-1 text-[10px] text-slate-400">Esta dirección se almacena junto con la orden y se usa para despacho.</p>
                  </div>
                )}

                <div>
                  <div className="flex items-center justify-between mb-1">
                    <label className="text-slate-300 font-semibold text-xs">
                      Garantía (Auto-asignada según precio)
                    </label>
                    <span className="text-[10px] text-emerald-400 font-mono font-bold">
                      {warrantyDays} Días Activa
                    </span>
                  </div>
                  <div className="rounded-xl border border-cyan-500/20 bg-[#070e1c] px-3.5 py-2 text-xs text-slate-300 flex items-center justify-between">
                    <span className="font-mono font-bold text-emerald-400">{warrantyDays} días</span>
                    <span className="text-slate-500 text-[11px]">calculados por monto de parte</span>
                  </div>
                </div>
              </div>

              {/* Estatus Inicial y Operador Asignado */}
              <div className="horizon-order-fieldset bg-[#050914] p-4 sm:p-5 rounded-2xl border border-cyan-500/20 shadow-sm flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div>
                  <label className="block mb-1 text-slate-400 text-xs font-semibold">
                    {editingOrder ? 'Estatus de la Orden' : 'Estatus Inicial de Apertura'}
                  </label>
                  <div className="rounded-xl border border-cyan-500/40 bg-cyan-950/40 px-3.5 py-2 text-xs font-bold text-cyan-300 font-mono inline-flex items-center gap-2">
                    <span className="w-2 h-2 rounded-full bg-cyan-400 animate-pulse" />
                    <span className="capitalize">{status}</span>
                  </div>
                </div>

                {isSuperAdmin ? (
                  <div className="flex-1 sm:max-w-xs border-t sm:border-t-0 pt-2 sm:pt-0 border-cyan-500/10">
                    <div className="flex items-center justify-between sm:justify-end gap-2 mb-1">
                      <span className="text-[10.5px] text-slate-400 font-mono uppercase tracking-wider">
                        Asesor Asignado (Admin)
                      </span>
                      {isYardSaleToggle && (
                        <span className="px-1.5 py-0.5 rounded text-[9.5px] font-mono font-bold bg-amber-500/20 text-amber-300 border border-amber-500/40">
                          🚜 Venta Yarda
                        </span>
                      )}
                    </div>
                    <div className="relative">
                      <select
                        value={assignedUserId || (usersList.find((u) => u.name === advisor)?.id ?? '')}
                        onChange={(e) => {
                          const uid = Number(e.target.value);
                          const selectedUser = usersList.find((u) => u.id === uid);
                          if (selectedUser) {
                            setAssignedUserId(selectedUser.id);
                            setAdvisor(selectedUser.name);
                            setIsYardSaleToggle(selectedUser.role === 'vendedor_yarda');
                          } else {
                            setAssignedUserId(undefined);
                          }
                        }}
                        className="w-full bg-[#070e1c] border border-cyan-500/40 rounded-xl px-3 py-2 text-xs font-mono font-semibold text-cyan-200 focus:outline-none focus:border-cyan-400"
                      >
                        <option value="">Seleccionar Asesor...</option>
                        {usersList.length > 0 ? (
                          usersList.map((u) => (
                            <option key={u.id} value={u.id}>
                              {u.role === 'vendedor_yarda' ? '🚜 [Yarda] ' : u.role === 'admin' ? '⭐ [Admin] ' : '👤 '}
                              {u.name}
                            </option>
                          ))
                        ) : (
                          <option value={currentUser?.id || ''}>{advisor || defaultAdvisor}</option>
                        )}
                      </select>
                    </div>
                    {isYardSaleToggle && (
                      <p className="text-[10px] text-amber-400/90 font-mono mt-1 text-right">
                        * Exenta de comisión de oficina
                      </p>
                    )}
                    {status === 'pagado' && (
                      <div className="mt-2 pt-2 border-t border-cyan-500/10 flex flex-col items-start sm:items-end gap-1.5">
                        <label className="inline-flex items-center gap-2 cursor-pointer text-xs font-mono font-bold text-amber-900 dark:text-amber-300 bg-amber-50 dark:bg-transparent px-2.5 py-1 rounded-lg border border-amber-300/80 dark:border-transparent hover:bg-amber-100/60 dark:hover:bg-amber-500/10 transition-colors">
                          <input
                            type="checkbox"
                            checked={auctionActiveToggle}
                            onChange={(e) => setAuctionActiveToggle(e.target.checked)}
                            className="rounded border-amber-500/50 text-amber-600 focus:ring-0 accent-amber-500 bg-white dark:bg-[#070e1c] cursor-pointer"
                          />
                          <span aria-hidden="true" className="material-symbols-outlined text-[15px] text-amber-600 dark:text-amber-400">gavel</span>
                          <span>Buscar en Subasta (Copart/IAAI)</span>
                        </label>
                      </div>
                    )}
                  </div>
                ) : (
                  <div className="flex-1 sm:max-w-sm border-t sm:border-t-0 pt-2 sm:pt-0 border-cyan-500/10 sm:text-right">
                    <span className="block text-[10.5px] text-slate-400 font-mono uppercase tracking-wider mb-1">
                      Operador / Asesor Registrado
                    </span>
                    <div className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-[#070e1c] border border-cyan-500/30 text-emerald-400 font-mono font-bold text-xs shadow-[0_0_10px_rgba(16,185,129,0.15)] mb-2">
                      <span aria-hidden="true" className="material-symbols-outlined text-[15px] text-cyan-400">badge</span>
                      <span>{advisor || defaultAdvisor}</span>
                    </div>

                    {yardSellers.length > 0 && (
                      <div className="mt-1 pt-2 border-t border-cyan-500/10 flex flex-col items-start sm:items-end gap-1.5">
                        <label className="inline-flex items-center gap-2 cursor-pointer text-xs font-mono text-amber-300">
                          <input
                            type="checkbox"
                            checked={isYardSaleToggle}
                            onChange={(e) => {
                              const isChecked = e.target.checked;
                              setIsYardSaleToggle(isChecked);
                              if (isChecked && yardSellers.length > 0) {
                                const firstSeller = yardSellers[0];
                                setAssignedUserId(firstSeller.id);
                                setAdvisor(firstSeller.name);
                              } else {
                                setAdvisor(defaultAdvisor);
                                setAssignedUserId(currentUser?.id);
                              }
                            }}
                            className="rounded border-amber-500/40 text-amber-500 focus:ring-0 bg-[#070e1c]"
                          />
                          <span>🚜 Venta originada en Yarda</span>
                        </label>

                        {isYardSaleToggle && (
                          <div className="w-full sm:w-auto mt-1 flex flex-col gap-1 items-start sm:items-end">
                            <select
                              value={assignedUserId || ''}
                              onChange={(e) => {
                                const uid = Number(e.target.value);
                                const seller = yardSellers.find((y) => y.id === uid);
                                if (seller) {
                                  setAssignedUserId(seller.id);
                                  setAdvisor(seller.name);
                                }
                              }}
                              className="bg-[#070e1c] border border-amber-500/40 rounded-lg px-2.5 py-1 text-xs font-mono text-amber-200 focus:outline-none focus:border-amber-400"
                            >
                              <option value="">-- Seleccionar Vendedor de Yarda --</option>
                              {yardSellers.map((y) => (
                                <option key={y.id} value={y.id}>
                                  🚜 {y.name}
                                </option>
                              ))}
                            </select>
                            <span className="text-[10px] text-amber-400/80 font-mono">
                              * No suma a comisión de oficina
                            </span>
                          </div>
                        )}
                      </div>
                    )}

                    {status === 'pagado' && (
                      <div className="mt-2 pt-2 border-t border-cyan-500/10 flex flex-col items-start sm:items-end gap-1.5">
                        <label className="inline-flex items-center gap-2 cursor-pointer text-xs font-mono font-bold text-amber-900 dark:text-amber-300 bg-amber-50 dark:bg-transparent px-2.5 py-1 rounded-lg border border-amber-300/80 dark:border-transparent hover:bg-amber-100/60 dark:hover:bg-amber-500/10 transition-colors">
                          <input
                            type="checkbox"
                            checked={auctionActiveToggle}
                            onChange={(e) => setAuctionActiveToggle(e.target.checked)}
                            className="rounded border-amber-500/50 text-amber-600 focus:ring-0 accent-amber-500 bg-white dark:bg-[#070e1c] cursor-pointer"
                          />
                          <span aria-hidden="true" className="material-symbols-outlined text-[15px] text-amber-600 dark:text-amber-400">gavel</span>
                          <span>Buscar en Subasta (Copart/IAAI)</span>
                        </label>
                      </div>
                    )}
                  </div>
                )}
              </div>

              {/* Fecha de Entrega Física (Solo Órdenes Entregadas) */}
              {editingOrder && (editingOrder.status === 'entregado' || status === 'entregado') && (
                <div className="bg-[#050914] p-4 rounded-2xl border border-amber-500/30 shadow-sm flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                  <div>
                    <div className="flex items-center gap-1.5 text-amber-400 font-mono text-[11px] font-bold uppercase tracking-wider mb-1">
                      <span aria-hidden="true" className="material-symbols-outlined text-[16px]">local_shipping</span>
                      <span>Fecha de Entrega Física Registrada</span>
                    </div>
                    <div className="text-xs font-mono text-slate-200">
                      {deliveredAtDate || editingOrder.deliveredAt
                        ? new Date(deliveredAtDate || editingOrder.deliveredAt!).toLocaleString('es-ES')
                        : 'No asignada'}
                    </div>
                  </div>

                  <div>
                    <span className="text-xs text-slate-400">La fecha se modifica desde el detalle de la orden, por un administrador.</span>
                  </div>
                </div>
              )}

              {/* Resumen Final de la Orden */}
              <div className="bg-[#070e1c] border border-cyan-500/30 rounded-2xl p-4 flex items-center justify-between text-xs shadow-inner">
                <div className="flex items-center gap-3">
                  <div className="w-9 h-9 rounded-xl bg-cyan-500/15 text-cyan-400 flex items-center justify-center border border-cyan-500/30 shrink-0">
                    <span aria-hidden="true" className="material-symbols-outlined text-[19px]">verified</span>
                  </div>
                  <div>
                    <div className="text-slate-100 font-bold">{customerName || 'Cliente'} — {vehicleMake} {vehicleModel} {vehicleYear}</div>
                    <div className="text-[11px] text-slate-400">{mainPart} • Garantía {warrantyDays} días • {deliveryType === 'retiro_tienda' ? 'Retiro en Patio' : 'Envío a Domicilio'}</div>
                  </div>
                </div>
                <div className="text-right">
                  <span className="text-[10px] text-slate-400 uppercase font-mono block">Total a Pagar</span>
                  <span className="text-base font-bold font-mono text-emerald-400">${grossSubtotal.toFixed(2)}</span>
                </div>
              </div>
            </div>
          )}

          {/* STEPPER FOOTER CONTROLS */}
          <div className="pt-3 border-t border-cyan-500/20 flex items-center justify-between gap-2.5 bg-[#0a1022]/95 backdrop-blur-md -mx-3.5 -mb-3.5 sm:-mx-5 sm:-mb-5 p-3 sm:p-3.5 rounded-b-3xl sticky bottom-0 z-20 shrink-0">
            <div>
              {currentStep > 1 ? (
                <button
                  type="button"
                  onClick={handlePrev}
                  className="px-3.5 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 font-bold text-xs flex items-center gap-1.5 transition-all cursor-pointer active:scale-95 border border-slate-700"
                >
                  <span aria-hidden="true" className="material-symbols-outlined text-[15px]">arrow_back</span>
                  <span>Anterior</span>
                </button>
              ) : (
                <button
                  type="button"
                  onClick={handleRequestClose}
                  className="px-3.5 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-400 hover:text-white transition-colors cursor-pointer text-xs font-semibold"
                >
                  Cancelar
                </button>
              )}
            </div>

            <div className="flex items-center gap-2">
              <span className="text-[10.5px] text-slate-500 hidden sm:inline font-mono">
                Paso {currentStep} de 3
              </span>

              {currentStep < 3 ? (
                <button
                  type="button"
                  onClick={validateAndNext}
                  className="px-4 py-2 rounded-xl bg-gradient-to-r from-cyan-500 to-blue-600 hover:from-cyan-400 hover:to-blue-500 text-slate-950 font-black transition-all shadow-[0_0_15px_rgba(6,182,212,0.35)] cursor-pointer active:scale-95 flex items-center gap-1.5 text-xs"
                >
                  <span>Siguiente Paso</span>
                  <span aria-hidden="true" className="material-symbols-outlined text-[15px]">arrow_forward</span>
                </button>
              ) : (
                <button
                  type="button"
                  onClick={handleSubmit}
                  disabled={isSaving}
                  className="px-5 py-2 rounded-xl bg-gradient-to-r from-emerald-500 to-teal-500 hover:from-emerald-400 hover:to-teal-400 text-slate-950 font-black transition-all shadow-[0_0_20px_rgba(16,185,129,0.4)] cursor-pointer active:scale-95 flex items-center gap-1.5 text-xs"
                >
                  <span aria-hidden="true" className="material-symbols-outlined text-[16px]">check_circle</span>
                  <span>{isSaving ? 'Guardando…' : editingOrder ? 'Guardar Cambios' : 'Guardar y Aperturar'}</span>
                </button>
              )}
            </div>
          </div>
        </form>
          </div>

          <aside aria-label="Resumen de la orden" className="hidden w-[320px] shrink-0 flex-col gap-3 overflow-y-auto border-l border-cyan-500/20 bg-[#050914]/60 p-4 xl:flex">
            <p className="text-[10px] font-mono font-bold uppercase tracking-wider text-slate-500">Resumen de la orden</p>
            <div className="rounded-2xl border border-cyan-500/20 bg-[#070e1c] p-3.5">
              <p className="text-[10px] font-mono font-bold uppercase tracking-wider text-slate-500">Vehículo</p>
              <p className="mt-1 text-xs font-bold text-slate-100">
                {vehicleYear || '—'} {vehicleMake || 'Marca'} {vehicleModel || 'Modelo'}
              </p>
              <p className="mt-0.5 text-[11px] text-slate-400">{vehicleVIN ? `VIN ${vehicleVIN}` : 'VIN pendiente'}</p>
            </div>
            <div className="rounded-2xl border border-cyan-500/20 bg-[#070e1c] p-3.5">
              <p className="text-[10px] font-mono font-bold uppercase tracking-wider text-slate-500">Pieza y cliente</p>
              <p className="mt-1 text-xs font-bold text-slate-100">{mainPart || 'Pieza pendiente'}</p>
              <p className="mt-0.5 text-[11px] text-slate-400">{customerName || 'Cliente pendiente'}</p>
              <p className="text-[11px] text-slate-500">{stockNumber ? `Stock ${stockNumber}` : 'Stock pendiente'}</p>
            </div>
            <div className="rounded-2xl border border-cyan-500/20 bg-[#070e1c] p-3.5">
              <p className="text-[10px] font-mono font-bold uppercase tracking-wider text-slate-500">Liquidación</p>
              <div className="mt-2 space-y-1.5 text-[11px]">
                <div className="flex justify-between gap-2"><span className="text-slate-400">Subtotal</span><span className="font-mono font-bold text-slate-100">${grossSubtotal.toFixed(2)}</span></div>
                <div className="flex justify-between gap-2"><span className="text-slate-400">Anticipo</span><span className="font-mono font-bold text-emerald-300">${numDown.toFixed(2)}</span></div>
                <div className="flex justify-between gap-2 border-t border-cyan-500/15 pt-1.5"><span className="font-bold text-slate-200">Saldo</span><span className="font-mono font-bold text-amber-300">${balanceDue.toFixed(2)}</span></div>
              </div>
              <p className="mt-2 text-[10px] text-slate-500">{deliveryType === 'retiro_tienda' ? 'Retiro en patio' : 'Envío a domicilio'} · Garantía {warrantyDays} días</p>
            </div>
            <div className="mt-auto rounded-xl border border-cyan-500/20 bg-[#070e1c] p-3">
              <p className="flex items-center gap-1.5 text-[10px] font-bold uppercase tracking-wider text-slate-400">
                <span aria-hidden="true" className="material-symbols-outlined text-[14px]">save</span>
                Borrador
              </p>
              <p className="mt-1 text-[11px] font-semibold text-slate-200">
                {lastDraftSavedAt && hasEnteredData
                  ? `Guardado hace ${Math.max(0, Math.round((clockNow - lastDraftSavedAt) / 1000))} s`
                  : 'Se guarda automáticamente al escribir'}
              </p>
            </div>
          </aside>
        </div>
      </div>

    </div>
  );
};

export const NewOrderModal: React.FC<NewOrderModalProps> = (props) => {
  if (!props.isOpen) return null;
  return (
    <ModalErrorBoundary>
      <NewOrderModalContent {...props} />
    </ModalErrorBoundary>
  );
};
