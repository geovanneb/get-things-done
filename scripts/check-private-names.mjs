#!/usr/bin/env node
// Privacy harness: keeps real people and clients out of this public repository.
// How to set it up is in CONTRIBUTING.md, "Private names".
//
//   node scripts/check-private-names.mjs                 check the working tree (npm test runs this)
//   node scripts/check-private-names.mjs --staged        check what is about to be committed
//   node scripts/check-private-names.mjs --ref <commit>  check a commit without checking it out
//   node scripts/check-private-names.mjs --text <file>   check a commit message or a PR description
//   add --local to also compare with your own workspaces (the git hooks do)
//
// Two rules:
// 1. A Japanese full name ("family given") must be one of the fictional names below.
// 2. Nothing may match the private list: PRIVATE_NAMES (one per line, a secret in CI) and, with --local,
//    ~/.gtd/private-names.txt plus the stakeholders of your workspaces. The list itself is never committed.
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Invented names, and repeated words that only look like one. Add a name here only if you made it up.
const FICTIONAL = new Set(['岡部 陽翔', '田中 結衣', '佐藤 健二', '佐藤 花', '山田 太郎', '長谷川 健太郎', '小林木村佐藤 真理子',
  '議事録 議事録', '漢字 漢字']);
const HAN_NAME = /(?<!\p{Script=Han})\p{Script=Han}{1,6} +\p{Script=Han}{1,4}(?!\p{Script=Han})/gu;
const HAN = /\p{Script=Han}/u;
// Written in a stakeholder's name field, but not a name.
const PLACEHOLDER = /^(myself|unknown)$/i;
// Hashes, not prose.
const SKIP = /(^|\/)package-lock\.json$/;

const normalize = (s) => s.normalize('NFKC').replace(/\s+/g, ' ').trim();

/** Every written form of a stored name: "Family Given (Japanese form)" also gives each half, the other order, and no space. */
export function formsOf(raw) {
  const forms = new Set();
  for (const piece of [raw, ...raw.normalize('NFKC').split(/[()]/)]) {
    const name = normalize(piece);
    const words = name.split(' ');
    forms.add(name);
    if (words.length === 2) forms.add(`${words[1]} ${words[0]}`);
    if (HAN.test(name)) forms.add(name.replace(/ /g, ''));
  }
  // Shorter ones ("ONE", "IT") are also ordinary words.
  return [...forms].filter((f) => f.length >= (HAN.test(f) ? 2 : 4) && !PLACEHOLDER.test(f));
}

/** One matcher for the whole list; a line starting with "!" allows that term. Null when there is nothing to look for. */
export function matcher(lines) {
  const clean = lines.map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
  const allowed = new Set(clean.filter((l) => l.startsWith('!')).flatMap((l) => formsOf(l.slice(1))).map((f) => f.toLowerCase()));
  const forms = [...new Set(clean.filter((l) => !l.startsWith('!')).flatMap(formsOf).map((f) => f.toLowerCase()))].filter((f) => !allowed.has(f));
  if (!forms.length) return null;
  const source = forms.sort((a, b) => b.length - a.length).map((f) => {
    const text = f.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return HAN.test(f) ? text : `(?<![\\p{L}\\p{N}])${text}(?![\\p{L}\\p{N}])`;
  });
  return new RegExp(source.join('|'), 'iu');
}

/** What is wrong with one line of text. */
export function problemsIn(line, privateNames) {
  const text = line.normalize('NFKC').replace(/\s+/g, ' ');
  const found = [...text.matchAll(HAN_NAME)].map((m) => m[0]).filter((n) => !FICTIONAL.has(n.replace(/ +/g, ' ')))
    .map((term) => ({ term, why: 'Japanese full name that is not in the fictional list' }));
  const hit = privateNames?.exec(text);
  if (hit) found.push({ term: hit[0], why: 'on the private list' });
  return found;
}

/** The people and organizations of the workspaces the app knows on this computer. Read only, never sent anywhere. */
export function workspaceNames(home) {
  const config = path.join(home, '.gtd', 'config.json');
  if (!existsSync(config)) return [];
  const { workspace_path, recent_workspaces = [] } = JSON.parse(readFileSync(config, 'utf8'));
  const names = [];
  for (const entry of new Set([workspace_path, ...recent_workspaces.map((w) => (typeof w === 'string' ? w : w?.path))])) {
    const dir = entry && path.join(entry, 'stakeholders');
    if (!dir || !existsSync(dir)) continue;
    for (const file of readdirSync(dir, { recursive: true })) {
      if (!String(file).endsWith('.md')) continue;
      const head = /^---\r?\n([\s\S]*?)\r?\n---/.exec(readFileSync(path.join(dir, String(file)), 'utf8'))?.[1] ?? '';
      for (const m of head.matchAll(/^(?:name|organization):[ \t]*(.+)$/gm)) names.push(m[1].trim().replace(/^(['"])(.*)\1$/, '$2'));
    }
  }
  return names;
}

/** Names that are public on purpose: the author in package.json and whoever commits from this clone. */
function publicNames() {
  const { author } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  let committer = '';
  try { committer = git('config', 'user.name').trim(); } catch { /* not set */ }
  return [typeof author === 'string' ? author.replace(/\s*[<(].*$/, '') : author?.name, committer].filter(Boolean).map((n) => `!${n}`);
}

const git = (...args) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 1024 ** 3 });

/** [place, text] for every line of every text file, and every file name. */
function linesOf(option, value) {
  if (option === '--text') return readFileSync(value, 'utf8').split('\n').map((text, i) => [`text:${i + 1}`, text]);
  const where = { '--staged': ['--cached'], '--ref': [value] }[option] ?? ['--untracked'];
  const strip = option === '--ref' ? value.length + 1 : 0;
  const files = new Set();
  const lines = git('grep', '-I', '-n', '-z', '--full-name', ...(option === '--ref' ? ['-e', '', ...where] : [...where, '-e', '']), '--', ':/')
    .split('\n').flatMap((row) => {
      const [file, number, text] = row.split('\0');
      if (text === undefined || SKIP.test(file)) return [];
      files.add(file.slice(strip));
      return [[`${file.slice(strip)}:${number}`, text]];
    });
  return [...lines, ...[...files].map((file) => [`${file} (file name)`, file])];
}

function main(argv) {
  const local = argv.includes('--local');
  const [option, value] = argv.filter((a) => a !== '--local');
  if ((option && !['--staged', '--ref', '--text'].includes(option)) || (['--ref', '--text'].includes(option) && !value)) {
    console.error('Use: check-private-names.mjs [--staged | --ref <commit> | --text <file>] [--local]');
    return 2;
  }
  const list = (process.env.PRIVATE_NAMES ?? '').split('\n');
  if (local) {
    const own = path.join(homedir(), '.gtd', 'private-names.txt');
    list.push(...workspaceNames(homedir()), ...publicNames());
    if (existsSync(own)) list.push(...readFileSync(own, 'utf8').split('\n'));
  }
  const names = matcher(list);
  // CI logs are public: say where, never what.
  const found = linesOf(option, value).flatMap(([place, text]) => problemsIn(text, names)
    .map((p) => `${place}  ${p.why}${process.env.CI ? '' : `: ${p.term}`}`));
  if (found.length) {
    console.error(`Possible real names:\n  ${found.join('\n  ')}\nUse a fictional name instead (see CONTRIBUTING.md, "Private names").`);
    return 1;
  }
  console.log(`Private names OK${names ? '' : ' (no private list here: only Japanese full names were checked)'}`);
  return 0;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2));
