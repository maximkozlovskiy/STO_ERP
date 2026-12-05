import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { apiFetch, apiMultipartFetch, DATA_CHANGED_EVENT } from './api-client';

const fetchMock = vi.fn();
const okJson = (status = 200) =>
  ({ ok: true, status, json: async () => ({ ok: true }) }) as unknown as Response;

// guards: BR-DASH-004 — власний запис миттєво перезапитує відкритий дашборд.
describe('api-client — подія «дані змінились» після запису', () => {
  const seen: string[] = [];
  const onChange = () => seen.push('changed');

  beforeEach(() => {
    seen.length = 0;
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
    window.addEventListener(DATA_CHANGED_EVENT, onChange);
  });

  afterEach(() => {
    window.removeEventListener(DATA_CHANGED_EVENT, onChange);
    vi.unstubAllGlobals();
  });

  it.each(['POST', 'PATCH', 'PUT', 'DELETE'])('успішний %s кидає подію один раз', async method => {
    fetchMock.mockResolvedValueOnce(okJson());
    await apiFetch('/payments', { method, body: '{}' });
    expect(seen).toEqual(['changed']);
  });

  it('204 без тіла теж кидає подію', async () => {
    fetchMock.mockResolvedValueOnce(okJson(204));
    await apiFetch('/invoices/1', { method: 'DELETE' });
    expect(seen).toEqual(['changed']);
  });

  it('GET події не кидає', async () => {
    fetchMock.mockResolvedValueOnce(okJson());
    await apiFetch('/dashboard/summary');
    expect(seen).toEqual([]);
  });

  it('запис, що впав, події не кидає', async () => {
    fetchMock.mockResolvedValueOnce({
      ok: false,
      status: 400,
      statusText: 'Bad Request',
      json: async () => ({ message: 'Помилка' }),
    } as unknown as Response);
    await expect(apiFetch('/payments', { method: 'POST', body: '{}' })).rejects.toThrow();
    expect(seen).toEqual([]);
  });

  it('/auth/* (вихід, оновлення токена) — не зміна даних', async () => {
    fetchMock.mockResolvedValueOnce(okJson(204));
    await apiFetch('/auth/logout', { method: 'POST' });
    expect(seen).toEqual([]);
  });

  it('завантаження файла (імпорт виписки) кидає подію', async () => {
    fetchMock.mockResolvedValueOnce(okJson());
    await apiMultipartFetch('/bank-statements/import', new FormData());
    expect(seen).toEqual(['changed']);
  });
});
