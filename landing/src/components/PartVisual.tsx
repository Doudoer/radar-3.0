import { useState } from 'react';
import { Cpu, Disc, Lightbulb, Wrench } from 'lucide-react';
import type { SalvagePart } from '../data/salvageData';

interface PartVisualProps {
  part: SalvagePart;
  className?: string;
}

export function PartVisual({ part, className = '' }: PartVisualProps) {
  const [imageFailed, setImageFailed] = useState(false);

  if (part.imageUrl && !imageFailed) {
    return (
      <div className={`relative overflow-hidden bg-[#181513] ${className}`}>
        <img
          src={part.imageUrl}
          alt={`${part.name} — ${part.donorVehicle}`}
          referrerPolicy="no-referrer"
          onError={() => setImageFailed(true)}
          className="h-full w-full object-cover transition-transform duration-300 group-hover:scale-[1.03]"
        />
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 bg-gradient-to-t from-[#12100F]/70 via-transparent to-transparent"
        />
      </div>
    );
  }

  return (
    <div
      className={`relative flex flex-col items-center justify-center overflow-hidden bg-[#181513] p-6 ${className}`}
    >
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 opacity-20"
        style={{
          backgroundImage:
            'linear-gradient(to right, rgba(255,255,255,0.08) 1px, transparent 1px), linear-gradient(to bottom, rgba(255,255,255,0.08) 1px, transparent 1px)',
          backgroundSize: '24px 24px',
        }}
      />

      {part.schematicType === 'headlight' ? (
        <svg
          viewBox="0 0 220 140"
          className="relative z-10 h-28 w-44 text-white/80"
          fill="none"
          aria-hidden="true"
        >
          <path
            d="M28 96 L52 44 L176 34 L196 68 L168 106 L44 106 Z"
            stroke="currentColor"
            strokeWidth="2"
          />
          <circle cx="92" cy="72" r="21" stroke="#DC1616" strokeWidth="2.5" />
          <circle cx="92" cy="72" r="10" stroke="currentColor" strokeWidth="1.5" />
          <path d="M126 54 H168 L178 72 H126 Z" stroke="currentColor" strokeWidth="1.5" />
          <path d="M46 96 H156" stroke="#DC1616" strokeWidth="2" strokeLinecap="round" />
        </svg>
      ) : part.schematicType === 'ecu' ? (
        <svg
          viewBox="0 0 220 140"
          className="relative z-10 h-28 w-44 text-white/80"
          fill="none"
          aria-hidden="true"
        >
          <rect x="46" y="26" width="128" height="88" rx="6" stroke="currentColor" strokeWidth="2" />
          <rect x="64" y="42" width="52" height="56" rx="2" stroke="#DC1616" strokeWidth="2" />
          <line x1="130" y1="48" x2="158" y2="48" stroke="currentColor" strokeWidth="2" />
          <line x1="130" y1="62" x2="158" y2="62" stroke="currentColor" strokeWidth="2" />
          <line x1="130" y1="76" x2="158" y2="76" stroke="currentColor" strokeWidth="2" />
          <line x1="130" y1="90" x2="158" y2="90" stroke="currentColor" strokeWidth="2" />
          <path d="M32 50 H46 M32 70 H46 M32 90 H46" stroke="#DC1616" strokeWidth="2.5" />
          <path d="M174 50 H188 M174 70 H188 M174 90 H188" stroke="currentColor" strokeWidth="2" />
        </svg>
      ) : part.schematicType === 'suspension' ? (
        <svg
          viewBox="0 0 220 140"
          className="relative z-10 h-28 w-44 text-white/80"
          fill="none"
          aria-hidden="true"
        >
          <rect x="96" y="16" width="28" height="12" rx="2" stroke="currentColor" strokeWidth="2" />
          <line x1="110" y1="28" x2="110" y2="118" stroke="currentColor" strokeWidth="3" />
          <path
            d="M84 40 L136 52 L84 64 L136 76 L84 88 L136 100"
            stroke="#DC1616"
            strokeWidth="3"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          <circle cx="110" cy="122" r="9" stroke="currentColor" strokeWidth="2" />
        </svg>
      ) : (
        <div className="relative z-10 flex h-16 w-16 items-center justify-center border border-white/15 bg-[#12100F] text-[#DC1616]">
          {part.category === 'Wheels & Brakes' ? (
            <Disc className="h-8 w-8" />
          ) : part.category === 'Body & Lighting' ? (
            <Lightbulb className="h-8 w-8" />
          ) : part.category === 'Electrical & ECU' ? (
            <Cpu className="h-8 w-8" />
          ) : (
            <Wrench className="h-8 w-8" />
          )}
        </div>
      )}

      {part.oemNumber && (
        <span className="relative z-10 mt-3 font-mono text-xs tracking-wider text-neutral-400">
          {part.oemNumber}
        </span>
      )}
    </div>
  );
}
