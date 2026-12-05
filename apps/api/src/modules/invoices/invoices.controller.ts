import {
  Controller,
  Get,
  Post,
  Patch,
  Delete,
  Body,
  Param,
  Query,
  Res,
  UseGuards,
  UseInterceptors,
  HttpCode,
  HttpStatus,
  ParseUUIDPipe,
} from '@nestjs/common';
import type { FastifyReply } from 'fastify';
import { IdempotencyInterceptor } from '../../common/interceptors/idempotency.interceptor';
import {
  ApiTags,
  ApiOperation,
  ApiQuery,
  ApiBearerAuth,
  ApiOkResponse,
  ApiCreatedResponse,
  ApiNoContentResponse,
  ApiExtraModels,
  ApiBody,
  ApiProduces,
  getSchemaPath,
} from '@nestjs/swagger';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../../auth/guards/roles.guard';
import { Roles } from '../../auth/decorators/roles.decorator';
import { OrgContext } from '../../auth/decorators/org-context.decorator';
import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import { InvoicesService } from './invoices.service';
import { LinesSummaryService } from '../lines-summary/lines-summary.service';
import { LinesSummaryDto } from '../lines-summary/lines-summary.dto';
import {
  invoiceHeaderSchema,
  invoiceUpdateSchema,
  invoiceLineSchema,
  invoiceLineUpdateSchema,
  invoiceFromWorkOrderSchema,
  type InvoiceFromWorkOrderValues,
  type InvoiceHeaderValues,
  type InvoiceUpdateValues,
  type InvoiceLineValues,
  type InvoiceLineUpdateValues,
} from '@sto/shared';
import { ZodValidationPipe } from '../../common/pipes/zod-validation.pipe';
import {
  WithDeletedQueryPipe,
  WITH_DELETED_API_QUERY,
  type WithDeletedOption,
} from '../../common/pipes/with-deleted-query.pipe';
import {
  TransitionInvoiceDto,
  InvoiceQueryDto,
  LinkedCountsDto,
  InvoiceResponseDto,
  InvoiceLineResponseDto,
  PaginatedInvoicesDto,
  InvoiceByWorkOrderResponseDto,
  WorkOrderInvoicesResponseDto,
  InvoiceLinkedDocumentsDto,
  InvoiceLinkedCountsEntryDto,
} from './invoices.dto';

@ApiTags('Invoices')
@Controller('invoices')
@UseGuards(JwtAuthGuard, RolesGuard)
@ApiBearerAuth()
@ApiExtraModels(InvoiceLinkedCountsEntryDto)
export class InvoicesController {
  constructor(
    private readonly service: InvoicesService,
    private readonly linesSummary: LinesSummaryService,
  ) {}

  @Get()
  @Roles('OWNER', 'ADMIN', 'ACCOUNTANT', 'RECEPTIONIST')
  @ApiOperation({ summary: 'Список рахунків' })
  @ApiOkResponse({ type: PaginatedInvoicesDto })
  findAll(@OrgContext() orgId: string, @Query() query: InvoiceQueryDto) {
    return this.service.findAll(
      orgId,
      query.page,
      query.limit,
      query.status,
      query.q,
      query.showDeleted === 'true',
      query.dateFrom,
      query.dateTo,
      query.sortBy,
      query.sortDir,
      { counterpartyId: query.counterpartyId, statuses: query.statuses },
    );
  }

  // ─── Linked Documents ─────────────────────────────────
  // Специфічні маршрути ПЕРЕД @Get(':id') — Fastify route ordering

  // BR-WO-009: ролі — як у СПИСКУ (панель списку показує зведення кожному, хто бачить список).
  @Get(':id/lines-summary')
  @Roles('OWNER', 'ADMIN', 'ACCOUNTANT', 'RECEPTIONIST')
  @ApiOperation({ summary: 'Зведення по табличних частинах рахунку' })
  @ApiOkResponse({ type: LinesSummaryDto })
  getLinesSummary(
    @OrgContext() orgId: string,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<LinesSummaryDto> {
    return this.linesSummary.forInvoice(orgId, id);
  }

  @Get(':id/linked-documents')
  @Roles('OWNER', 'ADMIN', 'ACCOUNTANT', 'RECEPTIONIST')
  @ApiOperation({ summary: "Пов'язані документи рахунку (наряд, оплати, контрагент)" })
  @ApiOkResponse({ type: InvoiceLinkedDocumentsDto })
  getLinkedDocuments(@OrgContext() orgId: string, @Param('id', ParseUUIDPipe) id: string) {
    return this.service.getLinkedDocuments(orgId, id);
  }

  @Post('linked-counts')
  @Roles('OWNER', 'ADMIN', 'ACCOUNTANT', 'RECEPTIONIST')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: "Кількість пов'язаних документів для списку рахунків (batch)" })
  // Мапа ID → лічильники: клас з index-signature Swagger не читає, схема явна.
  @ApiOkResponse({
    schema: {
      type: 'object',
      additionalProperties: { $ref: getSchemaPath(InvoiceLinkedCountsEntryDto) },
    },
  })
  getLinkedCounts(@OrgContext() orgId: string, @Body() dto: LinkedCountsDto) {
    return this.service.getLinkedCounts(orgId, dto.ids);
  }

  @Get(':id')
  @Roles('OWNER', 'ADMIN', 'ACCOUNTANT', 'RECEPTIONIST')
  @ApiOperation({ summary: 'Рахунок по ID' })
  @ApiOkResponse({ type: InvoiceResponseDto })
  @ApiQuery(WITH_DELETED_API_QUERY)
  findOne(
    @OrgContext() orgId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Query('withDeleted', WithDeletedQueryPipe) opts: WithDeletedOption,
  ) {
    // BR-WO-012: прапорець приймає лише цей маршрут — решта викликів findOne бачить невидалені.
    return this.service.findOne(orgId, id, opts);
  }

  @Post()
  @Roles('OWNER', 'ADMIN', 'ACCOUNTANT', 'RECEPTIONIST')
  @UseInterceptors(IdempotencyInterceptor) // A1: дедуплікація create під offline-retry
  @ApiOperation({ summary: 'Створити рахунок вручну' })
  @ApiCreatedResponse({ type: InvoiceResponseDto })
  create(
    @OrgContext() orgId: string,
    @Body(new ZodValidationPipe(invoiceHeaderSchema)) dto: InvoiceHeaderValues,
    @CurrentUser() user: { id: string },
  ) {
    // @CurrentUser повертає { id, orgId, role } (jwt.strategy.ts), не { sub } — user.sub завжди undefined.
    return this.service.create(orgId, dto, user?.id);
  }

  // Fastify route ordering: specific sub-routes BEFORE the base :workOrderId route.
  @Post('from-work-order/:workOrderId/refresh')
  @HttpCode(HttpStatus.OK)
  @Roles('OWNER', 'ADMIN', 'ACCOUNTANT', 'RECEPTIONIST')
  @ApiOperation({ summary: 'Перезаписати існуючий рахунок рядками з наряду' })
  @ApiOkResponse({ type: InvoiceResponseDto })
  refreshFromWorkOrder(
    @OrgContext() orgId: string,
    @Param('workOrderId', ParseUUIDPipe) workOrderId: string,
  ) {
    return this.service.refreshFromWorkOrder(orgId, workOrderId);
  }

  // BR-INV-029: усі рахунки наряду — ДО базового `from-work-order/:workOrderId` (Fastify ordering).
  @Get('from-work-order/:workOrderId/all')
  @Roles('OWNER', 'ADMIN', 'ACCOUNTANT', 'RECEPTIONIST')
  @ApiOperation({ summary: 'Усі активні рахунки наряду з платниками й частка замовника' })
  @ApiOkResponse({ type: WorkOrderInvoicesResponseDto })
  findAllByWorkOrder(
    @OrgContext() orgId: string,
    @Param('workOrderId', ParseUUIDPipe) workOrderId: string,
  ): Promise<WorkOrderInvoicesResponseDto> {
    return this.service.findAllByWorkOrder(orgId, workOrderId);
  }

  @Get('from-work-order/:workOrderId/find')
  @Roles('OWNER', 'ADMIN', 'ACCOUNTANT', 'RECEPTIONIST')
  @ApiOperation({ summary: 'Знайти рахунок за нарядом (id, number, status, amount, documentDate)' })
  @ApiOkResponse({ type: InvoiceByWorkOrderResponseDto })
  findByWorkOrder(
    @OrgContext() orgId: string,
    @Param('workOrderId', ParseUUIDPipe) workOrderId: string,
  ) {
    return this.service.findByWorkOrder(orgId, workOrderId);
  }

  @Post('from-work-order/:workOrderId')
  @Roles('OWNER', 'ADMIN', 'ACCOUNTANT', 'RECEPTIONIST')
  @ApiOperation({
    summary: 'Виставити рахунок з наряду (замовнику або іншому платнику — BR-INV-029)',
  })
  @ApiBody({
    required: false,
    schema: {
      type: 'object',
      properties: {
        payerCounterpartyId: {
          type: 'string',
          format: 'uuid',
          description: 'Платник, не замовник наряду, — рахунок іншому платнику (страховій)',
        },
        amount: {
          type: 'number',
          description: 'Сума рахунку іншому платнику; без неї — несплачена частка замовника',
        },
      },
    },
  })
  @ApiCreatedResponse({ type: InvoiceResponseDto })
  createFromWorkOrder(
    @OrgContext() orgId: string,
    @Param('workOrderId', ParseUUIDPipe) workOrderId: string,
    @Body(new ZodValidationPipe(invoiceFromWorkOrderSchema)) dto: InvoiceFromWorkOrderValues,
    @CurrentUser() user: { id: string },
  ) {
    return this.service.createFromWorkOrder(orgId, workOrderId, user?.id, dto);
  }

  @Patch(':id')
  @Roles('OWNER', 'ADMIN', 'ACCOUNTANT')
  @ApiOperation({ summary: 'Оновити рахунок (тільки DRAFT)' })
  @ApiOkResponse({ type: InvoiceResponseDto })
  update(
    @OrgContext() orgId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodValidationPipe(invoiceUpdateSchema)) dto: InvoiceUpdateValues,
  ) {
    return this.service.update(orgId, id, dto);
  }

  @Post(':id/transition')
  @HttpCode(HttpStatus.OK)
  @Roles('OWNER', 'ADMIN', 'ACCOUNTANT', 'RECEPTIONIST')
  @ApiOperation({ summary: 'Змінити статус рахунку (FSM)' })
  @ApiOkResponse({ type: InvoiceResponseDto })
  transition(
    @OrgContext() orgId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: TransitionInvoiceDto,
    @CurrentUser() user: { id: string },
  ) {
    // F10: протягуємо userId у проводки ручного переходу (CHARGE / дзеркальний PAYMENT / FX /
    // CREDIT_NOTE при скасуванні) — без нього createdBy=null. user.id, не user.sub (jwt.strategy).
    return this.service.transition(orgId, id, dto.status, user?.id);
  }

  @Post(':id/clone')
  @Roles('OWNER', 'ADMIN', 'ACCOUNTANT', 'RECEPTIONIST')
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ summary: 'Дублювати рахунок' })
  @ApiCreatedResponse({ type: InvoiceResponseDto })
  clone(
    @OrgContext() orgId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: { id: string },
  ) {
    return this.service.clone(orgId, id, user?.id);
  }

  @Get(':id/pdf')
  @Roles('OWNER', 'ADMIN', 'ACCOUNTANT', 'RECEPTIONIST')
  @ApiOperation({ summary: 'Завантажити рахунок у PDF' })
  @ApiProduces('application/pdf')
  @ApiOkResponse({ description: 'PDF-файл рахунку', schema: { type: 'string', format: 'binary' } })
  async downloadPdf(
    @OrgContext() orgId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    const buffer = await this.service.generatePdf(orgId, id);
    reply
      .header('Content-Type', 'application/pdf')
      .header('Content-Disposition', `attachment; filename="invoice-${id}.pdf"`)
      .send(buffer);
  }

  @Delete(':id')
  @Roles('OWNER', 'ADMIN', 'ACCOUNTANT')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: 'Видалити рахунок (тільки DRAFT)' })
  @ApiNoContentResponse()
  remove(@OrgContext() orgId: string, @Param('id', ParseUUIDPipe) id: string) {
    return this.service.remove(orgId, id);
  }

  @Post(':id/lines')
  @Roles('OWNER', 'ADMIN', 'ACCOUNTANT')
  @ApiOperation({ summary: 'Додати рядок до рахунку' })
  @ApiCreatedResponse({ type: InvoiceLineResponseDto })
  addLine(
    @OrgContext() orgId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodValidationPipe(invoiceLineSchema)) dto: InvoiceLineValues,
  ) {
    return this.service.addLine(orgId, id, dto);
  }

  @Patch(':id/lines/:lineId')
  @Roles('OWNER', 'ADMIN', 'ACCOUNTANT')
  @ApiOperation({ summary: 'Оновити рядок рахунку' })
  @ApiOkResponse({ type: InvoiceLineResponseDto })
  updateLine(
    @OrgContext() orgId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('lineId', ParseUUIDPipe) lineId: string,
    @Body(new ZodValidationPipe(invoiceLineUpdateSchema)) dto: InvoiceLineUpdateValues,
  ) {
    return this.service.updateLine(orgId, id, lineId, dto);
  }

  @Delete(':id/lines/:lineId')
  @Roles('OWNER', 'ADMIN', 'ACCOUNTANT')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: 'Видалити рядок рахунку' })
  @ApiNoContentResponse()
  removeLine(
    @OrgContext() orgId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('lineId', ParseUUIDPipe) lineId: string,
  ) {
    return this.service.removeLine(orgId, id, lineId);
  }
}
