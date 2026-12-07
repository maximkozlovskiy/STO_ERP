'use client';

import { Suspense } from 'react';
import { useSearchParams } from 'next/navigation';
import { LegacyRouteRedirect } from '@/components/LegacyRouteRedirect';
import { parseUrlCardId } from '@/lib/url-card';
import { supplierPaymentListHref } from './supplier-payment-href';

// Сторінки «Оплати постачальникам» більше немає: графік і перелік оплат — вкладки «Купівлі».
// Стара адреса веде на графік; з `?open=<id>` — у перелік оплат з цією оплатою в панелі (TECH-DEBT №79).
function SupplierPaymentsLegacyRedirect() {
  const id = parseUrlCardId(useSearchParams()?.get('open'));
  return (
    <LegacyRouteRedirect to={id ? supplierPaymentListHref(id) : '/purchase-orders?tab=schedule'} />
  );
}

export default function SupplierPaymentsLegacyPage() {
  return (
    <Suspense fallback={null}>
      <SupplierPaymentsLegacyRedirect />
    </Suspense>
  );
}
