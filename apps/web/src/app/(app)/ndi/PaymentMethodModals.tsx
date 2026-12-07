'use client';

import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { CASH_METHOD_CODE, isOnlineMethodCode } from '@sto/shared';
import { apiFetch } from '@/lib/api-client';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Select } from '@/components/ui/select';
import { Modal } from '@/components/ui/modal';
import { cn } from '@/lib/utils';
import { useCashRegisters } from '@/hooks/api/useCash';
import { useBankAccountOptions } from '@/hooks/api/useBankStatements';
import { type PaymentMethod } from './shared';

/** Куди надходять кошти у формі: '' — не вказано. */
type DestinationType = '' | 'CASH_REGISTER' | 'BANK_ACCOUNT';
interface DestinationForm {
  type: DestinationType;
  cashRegisterId: string;
  bankAccountId: string;
}
const NO_DESTINATION: DestinationForm = { type: '', cashRegisterId: '', bankAccountId: '' };

const destinationOf = (pm: PaymentMethod): DestinationForm => ({
  type: pm.defaultSourceType ?? '',
  cashRegisterId: pm.defaultCashRegisterId ?? '',
  bankAccountId: pm.defaultBankAccountId ?? '',
});

/** Тип обрано, а касу чи рахунок — ні: зберігати нічого, сервер відповів би 400. */
const destinationIncomplete = (d: DestinationForm) =>
  (d.type === 'CASH_REGISTER' && !d.cashRegisterId) ||
  (d.type === 'BANK_ACCOUNT' && !d.bankAccountId);

/**
 * Призначення суперечить способу (BR-PAY-019 / BR-PAY-031): готівка — лише в касу, онлайн-спосіб — лише
 * на банківський рахунок. Поле вже пояснює це текстом; новий спосіб із таким поєднанням сервер відхилить
 * (400), тож «Додати» вимкнено. Код — після trim, як його отримає сервер.
 */
const destinationConflicts = (isCash: boolean, code: string, d: DestinationForm) =>
  (isCash && d.type === 'BANK_ACCOUNT') ||
  (isOnlineMethodCode(code.trim()) && d.type === 'CASH_REGISTER');

/** Тіло запиту: три поля разом; id іншого типу сервер обнулить сам. */
const destinationBody = (d: DestinationForm) =>
  d.type === 'CASH_REGISTER'
    ? { defaultSourceType: d.type, defaultCashRegisterId: d.cashRegisterId }
    : d.type === 'BANK_ACCOUNT'
      ? { defaultSourceType: d.type, defaultBankAccountId: d.bankAccountId }
      : { defaultSourceType: null, defaultCashRegisterId: null, defaultBankAccountId: null };

const sameDestination = (a: DestinationForm, b: DestinationForm) =>
  a.type === b.type &&
  (a.type !== 'CASH_REGISTER' || a.cashRegisterId === b.cashRegisterId) &&
  (a.type !== 'BANK_ACCOUNT' || a.bankAccountId === b.bankAccountId);

/**
 * Картка наявного способу: суперечність блокує «Зберегти» лише тоді, коли її вносить ця правка — так
 * само відмовляє сервер (`payment-methods.service` update). Рядок, збережений до правила, лишається як є
 * і зберігається з іншими правками; а увімкнути «Готівку» способу з банківським рахунком чи змінити
 * призначення на суперечливе — 400, тож кнопку вимкнено.
 */
const editIntroducesConflict = (
  pm: PaymentMethod,
  form: { isCash: boolean; destination: DestinationForm },
) => {
  const destinationChanged = !sameDestination(form.destination, destinationOf(pm));
  return (
    (form.isCash &&
      form.destination.type === 'BANK_ACCOUNT' &&
      (destinationChanged || !pm.isCash)) ||
    (isOnlineMethodCode(pm.code) && form.destination.type === 'CASH_REGISTER' && destinationChanged)
  );
};

const errText = (e: unknown, fallback: string) =>
  e instanceof Error && e.message ? e.message : fallback;

/** Смуга помилки збереження всередині вікна (над формою). */
function ModalError({ text }: { text: string }) {
  if (!text) return null;
  return (
    <div
      role="alert"
      className="mb-4 text-[13px] text-destructive-text bg-destructive-subtle border border-destructive-border rounded-lg px-3 py-2"
    >
      {text}
    </div>
  );
}

/**
 * Поле «Куди надходять кошти» картки способу оплати. Каси й рахунки читаються, лише коли картка
 * відкрита. Збережена каса, якої немає в переліку (видалена чи поза першими 200 за назвою), все
 * одно показується опцією — з назвою від сервера, або позначкою, що її видалено.
 */
function DestinationFields({
  value,
  onChange,
  savedName,
  active,
  cashOnly = false,
  bankOnly = false,
}: {
  value: DestinationForm;
  onChange: (next: DestinationForm) => void;
  savedName?: string | null;
  active: boolean;
  /**
   * «Готівка» (BR-PAY-019): гроші лягають лише в касу — банківського рахунку немає у виборі.
   * Рахунок, збережений до правила, лишається видимим (недоступна опція + пояснення), інакше
   * поле показувало б «— не вказано —», а вибрати саме цей варіант браузер не дав би.
   */
  cashOnly?: boolean;
  /**
   * Онлайн-спосіб `<шлюз>_qr` (BR-PAY-031): гроші приходять від шлюзу на банківський рахунок —
   * каси немає у виборі. Каса, збережена до правила, лишається видимою (недоступна + пояснення).
   */
  bankOnly?: boolean;
}) {
  const { t } = useTranslation('ndi');
  const { data: registers = [] } = useCashRegisters(active);
  const { data: accounts = [] } = useBankAccountOptions(active);
  const withSaved = (options: { id: string; name: string }[], id: string) =>
    id && !options.some(o => o.id === id)
      ? [{ id, name: savedName ?? t('payments.destinationMissing') }, ...options]
      : options;
  const cashOptions = withSaved(
    registers.map(r => ({ id: r.id, name: r.name })),
    value.type === 'CASH_REGISTER' ? value.cashRegisterId : '',
  );
  const bankOptions = withSaved(
    accounts.map(a => ({ id: a.id, name: a.name })),
    value.type === 'BANK_ACCOUNT' ? value.bankAccountId : '',
  );
  const incomplete = destinationIncomplete(value);
  const legacyBank = cashOnly && value.type === 'BANK_ACCOUNT';
  const legacyCash = bankOnly && value.type === 'CASH_REGISTER';

  return (
    <div className="space-y-3">
      <Select
        label={t('payments.destinationLabel')}
        value={value.type}
        onChange={e => onChange({ ...value, type: e.target.value as DestinationType })}
        hint={t('payments.destinationHint')}
        errorMessage={
          legacyBank
            ? t('payments.cashOnlyRegister')
            : legacyCash
              ? t('payments.onlineBankOnly')
              : undefined
        }
        className="h-8 text-[13px] py-0.5 px-2 pr-7"
      >
        <option value="">{t('payments.destinationNone')}</option>
        {(!bankOnly || legacyCash) && (
          <option value="CASH_REGISTER" disabled={bankOnly}>
            {t('payments.destinationCash')}
          </option>
        )}
        {(!cashOnly || legacyBank) && (
          <option value="BANK_ACCOUNT" disabled={cashOnly}>
            {t('payments.destinationBank')}
          </option>
        )}
      </Select>
      {value.type === 'CASH_REGISTER' && (
        <Select
          label={t('payments.cashRegisterLabel')}
          required
          disabled={bankOnly}
          value={value.cashRegisterId}
          onChange={e => onChange({ ...value, cashRegisterId: e.target.value })}
          placeholder={t('payments.selectPlaceholder')}
          errorMessage={incomplete ? t('payments.destinationRequired') : undefined}
          className="h-8 text-[13px] py-0.5 px-2 pr-7"
        >
          {cashOptions.map(o => (
            <option key={o.id} value={o.id}>
              {o.name}
            </option>
          ))}
        </Select>
      )}
      {value.type === 'BANK_ACCOUNT' && (
        <Select
          label={t('payments.bankAccountLabel')}
          required
          disabled={cashOnly}
          value={value.bankAccountId}
          onChange={e => onChange({ ...value, bankAccountId: e.target.value })}
          placeholder={t('payments.selectPlaceholder')}
          errorMessage={incomplete ? t('payments.destinationRequired') : undefined}
          className="h-8 text-[13px] py-0.5 px-2 pr-7"
        >
          {bankOptions.map(o => (
            <option key={o.id} value={o.id}>
              {o.name}
            </option>
          ))}
        </Select>
      )}
    </div>
  );
}

/** Прапорець форми способу оплати (фіскальний, готівка). */
function FlagCheckbox({
  checked,
  onChange,
  label,
  disabled = false,
  describedBy,
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
  label: string;
  disabled?: boolean;
  describedBy?: string;
}) {
  return (
    <label
      className={cn('flex items-center gap-2', disabled ? 'cursor-not-allowed' : 'cursor-pointer')}
    >
      <input
        type="checkbox"
        checked={checked}
        disabled={disabled}
        aria-describedby={describedBy}
        onChange={e => onChange(e.target.checked)}
        className="rounded border-border"
      />
      <span className="text-[13px] text-foreground">{label}</span>
    </label>
  );
}

const EMPTY_EDIT = { name: '', requiresFiscal: false, isCash: false, destination: NO_DESTINATION };

/**
 * Картка способу оплати (вікно правки). Відкривається з рядка, меню «⋯», панелі й за посиланням
 * `?tab=payments&open=<id>`.
 */
export function PaymentMethodEditModal({
  open,
  item,
  onClose,
  onSaved,
}: {
  open: boolean;
  item: PaymentMethod | null;
  onClose: () => void;
  onSaved: (updated: PaymentMethod) => void;
}) {
  const { t } = useTranslation('ndi');
  const [form, setForm] = useState(EMPTY_EDIT);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  // Подвійний клік до перемальовки — один запит (стан `saving` ще старий).
  const inFlightRef = useRef(false);

  // Форма — з відкритого способу; лише за відкриттям / іншим способом, щоб фонове оновлення
  // списку не затирало введене.
  const itemId = item?.id ?? null;
  useEffect(() => {
    if (!open || !item) return;
    setForm({
      name: item.name,
      requiresFiscal: item.requiresFiscal,
      isCash: item.isCash,
      destination: destinationOf(item),
    });
    setError('');
    // eslint-disable-next-line react-hooks/exhaustive-deps -- лише відкриття / інший спосіб
  }, [open, itemId]);

  // BR-PAY-032: ознаку «Готівка» системного способу `cash` не зняти (сервер теж відмовляє).
  // Блокується лише ЗБЕРЕЖЕНА ознака: спосіб `cash`, з якого її зняли до правила, має змогу
  // поставити її знову (сервер відмовляє лише на зняття).
  const cashFlagLocked = item?.code === CASH_METHOD_CODE && item.isCash;

  const save = async () => {
    if (!item || inFlightRef.current) return;
    inFlightRef.current = true;
    // Bug #1010: відмова попередньої спроби не лишається після успішного збереження.
    setError('');
    setSaving(true);
    try {
      // Системний метод: сервер блокує зміну name (payment-methods.service isSystem-guard),
      // requiresFiscal лишається редагованим. Не надсилаємо name — інакше незмінений name
      // все одно спрацьовує guard (!== undefined) → 400.
      const updated = await apiFetch<PaymentMethod>(`/payment-methods/${item.id}`, {
        method: 'PATCH',
        body: JSON.stringify({
          ...(item.isSystem ? {} : { name: form.name }),
          requiresFiscal: form.requiresFiscal,
          ...(form.isCash === item.isCash ? {} : { isCash: form.isCash }),
          // Призначення шлемо лише змінене: збережена, а потім видалена каса інакше давала б 404
          // на будь-яке інше редагування способу.
          ...(sameDestination(form.destination, destinationOf(item))
            ? {}
            : destinationBody(form.destination)),
        }),
      });
      onSaved(updated);
      onClose();
    } catch (e: unknown) {
      setError(errText(e, t('common.error')));
    } finally {
      inFlightRef.current = false;
      setSaving(false);
    }
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={t('payments.editTitle')}
      footer={
        <Button
          onClick={() => void save()}
          loading={saving}
          disabled={
            !item || destinationIncomplete(form.destination) || editIntroducesConflict(item, form)
          }
          className="w-full"
        >
          {t('common.save')}
        </Button>
      }
    >
      <ModalError text={error} />
      {item && (
        <div className="space-y-4">
          {item.isSystem && (
            <p className="text-xs text-muted-foreground">{t('payments.systemHint')}</p>
          )}
          <Input
            label={t('payments.fieldName')}
            value={form.name}
            onChange={e => setForm(f => ({ ...f, name: e.target.value }))}
            required
            disabled={item.isSystem}
            className="h-8 text-[13px]"
          />
          <FlagCheckbox
            checked={form.requiresFiscal}
            onChange={requiresFiscal => setForm(f => ({ ...f, requiresFiscal }))}
            label={t('payments.fiscalLabel')}
          />
          <div>
            <FlagCheckbox
              checked={form.isCash}
              // BR-PAY-032: системний `cash` завжди готівковий — оплати з каси йдуть ним у чек ПРРО.
              disabled={cashFlagLocked}
              {...(cashFlagLocked ? { describedBy: 'pm-cash-flag-locked' } : {})}
              onChange={isCash => setForm(f => ({ ...f, isCash }))}
              label={t('payments.cashLabel')}
            />
            {cashFlagLocked && (
              <p id="pm-cash-flag-locked" className="mt-1 text-xs text-muted-foreground">
                {t('payments.cashFlagLocked')}
              </p>
            )}
          </div>
          <DestinationFields
            value={form.destination}
            onChange={destination => setForm(f => ({ ...f, destination }))}
            savedName={item.defaultDestinationName}
            active={open}
            cashOnly={form.isCash}
            bankOnly={isOnlineMethodCode(item.code)}
          />
        </div>
      )}
    </Modal>
  );
}

const EMPTY_CREATE = {
  code: '',
  name: '',
  requiresFiscal: false,
  isCash: false,
  destination: NO_DESTINATION,
};

/** Вікно нового способу оплати. */
export function PaymentMethodCreateModal({
  open,
  onClose,
  onCreated,
}: {
  open: boolean;
  onClose: () => void;
  onCreated: (created: PaymentMethod) => void;
}) {
  const { t } = useTranslation('ndi');
  const [form, setForm] = useState(EMPTY_CREATE);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const inFlightRef = useRef(false);

  useEffect(() => {
    if (!open) return;
    setForm(EMPTY_CREATE);
    setError('');
  }, [open]);

  const create = async () => {
    if (inFlightRef.current) return;
    setError('');
    if (!form.code.trim() || !form.name.trim()) {
      setError(t('payments.codeNameRequired'));
      return;
    }
    inFlightRef.current = true;
    setSaving(true);
    try {
      const created = await apiFetch<PaymentMethod>('/payment-methods', {
        method: 'POST',
        body: JSON.stringify({
          code: form.code.trim().toUpperCase(),
          name: form.name.trim(),
          requiresFiscal: form.requiresFiscal,
          isCash: form.isCash,
          ...(form.destination.type ? destinationBody(form.destination) : {}),
        }),
      });
      onCreated(created);
      onClose();
    } catch (e: unknown) {
      setError(errText(e, t('common.error')));
    } finally {
      inFlightRef.current = false;
      setSaving(false);
    }
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={t('payments.createTitle')}
      footer={
        <Button
          onClick={() => void create()}
          loading={saving}
          disabled={
            !form.code ||
            !form.name ||
            destinationIncomplete(form.destination) ||
            destinationConflicts(form.isCash, form.code, form.destination)
          }
          className="w-full"
        >
          {t('payments.addSubmit')}
        </Button>
      }
    >
      <ModalError text={error} />
      <div className="space-y-4">
        <Input
          label={t('payments.fieldCode')}
          value={form.code}
          onChange={e => setForm(f => ({ ...f, code: e.target.value }))}
          placeholder={t('payments.codePlaceholder')}
          required
          hint={t('payments.codeHint')}
          className="h-8 text-[13px]"
        />
        <Input
          label={t('payments.fieldName')}
          value={form.name}
          onChange={e => setForm(f => ({ ...f, name: e.target.value }))}
          placeholder={t('payments.namePlaceholder')}
          required
          className="h-8 text-[13px]"
        />
        <FlagCheckbox
          checked={form.requiresFiscal}
          onChange={requiresFiscal => setForm(f => ({ ...f, requiresFiscal }))}
          label={t('payments.fiscalLabel')}
        />
        <FlagCheckbox
          checked={form.isCash}
          onChange={isCash => setForm(f => ({ ...f, isCash }))}
          label={t('payments.cashLabel')}
        />
        <DestinationFields
          value={form.destination}
          onChange={destination => setForm(f => ({ ...f, destination }))}
          active={open}
          cashOnly={form.isCash}
          bankOnly={isOnlineMethodCode(form.code)}
        />
      </div>
    </Modal>
  );
}
