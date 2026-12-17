import * as path from 'path';
import { child, childrenOf, DEFAULT_XML_LIMITS, descendants, parseXmlTree, path as xpath, xmlBytesToText, type XmlElement } from './xmlTree';
import { zipIndex, zipRead, ZIP_SIGNATURE, type ZipMember } from './zipReader';

/**
 * Converts a PowerPoint deck (.pptx) into the files of a Claude Slides artifact, keeping every shape where it is and
 * how it looks: positions, sizes, fills, borders, text styles, tables with their column widths, pictures and speaker
 * notes. Geometry is exact: the slide's shorter side becomes 1080 px (1 pt = 2 px on a 16:9 deck). What cannot be
 * kept (charts, SmartArt, gradients, crops, unusual shapes, fonts the artifact cannot load) is named in the report, so
 * nobody takes the copy for a perfect one.
 *
 * Nothing is fetched, run or written here: the result is an in-memory set of files. External relationships are never
 * followed, package names never become paths, text is escaped, and every number and colour that reaches CSS is
 * checked. The package and every XML part are read with limits.
 */

const NS_A = 'http://schemas.openxmlformats.org/drawingml/2006/main';
const NS_P = 'http://schemas.openxmlformats.org/presentationml/2006/main';
const NS_R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const NS_REL = 'http://schemas.openxmlformats.org/package/2006/relationships';
const NS_MC = 'http://schemas.openxmlformats.org/markup-compatibility/2006';

export interface PptxLimits {
  /** Members of the package. */
  maxMembers: number;
  /** One XML part, unpacked. */
  maxPartBytes: number;
  /** Everything unpacked, XML and pictures together. */
  maxTotalBytes: number;
  maxSlides: number;
  /** One picture. */
  maxImageBytes: number;
  /** All the generated HTML, CSS and JSON. */
  maxOutputBytes: number;
  /** XML elements of every part read, together: a small package can hold many tiny elements. */
  maxElements: number;
  /** Shapes, pictures and tables drawn on one slide (master and layout included). */
  maxItemsPerSlide: number;
}

export const DEFAULT_PPTX_LIMITS: PptxLimits = {
  maxMembers: 10_000,
  maxPartBytes: 20 * 1024 * 1024,
  maxTotalBytes: 400 * 1024 * 1024,
  maxSlides: 300,
  maxImageBytes: 25 * 1024 * 1024,
  maxOutputBytes: 20 * 1024 * 1024,
  maxElements: 2_000_000,
  maxItemsPerSlide: 5_000,
};

/** Lines in the report's lists, and characters in one line: the rest is summed up. */
const MAX_REPORT_LINES = 100;
const MAX_REPORT_LINE = 300;

/** A picture to upload: the generated asset file and the exact `src` value the slides use for it until then. */
export interface ImageSlot {
  asset: string;
  placeholder: string;
  slides: string[];
}

export interface SlidesReport {
  canvas: string;
  slides: string[];
  /** Fonts that were swapped, original → used. */
  fonts: Record<string, string>;
  /** What the copy shows differently or not at all, per slide, in plain words. */
  not_converted: string[];
  notes: string[];
  images: ImageSlot[];
}

export interface SlidesProject {
  /** The artifact's files, by their path in the artifact (project/deck.json, project/deck.css, project/slides/…). */
  files: Map<string, string>;
  /** Pictures to upload, by generated file name. */
  assets: Map<string, Buffer>;
  report: SlidesReport;
}

export type SlidesResult = { ok: true; project: SlidesProject } | { ok: false; problem: string };

// Fonts a Slides deck can load: Google Fonts (linked) or basic faces (no link). Nothing else reaches CSS.
const BASIC = new Set(['Arial', 'Verdana', 'Tahoma', 'Trebuchet MS', 'Georgia', 'Times New Roman', 'Courier New']);
const FONT_MAP: Record<string, string> = {
  // Japanese system fonts → Noto Sans JP / Noto Serif JP
  'Yu Gothic': 'Noto Sans JP', YuGothic: 'Noto Sans JP', '游ゴシック': 'Noto Sans JP', 'Yu Gothic UI': 'Noto Sans JP',
  Meiryo: 'Noto Sans JP', 'メイリオ': 'Noto Sans JP', 'Meiryo UI': 'Noto Sans JP', 'MS Gothic': 'Noto Sans JP',
  'ＭＳ ゴシック': 'Noto Sans JP', 'MS PGothic': 'Noto Sans JP', 'ＭＳ Ｐゴシック': 'Noto Sans JP',
  'Hiragino Sans': 'Noto Sans JP', 'Hiragino Kaku Gothic ProN': 'Noto Sans JP',
  'Yu Mincho': 'Noto Serif JP', '游明朝': 'Noto Serif JP', 'MS Mincho': 'Noto Serif JP', 'ＭＳ 明朝': 'Noto Serif JP',
  // Office fonts → metric-compatible or close Google fonts
  Calibri: 'Carlito', 'Calibri Light': 'Carlito', Cambria: 'Caladea', 'Segoe UI': 'Open Sans',
  Helvetica: 'Arial', 'Helvetica Neue': 'Arial', 'Arial Narrow': 'Arimo', 'Century Gothic': 'Questrial',
  Aptos: 'Inter', 'Aptos Display': 'Inter',
};
const GOOGLE_OK = new Set(['Noto Sans JP', 'Noto Serif JP', 'BIZ UDPGothic', 'Carlito', 'Caladea', 'Open Sans', 'Arimo',
  'Questrial', 'Inter', 'Roboto', 'Lato', 'Montserrat', 'Source Sans 3', 'Noto Sans', 'Poppins']);
const DEFAULT_FACE = 'Noto Sans JP';

const IMAGE_TYPES: [string, (b: Buffer) => boolean][] = [
  ['png', (b) => b.length > 8 && b.readUInt32BE(0) === 0x89504e47],
  ['jpg', (b) => b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff],
  ['gif', (b) => b.length > 6 && b.toString('latin1', 0, 4) === 'GIF8'],
  ['webp', (b) => b.length > 12 && b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP'],
];

/** Escapes text for HTML element content. */
function esc(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** Escapes text for a double-quoted HTML attribute. */
function escAttr(text: string): string {
  return esc(text).replace(/"/g, '&quot;');
}

/** A number for CSS, rounded to two decimals; 0 when it is not finite. */
function n2(v: number): number {
  return Number.isFinite(v) ? Math.round(v * 100) / 100 : 0;
}

/** An integer attribute, or undefined when missing or not an integer. */
function int(el: XmlElement | undefined, name: string): number | undefined {
  const v = el?.attrs.get(name);
  return v !== undefined && /^-?\d{1,12}$/.test(v) ? Number(v) : undefined;
}

function first<T>(items: readonly (XmlElement | undefined)[], fn: (el: XmlElement) => T | undefined): T | undefined {
  for (const el of items) {
    if (!el) continue;
    const v = fn(el);
    if (v !== undefined) return v;
  }
  return undefined;
}

const a = (el: XmlElement | undefined, ...names: string[]) => xpath(el, ...names.map((n) => [NS_A, n] as [string, string]));
const p = (el: XmlElement | undefined, ...names: string[]) => xpath(el, ...names.map((n) => [NS_P, n] as [string, string]));

// ---------- colours

function rgbToHls(r: number, g: number, b: number): [number, number, number] {
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  if (max === min) return [0, l, 0];
  const range = max - min;
  const s = l <= 0.5 ? range / (max + min) : range / (2 - max - min);
  const rc = (max - r) / range;
  const gc = (max - g) / range;
  const bc = (max - b) / range;
  let h = r === max ? bc - gc : g === max ? 2 + rc - bc : 4 + gc - rc;
  h = ((h / 6) % 1 + 1) % 1;
  return [h, l, s];
}

function hlsToRgb(h: number, l: number, s: number): [number, number, number] {
  if (s === 0) return [l, l, l];
  const m2 = l <= 0.5 ? l * (1 + s) : l + s - l * s;
  const m1 = 2 * l - m2;
  const v = (hue: number) => {
    hue = ((hue % 1) + 1) % 1;
    if (hue < 1 / 6) return m1 + (m2 - m1) * hue * 6;
    if (hue < 0.5) return m2;
    if (hue < 2 / 3) return m1 + (m2 - m1) * (2 / 3 - hue) * 6;
    return m1;
  };
  return [v(h + 1 / 3), v(h), v(h - 1 / 3)];
}

/** Applies lumMod, lumOff, tint and shade children of a colour element to a hex colour. */
function adjust(hex: string, el: XmlElement): string {
  const [r, g, b] = [0, 2, 4].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255) as [number, number, number];
  const [h, lightness, s] = rgbToHls(r, g, b);
  let l = lightness;
  for (const m of el.children) {
    if (m.ns !== NS_A) continue;
    const v = (int(m, 'val') ?? 100000) / 100000;
    if (m.name === 'lumMod' || m.name === 'shade') l *= v;
    else if (m.name === 'lumOff') l += v;
    else if (m.name === 'tint') l = l + (1 - l) * (1 - v);
  }
  l = Math.max(0, Math.min(1, l));
  return hlsToRgb(h, l, s).map((c) => Math.round(c * 255).toString(16).padStart(2, '0').toUpperCase()).join('');
}

const HEX = /^[0-9A-Fa-f]{6}$/;

// ---------- the package

class Package {
  private readonly cache = new Map<string, XmlElement>();
  private readonly relsCache = new Map<string, Map<string, { type: string; target: string }>>();
  private total = 0;
  private elements = 0;

  constructor(private readonly buffer: Buffer, private readonly members: Map<string, ZipMember>, private readonly limits: PptxLimits) {}

  has(name: string): boolean {
    return this.members.has(name);
  }

  bytes(name: string, max: number): Buffer {
    const member = this.members.get(name);
    if (!member) throw new Problem(`it has no ${name}`);
    const out = zipRead(this.buffer, member, max, name);
    if (typeof out === 'string') throw new Problem(out);
    this.total += out.length;
    if (this.total > this.limits.maxTotalBytes) throw new Problem(`it unpacks to over ${Math.round(this.limits.maxTotalBytes / 1024 / 1024)} MB`);
    return out;
  }

  xml(name: string): XmlElement {
    const cached = this.cache.get(name);
    if (cached) return cached;
    let root: XmlElement;
    try {
      const left = this.limits.maxElements - this.elements;
      if (left <= 0) throw new Problem(`its slides hold over ${this.limits.maxElements.toLocaleString('en')} elements`);
      root = parseXmlTree(xmlBytesToText(this.bytes(name, this.limits.maxPartBytes)), { ...DEFAULT_XML_LIMITS, maxElements: left });
      this.elements += countElements(root);
    } catch (err) {
      if (err instanceof Problem) throw err;
      const message = (err as Error).message;
      if (message === 'too many elements') throw new Problem(`its slides hold over ${this.limits.maxElements.toLocaleString('en')} elements`);
      throw new Problem(`${name} is not well-formed XML (${message})`);
    }
    this.cache.set(name, root);
    return root;
  }

  /** The part's internal relationships, id → package name. External targets are left out: never followed. */
  rels(part: string): Map<string, { type: string; target: string }> {
    const cached = this.relsCache.get(part);
    if (cached) return cached;
    const out = new Map<string, { type: string; target: string }>();
    this.relsCache.set(part, out);
    const name = `${path.posix.dirname(part)}/_rels/${path.posix.basename(part)}.rels`;
    if (!this.has(name)) return out;
    const seen = new Set<string>();
    for (const rel of childrenOf(this.xml(name), NS_REL, 'Relationship')) {
      const id = rel.attrs.get('Id');
      const target = rel.attrs.get('Target');
      if (id) {
        // Every ID once, internal or external: a repeat could point a slide somewhere else.
        if (seen.has(id)) throw new Problem(`${name} lists the relationship ${id.slice(0, 40)} twice`);
        seen.add(id);
      }
      if (!id || !target || rel.attrs.get('TargetMode') === 'External') continue;
      const resolved = join(part, target);
      if (resolved) out.set(id, { type: rel.attrs.get('Type') ?? '', target: resolved });
    }
    return out;
  }

  relOfType(part: string, kind: string): string | undefined {
    for (const rel of this.rels(part).values()) if (isRelType(rel.type, kind)) return rel.target;
    return undefined;
  }
}

/** Relationship types of Office documents, transitional and strict. */
const REL_TYPE_PREFIXES = ['http://schemas.openxmlformats.org/officeDocument/2006/relationships/', 'http://purl.oclc.org/ooxml/officeDocument/relationships/'];

function isRelType(type: string, kind: string): boolean {
  return REL_TYPE_PREFIXES.some((prefix) => type === prefix + kind);
}

function countElements(el: XmlElement): number {
  let n = 1;
  for (const c of el.children) n += countElements(c);
  return n;
}

/** A relationship target resolved against its owner part, inside the package; undefined when it leaves the package. */
function join(base: string, target: string): string | undefined {
  if (/^[a-z][a-z0-9+.-]*:/i.test(target) || target.includes('\\')) return undefined;
  const parts = target.startsWith('/') ? target.slice(1).split('/') : [...path.posix.dirname(base).split('/'), ...target.split('/')];
  const out: string[] = [];
  for (const seg of parts) {
    if (seg === '..') {
      if (!out.length) return undefined;
      out.pop();
    } else if (seg && seg !== '.') {
      try { out.push(decodeURIComponent(seg)); } catch { return undefined; }
    }
  }
  return out.join('/');
}

/** A reason the deck cannot be converted, in plain words; caught at the top. */
class Problem extends Error {}

interface Theme { colors: Map<string, string>; fonts: Map<string, string> }

class Deck {
  readonly k: number;
  readonly W: number;
  readonly H: number;
  readonly slides: string[];
  readonly report: SlidesReport;
  readonly faces = new Map<string, number>();
  readonly assets = new Map<string, Buffer>();
  visited = 0;
  /** Media part → image slot. */
  private readonly images = new Map<string, ImageSlot | null>();
  private readonly themes = new Map<string, Theme>();

  constructor(readonly pkg: Package, limits: PptxLimits) {
    const pres = pkg.xml('ppt/presentation.xml');
    const sz = p(pres, 'sldSz');
    const cx = int(sz, 'cx');
    const cy = int(sz, 'cy');
    if (!cx || !cy || cx <= 0 || cy <= 0) throw new Problem('its slide size is missing');
    this.k = 1080 / Math.min(cx, cy);
    this.W = Math.round(cx * this.k);
    this.H = Math.round(cy * this.k);
    const rels = pkg.rels('ppt/presentation.xml');
    const ids = childrenOf(p(pres, 'sldIdLst'), NS_P, 'sldId');
    if (!ids.length) throw new Problem('it has no slides');
    if (ids.length > limits.maxSlides) throw new Problem(`it has over ${limits.maxSlides} slides`);
    // Every listed slide, in order: a missing one would silently renumber the rest.
    this.slides = ids.map((s, i) => {
      const rel = rels.get(s.attrs.get(`${NS_R}|id`) ?? '');
      if (!rel || !isRelType(rel.type, 'slide') || !pkg.has(rel.target)) throw new Problem(`slide ${i + 1} is missing from the file`);
      return rel.target;
    });
    if (new Set(this.slides).size !== this.slides.length) throw new Problem('it lists the same slide twice');
    this.report = { canvas: `${this.W}x${this.H}`, slides: [], fonts: {}, not_converted: [], notes: [], images: [] };
  }

  theme(master: string): Theme {
    const cached = this.themes.get(master);
    if (cached) return cached;
    const colors = new Map<string, string>();
    const fonts = new Map<string, string>();
    const tpath = this.pkg.relOfType(master, 'theme');
    const th = tpath ? this.pkg.xml(tpath) : undefined;
    for (const c of a(th, 'themeElements', 'clrScheme')?.children ?? []) {
      const v = child(c, NS_A, 'srgbClr')?.attrs.get('val') ?? child(c, NS_A, 'sysClr')?.attrs.get('lastClr') ?? '000000';
      colors.set(c.name, HEX.test(v) ? v.toUpperCase() : '000000');
    }
    const fs = a(th, 'themeElements', 'fontScheme');
    for (const [kind, tag] of [['mj', 'majorFont'], ['mn', 'minorFont']] as const) {
      const f = child(fs, NS_A, tag);
      const latin = child(f, NS_A, 'latin')?.attrs.get('typeface') ?? '';
      const ea = child(f, NS_A, 'ea')?.attrs.get('typeface');
      fonts.set(`+${kind}-lt`, latin);
      fonts.set(`+${kind}-ea`, ea || latin);
    }
    const theme = { colors, fonts };
    this.themes.set(master, theme);
    return theme;
  }

  private overflow = 0;

  note(text: string): void {
    const line = text.length > MAX_REPORT_LINE ? `${text.slice(0, MAX_REPORT_LINE - 1)}…` : text;
    if (this.report.not_converted.includes(line)) return;
    if (this.report.not_converted.length < MAX_REPORT_LINES) this.report.not_converted.push(line);
    else this.overflow++;
  }

  /** Closes the report's list: what did not fit is counted. */
  finishReport(): void {
    if (this.overflow) this.report.not_converted.push(`and ${this.overflow} more differences`);
  }

  /** The image slot for a media part, copying the picture out once; null when it is not a picture the artifact shows. */
  image(media: string, slide: string, limits: PptxLimits, index: number): ImageSlot | null {
    let slot = this.images.get(media);
    if (slot === undefined) {
      const bytes = this.pkg.bytes(media, limits.maxImageBytes);
      const type = IMAGE_TYPES.find(([, test]) => test(bytes))?.[0];
      if (!type) {
        const ext = path.posix.extname(media).slice(1).toLowerCase() || 'unknown';
        this.note(`slide ${index}: a picture in ${ext} format is shown as an empty box (convert it to PNG to keep it)`);
        slot = null;
      } else {
        const asset = `img-${String(this.assets.size + 1).padStart(2, '0')}.${type}`;
        this.assets.set(asset, bytes);
        slot = { asset, placeholder: `/_blob/PENDING-${asset}`, slides: [] };
        this.report.images.push(slot);
      }
      this.images.set(media, slot);
    }
    if (slot && !slot.slides.includes(slide)) slot.slides.push(slide);
    return slot;
  }
}

// ---------- one slide

interface Box { left: number; top: number; width: number; height: number; rot: number }

class Group {
  private ox = 0; private oy = 0; private sx = 1; private sy = 1; private cox = 0; private coy = 0;

  constructor(private readonly parent?: Group, xf?: XmlElement) {
    if (!xf) return;
    const off = child(xf, NS_A, 'off');
    const ext = child(xf, NS_A, 'ext');
    const choff = child(xf, NS_A, 'chOff');
    const chext = child(xf, NS_A, 'chExt');
    this.ox = int(off, 'x') ?? 0; this.oy = int(off, 'y') ?? 0;
    this.cox = int(choff, 'x') ?? 0; this.coy = int(choff, 'y') ?? 0;
    this.sx = (int(ext, 'cx') ?? 1) / (int(chext, 'cx') || 1);
    this.sy = (int(ext, 'cy') ?? 1) / (int(chext, 'cy') || 1);
  }

  map(x: number, y: number, w: number, h: number): [number, number, number, number] {
    const nx = this.ox + (x - this.cox) * this.sx;
    const ny = this.oy + (y - this.coy) * this.sy;
    const r: [number, number, number, number] = [nx, ny, w * this.sx, h * this.sy];
    return this.parent ? this.parent.map(...r) : r;
  }
}

interface RunStyle { size: number; bold: boolean; italic: boolean; underline: boolean; color: string; face: string; spc?: number }

class Slide {
  readonly layout: string;
  readonly master: string;
  readonly sx: XmlElement;
  readonly lx: XmlElement;
  readonly mx: XmlElement;
  readonly theme: Theme;
  readonly clrMap: Map<string, string>;
  readonly id: string;
  visited = 0;

  constructor(readonly d: Deck, readonly part: string, readonly index: number, readonly limits: PptxLimits) {
    const layout = d.pkg.relOfType(part, 'slideLayout');
    const master = layout ? d.pkg.relOfType(layout, 'slideMaster') : undefined;
    if (!layout || !master) throw new Problem(`slide ${index} has no layout or master`);
    this.layout = layout; this.master = master;
    this.sx = d.pkg.xml(part); this.lx = d.pkg.xml(layout); this.mx = d.pkg.xml(master);
    const shaped = (el: XmlElement, name: string) => el.ns === NS_P && el.name === name && !!p(el, 'cSld', 'spTree');
    if (!shaped(this.sx, 'sld')) throw new Problem(`slide ${index} is damaged (it is not a slide)`);
    if (!shaped(this.lx, 'sldLayout') || !shaped(this.mx, 'sldMaster')) throw new Problem(`the layout or master of slide ${index} is damaged`);
    this.theme = d.theme(master);
    this.clrMap = new Map([...(p(this.mx, 'clrMap')?.attrs ?? new Map<string, string>())]);
    this.id = `s${String(index).padStart(2, '0')}`;
  }

  get k(): number { return this.d.k; }

  /** The colour of an element holding a:solidFill (or of an a:solidFill itself), as #RRGGBB. */
  color(holder: XmlElement | undefined): string | undefined {
    if (!holder) return undefined;
    const fill = holder.ns === NS_A && holder.name === 'solidFill' ? holder : child(holder, NS_A, 'solidFill');
    return this.colorOf(fill?.children[0]);
  }

  colorOf(c: XmlElement | undefined): string | undefined {
    if (!c || c.ns !== NS_A) return undefined;
    let v: string | undefined;
    if (c.name === 'srgbClr') v = c.attrs.get('val');
    else if (c.name === 'schemeClr') {
      let name = c.attrs.get('val') ?? '';
      name = this.clrMap.get(name) ?? ({ tx1: 'dk1', bg1: 'lt1', tx2: 'dk2', bg2: 'lt2' } as Record<string, string>)[name] ?? name;
      v = this.theme.colors.get(name) ?? '000000';
    } else if (c.name === 'sysClr') v = c.attrs.get('lastClr') ?? '000000';
    else if (c.name === 'prstClr') v = ({ black: '000000', white: 'FFFFFF' } as Record<string, string>)[c.attrs.get('val') ?? ''] ?? '000000';
    else return undefined;
    if (!v || !HEX.test(v)) v = '000000';
    return `#${adjust(v.toUpperCase(), c)}`;
  }

  /** The font the artifact uses for a pptx font name or theme font reference: always an allowed face. */
  face(name: string | undefined): string {
    const original = (name && this.theme.fonts.get(name)) || name || '';
    let used = FONT_MAP[original] ?? original;
    if (!BASIC.has(used) && !GOOGLE_OK.has(used)) used = DEFAULT_FACE;
    const fonts = this.d.report.fonts;
    if (original && used !== original && original.length <= 100 && (original in fonts || Object.keys(fonts).length < 50)) fonts[original] = used;
    if (!BASIC.has(used)) this.d.faces.set(used, (this.d.faces.get(used) ?? 0) + 1);
    return used;
  }

  px(emu: number): number { return n2(emu * this.k); }
}

// ---------- placeholder inheritance

function phKey(sp: XmlElement): [string, string | undefined] | undefined {
  const nv = sp.children.find((c) => c.ns === NS_P && c.name.startsWith('nv'));
  const ph = p(nv, 'nvPr', 'ph');
  return ph ? [ph.attrs.get('type') ?? 'body', ph.attrs.get('idx')] : undefined;
}

/** A layout's or master's placeholders, indexed once: each lookup is then constant time, in document order. */
interface PhIndex { byIdx: Map<string, XmlElement>; byType: Map<string, [number, XmlElement]>; title?: [number, XmlElement]; body?: [number, XmlElement] }
const PLACEHOLDERS = new WeakMap<XmlElement, PhIndex>();
const TITLES = new Set(['ctrTitle', 'title']);
const BODIES = new Set(['body', 'subTitle', 'obj']);

function phIndex(tree: XmlElement): PhIndex {
  let index = PLACEHOLDERS.get(tree);
  if (index) return index;
  index = { byIdx: new Map(), byType: new Map() };
  descendants(tree, NS_P, 'sp').forEach((sp, order) => {
    const key = phKey(sp);
    if (!key) return;
    const [t, idx] = key;
    if (idx !== undefined && !index!.byIdx.has(idx)) index!.byIdx.set(idx, sp);
    if (!index!.byType.has(t)) index!.byType.set(t, [order, sp]);
    if (TITLES.has(t) && !index!.title) index!.title = [order, sp];
    if (BODIES.has(t) && !index!.body) index!.body = [order, sp];
  });
  PLACEHOLDERS.set(tree, index);
  return index;
}

function findPh(tree: XmlElement, key: [string, string | undefined] | undefined): XmlElement | undefined {
  if (!key) return undefined;
  const [typ, idx] = key;
  const index = phIndex(tree);
  if (idx !== undefined) {
    const byIdx = index.byIdx.get(idx);
    if (byIdx) return byIdx;
  }
  // The first placeholder, in document order, of the same type, or of the same group (titles; bodies when no index).
  const matches = [index.byType.get(typ), TITLES.has(typ) ? index.title : undefined, BODIES.has(typ) && idx === undefined ? index.body : undefined]
    .filter((m): m is [number, XmlElement] => !!m);
  return matches.sort((x, y) => x[0] - y[0])[0]?.[1];
}

/** [slide shape, layout placeholder, master placeholder] for a placeholder, else [shape]. */
function chain(s: Slide, sp: XmlElement): XmlElement[] {
  const key = phKey(sp);
  if (!key) return [sp];
  return [sp, findPh(s.lx, key), findPh(s.mx, [key[0], undefined])].filter((x): x is XmlElement => !!x);
}

function masterStyle(s: Slide, sp: XmlElement): XmlElement | undefined {
  const key = phKey(sp);
  const ts = p(s.mx, 'txStyles');
  if (!ts) return undefined;
  if (key && (key[0] === 'title' || key[0] === 'ctrTitle')) return p(ts, 'titleStyle');
  if (key && ['body', 'subTitle', 'obj'].includes(key[0])) return p(ts, 'bodyStyle');
  return p(ts, 'otherStyle');
}

/** Paragraph properties of a level along the chain, then the master's text style, nearest first. */
function levelProps(s: Slide, shapes: XmlElement[], sp: XmlElement, lvl: number): XmlElement[] {
  const out: XmlElement[] = [];
  for (const sh of shapes) {
    const x = a(p(sh, 'txBody'), 'lstStyle', `lvl${lvl}pPr`);
    if (x) out.push(x);
  }
  const x = a(masterStyle(s, sp), `lvl${lvl}pPr`);
  if (x) out.push(x);
  return out;
}

// ---------- geometry

function xfrmOf(shapes: XmlElement[]): XmlElement | undefined {
  for (const sh of shapes) {
    const x = a(p(sh, 'spPr'), 'xfrm') ?? p(sh, 'xfrm') ?? a(p(sh, 'grpSpPr'), 'xfrm');
    if (x && child(x, NS_A, 'off')) return x;
  }
  return undefined;
}

function box(s: Slide, shapes: XmlElement[], grp: Group): Box | undefined {
  const xf = xfrmOf(shapes);
  if (!xf) return undefined;
  const off = child(xf, NS_A, 'off');
  const ext = child(xf, NS_A, 'ext');
  const [x, y, w, h] = grp.map(int(off, 'x') ?? 0, int(off, 'y') ?? 0, int(ext, 'cx') ?? 0, int(ext, 'cy') ?? 0);
  return { left: s.px(x), top: s.px(y), width: s.px(w), height: s.px(h), rot: (int(xf, 'rot') ?? 0) / 60000 };
}

// ---------- text

function runStyle(s: Slide, rprs: XmlElement[]): RunStyle {
  const bool = (name: string) => first(rprs, (r) => {
    const v = r.attrs.get(name);
    return v === undefined ? undefined : v === '1' || v === 'true';
  }) ?? false;
  let fam = first(rprs, (r) => child(r, NS_A, 'latin')?.attrs.get('typeface') || undefined);
  if (!fam || fam.startsWith('+')) {
    const ea = first(rprs, (r) => child(r, NS_A, 'ea')?.attrs.get('typeface') || undefined);
    fam = ea && !ea.startsWith('+') ? ea : (fam ?? '+mn-lt');
  }
  const sz = first(rprs, (r) => int(r, 'sz'));
  const spc = first(rprs, (r) => int(r, 'spc'));
  return {
    size: sz ? sz / 100 : 18,
    bold: bool('b'),
    italic: bool('i'),
    underline: first(rprs, (r) => { const u = r.attrs.get('u'); return u === undefined ? undefined : u !== 'none'; }) ?? false,
    color: first(rprs, (r) => s.color(r)) ?? '#000000',
    face: s.face(fam),
    spc: spc ? spc / 100 : undefined,
  };
}

interface Para { styles: string[]; content: string }

function paragraph(s: Slide, para: XmlElement, shapes: XmlElement[], sp: XmlElement, scale: number): Para {
  const ppr = child(para, NS_A, 'pPr');
  const lvl = (int(ppr, 'lvl') ?? 0) + 1;
  const inh = levelProps(s, shapes, sp, Math.min(9, Math.max(1, lvl)));
  const pprs = ppr ? [ppr, ...inh] : inh;
  const defr = inh.map((x) => child(x, NS_A, 'defRPr')).filter((x): x is XmlElement => !!x);
  const runs: [string, RunStyle | null][] = [];
  for (const r of para.children) {
    if (r.ns !== NS_A) continue;
    if (r.name === 'r' || r.name === 'fld') {
      let text = childrenOf(r, NS_A, 't').map((t) => t.text).join('');
      if (r.name === 'fld' && r.attrs.get('type') === 'slidenum') text = String(s.index);
      const rpr = child(r, NS_A, 'rPr');
      runs.push([text, runStyle(s, rpr ? [rpr, ...defr] : defr)]);
    } else if (r.name === 'br') runs.push(['\n', null]);
  }
  const end = child(para, NS_A, 'endParaRPr');
  let pst = runStyle(s, end ? [end, ...defr] : defr);
  // The paragraph takes the style of most of its text, so one bold word does not make the whole line bold.
  const weights = new Map<string, [number, RunStyle]>();
  for (const [text, st] of runs) {
    if (!st || !text.trim()) continue;
    const key = JSON.stringify(st);
    const w = weights.get(key);
    weights.set(key, [(w?.[0] ?? 0) + text.trim().length, st]);
  }
  let best = 0;
  for (const [w, st] of weights.values()) if (w > best) { best = w; pst = st; }

  const k = s.k;
  const size = n2(pst.size * 12700 * k * scale);
  const algn = first(pprs, (x) => x.attrs.get('algn'));
  const lnpct = first(pprs, (x) => { const v = int(a(x, 'lnSpc', 'spcPct'), 'val'); return v === undefined ? undefined : v / 100000; });
  const lnpts = first(pprs, (x) => { const v = int(a(x, 'lnSpc', 'spcPts'), 'val'); return v === undefined ? undefined : v / 100; });
  const spacing = (tag: string) => {
    let v = first(pprs, (x) => { const pts = int(a(x, tag, 'spcPts'), 'val'); return pts === undefined ? undefined : pts / 100 * 12700 * k; });
    if (v === undefined) v = first(pprs, (x) => { const pct = int(a(x, tag, 'spcPct'), 'val'); return pct === undefined ? undefined : pct / 100000 * size; });
    return n2(v ?? 0);
  };
  const marL = first(pprs, (x) => int(x, 'marL')) ?? 0;
  const indent = first(pprs, (x) => int(x, 'indent')) ?? 0;
  let bullet: string | undefined;
  if (!child(ppr, NS_A, 'buNone')) {
    const bc = first(pprs, (x) => child(x, NS_A, 'buChar')?.attrs.get('char') ?? (child(x, NS_A, 'buNone') ? '' : undefined));
    if (bc) bullet = bc;
    else if (first(pprs, (x) => (child(x, NS_A, 'buAutoNum') ? true : child(x, NS_A, 'buNone') ? false : undefined))) {
      bullet = '•';
      s.d.note(`slide ${s.index}: a numbered list is shown with bullets`);
    }
  }
  const styles = [`font-size:${size}px`, `color:${pst.color}`, 'margin:0', `font-family:'${pst.face}',Arial,sans-serif`];
  if (pst.bold) styles.push('font-weight:700');
  if (pst.italic) styles.push('font-style:italic');
  if (pst.spc) styles.push(`letter-spacing:${n2(pst.spc * 12700 * k)}px`);
  styles.push(lnpts ? `line-height:${n2(lnpts * 12700 * k)}px` : `line-height:${Math.round(1.2 * (lnpct ?? 1) * 1000) / 1000}`);
  const align = ({ ctr: 'center', r: 'right', just: 'justify' } as Record<string, string>)[algn ?? ''];
  if (align) styles.push(`text-align:${align}`);
  const sb = spacing('spcBef');
  const sa = spacing('spcAft');
  if (sb) styles.push(`margin-top:${sb}px`);
  if (sa) styles.push(`margin-bottom:${sa}px`);
  if (marL) styles.push(`padding-left:${n2(marL * k)}px`);
  if (indent) styles.push(`text-indent:${n2(indent * k)}px`);

  const body: string[] = [];
  if (bullet) body.push(`${esc(bullet)} `);
  for (const [text, st] of runs) {
    if (!st) { body.push('<br>'); continue; }
    if (!text) continue;
    let h = esc(text).replace(/ {2}/g, ' &#160;');
    if (st.bold && !pst.bold) h = `<b>${h}</b>`;
    if (st.italic && !pst.italic) h = `<i>${h}</i>`;
    if (st.underline) h = `<u>${h}</u>`;
    if (st.size !== pst.size || st.face !== pst.face) {
      const w = [`font-size:${n2(st.size * 12700 * k * scale)}px`];
      if (st.face !== pst.face) w.push(`font-family:'${st.face}',Arial,sans-serif`);
      if (st.color !== pst.color) w.push(`color:${st.color}`);
      h = `<span data-words style="${w.join(';')}">${h}</span>`;
    } else if (st.color !== pst.color) h = `<span style="color:${st.color}">${h}</span>`;
    body.push(h);
  }
  const content = body.join('');
  return { styles, content: content.trim() ? content : '&#160;' };
}

function textHtml(s: Slide, shapes: XmlElement[], sp: XmlElement): { html: string; pad: number[]; anchor: string } | undefined {
  const own = p(sp, 'txBody');
  if (!own || !descendants(own, NS_A, 't').some((t) => t.text.trim())) return undefined;
  const bps = shapes.map((sh) => a(p(sh, 'txBody'), 'bodyPr')).filter((x): x is XmlElement => !!x);
  const bget = (attr: string) => first(bps, (b) => b.attrs.get(attr));
  const bint = (attr: string, dflt: number) => first(bps, (b) => int(b, attr)) ?? dflt;
  const pad = [bint('tIns', 45720), bint('rIns', 91440), bint('bIns', 45720), bint('lIns', 91440)].map((v) => s.px(v));
  const fontScale = first(bps, (b) => int(child(b, NS_A, 'normAutofit'), 'fontScale'));
  const scale = fontScale ? fontScale / 100000 : 1;
  const vert = bget('vert');
  if (vert && vert !== 'horz') s.d.note(`slide ${s.index}: vertical text is shown horizontally`);
  const nowrap = bget('wrap') === 'none';
  const paras = childrenOf(own, NS_A, 'p').map((para) => {
    const { styles, content } = paragraph(s, para, shapes, sp, scale);
    return `<p style="${nowrap ? 'white-space:nowrap;' : ''}${styles.join(';')}">${content}</p>`;
  });
  return { html: paras.join('\n'), pad, anchor: bget('anchor') ?? 't' };
}

// ---------- shapes

function lineCss(s: Slide, sp: XmlElement): string | undefined {
  const ln = a(p(sp, 'spPr'), 'ln');
  if (!ln || child(ln, NS_A, 'noFill')) return undefined;
  const c = s.color(ln);
  if (!c) return undefined;
  const w = Math.max(1, s.px(int(ln, 'w') ?? 12700));
  const dash = child(ln, NS_A, 'prstDash')?.attrs.get('val');
  return `${w}px ${dash && dash !== 'solid' ? 'dashed' : 'solid'} ${c}`;
}

function shapeHtml(s: Slide, sp: XmlElement, grp: Group): string {
  const shapes = chain(s, sp);
  const b = box(s, shapes, grp);
  if (!b) return '';
  const prst = first(shapes, (sh) => a(p(sh, 'spPr'), 'prstGeom')?.attrs.get('prst')) ?? 'rect';
  const sppr = p(sp, 'spPr');
  const noFill = !!child(sppr, NS_A, 'noFill');
  let fill = !noFill ? s.color(sppr) : undefined;
  if (!fill && sppr && child(sppr, NS_A, 'gradFill')) {
    fill = s.color(a(sppr, 'gradFill', 'gsLst', 'gs'));
    s.d.note(`slide ${s.index}: a gradient fill is shown as its first colour`);
  }
  if (!fill && sppr && !noFill && !child(sppr, NS_A, 'solidFill')) {
    // A theme-styled shape takes its fill from the style reference.
    const ref = a(p(sp, 'style'), 'fillRef');
    if (ref && ref.attrs.get('idx') && ref.attrs.get('idx') !== '0') fill = s.colorOf(ref.children[0]);
  }
  const border = lineCss(s, sp);
  const text = textHtml(s, shapes, sp);
  if (!text && !fill && !border) return '';
  let st = ['position:absolute', 'box-sizing:border-box', 'margin:0', `left:${b.left}px`, `top:${b.top}px`, `width:${b.width}px`, `height:${b.height}px`];
  if (fill) st.push(`background:${fill}`);
  if (border) st.push(`border:${border}`);
  if (prst === 'roundRect') {
    const fmla = first(shapes, (sh) => a(p(sh, 'spPr'), 'prstGeom', 'avLst', 'gd')?.attrs.get('fmla'));
    const m = fmla?.match(/(\d+)/);
    const f = m ? Number(m[1]) / 100000 : 0.16667;
    st.push(`border-radius:${n2(Math.min(b.width, b.height) * f)}px`);
  }
  if (b.rot) st.push(`transform:rotate(${n2(b.rot)}deg)`);
  const lineLike = prst === 'line' || prst === 'straightConnector1';
  if (prst === 'ellipse' || lineLike || prst.startsWith('rightArrow') || prst.startsWith('leftArrow')) {
    const kind = prst === 'ellipse' ? 'ellipse' : lineLike ? 'line' : prst.startsWith('right') ? 'arrow-right' : 'arrow-left';
    if (!text) {
      st = st.filter((x) => !x.startsWith('border:'));
      if (border && kind !== 'line') st.push(`border:${border}`);
      if (kind === 'line') st = [...st.filter((x) => !x.startsWith('background')), `background:${(border ?? '1px solid #000000').split(' ').pop()}`];
      return `<x-shape kind="${kind}" style="${st.join(';')}"></x-shape>`;
    }
    if (kind === 'ellipse') st.push('border-radius:50%');
  } else if (prst !== 'rect' && prst !== 'roundRect' && (fill || border)) {
    s.d.note(`slide ${s.index}: a "${prst.replace(/[^\w-]/g, '').slice(0, 40)}" shape is drawn as a rectangle`);
  }
  if (!text) return `<div style="${st.join(';')}"></div>`;
  st.push(`padding:${text.pad.map((v) => `${v}px`).join(' ')}`, 'display:flex', 'flex-direction:column',
    `justify-content:${({ ctr: 'center', b: 'flex-end' } as Record<string, string>)[text.anchor] ?? 'flex-start'}`);
  return `<div style="${st.join(';')}">\n${text.html}\n</div>`;
}

function connectorHtml(s: Slide, cx: XmlElement, grp: Group): string {
  const b = box(s, [cx], grp);
  const xf = xfrmOf([cx]);
  if (!b || !xf) return '';
  const [w, style, color] = (lineCss(s, cx) ?? '1px solid #000000').split(' ') as [string, string, string];
  let [x1, y1, x2, y2] = [b.left, b.top, n2(b.left + b.width), n2(b.top + b.height)];
  if (xf.attrs.get('flipH') === '1') [x1, x2] = [x2, x1];
  if (xf.attrs.get('flipV') === '1') [y1, y2] = [y2, y1];
  const ln = a(p(cx, 'spPr'), 'ln');
  const hasEnd = (tag: string) => { const t = child(ln, NS_A, tag)?.attrs.get('type'); return !!t && t !== 'none'; };
  const tail = hasEnd('tailEnd');
  const head = hasEnd('headEnd');
  let hd = tail && head ? 'both' : tail ? 'end' : 'none';
  if (head && !tail) { [x1, y1, x2, y2] = [x2, y2, x1, y1]; hd = 'end'; }
  return `<x-connector x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" head="${hd}" style="color:${color};border-width:${w};border-style:${style === 'dashed' ? 'dashed' : 'solid'}"></x-connector>`;
}

function picHtml(s: Slide, pic: XmlElement, part: string, grp: Group): string {
  const b = box(s, [pic], grp);
  const blip = descendants(pic, NS_A, 'blip')[0];
  if (!b || !blip) return '';
  const media = s.d.pkg.rels(part).get(blip.attrs.get(`${NS_R}|embed`) ?? '')?.target;
  if (!media || !s.d.pkg.has(media)) return '';
  const slot = s.d.image(media, s.id, s.limits, s.index);
  const st = ['position:absolute', `left:${b.left}px`, `top:${b.top}px`, `width:${b.width}px`, `height:${b.height}px`];
  if (b.rot) st.push(`transform:rotate(${n2(b.rot)}deg)`);
  if (!slot) return `<div style="${[...st, 'border:2px dashed #999999'].join(';')}"></div>`;
  const crop = a(p(pic, 'blipFill'), 'srcRect');
  if (crop && [...crop.attrs.values()].some((v) => v && v !== '0')) s.d.note(`slide ${s.index}: a picture's crop is not applied`);
  const descr = p(pic, 'nvPicPr', 'cNvPr')?.attrs.get('descr');
  return `<img src="${slot.placeholder}"${descr ? ` alt="${escAttr(descr)}"` : ''} style="${[...st, 'object-fit:fill'].join(';')}">`;
}

/** Cell text styles carried onto the table cell (the editor keeps these on cells). */
const CELL_KEEP = new Set(['font-size', 'color', 'font-weight', 'font-style', 'text-align', 'font-family']);

function tableHtml(s: Slide, gf: XmlElement, grp: Group): string {
  const b = box(s, [gf], grp);
  const tbl = descendants(gf, NS_A, 'tbl')[0];
  if (!b || !tbl) return '';
  const cols = childrenOf(a(tbl, 'tblGrid'), NS_A, 'gridCol').map((c) => s.px(int(c, 'w') ?? 0));
  const rows: string[] = [];
  for (const tr of childrenOf(tbl, NS_A, 'tr')) {
    const cells: string[] = [];
    for (const tc of childrenOf(tr, NS_A, 'tc')) {
      if (tc.attrs.get('hMerge') === '1' || tc.attrs.get('vMerge') === '1') continue;
      const tcpr = child(tc, NS_A, 'tcPr');
      const st: string[] = [];
      if (tcpr) {
        const mar = [['marT', 45720], ['marR', 91440], ['marB', 45720], ['marL', 91440]].map(([n, d]) => s.px(int(tcpr, n as string) ?? (d as number)));
        st.push(`padding:${mar.map((v) => `${v}px`).join(' ')}`);
        const fill = child(tcpr, NS_A, 'noFill') ? undefined : s.color(tcpr);
        if (fill) st.push(`background:${fill}`);
        for (const [side, tag] of [['top', 'lnT'], ['bottom', 'lnB'], ['left', 'lnL'], ['right', 'lnR']]) {
          const ln = child(tcpr, NS_A, tag!);
          const w = int(ln, 'w') ?? 0;
          if (ln && !child(ln, NS_A, 'noFill') && w) {
            const c = s.color(ln);
            if (c) st.push(`border-${side}:${Math.max(1, s.px(w))}px solid ${c}`);
          }
        }
        st.push(`vertical-align:${({ ctr: 'middle', b: 'bottom' } as Record<string, string>)[tcpr.attrs.get('anchor') ?? 't'] ?? 'top'}`);
      }
      let firstStyles: string[] | undefined;
      const parts: string[] = [];
      for (const para of childrenOf(a(tc, 'txBody'), NS_A, 'p')) {
        const { styles, content } = paragraph(s, para, [], gf, 1);
        firstStyles ??= styles;
        if (content !== '&#160;') parts.push(content);
      }
      for (const decl of firstStyles ?? []) if (CELL_KEEP.has(decl.split(':')[0]!)) st.push(decl);
      if (!st.some((x) => x.startsWith('text-align'))) st.push('text-align:left');
      let span = '';
      const gs = int(tc, 'gridSpan');
      const rs = int(tc, 'rowSpan');
      if (gs && gs > 1 && gs <= 1000) span += ` colspan="${gs}"`;
      if (rs && rs > 1 && rs <= 1000) span += ` rowspan="${rs}"`;
      cells.push(`<td${span} style="${st.join(';')}">${parts.join('<br>')}</td>`);
    }
    rows.push(`<tr style="height:${s.px(int(tr, 'h') ?? 0)}px">${cells.join('')}</tr>`);
  }
  const colgroup = cols.map((w) => `<col style="width:${w}px">`).join('');
  const width = n2(cols.reduce((x, y) => x + y, 0));
  return `<div style="position:absolute;left:${b.left}px;top:${b.top}px;width:${b.width}px">\n`
    + `<table data-cells style="border-collapse:collapse;line-height:1.2;width:${width}px"><colgroup>${colgroup}</colgroup>\n`
    + `${rows.join('\n')}\n</table>\n</div>`;
}

function walk(s: Slide, tree: XmlElement | undefined, part: string, grp: Group, skipPh: boolean, depth = 0): string[] {
  const out: string[] = [];
  if (!tree) return out;
  if (depth > 32) {
    s.d.note(`slide ${s.index}: shapes grouped more than 32 levels deep are left out`);
    return out;
  }
  for (const el of tree.children) {
    // Every element looked at counts, drawn or not, on this slide and in the whole deck.
    if (++s.visited > s.limits.maxItemsPerSlide) throw new Problem(`slide ${s.index} holds over ${s.limits.maxItemsPerSlide} shapes`);
    if (++s.d.visited > s.limits.maxItemsPerSlide * 20) throw new Problem(`it holds over ${(s.limits.maxItemsPerSlide * 20).toLocaleString('en')} shapes`);
    if (el.ns === NS_P && el.name === 'sp') {
      if (skipPh && phKey(el)) continue;
      const b = box(s, chain(s, el), grp);
      // Off the slide: template swatches, notes to self.
      if (b && (b.left + b.width <= 0 || b.top + b.height <= 0 || b.left >= s.d.W || b.top >= s.d.H)) continue;
      out.push(shapeHtml(s, el, grp));
    } else if (el.ns === NS_P && el.name === 'cxnSp') out.push(connectorHtml(s, el, grp));
    else if (el.ns === NS_P && el.name === 'pic') out.push(picHtml(s, el, part, grp));
    else if (el.ns === NS_P && el.name === 'grpSp') out.push(...walk(s, el, part, new Group(grp, a(p(el, 'grpSpPr'), 'xfrm')), skipPh, depth + 1));
    else if (el.ns === NS_P && el.name === 'graphicFrame') {
      if (descendants(el, NS_A, 'tbl').length) out.push(tableHtml(s, el, grp));
      else {
        const uri = a(el, 'graphic', 'graphicData')?.attrs.get('uri') ?? '';
        const kind = uri.includes('chart') ? 'chart' : uri.includes('diagram') ? 'SmartArt' : 'object';
        s.d.note(`slide ${s.index}: a ${kind} is shown as a placeholder box`);
        const b = box(s, [el], grp);
        if (b) {
          out.push(`<div style="position:absolute;left:${b.left}px;top:${b.top}px;width:${b.width}px;height:${b.height}px;border:2px dashed #999999;display:flex;align-items:center;justify-content:center">`
            + `<p style="font-size:24px;color:#666666;margin:0">[${kind} from the pptx: not converted]</p></div>`);
        }
      }
    } else if (el.ns === NS_MC && el.name === 'AlternateContent') {
      out.push(...walk(s, child(el, NS_MC, 'Fallback'), part, grp, skipPh, depth + 1));
    }
  }
  return out.filter(Boolean);
}

function background(s: Slide): string {
  for (const tree of [s.sx, s.lx, s.mx]) {
    const bg = p(tree, 'cSld', 'bg');
    if (!bg) continue;
    const c = s.color(p(bg, 'bgPr'));
    if (c) return c;
    const ref = p(bg, 'bgRef');
    if (ref?.children.length) return s.colorOf(ref.children[0]) ?? '#FFFFFF';
  }
  return '#FFFFFF';
}

const MAX_NOTES = 4000;

function notes(s: Slide): string {
  const part = s.d.pkg.relOfType(s.part, 'notesSlide');
  if (!part) return '';
  for (const sp of descendants(s.d.pkg.xml(part), NS_P, 'sp')) {
    if (phKey(sp)?.[0] !== 'body') continue;
    let text = descendants(sp, NS_A, 'p').map((para) => descendants(para, NS_A, 't').map((t) => t.text).join('')).join('\n').trim();
    if (text.length > MAX_NOTES) {
      s.d.report.notes.push(`slide ${s.index}: speaker notes cut to ${MAX_NOTES} characters`);
      text = `${text.slice(0, MAX_NOTES - 10)}…`;
    }
    return esc(text);
  }
  return '';
}

function slideHtml(s: Slide): string {
  const items: string[] = [];
  const slideShowsMaster = s.sx.attrs.get('showMasterSp') !== '0';
  if (slideShowsMaster && s.lx.attrs.get('showMasterSp') !== '0') items.push(...walk(s, p(s.mx, 'cSld', 'spTree'), s.master, new Group(), true));
  if (slideShowsMaster) items.push(...walk(s, p(s.lx, 'cSld', 'spTree'), s.layout, new Group(), true));
  items.push(...walk(s, p(s.sx, 'cSld', 'spTree'), s.part, new Group(), false));
  if (items.length > 24) s.d.note(`slide ${s.index}: ${items.length} items; the editor may not show more than 24 in one slide`);
  const nt = notes(s);
  return `<section id="${s.id}" style="background:${background(s)};padding:0">\n${items.join('\n')}${nt ? `\n<aside>${nt}</aside>` : ''}\n</section>\n`;
}

function gcd(x: number, y: number): number {
  return y ? gcd(y, x % y) : x;
}

/** The report as it is written next to the converted files. */
export function reportJson(report: SlidesReport): string {
  return `${JSON.stringify(report, null, 1)}\n`;
}

/**
 * Converts a .pptx into a Slides artifact's files. `sourceName` is the deck's file name (shown in the deck's
 * description, never used as a path); `title` is the artifact's title.
 */
export function pptxToSlides(buffer: Buffer, opts: { title: string; sourceName: string; now?: Date; limits?: PptxLimits }): SlidesResult {
  const limits = opts.limits ?? DEFAULT_PPTX_LIMITS;
  if (buffer.length >= 8 && buffer.readUInt32BE(0) === 0xd0cf11e0) {
    return { ok: false, problem: 'The deck is encrypted (for example by a sensitivity label or a password) or in the old .ppt format, so it cannot be opened for team review. Save a copy without the label as .pptx and try again.' };
  }
  if (buffer.length < 4 || buffer.readUInt32LE(0) !== ZIP_SIGNATURE) return { ok: false, problem: 'The file is not a PowerPoint deck (.pptx).' };
  const index = zipIndex(buffer, 'PowerPoint', { maxMembers: limits.maxMembers, rejectDuplicates: true });
  if (!index.ok) return { ok: false, problem: `The deck could not be read: ${index.problem}.` };
  try {
    const deck = new Deck(new Package(buffer, index.members, limits), limits);
    const files = new Map<string, string>();
    let size = 0;
    const add = (name: string, text: string) => {
      size += Buffer.byteLength(text);
      if (size > limits.maxOutputBytes) throw new Problem(`the converted deck is over ${Math.round(limits.maxOutputBytes / 1024 / 1024)} MB`);
      files.set(name, text);
    };
    deck.slides.forEach((part, i) => {
      const slide = new Slide(deck, part, i + 1, limits);
      add(`project/slides/${slide.id}.html`, slideHtml(slide));
      deck.report.slides.push(slide.id);
    });
    const order = deck.report.slides;
    const faces: Record<string, { family: string; href: string }> = {};
    for (const family of deck.faces.keys()) {
      faces[family.toLowerCase().replace(/ /g, '-')] = { family, href: `https://fonts.googleapis.com/css2?family=${family.replace(/ /g, '+')}:wght@400;700&display=swap` };
    }
    const g = gcd(deck.W, deck.H);
    const ratio = `${deck.W / g}:${deck.H / g}`;
    const deckJson: Record<string, unknown> = {
      v: 5,
      createdOnFiles: { v: 1, at: (opts.now ?? new Date()).toISOString().replace(/\.\d{3}Z$/, 'Z') },
      lists: 'css',
      format: { v: 1, shared: ['project/deck.css'] },
      title: opts.title,
      order,
      cover: order[0],
      sections: { s1: { description: `Converted from ${path.basename(opts.sourceName)}.`, start: order[0] } },
      faces,
      designSystems: [],
    };
    if (ratio !== '16:9') deckJson.size = ratio;
    add('project/deck.json', `${JSON.stringify(deckJson, null, 1)}\n`);
    const main = [...deck.faces.entries()].sort((x, y) => y[1] - x[1])[0]?.[0] ?? 'Arial';
    add('project/deck.css', `section{font-family:'${main}',Arial,sans-serif;padding:0}\n`);
    deck.finishReport();
    size += Buffer.byteLength(reportJson(deck.report));
    if (size > limits.maxOutputBytes) throw new Problem(`the converted deck is over ${Math.round(limits.maxOutputBytes / 1024 / 1024)} MB`);
    return { ok: true, project: { files, assets: deck.assets, report: deck.report } };
  } catch (err) {
    if (err instanceof Problem) return { ok: false, problem: `The deck could not be converted: ${err.message}.` };
    throw err;
  }
}
