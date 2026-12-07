// Старі адреси прибраних сторінок оплат ведуть на нові місця (рішення власника 2026-10-14):
//   /payments/<id>           → /payments?open=<id>   (реєстр «Оплати клієнтів», BR-PAY-036)
//   /supplier-payments       → /purchase-orders?tab=schedule
//   /supplier-payments/<id>  → /purchase-orders?tab=payments&openPayment=<id> (оплата в панелі
//                              вкладки «Оплати постачальникам», TECH-DEBT №79; не UUID — вкладка)
//
// Застосунок — статичний експорт, серверних redirect-ів немає: сторінка-оболонка лишається й
// одразу робить `router.replace` (не `push` — інакше «Назад» повертав би на адресу, яка знову
// перекидає вперед).
//
// Mutation-verify: `router.replace(to)` → `router.push(to)` → усі кейси падають; змінити адресу
// в будь-якій зі сторінок → її кейс падає.

import { render } from '@testing-library/react';
import { vi, it, expect, describe, beforeEach } from 'vitest';

const replace = vi.fn();
const push = vi.fn();
const router = { replace, push };
const params: { id?: string } = { id: '_' };
vi.mock('next/navigation', () => ({
  useRouter: () => router,
  useParams: () => params,
  useSearchParams: () => new URLSearchParams(),
}));

import { LegacyRouteRedirect } from '../LegacyRouteRedirect';
import PaymentLegacyCardPage, {
  generateStaticParams as paymentCardStaticParams,
} from '@/app/(app)/payments/[id]/page';
import SupplierPaymentsLegacyPage from '@/app/(app)/supplier-payments/page';
import SupplierPaymentLegacyCardPage, {
  generateStaticParams,
} from '@/app/(app)/supplier-payments/[id]/page';

describe('перенаправлення зі старих адрес оплат', () => {
  beforeEach(() => {
    replace.mockReset();
    push.mockReset();
    params.id = '_';
  });

  // guards: BR-PAY-036
  it('/payments/<uuid> → реєстр «Оплати клієнтів», відібраний до цієї оплати', () => {
    params.id = '0b7c2a54-4d3e-4c2b-9f1a-2a4e6b8c0d11';
    const { container } = render(<PaymentLegacyCardPage />);
    expect(replace).toHaveBeenCalledWith('/payments?open=0b7c2a54-4d3e-4c2b-9f1a-2a4e6b8c0d11');
    expect(push).not.toHaveBeenCalled();
    expect(container).toBeEmptyDOMElement();
  });

  it.each([
    ['/payments/<не uuid>', PaymentLegacyCardPage, '/payments'],
    ['/supplier-payments', SupplierPaymentsLegacyPage, '/purchase-orders?tab=schedule'],
    [
      '/supplier-payments/<не uuid>',
      SupplierPaymentLegacyCardPage,
      '/purchase-orders?tab=payments',
    ],
  ] as const)('%s → %s', (_from, Page, target) => {
    const { container } = render(<Page />);
    expect(replace).toHaveBeenCalledTimes(1);
    expect(replace).toHaveBeenCalledWith(target);
    expect(push).not.toHaveBeenCalled();
    // Оболонка нічого не малює: старої сторінки на екрані немає навіть на мить.
    expect(container).toBeEmptyDOMElement();
  });

  // guards: TECH-DEBT №79
  it('/supplier-payments/<uuid> → «Оплати постачальникам», оплата в панелі (openPayment)', () => {
    params.id = '0b7c2a54-4d3e-4c2b-9f1a-2a4e6b8c0d11';
    render(<SupplierPaymentLegacyCardPage />);
    expect(replace).toHaveBeenCalledWith(
      '/purchase-orders?tab=payments&openPayment=0b7c2a54-4d3e-4c2b-9f1a-2a4e6b8c0d11',
    );
    expect(push).not.toHaveBeenCalled();
  });

  it('картка оплати постачальнику лишає оболонку для статичного експорту', () => {
    expect(generateStaticParams()).toEqual([{ id: '_' }]);
  });

  it('картка оплати клієнта лишає оболонку для статичного експорту', () => {
    expect(paymentCardStaticParams()).toEqual([{ id: '_' }]);
  });

  it('повторний рендер із тією самою адресою не перенаправляє вдруге', () => {
    const { rerender } = render(<LegacyRouteRedirect to="/cash" />);
    rerender(<LegacyRouteRedirect to="/cash" />);
    expect(replace).toHaveBeenCalledTimes(1);
  });
});
