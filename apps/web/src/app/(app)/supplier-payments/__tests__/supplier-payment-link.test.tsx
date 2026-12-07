// Старі адреси оплати постачальнику (TECH-DEBT №79): `/supplier-payments/<id>` і
// `/supplier-payments?open=<id>` ведуть у «Купівлю», вкладку «Оплати постачальникам», з цією оплатою
// в панелі (`openPayment`, не `open` — там картка замовлення); `/supplier-payments` без id — графік.
import { render } from '@testing-library/react';
import { vi, describe, beforeEach, it, expect } from 'vitest';

const replace = vi.fn();
let params: Record<string, string> = {};
let search = '';
vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace, push: vi.fn(), back: vi.fn() }),
  useParams: () => params,
  useSearchParams: () => new URLSearchParams(search),
}));

import { SupplierPaymentLinkRedirect } from '../[id]/SupplierPaymentLinkRedirect';
import SupplierPaymentsLegacyPage from '../page';
import { supplierPaymentListHref } from '../supplier-payment-href';

const ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

describe('посилання на оплату постачальнику', () => {
  beforeEach(() => {
    replace.mockReset();
    params = {};
    search = '';
  });

  // guards: TECH-DEBT №79
  it('/supplier-payments/<id> → вкладка «Оплати постачальникам» з оплатою в панелі', () => {
    params = { id: ID };
    render(<SupplierPaymentLinkRedirect />);
    expect(replace).toHaveBeenCalledWith(`/purchase-orders?tab=payments&openPayment=${ID}`);
  });

  it('оболонка статичного експорту (`_`) чи не UUID → сама вкладка, без відбору', () => {
    params = { id: '_' };
    render(<SupplierPaymentLinkRedirect />);
    expect(replace).toHaveBeenCalledWith('/purchase-orders?tab=payments');
  });

  // guards: TECH-DEBT №79
  it('/supplier-payments?open=<id> → оплата в панелі; без id — графік оплат', () => {
    search = `open=${ID}`;
    const { unmount } = render(<SupplierPaymentsLegacyPage />);
    expect(replace).toHaveBeenLastCalledWith(supplierPaymentListHref(ID));
    unmount();

    search = '';
    render(<SupplierPaymentsLegacyPage />);
    expect(replace).toHaveBeenLastCalledWith('/purchase-orders?tab=schedule');
  });
});
