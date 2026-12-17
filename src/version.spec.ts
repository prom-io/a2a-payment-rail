import { readFileSync } from 'fs';
import { join } from 'path';
import { APP_VERSION } from './version';

const ROOT = join(__dirname, '..');
const json = (file: string) => JSON.parse(readFileSync(join(ROOT, file), 'utf8'));

describe('release version', () => {
  it('matches package.json and both version fields of the lock file', () => {
    const lock = json('package-lock.json');

    expect(json('package.json').version).toBe(APP_VERSION);
    expect(lock.version).toBe(APP_VERSION);
    expect(lock.packages[''].version).toBe(APP_VERSION);
  });

  it('is a plain semantic version', () => {
    expect(APP_VERSION).toMatch(/^\d+\.\d+\.\d+$/);
  });

  it('has an entry in the changelog', () => {
    expect(readFileSync(join(ROOT, 'CHANGELOG.md'), 'utf8')).toContain(`## [${APP_VERSION}]`);
  });
});
