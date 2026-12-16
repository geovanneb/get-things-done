import { VoiceprintService } from './service';

/**
 * When the speaker model changes, voices remembered with the earlier one are remembered again by themselves from the
 * recordings still kept (`VoiceprintService.relearnStale`). A pass runs a minute after the dashboard starts and after
 * transcription settings or models change (the new model finishing its download is one), at most once every few
 * minutes: a pass with nothing to do only lists the remembered voices. Timers never keep the process alive.
 */

const START_DELAY_MS = 60_000;
const SETTLE_MS = 5_000;
const MIN_GAP_MS = 5 * 60_000;

let timer: NodeJS.Timeout | null = null;
let last = 0;

export function scheduleRelearn(delay = SETTLE_MS, service: () => Pick<VoiceprintService, 'relearnStale'> = () => new VoiceprintService()): void {
  if (timer) return;
  const wait = Math.max(delay, last + MIN_GAP_MS - Date.now());
  timer = setTimeout(() => {
    timer = null;
    last = Date.now();
    void service().relearnStale()
      .then((n) => { if (n) console.log(`[voiceprints] Remembered ${n} voice${n === 1 ? '' : 's'} again with the current speaker model`); })
      .catch((err: Error) => console.error(`[voiceprints] Remembering voices again: ${err.message}`));
  }, wait);
  timer.unref();
}

export function startRelearn(): void { scheduleRelearn(START_DELAY_MS); }

export function stopRelearn(): void {
  if (timer) clearTimeout(timer);
  timer = null;
}
