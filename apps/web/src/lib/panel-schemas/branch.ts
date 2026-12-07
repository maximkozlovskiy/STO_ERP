import type { ApiSchema } from '@sto/shared';
import type { PanelFieldDef } from '@/lib/panel-schema';

/** Філія (`GET /branches`) — рядок довідника «Інфраструктура → Філії». */
export type BranchRow = ApiSchema<'BranchResponseDto'>;

/** Бокова панель філії (TECH-DEBT №25). Назва — заголовок панелі, тому в полях її немає. */
export const BRANCH_PANEL_SCHEMA = [
  { key: 'address', label: 'Адреса', always: true },
  { key: 'timezone', label: 'Часовий пояс' },
  { key: 'createdAt', label: 'Створено', type: 'datetime' },
] as const satisfies readonly PanelFieldDef<BranchRow>[];
