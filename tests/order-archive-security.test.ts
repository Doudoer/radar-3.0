import { Readable } from 'node:stream';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Pool, PoolConnection, RowDataPacket } from 'mysql2/promise';
import { describe, expect, it, vi } from 'vitest';
import {
  handleOrderArchiveSecurityRequest,
  type OrderSecurityOtpState,
} from '../src/server/orderArchiveSecurity';
import { generateBackupCodes, generateTotpCode, generateTotpSecret } from '../src/server/totp';
import { syncInventory } from '../src/server/business';
import { canTransitionOrderStatus, requiresAdminForOrderStatusChange } from '../src/utils/orderStatusRules';

function makeRequest(method: string, body?: unknown): IncomingMessage {
  const payload = body === undefined ? '' : JSON.stringify(body);
  const stream = Readable.from(payload ? [Buffer.from(payload)] : []) as unknown as IncomingMessage;
  stream.method = method;
  stream.headers = { 'content-type': 'application/json', 'user-agent': 'vitest-agent' };
  (stream as any).socket = { remoteAddress: '127.0.0.1' };
  return stream;
}

function makeResponse() {
  let statusCode = 200;
  let body = '';
  const headers: Record<string, string | number | readonly string[]> = {};
  const res = {
    statusCode,
    setHeader: vi.fn((name: string, value: string | number | readonly string[]) => {
      headers[name.toLowerCase()] = value;
    }),
    writeHead: vi.fn((code: number, hdrs?: Record<string, string>) => {
      statusCode = code;
      res.statusCode = code;
      if (hdrs) Object.assign(headers, hdrs);
    }),
    end: vi.fn((chunk?: string | Buffer) => {
      if (chunk) body += chunk.toString();
    }),
  } as unknown as ServerResponse;

  return {
    res,
    getStatus: () => statusCode,
    getJson: () => (body ? JSON.parse(body) : null),
  };
}

function makeMockDb(handlers: {
  orderRow?: Record<string, unknown> | null;
  adminRow?: Record<string, unknown> | null;
  partRow?: Record<string, unknown> | null;
  appSettings?: Map<string, string>;
}) {
  const executed: Array<{ sql: string; params?: unknown[] }> = [];
  const settings = handlers.appSettings ?? new Map<string, string>();
  let committed = false;
  let rolledBack = false;

  const queryHandler = async (sql: string, params?: unknown[]) => {
    const normalized = sql.replace(/\s+/g, ' ').trim();
    if (normalized.includes('FROM app_settings WHERE setting_key = ?')) {
      const key = String(params?.[0] ?? '');
      const val = settings.get(key);
      return [val !== undefined ? [{ setting_value: val }] : [], []];
    }
    if (normalized.includes('FROM orders WHERE id = ?')) {
      return [handlers.orderRow ? [handlers.orderRow] : [], []];
    }
    if (normalized.includes('FROM users WHERE id = ?') && normalized.includes('totp_secret')) {
      return [handlers.adminRow ? [handlers.adminRow] : [], []];
    }
    if (normalized.includes('FROM users WHERE id = ?') && normalized.includes('phone')) {
      return [handlers.adminRow ? [handlers.adminRow] : [], []];
    }
    if (normalized.includes('FROM users WHERE id = ?')) {
      return [handlers.adminRow ? [handlers.adminRow] : [{ id: 1, name: 'Super Admin' }], []];
    }
    if (normalized.includes('FROM inventory_parts WHERE id = ?')) {
      return [handlers.partRow ? [handlers.partRow] : [], []];
    }
    return [[], []];
  };

  const executeHandler = async (sql: string, params?: unknown[]) => {
    const normalized = sql.replace(/\s+/g, ' ').trim();
    executed.push({ sql: normalized, params });
    if (normalized.startsWith('INSERT INTO app_settings')) {
      settings.set(String(params?.[0] ?? ''), String(params?.[1] ?? ''));
    } else if (normalized.startsWith('DELETE FROM app_settings WHERE setting_key = ?')) {
      settings.delete(String(params?.[0] ?? ''));
    }
    return [{ affectedRows: 1 }, []];
  };

  const connection = {
    beginTransaction: vi.fn(async () => {}),
    commit: vi.fn(async () => {
      committed = true;
    }),
    rollback: vi.fn(async () => {
      rolledBack = true;
    }),
    release: vi.fn(),
    query: vi.fn(queryHandler),
    execute: vi.fn(executeHandler),
  } as unknown as PoolConnection;

  const pool = {
    query: vi.fn(queryHandler),
    execute: vi.fn(executeHandler),
    getConnection: vi.fn(async () => connection),
  } as unknown as Pool;

  return {
    pool,
    connection,
    executed,
    settings,
    wasCommitted: () => committed,
    wasRolledBack: () => rolledBack,
  };
}

describe('orderArchiveSecurity endpoints', () => {
  const adminClaims = { sub: '1', role: 'admin', email: 'admin@radar.com' };
  const operatorClaims = { sub: '2', role: 'operator', email: 'op@radar.com' };

  it('rejects unauthenticated and non-admin requests on archive and delete endpoints', async () => {
    const db = makeMockDb({});
    const deps = {
      pool: db.pool,
      wasender: { configured: true, isTestMode: false, sendText: vi.fn() },
      broadcastRealtimeEvent: vi.fn(),
      purgeOrderFiles: vi.fn(async () => ({ filesDeleted: 0, bytesFreed: 0 })),
      getOrders: vi.fn(async () => []),
      otpStore: new Map<string, OrderSecurityOtpState>(),
    };

    for (const path of [
      '/api/orders/10/archive-admin/request-otp',
      '/api/orders/10/archive-admin',
      '/api/orders/10/delete-archived/request-otp',
      '/api/orders/10/delete-archived',
    ]) {
      const r1 = makeResponse();
      await handleOrderArchiveSecurityRequest(makeRequest('POST', {}), r1.res, path, null, deps);
      expect(r1.getStatus()).toBe(401);

      const r2 = makeResponse();
      await handleOrderArchiveSecurityRequest(makeRequest('POST', {}), r2.res, path, operatorClaims, deps);
      expect(r2.getStatus()).toBe(403);
    }
  });

  it('sends WhatsApp OTP and archives an order (releasing reserved inventory part)', async () => {
    const otpStore = new Map<string, OrderSecurityOtpState>();
    const sendText = vi.fn(async () => ({ ok: true }));
    const broadcastRealtimeEvent = vi.fn();
    const db = makeMockDb({
      orderRow: {
        id: 42,
        order_code: 'ORD-2026-0042',
        status: 'Cotización',
        inventory_part_id: 77,
        delivered_at: null,
        version: 3,
      },
      adminRow: { id: 1, name: 'Admin Principal', phone: '+15551234567' },
      partRow: { id: 77, status: 'reservado' },
    });

    const deps = {
      pool: db.pool,
      wasender: { configured: true, isTestMode: false, sendText },
      broadcastRealtimeEvent,
      purgeOrderFiles: vi.fn(async () => ({ filesDeleted: 0, bytesFreed: 0 })),
      getOrders: vi.fn(async () => [{ id: '42', code: 'ORD-2026-0042', status: 'archivado' } as any]),
      otpStore,
      now: () => 1_700_000_000_000,
    };

    // Step 1: Request OTP
    const reqRes = makeResponse();
    await handleOrderArchiveSecurityRequest(
      makeRequest('POST', { reason: 'Cotización vencida sin respuesta del cliente' }),
      reqRes.res,
      '/api/orders/42/archive-admin/request-otp',
      adminClaims,
      deps,
    );
    expect(reqRes.getStatus()).toBe(200);
    expect(sendText).toHaveBeenCalledTimes(1);

    const storedOtp = otpStore.get('archive:42');
    expect(storedOtp?.code).toMatch(/^\d{6}$/);

    // Cooldown check
    const cooldownRes = makeResponse();
    await handleOrderArchiveSecurityRequest(
      makeRequest('POST', { reason: 'Otro intento inmediato' }),
      cooldownRes.res,
      '/api/orders/42/archive-admin/request-otp',
      adminClaims,
      deps,
    );
    expect(cooldownRes.getStatus()).toBe(429);

    // Step 2: Execute Archive with OTP
    const execRes = makeResponse();
    await handleOrderArchiveSecurityRequest(
      makeRequest('POST', {
        code: storedOtp!.code,
        reason: 'Cotización vencida sin respuesta del cliente',
        version: 3,
      }),
      execRes.res,
      '/api/orders/42/archive-admin',
      adminClaims,
      deps,
    );
    expect(execRes.getStatus()).toBe(200);
    expect(execRes.getJson()).toMatchObject({
      ok: true,
      newStatus: 'archivado',
      verificationMethod: 'whatsapp_otp',
    });
    expect(db.wasCommitted()).toBe(true);
    expect(otpStore.has('archive:42')).toBe(false);
    expect(broadcastRealtimeEvent).toHaveBeenCalledWith(
      'order:updated',
      expect.objectContaining({ orderId: 42, action: 'ORDER_ARCHIVED_ADMIN', status: 'archivado' }),
    );
    // Released reserved inventory part
    expect(db.executed.some((e) => e.sql.includes("UPDATE inventory_parts SET status = 'disponible'"))).toBe(true);
    // Updated order to Archivado
    expect(db.executed.some((e) => e.sql.includes("UPDATE orders SET status = 'Archivado'"))).toBe(true);
  });

  it('archives a delivered order via Google Authenticator TOTP while preserving sold inventory part', async () => {
    const fixedNow = 1_700_000_000_000;
    const secret = generateTotpSecret();
    const totpCode = generateTotpCode(secret, fixedNow);

    const db = makeMockDb({
      orderRow: {
        id: 55,
        order_code: 'ORD-2026-0055',
        status: 'Entregado',
        inventory_part_id: 99,
        delivered_at: '2026-10-01T12:00:00.000Z',
        version: 5,
      },
      adminRow: { id: 1, name: 'Admin TOTP', totp_secret: secret, backup_codes: null },
      partRow: { id: 99, status: 'vendido' },
    });

    const deps = {
      pool: db.pool,
      wasender: { configured: false, isTestMode: false, sendText: vi.fn() },
      broadcastRealtimeEvent: vi.fn(),
      purgeOrderFiles: vi.fn(async () => ({ filesDeleted: 0, bytesFreed: 0 })),
      getOrders: vi.fn(async () => [{ id: '55', code: 'ORD-2026-0055', status: 'archivado' } as any]),
      otpStore: new Map<string, OrderSecurityOtpState>(),
      now: () => fixedNow,
    };

    const res = makeResponse();
    await handleOrderArchiveSecurityRequest(
      makeRequest('POST', { code: totpCode, reason: 'Orden entregada hace meses, archivar histórico', version: 5 }),
      res.res,
      '/api/orders/55/archive-admin',
      adminClaims,
      deps,
    );

    expect(res.getStatus()).toBe(200);
    expect(res.getJson()).toMatchObject({ ok: true, verificationMethod: 'totp' });
    // Must NOT release a sold part back to disponible
    expect(db.executed.some((e) => e.sql.includes("UPDATE inventory_parts SET status = 'disponible'"))).toBe(false);
  });

  it('invalidates active OTP after 5 failed attempts', async () => {
    const otpStore = new Map<string, OrderSecurityOtpState>();
    const fixedNow = 1_700_000_000_000;
    otpStore.set('archive:12', {
      action: 'archive',
      orderId: 12,
      code: '123456',
      expiresAt: fixedNow + 180_000,
      requestedAt: fixedNow,
      requestedByUserId: 1,
      targetPhone: '15551234567',
      reason: 'Prueba de seguridad',
      failedAttempts: 0,
    });

    const db = makeMockDb({
      orderRow: { id: 12, order_code: 'ORD-12', status: 'Cancelado', inventory_part_id: null, version: 1 },
      adminRow: { id: 1, name: 'Admin', totp_secret: null, backup_codes: null },
    });

    const deps = {
      pool: db.pool,
      wasender: { configured: true, isTestMode: false, sendText: vi.fn() },
      broadcastRealtimeEvent: vi.fn(),
      purgeOrderFiles: vi.fn(async () => ({ filesDeleted: 0, bytesFreed: 0 })),
      getOrders: vi.fn(async () => []),
      otpStore,
      now: () => fixedNow,
    };

    for (let i = 1; i <= 5; i++) {
      const res = makeResponse();
      await handleOrderArchiveSecurityRequest(
        makeRequest('POST', { code: '999999', reason: 'Intento con código incorrecto' }),
        res.res,
        '/api/orders/12/archive-admin',
        adminClaims,
        deps,
      );
      expect(res.getStatus()).toBe(400);
      if (i === 5) {
        expect(res.getJson().message).toContain('invalidado');
      }
    }
    expect(otpStore.has('archive:12')).toBe(false);
  });

  it('blocks deleting non-archived orders and blocks mismatched confirmOrderCode', async () => {
    const otpStore = new Map<string, OrderSecurityOtpState>();
    const fixedNow = 1_700_000_000_000;

    // 1. Non-archived order cannot request delete OTP or execute delete
    const activeDb = makeMockDb({
      orderRow: { id: 20, order_code: 'ORD-20', status: 'Pagado', version: 1 },
      adminRow: { id: 1, name: 'Admin', phone: '+15551234567' },
    });
    const activeDeps = {
      pool: activeDb.pool,
      wasender: { configured: true, isTestMode: false, sendText: vi.fn() },
      broadcastRealtimeEvent: vi.fn(),
      purgeOrderFiles: vi.fn(async () => ({ filesDeleted: 0, bytesFreed: 0 })),
      getOrders: vi.fn(async () => []),
      otpStore,
      now: () => fixedNow,
    };

    const rOtp = makeResponse();
    await handleOrderArchiveSecurityRequest(
      makeRequest('POST', { reason: 'Intentando borrar orden activa' }),
      rOtp.res,
      '/api/orders/20/delete-archived/request-otp',
      adminClaims,
      activeDeps,
    );
    expect(rOtp.getStatus()).toBe(409);

    const rExec = makeResponse();
    await handleOrderArchiveSecurityRequest(
      makeRequest('POST', { code: '123456', reason: 'Intentando borrar orden activa', confirmOrderCode: 'ORD-20' }),
      rExec.res,
      '/api/orders/20/delete-archived',
      adminClaims,
      activeDeps,
    );
    expect(rExec.getStatus()).toBe(409);

    // 2. Archived order with wrong confirmOrderCode fails with 400
    const archivedDb = makeMockDb({
      orderRow: { id: 21, order_code: 'ORD-2026-0021', status: 'Archivado', version: 2 },
      adminRow: { id: 1, name: 'Admin', totp_secret: null, backup_codes: null },
    });
    const archivedDeps = { ...activeDeps, pool: archivedDb.pool };
    const rBadCode = makeResponse();
    await handleOrderArchiveSecurityRequest(
      makeRequest('POST', { code: '123456', reason: 'Orden de prueba archivada', confirmOrderCode: 'ORD-WRONG' }),
      rBadCode.res,
      '/api/orders/21/delete-archived',
      adminClaims,
      archivedDeps,
    );
    expect(rBadCode.getStatus()).toBe(400);
  });

  it('soft-deletes an archived order using a one-time backup code, cascades claims/refunds, and purges files', async () => {
    const storedCodes = generateBackupCodes();
    const purgeOrderFiles = vi.fn(async () => ({ filesDeleted: 2, bytesFreed: 4096 }));
    const broadcastRealtimeEvent = vi.fn();

    const db = makeMockDb({
      orderRow: {
        id: 88,
        order_code: 'ORD-2026-0088',
        status: 'Archivado',
        customer_id: 14,
        user_id: 3,
        price: 950,
        down_payment: 0,
        inventory_part_id: null,
        delivered_at: null,
        version: 4,
      },
      adminRow: {
        id: 1,
        name: 'Super Admin',
        totp_secret: null,
        backup_codes: JSON.stringify(storedCodes),
      },
    });

    const deps = {
      pool: db.pool,
      wasender: { configured: false, isTestMode: false, sendText: vi.fn() },
      broadcastRealtimeEvent,
      purgeOrderFiles,
      getOrders: vi.fn(async () => []),
      otpStore: new Map<string, OrderSecurityOtpState>(),
      now: () => 1_700_000_000_000,
    };

    const res = makeResponse();
    await handleOrderArchiveSecurityRequest(
      makeRequest('POST', {
        code: storedCodes[0].code,
        reason: 'Depuración de orden duplicada ya archivada',
        confirmOrderCode: 'ord-2026-0088',
        version: 4,
      }),
      res.res,
      '/api/orders/88/delete-archived',
      adminClaims,
      deps,
    );

    expect(res.getStatus()).toBe(200);
    expect(res.getJson()).toMatchObject({
      ok: true,
      orderId: '88',
      orderCode: 'ORD-2026-0088',
      verificationMethod: 'backup_code',
    });
    expect(db.wasCommitted()).toBe(true);
    expect(db.executed.some((e) => e.sql.includes('UPDATE users SET backup_codes = ?'))).toBe(true);
    expect(db.executed.some((e) => e.sql.includes('UPDATE orders SET deleted_at = CURRENT_TIMESTAMP'))).toBe(true);
    expect(db.executed.some((e) => e.sql.includes('UPDATE claims SET deleted_at = CURRENT_TIMESTAMP'))).toBe(true);
    expect(db.executed.some((e) => e.sql.includes('UPDATE refund_requests SET deleted_at = CURRENT_TIMESTAMP'))).toBe(true);
    expect(db.executed.some((e) => e.sql.includes('ORDER_DELETED_ARCHIVED'))).toBe(true);
    expect(purgeOrderFiles).toHaveBeenCalledWith(db.pool, 88);
    expect(broadcastRealtimeEvent).toHaveBeenCalledWith(
      'order:updated',
      expect.objectContaining({ orderId: 88, action: 'ORDER_DELETED_ARCHIVED' }),
    );
  });

  it('persists WhatsApp OTP in app_settings across restarts and accepts pasted formatting', async () => {
    let sentCode = '';
    const sharedSettings = new Map<string, string>();
    const db1 = makeMockDb({
      orderRow: { id: 3727, order_code: 'ORD-2026-3727', status: 'Cotización', inventory_part_id: null, delivered_at: null, version: 1 },
      adminRow: { id: 1, name: 'Douglas', phone: '584127307933', totp_secret: null, backup_codes: null },
      appSettings: sharedSettings,
    });

    const fixedNow = 1_750_000_000_000;
    const reqRes = makeResponse();
    await handleOrderArchiveSecurityRequest(
      makeRequest('POST', { reason: 'creada por error' }),
      reqRes.res,
      '/api/orders/3727/archive-admin/request-otp',
      adminClaims,
      {
        pool: db1.pool,
        wasender: {
          configured: true,
          isTestMode: false,
          sendText: vi.fn(async ({ text }) => {
            sentCode = text.match(/\*(\d{6})\*/)?.[1] ?? '';
          }),
        },
        broadcastRealtimeEvent: vi.fn(),
        purgeOrderFiles: vi.fn(async () => ({ filesDeleted: 0, bytesFreed: 0 })),
        getOrders: vi.fn(async () => []),
        now: () => fixedNow,
      },
    );

    expect(reqRes.getStatus()).toBe(200);
    expect(sentCode).toMatch(/^\d{6}$/);
    expect(sharedSettings.has('order_sec.otp.archive.3727')).toBe(true);

    // Simulate verifying from a fresh DB connection after 4 minutes (within 5-min TTL) with copied WhatsApp asterisks
    const db2 = makeMockDb({
      orderRow: { id: 3727, order_code: 'ORD-2026-3727', status: 'Cotización', inventory_part_id: null, delivered_at: null, version: 1 },
      adminRow: { id: 1, name: 'Douglas', phone: '584127307933', totp_secret: null, backup_codes: null },
      appSettings: sharedSettings,
    });
    const execRes = makeResponse();
    await handleOrderArchiveSecurityRequest(
      makeRequest('POST', { code: `*${sentCode.slice(0, 3)} ${sentCode.slice(3)}*`, reason: 'creada por error', version: 1, method: 'whatsapp' }),
      execRes.res,
      '/api/orders/3727/archive-admin',
      adminClaims,
      {
        pool: db2.pool,
        wasender: { configured: true, isTestMode: false, sendText: vi.fn() },
        broadcastRealtimeEvent: vi.fn(),
        purgeOrderFiles: vi.fn(async () => ({ filesDeleted: 0, bytesFreed: 0 })),
        getOrders: vi.fn(async () => [{ id: '3727', code: 'ORD-2026-3727', status: 'archivado' } as any]),
        now: () => fixedNow + 4 * 60 * 1000,
      },
    );

    expect(execRes.getStatus()).toBe(200);
    expect(execRes.getJson()).toMatchObject({ ok: true, verificationMethod: 'whatsapp_otp' });
    expect(sharedSettings.has('order_sec.otp.archive.3727')).toBe(false);
  });

  it('accepts Google Authenticator TOTP with ±60s clock drift and super_admin role', async () => {
    const secret = generateTotpSecret();
    const fixedNow = 1_750_000_000_000;
    const driftedTotpCode = generateTotpCode(secret, fixedNow - 60_000);
    const db = makeMockDb({
      orderRow: { id: 91, order_code: 'ORD-2026-0091', status: 'Cotización', inventory_part_id: null, delivered_at: null, version: 2 },
      adminRow: { id: 1, name: 'Super Admin', totp_secret: secret, backup_codes: null },
    });

    const res = makeResponse();
    await handleOrderArchiveSecurityRequest(
      makeRequest('POST', { code: driftedTotpCode, reason: 'creada por error', version: 2, method: 'totp' }),
      res.res,
      '/api/orders/91/archive-admin',
      { sub: '1', role: 'super_admin', email: 'admin@radar.com' },
      {
        pool: db.pool,
        wasender: { configured: false, isTestMode: false, sendText: vi.fn() },
        broadcastRealtimeEvent: vi.fn(),
        purgeOrderFiles: vi.fn(async () => ({ filesDeleted: 0, bytesFreed: 0 })),
        getOrders: vi.fn(async () => [{ id: '91', code: 'ORD-2026-0091', status: 'archivado' } as any]),
        otpStore: new Map<string, OrderSecurityOtpState>(),
        now: () => fixedNow,
      },
    );

    expect(res.getStatus()).toBe(200);
    expect(res.getJson()).toMatchObject({ ok: true, verificationMethod: 'totp' });
  });

  it('returns explicit diagnostic messages when TOTP is unconfigured or mismatched', async () => {
    const fixedNow = 1_750_000_000_000;
    const dbNoTotp = makeMockDb({
      orderRow: { id: 92, order_code: 'ORD-2026-0092', status: 'Cotización', inventory_part_id: null, delivered_at: null, version: 1 },
      adminRow: { id: 1, name: 'Super Admin', totp_secret: null, backup_codes: null },
    });

    const res1 = makeResponse();
    await handleOrderArchiveSecurityRequest(
      makeRequest('POST', { code: '123456', reason: 'creada por error', version: 1, method: 'totp' }),
      res1.res,
      '/api/orders/92/archive-admin',
      adminClaims,
      {
        pool: dbNoTotp.pool,
        wasender: { configured: true, isTestMode: false, sendText: vi.fn() },
        broadcastRealtimeEvent: vi.fn(),
        purgeOrderFiles: vi.fn(async () => ({ filesDeleted: 0, bytesFreed: 0 })),
        getOrders: vi.fn(async () => []),
        otpStore: new Map<string, OrderSecurityOtpState>(),
        now: () => fixedNow,
      },
    );
    expect(res1.getStatus()).toBe(400);
    expect(res1.getJson().message).toContain('no tiene Google Authenticator configurado');

    const dbWithTotp = makeMockDb({
      orderRow: { id: 93, order_code: 'ORD-2026-0093', status: 'Cotización', inventory_part_id: null, delivered_at: null, version: 1 },
      adminRow: { id: 1, name: 'Super Admin', totp_secret: generateTotpSecret(), backup_codes: null },
    });
    const res2 = makeResponse();
    await handleOrderArchiveSecurityRequest(
      makeRequest('POST', { code: '000000', reason: 'creada por error', version: 1, method: 'totp' }),
      res2.res,
      '/api/orders/93/archive-admin',
      adminClaims,
      {
        pool: dbWithTotp.pool,
        wasender: { configured: true, isTestMode: false, sendText: vi.fn() },
        broadcastRealtimeEvent: vi.fn(),
        purgeOrderFiles: vi.fn(async () => ({ filesDeleted: 0, bytesFreed: 0 })),
        getOrders: vi.fn(async () => []),
        otpStore: new Map<string, OrderSecurityOtpState>(),
        now: () => fixedNow,
      },
    );
    expect(res2.getStatus()).toBe(400);
    expect(res2.getJson().message).toContain('Google Authenticator no coincide');
  });
});

describe('archive transition rules & syncInventory regression', () => {
  it('allows archiving from any non-archived status and requires admin', () => {
    for (const status of ['cotizacion', 'espera_confirmacion', 'pagado', 'en_preparacion', 'entregado', 'cancelado', 'reembolsado'] as const) {
      expect(canTransitionOrderStatus(status, 'archivado')).toBe(true);
      expect(requiresAdminForOrderStatusChange(status, 'archivado')).toBe(true);
    }
  });

  it('syncInventory keeps sold status when archiving a delivered order linked to a sold part', async () => {
    const execute = vi.fn(async () => [{ affectedRows: 1 }, []]);
    const query = vi.fn(async (sql: string) => {
      if (sql.includes('FROM inventory_parts')) return [[{ id: 10, status: 'vendido' } as RowDataPacket], []];
      return [[], []];
    });
    const connection = { query, execute } as unknown as PoolConnection;

    await expect(syncInventory(connection, 100, 10, 'archivado')).resolves.toBeUndefined();
    expect(execute).toHaveBeenCalledWith(
      expect.stringContaining('UPDATE inventory_parts SET status=?'),
      ['vendido', 'vendido', 10],
    );
  });
});
