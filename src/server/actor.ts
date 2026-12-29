import type { Claims } from './auth';

type SessionClaims = Pick<Claims, 'sub' | 'scope'> | null | undefined;

export const isYardGlobalSession = (claims: SessionClaims): boolean =>
  claims?.scope === 'yard_global' || String(claims?.sub ?? '') === 'yard-global';

export const resolveClaimActorId = (claims: SessionClaims): number | null => {
  if (!claims || isYardGlobalSession(claims)) return null;
  const parsed = Number(claims.sub);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
};

/** Columnas INT NOT NULL heredadas usan 0 para identificar la sesión compartida de Yarda. */
export const resolveClaimStorageUserId = (claims: SessionClaims): number =>
  resolveClaimActorId(claims) ?? 0;

export const resolveClaimActorName = (claims: SessionClaims): string => {
  if (isYardGlobalSession(claims)) return 'Personal de Patio';
  const sub = claims?.sub;
  return sub === undefined || sub === null ? 'Sistema' : String(sub);
};

export const resolveYardOperatorName = (claims: SessionClaims): string | undefined =>
  isYardGlobalSession(claims) ? 'Personal de Patio' : undefined;
