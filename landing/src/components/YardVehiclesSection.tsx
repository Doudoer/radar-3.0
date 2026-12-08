import { useMemo, useState } from 'react';
import { Search, Wrench } from 'lucide-react';
import { useI18n } from '../i18n/LanguageContext';
import type { DonorVehicle, VehicleClass } from '../data/salvageData';

interface YardVehiclesSectionProps {
  onRequestPull: (vehicle: DonorVehicle) => void;
}

const VEHICLE_CLASSES: VehicleClass[] = ['All', 'Trucks & SUVs', 'Sedans', 'Classics & Coupes'];

export function YardVehiclesSection({ onRequestPull }: YardVehiclesSectionProps) {
  const { t, vehicles: localizedVehicles, formatNumber, formatDate } = useI18n();
  const [selectedClass, setSelectedClass] = useState<VehicleClass>('All');
  const [searchTerm, setSearchTerm] = useState('');

  const vehicles = useMemo(() => {
    const q = searchTerm.trim().toLowerCase();
    return localizedVehicles.filter((v) => {
      const classMatch = selectedClass === 'All' || v.vehicleClass === selectedClass;
      if (!classMatch) return false;
      if (!q) return true;
      return (
        `${v.year} ${v.make} ${v.model} ${v.trim}`.toLowerCase().includes(q) ||
        v.engine.toLowerCase().includes(q) ||
        v.vin.toLowerCase().includes(q) ||
        v.availableAssemblies.some((a) => a.toLowerCase().includes(q))
      );
    });
  }, [localizedVehicles, selectedClass, searchTerm]);

  return (
    <section id="vehicles" className="border-b border-white/10 bg-[#151211] py-16 lg:py-20">
      <div className="mx-auto max-w-[1280px] px-6">
        <div className="flex flex-col gap-6 border-b border-white/10 pb-8 lg:flex-row lg:items-end lg:justify-between">
          <div>
            <p className="text-sm font-medium text-[#DC1616]">{t.vehicles.eyebrow}</p>
            <h2
              className="mt-2 font-display text-3xl font-extrabold tracking-tight text-white lg:text-4xl"
              style={{ textWrap: 'balance' }}
            >
              {t.vehicles.title}
            </h2>
            <p className="mt-2 max-w-2xl text-sm leading-relaxed text-neutral-400">
              {t.vehicles.body}
            </p>
          </div>

          <div className="relative w-full max-w-xs">
            <Search
              className="pointer-events-none absolute top-1/2 left-3.5 h-4 w-4 -translate-y-1/2 text-neutral-400"
              aria-hidden="true"
            />
            <input
              type="text"
              value={searchTerm}
              onChange={(e) => setSearchTerm(e.target.value)}
              placeholder={t.vehicles.searchPlaceholder}
              aria-label={t.vehicles.searchAria}
              className="h-11 w-full border border-white/15 bg-[#1C1816] pr-4 pl-10 text-sm text-white placeholder:text-neutral-500 focus:border-[#DC1616] focus:outline-none"
            />
          </div>
        </div>

        <div className="mt-6 flex flex-wrap items-center gap-1.5">
          {VEHICLE_CLASSES.map((cls) => {
            const active = selectedClass === cls;
            return (
              <button
                key={cls}
                type="button"
                onClick={() => setSelectedClass(cls)}
                className={`px-3.5 py-2 text-xs font-semibold whitespace-nowrap shrink-0 transition-colors duration-150 cursor-pointer ${
                  active
                    ? 'bg-white text-[#12100F]'
                    : 'bg-[#1D1917] text-neutral-300 hover:bg-[#272220] hover:text-white'
                }`}
              >
                {t.classLabels[cls]}
              </button>
            );
          })}
        </div>

        {vehicles.length === 0 ? (
          <div className="mt-8 border border-white/10 bg-[#1A1615] px-6 py-10 text-center text-sm text-neutral-400">
            {t.vehicles.empty}
          </div>
        ) : (
          <div className="mt-6 overflow-x-auto border border-white/10 bg-[#181513]">
            <table className="w-full min-w-[820px] border-collapse text-left text-sm">
              <thead>
                <tr className="border-b border-white/10 bg-[#1E1A18] text-xs font-semibold text-neutral-300">
                  <th className="px-5 py-3.5">{t.vehicles.columnVehicle}</th>
                  <th className="px-5 py-3.5">{t.vehicles.columnPowertrain}</th>
                  <th className="px-5 py-3.5">{t.vehicles.columnRow}</th>
                  <th className="px-5 py-3.5">{t.vehicles.columnAssemblies}</th>
                  <th className="px-5 py-3.5 text-right">{t.vehicles.columnPull}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-white/10">
                {vehicles.map((vehicle) => (
                  <tr key={vehicle.id} className="transition-colors duration-150 hover:bg-white/[0.025]">
                    <td className="px-5 py-4 align-top">
                      <div className="font-display font-bold text-white">
                        {vehicle.year} {vehicle.make} {vehicle.model}
                      </div>
                      <div className="mt-0.5 text-xs text-neutral-400">
                        {vehicle.trim} · {t.partModal.vin}{' '}
                        <span className="font-mono text-neutral-300">{vehicle.vin}</span>
                      </div>
                    </td>
                    <td className="px-5 py-4 align-top">
                      <div className="text-neutral-200">{vehicle.engine}</div>
                      <div className="mt-0.5 text-xs text-neutral-400 tabular-nums">
                        {vehicle.transmission} · {formatNumber(vehicle.mileage)}{' '}
                        {t.catalog.mileageUnit}
                      </div>
                    </td>
                    <td className="px-5 py-4 align-top">
                      <div className="font-mono text-xs text-white">{vehicle.rowBay}</div>
                      <div className="mt-0.5 text-xs text-neutral-400 tabular-nums">
                        {t.vehicles.inYard(formatDate(vehicle.arrivalDate))}
                      </div>
                    </td>
                    <td className="px-5 py-4 align-top">
                      <div className="text-xs leading-relaxed text-neutral-300">
                        {vehicle.availableAssemblies.join(' · ')}
                      </div>
                    </td>
                    <td className="px-5 py-4 text-right align-top">
                      <button
                        type="button"
                        onClick={() => onRequestPull(vehicle)}
                        className="inline-flex min-h-[40px] items-center gap-1.5 border border-white/20 bg-[#211C1A] px-3.5 py-2 text-xs font-semibold text-white whitespace-nowrap shrink-0 transition-colors duration-150 hover:border-[#DC1616] hover:bg-[#DC1616] cursor-pointer"
                      >
                        <Wrench className="h-3.5 w-3.5" aria-hidden="true" />
                        {t.vehicles.requestPull}
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </section>
  );
}
