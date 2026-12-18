import { Router, Request, Response } from 'express';
import { param } from '../utils/params';
import multer from 'multer';
import { TaskService } from '../services/taskService';
import { ExecutionPackageService } from '../services/executionPackageService';
import { TaskStatus, Priority, type Task } from '../types';
import { MentionService } from '../services/mentionService';
import { checkTaskMeetings, refreshTaskMeetings } from '../services/meetingSources';
import { pinTaskMeetings } from '../services/taskMeetingPins';
import { checkTaskOutputs } from '../services/outputCheck';
import { actionNotice } from '../services/meetingActionNotice';
import { utf8FileNames } from '../utils/uploadNames';
import { runNameCheck, setDismissed } from '../services/nameCheckService';
import { activeTeamReviews, openTeamReview, teamReviewState } from '../services/teamReviewService';

const upload = multer({ storage: multer.memoryStorage(), ...utf8FileNames, limits: { fileSize: 50 * 1024 * 1024 } });

const router = Router();
const taskService = new TaskService();
const executionPackageService = new ExecutionPackageService();
const mentionService = new MentionService();

/** The meetings a task's Objective mentions now, read from the task as saved (what createTask returns has no Objective). */
const mentionedMeetings = (id: string) => async () => mentionService.meetingIds((await taskService.getTask(id)).body);

const pinMeetings = (task: Task) => pinTaskMeetings(task.id);

// GET /api/tasks
router.get('/', async (req: Request, res: Response) => {
  const { status, priority, tags, stakeholder_ref, search } = req.query;

  const filters: { status?: TaskStatus; priority?: Priority; tags?: string[]; stakeholder_ref?: string; search?: string } = {};
  if (typeof status === 'string' && status) filters.status = status as TaskStatus;
  if (typeof priority === 'string' && priority) filters.priority = priority as Priority;
  // ?tags=a&tags=b arrives as a list, ?tags=a,b as text.
  if (tags) filters.tags = (Array.isArray(tags) ? tags : [tags]).flatMap((v) => (typeof v === 'string' ? v.split(',') : []));
  if (typeof stakeholder_ref === 'string' && stakeholder_ref) filters.stakeholder_ref = stakeholder_ref as string;
  if (typeof search === 'string' && search) filters.search = search as string;

  const tasks = await taskService.listTasks(filters);
  res.json(tasks);
});

// POST /api/tasks
router.post('/', async (req: Request, res: Response) => {
  const task = await taskService.createTask(req.body);
  res.status(201).json({ ...task, ...await pinMeetings(task) });
});

// GET /api/tasks/team-reviews  the decks of active tasks that are in team review now, for the board: [{ task, deliverable, status }]
router.get('/team-reviews', async (_req: Request, res: Response) => {
  res.json(await activeTeamReviews());
});

// GET /api/tasks/:id
router.get('/:id', async (req: Request, res: Response) => {
  const task = await taskService.getTask(param(req, 'id'));
  res.json(task);
});

// PUT /api/tasks/:id
router.put('/:id', async (req: Request, res: Response) => {
  const task = await taskService.updateTask(param(req, 'id'), req.body);
  res.json({ ...task, ...await pinMeetings(task) });
});

// POST /api/tasks/:id/request-changes  { feedback, seen_updated_at, request_id }  feedback on a task in review, back to rework
router.post('/:id/request-changes', async (req: Request, res: Response) => {
  const result = await taskService.requestChanges(param(req, 'id'), req.body);
  res.status(result.created ? 201 : 200).json(result);
});

// PUT /api/tasks/:id/waiting  { waiting: { for, party, since, follow_up }, seen_updated_at }  what the task waits for
router.put('/:id/waiting', async (req: Request, res: Response) => {
  res.json(await taskService.setWaiting(param(req, 'id'), req.body));
});

// POST /api/tasks/:id/waiting/resolve  { seen_updated_at }  the waiting is over; the task stays as it is
router.post('/:id/waiting/resolve', async (req: Request, res: Response) => {
  res.json(await taskService.resolveWaiting(param(req, 'id'), req.body));
});

// DELETE /api/tasks/:id
router.delete('/:id', async (req: Request, res: Response) => {
  await taskService.deleteTask(param(req, 'id'));
  res.status(204).send();
});

// POST /api/tasks/:id/archive
router.post('/:id/archive', async (req: Request, res: Response) => {
  await taskService.archiveTask(param(req, 'id'));
  res.json({ message: `Task ${param(req, 'id')} archived` });
});

// GET /api/tasks/:id/content
router.get('/:id/content', async (req: Request, res: Response) => {
  const content = await taskService.getTaskContent(param(req, 'id'));
  res.json({ content });
});

// PUT /api/tasks/:id/content
router.put('/:id/content', async (req: Request, res: Response) => {
  const { content } = req.body;
  if (typeof content !== 'string') {
    res.status(400).json({ error: 'Bad Request', message: 'content must be a string' });
    return;
  }
  await taskService.updateTaskContent(param(req, 'id'), content);
  res.json({ message: 'Content updated', ...await pinMeetings(await taskService.getTask(param(req, 'id'))) });
});

// POST /api/tasks/:id/execution-package
router.post('/:id/execution-package', async (req: Request, res: Response) => {
  const options = {
    includeStakeholders: req.body.includeStakeholders ?? true,
    includeContext: req.body.includeContext ?? true,
    includeProfile: req.body.includeProfile ?? true,
    includeTemplate: req.body.includeTemplate ?? true,
    selectedContextIds: req.body.selectedContextIds,
    selectedStakeholderRefs: req.body.selectedStakeholderRefs,
  };
  const id = param(req, 'id');
  // Built (it may pin meetings and write a sheet for the run) and saved into the task's folder under the task's lock:
  // never while an assistant works on the task, nor into a task archived meanwhile.
  const { pkg, savedPath } = await taskService.whileNotOwned(id, async () => {
    const built = await executionPackageService.buildPackage(id, options);
    return { pkg: built, savedPath: await executionPackageService.savePackage(built) };
  });
  res.status(201).json({ ...pkg, saved_path: savedPath });
});

// GET /api/tasks/:id/owner  whether an assistant was asked to work on the task from the dashboard (#585). Read only:
// { state: "free" } | { state: "owned", owner } | { state: "unreadable", file }
router.get('/:id/owner', async (req: Request, res: Response) => {
  res.json(await taskService.taskOwner(param(req, 'id')));
});

// POST /api/tasks/:id/owner/release  { owner_id }  resume editing: removes the record only when it is the one named
router.post('/:id/owner/release', async (req: Request, res: Response) => {
  const body = req.body as Record<string, unknown> | undefined;
  await taskService.releaseTask(param(req, 'id'), body?.['owner_id']);
  res.json({ state: 'free' });
});

// GET /api/tasks/:id/execution-package/preview
router.get('/:id/execution-package/preview', async (req: Request, res: Response) => {
  const preview = await executionPackageService.getPackagePreview(param(req, 'id'));
  res.json(preview);
});

// GET /api/tasks/:id/output-check  a basic, read-only check of the task's finished files and run log, for review
router.get('/:id/output-check', async (req: Request, res: Response) => {
  res.json(await checkTaskOutputs(param(req, 'id')));
});

// GET /api/tasks/:id/meeting-sources  the meetings the task was made from, as pinned, checked against what is there now
router.get('/:id/meeting-sources', async (req: Request, res: Response) => {
  const task = await taskService.getTask(param(req, 'id'));
  if (!task.path) { res.status(404).json({ error: 'Not Found', message: 'Task file not found' }); return; }
  res.json(await checkTaskMeetings(task.path, mentionService.meetingIds(task.body)));
});

// POST /api/tasks/:id/meeting-sources/refresh  pins the mentioned meetings again, as they are now; the earlier pins stay
router.post('/:id/meeting-sources/refresh', async (req: Request, res: Response) => {
  const task = await taskService.getTask(param(req, 'id'));
  if (!task.path) { res.status(404).json({ error: 'Not Found', message: 'Task file not found' }); return; }
  res.json(await refreshTaskMeetings(task.path, mentionedMeetings(task.id)));
});

// GET /api/tasks/:id/meeting-action  for a task made from a meeting action item: whether the meeting record changed since
router.get('/:id/meeting-action', async (req: Request, res: Response) => {
  res.json(await actionNotice(await taskService.getTask(param(req, 'id')) as unknown as Record<string, unknown>));
});

// POST /api/tasks/:id/deliverables/:deliverable/name-check  check a Markdown, HTML or text deliverable's names and terms
router.post('/:id/deliverables/:deliverable/name-check', async (req: Request, res: Response) => {
  res.json(await runNameCheck(param(req, 'id'), param(req, 'deliverable')));
});

// PUT /api/tasks/:id/deliverables/:deliverable/name-check/dismissed  { key, dismissed }  remembered for this deliverable only
router.put('/:id/deliverables/:deliverable/name-check/dismissed', async (req: Request, res: Response) => {
  res.json(await setDismissed(param(req, 'id'), param(req, 'deliverable'), req.body));
});

// GET /api/tasks/:id/deliverables/:deliverable/team-review  whether the deck can be opened for team review, and its current review
router.get('/:id/deliverables/:deliverable/team-review', async (req: Request, res: Response) => {
  res.json(await teamReviewState(param(req, 'id'), param(req, 'deliverable')));
});

// POST /api/tasks/:id/deliverables/:deliverable/team-review  convert the deck for a Claude Slides artifact (#578); changes no task file
router.post('/:id/deliverables/:deliverable/team-review', async (req: Request, res: Response) => {
  res.json(await openTeamReview(param(req, 'id'), param(req, 'deliverable')));
});

// GET /api/tasks/:id/folder  the task's folder (active or archived), relative to the workspace, for Open folder
router.get('/:id/folder', async (req: Request, res: Response) => {
  res.json({ folder: await taskService.taskFolder(param(req, 'id')) });
});

// GET /api/tasks/:id/progress  the deliverables' files and the folder's last change, for each deliverable's progress
router.get('/:id/progress', async (req: Request, res: Response) => {
  res.json(await taskService.workProgress(param(req, 'id')));
});

// GET /api/tasks/:id/files
router.get('/:id/files', async (req: Request, res: Response) => {
  const files = await taskService.listTaskFiles(param(req, 'id'));
  res.json(files);
});

// POST /api/tasks/:id/files
router.post('/:id/files', upload.single('file'), async (req: Request, res: Response) => {
  if (!req.file) { res.status(400).json({ error: 'No file provided' }); return; }
  const saved = await taskService.saveTaskFile(param(req, 'id'), req.file.originalname, req.file.buffer);
  res.status(201).json(saved);
});

// DELETE /api/tasks/:id/files/:filename
router.delete('/:id/files/:filename', async (req: Request, res: Response) => {
  await taskService.deleteTaskFile(param(req, 'id'), param(req, 'filename'));
  res.status(204).send();
});

export default router;
