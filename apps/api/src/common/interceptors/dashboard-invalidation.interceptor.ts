import {
  Injectable,
  type CallHandler,
  type ExecutionContext,
  type NestInterceptor,
} from '@nestjs/common';
import type { FastifyRequest } from 'fastify';
import { Observable, mergeMap } from 'rxjs';
import { CacheService } from '../../redis/cache.service';
import { dashboardCacheKey } from '../../modules/dashboard/dashboard-cache-key';

const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * Redis з `enableOfflineQueue` при обриві тримає команду, доки не перепідключиться: без межі
 * кожен запис чекав би на кеш дашборда. Не встигли — знімок доживе свої 25 с (TTL).
 */
export const DASHBOARD_INVALIDATION_TIMEOUT_MS = 300;

/**
 * BR-DASH-004: успішний запис через API (будь-який не-GET авторизованого користувача) скидає знімок
 * дашборда його організації ДО відповіді — наступний `GET /dashboard/summary` рахує свіжі числа.
 * Глобально, а не в кожному сервісі: на дашборд впливають наряди, рахунки, оплати, склад, каса —
 * перелік записів, що його чіпають, ріс би разом із системою й губив нові. Зайві скидання дешеві
 * (один `DEL`, знімок перерахується лише коли хтось відкриє дашборд).
 *
 * Запит, що впав, кеш не чіпає — даних не змінено. Фонові зміни (черги BullMQ) сюди не потрапляють.
 */
@Injectable()
export class DashboardInvalidationInterceptor implements NestInterceptor {
  constructor(private readonly cache: CacheService) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (context.getType() !== 'http') return next.handle();
    const req = context.switchToHttp().getRequest<FastifyRequest & { user?: { orgId?: string } }>();
    const orgId = req?.user?.orgId;
    if (!orgId || READ_METHODS.has(req.method)) return next.handle();

    return next.handle().pipe(
      mergeMap(async (body: unknown) => {
        await this.invalidate(orgId);
        return body;
      }),
    );
  }

  private async invalidate(orgId: string): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<void>(resolve => {
      timer = setTimeout(resolve, DASHBOARD_INVALIDATION_TIMEOUT_MS);
    });
    try {
      // CacheService.del ковтає помилки Redis — запис користувача від кешу не залежить.
      await Promise.race([this.cache.del(dashboardCacheKey(orgId)), timeout]);
    } finally {
      clearTimeout(timer);
    }
  }
}
