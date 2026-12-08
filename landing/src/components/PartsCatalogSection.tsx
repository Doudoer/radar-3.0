import { useEffect, useMemo, useRef, useState } from 'react';
import { Search, SlidersHorizontal } from 'lucide-react';
import { useI18n } from '../i18n/LanguageContext';
import type { PartCategory, SalvagePart } from '../data/salvageData';
import { fetchPublicParts, type PublicCatalogPart } from '../content/publicApi';
import { toCatalogPart } from '../content/catalog';
import { PartVisual } from './PartVisual';

interface PartsCatalogSectionProps {
  onInspectPart: (part: SalvagePart) => void;
  onAddToCart: (part: SalvagePart) => void;
  justAddedId: string | null;
}

const CATEGORIES: PartCategory[] = [
  'All',
  'Engines',
  'Transmissions',
  'Wheels & Brakes',
  'Body & Lighting',
  'Electrical & ECU',
];

type SortOption = 'featured' | 'price-asc' | 'price-desc' | 'mileage-asc';

const COLLAPSED_LIMIT = 6;

export function PartsCatalogSection({
  onInspectPart,
  onAddToCart,
  justAddedId,
}: PartsCatalogSectionProps) {
  const { t, lang, formatNumber, formatPrice } = useI18n();
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedCategory, setSelectedCategory] = useState<PartCategory>('All');
  const [sortBy, setSortBy] = useState<SortOption>('featured');
  const [rawParts, setRawParts] = useState<PublicCatalogPart[]>([]);
  const [loading, setLoading] = useState(true);
  const searchInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    let cancelled = false;
    void fetchPublicParts().then((list) => {
      if (cancelled) return;
      setRawParts(list);
      setLoading(false);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  const parts = useMemo(() => rawParts.map((part) => toCatalogPart(part, lang)), [rawParts, lang]);

  const categories = useMemo(
    () => CATEGORIES.filter((category) => category === 'All' || parts.some((part) => part.category === category)),
    [parts],
  );

  const filteredParts = useMemo(() => {
    const query = searchQuery.trim().toLowerCase();

    const list = parts.filter((part) => {
      const matchesCategory = selectedCategory === 'All' || part.category === selectedCategory;
      if (!matchesCategory) return false;
      if (!query) return true;

      return (
        part.name.toLowerCase().includes(query) ||
        part.oemNumber.toLowerCase().includes(query) ||
        part.donorVehicle.toLowerCase().includes(query) ||
        part.donorVin.toLowerCase().includes(query) ||
        part.compatibleModels.some((m) => m.toLowerCase().includes(query))
      );
    });

    if (sortBy === 'price-asc') {
      return [...list].sort((a, b) => a.price - b.price);
    }
    if (sortBy === 'price-desc') {
      return [...list].sort((a, b) => b.price - a.price);
    }
    if (sortBy === 'mileage-asc') {
      return [...list].sort((a, b) => a.mileage - b.mileage);
    }
    return list;
  }, [parts, searchQuery, selectedCategory, sortBy]);

  const hasQuery = searchQuery.trim().length > 0;
  const visibleParts = hasQuery ? filteredParts : filteredParts.slice(0, COLLAPSED_LIMIT);
  const hiddenCount = filteredParts.length - visibleParts.length;

  const focusSearch = () => {
    searchInputRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    searchInputRef.current?.focus({ preventScroll: true });
  };

  return (
    <section id="parts" className="border-b border-white/10 bg-[#12100F] py-16 lg:py-20">
      <div className="mx-auto max-w-[1280px] px-6">
        <div className="flex flex-col gap-6 border-b border-white/10 pb-8 lg:flex-row lg:items-end lg:justify-between">
          <div>
            <p className="text-sm font-medium text-[#DC1616]">{t.catalog.eyebrow}</p>
            <h2
              className="mt-2 font-display text-3xl font-extrabold tracking-tight text-white lg:text-4xl"
              style={{ textWrap: 'balance' }}
            >
              {t.catalog.title}
            </h2>
            <p className="mt-2 max-w-2xl text-sm leading-relaxed text-neutral-400">
              {t.catalog.body}
            </p>
          </div>
        </div>

        <div className="mt-8 flex flex-col gap-4 lg:flex-row lg:items-center lg:justify-between">
          <div className="relative flex-1 max-w-xl">
            <Search
              className="pointer-events-none absolute top-1/2 left-3.5 h-4 w-4 -translate-y-1/2 text-neutral-400"
              aria-hidden="true"
            />
            <input
              ref={searchInputRef}
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder={t.catalog.searchPlaceholder}
              aria-label={t.catalog.searchAria}
              className="h-11 w-full border border-white/15 bg-[#181513] pr-4 pl-10 text-sm text-white placeholder:text-neutral-500 focus:border-[#DC1616] focus:outline-none"
            />
          </div>

          <div className="flex items-center gap-3">
            <SlidersHorizontal className="h-4 w-4 text-neutral-400 shrink-0" aria-hidden="true" />
            <label htmlFor="parts-sort" className="sr-only">
              {t.catalog.sortAria}
            </label>
            <select
              id="parts-sort"
              value={sortBy}
              onChange={(e) => setSortBy(e.target.value as SortOption)}
              className="h-11 border border-white/15 bg-[#181513] px-3.5 text-sm text-white focus:border-[#DC1616] focus:outline-none cursor-pointer"
            >
              <option value="featured">{t.catalog.sortFeatured}</option>
              <option value="price-asc">{t.catalog.sortPriceAsc}</option>
              <option value="price-desc">{t.catalog.sortPriceDesc}</option>
              <option value="mileage-asc">{t.catalog.sortMileageAsc}</option>
            </select>
          </div>
        </div>

        <div className="mt-5 flex flex-wrap items-center gap-1.5 border-b border-white/10 pb-5">
          {categories.map((category) => {
            const active = selectedCategory === category;
            return (
              <button
                key={category}
                type="button"
                onClick={() => setSelectedCategory(category)}
                className={`px-3.5 py-2 text-xs font-semibold whitespace-nowrap shrink-0 transition-colors duration-150 cursor-pointer ${
                  active
                    ? 'bg-[#DC1616] text-white'
                    : 'bg-[#181513] text-neutral-300 hover:bg-[#231F1D] hover:text-white'
                }`}
              >
                {t.categoryLabels[category]}
              </button>
            );
          })}
        </div>

        {loading ? (
          <div className="mt-10 border border-white/10 bg-[#181513] px-6 py-12 text-center">
            <p className="text-sm text-neutral-400">{t.catalog.loading}</p>
          </div>
        ) : filteredParts.length === 0 ? (
          <div className="mt-10 border border-white/10 bg-[#181513] px-6 py-12 text-center">
            <p className="font-display text-lg font-bold text-white">{t.catalog.emptyTitle}</p>
            <p className="mt-2 text-sm text-neutral-400">{t.catalog.emptyBody}</p>
            <button
              type="button"
              onClick={() => {
                setSearchQuery('');
                setSelectedCategory('All');
              }}
              className="mt-5 inline-flex bg-[#DC1616] px-5 py-2.5 text-sm font-semibold text-white hover:bg-[#B91212] cursor-pointer"
            >
              {t.catalog.resetFilters}
            </button>
          </div>
        ) : (
          <>
            <div className="mt-8 grid grid-cols-1 gap-6 md:grid-cols-2 lg:grid-cols-3">
              {visibleParts.map((part) => {
                const isJustAdded = justAddedId === part.id;
                return (
                  <article
                    key={part.id}
                    className="group flex flex-col border border-white/10 bg-[#171413] transition-transform duration-150 hover:-translate-y-0.5 hover:border-white/25"
                  >
                    <PartVisual part={part} className="aspect-[4/3] w-full border-b border-white/10" />

                    <div className="flex flex-1 flex-col justify-between p-5">
                      <div>
                        <div className="flex items-center gap-2 text-xs text-neutral-400 tabular-nums">
                          <span>{t.categoryLabels[part.category]}</span>
                          {part.mileage > 0 && (
                            <>
                              <span aria-hidden="true">·</span>
                              <span>
                                {formatNumber(part.mileage)} {t.catalog.mileageUnit}
                              </span>
                            </>
                          )}
                          {part.grade && (
                            <>
                              <span aria-hidden="true">·</span>
                              <span className="text-neutral-200">{t.gradeLabels[part.grade]}</span>
                            </>
                          )}
                        </div>

                        <h3 className="mt-2 font-display text-lg font-bold leading-snug text-white">
                          {part.name}
                        </h3>

                        <p className="mt-1 text-sm text-neutral-300">{part.donorVehicle}</p>

                        <div className="mt-3 flex items-center justify-between text-xs text-neutral-400">
                          <span className="font-mono text-neutral-300">
                            {part.oemNumber ? `OEM ${part.oemNumber}` : part.donorVin}
                          </span>
                          <span>{part.bayLocation}</span>
                        </div>
                      </div>

                      <div className="mt-5 border-t border-white/10 pt-4">
                        <div className="flex items-baseline justify-between gap-4">
                          <div>
                            <span className="font-display text-2xl font-extrabold text-white tabular-nums">
                              {part.price > 0 ? formatPrice(part.price) : t.catalog.quoteLabel}
                            </span>
                            {part.coreDeposit > 0 && (
                              <span className="ml-2 text-xs text-neutral-400 tabular-nums">
                                +{formatPrice(part.coreDeposit)} {t.catalog.coreSuffix}
                              </span>
                            )}
                          </div>
                          <span className="text-xs text-neutral-400 tabular-nums">
                            {t.catalog.inBay(part.stockQty)}
                          </span>
                        </div>

                        <div className="mt-4 grid grid-cols-2 gap-3">
                          <button
                            type="button"
                            onClick={() => onInspectPart(part)}
                            className="min-h-[40px] border border-white/15 bg-transparent px-3 py-2 text-xs font-semibold text-neutral-200 whitespace-nowrap shrink-0 transition-colors duration-150 hover:border-white/35 hover:bg-white/5 hover:text-white cursor-pointer"
                          >
                            {t.catalog.inspect}
                          </button>
                          <button
                            type="button"
                            onClick={() => onAddToCart(part)}
                            className={`min-h-[40px] px-3 py-2 text-xs font-semibold text-white whitespace-nowrap shrink-0 transition-colors duration-150 cursor-pointer ${
                              isJustAdded
                                ? 'bg-emerald-700 hover:bg-emerald-600'
                                : 'bg-[#DC1616] hover:bg-[#B91212]'
                            }`}
                          >
                            {isJustAdded ? t.catalog.added : t.catalog.reserve}
                          </button>
                        </div>
                      </div>
                    </div>
                  </article>
                );
              })}
            </div>

            {hiddenCount > 0 && (
              <div className="mt-8 flex flex-col items-center gap-3 border border-white/10 bg-[#181513] px-6 py-6 text-center">
                <p className="text-sm text-neutral-400 tabular-nums">
                  {t.catalog.showingNote(visibleParts.length, filteredParts.length)}
                </p>
                <button
                  type="button"
                  onClick={focusSearch}
                  className="inline-flex bg-[#DC1616] px-5 py-2.5 text-sm font-semibold text-white hover:bg-[#B91212] cursor-pointer"
                >
                  {t.catalog.searchMoreCta}
                </button>
              </div>
            )}
          </>
        )}
      </div>
    </section>
  );
}
