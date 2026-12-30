#!/usr/bin/env node
// Copies scripts/git-hooks/ into this clone's hooks folder. Other hooks there stay; a different one with the same name is not replaced.
import { execFileSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const from = fileURLToPath(new URL('./git-hooks/', import.meta.url));
const to = path.resolve(execFileSync('git', ['rev-parse', '--git-path', 'hooks'], { encoding: 'utf8' }).trim());
mkdirSync(to, { recursive: true });
for (const name of readdirSync(from)) {
  const target = path.join(to, name);
  if (existsSync(target) && !readFileSync(target, 'utf8').includes('check-private-names.mjs')) {
    console.error(`${target} already exists: add the command from scripts/git-hooks/${name} to it by hand.`);
    process.exitCode = 1;
    continue;
  }
  copyFileSync(path.join(from, name), target);
  chmodSync(target, 0o755);
  console.log(`Installed ${target}`);
}
