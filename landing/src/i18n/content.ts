import {
  DONOR_VEHICLES,
  type DonorVehicle,
} from '../data/salvageData';
import type { Lang } from './dictionary';

type VehicleTranslation = Pick<
  DonorVehicle,
  'transmission' | 'rowBay' | 'availableAssemblies'
> & { trim?: string };

const ES_VEHICLES: Record<string, VehicleTranslation> = {
  'dv-904': {
    trim: 'XLT SuperCrew 4x4',
    transmission: 'Automática 10R80 10 vel',
    rowBay: 'Fila 04 · Lugar 12',
    availableAssemblies: [
      'Portón con escalón',
      'Eje trasero 9.75"',
      'Costado de caja (conductor)',
      'Consola central',
    ],
  },
  'dv-903': {
    trim: 'Proyecto Fastback Mach 1',
    transmission: 'Toploader 4 vel',
    rowBay: 'Fila 01 · Lugar 03',
    availableAssemblies: [
      'Carcasa de eje trasero de 9"',
      'Cristal Fastback',
      'Puertas de acero originales',
      'Bisel del tablero con gauges',
    ],
  },
  'dv-902': {
    trim: 'Sport 2.0T',
    transmission: 'Automática 10 vel',
    rowBay: 'Fila 07 · Lugar 19',
    availableAssemblies: [
      'Motor 2.0T',
      'Tapa de cajuela y alerón',
      'Asientos delanteros de piel',
      'Unidad de infoentretenimiento',
    ],
  },
  'dv-901': {
    trim: 'LT Z71 Crew Cab',
    transmission: '6L80E Automática',
    rowBay: 'Fila 03 · Lugar 08',
    availableAssemblies: [
      'Caja de transferencia',
      'Cama pickup 6.5 pies',
      'Diferencial delantero',
      'Parachoques trasero cromado',
    ],
  },
  'dv-899': {
    trim: 'Scat Pack 392',
    transmission: 'Automática ZF 8HP70',
    rowBay: 'Fila 02 · Lugar 05',
    availableAssemblies: [
      'Bloque 6.4L HEMI',
      'Diferencial trasero LSD 3.09',
      'Banca trasera Alcantara',
      'Silenciadores de escape',
    ],
  },
  'dv-896': {
    trim: 'XSE V6',
    transmission: 'Direct Shift 8 vel',
    rowBay: 'Fila 08 · Lugar 14',
    availableAssemblies: [
      'Cristal del techo panorámico',
      'Ensemble 3.5L V6',
      'Puertas del pasajero',
      'Emblema de rejilla con radar',
    ],
  },
};

export function getLocalizedVehicles(lang: Lang): DonorVehicle[] {
  if (lang === 'en') return DONOR_VEHICLES;
  return DONOR_VEHICLES.map((vehicle) => {
    const translation = ES_VEHICLES[vehicle.id];
    return translation ? { ...vehicle, ...translation } : vehicle;
  });
}
