import React, { useCallback, useEffect, useState } from 'react';
import { apiFetch } from '../services/apiFetch';

interface GoogleSheetsStatus {
  enabled: boolean;
  spreadsheetId: string;
  spreadsheetUrl: string | null;
  tokenConfigured: boolean;
  tokenMasked: string | null;
  source: 'db' | 'env' | 'none';
  lastSyncAt: string | null;
  lastSyncStatus: string | null;
  lastSyncError: string | null;
}

const formatDateTime = (value: string | null): string => {
  if (!value) return 'Nunca';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString('es-HN', { dateStyle: 'medium', timeStyle: 'short' });
};

export const GoogleSheetsSyncCard: React.FC = () => {
  const [status, setStatus] = useState<GoogleSheetsStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [rotating, setRotating] = useState(false);
  const [spreadsheetInput, setSpreadsheetInput] = useState('');
  const [enabledDraft, setEnabledDraft] = useState(false);
  const [revealedToken, setRevealedToken] = useState('');
  const [feedback, setFeedback] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  const applyStatus = useCallback((next: GoogleSheetsStatus, syncDraft = true) => {
    setStatus(next);
    if (syncDraft) {
      setSpreadsheetInput(next.spreadsheetId || '');
      setEnabledDraft(Boolean(next.enabled));
    }
  }, []);

  const loadStatus = useCallback(async () => {
    try {
      const res = await apiFetch('/integrations/google-sheets');
      const data = await res.json().catch(() => null);
      if (res.ok && data) applyStatus(data as GoogleSheetsStatus, true);
    } catch {
      // se muestra el estado vacío
    } finally {
      setLoading(false);
    }
  }, [applyStatus]);

  useEffect(() => {
    void loadStatus();
  }, [loadStatus]);

  const save = async () => {
    setSaving(true);
    setFeedback(null);
    try {
      const res = await apiFetch('/integrations/google-sheets', {
        method: 'PUT',
        body: JSON.stringify({
          spreadsheetId: spreadsheetInput.trim(),
          enabled: enabledDraft,
        }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data?.ok) {
        throw new Error(data?.message || 'No se pudo guardar la configuración de Google Sheets.');
      }
      applyStatus(data.status as GoogleSheetsStatus, true);
      setFeedback({ type: 'success', text: data.status?.enabled ? 'Sincronización con Google Sheets activada.' : 'Configuración guardada (sincronización desactivada).' });
    } catch (err) {
      setFeedback({ type: 'error', text: err instanceof Error ? err.message : 'No se pudo guardar la configuración.' });
    } finally {
      setSaving(false);
    }
  };

  const rotateToken = async () => {
    setRotating(true);
    setFeedback(null);
    try {
      const res = await apiFetch('/integrations/google-sheets', {
        method: 'PUT',
        body: JSON.stringify({
          rotateToken: true,
          ...(spreadsheetInput.trim() ? { spreadsheetId: spreadsheetInput.trim() } : {}),
        }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data?.ok) {
        throw new Error(data?.message || 'No se pudo generar el token.');
      }
      applyStatus(data.status as GoogleSheetsStatus, true);
      if (data.token) setRevealedToken(String(data.token));
      setFeedback({ type: 'success', text: 'Token generado. Cópialo en el script de Apps Script; no se volverá a mostrar completo.' });
    } catch (err) {
      setFeedback({ type: 'error', text: err instanceof Error ? err.message : 'No se pudo generar el token.' });
    } finally {
      setRotating(false);
    }
  };

  const copyToken = async () => {
    if (!revealedToken) return;
    try {
      await navigator.clipboard.writeText(revealedToken);
      setFeedback({ type: 'success', text: 'Token copiado al portapapeles.' });
    } catch {
      setFeedback({ type: 'error', text: 'No se pudo copiar automáticamente. Selecciona el token manualmente.' });
    }
  };

  return (
    <section className="relative overflow-hidden rounded-3xl border border-emerald-500/25 bg-[#070c18]/90 p-5 shadow-[0_10px_30px_rgba(0,0,0,0.6)] backdrop-blur-2xl md:p-6 space-y-5">
      <div className="absolute inset-x-0 top-0 h-[2px] bg-gradient-to-r from-transparent via-emerald-400 to-teal-300" />
      <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between border-b border-emerald-500/15 pb-4">
        <div className="flex items-start gap-3">
          <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-emerald-500/35 bg-emerald-500/10 text-emerald-300">
            <span aria-hidden="true" className="material-symbols-outlined text-[22px]">table_view</span>
          </div>
          <div>
            <h2 className="font-mono text-sm font-black uppercase tracking-wider text-white">
              Nómina · Sincronización con Google Sheets
            </h2>
            <p className="mt-1 max-w-2xl text-xs text-slate-400">
              Radar envía la nómina, comisiones, amonestaciones y el histórico de gastos al archivo de Google Sheets. La tabla manual de adelantos, pagos realizados y pendientes atrasados vuelve a Radar automáticamente.
            </p>
          </div>
        </div>
        <div className="flex items-center gap-3 shrink-0">
          <span className={`rounded-full px-2.5 py-0.5 font-mono text-[10px] font-bold uppercase border ${
            status?.enabled
              ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300'
              : 'border-slate-500/35 bg-slate-500/10 text-slate-300'
          }`}>
            {status?.enabled ? 'Sincronización ON' : 'Desactivada'}
          </span>
        </div>
      </div>

      {loading ? (
        <p className="text-xs text-slate-400">Cargando estado…</p>
      ) : (
        <>
          <div className="grid gap-4 md:grid-cols-2">
            <div>
              <label htmlFor="google-sheets-spreadsheet" className="block text-[11px] font-bold uppercase tracking-wider text-slate-400">
                Archivo de Google Sheets (ID o URL)
              </label>
              <input
                id="google-sheets-spreadsheet"
                type="text"
                value={spreadsheetInput}
                onChange={(event) => setSpreadsheetInput(event.target.value)}
                placeholder="https://docs.google.com/spreadsheets/d/..."
                className="mt-1.5 w-full rounded-xl border border-slate-700 bg-slate-950/80 px-3 py-2 text-xs text-slate-100 outline-none focus:border-emerald-400"
              />
              {status?.spreadsheetUrl && (
                <a
                  href={status.spreadsheetUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="mt-1.5 inline-flex text-[11px] font-semibold text-emerald-300 hover:text-emerald-200"
                >
                  Abrir archivo configurado
                </a>
              )}
            </div>
            <div className="space-y-2">
              <span className="block text-[11px] font-bold uppercase tracking-wider text-slate-400">Token de sincronización</span>
              <div className="flex flex-wrap items-center gap-2">
                <code className="rounded-lg border border-slate-700 bg-slate-950/80 px-2.5 py-1.5 font-mono text-[11px] text-slate-300">
                  {status?.tokenConfigured ? status.tokenMasked : 'Sin token'}
                </code>
                <button
                  type="button"
                  onClick={() => void rotateToken()}
                  disabled={rotating}
                  className="rounded-xl border border-emerald-500/40 bg-emerald-500/10 px-3 py-1.5 text-xs font-bold text-emerald-300 transition hover:bg-emerald-500/20 disabled:opacity-50 cursor-pointer"
                >
                  {rotating ? 'Generando…' : status?.tokenConfigured ? 'Generar nuevo token' : 'Generar token'}
                </button>
              </div>
              {revealedToken && (
                <div className="rounded-xl border border-amber-500/40 bg-amber-500/10 p-2.5">
                  <p className="text-[11px] text-amber-200">Copia este token en el script de Apps Script ahora; no se volverá a mostrar completo.</p>
                  <div className="mt-2 flex items-center gap-2">
                    <input
                      readOnly
                      value={revealedToken}
                      onFocus={(event) => event.currentTarget.select()}
                      className="min-w-0 flex-1 rounded-lg border border-amber-500/30 bg-slate-950/80 px-2 py-1 font-mono text-[11px] text-amber-100"
                    />
                    <button
                      type="button"
                      onClick={() => void copyToken()}
                      className="rounded-lg border border-amber-500/40 bg-amber-500/15 px-2.5 py-1 text-[11px] font-bold text-amber-100 cursor-pointer"
                    >
                      Copiar
                    </button>
                  </div>
                </div>
              )}
            </div>
          </div>

          <div className="grid gap-3 rounded-2xl border border-slate-700/70 bg-slate-950/60 p-4 sm:grid-cols-3">
            <div>
              <p className="text-[10px] font-bold uppercase tracking-wider text-slate-500">Última sincronización</p>
              <p className="mt-1 text-xs font-semibold text-slate-200">{formatDateTime(status?.lastSyncAt || null)}</p>
            </div>
            <div>
              <p className="text-[10px] font-bold uppercase tracking-wider text-slate-500">Resultado</p>
              <p className={`mt-1 text-xs font-semibold ${status?.lastSyncStatus === 'ok' ? 'text-emerald-300' : status?.lastSyncStatus === 'error' ? 'text-amber-300' : 'text-slate-300'}`}>
                {status?.lastSyncStatus === 'ok' ? 'Correcto' : status?.lastSyncStatus === 'error' ? 'Con error' : 'Sin sincronizaciones'}
              </p>
            </div>
            <div>
              <p className="text-[10px] font-bold uppercase tracking-wider text-slate-500">Origen</p>
              <p className="mt-1 text-xs font-semibold text-slate-200">{status?.source === 'db' ? 'Configuración guardada' : status?.source === 'env' ? 'Variables de entorno' : 'Sin configurar'}</p>
            </div>
            {status?.lastSyncError && (
              <div className="sm:col-span-3">
                <p className="text-[10px] font-bold uppercase tracking-wider text-amber-400">Último error</p>
                <p className="mt-1 break-words text-xs text-amber-200">{status.lastSyncError}</p>
              </div>
            )}
          </div>

          <div className="rounded-2xl border border-slate-700/70 bg-slate-950/60 p-4 text-xs text-slate-300 space-y-2">
            <p className="font-bold text-slate-100">Cómo conectar el archivo</p>
            <ol className="list-decimal space-y-1 pl-5 text-[11px] text-slate-400">
              <li>Pega aquí la URL o el ID del archivo nuevo de Google Sheets (nunca el archivo viejo de trabajo).</li>
              <li>Genera el token y cópialo en la constante <code className="text-emerald-300">RADAR_SYNC_TOKEN</code> del script de Apps Script vinculado al archivo.</li>
              <li>En el archivo de Google Sheets abre <strong>Extensiones → Apps Script</strong>, pega el script, ejecuta <code className="text-emerald-300">setup()</code> y autoriza los permisos.</li>
              <li>Activa la sincronización y guarda. Apps Script sincroniza cada 5 minutos y al editar la tabla manual.</li>
            </ol>
          </div>

          <div className="flex flex-wrap items-center gap-3">
            <label className="inline-flex items-center gap-2 text-xs font-semibold text-slate-300">
              <input
                type="checkbox"
                checked={enabledDraft}
                onChange={(event) => setEnabledDraft(event.target.checked)}
                className="h-4 w-4 accent-emerald-500"
              />
              Activar sincronización automática
            </label>
            <button
              type="button"
              onClick={() => void save()}
              disabled={saving}
              className="rounded-xl bg-emerald-500 px-4 py-2 text-xs font-black text-slate-950 transition hover:bg-emerald-400 disabled:opacity-50 cursor-pointer"
            >
              {saving ? 'Guardando…' : 'Guardar configuración'}
            </button>
          </div>
        </>
      )}

      {feedback && (
        <p className={`text-xs font-semibold ${feedback.type === 'success' ? 'text-emerald-300' : 'text-amber-300'}`}>
          {feedback.text}
        </p>
      )}
    </section>
  );
};
