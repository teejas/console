import assert from 'node:assert/strict';
import { test } from 'node:test';
import { newDiagnostics } from './diagnostic-ratchet.mjs';

const existing = { file: 'source.mjs', rule: 'TS2339', message: 'Missing field', count: 2 };
test('type ratchet accepts unchanged debt and fixes', () => {
  assert.deepEqual(newDiagnostics([existing], [existing]), []);
  assert.deepEqual(newDiagnostics([{ ...existing, count: 1 }], [existing]), []);
  assert.deepEqual(newDiagnostics([], [existing]), []);
});
test('type ratchet rejects new debt even if total error count does not increase', () => {
  for (const change of [{ file: 'new.mjs' }, { rule: 'TS1234' }, { message: 'Different error' }]) {
    const changed = { ...existing, ...change, count: 1 };
    assert.deepEqual(newDiagnostics([{ ...existing, count: 1 }, changed], [existing]), [{ ...changed, extra: 1 }]);
  }
  assert.equal(newDiagnostics([{ ...existing, count: 3 }], [existing])[0].extra, 1);
});
