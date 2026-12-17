import { VERSION_NEUTRAL } from '@nestjs/common';
import { PATH_METADATA, VERSION_METADATA } from '@nestjs/common/constants';
import { MetricsController } from '../metrics/metrics.controller';
import { HealthController } from './health.controller';

/**
 * main.ts turns on URI versioning with default version 1, which moves every
 * route under /v1. Probes and scrapes must stay where the Docker HEALTHCHECK,
 * the Kubernetes manifests and the Prometheus config look for them.
 */
describe('unversioned operational routes', () => {
  it.each([
    [HealthController, 'health'],
    [MetricsController, 'metrics'],
  ])('%p is served without a version prefix', (controller, path) => {
    expect(Reflect.getMetadata(PATH_METADATA, controller)).toBe(path);
    expect(Reflect.getMetadata(VERSION_METADATA, controller)).toBe(VERSION_NEUTRAL);
  });
});
