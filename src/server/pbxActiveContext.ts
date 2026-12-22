import type { Pool, RowDataPacket } from 'mysql2/promise';
import { businessDate, dbDateText, deliveryPromiseState } from '../utils/businessCalendar';
import { statusFromDatabase } from './orders';

export interface ActiveCallOrderContext {
  orderId: string;
  orderCode: string;
  orderStatus: string;
  promisedDelivery: { state: 'upcoming' | 'today' | 'overdue' | 'none'; label: string; from?: string; date?: string; days?: number } | null;
  openClaim: null | {
    id: string;
    status: string;
    assignedTo: string | null;
    reason: string;
  };
  lastConversation: null | {
    channel: string;
    note: string;
    author: string;
    createdAt: string;
  };
}

export async function enrichActiveIncomingCalls<T extends {
  orderId: string | null;
  clientId: number | null;
}>(pool: Pool, calls: T[]): Promise<(T & { context: ActiveCallOrderContext | null })[]> {
  if (!calls.length) return [];
  const orderIds = new Set<number>();
  const clientIds = new Set<number>();
  for (const call of calls) {
    const parsed = Number(call.orderId);
    if (Number.isInteger(parsed) && parsed > 0) orderIds.add(parsed);
    if (call.clientId) clientIds.add(Number(call.clientId));
  }

  const orderRows = new Map<number, RowDataPacket>();
  const orderByClient = new Map<number, number>();
  if (orderIds.size || clientIds.size) {
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (orderIds.size) {
      clauses.push(`o.id IN (${[...orderIds].map(() => '?').join(',')})`);
      params.push(...orderIds);
    }
    if (clientIds.size) {
      clauses.push(`o.customer_id IN (${[...clientIds].map(() => '?').join(',')})`);
      params.push(...clientIds);
    }
    const [rows] = await pool.query<RowDataPacket[]>(
      `SELECT o.id, o.order_code, o.status, o.customer_id, o.promised_delivery_from, o.promised_delivery_date,
              o.promised_delivery_source, o.created_at
       FROM orders o
       WHERE o.deleted_at IS NULL AND (${clauses.join(' OR ')})
       ORDER BY o.created_at DESC, o.id DESC`,
      params,
    );
    for (const row of rows) {
      const id = Number(row.id);
      if (!orderRows.has(id)) orderRows.set(id, row);
      if (row.customer_id && !orderByClient.has(Number(row.customer_id))) {
        orderByClient.set(Number(row.customer_id), id);
      }
    }
  }

  const resolvedOrderIds = new Set<number>();
  for (const call of calls) {
    const direct = Number(call.orderId);
    if (Number.isInteger(direct) && direct > 0 && orderRows.has(direct)) resolvedOrderIds.add(direct);
    else if (call.clientId && orderByClient.has(Number(call.clientId))) resolvedOrderIds.add(orderByClient.get(Number(call.clientId))!);
  }

  const openClaims = new Map<number, RowDataPacket>();
  const lastNotes = new Map<number, RowDataPacket>();
  const holidays = new Set<string>();
  if (resolvedOrderIds.size) {
    const ids = [...resolvedOrderIds];
    const placeholders = ids.map(() => '?').join(',');
    const [claimRows] = await pool.query<RowDataPacket[]>(
      `SELECT cl.id, cl.order_id, cl.status, cl.description, u.name AS assigned_name
       FROM claims cl LEFT JOIN users u ON u.id = cl.assigned_user_id
       WHERE cl.deleted_at IS NULL AND cl.status IN ('Pending','In Process') AND cl.order_id IN (${placeholders})
       ORDER BY cl.created_at DESC`,
      ids,
    );
    for (const row of claimRows) {
      if (!openClaims.has(Number(row.order_id))) openClaims.set(Number(row.order_id), row);
    }
    const [noteRows] = await pool.query<RowDataPacket[]>(
      `SELECT n.order_id, n.note_type, n.content, n.author_name, n.created_at
       FROM customer_conversation_notes n
       WHERE n.order_id IN (${placeholders})
       ORDER BY n.created_at DESC, n.id DESC`,
      ids,
    );
    for (const row of noteRows) {
      if (!lastNotes.has(Number(row.order_id))) lastNotes.set(Number(row.order_id), row);
    }
    const [holidayRows] = await pool.query<RowDataPacket[]>(
      "SELECT DATE_FORMAT(holiday_date, '%Y-%m-%d') AS d FROM business_holidays WHERE holiday_date BETWEEN DATE_SUB(CURDATE(), INTERVAL 365 DAY) AND DATE_ADD(CURDATE(), INTERVAL 365 DAY)",
    );
    for (const row of holidayRows) holidays.add(String(row.d));
  }

  const today = businessDate(new Date());
  const contexts = new Map<number, ActiveCallOrderContext>();
  for (const id of resolvedOrderIds) {
    const order = orderRows.get(id)!;
    const promisedFrom = dbDateText(order.promised_delivery_from);
    const promisedDate = dbDateText(order.promised_delivery_date);
    const promise = promisedDate
      ? deliveryPromiseState(promisedFrom, promisedDate, today, holidays)
      : null;
    const claim = openClaims.get(id);
    const note = lastNotes.get(id);
    contexts.set(id, {
      orderId: String(id),
      orderCode: String(order.order_code || `ORD-${id}`),
      orderStatus: statusFromDatabase(order.status),
      promisedDelivery: promise ? { ...promise, from: promisedFrom || undefined, date: promisedDate || undefined } : null,
      openClaim: claim ? {
        id: `REC-${claim.id}`,
        status: String(claim.status),
        assignedTo: claim.assigned_name ? String(claim.assigned_name) : null,
        reason: String(claim.description || ''),
      } : null,
      lastConversation: note ? {
        channel: String(note.note_type || 'nota'),
        note: String(note.content || ''),
        author: String(note.author_name || 'Asesor'),
        createdAt: note.created_at instanceof Date ? note.created_at.toISOString() : String(note.created_at),
      } : null,
    });
  }

  return calls.map((call) => {
    const direct = Number(call.orderId);
    let id = Number.isInteger(direct) && direct > 0 ? direct : 0;
    if (!contexts.has(id) && call.clientId) id = orderByClient.get(Number(call.clientId)) || 0;
    return { ...call, context: contexts.get(id) || null };
  });
}
