import { useState } from 'react';
import { ArrowRight } from 'lucide-react';
import { useI18n } from '../i18n/LanguageContext';
import { BRAND_ARTWORK_IMAGE, HERO_YARD_IMAGE } from '../data/salvageData';

interface HeroSectionProps {
  onBrowseParts: () => void;
  onJumpToPartRequest: () => void;
}

export function HeroSection({ onBrowseParts, onJumpToPartRequest }: HeroSectionProps) {
  const { t } = useI18n();
  const [heroImgFailed, setHeroImgFailed] = useState(false);
  const [logoImgFailed, setLogoImgFailed] = useState(false);

  return (
    <section id="top" className="border-b border-white/10 bg-[#12100F]">
      <div className="mx-auto max-w-[1280px] px-6 pt-10 pb-12 lg:pt-14 lg:pb-16">
        <div className="grid grid-cols-1 items-stretch gap-8 lg:grid-cols-12">
          <div className="flex flex-col justify-between gap-8 lg:col-span-6">
            <div>
              {!logoImgFailed && (
                <div className="mb-6 max-w-[320px]">
                  <img
                    src={BRAND_ARTWORK_IMAGE}
                    alt={t.hero.emblemAlt}
                    referrerPolicy="no-referrer"
                    onError={() => setLogoImgFailed(true)}
                    className="h-auto w-full object-contain"
                  />
                </div>
              )}

              {t.hero.eyebrow && (
                <p className="mb-3 text-sm font-medium text-neutral-400">{t.hero.eyebrow}</p>
              )}

              <h1
                className="font-display font-extrabold tracking-tight text-white"
                style={{
                  fontSize: 'clamp(2.25rem, 4vw, 3.6rem)',
                  lineHeight: 1.06,
                  textWrap: 'balance',
                }}
              >
                {t.hero.title}
              </h1>

              <p className="mt-5 max-w-xl text-base leading-relaxed text-neutral-300">
                {t.hero.body}
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-5">
              <button
                type="button"
                onClick={onBrowseParts}
                className="inline-flex min-h-[44px] items-center justify-center gap-2 bg-[#DC1616] px-6 py-3 text-sm font-semibold text-white whitespace-nowrap shrink-0 transition-colors duration-150 hover:bg-[#B91212] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white cursor-pointer"
              >
                {t.hero.browse}
                <ArrowRight className="h-4 w-4" aria-hidden="true" />
              </button>

              <button
                type="button"
                onClick={onJumpToPartRequest}
                className="inline-flex min-h-[44px] items-center justify-center border border-white/20 bg-transparent px-5 py-3 text-sm font-semibold text-white whitespace-nowrap shrink-0 transition-colors duration-150 hover:border-white/40 hover:bg-white/5 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white cursor-pointer"
              >
                {t.hero.requestUnlisted}
              </button>
            </div>
          </div>

          <div className="relative min-h-[320px] overflow-hidden border border-white/10 bg-[#1A1716] lg:col-span-6">
            {!heroImgFailed ? (
              <img
                src={HERO_YARD_IMAGE}
                alt={t.hero.imageAlt}
                referrerPolicy="no-referrer"
                onError={() => setHeroImgFailed(true)}
                className="h-full w-full object-cover lg:h-full"
              />
            ) : (
              <div className="flex h-full min-h-[320px] w-full items-center justify-center bg-[#1A1716] p-8 text-center text-neutral-400">
                {t.hero.imageFallback}
              </div>
            )}
            <div
              aria-hidden="true"
              className="pointer-events-none absolute inset-0 bg-gradient-to-t from-[#12100F] via-[#12100F]/30 to-transparent"
            />
            <div className="absolute right-0 bottom-0 left-0 flex flex-wrap items-center justify-between gap-2 px-5 py-4 text-xs text-neutral-200">
              <span>{t.hero.imageCaption}</span>
              <span className="font-mono text-neutral-300">{t.hero.hours}</span>
            </div>
          </div>
        </div>

        <div className="mt-10 grid grid-cols-1 gap-px border border-white/10 bg-white/10 sm:grid-cols-3">
          {t.hero.metrics.map((metric) => (
            <div key={metric.label} className="bg-[#161312] px-6 py-5">
              <div className="font-display text-2xl font-extrabold tracking-tight text-white tabular-nums">
                {metric.value}
              </div>
              <div className="mt-1 text-sm text-neutral-400">{metric.label}</div>
            </div>
          ))}
        </div>
      </div>
    </section>
  );
}
