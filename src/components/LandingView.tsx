import React from 'react';
import { LandingSiteSettings } from './LandingSiteSettings';

interface LandingViewProps {
  onOpenRequests?: () => void;
}

export const LandingView: React.FC<LandingViewProps> = ({ onOpenRequests }) => {
  return (
    <div className="space-y-5">
      <header className="horizon-card p-4 sm:p-5">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="flex items-start gap-3">
            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-2xl border border-cyan-500/30 bg-cyan-500/10 text-cyan-300">
              <span aria-hidden="true" className="material-symbols-outlined text-[22px]">language</span>
            </div>
            <div>
              <h1 className="text-lg font-black tracking-tight text-[var(--text-heading)] sm:text-xl">
                Landing · Sitio web público
              </h1>
              <p className="mt-1 max-w-2xl text-xs text-[var(--text-secondary)]">
                Administra todo el contenido del sitio público: marca, portada, catálogo, solicitudes, patio, horario y pie de página.
                Acceso exclusivo para administración y marketing.
              </p>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {onOpenRequests && (
              <button
                type="button"
                onClick={onOpenRequests}
                className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--border-color)] bg-[var(--bg-card)] px-3 py-2 font-mono text-[11px] font-bold text-[var(--text-secondary)] transition-colors hover:border-cyan-400 hover:text-[var(--text-heading)] cursor-pointer"
              >
                <span aria-hidden="true" className="material-symbols-outlined text-[16px]">support_agent</span>
                Solicitudes web
              </button>
            )}
            <a
              href="/landing/"
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1.5 rounded-xl border border-cyan-500/30 bg-[var(--bg-surface)] px-3 py-2 font-mono text-[11px] font-bold text-[var(--text-secondary)] hover:border-cyan-400 hover:text-[var(--text-heading)]"
            >
              <span aria-hidden="true" className="material-symbols-outlined text-[16px]">open_in_new</span>
              Abrir sitio
            </a>
          </div>
        </div>
      </header>

      <LandingSiteSettings />
    </div>
  );
};
