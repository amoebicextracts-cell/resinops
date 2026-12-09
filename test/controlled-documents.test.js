import test from 'node:test';
import assert from 'node:assert/strict';

import {
  APPROVAL_SIGNATURE_MAX_AGE_MS,
  buildStoragePath,
  checkApprovalSignature,
  sanitizeFileName,
  validateApprovePayload,
  validateCreateUploadPayload,
  validateVersionActionPayload,
} from '../api/_controlled-documents.js';
import {
  approvalSignatureLabel,
  compareVersionLabels,
  draftLabelProblem,
  groupDocuments,
  nextDraftLabel,
  nextVersionLabel,
  versionSummary,
  visibleVersions,
} from '../src/lib/documentControl.js';

const DOC_ID = '3f2504e0-4f89-11d3-9a0c-0305e82c3301';
const VER_ID = '6ba7b810-9dad-11d1-80b4-00c04fd430c8';

const newVersion = {
  facilityId: 'facility-1',
  documentId: DOC_ID,
  versionLabel: '1.1',
  changelog: 'Added Step B vibratory sifter section.',
  fileName: 'GCCNY-TCOOK-1GRPR-111826-B01.pdf',
  mimeType: 'application/pdf',
  fileSize: 23181,
};
const newDocument = {
  facilityId: 'facility-1',
  newDocument: { docKey: 'GCCNY-TCOOK-1GRPR-111826-B01', title: 'Tropicana Cookies 1 g Pre-Roll', category: 'batch_record', productType: 'Pre-roll' },
  versionLabel: '1.0',
  changelog: 'Initial version.',
  fileName: 'record.pdf',
};

test('create-upload accepts a new version of an existing document', () => {
  assert.equal(validateCreateUploadPayload(newVersion), null);
});

test('create-upload accepts a brand-new document with its first version', () => {
  assert.equal(validateCreateUploadPayload(newDocument), null);
  assert.equal(validateCreateUploadPayload({ ...newDocument, newDocument: { ...newDocument.newDocument, category: 'rd_record', rdDosed: false } }), null);
});

test('every version needs a changelog', () => {
  assert.match(validateCreateUploadPayload({ ...newVersion, changelog: '   ' }), /changelog/i);
  assert.match(validateCreateUploadPayload({ ...newVersion, changelog: undefined }), /changelog/i);
  assert.match(validateCreateUploadPayload({ ...newVersion, changelog: 'x'.repeat(8001) }), /changelog/i);
});

test('version labels must be numeric dotted versions', () => {
  for (const ok of ['1', '1.0', '2.13', '1.2.3']) assert.equal(validateCreateUploadPayload({ ...newVersion, versionLabel: ok }), null, ok);
  for (const bad of ['v1', '1.', '1..2', 'final', '1.2.3.4', '']) assert.match(validateCreateUploadPayload({ ...newVersion, versionLabel: bad }), /versionLabel/, bad);
});

test('documentId and newDocument are mutually exclusive and one is required', () => {
  assert.match(validateCreateUploadPayload({ ...newVersion, newDocument: newDocument.newDocument }), /either/i);
  const { documentId, ...neither } = newVersion;
  assert.equal(documentId, DOC_ID);
  assert.match(validateCreateUploadPayload(neither), /required/i);
});

// documentId reaches the Storage path; it must be a real UUID, never a
// path-traversal-shaped string.
test('documentId must be a UUID', () => {
  assert.match(validateCreateUploadPayload({ ...newVersion, documentId: '../other-facility' }), /UUID/);
});

test('rejects unknown categories, file types, oversize files and bad dates', () => {
  assert.match(validateCreateUploadPayload({ ...newDocument, newDocument: { ...newDocument.newDocument, category: 'contract' } }), /category/);
  assert.match(validateCreateUploadPayload({ ...newVersion, mimeType: 'application/x-msdownload' }), /type/i);
  assert.match(validateCreateUploadPayload({ ...newVersion, fileSize: 26 * 1024 * 1024 }), /fileSize/);
  assert.match(validateCreateUploadPayload({ ...newVersion, effectiveDate: '11/18/2026' }), /effectiveDate/);
  assert.match(validateCreateUploadPayload({ ...newDocument, newDocument: { ...newDocument.newDocument, docKey: '../x' } }), /docKey/);
});

test('version actions need a facility and a UUID versionId', () => {
  assert.equal(validateVersionActionPayload({ facilityId: 'facility-1', versionId: VER_ID }), null);
  assert.match(validateVersionActionPayload({ facilityId: 'facility-1', versionId: 'abc' }), /versionId/);
  assert.match(validateVersionActionPayload({ versionId: VER_ID }), /facilityId/);
  assert.match(validateVersionActionPayload(null), /invalid/i);
});

test('storage paths are scoped by facility/document and file names are sanitized', () => {
  assert.equal(sanitizeFileName('../../etc/passwd'), 'etc-passwd');
  assert.equal(sanitizeFileName('Batch Record (WK 110426).pdf'), 'Batch-Record-WK-110426-.pdf');
  assert.equal(buildStoragePath('fac', DOC_ID, VER_ID, 'a b.pdf'), `fac/${DOC_ID}/${VER_ID}-a-b.pdf`);
});

test('version labels compare numerically and bump correctly', () => {
  assert.ok(compareVersionLabels('1.10', '1.9') > 0);
  assert.ok(compareVersionLabels('2', '1.9') > 0);
  assert.equal(compareVersionLabels('1.0', '1'), 0);
  assert.equal(nextVersionLabel([]), '1.0');
  assert.equal(nextVersionLabel(['1.0', '1.1']), '1.2');
  assert.equal(nextVersionLabel(['1.9', '1.10']), '1.11');
  assert.equal(nextVersionLabel(['1.3'], 'major'), '2.0');
});

test('version history hides pending uploads and lists newest first', () => {
  const versions = [
    { id: 'a', document_id: 'd', version_label: '1.0', status: 'superseded' },
    { id: 'b', document_id: 'd', version_label: '1.1', status: 'current' },
    { id: 'c', document_id: 'd', version_label: '1.2', status: 'pending' },
    { id: 'x', document_id: 'other', version_label: '9.0', status: 'current' },
  ];
  assert.deepEqual(visibleVersions(versions, 'd').map(v => v.id), ['b', 'a']);
});

test('documents group by category with search and retired filters', () => {
  const docs = [
    { id: 'd1', doc_key: 'GCCNY-TCOOK-1GRPR-111826-B01', title: 'Tropicana Cookies', category: 'batch_record', status: 'active' },
    { id: 'd2', doc_key: 'RD-UNDOSED_10mg_BlueRazDream_2026-10-09', title: 'Blue Raz Dream R&D', category: 'rd_record', status: 'active' },
    { id: 'd3', doc_key: 'OLD', title: 'Old form', category: 'form', status: 'retired' },
  ];
  const versions = [{ id: 'v1', document_id: 'd1', version_label: '1.1', status: 'current' }];
  const groups = groupDocuments(docs, versions);
  assert.deepEqual(groups.map(g => g.category), ['batch_record', 'rd_record']);
  assert.equal(groups[0].docs[0].current.id, 'v1');
  assert.equal(groupDocuments(docs, versions, { showRetired: true }).length, 3);
  assert.deepEqual(groupDocuments(docs, versions, { search: 'raz' }).map(g => g.category), ['rd_record']);
  assert.deepEqual(groupDocuments(docs, versions, { category: 'batch_record' }).map(g => g.docs.length), [1]);
});

// ---- Drafts and signed approval ----

const SIG_ID = '9b2d6e1c-1f6a-4c3e-8a7b-2d4c6e8f0a1b';
const USER_ID = '7c9e6679-7425-40de-944b-e07fc1f90ae7';
const SHA = 'ab'.repeat(32);

test('create-upload accepts asDraft only as a boolean', () => {
  assert.equal(validateCreateUploadPayload({ ...newVersion, asDraft: true }), null);
  assert.equal(validateCreateUploadPayload({ ...newVersion, asDraft: false }), null);
  assert.match(validateCreateUploadPayload({ ...newVersion, asDraft: 'yes' }), /asDraft/);
  for (const ok of ['0.1', '0.3']) assert.equal(validateCreateUploadPayload({ ...newVersion, versionLabel: ok, asDraft: true }), null, ok);
});

test('approve needs a version, a signature id and an optional valid date', () => {
  const body = { facilityId: 'facility-1', versionId: VER_ID, signatureId: SIG_ID };
  assert.equal(validateApprovePayload(body), null);
  assert.equal(validateApprovePayload({ ...body, effectiveDate: '2026-12-15' }), null);
  assert.match(validateApprovePayload({ ...body, signatureId: 'nope' }), /signatureId/);
  assert.match(validateApprovePayload({ ...body, versionId: 'nope' }), /versionId/);
  assert.match(validateApprovePayload({ ...body, effectiveDate: '12/15/2026' }), /effectiveDate/);
});

test("an approval signature must be the caller's, for this version, quoting this file, and fresh", () => {
  const now = Date.parse('2026-12-08T15:00:00Z');
  const record = {
    id: SIG_ID, facility_id: 'facility-1', signed_by: USER_ID, document_type: 'controlled_document', document_id: VER_ID,
    document_label: approvalSignatureLabel({ docKey: 'GCC-NY-PKG-VAPE-001', title: 'Vape Packaging', versionLabel: '1.0', sha256: SHA }),
    signed_at: '2026-12-08T14:58:00Z',
  };
  const ctx = { facilityId: 'facility-1', versionId: VER_ID, userId: USER_ID, sha256: SHA, now };
  assert.equal(checkApprovalSignature(record, ctx), null);
  assert.match(checkApprovalSignature(null, ctx), /not found/);
  assert.match(checkApprovalSignature({ ...record, facility_id: 'other' }, ctx), /facility/);
  assert.match(checkApprovalSignature({ ...record, document_type: 'sop' }, ctx), /different document/);
  assert.match(checkApprovalSignature({ ...record, document_id: DOC_ID }, ctx), /different document/);
  assert.match(checkApprovalSignature({ ...record, signed_by: 'someone-else' }, ctx), /signer/);
  assert.match(checkApprovalSignature(record, { ...ctx, sha256: 'cd'.repeat(32) }), /file/);
  assert.match(checkApprovalSignature(record, { ...ctx, sha256: null }), /file/);
  assert.match(checkApprovalSignature(record, { ...ctx, now: Date.parse(record.signed_at) + APPROVAL_SIGNATURE_MAX_AGE_MS + 1 }), /expired/);
});

test('the signed label quotes the full file hash', () => {
  const label = approvalSignatureLabel({ docKey: 'K', title: 'T', versionLabel: '0.3', sha256: SHA });
  assert.ok(label.includes(SHA));
  assert.ok(label.length < 500);
});

test('drafts show in the list summary and can only sit above the current version', () => {
  const versions = [
    { id: 'a', document_id: 'd', version_label: '1.0', status: 'current' },
    { id: 'b', document_id: 'd', version_label: '1.1', status: 'draft' },
    { id: 'c', document_id: 'd', version_label: '0.3', status: 'superseded' },
  ];
  const [group] = groupDocuments([{ id: 'd', doc_key: 'K', title: 'T', category: 'sop', status: 'active' }], versions);
  assert.equal(group.docs[0].draft.id, 'b');
  assert.equal(versionSummary(group.docs[0]), 'v1.0 · draft v1.1');
  assert.equal(versionSummary({ current: null, draft: { version_label: '0.3' } }), 'draft v0.3');
  assert.equal(versionSummary({}), 'v—');
  assert.equal(draftLabelProblem('1.1', versions), null);
  assert.match(draftLabelProblem('1.0', versions), /higher/);
  assert.match(draftLabelProblem('0.9', versions), /higher/);
  assert.equal(draftLabelProblem('0.3', []), null);
  assert.deepEqual(visibleVersions(versions, 'd').map(v => v.id), ['b', 'a', 'c']);
});

test('a brand-new draft starts at 0.1; later drafts take the next minor', () => {
  assert.equal(nextDraftLabel([]), '0.1');
  assert.equal(nextDraftLabel(['0.1', '0.2']), '0.3');
  assert.equal(nextDraftLabel(['1.0']), '1.1');
});
