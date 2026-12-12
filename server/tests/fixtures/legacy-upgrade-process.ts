// A fresh dashboard process for the legacy upgrade tests: one job pass, or ledger writes, against ESB_WORKSPACE_PATH.
import fs from 'node:fs';
import { recordUpgradeFailure, upgradeLegacyMeetings } from '../../src/services/legacyMeetingUpgrade';

async function main(): Promise<void> {
  const at = new Date(process.env['AT'] ?? '2026-12-01T10:00:00.000Z');
  if (process.env['MODE'] === 'count') {
    const key = process.env['KEY']!;
    let last = 0;
    for (let i = 0; i < Number(process.env['TIMES'] ?? '1'); i++) last = await recordUpgradeFailure(key, at);
    console.log(JSON.stringify({ last }));
    return;
  }
  const failing = process.env['FAIL_MEETING'];
  const rename = fs.promises.rename;
  (fs.promises as { rename: typeof rename }).rename = async (from, to) => {
    if (failing && String(from).includes(`.${failing}.`) && String(from).endsWith('.draft')) throw Object.assign(new Error('stopped'), { code: 'EIO' });
    return rename(from, to);
  };
  const GB = 1024 ** 3;
  const results = await upgradeLegacyMeetings({ disk: async () => ({ free: 500 * GB, total: 1000 * GB }), now: () => at, pause: async () => {} });
  console.log(JSON.stringify(results.map((r) => [r.meeting, r.result])));
}

main().catch((err: Error) => { console.error(err.message); process.exit(1); });
