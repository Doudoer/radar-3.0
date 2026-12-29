import { createServer, IncomingMessage, ServerResponse } from 'node:http';
import fs from 'node:fs/promises';
import { createReadStream, existsSync, statSync } from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { z } from 'zod';
import { pool, port, jwtSecret } from './src/server/config';
import { clientAddress, isSecureRequest, isUnsafeMethod, issueCsrfToken, rateLimit, requestOriginAllowed, securityHeaders, validCsrfToken } from './src/server/security';
import { beginIdempotentRequest, finishIdempotentRequest, cents, fail, recordPaymentChange, recordPaymentCorrection, syncInventory, validateOrder } from './src/server/business';
import { handleFinanceRequest } from './src/server/finance';
import { handleAnalyticsRequest } from './src/server/analytics';
import { enforceWorkflowUpdate, handleWorkflowRequest, recordWorkflowReopening } from './src/server/orderWorkflow';
import { handleOrderArchiveSecurityRequest } from './src/server/orderArchiveSecurity';
import { assertPaymentAccess, enforceCollectionUpdate, handlePaymentRequest } from './src/server/orderPayments';
import { assertOrderMutationAccess } from './src/server/orderAccess';
import { handleAftersalesRequest, parseStoredJson } from './src/server/aftersales';
import { getOrderInterchangeSuggestions } from './src/server/interchange';
import { getInterchangeOrder, listInterchangeOrders, saveInterchangeEntry } from './src/server/interchangeCuration';
import { warrantyTermsSchema } from './src/utils/aftersales';
import { workflowRequired } from './src/utils/orderWorkflow';
import { INVENTORY_READ_ROLES, inventoryForRole, mapInventoryPartRow } from './src/server/inventory';
import { canReadOrderUpload, canUploadYardPhotos } from './src/server/uploadAccess';
import { resolveClaimStorageUserId } from './src/server/actor';
import { matchOrderInventory } from './src/utils/inventoryMatching';
import { filterInventory, inventoryCsv } from './src/utils/inventoryExport';
import { financeVaultExpiry, lockFinanceVault, revokeFinanceVaults, unlockFinanceVault } from './src/server/financeVault';
import { businessDate, businessDaysBetween, isEligibleForDeliveryFollowup } from './src/server/businessTime';
import { getExpectedPbxWebhookSecret, getPbxExtensionsPresenceReport, listActiveIncomingCalls, listPbxCallLogs, listPbxDailyAnalytics, parsePbxExtensions, readPbxSettings, recordPbxHeartbeat, resolveUserPbxExtensions, sanitizePbxSettingsForClient, startPbxDailyRolloverScheduler, upsertPbxCallEvent, verifyPbxWebhookSecret, writePbxSettings } from './src/server/pbxCalls';
import { generatePbxAiCallReport } from './src/server/pbxAiReport';
import { listCustomerConversations, getCustomerTimeline, addCustomerConversationNote } from './src/server/customerCommunications';
import { getPbxCallRecordingDiskInfo, runPbxCallQaByUniqueId, savePbxCallRecordingAndAnalyze } from './src/server/pbxAudioQa';
import { evaluateAndSendVpsAlerts, getStorageStats, getVpsStats, purgeOrderFiles, readMaintenanceSettings, runMaintenanceCleanup, startMaintenanceScheduler, triggerRemoteDockerPrune, writeMaintenanceSettings } from './src/server/maintenance';
import { readLandingContent, validateLandingContentPayload, writeLandingContent } from './src/server/landingContent';
import { createWebRequest, getWebRequest, listWebRequests, readWebRequestCounts, updateWebRequest, validateWebRequestPayload } from './src/server/webRequests';
import { listPublicCatalog } from './src/server/publicCatalog';
import { createPbxAmiManager } from './src/server/pbxAmiClient';
import { handlePrinterAgentRequest, handlePrintJobsUserRequest, isPrinterAgentCompletePath } from './src/server/printJobs';
import { startNotificationOutbox } from './src/server/outbox';
import { clearSessionCookie, isLoginRateLimited, isPinInUse, normalizeAuthRole, recordLoginFailure, resetLoginAttempts, requireRole, roleIs, userIsActive, verifyToken, setSessionCookie, Claims, hasPermission, parseUserPermissions, requireRoleOrPermission } from './src/server/auth';
import QRCode from 'qrcode';
import {
  generateTotpSecret,
  getTotpUri,
  verifyTotpCode,
  generateBackupCodes,
  verifyAndConsumeBackupCode,
  BackupCodeItem,
} from './src/server/totp';
import { OrderDeliveryFollowup, PendingFollowupItem } from './src/types';
import {
  changePasswordSchema,
  claimCallCreateSchema,
  claimSchema,
  claimUpdateSchema,
  customerSchema,
  customerMergeSchema,
  loginSchema,
  pinLoginSchema,
  orderPayloadSchema,
  personalMessageSchema,
  personalNoteSchema,
  refundCreateSchema,
  refundUpdateSchema,
  uploadPayloadSchema,
  userCreateSchema,
  userUpdateSchema,
  userProfileUpdateSchema,
  userProfileDetailsSchema,
  faultCatalogSchema,
  faultCatalogUpdateSchema,
  faultCreateSchema,
  faultAnnulSchema,
  faultAppealSchema,
  faultAppealResolveSchema,
  penaltyAppealSchema,
  penaltyAppealResolveSchema,
  penaltySettingsSchema,
  cancellationRuleUpdateSchema,
  evidenceReviewSchema,
  wasenderDispatchSchema,
  backupRestoreSchema,
  backupSnapshotCreateSchema,
  inventoryPartSchema,
  inventoryPartUpdateSchema,
  notificationConfigUpdateSchema,
  externalContactSchema,
  externalContactUpdateSchema,
  notificationTestDispatchSchema,
  verifyOtpSchema,
  updateDeliveryDateSchema,
  revertToPaidOtpRequestSchema,
  revertToPaidSchema,
  cancelOrderOtpRequestSchema,
  cancelOrderSchema,
  orderDeliveryFollowupSchema,
} from './src/server/schemas';
import { readBody, sendJson, serveFrontend } from './src/server/http';
import { verifyPatioMediaToken } from './src/server/publicMedia';
import { isoDateInTimeZone, PAYROLL_TIME_ZONE, recentWeeks, roundMoney, summarizeWeek } from './src/utils/payroll';
import { getOrders, getYardOrders, getYardQueueCounts, YARD_QUEUE_MAX_LIMIT, mapOrder, normalizeTransmissionType, statusFromDatabase, statusToDatabase, toMysqlDateTime } from './src/server/orders';
import { ensurePromisedDelivery, handleOrderTimelineRequest } from './src/server/orderTimeline';
import { enrichActiveIncomingCalls } from './src/server/pbxActiveContext';
import { ensureOfficialBusinessHolidays, handleDeliveryScheduleRequest } from './src/server/deliverySchedule';
import { startDeliveryReminderScheduler } from './src/server/deliveryReminderScheduler';
import { getUserPenaltySnapshot, readPenaltySettings, syncPenaltiesThrottled, writePenaltySettings, cleanExemptCallPenalties, startPayrollScheduler, runPayrollSchedulerTick } from './src/server/penalties';
import { getGoogleSheetsPublicStatus, handleGoogleSheetsSyncRequest, saveGoogleSheetsSettings } from './src/server/googleSheetsSync';
import { recordDownpaymentCommission, recordDeliveryCommission, syncCommissionsSinceDate, COMMISSIONS_EFFECTIVE_DATE, applyOrderCancellation, readCancellationRule, saveCancellationRule, syncCancellationAdjustments, createPayrollCreditAdjustment } from './src/server/commissions';
import { autoApplyPendingMigrations } from './src/server/autoMigrate';
import {
  buildR2OrderObjectKey,
  deleteR2Object,
  getPublicR2Status,
  getR2JobState,
  getR2Object,
  isR2Ready,
  migrateLocalUploadsToR2,
  normalizeR2Endpoint,
  pauseR2Job,
  putR2Object,
  readR2Settings,
  runR2AutoSyncTick,
  saveR2Settings,
  startR2AutoSyncScheduler,
  startR2BackgroundJob,
  testR2Connection,
} from './src/server/r2Storage';
import {
  collectUploadsForBackup,
  handleUploadsBackupDownload,
} from './src/server/uploadsBackupZip';
import { getWeeklyPerformance } from './src/server/performance';
import { getClaims, handleClaimsListRequest } from './src/server/claims';
import { handleRefundsListRequest } from './src/server/refunds';
import { handleOrderHistoryRequest } from './src/server/orderHistory';
import { getClaimWarrantyError } from './src/utils/orderWarranty';
import {
  createDatabaseBackup,
  listBackups,
  saveBackupSnapshot,
  restoreDatabaseBackup,
  getBackupFileContent,
  ensureBackupFileOnDisk,
  startDailyBackupScheduler,
} from './src/server/backup';
import {
  ensureAuditTable,
  recordAuditLog,
  getAuditLogs,
} from './src/server/audit';

const pbxStreamClients = new Set<ServerResponse>();
const broadcastPbxActive = (active: unknown[], enabled = true) => {
  const frame = `data: ${JSON.stringify({ type: 'call_event', active, enabled })}\n\n`;
  for (const client of pbxStreamClients) {
    try {
      client.write(frame);
    } catch {
      pbxStreamClients.delete(client);
    }
  }
};
const pbxAmiManager = createPbxAmiManager(pool, (active, enabled) => {
  broadcastPbxActive(active, enabled);
});
const pbxHeartbeatSchema = z.object({
  status: z.enum(['online', 'error']),
  error: z.string().trim().max(500).nullable().optional(),
});
const pbxEventSchema = z.object({
  uniqueid: z.string().trim().min(1).max(64),
  event: z.enum(['ringing', 'answered', 'missed', 'ended']),
  direction: z.enum(['inbound', 'outbound', 'internal']).optional(),
  caller_number: z.string().trim().min(1).max(64),
  caller_name: z.string().trim().max(120).nullable().optional(),
  destination: z.string().trim().max(64).nullable().optional(),
  answered_by_ext: z.string().trim().max(32).nullable().optional(),
  duration_seconds: z.coerce.number().int().min(0).optional(),
  billsec_seconds: z.coerce.number().int().min(0).optional(),
  timestamp: z.string().trim().max(64).nullable().optional(),
});
import { getMessageUsers, getPersonalMessages, getPersonalNote, markPersonalMessageRead, savePersonalNote, sendPersonalMessage } from './src/server/notes';
import { wasender, formatWasenderPhone } from './src/integrations/wasender/client';
import { buildWasenderTestMessage } from './src/integrations/wasender/testMessage';
import {
  getNotificationConfig,
  updateNotificationChannels,
  createExternalContact,
  updateExternalContact,
  deleteExternalContact,
  dispatchSystemNotification,
  queueSystemNotification,
  seedMissingNotificationChannels,
  startDailyClaimsReportScheduler,
} from './src/integrations/wasender/notificationService';
import {
  formatNuevaVentaMessage,
  formatBusquedaSubastasMessage,
  formatNuevoReclamoMessage,
  formatSeguimientoReclamoMessage,
  formatRespaldoAutomaticoMessage,
  formatListaReclamosMessage,
  formatOrdenCanceladaMessage,
  formatSolicitudReembolsoMessage,
  formatCambioEstatusMessage,
  formatOtp2FAMessage,
  formatAlertaSeguridadMessage,
  PendingClaimItem,
} from './src/integrations/wasender/notificationTemplates';

process.on('unhandledRejection', (reason, promise) => {
  console.error('[Process] Unhandled Rejection at:', promise, 'reason:', reason);
});
process.on('uncaughtException', (err, origin) => {
  console.error('[Process] Uncaught Exception:', err, 'origin:', origin);
});

// In-memory single-use 2FA OTP state for Financial Module (1 minute expiration)
interface Financial2FAState {
  code: string;
  expiresAt: number;
  used: boolean;
  requestedAt: number;
  requestedByUserId: number;
  targetPhone: string;
}
let activeFinancial2FA: Financial2FAState | null = null;
const twoFactorFailures = new Map<string, number>();

// In-memory single-use OTP state for order reversion from listo_retiro to pagado (3 min expiration)
interface RevertToPaidOtpState {
  orderId: number;
  code: string;
  expiresAt: number;
  requestedAt: number;
  requestedByUserId: number;
  targetPhone: string;
  reason?: string;
}
const activeRevertToPaidOtps = new Map<number, RevertToPaidOtpState>();

// In-memory single-use OTP state for special order cancellation by administrator (3 min expiration)
interface CancelOrderOtpState {
  orderId: number;
  code: string;
  expiresAt: number;
  requestedAt: number;
  requestedByUserId: number;
  targetPhone: string;
  reason?: string;
  paymentMethod?: string;
}
const activeCancelOrderOtps = new Map<number, CancelOrderOtpState>();

const MIME_EXTENSION_MAP: Record<string, string[]> = {
  'image/jpeg': ['.jpg', '.jpeg'],
  'image/jpg': ['.jpg', '.jpeg'],
  'image/png': ['.png'],
  'image/webp': ['.webp'],
  'image/gif': ['.gif'],
  'application/pdf': ['.pdf'],
  'text/plain': ['.txt', '.log'],
  'text/csv': ['.csv'],
  'audio/mpeg': ['.mp3'],
  'audio/mp4': ['.m4a'],
  'audio/x-m4a': ['.m4a'],
  'audio/aac': ['.aac'],
  'audio/ogg': ['.ogg', '.oga'],
  'audio/wav': ['.wav'],
  'audio/x-wav': ['.wav'],
  'audio/webm': ['.webm'],
};

const validateFileMagicBytes = (buffer: Buffer, mimeType: string): boolean => {
  if (buffer.length < 4) return false;
  if (mimeType === 'image/png') {
    return buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  }
  if (mimeType === 'image/jpeg' || mimeType === 'image/jpg') {
    return buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  }
  if (mimeType === 'image/gif') {
    return ['GIF87a', 'GIF89a'].includes(buffer.subarray(0, 6).toString('ascii'));
  }
  if (mimeType === 'image/webp') {
    return buffer.length >= 12 && buffer.slice(0, 4).toString('ascii') === 'RIFF' && buffer.slice(8, 12).toString('ascii') === 'WEBP';
  }
  if (mimeType === 'application/pdf') {
    return buffer.subarray(0, 5).toString('ascii') === '%PDF-';
  }
  if (mimeType === 'text/plain' || mimeType === 'text/csv') {
    return !buffer.includes(0x00);
  }
  if (mimeType === 'audio/mpeg') {
    return buffer.subarray(0, 3).toString('ascii') === 'ID3' || (buffer[0] === 0xff && (buffer[1] & 0xe0) === 0xe0);
  }
  if (mimeType === 'audio/mp4' || mimeType === 'audio/x-m4a') {
    return buffer.length >= 8 && buffer.subarray(4, 8).toString('ascii') === 'ftyp';
  }
  if (mimeType === 'audio/aac') {
    return (buffer.length >= 8 && buffer.subarray(4, 8).toString('ascii') === 'ftyp') || (buffer[0] === 0xff && (buffer[1] & 0xf6) === 0xf0);
  }
  if (mimeType === 'audio/ogg') return buffer.subarray(0, 4).toString('ascii') === 'OggS';
  if (mimeType === 'audio/wav' || mimeType === 'audio/x-wav') {
    return buffer.length >= 12 && buffer.subarray(0, 4).toString('ascii') === 'RIFF' && buffer.subarray(8, 12).toString('ascii') === 'WAVE';
  }
  if (mimeType === 'audio/webm') {
    return buffer.length >= 4 && buffer[0] === 0x1a && buffer[1] === 0x45 && buffer[2] === 0xdf && buffer[3] === 0xa3;
  }
  return false;
};

const parsePermissions = (value: unknown): string[] => {
  if (Array.isArray(value)) return value.filter((permission): permission is string => typeof permission === 'string');
  if (typeof value !== 'string' || !value.trim()) return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.filter((permission): permission is string => typeof permission === 'string') : [];
  } catch {
    return [];
  }
};

const parseJsonStrings = (value: unknown): string[] => {
  if (Array.isArray(value)) return value.filter((v): v is string => typeof v === 'string' && Boolean(v.trim()));
  if (typeof value !== 'string' || !value.trim()) return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string' && Boolean(v.trim())) : [];
  } catch {
    return [];
  }
};

const mapCustomerRow = (row: RowDataPacket) => {
  const name = [row.first_name, row.last_name].filter(Boolean).join(' ') || 'Cliente sin nombre';
  const storedPhones = parseJsonStrings(row.phones);
  const primaryPhone = row.phone || '';
  const secondaryPhone = row.whatsapp || '';
  const phones = Array.from(new Set([primaryPhone, secondaryPhone, ...storedPhones].filter(Boolean)));

  const storedEmails = parseJsonStrings(row.emails);
  const primaryEmail = row.email || '';
  const emails = Array.from(new Set([primaryEmail, ...storedEmails].filter(Boolean)));

  return {
    id: String(row.id),
    first_name: row.first_name || '',
    last_name: row.last_name || '',
    name,
    company: row.company || '',
    type: row.type || 'Particular',
    email: primaryEmail,
    emails,
    phone: primaryPhone,
    phones,
    whatsapp: secondaryPhone,
    location: row.address_shipping || 'Sin dirección registrada',
    address_shipping: row.address_shipping || '',
    shippingAddress: row.address_shipping || '',
    zip_code: row.zip_code || '',
    language: (row.language || 'es') as 'es' | 'en',
    initials: name.split(' ').map((part: string) => part[0]).join('').slice(0, 2).toUpperCase(),
    notes: row.notes || '',
    createdAt: row.created_at,
    deleted_at: row.deleted_at,
    order_count: Number(row.order_count || 0),
  };
};

// ============================================================================
// REAL-TIME SERVER-SENT EVENTS (SSE) BROADCASTER
// ============================================================================
interface RealtimeSSEClient {
  id: string;
  userId?: number | string;
  response: ServerResponse;
  claims: Claims;
}
const realtimeClients = new Set<RealtimeSSEClient>();

export const broadcastRealtimeEvent = (eventType: string, data: Record<string, unknown> = {}) => {
  const payload = `event: ${eventType}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const client of realtimeClients) {
    if (Number(client.claims.exp) * 1000 <= Date.now()) {
      client.response.end();
      realtimeClients.delete(client);
      continue;
    }
    try {
      client.response.write(payload);
    } catch {
      realtimeClients.delete(client);
    }
  }
};

// Periodic keep-alive ping for SSE connections (every 25 seconds)
setInterval(async () => {
  for (const client of realtimeClients) {
    try {
      if (Number(client.claims.exp) * 1000 <= Date.now() || !await userIsActive(client.claims)) {
        client.response.end();
        realtimeClients.delete(client);
        continue;
      }
      client.response.write(':keep-alive\n\n');
    } catch (error) {
      console.error('[SSE] No fue posible verificar la sesion:', error);
      client.response.end();
      realtimeClients.delete(client);
    }
  }
}, 25_000);

const server = createServer(async (request, response) => {
  request.setTimeout(30_000, () => {
    if (!response.headersSent) response.writeHead(408).end();
    request.destroy();
  });
  securityHeaders(request, response);
  let pathname: string;
  try {
    pathname = new URL(request.url || '/', 'http://localhost').pathname;
  } catch {
    return sendJson(response, 400, { message: 'Ruta invalida' });
  }
  response.once('finish', () => {
    if ([401, 403, 429].includes(response.statusCode) && pathname.startsWith('/api/')) {
      const ipAddress = clientAddress(request);
      if (rateLimit(`denied-alert:${ipAddress}`, 3, 60_000) === 0) {
        void recordAuditLog(pool, { action: 'SECURITY_ALERT_TRIGGERED', resourceType: 'http',
          details: { method: request.method, path: pathname.slice(0, 200), status: response.statusCode }, ipAddress });
      }
    }
  });

  try {
    if (process.env.NODE_ENV === 'production' && pathname !== '/health' && !isSecureRequest(request)) {
      return sendJson(response, 426, { message: 'HTTPS es obligatorio' });
    }
    const ipAddress = clientAddress(request);
    if (pathname.startsWith('/api/') || pathname.startsWith('/uploads/')) {
      const retryAfter = rateLimit(`requests:${ipAddress}`, 600, 60_000);
      if (retryAfter) {
        response.setHeader('Retry-After', retryAfter);
        if (rateLimit(`rate-alert:${ipAddress}`, 1, 60_000) === 0) {
          void recordAuditLog(pool, { action: 'SECURITY_ALERT_TRIGGERED', resourceType: 'http', details: { reason: 'REQUEST_RATE_LIMIT' }, ipAddress });
        }
        return sendJson(response, 429, { message: 'Demasiadas peticiones. Espera antes de volver a intentar.' });
      }
      if (!requestOriginAllowed(request) && pathname !== '/api/integrations/google-sheets/sync') {
        if (rateLimit(`origin-alert:${ipAddress}`, 1, 60_000) === 0) {
          void recordAuditLog(pool, { action: 'SECURITY_ALERT_TRIGGERED', resourceType: 'http', details: { reason: 'ORIGIN_REJECTED' }, ipAddress });
        }
        return sendJson(response, 403, { code: 'ORIGIN_REJECTED', message: 'Origen no autorizado' });
      }
      if (request.method === 'OPTIONS') return response.writeHead(204).end();
      if (isUnsafeMethod(request.method) && pathname !== '/api/pbx/events' && pathname !== '/api/pbx/heartbeat' && pathname !== '/api/pbx/monitor-auth' && pathname !== '/api/pbx/monitor-logout' && pathname !== '/api/inventory/portal-auth' && pathname !== '/api/inventory/portal-user-auth' && pathname !== '/api/inventory/portal-logout' && pathname !== '/api/integrations/google-sheets/sync' && !(request.method === 'PATCH' && isPrinterAgentCompletePath(pathname)) && !validCsrfToken(request)) {
        if (rateLimit(`csrf-alert:${ipAddress}`, 1, 60_000) === 0) {
          void recordAuditLog(pool, { action: 'SECURITY_ALERT_TRIGGERED', resourceType: 'http', details: { reason: 'CSRF_REJECTED' }, ipAddress });
        }
        return sendJson(response, 403, { code: 'CSRF_INVALID', message: 'Verificacion de seguridad invalida. Recarga e intenta de nuevo.' });
      }
    }
    if (request.method === 'GET' && pathname === '/api/auth/csrf') {
      if (!jwtSecret) return sendJson(response, 503, { message: 'Autenticacion no configurada' });
      return sendJson(response, 200, { token: issueCsrfToken(request, response) });
    }
    if (request.method === 'GET' && pathname === '/health') {
      await pool.query('SELECT 1');
      return sendJson(response, 200, { ok: true, service: 'radar-3.0-api', database: 'connected' });
    }

    // Contenido editable del sitio público (landing). Solo devuelve textos
    // personalizados; la landing conserva sus valores por defecto.
    if (request.method === 'GET' && pathname === '/api/public/landing') {
      const retryAfter = rateLimit(`public-landing:${clientAddress(request)}`, 60, 60_000);
      if (retryAfter) {
        response.setHeader('Retry-After', retryAfter);
        return sendJson(response, 429, { message: 'Demasiadas solicitudes. Espera un momento.' });
      }
      const settings = await readLandingContent(pool);
      return sendJson(response, 200, {
        defaultLanguage: settings.defaultLanguage,
        copy: settings.copy,
        updatedAt: settings.updatedAt,
      });
    }

    // Catálogo público: solo piezas disponibles en patio, sin datos de costo.
    if (request.method === 'GET' && pathname === '/api/public/parts') {
      const retryAfter = rateLimit(`public-parts:${clientAddress(request)}`, 60, 60_000);
      if (retryAfter) {
        response.setHeader('Retry-After', retryAfter);
        return sendJson(response, 429, { message: 'Demasiadas solicitudes. Espera un momento.' });
      }
      const requestedLimit = Number(new URL(request.url || '/', 'http://localhost').searchParams.get('limit') || 60);
      const parts = await listPublicCatalog(pool, requestedLimit);
      return sendJson(response, 200, { parts, updatedAt: new Date().toISOString() });
    }

    // Solicitudes del sitio público: búsqueda de piezas, reservas del carrito
    // y extracción de ensambles del patio. Exige el token CSRF estándar.
    if (request.method === 'POST' && pathname === '/api/public/part-requests') {
      const retryAfter = rateLimit(`public-part-request:${clientAddress(request)}`, 5, 10 * 60_000);
      if (retryAfter) {
        response.setHeader('Retry-After', retryAfter);
        return sendJson(response, 429, { message: 'Ya recibimos varias solicitudes de este equipo. Espera unos minutos o llámanos por teléfono.' });
      }
      const result = validateWebRequestPayload(await readBody(request));
      if ('message' in result) return sendJson(response, 400, { message: result.message });
      const created = await createWebRequest(pool, result.value);
      await recordAuditLog(pool, {
        action: 'WEB_REQUEST_CREATED',
        resourceType: 'web_request',
        resourceId: created.code,
        details: { type: created.type, items: created.items.length, fulfillment: created.fulfillment },
        ipAddress: clientAddress(request),
      });
      broadcastRealtimeEvent('web-request:created', { code: created.code, type: created.type });
      return sendJson(response, 201, { id: created.id, code: created.code });
    }

    if (request.method === 'GET' && pathname === '/api/events') {
      const claims = verifyToken(request);

      if (!claims || !await userIsActive(claims)) {
        return sendJson(response, 401, { ok: false, message: 'No autenticado para eventos en tiempo real' });
      }
      if (realtimeClients.size >= 200 || [...realtimeClients].filter(client => String(client.userId) === String(claims.sub)).length >= 5) {
        return sendJson(response, 429, { message: 'Demasiadas conexiones de eventos abiertas' });
      }

      // Disable request/socket timeouts for long-lived streaming connection
      request.setTimeout(0);
      response.setTimeout(0);

      response.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        'Connection': 'keep-alive',
        'X-Accel-Buffering': 'no',
      });

      const client: RealtimeSSEClient = {
        id: crypto.randomUUID(),
        userId: claims.sub,
        response,
        claims,
      };
      realtimeClients.add(client);

      response.write(`event: connected\ndata: ${JSON.stringify({ ok: true, clientId: client.id, time: Date.now() })}\n\n`);

      request.on('close', () => {
        realtimeClients.delete(client);
      });
      return;
    }

    if (request.method === 'POST' && pathname === '/api/auth/login') {
      try {
        if (!jwtSecret) return sendJson(response, 503, { message: 'JWT_SECRET no está configurado' });
        const ip = clientAddress(request);
        const userAgent = request.headers['user-agent'] || null;
        if (isLoginRateLimited(ip)) {
          void recordAuditLog(pool, {
            action: 'LOGIN_FAILED',
            resourceType: 'auth',
            details: { reason: 'Rate limit excedido por IP' },
            ipAddress: ip,
            userAgent,
          });
          return sendJson(response, 429, { message: 'Demasiados intentos. Intenta más tarde.' });
        }
        const credentials = loginSchema.parse(await readBody(request));
        const email = credentials.email.toLowerCase();
        const accountKey = `account:${email}`;
        if (isLoginRateLimited(accountKey)) return sendJson(response, 429, { message: 'Demasiados intentos. Intenta más tarde.' });
        const password = credentials.password;
        const [rows] = await pool.query<RowDataPacket[]>(
          'SELECT * FROM users WHERE email = ? AND deleted_at IS NULL LIMIT 1',
          [email]
        );
        const user = rows[0];
        const validPassword = user ? await bcrypt.compare(password, String(user.password || '')) : false;
        if (!user || !validPassword || !user.active) {
          recordLoginFailure(ip);
          recordLoginFailure(accountKey);
          void recordAuditLog(pool, {
            username: email,
            action: 'LOGIN_FAILED',
            resourceType: 'auth',
            details: { reason: !user ? 'Usuario inexistente' : !user.active ? 'Usuario desactivado' : 'Contraseña incorrecta' },
            ipAddress: ip,
            userAgent,
          });
          return sendJson(response, 401, { message: 'Correo o contraseña incorrectos' });
        }
        resetLoginAttempts(ip);
        resetLoginAttempts(accountKey);
        const sessionVersion = Number(user.session_version ?? 1) || 1;
        const token = jwt.sign({ sub: user.id, role: user.role, email: user.email, sessionVersion }, jwtSecret, { expiresIn: '8h' });
        setSessionCookie(response, token);
        void recordAuditLog(pool, {
          userId: user.id,
          username: user.email,
          action: 'LOGIN_SUCCESS',
          resourceType: 'auth',
          details: { role: user.role },
          ipAddress: ip,
          userAgent,
        });
        return sendJson(response, 200, {
          user: {
            id: user.id,
            name: user.name,
            email: user.email,
            phone: user.phone || '',
            avatar_url: user.avatar_url || '',
            role: user.role,
            permissions: parsePermissions(user.permissions),
            theme: user.theme || 'light',
          },
        });
      } catch (loginError) {
        console.error('[Login Error]:', loginError);
        if (loginError instanceof z.ZodError) {
          return sendJson(response, 400, { message: 'Revisa el correo y la contraseña ingresados.' });
        }
        return sendJson(response, 500, { message: 'No fue posible completar la solicitud' });
      }
    }

    // Acceso rápido con PIN para el portal de yarda. Límite estricto: 4 dígitos
    // son pocas combinaciones, así que 5 intentos por IP y 40 globales cada 15 minutos.
    if (request.method === 'POST' && pathname === '/api/auth/pin-login') {
      try {
        if (!jwtSecret) return sendJson(response, 503, { message: 'JWT_SECRET no está configurado' });
        const ip = clientAddress(request);
        const userAgent = request.headers['user-agent'] || null;
        const retryAfter = Math.max(
          rateLimit(`pin-login:ip:${ip}`, 5, 15 * 60_000),
          rateLimit('pin-login:global', 40, 15 * 60_000)
        );
        if (retryAfter > 0) {
          void recordAuditLog(pool, {
            action: 'LOGIN_FAILED',
            resourceType: 'auth',
            details: { reason: 'PIN: demasiados intentos', method: 'pin' },
            ipAddress: ip,
            userAgent,
          });
          response.setHeader('Retry-After', String(retryAfter));
          return sendJson(response, 429, { message: 'Demasiados intentos de PIN. Espera unos minutos e intenta de nuevo.' });
        }
        const { pin } = pinLoginSchema.parse(await readBody(request));
        const [rows] = await pool.query<RowDataPacket[]>(
          'SELECT * FROM users WHERE pin_hash IS NOT NULL AND active = 1 AND deleted_at IS NULL'
        );
        let user: RowDataPacket | undefined;
        for (const row of rows) {
          if (await bcrypt.compare(pin, String(row.pin_hash || ''))) {
            user = row;
            break;
          }
        }
        if (!user) {
          // Si no coincide con ningún PIN de empleado, verifica si existe un código global de Yarda.
          const [yardCodeRows] = await pool.query<RowDataPacket[]>(
            "SELECT setting_key, setting_value FROM app_settings WHERE setting_key IN ('yard.global_access_code_hash', 'yard.global_code_version')",
          );
          const yardMap = new Map(yardCodeRows.map((r) => [String(r.setting_key), String(r.setting_value ?? '')]));
          const globalHash = (yardMap.get('yard.global_access_code_hash') || '').trim();
          const globalVersion = Number(yardMap.get('yard.global_code_version') || 1) || 1;
          if (globalHash && await bcrypt.compare(pin, globalHash)) {
            const token = jwt.sign(
              { sub: 'yard-global', role: 'vendedor_yarda', email: 'yard@radar.local', scope: 'yard_global', sessionVersion: globalVersion },
              jwtSecret,
              { expiresIn: '30d' },
            );
            setSessionCookie(response, token, 30 * 24 * 60 * 60);
            void recordAuditLog(pool, {
              username: 'yard@radar.local',
              action: 'LOGIN_SUCCESS',
              resourceType: 'auth',
              details: { role: 'vendedor_yarda', method: 'yard_global_code' },
              ipAddress: ip,
              userAgent,
            });
            return sendJson(response, 200, {
              user: {
                id: 0,
                name: 'Personal de Patio',
                email: 'yard@radar.local',
                phone: '',
                avatar_url: '',
                role: 'vendedor_yarda',
              },
            });
          }
          // Equipara el tiempo de respuesta cuando no hay usuarios con PIN configurado.
          if (rows.length === 0 && !globalHash) await bcrypt.compare(pin, '$2b$12$6FGd3C7kJQ65reUTNa78ne9FCUG1I0zigqJFGA3oVQD3bBRXMrFkW');
          void recordAuditLog(pool, {
            action: 'LOGIN_FAILED',
            resourceType: 'auth',
            details: { reason: 'PIN incorrecto', method: 'pin' },
            ipAddress: ip,
            userAgent,
          });
          return sendJson(response, 401, { message: 'PIN o código incorrecto' });
        }
        const sessionVersion = Number(user.session_version ?? 1) || 1;
        const token = jwt.sign({ sub: user.id, role: user.role, email: user.email, sessionVersion }, jwtSecret, { expiresIn: '30d' });
        setSessionCookie(response, token, 30 * 24 * 60 * 60);
        void recordAuditLog(pool, {
          userId: user.id,
          username: user.email,
          action: 'LOGIN_SUCCESS',
          resourceType: 'auth',
          details: { role: user.role, method: 'pin' },
          ipAddress: ip,
          userAgent,
        });
        return sendJson(response, 200, {
          user: {
            id: user.id,
            name: user.name,
            email: user.email,
            phone: user.phone || '',
            avatar_url: user.avatar_url || '',
            role: user.role,
            permissions: parsePermissions(user.permissions),
            theme: user.theme || 'light',
          },
        });
      } catch (pinError) {
        console.error('[PIN Login Error]:', pinError);
        if (pinError instanceof z.ZodError) {
          return sendJson(response, 400, { message: 'El PIN debe tener exactamente 4 dígitos.' });
        }
        return sendJson(response, 500, { message: 'No fue posible completar la solicitud' });
      }
    }

    if (request.method === 'POST' && pathname === '/api/auth/yard-code') {
      try {
        if (!jwtSecret) return sendJson(response, 503, { message: 'JWT_SECRET no está configurado' });
        const ip = clientAddress(request);
        const userAgent = request.headers['user-agent'] || null;
        const retryAfter = Math.max(
          rateLimit(`pin-login:ip:${ip}`, 5, 15 * 60_000),
          rateLimit('pin-login:global', 40, 15 * 60_000),
        );
        if (retryAfter > 0) {
          response.setHeader('Retry-After', String(retryAfter));
          return sendJson(response, 429, { message: 'Demasiados intentos. Espera unos minutos e intenta de nuevo.' });
        }
        const { code } = z.object({ code: z.string().trim().min(4, 'El código debe tener al menos 4 caracteres.').max(64) }).parse(await readBody(request));
        const [yardCodeRows] = await pool.query<RowDataPacket[]>(
          "SELECT setting_key, setting_value FROM app_settings WHERE setting_key IN ('yard.global_access_code_hash', 'yard.global_code_version')",
        );
        const yardMap = new Map(yardCodeRows.map((r) => [String(r.setting_key), String(r.setting_value ?? '')]));
        const globalHash = (yardMap.get('yard.global_access_code_hash') || '').trim();
        const globalVersion = Number(yardMap.get('yard.global_code_version') || 1) || 1;
        if (!globalHash || !(await bcrypt.compare(code, globalHash))) {
          return sendJson(response, 401, { message: 'Código de acceso de Yarda incorrecto.' });
        }
        const token = jwt.sign(
          { sub: 'yard-global', role: 'vendedor_yarda', email: 'yard@radar.local', scope: 'yard_global', sessionVersion: globalVersion },
          jwtSecret,
          { expiresIn: '30d' },
        );
        setSessionCookie(response, token, 30 * 24 * 60 * 60);
        void recordAuditLog(pool, {
          username: 'yard@radar.local',
          action: 'LOGIN_SUCCESS',
          resourceType: 'auth',
          details: { role: 'vendedor_yarda', method: 'yard_global_code' },
          ipAddress: ip,
          userAgent,
        });
        return sendJson(response, 200, {
          user: {
            id: 0,
            name: 'Personal de Patio',
            email: 'yard@radar.local',
            phone: '',
            avatar_url: '',
            role: 'vendedor_yarda',
          },
        });
      } catch (err) {
        if (err instanceof z.ZodError) {
          return sendJson(response, 400, { message: err.issues[0]?.message || 'Código inválido.' });
        }
        throw err;
      }
    }

    if (request.method === 'POST' && pathname === '/api/auth/logout') {
      const maybeClaims = verifyToken(request);
      if (maybeClaims?.sub && await userIsActive(maybeClaims)) {
        await pool.execute('UPDATE users SET session_version=session_version+1 WHERE id=?', [maybeClaims.sub]);
        revokeFinanceVaults(maybeClaims.sub);
        void recordAuditLog(pool, {
          userId: Number(maybeClaims.sub),
          username: maybeClaims.email,
          action: 'LOGOUT',
          resourceType: 'auth',
          ipAddress: request.socket.remoteAddress || 'unknown',
          userAgent: request.headers['user-agent'] || null,
        });
      }
      clearSessionCookie(response);
      lockFinanceVault(request, response);
      return sendJson(response, 200, { ok: true });
    }

    if (request.method === 'GET' && pathname === '/api/auth/me') {
      const claims = verifyToken(request);
      if (!claims?.sub) return sendJson(response, 401, { message: 'Sesión no válida' });
      if (!await userIsActive(claims)) return sendJson(response, 401, { message: 'Sesión revocada' });
      if (claims.scope === 'yard_global') {
        return sendJson(response, 200, {
          user: {
            id: 0,
            name: 'Personal de Patio',
            email: 'yard@radar.local',
            phone: '',
            avatar_url: '',
            role: 'vendedor_yarda',
            theme: 'light',
          },
        });
      }
      const [rows] = await pool.query<RowDataPacket[]>(
        'SELECT * FROM users WHERE id = ? AND deleted_at IS NULL LIMIT 1',
        [claims.sub]
      );
      const user = rows[0];
      return user?.active
        ? sendJson(response, 200, {
            user: {
              id: user.id,
              name: user.name,
              email: user.email,
              phone: user.phone || '',
              avatar_url: user.avatar_url || '',
              role: user.role,
              permissions: parsePermissions(user.permissions),
              theme: user.theme || 'light',
            },
          })
        : sendJson(response, 401, { message: 'Usuario inactivo' });
    }

    if (request.method === 'POST' && pathname === '/api/pbx/heartbeat') {
      const expectedSecret = await getExpectedPbxWebhookSecret(pool);
      if (!expectedSecret) {
        return sendJson(response, 503, { message: 'PBX_WEBHOOK_SECRET no configurado en el servidor' });
      }
      const headerSecret = Array.isArray(request.headers['x-pbx-secret'])
        ? request.headers['x-pbx-secret'][0]
        : request.headers['x-pbx-secret'];
      if (!verifyPbxWebhookSecret(headerSecret, expectedSecret)) {
        return sendJson(response, 401, { message: 'Secreto PBX inválido' });
      }
      const payload = pbxHeartbeatSchema.parse(await readBody(request));
      const snapshot = await recordPbxHeartbeat(pool, payload);
      return sendJson(response, 200, { ok: true, healthStatus: snapshot.healthStatus });
    }

    if (request.method === 'POST' && pathname === '/api/pbx/events') {
      const expectedSecret = await getExpectedPbxWebhookSecret(pool);
      if (!expectedSecret) {
        return sendJson(response, 503, { message: 'PBX_WEBHOOK_SECRET no configurado en el servidor' });
      }
      const headerSecret = Array.isArray(request.headers['x-pbx-secret'])
        ? request.headers['x-pbx-secret'][0]
        : request.headers['x-pbx-secret'];
      if (!verifyPbxWebhookSecret(headerSecret, expectedSecret)) {
        return sendJson(response, 401, { message: 'Secreto PBX inválido' });
      }
      const settings = await readPbxSettings(pool);
      if (!settings.enabled) {
        return sendJson(response, 200, { ok: true, skipped: true, reason: 'disabled', activeCount: 0 });
      }
      const payload = pbxEventSchema.parse(await readBody(request));
      const call = await upsertPbxCallEvent(pool, payload);
      const active = settings.liveAlertsEnabled ? await listActiveIncomingCalls(pool) : [];
      broadcastPbxActive(active, true);
      return sendJson(response, 200, { ok: true, call, activeCount: active.length });
    }

    if (await handlePrinterAgentRequest(request, response, pathname, pool, broadcastRealtimeEvent)) return;

    const verifyPbxMonitorToken = (req: IncomingMessage): boolean => {
      if (!jwtSecret) return false;
      const authHeader = String(req.headers.authorization || '');
      const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
      const cookieToken = (req.headers.cookie || '')
        .split(';')
        .map(part => part.trim())
        .find(part => part.startsWith('radar_monitor_token='))
        ?.slice('radar_monitor_token='.length) || '';
      const token = bearer || cookieToken;
      if (!token) return false;
      try {
        const decoded = jwt.verify(token, jwtSecret) as { scope?: string };
        return decoded?.scope === 'pbx_monitor';
      } catch {
        return false;
      }
    };

    if (request.method === 'GET' && pathname === '/api/pbx/monitor-session') {
      return sendJson(response, 200, { authenticated: verifyPbxMonitorToken(request) });
    }

    if (request.method === 'POST' && pathname === '/api/pbx/monitor-logout') {
      const secure = process.env.NODE_ENV === 'production' ? '; Secure' : '';
      response.setHeader('Set-Cookie', `radar_monitor_token=; Path=/api; HttpOnly; SameSite=Lax; Max-Age=0${secure}`);
      return sendJson(response, 200, { ok: true });
    }

    if (request.method === 'POST' && pathname === '/api/pbx/monitor-auth') {
      if (!jwtSecret) return sendJson(response, 503, { message: 'Autenticacion no configurada' });
      const body = z.object({ code: z.string().trim().min(1).max(64) }).parse(await readBody(request));
      const [rows] = await pool.query<RowDataPacket[]>(
        "SELECT setting_value FROM app_settings WHERE setting_key='pbx.monitor_code_hash' LIMIT 1",
      );
      const hash = String(rows[0]?.setting_value || '');
      if (!hash) {
        return sendJson(response, 403, { message: 'El código de acceso al monitor no ha sido configurado en Configuración del Sistema.' });
      }
      const valid = await bcrypt.compare(body.code, hash);
      if (!valid) {
        return sendJson(response, 401, { message: 'Código de acceso incorrecto.' });
      }
      const token = jwt.sign({ scope: 'pbx_monitor' }, jwtSecret, { expiresIn: '24h' });
      const secure = process.env.NODE_ENV === 'production' ? '; Secure' : '';
      response.setHeader('Set-Cookie', `radar_monitor_token=${token}; Path=/api; HttpOnly; SameSite=Lax; Max-Age=86400${secure}`);
      return sendJson(response, 200, { ok: true, token });
    }

    type InventoryPortalSession =
      | { kind: 'global'; role: 'inventory_portal' }
      | { kind: 'user'; role: string; user: { id: number; name: string; email: string; role: string } };

    const verifyInventoryPortalToken = async (req: IncomingMessage): Promise<InventoryPortalSession | null> => {
      if (!jwtSecret) return null;
      const authHeader = String(req.headers.authorization || '');
      const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
      const cookieToken = (req.headers.cookie || '')
        .split(';')
        .map(part => part.trim())
        .find(part => part.startsWith('radar_inv_token='))
        ?.slice('radar_inv_token='.length) || '';
      const token = bearer || cookieToken;
      if (!token) return null;
      try {
        const decoded = jwt.verify(token, jwtSecret, { algorithms: ['HS256'] }) as {
          scope?: string;
          sessionVersion?: number;
          userAuth?: boolean;
          sub?: string | number;
        };
        if (decoded?.scope !== 'inventory_portal') return null;
        if (decoded.userAuth === true) {
          const userId = Number(decoded.sub);
          if (!Number.isFinite(userId) || userId <= 0) return null;
          const [userRows] = await pool.query<RowDataPacket[]>(
            'SELECT id, name, email, role, active, session_version FROM users WHERE id = ? AND deleted_at IS NULL LIMIT 1',
            [userId],
          );
          const user = userRows[0];
          if (!user || !user.active) return null;
          const sessionVersion = Number(user.session_version ?? 1) || 1;
          if (Number(decoded.sessionVersion) !== sessionVersion) return null;
          const role = normalizeAuthRole(user.role);
          return {
            kind: 'user',
            role,
            user: { id: Number(user.id), name: String(user.name || ''), email: String(user.email || ''), role },
          };
        }
        const [settingRows] = await pool.query<RowDataPacket[]>(
          "SELECT setting_key, setting_value FROM app_settings WHERE setting_key IN ('inventory.global_access_code_hash', 'inventory.global_code_version')",
        );
        const map = new Map(settingRows.map((r) => [String(r.setting_key), String(r.setting_value ?? '')]));
        const hash = (map.get('inventory.global_access_code_hash') || '').trim();
        if (!hash) return null;
        const version = Number(map.get('inventory.global_code_version') || 1) || 1;
        if (decoded.sessionVersion !== undefined && Number(decoded.sessionVersion) !== version) return null;
        return { kind: 'global', role: 'inventory_portal' };
      } catch {
        return null;
      }
    };

    if (request.method === 'GET' && pathname === '/api/inventory/portal-session') {
      const portalSession = await verifyInventoryPortalToken(request);
      return sendJson(response, 200, {
        authenticated: Boolean(portalSession),
        user: portalSession?.kind === 'user' ? portalSession.user : null,
      });
    }

    if (request.method === 'POST' && pathname === '/api/inventory/portal-logout') {
      const secure = process.env.NODE_ENV === 'production' ? '; Secure' : '';
      response.setHeader('Set-Cookie', `radar_inv_token=; Path=/api; HttpOnly; SameSite=Lax; Max-Age=0${secure}`);
      return sendJson(response, 200, { ok: true });
    }

    if (request.method === 'POST' && pathname === '/api/inventory/portal-auth') {
      if (!jwtSecret) return sendJson(response, 503, { message: 'Autenticacion no configurada' });
      const rateKey = `inv-portal:${ipAddress}`;
      if (isLoginRateLimited(rateKey)) {
        return sendJson(response, 429, { message: 'Demasiados intentos fallidos. Espera 15 minutos antes de volver a intentar.' });
      }
      const body = z.object({ code: z.string().trim().min(1).max(64) }).parse(await readBody(request));
      const [settingRows] = await pool.query<RowDataPacket[]>(
        "SELECT setting_key, setting_value FROM app_settings WHERE setting_key IN ('inventory.global_access_code_hash', 'inventory.global_code_version')",
      );
      const invMap = new Map(settingRows.map((r) => [String(r.setting_key), String(r.setting_value ?? '')]));
      const hash = (invMap.get('inventory.global_access_code_hash') || '').trim();
      const version = Number(invMap.get('inventory.global_code_version') || 1) || 1;
      if (!hash) {
        return sendJson(response, 403, { message: 'El código global de Inventario no ha sido configurado en Configuración del Sistema.' });
      }
      const valid = await bcrypt.compare(body.code, hash);
      if (!valid) {
        recordLoginFailure(rateKey);
        return sendJson(response, 401, { message: 'Código de acceso incorrecto.' });
      }
      resetLoginAttempts(rateKey);
      const token = jwt.sign(
        { sub: 'inventory-portal', role: 'inventory_portal', scope: 'inventory_portal', sessionVersion: version },
        jwtSecret,
        { expiresIn: '24h' },
      );
      const secure = process.env.NODE_ENV === 'production' ? '; Secure' : '';
      response.setHeader('Set-Cookie', `radar_inv_token=${token}; Path=/api; HttpOnly; SameSite=Lax; Max-Age=86400${secure}`);
      void recordAuditLog(pool, {
        action: 'LOGIN_SUCCESS',
        resourceType: 'auth',
        details: { role: 'inventory_portal', method: 'inventory_global_code' },
        ipAddress,
        userAgent: request.headers['user-agent'] || null,
      });
      return sendJson(response, 200, { ok: true, token });
    }

    if (request.method === 'POST' && pathname === '/api/inventory/portal-user-auth') {
      if (!jwtSecret) return sendJson(response, 503, { message: 'Autenticacion no configurada' });
      const rateKey = `inv-portal-user:${ipAddress}`;
      if (isLoginRateLimited(rateKey)) {
        return sendJson(response, 429, { message: 'Demasiados intentos fallidos. Espera 15 minutos antes de volver a intentar.' });
      }
      const credentials = loginSchema.parse(await readBody(request));
      const email = credentials.email.toLowerCase();
      const accountKey = `inv-account:${email}`;
      if (isLoginRateLimited(accountKey)) {
        return sendJson(response, 429, { message: 'Demasiados intentos fallidos. Espera 15 minutos antes de volver a intentar.' });
      }
      const [userRows] = await pool.query<RowDataPacket[]>(
        'SELECT id, name, email, password, role, active, session_version FROM users WHERE email = ? AND deleted_at IS NULL LIMIT 1',
        [email],
      );
      const user = userRows[0];
      const validPassword = user ? await bcrypt.compare(credentials.password, String(user.password || '')) : false;
      const role = user ? normalizeAuthRole(user.role) : '';
      const allowed = (INVENTORY_READ_ROLES as readonly string[]).includes(role);
      if (!user || !validPassword || !user.active || !allowed) {
        recordLoginFailure(rateKey);
        recordLoginFailure(accountKey);
        return sendJson(response, 401, { message: 'Correo o contraseña incorrectos' });
      }
      resetLoginAttempts(rateKey);
      resetLoginAttempts(accountKey);
      const sessionVersion = Number(user.session_version ?? 1) || 1;
      const token = jwt.sign(
        { sub: user.id, role: user.role, email: user.email, scope: 'inventory_portal', userAuth: true, sessionVersion },
        jwtSecret,
        { expiresIn: '12h' },
      );
      const secure = process.env.NODE_ENV === 'production' ? '; Secure' : '';
      response.setHeader('Set-Cookie', `radar_inv_token=${token}; Path=/api; HttpOnly; SameSite=Lax; Max-Age=43200${secure}`);
      void recordAuditLog(pool, {
        userId: Number(user.id),
        username: String(user.email || ''),
        action: 'LOGIN_SUCCESS',
        resourceType: 'auth',
        details: { role, method: 'inventory_user' },
        ipAddress,
        userAgent: request.headers['user-agent'] || null,
      });
      return sendJson(response, 200, {
        ok: true,
        token,
        user: { id: Number(user.id), name: String(user.name || ''), email: String(user.email || ''), role },
      });
    }

    if (await handleGoogleSheetsSyncRequest(pool, request, response, pathname)) return;

    const PBX_MONITOR_READ_PATHS = new Set([
      '/api/pbx/calls/active',
      '/api/pbx/calls',
      '/api/pbx/analytics',
      '/api/pbx/presence',
      '/api/pbx/stream',
      '/api/pbx/widget-summary',
    ]);
    const protectedPath = pathname.startsWith('/api/') || pathname.startsWith('/uploads/');
    const rawClaims = protectedPath ? verifyToken(request) as Claims | null : null;
    const rawClaimsRevoked = Boolean(rawClaims?.sub && !(await userIsActive(rawClaims)));
    const authenticatedClaims = rawClaims && !rawClaimsRevoked ? rawClaims : null;
    const isMonitorCallAudioRoute =
      /^\/api\/pbx\/calls\/[^/]+\/(recording|qa)$/.test(pathname) &&
      (request.method === 'GET' || request.method === 'POST');
    const hasMonitorAccess =
      !authenticatedClaims &&
      ((request.method === 'GET' && PBX_MONITOR_READ_PATHS.has(pathname)) || isMonitorCallAudioRoute) &&
      verifyPbxMonitorToken(request);
    const isInventoryPortalRoute =
      (pathname === '/api/inventory' && (request.method === 'GET' || request.method === 'POST')) ||
      (pathname === '/api/inventory/export.csv' && request.method === 'GET') ||
      (/^\/api\/inventory\/\d+$/.test(pathname) && (request.method === 'GET' || request.method === 'PUT' || request.method === 'DELETE')) ||
      (pathname === '/api/print-jobs' && (request.method === 'GET' || request.method === 'POST'));
    const inventoryPortalSession =
      !authenticatedClaims && isInventoryPortalRoute ? await verifyInventoryPortalToken(request) : null;
    const effectiveInventoryClaims: Claims | null = authenticatedClaims || (inventoryPortalSession
      ? inventoryPortalSession.kind === 'user'
        ? { sub: String(inventoryPortalSession.user.id), role: inventoryPortalSession.user.role, email: inventoryPortalSession.user.email, scope: 'inventory_portal' }
        : { sub: 'inventory-portal', role: 'inventory_portal', email: 'inv@radar.local', scope: 'inventory_portal' }
      : null);
    if (protectedPath && !authenticatedClaims && !hasMonitorAccess && !inventoryPortalSession) {
      return sendJson(response, 401, {
        message: rawClaimsRevoked ? 'Sesión no válida o revocada' : 'Autenticación requerida',
      });
    }
    if (['GET', 'HEAD'].includes(request.method || '') && pathname.startsWith('/uploads/backups/')) {
      if (!requireRole(response, authenticatedClaims, 'admin')) return;
      response.writeHead(308, { Location: `/api${pathname}`, 'Cache-Control': 'no-store' });
      return response.end();
    }
    const sensitiveSystemPath = pathname.startsWith('/api/system/') ||
      pathname.startsWith('/api/uploads/backups/') || pathname.startsWith('/uploads/backups/');
    const userManagementWrite = /^\/api\/users(?:\/\d+)?$/.test(pathname) && isUnsafeMethod(request.method);
    if (sensitiveSystemPath || userManagementWrite) {
      if (!requireRole(response, authenticatedClaims, 'admin')) return;
      if (!financeVaultExpiry(request, authenticatedClaims)) {
        return sendJson(response, 403, { code: 'FINANCE_LOCKED', message: 'Desbloquea la boveda antes de acceder a respaldos, auditoria o administrar usuarios' });
      }
    }
    const writeRateSub = authenticatedClaims?.sub || (inventoryPortalSession ? `inv-portal:${ipAddress}` : null);
    if (writeRateSub && isUnsafeMethod(request.method)) {
      const sensitive = pathname.startsWith('/api/auth/') || pathname.includes('/backup') || pathname === '/api/upload' || pathname.startsWith('/api/wasender/');
      const retryAfter = rateLimit(`writes:${sensitive ? 'sensitive' : 'general'}:${writeRateSub}`, sensitive ? 30 : 120, 60_000);
      if (retryAfter) {
        response.setHeader('Retry-After', retryAfter);
        return sendJson(response, 429, { message: 'Demasiadas operaciones. Espera un minuto antes de continuar.' });
      }
    }
    if (await handleAnalyticsRequest(request, response, pathname, authenticatedClaims)) return;
    if (await handleFinanceRequest(request, response, pathname, authenticatedClaims)) return;
    if (authenticatedClaims && await handleWorkflowRequest(request, response, pathname, authenticatedClaims, pool, broadcastRealtimeEvent)) return;
    if (authenticatedClaims && await handlePaymentRequest(request, response, pathname, authenticatedClaims, pool, broadcastRealtimeEvent)) return;
    if (authenticatedClaims && await handleAftersalesRequest(request, response, pathname, authenticatedClaims, pool, broadcastRealtimeEvent)) return;
    if (authenticatedClaims && await handleOrderTimelineRequest(request, response, pathname, authenticatedClaims, pool, broadcastRealtimeEvent)) return;
    if (await handleDeliveryScheduleRequest(request, response, pathname, authenticatedClaims, pool, broadcastRealtimeEvent)) return;
    if (effectiveInventoryClaims && await handlePrintJobsUserRequest(request, response, pathname, effectiveInventoryClaims, pool, broadcastRealtimeEvent)) return;
    if (['POST', 'PUT', 'DELETE'].includes(request.method || '') && /^\/api\/(?:claims|refunds)(?:\/(?:REC-|REF-)?\d+)?$/.test(pathname)) {
      return sendJson(response, 409, { message: 'Gestiona la incidencia desde Garantía, reclamos y devoluciones de la orden. Actualiza la aplicación para usar el flujo verificable.' });
    }
    if (pathname === '/api/auth/2fa/vault' && request.method === 'GET') {
      if (!requireRole(response, authenticatedClaims, 'admin')) return;
      const expiresAt = financeVaultExpiry(request, authenticatedClaims);
      return sendJson(response, 200, { unlocked: Boolean(expiresAt), expiresAt });
    }
    if (pathname === '/api/auth/2fa/lock' && request.method === 'POST') {
      if (!requireRole(response, authenticatedClaims, 'admin')) return;
      lockFinanceVault(request, response);
      return sendJson(response, 200, { ok: true });
    }

    // ==========================================
    // 2FA OTP SECURITY GATE (RELACIÓN SEMANAL & FINANZAS)
    // ==========================================
    if (authenticatedClaims?.sub && request.method === 'POST' && pathname === '/api/auth/2fa/request-otp') {
      if (!requireRole(response, authenticatedClaims, 'admin')) return;
      const isProduction = process.env.NODE_ENV === 'production';
      if (isProduction && (!wasender.configured || wasender.isTestMode)) {
        return sendJson(response, 503, { message: 'WhatsApp no esta disponible como factor seguro en esta instalacion. Usa Authenticator o un codigo de respaldo existente.' });
      }
      const now = Date.now();
      if (activeFinancial2FA && (now - activeFinancial2FA.requestedAt) < 5000 && !activeFinancial2FA.used) {
        const remaining = Math.max(1, Math.ceil((activeFinancial2FA.expiresAt - now) / 1000));
        return sendJson(response, 429, {
          ok: false,
          message: 'Por favor espera unos segundos antes de solicitar otro código.',
          cooldownSeconds: remaining,
        });
      }

      // 1. Generate single-use 6-digit random code
      const otpCode = crypto.randomInt(100000, 1000000).toString();

      // 2. Lookup Super Admin phone number
      const [adminRows] = await pool.query<RowDataPacket[]>(
        "SELECT id, name, phone FROM users WHERE role = 'admin' AND active = 1 AND deleted_at IS NULL ORDER BY id ASC LIMIT 1"
      );
      const adminUser = adminRows[0];
      if (!adminUser?.phone) {
        return sendJson(response, 503, {
          message: 'El Super Admin no tiene teléfono configurado para recibir el código. Configúralo en Usuarios o usa Authenticator.',
        });
      }
      const targetPhone = formatWasenderPhone(adminUser.phone);

      // 3. Store active 2FA state with strictly 1-minute (60s) expiration and single-use flag
      activeFinancial2FA = {
        code: otpCode,
        expiresAt: now + 60 * 1000, // 1 minute expiration
        used: false,
        requestedAt: now,
        requestedByUserId: Number(authenticatedClaims.sub),
        targetPhone,
      };

      let dispatched = false;
      let warning: string | undefined;
      const localOtpDevCode = !isProduction && process.env.LOCAL_OTP_DEVCODE?.trim().toLowerCase() === 'true';
      if (wasender.configured && !wasender.isTestMode) {
        try {
          const textMessage = formatOtp2FAMessage({
            code: otpCode,
            userName: adminUser?.name || 'Super Admin',
            moduleName: 'Relación Semanal & Finanzas',
            expirationMinutes: 1,
          });
          await wasender.sendText({ to: targetPhone, text: textMessage });
          dispatched = true;
        } catch (err) {
          warning = err instanceof Error ? err.message : 'Error al despachar mensaje WhatsApp';
          console.error('[2FA OTP] Error enviando WhatsApp a Super Admin:', err);
        }
      } else if (localOtpDevCode) {
        dispatched = true;
        console.log(`[2FA OTP LOCAL DEV] PIN generado para Super Admin: ${otpCode}`);
      }

      console.log('[2FA OTP] Solicitud de código procesada; no se registra el secreto');
      if (!dispatched) {
        activeFinancial2FA = null;
        return sendJson(response, 503, { message: 'No se pudo enviar el código por WhatsApp. La bóveda permanece bloqueada.' });
      }

      void recordAuditLog(pool, {
        userId: Number(authenticatedClaims.sub),
        username: authenticatedClaims.email,
        action: '2FA_REQUESTED',
        resourceType: '2fa',
        details: { targetPhoneMasked: `***${targetPhone.slice(-4)}` },
        ipAddress: request.socket.remoteAddress || 'unknown',
        userAgent: request.headers['user-agent'] || null,
      });

      return sendJson(response, 200, {
        ok: true,
        dispatched,
        message: localOtpDevCode
          ? `[Modo Local] PIN generado: ${otpCode}`
          : 'Código de verificación enviado al administrador por WhatsApp',
        cooldownSeconds: 60,
        expiresInSeconds: 60,
        targetPhoneMasked: `***${targetPhone.slice(-4)}`,
        warning,
        ...(localOtpDevCode ? { devCode: otpCode } : {}),
      });
    }

    // ==========================================
    // BACKUP 2FA: GOOGLE AUTHENTICATOR (RFC 6238 TOTP)
    // ==========================================
    if (authenticatedClaims?.sub && request.method === 'GET' && pathname === '/api/auth/2fa/totp-setup') {
      if (!requireRole(response, authenticatedClaims, 'admin')) return;

      const [userRows] = await pool.query<RowDataPacket[]>(
        'SELECT id, name, email, totp_secret, backup_codes FROM users WHERE id = ? AND deleted_at IS NULL LIMIT 1',
        [authenticatedClaims.sub]
      );
      const user = userRows[0];
      if (!user) {
        return sendJson(response, 404, { ok: false, message: 'Usuario no encontrado' });
      }

      // If TOTP is already configured, require unlocked vault to re-view secret/QR
      if (user.totp_secret && !financeVaultExpiry(request, authenticatedClaims)) {
        return sendJson(response, 403, { message: 'Desbloquea la bóveda antes de consultar la configuración de autenticación' });
      }

      let secret = user.totp_secret;
      if (!secret) {
        secret = generateTotpSecret(20);
        await pool.execute('UPDATE users SET totp_secret = ? WHERE id = ?', [secret, user.id]);
      }

      let backupCodes: BackupCodeItem[] = [];
      try {
        if (user.backup_codes) {
          backupCodes = typeof user.backup_codes === 'string' ? JSON.parse(user.backup_codes) : user.backup_codes;
        }
      } catch {
        backupCodes = [];
      }

      if (!Array.isArray(backupCodes) || backupCodes.length === 0) {
        backupCodes = generateBackupCodes(8);
        await pool.execute('UPDATE users SET backup_codes = ? WHERE id = ?', [
          JSON.stringify(backupCodes),
          user.id,
        ]);
      }

      const accountName = user.email || user.name || 'Super Admin';
      const otpUri = getTotpUri(secret, accountName, 'Radar 3.0');
      const qrCodeDataUrl = await QRCode.toDataURL(otpUri, {
        margin: 2,
        width: 280,
        color: { dark: '#040814', light: '#ffffff' },
      });

      return sendJson(response, 200, {
        ok: true,
        secret,
        qrCodeDataUrl,
        otpUri,
        accountName,
        backupCodes,
      });
    }

    if (authenticatedClaims?.sub && request.method === 'POST' && pathname === '/api/auth/2fa/backup-codes-reset') {
      if (!requireRole(response, authenticatedClaims, 'admin')) return;
      if (!financeVaultExpiry(request, authenticatedClaims)) return sendJson(response, 403, { message: 'Desbloquea la bóveda antes de regenerar códigos' });

      const newBackupCodes = generateBackupCodes(8);
      await pool.execute('UPDATE users SET backup_codes = ? WHERE id = ?', [
        JSON.stringify(newBackupCodes),
        authenticatedClaims.sub,
      ]);
      revokeFinanceVaults(authenticatedClaims.sub);
      lockFinanceVault(request, response);
      if (activeFinancial2FA?.requestedByUserId === Number(authenticatedClaims.sub)) activeFinancial2FA = null;
      void recordAuditLog(pool, { userId: Number(authenticatedClaims.sub), action: '2FA_FACTOR_CHANGED',
        resourceType: '2fa', details: { method: 'backup_codes' }, ipAddress: clientAddress(request) });

      return sendJson(response, 200, {
        ok: true,
        backupCodes: newBackupCodes,
        message: '8 nuevos códigos de seguridad de respaldo generados exitosamente.',
      });
    }

    if (authenticatedClaims?.sub && request.method === 'POST' && pathname === '/api/auth/2fa/totp-reset') {
      if (!requireRole(response, authenticatedClaims, 'admin')) return;
      if (!financeVaultExpiry(request, authenticatedClaims)) return sendJson(response, 403, { message: 'Desbloquea la bóveda antes de cambiar Authenticator' });

      const newSecret = generateTotpSecret(20);
      await pool.execute('UPDATE users SET totp_secret = ? WHERE id = ?', [newSecret, authenticatedClaims.sub]);
      revokeFinanceVaults(authenticatedClaims.sub);
      lockFinanceVault(request, response);
      if (activeFinancial2FA?.requestedByUserId === Number(authenticatedClaims.sub)) activeFinancial2FA = null;
      void recordAuditLog(pool, { userId: Number(authenticatedClaims.sub), action: '2FA_FACTOR_CHANGED',
        resourceType: '2fa', details: { method: 'totp' }, ipAddress: clientAddress(request) });

      const [userRows] = await pool.query<RowDataPacket[]>(
        'SELECT name, email FROM users WHERE id = ? LIMIT 1',
        [authenticatedClaims.sub]
      );
      const user = userRows[0];
      const accountName = user?.email || user?.name || 'Super Admin';
      const otpUri = getTotpUri(newSecret, accountName, 'Radar 3.0');
      const qrCodeDataUrl = await QRCode.toDataURL(otpUri, {
        margin: 2,
        width: 280,
        color: { dark: '#040814', light: '#ffffff' },
      });

      return sendJson(response, 200, {
        ok: true,
        secret: newSecret,
        qrCodeDataUrl,
        otpUri,
        message: 'Nueva clave de Google Authenticator generada exitosamente.',
      });
    }

    if (authenticatedClaims?.sub && request.method === 'POST' && pathname === '/api/auth/2fa/verify-otp') {
      if (!requireRole(response, authenticatedClaims, 'admin')) return;
      const data = verifyOtpSchema.parse(await readBody(request));
      const cleanCode = data.code.replace(/[^a-zA-Z0-9]/g, '').trim();
      const now = Date.now();
      const ip = clientAddress(request);
      const userAgent = request.headers['user-agent'] || null;
      const userKey = String(authenticatedClaims.sub);
      if ((twoFactorFailures.get(userKey) || 0) >= 5) {
        return sendJson(response, 429, { message: 'Demasiados intentos. Espera antes de volver a verificar.' });
      }

      const handleFailed2FA = (reason: string) => {
        const failCount = (twoFactorFailures.get(userKey) || 0) + 1;
        twoFactorFailures.set(userKey, failCount);
        if (failCount === 1) setTimeout(() => twoFactorFailures.delete(userKey), 15 * 60 * 1000).unref();

        void recordAuditLog(pool, {
          userId: Number(authenticatedClaims.sub),
          username: authenticatedClaims.email,
          action: '2FA_FAILED',
          resourceType: '2fa',
          details: { attempt: failCount, reason },
          ipAddress: ip,
          userAgent,
        });

        if (failCount >= 3) {
          const alertMsg = formatAlertaSeguridadMessage({
            event: 'Múltiples intentos fallidos de verificación 2FA',
            username: authenticatedClaims.email,
            ipAddress: ip,
            details: `Se registraron ${failCount} intentos fallidos consecutivos de código 2FA.`,
          });
          void dispatchSystemNotification(pool, wasender, 'ALERTA_SEGURIDAD', alertMsg).catch((err) => {
            console.error('[Alerta Seguridad Dispatch] Error:', err);
          });
          void recordAuditLog(pool, {
            userId: Number(authenticatedClaims.sub),
            username: authenticatedClaims.email,
            action: 'SECURITY_ALERT_TRIGGERED',
            resourceType: '2fa',
            details: { consecutiveFailures: failCount, alertSentTo: 'Super Admin' },
            ipAddress: ip,
            userAgent,
          });
        }
      };

      // 1. Check if code matches Google Authenticator (TOTP RFC 6238) backup
      const [userRows] = await pool.query<RowDataPacket[]>(
        'SELECT id, name, email, role, totp_secret, backup_codes FROM users WHERE id = ? AND deleted_at IS NULL LIMIT 1',
        [authenticatedClaims.sub]
      );
      const callerUser = userRows[0];
      let verifiedViaTotp = false;

      if (callerUser?.totp_secret && verifyTotpCode(callerUser.totp_secret, cleanCode, 2, now)) {
        verifiedViaTotp = true;
      }

      if (verifiedViaTotp) {
        twoFactorFailures.delete(userKey);
        if (activeFinancial2FA) {
          activeFinancial2FA.used = true;
        }

        void recordAuditLog(pool, {
          userId: Number(authenticatedClaims.sub),
          username: authenticatedClaims.email,
          action: '2FA_VERIFIED',
          resourceType: '2fa',
          details: { verified: true, method: 'google_authenticator_totp' },
          ipAddress: ip,
          userAgent,
        });

        // Renovar cookie de sesión fresca al verificar 2FA
        const refreshedToken = jwt.sign(
          { sub: authenticatedClaims.sub, role: authenticatedClaims.role, email: authenticatedClaims.email, sessionVersion: authenticatedClaims.sessionVersion },
          jwtSecret,
          { expiresIn: '8h' }
        );
        setSessionCookie(response, refreshedToken);
        const expiresAt = unlockFinanceVault(response, authenticatedClaims, refreshedToken);

        return sendJson(response, 200, {
          ok: true,
          verified: true,
          method: 'totp',
          expiresAt,
          message: 'Bóveda financiera 2FA desbloqueada exitosamente mediante Google Authenticator.',
        });
      }

      // 2. Check if code matches an Emergency Backup Security Code (One-time use)
      let verifiedViaBackup = false;

      const checkAndRedeemBackupCode = async (targetUser: RowDataPacket) => {
        if (!targetUser?.backup_codes) return false;
        const connection = await pool.getConnection();
        try {
          await connection.beginTransaction();
          const [rows] = await connection.query<RowDataPacket[]>('SELECT backup_codes FROM users WHERE id=? FOR UPDATE', [targetUser.id]);
          const storedCodes = rows[0]?.backup_codes;
          const parsedCodes: BackupCodeItem[] = typeof storedCodes === 'string' ? JSON.parse(storedCodes) : storedCodes;
          const { valid, updatedCodes } = verifyAndConsumeBackupCode(parsedCodes, cleanCode);
          if (valid) {
            await connection.execute('UPDATE users SET backup_codes = ? WHERE id = ?', [
              JSON.stringify(updatedCodes),
              targetUser.id,
            ]);
            await connection.commit();
            return true;
          }
          await connection.rollback();
        } catch (err) {
          await connection.rollback();
          throw err;
        } finally { connection.release(); }
        return false;
      };

      if (callerUser && await checkAndRedeemBackupCode(callerUser)) {
        verifiedViaBackup = true;
      }

      if (verifiedViaBackup) {
        twoFactorFailures.delete(userKey);
        if (activeFinancial2FA) {
          activeFinancial2FA.used = true;
        }

        void recordAuditLog(pool, {
          userId: Number(authenticatedClaims.sub),
          username: authenticatedClaims.email,
          action: '2FA_VERIFIED',
          resourceType: '2fa',
          details: { verified: true, method: 'backup_security_code' },
          ipAddress: ip,
          userAgent,
        });

        // Renovar cookie de sesión fresca al verificar 2FA con código de respaldo
        const refreshedToken = jwt.sign(
          { sub: authenticatedClaims.sub, role: authenticatedClaims.role, email: authenticatedClaims.email, sessionVersion: authenticatedClaims.sessionVersion },
          jwtSecret,
          { expiresIn: '8h' }
        );
        setSessionCookie(response, refreshedToken);
        const expiresAt = unlockFinanceVault(response, authenticatedClaims, refreshedToken);

        return sendJson(response, 200, {
          ok: true,
          verified: true,
          method: 'backup_code',
          expiresAt,
          message: 'Bóveda financiera 2FA desbloqueada exitosamente mediante Código de Respaldo de Emergencia.',
        });
      }

      // 3. Check WhatsApp OTP code
      if (!activeFinancial2FA) {
        handleFailed2FA('No hay código activo o código incorrecto');
        return sendJson(response, 400, {
          ok: false,
          verified: false,
          message: 'Código incorrecto. Ingresa el PIN recibido por WhatsApp, el código de Google Authenticator o un código de respaldo.',
        });
      }

      if (activeFinancial2FA.used || activeFinancial2FA.requestedByUserId !== Number(authenticatedClaims.sub)) {
        handleFailed2FA('Código ya utilizado');
        return sendJson(response, 400, {
          ok: false,
          verified: false,
          message: 'Este código de verificación ya fue utilizado. Por favor solicita un nuevo código o usa Google Authenticator.',
        });
      }

      if (now > activeFinancial2FA.expiresAt) {
        handleFailed2FA('Código expirado');
        return sendJson(response, 400, {
          ok: false,
          verified: false,
          message: 'El código de verificación de WhatsApp ha expirado (1 minuto). Solicita uno nuevo o usa Google Authenticator.',
        });
      }

      if (activeFinancial2FA.code !== cleanCode) {
        handleFailed2FA('Código incorrecto');
        return sendJson(response, 400, {
          ok: false,
          verified: false,
          message: 'Código de verificación incorrecto. Revisa el mensaje de WhatsApp o el código de Google Authenticator.',
        });
      }

      // Mark single-use code as used immediately and reset failure count
      activeFinancial2FA.used = true;
      twoFactorFailures.delete(userKey);

      void recordAuditLog(pool, {
        userId: Number(authenticatedClaims.sub),
        username: authenticatedClaims.email,
        action: '2FA_VERIFIED',
        resourceType: '2fa',
        details: { verified: true, method: 'whatsapp' },
        ipAddress: ip,
        userAgent,
      });

      // Renovar cookie de sesión fresca al verificar 2FA con WhatsApp
      const refreshedToken = jwt.sign(
        { sub: authenticatedClaims.sub, role: authenticatedClaims.role, email: authenticatedClaims.email, sessionVersion: authenticatedClaims.sessionVersion },
        jwtSecret,
        { expiresIn: '8h' }
      );
      setSessionCookie(response, refreshedToken);
      const expiresAt = unlockFinanceVault(response, authenticatedClaims, refreshedToken);

      return sendJson(response, 200, {
        ok: true,
        verified: true,
        method: 'whatsapp',
        expiresAt,
        message: 'Sesión financiera 2FA desbloqueada exitosamente.',
      });
    }

    if (authenticatedClaims?.sub && request.method === 'PUT' && pathname === '/api/auth/profile') {

      const payload = userProfileUpdateSchema.parse(await readBody(request));
      const currentUserId = authenticatedClaims.sub;
      const [currentRows] = await pool.query<RowDataPacket[]>(
        'SELECT email,phone,password FROM users WHERE id=? AND deleted_at IS NULL LIMIT 1', [currentUserId],
      );
      if (!currentRows[0]) return sendJson(response, 404, { message: 'Usuario no encontrado' });
      const phoneChanged = (payload.phone?.trim() || '') !== (currentRows[0].phone || '');
      const emailChanged = payload.email.toLowerCase() !== currentRows[0].email.toLowerCase();
      const factorChanged = authenticatedClaims.role === 'admin' && phoneChanged;
      if (factorChanged && !financeVaultExpiry(request, authenticatedClaims)) {
        return sendJson(response, 403, { code: 'FINANCE_LOCKED', message: 'Desbloquea la boveda con tu factor actual antes de cambiar el telefono de seguridad' });
      }
      if (payload.newPassword || emailChanged || factorChanged) {
        if (!payload.currentPassword || !await bcrypt.compare(payload.currentPassword, String(currentRows[0].password))) {
          return sendJson(response, 400, { message: 'Confirma tu contraseña actual para cambiar correo, contraseña o telefono de seguridad' });
        }
      }

      const [existing] = await pool.query<RowDataPacket[]>(
        'SELECT id FROM users WHERE email = ? AND id != ? AND deleted_at IS NULL LIMIT 1',
        [payload.email.toLowerCase(), currentUserId]
      );
      if (existing.length > 0) {
        return sendJson(response, 409, { message: 'El correo electrónico ya está en uso por otro usuario' });
      }

      let passwordClause = '';
      const profilePbxParsed = payload.pbx_extension !== undefined ? parsePbxExtensions(payload.pbx_extension) : null;
      const profilePbxPrimary = payload.pbx_extension !== undefined
        ? (profilePbxParsed && profilePbxParsed.length ? profilePbxParsed[0] : (payload.pbx_extension ? payload.pbx_extension.trim().slice(0, 16) : null))
        : null;
      const profilePbxFull = payload.pbx_extension !== undefined
        ? (profilePbxParsed && profilePbxParsed.length ? profilePbxParsed.join(', ') : (payload.pbx_extension ? payload.pbx_extension.trim().slice(0, 120) : null))
        : null;
      const params: (string | number | null)[] = [
        payload.name,
        payload.email.toLowerCase(),
        payload.phone ? payload.phone.trim() : null,
        profilePbxPrimary,
        profilePbxFull,
        payload.avatar_url ? payload.avatar_url.trim() : null,
      ];

      if (payload.newPassword) {
        const newHash = await bcrypt.hash(payload.newPassword, 12);
        passwordClause = ', password = ?, password_changed_at=CURRENT_TIMESTAMP';
        params.push(newHash);
      }
      const revokeSessions = Boolean(payload.newPassword || emailChanged || factorChanged);
      if (revokeSessions) passwordClause += ', session_version=session_version+1';

      params.push(currentUserId);

      await pool.execute(
        `UPDATE users SET name = ?, email = ?, phone = ?, pbx_extension = COALESCE(?, pbx_extension), pbx_extensions = COALESCE(?, pbx_extensions), avatar_url = ? ${passwordClause}, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND deleted_at IS NULL`,
        params
      );
      if (revokeSessions) {
        revokeFinanceVaults(currentUserId);
        lockFinanceVault(request, response);
        if (activeFinancial2FA?.requestedByUserId === Number(currentUserId)) activeFinancial2FA = null;
        const token = jwt.sign({
          sub: currentUserId, role: authenticatedClaims.role, email: payload.email.toLowerCase(),
          sessionVersion: Number(authenticatedClaims.sessionVersion) + 1,
        }, jwtSecret, { expiresIn: '8h' });
        setSessionCookie(response, token);
      }

      const [rows] = await pool.query<RowDataPacket[]>(
        "SELECT id, name, email, phone, COALESCE(NULLIF(TRIM(pbx_extensions), ''), pbx_extension) AS pbx_extension, avatar_url, role, permissions, theme, active, created_at, updated_at FROM users WHERE id = ? AND deleted_at IS NULL LIMIT 1",
        [currentUserId]
      );
      if (!rows[0]) return sendJson(response, 404, { message: 'Usuario no encontrado' });
      void recordAuditLog(pool, {
        userId: Number(currentUserId),
        username: payload.email,
        action: 'USER_UPDATED',
        resourceType: 'profile',
        details: { name: payload.name, email: payload.email, passwordChanged: Boolean(payload.newPassword), factorChanged },
        ipAddress: request.socket.remoteAddress || 'unknown',
        userAgent: request.headers['user-agent'] || null,
      });
      return sendJson(response, 200, {
        user: {
          ...rows[0],
          phone: rows[0].phone || '',
          avatar_url: rows[0].avatar_url || '',
          permissions: parsePermissions(rows[0].permissions),
        },
        message: 'Perfil actualizado exitosamente',
      });
    }

    if (authenticatedClaims?.sub && request.method === 'POST' && pathname === '/api/auth/change-password') {
      const payload = changePasswordSchema.parse(await readBody(request));
      const [rows] = await pool.query<RowDataPacket[]>('SELECT password FROM users WHERE id = ? AND deleted_at IS NULL LIMIT 1', [authenticatedClaims.sub]);
      if (!rows[0]) return sendJson(response, 404, { message: 'Usuario no encontrado' });
      const valid = await bcrypt.compare(payload.currentPassword, String(rows[0].password || ''));
      if (!valid) return sendJson(response, 400, { message: 'La contraseña actual no es correcta' });

      const newHash = await bcrypt.hash(payload.newPassword, 12);
      await pool.execute('UPDATE users SET password = ?, password_changed_at = CURRENT_TIMESTAMP, session_version=session_version+1 WHERE id = ?', [newHash, authenticatedClaims.sub]);
      revokeFinanceVaults(authenticatedClaims.sub);
      lockFinanceVault(request, response);
      if (activeFinancial2FA?.requestedByUserId === Number(authenticatedClaims.sub)) activeFinancial2FA = null;

      const refreshedToken = jwt.sign(
        { sub: authenticatedClaims.sub, role: authenticatedClaims.role, email: authenticatedClaims.email, sessionVersion: Number(authenticatedClaims.sessionVersion || 1) + 1 },
        jwtSecret,
        { expiresIn: '8h' }
      );
      setSessionCookie(response, refreshedToken);

      void recordAuditLog(pool, {
        userId: Number(authenticatedClaims.sub),
        username: authenticatedClaims.email,
        action: 'PASSWORD_CHANGED',
        resourceType: 'auth',
        ipAddress: request.socket.remoteAddress || 'unknown',
        userAgent: request.headers['user-agent'] || null,
      });
      return sendJson(response, 200, { ok: true, message: 'Contraseña actualizada exitosamente' });
    }

    if (authenticatedClaims?.sub && request.method === 'GET' && pathname === '/api/me/notes') {
      return sendJson(response, 200, { content: await getPersonalNote(authenticatedClaims.sub) });
    }

    if (authenticatedClaims?.sub && request.method === 'PUT' && pathname === '/api/me/notes') {
      const note = personalNoteSchema.parse(await readBody(request));
      await savePersonalNote(authenticatedClaims.sub, note.content);
      return sendJson(response, 200, { ok: true, content: note.content });
    }

    if (authenticatedClaims?.sub && request.method === 'GET' && pathname === '/api/me/message-users') {
      return sendJson(response, 200, await getMessageUsers(authenticatedClaims.sub));
    }

    if (authenticatedClaims?.sub && request.method === 'GET' && pathname === '/api/me/messages') {
      return sendJson(response, 200, await getPersonalMessages(authenticatedClaims.sub));
    }

    if (authenticatedClaims?.sub && request.method === 'POST' && pathname === '/api/me/messages') {
      const message = personalMessageSchema.parse(await readBody(request));
      const id = await sendPersonalMessage(authenticatedClaims.sub, message.recipientId, message.subject, message.content);
      return sendJson(response, 201, { ok: true, id });
    }

    const messageId = pathname.match(/^\/api\/me\/messages\/(\d+)\/read$/)?.[1];
    if (authenticatedClaims?.sub && request.method === 'PUT' && messageId) {
      await markPersonalMessageRead(authenticatedClaims.sub, Number(messageId));
      return sendJson(response, 200, { ok: true });
    }

    // ==========================================
    // SYSTEM BACKUPS & DISASTER RECOVERY (SUPER ADMIN & SUPERVISOR CON PERMISO)
    // ==========================================
    if (request.method === 'GET' && pathname === '/api/system/backups') {
      if (!requireRoleOrPermission(response, authenticatedClaims, ['admin'], 'settings:manage')) return;
      try {
        const backups = await listBackups();
        return sendJson(response, 200, backups);
      } catch (err) {
        console.error('[GET /api/system/backups] Failed to list backups:', err);
        return sendJson(response, 503, { message: 'No fue posible cargar los respaldos. Reintenta en unos segundos.' });
      }
    }

    if (request.method === 'POST' && pathname === '/api/system/backup/create') {
      if (!requireRoleOrPermission(response, authenticatedClaims, ['admin'], 'settings:manage')) return;
      const payload = backupSnapshotCreateSchema.parse(await readBody(request));
      const result = await saveBackupSnapshot({ tag: payload.tag || 'manual' });

      const appBaseUrl = (process.env.APP_URL || `http://127.0.0.1:${port}`).replace(/\/+$/, '');

      const backupDownloadUrl = `${appBaseUrl}/api/uploads/backups/${result.filename}`;
      const backupMsg = formatRespaldoAutomaticoMessage({
        downloadUrl: backupDownloadUrl,
        offsiteCopy: result.r2Upload,
      });

      void dispatchSystemNotification(pool, wasender, 'RESPALDO_AUTOMATICO', backupMsg).catch((err) => {
        console.error('[Notification Dispatch] Error dispatching RESPALDO_AUTOMATICO:', err);
      });

      void recordAuditLog(pool, {
        userId: Number(authenticatedClaims.sub),
        username: authenticatedClaims.email,
        action: 'BACKUP_CREATED',
        resourceType: 'system_backup',
        resourceId: result.filename,
        details: {
          filename: result.filename,
          sizeBytes: result.sizeBytes,
          tag: payload.tag || 'manual',
          r2Upload: result.r2Upload,
        },
        ipAddress: request.socket.remoteAddress || 'unknown',
        userAgent: request.headers['user-agent'] || null,
      });

      return sendJson(response, 201, {
        ok: true,
        message: 'Respaldo automático generado con éxito',
        filename: result.filename,
        sizeBytes: result.sizeBytes,
        r2Upload: result.r2Upload,
      });
    }

    if (request.method === 'POST' && pathname === '/api/system/backup/restore') {
      if (!requireRoleOrPermission(response, authenticatedClaims, ['admin'], 'settings:manage')) return;
      return sendJson(response, 409, {
        code: 'RESTORE_DISABLED',
        message: 'Restauración directa deshabilitada. Valida el respaldo en una base aislada antes de planificar el reemplazo con mantenimiento y recuperación',
      });
    }

    if (request.method === 'GET' && (pathname === '/api/system/backup' || pathname === '/api/system/backup/download')) {
      if (!requireRoleOrPermission(response, authenticatedClaims, ['admin'], 'settings:manage')) return;
      const url = new URL(request.url || '/', 'http://localhost');
      const targetFile = url.searchParams.get('file');

      try {
        if (targetFile) {
          const { sql, resolvedPath } = await getBackupFileContent(targetFile);
          const baseName = path.basename(resolvedPath).replace(/\.gz$/i, '');
          const buf = Buffer.from(sql, 'utf8');
          response.writeHead(200, {
            'Cache-Control': 'no-store',
            'Content-Type': 'application/sql; charset=utf-8',
            'Content-Length': String(buf.length),
            'Content-Disposition': `attachment; filename="${baseName}"`,
          });
          response.end(buf);
          return;
        }

        const backupSql = await createDatabaseBackup();
        const date = new Date().toISOString().replace(/[:.]/g, '-');
        const downloadFilename = `radar-v3-backup-${date}.sql`;
        const buf = Buffer.from(backupSql, 'utf8');
        response.writeHead(200, {
          'Cache-Control': 'no-store',
          'Content-Type': 'application/sql; charset=utf-8',
          'Content-Length': String(buf.length),
          'Content-Disposition': `attachment; filename="${downloadFilename}"`,
        });
        response.end(buf);
        return;
      } catch (err) {
        const message = err instanceof Error ? err.message : 'No se pudo descargar el respaldo.';
        return sendJson(response, 404, { message });
      }
    }

    // ==========================================
    // SYSTEM AUDIT LOGS (ADMIN & SUPER ADMIN ONLY)
    // ==========================================
    if (request.method === 'GET' && pathname === '/api/system/audit-logs') {
      if (!requireRole(response, authenticatedClaims, 'admin')) return;
      const url = new URL(request.url || '/', 'http://localhost');
      const filters = z.object({
        limit: z.coerce.number().int().min(1).max(200).default(50),
        offset: z.coerce.number().int().min(0).default(0),
        action: z.string().max(100).optional(),
        userId: z.coerce.number().int().positive().optional(),
        startDate: z.iso.date().optional(),
        endDate: z.iso.date().optional(),
      }).parse(Object.fromEntries(url.searchParams));
      const result = await getAuditLogs(pool, filters);

      return sendJson(response, 200, result);
    }

    // ==========================================
    // ORDERS
    // ==========================================
    if (request.method === 'GET' && pathname === '/api/yard/orders') {
      if (!requireRole(response, authenticatedClaims, 'admin', 'vendedor_yarda')) return;
      const url = new URL(request.url || '/', 'http://localhost');
      const offset = z.coerce.number().int().min(0).parse(url.searchParams.get('offset') || 0);
      const limit = z.coerce.number().int().min(1).max(YARD_QUEUE_MAX_LIMIT).parse(url.searchParams.get('limit') || 50);
      const q = (url.searchParams.get('q') || '').trim().slice(0, 100);
      const [page, counts] = await Promise.all([
        getYardOrders({ limit: limit + 1, offset, q }),
        getYardQueueCounts(),
      ]);
      return sendJson(response, 200, {
        orders: page.slice(0, limit),
        counts,
        nextOffset: page.length > limit ? offset + limit : null,
      });
    }
    const yardInterchangeSuggestions = pathname.match(/^\/api\/yard\/orders\/([a-zA-Z0-9_-]+)\/interchange-suggestions$/);
    if (request.method === 'GET' && yardInterchangeSuggestions) {
      if (!requireRole(response, authenticatedClaims, 'admin')) return;
      return sendJson(
        response,
        200,
        await getOrderInterchangeSuggestions(
          (sql, values) => pool.query<RowDataPacket[]>(sql, values),
          yardInterchangeSuggestions[1],
        ),
      );
    }
    // ==========================================
    // INTERCHANGE CURATION (ADMIN ONLY)
    // ==========================================
    if (request.method === 'GET' && pathname === '/api/interchange/orders') {
      if (!requireRole(response, authenticatedClaims, 'admin')) return;
      const url = new URL(request.url || '/', 'http://localhost');
      const offset = z.coerce.number().int().min(0).parse(url.searchParams.get('offset') || 0);
      const limit = z.coerce.number().int().min(1).max(500).parse(url.searchParams.get('limit') || 200);
      const q = (url.searchParams.get('q') || '').trim().slice(0, 100);
      const filter = z.enum(['all', 'pending', 'captured']).parse(url.searchParams.get('filter') || 'all');
      return sendJson(response, 200, await listInterchangeOrders(
        (sql, values) => pool.query<RowDataPacket[]>(sql, values),
        { limit, offset, q, filter },
      ));
    }
    const interchangeOrder = pathname.match(/^\/api\/interchange\/orders\/([a-zA-Z0-9_-]+)$/);
    if (interchangeOrder && (request.method === 'GET' || request.method === 'PUT')) {
      if (!requireRole(response, authenticatedClaims, 'admin')) return;
      const runQuery = (sql: string, values?: unknown[]) => pool.query<RowDataPacket[]>(sql, values);
      const orderRef = interchangeOrder[1];
      if (request.method === 'GET') {
        const detail = await getInterchangeOrder(runQuery, orderRef);
        return detail
          ? sendJson(response, 200, detail)
          : sendJson(response, 404, { message: 'Orden no encontrada' });
      }
      const payload = z.object({
        compatibleVehicles: z.array(z.object({
          make: z.string().trim().min(1).max(60),
          model: z.string().trim().min(1).max(60),
          yearFrom: z.coerce.number().int().min(1900).max(2100),
          yearTo: z.coerce.number().int().min(1900).max(2100),
          notes: z.string().trim().max(300).optional(),
        })).max(300),
      }).parse(await readBody(request, 512 * 1024));
      const saved = await saveInterchangeEntry(
        runQuery,
        orderRef,
        payload.compatibleVehicles,
        Number(authenticatedClaims?.sub) || null,
      );
      if (!saved) return sendJson(response, 404, { message: 'Orden no encontrada' });
      await pool.execute(
        "INSERT INTO audit_logs (user_id,username,action,resource_type,resource_id,details) VALUES (?,?,'INTERCHANGE_ENTRY_SAVED','order',?,?)",
        [
          Number(authenticatedClaims?.sub) || null,
          authenticatedClaims?.username || String(authenticatedClaims?.sub || ''),
          String(saved.orderId),
          JSON.stringify({ orderCode: saved.orderCode, vehicleCount: saved.vehicles.length, vehicles: saved.vehicles }),
        ],
      );
      return sendJson(response, 200, await getInterchangeOrder(runQuery, orderRef));
    }
    if (request.method === 'GET' && pathname === '/api/orders') {
      if (!requireRole(response, authenticatedClaims, 'admin', 'operator')) return;
      const url = new URL(request.url || '/', 'http://localhost');
      const offset = z.coerce.number().int().min(0).parse(url.searchParams.get('offset') || 0);
      const limit = z.coerce.number().int().min(1).max(1000).parse(url.searchParams.get('limit') || 500);
      const q = (url.searchParams.get('q') || '').trim().slice(0, 100);
      const orders = await getOrders({ limit, offset, q: q || undefined });
      response.setHeader('X-Next-Offset', orders.length === limit ? String(offset + limit) : '');
      return sendJson(response, 200, orders);
    }
    const detailOrderId = pathname.match(/^\/api\/orders\/(\d+)$/)?.[1];
    if (request.method === 'GET' && detailOrderId) {
      if (!requireRole(response, authenticatedClaims, 'admin', 'operator')) return;
      const orders = await getOrders({ id: Number(detailOrderId), limit: 1 });
      return orders[0] ? sendJson(response, 200, orders[0]) : sendJson(response, 404, { message: 'Orden no encontrada' });
    }
    if (await handleOrderHistoryRequest(request, response, pathname, authenticatedClaims, pool)) return;

    if (request.method === 'POST' && pathname === '/api/orders') {
      if (!requireRole(response, authenticatedClaims, 'admin', 'operator', 'vendedor_yarda')) return;
      const order = orderPayloadSchema.parse(await readBody(request));
      const requestFingerprint = structuredClone(order);
      validateOrder(order, undefined, String(authenticatedClaims?.role));
      if (workflowRequired(new Date().toISOString())) {
        if (order.status === 'entregado') fail(409, 'Registra la entrega física con evidencia desde el flujo después de crear la orden.');
        order.workflowStep = 1;
      }
      if (!order.idempotencyKey) fail(400, 'La clave de idempotencia es obligatoria');
      if (!order.customer || !order.vehicle || !order.financials || !order.mainPart) {
        return sendJson(response, 400, { message: 'Cliente, vehículo, pieza y datos financieros son obligatorios' });
      }
      const connection = await pool.getConnection();
      try {
        await connection.beginTransaction();
        const replayId = await beginIdempotentRequest(connection, 'order', order.idempotencyKey!, Number(authenticatedClaims?.sub), requestFingerprint);
        if (replayId) {
          await connection.rollback();
          return sendJson(response, 200, (await getOrders({ id: replayId, limit: 1 }))[0]);
        }
        const [repeated] = await connection.query<RowDataPacket[]>('SELECT id FROM orders WHERE idempotency_key=?', [order.idempotencyKey]);
        if (repeated[0]) {
          await connection.rollback();
          return sendJson(response, 200, (await getOrders({ id: Number(repeated[0].id), limit: 1 }))[0]);
        }

        // 1. Resolve Customer ID safely (existing numeric ID or create new customer)
        let customerId: number | null = null;
        const rawCustomerId = String(order.customer.id || '').trim();
        const parsedCustomerId = Number(rawCustomerId);

        if (rawCustomerId && !Number.isNaN(parsedCustomerId) && Number.isInteger(parsedCustomerId) && parsedCustomerId > 0 && !rawCustomerId.startsWith('CUST-')) {
          const [existing] = await connection.query<RowDataPacket[]>('SELECT id FROM customers WHERE id = ? AND deleted_at IS NULL LIMIT 1', [parsedCustomerId]);
          if (existing.length > 0) {
            customerId = existing[0].id;
          }
        }

        const resolvedCustomerLanguage = ((order as any).customerLanguage || (order.customer as any)?.language || 'es') as 'es' | 'en';

        if (customerId) {
          // Existing customer records are edited only through the CRM.
        }

        if (!customerId) {
          const customerNameParts = String(order.customer.name || '').trim().split(/\s+/);
          const [customerResult] = await connection.execute<ResultSetHeader>(
            'INSERT INTO customers (first_name, last_name, phone, whatsapp, email, address_shipping, zip_code, language, company, type) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
            [
              customerNameParts[0] || 'Cliente',
              customerNameParts.slice(1).join(' ') || null,
              order.customer.phone || null,
              order.customer.phone || null,
              order.customer.email || null,
              order.customer.shippingAddress || null,
              order.customer.zip_code || null,
              resolvedCustomerLanguage,
              order.customer.company || null,
              order.customer.type || 'Particular',
            ]
          );
          customerId = customerResult.insertId;
        }

        // 2. Resolve User ID (Advisor) safely
        let assignedUserId: number | null = null;
        if (order.userId && Number.isInteger(Number(order.userId)) && Number(order.userId) > 0) {
          const [userRows] = await connection.query<RowDataPacket[]>('SELECT id FROM users WHERE id = ? AND deleted_at IS NULL LIMIT 1', [order.userId]);
          if (userRows.length > 0) assignedUserId = userRows[0].id;
        }
        if (!assignedUserId && order.advisor && order.advisor !== 'Sin asignar') {
          const [userRows] = await connection.query<RowDataPacket[]>('SELECT id FROM users WHERE name = ? AND deleted_at IS NULL LIMIT 1', [order.advisor]);
          if (userRows.length > 0) assignedUserId = userRows[0].id;
        }
        if (!assignedUserId && authenticatedClaims?.sub) {
          const authSubNum = Number(authenticatedClaims.sub);
          if (Number.isInteger(authSubNum) && authSubNum > 0) {
            const [userRows] = await connection.query<RowDataPacket[]>('SELECT id FROM users WHERE id = ? AND deleted_at IS NULL LIMIT 1', [authSubNum]);
            if (userRows.length > 0) assignedUserId = userRows[0].id;
          }
        }
        if (!assignedUserId) {
          const [firstUser] = await connection.query<RowDataPacket[]>('SELECT id FROM users WHERE deleted_at IS NULL ORDER BY id ASC LIMIT 1');
          if (firstUser.length > 0) assignedUserId = firstUser[0].id;
        }

        let isYardSale = Boolean((order as any).isYardSale);
        if (assignedUserId) {
          const [assignedUserRows] = await connection.query<RowDataPacket[]>('SELECT role FROM users WHERE id = ? LIMIT 1', [assignedUserId]);
          if (assignedUserRows[0]?.role === 'vendedor_yarda') {
            isYardSale = true;
          }
        }

        // 3. Resolve unique Order Code (VARCHAR(20))
        let orderCode = (order.code || '').trim().slice(0, 20);
        if (!orderCode) {
          orderCode = `ORD-${Math.floor(100000 + Math.random() * 900000)}`;
        }
        const [existingCode] = await connection.query<RowDataPacket[]>('SELECT id FROM orders WHERE order_code = ? LIMIT 1', [orderCode]);
        if (existingCode.length > 0) {
          orderCode = `ORD-${Date.now().toString().slice(-6)}`;
        }

        // 4. Normalize Transmission Type for ENUM('AT','MT') / VARCHAR
        const transmissionType = normalizeTransmissionType(order.vehicle.transmission);
        const isAuctionActive = Boolean((order as any).auctionActive || ((order as any).auctionLinks && (order as any).auctionLinks.length > 0));

        // 5. Insert Order
        const [orderResult] = await connection.execute<ResultSetHeader>(
          `INSERT INTO orders (order_code, vin_nr, brand, model, sub_model, year, color, mileage, product_type, transmission_type, product_specs, stock_nr, customer_id, user_id, is_yard_sale, auction_search_active, price, core_fee, down_payment, shipping_toggle, shipping_address, shipping_cost, warranty_days, status, workflow_step, description, customer_language)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            orderCode,
            order.vehicle.vin || null,
            order.vehicle.make || null,
            order.vehicle.model || null,
            order.vehicle.trim || null,
            order.vehicle.year || null,
            order.vehicle.color || null,
            order.vehicle.mileage || null,
            order.mainPart,
            transmissionType,
            order.productSpecs || null,
            order.stockNumber || null,
            customerId,
            assignedUserId,
            isYardSale ? 1 : 0,
            isAuctionActive ? 1 : 0,
            order.financials.partPrice || 0,
            order.financials.coreFee || 0,
            order.financials.downPayment || 0,
            order.deliveryType === 'envio_domicilio',
            order.customer.shippingAddress || null,
            order.financials.deliveryFee || 0,
            order.warrantyDays ?? 60,
            statusToDatabase[order.status || 'cotizacion'] || order.status || 'Cotización',
            order.workflowStep || 1,
            order.notes || null,
            resolvedCustomerLanguage,
          ]
        );
        await connection.execute(
          `UPDATE orders SET idempotency_key=?,inventory_part_id=?,shipping_zip_code=?,contact_name=?,contact_phone=?,contact_email=?,delivered_at=?,warranty_started=? WHERE id=?`,
          [order.idempotencyKey, order.inventoryPartId ?? null, order.customer.zip_code || null, order.customer.name,
            order.customer.phone || null, order.customer.email || null, toMysqlDateTime(order.deliveredAt), Boolean(order.warrantyStarted), orderResult.insertId],
        );
        await syncInventory(connection, orderResult.insertId, order.inventoryPartId, order.status || 'cotizacion');
        await recordPaymentChange(connection, orderResult.insertId, Number(order.financials.downPayment || 0), 0, Number(authenticatedClaims?.sub));
        if (Number(order.financials?.downPayment || 0) > 0 && assignedUserId) {
          await recordDownpaymentCommission(connection, {
            orderId: orderResult.insertId,
            userId: Number(assignedUserId),
            isYardSale: Boolean(isYardSale),
          });
        }

        if (Array.isArray((order as any).auctionLinks)) {
          for (const link of (order as any).auctionLinks) {
            if (link.url) {
              const auctionType = link.auctionHouse === 'IAAI' ? 'IAA' : 'Copart';
              const auctionDate = link.auctionDate ? new Date(link.auctionDate) : new Date();
              const formattedDate = !isNaN(auctionDate.getTime()) ? auctionDate.toISOString().slice(0, 10) : new Date().toISOString().slice(0, 10);
              await connection.execute(
                'INSERT INTO order_auction_links (order_id, url, auction_type, auction_date, status) VALUES (?, ?, ?, ?, ?)',
                [orderResult.insertId, link.url, auctionType, formattedDate, 'active']
              );
            }
          }
        }

        const statusUserId = Number(authenticatedClaims?.sub);
        await connection.execute(
          'INSERT INTO status_orders (order_id, status, description, user_id) VALUES (?, ?, ?, ?)',
          [orderResult.insertId, statusToDatabase[order.status || 'cotizacion'] || order.status || 'Cotización', 'Orden creada desde RADAR 3.0', statusUserId]
        );
        if (order.status === 'pagado' || /pagad/i.test(statusToDatabase[order.status || 'cotizacion'] || '')) {
          await ensurePromisedDelivery(connection, orderResult.insertId, new Date());
        }
        await finishIdempotentRequest(connection, 'order', order.idempotencyKey!, orderResult.insertId);
        await connection.execute(
          "INSERT INTO audit_logs (user_id,action,resource_type,resource_id,details) VALUES (?,'ORDER_CREATED','order',?,?)",
          [authenticatedClaims?.sub, String(orderResult.insertId), JSON.stringify(order)],
        );
        const [rows] = await connection.query<RowDataPacket[]>(
          'SELECT o.*, c.first_name, c.last_name, c.company, c.type, c.phone, c.email, c.address_shipping, c.zip_code, c.language AS customer_crm_language, u.name AS advisor, u.role AS advisor_role, u.phone AS advisor_phone FROM orders o LEFT JOIN customers c ON c.id = o.customer_id LEFT JOIN users u ON u.id = o.user_id WHERE o.id = ?',
          [orderResult.insertId]
        );
        const createdOrderRow = rows[0];

        // Dispatch NUEVA_VENTA notification ONLY if order is created directly with "Pagado" status
        const initialStatusStr = statusToDatabase[order.status || 'cotizacion'] || order.status || 'Cotización';
        const isInitiallyPaid = /pagad/i.test(initialStatusStr) || order.status === 'pagado';

        if (isInitiallyPaid) {
          const orderCodeStr = createdOrderRow?.order_code || orderCode;
          const clientFullName = [createdOrderRow?.first_name, createdOrderRow?.last_name].filter(Boolean).join(' ') || order.customer.name || 'Cliente';
          const clientPhone = createdOrderRow?.phone || order.customer.phone || '';
          const advisorNameStr = createdOrderRow?.advisor || order.advisor || 'Asesor Asignado';

          const newSaleMsg = formatNuevaVentaMessage({
            orderCode: orderCodeStr,
            customerName: clientFullName,
            customerPhone: clientPhone,
            vehicleYear: order.vehicle.year,
            vehicleMake: order.vehicle.make,
            vehicleModel: order.vehicle.model,
            vin: order.vehicle.vin,
            mainPart: order.mainPart,
            productSpecs: order.productSpecs,
            notes: order.notes || (createdOrderRow as any)?.description || null,
            totalPrice: order.financials.partPrice || 0,
            downPayment: order.financials.downPayment || 0,
            deliveryType: order.deliveryType,
            shippingAddress: order.customer.shippingAddress,
          });

          await queueSystemNotification(connection, 'NUEVA_VENTA', newSaleMsg, {
            creatorUserId: assignedUserId ? Number(assignedUserId) : undefined,
            creatorPhone: createdOrderRow?.advisor_phone || undefined,
            creatorName: advisorNameStr,
            orderStatus: initialStatusStr,
          });
        }

        await connection.commit();
        broadcastRealtimeEvent('order:updated', { orderId: orderResult.insertId, action: 'CREATED', timestamp: Date.now() });
        return sendJson(response, 201, (await getOrders({ id: orderResult.insertId, limit: 1 }))[0]);
      } catch (error) {
        await connection.rollback();
        throw error;
      } finally {
        connection.release();
      }
    }

    // ==========================================
    // Retired OTP flow: corrections use admin authorization, version and reason.
    // ==========================================
    const deliveryDateOtpMatch = pathname.match(/^\/api\/orders\/(\d+)\/delivery-date\/request-otp$/);
    if (request.method === 'POST' && deliveryDateOtpMatch) {
      if (!requireRole(response, authenticatedClaims, 'admin')) return;
      return sendJson(response, 410, { code: 'DELIVERY_OTP_RETIRED', message: 'El flujo OTP ya no esta disponible. Usa la correccion administrativa con version y motivo.' });
    }

    // ==========================================
    // DELIVERY FOLLOWUPS (GARANTÍA TEMPRANA 14 DÍAS)
    // ==========================================
    if (request.method === 'GET' && pathname === '/api/orders/followups/pending') {
      if (!requireRole(response, authenticatedClaims, 'admin', 'operator')) return;
      const url = new URL(request.url || '/', 'http://localhost');
      const advisorFilter = url.searchParams.get('advisor');
      const allFilter = url.searchParams.get('all') === 'true';

      // Fetch delivered orders within last 35 days (14 days warranty + extended window for postponed installs)
      const [orderRows] = await pool.query<RowDataPacket[]>(`
        SELECT 
          o.id, 
          o.order_code, 
          o.brand, 
          o.model, 
          o.year, 
          o.product_type, 
          o.status, 
          o.delivered_at, 
          o.updated_at, 
          o.created_at,
          o.customer_language,
          c.first_name, 
          c.last_name, 
          c.phone AS customer_phone,
          c.language AS customer_crm_language,
          u.name AS advisor
        FROM orders o
        LEFT JOIN customers c ON c.id = o.customer_id
        LEFT JOIN users u ON u.id = o.user_id
        WHERE o.deleted_at IS NULL
          AND (o.status = 'Entregado' OR o.status = 'entregado')
          AND o.followup_closed_at IS NULL
          AND o.created_at < '2026-10-21 04:00:00'
          AND o.delivered_at > '2026-11-07 20:05:52'
          AND (? = 'admin' OR o.user_id = ?)
        ORDER BY o.delivered_at DESC, o.id DESC
      `, [authenticatedClaims?.role, Number(authenticatedClaims?.sub)]);

      if (orderRows.length === 0) {
        return sendJson(response, 200, {
          ok: true,
          pending: [],
          totalCount: 0,
          overdueCount: 0,
          todayCount: 0,
          upcomingCount: 0,
        });
      }

      const orderIds = orderRows.map((r) => r.id);
      const [followupRows] = await pool.query<RowDataPacket[]>(
        `SELECT * FROM order_delivery_followups WHERE order_id IN (?) ORDER BY created_at ASC`,
        [orderIds]
      );

      const followupsByOrder = new Map<number, any[]>();
      for (const row of followupRows) {
        const list = followupsByOrder.get(row.order_id) || [];
        list.push(row);
        followupsByOrder.set(row.order_id, list);
      }

      const now = new Date();
      const todayStr = businessDate(now);
      const pendingItems: PendingFollowupItem[] = [];

      for (const order of orderRows) {
        const orderFollowups = followupsByOrder.get(order.id) || [];
        const totalCalls = orderFollowups.length;
        const rawLastFollowup = totalCalls > 0 ? orderFollowups[totalCalls - 1] : null;

        const lastFollowup: OrderDeliveryFollowup | null = rawLastFollowup
          ? {
              id: `FOL-${rawLastFollowup.id}`,
              orderId: String(rawLastFollowup.order_id),
              operatorName: rawLastFollowup.operator_name,
              contactChannel: rawLastFollowup.contact_channel || 'call',
              callResult: rawLastFollowup.call_result,
              partStatus: rawLastFollowup.part_status,
              warrantyWarningGiven: Boolean(rawLastFollowup.warranty_warning_given),
              promisedInstallDate: rawLastFollowup.promised_install_date
                ? new Date(rawLastFollowup.promised_install_date).toISOString().slice(0, 10)
                : null,
              notes: rawLastFollowup.notes,
              createdAt: new Date(rawLastFollowup.created_at).toISOString(),
            }
          : null;

        const deliveryDateVal = order.delivered_at;
        if (!isEligibleForDeliveryFollowup(deliveryDateVal)) continue;
        const daysSinceDelivery = deliveryDateVal ? Math.max(0, businessDaysBetween(deliveryDateVal, now)) : 0;

        // If part is confirmed installed and tested OK on any follow-up, follow-up cycle is complete!
        if (
          (lastFollowup && lastFollowup.partStatus === 'installed_ok')
          || orderFollowups.some((f) => f.part_status === 'installed_ok')
        ) {
          continue;
        }

        const lastFollowupDateStr = rawLastFollowup
          ? businessDate(rawLastFollowup.created_at)
          : null;
        const calledToday = lastFollowupDateStr === todayStr;
        const answeredToday = calledToday && ['answered','sms_replied'].includes(rawLastFollowup?.call_result);

        let currentMilestone: 'dia_3' | 'dia_7' | 'dia_14' | 'seguimiento_extra' = 'dia_3';
        let milestoneLabel = 'Hito 1: Recepción & Taller (Día 1-3)';
        let urgency: 'atrasada' | 'hoy' | 'proxima' = 'proxima';

        // Evaluate promised installation date if customer postponed
        if (!deliveryDateVal) {
          milestoneLabel = 'Fecha de entrega sin registrar: requiere revisión';
          urgency = 'atrasada';
        } else if (lastFollowup && lastFollowup.promisedInstallDate) {
          const promisedDate = lastFollowup.promisedInstallDate;
          if (promisedDate < todayStr) {
            currentMilestone = 'seguimiento_extra';
            milestoneLabel = `Fecha prometida vencida (${promisedDate})`;
            urgency = answeredToday ? 'proxima' : 'atrasada';
          } else if (promisedDate === todayStr) {
            currentMilestone = 'seguimiento_extra';
            milestoneLabel = `Instalación prometida (HOY: ${promisedDate})`;
            urgency = answeredToday ? 'proxima' : 'hoy';
          } else {
            currentMilestone = 'seguimiento_extra';
            milestoneLabel = `Instalación agendada para: ${promisedDate}`;
            urgency = 'proxima';
          }
        } else if (daysSinceDelivery <= 3) {
          currentMilestone = 'dia_3';
          milestoneLabel = 'Hito 1: Recepción & Llegada al Taller';
          if (totalCalls === 0) {
            if (daysSinceDelivery >= 3) urgency = 'atrasada';
            else if (daysSinceDelivery >= 2) urgency = 'hoy';
            else urgency = 'proxima';
          } else {
            urgency = 'proxima';
          }
        } else if (daysSinceDelivery <= 7) {
          currentMilestone = 'dia_7';
          milestoneLabel = 'Hito 2: Montaje & Encendido';
          if (totalCalls < 1) {
            urgency = answeredToday ? 'proxima' : 'atrasada';
          } else if (totalCalls === 1) {
            urgency = answeredToday ? 'proxima' : (daysSinceDelivery >= 6 ? 'hoy' : 'proxima');
          } else {
            urgency = 'proxima';
          }
        } else if (daysSinceDelivery <= 14) {
          currentMilestone = 'dia_14';
          milestoneLabel = 'Hito 3: Conformidad & Cierre 14 Días';
          if (totalCalls < 2) {
            urgency = answeredToday ? 'proxima' : 'atrasada';
          } else {
            urgency = answeredToday ? 'proxima' : (daysSinceDelivery >= 12 ? 'hoy' : 'proxima');
          }
        } else {
          currentMilestone = 'seguimiento_extra';
          milestoneLabel = `Seguimiento Extendido (>14 Días: Día ${daysSinceDelivery})`;
          urgency = answeredToday ? 'proxima' : 'atrasada';
        }

        const advisorName = order.advisor || 'Sin asignar';
        const clientFullName = [order.first_name, order.last_name].filter(Boolean).join(' ') || 'Cliente';
        const vehicleStr = [order.year, order.brand, order.model].filter(Boolean).join(' ') || 'Vehículo no especificado';

        pendingItems.push({
          orderId: String(order.id),
          orderCode: order.order_code || `ORD-${order.id}`,
          advisor: advisorName,
          customerName: clientFullName,
          customerPhone: order.customer_phone || '',
          customerLanguage: (order.customer_language || order.customer_crm_language || 'es') as 'es' | 'en',
          vehicle: vehicleStr,
          mainPart: order.product_type || 'Pieza',
          deliveredAt: deliveryDateVal ? new Date(deliveryDateVal).toISOString() : '',
          daysSinceDelivery,
          currentMilestone,
          milestoneLabel,
          urgency,
          lastFollowup,
          totalCalls,
        });
      }

      // Sort pending items: 'atrasada' first, then 'hoy', then 'proxima', descending by daysSinceDelivery
      const urgencyRank: Record<string, number> = { atrasada: 1, hoy: 2, proxima: 3 };
      pendingItems.sort((a, b) => {
        const rankDiff = (urgencyRank[a.urgency] || 9) - (urgencyRank[b.urgency] || 9);
        if (rankDiff !== 0) return rankDiff;
        return b.daysSinceDelivery - a.daysSinceDelivery;
      });

      let filteredItems = pendingItems;
      if (advisorFilter && !allFilter) {
        filteredItems = pendingItems.filter(
          (item) => item.advisor.trim().toLowerCase() === advisorFilter.trim().toLowerCase()
        );
      }

      const overdueCount = filteredItems.filter((i) => i.urgency === 'atrasada').length;
      const todayCount = filteredItems.filter((i) => i.urgency === 'hoy').length;
      const upcomingCount = filteredItems.filter((i) => i.urgency === 'proxima').length;

      return sendJson(response, 200, {
        ok: true,
        pending: filteredItems,
        totalCount: filteredItems.length,
        overdueCount,
        todayCount,
        upcomingCount,
      });
    }

    const orderFollowupsMatch = pathname.match(/^\/api\/orders\/(\d+)\/followups$/);
    if (orderFollowupsMatch) {
      const targetOrderId = Number(orderFollowupsMatch[1]);

      if (request.method === 'GET') {
        if (!requireRole(response, authenticatedClaims, 'admin', 'operator', 'vendedor_yarda')) return;
        const [rows] = await pool.query<RowDataPacket[]>(
          'SELECT * FROM order_delivery_followups WHERE order_id = ? ORDER BY created_at DESC',
          [targetOrderId]
        );
        const followups: OrderDeliveryFollowup[] = rows.map((r) => ({
          id: `FOL-${r.id}`,
          orderId: String(r.order_id),
          operatorName: r.operator_name,
          contactChannel: r.contact_channel || 'call',
          callResult: r.call_result,
          partStatus: r.part_status,
          warrantyWarningGiven: Boolean(r.warranty_warning_given),
          promisedInstallDate: r.promised_install_date ? new Date(r.promised_install_date).toISOString().slice(0, 10) : null,
          notes: r.notes,
          createdAt: new Date(r.created_at).toISOString(),
        }));
        return sendJson(response, 200, { ok: true, followups });
      }

      if (request.method === 'POST') {
        if (!requireRole(response, authenticatedClaims, 'admin', 'operator', 'vendedor_yarda')) return;
        const data = orderDeliveryFollowupSchema.parse(await readBody(request));

        const [orderRows] = await pool.query<RowDataPacket[]>(
          `SELECT o.id, o.order_code, o.status, o.created_at, o.user_id,
                  (SELECT advisor_id FROM order_followup_assignments WHERE order_id = o.id) AS followup_user_id,
                  c.first_name, c.last_name, c.phone, u.name AS advisor
           FROM orders o
           LEFT JOIN customers c ON c.id = o.customer_id
           LEFT JOIN users u ON u.id = o.user_id
           WHERE o.id = ? AND o.deleted_at IS NULL LIMIT 1`,
          [targetOrderId]
        );
        if (!orderRows[0]) {
          return sendJson(response, 404, { ok: false, message: 'Orden no encontrada' });
        }
        const orderRow = orderRows[0];
        if (workflowRequired(new Date(orderRow.created_at).toISOString())) {
          return sendJson(response, 409, { message: 'Registra esta gestión desde el flujo verificable de la orden o Mi trabajo de hoy.' });
        }

        // Operator name defaults to provided name, or authenticated user's name, or order advisor
        let opName = data.operatorName || '';
        if (!opName && authenticatedClaims?.sub) {
          const [uRows] = await pool.query<RowDataPacket[]>('SELECT name FROM users WHERE id = ?', [authenticatedClaims.sub]);
          if (uRows[0]?.name) opName = uRows[0].name;
        }
        if (!opName) opName = orderRow.advisor || 'Operador';

        assertOrderMutationAccess(authenticatedClaims, orderRow);

        const connection = await pool.getConnection();
        try {
        await connection.beginTransaction();
        const channel = data.contactChannel || 'call';
        const [insertResult] = await connection.execute<ResultSetHeader>(
          `INSERT INTO order_delivery_followups 
            (order_id, operator_name, contact_channel, call_result, part_status, warranty_warning_given, promised_install_date, notes)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            targetOrderId,
            opName,
            channel,
            data.callResult,
            data.partStatus,
            data.warrantyWarningGiven ? 1 : 0,
            data.promisedInstallDate || null,
            data.notes,
          ]
        );

        if (data.partStatus === 'installed_ok' && ['answered', 'sms_replied'].includes(data.callResult)) {
          await connection.execute(
            `UPDATE orders
                SET followup_closed_at = COALESCE(followup_closed_at, CURRENT_TIMESTAMP),
                    followup_closed_by = COALESCE(followup_closed_by, ?),
                    followup_closed_reason = COALESCE(followup_closed_reason, 'installed_ok')
              WHERE id = ?`,
            [authenticatedClaims?.sub ? Number(authenticatedClaims.sub) : null, targetOrderId]
          );
          await connection.execute(
            `UPDATE order_penalties
                SET status = 'void',
                    notes = COALESCE(notes, 'Seguimiento cerrado: pieza instalada y funcionando correctamente')
              WHERE order_id = ? AND source = 'post_delivery' AND status = 'pending'`,
            [targetOrderId]
          );
        }

        // Also record in call_register for system-wide call reporting and history
        const clientFullName = [orderRow.first_name, orderRow.last_name].filter(Boolean).join(' ') || 'Cliente';
        const clientPhone = orderRow.phone || '';
        const channelLabel = channel === 'whatsapp' ? 'WHATSAPP' : channel === 'sms' ? 'SMS' : 'LLAMADA';
        const callSummary = `[SEGUIMIENTO 14 DÍAS - ${channelLabel} - ${data.callResult.toUpperCase()}] Estatus Pieza: ${data.partStatus}. ${data.warrantyWarningGiven ? '⚠️ Advertencia de garantía dada. ' : ''}${data.promisedInstallDate ? `Fecha prometida: ${data.promisedInstallDate}. ` : ''}Notas: ${data.notes}`;

          await connection.execute(
            `INSERT INTO call_register (order_id, caller_name, caller_phone, attended_by, conversation_summary, whatsapp_dispatched, whatsapp_message)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
            [
              targetOrderId,
              clientFullName,
              clientPhone,
              opName,
              callSummary,
              channel === 'whatsapp' ? 1 : 0,
              channel === 'whatsapp' ? data.notes : null,
            ]
          );
        await connection.execute(
          "INSERT INTO audit_logs (user_id,action,resource_type,resource_id,details) VALUES (?,'ORDER_FOLLOWUP_REGISTERED','order',?,?)",
          [authenticatedClaims?.sub, String(targetOrderId), JSON.stringify(data)],
        );
        await connection.commit();

        const createdFollowup: OrderDeliveryFollowup = {
          id: `FOL-${insertResult.insertId}`,
          orderId: String(targetOrderId),
          operatorName: opName,
          contactChannel: channel,
          callResult: data.callResult,
          partStatus: data.partStatus,
          warrantyWarningGiven: data.warrantyWarningGiven,
          promisedInstallDate: data.promisedInstallDate || null,
          notes: data.notes,
          createdAt: new Date().toISOString(),
        };

        broadcastRealtimeEvent('followup:updated', {
          orderId: targetOrderId,
          operatorName: opName,
          followup: createdFollowup,
          timestamp: Date.now(),
        });

        return sendJson(response, 201, {
          ok: true,
          followup: createdFollowup,
          message: 'Llamada de seguimiento registrada con éxito',
        });
        } catch (error) {
          await connection.rollback();
          throw error;
        } finally { connection.release(); }
      }
    }

    const deliveryDateUpdateMatch = pathname.match(/^\/api\/orders\/(\d+)\/delivery-date$/);
    if (request.method === 'PUT' && deliveryDateUpdateMatch) {
      if (!requireRole(response, authenticatedClaims, 'admin')) return;
      const targetOrderId = Number(deliveryDateUpdateMatch[1]);
      const data = updateDeliveryDateSchema.parse(await readBody(request));
      const connection = await pool.getConnection();
      try {
        await connection.beginTransaction();
        const [orderRows] = await connection.query<RowDataPacket[]>(
          'SELECT id, order_code, status, delivered_at, version, warranty_terms, core_returned_at FROM orders WHERE id = ? AND deleted_at IS NULL LIMIT 1 FOR UPDATE',
          [targetOrderId]
        );
        if (!orderRows[0]) {
          fail(404, 'Orden no encontrada');
        }
        const orderRow = orderRows[0];
        const isDelivered = orderRow.status === 'Entregado' || orderRow.status === 'entregado';
        if (!isDelivered) {
          fail(400, 'La modificación de fecha de entrega solo está permitida para órdenes con estatus Entregado');
        }

        const previousDeliveredAt = orderRow.delivered_at;
        const newDeliveredMysql = toMysqlDateTime(data.deliveredAt);
        const [deliveryUpdate] = await connection.execute<ResultSetHeader>(
          'UPDATE orders SET version=version+1, delivered_at = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND version=? AND deleted_at IS NULL',
          [newDeliveredMysql, targetOrderId, data.version]
        );
        if (!deliveryUpdate.affectedRows) fail(409, 'La orden cambió; recarga antes de guardar');
        if (orderRow.warranty_terms) {
          const terms = warrantyTermsSchema.parse(parseStoredJson(orderRow.warranty_terms));
          if (previousDeliveredAt && Date.parse(terms.startedAt) === new Date(previousDeliveredAt).getTime()) {
            await connection.execute('UPDATE orders SET warranty_terms=? WHERE id=?',
              [JSON.stringify({ ...terms, startedAt: new Date(data.deliveredAt).toISOString() }), targetOrderId]);
          }
        }

        await connection.execute(
          "INSERT INTO audit_logs (user_id,username,action,resource_type,resource_id,details,ip_address,user_agent) VALUES (?,?,'ORDER_DELIVERY_DATE_UPDATED','order',?,?,?,?)",
          [
            authenticatedClaims.sub,
            authenticatedClaims.email || null,
            String(targetOrderId),
            JSON.stringify({ orderCode: orderRow.order_code, previousDeliveredAt, newDeliveredAt: data.deliveredAt, reason: data.reason }),
            request.socket.remoteAddress || null,
            request.headers['user-agent']?.slice(0, 255) || null,
          ],
        );
        await connection.commit();
        broadcastRealtimeEvent('order:updated', {
          orderId: targetOrderId,
          action: 'DELIVERY_DATE_UPDATED',
          timestamp: Date.now(),
        });

        return sendJson(response, 200, {
          ok: true,
          deliveredAt: data.deliveredAt,
          version: data.version + 1,
          message: 'Fecha de entrega física modificada y validada con éxito',
        });
      } catch (error) {
        await connection.rollback();
        throw error;
      } finally { connection.release(); }
    }

    // ==========================================
    // REVERT ORDER FROM LISTO_RETIRO TO PAGADO (SUPER ADMIN + WHATSAPP OTP)
    // ==========================================
    const revertToPaidOtpMatch = pathname.match(/^\/api\/orders\/(\d+)\/revert-to-paid\/request-otp$/);
    if (request.method === 'POST' && revertToPaidOtpMatch) {
      if (!requireRole(response, authenticatedClaims, 'admin')) return;
      const targetOrderId = Number(revertToPaidOtpMatch[1]);
      const body = revertToPaidOtpRequestSchema.parse(await readBody(request));

      const [orderRows] = await pool.query<RowDataPacket[]>(
        'SELECT id, order_code, status FROM orders WHERE id = ? AND deleted_at IS NULL LIMIT 1',
        [targetOrderId]
      );
      if (!orderRows[0]) return sendJson(response, 404, { message: 'Orden no encontrada' });
      const orderRow = orderRows[0];
      const curStatus = statusFromDatabase(orderRow.status);
      if (curStatus !== 'listo_retiro' && orderRow.status !== 'listo_retiro') {
        return sendJson(response, 400, { message: 'Solo se pueden revertir a Pagado órdenes en estado Listo para Retiro.' });
      }

      const now = Date.now();
      const existing = activeRevertToPaidOtps.get(targetOrderId);
      if (existing && (now - existing.requestedAt) < 30_000 && existing.expiresAt > now) {
        const remaining = Math.max(1, Math.ceil((30_000 - (now - existing.requestedAt)) / 1000));
        return sendJson(response, 429, {
          ok: false,
          message: 'Por favor espera unos segundos antes de solicitar otro código.',
          cooldownSeconds: remaining,
        });
      }

      const [adminRows] = await pool.query<RowDataPacket[]>(
        "SELECT id, name, phone FROM users WHERE id = ? AND role = 'admin' AND active = 1 AND deleted_at IS NULL LIMIT 1",
        [authenticatedClaims?.sub]
      );
      let adminUser = adminRows[0];
      if (!adminUser?.phone) {
        const [fallbackAdmins] = await pool.query<RowDataPacket[]>(
          "SELECT id, name, phone FROM users WHERE role = 'admin' AND active = 1 AND phone IS NOT NULL AND phone != '' AND deleted_at IS NULL ORDER BY (id = 1) DESC, id ASC LIMIT 1"
        );
        adminUser = fallbackAdmins[0];
      }
      if (!adminUser?.phone) {
        return sendJson(response, 409, { message: 'No hay teléfono configurado para el Super Administrador en el sistema.' });
      }

      const targetPhone = formatWasenderPhone(adminUser.phone);
      const otpCode = crypto.randomInt(100000, 1000000).toString();

      activeRevertToPaidOtps.set(targetOrderId, {
        orderId: targetOrderId,
        code: otpCode,
        expiresAt: now + 3 * 60 * 1000, // 3 minutes
        requestedAt: now,
        requestedByUserId: Number(authenticatedClaims?.sub),
        targetPhone,
        reason: body.reason,
      });

      const messageText = `🔐 *Radar Security Alert · Reversión de Orden*\n\nHola *${adminUser.name || 'Super Admin'}*, se ha solicitado devolver la orden *#${orderRow.order_code || targetOrderId}* del estado 'Listo para Retiro' a 'Pagado'.\n\nMotivo: _${body.reason}_\n\nTu código de seguridad de un solo uso es:\n👉 *${otpCode}* 👈\n\n⏱️ Válido por 3 minutos. Si no solicitaste esta reversión, ignora este mensaje.`;

      if (!wasender.configured || wasender.isTestMode) {
        if (wasender.isTestMode && process.env.NODE_ENV !== 'production') {
          console.log(`[TEST MODE] OTP para revertir orden ${targetOrderId}: ${otpCode}`);
        } else {
          activeRevertToPaidOtps.delete(targetOrderId);
          return sendJson(response, 503, {
            message: wasender.isTestMode
              ? 'El envío de códigos de seguridad está deshabilitado en producción.'
              : 'El servicio de WhatsApp (Wasender) no está configurado o disponible.',
          });
        }
      } else {
        try {
          await wasender.sendText({ to: targetPhone, text: messageText });
        } catch (err) {
          console.error('[Revert to Paid OTP] Error enviando WhatsApp:', err);
          activeRevertToPaidOtps.delete(targetOrderId);
          return sendJson(response, 503, { message: 'Error al enviar el código de seguridad por WhatsApp.' });
        }
      }

      void recordAuditLog(pool, {
        userId: Number(authenticatedClaims?.sub),
        username: authenticatedClaims?.email,
        action: 'ORDER_REVERT_OTP_REQUESTED',
        resourceType: 'order',
        resourceId: String(targetOrderId),
        details: { targetPhoneMasked: `***${targetPhone.slice(-4)}`, reason: body.reason },
        ipAddress: request.socket.remoteAddress || 'unknown',
        userAgent: request.headers['user-agent'] || null,
      });

      return sendJson(response, 200, {
        ok: true,
        message: 'Código de seguridad enviado por WhatsApp exitosamente.',
        cooldownSeconds: 30,
        targetPhoneMasked: `***${targetPhone.slice(-4)}`,
      });
    }

    const revertToPaidMatch = pathname.match(/^\/api\/orders\/(\d+)\/revert-to-paid$/);
    if (request.method === 'POST' && revertToPaidMatch) {
      if (!requireRole(response, authenticatedClaims, 'admin')) return;
      const targetOrderId = Number(revertToPaidMatch[1]);
      const data = revertToPaidSchema.parse(await readBody(request));

      const now = Date.now();
      const activeOtp = activeRevertToPaidOtps.get(targetOrderId);
      if (!activeOtp || activeOtp.expiresAt <= now) {
        activeRevertToPaidOtps.delete(targetOrderId);
        return sendJson(response, 400, { message: 'El código de seguridad ha expirado o no ha sido solicitado. Solicita uno nuevo.' });
      }
      if (activeOtp.code !== data.code.trim()) {
        return sendJson(response, 400, { message: 'El código de seguridad ingresado es incorrecto.' });
      }

      const connection = await pool.getConnection();
      try {
        await connection.beginTransaction();
        const [orderRows] = await connection.query<RowDataPacket[]>(
          'SELECT id, order_code, status, scheduled_pickup_at, preparation_details, version FROM orders WHERE id = ? AND deleted_at IS NULL LIMIT 1 FOR UPDATE',
          [targetOrderId]
        );
        if (!orderRows[0]) fail(404, 'Orden no encontrada');
        const orderRow = orderRows[0];
        const curStatus = statusFromDatabase(orderRow.status);
        if (curStatus !== 'listo_retiro' && orderRow.status !== 'listo_retiro') {
          fail(400, 'Solo se pueden revertir a Pagado órdenes en estado Listo para Retiro.');
        }
        if (data.version && Number(data.version) !== Number(orderRow.version)) {
          fail(409, 'La orden cambió; recarga antes de guardar');
        }

        const [orderUpdate] = await connection.execute<ResultSetHeader>(
          'UPDATE orders SET status = ?, scheduled_pickup_at = NULL, version = version + 1, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND deleted_at IS NULL',
          [statusToDatabase.pagado || 'pagado', targetOrderId]
        );
        if (!orderUpdate.affectedRows) fail(409, 'No se pudo actualizar la orden.');

        const currentUserId = Number(authenticatedClaims?.sub);
        const [adminRows] = await connection.query<RowDataPacket[]>(
          'SELECT name FROM users WHERE id = ?',
          [currentUserId]
        );
        const adminName = adminRows[0]?.name || 'Super Admin';
        await connection.execute(
          `INSERT INTO order_workflow_events (order_id, task, outcome, actor_id, actor_name, notes, evidence) VALUES (?, 'prepare', 'reopened', ?, ?, ?, '[]')`,
          [targetOrderId, currentUserId, adminName, `Reversión administrativa de Listo para Retiro a Pagado con OTP verificado. Motivo: ${data.reason.trim()}`]
        );

        await connection.execute(
          'INSERT INTO status_orders (order_id, status, description, user_id) VALUES (?, ?, ?, ?)',
          [targetOrderId, statusToDatabase.pagado || 'pagado', `Reversión administrativa desde Listo para Retiro con OTP verificado. Motivo: ${data.reason.trim()}`, currentUserId]
        );

        await connection.execute(
          "INSERT INTO audit_logs (user_id, username, action, resource_type, resource_id, details, ip_address, user_agent) VALUES (?, ?, 'ORDER_REVERTED_TO_PAID', 'order', ?, ?, ?, ?)",
          [
            currentUserId,
            authenticatedClaims?.email || null,
            String(targetOrderId),
            JSON.stringify({
              orderCode: orderRow.order_code,
              fromStatus: orderRow.status,
              toStatus: 'pagado',
              reason: data.reason.trim(),
              otpVerified: true,
            }),
            request.socket.remoteAddress || null,
            request.headers['user-agent']?.slice(0, 255) || null,
          ]
        );

        await connection.commit();

        // Invalidate OTP only upon confirmed transaction commit
        activeRevertToPaidOtps.delete(targetOrderId);

        broadcastRealtimeEvent('order:updated', {
          orderId: targetOrderId,
          action: 'STATUS_REVERTED_TO_PAID',
          timestamp: Date.now(),
        });

        return sendJson(response, 200, {
          ok: true,
          message: 'Orden devuelta a estado Pagado con éxito.',
          newStatus: 'pagado',
        });
      } catch (error) {
        await connection.rollback();
        console.error('[RevertToPaid Error]:', error);
        throw error;
      } finally {
        connection.release();
      }
    }

    // ==========================================
    // CANCEL ORDER WITH AUTOMATIC REFUND (SUPER ADMIN + WHATSAPP/SMS OTP)
    // ==========================================
    const cancelOrderOtpMatch = pathname.match(/^\/api\/orders\/(\d+)\/cancel-admin\/request-otp$/);
    if (request.method === 'POST' && cancelOrderOtpMatch) {
      if (!requireRole(response, authenticatedClaims, 'admin')) return;
      const targetOrderId = Number(cancelOrderOtpMatch[1]);
      const body = cancelOrderOtpRequestSchema.parse(await readBody(request));

      const [orderRows] = await pool.query<RowDataPacket[]>(
        'SELECT id, order_code, status, down_payment, inventory_part_id FROM orders WHERE id = ? AND deleted_at IS NULL LIMIT 1',
        [targetOrderId]
      );
      if (!orderRows[0]) return sendJson(response, 404, { message: 'Orden no encontrada' });
      const orderRow = orderRows[0];
      const curStatus = statusFromDatabase(orderRow.status);
      if (curStatus === 'cancelado' || orderRow.status === 'Cancelado') {
        return sendJson(response, 400, { message: 'Esta orden ya se encuentra cancelada.' });
      }

      const now = Date.now();
      const existing = activeCancelOrderOtps.get(targetOrderId);
      if (existing && (now - existing.requestedAt) < 30_000 && existing.expiresAt > now) {
        const remaining = Math.max(1, Math.ceil((30_000 - (now - existing.requestedAt)) / 1000));
        return sendJson(response, 429, {
          ok: false,
          message: 'Por favor espera unos segundos antes de solicitar otro código.',
          cooldownSeconds: remaining,
        });
      }

      const [adminRows] = await pool.query<RowDataPacket[]>(
        "SELECT id, name, phone FROM users WHERE id = ? AND role = 'admin' AND active = 1 AND deleted_at IS NULL LIMIT 1",
        [authenticatedClaims?.sub]
      );
      let adminUser = adminRows[0];
      if (!adminUser?.phone) {
        const [fallbackAdmins] = await pool.query<RowDataPacket[]>(
          "SELECT id, name, phone FROM users WHERE role = 'admin' AND active = 1 AND phone IS NOT NULL AND phone != '' AND deleted_at IS NULL ORDER BY (id = 1) DESC, id ASC LIMIT 1"
        );
        adminUser = fallbackAdmins[0];
      }
      if (!adminUser?.phone) {
        return sendJson(response, 409, { message: 'No hay teléfono configurado para el Super Administrador en el sistema.' });
      }

      const [payments] = await pool.query<RowDataPacket[]>(
        "SELECT COALESCE(SUM(amount), 0) AS total_paid FROM finance_movements WHERE order_id = ? AND kind = 'payment'",
        [targetOrderId]
      );
      const [refunds] = await pool.query<RowDataPacket[]>(
        "SELECT COALESCE(SUM(amount), 0) AS total_refunded FROM finance_movements WHERE order_id = ? AND kind = 'refund'",
        [targetOrderId]
      );
      const orderDownPayment = Number(orderRow.down_payment || 0);
      const movementsPaid = Number(payments[0]?.total_paid || 0);
      const totalPaid = Math.max(orderDownPayment, movementsPaid);
      const totalRefunded = Number(refunds[0]?.total_refunded || 0);
      const netPaid = Math.max(0, totalPaid - totalRefunded);

      const targetPhone = formatWasenderPhone(adminUser.phone);
      const otpCode = crypto.randomInt(100000, 1000000).toString();

      activeCancelOrderOtps.set(targetOrderId, {
        orderId: targetOrderId,
        code: otpCode,
        expiresAt: now + 3 * 60 * 1000, // 3 minutes
        requestedAt: now,
        requestedByUserId: Number(authenticatedClaims?.sub),
        targetPhone,
        reason: body.reason,
        paymentMethod: body.paymentMethod,
      });

      const methodLabel = body.paymentMethod ? ` vía ${body.paymentMethod}` : '';
      const messageText = `🚫 *Radar Security Alert · Cancelación de Orden*\n\nHola *${adminUser.name || 'Super Admin'}*, se ha solicitado cancelar la orden *#${orderRow.order_code || targetOrderId}* con devolución automática de $${netPaid.toFixed(2)}${methodLabel}.\n\nMotivo: _${body.reason}_\n\nTu código de seguridad de un solo uso es:\n👉 *${otpCode}* 👈\n\n⏱️ Válido por 3 minutos. Si no solicitaste esta cancelación, ignora este mensaje.`;

      if (!wasender.configured || wasender.isTestMode) {
        if (wasender.isTestMode && process.env.NODE_ENV !== 'production') {
          console.log(`[TEST MODE] OTP para cancelar orden ${targetOrderId}: ${otpCode}`);
        } else {
          activeCancelOrderOtps.delete(targetOrderId);
          return sendJson(response, 503, {
            message: wasender.isTestMode
              ? 'El envío de códigos de seguridad está deshabilitado en producción.'
              : 'El servicio de WhatsApp (Wasender) no está configurado o disponible.',
          });
        }
      } else {
        try {
          await wasender.sendText({ to: targetPhone, text: messageText });
        } catch (err) {
          console.error('[Cancel Order OTP] Error enviando WhatsApp:', err);
          activeCancelOrderOtps.delete(targetOrderId);
          return sendJson(response, 503, { message: 'Error al enviar el código de seguridad por WhatsApp.' });
        }
      }

      void recordAuditLog(pool, {
        userId: Number(authenticatedClaims?.sub),
        username: authenticatedClaims?.email,
        action: 'ORDER_CANCEL_OTP_REQUESTED',
        resourceType: 'order',
        resourceId: String(targetOrderId),
        details: { targetPhoneMasked: `***${targetPhone.slice(-4)}`, reason: body.reason, netPaid },
        ipAddress: request.socket.remoteAddress || 'unknown',
        userAgent: request.headers['user-agent'] || null,
      });

      return sendJson(response, 200, {
        ok: true,
        message: 'Código de seguridad enviado por WhatsApp exitosamente.',
        cooldownSeconds: 30,
        targetPhoneMasked: `***${targetPhone.slice(-4)}`,
        netPaidToRefund: netPaid,
      });
    }

    const cancelOrderMatch = pathname.match(/^\/api\/orders\/(\d+)\/cancel-admin$/);
    if (request.method === 'POST' && cancelOrderMatch) {
      if (!requireRole(response, authenticatedClaims, 'admin')) return;
      const targetOrderId = Number(cancelOrderMatch[1]);
      const data = cancelOrderSchema.parse(await readBody(request));

      const now = Date.now();
      const activeOtp = activeCancelOrderOtps.get(targetOrderId);
      if (!activeOtp || activeOtp.expiresAt <= now) {
        activeCancelOrderOtps.delete(targetOrderId);
        return sendJson(response, 400, { message: 'El código de seguridad ha expirado o no ha sido solicitado. Solicita uno nuevo.' });
      }
      if (activeOtp.code !== data.code.trim()) {
        return sendJson(response, 400, { message: 'El código de seguridad ingresado es incorrecto.' });
      }

      const connection = await pool.getConnection();
      try {
        await connection.beginTransaction();
        const [orderRows] = await connection.query<RowDataPacket[]>(
          'SELECT id, order_code, status, inventory_part_id, down_payment, version FROM orders WHERE id = ? AND deleted_at IS NULL LIMIT 1 FOR UPDATE',
          [targetOrderId]
        );
        if (!orderRows[0]) fail(404, 'Orden no encontrada');
        const orderRow = orderRows[0];
        const curStatus = statusFromDatabase(orderRow.status);
        if (curStatus === 'cancelado' || orderRow.status === 'Cancelado') {
          fail(400, 'La orden ya está cancelada');
        }
        if (data.version && Number(data.version) !== Number(orderRow.version)) {
          fail(409, 'La orden cambió; recarga antes de guardar');
        }

        // Calculate paid and refunded movements
        const [payments] = await connection.query<RowDataPacket[]>(
          "SELECT id, amount, payment_method, payment_reference, payment_receipt, payment_received_by FROM finance_movements WHERE order_id = ? AND kind = 'payment'",
          [targetOrderId]
        );
        const [refundMovements] = await connection.query<RowDataPacket[]>(
          "SELECT COALESCE(SUM(amount), 0) AS total_refunded FROM finance_movements WHERE order_id = ? AND kind = 'refund'",
          [targetOrderId]
        );
        const orderDownPayment = Number(orderRow.down_payment || 0);
        const movementsPaid = payments.reduce((acc, p) => acc + Number(p.amount || 0), 0);
        const totalPaid = Math.max(orderDownPayment, movementsPaid);
        const totalRefunded = Number(refundMovements[0]?.total_refunded || 0);
        const netPaid = Math.max(0, totalPaid - totalRefunded);

        const currentUserId = Number(authenticatedClaims?.sub);
        const [adminRows] = await connection.query<RowDataPacket[]>(
          'SELECT name FROM users WHERE id = ?',
          [currentUserId]
        );
        const adminName = adminRows[0]?.name || 'Super Admin';

        // Auto refund execution
        let methodCode = (data.paymentMethod || activeOtp.paymentMethod || payments[0]?.payment_method || 'square').toLowerCase();
        if (methodCode === 'tarjeta' || methodCode === 'card') methodCode = 'square';
        if (methodCode === 'efectivo') methodCode = 'cash';

        let methodDbLabel = 'Tarjeta (Square)';
        let methodDisplay = 'Tarjeta';
        let executionData: Record<string, any> = { method: 'square', reference: 'Cancelación automática admin', last4: 'AUTO' };

        if (methodCode === 'cash') {
          methodDbLabel = 'Efectivo';
          methodDisplay = 'Efectivo';
          executionData = { method: 'cash', recipient: 'Devuelto en mostrador (Cancelación Admin)' };
        } else if (methodCode === 'zelle') {
          methodDbLabel = 'Zelle';
          methodDisplay = 'Zelle';
          executionData = { method: 'zelle', reference: 'Cancelación automática Zelle', recipient: 'Cliente original' };
        } else if (methodCode === 'cashapp') {
          methodDbLabel = 'Cash App';
          methodDisplay = 'Cash App';
          executionData = { method: 'cashapp', reference: 'Cancelación automática Cash App', recipient: 'Cliente original' };
        }

        if (netPaid > 0) {
          const refundReason = `Devolución automática por cancelación de orden por Administrador. Motivo: ${data.reason.trim()}`.slice(0, 255);
          await connection.execute(
            `INSERT INTO refund_requests (order_id, amount, amount_type, payment_method, reason, status, requested_by, previous_order_status, review_stage, refund_scope, execution, completed_at, completed_by)
             VALUES (?, ?, 'total', ?, ?, 'completed', ?, ?, 'completed', 'purchase', ?, UTC_TIMESTAMP(), ?)`,
            [
              targetOrderId,
              netPaid,
              methodDbLabel,
              refundReason,
              currentUserId,
              orderRow.status,
              JSON.stringify(executionData),
              currentUserId,
            ]
          );

          await connection.execute(
            `INSERT INTO finance_movements (order_id, kind, amount, effective_at, source, reference_key, user_id, payment_method, payment_receipt, payment_received_by)
             VALUES (?, 'refund', ?, UTC_TIMESTAMP(), 'refund', ?, ?, ?, NULL, ?)`,
            [
              targetOrderId,
              netPaid,
              `refund-cancel-${targetOrderId}-${crypto.randomUUID().slice(0, 8)}`,
              currentUserId,
              methodCode,
              'Sistema / Administrador',
            ]
          );
        }

        // Release inventory part back to disponible
        if (orderRow.inventory_part_id) {
          await connection.execute(
            "UPDATE inventory_parts SET status = 'disponible', sold_at = NULL WHERE id = ? AND deleted_at IS NULL",
            [orderRow.inventory_part_id]
          );
        }

        // Update order status to Cancelado
        const [orderUpdate] = await connection.execute<ResultSetHeader>(
          'UPDATE orders SET status = ?, scheduled_pickup_at = NULL, version = version + 1, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND deleted_at IS NULL',
          ['Cancelado', targetOrderId]
        );
        if (!orderUpdate.affectedRows) fail(409, 'No se pudo actualizar la orden.');

        const refundSummaryText = netPaid > 0
          ? ` Devolución automática de $${netPaid.toFixed(2)} procesada (${methodDisplay}).`
          : ' Sin cobros pendientes por devolver.';

        await connection.execute(
          `INSERT INTO order_workflow_events (order_id, task, outcome, actor_id, actor_name, notes, evidence) VALUES (?, 'cancel', 'cancelled_by_admin', ?, ?, ?, '[]')`,
          [targetOrderId, currentUserId, adminName, `Orden cancelada por el Administrador con código OTP verificado. Motivo: ${data.reason.trim()}.${refundSummaryText}`]
        );

        await connection.execute(
          'INSERT INTO status_orders (order_id, status, description, user_id) VALUES (?, ?, ?, ?)',
          [targetOrderId, 'Cancelado', `Cancelada por el Administrador ${adminName} con código OTP verificado. Motivo: ${data.reason.trim()}.${refundSummaryText}`, currentUserId]
        );

        await connection.execute(
          "INSERT INTO audit_logs (user_id, username, action, resource_type, resource_id, details, ip_address, user_agent) VALUES (?, ?, 'ORDER_CANCELLED_ADMIN', 'order', ?, ?, ?, ?)",
          [
            currentUserId,
            authenticatedClaims?.email || null,
            String(targetOrderId),
            JSON.stringify({
              orderCode: orderRow.order_code,
              fromStatus: orderRow.status,
              toStatus: 'Cancelado',
              reason: data.reason.trim(),
              netPaidRefunded: netPaid,
              paymentMethod: methodDisplay,
              otpVerified: true,
              releasedInventoryPartId: orderRow.inventory_part_id || null,
            }),
            request.socket.remoteAddress || null,
            request.headers['user-agent']?.slice(0, 255) || null,
          ]
        );

        try {
          await applyOrderCancellation(connection, {
            orderId: targetOrderId,
            reason: data.reason.trim(),
            actorId: currentUserId,
            source: 'cancel_admin',
            cancelledAt: new Date(),
          });
        } catch (err) {
          console.warn('[Commissions] Error aplicando regla de cancelación admin en orden', targetOrderId, err);
        }

        await connection.commit();
        activeCancelOrderOtps.delete(targetOrderId);
        void purgeOrderFiles(pool, targetOrderId).catch((err) => {
          console.error('[Maintenance] Error limpiando archivos de orden cancelada:', err);
        });

        broadcastRealtimeEvent('order:updated', {
          orderId: targetOrderId,
          action: 'ORDER_CANCELLED_ADMIN',
          timestamp: Date.now(),
        });

        return sendJson(response, 200, {
          ok: true,
          message: 'Orden cancelada exitosamente por el Administrador y devolución procesada.',
          newStatus: 'cancelado',
          netRefunded: netPaid,
        });
      } catch (error) {
        await connection.rollback();
        console.error('[CancelOrderAdmin Error]:', error);
        return sendJson(response, 500, {
          message: error instanceof Error ? `Error al cancelar: ${error.message}` : 'No fue posible completar la solicitud',
        });
      } finally {
        connection.release();
      }
    }

    if (await handleOrderArchiveSecurityRequest(request, response, pathname, authenticatedClaims, {
      pool,
      wasender,
      broadcastRealtimeEvent,
      purgeOrderFiles,
      getOrders,
    })) return;

    const inventoryLinkId = pathname.match(/^\/api\/orders\/(\d+)\/inventory$/)?.[1];
    if (request.method === 'POST' && inventoryLinkId) {
      if (!requireRole(response, authenticatedClaims, 'admin', 'operator', 'vendedor_yarda')) return;
      const payload = z.object({
        inventoryPartId: z.number().int().positive(),
        version: z.number().int().positive(),
        confirmedCompatibility: z.literal(true),
      }).strict().parse(await readBody(request));
      const connection = await pool.getConnection();
      try {
        await connection.beginTransaction();
        const [orders] = await connection.query<RowDataPacket[]>(
          `SELECT o.*, (SELECT advisor_id FROM order_followup_assignments WHERE order_id = o.id) AS followup_user_id
           FROM orders o WHERE o.id=? AND o.deleted_at IS NULL FOR UPDATE`, [inventoryLinkId],
        );
        const row = orders[0];
        if (!row) fail(404, 'Orden no encontrada');
        assertOrderMutationAccess(authenticatedClaims, row);
        if (row.version !== payload.version) fail(409, 'La orden cambió. Actualiza antes de reservar');
        if (row.inventory_part_id) fail(409, 'La orden ya tiene una pieza vinculada');
        if (!['cotizacion', 'espera_confirmacion', 'pagado', 'en_preparacion', 'listo_despacho',
          'listo_retiro', 'en_camino'].includes(statusFromDatabase(row.status))) {
          fail(409, 'No se puede reservar inventario en el estado actual de esta orden');
        }
        const [parts] = await connection.query<RowDataPacket[]>(
          'SELECT * FROM inventory_parts WHERE id=? AND deleted_at IS NULL FOR UPDATE', [payload.inventoryPartId],
        );
        if (!parts[0]) fail(404, 'Pieza de inventario no encontrada');
        if (parts[0].status !== 'disponible') fail(409, 'La pieza ya no está disponible');
        const availability = matchOrderInventory(mapOrder(row), [mapInventoryPartRow(parts[0])]);
        if (!availability.candidates.length) fail(409, 'La pieza no coincide con los datos actuales de la orden');
        await syncInventory(connection, Number(inventoryLinkId), payload.inventoryPartId, statusFromDatabase(row.status));
        await connection.execute('UPDATE orders SET inventory_part_id=?,version=version+1 WHERE id=?',
          [payload.inventoryPartId, inventoryLinkId]);
        await connection.execute(
          "INSERT INTO audit_logs (user_id,username,action,resource_type,resource_id,details,ip_address,user_agent) VALUES (?,?,'ORDER_INVENTORY_LINKED','order',?,?,?,?)",
          [authenticatedClaims?.sub, authenticatedClaims?.email || null, inventoryLinkId,
            JSON.stringify({ inventoryPartId: payload.inventoryPartId, confirmedCompatibility: true }),
            request.socket.remoteAddress || null, request.headers['user-agent']?.slice(0, 255) || null],
        );
        await connection.commit();
      } catch (error) {
        await connection.rollback();
        throw error;
      } finally { connection.release(); }
      broadcastRealtimeEvent('order:updated', { orderId: Number(inventoryLinkId), action: 'INVENTORY_LINKED', timestamp: Date.now() });
      return sendJson(response, 200, (await getOrders({ id: Number(inventoryLinkId), limit: 1 }))[0]);
    }

    const orderId = pathname.match(/^\/api\/orders\/(\d+)$/)?.[1];
    if (request.method === 'PUT' && orderId) {
      if (!requireRole(response, authenticatedClaims, 'admin', 'operator', 'vendedor_yarda')) return;
      const order = orderPayloadSchema.parse(await readBody(request));
      const customerName = String(order.customer?.name || '').trim().split(/\s+/);
      const connection = await pool.getConnection();
      try {
        await connection.beginTransaction();

        // 1. Fetch previous order state and advisor details
        const [prevRows] = await connection.query<RowDataPacket[]>(
          `SELECT o.*,
                  (SELECT advisor_id FROM order_followup_assignments WHERE order_id = o.id) AS followup_user_id,
                  c.first_name, c.last_name, c.phone AS customer_phone,
                  u.id AS advisor_user_id, u.name AS advisor_name, u.phone AS advisor_phone
           FROM orders o
           LEFT JOIN customers c ON c.id = o.customer_id
           LEFT JOIN users u ON u.id = o.user_id
           WHERE o.id = ? AND o.deleted_at IS NULL LIMIT 1 FOR UPDATE`,
          [orderId]
        );
        const prevOrder = prevRows[0];
        if (!prevOrder) fail(404, 'Orden no encontrada');
        assertOrderMutationAccess(authenticatedClaims, prevOrder);
        enforceCollectionUpdate(prevOrder, order, String(authenticatedClaims?.role || ''));
        await enforceWorkflowUpdate(connection, prevOrder, order, authenticatedClaims || undefined);
        validateOrder(order, prevOrder, String(authenticatedClaims?.role));

        const updateCustomerLanguage = order.customerLanguage || order.customer?.language || null;

        let assignedUserId: number | null | undefined = order.userId;
        if (assignedUserId === undefined && order.advisor && order.advisor !== 'Sin asignar') {
          const [userRows] = await connection.query<RowDataPacket[]>('SELECT id FROM users WHERE name = ? AND deleted_at IS NULL LIMIT 1', [order.advisor]);
          if (userRows[0]) assignedUserId = userRows[0].id;
        }
        if (authenticatedClaims?.role !== 'admin' && assignedUserId !== undefined && Number(assignedUserId) !== Number(prevOrder.user_id)) {
          fail(403, 'Solo administración puede reasignar una orden');
        }

        let isYardSale: boolean | undefined = (order as any).isYardSale !== undefined ? Boolean((order as any).isYardSale) : undefined;
        if (assignedUserId !== undefined && assignedUserId !== null) {
          const [targetUserRows] = await connection.query<RowDataPacket[]>('SELECT id, role FROM users WHERE id = ? LIMIT 1', [assignedUserId]);
          if (targetUserRows[0]?.role === 'vendedor_yarda') {
            isYardSale = true;
          } else if (isYardSale === undefined && targetUserRows[0]?.role && targetUserRows[0].role !== 'vendedor_yarda') {
            isYardSale = false;
          }
        }

        const transmissionType = normalizeTransmissionType(order.vehicle?.transmission);
        const newDbStatus = statusToDatabase[order.status || ''] || order.status || '';

        const isOrderPaid = (order.status === 'pagado') || (/pagad/i.test(newDbStatus));
        const auctionActiveVal = isOrderPaid
          ? ((order as any).auctionActive !== undefined
              ? ((order as any).auctionActive ? 1 : 0)
              : ((order as any).auctionLinks && (order as any).auctionLinks.length > 0 ? 1 : undefined))
          : 0;

        await connection.execute(
          `UPDATE orders SET version=version+1, vin_nr = ?, brand = ?, model = ?, sub_model = ?, year = ?, color = ?, mileage = ?, product_type = ?, transmission_type = ?, product_specs = ?, stock_nr = ?, price = ?, core_fee = ?, down_payment = ?, shipping_toggle = ?, shipping_address = ?, shipping_cost = ?, warranty_days = ?, status = ?, workflow_step = ?, scheduled_pickup_at = ?, delivered_at = ?, warranty_started = ?, description = ?, claim_reason = ? ${updateCustomerLanguage ? ', customer_language = ?' : ''} ${assignedUserId !== undefined ? ', user_id = ?' : ''} ${isYardSale !== undefined ? ', is_yard_sale = ?' : ''} ${auctionActiveVal !== undefined ? ', auction_search_active = ?' : ''} WHERE id = ?`,
          [
            order.vehicle?.vin || null, order.vehicle?.make || null, order.vehicle?.model || null, order.vehicle?.trim || null, order.vehicle?.year || null, order.vehicle?.color || null, order.vehicle?.mileage || null, order.mainPart || null, transmissionType, order.productSpecs || null, order.stockNumber || null, order.financials?.partPrice || 0, order.financials?.coreFee || 0, order.financials?.downPayment || 0, order.deliveryType === 'envio_domicilio', order.customer?.shippingAddress || null, order.financials?.deliveryFee || 0, order.warrantyDays ?? 60, newDbStatus, order.workflowStep || 1, toMysqlDateTime(order.scheduledPickupAt), toMysqlDateTime(order.deliveredAt) || prevOrder.delivered_at, Boolean(order.warrantyStarted || prevOrder.warranty_started), order.notes || null, order.claimReason || null,
            ...(updateCustomerLanguage ? [updateCustomerLanguage] : []),
            ...(assignedUserId !== undefined ? [assignedUserId] : []),
            ...(isYardSale !== undefined ? [isYardSale ? 1 : 0] : []),
            ...(auctionActiveVal !== undefined ? [auctionActiveVal] : []),
            orderId,
          ]
        );
        const workflowData = z.object({
          isCoreCollected: z.boolean().optional(), isPartCollected: z.boolean().optional(),
          isInvoiceSent: z.boolean().optional(), isDeliveryConfirmed: z.boolean().optional(),
          isWarrantySent: z.boolean().optional(), isDataVerified: z.boolean().optional(),
        }).parse(order);
        await connection.execute(
          'UPDATE orders SET shipping_zip_code=?,contact_name=?,contact_phone=?,contact_email=?,workflow_data=? WHERE id=?',
          [order.customer?.zip_code || null, order.customer?.name || null, order.customer?.phone || null, order.customer?.email || null, JSON.stringify(workflowData), orderId],
        );
        const downPaymentDelta = cents(order.financials?.downPayment || 0) - cents(prevOrder.down_payment || 0);
        if (downPaymentDelta !== 0) {
          await recordPaymentCorrection(
            connection, Number(orderId),
            Number(order.financials?.downPayment || 0), Number(prevOrder.down_payment || 0),
            Number(authenticatedClaims?.sub),
          );
        }
        if (order.inventoryPartId != null && Number(order.inventoryPartId) !== Number(prevOrder.inventory_part_id)) {
          fail(400, 'La pieza de inventario no se puede sustituir en una orden existente');
        }
        await syncInventory(connection, Number(orderId), prevOrder.inventory_part_id, order.status || '');

        const isNowDelivered = (order.status === 'entregado' || Boolean(order.deliveredAt)) && (!prevOrder.delivered_at || prevOrder.status !== 'Entregado');
        if (isNowDelivered) {
          const finalAdvisorId = assignedUserId !== undefined ? assignedUserId : prevOrder.user_id;
          const finalYardSale = isYardSale !== undefined ? isYardSale : prevOrder.is_yard_sale;
          if (finalAdvisorId) {
            await recordDeliveryCommission(connection, {
              orderId: Number(orderId),
              userId: Number(finalAdvisorId),
              isYardSale: Boolean(finalYardSale),
              deliveredAt: order.deliveredAt ? new Date(order.deliveredAt) : new Date(),
            });
          }
        }

        if (Array.isArray((order as any).auctionLinks)) {
          const links = (order as any).auctionLinks;
          const keepIds: number[] = [];
          for (const link of links) {
            const rawId = Number(link.id);
            const isNumericId = Number.isInteger(rawId) && rawId > 0 && String(link.id).length < 10;
            const auctionType = link.auctionHouse === 'IAAI' ? 'IAA' : 'Copart';
            const auctionDate = link.auctionDate ? new Date(link.auctionDate) : new Date();
            const formattedDate = !isNaN(auctionDate.getTime()) ? auctionDate.toISOString().slice(0, 10) : new Date().toISOString().slice(0, 10);

            if (isNumericId) {
              await connection.execute(
                'UPDATE order_auction_links SET url = ?, auction_type = ?, auction_date = ? WHERE id = ? AND order_id = ?',
                [link.url, auctionType, formattedDate, rawId, orderId]
              );
              keepIds.push(rawId);
            } else if (link.url) {
              const [insResult] = await connection.execute<ResultSetHeader>(
                'INSERT INTO order_auction_links (order_id, url, auction_type, auction_date, status) VALUES (?, ?, ?, ?, ?)',
                [orderId, link.url, auctionType, formattedDate, 'active']
              );
              keepIds.push(insResult.insertId);
            }
          }
          if (keepIds.length > 0) {
            await connection.query(
              `DELETE FROM order_auction_links WHERE order_id = ? AND id NOT IN (${keepIds.map(() => '?').join(',')})`,
              [orderId, ...keepIds]
            );
          } else {
            await connection.execute('DELETE FROM order_auction_links WHERE order_id = ?', [orderId]);
          }
        }
        const currentUserId = Number(authenticatedClaims?.sub);
        await connection.execute(
          'INSERT INTO status_orders (order_id, status, description, user_id) VALUES (?, ?, ?, ?)',
          [orderId, newDbStatus || 'Actualizada', 'Orden actualizada desde RADAR 3.0', currentUserId]
        );
        if (/cancelad/i.test(newDbStatus) && !/cancelad/i.test(String(prevOrder.status || ''))) {
          try {
            await applyOrderCancellation(connection, {
              orderId: Number(orderId),
              reason: order.notes || 'Cancelación de orden antes de entrega',
              actorId: currentUserId,
              source: 'order_put',
              cancelledAt: new Date(),
            });
          } catch (err) {
            console.warn('[Commissions] Error aplicando regla de cancelación en orden', orderId, err);
          }
        }
        await connection.execute(
          "INSERT INTO audit_logs (user_id,username,action,resource_type,resource_id,details) VALUES (?,?,'ORDER_UPDATED','order',?,?)",
          [currentUserId, authenticatedClaims?.email || null, orderId, JSON.stringify({ before: prevOrder, after: order })],
        );
        // 2. Dispatch Automated WhatsApp Notifications for Status Changes
        const clientFullName = [
          order.customer?.name || (prevOrder ? [prevOrder.first_name, prevOrder.last_name].filter(Boolean).join(' ') : 'Cliente'),
        ].filter(Boolean).join(' ');
        const clientPhone = order.customer?.phone || prevOrder?.customer_phone || '';
        const orderCode = prevOrder?.order_code || `ORD-${orderId}`;
        const targetUserId = (assignedUserId !== undefined && assignedUserId !== null) ? assignedUserId : prevOrder?.user_id;
        const operatorName = prevOrder?.advisor_name || order.advisor || 'Operador Asignado';

        // A) Transition to "Pagado" (Venta Confirmada)
        const prevStatusStr = prevOrder?.status || '';
        const isNowPaid = /pagad/i.test(newDbStatus) || order.status === 'pagado';
        const wasAlreadyPaid = /pagad/i.test(prevStatusStr);

        if (isNowPaid && !wasAlreadyPaid) {
          await ensurePromisedDelivery(connection, Number(orderId), new Date());
          const newSaleMsg = formatNuevaVentaMessage({
            orderCode,
            customerName: clientFullName,
            customerPhone: clientPhone,
            vehicleYear: order.vehicle?.year || prevOrder?.year,
            vehicleMake: order.vehicle?.make || prevOrder?.brand,
            vehicleModel: order.vehicle?.model || prevOrder?.model,
            vin: order.vehicle?.vin || prevOrder?.vin_nr || null,
            mainPart: order.mainPart || prevOrder?.product_type,
            productSpecs: order.productSpecs || prevOrder?.product_specs || null,
            notes: order.notes || prevOrder?.description || null,
            totalPrice: Number(order.financials?.partPrice || prevOrder?.price || 0),
            downPayment: Number(order.financials?.downPayment || prevOrder?.down_payment || 0),
            deliveryType: order.deliveryType,
            shippingAddress: order.customer?.shippingAddress,
          });

          await queueSystemNotification(connection, 'NUEVA_VENTA', newSaleMsg, {
            creatorUserId: targetUserId ? Number(targetUserId) : undefined,
            creatorPhone: prevOrder?.advisor_phone || undefined,
            creatorName: operatorName,
            orderStatus: newDbStatus,
          });
        }

        // B) Ready for Pickup or Delivery ("Listo para Retiro" / "Listo para Despacho")
        const isReadyForPickupOrDelivery =
          /retiro|despacho|envio|envío/i.test(newDbStatus) ||
          /retiro|despacho|envio|envío/i.test(order.status || '');

        if (isReadyForPickupOrDelivery && newDbStatus !== prevOrder.status) {
          const statusMsg = formatCambioEstatusMessage({
            orderCode,
            vehicleYear: order.vehicle?.year || prevOrder?.year,
            vehicleMake: order.vehicle?.make || prevOrder?.brand,
            vehicleModel: order.vehicle?.model || prevOrder?.model,
            mainPart: order.mainPart || prevOrder?.product_type,
            customerName: clientFullName,
            customerPhone: clientPhone,
            newStatus: newDbStatus,
            advisorName: operatorName,
          });

          await queueSystemNotification(connection, 'CAMBIO_ESTATUS', statusMsg, {
            creatorUserId: targetUserId ? Number(targetUserId) : undefined,
            creatorPhone: prevOrder?.advisor_phone || undefined,
            creatorName: operatorName,
            orderStatus: newDbStatus,
          });
        }

        // C) Cancelled ("Cancelado")
        if (newDbStatus !== prevOrder.status && /cancelad/i.test(newDbStatus)) {
          const refundAmt = Number(order.financials?.partPrice || prevOrder?.price || 0);
          const cancelMsg = formatOrdenCanceladaMessage({
            orderCode,
            customerName: clientFullName,
            vehicleYear: order.vehicle?.year || prevOrder?.year,
            vehicleMake: order.vehicle?.make || prevOrder?.brand,
            vehicleModel: order.vehicle?.model || prevOrder?.model,
            mainPart: order.mainPart || prevOrder?.product_type,
            productSpecs: order.productSpecs || null,
            refundAmount: refundAmt,
          });

          await queueSystemNotification(connection, 'ORDEN_CANCELADA', cancelMsg, {
            orderStatus: 'Cancelado',
          });
        }

        await connection.commit();
        const orders = await getOrders({ id: Number(orderId), limit: 1 });
        const updatedOrder = orders.find((currentOrder) => currentOrder.id === orderId);
        if (updatedOrder?.status === 'cancelado') {
          void purgeOrderFiles(pool, Number(orderId)).catch((err) => {
            console.error('[Maintenance] Error limpiando archivos de orden cancelada:', err);
          });
        }

        broadcastRealtimeEvent('order:updated', {
          orderId: Number(orderId),
          action: 'ORDER_UPDATED',
          status: updatedOrder?.status,
          timestamp: Date.now(),
        });

        return updatedOrder ? sendJson(response, 200, updatedOrder) : sendJson(response, 404, { message: 'Orden no encontrada' });
      } catch (error) {
        await connection.rollback();
        throw error;
      } finally {
        connection.release();
      }
    }

    // ==========================================
    // COMMUNICATIONS & CUSTOMER CONVERSATIONS
    // ==========================================
    if (request.method === 'GET' && pathname === '/api/communications/customers') {
      if (!requireRole(response, authenticatedClaims, 'admin', 'operator', 'dispatcher', 'rct', 'marketing')) return;
      const url = new URL(request.url || '/', 'http://localhost');
      const query = url.searchParams.get('q') || '';
      const limit = Number(url.searchParams.get('limit') || '50');
      const list = await listCustomerConversations(pool, query, limit);
      return sendJson(response, 200, { customers: list });
    }

    if (request.method === 'POST' && pathname === '/api/communications/contacts/save') {
      if (!requireRole(response, authenticatedClaims, 'admin', 'operator', 'dispatcher', 'rct', 'marketing')) return;
      const body = z.object({
        firstName: z.string().trim().min(1, 'El nombre es obligatorio').max(100),
        lastName: z.string().trim().max(100).optional().nullable(),
        phone: z.string().trim().min(7, 'Número de teléfono inválido').max(40),
        company: z.string().trim().max(150).optional().nullable(),
        email: z.string().trim().max(120).optional().nullable(),
        addressShipping: z.string().trim().max(255).optional().nullable(),
        zipCode: z.string().trim().max(20).optional().nullable(),
      }).parse(await readBody(request));

      const cleanPhone = body.phone.replace(/\D/g, '');
      const pSuffix = cleanPhone.length > 7 ? cleanPhone.slice(-8) : cleanPhone;

      // 1. Verificar si ya existe un cliente con este teléfono
      const [existingCust] = await pool.query<RowDataPacket[]>(
        `SELECT id, first_name, last_name, phone FROM customers
          WHERE deleted_at IS NULL AND (phone LIKE ? OR whatsapp LIKE ?) LIMIT 1`,
        [`%${pSuffix}`, `%${pSuffix}`],
      );

      let customerId: number;
      const fullName = [body.firstName, body.lastName].filter(Boolean).join(' ').trim();

      if (existingCust.length > 0) {
        customerId = Number(existingCust[0].id);
        await pool.execute(
          `UPDATE customers 
              SET first_name = COALESCE(NULLIF(?, ''), first_name),
                  last_name = COALESCE(?, last_name),
                  company = COALESCE(?, company),
                  email = COALESCE(?, email),
                  address_shipping = COALESCE(?, address_shipping),
                  zip_code = COALESCE(?, zip_code)
            WHERE id = ?`,
          [body.firstName, body.lastName || null, body.company || null, body.email || null, body.addressShipping || null, body.zipCode || null, customerId],
        );
      } else {
        const [insertRes] = await pool.execute<ResultSetHeader>(
          `INSERT INTO customers (first_name, last_name, phone, company, email, address_shipping, zip_code)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          [body.firstName, body.lastName || null, body.phone, body.company || null, body.email || null, body.addressShipping || null, body.zipCode || null],
        );
        customerId = insertRes.insertId;
      }

      // 2. Asociar llamadas PBX de este número al nuevo cliente
      try {
        await pool.execute(
          `UPDATE pbx_call_logs 
              SET client_id = ?, client_name = ?
            WHERE caller_number LIKE ?`,
          [customerId, fullName, `%${pSuffix}`],
        );
      } catch {
        // Ignorar si falla actualización de pbx_call_logs
      }

      return sendJson(response, 200, { ok: true, customerId, fullName });
    }

    const customerTimelineId = pathname.match(/^\/api\/communications\/customers\/(-?\d+)\/timeline$/)?.[1];
    if (request.method === 'GET' && customerTimelineId) {
      if (!requireRole(response, authenticatedClaims, 'admin', 'operator', 'dispatcher', 'rct', 'marketing')) return;
      const url = new URL(request.url || '/', 'http://localhost');
      const phone = url.searchParams.get('phone') || undefined;
      const timeline = await getCustomerTimeline(pool, Number(customerTimelineId), phone);
      return sendJson(response, 200, timeline);
    }

    const customerNoteId = pathname.match(/^\/api\/communications\/customers\/(-?\d+)\/notes$/)?.[1];
    if (request.method === 'POST' && customerNoteId) {
      if (!requireRole(response, authenticatedClaims, 'admin', 'operator', 'dispatcher', 'rct', 'marketing')) return;
      const body = z.object({
        content: z.string().trim().max(5000).optional(),
        whatCustomerSaid: z.string().trim().max(3000).optional(),
        whatAgentSaid: z.string().trim().max(3000).optional(),
        agreement: z.string().trim().max(2000).optional(),
        callDirection: z.enum(['inbound', 'outbound']).optional(),
        callDate: z.string().optional(),
        noteType: z.enum(['nota', 'acuerdo', 'llamada_manual', 'call_summary']).default('call_summary'),
        orderId: z.number().nullable().optional(),
        phone: z.string().trim().optional(),
        customerName: z.string().trim().optional(),
      }).parse(await readBody(request));

      let content = (body.content || '').trim();
      if (body.whatCustomerSaid || body.whatAgentSaid) {
        const parts: string[] = [];
        if (body.callDirection) {
          parts.push(`[${body.callDirection === 'inbound' ? 'LLAMADA ENTRANTE' : 'LLAMADA SALIENTE'}]`);
        }
        if (body.whatCustomerSaid) {
          parts.push(`🗣️ CLIENTE DIJO:\n${body.whatCustomerSaid}`);
        }
        if (body.whatAgentSaid) {
          parts.push(`👤 OPERADOR RESPONDIÓ:\n${body.whatAgentSaid}`);
        }
        if (body.agreement) {
          parts.push(`🤝 ACUERDO / SIGUIENTE PASO:\n${body.agreement}`);
        }
        content = parts.join('\n\n');
      }

      if (!content) {
        return sendJson(response, 400, { message: 'Debes ingresar lo conversado o el resumen de la llamada.' });
      }

      let targetCustomerId = Number(customerNoteId);
      if (targetCustomerId <= 0) {
        const phone = body.phone?.trim() || '';
        const clean = phone.replace(/\D/g, '');
        const pSuff = clean.length > 7 ? clean.slice(-8) : clean;
        if (pSuff) {
          const [existing] = await pool.query<RowDataPacket[]>(
            `SELECT id FROM customers WHERE deleted_at IS NULL AND (phone LIKE ? OR whatsapp LIKE ?) LIMIT 1`,
            [`%${pSuff}`, `%${pSuff}`],
          );
          if (existing.length > 0) {
            targetCustomerId = Number(existing[0].id);
          } else if (phone) {
            const nameParts = (body.customerName || 'Cliente').trim().split(/\s+/);
            const firstName = nameParts[0] || 'Cliente';
            const lastName = nameParts.slice(1).join(' ') || null;
            const [ins] = await pool.execute<ResultSetHeader>(
              `INSERT INTO customers (first_name, last_name, phone, whatsapp) VALUES (?, ?, ?, ?)`,
              [firstName, lastName, phone, phone],
            );
            targetCustomerId = ins.insertId;
            const fullName = [firstName, lastName].filter(Boolean).join(' ').trim();
            await pool.execute(
              `UPDATE pbx_call_logs SET client_id = ?, client_name = ? WHERE caller_number LIKE ?`,
              [targetCustomerId, fullName, `%${pSuff}`],
            ).catch(() => {});
          }
        }
      }

      if (targetCustomerId <= 0) {
        return sendJson(response, 400, { message: 'No se pudo vincular la nota a un cliente registrado ni se proporcionó un número telefónico válido.' });
      }

      const userId = authenticatedClaims?.sub ? Number(authenticatedClaims.sub) : null;
      let authorName = 'Operador';
      if (userId) {
        try {
          const [uRows] = await pool.query<RowDataPacket[]>('SELECT name FROM users WHERE id=?', [userId]);
          if (uRows[0]?.name) authorName = String(uRows[0].name);
        } catch {
          // Fallback a Operador
        }
      }

      const created = await addCustomerConversationNote(pool, {
        customerId: targetCustomerId,
        orderId: body.orderId,
        userId,
        authorName,
        noteType: body.noteType,
        content,
        createdAt: body.callDate,
      });

      return sendJson(response, 201, { ok: true, note: created, customerId: targetCustomerId });
    }

    // ==========================================
    // CUSTOMERS (CRUD)
    // ==========================================
    if (request.method === 'GET' && pathname === '/api/customers') {
      if (!requireRole(response, authenticatedClaims, 'admin', 'operator', 'dispatcher', 'rct', 'marketing')) return;
      const includeDeleted = roleIs(authenticatedClaims, 'admin');
      const [rows] = await pool.query<RowDataPacket[]>(`
        SELECT c.*, COUNT(o.id) AS order_count
        FROM customers c
        LEFT JOIN orders o ON o.customer_id = c.id AND o.deleted_at IS NULL
        ${includeDeleted ? '' : 'WHERE c.deleted_at IS NULL'}
        GROUP BY c.id
        ORDER BY c.created_at DESC
      `);
      return sendJson(response, 200, rows.map(mapCustomerRow));
    }

    if (request.method === 'POST' && pathname === '/api/customers') {
      if (!requireRole(response, authenticatedClaims, 'admin', 'operator', 'dispatcher', 'rct', 'marketing')) return;
      const data = customerSchema.parse(await readBody(request));
      const firstName = data.first_name || data.name?.split(/\s+/)[0] || 'Cliente';
      const lastName = data.last_name || (data.name ? data.name.split(/\s+/).slice(1).join(' ') : null);
      const shipping = data.address_shipping || data.shippingAddress || null;

      const cleanPhones = Array.from(new Set([data.phone, ...(data.phones || [])].map((p) => (p || '').trim()).filter(Boolean)));
      const phonesJson = cleanPhones.length > 0 ? JSON.stringify(cleanPhones) : null;
      const primaryPhone = cleanPhones[0] || data.phone;
      const secondaryPhone = cleanPhones[1] || data.whatsapp || data.phone;

      const cleanEmails = Array.from(new Set([data.email, ...(data.emails || [])].map((e) => (e || '').trim()).filter(Boolean)));
      const emailsJson = cleanEmails.length > 0 ? JSON.stringify(cleanEmails) : null;
      const primaryEmail = cleanEmails[0] || data.email || null;

      const [result] = await pool.execute<ResultSetHeader>(
        `INSERT INTO customers (first_name, last_name, phone, whatsapp, phones, email, emails, address_shipping, zip_code, language, notes, company, type)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [firstName, lastName, primaryPhone, secondaryPhone, phonesJson, primaryEmail, emailsJson, shipping, data.zip_code || null, data.language || 'es', data.notes || null, data.company || null, data.type]
      );

      // Vincular inmediatamente llamadas PBX y bitácora previas de cualquiera de los teléfonos al nuevo cliente
      try {
        const custFullName = [firstName, lastName].filter(Boolean).join(' ').trim();
        for (const ph of cleanPhones) {
          const cleanPhone = ph.replace(/\D/g, '');
          const pSuff = cleanPhone.length > 7 ? cleanPhone.slice(-8) : cleanPhone;
          if (pSuff && pSuff.length >= 6) {
            await pool.execute(
              `UPDATE pbx_call_logs 
                  SET client_id = ?, client_name = ?
                WHERE caller_number LIKE ?`,
              [result.insertId, custFullName, `%${pSuff}`],
            );
            await pool.execute(
              `UPDATE call_register 
                  SET customer_id = ?
                WHERE phone LIKE ? AND customer_id IS NULL`,
              [result.insertId, `%${pSuff}`],
            );
          }
        }
      } catch {
        // No crítico
      }

      const [rows] = await pool.query<RowDataPacket[]>(
        'SELECT c.*, 0 AS order_count FROM customers c WHERE c.id = ? LIMIT 1',
        [result.insertId]
      );
      return sendJson(response, 201, mapCustomerRow(rows[0]));
    }

    const customerId = pathname.match(/^\/api\/customers\/(\d+)$/)?.[1];
    if (request.method === 'PUT' && customerId) {
      if (!requireRole(response, authenticatedClaims, 'admin', 'operator', 'dispatcher', 'rct', 'marketing')) return;
      const data = customerSchema.parse(await readBody(request));
      const firstName = data.first_name || data.name?.split(/\s+/)[0] || 'Cliente';
      const lastName = data.last_name || (data.name ? data.name.split(/\s+/).slice(1).join(' ') : null);
      const shipping = data.address_shipping || data.shippingAddress || null;

      const cleanPhones = Array.from(new Set([data.phone, ...(data.phones || [])].map((p) => (p || '').trim()).filter(Boolean)));
      const phonesJson = cleanPhones.length > 0 ? JSON.stringify(cleanPhones) : null;
      const primaryPhone = cleanPhones[0] || data.phone;
      const secondaryPhone = cleanPhones[1] || data.whatsapp || data.phone;

      const cleanEmails = Array.from(new Set([data.email, ...(data.emails || [])].map((e) => (e || '').trim()).filter(Boolean)));
      const emailsJson = cleanEmails.length > 0 ? JSON.stringify(cleanEmails) : null;
      const primaryEmail = cleanEmails[0] || data.email || null;

      await pool.execute(
        `UPDATE customers SET version=version+1, company=?, type=?, first_name = ?, last_name = ?, phone = ?, whatsapp = ?, phones = ?, email = ?, emails = ?, address_shipping = ?, zip_code = ?, language = COALESCE(?, language), notes = ?, updated_at = CURRENT_TIMESTAMP
         WHERE id = ? AND deleted_at IS NULL`,
        [data.company || null, data.type, firstName, lastName, primaryPhone, secondaryPhone, phonesJson, primaryEmail, emailsJson, shipping, data.zip_code || null, data.language || null, data.notes || null, customerId]
      );

      // Vincular inmediatamente llamadas PBX y bitácora previas de cualquiera de los teléfonos al cliente actualizado
      try {
        const custFullName = [firstName, lastName].filter(Boolean).join(' ').trim();
        for (const ph of cleanPhones) {
          const cleanPhone = ph.replace(/\D/g, '');
          const pSuff = cleanPhone.length > 7 ? cleanPhone.slice(-8) : cleanPhone;
          if (pSuff && pSuff.length >= 6) {
            await pool.execute(
              `UPDATE pbx_call_logs 
                  SET client_id = ?, client_name = ?
                WHERE caller_number LIKE ?`,
              [Number(customerId), custFullName, `%${pSuff}`],
            );
            await pool.execute(
              `UPDATE call_register 
                  SET customer_id = ?
                WHERE phone LIKE ? AND customer_id IS NULL`,
              [Number(customerId), `%${pSuff}`],
            );
          }
        }
      } catch {
        // No crítico
      }

      const [rows] = await pool.query<RowDataPacket[]>(
        `SELECT c.*, COUNT(o.id) AS order_count
         FROM customers c
         LEFT JOIN orders o ON o.customer_id = c.id AND o.deleted_at IS NULL
         WHERE c.id = ? AND c.deleted_at IS NULL
         GROUP BY c.id LIMIT 1`,
        [customerId]
      );
      if (!rows[0]) return sendJson(response, 404, { message: 'Cliente no encontrado' });
      return sendJson(response, 200, mapCustomerRow(rows[0]));
    }

    if (request.method === 'DELETE' && customerId) {
      if (!requireRole(response, authenticatedClaims, 'admin')) return;
      const [result] = await pool.execute<ResultSetHeader>(
        'UPDATE customers SET deleted_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND deleted_at IS NULL',
        [customerId]
      );
      if (result.affectedRows === 0) return sendJson(response, 404, { message: 'Cliente no encontrado' });
      return sendJson(response, 200, { ok: true, id: Number(customerId) });
    }

    const customerRestoreId = pathname.match(/^\/api\/customers\/(\d+)\/restore$/)?.[1];
    if (request.method === 'POST' && customerRestoreId) {
      if (!requireRole(response, authenticatedClaims, 'admin')) return;
      const [result] = await pool.execute<ResultSetHeader>(
        'UPDATE customers SET deleted_at = NULL, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND deleted_at IS NOT NULL',
        [customerRestoreId]
      );
      if (result.affectedRows === 0) return sendJson(response, 404, { message: 'Cliente eliminado no encontrado' });
      return sendJson(response, 200, { ok: true, id: Number(customerRestoreId) });
    }

    if (request.method === 'GET' && pathname === '/api/customers/duplicates') {
      if (!requireRole(response, authenticatedClaims, 'admin', 'operator')) return;

      const [allCustomers] = await pool.query<RowDataPacket[]>(`
        SELECT 
          c.id, c.first_name, c.last_name, c.phone, c.whatsapp, c.email, 
          c.address_shipping, c.zip_code, c.company, c.type, c.created_at,
          COUNT(DISTINCT o.id) AS order_count,
          COUNT(DISTINCT cr.id) AS call_count
        FROM customers c
        LEFT JOIN orders o ON o.customer_id = c.id AND o.deleted_at IS NULL
        LEFT JOIN call_register cr ON cr.customer_id = c.id
        WHERE c.deleted_at IS NULL
        GROUP BY c.id
        ORDER BY c.id ASC
      `);

      const clustersMap = new Map<string, {
        matchType: 'phone' | 'email' | 'name';
        matchValue: string;
        customerIds: Set<number>;
      }>();

      for (const row of allCustomers) {
        const id = Number(row.id);
        const phoneClean = String(row.phone || '').replace(/\D/g, '');
        const emailClean = String(row.email || '').trim().toLowerCase();
        const fullName = `${row.first_name || ''} ${row.last_name || ''}`.trim().toLowerCase();

        // 1. Phone cluster (match on clean last 10 digits if longer, or clean phone if >= 7 digits)
        if (phoneClean.length >= 7 && !/^0+$/.test(phoneClean) && phoneClean !== '1234567890') {
          const phoneKey = phoneClean.length >= 10 ? phoneClean.slice(-10) : phoneClean;
          const key = `phone:${phoneKey}`;
          if (!clustersMap.has(key)) {
            clustersMap.set(key, { matchType: 'phone', matchValue: row.phone, customerIds: new Set() });
          }
          clustersMap.get(key)!.customerIds.add(id);
        }

        // 2. Email cluster
        if (emailClean && emailClean.includes('@') && !emailClean.endsWith('@ejemplo.com')) {
          const key = `email:${emailClean}`;
          if (!clustersMap.has(key)) {
            clustersMap.set(key, { matchType: 'email', matchValue: emailClean, customerIds: new Set() });
          }
          clustersMap.get(key)!.customerIds.add(id);
        }

        // 3. Name cluster (> 4 chars, ignore placeholders)
        if (fullName.length >= 5 && !fullName.includes('esperando') && !fullName.includes('cliente')) {
          const key = `name:${fullName}`;
          if (!clustersMap.has(key)) {
            clustersMap.set(key, { matchType: 'name', matchValue: `${row.first_name || ''} ${row.last_name || ''}`.trim(), customerIds: new Set() });
          }
          clustersMap.get(key)!.customerIds.add(id);
        }
      }

      const customerMap = new Map(allCustomers.map((c) => [Number(c.id), c]));
      const duplicateGroups: Array<{
        clusterId: string;
        matchType: 'phone' | 'email' | 'name';
        matchValue: string;
        customers: Array<any>;
      }> = [];

      for (const [clusterId, cluster] of clustersMap.entries()) {
        if (cluster.customerIds.size >= 2) {
          const members = Array.from(cluster.customerIds).map((cid) => {
            const c = customerMap.get(cid)!;
            return {
              id: c.id,
              firstName: c.first_name,
              lastName: c.last_name,
              name: `${c.first_name || ''} ${c.last_name || ''}`.trim(),
              phone: c.phone,
              whatsapp: c.whatsapp,
              email: c.email,
              addressShipping: c.address_shipping,
              zipCode: c.zip_code,
              company: c.company,
              type: c.type,
              createdAt: c.created_at,
              orderCount: Number(c.order_count) || 0,
              callCount: Number(c.call_count) || 0,
            };
          });

          // Sort members: customer with highest order count first
          members.sort((a, b) => b.orderCount - a.orderCount || a.id - b.id);

          duplicateGroups.push({
            clusterId,
            matchType: cluster.matchType,
            matchValue: cluster.matchValue,
            customers: members,
          });
        }
      }

      return sendJson(response, 200, duplicateGroups);
    }

    if (request.method === 'POST' && pathname === '/api/customers/merge') {
      if (!requireRole(response, authenticatedClaims, 'admin', 'operator')) return;
      const payload = customerMergeSchema.parse(await readBody(request));
      const { primaryId, duplicateIds, copyMissingFields } = payload;

      if (duplicateIds.includes(primaryId)) {
        return sendJson(response, 400, { message: 'El cliente principal no puede estar entre los duplicados' });
      }

      const connection = await pool.getConnection();
      try {
        await connection.beginTransaction();

        // 1. Verify primary customer
        const [primaryRows] = await connection.query<RowDataPacket[]>(
          'SELECT * FROM customers WHERE id = ? AND deleted_at IS NULL FOR UPDATE',
          [primaryId]
        );
        const primary = primaryRows[0];
        if (!primary) {
          await connection.rollback();
          return sendJson(response, 404, { message: 'Cliente principal no encontrado o ya eliminado' });
        }

        // 2. Verify duplicate customers
        const [duplicateRows] = await connection.query<RowDataPacket[]>(
          'SELECT * FROM customers WHERE id IN (?) AND deleted_at IS NULL FOR UPDATE',
          [duplicateIds]
        );
        if (duplicateRows.length === 0) {
          await connection.rollback();
          return sendJson(response, 400, { message: 'Ninguno de los clientes a fusionar existe o ya fueron eliminados' });
        }

        // 3. Reassign orders to primary
        const [orderUpdate] = await connection.query<ResultSetHeader>(
          'UPDATE orders SET customer_id = ? WHERE customer_id IN (?)',
          [primaryId, duplicateIds]
        );

        // 4. Reassign call_register to primary
        const [callUpdate] = await connection.query<ResultSetHeader>(
          'UPDATE call_register SET customer_id = ? WHERE customer_id IN (?)',
          [primaryId, duplicateIds]
        );

        // 5. Fill missing fields in primary customer if requested
        if (copyMissingFields) {
          const updates: Record<string, string> = {};
          for (const dup of duplicateRows) {
            if (!primary.phone && dup.phone) updates.phone = dup.phone;
            if (!primary.whatsapp && dup.whatsapp) updates.whatsapp = dup.whatsapp;
            if (!primary.email && dup.email) updates.email = dup.email;
            if (!primary.address_shipping && dup.address_shipping) updates.address_shipping = dup.address_shipping;
            if (!primary.zip_code && dup.zip_code) updates.zip_code = dup.zip_code;
            if (!primary.company && dup.company) updates.company = dup.company;
            if (!primary.notes && dup.notes) updates.notes = dup.notes;
          }

          if (Object.keys(updates).length > 0) {
            const setClause = Object.keys(updates).map((k) => `${k} = ?`).join(', ');
            const setVals = [...Object.values(updates), primaryId];
            await connection.query(`UPDATE customers SET ${setClause}, updated_at = CURRENT_TIMESTAMP WHERE id = ?`, setVals);
          }
        }

        // Combinar todos los teléfonos y correos de duplicados en el cliente principal
        const combinedPhones = Array.from(new Set([
          primary.phone,
          primary.whatsapp,
          ...parseJsonStrings(primary.phones),
          ...duplicateRows.flatMap((d) => [d.phone, d.whatsapp, ...parseJsonStrings(d.phones)]),
        ].map((p) => (p || '').trim()).filter(Boolean)));

        const combinedEmails = Array.from(new Set([
          primary.email,
          ...parseJsonStrings(primary.emails),
          ...duplicateRows.flatMap((d) => [d.email, ...parseJsonStrings(d.emails)]),
        ].map((e) => (e || '').trim()).filter(Boolean)));

        await connection.query(
          `UPDATE customers 
              SET phones = ?, emails = ?, updated_at = CURRENT_TIMESTAMP 
            WHERE id = ?`,
          [
            combinedPhones.length > 0 ? JSON.stringify(combinedPhones) : null,
            combinedEmails.length > 0 ? JSON.stringify(combinedEmails) : null,
            primaryId,
          ],
        );

        // 6. Soft-delete duplicate customer records
        await connection.query(
          'UPDATE customers SET deleted_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE id IN (?)',
          [duplicateIds]
        );

        // 7. Audit log
        void recordAuditLog(pool, {
          userId: Number(authenticatedClaims.sub),
          username: authenticatedClaims.email,
          action: 'CUSTOMER_MERGE',
          resourceType: 'customers',
          resourceId: primaryId,
          details: {
            primaryId,
            duplicateIds,
            ordersMoved: orderUpdate.affectedRows,
            callsMoved: callUpdate.affectedRows,
          },
        });

        await connection.commit();

        return sendJson(response, 200, {
          ok: true,
          primaryId,
          mergedCount: duplicateRows.length,
          ordersMoved: orderUpdate.affectedRows,
          callsMoved: callUpdate.affectedRows,
          message: `Se fusionaron ${duplicateRows.length} cliente(s) exitosamente en el cliente #${primaryId}`,
        });
      } catch (err) {
        await connection.rollback();
        throw err;
      } finally {
        connection.release();
      }
    }

    // ==========================================
    // CLAIMS & CALLS
    // ==========================================
    if (await handleClaimsListRequest(request, response, pathname, authenticatedClaims)) return;

    if (request.method === 'POST' && pathname === '/api/claims') {
      if (!requireRole(response, authenticatedClaims, 'admin', 'operator')) return;
      const claim = claimSchema.parse(await readBody(request));
      const orderIdVal = claim.orderId;
      const description = claim.description;

      const connection = await pool.getConnection();
      try {
        await connection.beginTransaction();
        const [claimOrderState] = await connection.query<RowDataPacket[]>(
          `SELECT o.status, o.delivered_at, o.warranty_days, o.warranty_started,
            (SELECT MIN(so.created_at) FROM status_orders so
             WHERE so.order_id = o.id AND LOWER(so.status) = 'entregado') AS delivery_log_at
           FROM orders o WHERE o.id=? AND o.deleted_at IS NULL FOR UPDATE`,
          [orderIdVal],
        );
        if (!claimOrderState[0]) fail(404, 'Orden no encontrada');
        const deliveredAt = claimOrderState[0].delivered_at ?? claimOrderState[0].delivery_log_at;
        const warrantyError = getClaimWarrantyError({
          deliveredAt: deliveredAt ?? undefined,
          warrantyDays: Number(claimOrderState[0].warranty_days ?? 60),
          warrantyStarted: Boolean(
            claimOrderState[0].delivery_log_at ||
            (Number(claimOrderState[0].warranty_started) === 1 && deliveredAt)
          ),
        });
        if (warrantyError) fail(409, warrantyError);
        const [openClaims] = await connection.query<RowDataPacket[]>("SELECT id FROM claims WHERE order_id=? AND status IN ('Pending','In Process') AND deleted_at IS NULL", [orderIdVal]);
        if (openClaims.length) fail(409, 'La orden ya tiene un reclamo abierto');
        if (['reclamo', 'solicitud_reembolso', 'reembolsado', 'cancelado', 'archivado'].includes(statusFromDatabase(claimOrderState[0].status))) fail(409, 'La orden no permite abrir un reclamo en su estado actual');
        const [result] = await connection.execute<ResultSetHeader>(
          'INSERT INTO claims (order_id, description, status, assigned_user_id, previous_order_status) VALUES (?, ?, ?, ?, ?)',
          [orderIdVal, description, 'Pending', claim.assignedUserId || authenticatedClaims?.sub || null, claimOrderState[0].status]
        );
        await connection.execute(
          'UPDATE orders SET version=version+1, status = ?, claim_reason = ? WHERE id = ?',
          [statusToDatabase.reclamo, description, orderIdVal]
        );
        const currentUserId = Number(authenticatedClaims?.sub) || 1;
        await connection.execute(
          'INSERT INTO status_orders (order_id, status, description, user_id) VALUES (?, ?, ?, ?)',
          [orderIdVal, statusToDatabase.reclamo, `Reclamo REC-${result.insertId} registrado: ${description}`, currentUserId]
        );
        await connection.execute(
          "INSERT INTO audit_logs (user_id,action,resource_type,resource_id,details) VALUES (?,'CLAIM_CREATED','claim',?,?)",
          [authenticatedClaims?.sub, String(result.insertId), JSON.stringify(claim)],
        );
        // Fetch order details for notification
        const [claimOrderRows] = await connection.query<RowDataPacket[]>(
          `SELECT o.order_code, o.brand, o.model, o.year, o.vin_nr, o.product_type, o.product_specs,
                  c.first_name, c.last_name, c.phone AS customer_phone,
                  u.name AS advisor_name
           FROM orders o
           LEFT JOIN customers c ON c.id = o.customer_id
           LEFT JOIN users u ON u.id = o.user_id
           WHERE o.id = ? LIMIT 1`,
          [orderIdVal]
        );
        const claimOrder = claimOrderRows[0];
        const clientFullName = [claimOrder?.first_name, claimOrder?.last_name].filter(Boolean).join(' ') || 'Cliente';

        const claimMsg = formatNuevoReclamoMessage({
          orderCode: claimOrder?.order_code || `ORD-${orderIdVal}`,
          customerName: clientFullName,
          customerPhone: claimOrder?.customer_phone,
          vehicleYear: claimOrder?.year,
          vehicleMake: claimOrder?.brand,
          vehicleModel: claimOrder?.model,
          vin: claimOrder?.vin_nr,
          mainPart: claimOrder?.product_type,
          productSpecs: claimOrder?.product_specs,
          claimReason: description,
        });

        await queueSystemNotification(connection, 'NUEVO_RECLAMO', claimMsg);
        await connection.commit();
        const claimsList = await getClaims();
        const createdClaim = claimsList.find(c => c.id === `REC-${result.insertId}`);
        return sendJson(response, 201, createdClaim || { id: `REC-${result.insertId}`, orderId: String(orderIdVal), claimReason: description, status: 'Pending' });
      } catch (error) {
        await connection.rollback();
        throw error;
      } finally {
        connection.release();
      }
    }

    const claimId = pathname.match(/^\/api\/claims\/REC-(\d+)$/)?.[1] || pathname.match(/^\/api\/claims\/(\d+)$/)?.[1];

    const claimCallsMatch = pathname.match(/^\/api\/claims\/(?:REC-)?(\d+)\/calls$/);
    if (request.method === 'POST' && claimCallsMatch) {
      if (!requireRole(response, authenticatedClaims, 'admin', 'operator')) return;
      const cId = claimCallsMatch[1];
      const callData = claimCallCreateSchema.parse(await readBody(request));
      const connection = await pool.getConnection();
      try {
      await connection.beginTransaction();
      const [claimRows] = await connection.query<RowDataPacket[]>('SELECT order_id, description FROM claims WHERE id = ? AND deleted_at IS NULL LIMIT 1 FOR UPDATE', [cId]);
      if (!claimRows[0]) fail(404, 'Reclamo no encontrado');
      const ordId = claimRows[0].order_id;
      const origClaimReason = claimRows[0].description;

      const [result] = await connection.execute<ResultSetHeader>(
        `INSERT INTO call_register (order_id, claim_id, caller_name, caller_phone, attended_by, conversation_summary, whatsapp_dispatched, whatsapp_message)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [ordId, cId, callData.callerName || null, callData.callerPhone || null, callData.attendedBy || null, callData.conversationSummary, callData.whatsappDispatched ? 1 : 0, callData.whatsappMessage || null]
      );

      // Count total calls for this claim
      const [callCountRows] = await connection.query<RowDataPacket[]>(
        'SELECT COUNT(id) AS total_calls FROM call_register WHERE claim_id = ? AND deleted_at IS NULL',
        [cId]
      );
      const callNumber = Number(callCountRows[0]?.total_calls || 1);

      // Fetch order details for notification
      const [ordRows] = await connection.query<RowDataPacket[]>(
        `SELECT o.order_code, o.brand, o.model, o.year, o.product_type, o.product_specs,
                c.first_name, c.last_name, c.phone AS customer_phone
         FROM orders o
         LEFT JOIN customers c ON c.id = o.customer_id
         WHERE o.id = ? LIMIT 1`,
        [ordId]
      );
      const ordDetail = ordRows[0];
      const clientName = [ordDetail?.first_name, ordDetail?.last_name].filter(Boolean).join(' ') || callData.callerName || 'Cliente';

      const followupMsg = formatSeguimientoReclamoMessage({
        orderCode: ordDetail?.order_code || `ORD-${ordId}`,
        callNumber,
        customerName: clientName,
        customerPhone: ordDetail?.customer_phone || callData.callerPhone,
        vehicleYear: ordDetail?.year,
        vehicleMake: ordDetail?.brand,
        vehicleModel: ordDetail?.model,
        mainPart: ordDetail?.product_type,
        productSpecs: ordDetail?.product_specs,
        originalClaimReason: origClaimReason,
        callNotes: callData.conversationSummary,
        attendantName: callData.attendedBy || authenticatedClaims?.name || 'Asesor de Garantías',
      });

      await queueSystemNotification(connection, 'SEGUIMIENTO_RECLAMO', followupMsg);
      await connection.execute(
        "INSERT INTO audit_logs (user_id,action,resource_type,resource_id,details) VALUES (?,'CLAIM_CALL_CREATED','claim',?,?)",
        [authenticatedClaims?.sub, cId, JSON.stringify(callData)],
      );
      await connection.commit();
      return sendJson(response, 201, {
        id: `CALL-${result.insertId}`,
        claimId: `REC-${cId}`,
        callerName: callData.callerName || '',
        callerPhone: callData.callerPhone || '',
        attendedBy: callData.attendedBy || '',
        conversationSummary: callData.conversationSummary,
        createdAt: new Date().toISOString(),
        whatsappDispatched: Boolean(callData.whatsappDispatched),
        whatsappMessage: callData.whatsappMessage || '',
      });
      } catch (error) {
        await connection.rollback();
        throw error;
      } finally { connection.release(); }
    }

    if (request.method === 'PUT' && claimId) {
      if (!requireRole(response, authenticatedClaims, 'admin', 'operator')) return;
      const claim = claimUpdateSchema.parse(await readBody(request));
      const status = String(claim.status || '').trim();

      const [existingClaims] = await pool.query<RowDataPacket[]>('SELECT id, order_id, status FROM claims WHERE id = ? AND deleted_at IS NULL LIMIT 1', [claimId]);
      if (!existingClaims[0]) return sendJson(response, 404, { message: 'Reclamo no encontrado' });
      const targetOrderId = existingClaims[0].order_id;
      if (claim.orderId && Number(claim.orderId) !== Number(targetOrderId)) fail(400, 'El reclamo no pertenece a esa orden');

      const connection = await pool.getConnection();
      try {
        await connection.beginTransaction();
        const [lockedOrders] = await connection.query<RowDataPacket[]>('SELECT * FROM orders WHERE id=? FOR UPDATE', [targetOrderId]);
        const [lockedClaims] = await connection.query<RowDataPacket[]>('SELECT * FROM claims WHERE id=? FOR UPDATE', [claimId]);
        const storedClaim = lockedClaims[0];
        if (storedClaim.status === status) {
          await connection.rollback();
          return sendJson(response, 200, { id: `REC-${claimId}`, status });
        }
        if (['Resolved', 'Denied'].includes(storedClaim.status) && storedClaim.status !== status) fail(409, 'El reclamo cerrado no se puede reabrir');
        const closing = status === 'Resolved' || status === 'Denied';
        await connection.execute(
          'UPDATE claims SET status=?, resolution_notes=?, resolved_by=?, resolved_at=IF(?,UTC_TIMESTAMP(),NULL), updated_at=CURRENT_TIMESTAMP WHERE id=?',
          [status, claim.resolutionNotes || null, closing ? Number(authenticatedClaims?.sub) : null, closing, claimId],
        );

        const currentUserId = Number(authenticatedClaims?.sub) || 1;
        if (closing && storedClaim.status !== status && targetOrderId) {
          let previousStatus = storedClaim.previous_order_status;
          if (!previousStatus) {
            const [history] = await connection.query<RowDataPacket[]>(
              "SELECT status FROM status_orders WHERE order_id=? AND created_at<=? AND status NOT IN ('Reclamo','reclamo') ORDER BY created_at DESC,id DESC LIMIT 1",
              [targetOrderId, storedClaim.created_at],
            );
            previousStatus = history[0]?.status;
          }
          if (!previousStatus) fail(409, 'El reclamo histórico no tiene un estado anterior verificable; requiere revisión manual');
          if (statusFromDatabase(lockedOrders[0]?.status || '') !== 'reclamo') fail(409, 'La orden cambió de estado; revisa la incidencia antes de cerrarla');
          if (authenticatedClaims) await recordWorkflowReopening(connection, lockedOrders[0], statusFromDatabase(previousStatus), authenticatedClaims);
          await connection.execute(
            'UPDATE orders SET version=version+1, status = ?, claim_reason = NULL WHERE id = ?',
            [previousStatus, targetOrderId]
          );
          await connection.execute(
            'INSERT INTO status_orders (order_id, status, description, user_id) VALUES (?, ?, ?, ?)',
            [targetOrderId, previousStatus, `Reclamo REC-${claimId} resuelto. Orden restaurada a ${previousStatus}.`, currentUserId]
          );
        } else if (status === 'Denied' && targetOrderId) {
          await connection.execute(
            'INSERT INTO status_orders (order_id, status, description, user_id) VALUES (?, ?, ?, ?)',
            [targetOrderId, statusToDatabase.reclamo, `Reclamo REC-${claimId} marcado como Denegado.`, currentUserId]
          );
        }

        await connection.execute(
          "INSERT INTO audit_logs (user_id,action,resource_type,resource_id,details) VALUES (?,'CLAIM_UPDATED','claim',?,?)",
          [authenticatedClaims?.sub, claimId, JSON.stringify({ before: storedClaim, after: claim })],
        );
        await connection.commit();
        return sendJson(response, 200, { id: `REC-${claimId}`, status });
      } catch (error) {
        await connection.rollback();
        throw error;
      } finally {
        connection.release();
      }
    }

    // ==========================================
    // REFUNDS
    // ==========================================
    // REFUND REQUESTS
    // ==========================================
    if (await handleRefundsListRequest(request, response, pathname, authenticatedClaims)) return;

    if (request.method === 'POST' && pathname === '/api/refunds') {
      if (!requireRole(response, authenticatedClaims, 'admin', 'operator')) return;
      const refund = refundCreateSchema.parse(await readBody(request));
      const connection = await pool.getConnection();
      try {
        await connection.beginTransaction();
        const replayId = await beginIdempotentRequest(connection, 'refund', refund.idempotencyKey, Number(authenticatedClaims?.sub), refund);
        if (replayId) {
          const [replay] = await connection.query<RowDataPacket[]>('SELECT * FROM refund_requests WHERE id=?', [replayId]);
          await connection.rollback();
          return sendJson(response, 200, { id:`REF-${replayId}`, orderId:String(replay[0].order_id), status:replay[0].status, amount:Number(replay[0].amount) });
        }

        // 1. Resolve actual order row by PK id or order_code
        const [targetOrderRows] = await connection.query<RowDataPacket[]>(
          `SELECT o.*,
                  c.first_name, c.last_name, c.phone AS customer_phone,
                  u.name AS advisor_name
           FROM orders o
           LEFT JOIN customers c ON c.id = o.customer_id
           LEFT JOIN users u ON u.id = o.user_id
           WHERE o.id = ? AND o.deleted_at IS NULL
           LIMIT 1 FOR UPDATE`,
          [refund.orderId]
        );
        const refundOrder = targetOrderRows[0];
        if (!refundOrder) fail(404, 'Orden no encontrada');
        const actualOrderId = Number(refundOrder.id);
        const [duplicate] = await connection.query<RowDataPacket[]>('SELECT * FROM refund_requests WHERE idempotency_key=?', [refund.idempotencyKey]);
        if (duplicate[0]) {
          if (Number(duplicate[0].order_id) !== actualOrderId || cents(duplicate[0].amount) !== cents(refund.amount)) fail(409, 'La clave ya se utilizó para otra solicitud');
          await connection.rollback();
          return sendJson(response, 200, { id: `REF-${duplicate[0].id}`, orderId: String(actualOrderId), status: duplicate[0].status, amount: Number(duplicate[0].amount) });
        }
        if (['reclamo','archivado','reembolsado'].includes(statusFromDatabase(refundOrder.status))) fail(409, 'La orden no permite una devolución en su estado actual');
        const [pendingRefunds] = await connection.query<RowDataPacket[]>("SELECT id FROM refund_requests WHERE order_id=? AND status='pending'", [actualOrderId]);
        if (pendingRefunds.length) fail(409, 'Ya existe una solicitud pendiente para esta orden');
        const [previousRefunds] = await connection.query<RowDataPacket[]>(
          "SELECT COALESCE(SUM(amount),0) AS reserved FROM refund_requests WHERE order_id=? AND status IN ('pending','completed')", [actualOrderId],
        );
        if (cents(refund.amount) + cents(previousRefunds[0].reserved) > cents(refundOrder.down_payment)) fail(400, 'El reembolso excede el dinero cobrado disponible');

        const [result] = await connection.execute<ResultSetHeader>(
          `INSERT INTO refund_requests (order_id, amount, amount_type, payment_method, payment_contact, reason, status, requested_by, previous_order_status, idempotency_key)
           VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)`,
          [actualOrderId, refund.amount, refund.amountType, refund.paymentMethod, refund.paymentDetails || null, refund.reason, authenticatedClaims?.sub, refundOrder.status, refund.idempotencyKey]
        );
        await connection.execute(
          'UPDATE orders SET version=version+1, status = ? WHERE id = ?',
          [statusToDatabase.solicitud_reembolso, actualOrderId]
        );
        const currentUserId = Number(authenticatedClaims?.sub) || 1;
        await connection.execute(
          'INSERT INTO status_orders (order_id, status, description, user_id) VALUES (?, ?, ?, ?)',
          [actualOrderId, statusToDatabase.solicitud_reembolso, `Solicitud de reembolso REF-${result.insertId} registrada por $${refund.amount}`, currentUserId]
        );
        await finishIdempotentRequest(connection, 'refund', refund.idempotencyKey, result.insertId);
        await connection.execute(
          "INSERT INTO audit_logs (user_id,action,resource_type,resource_id,details) VALUES (?,'REFUND_CREATED','refund',?,?)",
          [authenticatedClaims?.sub, String(result.insertId), JSON.stringify(refund)],
        );
        const beneficiaryName = [refundOrder?.first_name, refundOrder?.last_name].filter(Boolean).join(' ') || 'Cliente / Beneficiario';

        const refundMsg = formatSolicitudReembolsoMessage({
          orderCode: refundOrder?.order_code || `ORD-${actualOrderId}`,
          beneficiaryName,
          amount: refund.amount,
          reason: refund.reason,
        });

        await queueSystemNotification(connection, 'SOLICITUD_REEMBOLSO', refundMsg);
        await connection.commit();
        return sendJson(response, 201, { id: `REF-${result.insertId}`, orderId: String(actualOrderId), status: 'pending', amount: refund.amount });
      } catch (error) {
        await connection.rollback();
        throw error;
      } finally {
        connection.release();
      }
    }

    const refundId = pathname.match(/^\/api\/refunds\/REF-(\d+)$/)?.[1] || pathname.match(/^\/api\/refunds\/(\d+)$/)?.[1];
    if (request.method === 'PUT' && refundId) {
      if (!requireRole(response, authenticatedClaims, 'admin')) return;
      const refund = refundUpdateSchema.parse(await readBody(request));
      const [rows] = await pool.query<RowDataPacket[]>('SELECT order_id, amount FROM refund_requests WHERE id = ? LIMIT 1', [refundId]);
      if (!rows[0]) return sendJson(response, 404, { message: 'Reembolso no encontrado' });
      const orderIdVal = rows[0].order_id;

      const connection = await pool.getConnection();
      try {
        await connection.beginTransaction();
        const [lockedOrder] = await connection.query<RowDataPacket[]>('SELECT * FROM orders WHERE id=? FOR UPDATE', [orderIdVal]);
        const [lockedRefund] = await connection.query<RowDataPacket[]>('SELECT * FROM refund_requests WHERE id=? FOR UPDATE', [refundId]);
        const refundRow = lockedRefund[0];
        if (refundRow.status === refund.status) {
          await connection.rollback();
          return sendJson(response, 200, { id: `REF-${refundId}`, status: refund.status });
        }
        if (refundRow.status !== 'pending' || refund.status === 'pending') fail(409, 'Una devolución finalizada no se puede reabrir');
        if (refund.status === 'completed') {
          const [totalRefunds] = await connection.query<RowDataPacket[]>("SELECT COALESCE(SUM(amount),0) AS amount FROM refund_requests WHERE order_id=? AND status='completed'", [orderIdVal]);
          if (cents(totalRefunds[0].amount) + cents(refundRow.amount) > cents(lockedOrder[0].down_payment)) fail(409, 'El dinero cobrado ya no cubre este reembolso');
          await connection.execute(
            "INSERT INTO finance_movements (order_id,kind,amount,effective_at,source,reference_key,user_id) VALUES (?,'refund',?,UTC_TIMESTAMP(),'refund',?,?)",
            [orderIdVal, refundRow.amount, `refund-${refundId}`, authenticatedClaims?.sub],
          );
        }
        const completedByUserId = Number(authenticatedClaims?.sub) || null;
        await connection.execute(
          `UPDATE refund_requests SET status = ?, completed_by = ?, completed_at = ${refund.status === 'completed' ? 'CURRENT_TIMESTAMP' : 'NULL'}, updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
          [refund.status, completedByUserId, refundId]
        );

        if (refund.status === 'completed' && orderIdVal) {
          const [refunded] = await connection.query<RowDataPacket[]>("SELECT SUM(amount) AS amount FROM refund_requests WHERE order_id=? AND status='completed'", [orderIdVal]);
          const fullyRefunded = cents(refunded[0].amount) >= cents(lockedOrder[0].down_payment);
          const previousStatus = refundRow.previous_order_status;
          const restoredStatus = fullyRefunded ? statusToDatabase.reembolsado :
            statusFromDatabase(previousStatus || '') === 'pagado' ? statusToDatabase.espera_confirmacion : previousStatus;
          if (!restoredStatus) fail(409, 'La devolución histórica no tiene estado anterior verificable');
          if (authenticatedClaims) await recordWorkflowReopening(connection, lockedOrder[0], statusFromDatabase(restoredStatus), authenticatedClaims);
          await connection.execute('UPDATE orders SET version=version+1,status=? WHERE id=?', [restoredStatus, orderIdVal]);
          const currentUserId = Number(authenticatedClaims?.sub) || 1;
          await connection.execute(
            'INSERT INTO status_orders (order_id, status, description, user_id) VALUES (?, ?, ?, ?)',
            [orderIdVal, restoredStatus, `Reembolso REF-${refundId} completado por $${refundRow.amount}.`, currentUserId]
          );
          if (fullyRefunded) {
            await applyOrderCancellation(connection, {
              orderId: Number(orderIdVal),
              reason: 'Reembolso completo antes de entrega',
              actorId: currentUserId,
              source: 'refund_flow',
              cancelledAt: new Date(),
            });
          }
        } else if (refund.status === 'cancelled') {
          if (!refundRow.previous_order_status) fail(409, 'La devolución histórica requiere revisión: no tiene estado anterior verificable');
          if (authenticatedClaims) await recordWorkflowReopening(connection, lockedOrder[0], statusFromDatabase(refundRow.previous_order_status), authenticatedClaims);
          await connection.execute('UPDATE orders SET version=version+1,status=? WHERE id=?', [refundRow.previous_order_status, orderIdVal]);
        }
        await connection.execute(
          "INSERT INTO audit_logs (user_id,action,resource_type,resource_id,details) VALUES (?,'REFUND_UPDATED','refund',?,?)",
          [authenticatedClaims?.sub, refundId, JSON.stringify({ before: refundRow, status: refund.status })],
        );
        await connection.commit();
        return sendJson(response, 200, { id: `REF-${refundId}`, status: refund.status });
      } catch (error) {
        await connection.rollback();
        throw error;
      } finally {
        connection.release();
      }
    }

    // ==========================================
    // USERS (CRUD)
    // ==========================================
    if (request.method === 'GET' && pathname === '/api/users') {
      if (!requireRole(response, authenticatedClaims, 'admin', 'operator', 'dispatcher', 'rct', 'marketing', 'vendedor_yarda')) return;
      const [rows] = await pool.query<RowDataPacket[]>(
        "SELECT id, name, email, phone, COALESCE(NULLIF(TRIM(pbx_extensions), ''), pbx_extension) AS pbx_extension, avatar_url, role, permissions, theme, active, created_at, updated_at, weekly_salary, (pin_hash IS NOT NULL) AS has_pin FROM users WHERE deleted_at IS NULL ORDER BY name"
      );
      const isAdmin = roleIs(authenticatedClaims, 'admin') || hasPermission(authenticatedClaims, 'users:manage');
      return sendJson(
        response,
        200,
        rows.map(({ has_pin, ...row }) => {
          const resolvedExts = resolveUserPbxExtensions(row.name, row.pbx_extension);
          const displayExt = resolvedExts.length ? resolvedExts.join(', ') : (row.pbx_extension || '');
          return isAdmin
            ? {
                ...row,
                phone: row.phone || '',
                pbx_extension: displayExt,
                avatar_url: row.avatar_url || '',
                permissions: parsePermissions(row.permissions),
                hasPin: Boolean(has_pin),
                weekly_salary: row.weekly_salary === null ? null : Number(row.weekly_salary),
              }
            : {
                id: row.id,
                name: row.name,
                email: row.email,
                pbx_extension: displayExt,
                avatar_url: row.avatar_url || '',
                role: row.role,
                theme: row.theme,
                active: row.active,
                created_at: row.created_at,
                updated_at: row.updated_at,
              };
        })
      );
    }

    if (request.method === 'POST' && pathname === '/api/users') {
      if (!requireRoleOrPermission(response, authenticatedClaims, ['admin'], 'users:manage')) return;
      const userData = userCreateSchema.parse(await readBody(request));
      const passwordHash = await bcrypt.hash(userData.password, 12);
      let pinHash: string | null = null;
      if (userData.pin) {
        if (await isPinInUse(userData.pin)) {
          return sendJson(response, 409, { message: 'Ese PIN ya está en uso por otro usuario' });
        }
        pinHash = await bcrypt.hash(userData.pin, 12);
      }
      const parsedCreateExts = parsePbxExtensions(userData.pbx_extension);
      const createPbxPrimary = parsedCreateExts.length ? parsedCreateExts[0] : (userData.pbx_extension ? userData.pbx_extension.trim().slice(0, 16) : null);
      const createPbxFull = parsedCreateExts.length ? parsedCreateExts.join(', ') : (userData.pbx_extension ? userData.pbx_extension.trim().slice(0, 120) : null);
      try {
        const [result] = await pool.execute<ResultSetHeader>(
          `INSERT INTO users (name, email, phone, pbx_extension, pbx_extensions, avatar_url, password, pin_hash, role, permissions, active, weekly_salary)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            userData.name,
            userData.email.toLowerCase(),
            userData.phone ? userData.phone.trim() : null,
            createPbxPrimary,
            createPbxFull,
            userData.avatar_url ? userData.avatar_url.trim() : null,
            passwordHash,
            pinHash,
            userData.role,
            JSON.stringify(userData.permissions),
            userData.active ? 1 : 0,
            userData.weekly_salary !== undefined ? userData.weekly_salary : null,
          ]
        );
        const [rows] = await pool.query<RowDataPacket[]>(
          "SELECT id, name, email, phone, COALESCE(NULLIF(TRIM(pbx_extensions), ''), pbx_extension) AS pbx_extension, avatar_url, role, permissions, theme, active, created_at, updated_at, weekly_salary, (pin_hash IS NOT NULL) AS has_pin FROM users WHERE id = ? LIMIT 1",
          [result.insertId]
        );
        void recordAuditLog(pool, {
          userId: Number(authenticatedClaims.sub),
          username: authenticatedClaims.email,
          action: 'USER_CREATED',
          resourceType: 'user',
          resourceId: result.insertId,
          details: { name: userData.name, email: userData.email, role: userData.role, hasPin: Boolean(pinHash) },
          ipAddress: request.socket.remoteAddress || 'unknown',
          userAgent: request.headers['user-agent'] || null,
        });
        return sendJson(response, 201, {
          ...rows[0],
          phone: rows[0].phone || '',
          avatar_url: rows[0].avatar_url || '',
          permissions: parsePermissions(rows[0].permissions),
          hasPin: Boolean(rows[0].has_pin),
          has_pin: undefined,
        });
      } catch (error) {
        if (typeof error === 'object' && error && 'code' in error && error.code === 'ER_DUP_ENTRY') {
          return sendJson(response, 409, { message: 'El correo electrónico ya está registrado' });
        }
        throw error;
      }
    }

    const userId = pathname.match(/^\/api\/users\/(\d+)$/)?.[1];
    if (request.method === 'PUT' && userId) {
      if (!requireRoleOrPermission(response, authenticatedClaims, ['admin'], 'users:manage')) return;
      const user = userUpdateSchema.parse(await readBody(request));
      const currentUserId = String(authenticatedClaims?.sub || '');
      if (currentUserId === userId && (!['admin', 'marketing'].includes(user.role.toLowerCase()) || !user.active)) {
        return sendJson(response, 400, { message: 'No puedes degradar o desactivar tu propia cuenta' });
      }

      try {
        let passwordUpdateClause = '';
        let pinUpdateClause = '';
        let salaryUpdateClause = '';
        const parsedUpdateExts = parsePbxExtensions(user.pbx_extension);
        const updatePbxPrimary = parsedUpdateExts.length ? parsedUpdateExts[0] : (user.pbx_extension ? user.pbx_extension.trim().slice(0, 16) : null);
        const updatePbxFull = parsedUpdateExts.length ? parsedUpdateExts.join(', ') : (user.pbx_extension ? user.pbx_extension.trim().slice(0, 120) : null);
        const params: (string | number | null)[] = [
          user.name,
          user.email.toLowerCase(),
          user.phone ? user.phone.trim() : null,
          updatePbxPrimary,
          updatePbxFull,
          user.avatar_url ? user.avatar_url.trim() : null,
          user.role,
          JSON.stringify(user.permissions),
          user.active ? 1 : 0,
        ];
        if (user.weekly_salary !== undefined) {
          salaryUpdateClause = ', weekly_salary = ?';
          params.push(user.weekly_salary);
        }
        if (user.password && user.password.trim()) {
          const hash = await bcrypt.hash(user.password, 12);
          passwordUpdateClause = ', password = ?, password_changed_at = CURRENT_TIMESTAMP';
          params.push(hash);
        }
        if (user.pin === null) {
          pinUpdateClause = ', pin_hash = NULL';
        } else if (user.pin) {
          if (await isPinInUse(user.pin, Number(userId))) {
            return sendJson(response, 409, { message: 'Ese PIN ya está en uso por otro usuario' });
          }
          pinUpdateClause = ', pin_hash = ?';
          params.push(await bcrypt.hash(user.pin, 12));
        }
        params.push(userId);

        await pool.execute(
          `UPDATE users SET name = ?, email = ?, phone = ?, pbx_extension = ?, pbx_extensions = ?, avatar_url = ?, role = ?, permissions = ?, active = ? ${salaryUpdateClause}${passwordUpdateClause}${pinUpdateClause}, session_version=session_version+1, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND deleted_at IS NULL`,
          params
        );
      } catch (error) {
        if (typeof error === 'object' && error && 'code' in error && error.code === 'ER_DUP_ENTRY') {
          return sendJson(response, 409, { message: 'El correo ya está asociado a otro usuario' });
        }
        throw error;
      }
      revokeFinanceVaults(userId);
      if (activeFinancial2FA?.requestedByUserId === Number(userId)) activeFinancial2FA = null;
      if (String(authenticatedClaims.sub) === userId) {
        lockFinanceVault(request, response);
        const token = jwt.sign({ sub: userId, role: user.role, email: user.email.toLowerCase(),
          sessionVersion: Number(authenticatedClaims.sessionVersion) + 1 }, jwtSecret, { expiresIn: '8h' });
        setSessionCookie(response, token);
      }

      const [rows] = await pool.query<RowDataPacket[]>(
        "SELECT id, name, email, phone, COALESCE(NULLIF(TRIM(pbx_extensions), ''), pbx_extension) AS pbx_extension, avatar_url, role, permissions, theme, active, created_at, updated_at, weekly_salary, (pin_hash IS NOT NULL) AS has_pin FROM users WHERE id = ? AND deleted_at IS NULL LIMIT 1",
        [userId]
      );
      if (!rows[0]) return sendJson(response, 404, { message: 'Usuario no encontrado' });
      void recordAuditLog(pool, {
        userId: Number(authenticatedClaims.sub),
        username: authenticatedClaims.email,
        action: 'USER_UPDATED',
        resourceType: 'user',
        resourceId: userId,
        details: { name: user.name, email: user.email, role: user.role, active: user.active, hasPin: Boolean(rows[0].has_pin) },
        ipAddress: request.socket.remoteAddress || 'unknown',
        userAgent: request.headers['user-agent'] || null,
      });
      return sendJson(response, 200, {
        ...rows[0],
        phone: rows[0].phone || '',
        avatar_url: rows[0].avatar_url || '',
        permissions: parsePermissions(rows[0].permissions),
        weekly_salary: rows[0].weekly_salary === null ? null : Number(rows[0].weekly_salary),
        hasPin: Boolean(rows[0].has_pin),
        has_pin: undefined,
      });
    }

    if (request.method === 'DELETE' && userId) {
      if (!requireRoleOrPermission(response, authenticatedClaims, ['admin'], 'users:manage')) return;
      const currentUserId = String(authenticatedClaims?.sub || '');
      if (currentUserId === userId) {
        return sendJson(response, 400, { message: 'No puedes eliminar tu propio usuario' });
      }

      const [result] = await pool.execute<ResultSetHeader>(
        'UPDATE users SET deleted_at = CURRENT_TIMESTAMP, active = 0, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND deleted_at IS NULL',
        [userId]
      );
      if (result.affectedRows === 0) return sendJson(response, 404, { message: 'Usuario no encontrado' });
      revokeFinanceVaults(userId);
      if (activeFinancial2FA?.requestedByUserId === Number(userId)) activeFinancial2FA = null;
      void recordAuditLog(pool, {
        userId: Number(authenticatedClaims.sub),
        username: authenticatedClaims.email,
        action: 'USER_DELETED',
        resourceType: 'user',
        resourceId: userId,
        ipAddress: request.socket.remoteAddress || 'unknown',
        userAgent: request.headers['user-agent'] || null,
      });
      return sendJson(response, 200, { ok: true, id: Number(userId) });
    }

    if (request.method === 'GET' && pathname === '/api/notifications/payroll') {
      if (!authenticatedClaims?.sub) return sendJson(response, 401, { message: 'Sesión no válida' });
      const userId = Number(authenticatedClaims.sub);
      await syncPenaltiesThrottled(pool);
      const [penaltyRows] = await pool.query<RowDataPacket[]>(
        `SELECT p.id, p.source, p.units, p.amount, p.period_end, p.created_at, p.cutoff_at,
                o.order_code,
                pa.id AS appeal_id, pa.status AS appeal_status, pa.resolution_note,
                pa.resolution_action, pa.credit_adjustment_id,
                pa.created_at AS appeal_created_at, pa.reviewed_at AS appeal_resolved_at,
                pa.deadline_at AS appeal_deadline_at
           FROM order_penalties p
           LEFT JOIN penalty_appeals pa ON pa.penalty_id = p.id
           LEFT JOIN orders o ON o.id = p.order_id
          WHERE p.user_id = ?
            AND (
              p.status IN ('pending', 'liquidated')
              OR pa.status = 'pending'
              OR pa.reviewed_at >= DATE_SUB(UTC_TIMESTAMP(), INTERVAL 7 DAY)
            )
          ORDER BY p.created_at DESC
          LIMIT 80`,
        [userId],
      );
      const [faultRows] = await pool.query<RowDataPacket[]>(
        `SELECT f.id, f.fault_type, f.points, f.amount, f.status, f.created_at, f.effective_at,
                DATE_FORMAT(f.fault_date, '%Y-%m-%d') AS fault_date,
                a.id AS appeal_id, a.status AS appeal_status, a.resolution_note,
                a.resolution_action, a.created_at AS appeal_created_at,
                a.resolved_at AS appeal_resolved_at, a.deadline_at AS appeal_deadline_at
           FROM employee_faults f
           LEFT JOIN fault_appeals a ON a.fault_id = f.id
          WHERE f.user_id = ?
            AND (
              f.status = 'activa'
              OR a.id IS NOT NULL
            )
          ORDER BY f.created_at DESC
          LIMIT 80`,
        [userId],
      );

      const toIso = (value: unknown): string | null => {
        if (!value) return null;
        const parsed = value instanceof Date ? value : new Date(String(value));
        return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
      };
      const plusFiveDays = (value: string | null): string | null => {
        if (!value) return null;
        const parsed = new Date(value);
        if (Number.isNaN(parsed.getTime())) return null;
        return new Date(parsed.getTime() + 5 * 86_400_000).toISOString();
      };
      const nowMs = Date.now();
      const recentCutoffMs = nowMs - 7 * 86_400_000;
      const items: Array<Record<string, unknown>> = [];

      for (const row of penaltyRows) {
        const createdAt = toIso(row.created_at);
        const baseDate = createdAt || toIso(row.cutoff_at) || toIso(row.period_end);
        const deadlineAt = toIso(row.appeal_deadline_at) || plusFiveDays(baseDate);
        const appeal = row.appeal_id ? {
          id: Number(row.appeal_id),
          status: String(row.appeal_status || 'pending'),
          resolutionNote: row.resolution_note ? String(row.resolution_note) : null,
          resolutionAction: row.resolution_action ? String(row.resolution_action) : null,
          creditAdjustmentId: row.credit_adjustment_id ? Number(row.credit_adjustment_id) : null,
          deadlineAt,
          createdAt: toIso(row.appeal_created_at),
          resolvedAt: toIso(row.appeal_resolved_at),
        } : null;
        let stage: 'open' | 'appeal_pending' | 'appeal_resolved' | null = null;
        if (!appeal) {
          if (deadlineAt && Date.parse(deadlineAt) > nowMs) stage = 'open';
        } else if (appeal.status === 'pending') {
          stage = 'appeal_pending';
        } else if (appeal.resolvedAt && Date.parse(appeal.resolvedAt) >= recentCutoffMs) {
          stage = 'appeal_resolved';
        }
        if (!stage) continue;
        items.push({
          kind: 'penalty',
          id: Number(row.id),
          stage,
          amount: Number(row.amount || 0),
          units: Number(row.units || 0),
          source: String(row.source || ''),
          orderCode: row.order_code ? String(row.order_code) : null,
          periodEnd: toIso(row.period_end),
          deadlineAt,
          createdAt,
          appeal,
        });
      }

      for (const row of faultRows) {
        const createdAt = toIso(row.created_at);
        const baseDate = toIso(row.effective_at) || createdAt
          || (row.fault_date ? toIso(`${String(row.fault_date)}T12:00:00-06:00`) : null);
        const deadlineAt = toIso(row.appeal_deadline_at) || plusFiveDays(baseDate);
        const appeal = row.appeal_id ? {
          id: Number(row.appeal_id),
          status: String(row.appeal_status || 'pendiente'),
          resolutionNote: row.resolution_note ? String(row.resolution_note) : null,
          resolutionAction: row.resolution_action ? String(row.resolution_action) : null,
          creditAdjustmentId: null,
          deadlineAt,
          createdAt: toIso(row.appeal_created_at),
          resolvedAt: toIso(row.appeal_resolved_at),
        } : null;
        let stage: 'open' | 'appeal_pending' | 'appeal_resolved' | null = null;
        if (!appeal) {
          if (String(row.status || '') === 'activa' && deadlineAt && Date.parse(deadlineAt) > nowMs) stage = 'open';
        } else if (appeal.status === 'pendiente') {
          stage = 'appeal_pending';
        } else if (appeal.resolvedAt && Date.parse(appeal.resolvedAt) >= recentCutoffMs) {
          stage = 'appeal_resolved';
        }
        if (!stage) continue;
        items.push({
          kind: 'fault',
          id: Number(row.id),
          stage,
          amount: Number(row.amount || 0),
          points: Number(row.points || 0),
          faultType: String(row.fault_type || 'Falta manual'),
          deadlineAt,
          createdAt,
          appeal,
        });
      }

      items.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
      return sendJson(response, 200, { items: items.slice(0, 30) });
    }

    // ==========================================
    // EMPLOYEE PROFILES, FAULTS & WEEKLY PAYROLL
    // ==========================================
    const vaultBlocked = (message: string) => {
      if (financeVaultExpiry(request, authenticatedClaims)) return false;
      void sendJson(response, 403, { code: 'FINANCE_LOCKED', message });
      return true;
    };

    const profileMatch = pathname.match(/^\/api\/users\/(\d+)\/profile$/);
    if (request.method === 'GET' && profileMatch) {
      const targetId = Number(profileMatch[1]);
      const isAdmin = roleIs(authenticatedClaims, 'admin');
      if (!isAdmin && Number(authenticatedClaims?.sub) !== targetId) {
        return sendJson(response, 403, { message: 'Solo puedes ver tu propio perfil' });
      }
      const [rows] = await pool.query<RowDataPacket[]>(
        `SELECT id, name, email, phone, pbx_extension, avatar_url, role, active, created_at,
                DATE_FORMAT(hired_on, '%Y-%m-%d') AS hired_on,
                address, emergency_contact_name, emergency_contact_phone, weekly_salary,
                (pin_hash IS NOT NULL) AS has_pin
           FROM users WHERE id = ? AND deleted_at IS NULL LIMIT 1`,
        [targetId]
      );
      if (!rows[0]) return sendJson(response, 404, { message: 'Usuario no encontrado' });
      const [faultRows] = await pool.query<RowDataPacket[]>(
        `SELECT f.id, f.fault_type, f.points, f.amount,
                DATE_FORMAT(f.fault_date, '%Y-%m-%d') AS fault_date,
                f.notes, f.status, f.created_at, f.annulled_at, f.effective_at,
                f.settlement_id, f.payroll_period_end,
                creator.name AS created_by_name,
                a.id AS appeal_id, a.message AS appeal_message, a.status AS appeal_status,
                a.resolution_note AS appeal_resolution_note, a.created_at AS appeal_created_at,
                a.resolved_at AS appeal_resolved_at, a.deadline_at AS appeal_deadline_at,
                a.evidence_urls AS appeal_evidence_urls, a.category AS appeal_category,
                a.paused_at AS appeal_paused_at, a.resumed_at AS appeal_resumed_at,
                a.resolution_action AS appeal_resolution_action
           FROM employee_faults f
           LEFT JOIN users creator ON creator.id = f.created_by
           LEFT JOIN fault_appeals a ON a.fault_id = f.id
          WHERE f.user_id = ?
          ORDER BY f.fault_date DESC, f.id DESC
          LIMIT 200`,
        [targetId]
      );
      const parseFaultEvidence = (value: unknown): string[] => {
        try {
          const parsed = typeof value === 'string' ? JSON.parse(value) : value;
          return Array.isArray(parsed) ? parsed.map(String).filter(Boolean) : [];
        } catch {
          return [];
        }
      };
      const faults = faultRows.map((row) => {
        const baseDate = row.effective_at
          ? new Date(row.effective_at)
          : row.created_at
            ? new Date(row.created_at)
            : row.fault_date
              ? new Date(`${row.fault_date}T12:00:00-06:00`)
              : null;
        const computedDeadline = row.appeal_deadline_at
          ? new Date(row.appeal_deadline_at)
          : baseDate && !Number.isNaN(baseDate.getTime())
            ? new Date(baseDate.getTime() + 5 * 86_400_000)
            : null;
        return {
        id: Number(row.id),
        faultType: String(row.fault_type),
        points: Number(row.points),
        amount: Number(row.amount),
        faultDate: String(row.fault_date),
        notes: row.notes || '',
        status: String(row.status),
        createdAt: row.created_at,
        effectiveAt: row.effective_at || null,
        annulledAt: row.annulled_at,
        settlementId: row.settlement_id ? Number(row.settlement_id) : null,
        payrollPeriodEnd: row.payroll_period_end || null,
        appealDeadlineAt: computedDeadline && !Number.isNaN(computedDeadline.getTime()) ? computedDeadline.toISOString() : null,
        createdByName: row.created_by_name || '',
        appeal: row.appeal_id ? {
          id: Number(row.appeal_id),
          message: String(row.appeal_message || ''),
          status: String(row.appeal_status),
          resolutionNote: row.appeal_resolution_note || '',
          createdAt: row.appeal_created_at,
          resolvedAt: row.appeal_resolved_at,
          deadlineAt: row.appeal_deadline_at || null,
          evidenceUrls: parseFaultEvidence(row.appeal_evidence_urls),
          category: row.appeal_category || null,
          pausedAt: row.appeal_paused_at || null,
          resumedAt: row.appeal_resumed_at || null,
          resolutionAction: row.appeal_resolution_action || null,
        } : null,
      };
      });
      const salary = rows[0].weekly_salary === null ? null : Number(rows[0].weekly_salary);
      const activeFaults = faults
        .filter((fault) => fault.status === 'activa')
        .map((fault) => ({ faultDate: fault.faultDate, amount: fault.amount, points: fault.points }));
      const weeks = recentWeeks(8);
      await syncPenaltiesThrottled(pool);
      const penalties = await getUserPenaltySnapshot(pool, targetId);
      return sendJson(response, 200, {
        profile: {
          id: Number(rows[0].id),
          name: rows[0].name,
          email: rows[0].email,
          phone: rows[0].phone || '',
          pbxExtension: rows[0].pbx_extension || '',
          avatarUrl: rows[0].avatar_url || '',
          role: rows[0].role,
          active: Boolean(rows[0].active),
          createdAt: rows[0].created_at,
          hiredOn: rows[0].hired_on || null,
          address: rows[0].address || '',
          emergencyContactName: rows[0].emergency_contact_name || '',
          emergencyContactPhone: rows[0].emergency_contact_phone || '',
          weeklySalary: salary,
          hasPin: Boolean(rows[0].has_pin),
        },
        payroll: {
          timeZone: PAYROLL_TIME_ZONE,
          currentWeek: summarizeWeek(salary, activeFaults, weeks[0]),
          history: weeks.map((week) => summarizeWeek(salary, activeFaults, week)),
        },
        penalties,
        faults,
        canManage: isAdmin,
      });
    }

    if (request.method === 'PUT' && profileMatch) {
      const targetId = Number(profileMatch[1]);
      const isAdmin = roleIs(authenticatedClaims, 'admin');
      if (!isAdmin && Number(authenticatedClaims?.sub) !== targetId) {
        return sendJson(response, 403, { message: 'Solo puedes editar tu propio perfil' });
      }
      const payload = userProfileDetailsSchema.parse(await readBody(request));
      const compensationTouched = payload.weekly_salary !== undefined || payload.hired_on !== undefined;
      if (!isAdmin && compensationTouched) {
        return sendJson(response, 403, { message: 'Solo la administración puede cambiar salario y fecha de ingreso' });
      }
      if (isAdmin && compensationTouched && vaultBlocked('Desbloquea la boveda antes de cambiar salario o fecha de ingreso')) return;
      const [currentRows] = await pool.query<RowDataPacket[]>(
        `SELECT address, emergency_contact_name, emergency_contact_phone,
                DATE_FORMAT(hired_on, '%Y-%m-%d') AS hired_on, weekly_salary
           FROM users WHERE id = ? AND deleted_at IS NULL LIMIT 1`,
        [targetId]
      );
      const current = currentRows[0];
      if (!current) return sendJson(response, 404, { message: 'Usuario no encontrado' });
      const pick = (value: string | null | undefined, fallback: string | null) =>
        value === undefined ? fallback : (value?.trim() || null);
      const params: (string | number | null)[] = [
        pick(payload.address, current.address),
        pick(payload.emergency_contact_name, current.emergency_contact_name),
        pick(payload.emergency_contact_phone, current.emergency_contact_phone),
      ];
      let compensationClause = '';
      if (isAdmin) {
        const nextSalary = payload.weekly_salary === undefined
          ? (current.weekly_salary === null ? null : Number(current.weekly_salary))
          : (payload.weekly_salary === null ? null : roundMoney(payload.weekly_salary));
        const nextHiredOn = payload.hired_on === undefined ? current.hired_on : payload.hired_on;
        compensationClause = ', weekly_salary = ?, hired_on = ?';
        params.push(nextSalary, nextHiredOn);
      }
      params.push(targetId);
      await pool.execute(
        `UPDATE users SET address = ?, emergency_contact_name = ?, emergency_contact_phone = ?${compensationClause}, updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
        params
      );
      void recordAuditLog(pool, {
        userId: Number(authenticatedClaims.sub),
        username: authenticatedClaims.email,
        action: 'USER_PROFILE_UPDATED',
        resourceType: 'profile',
        resourceId: targetId,
        details: { self: !isAdmin, salaryChanged: isAdmin && payload.weekly_salary !== undefined },
        ipAddress: request.socket.remoteAddress || 'unknown',
        userAgent: request.headers['user-agent'] || null,
      });
      return sendJson(response, 200, { ok: true });
    }

    if (request.method === 'GET' && pathname === '/api/settings') {
      const settings = await readPenaltySettings(pool);
      return sendJson(response, 200, {
        penaltiesEnabled: settings.enabled,
        penaltiesEnabledSince: settings.enabledSince,
        updatedAt: settings.updatedAt,
      });
    }

    if (request.method === 'GET' && pathname === '/api/settings/cancellation-rule') {
      if (!requireRoleOrPermission(response, authenticatedClaims, ['admin'], 'settings:manage')) return;
      const rule = await readCancellationRule(pool);
      return sendJson(response, 200, { rule });
    }

    if (request.method === 'PUT' && pathname === '/api/settings/cancellation-rule') {
      if (!requireRoleOrPermission(response, authenticatedClaims, ['admin'], 'settings:manage')) return;
      const payload = cancellationRuleUpdateSchema.parse(await readBody(request));
      if (payload.effectiveFrom) {
        const parsed = new Date(payload.effectiveFrom);
        if (Number.isNaN(parsed.getTime())) {
          return sendJson(response, 400, { message: 'La fecha de vigencia no es válida' });
        }
        payload.effectiveFrom = parsed.toISOString();
      }
      const before = await readCancellationRule(pool);
      const patch = { ...payload } as Partial<typeof before>;
      if (patch.effectiveFrom === null) patch.effectiveFrom = null;
      await saveCancellationRule(pool, patch, Number(authenticatedClaims?.sub));
      const rule = await readCancellationRule(pool);
      await recordAuditLog(pool, {
        userId: Number(authenticatedClaims?.sub),
        username: authenticatedClaims?.email,
        action: 'CANCELLATION_RULE_UPDATED',
        resourceType: 'settings',
        resourceId: 'cancellation_discount',
        details: { before, after: rule, changes: payload },
        ipAddress: request.socket.remoteAddress || 'unknown',
        userAgent: request.headers['user-agent'] || null,
      });
      return sendJson(response, 200, { ok: true, rule });
    }

    if (request.method === 'PUT' && pathname === '/api/settings/penalties') {
      if (!requireRoleOrPermission(response, authenticatedClaims, ['admin'], 'settings:manage')) return;
      const payload = penaltySettingsSchema.parse(await readBody(request));
      const before = await readPenaltySettings(pool);
      const settings = await writePenaltySettings(pool, payload.enabled, Number(authenticatedClaims?.sub));
      void recordAuditLog(pool, {
        userId: Number(authenticatedClaims?.sub),
        username: authenticatedClaims?.email,
        action: 'PENALTIES_TOGGLED',
        resourceType: 'settings',
        resourceId: 'penalties.enabled',
        details: { previous: before.enabled, next: settings.enabled },
        ipAddress: request.socket.remoteAddress || 'unknown',
        userAgent: request.headers['user-agent'] || null,
      });
      return sendJson(response, 200, {
        ok: true,
        penaltiesEnabled: settings.enabled,
        penaltiesEnabledSince: settings.enabledSince,
      });
    }

    if (request.method === 'GET' && pathname === '/api/performance/weekly') {
      const url = new URL(request.url || '/', 'http://localhost');
      const isAdmin = roleIs(authenticatedClaims, 'admin') || hasPermission(authenticatedClaims, 'users:manage');
      const requestedId = Number(url.searchParams.get('userId') || authenticatedClaims?.sub || 0);
      if (!requestedId) return sendJson(response, 400, { message: 'Usuario invalido' });
      if (!isAdmin && requestedId !== Number(authenticatedClaims?.sub)) {
        return sendJson(response, 403, { message: 'Solo puedes ver tu propio rendimiento' });
      }
      const weekParam = url.searchParams.get('week');
      const anchor = weekParam && Number.isFinite(Date.parse(weekParam)) ? new Date(weekParam) : new Date();
      const performance = await getWeeklyPerformance(pool, requestedId, anchor);
      return sendJson(response, 200, performance);
    }

    // Bandeja de solicitudes recibidas desde el sitio público.
    const canManageWebRequests = Boolean(authenticatedClaims &&
      roleIs(authenticatedClaims, 'admin', 'operator', 'dispatcher', 'rct', 'marketing'));
    if (request.method === 'GET' && pathname === '/api/web-requests/summary') {
      if (!canManageWebRequests) return sendJson(response, 403, { message: 'No tienes permisos para ver solicitudes web.' });
      return sendJson(response, 200, { counts: await readWebRequestCounts(pool) });
    }
    if (request.method === 'GET' && pathname === '/api/web-requests') {
      if (!canManageWebRequests) return sendJson(response, 403, { message: 'No tienes permisos para ver solicitudes web.' });
      const url = new URL(request.url || '/', 'http://localhost');
      const status = url.searchParams.get('status') || 'all';
      if (status !== 'all' && !['nueva', 'contactada', 'cotizada', 'convertida', 'cerrada'].includes(status)) {
        return sendJson(response, 400, { message: 'Estatus inválido.' });
      }
      const limit = Number(url.searchParams.get('limit') || 50);
      const offset = Number(url.searchParams.get('offset') || 0);
      return sendJson(response, 200, await listWebRequests(pool, {
        status: status as 'nueva' | 'contactada' | 'cotizada' | 'convertida' | 'cerrada' | 'all',
        query: url.searchParams.get('q') || '',
        limit: Number.isFinite(limit) ? limit : 50,
        offset: Number.isFinite(offset) ? offset : 0,
      }));
    }
    const webRequestIdMatch = pathname.match(/^\/api\/web-requests\/(\d+)$/);
    if (webRequestIdMatch) {
      if (!canManageWebRequests) return sendJson(response, 403, { message: 'No tienes permisos para gestionar solicitudes web.' });
      const requestId = Number(webRequestIdMatch[1]);
      if (request.method === 'GET') {
        const record = await getWebRequest(pool, requestId);
        if (!record) return sendJson(response, 404, { message: 'Solicitud no encontrada.' });
        return sendJson(response, 200, record);
      }
      if (request.method === 'PATCH') {
        const result = await updateWebRequest(pool, requestId, await readBody(request));
        if ('message' in result) {
          return sendJson(response, 'status' in result && result.status ? result.status : 400, { message: result.message });
        }
        if (result.request.updatedAt !== result.previous.updatedAt) {
          await recordAuditLog(pool, {
            action: 'WEB_REQUEST_UPDATED',
            resourceType: 'web_request',
            resourceId: result.request.code,
            details: {
              status: { previous: result.previous.status, next: result.request.status },
              convertedTo: result.request.orderId,
              notesChanged: result.request.adminNotes !== result.previous.adminNotes,
            },
            userId: Number(authenticatedClaims?.sub || 0) || null,
            ipAddress: clientAddress(request),
          });
          broadcastRealtimeEvent('web-request:updated', { code: result.request.code, status: result.request.status });
        }
        return sendJson(response, 200, result.request);
      }
    }

    if (request.method === 'GET' && pathname === '/api/settings/landing') {
      if (!requireRoleOrPermission(response, authenticatedClaims, ['admin', 'marketing'], 'settings:manage')) return;
      return sendJson(response, 200, await readLandingContent(pool));
    }    if (request.method === 'PUT' && pathname === '/api/settings/landing') {
      if (!requireRoleOrPermission(response, authenticatedClaims, ['admin', 'marketing'], 'settings:manage')) return;
      const result = validateLandingContentPayload(await readBody(request));
      if ('error' in result) {
        return sendJson(response, 400, { message: result.error.message });
      }
      const before = await readLandingContent(pool);
      const settings = await writeLandingContent(pool, result.settings, Number(authenticatedClaims?.sub || 0) || null);
      await recordAuditLog(pool, {
        action: 'LANDING_CONTENT_UPDATED',
        resourceType: 'settings',
        resourceId: 'landing.content.v1',
        details: {
          defaultLanguage: { previous: before.defaultLanguage, next: settings.defaultLanguage },
          customizedFields: { en: Object.keys(settings.copy.en).length, es: Object.keys(settings.copy.es).length },
        },
        userId: Number(authenticatedClaims?.sub || 0) || null,
        ipAddress: clientAddress(request),
      });
      return sendJson(response, 200, settings);
    }

    if (request.method === 'GET' && pathname === '/api/settings/pbx') {
      if (!requireRoleOrPermission(response, authenticatedClaims, ['admin'], 'settings:manage')) return;
      const snapshot = await readPbxSettings(pool);
      return sendJson(response, 200, sanitizePbxSettingsForClient(snapshot));
    }

    if (request.method === 'POST' && pathname === '/api/settings/pbx/reconnect') {
      if (!requireRoleOrPermission(response, authenticatedClaims, ['admin'], 'settings:manage')) return;
      await pbxAmiManager.refresh(true);
      await new Promise((resolve) => setTimeout(resolve, 1500));
      const snapshot = await readPbxSettings(pool);
      return sendJson(response, 200, sanitizePbxSettingsForClient(snapshot));
    }

    if (request.method === 'PUT' && pathname === '/api/settings/pbx') {
      if (!requireRoleOrPermission(response, authenticatedClaims, ['admin'], 'settings:manage')) return;
      const payload = z.object({
        enabled: z.boolean().optional(),
        liveAlertsEnabled: z.boolean().optional(),
        amiHost: z.string().trim().min(1).max(120).optional(),
        amiPort: z.coerce.number().int().min(1).max(65535).optional(),
        amiUser: z.string().trim().min(1).max(64).optional(),
        amiSecret: z.string().trim().max(200).optional(),
        webhookSecret: z.string().trim().max(200).optional(),
        geminiApiKey: z.string().trim().max(255).optional(),
        ringTimeoutSeconds: z.coerce.number().int().min(15).max(300).optional(),
      }).parse(await readBody(request));
      const before = await readPbxSettings(pool);
      const snapshot = await writePbxSettings(pool, payload, Number(authenticatedClaims?.sub));
      if (!snapshot.enabled || !snapshot.liveAlertsEnabled) {
        broadcastPbxActive([], snapshot.enabled);
      } else if (before.enabled !== snapshot.enabled) {
        broadcastPbxActive(await listActiveIncomingCalls(pool), true);
      }
      void pbxAmiManager.refresh();
      void recordAuditLog(pool, {
        userId: Number(authenticatedClaims?.sub),
        username: authenticatedClaims?.email,
        action: 'PBX_SETTINGS_UPDATED',
        resourceType: 'settings',
        resourceId: 'pbx',
        details: {
          previousEnabled: before.enabled,
          nextEnabled: snapshot.enabled,
          liveAlertsEnabled: snapshot.liveAlertsEnabled,
          amiHost: snapshot.amiHost,
          amiPort: snapshot.amiPort,
          amiSecretUpdated: Boolean(payload.amiSecret?.trim()),
          secretRotated: Boolean(payload.webhookSecret?.trim()),
        },
        ipAddress: request.socket.remoteAddress || 'unknown',
        userAgent: request.headers['user-agent'] || null,
      });
      return sendJson(response, 200, sanitizePbxSettingsForClient(snapshot));
    }

    if (request.method === 'GET' && pathname === '/api/settings/pbx/monitor-code') {
      if (!requireRoleOrPermission(response, authenticatedClaims, ['admin'], 'settings:manage')) return;
      const [rows] = await pool.query<RowDataPacket[]>(
        "SELECT setting_value FROM app_settings WHERE setting_key='pbx.monitor_code_hash' LIMIT 1",
      );
      return sendJson(response, 200, { hasMonitorCode: Boolean(rows[0]?.setting_value) });
    }

    if (request.method === 'PUT' && pathname === '/api/settings/pbx/monitor-code') {
      if (!requireRoleOrPermission(response, authenticatedClaims, ['admin'], 'settings:manage')) return;
      const body = z.object({ code: z.string().trim().max(64) }).parse(await readBody(request));
      if (!body.code) {
        await pool.execute("DELETE FROM app_settings WHERE setting_key='pbx.monitor_code_hash'");
        return sendJson(response, 200, { ok: true, hasMonitorCode: false });
      }
      if (body.code.length < 4) {
        return sendJson(response, 400, { message: 'El código debe tener al menos 4 caracteres.' });
      }
      const hash = await bcrypt.hash(body.code, 12);
      await pool.execute(
        `INSERT INTO app_settings (setting_key, setting_value, updated_by)
         VALUES ('pbx.monitor_code_hash', ?, ?)
         ON DUPLICATE KEY UPDATE setting_value=VALUES(setting_value), updated_by=VALUES(updated_by)`,
        [hash, Number(authenticatedClaims?.sub || 0) || null],
      );
      return sendJson(response, 200, { ok: true, hasMonitorCode: true });
    }

    if (request.method === 'GET' && pathname === '/api/settings/yard/access-code') {
      if (!requireRoleOrPermission(response, authenticatedClaims, ['admin'], 'settings:manage')) return;
      const [rows] = await pool.query<RowDataPacket[]>(
        "SELECT setting_value FROM app_settings WHERE setting_key='yard.global_access_code_hash' LIMIT 1",
      );
      return sendJson(response, 200, { hasGlobalCode: Boolean(rows[0]?.setting_value) });
    }

    if (request.method === 'PUT' && pathname === '/api/settings/yard/access-code') {
      if (!requireRoleOrPermission(response, authenticatedClaims, ['admin'], 'settings:manage')) return;
      const body = z.object({ code: z.string().trim().max(64) }).parse(await readBody(request));
      const updatedBy = Number(authenticatedClaims?.sub || 0) || null;
      if (!body.code) {
        await pool.execute("DELETE FROM app_settings WHERE setting_key='yard.global_access_code_hash'");
        await pool.execute(
          `INSERT INTO app_settings (setting_key, setting_value, updated_by)
           VALUES ('yard.global_code_version', '2', ?)
           ON DUPLICATE KEY UPDATE setting_value=CAST(CAST(setting_value AS UNSIGNED)+1 AS CHAR), updated_by=VALUES(updated_by)`,
          [updatedBy],
        );
        return sendJson(response, 200, { ok: true, hasGlobalCode: false });
      }
      if (body.code.length < 4) {
        return sendJson(response, 400, { message: 'El código global de Yarda debe tener al menos 4 caracteres.' });
      }
      const hash = await bcrypt.hash(body.code, 12);
      await pool.execute(
        `INSERT INTO app_settings (setting_key, setting_value, updated_by)
         VALUES ('yard.global_access_code_hash', ?, ?)
         ON DUPLICATE KEY UPDATE setting_value=VALUES(setting_value), updated_by=VALUES(updated_by)`,
        [hash, updatedBy],
      );
      await pool.execute(
        `INSERT INTO app_settings (setting_key, setting_value, updated_by)
         VALUES ('yard.global_code_version', '2', ?)
         ON DUPLICATE KEY UPDATE setting_value=CAST(CAST(setting_value AS UNSIGNED)+1 AS CHAR), updated_by=VALUES(updated_by)`,
        [updatedBy],
      );
      return sendJson(response, 200, { ok: true, hasGlobalCode: true });
    }

    if (request.method === 'GET' && pathname === '/api/settings/inventory/access-code') {
      if (!requireRoleOrPermission(response, authenticatedClaims, ['admin'], 'settings:manage')) return;
      const [rows] = await pool.query<RowDataPacket[]>(
        "SELECT setting_value FROM app_settings WHERE setting_key='inventory.global_access_code_hash' LIMIT 1",
      );
      return sendJson(response, 200, { hasGlobalCode: Boolean(rows[0]?.setting_value) });
    }

    if (request.method === 'PUT' && pathname === '/api/settings/inventory/access-code') {
      if (!requireRoleOrPermission(response, authenticatedClaims, ['admin'], 'settings:manage')) return;
      const body = z.object({ code: z.string().trim().max(64) }).parse(await readBody(request));
      const updatedBy = Number(authenticatedClaims?.sub || 0) || null;
      if (!body.code) {
        await pool.execute("DELETE FROM app_settings WHERE setting_key='inventory.global_access_code_hash'");
        await pool.execute(
          `INSERT INTO app_settings (setting_key, setting_value, updated_by)
           VALUES ('inventory.global_code_version', '2', ?)
           ON DUPLICATE KEY UPDATE setting_value=CAST(CAST(setting_value AS UNSIGNED)+1 AS CHAR), updated_by=VALUES(updated_by)`,
          [updatedBy],
        );
        return sendJson(response, 200, { ok: true, hasGlobalCode: false });
      }
      if (body.code.length < 4) {
        return sendJson(response, 400, { message: 'El código global de Inventario debe tener al menos 4 caracteres.' });
      }
      const hash = await bcrypt.hash(body.code, 12);
      await pool.execute(
        `INSERT INTO app_settings (setting_key, setting_value, updated_by)
         VALUES ('inventory.global_access_code_hash', ?, ?)
         ON DUPLICATE KEY UPDATE setting_value=VALUES(setting_value), updated_by=VALUES(updated_by)`,
        [hash, updatedBy],
      );
      await pool.execute(
        `INSERT INTO app_settings (setting_key, setting_value, updated_by)
         VALUES ('inventory.global_code_version', '2', ?)
         ON DUPLICATE KEY UPDATE setting_value=CAST(CAST(setting_value AS UNSIGNED)+1 AS CHAR), updated_by=VALUES(updated_by)`,
        [updatedBy],
      );
      return sendJson(response, 200, { ok: true, hasGlobalCode: true });
    }

    if (request.method === 'GET' && pathname === '/api/settings/maintenance') {
      if (!requireRoleOrPermission(response, authenticatedClaims, ['admin'], 'settings:manage')) return;
      const [settings, storage, vps] = await Promise.all([
        readMaintenanceSettings(pool),
        getStorageStats(),
        getVpsStats(),
      ]);
      return sendJson(response, 200, { settings, storage, vps });
    }

    if (request.method === 'PUT' && pathname === '/api/settings/maintenance') {
      if (!requireRoleOrPermission(response, authenticatedClaims, ['admin'], 'settings:manage')) return;
      const payload = z.object({
        autoEnabled: z.boolean().optional(),
        deliveredGraceDays: z.coerce.number().int().min(0).max(365).optional(),
        refundedRetentionDays: z.coerce.number().int().min(1).max(3650).optional(),
        pbxAudioRetentionDays: z.coerce.number().int().min(1).max(3650).optional(),
        backupsRetentionDays: z.coerce.number().int().min(1).max(3650).optional(),
        alertsEnabled: z.boolean().optional(),
        ramAlertThresholdPct: z.coerce.number().int().min(50).max(99).optional(),
        diskAlertThresholdPct: z.coerce.number().int().min(50).max(99).optional(),
        cpuAlertThresholdPct: z.coerce.number().int().min(50).max(100).optional(),
        dockerPruneUrl: z.string().trim().max(300).optional(),
        dockerPruneSecret: z.string().trim().max(200).optional(),
      }).parse(await readBody(request));
      const settings = await writeMaintenanceSettings(pool, payload, Number(authenticatedClaims?.sub || 0));
      const [storage, vps] = await Promise.all([getStorageStats(), getVpsStats()]);
      return sendJson(response, 200, { settings, storage, vps });
    }

    if (request.method === 'POST' && pathname === '/api/settings/maintenance/preview') {
      if (!requireRoleOrPermission(response, authenticatedClaims, ['admin'], 'settings:manage')) return;
      const report = await runMaintenanceCleanup(pool, { dryRun: true });
      const [storage, vps] = await Promise.all([getStorageStats(), getVpsStats()]);
      return sendJson(response, 200, { report, storage, vps });
    }

    if (request.method === 'POST' && pathname === '/api/settings/maintenance/run') {
      if (!requireRoleOrPermission(response, authenticatedClaims, ['admin'], 'settings:manage')) return;
      const userId = Number(authenticatedClaims?.sub || 0);
      const report = await runMaintenanceCleanup(pool, {
        dryRun: false,
        triggeredByUserId: userId,
      });
      const [settings, storage, vps] = await Promise.all([
        readMaintenanceSettings(pool),
        getStorageStats(),
        getVpsStats(),
      ]);
      void recordAuditLog(pool, {
        userId,
        username: authenticatedClaims?.email,
        action: 'MAINTENANCE_CLEANUP_RUN',
        resourceType: 'system',
        details: { ...report },
        ipAddress: request.socket.remoteAddress || 'unknown',
        userAgent: request.headers['user-agent'] || null,
      });
      return sendJson(response, 200, { report, settings, storage, vps });
    }

    if (request.method === 'POST' && pathname === '/api/settings/maintenance/test-alert') {
      if (!requireRoleOrPermission(response, authenticatedClaims, ['admin'], 'settings:manage')) return;
      const result = await evaluateAndSendVpsAlerts(pool, wasender, { forceTest: true });
      return sendJson(response, 200, result);
    }

    if (request.method === 'POST' && pathname === '/api/settings/maintenance/docker-prune') {
      if (!requireRoleOrPermission(response, authenticatedClaims, ['admin'], 'settings:manage')) return;
      try {
        const deep = new URL(request.url || '/', 'http://localhost').searchParams.get('deep') === '1';
        const result = await triggerRemoteDockerPrune(pool, { deep });
        const vps = await getVpsStats();
        void recordAuditLog(pool, {
          userId: Number(authenticatedClaims?.sub || 0),
          username: authenticatedClaims?.email,
          action: 'DOCKER_PRUNE_RUN',
          resourceType: 'system',
          details: result,
          ipAddress: request.socket.remoteAddress || 'unknown',
          userAgent: request.headers['user-agent'] || null,
        });
        return sendJson(response, 200, { ...result, vps });
      } catch (err) {
        return sendJson(response, 400, { message: err instanceof Error ? err.message : 'No se pudo ejecutar la limpieza de Docker.' });
      }
    }

    if (request.method === 'POST' && pathname === '/api/settings/pbx/test') {
      if (!requireRoleOrPermission(response, authenticatedClaims, ['admin'], 'settings:manage')) return;
      const settings = await readPbxSettings(pool);
      if (!settings.enabled) {
        return sendJson(response, 400, { message: 'Habilita primero el monitoreo PBX para enviar una prueba.' });
      }
      const uniqueid = `pbx-test-${Date.now()}`;
      const call = await upsertPbxCallEvent(pool, {
        uniqueid,
        event: 'ringing',
        direction: 'inbound',
        caller_number: '+504 9999-0000',
        caller_name: 'Prueba de Alerta PBX',
        destination: '501',
      });
      const active = await listActiveIncomingCalls(pool);
      broadcastPbxActive(active);
      setTimeout(() => {
        void upsertPbxCallEvent(pool, {
          uniqueid,
          event: 'missed',
          direction: 'inbound',
          caller_number: '+504 9999-0000',
          destination: '501',
          duration_seconds: 12,
        }).then(async () => {
          broadcastPbxActive(await listActiveIncomingCalls(pool));
        }).catch(() => {});
      }, 12000);
      return sendJson(response, 200, { ok: true, call, activeCount: active.length });
    }

    if (request.method === 'GET' && pathname === '/api/pbx/calls/active') {
      const settings = await readPbxSettings(pool);
      const active = settings.enabled && settings.liveAlertsEnabled
        ? await enrichActiveIncomingCalls(pool, await listActiveIncomingCalls(pool))
        : [];
      return sendJson(response, 200, { active, enabled: settings.enabled });
    }

    if (request.method === 'GET' && pathname === '/api/pbx/calls') {
      const url = new URL(request.url || '/', 'http://localhost');
      const result = await listPbxCallLogs(pool, {
        direction: url.searchParams.get('direction') || undefined,
        status: url.searchParams.get('status') || undefined,
        search: url.searchParams.get('search') || undefined,
        date: url.searchParams.get('date') || undefined,
        limit: Number(url.searchParams.get('limit') || 100),
      });
      return sendJson(response, 200, result);
    }

    const pbxRecordingMatch = pathname.match(/^\/api\/pbx\/calls\/([^/]+)\/recording$/);
    if (pbxRecordingMatch && request.method === 'GET') {
      const uniqueid = decodeURIComponent(pbxRecordingMatch[1]);
      const info = await getPbxCallRecordingDiskInfo(pool, uniqueid);
      if (!info || !existsSync(info.filePath)) {
        return sendJson(response, 404, { message: 'Grabación no encontrada.' });
      }
      const stat = statSync(info.filePath);
      const totalSize = stat.size;
      const rangeHeader = request.headers.range;
      if (rangeHeader) {
        const match = rangeHeader.match(/bytes=(\d*)-(\d*)/);
        if (match) {
          const start = match[1] ? Math.min(totalSize - 1, Number(match[1])) : 0;
          const end = match[2] ? Math.min(totalSize - 1, Number(match[2])) : totalSize - 1;
          const chunkSize = Math.max(0, end - start + 1);
          response.writeHead(206, {
            'Content-Range': `bytes ${start}-${end}/${totalSize}`,
            'Accept-Ranges': 'bytes',
            'Content-Length': String(chunkSize),
            'Content-Type': info.mimeType,
            'Cache-Control': 'private, max-age=300',
          });
          createReadStream(info.filePath, { start, end }).pipe(response);
          return;
        }
      }
      response.writeHead(200, {
        'Accept-Ranges': 'bytes',
        'Content-Length': String(totalSize),
        'Content-Type': info.mimeType,
        'Cache-Control': 'private, max-age=300',
      });
      createReadStream(info.filePath).pipe(response);
      return;
    }

    if (pbxRecordingMatch && request.method === 'POST') {
      response.setTimeout(180_000);
      const uniqueid = decodeURIComponent(pbxRecordingMatch[1]);
      const rawChunks: Buffer[] = [];
      let totalBytes = 0;
      const maxJsonBytes = 70 * 1024 * 1024;
      for await (const chunk of request) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        totalBytes += buf.length;
        if (totalBytes > maxJsonBytes) {
          return sendJson(response, 413, { message: 'El archivo de audio excede el tamaño máximo permitido (50 MB).' });
        }
        rawChunks.push(buf);
      }
      const rawText = Buffer.concat(rawChunks).toString('utf8');
      const parsed = z.object({
        fileName: z.string().trim().max(255).optional(),
        mimeType: z.string().trim().max(128).optional(),
        base64: z.string().min(1),
      }).parse(JSON.parse(rawText));
      const cleanBase64 = parsed.base64.replace(/^data:.*?;base64,/, '');
      const audioBuffer = Buffer.from(cleanBase64, 'base64');
      try {
        const result = await savePbxCallRecordingAndAnalyze(pool, {
          uniqueid,
          buffer: audioBuffer,
          fileName: parsed.fileName,
          mimeType: parsed.mimeType,
        });
        return sendJson(response, 200, result);
      } catch (err) {
        const message = err instanceof Error ? err.message : 'No se pudo guardar o analizar el audio.';
        return sendJson(response, 400, { message });
      }
    }

    const pbxQaMatch = pathname.match(/^\/api\/pbx\/calls\/([^/]+)\/qa$/);
    if (pbxQaMatch && request.method === 'POST') {
      response.setTimeout(180_000);
      const uniqueid = decodeURIComponent(pbxQaMatch[1]);
      try {
        const result = await runPbxCallQaByUniqueId(pool, uniqueid);
        return sendJson(response, 200, result);
      } catch (err) {
        const message = err instanceof Error ? err.message : 'No se pudo analizar la llamada.';
        return sendJson(response, 400, { message });
      }
    }

    if (request.method === 'GET' && pathname === '/api/pbx/analytics') {
      const url = new URL(request.url || '/', 'http://localhost');
      const result = await listPbxDailyAnalytics(
        pool,
        Number(url.searchParams.get('days') || 30),
        url.searchParams.get('startDate') || undefined,
        url.searchParams.get('endDate') || undefined,
      );
      return sendJson(response, 200, result);
    }

    if (request.method === 'POST' && pathname === '/api/pbx/analytics/ai-report') {
      if (!authenticatedClaims) {
        return sendJson(response, 401, { error: 'Sesión requerida para generar el informe con IA.' });
      }
      const body = await readBody(request) as {
        days?: number;
        startDate?: string;
        endDate?: string;
        periodLabel?: string;
      };
      try {
        const result = await generatePbxAiCallReport(pool, {
          days: typeof body.days === 'number' ? body.days : undefined,
          startDate: typeof body.startDate === 'string' ? body.startDate : undefined,
          endDate: typeof body.endDate === 'string' ? body.endDate : undefined,
          periodLabel: typeof body.periodLabel === 'string' ? body.periodLabel : undefined,
        });
        return sendJson(response, 200, result);
      } catch (err) {
        const message = err instanceof Error ? err.message : 'No se pudo generar el informe con Gemini.';
        return sendJson(response, 400, { error: message });
      }
    }

    if (request.method === 'GET' && pathname === '/api/pbx/presence') {
      const url = new URL(request.url || '/', 'http://localhost');
      const result = await getPbxExtensionsPresenceReport(
        pool,
        url.searchParams.get('date') || undefined,
        pbxAmiManager.getExtensionLiveStatuses(),
      );
      return sendJson(response, 200, result);
    }

    if (request.method === 'GET' && pathname === '/api/pbx/widget-summary') {
      const [settings, presence, analytics] = await Promise.all([
        readPbxSettings(pool),
        getPbxExtensionsPresenceReport(pool, undefined, pbxAmiManager.getExtensionLiveStatuses()),
        listPbxDailyAnalytics(pool, 1),
      ]);
      const active = settings.enabled ? await listActiveIncomingCalls(pool) : [];
      const todayRow = analytics.days?.[0] || null;
      return sendJson(response, 200, {
        enabled: settings.enabled,
        updatedAt: new Date().toISOString(),
        extensions: (presence.extensions || []).map(ext => ({
          extension: ext.extension,
          operatorName: ext.userName || `Ext. ${ext.extension}`,
          status: ext.liveStatus || 'offline',
          connectedMinutesToday: Math.round((ext.connectedWorkdaySeconds || 0) / 60),
        })),
        activeCalls: active.map(call => ({
          id: call.id,
          callerNumber: call.callerNumber,
          callerName: call.callerName,
          extension: call.answeredByExt || call.destination || null,
          operatorName: null,
          status: call.status,
          startedAt: call.startedAt,
        })),
        todaySummary: todayRow ? {
          totalCalls: Number(todayRow.totalCalls || 0),
          answeredCalls: Number(todayRow.answeredCalls || 0),
          missedCalls: Number(todayRow.missedCalls || 0),
          answerRate: Number(todayRow.answerRate || 0),
        } : {
          totalCalls: 0,
          answeredCalls: 0,
          missedCalls: 0,
          answerRate: 0,
        },
      });
    }

    if (request.method === 'GET' && pathname === '/api/pbx/stream') {
      response.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      pbxStreamClients.add(response);
      const settings = await readPbxSettings(pool);
      const active = settings.enabled && settings.liveAlertsEnabled ? await listActiveIncomingCalls(pool) : [];
      response.write(`data: ${JSON.stringify({ type: 'snapshot', active, enabled: settings.enabled })}\n\n`);
      const keepalive = setInterval(() => {
        try {
          response.write(': ping\n\n');
        } catch {
          clearInterval(keepalive);
          pbxStreamClients.delete(response);
        }
      }, 25000);
      request.on('close', () => {
        clearInterval(keepalive);
        pbxStreamClients.delete(response);
      });
      return;
    }

    if (request.method === 'GET' && pathname === '/api/followup-evidence') {
      if (!requireRole(response, authenticatedClaims, 'admin', 'marketing')) return;
      const url = new URL(request.url || '/', 'http://localhost');
      const showAll = url.searchParams.get('status') === 'all';
      const [rows] = await pool.query<RowDataPacket[]>(
        `SELECT e.id,e.order_id,e.task,e.channel,e.kind,e.file_url,e.status,e.note,e.created_at,
                e.review_note,e.reviewed_at,o.order_code,u.name AS uploader
           FROM followup_evidence e
           LEFT JOIN orders o ON o.id=e.order_id
           LEFT JOIN users u ON u.id=e.uploaded_by
          WHERE ${showAll ? '1=1' : "e.status='pending'"}
          ORDER BY e.created_at DESC LIMIT 100`,
      );
      return sendJson(response, 200, {
        items: rows.map(row => ({
          id: Number(row.id),
          orderId: Number(row.order_id),
          orderCode: row.order_code || '',
          task: row.task,
          channel: row.channel,
          kind: row.kind,
          fileUrl: row.file_url,
          status: row.status,
          note: row.note || '',
          uploader: row.uploader || 'Operador',
          createdAt: new Date(row.created_at).toISOString(),
          reviewedAt: row.reviewed_at ? new Date(row.reviewed_at).toISOString() : null,
          reviewNote: row.review_note || '',
        })),
      });
    }

    const evidenceReviewMatch = pathname.match(/^\/api\/followup-evidence\/(\d+)\/review$/);
    if (evidenceReviewMatch && request.method === 'POST') {
      if (!requireRole(response, authenticatedClaims, 'admin', 'marketing')) return;
      const payload = evidenceReviewSchema.parse(await readBody(request));
      const evidenceId = Number(evidenceReviewMatch[1]);
      const [result] = await pool.execute<ResultSetHeader>(
        "UPDATE followup_evidence SET status=?,reviewed_by=?,reviewed_at=CURRENT_TIMESTAMP,review_note=? WHERE id=? AND status='pending'",
        [payload.status, Number(authenticatedClaims?.sub), payload.note || null, evidenceId],
      );
      if (!result.affectedRows) return sendJson(response, 409, { message: 'La evidencia ya fue revisada o no existe.' });
      void recordAuditLog(pool, {
        userId: Number(authenticatedClaims?.sub),
        username: authenticatedClaims?.email,
        action: 'FOLLOWUP_EVIDENCE_REVIEWED',
        resourceType: 'followup_evidence',
        resourceId: evidenceId,
        details: { status: payload.status, note: payload.note || null },
        ipAddress: request.socket.remoteAddress || 'unknown',
        userAgent: request.headers['user-agent'] || null,
      });
      return sendJson(response, 200, { ok: true, id: evidenceId, status: payload.status });
    }

    if (pathname === '/api/faults/catalog') {
      if (!requireRole(response, authenticatedClaims, 'admin', 'marketing')) return;
      if (request.method === 'GET') {
        let [rows] = await pool.query<RowDataPacket[]>(
          'SELECT id, name, description, points, amount, active, updated_at FROM fault_catalog ORDER BY active DESC, name'
        );
        if (rows.length === 0) {
          await pool.query(
            `INSERT INTO fault_catalog (name, description, points, amount) VALUES
             ('Retardo', 'Llegada tarde al turno o a una operación asignada.', 5, 0.00),
             ('Salida anticipada', 'Abandono del turno antes de la hora acordada sin autorización.', 5, 0.00),
             ('Incumplimiento de proceso', 'No seguir el procedimiento de patio, despacho o seguimiento.', 10, 0.00),
             ('Ausencia injustificada', 'Falta al turno sin justificación registrada.', 20, 0.00),
             ('Daño a pieza o equipo', 'Daño comprobado a una pieza, herramienta o equipo.', 25, 0.00)`
          );
          [rows] = await pool.query<RowDataPacket[]>(
            'SELECT id, name, description, points, amount, active, updated_at FROM fault_catalog ORDER BY active DESC, name'
          );
        }
        return sendJson(response, 200, rows.map((row) => ({
          id: Number(row.id),
          name: row.name,
          description: row.description || '',
          points: Number(row.points),
          amount: Number(row.amount),
          active: Boolean(row.active),
          updatedAt: row.updated_at,
        })));
      }
      if (request.method === 'POST') {
        if (vaultBlocked('Desbloquea la boveda antes de gestionar el catalogo de faltas')) return;
        const catalog = faultCatalogSchema.parse(await readBody(request));
        const [result] = await pool.execute<ResultSetHeader>(
          'INSERT INTO fault_catalog (name, description, points, amount, active) VALUES (?, ?, ?, ?, ?)',
          [catalog.name, catalog.description?.trim() || null, catalog.points, roundMoney(catalog.amount), catalog.active ? 1 : 0]
        );
        void recordAuditLog(pool, {
          userId: Number(authenticatedClaims.sub),
          username: authenticatedClaims.email,
          action: 'FAULT_CATALOG_CREATED',
          resourceType: 'fault_catalog',
          resourceId: result.insertId,
          details: { name: catalog.name, points: catalog.points, amount: catalog.amount },
          ipAddress: request.socket.remoteAddress || 'unknown',
          userAgent: request.headers['user-agent'] || null,
        });
        return sendJson(response, 201, { id: result.insertId });
      }
    }

    const catalogId = pathname.match(/^\/api\/faults\/catalog\/(\d+)$/)?.[1];
    if (request.method === 'PUT' && catalogId) {
      if (!requireRole(response, authenticatedClaims, 'admin', 'marketing')) return;
      if (vaultBlocked('Desbloquea la boveda antes de gestionar el catalogo de faltas')) return;
      const patch = faultCatalogUpdateSchema.parse(await readBody(request));
      const fields: string[] = [];
      const params: (string | number | null)[] = [];
      if (patch.name !== undefined) { fields.push('name = ?'); params.push(patch.name); }
      if (patch.description !== undefined) { fields.push('description = ?'); params.push(patch.description?.trim() || null); }
      if (patch.points !== undefined) { fields.push('points = ?'); params.push(patch.points); }
      if (patch.amount !== undefined) { fields.push('amount = ?'); params.push(roundMoney(patch.amount)); }
      if (patch.active !== undefined) { fields.push('active = ?'); params.push(patch.active ? 1 : 0); }
      if (!fields.length) return sendJson(response, 400, { message: 'No hay cambios para guardar' });
      params.push(catalogId);
      const [result] = await pool.execute<ResultSetHeader>(
        `UPDATE fault_catalog SET ${fields.join(', ')} WHERE id = ?`, params
      );
      if (result.affectedRows === 0) return sendJson(response, 404, { message: 'Tipo de falta no encontrado' });
      void recordAuditLog(pool, {
        userId: Number(authenticatedClaims.sub),
        username: authenticatedClaims.email,
        action: 'FAULT_CATALOG_UPDATED',
        resourceType: 'fault_catalog',
        resourceId: Number(catalogId),
        details: { changes: patch },
        ipAddress: request.socket.remoteAddress || 'unknown',
        userAgent: request.headers['user-agent'] || null,
      });
      return sendJson(response, 200, { ok: true });
    }

    if (request.method === 'POST' && pathname === '/api/faults') {
      if (!requireRole(response, authenticatedClaims, 'admin', 'marketing')) return;
      if (vaultBlocked('Desbloquea la boveda antes de registrar faltas')) return;
      const payload = faultCreateSchema.parse(await readBody(request));
      if (payload.fault_date > isoDateInTimeZone()) {
        return sendJson(response, 400, { message: 'La fecha de la falta no puede ser futura' });
      }
      const [userRows] = await pool.query<RowDataPacket[]>(
        'SELECT id FROM users WHERE id = ? AND deleted_at IS NULL LIMIT 1', [payload.user_id]
      );
      if (!userRows[0]) return sendJson(response, 404, { message: 'Usuario no encontrado' });
      const [catalogRows] = await pool.query<RowDataPacket[]>(
        'SELECT id, name, points, amount, active FROM fault_catalog WHERE id = ? LIMIT 1', [payload.catalog_id]
      );
      const catalog = catalogRows[0];
      if (!catalog) return sendJson(response, 404, { message: 'Tipo de falta no encontrado' });
      if (!catalog.active) return sendJson(response, 409, { message: 'Ese tipo de falta esta inactivo' });
      const [result] = await pool.execute<ResultSetHeader>(
        `INSERT INTO employee_faults (user_id, catalog_id, fault_type, points, amount, fault_date, notes, created_by, effective_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)`,
        [payload.user_id, payload.catalog_id, catalog.name, Number(catalog.points), Number(catalog.amount),
          payload.fault_date, payload.notes?.trim() || null, authenticatedClaims.sub]
      );
      await recordAuditLog(pool, {
        userId: Number(authenticatedClaims.sub),
        username: authenticatedClaims.email,
        action: 'FAULT_CREATED',
        resourceType: 'employee_fault',
        resourceId: result.insertId,
        details: { userId: payload.user_id, faultType: catalog.name, points: Number(catalog.points), amount: Number(catalog.amount), faultDate: payload.fault_date },
        ipAddress: request.socket.remoteAddress || 'unknown',
        userAgent: request.headers['user-agent'] || null,
      });
      return sendJson(response, 201, { id: result.insertId });
    }

    const annulMatch = pathname.match(/^\/api\/faults\/(\d+)\/annul$/);
    if (request.method === 'POST' && annulMatch) {
      if (!requireRole(response, authenticatedClaims, 'admin', 'marketing')) return;
      if (vaultBlocked('Desbloquea la boveda antes de anular faltas')) return;
      const payload = faultAnnulSchema.parse(await readBody(request));
      const faultId = Number(annulMatch[1]);
      const connection = await pool.getConnection();
      let creditAdjustmentId: number | null = null;
      let creditCreated = false;
      let faultUserId = 0;
      try {
        await connection.beginTransaction();
        const [faultRows] = await connection.query<RowDataPacket[]>(
          `SELECT id, user_id, amount, status, settlement_id
             FROM employee_faults WHERE id = ? LIMIT 1 FOR UPDATE`,
          [faultId],
        );
        const fault = faultRows[0];
        if (!fault) fail(404, 'Falta no encontrada o ya anulada');
        if (fault.status !== 'activa') fail(404, 'Falta no encontrada o ya anulada');
        faultUserId = Number(fault.user_id);
        const wasSettled = fault.settlement_id !== null && fault.settlement_id !== undefined;
        await connection.execute(
          "UPDATE employee_faults SET status = 'anulada', annulled_by = ?, annulled_at = CURRENT_TIMESTAMP, appeal_paused_at = NULL WHERE id = ? AND status = 'activa'",
          [authenticatedClaims.sub, faultId]
        );
        await connection.execute(
          `UPDATE fault_appeals
              SET status = 'aceptada',
                  resolution_note = COALESCE(?, 'Anulada por administración'),
                  resolved_by = ?, resolved_at = CURRENT_TIMESTAMP,
                  resolution_action = 'fault_annulled', resumed_at = CURRENT_TIMESTAMP
            WHERE fault_id = ? AND status = 'pendiente'`,
          [payload.note?.trim() || null, authenticatedClaims.sub, faultId]
        );
        if (wasSettled) {
          const credit = await createPayrollCreditAdjustment(connection, {
            userId: faultUserId,
            amount: Number(fault.amount || 0),
            adjustmentType: 'fault_annul_credit',
            referenceKey: `fault-annul-credit:${faultId}`,
            reason: payload.note?.trim() || 'Anulación de falta después del cierre de nómina',
            metadata: { faultId, source: 'fault_annul' },
            actorId: Number(authenticatedClaims.sub),
          });
          creditAdjustmentId = credit.id;
          creditCreated = credit.created;
        }
        await recordAuditLog(connection, {
          userId: Number(authenticatedClaims.sub),
          username: authenticatedClaims.email,
          action: 'FAULT_ANNULLED',
          resourceType: 'employee_fault',
          resourceId: faultId,
          details: { note: payload.note?.trim() || null, wasSettled, creditAdjustmentId, creditCreated },
          ipAddress: request.socket.remoteAddress || 'unknown',
          userAgent: request.headers['user-agent'] || null,
        });
        await connection.commit();
      } catch (error) {
        await connection.rollback();
        throw error;
      } finally {
        connection.release();
      }
      return sendJson(response, 200, { ok: true, creditAdjustmentId, creditCreated });
    }

    const appealMatch = pathname.match(/^\/api\/faults\/(\d+)\/appeal$/);
    if (request.method === 'POST' && appealMatch) {
      const payload = faultAppealSchema.parse(await readBody(request));
      const faultId = Number(appealMatch[1]);
      const connection = await pool.getConnection();
      try {
        await connection.beginTransaction();
        const [faultRows] = await connection.query<RowDataPacket[]>(
          `SELECT user_id, status, effective_at, created_at,
                  DATE_FORMAT(fault_date, '%Y-%m-%d') AS fault_date
             FROM employee_faults WHERE id = ? LIMIT 1 FOR UPDATE`,
          [faultId]
        );
        const fault = faultRows[0];
        if (!fault) fail(404, 'Falta no encontrada');
        if (Number(fault.user_id) !== Number(authenticatedClaims.sub)) {
          fail(403, 'Solo puedes apelar tus propias faltas');
        }
        if (fault.status !== 'activa') fail(409, 'Esta falta ya fue anulada');
        const [existingAppeal] = await connection.query<RowDataPacket[]>(
          'SELECT id, status FROM fault_appeals WHERE fault_id = ? LIMIT 1',
          [faultId],
        );
        if (existingAppeal.length > 0) {
          fail(409, 'Ya enviaste una apelación para esta falta');
        }
        const baseDate = fault.effective_at
          ? new Date(fault.effective_at)
          : fault.created_at
            ? new Date(fault.created_at)
            : fault.fault_date
              ? new Date(`${fault.fault_date}T12:00:00-06:00`)
              : null;
        const deadline = baseDate && !Number.isNaN(baseDate.getTime())
          ? new Date(baseDate.getTime() + 5 * 86_400_000)
          : null;
        if (deadline && Date.now() > deadline.getTime()) {
          fail(409, `El plazo de 5 días para apelar venció el ${deadline.toLocaleDateString('es-HN')}`);
        }
        const [result] = await connection.execute<ResultSetHeader>(
          `INSERT INTO fault_appeals
             (fault_id, user_id, message, deadline_at, evidence_urls, category,
              original_fault_status, paused_at, status)
           VALUES (?, ?, ?, ?, ?, ?, 'activa', CURRENT_TIMESTAMP, 'pendiente')`,
          [
            faultId,
            authenticatedClaims.sub,
            payload.message,
            deadline ? toMysqlDateTime(deadline.toISOString()) : null,
            JSON.stringify(payload.evidenceUrls || []),
            payload.category?.trim() || 'other',
          ]
        );
        await connection.execute(
          'UPDATE employee_faults SET appeal_paused_at = CURRENT_TIMESTAMP WHERE id = ?',
          [faultId]
        );
        await recordAuditLog(connection, {
          userId: Number(authenticatedClaims.sub),
          username: authenticatedClaims.email,
          action: 'FAULT_APPEALED',
          resourceType: 'employee_fault',
          resourceId: faultId,
          details: { appealId: result.insertId, category: payload.category || 'other', evidenceCount: (payload.evidenceUrls || []).length },
          ipAddress: request.socket.remoteAddress || 'unknown',
          userAgent: request.headers['user-agent'] || null,
        });
        await connection.commit();
        return sendJson(response, 201, { id: result.insertId });
      } catch (error) {
        await connection.rollback();
        if (typeof error === 'object' && error && 'code' in error && error.code === 'ER_DUP_ENTRY') {
          return sendJson(response, 409, { message: 'Ya enviaste una apelación para esta falta' });
        }
        if (typeof error === 'object' && error && 'statusCode' in error) throw error;
        throw error;
      } finally {
        connection.release();
      }
    }

    const resolveMatch = pathname.match(/^\/api\/faults\/appeals\/(\d+)\/resolve$/);
    if (request.method === 'POST' && resolveMatch) {
      if (!requireRole(response, authenticatedClaims, 'admin', 'marketing')) return;
      if (vaultBlocked('Desbloquea la boveda antes de resolver apelaciones')) return;
      const payload = faultAppealResolveSchema.parse(await readBody(request));
      const note = payload.note?.trim() || '';
      if (payload.decision === 'aceptada' && note.length < 3) {
        return sendJson(response, 400, { message: 'Para aceptar una apelación debes escribir la nota de resolución' });
      }
      const appealId = Number(resolveMatch[1]);
      const connection = await pool.getConnection();
      try {
        await connection.beginTransaction();
        const [rows] = await connection.query<RowDataPacket[]>(
          `SELECT a.id, a.fault_id, a.user_id, a.status, a.paused_at,
                  f.amount, f.status AS fault_status, f.settlement_id
             FROM fault_appeals a
             JOIN employee_faults f ON f.id = a.fault_id
            WHERE a.id = ? LIMIT 1 FOR UPDATE`,
          [appealId]
        );
        const appeal = rows[0];
        if (!appeal) fail(404, 'Apelación no encontrada');
        if (appeal.status !== 'pendiente') fail(409, 'Esta apelación ya fue resuelta');
        const faultId = Number(appeal.fault_id);
        let resolutionAction = 'rejected';
        let creditAdjustmentId: number | null = null;
        let creditCreated = false;

        if (payload.decision === 'aceptada') {
          const wasSettled = appeal.settlement_id !== null && appeal.settlement_id !== undefined;
          if (wasSettled) {
            const credit = await createPayrollCreditAdjustment(connection, {
              userId: Number(appeal.user_id),
              amount: Number(appeal.amount || 0),
              adjustmentType: 'fault_appeal_credit',
              referenceKey: `fault-appeal-credit:${faultId}`,
              reason: note,
              metadata: { appealId, faultId, source: 'fault_appeal_approved_after_settlement' },
              actorId: Number(authenticatedClaims.sub),
            });
            creditAdjustmentId = credit.id;
            creditCreated = credit.created;
            resolutionAction = 'credit_created';
          } else {
            resolutionAction = 'fault_annulled';
          }
          await connection.execute(
            "UPDATE employee_faults SET status = 'anulada', annulled_by = ?, annulled_at = CURRENT_TIMESTAMP, appeal_paused_at = NULL WHERE id = ?",
            [authenticatedClaims.sub, faultId]
          );
        } else {
          await connection.execute(
            'UPDATE employee_faults SET appeal_paused_at = NULL WHERE id = ?',
            [faultId]
          );
        }
        await connection.execute(
          `UPDATE fault_appeals
              SET status = ?, resolution_note = ?, resolved_by = ?, resolved_at = CURRENT_TIMESTAMP,
                  resolution_action = ?, resumed_at = CURRENT_TIMESTAMP
            WHERE id = ? AND status = 'pendiente'`,
          [payload.decision, note || null, authenticatedClaims.sub, resolutionAction, appealId]
        );
        await recordAuditLog(connection, {
          userId: Number(authenticatedClaims.sub),
          username: authenticatedClaims.email,
          action: 'FAULT_APPEAL_RESOLVED',
          resourceType: 'fault_appeal',
          resourceId: appealId,
          details: {
            decision: payload.decision,
            faultId,
            note: note || null,
            resolutionAction,
            creditAdjustmentId,
            creditCreated,
          },
          ipAddress: request.socket.remoteAddress || 'unknown',
          userAgent: request.headers['user-agent'] || null,
        });
        await connection.commit();
        return sendJson(response, 200, { ok: true, resolutionAction, creditAdjustmentId, creditCreated });
      } catch (error) {
        await connection.rollback();
        throw error;
      } finally {
        connection.release();
      }
    }

    // ==========================================
    // PENALTY APPEALS (AUTOMATIC CHARGES / PBX & WORKFLOW)
    // ==========================================
    const penaltyAppealMatch = pathname.match(/^\/api\/penalties\/(\d+)\/appeal$/);
    if (request.method === 'POST' && penaltyAppealMatch) {
      if (!requireRole(response, authenticatedClaims, 'admin', 'operator', 'yard')) return;
      const penaltyId = Number(penaltyAppealMatch[1]);
      const payload = penaltyAppealSchema.parse(await readBody(request));
      const connection = await pool.getConnection();
      try {
        await connection.beginTransaction();
        const [penRows] = await connection.query<RowDataPacket[]>(
          `SELECT id, user_id, status, amount, period_end, created_at, cutoff_at
             FROM order_penalties WHERE id = ? LIMIT 1 FOR UPDATE`,
          [penaltyId]
        );
        const penalty = penRows[0];
        if (!penalty) fail(404, 'Cargo de amonestación no encontrado');
        const penUser = Number(penalty.user_id);
        if (authenticatedClaims.role !== 'admin' && penUser !== Number(authenticatedClaims.sub)) {
          fail(403, 'Solo puedes apelar tus propios cargos');
        }
        if (penalty.status === 'void') {
          fail(409, 'Este cargo ya fue exonerado / desestimado');
        }
        if (penalty.status === 'rejected') {
          fail(409, 'Este cargo fue rechazado y no admite apelación');
        }
        const [existing] = await connection.query<RowDataPacket[]>(
          'SELECT id, status FROM penalty_appeals WHERE penalty_id = ? LIMIT 1',
          [penaltyId]
        );
        if (existing.length > 0) {
          const isPending = String(existing[0].status) === 'pending';
          fail(409, isPending
            ? 'Ya enviaste una apelación para este cargo que está pendiente de revisión'
            : 'Solo se permite una apelación por cargo');
        }
        const baseDate = penalty.created_at
          ? new Date(penalty.created_at)
          : penalty.cutoff_at
            ? new Date(penalty.cutoff_at)
            : penalty.period_end
              ? new Date(penalty.period_end)
              : null;
        const deadline = baseDate && !Number.isNaN(baseDate.getTime())
          ? new Date(baseDate.getTime() + 5 * 86_400_000)
          : null;
        if (deadline && Date.now() > deadline.getTime()) {
          fail(409, `El plazo de 5 días para apelar venció el ${deadline.toLocaleDateString('es-HN')}`);
        }
        const [result] = await connection.execute<ResultSetHeader>(
          `INSERT INTO penalty_appeals
             (penalty_id, user_id, category, reason, evidence_urls, status,
              deadline_at, original_penalty_status, effective_period_end)
           VALUES (?, ?, ?, ?, ?, 'pending', ?, ?, ?)`,
          [
            penaltyId,
            penUser,
            payload.category,
            payload.reason,
            JSON.stringify(payload.evidenceUrls || []),
            deadline ? toMysqlDateTime(deadline.toISOString()) : null,
            String(penalty.status || 'pending'),
            penalty.period_end ? toMysqlDateTime(new Date(penalty.period_end).toISOString()) : null,
          ]
        );
        await connection.execute(
          'UPDATE order_penalties SET appeal_paused_at = CURRENT_TIMESTAMP WHERE id = ?',
          [penaltyId]
        );
        await recordAuditLog(connection, {
          userId: Number(authenticatedClaims.sub),
          username: authenticatedClaims.email,
          action: 'PENALTY_APPEAL_CREATED',
          resourceType: 'penalty_appeal',
          resourceId: result.insertId,
          details: {
            penaltyId,
            category: payload.category,
            evidenceCount: (payload.evidenceUrls || []).length,
            deadlineAt: deadline ? deadline.toISOString() : null,
          },
          ipAddress: request.socket.remoteAddress || 'unknown',
          userAgent: request.headers['user-agent'] || null,
        });
        await connection.commit();
        return sendJson(response, 201, { ok: true, id: result.insertId });
      } catch (error) {
        await connection.rollback();
        if (typeof error === 'object' && error && 'code' in error && error.code === 'ER_DUP_ENTRY') {
          return sendJson(response, 409, { message: 'Ya existe una apelación para este cargo' });
        }
        throw error;
      } finally {
        connection.release();
      }
    }

    if (request.method === 'GET' && pathname === '/api/penalties/appeals') {
      if (!requireRole(response, authenticatedClaims, 'admin')) return;
      const url = new URL(request.url || '/', 'http://localhost');
      const statusFilter = url.searchParams.get('status') || 'pending';

      const whereClause = statusFilter === 'all' ? '1=1' : 'pa.status = ?';
      const params = statusFilter === 'all' ? [] : [statusFilter];

      const [rows] = await pool.query<RowDataPacket[]>(
        `SELECT pa.id, pa.penalty_id, pa.user_id, u.name AS user_name, u.role AS user_role,
                pa.category, pa.reason, pa.evidence_urls, pa.status,
                pa.reviewed_by, u_rev.name AS reviewer_name, pa.reviewed_at, pa.resolution_note, pa.created_at,
                pa.deadline_at, pa.original_penalty_status, pa.effective_period_end,
                pa.resolution_action, pa.credit_adjustment_id,
                p.source, p.reference_key, p.units, p.percent, p.amount, p.period_end,
                p.status AS penalty_status, p.created_at AS penalty_created_at,
                p.order_id, o.order_code
           FROM penalty_appeals pa
           JOIN users u ON u.id = pa.user_id
           JOIN order_penalties p ON p.id = pa.penalty_id
           LEFT JOIN orders o ON o.id = p.order_id
           LEFT JOIN users u_rev ON u_rev.id = pa.reviewed_by
          WHERE ${whereClause}
          ORDER BY pa.created_at DESC`,
        params
      );

      const appeals = rows.map((r) => {
        let evUrls: string[] = [];
        try {
          evUrls = typeof r.evidence_urls === 'string' ? JSON.parse(r.evidence_urls) : (r.evidence_urls || []);
        } catch {
          evUrls = [];
        }
        const penalty = {
          id: Number(r.penalty_id),
          source: String(r.source || ''),
          referenceKey: String(r.reference_key || ''),
          units: Number(r.units || 0),
          percent: Number(r.percent || 0),
          amount: Number(r.amount || 0),
          periodEnd: r.period_end ? new Date(r.period_end).toISOString() : null,
          orderId: Number(r.order_id || 0),
          orderCode: r.order_code ? String(r.order_code) : null,
          status: String(r.penalty_status || ''),
        };
        return {
          id: Number(r.id),
          penaltyId: Number(r.penalty_id),
          userId: Number(r.user_id),
          userName: String(r.user_name || ''),
          userRole: String(r.user_role || ''),
          category: String(r.category || 'other'),
          reason: String(r.reason || ''),
          evidenceUrls: evUrls,
          status: String(r.status || 'pending'),
          reviewedBy: r.reviewed_by ? Number(r.reviewed_by) : null,
          reviewerName: r.reviewer_name ? String(r.reviewer_name) : null,
          reviewedAt: r.reviewed_at ? new Date(r.reviewed_at).toISOString() : null,
          resolutionNote: r.resolution_note ? String(r.resolution_note) : null,
          createdAt: r.created_at ? new Date(r.created_at).toISOString() : null,
          deadlineAt: r.deadline_at ? new Date(r.deadline_at).toISOString() : null,
          originalPenaltyStatus: r.original_penalty_status ? String(r.original_penalty_status) : null,
          effectivePeriodEnd: r.effective_period_end ? new Date(r.effective_period_end).toISOString() : null,
          resolutionAction: r.resolution_action ? String(r.resolution_action) : null,
          creditAdjustmentId: r.credit_adjustment_id ? Number(r.credit_adjustment_id) : null,
          // Campos planos por compatibilidad con vistas previas
          source: penalty.source,
          referenceKey: penalty.referenceKey,
          units: penalty.units,
          percent: penalty.percent,
          amount: penalty.amount,
          periodEnd: penalty.periodEnd,
          orderId: penalty.orderId,
          orderCode: penalty.orderCode,
          penalty,
        };
      });

      return sendJson(response, 200, { appeals });
    }

    const resolvePenaltyAppealMatch = pathname.match(/^\/api\/penalties\/appeals\/(\d+)\/resolve$/);
    if (request.method === 'POST' && resolvePenaltyAppealMatch) {
      if (!requireRole(response, authenticatedClaims, 'admin')) return;
      if (vaultBlocked('Desbloquea la boveda antes de resolver apelaciones')) return;
      const appealId = Number(resolvePenaltyAppealMatch[1]);
      const payload = penaltyAppealResolveSchema.parse(await readBody(request));
      const note = payload.note?.trim() || '';
      if (payload.decision === 'approved' && note.length < 3) {
        return sendJson(response, 400, { message: 'Para aprobar una apelación debes escribir la nota de resolución' });
      }

      const connection = await pool.getConnection();
      try {
        await connection.beginTransaction();
        const [appealRows] = await connection.query<RowDataPacket[]>(
          `SELECT id, penalty_id, user_id, status, original_penalty_status
             FROM penalty_appeals WHERE id = ? LIMIT 1 FOR UPDATE`,
          [appealId]
        );
        const appeal = appealRows[0];
        if (!appeal) fail(404, 'Apelación no encontrada');
        if (appeal.status !== 'pending') fail(409, 'Esta apelación ya fue resuelta previamente');

        const penaltyId = Number(appeal.penalty_id);
        const [penaltyRows] = await connection.query<RowDataPacket[]>(
          `SELECT id, user_id, status, amount, period_end, source, reference_key, order_id
             FROM order_penalties WHERE id = ? LIMIT 1 FOR UPDATE`,
          [penaltyId]
        );
        const penalty = penaltyRows[0];
        if (!penalty) fail(404, 'Cargo de amonestación no encontrado');

        let resolutionAction = 'rejected';
        let creditAdjustmentId: number | null = null;
        let creditCreated = false;

        if (payload.decision === 'approved') {
          let settledExists = String(penalty.status) === 'liquidated'
            || String(appeal.original_penalty_status || '') === 'liquidated';
          if (!settledExists && penalty.period_end) {
            const [settlements] = await connection.query<RowDataPacket[]>(
              `SELECT id FROM payroll_settlements
                WHERE user_id = ? AND mode = 'official' AND status <> 'reversed'
                  AND period_end = ? LIMIT 1`,
              [Number(penalty.user_id), toMysqlDateTime(new Date(penalty.period_end).toISOString())],
            );
            settledExists = settlements.length > 0;
          }
          if (settledExists) {
            const credit = await createPayrollCreditAdjustment(connection, {
              userId: Number(penalty.user_id),
              amount: Number(penalty.amount || 0),
              adjustmentType: 'penalty_appeal_credit',
              referenceKey: `penalty-appeal-credit:${penaltyId}`,
              reason: note,
              metadata: {
                appealId,
                penaltyId,
                source: penalty.source,
                referenceKey: penalty.reference_key,
                periodEnd: penalty.period_end ? new Date(penalty.period_end).toISOString() : null,
                sourceEvent: 'penalty_appeal_approved_after_settlement',
              },
              orderId: penalty.order_id ? Number(penalty.order_id) : null,
              actorId: Number(authenticatedClaims.sub),
            });
            creditAdjustmentId = credit.id;
            creditCreated = credit.created;
            resolutionAction = 'credit_created';
          } else {
            resolutionAction = 'penalty_voided';
          }
          await connection.execute(
            `UPDATE order_penalties
                SET status = 'void', appeal_paused_at = NULL, appeal_resumed_at = CURRENT_TIMESTAMP,
                    updated_at = CURRENT_TIMESTAMP
              WHERE id = ?`,
            [penaltyId]
          );
        } else {
          await connection.execute(
            `UPDATE order_penalties
                SET appeal_paused_at = NULL, appeal_resumed_at = CURRENT_TIMESTAMP,
                    updated_at = CURRENT_TIMESTAMP
              WHERE id = ?`,
            [penaltyId]
          );
        }

        await connection.execute(
          `UPDATE penalty_appeals
              SET status = ?, resolution_note = ?, reviewed_by = ?, reviewed_at = CURRENT_TIMESTAMP,
                  resolution_action = ?, credit_adjustment_id = ?, updated_at = CURRENT_TIMESTAMP
            WHERE id = ? AND status = 'pending'`,
          [payload.decision, note || null, authenticatedClaims.sub, resolutionAction, creditAdjustmentId, appealId]
        );

        await recordAuditLog(connection, {
          userId: Number(authenticatedClaims.sub),
          username: authenticatedClaims.email,
          action: 'PENALTY_APPEAL_RESOLVED',
          resourceType: 'penalty_appeal',
          resourceId: appealId,
          details: {
            decision: payload.decision,
            penaltyId,
            note: note || null,
            resolutionAction,
            creditAdjustmentId,
            creditCreated,
          },
          ipAddress: request.socket.remoteAddress || 'unknown',
          userAgent: request.headers['user-agent'] || null,
        });
        await connection.commit();
        return sendJson(response, 200, { ok: true, resolutionAction, creditAdjustmentId, creditCreated });
      } catch (error) {
        await connection.rollback();
        throw error;
      } finally {
        connection.release();
      }
    }

    if (request.method === 'POST' && pathname === '/api/penalties/appeals/resolve-all') {
      if (!requireRole(response, authenticatedClaims, 'admin')) return;
      return sendJson(response, 410, {
        message: 'La resolución masiva fue deshabilitada. Resuelve cada apelación con su nota y evidencia para dejar auditoría por cargo.',
      });
    }

    // ==========================================
    // YARD CASH RECEIVERS (AUTHORIZED YARD EMPLOYEES FOR CASH DELIVERIES)
    // Stored in finance_state (id = 2) so runtime DB user only needs DML privileges
    // ==========================================
    type StoredYardReceiver = {
      id: number;
      name: string;
      roleLabel: string;
      active: boolean;
      createdAt: string;
      updatedAt: string;
    };

    const parseYardReceiversPayload = (payload: unknown): StoredYardReceiver[] => {
      let raw: unknown = payload;
      if (typeof payload === 'string') {
        try {
          raw = JSON.parse(payload);
        } catch {
          raw = [];
        }
      }
      const list = Array.isArray(raw)
        ? raw
        : raw && typeof raw === 'object' && Array.isArray((raw as { receivers?: unknown[] }).receivers)
        ? (raw as { receivers: unknown[] }).receivers
        : [];
      return list
        .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
        .map((r) => ({
          id: Number(r.id) || 0,
          name: String(r.name || '').trim().slice(0, 200),
          roleLabel: r.roleLabel ? String(r.roleLabel).trim().slice(0, 120) : 'Personal de Yarda',
          active: Boolean(r.active),
          createdAt: String(r.createdAt || new Date().toISOString()),
          updatedAt: String(r.updatedAt || new Date().toISOString()),
        }))
        .filter((r) => r.id > 0 && r.name.length >= 2)
        .sort((a, b) => Number(b.active) - Number(a.active) || a.name.localeCompare(b.name));
    };

    const loadYardCashReceivers = async (): Promise<StoredYardReceiver[]> => {
      await pool.execute(
        "INSERT IGNORE INTO finance_state (id, version, payload) VALUES (2, 1, '[]')"
      );
      const [rows] = await pool.query<RowDataPacket[]>(
        'SELECT payload FROM finance_state WHERE id = 2 LIMIT 1'
      );
      if (!rows[0]) return [];
      return parseYardReceiversPayload(rows[0].payload);
    };

    if (request.method === 'GET' && pathname === '/api/yard-cash-receivers') {
      if (!requireRole(response, authenticatedClaims, 'admin', 'operator', 'vendedor_yarda')) return;
      const list = await loadYardCashReceivers();
      return sendJson(response, 200, list);
    }

    if (request.method === 'POST' && pathname === '/api/yard-cash-receivers') {
      if (!requireRoleOrPermission(response, authenticatedClaims, ['admin'], 'users:manage')) return;
      const body = z.object({
        name: z.string().trim().min(2, 'Ingresa al menos 2 caracteres').max(200),
        roleLabel: z.string().trim().max(120).optional().default('Personal de Yarda'),
        active: z.boolean().optional().default(true),
      }).strict().parse(await readBody(request));

      const connection = await pool.getConnection();
      try {
        await connection.beginTransaction();
        await connection.execute("INSERT IGNORE INTO finance_state (id, version, payload) VALUES (2, 1, '[]')");
        const [rows] = await connection.query<RowDataPacket[]>(
          'SELECT payload FROM finance_state WHERE id = 2 LIMIT 1 FOR UPDATE'
        );
        const list = rows[0] ? parseYardReceiversPayload(rows[0].payload) : [];
        if (list.length >= 200) fail(400, 'Se alcanzó el límite máximo de empleados de yarda registrados.');
        if (list.some((item) => item.name.toLowerCase() === body.name.toLowerCase())) {
          fail(409, 'Ya existe un empleado de yarda registrado con ese nombre.');
        }
        const nextId = list.reduce((max, item) => Math.max(max, Number(item.id) || 0), 0) + 1;
        const now = new Date().toISOString();
        const created: StoredYardReceiver = {
          id: nextId,
          name: body.name,
          roleLabel: body.roleLabel || 'Personal de Yarda',
          active: Boolean(body.active),
          createdAt: now,
          updatedAt: now,
        };
        const nextList = [...list, created];
        await connection.execute(
          'UPDATE finance_state SET payload = ?, version = version + 1 WHERE id = 2',
          [JSON.stringify(nextList)]
        );
        await connection.commit();
        void recordAuditLog(pool, {
          userId: Number(authenticatedClaims.sub),
          username: authenticatedClaims.email,
          action: 'YARD_RECEIVER_CREATED',
          resourceType: 'yard_receiver',
          resourceId: String(created.id),
          details: { name: created.name, roleLabel: created.roleLabel, active: created.active },
          ipAddress: clientAddress(request),
          userAgent: request.headers['user-agent'] || null,
        });
        return sendJson(response, 201, created);
      } catch (err) {
        await connection.rollback();
        throw err;
      } finally {
        connection.release();
      }
    }

    const yardReceiverId = pathname.match(/^\/api\/yard-cash-receivers\/(\d+)$/)?.[1];
    if (request.method === 'PUT' && yardReceiverId) {
      if (!requireRoleOrPermission(response, authenticatedClaims, ['admin'], 'users:manage')) return;
      const body = z.object({
        name: z.string().trim().min(2).max(200).optional(),
        roleLabel: z.string().trim().max(120).optional(),
        active: z.boolean().optional(),
      }).strict().parse(await readBody(request));

      const connection = await pool.getConnection();
      try {
        await connection.beginTransaction();
        await connection.execute("INSERT IGNORE INTO finance_state (id, version, payload) VALUES (2, 1, '[]')");
        const [rows] = await connection.query<RowDataPacket[]>(
          'SELECT payload FROM finance_state WHERE id = 2 LIMIT 1 FOR UPDATE'
        );
        const list = rows[0] ? parseYardReceiversPayload(rows[0].payload) : [];
        const idx = list.findIndex((item) => item.id === Number(yardReceiverId));
        if (idx === -1) {
          await connection.rollback();
          return sendJson(response, 404, { message: 'Empleado de yarda no encontrado' });
        }
        if (
          body.name !== undefined &&
          list.some((item, i) => i !== idx && item.name.toLowerCase() === body.name!.toLowerCase())
        ) {
          fail(409, 'Ya existe otro empleado de yarda con ese nombre.');
        }
        const updated: StoredYardReceiver = {
          ...list[idx],
          ...(body.name !== undefined ? { name: body.name } : {}),
          ...(body.roleLabel !== undefined ? { roleLabel: body.roleLabel || 'Personal de Yarda' } : {}),
          ...(body.active !== undefined ? { active: body.active } : {}),
          updatedAt: new Date().toISOString(),
        };
        const nextList = list.map((item, i) => (i === idx ? updated : item));
        await connection.execute(
          'UPDATE finance_state SET payload = ?, version = version + 1 WHERE id = 2',
          [JSON.stringify(nextList)]
        );
        await connection.commit();
        void recordAuditLog(pool, {
          userId: Number(authenticatedClaims.sub),
          username: authenticatedClaims.email,
          action: 'YARD_RECEIVER_UPDATED',
          resourceType: 'yard_receiver',
          resourceId: String(updated.id),
          details: { before: list[idx], after: updated },
          ipAddress: clientAddress(request),
          userAgent: request.headers['user-agent'] || null,
        });
        return sendJson(response, 200, updated);
      } catch (err) {
        await connection.rollback();
        throw err;
      } finally {
        connection.release();
      }
    }

    if (request.method === 'DELETE' && yardReceiverId) {
      if (!requireRoleOrPermission(response, authenticatedClaims, ['admin'], 'users:manage')) return;
      const connection = await pool.getConnection();
      try {
        await connection.beginTransaction();
        await connection.execute("INSERT IGNORE INTO finance_state (id, version, payload) VALUES (2, 1, '[]')");
        const [rows] = await connection.query<RowDataPacket[]>(
          'SELECT payload FROM finance_state WHERE id = 2 LIMIT 1 FOR UPDATE'
        );
        const list = rows[0] ? parseYardReceiversPayload(rows[0].payload) : [];
        const target = list.find((item) => item.id === Number(yardReceiverId));
        if (!target) {
          await connection.rollback();
          return sendJson(response, 404, { message: 'Empleado de yarda no encontrado' });
        }
        const nextList = list.filter((item) => item.id !== Number(yardReceiverId));
        await connection.execute(
          'UPDATE finance_state SET payload = ?, version = version + 1 WHERE id = 2',
          [JSON.stringify(nextList)]
        );
        await connection.commit();
        void recordAuditLog(pool, {
          userId: Number(authenticatedClaims.sub),
          username: authenticatedClaims.email,
          action: 'YARD_RECEIVER_DELETED',
          resourceType: 'yard_receiver',
          resourceId: String(yardReceiverId),
          details: { deleted: target },
          ipAddress: clientAddress(request),
          userAgent: request.headers['user-agent'] || null,
        });
        return sendJson(response, 200, { ok: true, id: Number(yardReceiverId) });
      } catch (err) {
        await connection.rollback();
        throw err;
      } finally {
        connection.release();
      }
    }

    // ==========================================
    // INVENTORY (HOLD & STOCK PARTS)
    // ==========================================
    if (request.method === 'GET' && pathname === '/api/inventory/export.csv') {
      if (!requireRole(response, effectiveInventoryClaims, 'admin', 'operator', 'inventory_portal')) return;
      const url = new URL(request.url || '/', 'http://localhost');
      const filters = z.object({
        query: z.string().max(500),
        type: z.enum(['all', 'Motor', 'Transmisión', 'Transfer Case', 'Diferencial']),
        status: z.enum(['all', 'disponible', 'reservado', 'vendido', 'en_revision']),
      }).parse({
        query: url.searchParams.get('query') || '',
        type: url.searchParams.get('type') || 'all',
        status: url.searchParams.get('status') || 'all',
      });
      const [rows] = await pool.query<RowDataPacket[]>('SELECT * FROM inventory_parts WHERE deleted_at IS NULL ORDER BY id');
      const parts = filterInventory(rows.map(mapInventoryPartRow), filters);
      response.writeHead(200, {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="inventario-${new Date().toISOString().slice(0, 10)}.csv"`,
        'Cache-Control': 'no-store',
      });
      response.end(inventoryCsv(parts, effectiveInventoryClaims?.role === 'admin'));
      return;
    }
    if (request.method === 'GET' && pathname === '/api/inventory') {
      if (!requireRole(response, effectiveInventoryClaims, ...INVENTORY_READ_ROLES)) return;
      const [rows] = await pool.query<RowDataPacket[]>(`
        SELECT * FROM inventory_parts
        WHERE deleted_at IS NULL
        ORDER BY created_at DESC
      `);
      return sendJson(response, 200, rows.map(row => inventoryForRole(row, effectiveInventoryClaims?.role)));
    }

    if (request.method === 'POST' && pathname === '/api/inventory') {
      if (!requireRole(response, effectiveInventoryClaims, 'admin', 'operator', 'vendedor_yarda', 'inventory_portal')) return;
      const payload = inventoryPartSchema.parse(await readBody(request));
      if (payload.cost !== undefined && !requireRole(response, effectiveInventoryClaims, 'admin')) return;
      const isSold = (payload.status || 'disponible').toLowerCase() === 'vendido';
      const soldAtValue = payload.soldAt !== undefined
        ? (payload.soldAt ? new Date(payload.soldAt) : null)
        : (isSold ? new Date() : null);
      
      const [result] = await pool.execute<ResultSetHeader>(`
        INSERT INTO inventory_parts (
          year, year_from, year_to, is_exact_year_only, brand, model, part_type, vin, pallet_number, engine_specs, status, notes, sold_at,price,cost
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,?,?)
      `, [
        payload.year,
        payload.yearFrom || null,
        payload.yearTo || null,
        payload.isExactYearOnly ? 1 : 0,
        payload.brand,
        payload.model || '',
        payload.partType || 'Motor',
        payload.vin || null,
        payload.palletNumber || null,
        payload.engineSpecs || null,
        payload.status || 'disponible',
        payload.notes || null,
        soldAtValue,
        payload.price ?? 0,
        payload.cost ?? 0,
      ]);

      const [createdRows] = await pool.query<RowDataPacket[]>('SELECT * FROM inventory_parts WHERE id = ?', [result.insertId]);
      broadcastRealtimeEvent('inventory:updated', { partId: result.insertId });
      return sendJson(response, 201, inventoryForRole(createdRows[0], effectiveInventoryClaims?.role));
    }

    const inventoryIdMatch = pathname.match(/^\/api\/inventory\/(\d+)$/);
    if (inventoryIdMatch && request.method === 'GET') {
      if (!requireRole(response, effectiveInventoryClaims, ...INVENTORY_READ_ROLES)) return;
      const partId = Number(inventoryIdMatch[1]);
      const [rows] = await pool.query<RowDataPacket[]>('SELECT * FROM inventory_parts WHERE id = ? AND deleted_at IS NULL', [partId]);
      if (rows.length === 0) return sendJson(response, 404, { message: 'Pieza de inventario no encontrada' });
      return sendJson(response, 200, inventoryForRole(rows[0], effectiveInventoryClaims?.role));
    }

    if (inventoryIdMatch && request.method === 'PUT') {
      if (!requireRole(response, effectiveInventoryClaims, 'admin', 'operator', 'vendedor_yarda', 'inventory_portal')) return;
      const partId = Number(inventoryIdMatch[1]);
      const payload = inventoryPartUpdateSchema.parse(await readBody(request));
      if (payload.cost !== undefined && !requireRole(response, effectiveInventoryClaims, 'admin')) return;
      const [linked] = await pool.query<RowDataPacket[]>(
        "SELECT id FROM orders WHERE inventory_part_id=? AND deleted_at IS NULL AND status NOT IN ('Cancelado','Reembolsado') LIMIT 1", [partId],
      );
      if (linked.length && (payload.status !== undefined || payload.soldAt !== undefined)) fail(409, 'El estado de esta pieza lo controla la orden vinculada');
      
      const updates: string[] = [];
      const values: any[] = [];
      
      if (payload.year !== undefined) { updates.push('year = ?'); values.push(payload.year); }
      if (payload.price !== undefined) { updates.push('price = ?'); values.push(payload.price); }
      if (payload.cost !== undefined) { updates.push('cost = ?'); values.push(payload.cost); }
      if (payload.yearFrom !== undefined) { updates.push('year_from = ?'); values.push(payload.yearFrom || null); }
      if (payload.yearTo !== undefined) { updates.push('year_to = ?'); values.push(payload.yearTo || null); }
      if (payload.isExactYearOnly !== undefined) { updates.push('is_exact_year_only = ?'); values.push(payload.isExactYearOnly ? 1 : 0); }
      if (payload.brand !== undefined) { updates.push('brand = ?'); values.push(payload.brand); }
      if (payload.model !== undefined) { updates.push('model = ?'); values.push(payload.model); }
      if (payload.partType !== undefined) { updates.push('part_type = ?'); values.push(payload.partType); }
      if (payload.vin !== undefined) { updates.push('vin = ?'); values.push(payload.vin); }
      if (payload.palletNumber !== undefined) { updates.push('pallet_number = ?'); values.push(payload.palletNumber); }
      if (payload.engineSpecs !== undefined) { updates.push('engine_specs = ?'); values.push(payload.engineSpecs); }
      if (payload.status !== undefined) { updates.push('status = ?'); values.push(payload.status); }
      if (payload.soldAt !== undefined) {
        updates.push('sold_at = ?');
        values.push(payload.soldAt ? new Date(payload.soldAt) : null);
      } else if (payload.status !== undefined) {
        if (payload.status.toLowerCase() === 'vendido') {
          updates.push('sold_at = IFNULL(sold_at, CURRENT_TIMESTAMP)');
        } else if (payload.status.toLowerCase() === 'disponible') {
          updates.push('sold_at = NULL');
        }
      }
      if (payload.notes !== undefined) { updates.push('notes = ?'); values.push(payload.notes); }
      
      if (updates.length > 0) {
        updates.push('updated_at = CURRENT_TIMESTAMP');
        values.push(partId);
        const [result] = await pool.execute<ResultSetHeader>(
          `UPDATE inventory_parts SET ${updates.join(', ')} WHERE id = ? AND deleted_at IS NULL`,
          values
        );
        if (result.affectedRows === 0) return sendJson(response, 404, { message: 'Pieza de inventario no encontrada' });
      }

      const [updatedRows] = await pool.query<RowDataPacket[]>('SELECT * FROM inventory_parts WHERE id = ?', [partId]);
      broadcastRealtimeEvent('inventory:updated', { partId });
      return sendJson(response, 200, inventoryForRole(updatedRows[0], effectiveInventoryClaims?.role));
    }

    if (inventoryIdMatch && request.method === 'DELETE') {
      if (!requireRole(response, effectiveInventoryClaims, 'admin')) return;
      const partId = Number(inventoryIdMatch[1]);
      const [result] = await pool.execute<ResultSetHeader>(
        "UPDATE inventory_parts SET deleted_at=CURRENT_TIMESTAMP WHERE id=? AND deleted_at IS NULL AND NOT EXISTS (SELECT 1 FROM orders WHERE inventory_part_id=inventory_parts.id AND deleted_at IS NULL AND status NOT IN ('Cancelado','Reembolsado'))",
        [partId]
      );
      if (result.affectedRows === 0) return sendJson(response, 409, { message: 'La pieza no existe o está vinculada a una orden activa' });
      broadcastRealtimeEvent('inventory:updated', { partId });
      return sendJson(response, 200, { ok: true, id: partId });
    }

    if (request.method === 'GET' && pathname === '/api/activities') {
      if (!requireRole(response, authenticatedClaims, 'admin', 'operator')) return;
      const [rows] = await pool.query<RowDataPacket[]>(`
        SELECT so.id, so.status, so.description, so.created_at, o.order_code
        FROM status_orders so
        LEFT JOIN orders o ON o.id = so.order_id
        ORDER BY so.created_at DESC LIMIT 20
      `);
      return sendJson(response, 200, rows.map((row) => ({
        id: `activity-${row.id}`,
        title: `${row.order_code || 'Orden'}: ${row.status}`,
        description: row.description || 'Actualización registrada en la orden.',
        timeAgo: new Date(row.created_at).toLocaleString('es-MX', { dateStyle: 'medium', timeStyle: 'short' }),
        type: String(row.status).toLowerCase().includes('reclamo') ? 'alert' : 'status_change',
        icon: String(row.status).toLowerCase().includes('reclamo') ? 'error' : 'sync',
        orderCode: row.order_code || '',
      })));
    }

    // ==========================================
    // BACKUPS DOWNLOAD (PUBLIC SECURE ACCESS FOR WHATSAPP NOTIFICATIONS)
    // ==========================================
    const isBackupDownloadRoute =
      (request.method === 'GET' || request.method === 'HEAD') &&
      (pathname.startsWith('/api/uploads/backups/') || pathname.startsWith('/uploads/backups/'));

    if (isBackupDownloadRoute) {
      if (!requireRole(response, authenticatedClaims, 'admin')) return;
      const rawFilename = pathname.replace(/^(\/api)?\/uploads\/backups\//, '');
      const filename = path.basename(decodeURIComponent(rawFilename));
      if (!/^[a-zA-Z0-9_.-]+\.sql(?:\.gz)?$/.test(filename)) {
        return sendJson(response, 400, { message: 'Formato de archivo de respaldo inválido' });
      }

      let filePath = path.resolve(process.cwd(), 'backups', filename);
      if (!existsSync(filePath)) {
        filePath = path.resolve(process.cwd(), 'uploads', 'backups', filename);
      }

      if (!existsSync(filePath)) {
        // Si no está en disco (ej. contenedor Docker recreado), reconstruir desde la base de datos
        const reconstructedPath = await ensureBackupFileOnDisk(filename);
        if (reconstructedPath && existsSync(reconstructedPath)) {
          filePath = reconstructedPath;
        } else {
          return sendJson(response, 404, { message: 'Archivo de respaldo no encontrado o expirado' });
        }
      }

      const stat = statSync(filePath);
      const isGz = filename.endsWith('.gz');

      response.writeHead(200, {
        'Content-Type': isGz ? 'application/gzip' : 'application/sql; charset=utf-8',
        'Content-Disposition': `attachment; filename="${filename}"`,
        'Content-Length': stat.size,
        'Cache-Control': 'private, no-cache, no-store, must-revalidate',
      });
      if (request.method === 'HEAD') {
        response.end();
        return;
      }
      createReadStream(filePath).pipe(response);
      return;
    }

    // ==========================================
    // MEDIA TEMPORAL PARA WASENDER (ENLACES FIRMADOS)
    // ==========================================
    if (['GET', 'HEAD'].includes(request.method || '') && pathname.startsWith('/media/patio/')) {
      const retryAfter = rateLimit(`media-patio:${ipAddress}`, 120, 60_000);
      if (retryAfter) {
        response.setHeader('Retry-After', String(retryAfter));
        return sendJson(response, 429, { message: 'Demasiadas solicitudes. Espera antes de volver a intentar.' });
      }
      const filename = verifyPatioMediaToken(pathname.slice('/media/patio/'.length));
      if (!filename) return sendJson(response, 403, { message: 'Enlace no válido o expirado' });
      const mediaExt = path.extname(filename).toLowerCase();
      const mediaTypes: Record<string, string> = {
        '.jpg': 'image/jpeg',
        '.jpeg': 'image/jpeg',
        '.png': 'image/png',
        '.webp': 'image/webp',
        '.gif': 'image/gif',
      };
      const mediaContentType = mediaTypes[mediaExt];
      if (!mediaContentType) return sendJson(response, 404, { message: 'Archivo no encontrado' });
      let mediaRow: RowDataPacket | undefined;
      try {
        const [rows] = await pool.query<RowDataPacket[]>(
          'SELECT filename,storage_provider,storage_key FROM uploaded_files WHERE filename=? LIMIT 1',
          [filename],
        );
        mediaRow = rows[0];
      } catch {
        mediaRow = undefined;
      }
      const mediaHeaders: Record<string, string> = {
        'Content-Type': mediaContentType,
        'Cache-Control': 'private, max-age=3600',
        'X-Content-Type-Options': 'nosniff',
        'Content-Disposition': `inline; filename="${filename.replace(/"/g, '')}"`,
      };
      if (mediaRow?.storage_provider === 'r2' && mediaRow?.storage_key) {
        const r2Config = await readR2Settings(pool);
        if (!r2Config.endpoint || !r2Config.bucket || !r2Config.accessKeyId || !r2Config.secretAccessKey) {
          return sendJson(response, 503, { message: 'Archivo temporalmente no disponible' });
        }
        const r2Object = await getR2Object(r2Config, String(mediaRow.storage_key));
        if (!r2Object) return sendJson(response, 404, { message: 'Archivo no encontrado' });
        mediaHeaders['Content-Length'] = String(r2Object.contentLength);
        if (r2Object.etag) mediaHeaders['ETag'] = r2Object.etag;
        response.writeHead(200, mediaHeaders);
        if (request.method === 'HEAD') return response.end();
        return response.end(r2Object.body);
      }
      const mediaFilePath = path.resolve(process.cwd(), 'uploads', filename);
      if (!existsSync(mediaFilePath)) return sendJson(response, 404, { message: 'Archivo no encontrado' });
      response.writeHead(200, mediaHeaders);
      if (request.method === 'HEAD') return response.end();
      createReadStream(mediaFilePath).pipe(response);
      return;
    }

    // ==========================================
    // UPLOADS & FILE SERVING (Local + Cloudflare R2)
    // ==========================================
    if (['GET', 'HEAD'].includes(request.method || '') && pathname.startsWith('/uploads/')) {
      const filename = path.basename(pathname);
      const ext = path.extname(filename).toLowerCase();
      const isImage = ['.jpg', '.jpeg', '.png', '.webp', '.gif'].includes(ext);
      const isAudio = ['.mp3', '.m4a', '.aac', '.ogg', '.oga', '.wav', '.webm'].includes(ext);

      let fileMetaRows: RowDataPacket[] = [];
      try {
        const [rows] = await pool.query<RowDataPacket[]>(
          `SELECT f.filename, f.content_type, f.storage_provider, f.storage_key, f.order_id,
            o.user_id, o.status, o.delivered_at,
            (SELECT MIN(created_at) FROM status_orders WHERE order_id=o.id AND LOWER(status)='entregado') AS delivery_log_at,
            (SELECT advisor_id FROM order_followup_assignments WHERE order_id=o.id) AS followup_user_id
            FROM uploaded_files f LEFT JOIN orders o ON o.id=f.order_id WHERE f.filename=?`,
          [filename],
        );
        fileMetaRows = rows;
      } catch {
        // Fallback si aún no existe columna storage_provider/storage_key
        const [rows] = await pool.query<RowDataPacket[]>(
          `SELECT f.filename, f.content_type, f.order_id,
            o.user_id, o.status, o.delivered_at,
            (SELECT MIN(created_at) FROM status_orders WHERE order_id=o.id AND LOWER(status)='entregado') AS delivery_log_at,
            (SELECT advisor_id FROM order_followup_assignments WHERE order_id=o.id) AS followup_user_id
            FROM uploaded_files f LEFT JOIN orders o ON o.id=f.order_id WHERE f.filename=?`,
          [filename],
        );
        fileMetaRows = rows;
      }

      const fileRow = fileMetaRows[0];
      const attachedOrder = fileRow?.order_id ? fileRow : undefined;

      // Sensitive non-image files (e.g. PDFs, documents) require order access; images follow role scope
      if (!isImage) {
        if (attachedOrder && !roleIs(authenticatedClaims, 'admin')) {
          assertPaymentAccess(attachedOrder, authenticatedClaims!, true);
        }
      } else if (attachedOrder && !canReadOrderUpload(authenticatedClaims, attachedOrder.status)) {
        return sendJson(response, 403, { message: 'No tienes permisos para consultar este archivo' });
      }

      const mimeTypes: Record<string, string> = {
        '.jpg': 'image/jpeg',
        '.jpeg': 'image/jpeg',
        '.png': 'image/png',
        '.webp': 'image/webp',
        '.gif': 'image/gif',
        '.pdf': 'application/pdf',
        '.txt': 'text/plain',
        '.csv': 'text/csv',
        '.mp3': 'audio/mpeg',
        '.m4a': 'audio/mp4',
        '.aac': 'audio/aac',
        '.ogg': 'audio/ogg',
        '.oga': 'audio/ogg',
        '.wav': 'audio/wav',
        '.webm': 'audio/webm',
      };
      const resolvedMime = mimeTypes[ext] || String(fileRow?.content_type || 'application/octet-stream');

      // Serve directly from Cloudflare R2 when stored in cloud
      if (fileRow?.storage_provider === 'r2' && fileRow?.storage_key) {
        const r2Config = await readR2Settings(pool);
        if (!r2Config.endpoint || !r2Config.bucket || !r2Config.accessKeyId || !r2Config.secretAccessKey) {
          return sendJson(response, 503, { message: 'Cloudflare R2 no tiene credenciales configuradas para entregar este archivo.' });
        }
        const r2Object = await getR2Object(r2Config, String(fileRow.storage_key));
        if (!r2Object) {
          return sendJson(response, 404, { message: 'Archivo no encontrado en Cloudflare R2' });
        }
        const headers: Record<string, string> = {
          'Content-Type': resolvedMime || r2Object.contentType,
          'Content-Length': String(r2Object.contentLength),
          'Cache-Control': isImage ? 'private, max-age=86400' : 'private, no-store',
          'X-Content-Type-Options': 'nosniff',
          'Content-Disposition': `${isImage || isAudio ? 'inline' : 'attachment'}; filename="${filename.replace(/"/g, '')}"`,
        };
        if (r2Object.etag) headers['ETag'] = r2Object.etag;
        response.writeHead(200, headers);
        if (request.method === 'HEAD') {
          response.end();
          return;
        }
        response.end(r2Object.body);
        return;
      }

      const filePath = path.resolve(process.cwd(), 'uploads', filename);
      if (!existsSync(filePath)) {
        return sendJson(response, 404, { message: 'Archivo no encontrado' });
      }
      response.writeHead(200, {
        'Content-Type': resolvedMime,
        'Cache-Control': isImage ? 'private, max-age=86400' : 'private, no-store',
        'X-Content-Type-Options': 'nosniff',
        'Content-Disposition': `${isImage || isAudio ? 'inline' : 'attachment'}; filename="${filename.replace(/"/g, '')}"`,
      });
      if (request.method === 'HEAD') {
        response.end();
        return;
      }
      createReadStream(filePath).pipe(response);
      return;
    }

    if (request.method === 'POST' && pathname === '/api/upload') {
      if (!requireRole(response, authenticatedClaims, 'admin', 'operator', 'vendedor_yarda')) return;
      const data = uploadPayloadSchema.parse(await readBody(request, 15 * 1024 * 1024));
      let attachedOrderCode: string | null = null;
      if (data.orderId) {
        const [orders] = await pool.query<RowDataPacket[]>(`SELECT o.order_code,o.user_id,o.status,o.delivered_at,
          (SELECT MIN(created_at) FROM status_orders WHERE order_id=o.id AND LOWER(status)='entregado') AS delivery_log_at,
          (SELECT advisor_id FROM order_followup_assignments WHERE order_id=o.id) AS followup_user_id
          FROM orders o WHERE o.id=? AND o.deleted_at IS NULL`, [data.orderId]);
        if (!orders[0]) return sendJson(response, 404, { message: 'Orden no encontrada' });
        if (authenticatedClaims?.role === 'vendedor_yarda') {
          if (!canUploadYardPhotos(authenticatedClaims, data.subfolder, orders[0].status)) {
            return sendJson(response, 403, { message: 'El operador de yarda solo puede subir fotos de patio a órdenes activas de su bandeja.' });
          }
        } else {
          assertPaymentAccess(orders[0], authenticatedClaims!, true);
        }
        attachedOrderCode = orders[0].order_code ? String(orders[0].order_code) : null;
      } else if (authenticatedClaims?.role === 'vendedor_yarda') {
        return sendJson(response, 403, { message: 'Selecciona una orden asignada para adjuntar el comprobante.' });
      }
      const buffer = Buffer.from(data.base64.replace(/^data:.*?;base64,/, ''), 'base64');
      if (buffer.length > 10 * 1024 * 1024) {
        return sendJson(response, 400, { message: 'El archivo excede el límite máximo de 10MB' });
      }

      const ext = path.extname(data.filename).toLowerCase();
      const allowedExts = MIME_EXTENSION_MAP[data.contentType];
      if (!allowedExts || !allowedExts.includes(ext)) {
        return sendJson(response, 400, {
          message: `La extensión "${ext || 'ninguna'}" no coincide con el tipo de contenido (${data.contentType})`,
        });
      }

      // Block dangerous secondary extensions (e.g., shell.php.png, malware.exe.jpg)
      const baseNameWithoutExt = path.basename(data.filename, ext);
      if (/\.(php|phtml|exe|sh|bat|cmd|js|vbs|jar|py|cgi|pl|dll|so)$/i.test(baseNameWithoutExt)) {
        return sendJson(response, 400, {
          message: 'El archivo contiene una extensión secundaria no permitida por seguridad',
        });
      }

      if (!validateFileMagicBytes(buffer, data.contentType)) {
        return sendJson(response, 400, {
          message: 'El contenido binario del archivo no coincide con su tipo de contenido declarado',
        });
      }

      const safeBaseName = path.basename(data.filename).replace(/[^a-zA-Z0-9._-]/g, '_');
      const uniqueName = `${Date.now()}-${crypto.randomBytes(16).toString('hex')}-${safeBaseName.slice(-180)}`;
      const uploaderUserId = resolveClaimStorageUserId(authenticatedClaims);

      const r2Config = await readR2Settings(pool);
      if (isR2Ready(r2Config)) {
        // Carpeta con el número de orden del cliente dentro del bucket Cloudflare R2 (sin ocupar disco local)
        const storageKey = buildR2OrderObjectKey({
          orderCode: attachedOrderCode,
          orderId: data.orderId,
          filename: uniqueName,
          prefix: r2Config.prefix,
          subfolder: data.subfolder,
        });
        let uploadedDirectlyToR2 = false;
        try {
          await putR2Object(r2Config, storageKey, buffer, data.contentType);
          uploadedDirectlyToR2 = true;
        } catch (r2Err) {
          console.warn(
            `[Upload] Fallo temporal subiendo directo a R2 (${storageKey}); guardando localmente para sincronización automática:`,
            r2Err instanceof Error ? r2Err.message : r2Err,
          );
        }

        if (uploadedDirectlyToR2) {
          try {
            await pool.execute(
              'INSERT INTO uploaded_files (filename,original_name,content_type,size_bytes,user_id,order_id,storage_provider,storage_key) VALUES (?,?,?,?,?,?,?,?)',
              [uniqueName, data.filename, data.contentType, buffer.length, uploaderUserId, data.orderId || null, 'r2', storageKey],
            );
          } catch (error) {
            await deleteR2Object(r2Config, storageKey).catch(() => {});
            throw error;
          }

          return sendJson(response, 201, {
            ok: true,
            url: `/uploads/${uniqueName}`,
            filename: uniqueName,
            size: buffer.length,
            contentType: data.contentType,
            storageProvider: 'r2',
            storageKey,
          });
        }

        // Respaldo temporal en disco + auto-sync en 10s si R2 tuvo un microcorte
        setTimeout(() => {
          void runR2AutoSyncTick(pool);
        }, 10_000).unref?.();
      }

      const uploadDir = path.resolve(process.cwd(), 'uploads');
      await fs.mkdir(uploadDir, { recursive: true });
      const targetPath = path.join(uploadDir, uniqueName);
      await fs.writeFile(targetPath, buffer, { mode: 0o600, flag: 'wx' });
      try {
        await pool.execute(
          'INSERT INTO uploaded_files (filename,original_name,content_type,size_bytes,user_id,order_id) VALUES (?,?,?,?,?,?)',
          [uniqueName, data.filename, data.contentType, buffer.length, uploaderUserId, data.orderId || null],
        );
      } catch (error) {
        await fs.unlink(targetPath);
        throw error;
      }

      return sendJson(response, 201, {
        ok: true,
        url: `/uploads/${uniqueName}`,
        filename: uniqueName,
        size: buffer.length,
        contentType: data.contentType,
        storageProvider: 'local',
      });
    }

    // ==========================================
    // CLOUDFLARE R2 STORAGE CONFIGURATION (ADMIN)
    // ==========================================
    if (request.method === 'GET' && pathname === '/api/storage/r2') {
      if (!requireRole(response, authenticatedClaims, 'admin')) return;
      const status = await getPublicR2Status(pool);
      return sendJson(response, 200, status);
    }

    if (request.method === 'PUT' && pathname === '/api/storage/r2') {
      if (!requireRole(response, authenticatedClaims, 'admin')) return;
      const body = await readBody(request);
      const parsed = z.object({
        enabled: z.boolean().optional(),
        endpoint: z.string().max(400).optional(),
        bucket: z.string().max(120).optional(),
        accessKeyId: z.string().max(200).optional(),
        secretAccessKey: z.string().max(300).optional(),
        prefix: z.string().max(120).optional(),
      }).parse(body);

      const saved = await saveR2Settings(pool, parsed);
      await recordAuditLog(pool, {
        userId: authenticatedClaims?.sub ? Number(authenticatedClaims.sub) : null,
        action: 'R2_STORAGE_SETTINGS_UPDATED',
        resourceType: 'system',
        details: {
          enabled: saved.enabled,
          bucket: saved.bucket,
          endpoint: saved.endpoint,
          prefix: saved.prefix,
        },
        ipAddress,
      }).catch(() => {});

      const status = await getPublicR2Status(pool);
      return sendJson(response, 200, { ok: true, status });
    }

    if (request.method === 'POST' && pathname === '/api/storage/r2/test') {
      if (!requireRole(response, authenticatedClaims, 'admin')) return;
      const body = await readBody(request).catch(() => ({}));
      const parsed = z.object({
        endpoint: z.string().max(400).optional(),
        bucket: z.string().max(120).optional(),
        accessKeyId: z.string().max(200).optional(),
        secretAccessKey: z.string().max(300).optional(),
        prefix: z.string().max(120).optional(),
      }).parse(body || {});

      const current = await readR2Settings(pool);
      const testBucket = (parsed.bucket?.trim() || current.bucket || 'archivos-rsy').trim();
      const testConfig = {
        ...current,
        enabled: true,
        bucket: testBucket,
        endpoint: normalizeR2Endpoint(parsed.endpoint?.trim() || current.endpoint, testBucket),
        accessKeyId: parsed.accessKeyId?.trim() || current.accessKeyId,
        secretAccessKey: parsed.secretAccessKey?.trim() || current.secretAccessKey,
        prefix: parsed.prefix !== undefined ? parsed.prefix.trim() : current.prefix,
      };

      const result = await testR2Connection(testConfig);
      return sendJson(response, 200, {
        ok: true,
        message: `Conexión verificada con bucket "${result.bucket}" (${result.latencyMs} ms · subida, lectura y limpieza OK).`,
        ...result,
      });
    }

    if (request.method === 'POST' && pathname === '/api/storage/r2/migrate') {
      if (!requireRole(response, authenticatedClaims, 'admin')) return;
      const body = await readBody(request).catch(() => ({}));
      const parsed = z.object({
        dryRun: z.boolean().optional(),
        deleteLocal: z.boolean().optional(),
        batchSize: z.coerce.number().int().min(1).max(500).optional(),
      }).parse(body || {});

      const migration = await migrateLocalUploadsToR2(pool, {
        dryRun: parsed.dryRun ?? false,
        deleteLocal: parsed.deleteLocal ?? true,
        batchSize: parsed.batchSize ?? 100,
        triggeredByUserId: authenticatedClaims?.sub ? Number(authenticatedClaims.sub) : null,
      });

      if (!migration.dryRun) {
        await recordAuditLog(pool, {
          userId: authenticatedClaims?.sub ? Number(authenticatedClaims.sub) : null,
          action: 'R2_STORAGE_MIGRATION_RUN',
          resourceType: 'system',
          details: {
            bucket: migration.bucket,
            deleteLocal: migration.deleteLocal,
            migratedCount: migration.migratedCount,
            migratedBytes: migration.migratedBytes,
            deletedLocalCount: migration.deletedLocalCount,
            missingOnDiskCount: migration.missingOnDiskCount,
            failedCount: migration.failedCount,
            remainingPendingCount: migration.remainingPendingCount,
            foldersCount: migration.foldersTouched.length,
          },
          ipAddress,
        }).catch(() => {});
      }

      const status = await getPublicR2Status(pool);
      return sendJson(response, 200, { ok: migration.ok, migration, status });
    }

    if (request.method === 'GET' && pathname === '/api/storage/r2/job') {
      if (!requireRole(response, authenticatedClaims, 'admin')) return;
      const status = await getPublicR2Status(pool);
      return sendJson(response, 200, { job: getR2JobState(), status });
    }

    if (request.method === 'POST' && pathname === '/api/storage/r2/job/start') {
      if (!requireRole(response, authenticatedClaims, 'admin')) return;
      const body = await readBody(request).catch(() => ({}));
      const parsed = z.object({
        mode: z.enum(['sync', 'verify_and_purge', 'resync_yard']),
        deleteLocal: z.boolean().optional(),
      }).parse(body || {});

      const actorId = authenticatedClaims?.sub ? Number(authenticatedClaims.sub) : null;
      const job = await startR2BackgroundJob(pool, {
        mode: parsed.mode,
        deleteLocal: parsed.deleteLocal ?? false,
        triggeredByUserId: actorId,
        onFinished: async (finalState) => {
          await recordAuditLog(pool, {
            userId: actorId,
            action: finalState.mode === 'verify_and_purge'
              ? 'R2_STORAGE_LOCAL_PURGE_RUN'
              : finalState.mode === 'resync_yard'
                ? 'R2_STORAGE_YARD_RESYNC_RUN'
                : 'R2_STORAGE_MIGRATION_RUN',
            resourceType: 'system',
            details: {
              jobId: finalState.jobId,
              mode: finalState.mode,
              status: finalState.status,
              bucket: finalState.bucket,
              totalCount: finalState.totalCount,
              processedCount: finalState.processedCount,
              succeededCount: finalState.succeededCount,
              succeededBytes: finalState.succeededBytes,
              deletedLocalCount: finalState.deletedLocalCount,
              freedBytes: finalState.freedBytes,
              missingOnDiskCount: finalState.missingOnDiskCount,
              missingInR2Count: finalState.missingInR2Count,
              failedCount: finalState.failedCount,
            },
            ipAddress,
          }).catch(() => {});
        },
      });

      const status = await getPublicR2Status(pool);
      return sendJson(response, 202, { ok: true, job, status });
    }

    if (request.method === 'POST' && pathname === '/api/storage/r2/job/pause') {
      if (!requireRole(response, authenticatedClaims, 'admin')) return;
      const job = pauseR2Job();
      return sendJson(response, 200, { ok: true, job });
    }

    // ==========================================
    // GOOGLE SHEETS PAYROLL SYNC CONFIGURATION (ADMIN)
    // ==========================================
    if (request.method === 'GET' && pathname === '/api/integrations/google-sheets') {
      if (!requireRole(response, authenticatedClaims, 'admin')) return;
      const status = await getGoogleSheetsPublicStatus(pool);
      return sendJson(response, 200, status);
    }

    if (request.method === 'PUT' && pathname === '/api/integrations/google-sheets') {
      if (!requireRole(response, authenticatedClaims, 'admin')) return;
      const body = await readBody(request);
      const parsed = z.object({
        enabled: z.boolean().optional(),
        spreadsheetId: z.string().max(400).optional(),
        rotateToken: z.boolean().optional(),
      }).parse(body);
      const { config, generatedToken } = await saveGoogleSheetsSettings(
        pool,
        parsed,
        authenticatedClaims?.sub ? Number(authenticatedClaims.sub) : null,
      );
      await recordAuditLog(pool, {
        userId: authenticatedClaims?.sub ? Number(authenticatedClaims.sub) : null,
        action: 'GOOGLE_SHEETS_SETTINGS_UPDATED',
        resourceType: 'system',
        details: {
          enabled: config.enabled,
          spreadsheetId: config.spreadsheetId,
          tokenRotated: Boolean(generatedToken),
        },
        ipAddress,
      }).catch(() => {});
      const status = await getGoogleSheetsPublicStatus(pool);
      return sendJson(response, 200, {
        ok: true,
        status,
        ...(generatedToken ? { token: generatedToken } : {}),
      });
    }

    if (request.method === 'GET' && pathname === '/api/storage/uploads-backup.zip') {
      if (!requireRole(response, authenticatedClaims, 'admin')) return;
      request.setTimeout(300_000);
      const parsedUrl = new URL(request.url || '/', 'http://localhost');
      const sourceParam = parsedUrl.searchParams.get('source') === 'all' ? 'all' : 'local';
      const previewList = await collectUploadsForBackup(pool, { source: sourceParam });
      if (previewList.length === 0) {
        return sendJson(response, 404, {
          message: sourceParam === 'all'
            ? 'No hay archivos disponibles ni en el VPS ni en Cloudflare R2 para respaldar.'
            : 'No hay archivos físicos en el disco local del VPS para respaldar.',
        });
      }

      const summary = await handleUploadsBackupDownload(pool, response, sourceParam);
      await recordAuditLog(pool, {
        userId: authenticatedClaims?.sub ? Number(authenticatedClaims.sub) : null,
        action: 'STORAGE_IMAGES_BACKUP_DOWNLOADED',
        resourceType: 'system',
        details: { ...summary },
        ipAddress,
      }).catch(() => {});
      return;
    }

    // ==========================================
    // WASENDER / WHATSAPP DISPATCH & STATUS
    // ==========================================
    if (request.method === 'GET' && pathname === '/api/wasender/status') {
      if (!requireRole(response, authenticatedClaims, 'admin', 'operator')) return;
      let verifiedAt: string | null = null;
      try {
        const [verificationRows] = await pool.query<RowDataPacket[]>(
          "SELECT created_at FROM audit_logs WHERE action = 'WASENDER_TEST_PING' ORDER BY created_at DESC LIMIT 1"
        );
        const createdAt = verificationRows[0]?.created_at;
        verifiedAt = createdAt ? new Date(createdAt).toISOString() : null;
      } catch (error) {
        console.error('[Wasender] No se pudo leer la última verificación:', error);
      }
      return sendJson(response, 200, {
        configured: wasender.configured,
        isTestMode: wasender.isTestMode,
        designatedTestPhone: wasender.designatedTestPhone,
        sessionName: process.env.WASENDER_SESSION_NAME || null,
        connectedPhone: process.env.WASENDER_CONNECTED_PHONE || null,
        businessName: process.env.BUSINESS_NAME || null,
        verifiedAt,
        service: 'WasenderAPI (wasenderapi.com)',
      });
    }

    if (request.method === 'POST' && pathname === '/api/wasender/test-ping') {
      if (!requireRole(response, authenticatedClaims, 'admin', 'operator')) return;
      const retryAfter = rateLimit(`wasender:test-ping:${authenticatedClaims?.sub ?? clientAddress(request)}`, 3, 60_000);
      if (retryAfter) {
        response.setHeader('Retry-After', retryAfter);
        return sendJson(response, 429, { message: 'Demasiadas pruebas de conexión. Espera un minuto antes de reintentar.' });
      }
      const body = z.object({
        message: z.string().trim().min(1).max(5000).optional(),
        phone: z.string().trim().regex(/^\+?[\d ()-]{7,40}$/).optional(),
      }).parse(await readBody(request));
      const requestedPhone = body.phone;
      const designatedPhone = wasender.designatedTestPhone;
      const isAdmin = String(authenticatedClaims?.role || '').toLowerCase() === 'admin';
      const digits = (value: string) => value.replace(/\D/g, '');
      if (!isAdmin) {
        if (!designatedPhone) {
          return sendJson(response, 403, {
            message: 'El teléfono de prueba no está configurado. Solo un administrador puede enviar la prueba a otro número.',
          });
        }
        if (requestedPhone && digits(requestedPhone) !== digits(designatedPhone)) {
          return sendJson(response, 403, {
            message: 'Solo un administrador puede enviar pruebas a un número distinto al teléfono de prueba configurado.',
          });
        }
      }
      const targetPhone = isAdmin ? requestedPhone || designatedPhone : designatedPhone;
      if (!targetPhone) return sendJson(response, 400, { message: 'Indica un telefono de prueba' });
      const nowStr = new Date().toLocaleTimeString('es-VE', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
      let testText = body.message;
      if (!testText) {
        let operatorName = String(authenticatedClaims?.name || '').trim();
        if (!operatorName && authenticatedClaims?.sub) {
          const [operatorRows] = await pool.query<RowDataPacket[]>('SELECT name FROM users WHERE id = ? LIMIT 1', [authenticatedClaims.sub]);
          operatorName = String(operatorRows[0]?.name || '').trim();
        }
        testText = buildWasenderTestMessage({
          timeLabel: nowStr,
          operatorName,
          sessionName: process.env.WASENDER_SESSION_NAME,
          connectedPhone: process.env.WASENDER_CONNECTED_PHONE,
        });
      }

      try {
        const res = await wasender.sendText({ to: targetPhone, text: testText });
        const maskedRecipient = (() => {
          const onlyDigits = String(res.recipientUsed || targetPhone).replace(/\D/g, '');
          return onlyDigits.length <= 4 ? '••••' : `••••${onlyDigits.slice(-4)}`;
        })();
        void recordAuditLog(pool, {
          userId: authenticatedClaims?.sub ? Number(authenticatedClaims.sub) : undefined,
          username: authenticatedClaims?.email,
          action: 'WASENDER_TEST_PING',
          resourceType: 'wasender',
          details: {
            recipient: maskedRecipient,
            requestedCustomPhone: Boolean(requestedPhone),
            isTestRedirect: res.isTestRedirect,
          },
          ipAddress: clientAddress(request),
          userAgent: request.headers['user-agent'] || null,
        });
        return sendJson(response, 200, {
          ok: true,
          dispatched: true,
          recipientMasked: maskedRecipient,
          isTestRedirect: res.isTestRedirect,
          verifiedAt: new Date().toISOString(),
          message: 'Mensaje de prueba transmitido con éxito a WhatsApp',
        });
      } catch (error) {
        return sendJson(response, 400, {
          ok: false,
          dispatched: false,
          error: error instanceof Error ? error.message : 'Error al enviar mensaje vía Wasender',
        });
      }
    }

    if (request.method === 'POST' && pathname === '/api/wasender/send') {
      if (!requireRole(response, authenticatedClaims, 'admin', 'operator')) return;
      const data = wasenderDispatchSchema.parse(await readBody(request));

      let result: any = { ok: true };
      if (wasender.configured) {
        try {
          let wasenderRes;
          if (data.mediaUrl && data.mediaType === 'image') {
            wasenderRes = await wasender.sendImage({ to: data.phone, url: data.mediaUrl, caption: data.message });
          } else if (data.mediaUrl && data.mediaType === 'file') {
            wasenderRes = await wasender.sendFile({ to: data.phone, url: data.mediaUrl, caption: data.message });
          } else {
            wasenderRes = await wasender.sendText({ to: data.phone, text: data.message });
          }
          result.dispatched = true;
          result.recipientUsed = wasenderRes.recipientUsed;
          result.originalRecipient = wasenderRes.originalRecipient;
          result.isTestRedirect = wasenderRes.isTestRedirect;
          result.data = wasenderRes.data;
        } catch (error) {
          result.dispatched = false;
          result.warning = error instanceof Error ? error.message : 'Error al contactar Wasender';
        }
      } else {
        result.dispatched = false;
        result.simulated = true;
        result.whatsappUrl = `https://api.whatsapp.com/send?phone=${encodeURIComponent(data.phone.replace(/[^0-9+]/g, ''))}&text=${encodeURIComponent(data.message)}`;
      }

      if (data.orderId) {
        try {
          await pool.execute(
            `INSERT INTO call_register (order_id, caller_phone, attended_by, conversation_summary, whatsapp_dispatched, whatsapp_message)
             VALUES (?, ?, ?, ?, ?, ?)`,
            [
              data.orderId,
              data.phone,
              authenticatedClaims?.name || 'Sistema Radar',
              'Mensaje de WhatsApp despachado vía Wasender',
              result.dispatched ? 1 : 0,
              data.message,
            ]
          );
        } catch (e) {
          console.error('Error al registrar llamada/mensaje en call_register:', e);
        }
      }

      return sendJson(response, 200, result);
    }

    // ==========================================
    // NOTIFICATION CONFIGURATION & MULTICAST
    // ==========================================
    if (request.method === 'GET' && pathname === '/api/wasender/notifications/config') {
      if (!requireRole(response, authenticatedClaims, 'admin', 'operator')) return;
      const config = await getNotificationConfig(pool, wasender);
      return sendJson(response, 200, config);
    }

    if (request.method === 'PUT' && pathname === '/api/wasender/notifications/config') {
      if (!requireRole(response, authenticatedClaims, 'admin')) return;
      const data = notificationConfigUpdateSchema.parse(await readBody(request));
      await updateNotificationChannels(pool, data.channels as any);
      const updatedConfig = await getNotificationConfig(pool, wasender);
      return sendJson(response, 200, {
        ok: true,
        message: 'Configuración de canales de notificación actualizada con éxito',
        config: updatedConfig,
      });
    }

    if (request.method === 'POST' && pathname === '/api/wasender/notifications/external-contacts') {
      if (!requireRole(response, authenticatedClaims, 'admin')) return;
      const data = externalContactSchema.parse(await readBody(request));
      const created = await createExternalContact(pool, data as any);
      return sendJson(response, 201, {
        ok: true,
        message: 'Contacto externo registrado exitosamente',
        contact: created,
      });
    }

    const extContactId = pathname.match(/^\/api\/wasender\/notifications\/external-contacts\/(\d+)$/)?.[1];
    if (request.method === 'PUT' && extContactId) {
      if (!requireRole(response, authenticatedClaims, 'admin')) return;
      const data = externalContactUpdateSchema.parse(await readBody(request));
      await updateExternalContact(pool, Number(extContactId), data as any);
      return sendJson(response, 200, {
        ok: true,
        message: 'Contacto externo actualizado con éxito',
      });
    }

    if (request.method === 'DELETE' && extContactId) {
      if (!requireRole(response, authenticatedClaims, 'admin')) return;
      await deleteExternalContact(pool, Number(extContactId));
      return sendJson(response, 200, {
        ok: true,
        message: 'Contacto externo eliminado del sistema',
      });
    }

    if (request.method === 'POST' && pathname === '/api/wasender/notifications/dispatch-test') {
      if (!requireRole(response, authenticatedClaims, 'admin', 'operator')) return;
      const data = notificationTestDispatchSchema.parse(await readBody(request));

      const defaultSampleMessages: Record<string, string> = {
        NUEVA_VENTA: formatNuevaVentaMessage({
          orderCode: 'ORD-524932',
          customerName: 'Ricardo Santiago',
          customerPhone: '+19103053788',
          vehicleYear: 2016,
          vehicleMake: 'NISSAN',
          vehicleModel: 'Sentra',
          vin: '3N1AB7AP6GY311454',
          mainPart: 'Transmission',
          productSpecs: 'AT, (CVT), (1.8L)',
          totalPrice: 1500,
          downPayment: 200,
          deliveryType: 'retiro_tienda',
        }),
        BUSQUEDA_SUBASTAS: formatBusquedaSubastasMessage({
          customerName: "G' Black Tires",
          saleDate: '6/8/2026',
          totalPrice: 2700,
          vehicleYear: 2015,
          vehicleMake: 'RAM',
          vehicleModel: '1500',
          mainPart: 'Engine',
          vin: '1C6RR7GG3FS524370',
          description: '3.6L (VIN G, 8th digit), w/o automatic engine stop and start',
          auctionLinks: [
            { house: 'Copart', date: '28/9/2026', url: 'https://www.copart.com/lot/69789446/salvage-2016-ram-1500-slt-nc-lumberton' },
            { house: 'Copart', date: '29/9/2026', url: 'https://www.copart.com/lot/69602096/salvage-2017-ram-1500-st-nc-lagrange' },
            { house: 'IAA', date: '30/9/2026', url: 'https://www.iaai.com/VehicleDetail/46252312~US' },
          ],
        }),
        NUEVO_RECLAMO: formatNuevoReclamoMessage({
          orderCode: 'ORD-900283',
          customerName: 'Dan Diggf',
          customerPhone: '9197535676',
          vehicleYear: 2012,
          vehicleMake: 'CHEVROLET',
          vehicleModel: 'Traverse',
          vin: '1GNKVJEDXCJ12534',
          mainPart: 'Transmission',
          productSpecs: 'AT, AWD',
          claimReason: 'El taller le dijo que la transmisión está dañada. El corporativo de GM no pudo reprogramarla/acceder a ella y confirmaron una falla interna.',
        }),
        SEGUIMIENTO_RECLAMO: formatSeguimientoReclamoMessage({
          orderCode: 'ORD-044700',
          callNumber: 1,
          customerName: 'Casimiro Figueroa',
          customerPhone: '9192626168',
          vehicleYear: 2005,
          vehicleMake: 'CHEVROLET',
          vehicleModel: 'Silverado',
          mainPart: 'Transmission',
          productSpecs: 'AT, 5.3L, 4x4,',
          originalClaimReason: 'El señor refiere que la transmission no le queda a la camioneta. Tambien es mala; estaba leakeando agua.',
          callNotes: 'La transmision pues no esta quedando, el convertidor es diferente, de la parte de atras donde entra el transfer case no entra tampoco (tiene 5 tornillos y debe tener 6 tornillos), 4L60E, cuando le estaba poniendo se le estaba saliendo agua y estaba como leche, el shifter esta bien durisimo no se quiere mover, se oxidan por dentro',
          attendantName: 'Favio Andrade',
        }),
        RESPALDO_AUTOMATICO: formatRespaldoAutomaticoMessage({
          downloadUrl: 'https://radar-rsy.store/api/uploads/backups/backup_2026-10-12_434df2a7f1ccfe86.sql.gz',
        }),
        LISTA_RECLAMOS: formatListaReclamosMessage({
          dateFormatted: '12/09/2026',
          claims: [
            {
              index: 1,
              orderCode: 'ORD-869013',
              customerName: 'Javier Cedillos',
              customerPhone: '9802307137',
              vehicleYear: 2014,
              vehicleMake: 'CHEVROLET',
              vehicleModel: 'Silverado',
              mainPart: 'Transmission',
              productSpecs: 'AT, 4x4, 5.3L, w/o tow package',
              claimReason: 'La convertidora no le sirve y asi no puede venderla. La transmision da golpes y necesita cambiarla. La llevo con su mecanico y le informo que cambiar la convertidora es muy caro',
              daysElapsed: 9,
              callCount: 0,
            },
            {
              index: 2,
              orderCode: 'ORD-758892',
              customerName: "G' Black Tires",
              customerPhone: '9196260002',
              vehicleYear: 2015,
              vehicleMake: 'RAM',
              vehicleModel: '1500',
              mainPart: 'Engine',
              productSpecs: '3.6L, 4x2',
              claimReason: 'Falla de presión de aceite al encender el motor en frío',
              daysElapsed: 3,
              callCount: 1,
            },
          ],
        }),
        ORDEN_CANCELADA: formatOrdenCanceladaMessage({
          orderCode: 'ORD-690538',
          customerName: "Luca's Auto",
          vehicleYear: 2013,
          vehicleMake: 'NISSAN',
          vehicleModel: 'Rogue',
          mainPart: 'Transmission',
          productSpecs: 'AT, (CVT), 4x2 (FWD), w/o tow package',
          refundAmount: 950.0,
        }),
        SOLICITUD_REEMBOLSO: formatSolicitudReembolsoMessage({
          orderCode: 'ORD-10398',
          beneficiaryName: 'Taller Mecánico San Rafael',
          amount: 320.0,
          reason: 'Pieza no compatible con modelo del cliente',
        }),
        CAMBIO_ESTATUS: formatCambioEstatusMessage({
          orderCode: 'ORD-358924',
          vehicleYear: 2008,
          vehicleMake: 'FORD',
          vehicleModel: 'Explorer Sport Trac',
          mainPart: 'Transmission',
          customerName: 'Shadetree  Auto',
          customerPhone: '4345751490',
          newStatus: 'Listo para Retiro',
          advisorName: 'Favio Andrade',
        }),
        ALERTA_SEGURIDAD: formatAlertaSeguridadMessage({
          event: 'Múltiples intentos fallidos de 2FA (Prueba de Alerta)',
          username: 'admin@radarsy.com',
          ipAddress: '192.168.1.100',
          details: 'Mensaje de validación del canal de alertas críticas.',
        }),
      };

      const messageText = data.customMessage?.trim() || defaultSampleMessages[data.channelKey] || `Notificación de prueba: ${data.channelKey}`;

      const result = await dispatchSystemNotification(pool, wasender, data.channelKey, messageText, {
        creatorUserId: data.creatorUserId,
        creatorPhone: data.creatorPhone,
        orderStatus: data.orderStatus || 'Listo para Retiro',
      });

      return sendJson(response, 200, result);
    }

    if (!pathname.startsWith('/api/')) {
      const served = await serveFrontend(request, response);
      if (served) return;
    }

    return sendJson(response, 404, { message: 'Ruta no encontrada' });
  } catch (error) {
    const databaseCode = typeof error === 'object' && error && 'code' in error ? String(error.code) : '';
    if (['ER_DUP_ENTRY', 'ER_LOCK_DEADLOCK', 'ER_LOCK_WAIT_TIMEOUT', 'ER_CHECKREAD'].includes(databaseCode)) {
      console.warn('[Conflict] La escritura no pudo completarse:', databaseCode);
      return sendJson(response, 409, { message: 'Conflicto de escritura o registro duplicado. Recarga los datos antes de volver a guardar' });
    }
    const statusCode = error instanceof z.ZodError
      ? 400
      : typeof error === 'object' && error && 'statusCode' in error
      ? Number((error as { statusCode?: number }).statusCode)
      : 500;
    if (statusCode >= 500) {
      console.error('[RequestFailure]', {
        path: pathname.slice(0, 200),
        code: databaseCode || 'INTERNAL_ERROR',
        error: error instanceof Error ? error.stack || error.message : error,
      });
    }
    return sendJson(response, statusCode >= 400 && statusCode < 500 ? statusCode : 500, {
      message: error instanceof z.ZodError
        ? `Payload inválido: ${error.issues.map((e) => `${e.path.join('.')}: ${e.message}`).join(', ')}`
        : statusCode >= 400 && statusCode < 500 && error instanceof Error
          ? error.message
        : 'No fue posible completar la solicitud',
    });
  }
});

async function startServer() {
  await autoApplyPendingMigrations(pool);
  await ensureOfficialBusinessHolidays(pool).catch((err) => {
    console.warn('[Startup] Advertencia al sembrar feriados oficiales:', err);
  });
  await seedMissingNotificationChannels(pool).catch((err) => {
    console.warn('[Startup] Advertencia al sembrar canales de notificación:', err);
  });
  await cleanExemptCallPenalties(pool).catch((err) => {
    console.warn('[Startup] Advertencia al limpiar amonestaciones exentas:', err);
  });
  await syncCommissionsSinceDate(pool, COMMISSIONS_EFFECTIVE_DATE).catch((err) => {
    console.warn('[Startup] Advertencia al sincronizar comisiones:', err);
  });
  const [migrations] = await pool.query<RowDataPacket[]>(
    'SELECT name FROM schema_migrations WHERE name=?', ['021_outbox_deduplication.sql'],
  );
  if (!migrations.length) throw new Error('Ejecuta scripts/migrate.ts antes de iniciar la aplicación');
  // Asegurar que la columna session_version exista en users
  try {
    const [cols] = await pool.query<RowDataPacket[]>(
      "SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users' AND COLUMN_NAME = 'session_version'"
    );
    if (!cols.length) {
      await pool.query("ALTER TABLE users ADD COLUMN session_version INT NOT NULL DEFAULT 1");
      console.log('[Startup] Columna session_version agregada a users');
    }
  } catch (err) {
    console.warn('[Startup] Advertencia al verificar session_version en users:', err);
  }
  // Asegurar que ninguna orden entregada conserve la marca de subasta activa
  await pool.query("UPDATE orders SET auction_search_active = 0 WHERE LOWER(TRIM(status)) = 'entregado' OR delivered_at IS NOT NULL").catch((err) => {
    console.error('[Startup] Advertencia al limpiar auction_search_active en entregadas:', err);
  });
  // Asegurar que registros de exoneración en order_workflow_events tengan downpayment_details en NULL
  await pool.query("UPDATE order_workflow_events SET downpayment_details = NULL WHERE downpayment_details IS NOT NULL AND (CAST(downpayment_details AS CHAR) LIKE '%\"amount\":0%' OR CAST(downpayment_details AS CHAR) LIKE '%Exonerado%')").catch((err) => {
    console.warn('[Startup] Advertencia al sanear downpayment_details en eventos:', err);
  });
  server.listen(port, '0.0.0.0', () => {
    console.log(`RADAR API disponible en http://0.0.0.0:${port}`);
    startDailyClaimsReportScheduler(pool, wasender);
    startDeliveryReminderScheduler(pool, wasender);
    startDailyBackupScheduler(pool, wasender);
    startNotificationOutbox(pool, wasender);
    startPbxDailyRolloverScheduler(pool);
    startMaintenanceScheduler(pool, wasender);
    startR2AutoSyncScheduler(pool);
    startPayrollScheduler(pool);
    void runPayrollSchedulerTick(pool).catch((err) => {
      console.warn('[Startup] Advertencia al ejecutar cierre inicial de nómina:', err);
    });
    void pbxAmiManager.refresh();
  });
}
startServer().catch(error => {
  console.error('[Startup] No se inició la aplicación:', error);
  process.exitCode = 1;
  void pool.end();
});