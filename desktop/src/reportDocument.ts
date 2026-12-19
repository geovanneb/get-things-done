/** The renderer accepts plain text only. Markup, style, attributes and page
 * geometry belong to this one template. No external assets or runtime scripts. */
const tags = { title: 'h1', heading: 'h2', paragraph: 'p', bullet: 'li' } as const;
const entities: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

export function reportDocument(blocks: unknown): string | null {
  if (!Array.isArray(blocks) || !blocks.length || blocks.length > 100) return null;
  let bytes = 0;
  let lines = 0;
  const body: string[] = [];
  for (const [index, block] of blocks.entries()) {
    if (!block || typeof block !== 'object' || Array.isArray(block)
      || Object.keys(block).length !== 2 || !Object.hasOwn(block, 'kind') || !Object.hasOwn(block, 'text')) return null;
    const { kind, text } = block;
    if (typeof kind !== 'string' || !Object.hasOwn(tags, kind) || (index === 0) !== (kind === 'title')
      || typeof text !== 'string' || text.length > (kind === 'title' || kind === 'heading' ? 180 : 4000)
      || !text.trim() || /[\p{Cc}\p{Zl}\p{Zp}\u202a-\u202e\u2066-\u2069]/u.test(text.replace(/\n/g, ''))
      || Buffer.from(text).toString() !== text) return null;
    bytes += Buffer.byteLength(text);
    lines += text.split('\n').length;
    if (bytes > 32000 || lines > 250) return null;
    const tag = tags[kind as keyof typeof tags];
    const escaped = text.replace(/[&<>"']/g, c => entities[c]);
    body.push('<' + tag + '>' + escaped + '</' + tag + '>');
  }
  if (body.length < 2) return null;
  return `<!doctype html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<style>
@page { size:A4; margin:20mm 19mm }
body { margin:0; color:#182739; font:11pt/16pt system-ui,sans-serif; white-space:pre-wrap; overflow-wrap:anywhere }
h1,h2 { break-after:avoid; white-space:normal; margin:0 0 10pt; color:#143d55 }
h1 { font-size:23pt; line-height:29pt; border-bottom:2pt solid #15796b; padding-bottom:12pt }
h2 { font-size:15pt; line-height:20pt; margin-top:14pt }
p,li { margin:0 0 7pt; orphans:2; widows:2 }
li { margin-left:15pt }
</style></head><body>${body.join('')}</body></html>`;
}
