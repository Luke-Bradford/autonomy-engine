import { z } from 'zod';
import { ApiErrorBodySchema } from '@autonomy-studio/shared';
import { API_OPERATIONS, API_TAGS, type ApiOperation, type OperationKey } from './operations.js';

/** One route as Fastify registered it. */
export interface RegisteredRoute {
  method: string;
  url: string;
}

type JsonSchema = { [key: string]: unknown };

export interface OpenApiDocument {
  openapi: '3.1.0';
  info: { title: string; version: string; description: string };
  tags: { name: string }[];
  paths: Record<string, Record<string, unknown>>;
  components: { schemas: Record<string, JsonSchema> };
}

const LOCAL_REF = /^#\/\$defs\/(.+)$/;

export function operationKey(method: string, url: string): OperationKey {
  return `${method.toUpperCase()} ${url}` as OperationKey;
}

/** `/api/runs/:id/events` → `/api/runs/{id}/events`. */
export function openApiPath(url: string): string {
  return url.replace(/:(\w+)/g, '{$1}');
}

function pathParams(url: string): string[] {
  return [...url.matchAll(/:(\w+)/g)].map((m) => m[1]!);
}

/** `POST /api/runs/:id/cancel` → `postApiRunsIdCancel`. */
function operationId(method: string, url: string): string {
  const words = url
    .split(/[^A-Za-z0-9]+/)
    .filter((w) => w !== '')
    .map((w) => w[0]!.toUpperCase() + w.slice(1));
  return method.toLowerCase() + words.join('');
}

/**
 * Converts the shared Zod schemas into one document's `components.schemas`.
 * Zod writes a recursive or reused part of a schema to that schema's own
 * `$defs` and points at it with `#/$defs/...`. In an OpenAPI document `#` means
 * the document, not the schema, so each def is lifted into the components under
 * its owner's name and every pointer is rewritten to match.
 */
class ComponentRegistry {
  readonly schemas: Record<string, JsonSchema> = {};
  private readonly names = {
    input: new Map<z.ZodType, string>(),
    output: new Map<z.ZodType, string>(),
  };

  /** The schema as a component named `key`, or its earlier name if it is already in. */
  ref(schema: z.ZodType, key: string, io: 'input' | 'output'): JsonSchema {
    const known = this.names[io].get(schema);
    if (known !== undefined) return { $ref: `#/components/schemas/${known}` };
    this.names[io].set(schema, key);
    const raw = z.toJSONSchema(schema, { io, unrepresentable: 'any' }) as JsonSchema;
    const { $defs, ...root } = raw;
    delete root.$schema;
    const defs = ($defs ?? {}) as Record<string, JsonSchema>;
    const rewrite = (node: unknown): unknown => {
      if (Array.isArray(node)) return node.map(rewrite);
      if (node === null || typeof node !== 'object') return node;
      const out: JsonSchema = {};
      for (const [k, v] of Object.entries(node)) {
        if (k === '$ref' && typeof v === 'string') {
          const local = LOCAL_REF.exec(v);
          out[k] =
            v === '#'
              ? `#/components/schemas/${key}`
              : local
                ? `#/components/schemas/${key}_${local[1]}`
                : v;
        } else {
          out[k] = rewrite(v);
        }
      }
      return out;
    };
    for (const [defName, def] of Object.entries(defs)) {
      this.schemas[`${key}_${defName}`] = rewrite(def) as JsonSchema;
    }
    this.schemas[key] = rewrite(root) as JsonSchema;
    return { $ref: `#/components/schemas/${key}` };
  }

  /** A query object, flattened to one schema per property. */
  queryProperties(schema: z.ZodObject): { name: string; required: boolean; schema: JsonSchema }[] {
    const json = z.toJSONSchema(schema, { io: 'input', unrepresentable: 'any' }) as {
      properties?: Record<string, JsonSchema>;
      required?: string[];
    };
    return Object.entries(json.properties ?? {}).map(([name, prop]) => ({
      name,
      required: json.required?.includes(name) ?? false,
      schema: prop,
    }));
  }
}

function successResponse(op: ApiOperation, ref: JsonSchema | undefined): [string, unknown] {
  const kind = op.responseKind ?? 'json';
  const status = String(op.status ?? (kind === 'empty' ? 204 : 200));
  switch (kind) {
    case 'empty':
      return [status, { description: 'Done; no body.' }];
    case 'csv':
      return [
        status,
        { description: 'CSV.', content: { 'text/csv': { schema: { type: 'string' } } } },
      ];
    case 'download':
      return [
        status,
        {
          description: 'A file to save, sent as an attachment.',
          content: { 'application/json': {} },
        },
      ];
    case 'websocket':
      return ['101', { description: 'Switches to a WebSocket that streams the run’s events.' }];
    case 'json':
      return [
        status,
        { description: 'JSON.', content: { 'application/json': ref ? { schema: ref } : {} } },
      ];
  }
}

/**
 * #1412 OR21 — the OpenAPI 3.1 document for the routes this server actually
 * registered. A route with no entry in `API_OPERATIONS` still appears, marked
 * undocumented, so the document never hides a route; the test refuses that state.
 */
export function buildOpenApiSpec(
  routes: readonly RegisteredRoute[],
  version: string,
): OpenApiDocument {
  const components = new ComponentRegistry();
  const errorResponse = {
    description: 'An error, with a code and a message a person can read.',
    content: {
      'application/json': { schema: components.ref(ApiErrorBodySchema, 'ApiError', 'output') },
    },
  };

  const paths: OpenApiDocument['paths'] = {};
  const sorted = [...routes].sort((a, b) =>
    a.url === b.url ? a.method.localeCompare(b.method) : a.url.localeCompare(b.url),
  );
  for (const { method, url } of sorted) {
    const key = operationKey(method, url);
    const op: ApiOperation = API_OPERATIONS[key] ?? { summary: 'Undocumented', tag: 'Operations' };
    const id = operationId(method, url);
    const parameters: unknown[] = pathParams(url).map((name) => ({
      name,
      in: 'path',
      required: true,
      schema: { type: 'string' },
    }));
    if (op.query) {
      for (const p of components.queryProperties(op.query)) {
        parameters.push({ name: p.name, in: 'query', required: p.required, schema: p.schema });
      }
    }
    const responseRef = op.response
      ? components.ref(op.response, `${id}Response`, 'output')
      : undefined;
    const [status, success] = successResponse(op, responseRef);
    const operation: Record<string, unknown> = {
      operationId: id,
      summary: op.summary,
      tags: [op.tag],
      ...(parameters.length > 0 ? { parameters } : {}),
      ...(op.body
        ? {
            requestBody: {
              required: true,
              content: {
                'application/json': { schema: components.ref(op.body, `${id}Body`, 'input') },
              },
            },
          }
        : {}),
      responses: { [status]: success, default: errorResponse },
    };
    (paths[openApiPath(url)] ??= {})[method.toLowerCase()] = operation;
  }

  return {
    openapi: '3.1.0',
    info: {
      title: 'Autonomy Studio API',
      version,
      description:
        'Generated from the Zod schemas the server validates with. Every route answers JSON unless marked otherwise.',
    },
    tags: API_TAGS.map((name) => ({ name })),
    paths,
    components: { schemas: components.schemas },
  };
}
