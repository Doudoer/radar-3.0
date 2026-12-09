// La norma VIN (ISO 3779 / FMVSS 115) solo fija WMI (1-3), dígito verificador (9),
// año (10), planta (11) y serie (12-17). Las posiciones 4-8 (VDS) las define cada
// fabricante y cambian entre generaciones, así que la posición del código de motor
// no es parte del estándar. Las posiciones de esta tabla se determinaron con el
// catálogo real de ventas (anotaciones "VIN X, 8th digit" en product_specs) y se
// agrupan por familia: toda la familia comparte esquema.

export interface VinEnginePosition {
  position: number;
  family: string;
}

export interface VinEngineDigit extends VinEnginePosition {
  digit: string;
}

const POSITION_BY_MAKE: Record<string, VinEnginePosition> = {
  chevrolet: { position: 8, family: 'GM' },
  chevy: { position: 8, family: 'GM' },
  gmc: { position: 8, family: 'GM' },
  cadillac: { position: 8, family: 'GM' },
  buick: { position: 8, family: 'GM' },
  pontiac: { position: 8, family: 'GM' },
  oldsmobile: { position: 8, family: 'GM' },
  saturn: { position: 8, family: 'GM' },
  hummer: { position: 8, family: 'GM' },
  ford: { position: 8, family: 'Ford' },
  lincoln: { position: 8, family: 'Ford' },
  mercury: { position: 8, family: 'Ford' },
  dodge: { position: 8, family: 'Stellantis' },
  ram: { position: 8, family: 'Stellantis' },
  chrysler: { position: 8, family: 'Stellantis' },
  jeep: { position: 8, family: 'Stellantis' },
  plymouth: { position: 8, family: 'Stellantis' },
  hyundai: { position: 8, family: 'Hyundai/Kia' },
  kia: { position: 8, family: 'Hyundai/Kia' },
  honda: { position: 6, family: 'Honda/Acura' },
  acura: { position: 6, family: 'Honda/Acura' },
  toyota: { position: 5, family: 'Toyota/Lexus' },
  lexus: { position: 5, family: 'Toyota/Lexus' },
  scion: { position: 5, family: 'Toyota/Lexus' },
  nissan: { position: 4, family: 'Nissan/Infiniti' },
  infiniti: { position: 4, family: 'Nissan/Infiniti' },
};

export const normalizeVinMake = (value: string): string => value.toLowerCase().replace(/[^a-z]/g, '');

export const isValidVin = (vin: string): boolean => /^[A-HJ-NPR-Z0-9]{17}$/i.test(vin.trim());

export const getVinEnginePosition = (make: string): VinEnginePosition | null =>
  POSITION_BY_MAKE[normalizeVinMake(make)] ?? null;

export const getVinEngineDigit = (vin: string, make: string): VinEngineDigit | null => {
  if (!isValidVin(vin)) return null;
  const info = getVinEnginePosition(make);
  if (!info) return null;
  const digit = vin.trim().toUpperCase()[info.position - 1];
  return digit ? { digit, position: info.position, family: info.family } : null;
};
