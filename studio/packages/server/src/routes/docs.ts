import type { FastifyInstance } from 'fastify';
import { resolveBuildInfo } from '../build-info.js';
import { buildOpenApiSpec, type OpenApiDocument, type RegisteredRoute } from '../openapi/spec.js';
import { MANIFEST_PATH } from './version.js';

export interface DocsRoutesOptions {
  /** Every route the app registers, filled in by the app's `onRoute` hook. */
  routes: readonly RegisteredRoute[];
}

/**
 * #1412 OR21 — the OpenAPI 3.1 document, for scripts and API clients.
 *
 * Built on the first request rather than here: routes registered after this
 * plugin must be in it too, and by the first request every route is in.
 * Public like `/api/version`: it describes the API's shape, not anyone's data.
 */
export function docsRoutes(fastify: FastifyInstance, opts: DocsRoutesOptions): void {
  let spec: OpenApiDocument | undefined;

  // Reader: studio/README.md#API reference (scripts and API clients read the document)
  fastify.get('/api/docs', () => {
    spec ??= buildOpenApiSpec(opts.routes, resolveBuildInfo(MANIFEST_PATH).version);
    return spec;
  });
}
