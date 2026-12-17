import { buildZip } from '../../src/utils/zip';

/**
 * A small, made-up PowerPoint package for tests: one theme, master, layout, and as many slides as asked, each with
 * the given shape tree XML. Parts can be replaced or added to test damaged or hostile packages.
 */

export const NS = 'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';
const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const PKG = 'http://schemas.openxmlformats.org/package/2006/relationships';

const rels = (items: [string, string, string, string?][]) =>
  `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="${PKG}">${items.map(([id, type, target, mode]) =>
    `<Relationship Id="${id}" Type="${REL}/${type}" Target="${target}"${mode ? ` TargetMode="${mode}"` : ''}/>`).join('')}</Relationships>`;

const theme = `<?xml version="1.0" encoding="UTF-8"?><a:theme ${NS} name="T"><a:themeElements>
<a:clrScheme name="C"><a:dk1><a:sysClr val="windowText" lastClr="000000"/></a:dk1><a:lt1><a:srgbClr val="FFFFFF"/></a:lt1>
<a:dk2><a:srgbClr val="123A56"/></a:dk2><a:lt2><a:srgbClr val="EEEEEE"/></a:lt2><a:accent1><a:srgbClr val="2E75B6"/></a:accent1></a:clrScheme>
<a:fontScheme name="F"><a:majorFont><a:latin typeface="Calibri Light"/><a:ea typeface=""/></a:majorFont><a:minorFont><a:latin typeface="Calibri"/><a:ea typeface="Yu Gothic"/></a:minorFont></a:fontScheme>
</a:themeElements></a:theme>`;

const master = `<?xml version="1.0" encoding="UTF-8"?><p:sldMaster ${NS}><p:cSld><p:bg><p:bgPr><a:solidFill><a:schemeClr val="bg1"/></a:solidFill></p:bgPr></p:bg><p:spTree>
<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>
<p:sp><p:nvSpPr><p:cNvPr id="2" name="Title"/><p:cNvSpPr/><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr>
<p:spPr><a:xfrm><a:off x="838200" y="365125"/><a:ext cx="10515600" cy="1325563"/></a:xfrm></p:spPr></p:sp>
</p:spTree></p:cSld><p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1"/>
<p:txStyles><p:titleStyle><a:lvl1pPr><a:defRPr sz="4400"><a:solidFill><a:schemeClr val="tx2"/></a:solidFill><a:latin typeface="+mj-lt"/></a:defRPr></a:lvl1pPr></p:titleStyle>
<p:bodyStyle><a:lvl1pPr><a:defRPr sz="2800"/></a:lvl1pPr></p:bodyStyle><p:otherStyle><a:lvl1pPr><a:defRPr sz="1800"/></a:lvl1pPr></p:otherStyle></p:txStyles></p:sldMaster>`;

const layout = `<?xml version="1.0" encoding="UTF-8"?><p:sldLayout ${NS}><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/></p:spTree></p:cSld></p:sldLayout>`;

export const slide = (tree: string) => `<?xml version="1.0" encoding="UTF-8"?><p:sld ${NS}><p:cSld><p:spTree>
<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>${tree}</p:spTree></p:cSld></p:sld>`;

export const notesSlide = (text: string) => `<?xml version="1.0" encoding="UTF-8"?><p:notes ${NS}><p:cSld><p:spTree>
<p:sp><p:nvSpPr><p:cNvPr id="2" name="Notes"/><p:cNvSpPr/><p:nvPr><p:ph type="body" idx="1"/></p:nvPr></p:nvSpPr><p:spPr/>
<p:txBody><a:bodyPr/><a:p><a:r><a:t>${text}</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:notes>`;

/** A one-pixel PNG's signature and header: enough for the converter's picture check. */
export const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489', 'hex');

export interface FixtureSlide {
  tree: string;
  /** Extra relationships of the slide, beyond its layout (and notes, when given). */
  rels?: [string, string, string, string?][];
  notes?: string;
}

/** The parts of a deck, by package name. */
export function deckParts(slides: FixtureSlide[], size: [number, number] = [12192000, 6858000]): Map<string, Buffer> {
  const parts = new Map<string, string | Buffer>();
  parts.set('[Content_Types].xml', '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>');
  parts.set('ppt/presentation.xml', `<?xml version="1.0" encoding="UTF-8"?><p:presentation ${NS}><p:sldIdLst>${slides.map((_, i) => `<p:sldId id="${256 + i}" r:id="rId${i + 10}"/>`).join('')}</p:sldIdLst><p:sldSz cx="${size[0]}" cy="${size[1]}"/></p:presentation>`);
  parts.set('ppt/_rels/presentation.xml.rels', rels(slides.map((_, i) => [`rId${i + 10}`, 'slide', `slides/slide${i + 1}.xml`])));
  parts.set('ppt/theme/theme1.xml', theme);
  parts.set('ppt/slideMasters/slideMaster1.xml', master);
  parts.set('ppt/slideMasters/_rels/slideMaster1.xml.rels', rels([['rId1', 'theme', '../theme/theme1.xml']]));
  parts.set('ppt/slideLayouts/slideLayout1.xml', layout);
  parts.set('ppt/slideLayouts/_rels/slideLayout1.xml.rels', rels([['rId1', 'slideMaster', '../slideMasters/slideMaster1.xml']]));
  slides.forEach((s, i) => {
    const n = i + 1;
    parts.set(`ppt/slides/slide${n}.xml`, slide(s.tree));
    const own: [string, string, string, string?][] = [['rId1', 'slideLayout', '../slideLayouts/slideLayout1.xml'], ...(s.rels ?? [])];
    if (s.notes !== undefined) {
      own.push(['rIdN', 'notesSlide', `../notesSlides/notesSlide${n}.xml`]);
      parts.set(`ppt/notesSlides/notesSlide${n}.xml`, notesSlide(s.notes));
    }
    parts.set(`ppt/slides/_rels/slide${n}.xml.rels`, rels(own));
  });
  return new Map([...parts].map(([k, v]) => [k, Buffer.isBuffer(v) ? v : Buffer.from(v)]));
}

export function pack(parts: Map<string, Buffer>): Buffer {
  return buildZip([...parts].map(([name, data]) => ({ name, data, modified: new Date(2026, 0, 1) })));
}

export const deck = (slides: FixtureSlide[], size?: [number, number]) => pack(deckParts(slides, size));
