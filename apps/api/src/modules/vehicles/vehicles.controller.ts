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
import { ApiBearerAuth, ApiOperation, ApiQuery, ApiResponse, ApiTags } from '@nestjs/swagger';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../../auth/guards/roles.guard';
import { Roles } from '../../auth/decorators/roles.decorator';
import { OrgContext } from '../../auth/decorators/org-context.decorator';
import {
  CreateVehicleNodeDto,
  VehicleMileagePointDto,
  VehicleNodeResponseDto,
  VehicleResponseDto,
} from './vehicles.dto';
import { VehiclesService } from './vehicles.service';
import {
  vehicleCreateSchema,
  vehicleUpdateSchema,
  type VehicleCreateValues,
  type VehicleUpdateValues,
} from '@sto/shared';
import { ZodValidationPipe } from '../../common/pipes/zod-validation.pipe';

@ApiTags('Автомобілі')
@Controller('vehicles')
@UseGuards(JwtAuthGuard, RolesGuard)
@ApiBearerAuth()
export class VehiclesController {
  constructor(private readonly service: VehiclesService) {}

  @Get()
  @Roles('OWNER', 'ADMIN', 'RECEPTIONIST', 'MECHANIC')
  @ApiOperation({ summary: 'Список авто' })
  @ApiQuery({ name: 'customerGarageId', required: false })
  @ApiQuery({ name: 'counterpartyId', required: false })
  @ApiQuery({ name: 'showDeleted', required: false })
  @ApiResponse({ status: 200, type: [VehicleResponseDto] })
  findAll(
    @OrgContext() orgId: string,
    @Query('customerGarageId', new ParseUUIDPipe({ optional: true })) garageId?: string,
    @Query('counterpartyId', new ParseUUIDPipe({ optional: true })) counterpartyId?: string,
    @Query('showDeleted') showDeleted?: string,
  ) {
    return this.service.findAll(orgId, garageId, counterpartyId, showDeleted === 'true');
  }

  @Get(':id')
  @Roles('OWNER', 'ADMIN', 'RECEPTIONIST', 'MECHANIC')
  findOne(@OrgContext() orgId: string, @Param('id', ParseUUIDPipe) id: string) {
    return this.service.findOne(orgId, id);
  }

  @Post()
  @Roles('OWNER', 'ADMIN', 'RECEPTIONIST')
  @ApiOperation({ summary: 'Додати авто' })
  @ApiResponse({ status: 201, type: VehicleResponseDto })
  create(
    @OrgContext() orgId: string,
    @Body(new ZodValidationPipe(vehicleCreateSchema)) dto: VehicleCreateValues,
  ) {
    return this.service.create(orgId, dto);
  }

  @Patch(':id')
  @Roles('OWNER', 'ADMIN', 'RECEPTIONIST')
  update(
    @OrgContext() orgId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodValidationPipe(vehicleUpdateSchema)) dto: VehicleUpdateValues,
  ) {
    return this.service.update(orgId, id, dto);
  }

  @Delete(':id')
  @Roles('OWNER', 'ADMIN')
  @HttpCode(HttpStatus.NO_CONTENT)
  remove(@OrgContext() orgId: string, @Param('id', ParseUUIDPipe) id: string) {
    return this.service.remove(orgId, id);
  }

  @Post(':id/restore')
  @Roles('OWNER', 'ADMIN')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Відновити видалене авто' })
  @ApiResponse({ status: 200, type: VehicleResponseDto })
  restore(@OrgContext() orgId: string, @Param('id', ParseUUIDPipe) id: string) {
    return this.service.restore(orgId, id);
  }

  @Get(':id/mileage')
  @Roles('OWNER', 'ADMIN', 'RECEPTIONIST', 'MECHANIC')
  @ApiOperation({ summary: 'Історія пробігу авто' })
  @ApiResponse({ status: 200, type: [VehicleMileagePointDto] })
  @ApiResponse({ status: 404, description: 'Авто не знайдено' })
  getMileageHistory(@OrgContext() orgId: string, @Param('id', ParseUUIDPipe) id: string) {
    return this.service.getMileageHistory(orgId, id);
  }

  @Get(':id/nodes')
  @Roles('OWNER', 'ADMIN', 'RECEPTIONIST', 'MECHANIC')
  @ApiOperation({ summary: 'Вузли автомобіля' })
  @ApiResponse({ status: 200, type: [VehicleNodeResponseDto] })
  findNodes(@OrgContext() orgId: string, @Param('id', ParseUUIDPipe) id: string) {
    return this.service.findNodes(orgId, id);
  }

  @Post(':id/nodes')
  @Roles('OWNER', 'ADMIN', 'RECEPTIONIST', 'MECHANIC')
  @ApiOperation({ summary: 'Додати вузол' })
  @ApiResponse({ status: 201, type: VehicleNodeResponseDto })
  createNode(
    @OrgContext() orgId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CreateVehicleNodeDto,
  ) {
    return this.service.createNode(orgId, id, dto);
  }

  @Delete(':id/nodes/:nodeId')
  @Roles('OWNER', 'ADMIN')
  @HttpCode(HttpStatus.NO_CONTENT)
  removeNode(
    @OrgContext() orgId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('nodeId', ParseUUIDPipe) nodeId: string,
  ) {
    return this.service.removeNode(orgId, id, nodeId);
  }
}
