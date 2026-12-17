import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import { pptxToSlides, DEFAULT_PPTX_LIMITS, type SlidesProject } from '../src/utils/pptxSlides';
import { deck, deckParts, NS, pack, PNG } from './helpers/pptxFixture';

const sp = (id: number, xml: string, off: [number, number], ext: [number, number], body = '', extra = '') =>
  `<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="S${id}"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>`
  + `<p:spPr><a:xfrm><a:off x="${off[0]}" y="${off[1]}"/><a:ext cx="${ext[0]}" cy="${ext[1]}"/></a:xfrm>${xml}</p:spPr>${extra}`
  + (body ? `<p:txBody><a:bodyPr/><a:lstStyle/>${body}</p:txBody>` : '') + '</p:sp>';

const title = (text: string) => `<p:sp><p:nvSpPr><p:cNvPr id="2" name="Title"/><p:cNvSpPr/><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:spPr/>`
  + `<p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr lang="en-US" b="1"/><a:t>${text}</a:t></a:r></a:p></p:txBody></p:sp>`;

function convert(buffer: Buffer, limits = DEFAULT_PPTX_LIMITS): SlidesProject {
  const r = pptxToSlides(buffer, { title: 'Fixture deck', sourceName: 'fixture.pptx', now: new Date('2026-12-17T00:00:00Z'), limits });
  assert.ok(r.ok, r.ok ? '' : r.problem);
  return r.ok ? r.project : (null as never);
}

const problem = (buffer: Buffer, limits = DEFAULT_PPTX_LIMITS) => {
  const r = pptxToSlides(buffer, { title: 'T', sourceName: 'x.pptx', limits });
  return r.ok ? 'ok' : r.problem;
};

test('shapes keep their exact geometry, inherited title style, fill and text, with 1 pt = 2 px on a 16:9 deck', () => {
  const project = convert(deck([{
    tree: title('Fee overview')
      + sp(3, '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:solidFill><a:schemeClr val="accent1"/></a:solidFill>', [877824, 1417320], [2471166, 1005840],
        '<a:p><a:pPr algn="ctr"/><a:r><a:rPr sz="1400"><a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill></a:rPr><a:t>Total</a:t></a:r></a:p>'),
    notes: 'Say the total first.',
  }]));
  const html = project.files.get('project/slides/s01.html')!;
  // Title from the master placeholder: 44 pt → 88 px, theme colour tx2 → dk2, major font Calibri Light → Carlito.
  assert.match(html, /left:132px;top:57\.5px;width:1656px;height:208\.75px/);
  assert.match(html, /font-size:88px;color:#123A56;margin:0;font-family:'Carlito',Arial,sans-serif;font-weight:700/);
  assert.match(html, />Fee overview<\/p>/);
  // Box: EMU ÷ 6350.
  assert.match(html, /left:138\.24px;top:223\.2px;width:389\.16px;height:158\.4px;background:#2E75B6/);
  assert.match(html, /font-size:28px;color:#FFFFFF.*text-align:center/);
  assert.match(html, /<aside>Say the total first\.<\/aside>/);
  assert.match(html, /^<section id="s01" style="background:#FFFFFF;padding:0">/);
  const deckJson = JSON.parse(project.files.get('project/deck.json')!);
  assert.deepEqual(deckJson.order, ['s01']);
  assert.equal(deckJson.title, 'Fixture deck');
  assert.equal(deckJson.size, undefined, '16:9 needs no size');
  assert.equal(deckJson.faces.carlito.family, 'Carlito');
  assert.deepEqual(project.report.fonts, { 'Calibri Light': 'Carlito', Calibri: 'Carlito' });
});

test('a paragraph takes the style of most of its text, and runs that differ keep their own', () => {
  const project = convert(deck([{
    tree: sp(3, '', [0, 0], [6096000, 1000000],
      '<a:p><a:r><a:rPr sz="1600" b="1"/><a:t>Note: </a:t></a:r><a:r><a:rPr sz="1600"/><a:t>a much longer plain sentence follows here</a:t></a:r></a:p>'),
  }]));
  const html = project.files.get('project/slides/s01.html')!;
  assert.doesNotMatch(html, /<p style="[^"]*font-weight:700/);
  assert.match(html, /<b>Note: <\/b>a much longer/);
});

test('text, alt text and notes are escaped; external and out-of-package relationships are never followed', () => {
  const pic = (rid: string) => `<p:pic><p:nvPicPr><p:cNvPr id="5" name="P" descr="a &quot;chart&quot; &lt;img&gt;"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr>`
    + `<p:blipFill><a:blip r:embed="${rid}"/></p:blipFill><p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="635000" cy="635000"/></a:xfrm></p:spPr></p:pic>`;
  const parts = deckParts([{
    tree: sp(3, '', [0, 0], [6096000, 1000000], '<a:p><a:r><a:t>&lt;script&gt;alert(1)&lt;/script&gt; &amp; more</a:t></a:r></a:p>')
      + pic('rIdImg') + pic('rIdExt') + pic('rIdUp'),
    rels: [['rIdImg', 'image', '../media/image1.png'], ['rIdExt', 'image', 'https://example.com/x.png', 'External'], ['rIdUp', 'image', '../../../../etc/passwd']],
    notes: '&lt;b&gt;bold&lt;/b&gt;',
  }]);
  parts.set('ppt/media/image1.png', PNG);
  const project = convert(pack(parts));
  const html = project.files.get('project/slides/s01.html')!;
  assert.match(html, />&lt;script&gt;alert\(1\)&lt;\/script&gt; &amp; more</);
  assert.doesNotMatch(html, /<script/);
  assert.match(html, /alt="a &quot;chart&quot; &lt;img&gt;"/);
  assert.match(html, /<aside>&lt;b&gt;bold&lt;\/b&gt;<\/aside>/);
  // One picture, with a generated name; the other two are dropped.
  assert.equal((html.match(/<img /g) ?? []).length, 1);
  assert.deepEqual([...project.assets.keys()], ['img-01.png']);
  assert.deepEqual(project.report.images, [{ asset: 'img-01.png', placeholder: '/_blob/PENDING-img-01.png', slides: ['s01'] }]);
  assert.match(html, /src="\/_blob\/PENDING-img-01\.png"/);
});

test('a picture that is not PNG, JPEG, GIF or WebP becomes a named empty box, never an asset', () => {
  const parts = deckParts([{
    tree: `<p:pic><p:nvPicPr><p:cNvPr id="5" name="P"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr><p:blipFill><a:blip r:embed="rIdImg"/></p:blipFill>`
      + '<p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="635000" cy="635000"/></a:xfrm></p:spPr></p:pic>',
    rels: [['rIdImg', 'image', '../media/image1.svg']],
  }]);
  parts.set('ppt/media/image1.svg', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'));
  const project = convert(pack(parts));
  assert.equal(project.assets.size, 0);
  assert.doesNotMatch(project.files.get('project/slides/s01.html')!, /<img|svg/);
  assert.ok(project.report.not_converted.some((n) => n.includes('svg format')));
});

test('tables keep their column widths, row heights, merged cells and cell styles', () => {
  const cell = (text: string, attrs = '', fill = '') => `<a:tc${attrs}><a:txBody><a:bodyPr/><a:p><a:r><a:rPr sz="1100" b="1"/><a:t>${text}</a:t></a:r></a:p></a:txBody>`
    + `<a:tcPr marL="45720" marR="45720" anchor="ctr">${fill}<a:lnB w="12700"><a:solidFill><a:srgbClr val="CCCCCC"/></a:solidFill></a:lnB></a:tcPr></a:tc>`;
  const project = convert(deck([{
    tree: '<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="4" name="T"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr>'
      + '<p:xfrm><a:off x="877824" y="2624328"/><a:ext cx="7488936" cy="429768"/></p:xfrm><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/table"><a:tbl>'
      + '<a:tblGrid><a:gridCol w="2258568"/><a:gridCol w="704088"/><a:gridCol w="704088"/></a:tblGrid>'
      + `<a:tr h="214884">${cell('Item', '', '<a:solidFill><a:srgbClr val="123A56"/></a:solidFill>')}${cell('Both', ' gridSpan="2"')}${cell('', ' hMerge="1"')}</a:tr>`
      + `<a:tr h="214884">${cell('A')}${cell('1')}${cell('2')}</a:tr>`
      + '</a:tbl></a:graphicData></a:graphic></p:graphicFrame>',
  }]));
  const html = project.files.get('project/slides/s01.html')!;
  assert.match(html, /<table data-cells style="border-collapse:collapse;line-height:1\.2;width:577\.44px"><colgroup><col style="width:355\.68px"><col style="width:110\.88px"><col style="width:110\.88px"><\/colgroup>/);
  assert.match(html, /<tr style="height:33\.84px"><td style="padding:7\.2px 7\.2px 7\.2px 7\.2px;background:#123A56;border-bottom:2px solid #CCCCCC;vertical-align:middle;font-size:22px;color:#000000;font-family:'Carlito',Arial,sans-serif;font-weight:700;text-align:left">Item<\/td><td colspan="2"/);
  assert.equal((html.match(/<td/g) ?? []).length, 5, 'the merged-away cell is left out');
});

test('off-slide shapes are skipped, groups map their children, charts become a named placeholder', () => {
  const project = convert(deck([{
    tree: sp(3, '<a:solidFill><a:srgbClr val="FF0000"/></a:solidFill>', [13000000, 0], [500000, 500000])
      + '<p:grpSp><p:nvGrpSpPr><p:cNvPr id="6" name="G"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="635000" y="635000"/><a:ext cx="1270000" cy="1270000"/><a:chOff x="0" y="0"/><a:chExt cx="635000" cy="635000"/></a:xfrm></p:grpSpPr>'
      + sp(7, '<a:solidFill><a:srgbClr val="00FF00"/></a:solidFill>', [0, 0], [317500, 317500]) + '</p:grpSp>'
      + '<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="8" name="C"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr><p:xfrm><a:off x="0" y="3175000"/><a:ext cx="3175000" cy="1270000"/></p:xfrm>'
      + '<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/chart"/></a:graphic></p:graphicFrame>',
  }]));
  const html = project.files.get('project/slides/s01.html')!;
  assert.doesNotMatch(html, /#FF0000/);
  assert.match(html, /left:100px;top:100px;width:100px;height:100px;background:#00FF00/);
  assert.match(html, /\[chart from the pptx: not converted\]/);
  assert.deepEqual(project.report.not_converted, ['slide 1: a chart is shown as a placeholder box']);
});

test('a 4:3 deck keeps 1080 px high and says its size', () => {
  const project = convert(deck([{ tree: '' }], [9144000, 6858000]));
  assert.equal(project.report.canvas, '1440x1080');
  assert.equal(JSON.parse(project.files.get('project/deck.json')!).size, '4:3');
});

test('broken, encrypted, hostile and oversized decks are refused in plain words', () => {
  assert.match(problem(Buffer.from('not a zip')), /not a PowerPoint deck/);
  assert.match(problem(Buffer.concat([Buffer.from('d0cf11e0a1b11ae1', 'hex'), Buffer.alloc(64)])), /encrypted .* or in the old \.ppt format/);
  const noSlides = deckParts([{ tree: '' }]);
  noSlides.delete('ppt/slides/slide1.xml');
  assert.match(problem(pack(noSlides)), /slide 1 is missing from the file/);
  const secondMissing = deckParts([{ tree: '' }, { tree: '' }]);
  secondMissing.delete('ppt/slides/slide2.xml');
  assert.match(problem(pack(secondMissing)), /slide 2 is missing from the file/, 'never renumbered silently');
  const empty = deckParts([{ tree: '' }]);
  empty.set('ppt/presentation.xml', Buffer.from(`<?xml version="1.0"?><p:presentation ${NS}><p:sldIdLst/><p:sldSz cx="12192000" cy="6858000"/></p:presentation>`));
  assert.match(problem(pack(empty)), /it has no slides/);
  const dtd = deckParts([{ tree: '' }]);
  dtd.set('ppt/slides/slide1.xml', Buffer.from('<?xml version="1.0"?><!DOCTYPE x [<!ENTITY a "aaaa">]><p:sld/>'));
  assert.match(problem(pack(dtd)), /ppt\/slides\/slide1\.xml is not well-formed XML/);
  const many = deck(Array.from({ length: 4 }, () => ({ tree: '' })));
  assert.match(problem(many, { ...DEFAULT_PPTX_LIMITS, maxSlides: 3 }), /over 3 slides/);
  assert.match(problem(deck([{ tree: title('x'.repeat(2000)) }]), { ...DEFAULT_PPTX_LIMITS, maxOutputBytes: 1000 }), /converted deck is over/);
  assert.match(problem(deck([{ tree: '' }]), { ...DEFAULT_PPTX_LIMITS, maxMembers: 3 }), /holds over 3 files/);
});

test('the team review service converts a finished deck into its own folder and never changes the task', async (t) => {
  const dir = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), 'gtd-team-review-')));
  const previous = process.env.ESB_WORKSPACE_PATH;
  process.env.ESB_WORKSPACE_PATH = dir;
  t.after(async () => {
    if (previous === undefined) delete process.env.ESB_WORKSPACE_PATH;
    else process.env.ESB_WORKSPACE_PATH = previous;
    await fsp.rm(dir, { recursive: true, force: true });
  });
  const taskDir = path.join(dir, 'tasks', 'active', 'TASK-2026-0001');
  await fsp.mkdir(path.join(taskDir, 'deliverables'), { recursive: true });
  await fsp.writeFile(path.join(taskDir, 'deliverables', 'fee-overview-deck-en_261217.pptx'), deck([{ tree: title('Fee overview'), notes: 'n' }]));
  await fsp.writeFile(path.join(taskDir, 'deliverables', 'DEL-02_261217.md'), '# x\n');
  await fsp.writeFile(path.join(dir, 'outside.pptx'), deck([{ tree: '' }]));
  const taskMd = `---\nschema_version: '1.0'\nid: TASK-2026-0001\ntitle: Fee deck\nstatus: in_review\npriority: medium\ncreated_at: '2026-12-01T00:00:00.000Z'\nupdated_at: '2026-12-01T00:00:00.000Z'\ndeliverables:\n`
    + '  - id: DEL-01\n    status: complete\n    file_path: tasks/active/TASK-2026-0001/deliverables/fee-overview-deck-en_261217.pptx\n'
    + '  - id: DEL-02\n    status: complete\n    file_path: tasks/active/TASK-2026-0001/deliverables/DEL-02_261217.md\n'
    + '  - id: DEL-03\n    status: complete\n    file_path: outside.pptx\n'
    + '  - id: DEL-04\n    status: pending\n---\nBody\n';
  await fsp.writeFile(path.join(taskDir, 'task.md'), taskMd);

  const { teamReviewState, openTeamReview, reviewSubject } = await import('../src/services/teamReviewService');
  const status = async (p: Promise<unknown>, code: number) => {
    await assert.rejects(p, (err: { statusCode?: number }) => err.statusCode === code);
  };

  assert.deepEqual(await teamReviewState('TASK-2026-0001', 'DEL-01'), { review: null });
  assert.equal((await teamReviewState('TASK-2026-0001', 'DEL-02')).unavailable, 'Only PowerPoint decks (.pptx) can be opened for team review.');
  assert.equal((await teamReviewState('TASK-2026-0001', 'DEL-03')).unavailable, 'The deck is not in this task\'s folder.');
  assert.equal((await teamReviewState('TASK-2026-0001', 'DEL-04')).unavailable, 'The deck is not finished yet.');
  await status(teamReviewState('TASK-2026-0001', 'DEL-09'), 404);
  await status(teamReviewState('TASK-2026-0001', '../DEL-01'), 400);
  await status(openTeamReview('TASK-2026-0001', 'DEL-03'), 409);

  const now = new Date(2026, 11, 17, 10, 0, 0);
  const first = await openTeamReview('TASK-2026-0001', 'DEL-01', now);
  assert.equal(first.already, false);
  assert.equal(first.review.folder, 'tasks/active/TASK-2026-0001/brainstorm/fee-overview-deck-en_261217');
  assert.equal(first.review.status, 'converted');
  assert.equal(first.review.slides, 1);
  assert.equal(first.review.source_changed, false);
  const folder = path.join(dir, first.review.folder);
  for (const f of ['brainstorm.md', 'source/deck.pptx', 'conv/project/deck.json', 'conv/project/deck.css', 'conv/project/slides/s01.html', 'conv/report.json']) {
    assert.ok((await fsp.lstat(path.join(folder, f))).isFile(), f);
  }
  assert.equal(await fsp.readFile(path.join(taskDir, 'task.md'), 'utf-8'), taskMd, 'task.md is never changed');
  assert.deepEqual((await fsp.readdir(path.join(taskDir, 'brainstorm'))).sort(), ['fee-overview-deck-en_261217'], 'no staging left behind');

  // Asked again before Claude opened it, same deck: the same review, untouched.
  const record = path.join(folder, 'brainstorm.md');
  const recordBefore = await fsp.readFile(record, 'utf-8');
  const again = await openTeamReview('TASK-2026-0001', 'DEL-01', new Date(now.getTime() + 60_000));
  assert.equal(again.review.folder, first.review.folder);
  assert.equal(again.already, false);
  assert.equal(await fsp.readFile(record, 'utf-8'), recordBefore, 'nothing is rewritten');

  // Something Claude wrote meanwhile (the artifact, made but not marked open yet) is never lost.
  await fsp.writeFile(record, recordBefore.replace('status: converted', 'status: converted\nartifact_slug: abc-123'));
  await fsp.writeFile(path.join(folder, 'notes.md'), 'kept');
  const deckFile = path.join(taskDir, 'deliverables', 'fee-overview-deck-en_261217.pptx');
  await fsp.writeFile(deckFile, deck([{ tree: title('Fee overview, changed') }]));
  const changed = await openTeamReview('TASK-2026-0001', 'DEL-01', new Date(now.getTime() + 120_000));
  assert.equal(changed.review.round, 'fee-overview-deck-en_261217-2', 'a changed deck gets a new folder');
  assert.match(await fsp.readFile(record, 'utf-8'), /artifact_slug: abc-123/);
  assert.equal(await fsp.readFile(path.join(folder, 'notes.md'), 'utf-8'), 'kept');
  assert.equal((await teamReviewState('TASK-2026-0001', 'DEL-01')).review?.round, 'fee-overview-deck-en_261217-2', 'the newest is current');

  // Once Claude opened it, the open review is returned as it is; feedback needs the whole record.
  const record2 = path.join(taskDir, 'brainstorm', 'fee-overview-deck-en_261217-2', 'brainstorm.md');
  await fsp.writeFile(record2, (await fsp.readFile(record2, 'utf-8')).replace('status: converted', 'status: open\nartifact_url: https://claude.ai/artifact/WX1VxHswvAGYdW32'));
  const open = await openTeamReview('TASK-2026-0001', 'DEL-01');
  assert.equal(open.already, true);
  assert.equal(open.review.artifact_url, 'https://claude.ai/artifact/WX1VxHswvAGYdW32');
  assert.equal(open.review.ready_for_feedback, false, 'no artifact slug or baseline version yet');
  await fsp.writeFile(record2, (await fsp.readFile(record2, 'utf-8')).replace('status: open', 'status: open\nartifact_slug: 0f1e2d3c-4b5a-4968-8778-6a5b4c3d2e1f\nbaseline_version: v1'));
  assert.equal((await teamReviewState('TASK-2026-0001', 'DEL-01')).review?.ready_for_feedback, true);

  // A link that is not an artifact, or a slug that is not one, is not enough.
  const good = await fsp.readFile(record2, 'utf-8');
  await fsp.writeFile(record2, good.replace('https://claude.ai/artifact/WX1VxHswvAGYdW32', 'https://claude.ai/settings'));
  assert.equal((await teamReviewState('TASK-2026-0001', 'DEL-01')).review?.ready_for_feedback, false);
  await fsp.writeFile(record2, good.replace('0f1e2d3c-4b5a-4968-8778-6a5b4c3d2e1f', 'not-a-slug'));
  assert.equal((await teamReviewState('TASK-2026-0001', 'DEL-01')).review?.ready_for_feedback, false);
  await fsp.writeFile(record2, good);

  // The deck changed since: said, so feedback is not brought back blindly.
  await fsp.writeFile(deckFile, deck([{ tree: title('Fee overview v2') }]));
  assert.equal((await teamReviewState('TASK-2026-0001', 'DEL-01')).review?.source_changed, true);

  // Closed: the older round it replaced never becomes current again, even with its deck restored.
  await fsp.writeFile(record2, (await fsp.readFile(record2, 'utf-8')).replace('status: open', 'status: closed'));
  assert.equal((await teamReviewState('TASK-2026-0001', 'DEL-01')).review, null);
  await fsp.writeFile(deckFile, deck([{ tree: title('Fee overview'), notes: 'n' }]));
  const next = await openTeamReview('TASK-2026-0001', 'DEL-01', new Date(now.getTime() + 180_000));
  assert.equal(next.review.folder, 'tasks/active/TASK-2026-0001/brainstorm/fee-overview-deck-en_261217-3');

  // A look-alike record (not a team review) is never taken for one, and its folder is left alone.
  const fake = path.join(taskDir, 'brainstorm', 'notes_261217');
  await fsp.mkdir(fake);
  await fsp.writeFile(path.join(fake, 'brainstorm.md'), '---\ntask: TASK-2026-0001\ndeliverable: DEL-01\nstatus: converted\n---\n');
  await fsp.writeFile(path.join(fake, 'notes.md'), 'mine');
  assert.equal((await teamReviewState('TASK-2026-0001', 'DEL-01')).review?.round, 'fee-overview-deck-en_261217-3');
  assert.equal(await fsp.readFile(path.join(fake, 'notes.md'), 'utf-8'), 'mine');

  assert.equal(reviewSubject('Phase2 Proposal_1217.pptx', 'DEL-01'), 'phase2-proposal-1217');
  assert.equal(reviewSubject('提案.pptx', 'DEL-01'), 'del-01');
  assert.equal(reviewSubject('提案.pptx', 'D_1'), 'd-1');
  await status(teamReviewState('TASK-2026-0001', 'D1; rm'), 400);
});

test('the team review service never writes through a linked brainstorm folder', { skip: process.platform === 'win32' }, async (t) => {
  const dir = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), 'gtd-team-review-link-')));
  const elsewhere = await fsp.mkdtemp(path.join(os.tmpdir(), 'gtd-team-review-elsewhere-'));
  const previous = process.env.ESB_WORKSPACE_PATH;
  process.env.ESB_WORKSPACE_PATH = dir;
  t.after(async () => {
    if (previous === undefined) delete process.env.ESB_WORKSPACE_PATH;
    else process.env.ESB_WORKSPACE_PATH = previous;
    await fsp.rm(dir, { recursive: true, force: true });
    await fsp.rm(elsewhere, { recursive: true, force: true });
  });
  const taskDir = path.join(dir, 'tasks', 'active', 'TASK-2026-0002');
  await fsp.mkdir(path.join(taskDir, 'deliverables'), { recursive: true });
  await fsp.writeFile(path.join(taskDir, 'deliverables', 'deck.pptx'), deck([{ tree: '' }]));
  await fsp.writeFile(path.join(taskDir, 'task.md'), `---\nschema_version: '1.0'\nid: TASK-2026-0002\ntitle: Linked\nstatus: in_review\npriority: medium\ncreated_at: '2026-12-01T00:00:00.000Z'\nupdated_at: '2026-12-01T00:00:00.000Z'\ndeliverables:\n  - id: DEL-01\n    status: complete\n    file_path: tasks/active/TASK-2026-0002/deliverables/deck.pptx\n---\n`);
  await fsp.symlink(elsewhere, path.join(taskDir, 'brainstorm'));
  const { openTeamReview } = await import('../src/services/teamReviewService');
  await assert.rejects(openTeamReview('TASK-2026-0002', 'DEL-01'), /Invalid path traversal/);
  assert.deepEqual(await fsp.readdir(elsewhere), []);
});

test('two decks with the same name, converted at the same moment, get their own folders', async (t) => {
  const dir = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), 'gtd-team-review-race-')));
  const previous = process.env.ESB_WORKSPACE_PATH;
  process.env.ESB_WORKSPACE_PATH = dir;
  t.after(async () => {
    if (previous === undefined) delete process.env.ESB_WORKSPACE_PATH;
    else process.env.ESB_WORKSPACE_PATH = previous;
    await fsp.rm(dir, { recursive: true, force: true });
  });
  const taskDir = path.join(dir, 'tasks', 'active', 'TASK-2026-0003');
  for (const sub of ['a', 'b']) {
    await fsp.mkdir(path.join(taskDir, 'deliverables', sub), { recursive: true });
    await fsp.writeFile(path.join(taskDir, 'deliverables', sub, 'plan.pptx'), deck([{ tree: title(`Plan ${sub}`) }]));
  }
  await fsp.writeFile(path.join(taskDir, 'task.md'), `---\nschema_version: '1.0'\nid: TASK-2026-0003\ntitle: Plans\nstatus: in_review\npriority: medium\ncreated_at: '2026-12-01T00:00:00.000Z'\nupdated_at: '2026-12-01T00:00:00.000Z'\ndeliverables:\n`
    + '  - id: DEL-01\n    status: complete\n    file_path: tasks/active/TASK-2026-0003/deliverables/a/plan.pptx\n'
    + '  - id: DEL-02\n    status: complete\n    file_path: tasks/active/TASK-2026-0003/deliverables/b/plan.pptx\n---\n');
  const { openTeamReview } = await import('../src/services/teamReviewService');
  const now = new Date(2026, 11, 17);
  const [one, two] = await Promise.all([openTeamReview('TASK-2026-0003', 'DEL-01', now), openTeamReview('TASK-2026-0003', 'DEL-02', now)]);
  assert.notEqual(one.review.round, two.review.round);
  for (const [r, sub] of [[one, 'a'], [two, 'b']] as const) {
    const html = await fsp.readFile(path.join(dir, r.review.folder, 'conv', 'project', 'slides', 's01.html'), 'utf-8');
    assert.match(html, new RegExp(`Plan ${sub}<`));
  }
});

test('deck-wide limits stop amplification, and the report stays short', () => {
  const shapes = Array.from({ length: 30 }, (_, i) => sp(10 + i, `<a:prstGeom prst="shape${'x'.repeat(i * 20)}"/><a:solidFill><a:srgbClr val="00FF00"/></a:solidFill>`, [0, 0], [100000, 100000])).join('');
  assert.match(problem(deck([{ tree: shapes }]), { ...DEFAULT_PPTX_LIMITS, maxItemsPerSlide: 10 }), /slide 1 holds over 10 shapes/);
  assert.match(problem(deck([{ tree: shapes }, { tree: shapes }]), { ...DEFAULT_PPTX_LIMITS, maxElements: 300 }), /hold over 300 elements/);
  const many = Array.from({ length: 150 }, (_, i) => sp(10 + i, `<a:prstGeom prst="star${i}${'y'.repeat(500)}"/><a:solidFill><a:srgbClr val="00FF00"/></a:solidFill>`, [0, 0], [100000, 100000])).join('');
  const report = convert(deck([{ tree: many }])).report;
  assert.equal(report.not_converted.length, 101);
  assert.equal(report.not_converted[100], 'and 51 more differences', 'the 150 shapes and the over-24 note');
  assert.ok(report.not_converted.every((line) => line.length <= 300));
});

test('a part that is not a slide, or a relationship listed twice, stops the conversion', () => {
  const wrong = deckParts([{ tree: '' }]);
  wrong.set('ppt/slides/slide1.xml', Buffer.from('<other/>'));
  assert.match(problem(pack(wrong)), /slide 1 is damaged/);
  const twice = deckParts([{ tree: '' }, { tree: '' }]);
  twice.set('ppt/_rels/presentation.xml.rels', Buffer.from('<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
    + '<Relationship Id="rId10" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/>'
    + '<Relationship Id="rId11" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide2.xml"/>'
    + '<Relationship Id="rId11" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/></Relationships>'));
  assert.match(problem(pack(twice)), /lists the relationship rId11 twice/);
  const external = deckParts([{ tree: '' }]);
  external.set('ppt/_rels/presentation.xml.rels', Buffer.from('<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
    + '<Relationship Id="rId10" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="https://example.com" TargetMode="External"/>'
    + '<Relationship Id="rId10" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/></Relationships>'));
  assert.match(problem(pack(external)), /lists the relationship rId10 twice/, 'also when one of them is external');
  const otherType = deckParts([{ tree: '' }]);
  otherType.set('ppt/_rels/presentation.xml.rels', Buffer.from('<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
    + '<Relationship Id="rId10" Type="urn:other/slide" Target="slides/slide1.xml"/></Relationships>'));
  assert.match(problem(pack(otherType)), /slide 1 is missing from the file/);
});

test('thousands of placeholders with indexes that never match convert quickly', () => {
  const ph = (i: number) => `<p:sp><p:nvSpPr><p:cNvPr id="${i + 2}" name="B"/><p:cNvSpPr/><p:nvPr><p:ph type="body" idx="${i}"/></p:nvPr></p:nvSpPr><p:spPr/></p:sp>`;
  const parts = deckParts([{ tree: Array.from({ length: 4000 }, (_, i) => ph(4000 + i)).join('') }]);
  parts.set('ppt/slideLayouts/slideLayout1.xml', Buffer.from(`<p:sldLayout ${NS}><p:cSld><p:spTree>${Array.from({ length: 4000 }, (_, i) => ph(i)).join('')}</p:spTree></p:cSld></p:sldLayout>`));
  const started = performance.now();
  problem(pack(parts));
  assert.ok(performance.now() - started < 1000, `${Math.round(performance.now() - started)} ms`);
});

test('the element budget is exact: nothing more is parsed once it is spent', () => {
  const buffer = deck([{ tree: '' }]);
  let used = 0;
  for (let limit = 20; limit < 400; limit++) {
    if (problem(buffer, { ...DEFAULT_PPTX_LIMITS, maxElements: limit }) === 'ok') { used = limit; break; }
  }
  assert.ok(used > 0);
  assert.match(problem(buffer, { ...DEFAULT_PPTX_LIMITS, maxElements: used - 1 }), /hold over/);
});
