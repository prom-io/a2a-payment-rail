import { Controller, Get, HttpStatus, Res } from '@nestjs/common';
import { ApiTags, ApiOperation, ApiResponse } from '@nestjs/swagger';
import { Response } from 'express';
import { SkipAllThrottles } from '../../common/decorators/skip-throttle.decorator';
import { Public } from '../../common/decorators/public.decorator';
import { PauseScope, PauseService } from '../ops/pause.service';
import { ReadinessService } from './readiness.service';

@ApiTags('health')
@SkipAllThrottles()
@Public()
@Controller('health')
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
      version: process.env.npm_package_version ?? '0.1.0',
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
