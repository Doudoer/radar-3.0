import { Clock, MapPin, ShieldCheck } from 'lucide-react';
import { useI18n } from '../i18n/LanguageContext';

export function YardInfoAndFooter() {
  const { t } = useI18n();

  const footerLinks = [
    { label: t.nav.partsCatalog, href: '#parts' },
    { label: t.nav.donorVehicles, href: '#vehicles' },
    { label: t.nav.partRequest, href: '#part-request' },
    { label: t.nav.yardInfo, href: '#yard-info' },
  ];

  return (
    <>
      <section id="yard-info" className="border-b border-white/10 bg-[#151211] py-16">
        <div className="mx-auto max-w-[1280px] px-6">
          <div className="grid grid-cols-1 gap-6 md:grid-cols-3">
            <div className="border border-white/10 bg-[#1A1615] p-6">
              <div className="flex items-center gap-2.5 text-white">
                <MapPin className="h-4 w-4 text-[#DC1616]" aria-hidden="true" />
                <h3 className="font-display text-lg font-bold">{t.yardInfo.counterTitle}</h3>
              </div>
              <p className="mt-3 text-sm leading-relaxed text-neutral-300">
                {t.yardInfo.counterLine1}
                <br />
                {t.yardInfo.counterLine2}
              </p>
              <p className="mt-3 font-mono text-xs text-neutral-400">
                {t.yardInfo.counterPhone}
              </p>
            </div>

            <div className="border border-white/10 bg-[#1A1615] p-6">
              <div className="flex items-center gap-2.5 text-white">
                <Clock className="h-4 w-4 text-[#DC1616]" aria-hidden="true" />
                <h3 className="font-display text-lg font-bold">{t.yardInfo.hoursTitle}</h3>
              </div>
              <dl className="mt-3 space-y-1.5 text-sm text-neutral-300 tabular-nums">
                <div className="flex justify-between gap-4">
                  <dt className="text-neutral-400">{t.yardInfo.weekdays}</dt>
                  <dd>{t.yardInfo.hoursWeekdaysTime}</dd>
                </div>
                <div className="flex justify-between gap-4">
                  <dt className="text-neutral-400">{t.yardInfo.saturday}</dt>
                  <dd>{t.yardInfo.hoursSaturdayTime}</dd>
                </div>
                <div className="flex justify-between gap-4">
                  <dt className="text-neutral-400">{t.yardInfo.sunday}</dt>
                  <dd>{t.yardInfo.closed}</dd>
                </div>
              </dl>
            </div>

            <div className="border border-white/10 bg-[#1A1615] p-6">
              <div className="flex items-center gap-2.5 text-white">
                <ShieldCheck className="h-4 w-4 text-[#DC1616]" aria-hidden="true" />
                <h3 className="font-display text-lg font-bold">{t.yardInfo.warrantyTitle}</h3>
              </div>
              <p className="mt-3 text-sm leading-relaxed text-neutral-300">
                {t.yardInfo.warrantyBody}
              </p>
            </div>
          </div>
        </div>
      </section>

      <footer className="bg-[#100E0D] py-10">
        <div className="mx-auto flex max-w-[1280px] flex-col items-start justify-between gap-6 px-6 md:flex-row md:items-center">
          <div>
            <span className="font-display text-base font-extrabold tracking-tight text-white">
              {t.footer.brandPrimary} <span className="text-[#DC1616]">{t.footer.brandAccent}</span>
            </span>
            <p className="mt-1 text-xs text-neutral-500">{t.footer.tagline}</p>
          </div>

          <div className="flex flex-wrap items-center gap-6 text-xs text-neutral-400">
            {footerLinks.map((link) => (
              <a key={link.href} href={link.href} className="hover:text-white">
                {link.label}
              </a>
            ))}
            <span className="text-neutral-600">{t.footer.copyright(new Date().getFullYear())}</span>
          </div>
        </div>
      </footer>
    </>
  );
}
