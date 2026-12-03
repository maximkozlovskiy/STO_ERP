'use client';

import { useTranslation } from 'react-i18next';
import { StatusLabelsTab } from '@/components/ui/StatusLabelsTab';

interface CounterpartyStatus {
  id: string;
  name: string;
  color: string;
  counterpartyCount: number;
  deletedAt?: string | null;
}

/** Кастомні мітки контрагентів (колір badge у картці контрагента). */
export default function CounterpartyStatusesTab() {
  const { t } = useTranslation('counterparties');
  return (
    <StatusLabelsTab<CounterpartyStatus>
      basePath="/counterparty-statuses"
      cacheKey="cache:counterparty-statuses"
      countOf={s => s.counterpartyCount}
      labels={{
        description: t('statusesTab.description'),
        addButton: t('statusesTab.addStatus'),
        colName: t('statusesTab.colName'),
        colCount: t('statusesTab.colCounterparties'),
        active: count => t('statusesTab.activeCount', { count }),
        archived: count => t('statusesTab.archiveSuffix', { count }),
        emptyTitle: t('statusesTab.emptyTitle'),
        emptyDescription: t('statusesTab.emptyDescription'),
        deleted: t('badges.deleted'),
        restore: t('statusesTab.restore'),
        restored: t('statusesTab.restored'),
        markForDeletion: t('statusesTab.markForDeletion'),
        removeConfirmTitle: t('statusesTab.confirmDeleteTitle'),
        removeConfirmMessage: count =>
          count
            ? t('statusesTab.confirmDeleteAssigned', { count })
            : t('statusesTab.confirmDeleteUnassigned'),
        createTitle: t('statusesTab.modalCreateTitle'),
        editTitle: t('statusesTab.modalEditTitle'),
        save: t('statusesTab.save'),
        fieldName: t('statusesTab.nameLabel'),
        fieldNamePlaceholder: t('statusesTab.namePlaceholder'),
        nameRequired: t('statusesTab.nameRequired'),
        color: t('statusesTab.colorLabel'),
        colorAria: color => t('statusesTab.colorAria', { color }),
        customColor: t('statusesTab.customColorAria'),
        previewLabel: t('statusesTab.previewLabel'),
        previewFallback: t('statusesTab.previewFallback'),
        loadError: t('statusesTab.loadFailed'),
        saveError: t('statusesTab.saveFailed'),
        deleteError: t('statusesTab.deleteFailed'),
        restoreError: t('statusesTab.restoreFailed'),
      }}
    />
  );
}
