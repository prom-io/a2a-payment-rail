import { Module } from '@nestjs/common';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { TypeOrmModule } from '@nestjs/typeorm';
import { AdminAuditInterceptor } from './admin-audit.interceptor';
import { AdminAuditService } from './admin-audit.service';
import { AuditController } from './audit.controller';
import { AdminAuditEvent } from './entities/admin-audit-event.entity';

@Module({
  imports: [TypeOrmModule.forFeature([AdminAuditEvent])],
  controllers: [AuditController],
  providers: [AdminAuditService, { provide: APP_INTERCEPTOR, useClass: AdminAuditInterceptor }],
  exports: [AdminAuditService],
})
export class AuditModule {}
