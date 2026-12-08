import { useState, type FormEvent } from 'react';
import { CheckCircle2, ClipboardCheck, PackageCheck, ShieldCheck } from 'lucide-react';
import { useI18n } from '../i18n/LanguageContext';
import type { FulfillmentKey } from '../i18n/dictionary';
import { submitWebRequest } from '../content/publicApi';

const STEP_ICONS = [ClipboardCheck, ShieldCheck, PackageCheck];

export function PartRequestSection() {
  const { t } = useI18n();
  const [vehicleInfo, setVehicleInfo] = useState('');
  const [partNeeded, setPartNeeded] = useState('');
  const [oemOrVin, setOemOrVin] = useState('');
  const [fulfillment, setFulfillment] = useState<FulfillmentKey>('willCall');
  const [customerName, setCustomerName] = useState('');
  const [contactPhone, setContactPhone] = useState('');
  const [formError, setFormError] = useState('');
  const [ticketNumber, setTicketNumber] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const fulfillmentLabel =
    t.request.fulfillmentOptions.find((option) => option.value === fulfillment)?.label ??
    t.request.fulfillmentOptions[0].label;

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setFormError('');

    if (!vehicleInfo.trim() || !partNeeded.trim()) {
      setFormError(t.request.errorVehicle);
      return;
    }
    if (!customerName.trim()) {
      setFormError(t.request.errorName);
      return;
    }
    if (contactPhone.replace(/\D/g, '').length < 10) {
      setFormError(t.request.errorPhone);
      return;
    }

    setSubmitting(true);
    try {
      const receipt = await submitWebRequest({
        type: 'part_lookup',
        customerName: customerName.trim(),
        customerPhone: contactPhone.trim(),
        vehicle: vehicleInfo.trim(),
        part: partNeeded.trim(),
        oem: oemOrVin.trim() || undefined,
        fulfillment: fulfillment === 'willCall' ? 'will_call' : fulfillment,
      });
      setTicketNumber(receipt.code);
    } catch {
      setFormError(t.request.errorSubmit);
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <section id="part-request" className="border-b border-white/10 bg-[#12100F] py-16 lg:py-20">
      <div className="mx-auto max-w-[1280px] px-6">
        <div className="grid grid-cols-1 items-stretch gap-8 lg:grid-cols-12">
          <div className="flex flex-col justify-between border border-white/10 bg-[#171413] p-6 lg:col-span-7 lg:p-8">
            <div>
              <p className="text-sm font-medium text-[#DC1616]">{t.request.eyebrow}</p>
              <h2
                className="mt-2 font-display text-3xl font-extrabold tracking-tight text-white"
                style={{ textWrap: 'balance' }}
              >
                {t.request.title}
              </h2>
              <p className="mt-2 text-sm leading-relaxed text-neutral-400">{t.request.body}</p>

              {ticketNumber ? (
                <div className="mt-6 border border-emerald-500/30 bg-emerald-950/30 p-6">
                  <div className="flex items-start gap-3">
                    <CheckCircle2 className="mt-0.5 h-5 w-5 text-emerald-400 shrink-0" aria-hidden="true" />
                    <div>
                      <h3 className="font-display text-lg font-bold text-white">
                        {t.request.ticketTitle(ticketNumber)}
                      </h3>
                      <p className="mt-1.5 text-sm text-neutral-300">
                        {t.request.successIntro}
                        <span className="font-semibold text-white">{partNeeded}</span>
                        {t.request.successDetails(vehicleInfo, contactPhone, fulfillmentLabel)}
                      </p>
                      <button
                        type="button"
                        onClick={() => {
                          setTicketNumber(null);
                          setPartNeeded('');
                          setOemOrVin('');
                        }}
                        className="mt-4 border border-white/20 px-4 py-2 text-xs font-semibold text-white hover:bg-white/5 cursor-pointer"
                      >
                        {t.request.submitAnother}
                      </button>
                    </div>
                  </div>
                </div>
              ) : (
                <form onSubmit={handleSubmit} className="mt-6 space-y-4" noValidate>
                  <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                    <div>
                      <label htmlFor="req-vehicle" className="block text-xs font-medium text-neutral-300">
                        {t.request.fieldVehicle}
                      </label>
                      <input
                        id="req-vehicle"
                        type="text"
                        value={vehicleInfo}
                        onChange={(e) => setVehicleInfo(e.target.value)}
                        placeholder={t.request.fieldVehiclePlaceholder}
                        className="mt-1.5 h-10 w-full border border-white/15 bg-[#12100F] px-3 text-sm text-white placeholder:text-neutral-500 focus:border-[#DC1616] focus:outline-none"
                      />
                    </div>
                    <div>
                      <label htmlFor="req-part" className="block text-xs font-medium text-neutral-300">
                        {t.request.fieldPart}
                      </label>
                      <input
                        id="req-part"
                        type="text"
                        value={partNeeded}
                        onChange={(e) => setPartNeeded(e.target.value)}
                        placeholder={t.request.fieldPartPlaceholder}
                        className="mt-1.5 h-10 w-full border border-white/15 bg-[#12100F] px-3 text-sm text-white placeholder:text-neutral-500 focus:border-[#DC1616] focus:outline-none"
                      />
                    </div>
                  </div>

                  <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                    <div>
                      <label htmlFor="req-vin" className="block text-xs font-medium text-neutral-300">
                        {t.request.fieldVin}
                      </label>
                      <input
                        id="req-vin"
                        type="text"
                        value={oemOrVin}
                        onChange={(e) => setOemOrVin(e.target.value)}
                        placeholder={t.request.fieldVinPlaceholder}
                        className="mt-1.5 h-10 w-full border border-white/15 bg-[#12100F] px-3 font-mono text-sm text-white placeholder:font-sans placeholder:text-neutral-500 focus:border-[#DC1616] focus:outline-none"
                      />
                    </div>
                    <div>
                      <label htmlFor="req-fulfillment" className="block text-xs font-medium text-neutral-300">
                        {t.request.fieldFulfillment}
                      </label>
                      <select
                        id="req-fulfillment"
                        value={fulfillment}
                        onChange={(e) => setFulfillment(e.target.value as FulfillmentKey)}
                        className="mt-1.5 h-10 w-full border border-white/15 bg-[#12100F] px-3 text-sm text-white focus:border-[#DC1616] focus:outline-none cursor-pointer"
                      >
                        {t.request.fulfillmentOptions.map((option) => (
                          <option key={option.value} value={option.value}>
                            {option.label}
                          </option>
                        ))}
                      </select>
                    </div>
                  </div>

                  <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                    <div>
                      <label htmlFor="req-name" className="block text-xs font-medium text-neutral-300">
                        {t.request.fieldName}
                      </label>
                      <input
                        id="req-name"
                        type="text"
                        value={customerName}
                        onChange={(e) => setCustomerName(e.target.value)}
                        placeholder={t.request.fieldNamePlaceholder}
                        className="mt-1.5 h-10 w-full border border-white/15 bg-[#12100F] px-3 text-sm text-white placeholder:text-neutral-500 focus:border-[#DC1616] focus:outline-none"
                      />
                    </div>
                    <div>
                      <label htmlFor="req-phone" className="block text-xs font-medium text-neutral-300">
                        {t.request.fieldPhone}
                      </label>
                      <input
                        id="req-phone"
                        type="tel"
                        value={contactPhone}
                        onChange={(e) => setContactPhone(e.target.value)}
                        placeholder={t.request.fieldPhonePlaceholder}
                        className="mt-1.5 h-10 w-full border border-white/15 bg-[#12100F] px-3 text-sm text-white placeholder:text-neutral-500 focus:border-[#DC1616] focus:outline-none"
                      />
                    </div>
                  </div>

                  {formError && (
                    <p role="alert" className="text-xs font-medium text-[#FF6B6B]">
                      {formError}
                    </p>
                  )}

                  <button
                    type="submit"
                    disabled={submitting}
                    className="w-full min-h-[44px] bg-[#DC1616] px-5 py-3 text-sm font-semibold text-white whitespace-nowrap transition-colors duration-150 hover:bg-[#B91212] disabled:opacity-60 disabled:cursor-not-allowed cursor-pointer"
                  >
                    {submitting ? t.request.submitting : t.request.submit}
                  </button>
                </form>
              )}
            </div>
          </div>

          <div className="flex flex-col justify-between border border-white/10 bg-[#171413] p-6 lg:col-span-5 lg:p-8">
            <div>
              <p className="text-sm font-medium text-[#DC1616]">{t.request.qualityEyebrow}</p>
              <h3 className="mt-2 font-display text-2xl font-extrabold tracking-tight text-white">
                {t.request.qualityTitle}
              </h3>
              <p className="mt-2 text-sm leading-relaxed text-neutral-400">
                {t.request.qualityBody}
              </p>

              <div className="mt-6 space-y-5 border-t border-white/10 pt-6">
                {t.request.steps.map((step, index) => {
                  const Icon = STEP_ICONS[index] ?? ClipboardCheck;
                  return (
                    <div key={step.title} className="flex items-start gap-3.5">
                      <Icon className="mt-0.5 h-5 w-5 text-[#DC1616] shrink-0" aria-hidden="true" />
                      <div>
                        <h4 className="font-display text-sm font-bold text-white">{step.title}</h4>
                        <p className="mt-1 text-xs leading-relaxed text-neutral-400">{step.body}</p>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>

            <div className="mt-8 border-t border-white/10 pt-5 text-xs text-neutral-400">
              {t.request.guaranteePrefix}
              <span className="font-semibold text-white">{t.request.guaranteeHighlight}</span>
              {t.request.guaranteeSuffix}
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}
