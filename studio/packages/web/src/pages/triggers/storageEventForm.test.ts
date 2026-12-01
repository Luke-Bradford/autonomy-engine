import { describe, expect, it } from 'vitest';
import { blankStorageEventForm, formToStorageEvent, storageEventToForm } from './storageEventForm';
import { modeOptions } from './triggerFormState';

// #1408 OR17 — the storage-event watch editor's pure half.
describe('formToStorageEvent', () => {
  it('reads no connection and no folder as NO watch', () => {
    expect(formToStorageEvent(blankStorageEventForm())).toEqual({ ok: true, storageEvent: null });
  });

  it('builds the watch, trimming the folder and filling the default file name', () => {
    const converted = formToStorageEvent({
      ...blankStorageEventForm(),
      connectionId: 'conn_1',
      folderPath: '  inbox ',
      fileName: ' ',
      pollSeconds: '30',
    });
    expect(converted).toEqual({
      ok: true,
      storageEvent: {
        connectionId: 'conn_1',
        folderPath: 'inbox',
        fileName: '*',
        recursive: false,
        pollSeconds: 30,
      },
    });
  });

  it('refuses half a watch on the empty control', () => {
    const noFolder = formToStorageEvent({ ...blankStorageEventForm(), connectionId: 'conn_1' });
    expect(noFolder.ok).toBe(false);
    if (!noFolder.ok) expect(Object.keys(noFolder.fields)).toEqual(['folderPath']);

    const noConnection = formToStorageEvent({ ...blankStorageEventForm(), folderPath: 'inbox' });
    expect(noConnection.ok).toBe(false);
    if (!noConnection.ok) expect(Object.keys(noConnection.fields)).toEqual(['connectionId']);
  });

  it('refuses a poll interval the server would, on its own control', () => {
    const base = { ...blankStorageEventForm(), connectionId: 'conn_1', folderPath: 'inbox' };
    for (const pollSeconds of ['5', '1.5', 'soon']) {
      const converted = formToStorageEvent({ ...base, pollSeconds });
      expect(converted.ok).toBe(false);
      if (!converted.ok) expect(Object.keys(converted.fields)).toEqual(['pollSeconds']);
    }
  });

  it('refuses a folder separator in the file name, on its own control', () => {
    const converted = formToStorageEvent({
      ...blankStorageEventForm(),
      connectionId: 'conn_1',
      folderPath: 'inbox',
      fileName: 'sub/*.csv',
    });
    expect(converted.ok).toBe(false);
    if (!converted.ok) expect(Object.keys(converted.fields)).toEqual(['fileName']);
  });

  it('round-trips a stored watch', () => {
    const stored = {
      connectionId: 'conn_1',
      folderPath: 'inbox',
      fileName: '*.csv',
      recursive: true,
      pollSeconds: 120,
    };
    expect(formToStorageEvent(storageEventToForm(stored))).toEqual({
      ok: true,
      storageEvent: stored,
    });
  });
});

describe('modeOptions', () => {
  it('offers no continuous to a trigger in any other mode', () => {
    expect(modeOptions('manual')).not.toContain('continuous');
    expect(modeOptions('storage_event')).toContain('storage_event');
  });

  it('keeps continuous for a trigger that already has it', () => {
    expect(modeOptions('continuous')).toContain('continuous');
  });
});
