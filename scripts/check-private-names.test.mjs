import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { matcher, problemsIn } from './check-private-names.mjs';

// Invented, and joined here so that this file passes its own check.
const kanji = ['青空', '一郎'].join(' ');
const script = fileURLToPath(new URL('./check-private-names.mjs', import.meta.url));

test('a Japanese full name must be on the fictional list, whatever space it uses', () => {
  assert.equal(problemsIn(`<v ${kanji}>`, null).length, 1);
  assert.equal(problemsIn(kanji.replace(' ', '\u3000'), null).length, 1);
  assert.deepEqual(problemsIn('岡部 陽翔 と 田中　結衣', null), []);
  assert.deepEqual(problemsIn('予算は来週確認します。', null), []);
});

test('the private list matches either order, either script and any case, as whole words', () => {
  const names = matcher(['# comment', `Zephyr Quill (${kanji})`, 'WXYZ', 'ONE', '!Alex Morgan', 'Alex Morgan']);
  for (const text of ['Quill Zephyr', 'zephyr quill', 'WXYZ plan', kanji.replace(' ', '')]) {
    assert.ok(problemsIn(text, names).some((p) => p.why === 'on the private list'), text);
  }
  for (const text of ['one more', 'AWXYZB', 'Alex Morgan', 'Zephyr']) assert.deepEqual(problemsIn(text, names), [], text);
  assert.equal(matcher(['', '# nothing']), null);
});

test('stakeholders of a local workspace are caught in a staged file, a commit and a message; CI output hides the name', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'gtd-names-'));
  try {
    const repo = path.join(dir, 'repo');
    const people = path.join(dir, 'ws', 'stakeholders', 'people');
    for (const d of [repo, people, path.join(dir, '.gtd')]) mkdirSync(d, { recursive: true });
    writeFileSync(path.join(dir, '.gtd', 'config.json'), JSON.stringify({ workspace_path: path.join(dir, 'ws'), recent_workspaces: [] }));
    writeFileSync(path.join(people, 'STK-0001.md'), '---\nname: "Zephyr Quill"\norganization: Wxyzcorp\n---\n');
    writeFileSync(path.join(people, 'STK-0002.md'), '---\nname: Me (myself)\n---\n');
    // Git hooks export GIT_DIR and friends: they must not point these commands at the real repository.
    const env = Object.fromEntries(Object.entries({ ...process.env, HOME: dir, USERPROFILE: dir, CI: '', PRIVATE_NAMES: '' }).filter(([k]) => !k.startsWith('GIT_')));
    const git = (...args) => assert.equal(spawnSync('git', args, { cwd: repo, env }).status, 0, args.join(' '));
    const run = (args, extra = {}) => spawnSync(process.execPath, [script, ...args], { cwd: repo, env: { ...env, ...extra }, encoding: 'utf8' });
    git('init', '-q');
    writeFileSync(path.join(repo, 'a.md'), 'By myself\nAsk Quill Zephyr\n');
    git('add', 'a.md');
    const staged = run(['--staged', '--local']);
    assert.equal(staged.status, 1);
    assert.match(staged.stderr, /a\.md:2 .*Quill Zephyr/);
    assert.doesNotMatch(staged.stderr, /a\.md:1 /, 'a placeholder is not a name');
    assert.equal(run(['--staged']).status, 0, 'without --local the workspace is not read');
    git('-c', 'user.name=T', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'x');
    const ci = run(['--ref', 'HEAD'], { CI: 'true', PRIVATE_NAMES: 'Zephyr Quill\n' });
    assert.equal(ci.status, 1);
    assert.match(ci.stderr, /a\.md:2/);
    assert.doesNotMatch(ci.stderr, /Quill/);
    const message = path.join(dir, 'message');
    writeFileSync(message, 'feat: export for wxyzcorp\n');
    assert.equal(run(['--text', message, '--local']).status, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
