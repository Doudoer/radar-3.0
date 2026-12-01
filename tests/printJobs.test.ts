import { IncomingMessage, ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import type { Pool, PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  handlePrinterAgentRequest,
  handlePrintJobsUserRequest,
  isPrinterAgentCompletePath,
  verifyPrinterToken,
} from '../src/server/printJobs';

vi.mock('../src/server/config', () => ({
  pool: {},
  maxBodyBytes: 50000,
  jwtSecret: 'test-only',
  frontendRoot: '',
  printerToken: '',
}));

const originalPrinterToken = process.env.PRINTER_TOKEN;

beforeEach(() => {
  process.env.PRINTER_TOKEN = 'test-printer-secret-token-123';
});

afterEach(() => {
  vi.restoreAllMocks();
  if (originalPrinterToken === undefined) {
    delete process.env.PRINTER_TOKEN;
  } else {
    process.env.PRINTER_TOKEN = originalPrinterToken;
  }
});

const createMockRequest = (
  method: string,
  url: string,
  options: { headers?: Record<string, string>; body?: unknown } = {},
) => {
  const socket = new Socket();
  const req = new IncomingMessage(socket);
  req.method = method;
  req.url = url;
  req.headers = { ...options.headers };
  if (options.body !== undefined) {
    const payload = JSON.stringify(options.body);
    req.headers['content-type'] = 'application/json';
    req.headers['content-length'] = String(Buffer.byteLength(payload));
    req.push(payload);
  }
  req.push(null);
  return req;
};

const createMockResponse = () => {
  const socket = new Socket();
  const res = new ServerResponse(createMockRequest('GET', '/'));
  let statusCode = 200;
  let headers: Record<string, string | number | string[]> = {};
  const chunks: Buffer[] = [];
  res.writeHead = ((status: number, hdrs?: Record<string, string | number | string[]>) => {
    statusCode = status;
    if (hdrs) headers = hdrs;
    return res;
  }) as ServerResponse['writeHead'];
  res.end = ((chunk?: unknown) => {
    if (chunk !== undefined && chunk !== null) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8'));
    }
    socket.destroy();
    return res;
  }) as ServerResponse['end'];
  return {
    res,
    getStatus: () => statusCode,
    getHeaders: () => headers,
    getBuffer: () => Buffer.concat(chunks),
    getJson: () => {
      const rawBody = Buffer.concat(chunks).toString('utf8');
      return rawBody ? JSON.parse(rawBody) : null;
    },
  };
};

const sampleJobRow = (overrides: Record<string, unknown> = {}): RowDataPacket =>
  ({
    id: 42,
    order_id: 101,
    order_code: 'ORD-2026-0101',
    pieza: 'Motor 2019 Ford F-150 5.0L',
    vin: '1FTFW1E84KFB12345',
    ubicacion: 'PAL-108',
    qr_data: '{"orderId":"101","code":"ORD-2026-0101"}',
    status: 'pending',
    error_msg: null,
    created_by: 7,
    created_by_name: 'Carlos',
    created_at: new Date('2026-11-30T18:00:00.000Z'),
    printed_at: null,
    ...overrides,
  }) as RowDataPacket;

describe('printJobs backend', () => {
  it('verifies printer tokens safely', () => {
    expect(verifyPrinterToken('abc123', 'abc123')).toBe(true);
    expect(verifyPrinterToken('  abc123  ', 'abc123')).toBe(true);
    expect(verifyPrinterToken('abc124', 'abc123')).toBe(false);
    expect(verifyPrinterToken('short', 'longer-token')).toBe(false);
    expect(verifyPrinterToken('', 'abc123')).toBe(false);
    expect(verifyPrinterToken(undefined, 'abc123')).toBe(false);
  });

  it('matches only valid complete paths', () => {
    expect(isPrinterAgentCompletePath('/api/print-jobs/12/complete')).toBe(true);
    expect(isPrinterAgentCompletePath('/api/print-jobs/next')).toBe(false);
    expect(isPrinterAgentCompletePath('/api/print-jobs/abc/complete')).toBe(false);
    expect(isPrinterAgentCompletePath('/api/print-jobs')).toBe(false);
  });

  it('creates a print job for an authenticated user via POST /api/print-jobs', async () => {
    const query = vi
      .fn()
      .mockResolvedValueOnce([[{ id: 101 }], []])
      .mockResolvedValueOnce([[sampleJobRow()], []]);
    const execute = vi.fn().mockResolvedValue([{ insertId: 42, affectedRows: 1 } as ResultSetHeader, []]);
    const pool = { query, execute } as unknown as Pool;
    const broadcast = vi.fn();

    const req = createMockRequest('POST', '/api/print-jobs', {
      body: {
        order_id: '101',
        pieza: 'Motor 2019 Ford F-150 5.0L',
        vin: '1FTFW1E84KFB12345',
        ubicacion: 'PAL-108',
        qr_data: '{"orderId":"101","code":"ORD-2026-0101"}',
      },
    });
    const mockRes = createMockResponse();

    const handled = await handlePrintJobsUserRequest(
      req,
      mockRes.res,
      '/api/print-jobs',
      { sub: '7', role: 'operator' },
      pool,
      broadcast,
    );

    expect(handled).toBe(true);
    expect(mockRes.getStatus()).toBe(201);
    expect(mockRes.getJson()).toMatchObject({
      ok: true,
      job: {
        id: 42,
        order_id: 101,
        pieza: 'Motor 2019 Ford F-150 5.0L',
        status: 'pending',
        created_by: 7,
      },
    });
    expect(broadcast).toHaveBeenCalledWith('print_jobs_updated', { jobId: 42, status: 'pending' });
  });

  it('stores created_by as null for yard-global sessions and unknown order_id as null', async () => {
    const query = vi
      .fn()
      .mockResolvedValueOnce([[], []])
      .mockResolvedValueOnce([[], []]);
    const execute = vi.fn().mockResolvedValue([{ insertId: 55, affectedRows: 1 } as ResultSetHeader, []]);
    const pool = { query, execute } as unknown as Pool;

    const req = createMockRequest('POST', '/api/print-jobs', {
      body: {
        order_id: 999999,
        pieza: 'Transmisión 2018 Honda Civic',
        vin: '',
        ubicacion: 'PAL-305',
      },
    });
    const mockRes = createMockResponse();

    await handlePrintJobsUserRequest(
      req,
      mockRes.res,
      '/api/print-jobs',
      { sub: 'yard-global', role: 'vendedor_yarda', scope: 'yard_global' },
      pool,
    );

    expect(execute).toHaveBeenCalledWith(
      expect.stringContaining('INSERT INTO print_jobs'),
      [null, 'Transmisión 2018 Honda Civic', null, 'PAL-305', null, null],
    );
    expect(mockRes.getStatus()).toBe(201);
    expect(mockRes.getJson().job).toMatchObject({
      id: 55,
      order_id: null,
      created_by: null,
      status: 'pending',
    });
  });

  it('lists recent print jobs with filters and status counts via GET /api/print-jobs', async () => {
    const query = vi
      .fn()
      .mockResolvedValueOnce([[sampleJobRow(), sampleJobRow({ id: 41, status: 'error', error_msg: 'USB offline' })], []])
      .mockResolvedValueOnce([
        [
          { status: 'pending', total: 2 },
          { status: 'printed', total: 5 },
          { status: 'error', total: 1 },
        ],
        [],
      ]);
    const pool = { query } as unknown as Pool;

    const req = createMockRequest('GET', '/api/print-jobs?limit=15&order_id=101&status=error');
    const mockRes = createMockResponse();

    const handled = await handlePrintJobsUserRequest(
      req,
      mockRes.res,
      '/api/print-jobs',
      { sub: '1', role: 'admin' },
      pool,
    );

    expect(handled).toBe(true);
    expect(mockRes.getStatus()).toBe(200);
    expect(query).toHaveBeenNthCalledWith(
      1,
      expect.stringContaining('WHERE pj.order_id = ? AND pj.status = ?'),
      [101, 'error', 15],
    );
    expect(mockRes.getJson()).toMatchObject({
      counts: { pending: 2, printing: 0, printed: 5, error: 1 },
    });
    expect(mockRes.getJson().jobs).toHaveLength(2);
  });

  it('rejects agent endpoints when PRINTER_TOKEN is missing or invalid', async () => {
    const pool = {} as unknown as Pool;

    delete process.env.PRINTER_TOKEN;
    const res503 = createMockResponse();
    await handlePrinterAgentRequest(createMockRequest('GET', '/api/print-jobs/next'), res503.res, '/api/print-jobs/next', pool);
    expect(res503.getStatus()).toBe(503);

    process.env.PRINTER_TOKEN = 'secret-xyz';
    const res401 = createMockResponse();
    await handlePrinterAgentRequest(
      createMockRequest('GET', '/api/print-jobs/next', { headers: { 'x-printer-token': 'wrong' } }),
      res401.res,
      '/api/print-jobs/next',
      pool,
    );
    expect(res401.getStatus()).toBe(401);
  });

  it('atomically claims the oldest pending job on GET /api/print-jobs/next', async () => {
    const connection = {
      beginTransaction: vi.fn().mockResolvedValue(undefined),
      query: vi.fn().mockResolvedValue([[sampleJobRow()], []]),
      execute: vi.fn().mockResolvedValue([{ affectedRows: 1 } as ResultSetHeader, []]),
      commit: vi.fn().mockResolvedValue(undefined),
      rollback: vi.fn().mockResolvedValue(undefined),
      release: vi.fn(),
    } as unknown as PoolConnection;
    const pool = { getConnection: vi.fn().mockResolvedValue(connection) } as unknown as Pool;
    const broadcast = vi.fn();

    const req = createMockRequest('GET', '/api/print-jobs/next', {
      headers: { 'x-printer-token': 'test-printer-secret-token-123' },
    });
    const mockRes = createMockResponse();

    const handled = await handlePrinterAgentRequest(req, mockRes.res, '/api/print-jobs/next', pool, broadcast);

    expect(handled).toBe(true);
    expect(connection.beginTransaction).toHaveBeenCalled();
    expect(connection.execute).toHaveBeenCalledWith(
      expect.stringContaining("SET status = 'printing'"),
      [42],
    );
    expect(connection.commit).toHaveBeenCalled();
    expect(connection.release).toHaveBeenCalled();
    expect(mockRes.getStatus()).toBe(200);
    expect(mockRes.getJson().job).toMatchObject({ id: 42, status: 'printing' });
    expect(broadcast).toHaveBeenCalledWith('print_jobs_updated', { jobId: 42, status: 'printing' });
  });

  it('returns { job: null } when there are no pending print jobs', async () => {
    const connection = {
      beginTransaction: vi.fn().mockResolvedValue(undefined),
      query: vi.fn().mockResolvedValue([[], []]),
      execute: vi.fn(),
      commit: vi.fn().mockResolvedValue(undefined),
      rollback: vi.fn().mockResolvedValue(undefined),
      release: vi.fn(),
    } as unknown as PoolConnection;
    const pool = { getConnection: vi.fn().mockResolvedValue(connection) } as unknown as Pool;

    const req = createMockRequest('GET', '/api/print-jobs/next', {
      headers: { 'x-printer-token': 'test-printer-secret-token-123' },
    });
    const mockRes = createMockResponse();

    await handlePrinterAgentRequest(req, mockRes.res, '/api/print-jobs/next', pool);

    expect(connection.execute).not.toHaveBeenCalled();
    expect(connection.commit).toHaveBeenCalled();
    expect(mockRes.getStatus()).toBe(200);
    expect(mockRes.getJson()).toEqual({ job: null });
  });

  it('completes a print job as printed or error via PATCH /api/print-jobs/:id/complete', async () => {
    const printedRow = sampleJobRow({
      status: 'printed',
      printed_at: new Date('2026-11-30T18:01:00.000Z'),
    });
    const errorRow = sampleJobRow({ status: 'error', error_msg: 'Sin rollo' });
    const execute = vi
      .fn()
      .mockResolvedValueOnce([{ affectedRows: 1 } as ResultSetHeader, []])
      .mockResolvedValueOnce([{ affectedRows: 1 } as ResultSetHeader, []])
      .mockResolvedValueOnce([{ affectedRows: 0 } as ResultSetHeader, []]);
    let selectJobCall = 0;
    const query = vi.fn().mockImplementation(async (sql: unknown) => {
      if (String(sql).includes('FROM app_settings')) return [[], []];
      selectJobCall += 1;
      return [[selectJobCall === 1 ? printedRow : errorRow], []];
    });
    const pool = { execute, query } as unknown as Pool;
    const broadcast = vi.fn();

    const reqPrinted = createMockRequest('PATCH', '/api/print-jobs/42/complete', {
      headers: { 'x-printer-token': 'test-printer-secret-token-123' },
      body: { status: 'printed' },
    });
    const resPrinted = createMockResponse();
    await handlePrinterAgentRequest(reqPrinted, resPrinted.res, '/api/print-jobs/42/complete', pool, broadcast);
    expect(resPrinted.getStatus()).toBe(200);
    expect(resPrinted.getJson().job).toMatchObject({ id: 42, status: 'printed', error_msg: null });

    const reqError = createMockRequest('PATCH', '/api/print-jobs/42/complete', {
      headers: { 'x-printer-token': 'test-printer-secret-token-123' },
      body: { status: 'error', error_msg: 'Sin rollo' },
    });
    const resError = createMockResponse();
    await handlePrinterAgentRequest(reqError, resError.res, '/api/print-jobs/42/complete', pool, broadcast);
    expect(resError.getStatus()).toBe(200);
    expect(resError.getJson().job).toMatchObject({ id: 42, status: 'error', error_msg: 'Sin rollo' });

    const req404 = createMockRequest('PATCH', '/api/print-jobs/999/complete', {
      headers: { 'x-printer-token': 'test-printer-secret-token-123' },
      body: { status: 'printed' },
    });
    const res404 = createMockResponse();
    await handlePrinterAgentRequest(req404, res404.res, '/api/print-jobs/999/complete', pool, broadcast);
    expect(res404.getStatus()).toBe(404);
  });

  it('allows only Super Admin to download the printer-agent ZIP package', async () => {
    const pool = {
      execute: vi.fn().mockResolvedValue([{ affectedRows: 1 } as ResultSetHeader, []]),
      query: vi.fn().mockResolvedValue([[], []]),
    } as unknown as Pool;

    const reqOp = createMockRequest('GET', '/api/print-jobs/agent-package');
    const resOp = createMockResponse();
    const handledOp = await handlePrintJobsUserRequest(
      reqOp,
      resOp.res,
      '/api/print-jobs/agent-package',
      { sub: '5', role: 'operator' },
      pool,
    );
    expect(handledOp).toBe(true);
    expect(resOp.getStatus()).toBe(403);

    const reqAdmin = createMockRequest('GET', '/api/print-jobs/agent-package', {
      headers: { host: 'radar.example.com', 'x-forwarded-proto': 'https' },
    });
    const resAdmin = createMockResponse();
    const handledAdmin = await handlePrintJobsUserRequest(
      reqAdmin,
      resAdmin.res,
      '/api/print-jobs/agent-package',
      { sub: '1', role: 'admin' },
      pool,
    );
    expect(handledAdmin).toBe(true);
    expect(resAdmin.getStatus()).toBe(200);
    expect(resAdmin.getHeaders()['Content-Type']).toBe('application/zip');
    expect(resAdmin.getHeaders()['Content-Disposition']).toContain('radar-printer-agent.zip');

    const zipBuf = resAdmin.getBuffer();
    // ZIP magic bytes PK\x03\x04 and End of Central Directory PK\x05\x06
    expect(zipBuf.readUInt32LE(0)).toBe(0x04034b50);
    expect(zipBuf.includes(Buffer.from('printer-agent/agent.py', 'utf8'))).toBe(true);
    expect(zipBuf.includes(Buffer.from('printer-agent/requirements.txt', 'utf8'))).toBe(true);
    expect(zipBuf.includes(Buffer.from('printer-agent/.env.example', 'utf8'))).toBe(true);
    expect(zipBuf.includes(Buffer.from('printer-agent/README.md', 'utf8'))).toBe(true);
    expect(zipBuf.includes(Buffer.from('printer-agent/.env', 'utf8'))).toBe(true);
  });

  it('allows only Super Admin to read and update printer token config and applies DB token to agent auth', async () => {
    const query = vi.fn().mockImplementation(async (sql: unknown) => {
      if (String(sql).includes('FROM app_settings')) {
        return [[{ setting_value: 'db-stored-printer-token-9999', updated_at: new Date('2026-12-01T00:00:00Z') }], []];
      }
      return [[], []];
    });
    const execute = vi.fn().mockResolvedValue([{ affectedRows: 1 } as ResultSetHeader, []]);
    const connection = {
      beginTransaction: vi.fn().mockResolvedValue(undefined),
      query: vi.fn().mockResolvedValue([[], []]),
      execute: vi.fn(),
      commit: vi.fn().mockResolvedValue(undefined),
      rollback: vi.fn().mockResolvedValue(undefined),
      release: vi.fn(),
    } as unknown as PoolConnection;
    const pool = { query, execute, getConnection: vi.fn().mockResolvedValue(connection) } as unknown as Pool;

    // Non-admin denied
    const resDenied = createMockResponse();
    await handlePrintJobsUserRequest(
      createMockRequest('GET', '/api/print-jobs/config'),
      resDenied.res,
      '/api/print-jobs/config',
      { sub: '5', role: 'operator' },
      pool,
    );
    expect(resDenied.getStatus()).toBe(403);

    // Admin GET config returns masked DB token
    const resGet = createMockResponse();
    await handlePrintJobsUserRequest(
      createMockRequest('GET', '/api/print-jobs/config'),
      resGet.res,
      '/api/print-jobs/config',
      { sub: '1', role: 'admin' },
      pool,
    );
    expect(resGet.getStatus()).toBe(200);
    expect(resGet.getJson()).toMatchObject({
      configured: true,
      source: 'database',
      maskedToken: 'db-s••••9999',
    });

    // Admin PUT config (manual token)
    const resPutManual = createMockResponse();
    await handlePrintJobsUserRequest(
      createMockRequest('PUT', '/api/print-jobs/config', { body: { token: 'nuevo-token-super-seguro-2026' } }),
      resPutManual.res,
      '/api/print-jobs/config',
      { sub: '1', role: 'admin' },
      pool,
    );
    expect(resPutManual.getStatus()).toBe(200);
    expect(resPutManual.getJson()).toMatchObject({
      ok: true,
      source: 'database',
      token: 'nuevo-token-super-seguro-2026',
    });
    expect(execute).toHaveBeenCalledWith(
      expect.stringContaining('INSERT INTO app_settings'),
      ['printer.token', 'nuevo-token-super-seguro-2026', 1],
    );

    // Admin PUT config (auto-generated token)
    const resPutGen = createMockResponse();
    await handlePrintJobsUserRequest(
      createMockRequest('PUT', '/api/print-jobs/config', { body: { generate: true } }),
      resPutGen.res,
      '/api/print-jobs/config',
      { sub: '1', role: 'admin' },
      pool,
    );
    expect(resPutGen.getStatus()).toBe(200);
    expect(String(resPutGen.getJson().token)).toHaveLength(48);

    // Agent auth respects DB token over process.env.PRINTER_TOKEN
    const resAgent = createMockResponse();
    await handlePrinterAgentRequest(
      createMockRequest('GET', '/api/print-jobs/next', {
        headers: { 'x-printer-token': 'db-stored-printer-token-9999' },
      }),
      resAgent.res,
      '/api/print-jobs/next',
      pool,
    );
    expect(resAgent.getStatus()).toBe(200);
    expect(resAgent.getJson()).toEqual({ job: null });
  });
});
