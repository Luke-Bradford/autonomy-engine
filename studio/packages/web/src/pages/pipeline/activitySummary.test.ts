import { describe, expect, it } from 'vitest';
import {
  AGENT_TASK_ACTIVITY_TYPE,
  APPEND_VARIABLE_ACTIVITY_TYPE,
  catalog,
  COPY_ACTIVITY_TYPE,
  COPY_FILES_ACTIVITY_TYPE,
  EXECUTE_PIPELINE_ACTIVITY_TYPE,
  FAIL_ACTIVITY_TYPE,
  FILE_COPY_ACTIVITY_TYPE,
  FILE_DELETE_ACTIVITY_TYPE,
  DELETE_ACTIVITY_TYPE,
  FILE_LIST_ACTIVITY_TYPE,
  FILE_MOVE_ACTIVITY_TYPE,
  FILE_READ_ACTIVITY_TYPE,
  FILE_WRITE_ACTIVITY_TYPE,
  FILTER_ACTIVITY_TYPE,
  GET_METADATA_ACTIVITY_TYPE,
  IF_ACTIVITY_TYPE,
  LLM_CALL_ACTIVITY_TYPE,
  LOOKUP_ACTIVITY_TYPE,
  SCRIPT_ACTIVITY_TYPE,
  SET_VARIABLE_ACTIVITY_TYPE,
  SWITCH_ACTIVITY_TYPE,
  WAIT_ACTIVITY_TYPE,
  WEBHOOK_ACTIVITY_TYPE,
  type Node,
} from '@autonomy-studio/shared';
import { activityBadges, activitySummary } from './activitySummary';

function node(type: string, fields: Partial<Node> = {}): Node {
  return { id: 'n', type, config: {}, position: { x: 0, y: 0 }, ...fields };
}

const NAMES = new Map([
  ['ds_src', 'orders.csv'],
  ['ds_sink', 'orders table'],
]);

/**
 * One configured node per catalog type, and the line its card shows. Keyed by
 * type so the test below can hold this list to the catalog: a new activity type
 * with no summary fails here rather than drawing a blank card.
 */
const CASES: Record<string, [Node, string]> = {
  http_request: [
    node('http_request', {
      config: { url: 'https://api.example.com/v1/orders?token=abc#top', method: 'post' },
    }),
    'POST api.example.com/v1/orders',
  ],
  // #1600 OR41 C11a — Web reads as http_request does; its method defaults to GET.
  web: [
    node('web', { config: { url: 'https://user:tok@api.example.com/v1/items?k=1' } }),
    'GET api.example.com/v1/items',
  ],
  [LLM_CALL_ACTIVITY_TYPE]: [
    node(LLM_CALL_ACTIVITY_TYPE, {
      config: { prompt: 'hi', model: 'claude-opus-5-5', outputMode: 'structured' },
    }),
    'claude-opus-5-5 · structured',
  ],
  [AGENT_TASK_ACTIVITY_TYPE]: [
    node(AGENT_TASK_ACTIVITY_TYPE, { config: { task: 'Fix the build\nthen push' } }),
    'Fix the build',
  ],
  [IF_ACTIVITY_TYPE]: [
    node(IF_ACTIVITY_TYPE, { config: { condition: '${equals(params.env, "prod")}' } }),
    'if ${equals(params.env, "prod")}',
  ],
  [SWITCH_ACTIVITY_TYPE]: [
    node(SWITCH_ACTIVITY_TYPE, { config: { on: '${params.region}', cases: ['eu', 'us'] } }),
    'on ${params.region} · 2 cases',
  ],
  [FAIL_ACTIVITY_TYPE]: [node(FAIL_ACTIVITY_TYPE, { config: { message: 'no rows' } }), 'no rows'],
  [SET_VARIABLE_ACTIVITY_TYPE]: [
    node(SET_VARIABLE_ACTIVITY_TYPE, { config: { variable: 'count', value: 3 } }),
    'count = 3',
  ],
  [APPEND_VARIABLE_ACTIVITY_TYPE]: [
    node(APPEND_VARIABLE_ACTIVITY_TYPE, { config: { variable: 'seen', value: '${item}' } }),
    'seen += ${item}',
  ],
  [FILTER_ACTIVITY_TYPE]: [
    node(FILTER_ACTIVITY_TYPE, {
      config: { items: '${nodes.list.output.entries}', predicate: "${equals(item.type, 'file')}" },
    }),
    "${nodes.list.output.entries} where ${equals(item.type, 'file')}",
  ],
  [WAIT_ACTIVITY_TYPE]: [node(WAIT_ACTIVITY_TYPE, { config: { seconds: '${30}' } }), 'wait 30s'],
  [WEBHOOK_ACTIVITY_TYPE]: [
    node(WEBHOOK_ACTIVITY_TYPE, { config: { timeoutSeconds: '${3600}' } }),
    'callback · timeout 1h 00m',
  ],
  [EXECUTE_PIPELINE_ACTIVITY_TYPE]: [
    node(EXECUTE_PIPELINE_ACTIVITY_TYPE, {
      call: { pipelineVersionId: 'v1', params: {}, wait: false },
    }),
    'starts a pipeline',
  ],
  [FILE_READ_ACTIVITY_TYPE]: [
    node(FILE_READ_ACTIVITY_TYPE, { config: { path: 'in/a.csv' } }),
    'in/a.csv',
  ],
  [FILE_WRITE_ACTIVITY_TYPE]: [
    node(FILE_WRITE_ACTIVITY_TYPE, { config: { path: 'out/b.txt', content: 'x' } }),
    '→ out/b.txt',
  ],
  [FILE_COPY_ACTIVITY_TYPE]: [
    node(FILE_COPY_ACTIVITY_TYPE, { config: { source: 'in/a.csv', dest: 'archive/a.csv' } }),
    'in/a.csv → archive/a.csv',
  ],
  [FILE_MOVE_ACTIVITY_TYPE]: [
    node(FILE_MOVE_ACTIVITY_TYPE, { config: { source: 'in/a.csv', dest: 'done/a.csv' } }),
    'in/a.csv → done/a.csv',
  ],
  [FILE_DELETE_ACTIVITY_TYPE]: [
    node(FILE_DELETE_ACTIVITY_TYPE, { config: { path: 'tmp/x' } }),
    'delete tmp/x',
  ],
  [DELETE_ACTIVITY_TYPE]: [
    node(DELETE_ACTIVITY_TYPE, { config: { path: 'in', wildcard: '*.txt', recursive: true } }),
    'delete in/*.txt · subfolders',
  ],
  [FILE_LIST_ACTIVITY_TYPE]: [node(FILE_LIST_ACTIVITY_TYPE, { config: { path: 'in' } }), 'in'],
  [GET_METADATA_ACTIVITY_TYPE]: [
    node(GET_METADATA_ACTIVITY_TYPE, { config: { path: 'in', fieldList: ['exists'] } }),
    'in',
  ],
  [COPY_FILES_ACTIVITY_TYPE]: [
    node(COPY_FILES_ACTIVITY_TYPE, {
      config: { sourcePath: 'inbox', sinkFolder: 'archive', afterCopy: 'move', moveTo: 'done' },
    }),
    'inbox → archive · move source',
  ],
  [COPY_ACTIVITY_TYPE]: [
    node(COPY_ACTIVITY_TYPE, {
      config: { mode: 'overwrite' },
      datasetIds: { source: 'ds_src', sink: 'ds_sink' },
    }),
    'orders.csv → orders table · overwrite',
  ],
  [SCRIPT_ACTIVITY_TYPE]: [
    node(SCRIPT_ACTIVITY_TYPE, {
      config: {
        runAsOneTransaction: true,
        blocks: [
          { type: 'nonQuery', sql: 'delete from t' },
          { type: 'query', sql: 'select 1' },
        ],
      },
    }),
    '2 blocks · one transaction',
  ],
  [LOOKUP_ACTIVITY_TYPE]: [
    node(LOOKUP_ACTIVITY_TYPE, { datasetIds: { source: 'ds_src' } }),
    'from orders.csv',
  ],
};

describe('activitySummary', () => {
  it('has a case for every catalog type', () => {
    expect(Object.keys(CASES).sort()).toEqual([...catalog.keys()].sort());
  });

  for (const [type, [n, expected]] of Object.entries(CASES)) {
    it(`summarises ${type}`, () => {
      expect(activitySummary(n, (id) => NAMES.get(id))).toBe(expected);
    });
  }

  it('gives no line for an unconfigured node of any catalog type', () => {
    for (const type of catalog.keys()) {
      expect(
        activitySummary(node(type), () => undefined),
        type,
      ).toBeNull();
    }
  });

  it('#1600 C3a — a Copy names its Write behaviour, except the default Append', () => {
    const copy = (config: Record<string, unknown>) =>
      activitySummary(
        node(COPY_ACTIVITY_TYPE, { config, datasetIds: { source: 'ds_src', sink: 'ds_sink' } }),
        (id) => NAMES.get(id),
      );
    expect(copy({ mode: 'append' })).toBe('orders.csv → orders table');
    expect(copy({ mode: 'truncate' })).toBe('orders.csv → orders table · truncate');
    expect(copy({ mode: 'upsert' })).toBe('orders.csv → orders table · upsert');
    expect(copy({ mode: 'upsert', keyColumns: ['id', 'day'] })).toBe(
      'orders.csv → orders table · upsert on id, day',
    );
  });

  it('#1600 C12a — a Set variable reads its Operation: = for Set, += for Append', () => {
    const write = (type: string, config: Record<string, unknown>) =>
      activitySummary(
        node(type, { config: { variable: 'rows', value: 'x', ...config } }),
        () => undefined,
      );
    expect(write('set_variable', {})).toBe(write('set_variable', { operation: 'set' }));
    expect(write('set_variable', { operation: 'append' })).toBe(write('append_variable', {}));
    expect(write('set_variable', { operation: 'append' })).toContain('+=');
    expect(write('set_variable', {})).not.toContain('+=');
    expect(write('set_variable', { operation: 'prepend' })).toBeNull();
  });

  it('#1600 C12b — a Pipeline return value lists its keys', () => {
    const ret = (returnValues: unknown) =>
      activitySummary(
        node('set_variable', { config: { operation: 'return', returnValues } }),
        () => undefined,
      );
    expect(
      ret([
        { key: 'total', type: 'number', content: '1' },
        { key: 'label', type: 'null' },
      ]),
    ).toBe('return total, label');
    expect(ret([])).toBeNull();
    expect(ret('nope')).toBeNull();
  });

  it('gives no line for a type the catalog does not know', () => {
    expect(activitySummary(node('custom_thing', { config: { path: 'x' } }), () => undefined)).toBe(
      null,
    );
  });

  it('reads a spaced literal as a duration, and a bare number as written', () => {
    const spaced = node(WAIT_ACTIVITY_TYPE, { config: { seconds: '${ 90 }' } });
    expect(activitySummary(spaced, () => undefined)).toBe('wait 1m 30s');
    // Not a `${}` expression, so the save gate refuses it — never read as 30s.
    const bare = node(WAIT_ACTIVITY_TYPE, { config: { seconds: '30' } });
    expect(activitySummary(bare, () => undefined)).toBe('wait 30');
  });

  it('shows an expression as written when a duration is not a number', () => {
    const n = node(WAIT_ACTIVITY_TYPE, { config: { seconds: '${params.delay}' } });
    expect(activitySummary(n, () => undefined)).toBe('wait ${params.delay}');
  });

  it('never shows credentials written into a URL', () => {
    const n = node('http_request', { config: { url: 'https://user:tok@api.example.com/v1?k=1' } });
    expect(activitySummary(n, () => undefined)).toBe('GET api.example.com/v1');
    // An `@` in the query is not userinfo: the host survives.
    const q = node('http_request', { config: { url: 'https://host?email=a@b' } });
    expect(activitySummary(q, () => undefined)).toBe('GET host');
  });

  it('shows a dataset reference as written, and an empty value as ""', () => {
    const copy = node(COPY_ACTIVITY_TYPE, {
      datasetIds: { source: 'ds_src', sink: '${params.sink}' },
    });
    expect(activitySummary(copy, (id) => NAMES.get(id))).toBe('orders.csv → ${params.sink}');
    const set = node(SET_VARIABLE_ACTIVITY_TYPE, { config: { variable: 'v', value: '' } });
    expect(activitySummary(set, () => undefined)).toBe('v = ""');
  });

  it('defaults an http method to GET', () => {
    const n = node('http_request', { config: { url: 'http://h/p' } });
    expect(activitySummary(n, () => undefined)).toBe('GET h/p');
  });

  it('says "a dataset" for a dataset the workspace no longer lists, never its raw id', () => {
    const n = node(COPY_ACTIVITY_TYPE, { datasetIds: { source: 'gone', sink: 'ds_sink' } });
    expect(activitySummary(n, (id) => NAMES.get(id))).toBe('a dataset → orders table');
  });

  it('#1600 C1q — names an inline source: "query", or the table with its schema', () => {
    const names = (id: string) => NAMES.get(id);
    const query = node(COPY_ACTIVITY_TYPE, {
      datasetIds: { sink: 'ds_sink' },
      inlineDatasets: { source: { kind: 'query', config: { sql: 'SELECT 1' } } },
    });
    expect(activitySummary(query, names)).toBe('query → orders table');
    const table = node(LOOKUP_ACTIVITY_TYPE, {
      inlineDatasets: { source: { kind: 'table', config: { schema: 'app', table: 'orders' } } },
    });
    expect(activitySummary(table, names)).toBe('from app.orders');
    // #1600 C2b — Inline rows, too long for a card.
    const rows = node(COPY_ACTIVITY_TYPE, {
      datasetIds: { sink: 'ds_sink' },
      inlineDatasets: { source: { kind: 'inline', config: { content: '[{"id": 1}]' } } },
    });
    expect(activitySummary(rows, names)).toBe('inline rows → orders table');
  });

  it('names a structural call node by whether it waits', () => {
    const n = node('call_pipeline', { call: { pipelineVersionId: 'v', params: {}, wait: true } });
    expect(activitySummary(n, () => undefined)).toBe('runs a pipeline and waits');
  });
});

describe('#1600 OR41 C2a — a Files as-is copy of Inline content', () => {
  it('reads as the file it writes, as Write file did', () => {
    const config = { pathType: 'inline', content: 'x', sinkFolder: 'out', sinkFileName: 'b.txt' };
    expect(activitySummary(node(COPY_FILES_ACTIVITY_TYPE, { config }), () => undefined)).toBe(
      'inline → out/b.txt',
    );
  });
});

describe('#1600 OR41 C11c-2 — a Web with no Request URL', () => {
  it('reads as the Webhook it stands for', () => {
    const waits = node('web', { config: { waitForCallback: true, callbackTimeoutSeconds: 900 } });
    expect(activitySummary(waits, () => undefined)).toBe('callback · timeout 15m 00s');
    const fallback = node('web', { config: { waitForCallback: true, url: '' } });
    expect(activitySummary(fallback, () => undefined)).toBe('callback · timeout 10m 00s');
  });
});

describe('activityBadges', () => {
  it('#1600 C0c — an inactive activity leads with its mark: inactive, and the outcome it records', () => {
    expect(activityBadges(node('http_request', { state: 'inactive' }))).toEqual([
      {
        key: 'inactive',
        text: 'inactive · succeeded',
        label: 'Inactive: never runs, and records Succeeded',
      },
    ]);
    const failed = node('http_request', {
      state: 'inactive',
      onInactiveMarkAs: 'failure',
      policy: { retry: 2 },
    });
    expect(activityBadges(failed).map((b) => b.text)).toEqual(['inactive · failed', '↻ 2']);
    // A kept Mark as on an ACTIVE activity draws nothing.
    expect(activityBadges(node('http_request', { onInactiveMarkAs: 'failure' }))).toEqual([]);
  });

  it('lists retry, timeout and secure from the policy', () => {
    const n = node('http_request', {
      policy: { retry: 2, timeoutSeconds: 300, secureOutput: true },
    });
    expect(activityBadges(n)).toEqual([
      { key: 'retry', text: '↻ 2', label: 'Retries up to 2 times' },
      { key: 'timeout', text: '⏱ 5m 00s', label: 'Times out after 5m 00s' },
      { key: 'secure', text: 'secure', label: 'Secure output' },
    ]);
  });

  it('says which side is secure when both are', () => {
    const n = node('http_request', { policy: { secureInput: true, secureOutput: true } });
    expect(activityBadges(n)).toEqual([
      { key: 'secure', text: 'secure', label: 'Secure input and output' },
    ]);
  });

  it('shows no badge for retry 0 or an absent policy', () => {
    expect(activityBadges(node('http_request', { policy: { retry: 0 } }))).toEqual([]);
    expect(activityBadges(node('http_request'))).toEqual([]);
  });
});
