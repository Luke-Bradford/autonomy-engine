import { describe, expect, it } from 'vitest';
import { catalog } from '../registry.js';
import {
  ADF_DOCS_BASE,
  adfDocsUrl,
  AGENT_TASK_ACTIVITY_TYPE,
  APPEND_VARIABLE_ACTIVITY_TYPE,
  COPY_ACTIVITY_TYPE,
  DELETE_ACTIVITY_TYPE,
  EXECUTE_PIPELINE_ACTIVITY_TYPE,
  FAIL_ACTIVITY_TYPE,
  FILTER_ACTIVITY_TYPE,
  GET_METADATA_ACTIVITY_TYPE,
  IF_ACTIVITY_TYPE,
  LLM_CALL_ACTIVITY_TYPE,
  LOOKUP_ACTIVITY_TYPE,
  SCRIPT_ACTIVITY_TYPE,
  SET_VARIABLE_ACTIVITY_TYPE,
  SWITCH_ACTIVITY_TYPE,
  WAIT_ACTIVITY_TYPE,
  WEB_ACTIVITY_TYPE,
} from '../types.js';

/**
 * #1573 S4 — each activity cites the Microsoft Learn page for its Azure Data
 * Factory counterpart (`docsUrl`), shown in the panel's `?`. `null` declares a
 * studio-only activity with no ADF page; leaving it out fails here, so a new
 * activity has to decide.
 */
describe('ADF reference per activity (#1573 S4)', () => {
  it.each([...catalog.values()].map((e) => [e.type, e] as const))(
    '%s declares its ADF page, or null for none',
    (_type, entry) => {
      expect(entry.docsUrl).not.toBeUndefined();
      if (entry.docsUrl !== null)
        expect(entry.docsUrl).toMatch(
          /^https:\/\/learn\.microsoft\.com\/azure\/data-factory\/[a-z-]+$/,
        );
    },
  );

  it('cites the ADF page for the activities ADF has', () => {
    const urls = Object.fromEntries([...catalog.values()].map((e) => [e.type, e.docsUrl]));
    expect(urls).toMatchObject({
      [COPY_ACTIVITY_TYPE]: adfDocsUrl('copy-activity-overview'),
      [LOOKUP_ACTIVITY_TYPE]: adfDocsUrl('control-flow-lookup-activity'),
      [GET_METADATA_ACTIVITY_TYPE]: adfDocsUrl('control-flow-get-metadata-activity'),
      [DELETE_ACTIVITY_TYPE]: adfDocsUrl('delete-activity'),
      [SCRIPT_ACTIVITY_TYPE]: adfDocsUrl('transform-data-using-script'),
      [WEB_ACTIVITY_TYPE]: adfDocsUrl('control-flow-web-activity'),
      [IF_ACTIVITY_TYPE]: adfDocsUrl('control-flow-if-condition-activity'),
      [SWITCH_ACTIVITY_TYPE]: adfDocsUrl('control-flow-switch-activity'),
      [FAIL_ACTIVITY_TYPE]: adfDocsUrl('control-flow-fail-activity'),
      [SET_VARIABLE_ACTIVITY_TYPE]: adfDocsUrl('control-flow-set-variable-activity'),
      [APPEND_VARIABLE_ACTIVITY_TYPE]: adfDocsUrl('control-flow-append-variable-activity'),
      [FILTER_ACTIVITY_TYPE]: adfDocsUrl('control-flow-filter-activity'),
      [WAIT_ACTIVITY_TYPE]: adfDocsUrl('control-flow-wait-activity'),
      [EXECUTE_PIPELINE_ACTIVITY_TYPE]: adfDocsUrl('control-flow-execute-pipeline-activity'),
    });
  });

  it('declares the AI activities studio-only', () => {
    expect(catalog.get(LLM_CALL_ACTIVITY_TYPE)?.docsUrl).toBeNull();
    expect(catalog.get(AGENT_TASK_ACTIVITY_TYPE)?.docsUrl).toBeNull();
  });

  it('builds a locale-neutral Learn URL', () => {
    expect(adfDocsUrl('control-flow-wait-activity')).toBe(
      `${ADF_DOCS_BASE}control-flow-wait-activity`,
    );
    expect(ADF_DOCS_BASE).toBe('https://learn.microsoft.com/azure/data-factory/');
  });
});
