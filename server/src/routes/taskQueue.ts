import { Router, Request, Response } from 'express';
import { TaskQueueService, setQueueMover } from '../services/taskQueue';

/**
 * The waiting line of background task runs (#585 part 5b). The line lives in this dashboard; these routes add to it,
 * pause, start again and remove. Refusals carry fixed codes only (the page words them).
 */
const router = Router();
const queue = new TaskQueueService();
// This dashboard's line moves on when its runs end.
setQueueMover(queue);

/** A refusal as the page may see it: one of the line's own (a code and fixed words), else a fixed sentence. */
function refusal(err: unknown): never {
  const e = err as { statusCode?: unknown; details?: { code?: unknown } };
  if (typeof e.statusCode === 'number' && e.statusCode < 500 && typeof e.details?.code === 'string') throw err;
  if (e.statusCode === 400 && err instanceof Error && /^(Say which|Invalid task id)/.test(err.message)) throw err;
  throw Object.assign(new Error('The waiting line could not be changed. Read the page again, then try again.'), { statusCode: 409, details: { code: 'unchecked' } });
}

// GET /api/task-queue  the waiting line of the workspace shown: tasks, states, positions and codes only
router.get('/', async (_req: Request, res: Response) => {
  res.json(await queue.get());
});

// POST /api/task-queue  { task_id, seen, seen_revision, account, kind? }  adds a task to the line
router.post('/', async (req: Request, res: Response) => {
  const b = (req.body ?? {}) as Record<string, unknown>;
  res.status(201).json(await queue.add({ task_id: b['task_id'], seen: b['seen'], seen_revision: b['seen_revision'], account: b['account'], kind: b['kind'] }).catch(refusal));
});

// POST /api/task-queue/resume  { generation }  start the line again (only the line state the page showed)
router.post('/resume', async (req: Request, res: Response) => {
  const b = (req.body ?? {}) as Record<string, unknown>;
  res.json(await queue.resume(b['generation']).catch(refusal));
});

// POST /api/task-queue/pause  nothing new starts from the line
router.post('/pause', async (_req: Request, res: Response) => {
  res.json(await queue.pause().catch(refusal));
});

// POST /api/task-queue/remove  { queue_id }  takes one task out of the line
router.post('/remove', async (req: Request, res: Response) => {
  const b = (req.body ?? {}) as Record<string, unknown>;
  res.json(await queue.remove(b['queue_id']).catch(refusal));
});

export default router;
