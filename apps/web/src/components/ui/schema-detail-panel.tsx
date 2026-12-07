'use client';

import type { ComponentProps } from 'react';
import {
  schemaToPanelConfigFields,
  type PanelFieldConfig,
  type PanelFieldDef,
} from '@/lib/panel-schema';
import { Button } from './button';
import { DetailPanel, PanelSection } from './detail-panel';
import type { RowMenuAction } from './row-actions-menu';

/** Налаштування полів панелі — те, що повертає `useDetailPanelConfig` (`listPage.panelConfig`). */
export interface SchemaPanelConfig {
  config: PanelFieldConfig;
  toggleField: (fieldKey: string) => void;
  reorderFields: (newOrder: string[]) => void;
  reset: () => void;
}

type SchemaDetailPanelProps<T extends object> = Omit<
  ComponentProps<typeof DetailPanel>,
  'configFields' | 'onToggleField' | 'onReorderFields' | 'onReset'
> & {
  /** Схема полів панелі (`lib/panel-schemas/*`) — ті самі поля, що рендерить `buildPanelFields`. */
  schema: readonly PanelFieldDef<T>[];
  /** Налаштування полів сторінки (`listPage.panelConfig`). */
  panelConfig: SchemaPanelConfig;
};

/**
 * Бокова панель списку з налаштуванням полів зі схеми (поля Detail Panel — лише зі схеми, не
 * хардкодом): шестерня панелі показує поля схеми, ховає / повертає / переставляє їх і скидає до
 * типових через `panelConfig` сторінки. Решта пропсів — як у `DetailPanel`.
 */
export function SchemaDetailPanel<T extends object>({
  schema,
  panelConfig,
  ...props
}: SchemaDetailPanelProps<T>) {
  return (
    <DetailPanel
      {...props}
      configFields={schemaToPanelConfigFields(schema, panelConfig.config)}
      onToggleField={panelConfig.toggleField}
      onReorderFields={panelConfig.reorderFields}
      onReset={panelConfig.reset}
    />
  );
}

interface PanelActionsSectionProps {
  /** Заголовок секції («Дії»). */
  title: string;
  /** Ті самі дії, що в меню рядка «⋯» (`RowActionsMenu`): панель і рядок не розходяться. */
  actions: readonly RowMenuAction[];
  /** Дія зараз виконується — кнопка зі спінером. */
  isBusy?: (action: RowMenuAction) => boolean;
}

/**
 * Секція «Дії» бокової панелі з переліку дій рядка: кнопка на дію (руйнівна — червона), вимкнена
 * дія — з поясненням під кнопкою (`disabledReason`). Порожній перелік — секції немає.
 */
export function PanelActionsSection({ title, actions, isBusy }: PanelActionsSectionProps) {
  if (actions.length === 0) return null;
  return (
    <PanelSection title={title}>
      <div className="flex flex-col gap-2">
        {actions.map(a => (
          <div key={a.key} className="flex flex-col gap-1">
            <Button
              variant={a.destructive ? 'destructive' : 'outline'}
              size="sm"
              className="w-full"
              disabled={!!a.disabledReason}
              loading={isBusy?.(a) ?? false}
              onClick={a.onSelect}
            >
              {a.label}
            </Button>
            {a.disabledReason && (
              <p className="text-[12px] text-muted-foreground">{a.disabledReason}</p>
            )}
          </div>
        ))}
      </div>
    </PanelSection>
  );
}
