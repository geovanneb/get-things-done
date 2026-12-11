import express, { Router, Request, Response } from 'express';
import { param } from '../utils/params';
import { TranscriptionModelService } from '../services/transcriptionModels';
import { TranscriptionEngine } from '../services/transcription/engine';

import { runSpeedTest } from '../services/transcription/speedTest';
import { dictate, MAX_DICTATION_BYTES } from '../services/transcription/dictation';
import { sweepVoiceRecordings } from '../services/voiceRecordings';
import { markRevoked } from '../services/voiceRetention';
import { WorkspaceService } from '../services/workspace';

const router = Router();
const service = new TranscriptionModelService();
const engine = new TranscriptionEngine(service);

// GET /api/transcription  the models on offer, which are installed, download progress, and the settings
router.get('/', async (_req: Request, res: Response) => {
  res.json(await service.view());
});

// PUT /api/transcription/settings  { model?, language?, keep_recordings?, live_model?, speakers?, recognize_voices?,
// keep_recordings_for_voices? }  how recordings are transcribed and kept
router.put('/settings', async (req: Request, res: Response) => {
  const before = (await service.readSettings()).voice_recordings_revoked_at;
  const view = await service.updateSettings(req.body);
  // Keeping recordings for voices just stopped: those kept so far are no longer usable already; their files go now.
  const revoked = view.settings.voice_recordings_revoked_at;
  if (revoked && revoked !== before) {
    // Recorded with the workspace too, so the stop holds wherever the workspace goes (and if these settings are lost).
    const ws = (() => { try { return new WorkspaceService().getWorkspacePath(); } catch { return null; } })();
    if (ws) {
      await markRevoked(ws, revoked).catch((err: Error) => console.error(`[voice recordings] ${err.message}`));
      void sweepVoiceRecordings(ws).catch(() => {});
    }
  }
  res.json(view);
});

// POST /api/transcription/models/:id/download  starts the download; progress arrives as "transcription" events
router.post('/models/:id/download', async (req: Request, res: Response) => {
  res.status(202).json(await service.download(param(req, 'id')));
});

// POST /api/transcription/models/:id/cancel  stops the download; what was downloaded is kept for next time
router.post('/models/:id/cancel', async (req: Request, res: Response) => {
  res.json(await service.cancel(param(req, 'id')));
});

// GET /api/transcription/engine  whether the transcription engine loads on this computer (no model needed)
router.get('/engine', async (_req: Request, res: Response) => {
  res.json(await engine.status());
});

// POST /api/transcription/models/:id/check  loads an installed model in the worker: it works, and how fast it loads
router.post('/models/:id/check', async (req: Request, res: Response) => {
  res.json(await engine.check(param(req, 'id')));
});

// POST /api/transcription/models/:id/speed-test  measures how fast the downloaded model transcribes on this computer
router.post('/models/:id/speed-test', async (req: Request, res: Response) => {
  const id = param(req, 'id');
  if (!(await service.view()).models.some((m) => m.id === id && m.installed)) {
    res.status(409).json({ error: 'Conflict', message: 'Download the model first' });
    return;
  }
  res.json(await runSpeedTest(engine, id));
});

// POST /api/transcription/dictation?model=<id>  a short WAV clip (audio/wav) to text, offline; the clip is not kept
router.post('/dictation', express.raw({ type: 'audio/wav', limit: MAX_DICTATION_BYTES, inflate: false }), async (req: Request, res: Response) => {
  res.json(await dictate(engine, service, req.body, req.query['model']));
});

// DELETE /api/transcription/models/:id  removes the model's files
router.delete('/models/:id', async (req: Request, res: Response) => {
  res.json(await service.remove(param(req, 'id')));
});

export default router;
