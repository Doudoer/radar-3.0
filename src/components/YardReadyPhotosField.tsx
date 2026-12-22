import React, { useRef, useState } from 'react';
import { uploadOrderFile } from '../services/orderFiles';
import { YARD_READY_PHOTOS_MAX, YARD_READY_PHOTOS_MIN } from '../utils/yardReadyPhotos';

interface YardReadyPhotosFieldProps {
  orderId: string;
  photos: string[];
  onChange: (photos: string[]) => void;
  disabled?: boolean;
  onBusyChange?: (busy: boolean) => void;
  minPhotos?: number;
  maxPhotos?: number;
}

const YardReadyPhotosField: React.FC<YardReadyPhotosFieldProps> = ({
  orderId,
  photos,
  onChange,
  disabled = false,
  onBusyChange,
  minPhotos = YARD_READY_PHOTOS_MIN,
  maxPhotos = YARD_READY_PHOTOS_MAX,
}) => {
  const cameraInputRef = useRef<HTMLInputElement>(null);
  const galleryInputRef = useRef<HTMLInputElement>(null);
  const [uploading, setUploading] = useState(false);
  const [progress, setProgress] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const busy = uploading || disabled;
  const optional = minPhotos === 0;
  const remaining = Math.max(0, maxPhotos - photos.length);
  const missing = Math.max(0, minPhotos - photos.length);
  const canAddMore = remaining > 0;

  const handleFilesSelected = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const input = event.currentTarget;
    const files: File[] = Array.from(input.files || []);
    input.value = '';
    if (!files.length) return;
    setErrorMessage(null);
    if (photos.length >= maxPhotos) {
      setErrorMessage(`Ya subiste el máximo de ${maxPhotos} fotos.`);
      return;
    }
    const batch: File[] = files.slice(0, remaining);
    const skipped = files.length - batch.length;
    setUploading(true);
    onBusyChange?.(true);
    const uploaded: string[] = [];
    const failed: string[] = [];
    let lastError = '';
    try {
      for (let index = 0; index < batch.length; index += 1) {
        setProgress(`Subiendo foto ${index + 1} de ${batch.length}...`);
        try {
          const url = await uploadOrderFile(orderId, batch[index], false, 'yard');
          uploaded.push(url);
        } catch (error) {
          failed.push(batch[index].name);
          lastError = error instanceof Error ? error.message : '';
        }
      }
      if (uploaded.length) onChange([...photos, ...uploaded]);
      const problems: string[] = [];
      if (failed.length) problems.push(`No se pudieron subir: ${failed.join(', ')}.${lastError ? ` (${lastError})` : ''}`);
      if (skipped > 0) problems.push(`Se omitieron ${skipped} fotos por el máximo de ${maxPhotos}.`);
      if (problems.length) setErrorMessage(problems.join(' '));
    } finally {
      setUploading(false);
      setProgress(null);
      onBusyChange?.(false);
    }
  };

  const handleRemove = (index: number) => {
    if (busy) return;
    onChange(photos.filter((_, photoIndex) => photoIndex !== index));
  };

  return (
    <div className="space-y-2.5 font-mono">
      <div className="flex items-center justify-between gap-2">
        <span className="text-[11.5px] font-bold text-slate-200 flex items-center gap-1.5">
          <span aria-hidden="true" className="material-symbols-outlined text-[16px] text-amber-400">photo_camera</span>
          Fotos de la pieza lista{optional ? ' (opcional)' : ''}
        </span>
        <span className={`text-[10.5px] font-bold px-2 py-0.5 rounded-lg border ${optional || photos.length >= minPhotos ? 'bg-emerald-500/15 border-emerald-500/30 text-emerald-300' : 'bg-amber-500/15 border-amber-500/30 text-amber-300'}`}>
          {photos.length}/{maxPhotos}
        </span>
      </div>
      <p className="text-[10.5px] text-slate-400 leading-relaxed">
        {optional
          ? `Adjunta hasta ${maxPhotos} fotos claras de la pieza física si están disponibles. Se enviarán al super administrador por WhatsApp.`
          : `Toma o selecciona mínimo ${minPhotos} y máximo ${maxPhotos} fotos claras de la pieza física. Se enviarán al super administrador por WhatsApp.`}
      </p>

      <input
        ref={cameraInputRef}
        type="file"
        accept="image/*"
        capture="environment"
        className="hidden"
        onChange={handleFilesSelected}
      />
      <input
        ref={galleryInputRef}
        type="file"
        accept="image/jpeg,image/png,image/webp,image/gif"
        multiple
        className="hidden"
        onChange={handleFilesSelected}
      />

      <div className="grid grid-cols-2 gap-2">
        <button
          type="button"
          disabled={busy || !canAddMore}
          onClick={() => cameraInputRef.current?.click()}
          className="min-h-[44px] px-2.5 rounded-xl bg-slate-800 hover:bg-slate-700 border border-slate-600/70 disabled:opacity-40 disabled:cursor-not-allowed text-slate-100 text-[11px] font-bold flex items-center justify-center gap-1.5 transition-colors cursor-pointer"
        >
          <span aria-hidden="true" className="material-symbols-outlined text-[17px]">photo_camera</span>
          Tomar foto
        </button>
        <button
          type="button"
          disabled={busy || !canAddMore}
          onClick={() => galleryInputRef.current?.click()}
          className="min-h-[44px] px-2.5 rounded-xl bg-slate-800 hover:bg-slate-700 border border-slate-600/70 disabled:opacity-40 disabled:cursor-not-allowed text-slate-100 text-[11px] font-bold flex items-center justify-center gap-1.5 transition-colors cursor-pointer"
        >
          <span aria-hidden="true" className="material-symbols-outlined text-[17px]">photo_library</span>
          Galería
        </button>
      </div>

      {progress && (
        <div role="status" aria-live="polite" className="flex items-center gap-2 text-[11px] text-amber-300 bg-amber-500/10 border border-amber-500/25 rounded-lg px-2.5 py-2">
          <span aria-hidden="true" className="material-symbols-outlined text-[15px] animate-spin">progress_activity</span>
          <span>{progress}</span>
        </div>
      )}

      {errorMessage && (
        <div role="alert" className="text-[10.5px] leading-relaxed text-amber-200 bg-amber-500/10 border border-amber-500/30 rounded-lg px-2.5 py-2">
          {errorMessage}
        </div>
      )}

      {photos.length > 0 && (
        <div className="grid grid-cols-3 gap-2">
          {photos.map((photo, index) => (
            <div key={photo} className="relative aspect-square rounded-xl overflow-hidden border border-slate-700 bg-slate-950">
              <img src={photo} alt={`Foto de pieza lista ${index + 1}`} className="w-full h-full object-cover" loading="lazy" />
              <span className="absolute bottom-1 left-1 px-1.5 py-0.5 rounded bg-black/75 text-[9.5px] font-bold text-white">
                #{index + 1}
              </span>
              <button
                type="button"
                disabled={busy}
                onClick={() => handleRemove(index)}
                aria-label={`Quitar foto ${index + 1}`}
                title="Quitar foto"
                className="absolute top-1 right-1 w-7 h-7 rounded-lg bg-black/80 hover:bg-rose-600 disabled:opacity-40 text-white flex items-center justify-center transition-colors cursor-pointer"
              >
                <span aria-hidden="true" className="material-symbols-outlined text-[15px]">delete</span>
              </button>
            </div>
          ))}
        </div>
      )}

      <div className={`text-[10.5px] font-bold ${!optional && missing > 0 ? 'text-amber-300' : 'text-emerald-300'}`}>
        {optional
          ? photos.length === 0
            ? 'Sin fotos. Puedes confirmar con la autorización del dueño.'
            : `${photos.length} ${photos.length === 1 ? 'foto lista' : 'fotos listas'} para enviar.`
          : missing > 0
            ? `Faltan ${missing} ${missing === 1 ? 'foto' : 'fotos'} para confirmar.`
            : `${photos.length} ${photos.length === 1 ? 'foto lista' : 'fotos listas'} para enviar.`}
      </div>
    </div>
  );
};

export default YardReadyPhotosField;
