import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import sodium from 'libsodium-wrappers';
import {
  CATALOG_VERSION,
  type ConnectionKind,
  type NewPipelineVersion,
  type Node,
} from '@autonomy-studio/shared';
import {
  benchAzureBlob,
  benchAzureBlobConfig,
  benchS3,
  benchS3Config,
} from '../../conformance/backends.js';
import { FAKE_AZURE_BLOB_KEY, type FakeAzureBlob } from '../../conformance/fake-azure-blob.js';
import { FAKE_S3_CREDENTIALS, type FakeS3 } from '../../conformance/fake-s3.js';
import { createConnectorRegistry } from '../../connectors/registry.js';
import { createConnection } from '../../repo/connections.js';
import { createPipeline } from '../../repo/pipelines.js';
import { createPipelineVersion } from '../../repo/pipeline-versions.js';
import { armWakeup } from '../../repo/scheduled-wakeups.js';
import { createSecret } from '../../repo/secrets.js';
import { createTrigger } from '../../repo/triggers.js';
import { freshDb } from '../../repo/__tests__/helpers.js';
import type { FireContext } from '../../run/launcher.js';
import { encrypt } from '../../secrets/secrets.js';
import type { Supervisor } from '../../workers/process-supervisor.js';
import { STUB_SAVE_CATALOG } from '../../__tests__/stub-catalog.js';
import { createStorageEventService } from '../storage-event.js';
import { createAdapterFolderLister } from '../storage-event-listing.js';
import { silentLog } from './testLog.js';

/**
 * #1408 OR17 — the storage-event poll on the two OR13 object stores, through
 * the production lister (the connection's own Get metadata, its secret
 * decrypted as a run's is), against the in-process fakes that check every
 * signature. A "folder" there is a key prefix, so this is "a new object under
 * a prefix".
 */

const noopSupervisor: Supervisor = {
  spawnSupervised: () => {
    throw new Error('no subprocess in these tests');
  },
  reapAllSupervised: () => Promise.resolve(),
};

let KEY: Uint8Array;
let s3: FakeS3;
let blob: FakeAzureBlob;
let seq = 0;
beforeAll(async () => {
  await sodium.ready;
  KEY = sodium.randombytes_buf(sodium.crypto_aead_xchacha20poly1305_ietf_KEYBYTES);
  s3 = await benchS3();
  blob = await benchAzureBlob();
});
afterAll(async () => {
  await s3?.close();
  await blob?.close();
});

const OLD = new Date('2026-01-01T00:00:00Z');
const NEW = new Date('2026-06-01T00:00:00Z');

async function harness(kind: ConnectionKind, config: Record<string, unknown>, secret: string) {
  const { db } = freshDb();
  const pipeline = createPipeline(db, { ownerId: 'local', name: 'P' });
  const node: Node = { id: 'a', type: 'test_activity', config: {}, position: { x: 0, y: 0 } };
  const version: NewPipelineVersion = {
    pipelineId: pipeline.id,
    params: [],
    outputs: [],
    nodes: [node],
    edges: [],
    catalogVersion: CATALOG_VERSION,
  };
  const pipelineVersionId = createPipelineVersion(db, version, { catalog: STUB_SAVE_CATALOG }).id;
  const ref = `sec_${++seq}`;
  createSecret(db, { ref, ciphertext: await encrypt(secret, KEY) });
  const connection = createConnection(db, {
    ownerId: 'local',
    name: 'Store',
    kind,
    config,
    secretRef: ref,
  });
  const trigger = createTrigger(db, {
    ownerId: 'local',
    name: 'On arrival',
    pipelineVersionId,
    params: {},
    mode: 'storage_event',
    schedule: null,
    webhook: null,
    storageEvent: {
      connectionId: connection.id,
      folderPath: 'in',
      fileName: '*.csv',
      recursive: false,
      pollSeconds: 30,
    },
    concurrency: { policy: 'parallel', max: 10 },
    runWindows: null,
    enabled: true,
  });
  const fires: (FireContext | undefined)[] = [];
  const service = createStorageEventService({
    db,
    arm: (input) => armWakeup(db, input),
    launcher: {
      fire: (_t, fc) => {
        fires.push(fc);
        return { outcome: 'started', runId: `run_${fires.length}` };
      },
    },
    listFolder: createAdapterFolderLister({
      db,
      registry: createConnectorRegistry({ supervisor: noopSupervisor }),
      masterKey: KEY,
    }),
    log: silentLog(),
  });
  return { trigger, fires, service };
}

describe('storage event poll on s3 and azure_blob (#1408 OR17)', () => {
  it('s3: a baseline, then one fire for a new object under the prefix', async () => {
    const prefix = `se${++seq}`;
    s3.put(`${prefix}/in/old.csv`, 'old', OLD);
    s3.put(`${prefix}/in-other/x.csv`, 'x', NEW);
    const h = await harness('s3', benchS3Config(s3, prefix), FAKE_S3_CREDENTIALS.secretAccessKey);

    expect(await h.service.poll(h.trigger.id)).toEqual({ kind: 'baseline', files: 1 });
    s3.put(`${prefix}/in/a.csv`, 'id\n1\n', NEW);
    s3.put(`${prefix}/in/skip.txt`, 'no', NEW);
    expect(await h.service.poll(h.trigger.id)).toEqual({
      kind: 'polled',
      fired: ['a.csv'],
      removed: 0,
    });
    expect(h.fires[0]).toMatchObject({
      fireKind: 'storage_event',
      body: { folderPath: 'in', fileName: 'a.csv', path: 'in/a.csv', size: 5 },
    });
    expect(await h.service.poll(h.trigger.id)).toEqual({ kind: 'polled', fired: [], removed: 0 });
  });

  it('azure_blob: a baseline, then one fire for a new blob under the prefix', async () => {
    const prefix = `se${++seq}`;
    blob.put(`${prefix}/in/old.csv`, 'old', OLD);
    const h = await harness('azure_blob', benchAzureBlobConfig(blob, prefix), FAKE_AZURE_BLOB_KEY);

    expect(await h.service.poll(h.trigger.id)).toEqual({ kind: 'baseline', files: 1 });
    blob.put(`${prefix}/in/b.csv`, 'id\n2\n', NEW);
    expect(await h.service.poll(h.trigger.id)).toEqual({
      kind: 'polled',
      fired: ['b.csv'],
      removed: 0,
    });
    expect(h.fires[0]).toMatchObject({
      body: { folderPath: 'in', fileName: 'b.csv', path: 'in/b.csv', size: 5 },
    });
  });

  it('a wrong secret is a listing failure, not a fire', async () => {
    const prefix = `se${++seq}`;
    const h = await harness('s3', benchS3Config(s3, prefix), 'not-the-secret');
    expect(await h.service.poll(h.trigger.id)).toMatchObject({ kind: 'list_failed' });
    expect(h.fires).toHaveLength(0);
  });
});
