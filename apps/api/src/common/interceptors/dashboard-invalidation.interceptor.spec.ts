import { afterEach, describe, expect, it, vi } from 'vitest';
import { firstValueFrom, of, throwError } from 'rxjs';
import {
  DASHBOARD_INVALIDATION_TIMEOUT_MS,
  DashboardInvalidationInterceptor,
} from './dashboard-invalidation.interceptor';
import type { CacheService } from '../../redis/cache.service';

function makeCtx(method: string, orgId: string | undefined, type = 'http') {
  const req = { method, user: orgId ? { orgId } : undefined };
  return {
    getType: () => type,
    switchToHttp: () => ({ getRequest: () => req }),
  } as never;
}

function makeCache(del: CacheService['del'] = vi.fn().mockResolvedValue(undefined)) {
  return { del } as unknown as CacheService & { del: ReturnType<typeof vi.fn> };
}

const ok = (val: unknown) => ({ handle: () => of(val) });

afterEach(() => {
  vi.useRealTimers();
});

// guards: BR-DASH-004
describe('DashboardInvalidationInterceptor — запис скидає знімок дашборда', () => {
  it.each(['POST', 'PATCH', 'PUT', 'DELETE'])(
    'успішний %s скидає ключ своєї організації до відповіді',
    async method => {
      const cache = makeCache();
      const interceptor = new DashboardInvalidationInterceptor(cache);

      const body = await firstValueFrom(
        interceptor.intercept(makeCtx(method, 'org-1'), ok({ id: 'x' })),
      );

      expect(body).toEqual({ id: 'x' });
      expect(cache.del).toHaveBeenCalledTimes(1);
      expect(cache.del).toHaveBeenCalledWith('dashboard:summary:org-1');
    },
  );

  it.each(['GET', 'HEAD', 'OPTIONS'])('%s кеш не чіпає', async method => {
    const cache = makeCache();
    const interceptor = new DashboardInvalidationInterceptor(cache);

    await firstValueFrom(interceptor.intercept(makeCtx(method, 'org-1'), ok(1)));

    expect(cache.del).not.toHaveBeenCalled();
  });

  it('запит без користувача (публічний маршрут) кеш не чіпає', async () => {
    const cache = makeCache();
    const interceptor = new DashboardInvalidationInterceptor(cache);

    await firstValueFrom(interceptor.intercept(makeCtx('POST', undefined), ok(1)));

    expect(cache.del).not.toHaveBeenCalled();
  });

  it('запит, що впав, кеш не чіпає — помилка доходить до клієнта як є', async () => {
    const cache = makeCache();
    const interceptor = new DashboardInvalidationInterceptor(cache);
    const failing = { handle: () => throwError(() => new Error('boom')) };

    await expect(
      firstValueFrom(interceptor.intercept(makeCtx('POST', 'org-1'), failing)),
    ).rejects.toThrow('boom');
    expect(cache.del).not.toHaveBeenCalled();
  });

  it('не http-контекст (черга, мікросервіс) пропускається', async () => {
    const cache = makeCache();
    const interceptor = new DashboardInvalidationInterceptor(cache);

    await firstValueFrom(interceptor.intercept(makeCtx('POST', 'org-1', 'rpc'), ok(1)));

    expect(cache.del).not.toHaveBeenCalled();
  });

  it('Redis, що завис (офлайн-черга), не затримує відповідь довше за межу', async () => {
    vi.useFakeTimers();
    const cache = makeCache(vi.fn(() => new Promise<void>(() => {})));
    const interceptor = new DashboardInvalidationInterceptor(cache);

    const pending = firstValueFrom(interceptor.intercept(makeCtx('POST', 'org-1'), ok('done')));
    await vi.advanceTimersByTimeAsync(DASHBOARD_INVALIDATION_TIMEOUT_MS);

    await expect(pending).resolves.toBe('done');
  });
});
