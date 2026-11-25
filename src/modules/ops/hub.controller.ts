import { Controller, Get, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { JwtAuthGuard } from '../../common/auth/jwt-auth.guard';
import { Role } from '../../common/auth/roles.enum';
import { RolesGuard } from '../../common/auth/roles.guard';
import { Roles } from '../../common/decorators/roles.decorator';
import { HubStatusService } from './hub-status.service';

@ApiTags('admin')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(Role.ADMIN)
@Controller('admin')
export class HubController {
  constructor(private readonly hubStatus: HubStatusService) {}

  @Get('hub')
  @ApiOperation({ summary: 'Owner, pending owner, guardian, pause and fee of EscrowHub, with warnings' })
  @ApiResponse({ status: 200, description: 'On-chain control of the hub as the rail sees it' })
  status() {
    return this.hubStatus.status();
  }
}
