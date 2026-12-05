'use client';

import { useParams } from 'next/navigation';
import { LegacyRouteRedirect } from '@/components/LegacyRouteRedirect';
import { parseUrlCardId } from '@/lib/url-card';

/**
 * Стара адреса картки оплати `/payments/<id>` → реєстр «Оплати клієнтів», відібраний до цієї
 * оплати (`?open=<id>`, BR-PAY-036). Не UUID (оболонка статичного експорту `_`) — сам реєстр.
 */
export function PaymentLinkRedirect() {
  const params = useParams<{ id?: string }>();
  const id = parseUrlCardId(params?.id);
  return <LegacyRouteRedirect to={id ? `/payments?open=${id}` : '/payments'} />;
}
