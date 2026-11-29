import { describe, expect, it } from 'vitest';
import { roleIs, hasPermission, parseUserPermissions, requireRoleOrPermission } from '../src/server/auth';
import type { ServerResponse } from 'node:http';

describe('Marketing / Supervisor role and permissions', () => {
  it('treats marketing as supervisor with operator privileges', () => {
    const claims = { role: 'marketing', sub: '5' };

    // Supervisor inherits operator access on routes that accept operator
    expect(roleIs(claims, 'operator')).toBe(true);
    expect(roleIs(claims, 'admin', 'operator')).toBe(true);
    expect(roleIs(claims, 'admin', 'operator', 'vendedor_yarda')).toBe(true);

    // But marketing does NOT have admin-only privileges (e.g. Relacion semanal)
    expect(roleIs(claims, 'admin')).toBe(false);
  });

  it('correctly evaluates granular permissions for marketing user', () => {
    const pucheClaims = {
      role: 'marketing',
      sub: '5',
      permissions: [
        'orders:view',
        'orders:edit',
        'customers:view',
        'customers:edit',
        'claims:view',
        'claims:manage',
        'reports:view',
      ],
    };

    expect(hasPermission(pucheClaims, 'orders:view')).toBe(true);
    expect(hasPermission(pucheClaims, 'orders:edit')).toBe(true);
    expect(hasPermission(pucheClaims, 'customers:view')).toBe(true);
    expect(hasPermission(pucheClaims, 'claims:manage')).toBe(true);
    expect(hasPermission(pucheClaims, 'reports:view')).toBe(true);

    // Unchecked permissions return false
    expect(hasPermission(pucheClaims, 'users:manage')).toBe(false);
    expect(hasPermission(pucheClaims, 'settings:manage')).toBe(false);
  });

  it('admin has all permissions implicitly', () => {
    const adminClaims = { role: 'admin', sub: '1', permissions: [] };
    expect(hasPermission(adminClaims, 'users:manage')).toBe(true);
    expect(hasPermission(adminClaims, 'settings:manage')).toBe(true);
    expect(hasPermission(adminClaims, 'orders:view')).toBe(true);
  });

  it('parses user permissions from string, array, or null', () => {
    expect(parseUserPermissions(['orders:view'])).toEqual(['orders:view']);
    expect(parseUserPermissions('["orders:view", "claims:view"]')).toEqual(['orders:view', 'claims:view']);
    expect(parseUserPermissions(null)).toEqual([]);
    expect(parseUserPermissions(undefined)).toEqual([]);
    expect(parseUserPermissions('invalid-json')).toEqual([]);
  });

  it('requireRoleOrPermission allows admin or user with specific permission', () => {
    const mockRes = () => {
      let statusCode = 200;
      let body = '';
      return {
        writeHead: (code: number) => { statusCode = code; },
        end: (payload: string) => { body = payload; },
        getStatusCode: () => statusCode,
        getBody: () => body,
      } as unknown as ServerResponse & { getStatusCode: () => number; getBody: () => string };
    };

    const pucheWithoutUsers = {
      role: 'marketing',
      sub: '5',
      permissions: ['orders:view'],
    };

    const res1 = mockRes();
    const allowedPuche = requireRoleOrPermission(res1, pucheWithoutUsers, ['admin'], 'users:manage');
    expect(allowedPuche).toBe(false);
    expect(res1.getStatusCode()).toBe(403);

    const userWithUsers = {
      role: 'marketing',
      sub: '5',
      permissions: ['users:manage'],
    };

    const res2 = mockRes();
    const allowedUser = requireRoleOrPermission(res2, userWithUsers, ['admin'], 'users:manage');
    expect(allowedUser).toBe(true);

    const adminUser = { role: 'admin', sub: '1' };
    const res3 = mockRes();
    const allowedAdmin = requireRoleOrPermission(res3, adminUser, ['admin'], 'users:manage');
    expect(allowedAdmin).toBe(true);
  });
});
