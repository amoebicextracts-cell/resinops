import test from 'node:test';
import assert from 'node:assert/strict';

import { transformForDb, transformFromDb } from '../src/lib/dbTransforms.js';

// Regression test for a bug where GMPHub.jsx builds tier field keys by
// string concatenation (tier + "Id" / tier + "At"), which for the
// "qc_head" tier produces "qc_headId"/"qc_headAt" (not fully camelCase,
// since the tier id itself contains an underscore). FIELD_OVERRIDES had
// been keyed on "qcHeadId"/"qcHeadAt" instead, so transformForDb's
// allowlist silently dropped both fields on every save -- QC Head
// sign-offs never persisted, with no error surfaced anywhere.
test('transformForDb persists all four gmp_signoffs tier id/at pairs', () => {
  const record = {
    batchType: 'production',
    batchId: 'batch-1',
    stepName: 'QC / Testing',
    workerId: 'emp-1', workerAt: '2026-01-01T00:00:00.000Z',
    supervisorId: 'emp-2', supervisorAt: '2026-01-01T00:00:00.000Z',
    managerId: 'emp-3', managerAt: '2026-01-01T00:00:00.000Z',
    qc_headId: 'emp-4', qc_headAt: '2026-01-01T00:00:00.000Z',
  };
  const result = transformForDb('gmp_signoffs', record);
  assert.equal(result.worker_id, 'emp-1');
  assert.equal(result.worker_at, '2026-01-01T00:00:00.000Z');
  assert.equal(result.supervisor_id, 'emp-2');
  assert.equal(result.manager_id, 'emp-3');
  assert.equal(result.qc_head_id, 'emp-4');
  assert.equal(result.qc_head_at, '2026-01-01T00:00:00.000Z');
});

// Regression test: the Equipment form's "No scheduled PM" option is the
// string 'none', but pm_interval_days is an integer column, so saving it
// failed with 'invalid input syntax for type integer: "none"'.
test('transformForDb stores "No scheduled PM" as NULL and keeps real intervals', () => {
  assert.equal(transformForDb('equipment', { name: 'Scale', pmFreqDays: 'none' }).pm_interval_days, null);
  assert.equal(transformForDb('equipment', { name: 'Scale', pmFreqDays: '365' }).pm_interval_days, '365');
  // Only that column: 'none' elsewhere is ordinary text.
  assert.equal(transformForDb('equipment', { name: 'Scale', notes: 'none' }).notes, 'none');
});

test('changing a loaded equipment record to or from "No scheduled PM" survives the save', () => {
  const loaded = transformFromDb('equipment', { id: 'eq-1', name: 'Scale', pm_interval_days: 90 });
  assert.equal(transformForDb('equipment', { ...loaded, pmFreqDays: 'none' }).pm_interval_days, null);
  const unscheduled = transformFromDb('equipment', { id: 'eq-1', name: 'Scale', pm_interval_days: null });
  assert.equal(transformForDb('equipment', { ...unscheduled, pmFreqDays: '365' }).pm_interval_days, '365');
});
