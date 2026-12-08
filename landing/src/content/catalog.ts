import type { PartCategory, SalvagePart } from '../data/salvageData';
import type { Lang } from '../i18n/dictionary';
import type { PublicCatalogPart } from './publicApi';

const PART_TYPE_LABEL: Record<Lang, Record<string, string>> = {
  en: { engines: 'Engine', transmissions: 'Transmission', other: 'Assembly' },
  es: { engines: 'Motor', transmissions: 'Transmisión', other: 'Ensamble' },
};

const CATEGORY_BY_TYPE: Record<PublicCatalogPart['category'], Exclude<PartCategory, 'All'>> = {
  engines: 'Engines',
  transmissions: 'Transmissions',
  other: 'Electrical & ECU',
};

const fitmentLines = (part: PublicCatalogPart, lang: Lang): string[] => {
  const vehicle = [part.brand, part.model].filter(Boolean).join(' ');
  if (part.yearFrom || part.yearTo) {
    return [part.yearFrom && part.yearTo ? `${vehicle} ${part.yearFrom}–${part.yearTo}` : `${vehicle} ${part.yearFrom || part.yearTo}`];
  }
  if (part.exactYearOnly && part.year) {
    return [`${vehicle} ${part.year} ${lang === 'en' ? 'only' : 'únicamente'}`];
  }
  return part.year ? [`${vehicle} ${part.year}`] : [];
};

export const toCatalogPart = (part: PublicCatalogPart, lang: Lang): SalvagePart => {
  const typeLabel = PART_TYPE_LABEL[lang][part.category];
  const donorVehicle = [part.year, part.brand, part.model].map((value) => (value || '').trim()).filter(Boolean).join(' ');
  const name = part.engineSpecs ? `${typeLabel} ${part.engineSpecs}` : `${typeLabel} ${donorVehicle}`.trim();
  const pallet = part.palletNumber ? `${lang === 'en' ? 'Pallet' : 'Tarima'} ${part.palletNumber}` : '';
  const fullVin = part.vin && part.vin.trim().length >= 11 ? part.vin.trim() : '';

  return {
    id: `inv-${part.id}`,
    name,
    category: CATEGORY_BY_TYPE[part.category],
    oemNumber: '',
    donorVehicle,
    donorVin: fullVin,
    mileage: 0,
    price: part.price,
    coreDeposit: 0,
    bayLocation: pallet || part.location || '',
    warrantyDays: 0,
    stockQty: 1,
    imageUrl: part.photoUrl || undefined,
    fitmentNotes: part.notes || part.engineSpecs || '',
    compatibleModels: fitmentLines(part, lang),
  };
};
