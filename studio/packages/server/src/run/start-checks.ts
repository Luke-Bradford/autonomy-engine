import { ParamResolveError, resolveRunParams, type PipelineVersion } from '@autonomy-studio/shared';
import { BadRequestError } from '../errors.js';
import { GlobalStartError, resolveRunGlobals } from './globals.js';
import type { Db } from '../repo/types.js';

/**
 * #1395 — the two pre-start checks an operator's own start shares: the editor's
 * Run and Debug, and (#1484 OR35 M4) the Monitor's Rerun. Each is a 400 naming
 * what is wrong before any run row exists, because the operator is at the form
 * that typed the value. A trigger fire does not use them: a bad fire-time value
 * surfaces as an interrupted run (`triggers.ts`).
 *
 * `resolveRunParams` is pure and never echoes a secret's value.
 */
export function refuseUnresolvableParams(
  doc: Pick<PipelineVersion, 'params'>,
  params: Record<string, unknown>,
): void {
  try {
    resolveRunParams(doc, params);
  } catch (err) {
    if (err instanceof ParamResolveError) {
      throw new BadRequestError(`the run cannot start: ${err.message}`);
    }
    throw err;
  }
}

/** The globals the version reads resolve (the fire route's GL3 pre-check). */
export function refuseUnresolvableGlobals(
  db: Db,
  ownerId: string,
  pipelineVersionId: string,
): void {
  try {
    resolveRunGlobals(db, { ownerId, pipelineVersionId });
  } catch (err) {
    if (err instanceof GlobalStartError) {
      throw new BadRequestError(`the run cannot start: ${err.message}`);
    }
    throw err;
  }
}
