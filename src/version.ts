/**
 * Release version of the rail, reported by GET /health and in the OpenAPI
 * document. Kept in step with package.json by version.spec.ts; the release
 * workflow refuses a tag that does not match either.
 */
export const APP_VERSION = '1.0.0';
