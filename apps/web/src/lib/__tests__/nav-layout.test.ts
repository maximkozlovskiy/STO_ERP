import { describe, it, expect } from 'vitest';
import { Wrench, Receipt, DoorOpen, Users } from 'lucide-react';
import { resolveNav, normalizeNavLayout, EMPTY_NAV_LAYOUT, type NavLayout } from '../nav-layout';
import { MASTER_NAV_ITEMS, type NavItem } from '../nav';

// Мінімальний master для детермінованих тестів (3 секції).
const MASTER: NavItem[] = [
  {
    href: '/work-orders',
    labelKey: 'workOrders',
    label: 'Наряди',
    icon: Wrench,
    section: 'documents',
  },
  {
    href: '/invoices',
    labelKey: 'invoices',
    label: 'Рахунки',
    icon: Receipt,
    section: 'settlements',
  },
  { href: '/cash', labelKey: 'cash', label: 'Каса', icon: DoorOpen, section: 'settlements' },
  {
    href: '/employees',
    labelKey: 'employees',
    label: 'Співробітники',
    icon: Users,
    section: 'refs',
    roles: ['OWNER', 'ADMIN'],
  },
];

const layout = (over: Partial<NavLayout> = {}): NavLayout => ({ ...EMPTY_NAV_LAYOUT, ...over });

describe('resolveNav — дефолт (порожній layout)', () => {
  it('рендерить секції у дефолт-порядку з master-порядком пунктів', () => {
    const res = resolveNav(MASTER, EMPTY_NAV_LAYOUT, 'OWNER');
    expect(res.map(s => s.id)).toEqual(['documents', 'settlements', 'refs']);
    expect(res[1].items.map(i => i.href)).toEqual(['/invoices', '/cash']);
  });

  it('role-filter приховує пункт для ролі без доступу', () => {
    const res = resolveNav(MASTER, EMPTY_NAV_LAYOUT, 'MECHANIC');
    // /employees має roles [OWNER,ADMIN] → секція refs порожня → не рендериться
    expect(res.find(s => s.id === 'refs')).toBeUndefined();
  });

  it('undefined роль → пункти з roles приховані', () => {
    const res = resolveNav(MASTER, EMPTY_NAV_LAYOUT, undefined);
    expect(res.find(s => s.id === 'refs')).toBeUndefined();
    expect(res.find(s => s.id === 'documents')).toBeDefined();
  });
});

describe('resolveNav — reorder у межах секції', () => {
  it('itemOrder перевпорядковує пункти; невідомі у order — після, у master-порядку', () => {
    const res = resolveNav(
      MASTER,
      layout({ itemOrder: { settlements: ['/cash', '/invoices'] } }),
      'OWNER',
    );
    expect(res.find(s => s.id === 'settlements')!.items.map(i => i.href)).toEqual([
      '/cash',
      '/invoices',
    ]);
  });

  it('FAIL-SAFE: пункт, відсутній у itemOrder, все одно зʼявляється (нові пункти не губляться)', () => {
    // order містить лише /invoices — /cash має лишитись видимим (у кінці).
    const res = resolveNav(MASTER, layout({ itemOrder: { settlements: ['/invoices'] } }), 'OWNER');
    const hrefs = res.find(s => s.id === 'settlements')!.items.map(i => i.href);
    expect(hrefs).toContain('/cash');
    expect(hrefs).toEqual(['/invoices', '/cash']);
  });
});

describe('resolveNav — приховування', () => {
  it('hiddenItems прибирає пункт з рендера', () => {
    const res = resolveNav(MASTER, layout({ hiddenItems: ['/cash'] }), 'OWNER');
    expect(res.find(s => s.id === 'settlements')!.items.map(i => i.href)).toEqual(['/invoices']);
  });

  it('hiddenSections прибирає весь розділ', () => {
    const res = resolveNav(MASTER, layout({ hiddenSections: ['settlements'] }), 'OWNER');
    expect(res.find(s => s.id === 'settlements')).toBeUndefined();
  });

  it('includeHidden=true повертає приховані з прапорцями (для редактора)', () => {
    const res = resolveNav(
      MASTER,
      layout({ hiddenItems: ['/cash'], hiddenSections: ['refs'] }),
      'OWNER',
      true,
    );
    const settlements = res.find(s => s.id === 'settlements')!;
    expect(settlements.items.map(i => i.href)).toEqual(['/invoices']);
    expect(settlements.hiddenItems.map(i => i.href)).toEqual(['/cash']);
    const refs = res.find(s => s.id === 'refs')!;
    expect(refs.hidden).toBe(true);
  });
});

describe('resolveNav — кастомні розділи + перенесення', () => {
  it('itemSection переносить пункт у кастомний розділ', () => {
    const cs = { id: 'custom:x', label: 'Моє' };
    const res = resolveNav(
      MASTER,
      layout({ customSections: [cs], itemSection: { '/cash': 'custom:x' } }),
      'OWNER',
    );
    // /cash пішов з settlements у custom:x
    expect(res.find(s => s.id === 'settlements')!.items.map(i => i.href)).toEqual(['/invoices']);
    const custom = res.find(s => s.id === 'custom:x')!;
    expect(custom.custom).toBe(true);
    expect(custom.label).toBe('Моє');
    expect(custom.items.map(i => i.href)).toEqual(['/cash']);
  });

  it('itemSection на неіснуючу секцію ігнорується (пункт лишається у дефолтній)', () => {
    const res = resolveNav(MASTER, layout({ itemSection: { '/cash': 'custom:missing' } }), 'OWNER');
    expect(res.find(s => s.id === 'settlements')!.items.map(i => i.href)).toContain('/cash');
  });

  it('sectionOrder ставить кастомний розділ перед дефолтними', () => {
    const cs = { id: 'custom:x', label: 'Моє' };
    const res = resolveNav(
      MASTER,
      layout({
        customSections: [cs],
        itemSection: { '/work-orders': 'custom:x' },
        sectionOrder: ['custom:x', 'documents', 'settlements', 'refs'],
      }),
      'OWNER',
    );
    expect(res[0].id).toBe('custom:x');
  });

  it('порожній кастомний розділ видимий у режимі редактора (для наповнення)', () => {
    const cs = { id: 'custom:empty', label: 'Порожній' };
    const res = resolveNav(MASTER, layout({ customSections: [cs] }), 'OWNER', true);
    expect(res.find(s => s.id === 'custom:empty')).toBeDefined();
    // але у режимі рендера (includeHidden=false) порожній — не показується
    const render = resolveNav(MASTER, layout({ customSections: [cs] }), 'OWNER');
    expect(render.find(s => s.id === 'custom:empty')).toBeUndefined();
  });
});

// Пункт «Оплати постачальникам» прибрано з меню, але в збережених розкладках користувачів
// (localStorage / user-preferences) його адреса лишилась. Меню будується від master-списку, тож
// застарілий href не має ні повернути пункт, ні зламати порядок. «Оплати клієнтів» повернулись
// реєстром (BR-PAY-036, рішення власника 2026-12-06) — у розділі «Взаєморозрахунки».
describe('розкладка з адресами прибраних сторінок', () => {
  const stale = layout({
    hiddenItems: ['/supplier-payments'],
    itemSection: { '/supplier-payments': 'custom:gone' },
    itemOrder: { settlements: ['/supplier-payments', '/invoices'] },
  });

  it('master-меню не містить прибраних пунктів', () => {
    const hrefs = MASTER_NAV_ITEMS.map(i => i.href);
    expect(hrefs).not.toContain('/supplier-payments');
    expect(hrefs).toContain('/cash');
  });

  // guards: BR-PAY-036
  it('«Оплати клієнтів» — у «Взаєморозрахунках» для ролей GET /payments, механіку й комірнику — ні', () => {
    const item = MASTER_NAV_ITEMS.find(i => i.href === '/payments');
    expect(item?.section).toBe('settlements');
    expect([...(item?.roles ?? [])].sort()).toEqual([
      'ACCOUNTANT',
      'ADMIN',
      'OWNER',
      'RECEPTIONIST',
    ]);
    const hrefsFor = (role: string) =>
      resolveNav(MASTER_NAV_ITEMS, EMPTY_NAV_LAYOUT, role).flatMap(s => s.items.map(i => i.href));
    expect(hrefsFor('RECEPTIONIST')).toContain('/payments');
    expect(hrefsFor('MECHANIC')).not.toContain('/payments');
    expect(hrefsFor('STOREKEEPER')).not.toContain('/payments');
    // «Відкрити в касі» з реєстру не перевіряє роль: кожна роль реєстру відкриває касу.
    const cash = MASTER_NAV_ITEMS.find(i => i.href === '/cash');
    for (const role of item?.roles ?? []) expect(cash?.roles).toContain(role);
  });

  it.each([false, true])("includeHidden=%s: прибрані адреси не з'являються в меню", inc => {
    const res = resolveNav(MASTER_NAV_ITEMS, stale, 'OWNER', inc);
    const hrefs = res.flatMap(s => [...s.items, ...s.hiddenItems].map(i => i.href));
    expect(hrefs).not.toContain('/supplier-payments');
  });

  it('решта пунктів розділу на місці й у збереженому порядку', () => {
    const all = resolveNav(MASTER_NAV_ITEMS, stale, 'OWNER').flatMap(s => s.items);
    const fresh = resolveNav(MASTER_NAV_ITEMS, EMPTY_NAV_LAYOUT, 'OWNER').flatMap(s => s.items);
    expect(all.map(i => i.href).sort()).toEqual(fresh.map(i => i.href).sort());
    const settlements = resolveNav(MASTER_NAV_ITEMS, stale, 'OWNER').find(
      s => s.id === 'settlements',
    );
    expect(settlements?.items[0]?.href).toBe('/invoices');
  });
});

describe('normalizeNavLayout — захист від сміття', () => {
  it('порожнє/undefined → EMPTY_NAV_LAYOUT-подібне', () => {
    expect(normalizeNavLayout(undefined)).toEqual(EMPTY_NAV_LAYOUT);
    expect(normalizeNavLayout({})).toEqual(EMPTY_NAV_LAYOUT);
  });

  it('відкидає нерядкові елементи масивів і невалідні customSections', () => {
    const n = normalizeNavLayout({
      hiddenItems: ['/a', 42, null],
      customSections: [{ id: 'custom:x', label: 'ok' }, { id: 5 }, null],
      itemOrder: { s: ['/a', 7] },
    });
    expect(n.hiddenItems).toEqual(['/a']);
    expect(n.customSections).toEqual([{ id: 'custom:x', label: 'ok' }]);
    expect(n.itemOrder.s).toEqual(['/a']);
  });
});
