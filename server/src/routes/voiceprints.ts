import { Router, Request, Response } from 'express';
import { param } from '../utils/params';
import { MeetingTranscriptionService } from '../services/meetingTranscription';
import { dismissVersionSuggestion, nameVersionSpeakers } from '../services/meetingVersions';
import { WorkspaceService } from '../services/workspace';
import { namesFor } from '../services/meetingDigestService';
import { parseVoiceSource, VoiceprintService } from '../services/voiceprints/service';
import { MeetingHistoryService } from '../services/meetingHistoryService';
import { suggestibleRefs } from '../services/voiceprints/eligible';

/**
 * Recognize known voices (docs/voiceprints.md). Remembered voices never leave this computer and are never part of
 * the workspace: these routes only list them (without their samples), remember, forget and relink them, and act on
 * the "sounds like" suggestions they give.
 */
const router = Router();
const voiceprints = new VoiceprintService();
const transcription = new MeetingTranscriptionService();
const history = new MeetingHistoryService();

const body = (req: Request): Record<string, unknown> =>
  (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;

// GET /api/voiceprints  the setting, the consent wording, and each remembered voice (never its samples)
router.get('/', async (_req: Request, res: Response) => {
  res.json(await voiceprints.view());
});

// GET /api/voiceprints/to-learn  people named in recent meetings whose voice could be remembered there and is not yet
router.get('/to-learn', async (_req: Request, res: Response) => {
  res.json(await voiceprints.toLearn());
});

// POST /api/voiceprints  { source, label, consent? }  remembers the voice of a speaker named with a stakeholder
router.post('/', async (req: Request, res: Response) => {
  res.status(201).json(await voiceprints.remember(body(req)));
});

// POST /api/voiceprints/forget-all  forgets every voice remembered for this workspace
router.post('/forget-all', async (_req: Request, res: Response) => {
  res.json({ forgotten: await voiceprints.forgetAll() });
});

// POST /api/voiceprints/moved/:key/relink  uses a moved workspace's voices here
router.post('/moved/:key/relink', async (req: Request, res: Response) => {
  await voiceprints.relink(param(req, 'key'));
  res.status(204).send();
});

// DELETE /api/voiceprints/moved/:key  forgets a moved workspace's voices
router.delete('/moved/:key', async (req: Request, res: Response) => {
  await voiceprints.forgetMoved(param(req, 'key'));
  res.status(204).send();
});

/**
 * POST /api/voiceprints/suggestions/(use|dismiss)  { source, label, ref?, model_sha256? }  (both needed to dismiss on a
 * reviewed meeting's original transcript: only the suggestion the page showed is hidden)
 * Use names the speaker as the suggested stakeholder, through the confirm path of where it is (the queue, a kept
 * meeting's version, or with `recording` one recording's original transcript of a reviewed meeting), refused when the
 * suggestion changed; Not them hides it, and records nothing about the voice.
 */
router.post('/suggestions/:action', async (req: Request, res: Response) => {
  const b = body(req);
  const source = parseVoiceSource(b['source']);
  const label = typeof b['label'] === 'string' ? b['label'] : '';
  const action = param(req, 'action');
  // A meeting in review carries no suggestions of its own: they belong to the queue's transcription and to Transcribe again.
  if (source.kind === 'review') { res.status(409).json({ error: 'Conflict', message: 'This meeting has no suggestions to use while its update waits for review' }); return; }
  const ws = new WorkspaceService().getWorkspacePath();
  if (action === 'dismiss') {
    if (source.kind === 'queue') await transcription.dismissSuggestion(source.meeting, source.file, source.transcript_sha256, label);
    else if (source.recording !== undefined) await history.dismissOriginalSuggestion(source.meeting, source.version, { recording: source.recording, transcript_sha256: source.transcript_sha256 }, label, { ref: b['ref'], model_sha256: b['model_sha256'] });
    else await dismissVersionSuggestion(ws, source.meeting, { version: source.version, transcript_sha256: source.transcript_sha256 }, label);
    res.status(204).send();
    return;
  }
  if (action !== 'use') { res.status(404).json({ error: 'Not found', message: 'Use use or dismiss' }); return; }
  const ref = typeof b['ref'] === 'string' ? b['ref'] : '';
  const person = await voiceprints.suggestedPerson(ref, b['model_sha256']);
  // A voice forgotten, or recognition turned off, since the suggestion was made: it names no one any more.
  if (!(await suggestibleRefs(ws)).has(ref)) throw Object.assign(new Error('This suggestion is no longer there: the voice is not remembered any more, or Recognize known voices is off'), { statusCode: 409 });
  const suggestion = { label, ref, model_sha256: b['model_sha256'] as string };
  let names;
  if (source.kind === 'queue') {
    const meeting = await transcription.nameSpeakers(source.meeting, source.file, { transcript_sha256: source.transcript_sha256, names: { [label]: person } }, suggestion);
    names = namesFor(meeting.files.find((f) => f.name === source.file)?.recording);
  } else if (source.recording !== undefined) {
    names = (await history.nameOriginalSpeakers(source.meeting, source.version, { recording: source.recording, transcript_sha256: source.transcript_sha256 }, { [label]: person }, suggestion)).after;
  } else {
    names = (await nameVersionSpeakers(ws, source.meeting, { version: source.version, transcript_sha256: source.transcript_sha256 }, { [label]: person }, suggestion)).after;
  }
  res.status(204).send();
  // A use is a confirmation like any other: a remembered voice learns from it, after the response.
  void voiceprints.afterNaming(source, [label], names);
});

// GET /api/voiceprints/:ref  one person's voice for their page: how it stands, the consent, each sample's meeting
router.get('/:ref', async (req: Request, res: Response) => {
  res.json(await voiceprints.detail(param(req, 'ref')));
});

// DELETE /api/voiceprints/:ref/samples/:key  removes one sample; the last one forgets the voice
router.delete('/:ref/samples/:key', async (req: Request, res: Response) => {
  res.json(await voiceprints.removeSample(param(req, 'ref'), param(req, 'key')));
});

// DELETE /api/voiceprints/:ref  forgets one person's voice
router.delete('/:ref', async (req: Request, res: Response) => {
  await voiceprints.forget(param(req, 'ref'));
  res.status(204).send();
});

export default router;
