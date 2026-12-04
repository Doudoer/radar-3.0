import React, { useEffect, useState } from 'react';
import { Order, OrderStatus } from '../types';
import { ordersApi } from '../services/ordersApi';

export type OrderSecurityModalMode = 'archive' | 'delete_archived';
type SecurityMethod = 'whatsapp' | 'totp';

interface OrderArchiveSecurityModalProps {
  order: Order;
  mode: OrderSecurityModalMode;
  isOpen: boolean;
  isSuperAdmin: boolean;
  onClose: () => void;
  onOrderArchived?: (updatedOrder: Order) => void;
  onOrderDeleted?: (orderId: string) => void;
  onToast?: (message: string) => void;
}

export const OrderArchiveSecurityModal: React.FC<OrderArchiveSecurityModalProps> = ({
  order,
  mode,
  isOpen,
  isSuperAdmin,
  onClose,
  onOrderArchived,
  onOrderDeleted,
  onToast,
}) => {
  const isDelete = mode === 'delete_archived';
  const [method, setMethod] = useState<SecurityMethod>('whatsapp');
  const [reason, setReason] = useState('');
  const [confirmOrderCode, setConfirmOrderCode] = useState('');
  const [code, setCode] = useState('');
  const [loading, setLoading] = useState(false);
  const [otpSent, setOtpSent] = useState(false);
  const [cooldown, setCooldown] = useState(0);
  const [targetPhoneMasked, setTargetPhoneMasked] = useState('');
  const [error, setError] = useState('');
  const [successMsg, setSuccessMsg] = useState('');

  useEffect(() => {
    if (!isOpen) {
      setMethod('whatsapp');
      setReason('');
      setConfirmOrderCode('');
      setCode('');
      setLoading(false);
      setOtpSent(false);
      setCooldown(0);
      setTargetPhoneMasked('');
      setError('');
      setSuccessMsg('');
    }
  }, [isOpen, mode, order.id]);

  useEffect(() => {
    if (cooldown <= 0) return;
    const timer = setTimeout(() => setCooldown((c) => Math.max(0, c - 1)), 1000);
    return () => clearTimeout(timer);
  }, [cooldown]);

  if (!isOpen || !isSuperAdmin) return null;

  const cleanCode = code.replace(/[^a-zA-Z0-9]/g, '').trim();
  const isCodeFormatValid = /^[0-9]{6}$/.test(cleanCode) || /^[a-zA-Z0-9]{8}$/.test(cleanCode);
  const isConfirmCodeMatch = !isDelete || confirmOrderCode.trim().toUpperCase() === order.code.trim().toUpperCase();

  const handleRequestOtp = async () => {
    if (reason.trim().length < 5) {
      setError('Por favor ingresa un motivo detallado (mínimo 5 caracteres).');
      return;
    }
    setLoading(true);
    setError('');
    try {
      const res = isDelete
        ? await ordersApi.requestDeleteArchivedOrderOtp(order.id, { reason: reason.trim() })
        : await ordersApi.requestArchiveOrderOtp(order.id, { reason: reason.trim() });
      setOtpSent(true);
      setCooldown(res.cooldownSeconds || 30);
      if (res.targetPhoneMasked) setTargetPhoneMasked(res.targetPhoneMasked);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'No fue posible enviar el código de seguridad.');
    } finally {
      setLoading(false);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (reason.trim().length < 5) {
      setError('Por favor ingresa un motivo detallado (mínimo 5 caracteres).');
      return;
    }
    if (isDelete && !isConfirmCodeMatch) {
      setError(`Escribe el código exacto de la orden (${order.code}) para confirmar.`);
      return;
    }
    if (!isCodeFormatValid) {
      setError('Ingresa un código de 6 dígitos (WhatsApp / Authenticator) o un código de respaldo de 8 caracteres.');
      return;
    }

    setLoading(true);
    setError('');
    try {
      if (isDelete) {
        const res = await ordersApi.deleteArchivedOrderAdmin(order.id, {
          code: cleanCode,
          reason: reason.trim(),
          confirmOrderCode: confirmOrderCode.trim(),
          version: order.version && order.version > 0 ? order.version : undefined,
          method,
        });
        setSuccessMsg(res.message || `Orden archivada #${order.code} eliminada exitosamente.`);
        setTimeout(() => {
          onClose();
          onOrderDeleted?.(order.id);
          window.dispatchEvent(new Event('radar:data-changed'));
          onToast?.(res.message || `Orden archivada #${order.code} eliminada.`);
        }, 1200);
      } else {
        const res = await ordersApi.archiveOrderAdmin(order.id, {
          code: cleanCode,
          reason: reason.trim(),
          version: order.version && order.version > 0 ? order.version : undefined,
          method,
        });
        const updatedOrder: Order = res.order ?? {
          ...order,
          status: 'archivado' as OrderStatus,
          scheduledPickupAt: undefined,
          auctionActive: false,
          version: (order.version || 1) + 1,
        };
        setSuccessMsg(res.message || `Orden #${order.code} archivada exitosamente.`);
        setTimeout(() => {
          onClose();
          onOrderArchived?.(updatedOrder);
          window.dispatchEvent(new Event('radar:data-changed'));
          onToast?.(res.message || `Orden #${order.code} archivada.`);
        }, 1200);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'No fue posible verificar el código de seguridad.');
    } finally {
      setLoading(false);
    }
  };

  const accentBorder = isDelete ? 'border-red-500/60 shadow-[0_0_50px_rgba(239,68,68,0.35)]' : 'border-amber-500/60 shadow-[0_0_50px_rgba(245,158,11,0.28)]';
  const headerAccent = isDelete ? 'text-red-400 border-red-500/20' : 'text-amber-300 border-amber-500/20';
  const bannerStyle = isDelete
    ? 'bg-red-950/40 border-red-500/30 text-red-200'
    : 'bg-amber-950/35 border-amber-500/30 text-amber-100';

  return (
    <div
      className="horizon-modal fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/85 backdrop-blur-md animate-fade-in"
      onClick={() => !loading && onClose()}
    >
      <div
        className={`cyber-card w-full max-w-lg p-6 ${accentBorder} space-y-4`}
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className={`flex items-center justify-between border-b pb-3 ${headerAccent}`}>
          <div className="flex items-center gap-2 font-mono font-bold text-sm">
            <span aria-hidden="true" className="material-symbols-outlined text-[22px]">
              {isDelete ? 'delete_forever' : 'archive'}
            </span>
            <span>
              {isDelete
                ? `Eliminar Orden Archivada · #${order.code}`
                : `Archivar Orden Administrativamente · #${order.code}`}
            </span>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={loading}
            aria-label="Cerrar modal"
            className="text-slate-400 hover:text-white transition-colors cursor-pointer"
          >
            <span aria-hidden="true" className="material-symbols-outlined text-[20px]">close</span>
          </button>
        </div>

        {successMsg ? (
          <div className="p-4 rounded-xl bg-emerald-500/20 border border-emerald-500/40 text-emerald-300 font-mono text-xs text-center flex items-center justify-center gap-2">
            <span aria-hidden="true" className="material-symbols-outlined text-[20px]">check_circle</span>
            <span>{successMsg}</span>
          </div>
        ) : (
          <form onSubmit={handleSubmit} className="space-y-4">
            {/* Security Explanation Banner */}
            <div className={`p-3.5 rounded-xl border text-xs font-mono space-y-1.5 ${bannerStyle}`}>
              <p className="font-bold flex items-center gap-1.5">
                <span aria-hidden="true" className="material-symbols-outlined text-[18px]">verified_user</span>
                {isDelete
                  ? 'Eliminación protegida · Exclusivo Super Administrador'
                  : 'Archivado protegido · Exclusivo Super Administrador'}
              </p>
              <p className="opacity-90 leading-relaxed">
                {isDelete
                  ? 'Esta orden ya se encuentra archivada. Al eliminarla desaparecerá permanentemente de las vistas del sistema y se depurarán sus archivos adjuntos, conservando el rastro en auditoría.'
                  : 'La orden pasará a estado Archivado y dejará de aparecer en las vistas activas. Si tenía una pieza reservada (no vendida), se liberará al inventario. Podrás consultarla en "Ver Archivadas".'}
              </p>
            </div>

            {/* Method Selector */}
            <div className="grid grid-cols-2 gap-2 p-1 rounded-xl bg-slate-950/70 border border-slate-800">
              <button
                type="button"
                onClick={() => {
                  if (method !== 'whatsapp') setCode('');
                  setMethod('whatsapp');
                  setError('');
                }}
                disabled={loading}
                className={`px-3 py-2 rounded-lg text-xs font-mono font-bold flex items-center justify-center gap-1.5 transition cursor-pointer ${
                  method === 'whatsapp'
                    ? 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/40'
                    : 'text-slate-400 hover:text-white'
                }`}
              >
                <span aria-hidden="true" className="material-symbols-outlined text-[16px]">chat</span>
                <span>OTP WhatsApp</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  if (method !== 'totp') setCode('');
                  setMethod('totp');
                  setError('');
                }}
                disabled={loading}
                className={`px-3 py-2 rounded-lg text-xs font-mono font-bold flex items-center justify-center gap-1.5 transition cursor-pointer ${
                  method === 'totp'
                    ? 'bg-cyan-500/20 text-cyan-300 border border-cyan-500/40'
                    : 'text-slate-400 hover:text-white'
                }`}
              >
                <span aria-hidden="true" className="material-symbols-outlined text-[16px]">passkey</span>
                <span>Authenticator / Respaldo</span>
              </button>
            </div>

            {/* Reason Input */}
            <div className="space-y-1.5">
              <label className="block text-[11px] font-mono uppercase tracking-wider text-slate-300 font-bold">
                Motivo {isDelete ? 'de la eliminación' : 'del archivado'} <span className="text-red-400">*</span>
              </label>
              <textarea
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                rows={2}
                maxLength={500}
                disabled={loading}
                placeholder={
                  isDelete
                    ? 'Ej: Orden de prueba archivada o duplicada sin impacto financiero...'
                    : 'Ej: Orden cerrada/histórica que ya no requiere seguimiento activo...'
                }
                className="w-full rounded-xl bg-slate-950/80 border border-slate-700/80 px-3 py-2 text-xs text-white placeholder-slate-500 focus:outline-none focus:border-cyan-400 font-mono"
              />
            </div>

            {/* Confirmation order code input for Delete Archived */}
            {isDelete && (
              <div className="space-y-1.5">
                <label className="block text-[11px] font-mono uppercase tracking-wider text-red-300 font-bold">
                  Escribe <span className="text-white select-all">{order.code}</span> para confirmar <span className="text-red-400">*</span>
                </label>
                <input
                  type="text"
                  value={confirmOrderCode}
                  onChange={(e) => setConfirmOrderCode(e.target.value)}
                  disabled={loading}
                  placeholder={order.code}
                  autoComplete="off"
                  className="w-full rounded-xl bg-slate-950/80 border border-red-500/40 px-3 py-2 text-xs text-white placeholder-slate-500 focus:outline-none focus:border-red-400 font-mono"
                />
              </div>
            )}

            {/* WhatsApp OTP Request Section */}
            {method === 'whatsapp' && (
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 p-3 rounded-xl bg-slate-900/70 border border-slate-700/70">
                <div className="text-[11px] font-mono text-slate-300">
                  {otpSent ? (
                    <span className="text-emerald-300">
                      Código enviado por WhatsApp {targetPhoneMasked ? `(${targetPhoneMasked})` : ''}. Válido por 5 min.
                    </span>
                  ) : (
                    <span>Solicita un código de un solo uso al WhatsApp del Super Administrador.</span>
                  )}
                </div>
                <button
                  type="button"
                  onClick={() => void handleRequestOtp()}
                  disabled={loading || cooldown > 0 || reason.trim().length < 5}
                  className="shrink-0 px-3 py-2 rounded-xl bg-emerald-500/20 hover:bg-emerald-500/30 border border-emerald-500/40 text-emerald-300 text-xs font-mono font-bold disabled:opacity-40 disabled:cursor-not-allowed transition cursor-pointer"
                >
                  {cooldown > 0 ? `Reenviar (${cooldown}s)` : otpSent ? 'Reenviar código' : 'Solicitar código OTP'}
                </button>
              </div>
            )}

            {/* Security Code Input */}
            {(method === 'totp' || otpSent) && (
              <div className="space-y-1.5">
                <label className="block text-[11px] font-mono uppercase tracking-wider text-slate-300 font-bold">
                  {method === 'whatsapp'
                    ? 'Código OTP recibido por WhatsApp (6 dígitos)'
                    : 'Código Google Authenticator (6 dígitos) o código de respaldo (8 caracteres)'}
                </label>
                <input
                  type="text"
                  inputMode={method === 'whatsapp' ? 'numeric' : 'text'}
                  value={code}
                  onChange={(e) => setCode(e.target.value.replace(/[^a-zA-Z0-9\s-]/g, '').slice(0, 14))}
                  disabled={loading}
                  placeholder={method === 'whatsapp' ? '000000' : '000000 o XXXX-XXXX'}
                  autoComplete="one-time-code"
                  className="w-full rounded-xl bg-slate-950/90 border border-cyan-500/40 px-3 py-2.5 text-center text-base tracking-[0.35em] font-mono font-bold text-white placeholder-slate-600 focus:outline-none focus:border-cyan-400"
                />
              </div>
            )}

            {error && (
              <div
                role="alert"
                className="p-3 rounded-xl bg-red-500/15 border border-red-500/40 text-red-300 text-xs font-mono flex items-start gap-2"
              >
                <span aria-hidden="true" className="material-symbols-outlined text-[16px] shrink-0 mt-0.5">error</span>
                <span>{error}</span>
              </div>
            )}

            {/* Footer Actions */}
            <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-800">
              <button
                type="button"
                onClick={onClose}
                disabled={loading}
                className="px-4 py-2 rounded-xl bg-slate-800/80 hover:bg-slate-700 text-slate-200 text-xs font-mono font-bold transition cursor-pointer disabled:opacity-50"
              >
                Cancelar
              </button>
              <button
                type="submit"
                disabled={
                  loading ||
                  reason.trim().length < 5 ||
                  !isCodeFormatValid ||
                  !isConfirmCodeMatch ||
                  (method === 'whatsapp' && !otpSent)
                }
                className={`px-4 py-2 rounded-xl text-xs font-mono font-bold flex items-center gap-1.5 transition cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed ${
                  isDelete
                    ? 'bg-red-600 hover:bg-red-500 text-white shadow-[0_0_20px_rgba(239,68,68,0.4)]'
                    : 'bg-amber-500 hover:bg-amber-400 text-slate-950 shadow-[0_0_20px_rgba(245,158,11,0.35)]'
                }`}
              >
                <span aria-hidden="true" className="material-symbols-outlined text-[16px]">
                  {isDelete ? 'delete_forever' : 'archive'}
                </span>
                <span>
                  {loading
                    ? 'Procesando...'
                    : isDelete
                      ? 'Confirmar eliminación'
                      : 'Confirmar archivado'}
                </span>
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
};
