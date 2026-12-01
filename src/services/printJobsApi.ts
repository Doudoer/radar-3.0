import { apiFetch } from './apiFetch';
import type { InventoryPart, Order } from '../types';

export type PrintJobStatus = 'pending' | 'printing' | 'printed' | 'error';

export interface PrintJob {
  id: number;
  order_id: number | null;
  order_code?: string | null;
  pieza: string;
  vin: string | null;
  ubicacion: string | null;
  qr_data: string | null;
  status: PrintJobStatus;
  error_msg: string | null;
  created_by: number | null;
  created_by_name?: string | null;
  created_at: string;
  printed_at: string | null;
}

export interface PrintJobCounts {
  pending: number;
  printing: number;
  printed: number;
  error: number;
}

export interface CreatePrintJobPayload {
  order_id?: number | null;
  pieza: string;
  vin?: string | null;
  ubicacion?: string | null;
  qr_data?: string | null;
}

export interface PrintJobsListResponse {
  jobs: PrintJob[];
  counts: PrintJobCounts;
}

export interface PrinterConfigStatus {
  configured: boolean;
  source: 'database' | 'env' | 'none';
  maskedToken: string | null;
  tokenLength: number;
  updatedAt: string | null;
  token?: string;
}

const parseErrorMessage = async (response: Response, fallback: string): Promise<string> => {
  const data = await response.json().catch(() => null);
  if (data && typeof data.message === 'string' && data.message.trim()) {
    return data.message.trim();
  }
  return fallback;
};

export interface ThermalLabelSpec {
  year: string;
  brand: string;
  model: string;
  vehicle: string;
  partType: string;
  engineSize: string;
  transmissionType: string;
  vin: string;
  ubicacion: string;
  notes: string;
}

const normalizePartType = (raw?: string | null): string => {
  const clean = String(raw || '').trim();
  const lower = clean.toLowerCase();
  if (lower.includes('transm')) return 'Transmisión';
  if (lower.includes('motor') || lower.includes('engine')) return 'Motor';
  return clean || 'Motor';
};

export const detectTransmissionMode = (...sources: Array<string | null | undefined>): string => {
  const combined = sources
    .map((s) => String(s || '').trim())
    .filter(Boolean)
    .join(' ');
  if (!combined) return '';
  if (/\b(MT|M\/T|MANUAL|EST[AÁ]NDAR|STANDARD)\b/i.test(combined)) return 'MT';
  if (/\b(AT|A\/T|AUT(?:OM[AÁ]TICA|OMATIC)?|AUTO|CVT|DCT)\b/i.test(combined)) return 'AT';
  return '';
};

export const extractEngineSize = (...sources: Array<string | null | undefined>): string => {
  const combined = sources
    .map((s) => String(s || '').trim())
    .filter(Boolean)
    .join(' ');
  if (!combined) return '';
  const match = combined.match(/\b(\d\.\d\s*L(?:\s*(?:V\d+|I\d+|H\d+|TURBO|ECOBOOST|TDI|HEMI|DOHC|SOHC|HYBRID))?)\b/i);
  return match ? match[1].replace(/\s+/g, ' ').trim() : '';
};

export const parseThermalLabelSpec = (input: {
  pieza?: string | null;
  vin?: string | null;
  ubicacion?: string | null;
  qr_data?: string | null;
}): ThermalLabelSpec => {
  let meta: Record<string, unknown> = {};
  const raw = String(input.qr_data || '').trim();
  if (raw) {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        meta = parsed as Record<string, unknown>;
      }
    } catch {
      // ignore non-JSON metadata
    }
  }

  const str = (key: string) => String(meta[key] ?? '').trim();
  const year = str('year');
  const brand = str('brand');
  const model = str('model');
  const vehicleFromParts = [year, brand, model].filter(Boolean).join(' ');
  const vehicle = str('vehicle') || vehicleFromParts || String(input.pieza || 'Sin descripción').trim();
  const partType = normalizePartType(str('partType') || String(input.pieza || ''));
  const isTransmission = partType.toLowerCase().includes('transm');
  const engineSize = str('engineSize') || (!isTransmission ? extractEngineSize(str('engineSpecs'), input.pieza) : '');
  const transmissionType =
    str('transmissionType') ||
    (isTransmission ? detectTransmissionMode(str('engineSpecs'), str('notes'), input.pieza) || str('engineSpecs') : '');
  const vin = String(input.vin || str('vin') || '').trim();
  const ubicacion = String(input.ubicacion || str('ubicacion') || '').trim();
  const notes = str('notes');

  return {
    year,
    brand,
    model,
    vehicle,
    partType,
    engineSize,
    transmissionType,
    vin,
    ubicacion,
    notes,
  };
};

export const serializeThermalLabelSpec = (spec: ThermalLabelSpec): string => {
  const payload: Record<string, string> = {
    format: 'label_v2',
  };
  if (spec.year) payload.year = spec.year;
  if (spec.brand) payload.brand = spec.brand;
  if (spec.model) payload.model = spec.model;
  if (spec.vehicle) payload.vehicle = spec.vehicle;
  if (spec.partType) payload.partType = spec.partType;
  if (spec.engineSize) payload.engineSize = spec.engineSize;
  if (spec.transmissionType) payload.transmissionType = spec.transmissionType;
  if (spec.vin) payload.vin = spec.vin;
  if (spec.ubicacion) payload.ubicacion = spec.ubicacion;
  if (spec.notes) payload.notes = spec.notes.slice(0, 600);
  return JSON.stringify(payload).slice(0, 1950);
};

export const buildOrderPrintPayload = (order: Order): CreatePrintJobPayload => {
  const numericOrderId = Number(order.id);
  const orderId = Number.isInteger(numericOrderId) && numericOrderId > 0 ? numericOrderId : null;
  const linked = order.inventoryAvailability?.linkedPart;
  const year = String(order.vehicle?.year || linked?.year || '').trim();
  const brand = String(order.vehicle?.make || linked?.brand || '').trim();
  const model = String(order.vehicle?.model || linked?.model || '').trim();
  const vehicleSummary = [year, brand, model].filter(Boolean).join(' ');
  const mainPart = String(order.mainPart || linked?.partType || 'Pieza').trim();
  const partType = normalizePartType(linked?.partType || mainPart);
  const isTransmission = partType.toLowerCase().includes('transm');
  const engineSize = !isTransmission
    ? (linked?.engineSpecs?.trim() || extractEngineSize(order.vehicle?.trim, order.notes, mainPart))
    : '';
  const transmissionType = isTransmission
    ? (detectTransmissionMode(order.vehicle?.transmission, linked?.engineSpecs, order.notes, mainPart) ||
      String(order.vehicle?.transmission || linked?.engineSpecs || '').trim())
    : '';
  const pieza = (vehicleSummary ? `${partType} · ${vehicleSummary}` : mainPart).slice(0, 150);
  const vin = (order.vehicle?.vin || linked?.vin || '').trim().slice(0, 50) || null;
  const rawLocation =
    linked?.palletNumber ||
    order.stockNumber ||
    order.code ||
    '';
  const ubicacion = rawLocation.trim() ? rawLocation.trim().slice(0, 50) : null;
  const notes = String(order.notes || linked?.notes || '').trim().slice(0, 600);

  const labelMeta: Record<string, string> = {
    format: 'label_v2',
    orderId: String(order.id),
    code: String(order.code || ''),
    year,
    brand,
    model,
    vehicle: vehicleSummary || mainPart,
    partType,
  };
  if (engineSize) labelMeta.engineSize = engineSize;
  if (transmissionType) labelMeta.transmissionType = transmissionType;
  if (vin) labelMeta.vin = vin;
  if (ubicacion) labelMeta.ubicacion = ubicacion;
  if (notes) labelMeta.notes = notes;

  return {
    order_id: orderId,
    pieza,
    vin,
    ubicacion,
    qr_data: JSON.stringify(labelMeta).slice(0, 1950),
  };
};

export const buildInventoryPrintPayload = (part: InventoryPart): CreatePrintJobPayload => {
  const year = String(part.year || '').trim();
  const brand = String(part.brand || '').trim();
  const model = String(part.model || '').trim();
  const vehicle = [year, brand, model].filter(Boolean).join(' ');
  const partType = normalizePartType(part.partType);
  const isTransmission = partType.toLowerCase().includes('transm');
  const rawSpecs = String(part.engineSpecs || '').trim();
  const engineSize = !isTransmission ? rawSpecs : '';
  const detectedTrans = isTransmission ? detectTransmissionMode(rawSpecs, part.notes) : '';
  const transmissionType = isTransmission ? (detectedTrans || rawSpecs) : '';
  const pieza = [partType, vehicle, rawSpecs]
    .filter(Boolean)
    .join(' ')
    .slice(0, 150) || `Pieza #${part.id}`;
  const vin = part.vin ? part.vin.trim().slice(0, 50) : null;
  const ubicacion = part.palletNumber?.trim() ? part.palletNumber.trim().slice(0, 50) : null;
  const notes = String(part.notes || '').trim().slice(0, 600);

  const labelMeta: Record<string, string> = {
    format: 'label_v2',
    inventoryPartId: String(part.id),
    year,
    brand,
    model,
    vehicle: vehicle || `Pieza #${part.id}`,
    partType,
  };
  if (engineSize) labelMeta.engineSize = engineSize;
  if (transmissionType) labelMeta.transmissionType = transmissionType;
  if (rawSpecs) labelMeta.engineSpecs = rawSpecs;
  if (vin) labelMeta.vin = vin;
  if (ubicacion) labelMeta.ubicacion = ubicacion;
  if (notes) labelMeta.notes = notes;

  return {
    order_id: null,
    pieza,
    vin,
    ubicacion,
    qr_data: JSON.stringify(labelMeta).slice(0, 1950),
  };
};

export const printJobsApi = {
  async create(payload: CreatePrintJobPayload): Promise<PrintJob> {
    const response = await apiFetch('/print-jobs', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    if (!response.ok) {
      throw new Error(await parseErrorMessage(response, 'No se pudo enviar la etiqueta a la cola de impresión.'));
    }
    const data = (await response.json()) as { job: PrintJob };
    return data.job;
  },

  async list(params: { limit?: number; orderId?: number | null; status?: PrintJobStatus } = {}): Promise<PrintJobsListResponse> {
    const query = new URLSearchParams();
    if (params.limit) query.set('limit', String(params.limit));
    if (params.orderId) query.set('order_id', String(params.orderId));
    if (params.status) query.set('status', params.status);
    const suffix = query.toString() ? `?${query.toString()}` : '';
    const response = await apiFetch(`/print-jobs${suffix}`);
    if (!response.ok) {
      throw new Error(await parseErrorMessage(response, 'No se pudo consultar la cola de impresión.'));
    }
    return (await response.json()) as PrintJobsListResponse;
  },

  async getConfig(): Promise<PrinterConfigStatus> {
    const response = await apiFetch('/print-jobs/config');
    if (!response.ok) {
      throw new Error(await parseErrorMessage(response, 'No se pudo consultar la configuración de la impresora.'));
    }
    return (await response.json()) as PrinterConfigStatus;
  },

  async saveConfig(input: { token?: string; generate?: boolean }): Promise<PrinterConfigStatus> {
    const response = await apiFetch('/print-jobs/config', {
      method: 'PUT',
      body: JSON.stringify(input),
    });
    if (!response.ok) {
      throw new Error(await parseErrorMessage(response, 'No se pudo guardar el token de la impresora.'));
    }
    return (await response.json()) as PrinterConfigStatus;
  },

  async downloadAgentPackage(): Promise<void> {
    const response = await apiFetch('/print-jobs/agent-package');
    if (!response.ok) {
      throw new Error(await parseErrorMessage(response, 'No se pudo descargar el paquete del agente de impresión.'));
    }
    const contentType = response.headers.get('Content-Type') || '';
    if (!contentType.includes('application/zip')) {
      throw new Error('El servidor no devolvió un archivo ZIP válido.');
    }
    const blob = await response.blob();
    const url = URL.createObjectURL(blob);
    try {
      const link = document.createElement('a');
      link.href = url;
      link.download = 'radar-printer-agent.zip';
      document.body.appendChild(link);
      link.click();
      link.remove();
    } finally {
      URL.revokeObjectURL(url);
    }
  },
};
