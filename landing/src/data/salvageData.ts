export type PartCategory =
  | 'All'
  | 'Engines'
  | 'Transmissions'
  | 'Wheels & Brakes'
  | 'Body & Lighting'
  | 'Electrical & ECU';

export interface SalvagePart {
  id: string;
  name: string;
  category: Exclude<PartCategory, 'All'>;
  oemNumber: string;
  donorVehicle: string;
  donorVin: string;
  mileage: number;
  grade?: 'Grade A' | 'Grade B';
  price: number;
  coreDeposit: number;
  bayLocation: string;
  warrantyDays: number;
  stockQty: number;
  imageUrl?: string;
  schematicType?: 'headlight' | 'ecu' | 'suspension';
  fitmentNotes: string;
  compatibleModels: string[];
}

export type VehicleClass = 'All' | 'Trucks & SUVs' | 'Sedans' | 'Classics & Coupes';

const ASSET_ROOT = `${import.meta.env.BASE_URL}src/assets/images/`;
const partImage = (file: string) => `${ASSET_ROOT}${file}`;

export interface DonorVehicle {
  id: string;
  year: number;
  make: string;
  model: string;
  trim: string;
  vehicleClass: Exclude<VehicleClass, 'All'>;
  engine: string;
  transmission: string;
  mileage: number;
  vin: string;
  rowBay: string;
  arrivalDate: string;
  availableAssemblies: string[];
}

export const HERO_YARD_IMAGE = partImage('hero_salvage_yard_1796497444464.jpg');
export const BRAND_ARTWORK_IMAGE = partImage('regenerated_image_1796500454834.jpg');

export const DONOR_VEHICLES: DonorVehicle[] = [
  {
    id: 'dv-904',
    year: 2019,
    make: 'Ford',
    model: 'F-150',
    trim: 'XLT SuperCrew 4x4',
    vehicleClass: 'Trucks & SUVs',
    engine: '5.0L V8 Coyote',
    transmission: '10R80 10-Spd Auto',
    mileage: 48200,
    vin: '1FTEW1E54KFA84921',
    rowBay: 'Row 04 · Spot 12',
    arrivalDate: '2026-12-03',
    availableAssemblies: ['Tailgate w/ Step', 'Rear 9.75" Axle', 'Driver Bedside', 'Center Console'],
  },
  {
    id: 'dv-903',
    year: 1971,
    make: 'Ford',
    model: 'Mustang',
    trim: 'Mach 1 Fastback Project',
    vehicleClass: 'Classics & Coupes',
    engine: '351 Cleveland V8',
    transmission: '4-Spd Toploader',
    mileage: 81400,
    vin: '1F05M184920',
    rowBay: 'Row 01 · Spot 03',
    arrivalDate: '2026-12-02',
    availableAssemblies: ['9-Inch Rear Housing', 'Fastback Glass', 'Original Steel Doors', 'Dash Gauge Bezel'],
  },
  {
    id: 'dv-902',
    year: 2020,
    make: 'Honda',
    model: 'Accord',
    trim: 'Sport 2.0T',
    vehicleClass: 'Sedans',
    engine: '2.0L Turbo I4',
    transmission: '10-Spd Automatic',
    mileage: 37600,
    vin: '1HGCV2F31LA019482',
    rowBay: 'Row 07 · Spot 19',
    arrivalDate: '2026-12-01',
    availableAssemblies: ['2.0T Engine', 'Decklid & Spoiler', 'Leather Front Seats', 'Infotainment Unit'],
  },
  {
    id: 'dv-901',
    year: 2018,
    make: 'Chevrolet',
    model: 'Silverado 1500',
    trim: 'LT Z71 Crew Cab',
    vehicleClass: 'Trucks & SUVs',
    engine: '5.3L EcoTec3 V8',
    transmission: '6L80E Automatic',
    mileage: 54110,
    vin: '3GCUKREC9JG310482',
    rowBay: 'Row 03 · Spot 08',
    arrivalDate: '2026-11-29',
    availableAssemblies: ['Transfer Case', '6.5ft Pickup Bed', 'Front Differential', 'Chrome Rear Bumper'],
  },
  {
    id: 'dv-899',
    year: 2020,
    make: 'Dodge',
    model: 'Charger',
    trim: 'Scat Pack 392',
    vehicleClass: 'Classics & Coupes',
    engine: '6.4L HEMI V8',
    transmission: 'ZF 8HP70 Auto',
    mileage: 29400,
    vin: '2C3CDXGJ8LH192044',
    rowBay: 'Row 02 · Spot 05',
    arrivalDate: '2026-11-26',
    availableAssemblies: ['6.4L HEMI Core', '3.09 LSD Rear Diff', 'Alcantara Rear Bench', 'Exhaust Mufflers'],
  },
  {
    id: 'dv-896',
    year: 2021,
    make: 'Toyota',
    model: 'Camry',
    trim: 'XSE V6',
    vehicleClass: 'Sedans',
    engine: '3.5L 2GR-FKS V6',
    transmission: '8-Spd Direct Shift',
    mileage: 42900,
    vin: '4T1KZ1AK4MU058321',
    rowBay: 'Row 08 · Spot 14',
    arrivalDate: '2026-11-23',
    availableAssemblies: ['Panoramic Roof Glass', '3.5L V6 Assembly', 'Passenger Doors', 'Radar Grille Emblem'],
  },
];
