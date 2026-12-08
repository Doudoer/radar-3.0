import React, { useCallback, useEffect, useState } from 'react';
import { apiFetch } from '../services/apiFetch';
import {
  InvPortalUser,
  isBrowserOnline,
  isLikelyNetworkError,
  readRememberedInvPortalSession,
  readRememberedInvPortalUser,
  writeRememberedInvPortalSession,
} from '../services/offlineInventoryStore';
import { InventoryMobileApp } from './InventoryMobileApp';

interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
}

const KEYPAD_DIGITS = ['1', '2', '3', '4', '5', '6', '7', '8', '9'];

export const InventoryPortalView: React.FC = () => {
  const [checking, setChecking] = useState(true);
  const [authenticated, setAuthenticated] = useState(false);
  const [viewer, setViewer] = useState<InvPortalUser | null>(null);
  const [loginMode, setLoginMode] = useState<'code' | 'user'>('code');
  const [code, setCode] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [useTextInput, setUseTextInput] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [installPrompt, setInstallPrompt] = useState<BeforeInstallPromptEvent | null>(null);

  useEffect(() => {
    const manifestLink = document.querySelector<HTMLLinkElement>('link[rel="manifest"]');
    const previousManifestHref = manifestLink?.getAttribute('href') || null;
    if (manifestLink) {
      manifestLink.setAttribute('href', '/manifest-inv.json');
    }

    const appleTitle = document.querySelector<HTMLMetaElement>('meta[name="apple-mobile-web-app-title"]');
    const previousAppleTitle = appleTitle?.getAttribute('content') || null;
    if (appleTitle) {
      appleTitle.setAttribute('content', 'Inventario');
    }

    const previousTitle = document.title;
    document.title = 'RADAR · Portal de Inventario';

    const onBeforeInstall = (event: Event) => {
      event.preventDefault();
      setInstallPrompt(event as BeforeInstallPromptEvent);
    };
    window.addEventListener('beforeinstallprompt', onBeforeInstall);

    return () => {
      window.removeEventListener('beforeinstallprompt', onBeforeInstall);
      if (manifestLink && previousManifestHref) {
        manifestLink.setAttribute('href', previousManifestHref);
      }
      if (appleTitle && previousAppleTitle) {
        appleTitle.setAttribute('content', previousAppleTitle);
      }
      document.title = previousTitle;
    };
  }, []);

  const triggerInstall = async () => {
    if (!installPrompt) return;
    await installPrompt.prompt();
    const result = await installPrompt.userChoice.catch(() => ({ outcome: 'dismissed' as const }));
    if (result.outcome === 'accepted') {
      setInstallPrompt(null);
    }
  };

  useEffect(() => {
    let active = true;
    const remembered = readRememberedInvPortalSession();
    const rememberedUser = readRememberedInvPortalUser();

    const check = async () => {
      if (!isBrowserOnline()) {
        if (active) {
          setAuthenticated(remembered);
          if (remembered) setViewer(rememberedUser);
          if (!remembered) {
            setError('Sin conexión a internet. Conéctate la primera vez para validar el acceso.');
          }
          setChecking(false);
        }
        return;
      }

      try {
        const res = await apiFetch('/inventory/portal-session');
        const data = await res.json().catch(() => ({}));
        const isAuthed = Boolean(res.ok && data.authenticated);
        const sessionUser = (data.user as InvPortalUser | null) || null;
        if (isAuthed) {
          writeRememberedInvPortalSession(true, sessionUser);
        } else if (res.status === 401 || res.ok) {
          writeRememberedInvPortalSession(false);
        }
        if (active) {
          setAuthenticated(isAuthed);
          setViewer(isAuthed ? sessionUser : null);
        }
      } catch (err) {
        // Si hay corte de señal o el servidor no responde, mantener sesión recordada para modo offline
        if (active) {
          if (remembered && isLikelyNetworkError(err)) {
            setAuthenticated(true);
            setViewer(rememberedUser);
          } else {
            setAuthenticated(false);
            setViewer(null);
          }
        }
      } finally {
        if (active) setChecking(false);
      }
    };
    void check();
    return () => { active = false; };
  }, []);

  useEffect(() => {
    if (!authenticated) return;
    const onUnauthorized = () => {
      writeRememberedInvPortalSession(false);
      setAuthenticated(false);
      setViewer(null);
      setError('Tu sesión expiró. Vuelve a ingresar con tu código o usuario.');
    };
    window.addEventListener('radar:unauthorized', onUnauthorized);
    return () => window.removeEventListener('radar:unauthorized', onUnauthorized);
  }, [authenticated]);

  const submitCode = useCallback(async (rawCode: string) => {
    const cleaned = rawCode.trim();
    if (!cleaned) {
      setError('Ingresa el código de acceso.');
      return;
    }
    if (!isBrowserOnline()) {
      setError('Sin conexión a internet. Conéctate una vez para validar el código en este dispositivo.');
      return;
    }
    setBusy(true);
    setError('');
    try {
      const response = await apiFetch('/inventory/portal-auth', {
        method: 'POST',
        body: JSON.stringify({ code: cleaned }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        throw new Error(data.message || 'Código incorrecto.');
      }
      writeRememberedInvPortalSession(true, null);
      setCode('');
      setViewer(null);
      setAuthenticated(true);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'No se pudo validar el código.');
    } finally {
      setBusy(false);
    }
  }, []);

  const submitUserLogin = async (event: React.FormEvent) => {
    event.preventDefault();
    const cleanEmail = email.trim();
    if (!cleanEmail || !password) {
      setError('Ingresa tu correo y contraseña.');
      return;
    }
    if (!isBrowserOnline()) {
      setError('Sin conexión a internet. Conéctate para iniciar sesión con tu usuario.');
      return;
    }
    setBusy(true);
    setError('');
    try {
      const response = await apiFetch('/inventory/portal-user-auth', {
        method: 'POST',
        body: JSON.stringify({ email: cleanEmail, password }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        throw new Error(data.message || 'Correo o contraseña incorrectos.');
      }
      const sessionUser = (data.user as InvPortalUser | null) || null;
      writeRememberedInvPortalSession(true, sessionUser);
      setPassword('');
      setViewer(sessionUser);
      setAuthenticated(true);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'No se pudo iniciar sesión.');
    } finally {
      setBusy(false);
    }
  };

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    await submitCode(code);
  };

  const pressDigit = useCallback((digit: string) => {
    if (busy) return;
    setError('');
    setCode((prev) => (prev.length >= 12 ? prev : `${prev}${digit}`));
  }, [busy]);

  const pressBackspace = useCallback(() => {
    if (busy) return;
    setError('');
    setCode((prev) => prev.slice(0, -1));
  }, [busy]);

  useEffect(() => {
    if (checking || authenticated || useTextInput || loginMode !== 'code') return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      if (/^[0-9]$/.test(event.key)) {
        event.preventDefault();
        pressDigit(event.key);
      } else if (event.key === 'Backspace') {
        event.preventDefault();
        pressBackspace();
      } else if (event.key === 'Escape') {
        event.preventDefault();
        setCode('');
        setError('');
      } else if (event.key === 'Enter' && code.trim().length > 0) {
        event.preventDefault();
        void submitCode(code);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [checking, authenticated, useTextInput, loginMode, code, pressDigit, pressBackspace, submitCode]);

  const logout = async () => {
    writeRememberedInvPortalSession(false);
    try {
      if (isBrowserOnline()) {
        await apiFetch('/inventory/portal-logout', { method: 'POST' });
      }
    } catch { /* ignore */ }
    setAuthenticated(false);
    setViewer(null);
    setEmail('');
    setPassword('');
    setLoginMode('code');
  };

  if (checking) {
    return (
      <div className="min-h-screen w-full flex items-center justify-center bg-[var(--bg-primary)] text-[var(--text-secondary)] text-sm">
        Verificando acceso al Portal de Inventario…
      </div>
    );
  }

  if (!authenticated) {
    const dotCount = Math.max(4, code.length);
    const displayHost = typeof window !== 'undefined' && window.location.hostname
      ? window.location.hostname
      : 'inv.radar-rsy.store';

    return (
      <div className="min-h-screen w-full flex items-center justify-center bg-[var(--bg-primary)] text-[var(--text-primary)] p-4">
        <div className="w-full max-w-md rounded-3xl border border-[var(--border-subtle)] bg-[var(--bg-card)] p-6 sm:p-8 shadow-2xl space-y-5">
          <div className="flex items-center gap-3">
            <div className="w-12 h-12 rounded-2xl bg-cyan-500/15 border border-cyan-500/35 text-cyan-500 flex items-center justify-center shrink-0">
              <span aria-hidden="true" className="material-symbols-outlined text-[26px]">inventory_2</span>
            </div>
            <div>
              <span className="text-[11px] font-bold uppercase tracking-wider text-cyan-500 block">
                Portal Inventario · {displayHost}
              </span>
              <h1 className="text-xl font-black text-[var(--text-heading)]">Inventario &amp; HOLD</h1>
            </div>
          </div>

          <div role="tablist" aria-label="Modo de acceso al inventario" className="grid grid-cols-2 gap-1 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-1">
            <button
              type="button"
              role="tab"
              aria-selected={loginMode === 'code'}
              onClick={() => { setLoginMode('code'); setError(''); }}
              className={`rounded-lg py-2 text-xs font-bold transition-all cursor-pointer ${loginMode === 'code' ? 'bg-[var(--brand-solid)] !text-white shadow' : 'text-[var(--text-secondary)] hover:text-[var(--text-heading)]'}`}
            >
              Código de acceso
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={loginMode === 'user'}
              onClick={() => { setLoginMode('user'); setError(''); setCode(''); }}
              className={`rounded-lg py-2 text-xs font-bold transition-all cursor-pointer ${loginMode === 'user' ? 'bg-[var(--brand-solid)] !text-white shadow' : 'text-[var(--text-secondary)] hover:text-[var(--text-heading)]'}`}
            >
              Usuario y contraseña
            </button>
          </div>

          <p className="text-xs text-[var(--text-muted)] leading-relaxed">
            {loginMode === 'code'
              ? 'Ingresa el código global de Inventario configurado en Seguridad & Control de Acceso.'
              : 'Inicia sesión con tu correo y contraseña de Radar. Solo el administrador puede eliminar piezas del inventario.'}
          </p>

          {error && (
            <div
              role="alert"
              className="rounded-xl border border-rose-500/40 bg-rose-500/10 p-3 text-xs text-rose-500 dark:text-rose-300 font-mono flex items-center gap-2"
            >
              <span aria-hidden="true" className="material-symbols-outlined text-[18px]">error</span>
              <span>{error}</span>
            </div>
          )}

          {loginMode === 'user' ? (
            <form onSubmit={submitUserLogin} className="space-y-4">
              <label className="block space-y-1.5">
                <span className="text-xs font-bold uppercase tracking-wider text-[var(--text-secondary)]">Correo</span>
                <input
                  type="email"
                  autoFocus
                  autoComplete="username"
                  inputMode="email"
                  value={email}
                  disabled={busy}
                  onChange={event => setEmail(event.target.value)}
                  placeholder="tu@correo.com"
                  className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-4 py-3 text-sm text-[var(--text-heading)] focus:outline-none focus:ring-2 focus:ring-[var(--brand-solid)]/40"
                />
              </label>
              <label className="block space-y-1.5">
                <span className="text-xs font-bold uppercase tracking-wider text-[var(--text-secondary)]">Contraseña</span>
                <input
                  type="password"
                  autoComplete="current-password"
                  value={password}
                  disabled={busy}
                  onChange={event => setPassword(event.target.value)}
                  placeholder="Tu contraseña"
                  className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-4 py-3 text-sm text-[var(--text-heading)] focus:outline-none focus:ring-2 focus:ring-[var(--brand-solid)]/40"
                />
              </label>
              <button
                type="submit"
                disabled={busy || !email.trim() || !password}
                className="w-full rounded-xl bg-[var(--brand-solid)] hover:bg-[var(--brand-hover)] !text-white font-bold py-3 text-sm flex items-center justify-center gap-2 transition-all cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
              >
                <span aria-hidden="true" className="material-symbols-outlined text-[18px]">person</span>
                <span>{busy ? 'Iniciando sesión…' : 'Entrar con usuario'}</span>
              </button>
            </form>
          ) : !useTextInput ? (
            <div className="space-y-4">
              <div className="text-center">
                <p className="text-xs font-mono font-bold uppercase tracking-wider text-[var(--text-secondary)] mb-3">
                  Marca el código de acceso
                </p>
                <div className="flex items-center justify-center gap-3 flex-wrap" aria-hidden="true">
                  {Array.from({ length: dotCount }).map((_, index) => (
                    <span
                      key={index}
                      className={`h-4 w-4 rounded-full border-2 transition-all ${
                        index < code.length
                          ? 'border-[var(--brand-solid)] bg-[var(--brand-solid)] shadow-[0_0_10px_rgba(79,70,229,0.45)]'
                          : 'border-[var(--border-subtle)] bg-transparent'
                      }`}
                    />
                  ))}
                </div>
                <p role="status" aria-live="polite" className="sr-only">
                  {code.length} dígitos ingresados
                </p>
              </div>

              <div role="group" aria-label="Teclado numérico del código de inventario" className="grid grid-cols-3 gap-2.5">
                {KEYPAD_DIGITS.map((digit) => (
                  <button
                    key={digit}
                    type="button"
                    onClick={() => pressDigit(digit)}
                    disabled={busy}
                    aria-label={`Dígito ${digit}`}
                    className="h-14 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xl font-mono font-bold text-[var(--text-heading)] transition-all active:scale-[0.97] hover:border-[var(--brand-solid)] focus:outline-none disabled:opacity-50 cursor-pointer"
                  >
                    {digit}
                  </button>
                ))}
                <button
                  type="button"
                  onClick={() => { setCode(''); setError(''); }}
                  disabled={busy || code.length === 0}
                  aria-label="Borrar todo el código"
                  className="h-14 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] transition-all active:scale-[0.97] hover:border-[var(--brand-solid)] focus:outline-none disabled:opacity-40 cursor-pointer flex items-center justify-center"
                >
                  <span aria-hidden="true" className="material-symbols-outlined text-[20px]">delete_sweep</span>
                </button>
                <button
                  type="button"
                  onClick={() => pressDigit('0')}
                  disabled={busy}
                  aria-label="Dígito 0"
                  className="h-14 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xl font-mono font-bold text-[var(--text-heading)] transition-all active:scale-[0.97] hover:border-[var(--brand-solid)] focus:outline-none disabled:opacity-50 cursor-pointer"
                >
                  0
                </button>
                <button
                  type="button"
                  onClick={pressBackspace}
                  disabled={busy || code.length === 0}
                  aria-label="Borrar el último dígito"
                  className="h-14 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] transition-all active:scale-[0.97] hover:border-[var(--brand-solid)] focus:outline-none disabled:opacity-40 cursor-pointer flex items-center justify-center"
                >
                  <span aria-hidden="true" className="material-symbols-outlined text-[20px]">backspace</span>
                </button>
              </div>

              <button
                type="button"
                onClick={() => { void submitCode(code); }}
                disabled={busy || code.trim().length < 4}
                className="w-full rounded-xl bg-[var(--brand-solid)] hover:bg-[var(--brand-hover)] !text-white font-bold py-3 text-sm flex items-center justify-center gap-2 transition-all cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
              >
                <span aria-hidden="true" className="material-symbols-outlined text-[18px]">lock_open</span>
                <span>{busy ? 'Verificando código…' : 'Entrar al Portal de Inventario'}</span>
              </button>
            </div>
          ) : (
            <form onSubmit={submit} className="space-y-4">
              <label className="block space-y-1.5">
                <span className="text-xs font-bold uppercase tracking-wider text-[var(--text-secondary)]">
                  Código de acceso
                </span>
                <input
                  type="password"
                  autoFocus
                  autoComplete="one-time-code"
                  maxLength={64}
                  value={code}
                  disabled={busy}
                  onChange={event => setCode(event.target.value)}
                  placeholder="Ingresa el código de inventario"
                  className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-4 py-3 text-center text-lg font-mono tracking-[0.25em] text-[var(--text-heading)] focus:outline-none focus:ring-2 focus:ring-[var(--brand-solid)]/40"
                />
              </label>

              <button
                type="submit"
                disabled={busy || !code.trim()}
                className="w-full rounded-xl bg-[var(--brand-solid)] hover:bg-[var(--brand-hover)] !text-white font-bold py-3 text-sm flex items-center justify-center gap-2 transition-all cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
              >
                <span aria-hidden="true" className="material-symbols-outlined text-[18px]">lock_open</span>
                <span>{busy ? 'Verificando código…' : 'Entrar al Portal de Inventario'}</span>
              </button>
            </form>
          )}

          <div className="pt-1 text-center">
            {loginMode === 'code' ? (
              <button
                type="button"
                onClick={() => { setUseTextInput((v) => !v); setCode(''); setError(''); }}
                className="text-[11px] font-semibold text-[var(--text-muted)] hover:text-[var(--text-heading)] underline-offset-2 hover:underline cursor-pointer"
              >
                {useTextInput ? 'Usar pad numérico' : '¿Código con letras? Usar teclado completo'}
              </button>
            ) : (
              <p className="text-[11px] text-[var(--text-muted)]">
                Si no tienes usuario, usa la pestaña «Código de acceso».
              </p>
            )}
          </div>
        </div>
      </div>
    );
  }

  return (
    <InventoryMobileApp
      onLogout={() => { void logout(); }}
      canInstallPwa={Boolean(installPrompt)}
      onInstallPwa={() => { void triggerInstall(); }}
      viewer={viewer}
    />
  );
};
