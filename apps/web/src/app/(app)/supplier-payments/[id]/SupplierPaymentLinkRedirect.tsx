'use client';

import { useParams } from 'next/navigation';
import { LegacyRouteRedirect } from '@/components/LegacyRouteRedirect';
import { parseUrlCardId } from '@/lib/url-card';
import { supplierPaymentListHref } from '../supplier-payment-href';

/**
 * Стара адреса картки оплати постачальнику `/supplier-payments/<id>` → «Купівля», вкладка «Оплати
 * постачальникам», відібрана до цієї оплати в боковій панелі (TECH-DEBT №79). Не UUID (оболонка
 * статичного експорту `_`) — сама вкладка.
 */
export function SupplierPaymentLinkRedirect() {
  const params = useParams<{ id?: string }>();
  return <LegacyRouteRedirect to={supplierPaymentListHref(parseUrlCardId(params?.id))} />;
}
