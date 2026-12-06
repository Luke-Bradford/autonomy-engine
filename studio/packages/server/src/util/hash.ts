import { createHash, createHmac, randomBytes } from 'node:crypto';

/**
 * `sha256(input)` as lowercase hex. The single SSOT for a content fingerprint,
 * reused by the external-wait token at-rest handle (`hashExternalWaitToken`) and
 * the #2 L9 LLM prompt/completion capture (`buildCapture`).
 *
 * NOTE: this is a plain (unsalted) fingerprint, so a short or low-entropy input
 * is a brute-forceable oracle. Do NOT use it for content that lands in the run
 * log; use `fingerprintHex` (keyed) for that.
 */
export function sha256Hex(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex');
}

/**
 * #605 — the key behind `fingerprintHex`. Starts as a per-process random key, so
 * a caller that never installs one still gets a keyed hash (fail-closed), just
 * not one that is stable across restarts. `buildApp` installs the stable one.
 */
let fingerprintKey: Buffer = randomBytes(32);

/**
 * Install the fingerprint key, derived from the server master key under its own
 * domain label so the key that encrypts secrets and signs wait tokens is never
 * used directly. The derived key is held in memory only and never logged.
 */
export function setFingerprintKey(masterKey: Uint8Array): void {
  fingerprintKey = createHmac('sha256', masterKey)
    .update('autonomy:content-fingerprint:v1')
    .digest();
}

/**
 * `HMAC-SHA256(fingerprintKey, input)` as lowercase hex: the content fingerprint
 * the run log stores (`activity.captured` `contentHash`, `activity.toolCalled`
 * `argsHash`/`resultHash`). Identical content gives an identical hash within one
 * key, so drift detection still works, but without the server secret a hash
 * cannot be checked against a guessed prompt, which closes the oracle that a
 * plain `sha256Hex` leaves open. The run log is immutable, so the hash has to be
 * safe the moment it is written.
 */
export function fingerprintHex(input: string): string {
  return createHmac('sha256', fingerprintKey).update(input, 'utf8').digest('hex');
}
