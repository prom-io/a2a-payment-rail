import { Controller, Get, Query, Res, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Response } from 'express';
import { JwtAuthGuard } from '../../common/auth/jwt-auth.guard';
import { Role } from '../../common/auth/roles.enum';
import { RolesGuard } from '../../common/auth/roles.guard';
import { Roles } from '../../common/decorators/roles.decorator';
import { AuditedRead } from './admin-audit.interceptor';
import { AdminAuditService } from './admin-audit.service';
import { ExportAuditQueryDto } from './dto/export-audit.dto';

@ApiTags('admin')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(Role.ADMIN)
@Controller('admin/audit')
export class AuditController {
  constructor(private readonly audit: AdminAuditService) {}

  @Get('export')
  @AuditedRead()
  @ApiOperation({ summary: 'Export the admin audit log (ndjson or csv), signed, page by page' })
  @ApiResponse({
    status: 200,
    description:
      'X-Next-Cursor: next page; X-Audit-Attestation: base64 JSON of the signed statement over the newest event of the page',
  })
  async export(@Query() query: ExportAuditQueryDto, @Res({ passthrough: true }) res: Response): Promise<string> {
    const page = await this.audit.exportPage(query);
    res.setHeader('Content-Type', page.contentType);
    res.setHeader('Content-Disposition', `attachment; filename="${page.filename}"`);
    res.setHeader('X-Export-Count', String(page.count));
    if (page.nextCursor) res.setHeader('X-Next-Cursor', page.nextCursor);
    if (page.attestation) {
      res.setHeader('X-Audit-Attestation', Buffer.from(JSON.stringify(page.attestation)).toString('base64'));
    }
    return page.body;
  }

  @Get('verify')
  @ApiOperation({ summary: 'Recompute the whole hash chain of the admin audit log' })
  @ApiResponse({ status: 200, description: 'valid, events checked, head of the chain, first break if any' })
  verify() {
    return this.audit.verify();
  }
}
