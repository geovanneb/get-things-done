#!/usr/bin/env node
/**
 * The speaker popover (Who is Speaker N?) and buttons carrying a long name fit their box: nothing in them scrolls sideways,
 * with a long person name and long transcript lines, at phone, tablet and desktop widths. A page-level check
 * (`document.scrollWidth <= innerWidth`) cannot see this: the popover body scrolls by itself, so the page never grows.
 *
 * Runs the built app on a throwaway fictional workspace (its own HOME). Needs `npm run build` and Playwright:
 *   npm i --no-save playwright && npx playwright install chromium
 *   node scripts/speaker-popover-check.mjs
 */
/* global document, getComputedStyle */
import { closeTestWorkspace } from './close-test-workspace.mjs';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { fileURLToPath } from 'node:url';
import { spawn, execFileSync } from 'node:child_process';
import { chromium } from 'playwright';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const out = path.join(root, '.visual-output/speaker-popover');
await fs.mkdir(out, { recursive: true });

/** Elements inside `selector` that reach past its right edge, and how far the box scrolls sideways. */
function overflowIn(selector) {
  const box = document.querySelector(selector);
  if (!box) return { found: false, scroll: 0, offenders: [] };
  const edge = box.getBoundingClientRect().right;
  const offenders = [];
  for (const el of box.querySelectorAll('*')) {
    const r = el.getBoundingClientRect();
    if (r.width > 0 && r.right > edge + 1)
      offenders.push(
        `${el.tagName.toLowerCase()}.${String(el.className || '').split(' ')[0]} "${(el.textContent || '').trim().slice(0, 40)}" +${Math.round(r.right - edge)}px`,
      );
  }
  // Only boxes that can scroll count: a line shortened with an ellipsis hides its overflow on purpose.
  const scrollers = [box, ...box.querySelectorAll('*')]
    .filter((el) => ['auto', 'scroll'].includes(getComputedStyle(el).overflowX))
    .map((el) => el.scrollWidth - el.clientWidth);
  return { found: true, scroll: Math.max(0, ...scrollers), offenders: offenders.slice(0, 5) };
}

/** Each pair of answers to a hint (Use / Not them) stays on one line, side by side, wherever the hint is shown. */
function answersTogether() {
  const pairs = [];
  for (const use of document.querySelectorAll('button')) {
    if (!['Use', 'Use name'].includes((use.textContent || '').trim())) continue;
    const not = [...use.parentElement.querySelectorAll('button')].find(
      (b) => (b.textContent || '').trim() === 'Not them',
    );
    if (!not) continue;
    const a = use.getBoundingClientRect(),
      b = not.getBoundingClientRect();
    pairs.push({ together: Math.abs(a.top - b.top) < 2 && b.left > a.left });
  }
  return { count: pairs.length, apart: pairs.filter((p) => !p.together).length };
}

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'gtd-speaker-popover-'));
const home = path.join(tmp, 'home');
const ws = path.join(tmp, 'ws');
await fs.mkdir(home);
const env = { ...process.env, HOME: home, USERPROFILE: home, ESB_WORKSPACE_PATH: ws, GTD_DISABLE_UPDATES: '1' };
let server;
let browser;
let failures = 0;
try {
  execFileSync(
    process.execPath,
    [root + '/bin/gtd.js', 'init', '-y', '-d', ws, '--name', 'Alex Morgan', '--role', 'COO', '--org', 'Northwind Labs'],
    { env, stdio: 'pipe' },
  );
  const listener = net.createServer();
  await new Promise((r) => listener.listen(0, '127.0.0.1', r));
  const port = listener.address().port;
  await new Promise((r) => listener.close(r));
  const base = `http://127.0.0.1:${port}`;
  server = spawn(process.execPath, [root + '/dist/server/index.js'], {
    env: { ...env, PORT: String(port), ESB_UI_PATH: root + '/dist/ui', NODE_ENV: 'production' },
    stdio: 'ignore',
  });
  for (let i = 0; i < 100; i++) {
    if (
      await fetch(base + '/health').then(
        (r) => r.ok,
        () => false,
      )
    )
      break;
    await new Promise((r) => setTimeout(r, 100));
  }
  // A fictional person with a long name, as real names can be.
  const created = await fetch(base + '/api/stakeholders', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      type: 'person',
      name: 'Maximiliana Alexandrina Fitzgerald-Montgomery',
      role: 'Program lead',
      organization: 'Northwind Labs',
      influence: 'high',
    }),
  });
  if (!created.ok) throw new Error(`creating the fictional person: ${created.status} ${await created.text()}`);
  const person = await created.json();
  const other = await fetch(base + '/api/stakeholders', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      type: 'person',
      name: 'Bartholomew Alexander Kensington-Whitfield',
      role: 'Engineering lead',
      organization: 'Northwind Labs',
      influence: 'medium',
    }),
  });
  if (!other.ok) throw new Error(`creating the second fictional person: ${other.status} ${await other.text()}`);
  const suggestedPerson = await other.json();
  const model = JSON.parse(
    execFileSync(
      process.execPath,
      [
        '-e',
        "console.log(JSON.stringify(require(process.cwd()+'/dist/server/services/transcriptionModels.js').SPEAKER_MODEL.files[1].sha256))",
      ],
      { env, encoding: 'utf8', cwd: root },
    ),
  );
  const long =
    'So this is the detailed implementation plan, and the other detailed proposal is the one we review next week with everyone who could not join today, including the readiness items.';
  const transcript =
    '```text\n' +
    `[00:00:00 → 00:00:12] Speaker 1\n  ${long}\n` +
    `[00:00:12 → 00:00:24] Speaker 2\n  ${long}\n` +
    `[00:00:24 → 00:00:36] Speaker 1\n  ${long}\n` +
    '```\n';
  const fixture = String.raw`
 const {MeetingDigestService}=require(process.cwd()+'/dist/server/services/meetingDigestService.js');
 (async()=>{const q=new MeetingDigestService();const [p,text,o,model]=JSON.parse(process.argv[1]);
 const m=await q.createMeeting({title:'Fictional planning review',meeting_date:'2026-11-04',participants:[{name:p.name,ref:p.id}]});
 const data=Buffer.alloc(16000*2*36),h=Buffer.alloc(44);h.write('RIFF');h.writeUInt32LE(36+data.length,4);h.write('WAVE',8);h.write('fmt ',12);h.writeUInt32LE(16,16);h.writeUInt16LE(1,20);h.writeUInt16LE(1,22);h.writeUInt32LE(16000,24);h.writeUInt32LE(32000,28);h.writeUInt16LE(2,32);h.writeUInt16LE(16,34);h.write('data',36);h.writeUInt32LE(data.length,40);await q.addFile(m.id,'call.wav',Buffer.concat([h,data]));
 await q.addFile(m.id,'call.transcript.md',Buffer.from(text));
 await q.withQueue(async()=>{const x=await q.loadMeeting(m.id);const sha=x.files.find(f=>f.name==='call.transcript.md').sha256;
 x.files.find(f=>f.name==='call.wav').recording={status:'done',transcript:'call.transcript.md',transcript_sha256:sha,seconds:36,speaker_names:{transcript_sha256:sha,names:[{label:'Speaker 1',name:p.name,ref:p.id}]},speaker_voices:{transcript_sha256:sha,voices:[{label:'Speaker 1',intervals:[[0.2,11.8],[24.2,35.8]],seconds:23.2},{label:'Speaker 2',intervals:[[12.2,23.8]],seconds:11.6}]},speaker_suggestions:{transcript_sha256:sha,model_sha256:model,items:[{label:'Speaker 2',ref:o.id,score:0.82}]}};await q.saveMeeting(x);});console.log(m.id)})();`;
  const id = execFileSync(
    process.execPath,
    ['-e', fixture, JSON.stringify([person, transcript, suggestedPerson, model])],
    {
      env,
      encoding: 'utf8',
      cwd: root,
    },
  ).trim();

  browser = await chromium.launch();
  for (const theme of ['light', 'dark'])
    for (const width of [390, 768, 1280]) {
      const context = await browser.newContext({ viewport: { width, height: 900 }, reducedMotion: 'reduce' });
      await context.addInitScript((t) => localStorage.setItem('gtd:theme', t), theme);
      // Recognize known voices on, so the popover shows everything it can (Remember voice included).
      await context.route('**/api/voiceprints', (route) =>
        route.request().method() === 'GET'
          ? route.fulfill({
              json: {
                enabled: true,
                setting: true,
                speakers: true,
                speaker_model: true,
                consent_version: 1,
                consent_text: '{person} agreed.',
                min_seconds: 10,
                prints: [
                  {
                    ref: suggestedPerson.id,
                    name: suggestedPerson.name,
                    stakeholder: true,
                    damaged: false,
                    stale_model: false,
                    old_consent: false,
                    ready: true,
                    seconds: 40,
                    samples: 3,
                    meetings: 1,
                    consent: null,
                    updated_at: null,
                  },
                ],
                moved: [],
              },
            })
          : route.continue(),
      );
      const page = await context.newPage();
      const errors = [];
      page.on('pageerror', (e) => errors.push(e.message));
      await page.goto(base + '/meetings/' + id);
      for (const label of ['Speaker 1', 'Speaker 2']) {
        const opener = page.locator('.gtd-reading-box__speaker').filter({ hasText: label }).first();
        await opener.waitFor();
        await opener.click();
        await page.locator('.gtd-popover').waitFor();
        await page.waitForTimeout(150);
        const result = await page.evaluate(overflowIn, '.gtd-popover');
        if (label === 'Speaker 2') {
          const pair = await page.evaluate(answersTogether);
          if (pair.count < 1 || pair.apart) {
            failures++;
            console.log(`FAIL suggestion answers together in the popover @${width} ${theme}: ${JSON.stringify(pair)}`);
          } else console.log(`PASS suggestion answers together in the popover @${width} ${theme}`);
        }
        const name = `popover ${label} @${width} ${theme}`;
        await page
          .locator('.gtd-popover')
          .screenshot({ path: path.join(out, `${label.replace(' ', '-')}-${width}-${theme}.png`) });
        if (!result.found || result.scroll > 1 || result.offenders.length) {
          failures++;
          console.log(
            `FAIL ${name}: scrolls ${result.scroll}px sideways; past the edge: ${result.offenders.join('; ') || 'none'}`,
          );
        } else console.log(`PASS ${name}`);
        await page.keyboard.press('Escape');
        await page.locator('.gtd-popover').waitFor({ state: 'hidden' });
      }
      // The speaker list (Edit speakers) shows the same hint in a narrower column.
      const toggle = page.getByRole('button', { name: /^(Edit|Show|Hide) speakers$/ }).first();
      if ((await toggle.getAttribute('aria-expanded')) !== 'true') await toggle.click();
      await page.waitForTimeout(150);
      const listed = await page.evaluate(answersTogether);
      if (listed.count < 1 || listed.apart) {
        failures++;
        console.log(
          `FAIL suggestion answers together in the speaker list @${width} ${theme}: ${JSON.stringify(listed)}`,
        );
      } else console.log(`PASS suggestion answers together in the speaker list @${width} ${theme}`);
      await page.screenshot({ path: path.join(out, `speaker-list-${width}-${theme}.png`), fullPage: true });
      // A button whose label carries a long name (Remember <name>'s voice again, in Voices to learn) wraps inside a
      // narrow box instead of running past it.
      const wrapped = await page.evaluate((label) => {
        const box = document.createElement('div');
        box.style.cssText = 'width: 220px; display: flex; flex-direction: column; padding: 4px;';
        const button = document.createElement('button');
        button.className = 'gtd-btn gtd-btn--secondary gtd-btn--sm gtd-btn--wrap';
        button.textContent = label;
        box.append(button);
        document.body.append(box);
        const b = button.getBoundingClientRect(),
          r = box.getBoundingClientRect();
        const result = {
          inside: b.right <= r.right + 1,
          scroll: button.scrollWidth - button.clientWidth,
          lines: b.height > 30,
        };
        box.remove();
        return result;
      }, "Remember Maximiliana Alexandrina Fitzgerald-Montgomery's voice again");
      if (!wrapped.inside || wrapped.scroll > 1 || !wrapped.lines) {
        failures++;
        console.log(`FAIL long-name button wraps @${width} ${theme}: ${JSON.stringify(wrapped)}`);
      } else console.log(`PASS long-name button wraps @${width} ${theme}`);
      if (errors.length) {
        failures++;
        console.log(`FAIL page errors @${width} ${theme}: ${errors.join(' | ')}`);
      }
      await context.close();
    }
} finally {
  await browser?.close();
  await closeTestWorkspace(server, tmp);
}
if (failures) {
  console.error(`${failures} speaker popover check(s) failed`);
  process.exit(1);
}
console.log('Speaker popover checks passed');
