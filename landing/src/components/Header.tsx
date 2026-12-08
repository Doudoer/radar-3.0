import { useState } from 'react';
import { LogIn, Menu, ShoppingBag, X } from 'lucide-react';
import { useI18n } from '../i18n/LanguageContext';
import type { Lang } from '../i18n/dictionary';

interface HeaderProps {
  cartCount: number;
  onOpenCart: () => void;
}

const LANGUAGE_OPTIONS: Lang[] = ['en', 'es'];

export function Header({ cartCount, onOpenCart }: HeaderProps) {
  const { t, lang, setLang } = useI18n();
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);

  const navLinks = [
    { label: t.nav.partsCatalog, href: '#parts' },
    { label: t.nav.donorVehicles, href: '#vehicles' },
    { label: t.nav.partRequest, href: '#part-request' },
    { label: t.nav.yardInfo, href: '#yard-info' },
  ];

  return (
    <header className="sticky top-0 z-40 border-b border-white/10 bg-[#12100F]/95 backdrop-blur-md">
      <div className="mx-auto flex h-[68px] max-w-[1280px] items-center justify-between gap-8 px-6">
        <a
          href="#top"
          className="font-display text-lg font-extrabold tracking-tight text-white whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-[#DC1616]"
        >
          {t.footer.brandPrimary} <span className="text-[#DC1616]">{t.footer.brandAccent}</span>
        </a>

        <nav className="hidden lg:flex items-center gap-7 text-sm font-medium text-neutral-300">
          {navLinks.map((link) => (
            <a
              key={link.href}
              href={link.href}
              className="whitespace-nowrap shrink-0 py-1 transition-colors duration-150 hover:text-white hover:underline hover:underline-offset-8 hover:decoration-[#DC1616] focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-[#DC1616]"
            >
              {link.label}
            </a>
          ))}
        </nav>

        <div className="flex items-center gap-3 shrink-0">
          <a
            href="/login"
            className="hidden lg:inline-flex min-h-[40px] items-center gap-1.5 border border-white/15 px-3 py-2 text-sm font-semibold whitespace-nowrap text-neutral-200 transition-colors duration-150 hover:bg-white/5 hover:text-white focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#DC1616]"
          >
            <LogIn className="h-4 w-4" aria-hidden="true" />
            <span>{t.nav.signIn}</span>
          </a>

          <div
            role="group"
            aria-label={t.nav.language}
            className="flex items-center border border-white/15 text-xs font-semibold"
          >
            {LANGUAGE_OPTIONS.map((code) => {
              const active = lang === code;
              return (
                <button
                  key={code}
                  type="button"
                  onClick={() => setLang(code)}
                  aria-pressed={active}
                  className={`px-2.5 py-2 whitespace-nowrap transition-colors duration-150 cursor-pointer ${
                    active
                      ? 'bg-white text-[#12100F]'
                      : 'text-neutral-300 hover:bg-white/10 hover:text-white'
                  }`}
                >
                  {code.toUpperCase()}
                </button>
              );
            })}
          </div>

          <button
            type="button"
            onClick={onOpenCart}
            className="inline-flex items-center justify-center gap-2 bg-[#DC1616] px-4 py-2.5 text-sm font-semibold text-white whitespace-nowrap shrink-0 transition-colors duration-150 hover:bg-[#B91212] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white cursor-pointer"
          >
            <ShoppingBag className="h-4 w-4" aria-hidden="true" />
            <span>{t.nav.partsCart}</span>
            <span className="font-mono text-xs tabular-nums">({cartCount})</span>
          </button>

          <button
            type="button"
            onClick={() => setMobileMenuOpen((prev) => !prev)}
            aria-label={mobileMenuOpen ? t.nav.closeMenu : t.nav.openMenu}
            aria-expanded={mobileMenuOpen}
            className="inline-flex h-11 w-11 items-center justify-center border border-white/15 text-neutral-200 lg:hidden hover:bg-white/5 cursor-pointer"
          >
            {mobileMenuOpen ? <X className="h-5 w-5" /> : <Menu className="h-5 w-5" />}
          </button>
        </div>
      </div>

      {mobileMenuOpen && (
        <nav className="border-t border-white/10 bg-[#181513] px-6 py-4 lg:hidden">
          <div className="flex flex-col gap-3">
            {navLinks.map((link) => (
              <a
                key={link.href}
                href={link.href}
                onClick={() => setMobileMenuOpen(false)}
                className="py-2 text-sm font-medium text-neutral-200 hover:text-white"
              >
                {link.label}
              </a>
            ))}
            <a
              href="/login"
              onClick={() => setMobileMenuOpen(false)}
              className="mt-1 inline-flex min-h-[44px] items-center gap-2 border border-white/15 px-3 py-2 text-sm font-semibold text-neutral-200 hover:bg-white/5 hover:text-white"
            >
              <LogIn className="h-4 w-4" aria-hidden="true" />
              {t.nav.signIn}
            </a>
          </div>
        </nav>
      )}
    </header>
  );
}
