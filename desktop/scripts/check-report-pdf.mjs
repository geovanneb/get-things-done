// Run with Electron after building desktop. Only fictional input, no dashboard.
import { app } from "electron";
import assert from "node:assert/strict";
import { reportPdf } from "../dist/reportPdf.js";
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
  const duringPrint = new AbortController();
  let printed = false;
  app.once('web-contents-created', (_event, contents) => {
    const print = contents.printToPDF.bind(contents);
    contents.printToPDF = options => {
      printed = true;
      const pending = print(options);
      duringPrint.abort();
      return pending;
    };
  });
  await assert.rejects(reportPdf(blocks, duringPrint.signal));
  assert.ok(printed);
  const many = [blocks[0], { kind: 'paragraph', text: 'x'.repeat(4000) },
    ...Array.from({ length: 98 }, () => ({ kind: 'paragraph', text: '例'.repeat(94) }))];
  const large = await reportPdf(many, new AbortController().signal);
  assert.ok(large.length > 500 && large.length <= 8 * 1024 * 1024);
  const pdf = await reportPdf(blocks, new AbortController().signal);
  assert.ok(pdf.length > 500);
  assert.equal(pdf.toString('latin1', 0, 5), '%PDF-');
  console.log('Report generated. Cancellation and concurrent rejection passed.');
  app.exit(0);
}).catch(error => { console.error('Report check failed.', error.message); app.exit(1); });
