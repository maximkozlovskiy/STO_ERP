'use client';

// Invoice slot у картці наряду. Витягнуто з PageClient.tsx (commit 523190f2)
// у окремий компонент щоб дозволити component-test (Bug #510 у BUG_REPORT.md).
//
// Mirror-shape backend findByWorkOrder() з apps/api/src/modules/invoices/invoices.service.ts:
//   { id, number, status: InvoiceStatus, amount: number, documentDate: string | null }
//
// Гейтінг: рендериться для статусів з WO_INVOICE_VISIBLE_STATUSES + invoiceRef !== undefined
// (тобто apiFetch завершився, або null=немає). «Виставити рахунок» — лише в статусах, де сервер
// рахунок приймає (WO_INVOICE_CREATABLE_STATUSES, разом з «Оплачено», BR-WO-037).

import { useCallback, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useRouter } from 'next/navigation';
import {
  INVOICE_STATUS_BADGE,
  INVOICE_STATUS_DESCRIPTIONS,
  PAYMENT_CREATE_ROLES,
  WO_INVOICEABLE_STATUSES,
  WO_INVOICE_CREATABLE_STATUSES,
  WO_INVOICE_VISIBLE_STATUSES,
  type ApiSchema,
} from '@sto/shared';
import { ClientPaymentModal } from '@/components/ui/ClientPaymentModal';
import { invoiceRemaining } from '@/lib/invoice-payment';
import { ThirdPartyInvoiceModal } from './ThirdPartyInvoiceModal';
import { invoiceStatusLabel } from '@/i18n/enumLabel';
import { apiFetch, apiBlobFetch } from '@/lib/api-client';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { fmtMoney, fmtDate } from '@/lib/format';
import { useBaseCurrency } from '@/hooks/api/useCash';
import { useUiFeatures } from '@/hooks/useUiFeatures';
import { toast } from '@/lib/toast';
import { printPdf } from '@/lib/download';
import { useAuth } from '@/lib/auth';
import { INVOICE_PRINT_ROLES } from '@/hooks/useWorkOrderActions';
import { CatalogHelp } from '@/components/ui/help-popover';

/**
 * Відповідь GET /invoices/from-work-order/:id/find — ЗГЕНЕРОВАНИЙ тип
 * (`InvoiceByWorkOrderResponseDto`, див. `pnpm run gen:api-types`). Раніше був
 * рукописний mirror-shape, який доводилось тримати в синхроні з беком вручну.
 *
 * УВАГА (знайдено Кроком 4): два ендпоінти віддають documentDate у РІЗНИХ
 * форматах — findByWorkOrder робить `.toISOString()` (повний ISO-datetime), а
 * InvoiceResponseDto — `.toISOString().slice(0, 10)` (YYYY-MM-DD). fmtDate ковтає
 * оба, тож видимого бага немає, але розбіжність зафіксована у docs/GOTCHAS.md.
 */
export type InvoiceRef = ApiSchema<'InvoiceByWorkOrderResponseDto'>;

// Backend `createFromWorkOrder` / `refreshFromWorkOrder` повертають повний
// InvoiceResponseDto; `documentDate` там може бути `undefined` (не в select) →
// нормалізуємо до `null` для InvoiceRef. `amount` вже `number` — сервіс робить
// Number() перед серіалізацією.
type InvoiceApiShape = Omit<InvoiceRef, 'documentDate'> & { documentDate?: string | null };

/**
 * Відповідь GET /invoices/from-work-order/:id/all (BR-INV-029): усі активні рахунки наряду з
 * платниками й частки — замовника (сума наряду − виставлене іншим платникам) і сплачене ним.
 */
export type WorkOrderInvoices = ApiSchema<'WorkOrderInvoicesResponseDto'>;
type WorkOrderInvoiceItem = ApiSchema<'WorkOrderInvoiceItemDto'>;

/** Статуси, у яких рахунок іншому платнику приймає оплату (як рахунок без наряду, BR-PAY-034). */
const PAYABLE_INVOICE_STATUSES: readonly string[] = ['SENT', 'PARTIALLY_PAID', 'OVERDUE'];

const toInvoiceRef = (inv: InvoiceApiShape): InvoiceRef => ({
  ...inv,
  documentDate: inv.documentDate ?? null,
});

interface InvoiceSectionProps {
  workOrderId: string;
  workOrderStatus: string;
  /**
   * undefined = ще не завантажилось (повертається `null` рендер);
   * null     = завантажено, рахунку немає (empty state);
   * InvoiceRef = рахунок існує.
   */
  invoiceRef: InvoiceRef | null | undefined;
  /** Викликається після успішного create / refresh — батьківський компонент оновлює state. */
  onChange: (next: InvoiceRef) => void;
  /** Після створення рахунку — сторінка переводить наряд «Виконано» → «Виставлено» (BR-WO-037). */
  onCreated?: (invoiceNumber: string) => Promise<void> | void;
  /**
   * BR-WO-012: наряд позначено на видалення — лише перегляд. Сховано «Виставити рахунок» і
   * «Оновити» (сервер видаленого наряду не знаходить); PDF самого рахунку і перехід до списку
   * лишаються — рахунок окремий документ.
   */
  readOnly?: boolean;
  /**
   * Рахунки наряду з платниками (`/all`, BR-INV-029); undefined — не завантажено або роль не читає.
   * Є — секція показує рахунки іншим платникам, частки і кнопку «Рахунок іншому платнику…».
   */
  payers?: WorkOrderInvoices | null;
  /** Замовник наряду — його немає серед платників у вікні рахунку іншому платнику. */
  customerId?: string;
  /** Валютний наряд: рахунок іншому платнику лише для наряду в базовій валюті (BR-INV-029). */
  foreignCurrency?: boolean;
  /**
   * Рахунок іншому платнику створено / виставлено / оплачено — сторінка перечитує наряд і рахунки
   * та скидає кеш списків рахунків і балансів.
   */
  onPayersChanged?: () => void;
}

export function InvoiceSection({
  workOrderId,
  workOrderStatus,
  invoiceRef,
  onChange,
  onCreated,
  readOnly = false,
  payers,
  customerId,
  foreignCurrency = false,
  onPayersChanged,
}: InvoiceSectionProps) {
  const { t } = useTranslation('workOrders');
  // «Друк рахунку» — лише ролям, яким сервер дозволяє `GET /invoices/:id/pdf`. Гейт тут, а не
  // пропом зі сторінки: так його стереже тест цього компонента. Для видаленого наряду кнопка
  // лишається: рахунок окремий документ, як і «PDF рахунку».
  const { employee } = useAuth();
  const canPrint = INVOICE_PRINT_ROLES.includes(employee?.role ?? '');
  const router = useRouter();
  const features = useUiFeatures();
  const { data: baseCurrency } = useBaseCurrency();
  const [creatingInvoice, setCreatingInvoice] = useState(false);
  const [refreshingInvoice, setRefreshingInvoice] = useState(false);
  const [downloadingInvoicePdf, setDownloadingInvoicePdf] = useState(false);
  const [thirdPartyOpen, setThirdPartyOpen] = useState(false);
  // Рахунок іншому платнику, що зараз виставляється (кнопка рядка в стані «завантаження»).
  const [issuingId, setIssuingId] = useState<string | null>(null);
  const [payInvoice, setPayInvoice] = useState<WorkOrderInvoiceItem | null>(null);
  const closeThirdParty = useCallback(() => setThirdPartyOpen(false), []);
  const closePay = useCallback(() => setPayInvoice(null), []);
  // Помилка дії секції, коли тости вимкнено: без цього відмова (вікно друку закрилось, рахунок не
  // створено) минала б без жодного сліду на екрані.
  const [error, setError] = useState('');
  // Bug #1033: синхронний гейт «Виставити рахунок» / «Оновити з наряду» — другий клік у тому ж такті
  // слав другий запит, і «рахунок уже існує» з'являлось поруч зі щойно створеним рахунком.
  const busyRef = useRef(false);
  const reportError = (msg: string) => {
    if (features.toastEnabled) toast.error(msg);
    else setError(msg);
  };

  // Гейт: показуємо секцію якщо статус входить до WO_INVOICE_VISIBLE_STATUSES
  // (COMPLETED, INVOICED, PAID, ARCHIVED) і ТІЛЬКИ після того як apiFetch завершився
  // (invoiceRef !== undefined). Це уникає миготіння empty-state перед першим завантаженням.
  if (!WO_INVOICE_VISIBLE_STATUSES.includes(workOrderStatus) || invoiceRef === undefined) {
    return null;
  }
  // «Виставити рахунок» — як `createFromWorkOrder` (BR-INV-020, BR-WO-037): «Оплачено» теж (наряд,
  // сплачений до рахунку), «Архів» — ні (сервер відхиляє). «Оновити з наряду» — як
  // `refreshFromWorkOrder`: лише «Виконано» / «Виставлено».
  // Роль — ті самі, що друкують рахунок (`POST /invoices/from-work-order` має той самий @Roles):
  // механіку кнопка давала лише 403, а сторінка наряду за нею ховала його перехід у «Виставлено».
  const canCreate =
    !readOnly && canPrint && WO_INVOICE_CREATABLE_STATUSES.includes(workOrderStatus);
  const canRefresh = !readOnly && WO_INVOICEABLE_STATUSES.includes(workOrderStatus);
  const canPay = !readOnly && PAYMENT_CREATE_ROLES.includes(employee?.role ?? '');
  const thirdPartyItems = payers?.items.filter(i => i.isThirdParty) ?? [];
  const hasThirdParty = thirdPartyItems.length > 0;
  // Несплачена частка замовника — межа суми рахунку іншому платнику (BR-INV-030).
  const customerUnpaid = payers ? invoiceRemaining(payers.customerShare, payers.customerPaid) : 0;
  const baseSymbol = baseCurrency?.symbol ?? '₴';

  // Після дії з рахунком іншого платника сторінка перечитує наряд і рахунки та скидає кеш списків
  // рахунків і балансів (борг переходить між платниками, BR-SETL-017).
  const afterPayerAction = () => onPayersChanged?.();

  // BR-INV-031: «Виставити» рахунок іншому платнику переносить на нього борг наряду.
  const issueThirdParty = async (inv: WorkOrderInvoiceItem) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setError('');
    setIssuingId(inv.id);
    try {
      await apiFetch(`/invoices/${inv.id}/transition`, {
        method: 'POST',
        body: JSON.stringify({ status: 'SENT' }),
      });
      if (features.toastEnabled)
        toast.success(t('invoice.thirdParty.issuedToast', { number: inv.number }));
      afterPayerAction();
    } catch (e: unknown) {
      reportError(e instanceof Error ? e.message : t('invoice.thirdParty.issueError'));
    } finally {
      busyRef.current = false;
      setIssuingId(null);
    }
  };

  const createInvoice = async () => {
    if (busyRef.current) return;
    busyRef.current = true;
    setError('');
    setCreatingInvoice(true);
    try {
      const inv = await apiFetch<InvoiceApiShape>(`/invoices/from-work-order/${workOrderId}`, {
        method: 'POST',
      });
      onChange(toInvoiceRef(inv));
      if (features.toastEnabled) toast.success(t('invoice.createdToast', { number: inv.number }));
      await onCreated?.(inv.number);
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : t('invoice.createError');
      reportError(msg);
    } finally {
      busyRef.current = false;
      setCreatingInvoice(false);
    }
  };

  const refreshInvoice = async () => {
    if (busyRef.current) return;
    busyRef.current = true;
    setError('');
    setRefreshingInvoice(true);
    try {
      const inv = await apiFetch<InvoiceApiShape>(
        `/invoices/from-work-order/${workOrderId}/refresh`,
        { method: 'POST' },
      );
      onChange(toInvoiceRef(inv));
      if (features.toastEnabled) toast.success(t('invoice.refreshedToast'));
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : t('invoice.refreshError');
      reportError(msg);
    } finally {
      busyRef.current = false;
      setRefreshingInvoice(false);
    }
  };

  const downloadInvoicePdf = async (invoiceId: string, invoiceNumber: string) => {
    setError('');
    setDownloadingInvoicePdf(true);
    try {
      const blob = await apiBlobFetch(`/invoices/${invoiceId}/pdf`);
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      // filename uses human-readable number;
      // anchor must be in the DOM for Firefox to dispatch the download.
      a.download = `invoice-${invoiceNumber}.pdf`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      // Defer revoke — Chromium can drop the download if revoke fires before
      // the browser starts reading.
      setTimeout(() => URL.revokeObjectURL(url), 100);
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : t('invoice.pdfError');
      reportError(msg);
    } finally {
      setDownloadingInvoicePdf(false);
    }
  };

  // printPdf відкриває вікно синхронно — він перший виклик обробника, до будь-якого await.
  const printInvoice = async (invoiceId: string, invoiceNumber: string) => {
    setError('');
    try {
      await printPdf(
        () => apiBlobFetch(`/invoices/${invoiceId}/pdf`),
        t('print.invoiceTitle', { number: invoiceNumber }),
      );
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : t('print.error');
      reportError(msg);
    }
  };

  return (
    <div className="bg-surface rounded-xl border border-border p-5">
      <div className="flex items-center justify-between mb-3">
        <h2 className="font-semibold text-foreground">{t('invoice.title')}</h2>
        <div className="flex items-center gap-2 flex-wrap justify-end">
          {!invoiceRef && canCreate && (
            <Button
              variant="outline"
              size="sm"
              onClick={() => void createInvoice()}
              loading={creatingInvoice}
              disabled={creatingInvoice}
            >
              {hasThirdParty ? t('invoice.thirdParty.createCustomer') : t('invoice.create')}
            </Button>
          )}
          {canCreate && payers && (
            <Button
              variant="outline"
              size="sm"
              onClick={() => setThirdPartyOpen(true)}
              disabled={foreignCurrency || customerUnpaid <= 0}
              title={foreignCurrency ? t('invoice.thirdParty.baseCurrencyOnly') : undefined}
            >
              {t('invoice.thirdParty.create')}
            </Button>
          )}
        </div>
      </div>
      {error && (
        <p
          role="alert"
          className="mb-3 text-[13px] text-destructive-text bg-destructive-subtle border border-destructive-border rounded-lg px-3 py-2"
        >
          {error}
        </p>
      )}
      {invoiceRef ? (
        <div className="flex items-center gap-4 flex-wrap">
          <p className="text-sm font-medium text-foreground">
            {t('invoice.number', { number: invoiceRef.number })}
          </p>
          {hasThirdParty && (
            <Badge variant="secondary">{t('invoice.thirdParty.customerBadge')}</Badge>
          )}
          <Badge
            variant={INVOICE_STATUS_BADGE[invoiceRef.status] ?? 'secondary'}
            tooltip={INVOICE_STATUS_DESCRIPTIONS[invoiceRef.status]}
          >
            {invoiceStatusLabel(invoiceRef.status)}
          </Badge>
          {(() => {
            const baseCode = baseCurrency?.code ?? 'UAH';
            const baseSymbol = baseCurrency?.symbol ?? '₴';
            const isBase = !invoiceRef.currencyCode || invoiceRef.currencyCode === baseCode;
            const sym = isBase ? baseSymbol : invoiceRef.currencyCode;
            return (
              <span className="flex flex-col">
                <span className="text-sm font-semibold text-foreground tabular-nums">
                  {fmtMoney(invoiceRef.amount)} {sym}
                </span>
                {!isBase && invoiceRef.totalAmountBase != null && (
                  <span className="inline-flex items-center gap-1 text-xs text-muted-foreground tabular-nums">
                    {fmtMoney(invoiceRef.totalAmountBase)} {baseSymbol}
                    {invoiceRef.rateUsed != null &&
                      t('invoice.rateSuffix', { rate: invoiceRef.rateUsed })}
                    {/* Курс і базова сума — BR-SETL-007, invoice.md «Мультивалюта» */}
                    <CatalogHelp
                      ns="workOrders"
                      topic="invoice.baseHelp"
                      size="sm"
                      align="start"
                      testId="invoice-base-help"
                    />
                  </span>
                )}
              </span>
            );
          })()}
          {invoiceRef.documentDate && (
            <p className="text-xs text-muted-foreground">{fmtDate(invoiceRef.documentDate)}</p>
          )}
          {invoiceRef.status === 'DRAFT' && canRefresh && (
            <Button
              variant="outline"
              size="sm"
              onClick={() => void refreshInvoice()}
              loading={refreshingInvoice}
              disabled={refreshingInvoice}
            >
              {t('invoice.refresh')}
            </Button>
          )}
          <Button
            variant="outline"
            size="sm"
            onClick={() => void downloadInvoicePdf(invoiceRef.id, invoiceRef.number)}
            loading={downloadingInvoicePdf}
            disabled={downloadingInvoicePdf}
          >
            {t('invoice.pdf')}
          </Button>
          {canPrint && (
            <Button
              variant="outline"
              size="sm"
              onClick={() => void printInvoice(invoiceRef.id, invoiceRef.number)}
            >
              {t('print.invoice')}
            </Button>
          )}
          <Button variant="outline" size="sm" onClick={() => router.push('/invoices')}>
            {t('invoice.openInvoices')}
          </Button>
        </div>
      ) : (
        <p className="text-sm text-muted-foreground">{t('invoice.notCreated')}</p>
      )}
      {hasThirdParty && payers && (
        <div
          className="mt-4 border-t border-border pt-3 space-y-2"
          data-testid="third-party-invoices"
        >
          <h3 className="text-sm font-medium text-foreground">
            {t('invoice.thirdParty.listTitle')}
          </h3>
          <ul className="space-y-2">
            {thirdPartyItems.map(inv => (
              <li key={inv.id} className="flex items-center gap-3 flex-wrap text-sm">
                <span className="font-medium text-foreground">
                  {t('invoice.number', { number: inv.number })}
                </span>
                <span className="text-foreground">{inv.counterpartyName}</span>
                <Badge variant="outline">{t('invoice.thirdParty.payerBadge')}</Badge>
                <Badge
                  variant={INVOICE_STATUS_BADGE[inv.status] ?? 'secondary'}
                  tooltip={INVOICE_STATUS_DESCRIPTIONS[inv.status]}
                >
                  {invoiceStatusLabel(inv.status)}
                </Badge>
                <span className="tabular-nums text-foreground">
                  {fmtMoney(inv.amount)} {baseSymbol}
                </span>
                <span className="tabular-nums text-xs text-muted-foreground">
                  {t('invoice.thirdParty.paid', {
                    amount: `${fmtMoney(inv.paidAmount)} ${baseSymbol}`,
                  })}
                </span>
                {inv.status === 'DRAFT' && canCreate && (
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => void issueThirdParty(inv)}
                    loading={issuingId === inv.id}
                    disabled={issuingId !== null}
                  >
                    {t('invoice.thirdParty.issue')}
                  </Button>
                )}
                {PAYABLE_INVOICE_STATUSES.includes(inv.status) && canPay && (
                  <Button variant="outline" size="sm" onClick={() => setPayInvoice(inv)}>
                    {t('invoice.thirdParty.pay')}
                  </Button>
                )}
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => void downloadInvoicePdf(inv.id, inv.number)}
                  disabled={downloadingInvoicePdf}
                >
                  {t('invoice.pdf')}
                </Button>
              </li>
            ))}
          </ul>
          {payers.thirdPartyIssued > 0 && (
            <p className="text-xs text-muted-foreground tabular-nums" data-testid="payer-shares">
              {t('invoice.thirdParty.shares', {
                thirdParty: `${fmtMoney(payers.thirdPartyIssued)} ${baseSymbol}`,
                customer: `${fmtMoney(payers.customerShare)} ${baseSymbol}`,
              })}
            </p>
          )}
        </div>
      )}
      {thirdPartyOpen && customerId && (
        <ThirdPartyInvoiceModal
          open={thirdPartyOpen}
          workOrderId={workOrderId}
          customerId={customerId}
          maxAmount={customerUnpaid}
          currencySymbol={baseSymbol}
          onClose={closeThirdParty}
          onCreated={inv => {
            setThirdPartyOpen(false);
            if (features.toastEnabled)
              toast.success(t('invoice.createdToast', { number: inv.number }));
            afterPayerAction();
          }}
        />
      )}
      {payInvoice && (
        <ClientPaymentModal
          open={!!payInvoice}
          target={{
            kind: 'invoice',
            id: payInvoice.id,
            counterpartyId: payInvoice.counterpartyId,
            amount: payInvoice.amount,
            paidAmount: payInvoice.paidAmount,
            currencyCode: payInvoice.currencyCode ?? null,
          }}
          title={t('invoice.thirdParty.payTitle', { number: payInvoice.number })}
          onClose={closePay}
          onPaid={(_amount, formatted) => {
            setPayInvoice(null);
            if (features.toastEnabled) toast.success(t('payment.paidToast', { amount: formatted }));
            afterPayerAction();
          }}
        />
      )}
    </div>
  );
}
