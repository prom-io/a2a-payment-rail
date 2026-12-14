import { CallHandler, ExecutionContext, ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { lastValueFrom, of, throwError } from 'rxjs';
import { Role } from '../../common/auth/roles.enum';
import { Roles } from '../../common/decorators/roles.decorator';
import { AdminAuditInterceptor, AuditedRead } from './admin-audit.interceptor';
import { AdminAuditService } from './admin-audit.service';

class OpsController {
  @Roles(Role.ADMIN)
  pause() {
    return undefined;
  }

  @Roles(Role.ADMIN)
  status() {
    return undefined;
  }

  @Roles(Role.ADMIN)
  @AuditedRead()
  export() {
    return undefined;
  }

  open() {
    return undefined;
  }
}

function context(handler: keyof OpsController, request: Record<string, unknown>, statusCode = 200): ExecutionContext {
  return {
    getType: () => 'http',
    getClass: () => OpsController,
    getHandler: () => OpsController.prototype[handler],
    switchToHttp: () => ({ getRequest: () => request, getResponse: () => ({ statusCode }) }),
  } as unknown as ExecutionContext;
}

function build(record = jest.fn().mockResolvedValue({})) {
  const audit = { record } as unknown as AdminAuditService;
  return { interceptor: new AdminAuditInterceptor(new Reflector(), audit), record };
}

const adminPost = {
  method: 'POST',
  originalUrl: '/admin/pause?dry=1',
  url: '/admin/pause?dry=1',
  ip: '10.1.2.3',
  params: {},
  query: { dry: '1' },
  body: { scope: 'settlement', reason: 'incident 7', signature: '0xsecret' },
  user: { userId: 'ops-1', role: 'admin' },
};
const handler = (value: unknown = { ok: true }): CallHandler => ({ handle: () => of(value) });

describe('AdminAuditInterceptor', () => {
  it('records a successful admin action before the response leaves', async () => {
    const { interceptor, record } = build();

    const result = await lastValueFrom(interceptor.intercept(context('pause', adminPost), handler({ paused: true })));

    expect(result).toEqual({ paused: true });
    expect(record).toHaveBeenCalledWith({
      actor: 'ops-1',
      action: 'OpsController.pause',
      method: 'POST',
      path: '/admin/pause',
      outcome: 'success',
      statusCode: 200,
      ip: '10.1.2.3',
      details: { query: { dry: '1' }, body: { scope: 'settlement', reason: 'incident 7', signature: '[redacted]' } },
    });
  });

  it('records a failed admin action with its status and rethrows the error', async () => {
    const { interceptor, record } = build();
    const failing: CallHandler = { handle: () => throwError(() => new ForbiddenException('nope')) };

    await expect(lastValueFrom(interceptor.intercept(context('pause', adminPost), failing))).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    expect(record).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'failure', statusCode: 403 }));
  });

  it('counts an unexpected error as a 500', async () => {
    const { interceptor, record } = build();
    const failing: CallHandler = { handle: () => throwError(() => new Error('db down')) };

    await expect(lastValueFrom(interceptor.intercept(context('pause', adminPost), failing))).rejects.toThrow('db down');
    expect(record).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'failure', statusCode: 500 }));
  });

  it('leaves admin reads alone unless they are marked', async () => {
    const { interceptor, record } = build();
    const get = { ...adminPost, method: 'GET', body: undefined };

    await lastValueFrom(interceptor.intercept(context('status', get), handler()));
    expect(record).not.toHaveBeenCalled();

    await lastValueFrom(interceptor.intercept(context('export', get), handler('ndjson')));
    expect(record).toHaveBeenCalledWith(expect.objectContaining({ action: 'OpsController.export', method: 'GET' }));
  });

  it('ignores routes that do not require the admin role', async () => {
    const { interceptor, record } = build();

    await lastValueFrom(interceptor.intercept(context('open', adminPost), handler()));

    expect(record).not.toHaveBeenCalled();
  });

  it('answers even when the audit write fails', async () => {
    const { interceptor } = build(jest.fn().mockRejectedValue(new Error('audit table locked')));

    await expect(lastValueFrom(interceptor.intercept(context('pause', adminPost), handler('done')))).resolves.toBe('done');
  });

  it('records an unknown actor rather than nothing', async () => {
    const { interceptor, record } = build();

    await lastValueFrom(interceptor.intercept(context('pause', { ...adminPost, user: undefined, ip: undefined }), handler()));

    expect(record).toHaveBeenCalledWith(expect.objectContaining({ actor: 'unknown', ip: null }));
  });
});
