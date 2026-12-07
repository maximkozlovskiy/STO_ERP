'use client';

import { Suspense } from 'react';
import { useTranslation } from 'react-i18next';
import { useRouter, useSearchParams } from 'next/navigation';
import { useRequireAuth } from '@/lib/auth';
import { cn } from '@/lib/utils';
import { INFRA_KINDS, type InfraKind } from './infra-data';
import BranchesTab from './BranchesTab';
import ZonesTab from './ZonesTab';
import LiftsTab from './LiftsTab';
import WarehousesTab from './WarehousesTab';

/**
 * Інфраструктура: філії / зони / пости / склади (`?tab=`). Кожна вкладка — список за стандартом
 * з боковою панеллю (TECH-DEBT №25, `InfraListTab`); картка рядка — `?open=<id>`.
 */

const ROLES = ['OWNER', 'ADMIN'];

function InfrastructurePageClient() {
  const { isAuthorized } = useRequireAuth(ROLES);
  const { t } = useTranslation('infrastructure');
  const router = useRouter();
  const searchParams = useSearchParams();
  const raw = searchParams.get('tab');
  const tab: InfraKind = INFRA_KINDS.find(k => k === raw) ?? 'branches';
  // Інша вкладка — без `open`: картка рядка належить своїй вкладці.
  const setTab = (next: InfraKind) => router.replace(`?tab=${next}`, { scroll: false });

  return (
    <div className="page-fill p-4 md:p-6">
      <div className="page-header">
        <div>
          <h1 className="page-title">{t('page.title')}</h1>
        </div>
      </div>

      <div className="shrink-0 flex gap-0 border-b border-border -mx-6 px-6 overflow-x-auto">
        {INFRA_KINDS.map(tabKey => (
          <button
            key={tabKey}
            type="button"
            aria-current={tab === tabKey ? 'page' : undefined}
            onClick={() => setTab(tabKey)}
            className={cn(
              'flex items-center gap-1.5 px-4 py-2.5 text-[13px] font-medium whitespace-nowrap border-b-2 transition-colors shrink-0',
              tab === tabKey
                ? 'border-primary text-primary'
                : 'border-transparent text-muted-foreground hover:text-foreground',
            )}
          >
            {t(`tabs.${tabKey}`)}
          </button>
        ))}
      </div>

      {/* Запити — лише ролям сторінки: редирект на /403 іде ефектом після першого рендеру.
          `key` — вкладка монтується заново: вибір рядка, пошук і «видалені» не переходять. */}
      {isAuthorized && tab === 'branches' && <BranchesTab key="branches" />}
      {isAuthorized && tab === 'zones' && <ZonesTab key="zones" />}
      {isAuthorized && tab === 'lifts' && <LiftsTab key="lifts" />}
      {isAuthorized && tab === 'warehouses' && <WarehousesTab key="warehouses" />}
    </div>
  );
}

// Suspense-обгортка для useSearchParams (Next.js static-export вимога).
export default function InfrastructurePage() {
  return (
    <Suspense fallback={null}>
      <InfrastructurePageClient />
    </Suspense>
  );
}
