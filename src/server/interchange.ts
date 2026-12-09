import type { RowDataPacket } from 'mysql2/promise';
import type { InterchangeSuggestionVehicle, InterchangeSuggestions } from '../types';

// Reglas espejo de scripts/interchange/build_interchange.py: agrupa piezas
// por motor/caja identificable para sugerir vehículos compatibles desde el
// historial de ventas y la compatibilidad que captura el administrador en yarda.

type Confidence = 'alta' | 'media';

export interface InterchangeSpecs {
  displacement: string;
  engineCode: string;
  transmissionCode: string;
  transmission: 'AT' | 'MT' | '';
  drivetrain: string;
  speeds: string;
}

const PART_TYPE_MAP: Record<string, string> = {
  engine: 'Motor',
  motor: 'Motor',
  transmission: 'Transmisión',
  transmision: 'Transmisión',
  'transmisión': 'Transmisión',
};

const MAKE_ALIASES: Record<string, string> = {
  'dodge ram': 'Ram',
  'ram trucks': 'Ram',
  chevy: 'Chevrolet',
  vw: 'Volkswagen',
  gmc: 'GMC',
  bmw: 'BMW',
};

const DISPLACEMENT_RE = /(\d\.\d)\s*L?\b/i;
const DRIVETRAIN_RE = /\b(4X4|4X2|AWD|RWD|FWD)\b/i;
const SPEED_RE = /\b(\d+)\s*SPEED\b/i;
const CODE_RE = /\b([A-Z0-9][A-Z0-9-]{3,12})\b/g;
const TRANSMISSION_CODE_RE = /\b([0-9]{1,3}[A-Z]{1,3}[0-9]{0,3}[A-Z]{0,3})\b/g;
const TRANSMISSION_ID_RE = /\bID\s+([A-Z0-9][A-Z0-9-]{2,19})\b/;
const BOX_CODE_RE = /^(?:\d{1,2}[RFLT]\d{2,3}[A-Z]{0,2}|\d{2,3}RFE|E\dOD|AODE|\d{1,2}HP\d{2})$/;
const DECIMAL_TOKEN_RE = /^\d\.\dL?$/;

const EXCLUDED_TOKENS = new Set([
  '4X4', '4X2', 'AWD', 'RWD', 'FWD', 'AT', 'MT', 'V8', 'V6', 'VIN',
  'CORE', 'OPT', 'TRA', 'CVT', 'SEDAN', 'SDN', 'WAGON', 'SPORT',
  '2WD', '4WD', 'DOHC', 'SOHC', 'TURBO',
]);

const SOLD_STATUSES = ['Entregado', 'Pagado'];
const MAX_SUGGESTIONS = 30;

export interface InterchangeQuery {
  (sql: string, values?: unknown[]): Promise<[RowDataPacket[], unknown]>;
}

const cleanText = (value: string | null | undefined): string => (value || '').replace(/\s+/g, ' ').trim();

const titleCase = (value: string): string =>
  value
    .toLowerCase()
    .replace(/(^|[\s\-/])(\p{L})/gu, (_match, separator: string, letter: string) => separator + letter.toUpperCase());

export const normalizeMake = (value: string | null | undefined): string => {
  const raw = cleanText(value);
  if (!raw) return '';
  return MAKE_ALIASES[raw.toLowerCase()] || titleCase(raw);
};

export const normalizeModel = (value: string | null | undefined): string => titleCase(cleanText(value));

export const normalizePartType = (value: string | null | undefined): string => {
  const raw = cleanText(value);
  if (!raw) return '';
  return PART_TYPE_MAP[raw.toLowerCase()] || titleCase(raw);
};

const parseYear = (value: unknown): number | null => {
  const year = Number.parseInt(String(value ?? '').trim(), 10);
  return Number.isInteger(year) && year >= 1900 && year <= 2100 ? year : null;
};

export const extractSpecs = (
  productSpecs: string | null | undefined,
  transmissionType: string | null | undefined,
  description = '',
): InterchangeSpecs => {
  const text = cleanText(productSpecs).toUpperCase();
  const combined = `${text} ${cleanText(description).toUpperCase()}`;

  let displacement = '';
  const displacementMatch = combined.match(DISPLACEMENT_RE);
  if (displacementMatch) displacement = `${displacementMatch[1]}L`;

  let drivetrain = '';
  const drivetrainMatch = text.match(DRIVETRAIN_RE) || combined.match(DRIVETRAIN_RE);
  if (drivetrainMatch) drivetrain = drivetrainMatch[1].toUpperCase();

  let speeds = '';
  const speedsMatch = combined.match(SPEED_RE);
  if (speedsMatch) speeds = `${speedsMatch[1]}v`;

  let engineCode = '';
  for (const rawToken of text.match(CODE_RE) || []) {
    const token = rawToken.replace(/^-+|-+$/g, '');
    if (!token || EXCLUDED_TOKENS.has(token) || DECIMAL_TOKEN_RE.test(token)) continue;
    if (/[A-Z]/.test(token) && /\d/.test(token)) {
      engineCode = token;
      break;
    }
  }

  let transmissionCode = '';
  const idMatch = combined.match(TRANSMISSION_ID_RE);
  if (idMatch) {
    const candidate = idMatch[1].replace(/^-+|-+$/g, '');
    if (candidate && !EXCLUDED_TOKENS.has(candidate) && candidate.length >= 3) {
      transmissionCode = candidate;
    }
  }
  if (!transmissionCode) {
    for (const rawToken of combined.match(TRANSMISSION_CODE_RE) || []) {
      const token = rawToken.replace(/^-+|-+$/g, '');
      if (!token || EXCLUDED_TOKENS.has(token) || token.length < 3) continue;
      if (BOX_CODE_RE.test(token)) {
        transmissionCode = token;
        break;
      }
    }
  }

  let transmission: '' | 'AT' | 'MT' = (transmissionType || '').trim().toUpperCase() as '' | 'AT' | 'MT';
  if (transmission !== 'AT' && transmission !== 'MT') {
    if (` ${text} `.includes(' MANUAL') || text.includes('(MT)') || ` ${text} `.includes(' MT ')) {
      transmission = 'MT';
    } else if (text.includes('AT') || text.includes('AUTOMATIC')) {
      transmission = 'AT';
    } else {
      transmission = '';
    }
  }

  return { displacement, engineCode, transmissionCode, transmission, drivetrain, speeds };
};

export const buildGroupKey = (
  make: string,
  partType: string,
  specs: InterchangeSpecs,
): { key: string; label: string; confidence: Confidence } | null => {
  if (partType === 'Transmisión') {
    if (!specs.transmissionCode) return null;
    return {
      key: `${partType}|code:${specs.transmissionCode}`,
      label: `${partType} · código ${specs.transmissionCode}`,
      confidence: 'alta',
    };
  }
  if (partType !== 'Motor') return null;
  if (specs.engineCode) {
    return {
      key: `${partType}|code:${specs.engineCode}`,
      label: `${partType} · código ${specs.engineCode}`,
      confidence: 'alta',
    };
  }
  if (specs.displacement) {
    const suffix = [specs.displacement, specs.transmission, specs.drivetrain, specs.speeds].filter(Boolean).join(' ');
    return {
      key: `${partType}|${suffix}|${make}`,
      label: `${partType} ${suffix} · ${make}`,
      confidence: 'media',
    };
  }
  return null;
};

interface CompatVehicle {
  make: string;
  model: string;
  yearFrom: number | null;
  yearTo: number | null;
}

export const parseCompatVehicles = (raw: unknown): CompatVehicle[] => {
  let parsed: unknown = raw;
  if (typeof raw === 'string') {
    if (!raw.trim()) return [];
    try {
      parsed = JSON.parse(raw);
    } catch {
      return [];
    }
  }
  if (!parsed || typeof parsed !== 'object') return [];
  const vehicles = (parsed as { compatibleVehicles?: unknown }).compatibleVehicles;
  if (!Array.isArray(vehicles)) return [];
  const result: CompatVehicle[] = [];
  for (const item of vehicles) {
    if (!item || typeof item !== 'object') continue;
    const make = normalizeMake((item as { make?: string }).make);
    const model = normalizeModel((item as { model?: string }).model);
    if (!make || !model) continue;
    result.push({
      make,
      model,
      yearFrom: parseYear((item as { yearFrom?: unknown }).yearFrom),
      yearTo: parseYear((item as { yearTo?: unknown }).yearTo),
    });
  }
  return result;
};

interface HistoryRow extends RowDataPacket {
  id: number;
  brand: string | null;
  model: string | null;
  year: unknown;
  product_type: string | null;
  product_specs: string | null;
  transmission_type: string | null;
  yard_compatibility: unknown;
  description: string | null;
}

interface MergedVehicle {
  make: string;
  model: string;
  yearFrom: number | null;
  yearTo: number | null;
  saleCount: number;
  yardConfirmed: boolean;
}

const mergeVehicle = (
  merged: Map<string, MergedVehicle>,
  vehicle: CompatVehicle,
  fromSale: boolean,
) => {
  const key = `${vehicle.make}|${vehicle.model}`;
  const existing = merged.get(key);
  if (!existing) {
    merged.set(key, {
      make: vehicle.make,
      model: vehicle.model,
      yearFrom: vehicle.yearFrom,
      yearTo: vehicle.yearTo,
      saleCount: fromSale ? 1 : 0,
      yardConfirmed: !fromSale,
    });
    return;
  }
  if (vehicle.yearFrom !== null) {
    existing.yearFrom = existing.yearFrom === null ? vehicle.yearFrom : Math.min(existing.yearFrom, vehicle.yearFrom);
  }
  if (vehicle.yearTo !== null) {
    existing.yearTo = existing.yearTo === null ? vehicle.yearTo : Math.max(existing.yearTo, vehicle.yearTo);
  }
  if (fromSale) existing.saleCount += 1;
  else existing.yardConfirmed = true;
};

const emptySuggestions = (partType: string): InterchangeSuggestions => ({
  partType,
  groupLabel: null,
  confidence: null,
  historyCount: 0,
  vehicles: [],
});

export const getOrderInterchangeSuggestions = async (
  runQuery: InterchangeQuery,
  orderRef: string,
): Promise<InterchangeSuggestions> => {
  const [currentRows] = await runQuery(
    `SELECT id, order_code, brand, model, year, product_type, product_specs, transmission_type, description
     FROM orders WHERE (id=? OR order_code=?) AND deleted_at IS NULL LIMIT 1`,
    [orderRef, orderRef],
  );
  const current = currentRows[0] as HistoryRow | undefined;
  if (!current) return emptySuggestions('');

  const partType = normalizePartType(current.product_type);
  if (partType !== 'Motor' && partType !== 'Transmisión') return emptySuggestions(partType);

  const make = normalizeMake(current.brand);
  const specs = extractSpecs(current.product_specs, current.transmission_type, current.description || '');
  const built = buildGroupKey(make, partType, specs);
  if (!built) return emptySuggestions(partType);

  const placeholders = SOLD_STATUSES.map(() => '?').join(',');
  const [historyRows] = await runQuery(
    `SELECT id, brand, model, year, product_type, product_specs, transmission_type, yard_compatibility, description
     FROM orders
     WHERE deleted_at IS NULL
       AND status IN (${placeholders})
       AND brand IS NOT NULL AND brand <> ''
       AND product_type IS NOT NULL AND product_type <> ''
       AND id <> ?`,
    [...SOLD_STATUSES, Number(current.id)],
  );

  const merged = new Map<string, MergedVehicle>();
  let historyCount = 0;
  let yardEvidence = false;

  for (const row of historyRows as HistoryRow[]) {
    const rowPartType = normalizePartType(row.product_type);
    if (rowPartType !== partType) continue;
    const rowMake = normalizeMake(row.brand);
    const rowModel = normalizeModel(row.model);
    const rowYear = parseYear(row.year);
    if (!rowMake || !rowModel || rowYear === null) continue;

    const rowSpecs = extractSpecs(row.product_specs, row.transmission_type, row.description || '');
    const rowBuilt = buildGroupKey(rowMake, rowPartType, rowSpecs);
    if (!rowBuilt || rowBuilt.key !== built.key) continue;

    historyCount += 1;
    mergeVehicle(merged, { make: rowMake, model: rowModel, yearFrom: rowYear, yearTo: rowYear }, true);

    for (const vehicle of parseCompatVehicles(row.yard_compatibility)) {
      yardEvidence = true;
      mergeVehicle(merged, vehicle, false);
    }
  }

  const vehicles: InterchangeSuggestionVehicle[] = [...merged.values()]
    .sort((a, b) => {
      if (a.yardConfirmed !== b.yardConfirmed) return a.yardConfirmed ? -1 : 1;
      if (a.saleCount !== b.saleCount) return b.saleCount - a.saleCount;
      const byMake = a.make.localeCompare(b.make);
      return byMake !== 0 ? byMake : a.model.localeCompare(b.model);
    })
    .slice(0, MAX_SUGGESTIONS);

  return {
    partType,
    groupLabel: built.label,
    confidence: yardEvidence ? 'alta' : built.confidence,
    historyCount,
    vehicles,
  };
};
