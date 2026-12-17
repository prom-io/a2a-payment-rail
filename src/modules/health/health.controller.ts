import { Controller, Get, HttpStatus, Res, VERSION_NEUTRAL } from '@nestjs/common';
import { ApiTags, ApiOperation, ApiResponse } from '@nestjs/swagger';
import { Response } from 'express';
import { SkipAllThrottles } from '../../common/decorators/skip-throttle.decorator';
import { Public } from '../../common/decorators/public.decorator';
import { PauseScope, PauseService } from '../ops/pause.service';
import { ReadinessService } from './readiness.service';
import { APP_VERSION } from '../../version';

@ApiTags('health')
@SkipAllThrottles()
@Public()
// Probes are not part of the versioned API: /health, never /v1/health. The
// Docker HEALTHCHECK, the Kubernetes probes and load balancers call these paths.
@Controller({ path: 'health', version: VERSION_NEUTRAL })
export class HealthController {
  constructor(
    private readonly pauseService: PauseService,
    private readonly readiness: ReadinessService,
  ) {}

  @Get()
  @ApiOperation({ summary: 'Health check (liveness)' })
  @ApiResponse({ status: 200, description: 'Service is healthy' })
  check() {
    return {
      status: 'ok',
      service: 'a2a-payment-rail',
      version: APP_VERSION,
      timestamp: new Date().toISOString(),
      // A paused rail is healthy on purpose: restarting it would not help.
      paused: {
        settlement: this.pauseService.isPaused(PauseScope.SETTLEMENT),
        streaming: this.pauseService.isPaused(PauseScope.STREAMING),
      },
    };
  }

  @Get('live')
  @ApiOperation({ summary: 'Liveness probe: the process answers' })
  @ApiResponse({ status: 200, description: 'Alive' })
  live() {
    return { status: 'ok' };
  }

  @Get('ready')
  @ApiOperation({ summary: 'Readiness probe: database, migrations, RPC and signer' })
  @ApiResponse({ status: 200, description: 'Ready to take traffic' })
  @ApiResponse({ status: 503, description: 'Not ready; the failing checks are listed' })
  async ready(@Res({ passthrough: true }) res: Response) {
    const result = await this.readiness.check();
    res.status(result.ready ? HttpStatus.OK : HttpStatus.SERVICE_UNAVAILABLE);
    return { status: result.ready ? 'ready' : 'not_ready', ...result };
  }
}
