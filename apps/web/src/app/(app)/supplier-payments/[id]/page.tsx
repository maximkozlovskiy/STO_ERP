import { SupplierPaymentLinkRedirect } from './SupplierPaymentLinkRedirect';

// Static export: оболонка-заглушка; справжній id читає клієнт (`useParams`). Окремої картки оплати
// постачальнику немає — адреса веде у вкладку «Оплати постачальникам» «Купівлі» з цією оплатою в
// панелі (`/purchase-orders?tab=payments&openPayment=<id>`).
export function generateStaticParams() {
  return [{ id: '_' }];
}

export default function SupplierPaymentLinkPage() {
  return <SupplierPaymentLinkRedirect />;
}
