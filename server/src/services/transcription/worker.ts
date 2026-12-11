/**
 * The transcription worker: a child process the dashboard starts for one job and ends afterwards, so the model's
 * memory (up to about 4 GB) and any crash of the native engine stay out of the dashboard.
 *
 * Messages in (one request per process): { type: 'version' } | { type: 'check', model } | { type: 'transcribe', model, wav, language }
 *               | { type: 'follow', model, wav, language }, then for a follow job { type: 'committed' | 'end', bytes }
 *                 and { type: 'language', at, language }
 * Messages out: { type: 'version', version } | { type: 'loaded', ms } | { type: 'progress', done, total }
 *               | { type: 'segment', start, end, text } | { type: 'done', seconds, segments } | { type: 'error', message }
 */
import * as fsp from 'fs/promises';
import * as path from 'path';
import { Worker } from 'worker_threads';
import type { EngineModel, HeardVoiceReply, WorkerControl, WorkerRequest, WorkerReply } from './protocol';
import { languageAt, type LanguageChange } from './languages';
import { contextRange, cutsAround, RecentAudio, SHORTEST_TURN, soundTurns, speakerCuts, speakerOf, speakerTurns, splitAtChanges, splitLong, type Part, type SpeakerTurn } from './parts';
import { markRepeats } from './repeats';
import { readWavFormat, wavChunks, WavError } from './wav';
import { HelperError, startHelper } from './whisperHelper';
import { detectedLanguage } from './languageSuggestion';
import { centroid, cleanIntervals, compact, secondsOf, MIN_SAMPLE_SECONDS, type Interval } from './voices';
import { MERGE_SAMPLES, mergeClusters, mergedSpeakerTurns, shareSamples, type Cluster } from './merge';

const SAMPLE_RATE = 16000;
/** Enough for the context around any part: a stretch is cut well before this. */
const RECENT_SAMPLES = 30 * SAMPLE_RATE;
/** Voice detection tries to end a stretch of speech by this length; see `splitLong` for the real limit. */
const VAD_LONGEST_SECONDS = 20;
/**
 * Silence that ends a part. Short clips give Whisper little to go on, so after a meeting parts run until 2 seconds of
 * silence, keeping sentences whole. While recording they end at half a second, or the text would wait for a long pause.
 * Meetily makes the same choice.
 */
const SILENCE_SECONDS = { after: 2, live: 0.5 };
/** Parts shorter than this are not given to the language detector: they say little (see languageSuggestion.ts). */
const DETECT_MIN_SAMPLES = 2 * SAMPLE_RATE;

interface SherpaStream { acceptWaveform(input: { samples: Float32Array; sampleRate: number }): void }
interface SherpaRecognizer { createStream(): SherpaStream; decodeAsync(stream: SherpaStream): Promise<{ text: string; lang?: string }>; setConfig(config: unknown): void }
interface SherpaVad { acceptWaveform(samples: Float32Array): void; isEmpty(): boolean; front(enableExternalBuffer: boolean): { samples: Float32Array; start: number }; pop(): void; flush(): void }
interface SherpaResampler { resample(samples: Float32Array): Float32Array; flush(samples: Float32Array): Float32Array }
interface Sherpa {
  version?: string | (() => string);
  OfflineRecognizer: { createAsync(config: unknown): Promise<SherpaRecognizer> };
  Vad: new (config: unknown, bufferSeconds: number) => SherpaVad;
  LinearResampler: new (from: number, to: number) => SherpaResampler;
  OfflineSpeakerDiarization: new (config: unknown) => { process(samples: Float32Array): { start: number; end: number; speaker: number }[] };
  SpeakerEmbeddingExtractor: new (config: unknown) => SherpaExtractor;
}
interface SherpaOnlineStream { acceptWaveform(input: { samples: Float32Array; sampleRate: number }): void; inputFinished(): void }
interface SherpaExtractor { createStream(): SherpaOnlineStream; isReady(stream: SherpaOnlineStream): boolean; compute(stream: SherpaOnlineStream, enableExternalBuffer?: boolean): Float32Array }

/**
 * Messages still being written to the dashboard. A large one (a speakers job's voices) takes a while to write: ending
 * the process before it is written loses it, and the job's end with it.
 */
const writing = new Set<Promise<void>>();
function sendNow(reply: WorkerReply): void {
  if (!process.connected || !process.send) return;
  const written = new Promise<void>((resolve) => { process.send!(reply, undefined, {}, () => resolve()); });
  writing.add(written);
  void written.then(() => writing.delete(written));
}

/**
 * The job's end waits until its recognizer is closed: the dashboard frees the job's slot and model when it hears it,
 * and a GPU engine still running then would hold the model's memory into the next job.
 */
let ending: WorkerReply | null = null;
function send(reply: WorkerReply): void {
  if (reply.type === 'done' || reply.type === 'error') ending ??= reply;
  else sendNow(reply);
}

// The dashboard went away or stopped this job: nothing is waiting for the result. A GPU engine goes first.
const quit = () => { void (loaded?.abort() ?? starting?.() ?? Promise.resolve()).catch(() => {}).finally(() => process.exit(0)); };
process.on('disconnect', quit);

function loadSherpa(): Sherpa {
  // eslint-disable-next-line @typescript-eslint/no-require-imports -- native addon, loaded only inside the worker
  return require('sherpa-onnx-node') as Sherpa;
}

/** The engine reads this option from a file. By name, from the model's folder: the engine cannot open every path on Windows. */
const NO_ARENA_FILE = 'no-arena.config';
async function prepareNoArena(model: EngineModel): Promise<void> {
  const folder = path.dirname(model.files['encoder']!);
  await fsp.writeFile(path.join(folder, NO_ARENA_FILE), 'EnableCpuMemArena=0\n');
  process.chdir(folder);
}

/** The engine's settings for a model. Auto language is an empty string: each segment is detected on its own. */
function recognizerConfig(model: EngineModel, language: string): unknown {
  const lang = language === 'auto' ? '' : language;
  const modelConfig = model.kind === 'whisper'
    ? { whisper: { encoder: model.files.encoder, decoder: model.files.decoder, language: lang, task: 'transcribe', tailPaddings: -1 }, tokens: model.files.tokens }
    : { senseVoice: { model: model.files.model, language: lang, useInverseTextNormalization: 1 }, tokens: model.files.tokens };
  const provider = model.noArena ? `cpu:${NO_ARENA_FILE}` : 'cpu';
  return { featConfig: { sampleRate: SAMPLE_RATE, featureDim: 80 }, modelConfig: { ...modelConfig, numThreads: model.threads, provider, debug: 0 } };
}

/** What turns one part into text, whichever engine does it. One part at a time. */
interface Recognizer {
  /** `detected`: the language the part sounded like, when this model can tell even with another one set. */
  decode(samples: Float32Array, language: string): Promise<{ text: string; detected: string | null }>;
  close(): Promise<void>;
  /** Ends it at once; resolves once nothing of it runs any more. */
  abort(): Promise<void>;
}

/** The job's recognizer, closed when the job ends however it ends; before it has loaded, how to end its GPU engine. */
let loaded: Recognizer | null = null;
let starting: (() => Promise<void>) | null = null;

async function load(sherpa: Sherpa, model: EngineModel, language: string): Promise<Recognizer> {
  loaded = await loadRecognizer(sherpa, model, language);
  return loaded;
}

async function loadRecognizer(sherpa: Sherpa, model: EngineModel, language: string): Promise<Recognizer> {
  const started = performance.now();
  if (model.kind === 'whisper-cpp') {
    if (!model.helper || !model.files['model']) throw new HelperError('missing', 'The GPU engine is not part of this install');
    // Stopped by the dashboard: end the GPU engine before this process, not after, also while it still loads.
    process.on('SIGTERM', quit);
    const helper = await startHelper(model.helper, model.files['model'], {
      threads: model.threads,
      beforeLoad: (pid, abort) => {
        starting = abort;
        sendNow({ type: 'helper', pid });
        return new Promise<void>((resolve, reject) => {
          control.helperKnown = resolve;
          setTimeout(() => reject(new Error('the dashboard did not confirm it')), 30_000).unref();
        });
      },
    });
    send({ type: 'loaded', ms: Math.round(performance.now() - started), backend: helper.backend });
    // No detected language yet: the GPU engine's report is not checked like the CPU engine's.
    return { decode: async (samples, lang) => ({ text: (await helper.decode(samples, lang)).text, detected: null }), close: () => helper.close(), abort: () => helper.abort() };
  }
  if (model.noArena) await prepareNoArena(model);
  const recognizer = await sherpa.OfflineRecognizer.createAsync(recognizerConfig(model, language));
  send({ type: 'loaded', ms: Math.round(performance.now() - started) });
  let current = language;
  return {
    async decode(samples, lang) {
      if (lang !== current) {
        recognizer.setConfig(recognizerConfig(model, lang));
        current = lang;
      }
      const stream = recognizer.createStream();
      stream.acceptWaveform({ samples, sampleRate: SAMPLE_RATE });
      const result = await recognizer.decodeAsync(stream);
      // SenseVoice reports the language it heard even when another is set; Whisper only says what it was told,
      // unless it detects the language itself (Auto).
      const telling = model.kind === 'sensevoice' || (model.kind === 'whisper' && lang === 'auto');
      return { text: result.text, detected: telling ? detectedLanguage(result.lang) : null };
    },
    close: async () => {},
    abort: async () => {},
  };
}

/** Speech segments of limited length, cut at `silence` seconds of silence. */
function newVad(sherpa: Sherpa, model: EngineModel, silence: number): SherpaVad {
  return new sherpa.Vad({
    sileroVad: { model: model.vad, threshold: 0.5, minSilenceDuration: silence, minSpeechDuration: 0.25, windowSize: 512, maxSpeechDuration: VAD_LONGEST_SECONDS },
    sampleRate: SAMPLE_RATE, numThreads: 1, debug: 0,
  }, 60);
}

/** The language of a job, and what is known of the audio around its parts. */
interface Job { model: EngineModel; start: string; /** A live job: every part says what it sounded like. */ live?: boolean; /** Tells the language where the live model cannot. */ detector?: SherpaRecognizer; changes: LanguageChange[]; turns: SpeakerTurn[]; voiceCuts: number[]; shown: Map<number, number>; lastPart: number; audio: RecentAudio; previousEnd: number; ending: boolean }
const newJob = (model: EngineModel, start: string, changes: LanguageChange[], turns: SpeakerTurn[] = []): Job => ({ model, start, changes, turns, voiceCuts: speakerCuts(turns), shown: new Map(), lastPart: -1, audio: new RecentAudio(RECENT_SAMPLES), previousEnd: 0, ending: false });

/** The part with what can be had of its context, and where that starts and ends. */
function withContext(part: Part, next: number | null, job: Job): { samples: Float32Array; from: number; to: number } {
  const end = part.start + part.samples.length;
  // Context stays inside the voice of the part.
  const voice = cutsAround(job.voiceCuts, part.start / SAMPLE_RATE, end / SAMPLE_RATE);
  const nextCut = voice.after === null ? null : Math.round(voice.after * SAMPLE_RATE);
  const range = contextRange(part.start, end, {
    previousEnd: Math.max(job.previousEnd, Math.round(voice.before * SAMPLE_RATE)),
    next: next === null ? nextCut : nextCut === null ? next : Math.min(next, nextCut),
    heard: job.audio.seen, ending: job.ending,
  });
  // The part itself is always whole: context that is gone is only missed.
  const before = job.audio.slice(range.from, part.start) ?? new Float32Array(0);
  const after = job.audio.slice(end, range.to) ?? new Float32Array(0);
  const samples = new Float32Array(before.length + part.samples.length + after.length);
  samples.set(before);
  samples.set(part.samples, before.length);
  samples.set(after, before.length + part.samples.length);
  return { samples, from: part.start - before.length, to: end + after.length };
}

/** Recognizes each finished speech segment and sends it; returns how many had text. A part ends at a change of language. */
async function decodeAll(recognizer: Recognizer, vad: SherpaVad, job: Job): Promise<number> {
  let found = 0;
  while (!vad.isEmpty()) {
    // A copy: Electron, where this worker runs in the desktop app, refuses buffers that live in native memory.
    const segment = vad.front(false);
    vad.pop();
    const nextSegment = vad.isEmpty() ? null : vad.front(false).start;
    const parts = splitAtChanges(segment, job.changes.map((c) => c.at))
      .flatMap((part) => splitAtChanges(part, job.voiceCuts, SHORTEST_TURN))
      .flatMap((part) => splitLong(part));
    for (const [i, part] of parts.entries()) {
      // Here, between two decodes: a change arriving during a decode only joins the list.
      job.lastPart = (part.start + part.samples.length) / SAMPLE_RATE;
      const language = languageAt(job.start, job.changes, part.start / SAMPLE_RATE);
      const input = withContext(part, parts[i + 1]?.start ?? nextSegment, job);
      job.previousEnd = part.start + part.samples.length;
      const decoded = await recognizer.decode(input.samples, language);
      const text = markRepeats(decoded.text.trim());
      // A live model that cannot tell the language with one set (Whisper): the detector listens to parts long enough.
      // Only while a language is set: in Auto there is no suggestion to make, so no second model runs.
      if (job.live && job.detector && language !== 'auto' && decoded.detected === null && part.samples.length >= DETECT_MIN_SAMPLES) {
        try {
          const stream = job.detector.createStream();
          stream.acceptWaveform({ samples: input.samples, sampleRate: SAMPLE_RATE });
          decoded.detected = detectedLanguage((await job.detector.decodeAsync(stream)).lang);
        } catch {
          // Only a help for the suggestion: the live transcript goes on without it.
          job.detector = undefined;
        }
      }
      // For the language suggestion: the part's own speech, without its context, also when it found no words.
      if (job.live) send({ type: 'part', start: part.start / SAMPLE_RATE, end: (part.start + part.samples.length) / SAMPLE_RATE, detected: decoded.detected });
      if (text) {
        found++;
        const voice = speakerOf(part.start / SAMPLE_RATE, (part.start + part.samples.length) / SAMPLE_RATE, job.turns);
        // Numbered as the transcript meets them, so it always begins with Speaker 1.
        if (voice && !job.shown.has(voice)) job.shown.set(voice, job.shown.size + 1);
        const speaker = voice ? job.shown.get(voice) : undefined;
        send({ type: 'segment', start: input.from / SAMPLE_RATE, end: input.to / SAMPLE_RATE, text, ...(speaker ? { speaker } : {}) });
      }
    }
  }
  return found;
}

/** What the dashboard said about a recording being followed: saved so far, and sealed at. */
const control = { helperKnown: null as (() => void) | null, committed: 0, end: null as number | null, wake: null as (() => void) | null, changes: [] as LanguageChange[], lateLanguage: null as ((at: number) => boolean) | null, late: false };
function onControl(message: WorkerControl): void {
  if (message?.type === 'helper-known') control.helperKnown?.();
  if (message?.type === 'language') {
    control.changes.push({ at: message.at, language: message.language });
    if (control.lateLanguage?.(message.at)) control.late = true;
  }
  if (message?.type === 'committed' && Number.isSafeInteger(message.bytes)) control.committed = Math.max(control.committed, message.bytes);
  if (message?.type === 'end' && Number.isSafeInteger(message.bytes)) control.end = message.bytes;
  control.wake?.();
}

/**
 * Follows a recording as it is made. Reads only saved audio, waits when it has caught up, and once the recording is
 * sealed reads up to the sealed size, flushes the last speech and says exactly how much audio it covered.
 */
async function follow(sherpa: Sherpa, request: Extract<WorkerRequest, { type: 'follow' }>): Promise<void> {
  const recognizer = await load(sherpa, request.model, request.language);
  const vad = newVad(sherpa, request.model, SILENCE_SECONDS.live);
  // Loaded in Auto too, as a language can be set during the recording; it decodes only parts with one set.
  // Optional: a detector that does not load leaves the live transcript as it is, only without a suggested language.
  const detector = request.detector
    ? await sherpa.OfflineRecognizer.createAsync(recognizerConfig({ ...request.detector, threads: 1 }, 'auto')).catch(() => undefined)
    : undefined;
  const job = { ...newJob(request.model, request.language, control.changes), live: true, ...(detector ? { detector } : {}) };
  control.lateLanguage = (at) => job.lastPart > at;
  const file = await fsp.open(request.wav, 'r');
  const HEADER = 44;
  const STEP = 2 * SAMPLE_RATE * 2; // two seconds of audio per read
  let read = 0;
  let segments = 0;
  let pending = new Float32Array(0);
  let lastProgress = 0;
  try {
    for (;;) {
      const limit = control.end ?? control.committed;
      if (control.end !== null && (control.end < read || control.end % 2 !== 0)) throw new Error('The recording was sealed before what was already transcribed');
      if (read < limit) {
        const size = Math.min(limit - read, STEP) & ~1;
        const buffer = Buffer.alloc(size);
        for (let got = 0; got < size;) {
          const { bytesRead } = await file.read(buffer, got, size - got, HEADER + read + got);
          if (bytesRead === 0) throw new Error('The recording is shorter than what was saved');
          got += bytesRead;
        }
        const samples = new Float32Array(size / 2);
        for (let i = 0; i < samples.length; i++) samples[i] = buffer.readInt16LE(i * 2) / 32768;
        const all = new Float32Array(pending.length + samples.length);
        all.set(pending);
        all.set(samples, pending.length);
        let i = 0;
        job.audio.add(samples);
        for (; i + 512 <= all.length; i += 512) vad.acceptWaveform(all.subarray(i, i + 512));
        pending = all.slice(i);
        read += size;
        segments += await decodeAll(recognizer, vad, job);
        const done = read / (SAMPLE_RATE * 2);
        if (done - lastProgress >= 5) {
          lastProgress = done;
          send({ type: 'progress', done, total: (control.end ?? control.committed) / (SAMPLE_RATE * 2) });
        }
        continue;
      }
      if (control.end !== null) break;
      await new Promise<void>((resolve) => { control.wake = resolve; setTimeout(resolve, 1000); });
      control.wake = null;
    }
  } finally {
    await file.close();
  }
  if (pending.length) vad.acceptWaveform(pending);
  vad.flush();
  job.ending = true;
  segments += await decodeAll(recognizer, vad, job);
  send({ type: 'done', seconds: read / (SAMPLE_RATE * 2), segments, bytes: read, ...(control.late ? { late_language: true } : {}) });
}

async function transcribe(sherpa: Sherpa, request: Extract<WorkerRequest, { type: 'transcribe' }>): Promise<void> {
  const format = await readWavFormat(request.wav);
  const recognizer = await load(sherpa, request.model, request.language);
  const vad = newVad(sherpa, request.model, SILENCE_SECONDS.after);
  const resampler = format.sampleRate === SAMPLE_RATE ? null : new sherpa.LinearResampler(format.sampleRate, SAMPLE_RATE);
  let segments = 0;
  let fed = 0;
  let pending = new Float32Array(0);
  const job = newJob(request.model, request.language, request.changes ?? [], request.turns ?? []);
  const decode = async () => { segments += await decodeAll(recognizer, vad, job); };
  // The VAD takes 512 samples at a time; what is left over waits for the next chunk.
  const feed = async (samples: Float32Array) => {
    job.audio.add(samples);
    const all = new Float32Array(pending.length + samples.length);
    all.set(pending);
    all.set(samples, pending.length);
    let i = 0;
    for (; i + 512 <= all.length; i += 512) vad.acceptWaveform(all.subarray(i, i + 512));
    pending = all.slice(i);
    fed += samples.length;
    await decode();
  };
  let lastProgress = 0;
  for await (const chunk of wavChunks(request.wav, format, 1)) {
    await feed(resampler ? resampler.resample(chunk) : chunk);
    const done = fed / SAMPLE_RATE;
    if (done - lastProgress >= 5) {
      lastProgress = done;
      send({ type: 'progress', done, total: format.duration });
    }
  }
  if (resampler) await feed(resampler.flush(new Float32Array(0)));
  if (pending.length) vad.acceptWaveform(pending);
  vad.flush();
  job.ending = true;
  await decode();
  // Which diarized voice became which Speaker N: remembering a voice takes its samples from the diarizer's own turns.
  if (job.shown.size) send({ type: 'labels', labels: [...job.shown] });
  send({ type: 'done', seconds: format.duration, segments });
}

/** Where two stretches count as one voice. Measured on real recordings: lower splits one person, 1.05 joins two. */
const SAME_SPEAKER = 0.95;

/** Who spoke when. Everything about voices stays in this process, which ends with the job; only the times leave it. */
async function findSpeakers(sherpa: Sherpa, request: Extract<WorkerRequest, { type: 'speakers' }>): Promise<void> {
  // The work below blocks this thread, so a dashboard that went away would go unnoticed: a thread of its own watches.
  new Worker("const { workerData } = require('worker_threads'); setInterval(() => { if (process.ppid !== workerData) process.kill(process.pid, 'SIGKILL'); }, 2000);", { eval: true, workerData: process.ppid }).unref();
  const format = await readWavFormat(request.wav);
  const resampler = format.sampleRate === SAMPLE_RATE ? null : new sherpa.LinearResampler(format.sampleRate, SAMPLE_RATE);
  const samples = new Float32Array(Math.ceil(format.duration * SAMPLE_RATE) + SAMPLE_RATE);
  let filled = 0;
  const add = (block: Float32Array) => {
    const fits = block.subarray(0, samples.length - filled);
    samples.set(fits, filled);
    filled += fits.length;
  };
  for await (const chunk of wavChunks(request.wav, format, 1)) add(resampler ? resampler.resample(chunk) : chunk);
  if (resampler) add(resampler.flush(new Float32Array(0)));
  const diarization = new sherpa.OfflineSpeakerDiarization({
    segmentation: { pyannote: { model: request.segmentation }, numThreads: request.threads, debug: 0 },
    embedding: { model: request.embedding, numThreads: request.threads, debug: 0 },
    clustering: { numClusters: -1, threshold: SAME_SPEAKER },
    minDurationOn: 0.3, minDurationOff: 0.5,
  });
  const heard = samples.subarray(0, filled);
  const progress = progressOf(DIARIZATION_SHARE);
  const raw = await diarize(diarization, heard, (done, total) => progress(0, done / total));
  // One extractor and its embeddings for the whole job: the suggestions below reuse the stretches already embedded.
  const embedder = newEmbedder(sherpa, request.embedding, request.threads);
  let turns: SpeakerTurn[];
  try {
    turns = mergedTurns(embedder, raw, heard, format.duration, (part) => progress(1, part));
  } catch (err) {
    // Only a help: when it fails, the speakers are told apart as the detection found them.
    process.stderr.write(`Joining speakers: ${(err as Error).message}\n`);
    turns = speakerTurns(raw, format.duration);
  }
  send({ type: 'turns', turns });
  if (request.identify) {
    // Only a help for suggestions: when it fails, the speakers are still told apart.
    try {
      send({ type: 'voices', voices: voicesOf(embedder, turns, heard) });
    } catch (err) {
      process.stderr.write(`Voices: ${(err as Error).message}\n`);
    }
  }
  send({ type: 'done', seconds: format.duration, segments: 0 });
}

/** Of a speakers job's progress, the share the detection itself takes; joining its voices takes the rest. */
const DIARIZATION_SHARE = 0.8;

/**
 * The job's progress in whole percents over its two stages (0: the detection, 1: joining voices), each `part` from 0
 * to 1. Sent only when the percent changes, so a long recording sends little.
 */
function progressOf(first: number): (stage: 0 | 1, part: number) => void {
  let sent = -1;
  return (stage, part) => {
    if (!Number.isFinite(part)) return;
    const share = stage === 0 ? first * part : first + (1 - first) * part;
    const percent = Math.floor(Math.min(1, Math.max(0, share)) * 100);
    if (percent <= sent) return;
    sent = percent;
    send({ type: 'progress', done: percent, total: 100 });
  };
}

/**
 * The detection's clusters joined where they are one voice, and short sounds left without a label (see merge.ts):
 * each cluster's clean stretches are embedded with the same model, then grouped and numbered by who speaks first.
 */
function mergedTurns(embedder: Embedder, raw: readonly DiarizationSegment[], samples: Float32Array, seconds: number, onPart: (part: number) => void): SpeakerTurn[] {
  const sound = soundTurns(raw, seconds);
  // Internal numbers from 1: the detection's cluster 0 is a voice like any other, not "no label".
  const ids = [...new Set(sound.map((t) => t.speaker))];
  const own = sound.map((t) => ({ ...t, speaker: ids.indexOf(t.speaker) + 1 }));
  const all = ids.map((_, n) => cleanIntervals(own, n + 1, { samples: MERGE_SAMPLES, seconds: Infinity }));
  const allowed = shareSamples(all.map((pieces) => pieces.length));
  // The longest stretches first, as `cleanIntervals` picks them, when a cluster may embed fewer than it has.
  const pieces = all.map((p, n) => (p.length > allowed[n]! ? cleanIntervals(own, n + 1, { samples: allowed[n]!, seconds: Infinity }) : p));
  const total = pieces.reduce((s, p) => s + p.length, 0);
  let done = 0;
  const clusters: Cluster[] = ids.map((id, n) => {
    const embeddings = pieces[n]!.flatMap((i) => {
      const e = embedder.embed(samples, i);
      onPart(++done / total);
      return e ? [e] : [];
    });
    const turns = own.filter((t) => t.speaker === n + 1);
    return { id, seconds: turns.reduce((s, t) => s + t.end - t.start, 0), embeddings, intervals: turns };
  });
  onPart(1);
  return mergedSpeakerTurns(raw, mergeClusters(clusters), seconds);
}

type DiarizationSegment = { start: number; end: number; speaker: number };
type DiarizationAddon = { offlineSpeakerDiarizationProcessAsync?: (handle: unknown, samples: Float32Array, onChunk: (done: number, total: number) => void) => Promise<DiarizationSegment[]> };

/**
 * Who spoke when, reporting how far it got: the binding's async process calls back with the chunks it has done of its
 * total (the class does not offer it, the addon does). A binding without it is still used, without progress.
 */
async function diarize(diarization: InstanceType<Sherpa['OfflineSpeakerDiarization']>, samples: Float32Array, onChunk: (done: number, total: number) => void): Promise<DiarizationSegment[]> {
  let addon: DiarizationAddon | null = null;
  // eslint-disable-next-line @typescript-eslint/no-require-imports -- native addon, loaded only inside the worker
  try { addon = require('sherpa-onnx-node/addon.js') as DiarizationAddon; } catch { /* an older binding: no progress */ }
  const handle = (diarization as { handle?: unknown }).handle;
  if (typeof addon?.offlineSpeakerDiarizationProcessAsync !== 'function' || !handle) return diarization.process(samples);
  return addon.offlineSpeakerDiarizationProcessAsync(handle, samples, (done, total) => { if (total > 0) onChunk(done, total); });
}

function newExtractor(sherpa: Sherpa, model: string, threads: number): SherpaExtractor {
  return new sherpa.SpeakerEmbeddingExtractor({ model, numThreads: threads, debug: 0 });
}

/** One embedding of some audio; null when the model cannot tell anything from it (too short). */
function embedOne(extractor: SherpaExtractor, samples: Float32Array): number[] | null {
  if (samples.length < MIN_SAMPLE_SECONDS * SAMPLE_RATE) return null;
  const stream = extractor.createStream();
  // A copy: Electron refuses buffers that live in native memory, and a subarray shares its parent's.
  stream.acceptWaveform({ samples: Float32Array.from(samples), sampleRate: SAMPLE_RATE });
  stream.inputFinished();
  if (!extractor.isReady(stream)) return null;
  return Array.from(extractor.compute(stream, false));
}

/** Embeds stretches of the job's recording, each stretch once however often it is asked for. */
interface Embedder { embed(samples: Float32Array, interval: Interval): number[] | null }
function newEmbedder(sherpa: Sherpa, model: string, threads: number): Embedder {
  let extractor: SherpaExtractor | null = null;
  const known = new Map<string, number[] | null>();
  return {
    embed(samples, i) {
      const key = `${i.start}-${i.end}`;
      if (!known.has(key)) {
        extractor ??= newExtractor(sherpa, model, threads);
        known.set(key, embedOne(extractor, samples.subarray(Math.round(i.start * SAMPLE_RATE), Math.round(i.end * SAMPLE_RATE))));
      }
      return known.get(key)!;
    },
  };
}

/**
 * Each voice's mean embedding over its clean speech, on the turns as the transcript numbers them (after joining), so
 * suggestions match the labels shown. They leave this process only as numbers, never as audio.
 */
function voicesOf(embedder: Embedder, turns: SpeakerTurn[], samples: Float32Array): HeardVoiceReply[] {
  const voices: HeardVoiceReply[] = [];
  for (const speaker of new Set(turns.map((t) => t.speaker).filter((v) => v > 0))) {
    const intervals = cleanIntervals(turns, speaker);
    const embeddings = intervals.map((i) => embedder.embed(samples, i));
    const used = intervals.filter((_, n) => embeddings[n]);
    const mean = centroid(embeddings.filter((e): e is number[] => e !== null));
    const each = intervals.flatMap((i, n) => (embeddings[n] ? [{ seconds: Math.round((i.end - i.start) * 1000) / 1000, embedding: compact(embeddings[n]!) }] : []));
    if (mean) voices.push({ speaker, centroid: compact(mean), seconds: secondsOf(used), samples: each });
  }
  return voices;
}

/**
 * The embedding job: reads only the stretches asked for, as the recording streams by, so an hours-long recording is
 * never held in memory. Stretches are in seconds of the recording, as the diarization gave them.
 */
async function embed(sherpa: Sherpa, request: Extract<WorkerRequest, { type: 'embed' }>): Promise<void> {
  const format = await readWavFormat(request.wav);
  const wanted: Interval[] = request.intervals.filter((i) => Number.isFinite(i.start) && Number.isFinite(i.end) && i.start >= 0 && i.end > i.start).slice(0, 64);
  if (wanted.length !== request.intervals.length) throw new Error('Some stretches to remember are not valid');
  const resampler = format.sampleRate === SAMPLE_RATE ? null : new sherpa.LinearResampler(format.sampleRate, SAMPLE_RATE);
  const ranges = wanted.map((i) => ({ from: Math.round(i.start * SAMPLE_RATE), to: Math.round(i.end * SAMPLE_RATE) }));
  const buffers = ranges.map((r) => new Float32Array(Math.max(0, r.to - r.from)));
  let position = 0;
  const take = (block: Float32Array) => {
    const end = position + block.length;
    ranges.forEach((r, n) => {
      const from = Math.max(r.from, position);
      const to = Math.min(r.to, end);
      if (to > from) buffers[n]!.set(block.subarray(from - position, to - position), from - r.from);
    });
    position = end;
  };
  const last = Math.max(...ranges.map((r) => r.to));
  for await (const chunk of wavChunks(request.wav, format, 1)) {
    take(resampler ? resampler.resample(chunk) : chunk);
    if (position >= last) break;
  }
  if (resampler && position < last) take(resampler.flush(new Float32Array(0)));
  // A stretch past the end (rounding at the last sample) keeps what the recording has; one too short then gets null.
  const heard = buffers.map((b, n) => (ranges[n]!.to > position ? b.subarray(0, Math.max(0, position - ranges[n]!.from)) : b));
  const extractor = newExtractor(sherpa, request.embedding, request.threads);
  send({ type: 'embeddings', embeddings: heard.map((b) => { const e = embedOne(extractor, b); return e ? compact(e) : null; }) });
  send({ type: 'done', seconds: format.duration, segments: 0 });
}

async function handle(request: WorkerRequest): Promise<void> {
  const sherpa = loadSherpa();
  if (request.type === 'version') {
    send({ type: 'version', version: typeof sherpa.version === 'function' ? sherpa.version() : String(sherpa.version ?? 'unknown') });
    return;
  }
  if (request.type === 'check') {
    await load(sherpa, request.model, 'auto');
    send({ type: 'done', seconds: 0, segments: 0 });
    return;
  }
  if (request.type === 'follow') {
    await follow(sherpa, request);
    return;
  }
  if (request.type === 'speakers') {
    await findSpeakers(sherpa, request);
    return;
  }
  if (request.type === 'embed') {
    await embed(sherpa, request);
    return;
  }
  await transcribe(sherpa, request);
}

process.once('message', (request: WorkerRequest) => {
  // Whatever comes after the request is a control for a follow job; it may arrive while the model loads.
  process.on('message', onControl);
  handle(request)
    .catch((err: unknown) => send(err instanceof HelperError
      ? { type: 'error', message: err.message, failure: err.failure }
      : { type: 'error', message: err instanceof WavError ? err.message : `The transcription engine failed: ${(err as Error)?.message ?? String(err)}` }))
    .finally(async () => {
      await (loaded?.close() ?? starting?.())?.catch(() => {});
      if (ending) sendNow(ending);
      // Let every message reach the dashboard, then end: one job per process.
      await Promise.all(writing);
      if (process.connected) process.disconnect();
      else process.exit(0);
    });
});
