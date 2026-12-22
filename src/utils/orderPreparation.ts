import { z } from 'zod';
import { deliveryPhotosSchema } from './orderDelivery';

const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Indica una fecha válida.').refine(value => {
  const parsed = new Date(`${value}T12:00:00Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}, 'Indica una fecha válida.');
const optionalOrEmptyDate = z.union([date, z.literal('')]).optional();
const optionalOrEmptyTime = z.union([z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Indica una hora válida (HH:mm).'), z.literal('')]).optional();

export const preparationSchema = z.object({
  appointmentStatus: z.enum(['confirmed', 'pending_confirmation']).optional(),
  appointmentDate: optionalOrEmptyDate,
  appointmentTime: optionalOrEmptyTime,
  yardNotified: z.literal(true, { error: 'Confirma que el patio notificó que la pieza está lista.' }),
  channel: z.enum(['call', 'sms', 'in_person']),
  failedCall: z.boolean(),
  failedCallNotes: z.string().trim().max(1000),
  customerNotes: z.string().trim().max(1000).optional(),
  customerConfirmed: z.literal(true, { error: 'El cliente debe confirmar la recepción de la información.' }),
  dateFrom: z.union([date, z.literal('')]),
  dateTo: z.union([date, z.literal('')]),
  balanceNotified: z.literal(true, { error: 'Confirma que notificaste el saldo restante.' }),
  paymentMethodsNotified: z.literal(true, { error: 'Informa que el saldo se paga solo en efectivo, Cash App o Zelle.' }),
  coreNotified: z.boolean().optional(),
  corePlan: z.enum(['return_core', 'pay_core']),
  deliveryType: z.enum(['retiro_tienda', 'envio_domicilio']),
  address: z.string().trim().max(500),
  screenshots: deliveryPhotosSchema,
}).strict()
  .refine(value => value.appointmentStatus === 'pending_confirmation' || Boolean(value.appointmentStatus === 'confirmed' ? value.appointmentDate : value.dateFrom && value.dateTo),
    'Indica la fecha de la cita acordada con el cliente.')
  .refine(value => !(value.dateFrom && value.dateTo) || value.dateTo >= value.dateFrom, 'La fecha final no puede ser anterior a la inicial.')
  .refine(value => value.appointmentStatus !== 'confirmed' || Boolean(value.appointmentDate && value.appointmentTime),
    'Para confirmar la cita indica fecha y hora en hora de Carolina del Norte.')
  .refine(value => value.appointmentStatus !== 'pending_confirmation' || Boolean(value.appointmentDate === undefined || value.appointmentDate === '' || /^\d{4}-\d{2}-\d{2}$/.test(value.appointmentDate)),
    'La fecha tentativa debe ser válida.')
  .refine(value => value.channel !== 'sms' || value.failedCall && value.failedCallNotes.length >= 5,
    'El mensaje de texto solo se permite después de una llamada sin respuesta; documenta el intento.')
  .refine(value => value.channel === 'sms' ? value.screenshots.length > 0 : value.screenshots.length === 0,
    'El mensaje de texto requiere una o más capturas; la llamada no requiere capturas.')
  .refine(value => value.deliveryType !== 'envio_domicilio' || value.address.length >= 5, 'La dirección de entrega es obligatoria.')
  .refine(value => value.channel !== 'in_person' || value.deliveryType === 'retiro_tienda' && !value.failedCall && !value.failedCallNotes,
    'La atención presencial corresponde a recogida en yarda, sin registrar intentos de llamada.');

export type Preparation = z.infer<typeof preparationSchema>;
export type PreparationDraft = Omit<Preparation, 'yardNotified' | 'customerConfirmed' | 'balanceNotified' | 'paymentMethodsNotified' | 'corePlan'> & {
  yardNotified: boolean; customerConfirmed: boolean; balanceNotified: boolean; paymentMethodsNotified: boolean;
  corePlan: Preparation['corePlan'] | '';
  coreNotified?: boolean;
};

export const emptyPreparation = (): PreparationDraft => ({
  appointmentStatus: 'confirmed', appointmentDate: '', appointmentTime: '',
  yardNotified: false, channel: 'call', failedCall: false, failedCallNotes: '', customerNotes: '', customerConfirmed: false,
  dateFrom: '', dateTo: '', balanceNotified: false, paymentMethodsNotified: false, coreNotified: true, corePlan: '',
  deliveryType: 'retiro_tienda', address: '', screenshots: [],
});

export function validatePreparation(value: Preparation, today: string) {
  if (value.appointmentStatus === 'pending_confirmation') return;
  const appointmentDate = value.appointmentStatus ? value.appointmentDate || '' : value.dateFrom;
  if (value.appointmentStatus) {
    if (appointmentDate < today) throw new Error('La fecha acordada no puede ser anterior a hoy.');
    if (!value.appointmentTime) throw new Error('Indica la hora de la cita.');
    if (value.channel === 'in_person' && appointmentDate !== today) {
      throw new Error('La entrega inmediata en yarda debe corresponder a hoy.');
    }
    return;
  }
  if (value.dateFrom < today) throw new Error('La fecha acordada no puede ser anterior a hoy.');
  if (value.channel === 'in_person' && (value.dateFrom !== today || value.dateTo !== today)) {
    throw new Error('La entrega inmediata en yarda debe corresponder a hoy.');
  }
}

export const preparationAppointment = (value: Preparation) => ({
  status: value.appointmentStatus || 'confirmed',
  date: value.appointmentDate || value.dateFrom,
  time: value.appointmentStatus ? value.appointmentTime || '' : '16:00',
  legacy: !value.appointmentStatus,
});
