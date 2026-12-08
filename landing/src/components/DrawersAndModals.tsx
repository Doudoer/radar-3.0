import { useState, type FormEvent } from 'react';
import { CheckCircle2, Minus, Plus, Trash2, X } from 'lucide-react';
import { useI18n } from '../i18n/LanguageContext';
import type { DonorVehicle, SalvagePart } from '../data/salvageData';
import { PartVisual } from './PartVisual';
import { submitWebRequest } from '../content/publicApi';

export interface CartItem {
  part: SalvagePart;
  quantity: number;
}

interface PartDetailModalProps {
  part: SalvagePart | null;
  onClose: () => void;
  onAddToCart: (part: SalvagePart) => void;
}

export function PartDetailModal({ part, onClose, onAddToCart }: PartDetailModalProps) {
  const { t, formatNumber, formatPrice } = useI18n();

  if (!part) return null;

  const headerBits = [part.oemNumber ? `OEM ${part.oemNumber}` : '', part.bayLocation].filter(Boolean);

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-xs"
      role="dialog"
      aria-modal="true"
      aria-labelledby="part-modal-title"
    >
      <div className="relative max-h-[90vh] w-full max-w-3xl overflow-y-auto border border-white/15 bg-[#171413]">
        <div className="flex items-center justify-between border-b border-white/10 px-6 py-4">
          <span className="font-mono text-xs text-neutral-400">
            {headerBits.join(' · ')}
          </span>
          <button
            type="button"
            onClick={onClose}
            aria-label={t.partModal.closeAria}
            className="inline-flex h-9 w-9 items-center justify-center border border-white/15 text-neutral-300 hover:bg-white/5 hover:text-white cursor-pointer"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-12">
          <div className="border-b border-white/10 md:col-span-5 md:border-r md:border-b-0">
            <PartVisual part={part} className="aspect-[4/3] h-full w-full" />
          </div>

          <div className="p-6 md:col-span-7">
            <div className="text-xs text-neutral-400 tabular-nums">
              {t.categoryLabels[part.category]}
              {part.grade ? ` · ${t.gradeLabels[part.grade]}` : ''}
              {part.mileage > 0 ? ` · ${formatNumber(part.mileage)} ${t.catalog.mileageUnit}` : ''}
            </div>
            <h3 id="part-modal-title" className="mt-1.5 font-display text-2xl font-extrabold text-white">
              {part.name}
            </h3>
            <p className="mt-1 text-sm text-neutral-300">
              {t.partModal.pulledFrom}
              {part.donorVehicle}
              {part.donorVin && (
                <>
                  {' · '}
                  {t.partModal.vin} <span className="font-mono text-neutral-200">{part.donorVin}</span>
                </>
              )}
            </p>

            <div className="mt-5 border-y border-white/10 py-4">
              <div className="flex items-baseline gap-3">
                <span className="font-display text-3xl font-extrabold text-white tabular-nums">
                  {part.price > 0 ? formatPrice(part.price) : t.partModal.quoteOnly}
                </span>
                {part.coreDeposit > 0 && (
                  <span className="text-xs text-neutral-400 tabular-nums">
                    {t.partModal.coreDeposit(formatPrice(part.coreDeposit))}
                  </span>
                )}
              </div>
              {part.warrantyDays > 0 && (
                <p className="mt-1 text-xs text-neutral-400">
                  {t.partModal.warranty(part.warrantyDays)}
                </p>
              )}
            </div>

            <div className="mt-4 space-y-4 text-sm">
              {part.fitmentNotes && (
                <div>
                  <h4 className="font-semibold text-white">{t.partModal.notesTitle}</h4>
                  <p className="mt-1 leading-relaxed text-neutral-300">{part.fitmentNotes}</p>
                </div>
              )}
              {part.compatibleModels.length > 0 && (
                <div>
                  <h4 className="font-semibold text-white">{t.partModal.fitmentTitle}</h4>
                  <ul className="mt-1.5 space-y-1 text-neutral-300">
                    {part.compatibleModels.map((model) => (
                      <li key={model}>· {model}</li>
                    ))}
                  </ul>
                </div>
              )}
            </div>

            <div className="mt-6 flex flex-wrap gap-3">
              <button
                type="button"
                onClick={() => {
                  onAddToCart(part);
                  onClose();
                }}
                className="flex-1 min-h-[44px] bg-[#DC1616] px-5 py-2.5 text-sm font-semibold text-white hover:bg-[#B91212] cursor-pointer"
              >
                {t.partModal.reserve}
              </button>
              <button
                type="button"
                onClick={onClose}
                className="min-h-[44px] border border-white/15 px-5 py-2.5 text-sm font-semibold text-neutral-200 hover:bg-white/5 cursor-pointer"
              >
                {t.partModal.close}
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

interface PullRequestModalProps {
  vehicle: DonorVehicle | null;
  onClose: () => void;
}

export function PullRequestModal({ vehicle, onClose }: PullRequestModalProps) {
  const { t } = useI18n();
  const [selectedParts, setSelectedParts] = useState<string[]>([]);
  const [customPart, setCustomPart] = useState('');
  const [customerName, setCustomerName] = useState('');
  const [phone, setPhone] = useState('');
  const [error, setError] = useState('');
  const [ticketId, setTicketId] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  if (!vehicle) return null;

  const vehicleName = `${vehicle.year} ${vehicle.make} ${vehicle.model}`;

  function toggleAssembly(item: string) {
    setSelectedParts((prev) =>
      prev.includes(item) ? prev.filter((x) => x !== item) : [...prev, item]
    );
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setError('');
    if (!vehicle) return;
    if (selectedParts.length === 0 && !customPart.trim()) {
      setError(t.pullModal.errorAssemblies);
      return;
    }
    if (!customerName.trim()) {
      setError(t.pullModal.errorName);
      return;
    }
    if (phone.replace(/\D/g, '').length < 10) {
      setError(t.pullModal.errorPhone);
      return;
    }

    const requestedParts = [...selectedParts, customPart.trim()].filter(Boolean).join(', ');
    setSubmitting(true);
    try {
      const receipt = await submitWebRequest({
        type: 'yard_pull',
        customerName: customerName.trim(),
        customerPhone: phone.trim(),
        vehicle: vehicleName,
        part: requestedParts,
        vin: vehicle.vin,
        donorInfo: `${vehicle.rowBay} · ${vehicleName} · VIN ${vehicle.vin}`,
      });
      setTicketId(receipt.code);
    } catch {
      setError(t.pullModal.errorSubmit);
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-xs"
      role="dialog"
      aria-modal="true"
      aria-labelledby="pull-modal-title"
    >
      <div className="w-full max-w-lg border border-white/15 bg-[#171413] p-6">
        <div className="flex items-start justify-between gap-4 border-b border-white/10 pb-4">
          <div>
            <p className="font-mono text-xs text-[#DC1616]">{vehicle.rowBay}</p>
            <h3 id="pull-modal-title" className="mt-1 font-display text-xl font-extrabold text-white">
              {t.pullModal.title(vehicleName)}
            </h3>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label={t.pullModal.closeAria}
            className="inline-flex h-9 w-9 items-center justify-center border border-white/15 text-neutral-300 hover:bg-white/5 hover:text-white cursor-pointer"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {ticketId ? (
          <div className="mt-5 border border-emerald-500/30 bg-emerald-950/30 p-5">
            <div className="flex items-start gap-3">
              <CheckCircle2 className="mt-0.5 h-5 w-5 text-emerald-400 shrink-0" />
              <div>
                <h4 className="font-display text-base font-bold text-white">
                  {t.pullModal.successTitle(ticketId)}
                </h4>
                <p className="mt-1.5 text-sm text-neutral-300">
                  {t.pullModal.successBody(vehicle.rowBay, vehicle.vin, phone)}
                </p>
                <button
                  type="button"
                  onClick={onClose}
                  className="mt-4 bg-[#DC1616] px-4 py-2 text-xs font-semibold text-white hover:bg-[#B91212] cursor-pointer"
                >
                  {t.pullModal.done}
                </button>
              </div>
            </div>
          </div>
        ) : (
          <form onSubmit={handleSubmit} className="mt-5 space-y-4" noValidate>
            <div>
              <span className="block text-xs font-medium text-neutral-300">
                {t.pullModal.assembliesTitle}
              </span>
              <div className="mt-2 grid grid-cols-1 gap-2 sm:grid-cols-2">
                {vehicle.availableAssemblies.map((item) => {
                  const checked = selectedParts.includes(item);
                  return (
                    <button
                      key={item}
                      type="button"
                      onClick={() => toggleAssembly(item)}
                      className={`border px-3 py-2 text-left text-xs font-medium transition-colors cursor-pointer ${
                        checked
                          ? 'border-[#DC1616] bg-[#DC1616]/15 text-white'
                          : 'border-white/15 bg-[#12100F] text-neutral-300 hover:border-white/30'
                      }`}
                    >
                      {item}
                    </button>
                  );
                })}
              </div>
            </div>

            <div>
              <label htmlFor="custom-pull-part" className="block text-xs font-medium text-neutral-300">
                {t.pullModal.additionalLabel}
              </label>
              <input
                id="custom-pull-part"
                type="text"
                value={customPart}
                onChange={(e) => setCustomPart(e.target.value)}
                placeholder={t.pullModal.additionalPlaceholder}
                className="mt-1.5 h-10 w-full border border-white/15 bg-[#12100F] px-3 text-sm text-white placeholder:text-neutral-500 focus:border-[#DC1616] focus:outline-none"
              />
            </div>

            <div>
              <label htmlFor="pull-name" className="block text-xs font-medium text-neutral-300">
                {t.pullModal.nameLabel}
              </label>
              <input
                id="pull-name"
                type="text"
                value={customerName}
                onChange={(e) => setCustomerName(e.target.value)}
                placeholder={t.pullModal.namePlaceholder}
                className="mt-1.5 h-10 w-full border border-white/15 bg-[#12100F] px-3 text-sm text-white placeholder:text-neutral-500 focus:border-[#DC1616] focus:outline-none"
              />
            </div>

            <div>
              <label htmlFor="pull-phone" className="block text-xs font-medium text-neutral-300">
                {t.pullModal.phoneLabel}
              </label>
              <input
                id="pull-phone"
                type="tel"
                value={phone}
                onChange={(e) => setPhone(e.target.value)}
                placeholder={t.pullModal.phonePlaceholder}
                className="mt-1.5 h-10 w-full border border-white/15 bg-[#12100F] px-3 text-sm text-white placeholder:text-neutral-500 focus:border-[#DC1616] focus:outline-none"
              />
            </div>

            {error && (
              <p role="alert" className="text-xs font-medium text-[#FF6B6B]">
                {error}
              </p>
            )}

            <div className="flex justify-end gap-3 pt-2">
              <button
                type="button"
                onClick={onClose}
                className="min-h-[40px] border border-white/15 px-4 py-2 text-xs font-semibold text-neutral-300 hover:bg-white/5 cursor-pointer"
              >
                {t.pullModal.cancel}
              </button>
              <button
                type="submit"
                disabled={submitting}
                className="min-h-[40px] bg-[#DC1616] px-5 py-2 text-xs font-semibold text-white hover:bg-[#B91212] disabled:opacity-60 disabled:cursor-not-allowed cursor-pointer"
              >
                {t.pullModal.submit}
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
}

interface PartsCartDrawerProps {
  open: boolean;
  items: CartItem[];
  onClose: () => void;
  onUpdateQty: (partId: string, delta: number) => void;
  onRemoveItem: (partId: string) => void;
  onClearCart: () => void;
}

export function PartsCartDrawer({
  open,
  items,
  onClose,
  onUpdateQty,
  onRemoveItem,
  onClearCart,
}: PartsCartDrawerProps) {
  const { t, formatPrice } = useI18n();
  const [fulfillment, setFulfillment] = useState<'will-call' | 'freight'>('will-call');
  const [customerName, setCustomerName] = useState('');
  const [customerPhone, setCustomerPhone] = useState('');
  const [shippingAddress, setShippingAddress] = useState('');
  const [checkoutError, setCheckoutError] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [confirmedOrder, setConfirmedOrder] = useState<{
    orderNumber: string;
    total: number;
    method: 'will-call' | 'freight';
  } | null>(null);

  if (!open) return null;

  const partsSubtotal = items.reduce((sum, item) => sum + item.part.price * item.quantity, 0);
  const coreTotal = items.reduce((sum, item) => sum + item.part.coreDeposit * item.quantity, 0);
  const freightFee = fulfillment === 'freight' && items.length > 0 ? 145 : 0;
  const grandTotal = partsSubtotal + coreTotal + freightFee;

  async function handleCheckout(e: FormEvent) {
    e.preventDefault();
    setCheckoutError('');

    if (!customerName.trim()) {
      setCheckoutError(t.cart.errorName);
      return;
    }
    if (customerPhone.replace(/\D/g, '').length < 10) {
      setCheckoutError(t.cart.errorPhone);
      return;
    }
    if (fulfillment === 'freight' && !shippingAddress.trim()) {
      setCheckoutError(t.cart.errorAddress);
      return;
    }

    setSubmitting(true);
    try {
      const receipt = await submitWebRequest({
        type: 'cart_reservation',
        customerName: customerName.trim(),
        customerPhone: customerPhone.trim(),
        fulfillment: fulfillment === 'will-call' ? 'will_call' : 'freight',
        shippingAddress: fulfillment === 'freight' ? shippingAddress.trim() : undefined,
        part: items.map(({ part, quantity }) => `${quantity}× ${part.name}`).join(', ').slice(0, 190),
        items: items.map(({ part, quantity }) => ({
          partId: part.id,
          name: part.name,
          oem: part.oemNumber,
          quantity,
          unitPrice: part.price,
        })),
      });
      setConfirmedOrder({
        orderNumber: receipt.code,
        total: grandTotal,
        method: fulfillment,
      });
      onClearCart();
    } catch {
      setCheckoutError(t.cart.errorSubmit);
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex justify-end bg-black/70 backdrop-blur-xs">
      <div
        className="flex h-full w-full max-w-md flex-col border-l border-white/15 bg-[#151211]"
        role="dialog"
        aria-modal="true"
        aria-label={t.cart.aria}
      >
        <div className="flex items-center justify-between border-b border-white/10 px-6 py-4">
          <h3 className="font-display text-lg font-extrabold text-white">{t.cart.title}</h3>
          <button
            type="button"
            onClick={() => {
              setConfirmedOrder(null);
              onClose();
            }}
            aria-label={t.cart.closeAria}
            className="inline-flex h-9 w-9 items-center justify-center border border-white/15 text-neutral-300 hover:bg-white/5 hover:text-white cursor-pointer"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto p-6">
          {confirmedOrder ? (
            <div className="border border-emerald-500/30 bg-emerald-950/30 p-5">
              <div className="flex items-start gap-3">
                <CheckCircle2 className="mt-0.5 h-5 w-5 text-emerald-400 shrink-0" />
                <div>
                  <h4 className="font-display text-lg font-bold text-white">
                    {t.cart.confirmedTitle(confirmedOrder.orderNumber)}
                  </h4>
                  <p className="mt-2 text-sm text-neutral-300">
                    {t.cart.fulfillmentLabel}
                    {confirmedOrder.method === 'will-call'
                      ? t.cart.willCallMethod
                      : t.cart.freightMethod}
                  </p>
                  <p className="mt-1 font-mono text-sm text-white tabular-nums">
                    {t.cart.totalDue(formatPrice(confirmedOrder.total))}
                  </p>
                  <p className="mt-2 text-xs leading-relaxed text-neutral-400">
                    {t.cart.payNote}
                  </p>
                  <button
                    type="button"
                    onClick={() => {
                      setConfirmedOrder(null);
                      onClose();
                    }}
                    className="mt-4 bg-[#DC1616] px-4 py-2 text-xs font-semibold text-white hover:bg-[#B91212] cursor-pointer"
                  >
                    {t.cart.returnToCatalog}
                  </button>
                </div>
              </div>
            </div>
          ) : items.length === 0 ? (
            <div className="border border-white/10 bg-[#1A1716] p-8 text-center">
              <p className="font-display text-base font-bold text-white">{t.cart.emptyTitle}</p>
              <p className="mt-2 text-sm text-neutral-400">{t.cart.emptyBody}</p>
            </div>
          ) : (
            <div className="space-y-4">
              {items.map(({ part, quantity }) => {
                const displayPart = part;
                return (
                  <div
                    key={displayPart.id}
                    className="border border-white/10 bg-[#1A1716] p-4"
                  >
                    <div className="flex items-start justify-between gap-3">
                      <div>
                        <div className="font-mono text-xs text-neutral-400">{displayPart.oemNumber}</div>
                        <h4 className="mt-0.5 font-display text-sm font-bold text-white">
                          {displayPart.name}
                        </h4>
                        <div className="mt-1 text-xs text-neutral-400">
                          {displayPart.donorVehicle} · {displayPart.bayLocation}
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => onRemoveItem(displayPart.id)}
                        aria-label={t.cart.removeAria(displayPart.name)}
                        className="text-neutral-500 hover:text-[#FF6B6B] cursor-pointer"
                      >
                        <Trash2 className="h-4 w-4" />
                      </button>
                    </div>

                    <div className="mt-3 flex items-center justify-between border-t border-white/10 pt-3">
                      <div className="flex items-center border border-white/15 bg-[#12100F]">
                        <button
                          type="button"
                          onClick={() => onUpdateQty(displayPart.id, -1)}
                          aria-label={t.cart.decreaseQty}
                          className="flex h-8 w-8 items-center justify-center text-neutral-300 hover:bg-white/5 cursor-pointer"
                        >
                          <Minus className="h-3.5 w-3.5" />
                        </button>
                        <span className="w-8 text-center font-mono text-xs text-white tabular-nums">
                          {quantity}
                        </span>
                        <button
                          type="button"
                          onClick={() => onUpdateQty(displayPart.id, 1)}
                          aria-label={t.cart.increaseQty}
                          className="flex h-8 w-8 items-center justify-center text-neutral-300 hover:bg-white/5 cursor-pointer"
                        >
                          <Plus className="h-3.5 w-3.5" />
                        </button>
                      </div>

                      <div className="text-right tabular-nums">
                        <div className="font-display text-sm font-bold text-white">
                          {formatPrice(displayPart.price * quantity)}
                        </div>
                        {displayPart.coreDeposit > 0 && (
                          <div className="text-[11px] text-neutral-400">
                            +{formatPrice(displayPart.coreDeposit * quantity)}{' '}
                            {t.cart.coreSuffix}
                          </div>
                        )}
                      </div>
                    </div>
                  </div>
                );
              })}

              <div className="border-t border-white/10 pt-4">
                <span className="block text-xs font-medium text-neutral-300">
                  {t.cart.fulfillmentMethod}
                </span>
                <div className="mt-2 grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    onClick={() => setFulfillment('will-call')}
                    className={`border px-3 py-2.5 text-xs font-semibold cursor-pointer ${
                      fulfillment === 'will-call'
                        ? 'border-[#DC1616] bg-[#DC1616]/15 text-white'
                        : 'border-white/15 bg-[#12100F] text-neutral-400 hover:text-white'
                    }`}
                  >
                    {t.cart.willCallOption}
                  </button>
                  <button
                    type="button"
                    onClick={() => setFulfillment('freight')}
                    className={`border px-3 py-2.5 text-xs font-semibold cursor-pointer ${
                      fulfillment === 'freight'
                        ? 'border-[#DC1616] bg-[#DC1616]/15 text-white'
                        : 'border-white/15 bg-[#12100F] text-neutral-400 hover:text-white'
                    }`}
                  >
                    {t.cart.freightOption}
                  </button>
                </div>
              </div>

              <form id="cart-checkout-form" onSubmit={handleCheckout} className="space-y-3 pt-2" noValidate>
                <input
                  type="text"
                  value={customerName}
                  onChange={(e) => setCustomerName(e.target.value)}
                  placeholder={t.cart.namePlaceholder}
                  aria-label={t.cart.nameAria}
                  className="h-10 w-full border border-white/15 bg-[#12100F] px-3 text-sm text-white placeholder:text-neutral-500 focus:border-[#DC1616] focus:outline-none"
                />
                <input
                  type="tel"
                  value={customerPhone}
                  onChange={(e) => setCustomerPhone(e.target.value)}
                  placeholder={t.cart.phonePlaceholder}
                  aria-label={t.cart.phoneAria}
                  className="h-10 w-full border border-white/15 bg-[#12100F] px-3 text-sm text-white placeholder:text-neutral-500 focus:border-[#DC1616] focus:outline-none"
                />
                {fulfillment === 'freight' && (
                  <input
                    type="text"
                    value={shippingAddress}
                    onChange={(e) => setShippingAddress(e.target.value)}
                    placeholder={t.cart.addressPlaceholder}
                    aria-label={t.cart.addressAria}
                    className="h-10 w-full border border-white/15 bg-[#12100F] px-3 text-sm text-white placeholder:text-neutral-500 focus:border-[#DC1616] focus:outline-none"
                  />
                )}
                {checkoutError && (
                  <p role="alert" className="text-xs font-medium text-[#FF6B6B]">
                    {checkoutError}
                  </p>
                )}
              </form>
            </div>
          )}
        </div>

        {items.length > 0 && !confirmedOrder && (
          <div className="border-t border-white/10 bg-[#1A1716] p-6">
            <div className="space-y-1.5 text-sm tabular-nums">
              <div className="flex justify-between text-neutral-400">
                <span>{t.cart.subtotal}</span>
                <span>{formatPrice(partsSubtotal)}</span>
              </div>
              {coreTotal > 0 && (
                <div className="flex justify-between text-neutral-400">
                  <span>{t.cart.coreTotal}</span>
                  <span>{formatPrice(coreTotal)}</span>
                </div>
              )}
              {freightFee > 0 && (
                <div className="flex justify-between text-neutral-400">
                  <span>{t.cart.freightTotal}</span>
                  <span>{formatPrice(freightFee)}</span>
                </div>
              )}
              <div className="flex justify-between border-t border-white/10 pt-2 font-display text-lg font-extrabold text-white">
                <span>{t.cart.reservationTotal}</span>
                <span>{formatPrice(grandTotal)}</span>
              </div>
            </div>

            <button
              type="submit"
              form="cart-checkout-form"
              disabled={submitting}
              className="mt-4 w-full min-h-[44px] bg-[#DC1616] px-5 py-3 text-sm font-semibold text-white hover:bg-[#B91212] disabled:opacity-60 disabled:cursor-not-allowed cursor-pointer"
            >
              {t.cart.confirm}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
