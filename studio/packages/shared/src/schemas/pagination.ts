import { z } from 'zod';

/**
 * #534 — the ONE pagination convention for studio list endpoints. Every
 * unbounded owner-scoped list GET (`/api/secrets`, `/api/connections`,
 * `/api/pipelines`, …) shares this shape so a client learns it once and the
 * server never emits an unbounded response.
 *
 * KEYSET (cursor), not offset: studio ids are random (`nanoid`), so a page is
 * a stable slice of the total order `created_at ASC, id ASC` (id is the
 * deterministic tie-breaker — `created_at` is a millisecond int and can
 * collide). The `cursor` is an OPAQUE server-minted handle (a client never
 * builds or parses one); it names the last item of the prior page, and the
 * server returns rows strictly after it. Keyset compares VALUES, so it is
 * immune to rows inserted/deleted between pages — an offset scheme would
 * drift.
 */

/** Default page size when a client omits `?limit`. SSOT — imported, never
 * re-literalled. */
export const DEFAULT_PAGE_SIZE = 50;

/** Hard ceiling on `?limit`. A larger request is a 400 at the boundary
 * (loud), never silently clamped — an accepted request must mean what it
 * says. SSOT. The one deliberate exception is the runs list, whose ceiling is
 * `RUNS_MAX_PAGE_SIZE` (`run.ts`, #1484). */
export const MAX_PAGE_SIZE = 100;

/** `?limit=` bounded `[1, max]`, defaulting to `DEFAULT_PAGE_SIZE`. One
 *  definition, so a route with its own ceiling (`RunsPaginationQuerySchema`)
 *  cannot drift from the rules every other list follows. */
export function pageLimitSchema(max: number) {
  return z.coerce.number().int().min(1).max(max).default(DEFAULT_PAGE_SIZE);
}

/**
 * The list-endpoint query contract. `limit` is coerced from the query string
 * (`?limit=25`) and bounded `[1, MAX_PAGE_SIZE]` — out of range is a 400, not
 * a clamp. `cursor` is the opaque handle from a prior page's `nextCursor`;
 * absent means "first page". Unknown query keys are ignored (a GET query may
 * legitimately carry unrelated params), so this is intentionally NOT `.strict()`.
 */
export const PaginationQuerySchema = z.object({
  limit: pageLimitSchema(MAX_PAGE_SIZE),
  cursor: z.string().min(1).optional(),
});
export type PaginationQuery = z.infer<typeof PaginationQuerySchema>;

/** #1410 OR19 — the longest `?q=` a name search accepts. Longer is a 400:
 * no resource name a picker searches for runs past it. SSOT. */
export const MAX_NAME_SEARCH_LENGTH = 100;

/**
 * #1410 OR19 — `?q=` on the lists a picker chooses from (pipelines,
 * connections, datasets, secrets, global parameters): keep the rows whose name
 * contains it, ignoring case. Parsed beside `PaginationQuerySchema`, so the
 * filtered list pages the same way. A blank `q` (a cleared search box) is no
 * filter, not a 400.
 */
export const NameSearchQuerySchema = z.object({
  q: z
    .string()
    .trim()
    .max(MAX_NAME_SEARCH_LENGTH)
    .optional()
    .transform((q) => (q === undefined || q === '' ? undefined : q)),
});
export type NameSearchQuery = z.infer<typeof NameSearchQuerySchema>;

/**
 * The response envelope. `nextCursor` is the handle to fetch the NEXT page, or
 * `null` when this page is the last — the server sets it to `null` precisely
 * (via a fetch-one-extra probe), so an absent-`null` never manufactures a
 * false "more pages" nor hides a real one (the F13a/#473 fail-open rule).
 */
export function paginatedResponseSchema<T extends z.ZodTypeAny>(item: T) {
  return z.object({
    items: z.array(item),
    nextCursor: z.string().nullable(),
  });
}

/** The decoded shape of `paginatedResponseSchema(item)` — the FE/BE-shared
 * page type. The envelope fields (`nextCursor`) are derived from the schema via
 * `z.infer` so the type follows the Zod SSOT; only `items` is re-declared to
 * carry the caller's element type `T` (a generic function's `ReturnType` can't
 * thread `T` through, so the array element is the one hand-supplied piece). */
export type Paginated<T> = Omit<z.infer<ReturnType<typeof paginatedResponseSchema>>, 'items'> & {
  items: T[];
};
