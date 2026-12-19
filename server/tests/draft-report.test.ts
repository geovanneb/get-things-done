import assert from 'node:assert/strict';
import test from 'node:test';
import { renderDraftReport, setReportRenderer, validReport } from '../src/services/draftReport';

const ref = 'OUT-executive-document';
const id = 'DEL-01';
const title = { kind: 'title', text: 'Report' };
const body = { kind: 'paragraph', text: 'A fictional paragraph.' };
const source = [title, body];
const file = Buffer.from('%PDF-1.7\nfixture\nstartxref\n1\n%%EOF\n');

test('a renderer receipt is bound to exactly one row, source, template version and file', async t => {
  setReportRenderer(async () => file);
  t.after(() => setReportRenderer(undefined));
  const { receipt } = await renderDraftReport(id, ref, source, new AbortController().signal);
  assert.ok(validReport(receipt, id, ref, file));
  assert.ok(!validReport(receipt, 'DEL-02', ref, file));
  assert.ok(!validReport(receipt, id, 'other', file));
  assert.ok(!validReport({ ...receipt, templateVersion: 'old' }, id, ref, file));
  assert.ok(!validReport({ ...receipt, source: '[]' }, id, ref, file));
  assert.ok(!validReport(receipt, id, ref, Buffer.from(file.toString().replace('fixture', 'changed'))));
});

test('invalid blocks, cancellation, absent renderer and malformed output fail closed', async t => {
  t.after(() => setReportRenderer(undefined));
  const controller = new AbortController();
  const make = (blocks: unknown) => renderDraftReport(id, ref, blocks, controller.signal);
  await assert.rejects(make(source));
  let calls = 0;
  setReportRenderer(async () => { calls++; return file; });
  for (const blocks of ['<html>', [title], [body, title], [title, { ...body, style: 'custom' }],
    [title, ...Array(100).fill(body)], [title, { ...body, text: 'a'.repeat(4001) }]]) await assert.rejects(make(blocks));
  assert.equal(calls, 0);
  for (const value of ['%PDF-', '%PDF-1.7\n%%EOF', 'not pdf\nstartxref\n1\n%%EOF']) {
    setReportRenderer(async () => Buffer.from(value));
    await assert.rejects(make(source));
  }
  setReportRenderer(async () => { controller.abort(); return file; });
  await assert.rejects(make(source));
});
