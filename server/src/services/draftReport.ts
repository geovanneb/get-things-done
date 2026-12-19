import path from 'node:path';
import { hashBytes, readOwnedFile } from './taskInventory';
import { OutputService } from './outputService';
import { withWorkspacePath } from './workspace';

export type RenderReport = (blocks: unknown, signal: AbortSignal) => Promise<Uint8Array>;
let render: RenderReport | undefined;
export function setReportRenderer(renderer?: RenderReport) { render = renderer; }

const template = 'OUT-executive-document';
// Only the exact shipped text report, never a changed template or an attached file.
const version = '1cfd3a6fe884e1bdd999c15cfad3785d83c12bec2de24e2586a5fc312ef87d39';

export async function supportsReport(ws: string, ref: string) {
  if (!render || ref !== template) return false;
  try {
    const found = await withWorkspacePath(ws, () => new OutputService().getTemplate(ref));
    const source = path.join(ws, 'outputs/templates/executive-document/output.md');
    return found.format === 'pdf' && found.path === source && hashBytes(await readOwnedFile(ws, source, 65536)) === version;
  } catch { return false; }
}

export interface ReportReceipt {
  id: string; templateVersion: string; source: string; sourceHash: string; pdfHash: string;
}

export function validReport(receipt: ReportReceipt | undefined, id: string, ref: string, bytes: Uint8Array) {
  if (!receipt || receipt.id !== id || ref !== template || receipt.templateVersion !== version
    || bytes.length > 5 * 1024 * 1024 || receipt.pdfHash !== hashBytes(bytes)
    || receipt.sourceHash !== hashBytes(Buffer.from(receipt.source))) return false;
  const data = Buffer.from(bytes);
  return data.toString('latin1', 0, 5) === '%PDF-'
    && /(?:^|[\r\n])startxref[ \t]*[\r\n]+[ \t]*\d+[ \t]*[\r\n]+[ \t]*%%EOF\s*$/.test(
      data.toString('latin1', Math.max(0, data.length - 2048)));
}

export async function renderDraftReport(id: string, ref: string, blocks: unknown, signal: AbortSignal) {
  const fail = () => new Error('Invalid report.');
  if (!render || signal.aborted || !Array.isArray(blocks) || blocks.length < 2 || blocks.length > 100) throw fail();
  let lines = 0;
  let size = 0;
  for (const [index, block] of blocks.entries()) {
    if (!block || typeof block !== 'object' || Object.keys(block).length !== 2
      || !['title', 'heading', 'paragraph', 'bullet'].includes(block.kind) || (index === 0) !== (block.kind === 'title')
      || typeof block.text !== 'string' || !block.text.trim() || block.text.length > (['title', 'heading'].includes(block.kind) ? 180 : 4000)
      || (lines += block.text.split('\n').length) > 250 || (size += Buffer.byteLength(block.text)) > 32000) throw fail();
  }
  const source = JSON.stringify(blocks);
  const bytes = await render(blocks, signal);
  const receipt = { id, source, templateVersion: version, sourceHash: hashBytes(Buffer.from(source)), pdfHash: hashBytes(bytes) };
  if (signal.aborted || !validReport(receipt, id, ref, bytes)) throw fail();
  return { bytes, receipt };
}
