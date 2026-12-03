import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiExtraModels,
  ApiOperation,
  ApiResponse,
  ApiTags,
  getSchemaPath,
} from '@nestjs/swagger';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../../auth/guards/roles.guard';
import { Roles } from '../../auth/decorators/roles.decorator';
import { OrgContext } from '../../auth/decorators/org-context.decorator';
import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import type { AuthenticatedUser } from '../../auth/strategies/jwt.strategy';
import {
  ContractLookupDto,
  ContractResponseDto,
  ContractSupplierLookupDto,
  CounterpartyQueryDto,
  CounterpartyResponseDto,
  CreateContractDto,
  CreateGarageDto,
  GarageResponseDto,
  CounterpartyLinkedDocumentsDto,
  PaginatedCounterpartiesDto,
  PaginatedSupplierLookupsDto,
  UpdateContractDto,
  toContractLookup,
} from './counterparties.dto';
import { CounterpartiesService } from './counterparties.service';
import { AssignCounterpartyStatusDto } from '../counterparty-statuses/counterparty-statuses.dto';
import {
  counterpartyFormSchema,
  counterpartyUpdateSchema,
  type CounterpartyFormValues,
  type CounterpartyUpdateValues,
} from '@sto/shared';
import { ZodValidationPipe } from '../../common/pipes/zod-validation.pipe';

@ApiTags('Контрагенти')
@Controller('counterparties')
@UseGuards(JwtAuthGuard, RolesGuard)
@ApiBearerAuth()
export class CounterpartiesController {
  constructor(private readonly service: CounterpartiesService) {}

  @Get()
  // STOREKEEPER — лише постачальники для вибору в позиції списку купівлі й картці замовлення
  // (BR-CP-014, рішення власника 2026-10-18).
  @Roles('OWNER', 'ADMIN', 'RECEPTIONIST', 'ACCOUNTANT', 'STOREKEEPER')
  @ApiOperation({
    summary: 'Список контрагентів з пошуком',
    description:
      'STOREKEEPER отримує лише невидалених постачальників (SUPPLIER/BOTH) і лише id, тип, ' +
      "назву, ім'я та ЄДРПОУ (PaginatedSupplierLookupsDto) — незалежно від `types` і `showDeleted`",
  })
  @ApiExtraModels(PaginatedCounterpartiesDto, PaginatedSupplierLookupsDto)
  @ApiResponse({
    status: 200,
    description:
      'PaginatedSupplierLookupsDto — для ролі STOREKEEPER, PaginatedCounterpartiesDto — для решти',
    schema: {
      oneOf: [
        { $ref: getSchemaPath(PaginatedCounterpartiesDto) },
        { $ref: getSchemaPath(PaginatedSupplierLookupsDto) },
      ],
    },
  })
  findAll(
    @OrgContext() orgId: string,
    @Query() query: CounterpartyQueryDto,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<PaginatedCounterpartiesDto | PaginatedSupplierLookupsDto> {
    // Комірник не довіряє параметрам: роль постачальника, поля й пошук звужує сервер.
    if (user.role === 'STOREKEEPER') return this.service.findSupplierLookups(orgId, query);
    return this.service.findAll(orgId, query);
  }

  // Оголошено ПЕРЕД @Get(':id') — інакше Fastify матчить 'linked-documents' як :id.
  @Get(':id/linked-documents')
  @Roles('OWNER', 'ADMIN', 'RECEPTIONIST', 'ACCOUNTANT')
  @ApiOperation({
    summary: "Пов'язані документи контрагента (рахунки, замовлення, оплати, повернення)",
  })
  @ApiResponse({ status: 200, type: CounterpartyLinkedDocumentsDto })
  getLinkedDocuments(@OrgContext() orgId: string, @Param('id', ParseUUIDPipe) id: string) {
    return this.service.getLinkedDocuments(orgId, id);
  }

  @Get(':id')
  @Roles('OWNER', 'ADMIN', 'RECEPTIONIST', 'ACCOUNTANT')
  @ApiResponse({ status: 200, type: CounterpartyResponseDto })
  findOne(@OrgContext() orgId: string, @Param('id', ParseUUIDPipe) id: string) {
    return this.service.findOne(orgId, id);
  }

  @Post()
  @Roles('OWNER', 'ADMIN', 'RECEPTIONIST')
  @ApiOperation({ summary: 'Створити контрагента (автоматично створює розрахунковий рахунок)' })
  @ApiResponse({ status: 201, type: CounterpartyResponseDto })
  create(
    @OrgContext() orgId: string,
    @CurrentUser() user: { id: string },
    @Body(new ZodValidationPipe(counterpartyFormSchema)) dto: CounterpartyFormValues,
  ) {
    return this.service.create(orgId, dto, user?.id);
  }

  @Patch(':id')
  @Roles('OWNER', 'ADMIN', 'RECEPTIONIST')
  @ApiOperation({ summary: 'Оновити контрагента' })
  @ApiResponse({ status: 200, type: CounterpartyResponseDto })
  update(
    @OrgContext() orgId: string,
    @CurrentUser() user: { id: string },
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodValidationPipe(counterpartyUpdateSchema)) dto: CounterpartyUpdateValues,
  ) {
    return this.service.update(orgId, id, dto, user?.id);
  }

  @Delete(':id')
  @Roles('OWNER', 'ADMIN')
  @HttpCode(HttpStatus.NO_CONTENT)
  remove(
    @OrgContext() orgId: string,
    @CurrentUser() user: { id: string },
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.service.remove(orgId, id, user?.id);
  }

  // ─── Garages ─────────────────────────────────────────────

  @Get(':id/garages')
  @Roles('OWNER', 'ADMIN', 'RECEPTIONIST')
  @ApiOperation({ summary: 'Гаражі контрагента' })
  @ApiResponse({ status: 200, type: [GarageResponseDto] })
  findGarages(@OrgContext() orgId: string, @Param('id', ParseUUIDPipe) id: string) {
    return this.service.findGarages(orgId, id);
  }

  @Post(':id/garages')
  @Roles('OWNER', 'ADMIN', 'RECEPTIONIST')
  @ApiOperation({ summary: 'Додати гараж' })
  @ApiResponse({ status: 201, type: GarageResponseDto })
  createGarage(
    @OrgContext() orgId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CreateGarageDto,
  ) {
    return this.service.createGarage(orgId, id, dto);
  }

  @Delete(':id/garages/:garageId')
  @Roles('OWNER', 'ADMIN')
  @HttpCode(HttpStatus.NO_CONTENT)
  removeGarage(
    @OrgContext() orgId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('garageId', ParseUUIDPipe) garageId: string,
  ) {
    return this.service.removeGarage(orgId, id, garageId);
  }

  // ─── Statuses (кастомні мітки) ───────────────────────────

  @Post(':id/statuses')
  @Roles('OWNER', 'ADMIN', 'RECEPTIONIST')
  @ApiOperation({ summary: 'Призначити статус-мітку контрагенту' })
  @ApiResponse({ status: 201, type: CounterpartyResponseDto })
  assignStatus(
    @OrgContext() orgId: string,
    @CurrentUser() user: { id: string },
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: AssignCounterpartyStatusDto,
  ) {
    return this.service.assignStatus(orgId, id, dto.statusId, user?.id);
  }

  @Delete(':id/statuses/:statusId')
  @Roles('OWNER', 'ADMIN', 'RECEPTIONIST')
  @ApiOperation({ summary: 'Зняти статус-мітку з контрагента' })
  @ApiResponse({ status: 200, type: CounterpartyResponseDto })
  unassignStatus(
    @OrgContext() orgId: string,
    @CurrentUser() user: { id: string },
    @Param('id', ParseUUIDPipe) id: string,
    @Param('statusId', ParseUUIDPipe) statusId: string,
  ) {
    return this.service.unassignStatus(orgId, id, statusId, user?.id);
  }

  // ─── Contracts ───────────────────────────────────────────

  @Get(':id/contracts')
  // MECHANIC — договір у картці наряду, лише читання (рішення власника 2026-10-16, employee.md).
  // STOREKEEPER — договори закупівлі постачальника (BR-CP-014, рішення власника 2026-10-18).
  @Roles('OWNER', 'ADMIN', 'RECEPTIONIST', 'ACCOUNTANT', 'MECHANIC', 'STOREKEEPER')
  @ApiOperation({
    summary: 'Договори контрагента',
    description:
      'MECHANIC отримує лише id, номер і тип договору (ContractLookupDto), без видалених; ' +
      'STOREKEEPER — лише договори закупівлі постачальника: номер і відстрочку ' +
      '(ContractSupplierLookupDto), контрагент без ролі постачальника — 404',
  })
  @ApiExtraModels(ContractResponseDto, ContractLookupDto, ContractSupplierLookupDto)
  @ApiResponse({
    status: 200,
    description:
      'ContractLookupDto[] — для ролі MECHANIC, ContractSupplierLookupDto[] — для STOREKEEPER, ' +
      'ContractResponseDto[] — для решти',
    schema: {
      oneOf: [
        { type: 'array', items: { $ref: getSchemaPath(ContractResponseDto) } },
        { type: 'array', items: { $ref: getSchemaPath(ContractLookupDto) } },
        { type: 'array', items: { $ref: getSchemaPath(ContractSupplierLookupDto) } },
      ],
    },
  })
  async findContracts(
    @OrgContext() orgId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUser,
    @Query('showDeleted') showDeleted?: string,
  ): Promise<ContractResponseDto[] | ContractLookupDto[] | ContractSupplierLookupDto[]> {
    // Механік бачить мінімум (рішення власника 2026-10-16, друге): номер і тип — для поля
    // «Договір» картки наряду; ліміт, відстрочка, валюта й дати — ні. Видалені — теж ні.
    if (user.role === 'MECHANIC')
      return (await this.service.findContracts(orgId, id, false)).map(toContractLookup);
    if (user.role === 'STOREKEEPER') return this.service.findSupplierContracts(orgId, id);
    return this.service.findContracts(orgId, id, showDeleted === 'true');
  }

  @Post(':id/contracts')
  @Roles('OWNER', 'ADMIN', 'RECEPTIONIST')
  @ApiOperation({ summary: 'Додати договір' })
  @ApiResponse({ status: 201, type: ContractResponseDto })
  createContract(
    @OrgContext() orgId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CreateContractDto,
  ) {
    return this.service.createContract(orgId, id, dto);
  }

  @Patch(':id/contracts/:contractId')
  @Roles('OWNER', 'ADMIN', 'RECEPTIONIST')
  @ApiOperation({ summary: 'Оновити договір' })
  @ApiResponse({ status: 200, type: ContractResponseDto })
  updateContract(
    @OrgContext() orgId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('contractId', ParseUUIDPipe) contractId: string,
    @Body() dto: UpdateContractDto,
  ) {
    return this.service.updateContract(orgId, id, contractId, dto);
  }

  @Delete(':id/contracts/:contractId')
  @Roles('OWNER', 'ADMIN')
  @HttpCode(HttpStatus.NO_CONTENT)
  removeContract(
    @OrgContext() orgId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('contractId', ParseUUIDPipe) contractId: string,
  ) {
    return this.service.removeContract(orgId, id, contractId);
  }

  @Post(':id/contracts/:contractId/restore')
  @Roles('OWNER', 'ADMIN')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Відновити видалений договір' })
  @ApiResponse({ status: 200, type: ContractResponseDto })
  restoreContract(
    @OrgContext() orgId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('contractId', ParseUUIDPipe) contractId: string,
  ) {
    return this.service.restoreContract(orgId, id, contractId);
  }
}
