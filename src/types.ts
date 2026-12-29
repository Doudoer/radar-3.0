import type { Preparation } from './utils/orderPreparation';

export type NavScreen = 
  | 'mi_trabajo'
  | 'calendario_entregas'
  | 'dashboard'
  | 'ordenes'
  | 'clientes'
  | 'reclamos'
  | 'reembolsos'
  | 'inventario'
  | 'mis_operaciones'
  | 'relacion_semanal'
  | 'sistema'
  | 'usuarios'
  | 'order-detail'
  | 'taller'
  | 'crm'
  | 'finanzas'
  | 'configuracion'
  | 'ayuda'
  | 'directorio'
  | 'piezas'
  | 'hold'
  | 'perfil'
  | 'llamadas'
  | 'solicitudes_web'
  | 'landing'
  | 'interchange';

// Catálogo Exhaustivo de Estatus en RADAR (13 Estatus)
export type OrderStatus = 
  | 'cotizacion'
  | 'espera_confirmacion'
  | 'pagado'
  | 'en_preparacion'
  | 'listo_despacho'
  | 'listo_retiro'
  | 'en_camino'
  | 'entregado'
  | 'reclamo'
  | 'cancelado'
  | 'solicitud_reembolso'
  | 'reembolsado'
  | 'archivado'
  // Compatibilidad con vistas previas
  | 'en_diagnostico'
  | 'en_reparacion'
  | 'listo_pago'
  | 'detenido_pieza'
  | 'en_proceso'
  | 'facturado'
  | 'pendiente_aprobacion';

// Vistas Segmentadas para Alivio de Carga
export type OrderSegmentView = 
  | 'active'
  | 'ready_pickup'
  | 'expired_warranty'
  | 'cancelled'
  | 'refunds'
  | 'archived'
  | 'auction';

export interface Vehicle {
  vin: string;
  plate: string;
  make: string;
  model: string;
  year: number;
  trim?: string;
  mileage: string;
  color: string;
  colorHex?: string;
  imageUrl?: string;
  transmission?: string;
}

export interface Customer {
  id: string;
  first_name?: string;
  last_name?: string;
  name: string;
  company?: string;
  type: 'Particular' | 'Empresa' | 'Flota Mantenimiento' | 'VIP' | 'Taller Mecánico';
  email: string;
  emails?: string[];
  phone: string;
  phones?: string[];
  whatsapp?: string;
  location: string;
  initials: string;
  address_shipping?: string;
  shippingAddress?: string;
  zip_code?: string;
  language?: 'es' | 'en';
  notes?: string;
  createdAt?: string;
  deleted_at?: string | null;
}

export interface OrderItem {
  id: string;
  description: string;
  quantity: number;
  unitPrice: number;
}

export type CoreStatus = 
  | 'entregado_tienda'
  | 'deposito_pendiente'
  | 'no_aplica'
  | 'devuelto_reembolsado';

export type AuctionHouse = 'Copart' | 'IAAI' | 'Otra';

export interface AuctionLink {
  id: string;
  url: string;
  auctionHouse?: AuctionHouse;
  auctionDate?: string;
  hasBuyNow?: boolean;
  buyNowPrice?: number;
  notes?: string;
  createdAt?: string;
}

export interface Order {
  version?: number;
  inventoryPartId?: string | number;
  inventoryAvailability?: InventoryAvailability;
  idempotencyKey?: string;
  id: string; // e.g. "ORD-2026-0142" o "ORD-516560"
  code: string;
  createdAt: string;
  createdAtIso?: string;
  paidAtIso?: string;
  claimLoggedAt?: string;
  advisor: string;
  advisorRole?: string;
  isYardSale?: boolean;
  userId?: number;
  status: OrderStatus;
  mainPart: string;
  productSpecs?: string;
  stockNumber?: string;
  customer: Customer;
  customerLanguage?: 'es' | 'en';
  vehicle: Vehicle;
  workflowStep: number; // 1 to 4
  financials: {
    partPrice?: number;
    baseMSRP?: number;
    downPayment?: number;
    advancePayment?: number;
    deliveryFee?: number;
    coreFee?: number;
    coreReceivedAt?: string;
    coreReceivedAmount?: number;
    accessories?: number;
    discount?: number;
    subtotal: number;
    tax?: number;
    total: number;
    balanceDue?: number;
  };
  deliveryType?: 'retiro_tienda' | 'envio_domicilio';
  
  // Garantía y SLA
  warrantyDays?: number; // 30, 60, 90
  deliveredAt?: string; // Fecha de entrega física
  warrantyStarted?: boolean;
  warrantyTerms?: import('./utils/aftersales').WarrantyTerms | null;
  warranty?: {
    planType: string;
    duration: string;
    coverageItems: { title: string; subtitle: string }[];
  };
  
  // Subasta y Cotización de Lotes
  auctionActive?: boolean;
  auctionLinks?: AuctionLink[];

  // Flujo Call Center (4 Etapas Secuenciales)
  termsAttachment?: string; // Comprobante captura de Términos
  callDetail?: string; // Resumen llamada de voz de acuse
  callConfirmed?: boolean;
  termsAckAttachment?: string; // Captura comprobante acuse
  scheduledPickupAt?: string; // Fecha/hora programada de entrega o retiro
  promisedDeliveryFrom?: string;
  promisedDeliveryDate?: string;
  promisedDeliverySource?: 'calculated' | 'manual';
  promisedDeliveryUpdatedAt?: string;
  promisedDeliveryUpdatedBy?: number;
  promisedDeliveryNote?: string;
  appointmentStatus?: 'unscheduled' | 'pending_confirmation' | 'confirmed' | 'completed' | 'cancelled';
  appointmentDate?: string;
  appointmentTime?: string;
  appointmentConfirmedAt?: string;
  appointmentConfirmedBy?: number;
  appointmentChangeReason?: string;
  appointmentReminderStatus?: 'pending' | 'sent' | 'failed' | 'skipped' | null;
  appointmentReminderSentAt?: string;
  appointmentReminderLastError?: string;
  deliveryPromise?: {
    state: 'overdue' | 'today' | 'upcoming' | 'none';
    label: string;
    from?: string;
    date?: string;
    daysLeft?: number;
  };
  preparation?: Preparation | null;
  yardPieceReady?: boolean;
  yardPieceReadyAt?: string;
  yardPieceReadyBy?: number;
  yardPieceReadyAckAt?: string;
  yardPieceReadyAckBy?: number;
  yardPieceUnavailable?: boolean;
  yardPieceUnavailableAt?: string;
  yardPieceUnavailableBy?: number;
  yardPieceUnavailableReason?: string;
  claimPieceReady?: boolean;
  claimPieceReadyAt?: string;
  downpaymentVerified?: boolean;
  downpaymentVerifiedAt?: string;
  downpaymentVerifiedBy?: number;
  pickupExtensionReason?: string; // Prórroga
  coreStatus?: CoreStatus;
  checklistDelivered?: boolean;
  checklistInvoice?: boolean;

  // Notificaciones y Seguridad
  saleNotified?: boolean; // Regla de disparo único por Wasender
  claimReason?: string;
  notes?: string;

  // Compatibilidad e Imágenes de Referencia para Patio/Yarda
  yardCompatibility?: YardCompatibility | null;
  // Fotos de evidencia subidas por el operador al confirmar pieza lista (ventas / reclamos)
  yardReadyPhotos?: string[];
  claimReadyPhotos?: string[];
}

export type OrderHistoryEventType =
  | 'order_cancelled'
  | 'claim_requested'
  | 'refund_completed'
  | 'yard_unavailable'
  | 'yard_ready'
  | 'yard_ready_admin';

export interface OrderHistoryEvent {
  id: string;
  type: OrderHistoryEventType;
  title: string;
  occurredAt: string;
  actorName?: string;
  reason?: string;
  detail?: string;
  reference?: string;
  amount?: number;
  paymentMethod?: string;
  photos?: string[];
}

export interface OrderHistoryResponse {
  orderId: number;
  events: OrderHistoryEvent[];
}

export interface CompatibleVehicleItem {
  id?: string;
  make: string;
  model: string;
  yearFrom: number;
  yearTo: number;
  notes?: string;
}

export interface YardCompatibility {
  compatibilityList?: string;
  compatibleVehicles?: CompatibleVehicleItem[];
  referenceImages?: string[];
  updatedAt?: string;
  updatedBy?: number | string;
}

// Sugerencias de interchange derivadas del historial de ventas + compatibilidad de yarda
export interface InterchangeSuggestionVehicle {
  make: string;
  model: string;
  yearFrom: number | null;
  yearTo: number | null;
  saleCount: number;
  yardConfirmed: boolean;
}

export interface InterchangeSuggestions {
  partType: string;
  groupLabel: string | null;
  confidence: 'alta' | 'media' | null;
  historyCount: number;
  vehicles: InterchangeSuggestionVehicle[];
}

// Curaduría manual de interchange (vista admin "Interchange")
export type InterchangeCurationFilter = 'all' | 'pending' | 'captured';

export interface InterchangeCurationVehicle extends CompatibleVehicleItem {
  id?: string;
}

export interface InterchangeCurationRow {
  id: string;
  code: string;
  status: string;
  year: number | null;
  make: string;
  model: string;
  trim: string;
  partType: string;
  productSpecs: string;
  captured: boolean;
  vehicleCount: number;
  updatedAt: string | null;
}

export interface InterchangeCurationCounts {
  total: number;
  captured: number;
}

export interface InterchangeCurationList {
  orders: InterchangeCurationRow[];
  counts: InterchangeCurationCounts;
  nextOffset: number | null;
}

export interface InterchangeCurationDetail {
  id: string;
  code: string;
  status: string;
  createdAt: string | null;
  vehicle: {
    vin: string;
    engineDigit: { digit: string; position: number; family: string } | null;
    year: number | null;
    make: string;
    model: string;
    trim: string;
    color: string;
    mileage: string;
    transmission: string;
  };
  part: {
    type: string;
    specs: string;
    description: string;
    stockNumber: string;
  };
  entry: {
    compatibleVehicles: CompatibleVehicleItem[];
    updatedAt: string | null;
  } | null;
  captured: boolean;
}

export interface SLAMetric {
  id: string;
  name: string;
  status: 'healthy' | 'attention' | 'overdue';
  statusLabel: string;
  value: string;
  target?: string;
}

export interface ActivityItem {
  id: string;
  title: string;
  highlightText?: string;
  description: string;
  timeAgo: string;
  type: 'invoice' | 'workshop' | 'lead' | 'alert' | 'otp' | 'status_change';
  icon: string;
  orderCode?: string;
}

export interface PrefillOrderData {
  customerId?: number;
  inventoryPartId?: string | number;
  make?: string;
  model?: string;
  year?: number;
  vin?: string;
  mainPart?: string;
  productSpecs?: string;
  stockNumber?: string;
  partPrice?: number;
  warrantyDays?: number;
  dealerName?: string;
  dealerPhone?: string;
  dealerLocation?: string;
  notes?: string;
  customerName?: string;
  customerPhone?: string;
  customerEmail?: string;
  customerType?: 'Particular' | 'Empresa' | 'Flota Mantenimiento' | 'VIP' | 'Taller Mecánico';
  customerAddress?: string;
  customerZipCode?: string;
  customerLanguage?: 'es' | 'en';
}

// Sub-módulo de Reclamos y Garantías (/claims)
export type ClaimStatus = 'Pending' | 'In Process' | 'Resolved' | 'Denied';

export interface ClaimCall {
  id: string;
  claimId: string;
  callNumber: number;
  callerName: string;
  callerPhone: string;
  attendedBy: string;
  conversationSummary: string;
  createdAt: string;
  whatsappDispatched: boolean;
  whatsappMessage?: string;
}

export interface Claim {
  id: string; // e.g. "REC-2026-089"
  orderId: string;
  orderCode: string;
  customerName: string;
  customerPhone: string;
  customerEmail?: string;
  vehicle: string; // e.g. "2023 Audi Q5 Sportback"
  vin?: string;
  mainPart: string;
  partSpecs?: string;
  claimReason: string;
  type: string; // e.g. "Garantía Tren Motriz", "Defecto de Pieza", "Daño en Transporte"
  priority: 'Alta' | 'Media' | 'Baja';
  status: ClaimStatus;
  stage?: string;
  nextReviewDate?: string;
  evidenceFiles?: string[];
  assignedUserId?: number | null;
  previousOrderStatus: OrderStatus;
  advisor: string;
  createdAt: string;
  resolvedAt?: string;
  resolutionNotes?: string;
  calls: ClaimCall[];
  callCount: number;
  warrantyDays?: number;
  supplierName?: string;
  stockNumber?: string;
  refundRequested?: boolean;
}

export interface RefundRequest {
  reviewStage?: string;
  refundScope?: 'purchase' | 'core';
  advisorName?: string;
  requestedByName?: string;
  id: string; // e.g. "REF-2026-0012"
  orderId: string;
  orderCode: string;
  customerName: string;
  customerPhone?: string;
  vehicle: string;
  part: string;
  reason: string;
  amount: number;
  amountType: 'downpayment' | 'total' | 'custom';
  paymentMethod: 'Zelle' | 'CashApp' | 'Efectivo';
  paymentDetails: string;
  status: 'pending' | 'completed' | 'cancelled';
  createdAt: string;
  completedAt?: string;
  completedBy?: string;
}

export interface InventoryPart {
  price?: number;
  cost?: number;
  id: string;
  year: string;
  brand: string;
  model: string;
  partType: string; // 'Motor' | 'Transmisión'
  vin?: string;
  palletNumber?: string;
  engineSpecs?: string; // Litraje para Motor (ej: "1.5L", "5.3L V8") o Tracción para Transmisión (ej: "4x4", "4x2", "FWD", "AWD", "RWD")
  status?: string;
  notes?: string;
  yearFrom?: string; // Rango compatible desde (opcional)
  yearTo?: string;   // Rango compatible hasta (opcional)
  isExactYearOnly?: boolean; // Solo compatible con el año de fabricación
  createdAt?: string;
  updatedAt?: string;
  soldAt?: string | null; // Fecha y hora en que la pieza fue vendida / salió de disponibles
}

export interface InventoryCandidate {
  part: Omit<InventoryPart, 'cost'>;
  level: 'matching' | 'possible';
  reasons: string[];
  pendingChecks: string[];
}

export interface InventoryAvailability {
  state: 'linked' | 'available' | 'possible' | 'reserved' | 'none' | 'incomplete';
  availableCount: number;
  candidates: InventoryCandidate[];
  linkedPart?: Omit<InventoryPart, 'cost'>;
}

// Seguimiento Post-Entrega (Garantía Temprana 14 Días)
export type FollowupContactChannel = 'call' | 'whatsapp' | 'sms';
export type FollowupCallResult =
  | 'answered'
  | 'no_answer'
  | 'busy'
  | 'wrong_number'
  | 'sms_sent'
  | 'sms_replied'
  | 'sms_no_reply';
export type FollowupContactResult = FollowupCallResult;
export type FollowupPartStatus = 'not_installed' | 'in_process' | 'installed_ok' | 'has_issues' | 'defect_claim';

export interface OrderDeliveryFollowup {
  id: string; // e.g. "FOL-1"
  orderId: string;
  operatorName: string;
  contactChannel?: FollowupContactChannel;
  callResult: FollowupCallResult;
  partStatus: FollowupPartStatus;
  warrantyWarningGiven: boolean;
  promisedInstallDate?: string | null;
  notes: string;
  createdAt: string;
}

// Solicitudes recibidas desde el sitio público (web_requests)
export type WebRequestType = 'part_lookup' | 'cart_reservation' | 'yard_pull';
export type WebRequestStatus = 'nueva' | 'contactada' | 'cotizada' | 'convertida' | 'cerrada';

export interface WebRequestItem {
  partId?: string;
  name: string;
  oem?: string;
  quantity: number;
  unitPrice?: number;
}

export interface WebRequestRecord {
  id: number;
  code: string;
  type: WebRequestType;
  customerName: string;
  customerPhone: string;
  customerEmail: string | null;
  vehicle: string | null;
  part: string | null;
  vin: string | null;
  oem: string | null;
  fulfillment: string | null;
  shippingAddress: string | null;
  donorInfo: string | null;
  message: string | null;
  items: WebRequestItem[];
  status: WebRequestStatus;
  adminNotes: string | null;
  assignedUserId: number | null;
  orderId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface WebRequestCounts {
  nueva: number;
  contactada: number;
  cotizada: number;
  convertida: number;
  cerrada: number;
  total: number;
}

export interface PendingFollowupItem {
  orderId: string;
  orderCode: string;
  advisor: string;
  customerName: string;
  customerPhone: string;
  customerLanguage?: 'es' | 'en';
  vehicle: string;
  mainPart: string;
  deliveredAt: string;
  daysSinceDelivery: number;
  currentMilestone: 'dia_3' | 'dia_7' | 'dia_14' | 'seguimiento_extra';
  milestoneLabel: string;
  urgency: 'atrasada' | 'hoy' | 'proxima';
  lastFollowup?: OrderDeliveryFollowup | null;
  totalCalls: number;
}
