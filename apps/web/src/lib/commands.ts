'use client';

import type { LucideIcon } from 'lucide-react';

export interface Command {
  id: string;
  label: string;
  description?: string;
  icon?: LucideIcon;
  keywords?: string[];
  group: 'navigation' | 'action' | 'settings' | 'data';
  perform: (ctx: CommandContext) => void;
}

export interface CommandContext {
  router: { push: (href: string) => void };
  role: string;
}

type CommandDef = Omit<Command, 'perform'> & {
  href?: string;
  roles?: string[];
  perform?: Command['perform'];
};

const NAV_COMMANDS: CommandDef[] = [
  {
    id: 'nav:dashboard',
    label: 'Дашборд',
    group: 'navigation',
    href: '/dashboard',
    keywords: ['головна', 'dashboard'],
  },
  {
    id: 'nav:work-orders',
    label: 'Наряди',
    group: 'navigation',
    href: '/work-orders',
    roles: ['OWNER', 'ADMIN', 'RECEPTIONIST', 'MECHANIC', 'ACCOUNTANT'],
    keywords: ['наряд', 'ремонт', 'work order'],
  },
  {
    id: 'nav:calendar',
    label: 'Календар',
    group: 'navigation',
    href: '/calendar',
    roles: ['OWNER', 'ADMIN', 'RECEPTIONIST', 'MECHANIC'],
    keywords: ['розклад', 'запис', 'слот'],
  },
  {
    id: 'nav:tasks',
    label: 'Задачі',
    group: 'navigation',
    href: '/tasks',
    roles: ['OWNER', 'ADMIN', 'RECEPTIONIST', 'MECHANIC', 'STOREKEEPER', 'ACCOUNTANT'],
    keywords: ['задача', 'доручення', 'task'],
  },
  {
    id: 'nav:crm',
    label: 'Контрагенти',
    group: 'navigation',
    href: '/counterparties',
    roles: ['OWNER', 'ADMIN', 'RECEPTIONIST', 'ACCOUNTANT'],
    keywords: ['клієнти', 'постачальники', 'crm'],
  },
  {
    id: 'nav:inventory',
    label: 'Залишки на складах',
    group: 'navigation',
    href: '/reports?tab=inventory',
    keywords: ['залишки', 'запчастини', 'stock', 'склад'],
  },
  {
    id: 'nav:purchase-orders',
    label: 'Купівля',
    group: 'navigation',
    href: '/purchase-orders',
    roles: ['OWNER', 'ADMIN', 'STOREKEEPER', 'RECEPTIONIST', 'ACCOUNTANT'],
    keywords: ['закупівля', 'постачальник'],
  },
  {
    id: 'nav:stock-documents',
    label: 'Склад',
    group: 'navigation',
    href: '/stock-documents',
    roles: ['OWNER', 'ADMIN', 'STOREKEEPER'],
    keywords: ['прихід', 'списання', 'складський', 'документи складу'],
  },
  {
    id: 'nav:invoices',
    label: 'Рахунки',
    group: 'navigation',
    href: '/invoices',
    roles: ['OWNER', 'ADMIN', 'ACCOUNTANT', 'RECEPTIONIST'],
    keywords: ['рахунок', 'виставити'],
  },
  // Реєстр оплат клієнтів (BR-PAY-036): усі оплати — каса, банк, термінал, QR. Ролі — як у пункту
  // меню «Оплати клієнтів».
  {
    id: 'nav:payments',
    label: 'Оплати клієнтів',
    group: 'navigation',
    href: '/payments',
    roles: ['OWNER', 'ADMIN', 'ACCOUNTANT', 'RECEPTIONIST'],
    keywords: ['оплата', 'оплати', 'платіж', 'сторно', 'термінал', 'payments'],
  },
  // Готівкові оплати клієнтів і постачальникам проводять у касі, тож «оплата» в палітрі веде й
  // сюди (Bug #852). Ролі — як у пункту меню «Каса».
  {
    id: 'nav:cash',
    label: 'Каса',
    group: 'navigation',
    href: '/cash',
    roles: ['OWNER', 'ADMIN', 'ACCOUNTANT', 'RECEPTIONIST'],
    keywords: ['готівка', 'оплата', 'внести', 'видати', 'постачальнику', 'cash'],
  },
  {
    id: 'nav:settlements',
    label: 'Розрахунки',
    group: 'navigation',
    href: '/settlements',
    roles: ['OWNER', 'ADMIN', 'ACCOUNTANT'],
    keywords: ['оплата', 'баланс'],
  },
  {
    id: 'nav:reports',
    label: 'Звіти',
    group: 'navigation',
    href: '/reports',
    roles: ['OWNER', 'ADMIN', 'ACCOUNTANT'],
    keywords: ['аналітика', 'звіт'],
  },
  {
    id: 'nav:catalog',
    label: 'Каталог',
    group: 'navigation',
    href: '/catalog',
    roles: ['OWNER', 'ADMIN'],
    keywords: ['товари', 'послуги', 'роботи'],
  },
  {
    id: 'nav:pricing-rules',
    label: 'Ціноутворення',
    group: 'navigation',
    href: '/pricing-rules',
    roles: ['OWNER', 'ADMIN', 'STOREKEEPER'],
    keywords: ['ціна', 'правило', 'знижка'],
  },
  {
    id: 'nav:employees',
    label: 'Персонал',
    group: 'navigation',
    href: '/employees',
    roles: ['OWNER', 'ADMIN'],
    keywords: ['співробітник', 'механік'],
  },
  {
    id: 'nav:infrastructure',
    label: 'Підрозділи',
    group: 'navigation',
    href: '/infrastructure',
    roles: ['OWNER', 'ADMIN'],
    keywords: ['філія', 'підйомник', 'зона'],
  },
  {
    id: 'nav:settings',
    label: 'Налаштування',
    group: 'navigation',
    href: '/settings',
    roles: ['OWNER', 'ADMIN'],
    keywords: ['config', 'параметри'],
  },
];

// створення наряду/контрагента — через модалку (немає /new маршрутів).
// Передаємо `?action=new` query; сторінки-списки слухають через useSearchParams і відкривають модалку.
const ACTION_COMMANDS: CommandDef[] = [
  {
    id: 'action:new-work-order',
    label: 'Новий наряд',
    group: 'action',
    href: '/work-orders?action=new',
    // Створюють власник, адміністратор і приймальня (backend @Roles) — решті сторінка 403.
    roles: ['OWNER', 'ADMIN', 'RECEPTIONIST'],
    keywords: ['створити наряд', 'новий ремонт'],
  },
  {
    id: 'action:new-crm',
    label: 'Новий контрагент',
    group: 'action',
    href: '/counterparties?action=new',
    roles: ['OWNER', 'ADMIN', 'RECEPTIONIST'],
    keywords: ['новий клієнт', 'постачальник'],
  },
];

function buildCommand(def: CommandDef): Command {
  return {
    ...def,
    perform:
      def.perform ??
      (ctx => {
        if (def.href) ctx.router.push(def.href);
      }),
  };
}

export function getCommands(role: string): Command[] {
  const all = [...NAV_COMMANDS, ...ACTION_COMMANDS];
  return all
    .filter(
      c => !(c as { roles?: string[] }).roles || (c as { roles?: string[] }).roles!.includes(role),
    )
    .map(buildCommand);
}

export function searchCommands(commands: Command[], query: string): Command[] {
  const q = query.toLowerCase().trim();
  if (!q) return commands;
  return commands.filter(
    c =>
      c.label.toLowerCase().includes(q) ||
      c.description?.toLowerCase().includes(q) ||
      c.keywords?.some(k => k.toLowerCase().includes(q)),
  );
}
