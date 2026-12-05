import { Module, type MiddlewareConsumer, type NestModule } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { BullModule } from '@nestjs/bullmq';
import { ThrottlerModule, ThrottlerGuard } from '@nestjs/throttler';
import { EventEmitterModule } from '@nestjs/event-emitter';
import { APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import { LoggerModule } from 'nestjs-pino';
import { randomUUID } from 'crypto';
import { resolve } from 'node:path';
import { validateEnv } from './config/env.schema';
import {
  CORRELATION_ID_HEADER,
  CorrelationIdMiddleware,
} from './common/middleware/correlation-id.middleware';
import { PrismaModule } from './prisma/prisma.module';
import { CommonModule } from './common/common.module';
import { CryptoModule } from './common/crypto/crypto.module';
import { TenantContextInterceptor } from './common/tenant/tenant-context.interceptor';
import { HealthModule } from './health/health.module';
import { MetricsModule } from './metrics/metrics.module';
import { HttpMetricsInterceptor } from './metrics/http-metrics.interceptor';
import { DashboardInvalidationInterceptor } from './common/interceptors/dashboard-invalidation.interceptor';
import { AuthModule } from './auth/auth.module';
import { JwtAuthGuard } from './auth/guards/jwt-auth.guard';
import { RedisModule } from './redis/redis.module';
import { SettingsModule } from './modules/settings/settings.module';
import { PaymentMethodsModule } from './modules/payment-methods/payment-methods.module';
import { SetupModule } from './modules/setup/setup.module';
import { BranchesModule } from './modules/branches/branches.module';
import { ZonesModule } from './modules/zones/zones.module';
import { WarehousesModule } from './modules/warehouses/warehouses.module';
import { WorkCategoriesModule } from './modules/work-categories/work-categories.module';
import { EmployeesModule } from './modules/employees/employees.module';
import { CounterpartiesModule } from './modules/counterparties/counterparties.module';
import { VehiclesModule } from './modules/vehicles/vehicles.module';
import { WorksModule } from './modules/works/works.module';
import { GoodsModule } from './modules/goods/goods.module';
import { ServicesModule } from './modules/services/services.module';
import { BrandsModule } from './modules/brands/brands.module';
import { CounterpartyStatusesModule } from './modules/counterparty-statuses/counterparty-statuses.module';
import { VehicleMakesModule } from './modules/vehicle-makes/vehicle-makes.module';
import { GoodStatusesModule } from './modules/good-statuses/good-statuses.module';
import { PayrollModule } from './modules/payroll/payroll.module';
import { ExpenseCategoriesModule } from './modules/expense-categories/expense-categories.module';
import { CashModule } from './modules/cash/cash.module';
import { GoodCategoriesModule } from './modules/good-categories/good-categories.module';
import { UnitsModule } from './modules/units/units.module';
import { XlsxModule } from './modules/xlsx/xlsx.module';
import { InventoryModule } from './modules/inventory/inventory.module';
import { SettlementsModule } from './modules/settlements/settlements.module';
import { WorkOrdersModule } from './modules/work-orders/work-orders.module';
import { CalendarApiModule } from './modules/calendar/calendar-api.module';
import { PurchaseOrdersModule } from './modules/purchase-orders/purchase-orders.module';
import { PurchaseListsModule } from './modules/purchase-lists/purchase-lists.module';
import { SupplierApiModule } from './modules/supplier-api/supplier-api.module';
import { SupplierReturnsModule } from './modules/supplier-returns/supplier-returns.module';
import { SupplierPaymentsModule } from './modules/supplier-payments/supplier-payments.module';
import { StockDocumentsModule } from './modules/stock-documents/stock-documents.module';
import { InvoicesModule } from './modules/invoices/invoices.module';
import { DocumentExportModule } from './modules/document-export/document-export.module';
import { PaymentsModule } from './modules/payments/payments.module';
import { BankStatementsModule } from './modules/bank-statements/bank-statements.module';
import { NotificationsModule } from './modules/notifications/notifications.module';
import { ReportsModule } from './modules/reports/reports.module';
import { ReportBuilderModule } from './modules/report-builder/report-builder.module';
import { FilesModule } from './modules/files/files.module';
import { SyncModule } from './modules/sync/sync.module';
import { DocumentNumberModule } from './modules/document-number/document-number.module';
import { MaintenanceSchedulesModule } from './modules/maintenance-schedules/maintenance-schedules.module';
import { CompletionActsModule } from './modules/completion-acts/completion-acts.module';
import { SearchModule } from './modules/search/search.module';
import { CommentsModule } from './modules/comments/comments.module';
import { DashboardModule } from './modules/dashboard/dashboard.module';
import { WorkOrderMediaModule } from './modules/work-order-media/work-order-media.module';
import { AuditModule } from './modules/audit/audit.module';
import { WarrantiesModule } from './modules/warranties/warranties.module';
import { TasksModule } from './modules/tasks/tasks.module';
import { LoyaltyModule } from './modules/loyalty/loyalty.module';
import { InspectionModule } from './modules/inspection/inspection.module';
import { WebhooksModule } from './modules/webhooks/webhooks.module';
import { BookingModule } from './modules/booking/booking.module';
import { CurrenciesModule } from './modules/currencies/currencies.module';
import { ExchangeRatesModule } from './modules/exchange-rates/exchange-rates.module';
import { IntegrationLogsModule } from './modules/integration-logs/integration-logs.module';
import { DeadLetterModule } from './modules/dead-letter/dead-letter.module';
import { ReconciliationModule } from './modules/reconciliation/reconciliation.module';
import { BankAccountsModule } from './modules/bank-accounts/bank-accounts.module';
import { CashRegistersModule } from './modules/cash-registers/cash-registers.module';
import { UserPreferencesModule } from './modules/user-preferences/user-preferences.module';
import { CounterpartyImportMappingsModule } from './modules/counterparty-import-mappings/counterparty-import-mappings.module';
import { SystemTemplatesModule } from './modules/system-templates/system-templates.module';
import { BullBoardModule } from './modules/bull-board/bull-board.module';
import { AutomationModule } from './modules/automation/automation.module';
import { TelegramBotModule } from './modules/telegram-bot/telegram-bot.module';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      // Абсолютні шляхи від кореня монорепо + cwd-відносні (docker/prod). nest start --watch
      // запускає dist/main з cwd=apps/api, де немає .env.dev — тож абсолютний шлях від
      // __dirname гарантує завантаження кореневого env незалежно від cwd. Порядок = пріоритет.
      envFilePath: [
        '.env.dev',
        '.env',
        resolve(__dirname, '../../../.env.dev'),
        resolve(__dirname, '../../../.env'),
      ],
      // Fail-fast env-валідація при старті (аудит backend #1). Кривий/неповний .env
      // валить контейнер одразу з чітким переліком проблем, а не на першому запиті.
      // prod-strict / dev-lenient — див. env.schema.ts.
      validate: validateEnv,
    }),
    BullModule.forRootAsync({
      inject: [ConfigService],
      useFactory: (config: ConfigService) => {
        const url = config.get<string>('REDIS_URL') ?? 'redis://localhost:6379';
        let parsed: URL;
        try {
          parsed = new URL(url);
        } catch {
          throw new Error(
            `Invalid REDIS_URL: "${url}". Expected format: redis://[:password@]host[:port][/db]`,
          );
        }
        return {
          connection: {
            host: parsed.hostname,
            port: Number(parsed.port) || 6379,
            password: parsed.password || undefined,
            db: parsed.pathname ? Number(parsed.pathname.slice(1)) || 0 : 0,
          },
        };
      },
    }),
    // Global rate limiting: 200 req/min per IP; stricter limits on specific routes
    ThrottlerModule.forRoot([{ ttl: 60_000, limit: 200 }]),
    // A2: доменні події (in-process EventEmitter2). WorkOrdersService.transition емітить події,
    // @OnEvent-хендлери реагують lifecycle-side-effects — decoupling God-service.
    EventEmitterModule.forRoot(),
    // Structured JSON logging via pino — production: JSON, development: pretty-print
    LoggerModule.forRoot({
      pinoHttp: {
        level: process.env.NODE_ENV === 'production' ? 'info' : 'debug',
        transport:
          process.env.NODE_ENV !== 'production'
            ? {
                target: 'pino-pretty',
                options: { colorize: true, translateTime: 'SYS:standard', ignore: 'pid,hostname' },
              }
            : undefined,
        // Links pino's req.id to the inbound x-request-id header so logs and the
        // response header echoed by CorrelationIdMiddleware share the SAME id. Without this
        // pino-http falls back to its built-in sequential counter (1, 2, 3, ...) — making
        // correlation between an HTTP response and the JSON log impossible.
        genReqId: req => {
          const raw = (req.headers as Record<string, string | string[] | undefined>)[
            CORRELATION_ID_HEADER
          ];
          const candidate = Array.isArray(raw) ? raw[0] : raw;
          // Loose UUID/correlation-id format (printable ASCII, ≤128 chars).
          // Rejects unbounded/control-char strings that could bloat or poison logs.
          const isValid = typeof candidate === 'string' && /^[a-zA-Z0-9-_]{1,128}$/.test(candidate);
          return isValid ? candidate : randomUUID();
        },
        // Redact sensitive fields from logs (multi-tenant + secrets hygiene).
        // Bodies of /auth/* and other handlers may contain password/refresh/access tokens —
        // a future log statement that spreads req.body would otherwise leak them.
        // Include ownerPassword (setup endpoint) — same hygiene principle.
        redact: [
          'req.headers.authorization',
          'req.headers.cookie',
          'req.headers["set-cookie"]',
          'req.body.password',
          'req.body.newPassword',
          'req.body.currentPassword',
          'req.body.refreshToken',
          'req.body.accessToken',
          'req.body.ownerPassword',
          'res.headers["set-cookie"]',
        ],
        // Skip health-check noise in logs
        autoLogging: { ignore: req => req.url === '/api/health' },
      },
    }),
    CryptoModule,
    PrismaModule,
    CommonModule,
    RedisModule,
    HealthModule,
    MetricsModule,
    AuthModule,
    SettingsModule,
    PaymentMethodsModule,
    SetupModule,
    BranchesModule,
    ZonesModule,
    WarehousesModule,
    WorkCategoriesModule,
    EmployeesModule,
    CounterpartiesModule,
    VehiclesModule,
    WorksModule,
    GoodsModule,
    ServicesModule,
    BrandsModule,
    CounterpartyStatusesModule,
    VehicleMakesModule,
    GoodStatusesModule,
    PayrollModule,
    ExpenseCategoriesModule,
    CashModule,
    GoodCategoriesModule,
    UnitsModule,
    XlsxModule,
    InventoryModule,
    SettlementsModule,
    WorkOrdersModule,
    CalendarApiModule,
    PurchaseOrdersModule,
    PurchaseListsModule,
    SupplierApiModule,
    SupplierReturnsModule,
    SupplierPaymentsModule,
    StockDocumentsModule,
    InvoicesModule,
    DocumentExportModule,
    PaymentsModule,
    BankStatementsModule,
    NotificationsModule,
    ReportsModule,
    ReportBuilderModule,
    FilesModule,
    SyncModule,
    DocumentNumberModule,
    MaintenanceSchedulesModule,
    CompletionActsModule,
    SearchModule,
    CommentsModule,
    DashboardModule,
    WorkOrderMediaModule,
    AuditModule,
    WarrantiesModule,
    TasksModule,
    LoyaltyModule,
    InspectionModule,
    WebhooksModule,
    BookingModule,
    CurrenciesModule,
    ExchangeRatesModule,
    IntegrationLogsModule,
    DeadLetterModule,
    ReconciliationModule,
    BankAccountsModule,
    CashRegistersModule,
    UserPreferencesModule,
    CounterpartyImportMappingsModule,
    SystemTemplatesModule,
    AutomationModule,
    TelegramBotModule,
    // D3 — bull-board admin UI для BullMQ-черг. register() повертає порожній модуль у production
    // (роут не існує на проді, як Swagger); non-prod — /api/admin/queues за auth-middleware (OWNER/ADMIN).
    BullBoardModule.register(),
  ],
  providers: [
    // Apply ThrottlerGuard globally — routes can override with @Throttle() or @SkipThrottle()
    // ПОРЯДОК ВАЖЛИВИЙ: у Nest APP_GUARD виконуються у порядку реєстрації. ThrottlerGuard —
    // ПЕРШИМ, щоб throttle діяв і на @Public роути (login/refresh throttle працює до JWT-перевірки).
    { provide: APP_GUARD, useClass: ThrottlerGuard },
    // «Закрито за замовчуванням» (рішення власника 2026-10-24): глобальний JwtAuthGuard — кожен
    // роут вимагає JWT, доки не позначений @Public(). Реєструється ПІСЛЯ ThrottlerGuard навмисно.
    { provide: APP_GUARD, useClass: JwtAuthGuard },
    // A1 — tenant-scope ALS: входить у scope з request.user.orgId на весь ланцюг handler+service+prisma.
    // Global interceptor фаєрить ПІСЛЯ global guards, тож user вже populate-нутий. Guard-extension
    // ([tenant-guard.extension.ts]) читає цей scope для create-стемпу й bypass.
    { provide: APP_INTERCEPTOR, useClass: TenantContextInterceptor },
    // Метрики тривалості — глобально, щоб покрити ВСІ маршрути без правок контролерів.
    { provide: APP_INTERCEPTOR, useClass: HttpMetricsInterceptor },
    // BR-DASH-004: успішний запис скидає знімок дашборда організації.
    { provide: APP_INTERCEPTOR, useClass: DashboardInvalidationInterceptor },
  ],
})
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    consumer.apply(CorrelationIdMiddleware).forRoutes('*');
  }
}
