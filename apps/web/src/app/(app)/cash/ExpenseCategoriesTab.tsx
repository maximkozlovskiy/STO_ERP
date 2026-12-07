'use client';

import { Fragment, useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { CASH_REASON_RULES, CASH_REASON_VALUES, type CashReasonValue } from '@sto/shared';
import {
  Plus,
  Pencil,
  Trash2,
  Tag,
  ChevronRight,
  ChevronDown,
  EyeOff,
  Eye,
  RotateCcw,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Modal } from '@/components/ui/modal';
import { Input } from '@/components/ui/input';
import { Select } from '@/components/ui/select';
import { EmptyState } from '@/components/ui/empty-state';
import { Badge } from '@/components/ui/badge';
import { ListFiltersRow, ShowDeletedToggle } from '@/components/ui/list-toolbar';
import { ListSearchInput } from '@/components/ui/list-search-input';
import { ListLoadError } from '@/components/ui/list-load-error';
import { TableColumnsDropdown } from '@/components/ui/columns-dropdown';
import { DetailPanelToggle } from '@/components/ui/detail-panel-toggle';
import { DetailPanel, PanelField } from '@/components/ui/detail-panel';
import { ListTableLayout } from '@/components/ui/list-table-layout';
import type { RowMenuAction } from '@/components/ui/row-actions-menu';
import {
  TableBody,
  TableRow,
  TableCell,
  TableLoadingRow,
  ListTableHeader,
} from '@/components/ui/table';
import { useConfirm } from '@/hooks/useConfirm';
import { useListPage } from '@/hooks/useListPage';
import { useSortState } from '@/hooks/useSortState';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';
import { buildPanelFields, schemaToPanelConfigFields } from '@/lib/panel-schema';
import { EXPENSE_CATEGORY_PANEL_SCHEMA } from '@/lib/panel-schemas/expense-category';
import { activateRow } from '@/lib/row-activation';
import { useUrlCard } from '@/lib/url-card';
import {
  useExpenseCategories,
  useCreateExpenseCategory,
  useUpdateExpenseCategory,
  useDeleteExpenseCategory,
  useToggleExpenseCategoryActive,
  useRestoreExpenseCategory,
  type ExpenseCategory,
  type ExpenseCategoryType,
} from '@/hooks/api/useExpenseCategories';
import { CashPanelActions } from './CashPanelActions';

const MAX_DEPTH = 2; // 3 рівні (0..2), як category-manager-modal

/**
 * Приводи того самого напряму, що й тип статті: оприбуткування → внесення, витрата → видача.
 * Усі з таблиці приводів, разом із тими, що ставить лише система (зарплата з відомості).
 */
function reasonsForType(type: ExpenseCategoryType): CashReasonValue[] {
  const direction = type === 'INCOME' ? 'IN' : 'OUT';
  return CASH_REASON_VALUES.filter(r => CASH_REASON_RULES[r].direction === direction);
}

/** Хто тримає який привід: привід → стаття. Видалені статті привід не тримають. */
function collectReasonOwners(tree: ExpenseCategory[]): Map<CashReasonValue, ExpenseCategory> {
  const owners = new Map<CashReasonValue, ExpenseCategory>();
  const walk = (nodes: ExpenseCategory[]) => {
    for (const n of nodes) {
      if (n.defaultReason && !n.deletedAt) owners.set(n.defaultReason, n);
      if (n.children?.length) walk(n.children);
    }
  };
  walk(tree);
  return owners;
}

/** Вузол дерева з глибиною й батьком — для рядка таблиці й бокової панелі. */
interface TreeEntry {
  node: ExpenseCategory;
  depth: number;
  parent: ExpenseCategory | null;
}

/** Усі вузли дерева за id (разом зі згорнутими й відсіяними пошуком). */
function indexTree(roots: ExpenseCategory[]): Map<string, TreeEntry> {
  const index = new Map<string, TreeEntry>();
  const walk = (nodes: ExpenseCategory[], depth: number, parent: ExpenseCategory | null) => {
    for (const node of nodes) {
      index.set(node.id, { node, depth, parent });
      walk(node.children ?? [], depth + 1, node);
    }
  };
  walk(roots, 0, null);
  return index;
}

const nameMatches = (node: ExpenseCategory, q: string): boolean =>
  node.name.toLowerCase().includes(q) || (node.children ?? []).some(c => nameMatches(c, q));

/**
 * Рядки дерева в порядку показу: згорнутий вузол ховає підстатті; під час пошуку видно статтю, що
 * збігається, і всіх її предків (згортання тоді не діє — інакше знахідка лишилась би схованою).
 */
function visibleRows(
  nodes: ExpenseCategory[],
  collapsed: ReadonlySet<string>,
  q: string,
  depth = 0,
  parent: ExpenseCategory | null = null,
): TreeEntry[] {
  const out: TreeEntry[] = [];
  for (const node of nodes) {
    if (q && !nameMatches(node, q)) continue;
    out.push({ node, depth, parent });
    if (q || !collapsed.has(node.id)) {
      out.push(...visibleRows(node.children ?? [], collapsed, q, depth + 1, node));
    }
  }
  return out;
}

const COLUMN_DEFS: ReadonlyArray<{ key: string; labelKey: string }> = [
  { key: 'name', labelKey: 'expenses.colName' },
  { key: 'reason', labelKey: 'expenses.colReason' },
  { key: 'state', labelKey: 'expenses.colState' },
];
const COLUMNS_DEFAULT_KEYS_JSON = JSON.stringify(COLUMN_DEFS.map(c => c.key));
/** Порядок дерева задає сервер; сортованих колонок немає. */
const NO_SORT_KEYS: Partial<Record<string, string>> = {};
/** Масових дій у довіднику статей немає. */
const NO_BULK = {
  count: 0,
  selected: new Set<string>() as ReadonlySet<string>,
  clear: () => undefined,
  allSelected: false,
  someSelected: false,
  toggleAll: () => undefined,
};
const SECTIONS: ReadonlyArray<{ type: ExpenseCategoryType; titleKey: string }> = [
  { type: 'EXPENSE', titleKey: 'expenses.sectionExpense' },
  { type: 'INCOME', titleKey: 'expenses.sectionIncome' },
];

/**
 * Статті руху коштів — дерево статей за стандартом списку з боковою панеллю (TECH-DEBT №25):
 *   · дерево лишається деревом: рядки таблиці з відступом за глибиною й згортанням вузлів, два
 *     розділи — «Витрати» й «Оприбуткування»;
 *   · клік / Enter по рядку — `activateRow`: панель увімкнена → показати / сховати панель статті,
 *     вимкнена → картка (вікно редагування; лише ролям, що керують статтями);
 *   · картка — в адресі (`?tab=expenses&open=<id>`, `useUrlCard`); створення адреси не має;
 *   · стаття, позначена на видалення, — панель і картка лише на перегляд, дія — «Відновити»
 *     (TECH-DEBT №28).
 *
 * `void` перед `save()`, `remove()`, `toggle()`, `restore()` у JSX: кожен має власний
 * try/catch, що показує відмову користувачу — `save` пише у `error` (баннер у модалці),
 * решта викликають `toast.error(...)`; `restore` ще й знімає in-flight guard у `finally`.
 * `confirm()` у `remove()` ніколи не реджектиться. Відмова вже на екрані, тож чекати
 * проміс обробника нікому не потрібно.
 */
export default function ExpenseCategoriesTab({ canManage = false }: { canManage?: boolean }) {
  const { t } = useTranslation('cash');
  const { t: tc } = useTranslation('common');
  const { confirm, dialogProps } = useConfirm();

  const columns = useMemo(
    () => COLUMN_DEFS.map(c => ({ key: c.key, label: t(c.labelKey), defaultVisible: true })),
    [t],
  );
  const listPage = useListPage('cash-expense-categories', columns);
  const { visibleColumns, detailPanel, panelConfig, features, showDeleted, toggleShowDeleted } =
    listPage;
  const list = useMemo(
    () => ({ ...listPage, features: { ...features, bulkActionsEnabled: false } }),
    [listPage, features],
  );
  const colSpan = visibleColumns.length + 1;
  const sorting = useSortState('name', 'asc');

  const {
    data: categories,
    isLoading,
    error: listError,
    refetch,
  } = useExpenseCategories(showDeleted);
  const createMut = useCreateExpenseCategory();
  const updateMut = useUpdateExpenseCategory();
  const deleteMut = useDeleteExpenseCategory();
  const toggleMut = useToggleExpenseCategoryActive();
  const restoreMut = useRestoreExpenseCategory();
  const [restoringId, setRestoringId] = useState<string | null>(null);

  const roots = useMemo(() => categories ?? [], [categories]);
  const index = useMemo(() => indexTree(roots), [roots]);
  const reasonOwners = useMemo(() => collectReasonOwners(roots), [roots]);

  const [search, setSearch] = useState('');
  const q = search.trim().toLowerCase();
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(() => new Set());
  const toggleCollapsed = (id: string) =>
    setCollapsed(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  const sections = useMemo(
    () =>
      SECTIONS.map(sec => {
        const sectionRoots = roots.filter(c => c.type === sec.type);
        return {
          ...sec,
          rootCount: sectionRoots.length,
          rows: visibleRows(sectionRoots, collapsed, q),
        };
      }),
    [roots, collapsed, q],
  );

  // ── Бокова панель: вибір за id — панель завжди показує свіжий вузол дерева ──
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const selected = selectedId
    ? (sections.flatMap(sec => sec.rows).find(e => e.node.id === selectedId) ?? null)
    : null;
  useEffect(() => {
    if (!detailPanel.enabled) setSelectedId(null);
  }, [detailPanel.enabled]);
  // Стаття пішла з екрана (пошук, згорнули батька, позначили на видалення без «видалених») —
  // вибір забуваємо, щоб панель не відкрилась сама, коли рядок повернеться.
  useEffect(() => {
    if (selectedId && !isLoading && !selected) setSelectedId(null);
  }, [selectedId, selected, isLoading]);

  // ── Картка (вікно): `?open=<id>` в адресі; створення (корінь / підстаття) — локальний стан ──
  const card = useUrlCard();
  const { open: openCard, close: closeCard } = card;
  // Контекст створення: тип нового кореня, або батько для підстатті.
  const [creating, setCreating] = useState<{
    type: ExpenseCategoryType;
    parent: ExpenseCategory | null;
  } | null>(null);
  // Картку статті відкривають лише ролі, що керують статтями (ролі PATCH /expense-categories/:id).
  const cardNode = canManage && card.id ? (index.get(card.id)?.node ?? null) : null;
  // Під час анімації закриття вікно показує ту саму статтю, а не «нову».
  const [lastCardNode, setLastCardNode] = useState<ExpenseCategory | null>(null);
  useEffect(() => {
    if (cardNode) setLastCardNode(cardNode);
  }, [cardNode]);
  useEffect(() => {
    if (card.id) setCreating(null);
  }, [card.id]);
  const editing = creating ? null : (cardNode ?? lastCardNode);
  const modal = !!creating || !!cardNode;
  // Стаття, позначена на видалення, — картка лише на перегляд (TECH-DEBT №28).
  const readOnly = !creating && !!editing?.deletedAt;
  const newType = creating?.type ?? 'EXPENSE';
  const parent = creating?.parent ?? null;

  const [name, setName] = useState('');
  const [defaultReason, setDefaultReason] = useState<CashReasonValue | ''>('');
  const [error, setError] = useState('');
  // Тип статті в картці: у редагуванні — її власний, у створенні — тип розділу або батька.
  const modalType = editing?.type ?? newType;

  // Картка відкрилась (рядок, олівець, панель, посилання) — форма з цієї статті. Лише за зміною
  // id: фонове оновлення дерева не має затирати введене.
  const cardId = cardNode?.id ?? null;
  useEffect(() => {
    if (!cardId || !cardNode) return;
    setName(cardNode.name);
    setDefaultReason(cardNode.defaultReason ?? '');
    setError('');
    // eslint-disable-next-line react-hooks/exhaustive-deps -- лише за зміною відкритої статті
  }, [cardId]);

  const startCreate = (type: ExpenseCategoryType, p: ExpenseCategory | null) => {
    if (card.id) closeCard();
    setName('');
    setDefaultReason('');
    setError('');
    setCreating({ type, parent: p });
  };
  const openCreateRoot = (type: ExpenseCategoryType) => startCreate(type, null);
  // Дитина успадковує тип батька.
  const openAddChild = (p: ExpenseCategory) => startCreate(p.type, p);
  const closeModal = useCallback(() => {
    if (creating) setCreating(null);
    else closeCard();
  }, [creating, closeCard]);

  const save = async () => {
    if (readOnly) return;
    if (!name.trim()) {
      setError(t('expenses.nameRequired'));
      return;
    }
    try {
      if (editing) {
        // Привід шлемо лише коли його змінили; `null` знімає привід зі статті.
        const reasonChanged = (editing.defaultReason ?? '') !== defaultReason;
        await updateMut.mutateAsync({
          id: editing.id,
          name: name.trim(),
          ...(reasonChanged ? { defaultReason: defaultReason || null } : {}),
        });
      } else {
        await createMut.mutateAsync({
          name: name.trim(),
          type: newType,
          parentId: parent?.id,
          ...(defaultReason ? { defaultReason } : {}),
        });
      }
      closeModal();
      toast.success(t('expenses.saved'));
    } catch (e) {
      setError(e instanceof Error ? e.message : t('expenses.saveError'));
    }
  };

  const remove = async (c: ExpenseCategory) => {
    if (
      !(await confirm({
        title: t('expenses.deleteConfirmTitle'),
        message: t('expenses.deleteConfirmMessage', {
          name: c.name,
          suffix: c.children.length ? t('expenses.deleteConfirmChildrenSuffix') : '',
        }),
        variant: 'destructive',
      }))
    )
      return;
    try {
      await deleteMut.mutateAsync(c.id);
      toast.success(t('expenses.deleted'));
    } catch (e) {
      toast.error(e instanceof Error ? e.message : t('expenses.deleteError'));
    }
  };

  const toggle = async (c: ExpenseCategory) => {
    try {
      await toggleMut.mutateAsync({ id: c.id, isActive: !c.isActive });
    } catch (e) {
      toast.error(e instanceof Error ? e.message : t('expenses.toggleError'));
    }
  };

  const restore = async (c: ExpenseCategory) => {
    // in-flight guard: duplicate POSTs → 2nd+ returns 404 → false-error in UI.
    if (restoringId === c.id) return;
    setRestoringId(c.id);
    try {
      await restoreMut.mutateAsync(c.id);
      toast.success(t('expenses.restored'));
    } catch (e) {
      toast.error(e instanceof Error ? e.message : t('expenses.restoreError'));
    } finally {
      setRestoringId(null);
    }
  };

  const reasonLabel = (r: string) => t(`reasons.${r}`, { defaultValue: r });

  /** Дії статті в панелі — ті самі, що кнопки рядка, плюс картка. */
  const actionsFor = ({ node, depth }: TreeEntry): RowMenuAction[] => {
    if (!canManage) return [];
    const openAction: RowMenuAction = {
      key: 'open',
      label: tc('openCard'),
      onSelect: () => openCard(node.id),
    };
    if (node.deletedAt) {
      return [
        openAction,
        { key: 'restore', label: t('panel.restore'), onSelect: () => void restore(node) },
      ];
    }
    const actions: RowMenuAction[] = [openAction];
    if (depth < MAX_DEPTH) {
      actions.push({
        key: 'addChild',
        label: t('panel.addChild'),
        onSelect: () => openAddChild(node),
      });
    }
    actions.push(
      {
        key: 'toggle',
        label: node.isActive ? t('panel.disable') : t('panel.enable'),
        onSelect: () => void toggle(node),
      },
      {
        key: 'delete',
        label: t('panel.markForDeletion'),
        destructive: true,
        onSelect: () => void remove(node),
      },
    );
    return actions;
  };

  const panelTabs = (entry: TreeEntry) => {
    const { node, parent: entryParent } = entry;
    const isDeleted = !!node.deletedAt;
    return [
      {
        key: 'info',
        label: t('panel.tabInfo'),
        content: (
          <div className="space-y-3">
            {isDeleted && <ExpenseDeletedBanner />}
            {buildPanelFields(node, EXPENSE_CATEGORY_PANEL_SCHEMA, panelConfig.config, {
              type: () => (
                <Badge variant={node.type === 'EXPENSE' ? 'warning' : 'success'}>
                  {t(`categoryType.${node.type}`)}
                </Badge>
              ),
              isActive: () => (node.isActive ? t('panel.active') : t('panel.inactive')),
              parentId: () => entryParent?.name ?? t('panel.root'),
              defaultReason: () =>
                node.defaultReason ? reasonLabel(node.defaultReason) : undefined,
              children: () => String(node.children.length),
            }).map(f => (
              <PanelField
                key={f.key}
                // «Позначено на видалення» — лише у статті, що позначена.
                fieldKey={f.key === 'deletedAt' && !isDeleted ? undefined : f.key}
                label={f.label}
                value={f.value}
                hidden={f.hidden}
              />
            ))}
            <CashPanelActions
              actions={actionsFor(entry)}
              busyKey={restoringId === node.id ? 'restore' : null}
            />
          </div>
        ),
      },
    ];
  };

  const renderRow = (entry: TreeEntry) => {
    const { node, depth } = entry;
    const isDeleted = !!node.deletedAt;
    const isSelected = selectedId === node.id;
    const hasChildren = node.children.length > 0;
    const isOpen = !!q || !collapsed.has(node.id);
    return (
      <TableRow
        key={node.id}
        data-category-id={node.id}
        // Стандарт списку: панель увімкнена — показати / сховати панель статті; вимкнена — картка.
        // Ролі без картки з вимкненою панеллю рядок не клікабельний.
        onClick={
          detailPanel.enabled || canManage
            ? () =>
                activateRow({
                  panelEnabled: detailPanel.enabled,
                  isSelected,
                  select: () => setSelectedId(node.id),
                  deselect: () => setSelectedId(null),
                  open: canManage ? () => openCard(node.id) : undefined,
                })
            : undefined
        }
        className={cn(
          'group',
          isDeleted && 'opacity-60',
          isSelected && detailPanel.enabled && 'bg-primary/5',
        )}
      >
        {visibleColumns.map(col => {
          switch (col.key) {
            case 'name':
              return (
                <TableCell key="name" className="py-1.5">
                  <div
                    className="flex items-center gap-1.5 min-w-0"
                    style={{ paddingLeft: `${depth * 16}px` }}
                  >
                    {hasChildren ? (
                      <button
                        type="button"
                        onClick={e => {
                          e.stopPropagation();
                          toggleCollapsed(node.id);
                        }}
                        className="text-muted-foreground hover:text-foreground shrink-0 rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
                        aria-label={isOpen ? t('expenses.collapseAria') : t('expenses.expandAria')}
                        aria-expanded={isOpen}
                      >
                        {isOpen ? (
                          <ChevronDown className="h-4 w-4" />
                        ) : (
                          <ChevronRight className="h-4 w-4" />
                        )}
                      </button>
                    ) : (
                      <span className="w-4 shrink-0" />
                    )}
                    <span
                      className={cn(
                        'text-[13px] min-w-0 truncate',
                        node.isActive
                          ? 'font-medium text-foreground'
                          : 'text-muted-foreground line-through',
                      )}
                    >
                      {node.name}
                    </span>
                    {isDeleted && <Badge variant="secondary">{t('expenses.deletedBadge')}</Badge>}
                  </div>
                </TableCell>
              );
            case 'reason':
              return (
                <TableCell key="reason" className="py-1.5">
                  {node.defaultReason && !isDeleted && (
                    <Badge
                      variant="info"
                      tooltip={t('expenses.defaultReasonBadge', {
                        reason: reasonLabel(node.defaultReason),
                      })}
                    >
                      {reasonLabel(node.defaultReason)}
                    </Badge>
                  )}
                </TableCell>
              );
            case 'state':
              return (
                <TableCell key="state" className="py-1.5 text-[13px] text-muted-foreground">
                  {node.isActive ? t('panel.active') : t('panel.inactive')}
                </TableCell>
              );
            default:
              return null;
          }
        })}
        <TableCell className="py-1.5 text-right" onClick={e => e.stopPropagation()}>
          {canManage && (
            <div className="flex items-center justify-end gap-0.5 opacity-0 group-hover:opacity-100 focus-within:opacity-100">
              {isDeleted ? (
                <Button
                  variant="ghost"
                  size="icon-sm"
                  loading={restoringId === node.id}
                  disabled={restoringId === node.id}
                  onClick={() => void restore(node)}
                  title={t('expenses.restoreAria')}
                  className="text-success/70 hover:text-success hover:bg-success/10"
                >
                  <RotateCcw className="h-3.5 w-3.5" />
                </Button>
              ) : (
                <>
                  {depth < MAX_DEPTH && (
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      onClick={() => openAddChild(node)}
                      title={t('expenses.addChildAria')}
                    >
                      <Plus className="h-3.5 w-3.5" />
                    </Button>
                  )}
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    onClick={() => openCard(node.id)}
                    title={t('expenses.renameAria')}
                  >
                    <Pencil className="h-3.5 w-3.5" />
                  </Button>
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    onClick={() => void toggle(node)}
                    title={node.isActive ? t('expenses.disableAria') : t('expenses.enableAria')}
                  >
                    {node.isActive ? (
                      <EyeOff className="h-3.5 w-3.5" />
                    ) : (
                      <Eye className="h-3.5 w-3.5" />
                    )}
                  </Button>
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    onClick={() => void remove(node)}
                    title={t('expenses.deleteAria')}
                    className="text-destructive/70 hover:text-destructive hover:bg-destructive/10"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </Button>
                </>
              )}
            </div>
          )}
        </TableCell>
      </TableRow>
    );
  };

  const nothingAtAll = !isLoading && !listError && roots.length === 0 && !canManage;

  return (
    <div className="flex flex-col flex-1 min-h-0 gap-2">
      <p className="shrink-0 text-[13px] text-muted-foreground">{t('expenses.description')}</p>

      <ListFiltersRow
        actions={
          <>
            {canManage && <ShowDeletedToggle shown={showDeleted} onToggle={toggleShowDeleted} />}
            <TableColumnsDropdown
              table={listPage.tableColumns}
              defaultKeysJson={COLUMNS_DEFAULT_KEYS_JSON}
            />
            <DetailPanelToggle enabled={detailPanel.enabled} onToggle={detailPanel.toggle} />
          </>
        }
      >
        <ListSearchInput
          value={search}
          onChange={setSearch}
          label={t('expenses.searchPlaceholder')}
        />
      </ListFiltersRow>

      <ListLoadError error={listError} onRetry={() => void refetch()} className="shrink-0" />

      {nothingAtAll ? (
        <EmptyState
          icon={Tag}
          title={t('expenses.empty')}
          description={t('expenses.emptyDescription')}
        />
      ) : (
        <ListTableLayout
          list={list}
          bulk={NO_BULK}
          bulkActions={[]}
          panel={
            <DetailPanel
              open={!!selected && detailPanel.enabled}
              onClose={() => setSelectedId(null)}
              title={selected?.node.name ?? ''}
              subtitle={selected ? t(`categoryType.${selected.node.type}`) : undefined}
              tabs={selected ? panelTabs(selected) : undefined}
              configFields={schemaToPanelConfigFields(
                EXPENSE_CATEGORY_PANEL_SCHEMA,
                panelConfig.config,
              )}
              onToggleField={panelConfig.toggleField}
              onReorderFields={panelConfig.reorderFields}
              onReset={panelConfig.reset}
            />
          }
        >
          <ListTableHeader
            list={list}
            sorting={sorting}
            sortKeys={NO_SORT_KEYS}
            bulk={NO_BULK}
            selectAllLabel=""
          />
          <TableBody>
            {isLoading && <TableLoadingRow colSpan={colSpan} className="py-10" />}
            {!isLoading &&
              !listError &&
              sections.map(sec => (
                <Fragment key={sec.type}>
                  {/* Заголовок розділу — не рядок статті: без кліку й без панелі. */}
                  <TableRow className="bg-secondary/30 hover:bg-secondary/30">
                    <TableCell colSpan={colSpan} className="py-1.5">
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex items-center gap-2">
                          <Badge variant={sec.type === 'EXPENSE' ? 'warning' : 'success'}>
                            {t(sec.titleKey)}
                          </Badge>
                          <span className="text-[12px] text-muted-foreground">
                            {t('expenses.sectionRootCount', { n: sec.rootCount })}
                          </span>
                        </div>
                        {canManage && (
                          <Button
                            variant="ghost"
                            size="sm"
                            leftIcon={<Plus className="h-3.5 w-3.5" />}
                            onClick={() => openCreateRoot(sec.type)}
                          >
                            {t('expenses.addButton')}
                          </Button>
                        )}
                      </div>
                    </TableCell>
                  </TableRow>
                  {sec.rows.length === 0 ? (
                    <TableRow>
                      <TableCell
                        colSpan={colSpan}
                        className="py-3 text-[12px] text-muted-foreground"
                      >
                        {q ? t('expenses.notFound') : t('expenses.sectionEmpty')}
                      </TableCell>
                    </TableRow>
                  ) : (
                    sec.rows.map(renderRow)
                  )}
                </Fragment>
              ))}
          </TableBody>
        </ListTableLayout>
      )}

      <Modal
        open={modal}
        onClose={closeModal}
        title={
          readOnly
            ? t('expenses.modalTitleView')
            : editing
              ? t('expenses.modalTitleRename')
              : parent
                ? t('expenses.modalTitleChild', { name: parent.name })
                : t('expenses.modalTitleNew', { type: t(`categoryType.${newType}`) })
        }
        footer={
          readOnly ? undefined : (
            <Button
              onClick={() => void save()}
              loading={createMut.isPending || updateMut.isPending}
              disabled={!name.trim()}
              className="w-full"
            >
              {t('common.save')}
            </Button>
          )
        }
      >
        {readOnly && <ExpenseDeletedBanner className="mb-3" />}
        {error && (
          <div
            role="alert"
            className="mb-4 text-[13px] text-destructive-text bg-destructive-subtle border border-destructive-border rounded-lg px-3 py-2"
          >
            {error}
          </div>
        )}
        <div className="space-y-3">
          {!editing && (
            <p className="text-[12px] text-muted-foreground">
              {t('expenses.typeLine')}
              <b>{t(`categoryType.${newType}`)}</b>
              {parent ? t('expenses.typeInherited') : ''}
            </p>
          )}
          <Input
            label={t('expenses.fieldName')}
            required
            value={name}
            onChange={e => setName(e.target.value)}
            placeholder={t('expenses.fieldNamePlaceholder')}
            autoFocus={!readOnly}
            disabled={readOnly}
            className="h-8 text-[13px]"
          />
          <Select
            label={t('expenses.fieldDefaultReason')}
            value={defaultReason}
            onChange={e => setDefaultReason(e.target.value as CashReasonValue | '')}
            hint={t('expenses.defaultReasonHint')}
            disabled={readOnly}
          >
            <option value="">{t('expenses.defaultReasonNone')}</option>
            {reasonsForType(modalType).map(r => {
              const label = reasonLabel(r);
              const owner = reasonOwners.get(r);
              // Один привід — одна стаття: зайнятий іншою статтею обрати не можна.
              const taken = !!owner && owner.id !== editing?.id;
              return (
                <option key={r} value={r} disabled={taken}>
                  {taken
                    ? t('expenses.defaultReasonTaken', { reason: label, name: owner.name })
                    : label}
                </option>
              );
            })}
          </Select>
        </div>
      </Modal>
      <ConfirmDialog {...dialogProps} />
    </div>
  );
}

/** Смуга «позначено на видалення — лише перегляд» у панелі й картці статті (TECH-DEBT №28). */
function ExpenseDeletedBanner({ className }: { className?: string }) {
  const { t } = useTranslation('cash');
  return (
    <div
      role="status"
      data-testid="expense-deleted-banner"
      className={cn(
        'rounded-lg border border-warning/40 bg-warning-subtle px-3 py-2 text-[13px] font-medium text-foreground',
        className,
      )}
    >
      {t('panel.deletedBanner')}
    </div>
  );
}
