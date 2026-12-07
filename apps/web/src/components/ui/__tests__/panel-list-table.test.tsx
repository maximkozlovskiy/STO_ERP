// Каркас списку без масових дій (TECH-DEBT №25): шапка без прапорця вибору, рядки «завантаження» і
// «порожньо» на всю ширину (колонки + дії), рядки даних лише після завантаження; секція «Дії»
// панелі з переліку дій рядка; налаштування полів панелі — зі схеми.
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { PanelListTable, RowActionsCell } from '../panel-list-table';
import { PanelActionsSection, SchemaDetailPanel } from '../schema-detail-panel';
import { TableCell, TableRow } from '../table';

const list = {
  visibleColumns: [
    { key: 'name', label: 'Назва' },
    { key: 'amount', label: 'Сума' },
  ],
  dragProps: () => ({}),
  features: { bulkActionsEnabled: false },
};
const sorting = { sort: { sortBy: 'name', sortDir: 'asc' as const }, toggle: vi.fn() };

const renderTable = (props: { loading: boolean; empty?: React.ReactNode }) =>
  render(
    <PanelListTable list={list} sorting={sorting} panel={null} {...props}>
      <TableRow>
        <TableCell>Рядок 1</TableCell>
      </TableRow>
    </PanelListTable>,
  );

describe('PanelListTable', () => {
  it('шапка без прапорця вибору: колонки + порожня колонка дій', () => {
    renderTable({ loading: false });
    expect(screen.queryByRole('checkbox')).toBeNull();
    expect(screen.getAllByRole('columnheader')).toHaveLength(3);
  });

  it('завантаження — рядок на всю ширину, рядків даних немає', () => {
    const { container } = renderTable({ loading: true, empty: <span>Порожньо</span> });
    expect(screen.queryByText('Рядок 1')).toBeNull();
    expect(screen.queryByText('Порожньо')).toBeNull();
    expect(container.querySelector('td[colspan="3"]')).not.toBeNull();
  });

  it('порожньо — вміст `empty` на всю ширину; `false` — рядка немає', () => {
    const { container, unmount } = renderTable({ loading: false, empty: <span>Порожньо</span> });
    expect(screen.getByText('Порожньо').closest('td')?.getAttribute('colspan')).toBe('3');
    unmount();
    renderTable({ loading: false, empty: false });
    expect(screen.queryByText('Порожньо')).toBeNull();
    expect(screen.getByText('Рядок 1')).toBeTruthy();
    expect(container).toBeTruthy();
  });

  it('RowActionsCell — клік по комірці не спливає до рядка', () => {
    const onRow = vi.fn();
    render(
      <table>
        <tbody>
          <tr onClick={onRow}>
            <RowActionsCell actions={[{ key: 'x', label: 'Дія', onSelect: vi.fn() }]} />
          </tr>
        </tbody>
      </table>,
    );
    fireEvent.click(screen.getByRole('cell'));
    expect(onRow).not.toHaveBeenCalled();
  });
});

describe('PanelActionsSection', () => {
  it('порожній перелік — секції немає', () => {
    const { container } = render(<PanelActionsSection title="Дії" actions={[]} />);
    expect(container.textContent).toBe('');
  });

  it('вимкнена дія — кнопка disabled і пояснення під нею; доступна — виконується', () => {
    const onSelect = vi.fn();
    render(
      <PanelActionsSection
        title="Дії"
        actions={[
          { key: 'go', label: 'Провести', onSelect },
          {
            key: 'rev',
            label: 'Сторнувати',
            destructive: true,
            disabledReason: 'Сторнують у касі',
            onSelect: vi.fn(),
          },
        ]}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Провести' }));
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: 'Сторнувати' })).toHaveProperty('disabled', true);
    expect(screen.getByText('Сторнують у касі')).toBeTruthy();
  });
});

describe('SchemaDetailPanel', () => {
  it('налаштування полів — зі схеми, перемикання йде в panelConfig', () => {
    const panelConfig = {
      config: { hiddenFields: [], fieldOrder: [] },
      toggleField: vi.fn(),
      reorderFields: vi.fn(),
      reset: vi.fn(),
    };
    render(
      <SchemaDetailPanel<{ name: string; note: string }>
        open
        onClose={vi.fn()}
        title="Каса"
        schema={[
          { key: 'name', label: 'Назва поля' },
          { key: 'note', label: 'Примітка поля' },
        ]}
        panelConfig={panelConfig}
      />,
    );
    // Шестерня налаштувань є лише тоді, коли панель отримала поля зі схеми.
    const settings = screen
      .getAllByRole('button')
      .find(b => /налашт|settings/i.test(b.getAttribute('aria-label') ?? b.title ?? ''));
    expect(settings).toBeTruthy();
    fireEvent.click(settings!);
    const checkbox = screen
      .getByText('Примітка поля')
      .parentElement?.querySelector('input[type="checkbox"]');
    expect(checkbox).toBeTruthy();
    fireEvent.click(checkbox!);
    expect(panelConfig.toggleField).toHaveBeenCalledWith('note');
  });
});
