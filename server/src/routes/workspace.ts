import { assistantCommand, promptArgs } from '../utils/assistantCommand';
import { parseAssistantRequest, requestText, REVIEW_REQUESTS, type AssistantRequest } from '../utils/assistantRequest';
import { teamReviewState } from '../services/teamReviewService';
import * as path from 'path';
import * as fsp from 'fs/promises';
import { beginStart } from '../services/appActivity';
import { execFile, spawn } from 'child_process';
import { promisify } from 'util';
import { Router, Request, Response, NextFunction } from 'express';
import { fileInside, sendFile } from '../utils/files';
import { param } from '../utils/params';
import { WorkspaceService } from '../services/workspace';
import { TaskService } from '../services/taskService';
import { ValidationService } from '../services/validationService';
import { GitService, GitUnavailableError } from '../services/gitService';
import { activateWorkspace } from '../services/workspaceActivation';
import { getAppVersion, detectAiTools, type AiTool } from '../services/scaffold';
import { findCommand } from '../services/aiToolDetection';
import { MeetingRecordingService } from '../services/meetingRecording';
import {
  InvalidIconError, decodeIcon, removeWorkspaceIcon, saveWorkspaceIcon, workspaceIconPath, workspaceIconVersion,
} from '../services/workspaceIcon';
import {
  InvalidSidebarPreferencesError, readSidebarPreferences, saveSidebarPreferences,
} from '../services/sidebarPreferences';
import {
  InvalidBoardColumnsError, readBoardColumns, resetBoardColumns, saveBoardColumns,
} from '../services/boardColumns';
import { retiredAudio } from '../services/voiceRecordings';

const router = Router();
const workspaceService = new WorkspaceService();
const validationService = new ValidationService();
const gitService = new GitService();
const execFileAsync = promisify(execFile);

/**
 * The assistants this workspace was set up for, in the dashboard's order. A workspace with none of their instruction
 * files was made before the choice existed, with Claude Code, which stays the default.
 */
export function workspaceAssistants(workspacePath: string): AiTool[] {
  const found = detectAiTools(workspacePath);
  const ordered = ASSISTANTS.filter((tool) => found.includes(tool));
  return ordered.length ? ordered : ['claude-code'];
}

/** Whether the workspace is set up for Claude Code: its instruction files are there, not only the default. */
export function hasClaudeCode(workspacePath: string): boolean {
  return detectAiTools(workspacePath).includes('claude-code');
}

/** Wrap a string as a single-quoted POSIX shell argument. */
function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** Wrap a string as an AppleScript string literal. */
function appleScriptQuote(value: string): string {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

/** The assistants a workspace can have, in the order the dashboard offers them. */
export const ASSISTANTS: readonly AiTool[] = ['claude-code', 'codex', 'copilot'];

/** How the dashboard opens an assistant at the workspace: its program in a terminal, or an editor window. */
export type AssistantLaunch = { via: 'terminal'; program: 'claude' | 'codex' | 'copilot' } | { via: 'editor'; program: string | null };

/**
 * What opens each assistant. Copilot opens in a terminal when its CLI is installed; otherwise in VS Code, where most
 * people use it (`program` null: the VS Code app on macOS, opened with `open -a`). Only these fixed names reach a shell.
 */
export function assistantLaunch(tool: AiTool, find: (command: string) => string | null = findCommand, platform: NodeJS.Platform = process.platform): AssistantLaunch {
  if (tool === 'claude-code') return { via: 'terminal', program: 'claude' };
  if (tool === 'codex') return { via: 'terminal', program: 'codex' };
  if (find('copilot')) return { via: 'terminal', program: 'copilot' };
  const code = find('code');
  if (code) return { via: 'editor', program: code };
  return platform === 'darwin' ? { via: 'editor', program: null } : { via: 'terminal', program: 'copilot' };
}

/**
 * The Windows launch passes the workspace as the working directory, not inside the command line:
 * Node escapes quotes in a way cmd does not read, so a `&` or `%` in the path would run as cmd syntax.
 * `start` opens the new window in the current directory.
 */
export function windowsTerminalLaunch(workspacePath: string, program: string, args: readonly string[] = []): {
  file: string;
  args: string[];
  options: { cwd: string };
} {
  return { file: 'cmd', args: ['/c', 'start', '', 'cmd', '/k', program, ...args], options: { cwd: workspacePath } };
}

/**
 * The ID as the workspace has it: the folder of an active task (`task`) or of a context update (`analyze`, `apply`)
 * whose name is `id`, read from disk. Null when there is none. The launch uses the name from disk, never the value
 * from the request body, so only an ID the workspace already holds can reach a command line.
 */
export async function requestTarget(workspacePath: string, request: AssistantRequest, id: string): Promise<string | null> {
  if (REVIEW_REQUESTS.includes(request)) return (await reviewTarget(workspacePath, request, id)).target ?? null;
  const folder = request === 'task' ? path.join(workspacePath, 'tasks', 'active') : path.join(workspacePath, 'context-updates');
  try {
    const entries = await fsp.readdir(folder, { withFileTypes: true });
    return entries.find((entry) => entry.isDirectory() && entry.name === id)?.name ?? null;
  } catch {
    return null;
  }
}

/**
 * A team review request's target, checked against the workspace: an active task, its deliverable, and a review in the
 * state the request needs (prepared for `review-open`, ready for `review-pull`). The IDs come back as read from disk.
 * Otherwise the reason, in plain words, and the status to answer with.
 */
export async function reviewTarget(workspacePath: string, request: AssistantRequest, id: string): Promise<{ target?: string; status?: number; error?: string }> {
  const [taskId = '', deliverableId = ''] = id.split(' ');
  const task = await requestTarget(workspacePath, 'task', taskId);
  if (!task) return { status: 404, error: 'No active task with this ID in the open workspace.' };
  let state;
  try {
    state = await teamReviewState(task, deliverableId);
  } catch (err) {
    const status = (err as { statusCode?: number }).statusCode;
    return { status: status && status < 500 ? status : 500, error: (err as Error).message };
  }
  if (state.unavailable) return { status: 409, error: state.unavailable };
  const review = state.review;
  if (request === 'review-open' && review?.status !== 'converted') {
    return { status: 409, error: review?.status === 'open' ? 'This deck is already in team review.' : 'Prepare the deck for team review first.' };
  }
  if (request === 'review-open' && review?.source_changed) {
    return { status: 409, error: 'The deck changed since it was prepared. Prepare it for team review again.' };
  }
  if (request === 'review-pull' && !review?.ready_for_feedback) {
    return { status: 409, error: 'This deck has no team review to bring feedback back from yet.' };
  }
  return { target: `${task} ${deliverableId}` };
}

/**
 * Launch an assistant's program in a new terminal window at the workspace directory, with `args` (a prompt to send
 * when it starts). The command is built from server-side state only: fixed words and an ID read from the workspace
 * folder (see requestTarget). No value from the request body reaches the shell.
 */
async function openInTerminal(workspacePath: string, program: string, args: readonly string[] = []): Promise<void> {
  try {
    await openInTerminalUnchecked(workspacePath, program, args);
  } catch (err) {
    // Only a launcher that could not be started at all opened nothing for sure; any other failure may have opened it.
    throw Object.assign(err instanceof Error ? err : new Error(String(err)), { notStarted: notStarted(err) });
  }
}

/** True when the error says the launcher program itself could not be started (so no window opened). */
function notStarted(err: unknown): boolean {
  return (err as { code?: unknown }).code === 'ENOENT' || (err as { notStarted?: unknown }).notStarted === true;
}

async function openInTerminalUnchecked(workspacePath: string, program: string, args: readonly string[] = []): Promise<void> {
  const shellCommand = `cd ${shellQuote(workspacePath)} && ${[program, ...args.map(shellQuote)].join(' ')}`;

  if (process.platform === 'darwin') {
    const script = [
      'tell application "Terminal"',
      '  activate',
      `  do script ${appleScriptQuote(shellCommand)}`,
      'end tell',
    ].join('\n');
    await execFileAsync('osascript', ['-e', script]);
    return;
  }

  if (process.platform === 'win32') {
    const launch = windowsTerminalLaunch(workspacePath, program, args);
    await execFileAsync(launch.file, launch.args, launch.options);
    return;
  }

  // Linux: the first of the common terminal emulators that is installed. Once one has started, it is the window: some
  // stay running for the whole session, so the launch is done when it starts, and no other is ever tried after it,
  // which could send the same request twice.
  const candidates = ['x-terminal-emulator', 'gnome-terminal', 'konsole', 'xfce4-terminal', 'xterm'];
  for (const term of candidates) {
    const started = await new Promise<boolean>((resolve, reject) => {
      const child = spawn(term, ['-e', 'bash', '-lc', `${shellCommand}; exec bash`], { detached: true, stdio: 'ignore' });
      child.once('spawn', () => { child.unref(); resolve(true); });
      child.once('error', (err: NodeJS.ErrnoException) => (err.code === 'ENOENT' ? resolve(false) : reject(err)));
    });
    if (started) return;
  }
  throw Object.assign(new Error('No supported terminal emulator found.'), { notStarted: true });
}

/** Opens the workspace folder in VS Code, for Copilot without its CLI. The path is an argument, never shell text. */
async function openInEditor(workspacePath: string, program: string | null): Promise<void> {
  if (program === null) {
    await execFileAsync('open', ['-a', 'Visual Studio Code', workspacePath]);
    return;
  }
  // `code` is a .cmd script on Windows, which only runs through a shell; the path stays out of the command line.
  if (process.platform === 'win32') {
    await execFileAsync('cmd', ['/c', 'code', '.'], { cwd: workspacePath });
    return;
  }
  await execFileAsync(program, [workspacePath]);
}

/**
 * Open the OS-native folder picker and return the chosen absolute path, or null on cancel.
 * Nothing from the request reaches the command line.
 */
async function pickFolder(): Promise<string | null> {
  const prompt = 'Choose a workspace folder';

  if (process.platform === 'darwin') {
    try {
      const { stdout } = await execFileAsync('osascript', [
        '-e', `POSIX path of (choose folder with prompt ${appleScriptQuote(prompt)})`,
      ], { timeout: 10 * 60 * 1000 });
      return stdout.trim() || null;
    } catch (err) {
      // osascript exits with "User canceled. (-128)" when the dialog is dismissed.
      if (err instanceof Error && /-128/.test(err.message)) return null;
      throw err;
    }
  }

  if (process.platform === 'win32') {
    const script = [
      'Add-Type -AssemblyName System.Windows.Forms',
      '$d = New-Object System.Windows.Forms.FolderBrowserDialog',
      `$d.Description = '${prompt}'`,
      "if ($d.ShowDialog() -eq 'OK') { Write-Output $d.SelectedPath }",
    ].join('; ');
    const { stdout } = await execFileAsync('powershell', ['-NoProfile', '-STA', '-Command', script], {
      timeout: 10 * 60 * 1000,
    });
    return stdout.trim() || null;
  }

  try {
    const { stdout } = await execFileAsync('zenity', ['--file-selection', '--directory', `--title=${prompt}`], {
      timeout: 10 * 60 * 1000,
    });
    return stdout.trim() || null;
  } catch (err) {
    // zenity exits with code 1 on cancel.
    if ((err as { code?: unknown }).code === 1) return null;
    throw err;
  }
}

// GET /api/workspace
router.get('/', async (req: Request, res: Response) => {
  const config = workspaceService.getWorkspaceConfig();
  const git_enabled = await gitService.isGitRepo();
  const git_installed = await gitService.isInstalled();
  const workspacePath = workspaceService.getWorkspacePath();
  // `team_review`: the workspace is really set up for Claude Code (not only defaulted to it), which team review needs.
  res.json({ ...config, git_enabled, git_installed, app_version: getAppVersion(), ai_tools: workspaceAssistants(workspacePath), team_review: hasClaudeCode(workspacePath) });
});

// PUT /api/workspace — update workspace name
router.put('/', async (req: Request, res: Response) => {
  const { name } = req.body;
  if (!name || typeof name !== 'string' || !name.trim()) {
    res.status(400).json({ error: 'Bad Request', message: 'name is required' });
    return;
  }
  workspaceService.updateWorkspaceName(name.trim());
  const config = workspaceService.getWorkspaceConfig();
  res.json(config);
});

// GET /api/workspace/icon?path=… — the picture of the current workspace, or of one in the recent list
router.get('/icon', async (req: Request, res: Response) => {
  const requested = req.query['path'];
  if (requested !== undefined && typeof requested !== 'string') {
    res.status(400).json({ error: 'Invalid workspace path.' });
    return;
  }
  // Only workspaces this machine already knows, so the route cannot probe other folders.
  const target = requested === undefined
    ? workspaceService.getWorkspacePath()
    : workspaceService.listRecentWorkspaces().find((w) => path.resolve(w.path) === path.resolve(requested))?.path;
  if (!target || workspaceIconVersion(target) === null) {
    res.status(404).json({ error: 'No picture set for this workspace.' });
    return;
  }
  // The dashboard adds ?v=<icon_version>, so a changed picture gets a new URL.
  res.setHeader('Cache-Control', 'private, no-cache');
  sendFile(res, workspaceIconPath(target), false);
});

// PUT /api/workspace/icon — set the current workspace's picture (a cropped PNG data URL)
router.put('/icon', async (req: Request, res: Response) => {
  let png: Buffer;
  try {
    png = decodeIcon(req.body?.image);
  } catch (err) {
    if (err instanceof InvalidIconError) {
      res.status(400).json({ error: err.message });
      return;
    }
    throw err;
  }
  const workspacePath = workspaceService.getWorkspacePath();
  await saveWorkspaceIcon(workspacePath, png);
  res.json({ icon_version: workspaceIconVersion(workspacePath) });
});

// DELETE /api/workspace/icon — back to the colored letter
router.delete('/icon', async (_req: Request, res: Response) => {
  await removeWorkspaceIcon(workspaceService.getWorkspacePath());
  res.json({ icon_version: null });
});

// GET /api/workspace/sidebar — the user's sidebar order and hidden items for this workspace
router.get('/sidebar', async (_req: Request, res: Response) => {
  res.json(await readSidebarPreferences(workspaceService.getWorkspacePath()));
});

// PUT /api/workspace/sidebar — save them; { order: {}, hidden: [] } is the default sidebar
router.put('/sidebar', async (req: Request, res: Response) => {
  try {
    res.json(await saveSidebarPreferences(workspaceService.getWorkspacePath(), req.body));
  } catch (err) {
    if (err instanceof InvalidSidebarPreferencesError) {
      res.status(400).json({ error: err.message });
      return;
    }
    throw err;
  }
});

// GET /api/workspace/board — the task board's columns for this workspace (the default four when none are saved)
router.get('/board', async (_req: Request, res: Response) => {
  res.json(await readBoardColumns(workspaceService.getWorkspacePath()));
});

// PUT /api/workspace/board — save them: { columns: [{ id, label, status }] }
router.put('/board', async (req: Request, res: Response) => {
  try {
    res.json(await saveBoardColumns(workspaceService.getWorkspacePath(), req.body));
  } catch (err) {
    if (err instanceof InvalidBoardColumnsError) {
      res.status(400).json({ error: err.message });
      return;
    }
    throw err;
  }
});

// DELETE /api/workspace/board — back to the default columns
router.delete('/board', async (_req: Request, res: Response) => {
  res.json(await resetBoardColumns(workspaceService.getWorkspacePath()));
});

// POST /api/workspace/init
router.post('/init', async (req: Request, res: Response) => {
  const { path: workspacePath, name } = req.body;
  if (!workspacePath) {
    res.status(400).json({ error: 'Bad Request', message: 'path is required' });
    return;
  }

  const isValid = await workspaceService.validateWorkspacePath(workspacePath);
  if (!isValid) {
    res.status(400).json({ error: 'Bad Request', message: `Path is not accessible or not a directory: ${workspacePath}` });
    return;
  }

  await workspaceService.initWorkspace(workspacePath);
  const config = workspaceService.getWorkspaceConfig();
  res.status(201).json({ message: 'Workspace initialized', config });
});

// POST /api/workspace/switch — point the app at another folder. Counted as going from start to end, so an update
// never restarts the dashboard on a workspace being left.
router.post('/switch', async (req: Request, res: Response) => {
  const release = beginStart('A workspace switch is going');
  try {
    await switchWorkspace(req, res);
  } finally {
    release();
  }
});

async function switchWorkspace(req: Request, res: Response): Promise<void> {
  const { path: rawPath, initialize } = req.body ?? {};
  if (!rawPath || typeof rawPath !== 'string' || !rawPath.trim()) {
    res.status(400).json({ error: 'Please enter a folder path.' });
    return;
  }

  const workspacePath = workspaceService.resolveUserPath(rawPath);

  // Checked here, not in the page: another tab may be the one recording. No workspace yet means no recording.
  const recording = await new MeetingRecordingService().running().catch(() => null);
  if (recording) {
    res.status(409).json({ error: `"${recording}" is being recorded. Stop the recording before switching workspaces.` });
    return;
  }

  const isValid = await workspaceService.validateWorkspacePath(workspacePath);
  if (!isValid) {
    res.status(400).json({ error: `Folder not found, not a directory, or not writable: ${workspacePath}` });
    return;
  }

  const isWorkspace = workspaceService.isExistingWorkspace(workspacePath);
  if (!isWorkspace && initialize !== true) {
    res.status(409).json({
      error: 'This folder is not a Get Things Done workspace yet.',
      needs_init: true,
      path: workspacePath,
    });
    return;
  }

  await activateWorkspace(workspacePath);

  const config = workspaceService.getWorkspaceConfig();
  const git_enabled = await gitService.isGitRepo();
  const git_installed = await gitService.isInstalled();
  res.json({ message: 'Workspace changed', initialized: !isWorkspace, config: { ...config, git_enabled, git_installed } });
}

// GET /api/workspace/recent — workspaces opened on this machine, for one-click switching
router.get('/recent', async (_req: Request, res: Response) => {
  res.json(workspaceService.listRecentWorkspaces());
});

// POST /api/workspace/recent/forget — remove one from that list (the folder stays on disk)
router.post('/recent/forget', async (req: Request, res: Response) => {
  const { path: rawPath } = req.body ?? {};
  if (!rawPath || typeof rawPath !== 'string') {
    res.status(400).json({ error: 'Missing workspace path.' });
    return;
  }
  const workspacePath = workspaceService.resolveUserPath(rawPath);
  if (workspaceService.listRecentWorkspaces().some((w) => w.current && path.resolve(w.path) === workspacePath)) {
    res.status(400).json({ error: 'The workspace you are in cannot be removed from the list.' });
    return;
  }
  await workspaceService.forgetWorkspace(workspacePath);
  res.json(workspaceService.listRecentWorkspaces());
});

// POST /api/workspace/pick-folder — native folder picker on the machine running the server
router.post('/pick-folder', async (req: Request, res: Response) => {
  try {
    const picked = await pickFolder();
    res.json({ path: picked });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    res.status(501).json({ error: 'Folder picker is not available on this system. Type the path instead.', message });
  }
});

// POST /api/workspace/reinitialize — re-run scaffold on the current workspace
router.post('/reinitialize', async (req: Request, res: Response) => {
  const workspacePath = workspaceService.getWorkspacePath();

  const isValid = await workspaceService.validateWorkspacePath(workspacePath);
  if (!isValid) {
    res.status(400).json({ error: 'Bad Request', message: `Workspace path is not accessible: ${workspacePath}` });
    return;
  }

  await workspaceService.initWorkspace(workspacePath);
  const config = workspaceService.getWorkspaceConfig();
  res.json({ message: 'Workspace re-initialized', config });
});

// POST /api/workspace/open — open the workspace in Finder (macOS) or file manager
router.post('/open', async (req: Request, res: Response) => {
  const workspacePath = workspaceService.getWorkspacePath();
  try {
    if (process.platform === 'darwin') {
      await execFileAsync('open', [workspacePath]);
    } else if (process.platform === 'win32') {
      await execFileAsync('explorer', [workspacePath]);
    } else {
      await execFileAsync('xdg-open', [workspacePath]);
    }
    res.json({ opened: true });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    res.status(500).json({ error: 'Failed to open folder', message });
  }
});

// POST /api/workspace/open-assistant  { tool?: "claude-code" | "codex" | "copilot", request?: { request, id } }
// Opens the workspace's assistant: the first one the workspace has when no tool is named. With `request` (run a task,
// analyze or apply a context update), the assistant starts with that request already sent, in a window the user
// sees: the same text they would paste, under the tool's own permission prompts. The ID must be an active task or a
// context update of the open workspace (404 otherwise), and the launch uses its name as read from disk. VS Code cannot be handed a prompt,
// so there `typed` is false and the dashboard copies the text for the user to paste.
router.post('/open-assistant', async (req: Request, res: Response) => {
  const workspacePath = workspaceService.getWorkspacePath();
  const body = req.body as Record<string, unknown> | undefined;
  const requested = body?.['tool'];
  if (requested !== undefined && !ASSISTANTS.includes(requested as AiTool)) {
    res.status(400).json({ error: `tool must be one of: ${ASSISTANTS.join(', ')}.` });
    return;
  }
  const asked = body?.['request'];
  const parsed = asked === undefined ? null : parseAssistantRequest(asked);
  if (asked !== undefined && !parsed) {
    res.status(400).json({ error: 'request must be { request: "task" | "analyze" | "apply" | "review-open" | "review-pull", id } with a TASK-… or CU-… ID, or "TASK-… DEL-…" for a team review.' });
    return;
  }
  const review = parsed !== null && REVIEW_REQUESTS.includes(parsed.request);
  let reviewChecked: string | undefined;
  if (review) {
    // Team review needs Claude's artifact tools: always Claude Code, and only in a workspace set up for it.
    if ((requested !== undefined && requested !== 'claude-code') || !hasClaudeCode(workspacePath)) {
      res.status(409).json({ error: 'Conflict', message: 'Team review needs Claude Code in this workspace.' });
      return;
    }
    const checked = await reviewTarget(workspacePath, parsed!.request, parsed!.id);
    if (!checked.target) {
      res.status(checked.status ?? 409).json({ error: 'Conflict', message: checked.error });
      return;
    }
    reviewChecked = checked.target;
  }
  const target = parsed ? reviewChecked ?? await requestTarget(workspacePath, parsed.request, parsed.id) : null;
  if (parsed && !target) {
    res.status(404).json({ error: parsed.request === 'task' ? 'No active task with this ID in the open workspace.' : 'No context update with this ID in the open workspace.' });
    return;
  }
  const tool = review ? 'claude-code' : (requested as AiTool | undefined) ?? workspaceAssistants(workspacePath)[0];
  const launch = assistantLaunch(tool);
  const text = parsed && target ? requestText(tool, parsed.request, target) : undefined;
  const program = launch.via === 'terminal' ? launch.program : 'code';
  const command = assistantCommand(workspacePath, program, process.platform === 'win32', text);
  const typed = Boolean(text) && launch.via === 'terminal';

  const open = async () => {
    if (launch.via === 'terminal') await openInTerminal(workspacePath, launch.program, promptArgs(launch.program, text));
    else await openInEditor(workspacePath, launch.program);
  };

  if (parsed?.request === 'task' && target) {
    // One writer per task (#585): the run is recorded under the task's lock before the window opens, and the launch
    // happens under that same lock, so a second dashboard, a save or a release never slips in between. The record stays
    // until the user resumes editing on the task page: the app cannot see when a terminal session ends.
    let reserved;
    try {
      reserved = await taskService.reserveTask(target, { tool, kind: launch.via === 'terminal' ? 'terminal' : 'editor', seen: body?.['seen_updated_at'], seenRevision: body?.['seen_revision'] }, open, LAUNCH_LIMIT_MS);
    } catch (err) {
      const owner = (err as { owner?: unknown }).owner;
      const status = (err as { statusCode?: unknown }).statusCode;
      if (!owner && typeof status === 'number' && status < 500) {
        res.status(status).json({ error: 'Conflict', message: (err as Error).message, ...((err as { details?: unknown }).details ? { details: (err as { details?: unknown }).details } : {}) });
        return;
      }
      if (!owner) throw err;
      // Recorded, but not confirmed open. Only a launcher that could not start at all gets the command to run by hand
      // (which the record covers); a timeout or any other failure may still open a window, so no command then: the
      // request is never sent twice.
      if (notStarted(err)) {
        res.status(500).json({ error: 'Failed to open the assistant', message: (err as Error).message, tool, via: launch.via, command, details: { code: 'launch_failed', owner } });
      } else {
        res.status(500).json({ error: 'Failed to open the assistant', message: LAUNCH_UNSURE, details: { code: 'launch_uncertain', owner } });
      }
      return;
    }
    res.json({ opened: true, tool, via: launch.via, command, typed, owner: reserved.owner, ...(text ? { text } : {}) });
    return;
  }

  try {
    await open();
    res.json({ opened: true, tool, via: launch.via, command, typed, ...(text ? { text } : {}) });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    res.status(500).json({ error: 'Failed to open the assistant', message, tool, via: launch.via, command });
  }
});

const taskService = new TaskService();
/** How long a task's launch may hold the task's lock: a save waiting behind it gives up after 5 seconds. */
const LAUNCH_LIMIT_MS = 4000;
const LAUNCH_UNSURE = "The dashboard couldn't confirm that the assistant started. Its window may still open: check for it before running the task again.";

// GET /api/workspace/validate
router.get('/validate', async (req: Request, res: Response) => {
  const results = await validationService.validateWorkspace();
  res.json(results);
});

// GET /api/workspace/validation/count
router.get('/validation/count', async (req: Request, res: Response) => {
  const results = await validationService.validateWorkspace();
  const errors = results.filter((r) => r.level === 'error').length;
  const warnings = results.filter((r) => r.level === 'warning').length;
  res.json({ errors, warnings });
});

// GET /api/workspace/git/status
router.get('/git/status', async (req: Request, res: Response) => {
  const status = await gitService.getStatus();
  res.json(status);
});

// GET /api/workspace/git/diff
router.get('/git/diff', async (req: Request, res: Response) => {
  const filePath = req.query['file'] as string | undefined;
  const diff = await gitService.getDiff(filePath);
  res.json(diff);
});

// GET /api/workspace/git/log
router.get('/git/log', async (req: Request, res: Response) => {
  const limit = req.query['limit'] ? parseInt(req.query['limit'] as string, 10) : 20;
  const log = await gitService.getLog(limit);
  res.json(log);
});

// POST /api/workspace/git/stage
router.post('/git/stage', async (req: Request, res: Response) => {
  const { file } = req.body;
  if (!file) {
    res.status(400).json({ error: 'Bad Request', message: 'file is required' });
    return;
  }
  await gitService.stageFile(file);
  res.json({ message: `Staged: ${file}` });
});

// POST /api/workspace/git/commit
router.post('/git/commit', async (req: Request, res: Response) => {
  const { message } = req.body;
  if (!message) {
    res.status(400).json({ error: 'Bad Request', message: 'commit message is required' });
    return;
  }
  await gitService.commit(message);
  res.json({ message: 'Committed successfully' });
});

// GET /api/workspace/git/enabled
router.get('/git/enabled', async (req: Request, res: Response) => {
  const isRepo = await gitService.isGitRepo();
  const git_installed = await gitService.isInstalled();
  res.json({ git_enabled: isRepo, git_installed });
});

// GET /api/workspace/files/* — serve any file from within the workspace
router.get('/files/*splat', async (req: Request, res: Response) => {
  const ws = workspaceService.getWorkspacePath();
  const fullPath = await fileInside(ws, param(req, 'splat'));
  // A recording kept for a while to remember voices is never served here once it is no longer kept.
  if (await retiredAudio(ws, fullPath)) {
    res.status(410).json({ error: 'Gone', message: 'This recording is no longer kept' });
    return;
  }
  sendFile(res, fullPath, req.query['download'] === '1');
});

// Git is optional: answer with a readable 503 (the shared handler hides messages of 5xx errors).
router.use((err: unknown, req: Request, res: Response, next: NextFunction) => {
  if (err instanceof GitUnavailableError) {
    res.status(503).json({ error: 'Git not available', message: err.message });
    return;
  }
  next(err);
});

export default router;
