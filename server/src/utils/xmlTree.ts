import { decodeXml, xmlChar } from './docx';

/**
 * A small, strict XML reader that builds a tree, for Office packages whose layout matters (slides): where every
 * shape sits and how it looks. One linear pass, quote-aware, with the same rules as the Word reader in `docx.ts`:
 * no DOCTYPE or entities beyond the five, declared namespaces only, matched tags, and caps on depth, element count
 * and namespace declarations. Malformed input throws; nothing is fetched, run or expanded.
 *
 * Element and attribute names are resolved to `{namespace URI, local name}`. An attribute without a prefix has no
 * namespace and is keyed by its local name; one with a prefix is keyed `uri|local`.
 */

export interface XmlElement {
  ns: string;
  name: string;
  attrs: Map<string, string>;
  children: XmlElement[];
  /** The element's own text, joined (text directly inside it, not inside its children). */
  text: string;
}

export interface XmlLimits {
  maxDepth: number;
  maxElements: number;
  maxDeclarations: number;
}

export const DEFAULT_XML_LIMITS: XmlLimits = { maxDepth: 256, maxElements: 500_000, maxDeclarations: 1024 };

const NAME = /^[A-Za-z_][\w.-]*(:[A-Za-z_][\w.-]*)?$/;
const NS_XMLNS = 'http://www.w3.org/2000/xmlns/';
const NS_XML = 'http://www.w3.org/XML/1998/namespace';

interface Frame { qname: string; el: XmlElement; ns: Map<string, string> }

function resolve(qname: string, ns: Map<string, string>, attribute: boolean): { uri: string; local: string } {
  const colon = qname.indexOf(':');
  const prefix = colon < 0 ? '' : qname.slice(0, colon);
  const local = colon < 0 ? qname : qname.slice(colon + 1);
  if (attribute && !prefix) return { uri: '', local };
  if (prefix === 'xml') return { uri: NS_XML, local };
  const uri = ns.get(prefix);
  if (uri === undefined && prefix) throw new Error(`an undeclared prefix "${prefix}"`);
  return { uri: uri ?? '', local };
}

/** Decodes package bytes as XML text: UTF-8, or UTF-16 with a byte order mark. */
export function xmlBytesToText(bytes: Buffer): string {
  const encoding = bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le' : bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be' : 'utf-8';
  const text = new TextDecoder(encoding, { fatal: true }).decode(encoding === 'utf-8' ? bytes : bytes.subarray(2));
  return (text.charCodeAt(0) === 0xfeff ? text.slice(1) : text).replace(/\r\n?/g, '\n');
}

/** Parses one XML document into its root element. Throws a plain-words Error when it is malformed or too large. */
export function parseXmlTree(xml: string, limits: XmlLimits = DEFAULT_XML_LIMITS): XmlElement {
  for (let k = 0; k < xml.length; k++) {
    const c = xml.codePointAt(k)!;
    if (!xmlChar(c)) throw new Error('a character XML does not allow');
    if (c > 0xffff) k++;
  }
  const stack: Frame[] = [];
  let root: XmlElement | null = null;
  let elements = 0;
  let declarations = 0;
  let i = 0;
  const addText = (raw: string) => {
    if (!raw) return;
    if (!stack.length) {
      if (/[^ \t\n]/.test(raw)) throw new Error('text outside the root element');
      return;
    }
    stack[stack.length - 1]!.el.text += decodeXml(raw);
  };

  while (i < xml.length) {
    const lt = xml.indexOf('<', i);
    if (lt < 0) { addText(xml.slice(i)); break; }
    addText(xml.slice(i, lt));
    if (xml.startsWith('<?', lt)) {
      const end = xml.indexOf('?>', lt + 2);
      if (end < 0) throw new Error('an unclosed processing instruction');
      if (xml.startsWith('<?xml', lt) && /^<\?xml[ \t\n?]/.test(xml.slice(lt, lt + 6)) && lt !== 0) throw new Error('an XML declaration not at the start');
      i = end + 2;
      continue;
    }
    if (xml.startsWith('<!--', lt)) {
      const end = xml.indexOf('-->', lt + 4);
      if (end < 0) throw new Error('an unclosed comment');
      i = end + 3;
      continue;
    }
    if (xml.startsWith('<![CDATA[', lt)) {
      if (!stack.length) throw new Error('character data outside the root element');
      const end = xml.indexOf(']]>', lt + 9);
      if (end < 0) throw new Error('unclosed character data');
      stack[stack.length - 1]!.el.text += xml.slice(lt + 9, end);
      i = end + 3;
      continue;
    }
    if (xml.startsWith('<!', lt)) throw new Error('a document type or declaration, which is not read');

    // A tag: find its end outside quotes.
    let j = lt + 1;
    let quote = '';
    for (; j < xml.length; j++) {
      const ch = xml[j]!;
      if (quote) { if (ch === quote) quote = ''; }
      else if (ch === '"' || ch === "'") quote = ch;
      else if (ch === '<') throw new Error('a "<" inside a tag');
      else if (ch === '>') break;
    }
    if (j >= xml.length) throw new Error('an unclosed tag');
    const inner = xml.slice(lt + 1, j);
    i = j + 1;

    if (inner.startsWith('/')) {
      const qname = inner.slice(1).trim();
      const top = stack.pop();
      if (!top || top.qname !== qname) throw new Error(`a closing </${qname}> that does not match`);
      continue;
    }
    const selfClosing = inner.endsWith('/');
    const body = selfClosing ? inner.slice(0, -1) : inner;
    const m = /^([^ \t\n]+)/.exec(body);
    const qname = m ? m[1]! : '';
    if (!NAME.test(qname)) throw new Error(`a bad element name "${qname}"`);
    if (!stack.length && root) throw new Error('a second root element');

    // Attributes, quote-aware.
    const raw: [string, string][] = [];
    const attrPart = body.slice(qname.length);
    const re = /[ \t\n]+([^ \t\n=]+)[ \t\n]*=[ \t\n]*("([^"]*)"|'([^']*)')/y;
    let pos = 0;
    while (pos < attrPart.length) {
      if (/^[ \t\n]*$/.test(attrPart.slice(pos))) break;
      re.lastIndex = pos;
      const a = re.exec(attrPart);
      if (!a) throw new Error(`a malformed attribute in <${qname}>`);
      if (!NAME.test(a[1]!)) throw new Error(`a bad attribute name "${a[1]}"`);
      const value = a[3] ?? a[4] ?? '';
      if (value.includes('<')) throw new Error('a "<" in an attribute value');
      raw.push([a[1]!, decodeXml(value).replace(/[\t\n]/g, ' ')]);
      pos = re.lastIndex;
    }

    const parentNs = stack.length ? stack[stack.length - 1]!.ns : new Map<string, string>();
    let ns = parentNs;
    for (const [k, v] of raw) {
      if (k === 'xmlns' || k.startsWith('xmlns:')) {
        if (++declarations > limits.maxDeclarations) throw new Error('too many namespace declarations');
        if (v === NS_XMLNS || v === NS_XML) throw new Error('a reserved namespace declared');
        if (ns === parentNs) ns = new Map(parentNs);
        ns.set(k === 'xmlns' ? '' : k.slice(6), v);
      }
    }
    const { uri, local } = resolve(qname, ns, false);
    const attrs = new Map<string, string>();
    for (const [k, v] of raw) {
      if (k === 'xmlns' || k.startsWith('xmlns:')) continue;
      const r = resolve(k, ns, true);
      const key = r.uri ? `${r.uri}|${r.local}` : r.local;
      if (attrs.has(key)) throw new Error(`a repeated attribute "${k}"`);
      attrs.set(key, v);
    }
    if (++elements > limits.maxElements) throw new Error('too many elements');
    const el: XmlElement = { ns: uri, name: local, attrs, children: [], text: '' };
    if (stack.length) stack[stack.length - 1]!.el.children.push(el);
    else root = el;
    if (!selfClosing) {
      if (stack.length + 1 > limits.maxDepth) throw new Error('elements nested too deep');
      stack.push({ qname, el, ns });
    }
  }
  if (stack.length) throw new Error(`<${stack[stack.length - 1]!.qname}> is never closed`);
  if (!root) throw new Error('no root element');
  return root;
}

/** The first child with this namespace and local name. */
export function child(el: XmlElement | undefined | null, ns: string, name: string): XmlElement | undefined {
  return el?.children.find((c) => c.ns === ns && c.name === name);
}

/** Every child with this namespace and local name. */
export function childrenOf(el: XmlElement | undefined | null, ns: string, name: string): XmlElement[] {
  return el ? el.children.filter((c) => c.ns === ns && c.name === name) : [];
}

/** Follows a path of [ns, name] steps through first children. */
export function path(el: XmlElement | undefined | null, ...steps: [string, string][]): XmlElement | undefined {
  let cur: XmlElement | undefined | null = el;
  for (const [ns, name] of steps) cur = child(cur, ns, name);
  return cur ?? undefined;
}

/** Every descendant (depth first, document order) with this namespace and local name. */
export function descendants(el: XmlElement, ns: string, name: string, out: XmlElement[] = []): XmlElement[] {
  for (const c of el.children) {
    if (c.ns === ns && c.name === name) out.push(c);
    descendants(c, ns, name, out);
  }
  return out;
}
