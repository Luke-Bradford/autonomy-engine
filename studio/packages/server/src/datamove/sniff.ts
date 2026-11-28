import { close, fstat, read } from 'node:fs';
import { promisify } from 'node:util';
import {
  sniffDelimitedText,
  type DatasetSniffResult,
  type DelimitedEncoding,
} from '@autonomy-studio/shared';
import { confineFsPath, openConfinedFd } from '../connectors/confine.js';
import { SNIFF_BYTE_CAP } from '../limits.js';

export interface SniffFileArgs {
  /** The connection's kind and stored config; an `fs` connection holds no secret. */
  readonly connection: { readonly kind: string; readonly config: unknown };
  /** The path exactly as the author pasted it. */
  readonly path: string;
}

const fstatFd = promisify(fstat);
const readFd = promisify(read);
const closeFd = promisify(close);

const refuse = (error: string): DatasetSniffResult => ({ ok: false, error });

/**
 * #1478 OR30 — the format a file's first bytes suggest, for the Source tab's
 * pasted path. NEVER throws: every way it fails is an authoring condition.
 *
 * SECURITY. The path is confined against the connection's own `roots` and
 * opened `O_NOFOLLOW` (`confineFsPath` → `openConfinedFd`), `/sheets`' gate, so
 * it reaches nothing the connection could not already read. It reads at most
 * `SNIFF_BYTE_CAP` bytes once and answers only the format, never the content.
 */
export async function sniffFileForConnection(args: SniffFileArgs): Promise<DatasetSniffResult> {
  if (args.connection.kind !== 'fs') {
    return refuse(
      `a file is read through an fs connection; this one is a '${args.connection.kind}' connection`,
    );
  }
  const confined = await confineFsPath(args.connection.config, args.path);
  if (!confined.ok) return refuse(confined.error);

  let opened: Awaited<ReturnType<typeof openConfinedFd>>;
  try {
    opened = await openConfinedFd(confined.path);
  } catch {
    // The errno is not echoed, as `/sheets` does not: `confineFsPath`'s rule.
    return refuse(`'${args.path}' could not be opened`);
  }
  if (!opened.ok) return refuse(opened.error);

  let bytes: Uint8Array;
  let complete: boolean;
  try {
    const { size } = await fstatFd(opened.fd);
    const buffer = Buffer.alloc(Math.min(size, SNIFF_BYTE_CAP));
    const { bytesRead } = await readFd(opened.fd, buffer, 0, buffer.length, 0);
    bytes = buffer.subarray(0, bytesRead);
    complete = bytesRead >= size;
  } catch {
    return refuse(`'${args.path}' could not be read`);
  } finally {
    await closeFd(opened.fd).catch(() => undefined);
  }

  if (bytes[0] === 0x1f && bytes[1] === 0x8b) {
    return refuse(
      'the file is gzip-compressed, so its format cannot be read from its bytes; fill the options in',
    );
  }
  if (bytes.length === 0) return refuse(`'${args.path}' is empty`);
  return { ok: true, format: sniffDelimitedBytes(bytes, complete) };
}

/** What `/sniff` answers: the text's format and the encoding it was read in. */
export type DelimitedSniff = Extract<DatasetSniffResult, { ok: true }>['format'];

/**
 * #1478 — a file's first bytes as a delimited format. The encoding is decoding's
 * (the reader's, so the server's): a byte-order mark names it, otherwise bytes
 * that are valid UTF-8 are UTF-8, and anything else is Windows-1252, which maps
 * every byte. The text half is `sniffDelimitedText`. Pure; never throws.
 *
 * @param complete whether `bytes` is the whole file. When it is not, a character
 *   the cut split in two is held back rather than read as invalid.
 */
export function sniffDelimitedBytes(bytes: Uint8Array, complete: boolean): DelimitedSniff {
  const { encoding, text } = decodeSample(bytes, complete);
  return { ...sniffDelimitedText(text, complete), encoding };
}

function decodeSample(
  bytes: Uint8Array,
  complete: boolean,
): { encoding: DelimitedEncoding; text: string } {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) {
    return { encoding: 'utf-16le', text: new TextDecoder('utf-16le').decode(bytes.subarray(2)) };
  }
  if (bytes[0] === 0xfe && bytes[1] === 0xff) {
    return { encoding: 'utf-16be', text: new TextDecoder('utf-16be').decode(bytes.subarray(2)) };
  }
  const body =
    bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? bytes.subarray(3) : bytes;
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(body, { stream: !complete });
    return { encoding: 'utf-8', text };
  } catch {
    return { encoding: 'windows-1252', text: new TextDecoder('windows-1252').decode(body) };
  }
}
