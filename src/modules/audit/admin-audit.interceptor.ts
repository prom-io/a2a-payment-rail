import {
  CallHandler,
  ExecutionContext,
  HttpException,
  Injectable,
  Logger,
  NestInterceptor,
  SetMetadata,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Request, Response } from 'express';
import { catchError, from, mergeMap, Observable, throwError } from 'rxjs';
import { Role } from '../../common/auth/roles.enum';
import { ROLES_KEY } from '../../common/decorators/roles.decorator';
import { auditDetails } from './audit-chain';
import { AdminAuditService } from './admin-audit.service';

export const AUDITED_READ_KEY = 'audit:read';
/** Also audit this admin GET (e.g. who exported the audit log itself). */
export const AuditedRead = () => SetMetadata(AUDITED_READ_KEY, true);

const MUTATING = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/**
 * Writes every administrative action to the hash-chained audit log.
 *
 * An action is administrative when its route requires the admin role. Mutating
 * requests are recorded, successful or not, and so are reads marked
 * @AuditedRead(). The event is stored before the response leaves, so an
 * answered admin call always has its audit entry. A failure to store it is
 * logged loudly and does not turn a completed action into an error.
 *
 * Requests refused by the guards (no token, wrong role) never reach an
 * interceptor; they are in the request log and the 401/403 metrics.
 */
@Injectable()
export class AdminAuditInterceptor implements NestInterceptor {
  private readonly logger = new Logger(AdminAuditInterceptor.name);

  constructor(
    private readonly reflector: Reflector,
    private readonly audit: AdminAuditService,
  ) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (context.getType() !== 'http' || !this.isAudited(context)) return next.handle();

    const request = context.switchToHttp().getRequest<Request>();
    const response = context.switchToHttp().getResponse<Response>();

    return next.handle().pipe(
      mergeMap((value) => from(this.write(context, request, response.statusCode, 'success')).pipe(mergeMap(() => [value]))),
      catchError((error: unknown) => {
        const status = error instanceof HttpException ? error.getStatus() : 500;
        return from(this.write(context, request, status, 'failure')).pipe(mergeMap(() => throwError(() => error)));
      }),
    );
  }

  isAudited(context: ExecutionContext): boolean {
    const roles = this.reflector.getAllAndOverride<Role[] | undefined>(ROLES_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (!roles?.includes(Role.ADMIN)) return false;
    const method = context.switchToHttp().getRequest<Request>().method;
    return MUTATING.has(method) || this.reflector.get<boolean>(AUDITED_READ_KEY, context.getHandler()) === true;
  }

  private async write(
    context: ExecutionContext,
    request: Request,
    statusCode: number,
    outcome: 'success' | 'failure',
  ): Promise<void> {
    const user = (request as Request & { user?: { userId?: unknown } }).user;
    try {
      await this.audit.record({
        actor: String(user?.userId ?? 'unknown'),
        action: `${context.getClass().name}.${context.getHandler().name}`,
        method: request.method,
        path: (request.originalUrl ?? request.url ?? '').split('?')[0].slice(0, 512),
        outcome,
        statusCode,
        ip: request.ip ?? null,
        details: auditDetails({ params: request.params, query: request.query, body: request.body }),
      });
    } catch (error) {
      this.logger.error(
        `AUDIT WRITE FAILED for ${request.method} ${request.url} by ${String(user?.userId ?? 'unknown')}: ` +
          (error as Error).message,
      );
    }
  }
}
