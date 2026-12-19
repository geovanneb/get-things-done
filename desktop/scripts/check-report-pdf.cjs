// Run with Electron after building desktop. Only fictional input, no dashboard.
const { app } = require('electron');
const assert = require('node:assert/strict');
const { reportPdf } = require('../dist/reportPdf');
const blocks = [
  { kind: 'title', text: 'Project report' },
  { kind: 'heading', text: 'Progress' },
  { kind: 'paragraph', text: 'A first draft. <script>throw 1</script> 日本語' },
  { kind: 'bullet', text: 'Follow up with the team.' },
];
app.whenReady().then(async () => {
  const first = new AbortController();
  const pending = reportPdf(blocks, first.signal);
  await assert.rejects(reportPdf(blocks, new AbortController().signal));
  first.abort();
  await assert.rejects(pending);
  await new Promise(resolve => setTimeout(resolve, 300));
  const pdf = await reportPdf(blocks, new AbortController().signal);
  assert.ok(pdf.length > 500);
  assert.equal(pdf.toString('latin1', 0, 5), '%PDF-');
  console.log('Report generated. Cancellation and concurrent rejection passed.');
  app.exit(0);
}).catch(() => { console.error('Report check failed.'); app.exit(1); });
