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

export const buildOrderPrintPayload = (order: Order): CreatePrintJobPayload => {
  const numericOrderId = Number(order.id);
  const orderId = Number.isInteger(numericOrderId) && numericOrderId > 0 ? numericOrderId : null;
  const vehicleSummary = [order.vehicle?.year || '', order.vehicle?.make || '', order.vehicle?.model || '']
    .map((part) => String(part).trim())
    .filter(Boolean)
    .join(' ');
  const mainPart = String(order.mainPart || 'Pieza').trim();
  const pieza = (vehicleSummary ? `${mainPart} · ${vehicleSummary}` : mainPart).slice(0, 150);
  const vin = order.vehicle?.vin ? order.vehicle.vin.trim().slice(0, 50) : null;
  const rawLocation =
    order.inventoryAvailability?.linkedPart?.palletNumber ||
    order.stockNumber ||
    order.code ||
    '';
  const ubicacion = rawLocation.trim() ? rawLocation.trim().slice(0, 50) : null;
  const qrPayload: Record<string, string> = {
    orderId: String(order.id),
    code: String(order.code || ''),
  };
  if (vin) qrPayload.vin = vin;
  if (ubicacion) qrPayload.ubicacion = ubicacion;

  return {
    order_id: orderId,
    pieza,
    vin,
    ubicacion,
    qr_data: JSON.stringify(qrPayload),
  };
};

export const buildInventoryPrintPayload = (part: InventoryPart): CreatePrintJobPayload => {
  const pieza = [part.partType, part.year, part.brand, part.model, part.engineSpecs]
    .map((item) => String(item || '').trim())
    .filter(Boolean)
    .join(' ')
    .slice(0, 150) || `Pieza #${part.id}`;
  const vin = part.vin ? part.vin.trim().slice(0, 50) : null;
  const ubicacion = (part.palletNumber?.trim() || `INV-${part.id}`).slice(0, 50);
  const qrPayload: Record<string, string> = {
    inventoryPartId: String(part.id),
    ubicacion,
  };
  if (vin) qrPayload.vin = vin;

  return {
    order_id: null,
    pieza,
    vin,
    ubicacion,
    qr_data: JSON.stringify(qrPayload),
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
