'use client';

import { Fragment, Suspense, useEffect, useMemo } from 'react';
import dynamic from 'next/dynamic';
import { useRouter, useSearchParams } from 'next/navigation';
import { useTranslation } from 'react-i18next';
import { useRequireAuth, useAuth } from '@/lib/auth';
import { cn } from '@/lib/utils';
import { URL_CARD_PARAM, parseUrlCardId } from '@/lib/url-card';
import { TabDivider } from '@/components/ui/tab-divider';

const CashOperationsTab = dynamic(() => import('./CashOperationsTab'), { ssr: false });
const CashRegistersTab = dynamic(() => import('./CashRegistersTab'), { ssr: false });
const ExpenseCategoriesTab = dynamic(() => import('./ExpenseCategoriesTab'), { ssr: false });

type CashTab = 'operations' | 'registers' | 'expenses';
// Ролі кожного табу дзеркалять @Roles backend-контролерів (§8.4): «Операції» — список кас доступний
// RECEPTIONIST (GET /cash-registers), але «Каси» CRUD і «Статті витрат» GET вимагають ACCOUNTANT+/ADMIN.
// Табу, недоступні ролі, приховуються, а default форсується на дозволений — інакше 403 + порожні таблиці.
const TABS: { key: CashTab; labelKey: string; roles: readonly string[] }[] = [
  {
    key: 'operations',
    labelKey: 'tabs.operations',
    roles: ['OWNER', 'ADMIN', 'ACCOUNTANT', 'RECEPTIONIST'],
  },
  { key: 'registers', labelKey: 'tabs.registers', roles: ['OWNER', 'ADMIN', 'ACCOUNTANT'] },
  { key: 'expenses', labelKey: 'tabs.expenses', roles: ['OWNER', 'ADMIN', 'ACCOUNTANT'] },
];

function CashPageShell() {
  useRequireAuth(['OWNER', 'ADMIN', 'ACCOUNTANT', 'RECEPTIONIST']);
  const { t } = useTranslation('cash');
  const { employee } = useAuth();
  const role = employee?.role ?? '';
  const visibleTabs = useMemo(
    () => TABS.filter(t2 => t2.roles.includes(role)).map(t2 => ({ ...t2, label: t(t2.labelKey) })),
    [role, t],
  );
  const router = useRouter();
  const searchParams = useSearchParams();
  const requestedTab = (searchParams.get('tab') ?? 'operations') as CashTab;
  const allowed = visibleTabs.some(t => t.key === requestedTab);
  const tab = allowed ? requestedTab : (visibleTabs[0]?.key ?? 'operations');
  // «Відкрити в касі» з реєстру оплат (BR-PAY-036): каса, день і рядок для підсвітки й бокової
  // панелі. `op` — давня назва параметра (посилання реєстру оплат), `open` — стандарт списків.
  const openOp = parseUrlCardId(searchParams.get(URL_CARD_PARAM));
  const jumpRegister = searchParams.get('register');
  const jumpOp = searchParams.get('op') ?? openOp;
  const jumpDay = searchParams.get('date');
  const jump = useMemo(
    () =>
      jumpRegister && jumpOp && jumpDay && /^\d{4}-\d{2}-\d{2}$/.test(jumpDay)
        ? { registerId: jumpRegister, operationId: jumpOp, day: jumpDay }
        : null,
    [jumpRegister, jumpOp, jumpDay],
  );
  const setTab = (t: CashTab) =>
    router.replace(t === 'operations' ? '/cash' : `/cash?tab=${t}`, { scroll: false });

  // Форсуємо URL на дозволений таб, якщо ролі бракує на запитаний (напр. RECEPTIONIST → ?tab=expenses).
  useEffect(() => {
    if (!allowed && visibleTabs.length > 0 && requestedTab !== tab) setTab(tab);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [allowed, requestedTab, tab]);

  return (
    <div className="page-fill p-4 md:p-6">
      <div className="page-header">
        <div>
          <h1 className="page-title">{t('title')}</h1>
        </div>
      </div>

      <div className="shrink-0 flex gap-0 border-b border-border -mx-6 px-6 overflow-x-auto">
        {visibleTabs.map(tabDef => (
          <Fragment key={tabDef.key}>
            {/* Операції | довідники до них (каси, статті руху коштів) — як на «Каталозі» */}
            {tabDef.key === 'registers' && <TabDivider />}
            <button
              onClick={() => setTab(tabDef.key)}
              className={cn(
                'flex items-center gap-1.5 px-4 py-2.5 text-[13px] font-medium whitespace-nowrap border-b-2 transition-colors shrink-0',
                tab === tabDef.key
                  ? 'border-primary text-primary'
                  : 'border-transparent text-muted-foreground hover:text-foreground',
              )}
            >
              {tabDef.label}
            </button>
          </Fragment>
        ))}
      </div>

      {/* Усі ручні операції — OWNER/ADMIN/ACCOUNTANT; приймальня вносить лише оплату контрагента
          (RECEPTIONIST_CASH_REASONS), видачі не має — як ролі POST /cash-registers/:id/operations. */}
      {tab === 'operations' && (
        <CashOperationsTab
          canOperate={['OWNER', 'ADMIN', 'ACCOUNTANT'].includes(role)}
          receptionist={role === 'RECEPTIONIST'}
          jump={jump}
          openId={jump ? null : openOp}
        />
      )}
      {tab === 'registers' && <CashRegistersTab canManage={['OWNER', 'ADMIN'].includes(role)} />}
      {tab === 'expenses' && <ExpenseCategoriesTab canManage={['OWNER', 'ADMIN'].includes(role)} />}
    </div>
  );
}

export default function CashPage() {
  return (
    <Suspense fallback={null}>
      <CashPageShell />
    </Suspense>
  );
}
