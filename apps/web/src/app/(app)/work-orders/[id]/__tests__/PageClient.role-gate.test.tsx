// Сторінка наряду `/work-orders/[id]`: які запити вона шле — залежно від ролі й від того, чи наряд
// позначено на видалення.
//
// TECH-DEBT §11 п.8: акти виконаних робіт (`GET /completion-acts`) і рахунок наряду
// (`GET /invoices/from-work-order/:id/find`) сервер віддає лише COMPLETION_ACT_READ_ROLES /
// INVOICE_READ_ROLES — механік на кожне відкриття картки отримував два 403 у консолі. Огляд
// (`/inspection`, `/inspection/default-points`) не віддається бухгалтеру — так само.
// TECH-DEBT §8 L797: медіа (`GET /work-orders/:id/media`) ішло паралельно з нарядом, і для
// видаленого наряду сервер відповідав 404; коментарі видаленого наряду — теж 404.
//
// Mutation-verify:
//   - `canReadActs` → `true`                                  → «MECHANIC: акта…» падає;
//   - `canReadInvoice` → `true`                               → «MECHANIC: …рахунку» падає;
//   - `canReadInspection` / гейт default-points → `true`      → «ACCOUNTANT: огляду» падає;
//   - прибрати `role` із залежностей `load`                    → «роль прийшла пізніше» падає;
//   - `if (!woId || woDeleted) return;` → `if (!woId) return;` → «видалений наряд: медіа» падає;
//   - `{!isDeleted && <CommentsSection …/>}` → без умови     → «видалений наряд: коментарі» падає;
//   - гейти навпаки (запит лише для «чужих» ролей)           → кейси ADMIN падають.

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { vi, it, expect, describe, beforeEach } from 'vitest';

const WO_ID = '11111111-1111-4111-8111-111111111111';

vi.mock('next/navigation', () => ({
  useParams: () => ({ id: WO_ID }),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), back: vi.fn() }),
  usePathname: () => `/work-orders/${WO_ID}`,
  useSearchParams: () => new URLSearchParams(),
}));

let role: string | null = 'ADMIN';
vi.mock('@/lib/auth', async importOriginal => ({
  ...(await importOriginal<typeof import('@/lib/auth')>()),
  useRequireAuth: () => undefined,
  useAuth: () => ({ employee: role ? { id: 'e1', role } : null }),
}));

const apiFetchMock = vi.fn();
vi.mock('@/lib/api-client', () => ({
  apiFetch: (...args: unknown[]) => apiFetchMock(...args),
  apiBlobFetch: vi.fn(),
  apiMultipartFetch: vi.fn(),
}));
vi.mock('@/lib/ref-cache', () => ({ getCached: () => null, setCache: vi.fn() }));

import WorkOrderCardPage from '../PageClient';

const workOrder = (over: Record<string, unknown> = {}) => ({
  id: WO_ID,
  number: 'WO-0042',
  status: 'IN_PROGRESS',
  branchId: 'b1',
  vehicleId: 'v1',
  counterpartyId: 'c1',
  totalLabor: 0,
  totalActualLabor: 0,
  totalParts: 0,
  totalAmount: 0,
  paidAmount: 0,
  lines: [],
  parts: [],
  deletedAt: null,
  ...over,
});
let wo = workOrder();

const paths = () => apiFetchMock.mock.calls.map(c => String(c[0]));
const requested = (prefix: string) => paths().some(p => p.startsWith(prefix));

function renderPage() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const ui = () => (
    <QueryClientProvider client={client}>
      <WorkOrderCardPage />
    </QueryClientProvider>
  );
  const r = render(ui());
  return { rerender: () => r.rerender(ui()) };
}

/** Наряд показано — перша хвиля запитів сторінки вже пішла. */
const woShown = () => screen.findByText(/WO-0042/, undefined, { timeout: 5000 });

beforeEach(() => {
  role = 'ADMIN';
  wo = workOrder();
  apiFetchMock.mockReset();
  apiFetchMock.mockImplementation((path: string) => {
    if (path.startsWith(`/work-orders/${WO_ID}?`)) return Promise.resolve(wo);
    if (path === `/work-orders/${WO_ID}/inspection`) return Promise.resolve(null);
    if (path.endsWith('/inspection/default-points')) return Promise.resolve([]);
    if (path.startsWith('/invoices/from-work-order/')) return Promise.resolve(null);
    if (path.startsWith('/purchase-list-items/by-work-order/'))
      return Promise.resolve({ items: [], shortage: [] });
    if (path === '/warehouses') return Promise.resolve([]);
    return Promise.resolve({ items: [] });
  });
});

describe('сторінка наряду — запити за роллю (TECH-DEBT §11 п.8)', () => {
  it('MECHANIC: акта й рахунку не запитує (сервер дав би 403), огляд — так', async () => {
    role = 'MECHANIC';
    renderPage();
    await woShown();
    await waitFor(() => expect(requested(`/work-orders/${WO_ID}/media`)).toBe(true));

    expect(requested('/completion-acts')).toBe(false);
    expect(requested('/invoices/from-work-order/')).toBe(false);
    expect(requested(`/work-orders/${WO_ID}/inspection`)).toBe(true);
  });

  it('ADMIN: акт, рахунок і огляд запитуються', async () => {
    renderPage();
    await woShown();

    expect(paths()).toContain(`/completion-acts?workOrderId=${WO_ID}`);
    expect(paths()).toContain(`/invoices/from-work-order/${WO_ID}/find`);
    expect(paths()).toContain(`/work-orders/${WO_ID}/inspection`);
    expect(paths()).toContain(`/work-orders/${WO_ID}/inspection/default-points`);
  });

  it('ACCOUNTANT: акт і рахунок — так, огляду (і його точок) — ні', async () => {
    role = 'ACCOUNTANT';
    renderPage();
    await woShown();

    expect(paths()).toContain(`/completion-acts?workOrderId=${WO_ID}`);
    expect(paths()).toContain(`/invoices/from-work-order/${WO_ID}/find`);
    expect(requested(`/work-orders/${WO_ID}/inspection`)).toBe(false);
  });

  it('роль прийшла пізніше за перший рендер — акт і рахунок дозапитуються', async () => {
    role = null;
    const { rerender } = renderPage();
    await woShown();
    expect(requested('/completion-acts')).toBe(false);

    role = 'ADMIN';
    rerender();
    await waitFor(() => expect(paths()).toContain(`/completion-acts?workOrderId=${WO_ID}`));
    expect(paths()).toContain(`/invoices/from-work-order/${WO_ID}/find`);
  });
});

// Bug #986: гарантії наряду (`GET /warranties/by-work-order/:id`) сервер не віддає бухгалтеру —
// на виконаному наряді він отримував 403 у консолі; механіку віддає, але «+ Гарантія» і
// «Пред’явити» (POST) — ні.
// Mutation-verify: прибрати гейт `WARRANTY_BY_WO_READ_ROLES` → «ACCOUNTANT: гарантій…» падає;
// `readOnly={isDeleted}` без ролі → «MECHANIC: гарантії видно…» падає.
describe('сторінка наряду — гарантії за роллю (Bug #986)', () => {
  const activeWarranty = {
    id: 'w1',
    workOrderId: WO_ID,
    counterpartyId: 'c1',
    expiresAt: '2099-01-01T00:00:00.000Z',
    description: 'Гарантія тесту',
    claimedAt: null,
    isActive: true,
  };
  const withWarranty = () => {
    const base = apiFetchMock.getMockImplementation()!;
    apiFetchMock.mockImplementation((path: string, ...rest: unknown[]) =>
      path.startsWith('/warranties/by-work-order/')
        ? Promise.resolve({ items: [activeWarranty] })
        : base(path, ...rest),
    );
  };

  it('ACCOUNTANT: гарантій виконаного наряду не запитує (сервер дав би 403)', async () => {
    role = 'ACCOUNTANT';
    wo = workOrder({ status: 'COMPLETED' });
    renderPage();
    await woShown();
    await waitFor(() => expect(paths()).toContain(`/invoices/from-work-order/${WO_ID}/find`));
    await new Promise(r => setTimeout(r, 50));
    expect(requested('/warranties/by-work-order/')).toBe(false);
  });

  it('MECHANIC: гарантії видно, але без «+ Гарантія» і «Пред’явити»', async () => {
    role = 'MECHANIC';
    wo = workOrder({ status: 'COMPLETED' });
    withWarranty();
    renderPage();
    await woShown();
    expect(await screen.findByText('Гарантія тесту')).toBeInTheDocument();
    expect(screen.queryByText('Пред’явити')).toBeNull();
    expect(screen.queryByText('+ Гарантія')).toBeNull();
  });

  it('RECEPTIONIST (контроль): гарантії з «+ Гарантія» і «Пред’явити»', async () => {
    role = 'RECEPTIONIST';
    wo = workOrder({ status: 'COMPLETED' });
    withWarranty();
    renderPage();
    await woShown();
    expect(await screen.findByText('Гарантія тесту')).toBeInTheDocument();
    expect(screen.getByText('Пред’явити')).toBeInTheDocument();
    expect(screen.getByText('+ Гарантія')).toBeInTheDocument();
  });
});

describe('сторінка наряду — видалений наряд (TECH-DEBT §8 L797)', () => {
  it('звичайний наряд: медіа й коментарі запитуються після наряду', async () => {
    renderPage();
    await woShown();
    await waitFor(() => expect(paths()).toContain(`/work-orders/${WO_ID}/media`));
    expect(requested('/comments?')).toBe(true);
  });

  // guards: BR-WO-012
  it('видалений наряд: медіа й коментарів не запитує (сервер дав би 404)', async () => {
    wo = workOrder({ deletedAt: '2026-10-20T10:00:00.000Z', status: 'DRAFT' });
    renderPage();
    await woShown();
    // Перша хвиля (наряд, акт, рахунок, огляд) уже відпрацювала — дати ефектам шанс.
    await waitFor(() => expect(paths()).toContain(`/invoices/from-work-order/${WO_ID}/find`));
    await new Promise(r => setTimeout(r, 50));

    expect(requested(`/work-orders/${WO_ID}/media`)).toBe(false);
    expect(requested('/comments?')).toBe(false);
  });
});

// BR-WO-036: «Зберегти як послугу» — `POST /services` сервер дозволяє лише OWNER / ADMIN; іншим
// ролям кнопки немає (RECEPTIONIST колись зберігав шаблон, тепер — ні).
// Mutation-verify: прибрати гейт `SERVICE_WRITE_ROLES` → «RECEPTIONIST: кнопки немає» падає.
describe('сторінка наряду — «Зберегти як послугу» за роллю (BR-WO-036)', () => {
  const LINE = { id: 'l1', workId: 'w1', employeeId: 'e1', normoHours: 1, price: 100, amount: 100 };
  const withLine = (over: Record<string, unknown> = {}) => workOrder({ lines: [LINE], ...over });

  // guards: BR-WO-036
  it.each(['OWNER', 'ADMIN'])('%s: кнопка є', async r => {
    role = r;
    wo = withLine();
    renderPage();
    await woShown();
    expect(screen.getByRole('button', { name: 'Зберегти як послугу' })).toBeEnabled();
  });

  // guards: BR-WO-036
  it.each(['RECEPTIONIST', 'MECHANIC', 'ACCOUNTANT'])('%s: кнопки немає', async r => {
    role = r;
    wo = withLine();
    renderPage();
    await woShown();
    expect(screen.queryByRole('button', { name: 'Зберегти як послугу' })).toBeNull();
  });

  it('наряд без робіт і запчастин — кнопка неактивна', async () => {
    renderPage();
    await woShown();
    expect(screen.getByRole('button', { name: 'Зберегти як послугу' })).toBeDisabled();
  });

  // guards: BR-WO-012
  it('видалений наряд — кнопки немає', async () => {
    wo = withLine({ deletedAt: '2026-10-20T10:00:00.000Z' });
    renderPage();
    await woShown();
    expect(screen.queryByRole('button', { name: 'Зберегти як послугу' })).toBeNull();
  });
});

// TECH-DEBT (б) №51: наряд, сплачений до «Виставлено», стає «Оплачено» без акта — «Сформувати акт»
// для нього є (ті самі статуси, що приймає `POST /completion-acts/from-work-order`).
// Mutation-verify: гейт на WO_INVOICEABLE_STATUSES → червоніє PAID; без гейта → ARCHIVED.
// TECH-DEBT (а) 2026-10-31: «Виконано» мало дві кнопки «Виставити рахунок» — голий перехід статусу в
// шапці і створення рахунку в секції. Тепер одна дія: рахунок, потім перехід (як у картці, BR-WO-037).
describe('сторінка наряду — одна дія «Виставити рахунок» (BR-WO-037)', () => {
  const INVOICE = {
    id: 'inv-1',
    number: 'INV-1',
    status: 'DRAFT',
    amount: 100,
    documentDate: null,
  };
  const posts = () =>
    apiFetchMock.mock.calls
      .filter(c => (c[1] as { method?: string } | undefined)?.method === 'POST')
      .map(c => `${String(c[0])} ${String((c[1] as { body?: string }).body ?? '')}`);
  const issueButtons = () => screen.queryAllByRole('button', { name: 'Виставити рахунок' });

  function withInvoice(existing: unknown) {
    const base = apiFetchMock.getMockImplementation()!;
    apiFetchMock.mockImplementation((path: string, init?: { method?: string }) => {
      if (path === `/invoices/from-work-order/${WO_ID}` && init?.method === 'POST')
        return Promise.resolve(INVOICE);
      if (path === `/work-orders/${WO_ID}/transition`)
        return Promise.resolve({ ...wo, status: 'INVOICED' });
      // BR-INV-029: рахунки наряду з платниками — без рахунків іншим платникам.
      if (path === `/invoices/from-work-order/${WO_ID}/all`)
        return Promise.resolve({
          items: [],
          customerShare: 100,
          customerPaid: 0,
          thirdPartyIssued: 0,
        });
      if (path.startsWith('/invoices/from-work-order/')) return Promise.resolve(existing);
      return base(path, init);
    });
  }

  // guards: BR-WO-037
  it('«Виконано» без рахунку: одна кнопка — рахунок, потім перехід у «Виставлено»', async () => {
    wo = workOrder({ status: 'COMPLETED' });
    withInvoice(null);
    renderPage();
    await woShown();
    await waitFor(() => expect(issueButtons()).toHaveLength(1));
    fireEvent.click(issueButtons()[0]);
    await waitFor(() => expect(posts()).toHaveLength(2));
    expect(posts()).toEqual([
      `/invoices/from-work-order/${WO_ID} `,
      `/work-orders/${WO_ID}/transition {"status":"INVOICED"}`,
    ]);
  });

  // guards: BR-WO-037
  it('ACCOUNTANT: рахунок створюється, статус не переводиться (сервер не дозволяє)', async () => {
    role = 'ACCOUNTANT';
    wo = workOrder({ status: 'COMPLETED' });
    withInvoice(null);
    renderPage();
    await woShown();
    await waitFor(() => expect(issueButtons()).toHaveLength(1));
    fireEvent.click(issueButtons()[0]);
    await waitFor(() => expect(posts()).toHaveLength(1));
    expect(posts()[0]).toBe(`/invoices/from-work-order/${WO_ID} `);
  });

  // Review 2026-11-01: механік рахунку не створює (ні `/find`, ні POST) — перехід у шапці лишається
  // йому єдиним шляхом у «Виставлено». Мутація: прибрати роль з `invoiceMissing` → кнопок 0, червоніє.
  // guards: BR-WO-037
  it('MECHANIC, «Виконано»: одна кнопка — перехід у шапці, без створення рахунку', async () => {
    role = 'MECHANIC';
    wo = workOrder({ status: 'COMPLETED' });
    withInvoice(null);
    renderPage();
    await woShown();
    await waitFor(() => expect(issueButtons()).toHaveLength(1));
    // Рахунку механік не запитує й не створює.
    expect(apiFetchMock.mock.calls.some(c => String(c[0]).startsWith('/invoices/'))).toBe(false);
  });

  // guards: BR-WO-037
  it('«Виконано» з рахунком (перехід раніше не вдався): одна кнопка — перехід у шапці', async () => {
    wo = workOrder({ status: 'COMPLETED' });
    withInvoice(INVOICE);
    renderPage();
    await woShown();
    expect(await screen.findByText(/INV-1/)).toBeInTheDocument();
    expect(issueButtons()).toHaveLength(1);
  });
});

describe('сторінка наряду — «Сформувати акт» за статусом (BR-WO-037)', () => {
  // guards: BR-WO-037
  it.each(['COMPLETED', 'INVOICED', 'PAID'])('%s без акта — кнопка є', async status => {
    wo = workOrder({ status });
    renderPage();
    await woShown();
    expect(await screen.findByRole('button', { name: 'Сформувати акт' })).toBeEnabled();
  });

  // Бухгалтер акт лише читає: `POST /completion-acts/from-work-order` йому — 403.
  // guards: BR-WO-037
  it('ACCOUNTANT: «Оплачено» без акта — кнопки немає (сервер не дозволяє)', async () => {
    role = 'ACCOUNTANT';
    wo = workOrder({ status: 'PAID' });
    renderPage();
    await woShown();
    await waitFor(() => expect(requested('/completion-acts')).toBe(true));
    expect(await screen.findByText('Акт виконаних робіт')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Сформувати акт' })).toBeNull();
  });

  // guards: BR-WO-037
  it.each(['IN_PROGRESS', 'ARCHIVED'])('%s без акта — кнопки немає', async status => {
    wo = workOrder({ status });
    renderPage();
    await woShown();
    await waitFor(() => expect(requested('/completion-acts')).toBe(true));
    expect(screen.queryByRole('button', { name: 'Сформувати акт' })).toBeNull();
  });
});

// Bug #1033: два кліки в одному такті (до перерендеру з `disabled`) слали два POST акта — другий
// («акт уже існує») лишав червону смугу поруч зі щойно створеним актом.
// Mutation-verify: без `actBusyRef` у generateAct → два POST.
describe('сторінка наряду — «Сформувати акт» подвійним кліком', () => {
  it('два кліки в одному такті — один запит, без помилки', async () => {
    wo = workOrder({ status: 'PAID' });
    const base = apiFetchMock.getMockImplementation()!;
    let release: (v: unknown) => void = () => {};
    apiFetchMock.mockImplementation((path: string, ...rest: unknown[]) =>
      path === `/completion-acts/from-work-order/${WO_ID}`
        ? new Promise(resolve => {
            release = resolve;
          })
        : base(path, ...rest),
    );
    renderPage();
    await woShown();
    const btn = await screen.findByRole('button', { name: 'Сформувати акт' });
    act(() => {
      btn.click();
      btn.click();
    });
    await act(async () => {
      release({ id: 'act-1', number: 'АВР-1', status: 'DRAFT', signedAt: null });
      await Promise.resolve();
    });
    expect(paths().filter(p => p === `/completion-acts/from-work-order/${WO_ID}`)).toHaveLength(1);
    expect(await screen.findByText('Акт № АВР-1')).toBeInTheDocument();
  });
});
