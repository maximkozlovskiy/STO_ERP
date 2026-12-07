import { canOpenRoute } from '@/lib/nav';

/**
 * Сторінка документа з журналу чи дзвіночка: список із карткою в адресі (`?open=`), повернення
 * постачальнику — на сторінці купівлі (`?openReturn=`). `null` — сторінки немає
 * або роль її не відкриває (BR-AUT-021: текст сповіщення видно, перехід — ні).
 */
export function automationDocumentHref(
  type: string | null | undefined,
  id: string | null | undefined,
  role: string | null | undefined,
): string | null {
  if (!type || !id) return null;
  const enc = encodeURIComponent(id);
  const route = ((): { list: string; href: string } | null => {
    switch (type) {
      case 'WORK_ORDER':
        return { list: '/work-orders', href: `/work-orders?open=${enc}` };
      case 'INVOICE':
        return { list: '/invoices', href: `/invoices?open=${enc}` };
      case 'PURCHASE_ORDER':
        return { list: '/purchase-orders', href: `/purchase-orders?open=${enc}` };
      case 'SUPPLIER_RETURN':
        return { list: '/purchase-orders', href: `/purchase-orders?openReturn=${enc}` };
      case 'STOCK_DOCUMENT':
        return { list: '/stock-documents', href: `/stock-documents?open=${enc}` };
      case 'TASK':
        return { list: '/tasks', href: `/tasks?open=${enc}` };
      // Оплата клієнта — у реєстрі «Оплати клієнтів» з бічною панеллю (BR-PAY-036); оплата
      // постачальнику — у вкладці «Оплати постачальникам» «Купівлі», в її боковій панелі
      // (TECH-DEBT №79; стара адреса `/supplier-payments/:id` туди ж). Параметр `openPayment`, не
      // `open`: `open` у «Купівлі» — картка замовлення. Вкладку бачать лише ролі
      // `GET /supplier-payments` — комірник і приймальня в «Купівлі» її не мають.
      case 'PAYMENT':
        return { list: '/payments', href: `/payments?open=${enc}` };
      case 'SUPPLIER_PAYMENT':
        return ['OWNER', 'ADMIN', 'ACCOUNTANT'].includes(role ?? '')
          ? {
              list: '/purchase-orders',
              href: `/purchase-orders?tab=payments&openPayment=${enc}`,
            }
          : null;
      case 'BOOKING':
        return { list: '/bookings', href: '/bookings' };
      default:
        return null;
    }
  })();
  if (!route) return null;
  return canOpenRoute(route.list, role) ? route.href : null;
}
