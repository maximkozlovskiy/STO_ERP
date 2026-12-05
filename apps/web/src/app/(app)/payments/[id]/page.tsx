import { PaymentLinkRedirect } from './PaymentLinkRedirect';

// Static export: оболонка-заглушка; справжній id читає клієнт (`useParams`). Окремої картки оплати
// немає — адреса веде в реєстр «Оплати клієнтів» з цією оплатою (`/payments?open=<id>`).
export function generateStaticParams() {
  return [{ id: '_' }];
}

export default function PaymentLinkPage() {
  return <PaymentLinkRedirect />;
}
