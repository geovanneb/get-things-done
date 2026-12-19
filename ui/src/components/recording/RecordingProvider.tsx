import { useLanguage } from '@/i18n/LanguageProvider';
import { tr } from '@/i18n/current';
import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { apiGet, apiPost, apiPut } from '@/utils/api';
import { desktopBridge, microphoneAccess, reportLanguageMenu, reportRecording, reportRecordingQuiet, type SuggestedLanguage } from '@/utils/desktop';
import { useDataVersion } from '@/store';
import { mixSources } from '@/utils/recordingMix';
import { QuietTracker, quietMinutes, quietNoticeTag, type QuietPrompt } from '@/utils/quietReminder';
import { BYTES_PER_SECOND, keepSaved, lostAudio, MAX_BACKLOG, mayDiscard, mayRetry, RecordingUploader, withDeadline, type FinishResult, type SendResult } from '@/utils/recordingUpload';
import type { MeetingParticipant, QueuedMeeting, SpokenLanguage, Transcription } from '@/types';

/**
 * The recorder, above the routes, so moving around the dashboard never stops it. The microphone goes to an AudioWorklet
 * at 16 kHz; each block goes to the server (see RecordingUploader). The page shows what was captured and what was
 * saved, because only saved audio survives a crash of the page; a gap in the capture is shown, never hidden.
 */

/** `language`: the spoken language of this meeting (`auto` or a code); without it, the one in Settings. */
export interface RecordingOptions { title: string; date: string; participants: MeetingParticipant[]; deviceId: string; voiceCleanup: boolean; systemAudio: boolean; language?: string }

export type RecorderStatus = 'idle' | 'starting' | 'recording' | 'saving' | 'failed';

/** Decided at once, not on the next render: two clicks can never start or stop twice. */
type Phase = 'idle' | 'starting' | 'running' | 'stopping' | 'discarding';

export interface RecorderState {
  status: RecorderStatus;
  meetingId: string | null;
  title: string;
  /** Seconds since recording started, of audio captured, and of audio the server stored. */
  elapsed: number;
  captured: number;
  saved: number;
  /** While saving: seconds of audio still only in this page, not yet stored by the server. */
  unsent: number;
  /** While saving: the server cannot be reached, and it is tried again. */
  offline: boolean;
  /** While saving: the user chose to finish with what the server stored, without the unsent audio. */
  gaveUp: boolean;
  /** Seconds the microphone gave nothing while the clock ran, for example while the computer slept. */
  gap: number;
  /** The loudest sound in the last moment, 0 to 1. */
  level: number;
  /** The computer's own sound (the other people in a call), when it is recorded too. Null when it is not. */
  systemLevel: number | null;
  /** Something the user should know right now. */
  warning: string | null;
  /** What changed for good during this recording, such as the computer's sound no longer being recorded. */
  lost: string[];
  /** The language being spoken, as this recording's transcripts should take it: `auto` detects it for each part. */
  language: string;
  /** What can be chosen: the languages of the chosen model. Empty when they could not be read. */
  languages: SpokenLanguage[];
  /** A change of language did not reach the server. */
  languageError: string | null;
  /** A spoken language that sounds more likely than the one set, from the live transcript; null when there is none. */
  suggestion: SuggestedLanguage | null;
  /** While saving: the server answers, but its disk is nearly full (so it is not a connection problem). */
  diskFull: boolean;
  /** Nobody has spoken for a while: has the meeting ended? Null when there is nothing to ask. */
  quiet: QuietPrompt | null;
  error: string | null;
  /** The last recording that was saved, to say so. */
  notice: string | null;
  /** That meeting, so its transcript can be opened. */
  lastMeetingId: string | null;
}

interface RecorderContextValue extends RecorderState {
  active: boolean;
  start: (options: RecordingOptions) => Promise<void>;
  stop: () => Promise<void>;
  setLanguage: (language: string) => Promise<void>;
  /** Switch to the suggested language (`id` of the suggestion shown), or keep the one set. */
  answerSuggestion: (answer: 'switch' | 'keep', id: string) => Promise<void>;
  /** `meetingId`: the recording a confirmation was opened for; nothing is deleted when that one is no longer active. */
  discard: (meetingId?: string) => Promise<void>;
  /** While saving: try again now instead of waiting for the next try. */
  retryNow: () => void;
  /** While saving: stop waiting for the unsent audio and finish with what the server stored. */
  finishWithSaved: () => void;
  dismiss: () => void;
  /**
   * An answer to the quiet question `id`, taken only while it is still asked: `keep` recording (nothing more is asked
   * until speech resumes and it goes quiet again), `stop` and save, or `focus` the Stop button.
   */
  answerQuiet: (answer: 'stop' | 'keep' | 'focus', id: string) => void;
}

const idle: RecorderState = { status: 'idle', meetingId: null, title: '', elapsed: 0, captured: 0, saved: 0, unsent: 0, offline: false, gaveUp: false, diskFull: false, gap: 0, level: 0, systemLevel: null, warning: null, lost: [], language: 'auto', languages: [], languageError: null, suggestion: null, quiet: null, error: null, notice: null, lastMeetingId: null };
const RecorderContext = createContext<RecorderContextValue | null>(null);

/** The banner's Stop and save: a click on the quiet question's notification, and Keep recording, bring the focus to it. */
export const QUIET_STOP_ID = 'recording-quiet-stop';

/** Moves the focus to the banner's Stop and save once the window is in front. */
export function focusRecordingStop(): void {
  setTimeout(() => document.getElementById(QUIET_STOP_ID)?.focus(), 0);
}

/** No sound above this for this long: the microphone is probably the wrong one, or muted. */
const SILENCE_LEVEL = 0.003;
const SILENCE_MS = 30_000;
/** A gap under this is only timing. */
const GAP_SECONDS = 3;
/** Saved in blocks this far apart, so a crash of the page costs seconds. */
const SEND_EVERY_MS = 5000;

interface Session {
  meetingId: string;
  token: string;
  generation: string;
  stream: MediaStream;
  /** The computer's sound, when recorded too. */
  system: MediaStream | null;
  context: AudioContext;
  node: AudioWorkletNode;
  uploader: RecordingUploader;
  startedAt: number;
  /** When the microphone itself, not the mix, last gave sound. */
  lastSound: number;
  lastBlock: number;
  timer: ReturnType<typeof setInterval>;
  stopListening?: () => void;
  /** One change of language at a time, in the order they were made. */
  languageChange: Promise<void>;
  /** How long nobody has spoken, to ask whether the meeting has ended. */
  quiet: QuietTracker;
  /** The server's disk was nearly full at the last block sent: said in the banner until a block is stored again. */
  diskFull: boolean;
  /** The capture ended by itself because the page could hold no more audio: the saved notice says so. */
  autoStopped?: boolean;
}

/**
 * Audio waiting in the page this long ends the capture and goes on as Stop and save: the page holds at most
 * MAX_BACKLOG, and what it holds is kept, sent once the server can store it again, instead of being lost past it.
 */
const STOP_AT_BACKLOG = MAX_BACKLOG - 2 * 60 * BYTES_PER_SECOND;

/** How long deleting a discarded recording may take before the page says it could not. */
const DELETE_DEADLINE_MS = 15_000;

/**
 * `diskFull`: told whether the server's disk is nearly full. A recording of an hour is about 115 MB, and the free space
 * of a full disk moves by gigabytes (the system's swap and snapshots share it): the audio waits here meanwhile and is
 * saved once there is room again, instead of the recording ending at the first refusal.
 */
async function sendBlock(meetingId: string, token: string, offset: number, block: Uint8Array, signal: AbortSignal, diskFull: (full: boolean) => void = () => undefined): Promise<SendResult> {
  const res = await fetch(`/api/meeting-queue/${meetingId}/recording?offset=${offset}`, {
    signal,
    method: 'PUT',
    headers: { 'Content-Type': 'application/octet-stream', 'X-Recording-Token': token },
    body: block as unknown as BodyInit,
  });
  diskFull(res.status === 507);
  if (res.ok) return { ok: true, offset: ((await res.json()) as { offset: number }).offset };
  // The server is restarting, busy for a moment, or short of disk space: the audio waits here.
  if (mayRetry(res.status)) return { ok: false, retry: true };
  const body = await res.json().catch(() => ({})) as { message?: string; details?: { offset?: number } };
  return { ok: false, retry: false, message: body.message ?? tr('recordingProvider.theServerRefusedTheAudio', { status: res.status }), offset: body.details?.offset };
}

/** Seals the recording at `offset`. A server that cannot be reached or is busy is tried again; a refusal says why. */
async function finishAt(meetingId: string, token: string, generation: string, offset: number, signal: AbortSignal): Promise<FinishResult> {
  const res = await fetch(`/api/meeting-queue/${meetingId}/recording/finish`, {
    signal,
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ token, offset, generation, queue: true }),
  });
  if (res.ok) return { ok: true };
  if (mayRetry(res.status)) return { ok: false, retry: true };
  const body = await res.json().catch(() => ({})) as { message?: string; details?: { offset?: number } };
  return { ok: false, retry: false, message: body.message ?? tr('recordingProvider.theServerRefusedTheAudio', { status: res.status }), offset: body.details?.offset };
}

/**
 * The computer's own sound, through the desktop app: on Windows, and on a Mac from macOS 14.2, which asks once for
 * System Audio Recording. Only the audio is kept; the picture the system hands over with it is stopped at once.
 */
async function captureSystemAudio(): Promise<MediaStream> {
  const display = await navigator.mediaDevices.getDisplayMedia({ audio: true, video: true }).catch((err: unknown) => {
    throw new Error((err as DOMException)?.name === 'NotAllowedError'
      ? tr('recordingProvider.theComputerSSoundIs')
      : tr('recordingProvider.theComputerSSoundCannot'));
  });
  for (const track of display.getVideoTracks()) track.stop();
  const audio = display.getAudioTracks().filter((t) => t.readyState === 'live');
  if (audio.length === 0) throw new Error(tr('recordingProvider.theComputerSSoundCannot'));
  return new MediaStream(audio);
}

function microphoneMessage(err: unknown): string {
  const name = (err as DOMException)?.name;
  if (name === 'NotAllowedError') return tr('micBlocked');
  if (name === 'NotFoundError') return tr('micMissing');
  if (name === 'NotReadableError') return tr('micBusy');
  return (err as Error)?.message || tr('recordingProvider.theRecordingCouldNotStart');
}

export function RecordingProvider({ children }: { children: React.ReactNode }) {
  const { t } = useLanguage();
  const [state, setState] = useState<RecorderState>(idle);
  const session = useRef<Session | null>(null);
  const phase = useRef<Phase>('idle');
  /**
   * Answers to a suggestion and changes of language: how many were made (a read begun before one is not used), and
   * how many are still on their way (no read is used meanwhile; the suggestion is read again when they are done).
   */
  const answered = useRef(0);
  const pendingAnswers = useRef(0);
  const [answersDone, setAnswersDone] = useState(0);
  const stopping = useRef<Promise<void> | null>(null);
  /** Stop, for the recording's own timer, which is set up before Stop exists. */
  const stopRef = useRef<() => Promise<void>>(() => Promise.resolve());
  /** The recording's uploader until it ended, also while saving after the microphone is released. */
  const uploading = useRef<RecordingUploader | null>(null);
  /** The meeting of that recording. */
  const activeMeeting = useRef<string | null>(null);
  const update = useCallback((patch: Partial<RecorderState>) => setState((s) => ({ ...s, ...patch })), []);

  // A reloaded page holds no recording, whatever the app still thinks.
  useEffect(() => { reportRecording(false); }, []);

  /** The microphone goes at once. The app stays protected until `ended`, when the audio is safe. */
  const release = useCallback((s: Session) => {
    clearInterval(s.timer);
    s.stopListening?.();
    s.quiet.stop();
    s.node.port.onmessage = null;
    s.node.disconnect();
    for (const track of [...s.stream.getTracks(), ...(s.system?.getTracks() ?? [])]) track.stop();
    void s.context.close().catch(() => {});
    session.current = null;
  }, []);

  const ended = useCallback(() => {
    phase.current = 'idle';
    uploading.current = null;
    activeMeeting.current = null;
    stopping.current = null;
    reportRecording(false);
  }, []);

  const start = useCallback(async ({ title, date, participants, deviceId, voiceCleanup, systemAudio, language: spoken }: RecordingOptions) => {
    if (phase.current !== 'idle') return;
    phase.current = 'starting';
    reportRecording(true);
    update({ ...idle, status: 'starting', title });
    let stream: MediaStream | null = null;
    let system: MediaStream | null = null;
    let context: AudioContext | null = null;
    let created: string | null = null;
    try {
      if (!window.isSecureContext || !navigator.mediaDevices) throw new Error(t('recordingProvider.recordingWorksWhenTheDashboard'));
      // First, while the click still counts: the system asks for this only with a fresh click.
      let systemNote: string | null = null;
      if (systemAudio) {
        system = await captureSystemAudio().catch((err: Error) => { systemNote = err.message; return null; });
      }
      const access = await microphoneAccess();
      if (access !== 'granted') throw new Error(access);
      stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          ...(deviceId ? { deviceId: { exact: deviceId } } : {}),
          channelCount: 1, echoCancellation: voiceCleanup, noiseSuppression: voiceCleanup, autoGainControl: voiceCleanup,
        },
      });
      context = new AudioContext({ sampleRate: 16_000 });
      // Never store audio under the wrong rate: a browser that cannot do 16 kHz is told so.
      if (context.sampleRate !== 16_000) throw new Error(t('dictationNo16k'));
      await context.audioWorklet.addModule('/recorder-worklet.js');
      const node = new AudioWorkletNode(context, 'recorder', { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1] });
      const meters = mixSources(context, node, stream, system);
      const silent = context.createGain();
      silent.gain.value = 0; // keeps the graph running; nothing recorded is ever played back
      node.connect(silent);
      silent.connect(context.destination);

      // The meeting comes last, so a blocked microphone leaves nothing behind.
      const meeting = await apiPost<QueuedMeeting>('/api/meeting-queue', { title, meeting_date: date, participants });
      created = meeting.id;
      const token = crypto.randomUUID();
      const opened = await apiPost<{ generation: string; offset: number; language: string }>(`/api/meeting-queue/${meeting.id}/recording`, { token, ...(spoken ? { language: spoken } : {}) });
      // Optional: without the list the recording goes on, with its language as it started.
      const overview = await apiGet<Transcription>('/api/transcription').catch(() => null);
      const languages = overview?.models.find((m) => m.id === (overview.effective_model ?? overview.settings.model))?.language_options ?? [];

      const now = Date.now();
      const disk = { full: false };
      const uploader = new RecordingUploader({
        send: (offset, block, signal) => sendBlock(meeting.id, token, offset, block, signal, (full) => { disk.full = full; })
          // Not reached at all: whatever the disk said before no longer holds.
          .catch((err: unknown) => { disk.full = false; throw err; }),
      });
      const flush = () => uploader.flush().catch((err: Error) => update({ warning: err.message }));
      const running: Session = {
        meetingId: meeting.id, token, generation: opened.generation, stream, system, context, node, uploader,
        startedAt: now, lastSound: now, lastBlock: now, timer: setInterval(() => undefined, 60_000), languageChange: Promise.resolve(),
        quiet: new QuietTracker(now),
        get diskFull() { return disk.full; },
      };
      session.current = running;
      uploading.current = uploader;
      activeMeeting.current = meeting.id;
      phase.current = 'running';
      // What changed for good stays listed until the end, each on its own line.
      const lost: string[] = systemNote ? [systemNote] : [];
      const note = (text: string) => { if (!lost.includes(text)) lost.push(text); };
      let systemOn = Boolean(system);
      node.port.onmessage = (event: MessageEvent<{ samples?: ArrayBuffer; peak?: number }>) => {
        if (!event.data.samples) return;
        const at = Date.now();
        running.lastBlock = at;

        uploader.add(new Uint8Array(event.data.samples));
        // Checked on each block, not only on the clock: the page must never reach its limit and drop what it holds.
        if (!uploader.failed && uploader.unsaved > STOP_AT_BACKLOG && phase.current === 'running') {
          running.autoStopped = true;
          void stopRef.current();
        }
      };
      for (const track of stream.getAudioTracks()) {
        track.addEventListener('ended', () => note(t('recordingProvider.theMicrophoneWentAwayStop')));
        const muted = t('recordingProvider.theMicrophoneStoppedGivingSound');
        track.addEventListener('mute', () => note(muted));
        // It came back: the banner says so, and that a moment may be missing, instead of a warning that no longer holds.
        track.addEventListener('unmute', () => {
          const at = lost.indexOf(muted);
          if (at >= 0) lost.splice(at, 1);
          note(t('recordingProvider.theMicrophoneStoppedForA'));
        });
      }
      for (const track of system?.getAudioTracks() ?? []) {
        // The microphone goes on: only the other side of a call is missing from here on.
        track.addEventListener('ended', () => { systemOn = false; note(t('recordingProvider.theComputerSSoundStopped')); });
      }
      // It may have ended while the microphone and the server were being set up.
      if (system && system.getAudioTracks().every((t) => t.readyState === 'ended')) {
        systemOn = false;
        note(t('recordingProvider.theComputerSSoundStopped'));
      }
      // The microphone's own silence, read often: the other side of a call must not hide a muted microphone.
      // Also how loud it is, of both sources: speech, which tells whether the meeting is still going.
      const listen = setInterval(() => {
        const at = Date.now();
        if (meters.microphone() > SILENCE_LEVEL) running.lastSound = at;
        running.quiet.hear(meters.loudness(), at);
      }, 200);
      running.stopListening = () => clearInterval(listen);
      context.addEventListener('statechange', () => {
        if (session.current === running && running.context.state === 'suspended') void running.context.resume().catch(() => {});
      });
      clearInterval(running.timer);
      let sent = now;
      running.timer = setInterval(() => {
        const at = Date.now();
        if (at - sent >= SEND_EVERY_MS) { sent = at; void flush(); }
        const elapsed = (at - running.startedAt) / 1000;
        const captured = uploader.captured / BYTES_PER_SECOND;
        const gap = elapsed - captured > GAP_SECONDS ? elapsed - captured : 0;
        // Audio at risk comes first.
        let warning: string | null = null;
        if (running.diskFull && uploader.unsaved > 0) warning = t('recordingProvider.theDiskIsNearlyFull', { round: Math.round(uploader.unsaved / BYTES_PER_SECOND) });
        else if (uploader.unsaved > 30 * BYTES_PER_SECOND) warning = t('recordingProvider.theServerIsNotAnswering', { round: Math.round(uploader.unsaved / BYTES_PER_SECOND) });
        else if (at - running.lastBlock > 5000) warning = t('recordingProvider.noAudioIsArrivingFrom');
        else if (at - running.lastSound > SILENCE_MS) warning = t('recordingProvider.noSoundFromTheMicrophone');
        // The page cannot hold more: the capture ends here and what it holds is saved as Stop and save would.
        if (!uploader.failed && uploader.unsaved > STOP_AT_BACKLOG && phase.current === 'running') { running.autoStopped = true; void stopRef.current(); return; }
        if (uploader.failed) {
          if (phase.current === 'stopping') return; // Stop is on it, and says what happened
          const failed = uploader.failed;
          release(running);
          ended();
          update({ status: 'failed', error: t('recordingProvider.seeTheMeetingOnThe', { failed }), warning: null, quiet: null, saved: uploader.saved / BYTES_PER_SECOND, level: 0 });
          // What the server stored is kept: sealed and queued, so its transcript starts without a Finish on the Meetings page.
          void keepSaved(uploader.saved, (offset, signal) => finishAt(meeting.id, token, opened.generation, offset, signal)).then((kept) => {
            if (kept) setState((st) => (st.status === 'failed' && st.meetingId === meeting.id ? { ...st, error: t('recordingProvider.stoppedSavedPartQueued', { failed }) } : st));
          });
          return;
        }
        const systemLevel = meters.system && systemOn ? meters.system() : null;
        // The setting is read each time, so a change in Settings applies to this recording too.
        // No audio arriving says nothing about the meeting: the warning about it comes first.
        const asked = at - running.lastBlock > 5000 ? null : running.quiet.check(at, quietMinutes());
        setState((s) => (s.status !== 'recording' ? s : {
          ...s, elapsed, captured, saved: uploader.saved / BYTES_PER_SECOND, gap, level: meters.microphone(), systemLevel, warning, lost: [...lost],
          quiet: asked && s.quiet?.id === asked.id ? s.quiet : asked,
        }));
      }, 1000);
      update({ status: 'recording', meetingId: meeting.id, language: opened.language, languages });
    } catch (err) {
      for (const track of [...(stream?.getTracks() ?? []), ...(system?.getTracks() ?? [])]) track.stop();
      void context?.close().catch(() => {});
      // A meeting that never got its recording is not left behind.
      if (created) await fetch(`/api/meeting-queue/${created}`, { method: 'DELETE' }).catch(() => {});
      ended();
      update({ ...idle, status: 'failed', error: microphoneMessage(err), title });
    }
  }, [ended, release, update, t]);

  /** A change of language or an answer is done: reads made meanwhile are not used, and the suggestion is read again. */
  const settled = useCallback(() => {
    pendingAnswers.current = Math.max(0, pendingAnswers.current - 1);
    answered.current++;
    setAnswersDone((n) => n + 1);
  }, []);

  const setLanguage = useCallback((language: string): Promise<void> => {
    // Of the recording it was asked for: it never reaches the next one.
    const s = session.current;
    if (!s || phase.current !== 'running') return Promise.resolve();
    answered.current++;
    pendingAnswers.current++;
    const change = async () => {
      if (session.current !== s || phase.current !== 'running') return;
      try {
        const changed = await apiPut<{ language: string }>(`/api/meeting-queue/${s.meetingId}/recording/language`, { token: s.token, language });
        // What was heard before says nothing about the language set now: the server dropped the suggestion too.
        if (session.current === s) update({ language: changed.language, languageError: null, suggestion: null });
      } catch (err) {
        if (session.current === s) update({ languageError: t('recordingProvider.theLanguageWasNotChanged', { message: (err as Error).message }) });
      }
    };
    s.languageChange = s.languageChange.then(change).finally(settled);
    return s.languageChange;
  }, [update, settled, t]);

  const stop = useCallback((): Promise<void> => {
    if (stopping.current) return stopping.current;
    const s = session.current;
    if (!s || phase.current !== 'running') return Promise.resolve();
    phase.current = 'stopping';
    const run = async () => {
      update({ status: 'saving', warning: null, quiet: null });
      // The last moments still in the worklet, then everything to the server, then the recording is sealed.
      const complete = await new Promise<boolean>((resolve) => {
        const timeout = setTimeout(() => resolve(false), 2000);
        const previous = s.node.port.onmessage;
        s.node.port.onmessage = (event: MessageEvent<{ done?: boolean }>) => {
          previous?.call(s.node.port, event);
          if (event.data.done) { clearTimeout(timeout); resolve(true); }
        };
        s.node.port.postMessage('stop');
      });
      const { uploader, meetingId, token, generation, startedAt } = s;
      const gap = (Date.now() - startedAt) / 1000 - uploader.captured / BYTES_PER_SECOND;
      release(s);
      // What the server stored and what still waits here, while it keeps trying; the user may stop waiting or discard.
      const show = () => update({
        saved: uploader.saved / BYTES_PER_SECOND, unsent: uploader.unsaved / BYTES_PER_SECOND, offline: uploader.offline, gaveUp: uploader.gaveUp,
        // The server answers, but its disk is nearly full: freeing space is what helps, not waiting for a connection.
        diskFull: s.diskFull && uploader.unsaved > 0,
        warning: s.diskFull && uploader.unsaved > 0 ? t('recordingProvider.theDiskIsNearlyFull', { round: Math.round(uploader.unsaved / BYTES_PER_SECOND) }) : null,
      });
      show();
      const showSaved = setInterval(show, 1000);
      const result = await uploader.complete((offset, signal) => finishAt(meetingId, token, generation, offset, signal)).finally(() => clearInterval(showSaved));
      if (!result.ok && 'discarded' in result) return; // Discard is on it
      // Finished (or refused): a Discard confirmed from here on no longer applies to it.
      activeMeeting.current = null;
      if (!result.ok) {
        // After giving up, part of the audio was never saved: only what the server confirmed is called saved.
        if (uploader.gaveUp && !uploader.failed && uploader.saved > 0) update({ status: 'failed', diskFull: false, warning: null, error: t('recordingProvider.savedBeforeTheCut', { message: result.message, seconds: Math.round(uploader.saved / BYTES_PER_SECOND) }) });
        else if (uploader.failed && !uploader.gaveUp) {
          // Refused for good while stopping: what the server stored is kept and queued, as when it happens while recording.
          const failed = uploader.failed;
          const kept = await keepSaved(uploader.saved, (offset, signal) => finishAt(meetingId, token, generation, offset, signal));
          update({ status: 'failed', diskFull: false, warning: null, error: t(kept ? 'recordingProvider.stoppedSavedPartQueued' : 'recordingProvider.seeTheMeetingOnThe', { failed }) });
        }
        else if (uploader.failed || uploader.gaveUp) update({ status: 'failed', diskFull: false, warning: null, error: t('recordingProvider.seeTheMeetingOnThe', { failed: uploader.failed ?? result.message }) });
        else update({ status: 'failed', diskFull: false, warning: null, error: t('recordingProvider.theAudioIsSavedFinish', { message: result.message }) });
        return;
      }
      // Never called saved: what was captured and did not reach the server.
      // Measured against the offset the server confirmed at the end, so the real loss is said, however small.
      const dropped = lostAudio(uploader.captured - result.offset);
      const notSent = dropped.none ? '' : dropped.lessThanASecond ? t('recordingProvider.lessThanASecondWasNotSaved') : t('recordingProvider.theLastWasNotSaved', { seconds: dropped.seconds });
      const notCaptured = gap > 90 ? t('recordingProvider.aboutMinOfTheMeeting', { round: Math.round(gap / 60) }) : gap > GAP_SECONDS ? t('recordingProvider.aboutSOfTheMeeting', { gap: Math.round(gap) }) : '';
      const missing = [s.autoStopped ? t('recordingProvider.stoppedByItselfFull') : '', notCaptured, notSent, complete || notSent ? '' : t('recordingProvider.theLastMomentsMayBe')].filter(Boolean).map((m) => ` ${m}`).join('');
      setState((current) => ({ ...idle, notice: t('recordingProvider.isSavedAndWaitsFor', { title: current.title, missing }), lastMeetingId: meetingId }));
    };
    const running = run()
      .catch((err: Error) => update({ status: 'failed', error: t('recordingProvider.theAudioIsSavedFinish', { message: err.message }) }))
      // A discard while saving ends it itself, after the meeting is removed.
      .finally(() => { if (phase.current !== 'discarding') ended(); });
    stopping.current = running;
    return running;
  }, [ended, release, update, t]);
  stopRef.current = stop;

  const discard = useCallback(async (meetingId?: string) => {
    // A confirmation opened for a recording that has since finished, or for another one, deletes nothing.
    if (meetingId !== undefined && !mayDiscard(phase.current, activeMeeting.current, meetingId)) return;
    if (phase.current === 'starting' || phase.current === 'discarding') return;
    const saving = phase.current === 'stopping' ? stopping.current : null;
    phase.current = 'discarding';
    // The question goes at once, with its notification: there is no recording to stop any more.
    update({ quiet: null });
    const s = session.current;
    uploading.current?.cancel();
    if (s) release(s);
    // Saving stops at once on cancel; wait for it so nothing is finished after the meeting is removed.
    await saving?.catch(() => {});
    const id = s?.meetingId ?? state.meetingId;
    // Bounded: during an outage the page says it could not delete, and Meetings can remove it later.
    const res = id ? await withDeadline((signal) => fetch(`/api/meeting-queue/${id}`, { method: 'DELETE', signal }), DELETE_DEADLINE_MS).catch(() => null) : null;
    ended();
    if (id && !res?.ok) {
      update({ status: 'failed', error: t('recordingProvider.theRecordingCouldNotBe'), warning: null, quiet: null });
      return;
    }
    setState(idle);
  }, [ended, release, state.meetingId, update, t]);

  const finishWithSaved = useCallback(() => {
    if (phase.current !== 'stopping' || !uploading.current) return;
    const uploader = uploading.current;
    // Refused when nothing is confirmed saved: the unsent audio is then the only copy.
    if (uploader.abandon() === 0 && !uploader.gaveUp) return;
    update({ gaveUp: true, unsent: 0, saved: uploader.saved / BYTES_PER_SECOND });
  }, [update]);

  const retryNow = useCallback(() => { if (phase.current === 'stopping') uploading.current?.retryNow(); }, []);

  const dismiss = useCallback(() => setState((s) => ({ ...idle, lastMeetingId: s.lastMeetingId })), []);

  const active = state.status === 'starting' || state.status === 'recording' || state.status === 'saving';
  useEffect(() => {
    if (!active) return undefined;
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ''; };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [active]);

  // The suggested spoken language, from the live transcript in this dashboard: read when it changes, and every few
  // seconds in case a notice was missed.
  const { status, language, languages, meetingId, suggestion } = state;
  const liveVersion = useDataVersion('live-transcript');
  useEffect(() => {
    if (status !== 'recording' || !meetingId) { if (suggestion) update({ suggestion: null }); return undefined; }
    let cancelled = false;
    let latest = 0;
    const read = async () => {
      // Only the newest read counts, and none that began before an answer or a change of language: an older one
      // would bring back a suggestion that was just answered.
      const asked = ++latest;
      const revision = answered.current;
      const live = await apiGet<{ suggestion?: { id: string; language: string; mode: 'mismatch' | 'auto' } | null }>(`/api/meeting-queue/${meetingId}/recording/transcript?from=999999999`).catch(() => null);
      if (cancelled || !live || asked !== latest || revision !== answered.current || pendingAnswers.current > 0 || session.current?.meetingId !== meetingId) return;
      const s = live.suggestion ?? null;
      const label = s ? languages.find((l) => l.id === s.language)?.label ?? s.language : '';
      const next = s ? { id: s.id, language: s.language, label, mode: s.mode } : null;
      setState((st) => (st.suggestion?.id === next?.id && st.suggestion?.label === next?.label ? st : { ...st, suggestion: next }));
    };
    void read();
    const timer = setInterval(() => { void read(); }, 10_000);
    return () => { cancelled = true; clearInterval(timer); };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `suggestion` is what this sets
  }, [status, meetingId, liveVersion, languages, answersDone]);

  const answerSuggestion = useCallback((answer: 'switch' | 'keep', id: string): Promise<void> => {
    const s = session.current;
    if (!s || phase.current !== 'running') return Promise.resolve();
    answered.current++;
    pendingAnswers.current++;
    // In the same line as changes made by hand, so they reach the server in the order they were made.
    const send = async () => {
      if (session.current !== s || phase.current !== 'running') return;
      try {
        if (answer === 'switch') {
          const changed = await apiPut<{ language: string }>(`/api/meeting-queue/${s.meetingId}/recording/language`, { token: s.token, suggestion: id });
          if (session.current === s) update({ language: changed.language, languageError: null, suggestion: null });
        } else {
          await apiPost(`/api/meeting-queue/${s.meetingId}/recording/language/keep`, { token: s.token, suggestion: id });
          if (session.current === s) update({ suggestion: null });
        }
      } catch (err) {
        // Refused: it is no longer the current suggestion (the language was changed meanwhile); read it again.
        if (session.current === s) update({ suggestion: null, languageError: answer === 'switch' ? t('recordingProvider.theLanguageWasNotChanged', { message: (err as Error).message }) : null });
      }
    };
    s.languageChange = s.languageChange.then(send).finally(settled);
    return s.languageChange;
  }, [update, settled, t]);

  // In a browser, a suggestion made while the tab is in the background is said once by the system, if allowed. The
  // desktop app says it from the menu bar instead.
  const notified = useRef<string | null>(null);
  useEffect(() => {
    if (!suggestion || notified.current === suggestion.id || desktopBridge() || typeof Notification === 'undefined') return;
    notified.current = suggestion.id;
    if (!document.hidden || Notification.permission !== 'granted') return;
    const current = languages.find((l) => l.id === language)?.label ?? language;
    new Notification(suggestion.mode === 'auto' ? t('recordingProvider.mostSpeechSoundsLike', { label: suggestion.label }) : t('recordingProvider.thisSoundsLike', { label: suggestion.label }), {
      body: suggestion.mode === 'auto' ? t('recordingProvider.setForAMoreAccurate', { label: suggestion.label }) : t('recordingProvider.theRecordingIsSetTo', { current }),
      tag: `gtd-language-${suggestion.id}`,
    });
  }, [suggestion, language, languages]);

  // The menu bar shows the usual languages and the current one, so a meeting can be switched without opening the window,
  // and a suggestion, which it also says once.
  useEffect(() => {
    if (status !== 'recording' || languages.length === 0) return;
    const shown = languages.filter((l) => l.common || l.id === language).map(({ id, label }) => ({ id, label }));
    reportLanguageMenu({ current: language, options: [{ id: 'auto', label: t('recordingBanner.auto') }, ...shown], ...(suggestion ? { suggested: suggestion } : {}) });
  }, [status, language, languages, suggestion]);

  const answerQuiet = useCallback((answer: 'stop' | 'keep' | 'focus', id: string) => {
    const s = session.current;
    if (!s || phase.current !== 'running') return;
    // Only to the question still asked: a late answer (from a notification or the menu bar) never stops a meeting that
    // went on, nor hides a newer question.
    const at = Date.now();
    if (!s.quiet.asks(id, at, quietMinutes())) return;
    if (answer === 'stop') { void stop(); return; }
    if (answer === 'focus') { focusRecordingStop(); return; }
    s.quiet.keep(at);
    update({ quiet: null });
  }, [stop, update]);

  // Has the meeting ended? Said by the system too when the dashboard is not in front: the desktop app with its own
  // notification and menu-bar entry (it decides whether its window is in front), a browser with its notification
  // once the user allowed them. A repeat replaces the one before.
  const { quiet } = state;
  useEffect(() => {
    const words = quiet ? {
      id: quiet.id,
      title: t('recordingQuiet.title', { minutes: quiet.minutes }),
      body: t('recordingQuiet.body'),
      stop: t('recordingBanner.stopAndSave'),
      keep: t('recordingQuiet.keep'),
    } : null;
    if (desktopBridge()) { reportRecordingQuiet(words); return undefined; }
    if (!words || typeof Notification === 'undefined' || Notification.permission !== 'granted') return undefined;
    if (!document.hidden && document.hasFocus()) return undefined;
    let note: Notification | null = null;
    try {
      // Its own recording's tag: a repeat replaces the one before, never another tab's recording's.
      note = new Notification(words.title, { body: words.body, tag: quietNoticeTag(session.current?.meetingId ?? '') });
      note.onclick = () => {
        window.focus();
        focusRecordingStop();
        note?.close();
      };
    } catch { /* no notification: the banner still asks */ }
    // An answered or outdated question, or a recording that ended, is no longer said.
    return () => note?.close();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- said once per question, in the language of that moment
  }, [quiet?.id]);

  const value = useMemo(() => ({ ...state, active, start, stop, setLanguage, answerSuggestion, discard, retryNow, finishWithSaved, dismiss, answerQuiet }), [state, active, start, stop, setLanguage, answerSuggestion, discard, retryNow, finishWithSaved, dismiss, answerQuiet]);
  return <RecorderContext.Provider value={value}>{children}</RecorderContext.Provider>;
}

export function useRecorder(): RecorderContextValue {
  const value = useContext(RecorderContext);
  if (!value) throw new Error('useRecorder needs a RecordingProvider');
  return value;
}
