import { setReportRenderer, type RenderReport } from './services/draftReport';
import express, { Express, Request, Response } from 'express';
import helmet from 'helmet';
import cors from 'cors';
import morgan from 'morgan';
import { rateLimit } from 'express-rate-limit';
import * as http from 'http';
import * as path from 'path';
import * as fs from 'fs';
import { registerRoutes } from './routes';
import { localRequestGuard, allowedOrigins } from './middleware/localRequestGuard';
import { deviceInbox } from './services/deviceInbox';
import { errorHandler } from './middleware/errorHandler';
import { watcherService } from './services/watcherService';
import { routineScheduler } from './services/routineScheduler';
import { admitRuntime, startUpdateChecks } from './services/appUpdates';
import { WorkspaceService } from './services/workspace';
import { refreshWorkspaceFiles } from './services/workspaceActivation';
import { GitRuntime, useGitRuntime } from './services/gitService';
import { FileWatchEvent } from './types';
import { AgentRunnerService, runEvents, shownWorkspace, type RunFinished } from './services/agentRunner';
import { stopSignIn } from './services/assistantAccounts';
import { ChatService } from './services/chat/chatService';
import { endChatStreams } from './routes/chat';
import { transcriptionEvents } from './services/transcriptionModels';
import { meetingTranscriptionEvents } from './services/meetingTranscription';
import { voiceprintEvents } from './services/voiceprints/service';
import { liveTranscriptEvents } from './services/meetingLiveTranscript';
import { TranscriptionEngine } from './services/transcription/engine';
import { isKaizenNote, scheduleKaizenIntake } from './services/kaizenIntake';
import { scheduleRelearn, startRelearn, stopRelearn } from './services/voiceprints/relearn';

export const HOST = '127.0.0.1';

/** How long a stopping server may take to close before it exits anyway. `gtd stop` waits longer than this (src/cli/commands/stop.ts). */
export const SHUTDOWN_TIMEOUT_MS = 10_000;

export interface StartServerOptions {
  renderReport?: RenderReport;
  /** Port on 127.0.0.1. The request guard only trusts this port, so it must be known before listening. */
  port: number;
  /** Folder of the built dashboard. Without it only the API is served. */
  uiPath?: string;
  /** Workspace to open. Without it the saved one from ~/.gtd/config.json is used. */
  workspacePath?: string;
  /** Folder of the workspace templates. Without it the copy next to the package is used. */
  templatesPath?: string;
  /** A git program to use instead of the `git` on PATH (the desktop app bundles one). */
  git?: GitRuntime;
  /** Log each request to stdout (default true). */
  logRequests?: boolean;
}

export interface RunningServer {
  port: number;
  url: string;
  /**
   * Stops runs, chats, routine checks, the HTTP server and then the file watcher. Never exits the process. With
   * `exiting`, the caller exits right after: the watcher is left for the exit to release, because closing it on macOS
   * takes each watched folder in turn and blocks the process meanwhile (seconds to minutes in a large workspace).
   */
  close(options?: { exiting?: boolean }): Promise<void>;
}

/**
 * Start the API and dashboard in this process. Used by the `gtd` server entry and by hosts
 * such as a desktop shell, so both run exactly the same server.
 */
export function startServer(options: StartServerOptions): Promise<RunningServer> {
  const { port } = options;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return Promise.reject(new Error(`Invalid port: ${port}`));
  }

  // The services read these at call time, so setting them here is how options reach them.
  if (options.workspacePath) process.env['ESB_WORKSPACE_PATH'] = options.workspacePath;
  if (options.templatesPath) process.env['ESB_TEMPLATES_PATH'] = options.templatesPath;
  if (options.git) useGitRuntime(options.git);
  setReportRenderer(options.renderReport);

  // Known to the others running from the same install before it listens; not started while an update replaces it.
  let unregisterRuntime: () => void;
  try { unregisterRuntime = admitRuntime(port); } catch (err) { return Promise.reject(err); }

  const sseClients = new Set<Response>();
  const app = createApp(port, options, sseClients);
  const server = http.createServer(app);

  const broadcastEvent = (event: FileWatchEvent): void => {
    const payload = JSON.stringify(event);
    for (const client of sseClients) {
      client.write(`event: file_change\ndata: ${payload}\n\n`);
    }
  };

  // A note an agent leaves in kaizen/ opens a Kaizen context update right away.
  const onKaizenNote = (event: FileWatchEvent): void => {
    if (isKaizenNote(event.path)) void scheduleKaizenIntake();
  };

  // Model downloads happen outside the workspace, so the watcher cannot see them: they send their own notice.
  // Only where to read on from, never the text: the page fetches it, so a missed notice costs nothing.
  const broadcastLive = (notice: { meeting: string; generation: string; next: number; status: string }): void => {
    const data = JSON.stringify({ meeting: notice.meeting, generation: notice.generation, next: notice.next, status: notice.status });
    // A page not reading its notices is skipped rather than buffered: it reads on from its number when it catches up.
    for (const client of sseClients) if (client.writableLength < 64 * 1024) client.write(`event: live-transcript\ndata: ${data}\n\n`);
  };

  // A run started from the dashboard ended: the page says so if the user is elsewhere. Which update and how, nothing else.
  const broadcastRunFinished = (run: RunFinished): void => {
    const data = JSON.stringify({ update_id: run.update_id, command: run.command, status: run.status, workspace: run.workspace });
    for (const client of sseClients) client.write(`event: run-finished\ndata: ${data}\n\n`);
  };

  // A run was queued, started, ended or left the line: views showing what waits on the user read the updates again.
  // Only for the workspace shown now, as the file watcher only reports that one.
  const broadcastRunChange = (workspace: string): void => {
    if (!shownWorkspace(workspace)) return;
    for (const client of sseClients) client.write('event: run-change\ndata: {}\n\n');
  };

  const broadcastTranscription = (): void => {
    for (const client of sseClients) client.write('event: transcription\ndata: {}\n\n');
  };
  // Remembered voices live outside the workspace too. Only that they changed: never who or what.
  const broadcastVoiceprints = (): void => {
    for (const client of sseClients) client.write('event: voiceprints\ndata: {}\n\n');
  };

  // Set once the server listens; stops the daily update check when it closes.
  let stopUpdateChecks = (): void => {};

  const close = (options: { exiting?: boolean } = {}): Promise<void> => {
    transcriptionEvents.off('change', broadcastTranscription);
    runEvents.off('finished', broadcastRunFinished);
    runEvents.off('change', broadcastRunChange);
    meetingTranscriptionEvents.off('change', broadcastTranscription);
    voiceprintEvents.off('change', broadcastVoiceprints);
    liveTranscriptEvents.off('change', broadcastLive);
    for (const client of sseClients) {
      client.write('event: server_shutdown\ndata: {}\n\n');
      client.end();
    }
    sseClients.clear();
    // A chat's own stream too: an open chat panel must not keep the server from closing.
    endChatStreams();

    watcherService.off('change', broadcastEvent);
    watcherService.off('add', broadcastEvent);
    watcherService.off('unlink', broadcastEvent);
    watcherService.off('add', onKaizenNote);
    watcherService.off('change', onKaizenNote);
    routineScheduler.stop();
    stopUpdateChecks();
    stopRelearn();
    // A running analysis is stopped first, with everything it started, and its record saved.
    const runnerStopped = AgentRunnerService.stopAll().catch(() => {});
    // Chat processes too: what was answered so far is saved, marked as stopped.
    const chatStopped = ChatService.stopAll().catch(() => {});
    // A transcription worker is ended too, so nothing keeps running (or holding gigabytes) after the dashboard.
    const transcriptionStopped = TranscriptionEngine.stopAll().catch(() => {});
    const inboxStopped = deviceInbox.stop().catch(() => {});
    // A sign-in started from Settings waits for the browser: it ends with the dashboard.
    const signInStopped = stopSignIn().catch(() => {});

    const serverClosed = new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
      // Idle keep-alive connections would otherwise hold close() open.
      server.closeIdleConnections();
    });
    // The watcher last: on macOS closing it blocks the process one folder at a time, so everything above must have
    // finished first (a run's record saved, its processes ended). Nothing is reported from it any more meanwhile.
    return Promise.all([runnerStopped, chatStopped, transcriptionStopped, inboxStopped, signInStopped, serverClosed]).then(() => {
      if (!options.exiting) watcherService.stop();
    });
  };

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, HOST, () => {
      server.off('error', reject);
      const url = `http://${HOST}:${port}`;
      console.log(`Get Things Done server running at ${url}`);
      console.log(`Health check: ${url}/health`);
      // Listens only if the person turned it on, and failing to must not stop the dashboard.
      void deviceInbox.resume().catch((error: unknown) => console.warn('The device inbox did not start:', error));

      // Registered unconditionally so the watcher keeps broadcasting after a workspace switch.
      watcherService.on('change', broadcastEvent);
      watcherService.on('add', broadcastEvent);
      watcherService.on('unlink', broadcastEvent);
      watcherService.on('add', onKaizenNote);
      watcherService.on('change', onKaizenNote);
      transcriptionEvents.on('change', broadcastTranscription);
      // Voices of an earlier speaker model are remembered again once the current one is here (voiceprints/relearn.ts).
      transcriptionEvents.on('change', () => scheduleRelearn());
      startRelearn();
      runEvents.on('finished', broadcastRunFinished);
      runEvents.on('change', broadcastRunChange);
      meetingTranscriptionEvents.on('change', broadcastTranscription);
      voiceprintEvents.on('change', broadcastVoiceprints);
      liveTranscriptEvents.on('change', broadcastLive);

      const workspaceService = new WorkspaceService();
      try {
        const workspacePath = workspaceService.getWorkspacePath();
        console.log(`Watching workspace: ${workspacePath}`);
        if (workspaceService.isExistingWorkspace(workspacePath)) void refreshWorkspaceFiles(workspacePath);
        watcherService.start(workspacePath);
        // Notes left while the dashboard was closed: the watcher only reports what changes from now on.
        void scheduleKaizenIntake();
        // A workspace chosen with `gtd init` or `gtd use` shows up in the dashboard's switcher too.
        void workspaceService.rememberWorkspace(workspacePath).catch(() => undefined);
      } catch {
        console.log('Workspace not configured yet. File watcher not started.');
        console.log('Use POST /api/workspace/init to configure your workspace.');
      }

      // Runs even without a workspace yet: each tick reads the current workspace path.
      routineScheduler.start();
      // Once a day, while automatic checks are on (see appUpdates).
      const checks = startUpdateChecks();
      stopUpdateChecks = () => { checks(); unregisterRuntime(); };

      resolve({ port, url, close });
    });
  });
}

function createApp(port: number, options: StartServerOptions, sseClients: Set<Response>): Express {
  const app = express();

  // Security headers. The CSP allows only what the dashboard loads: its own files, inline style attributes
  // (the UI uses inline styles), the Google Fonts stylesheet and font files, and data/blob images and downloads.
  app.use(helmet({
    crossOriginEmbedderPolicy: false,
    contentSecurityPolicy: {
      useDefaults: false,
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
        fontSrc: ["'self'", 'https://fonts.gstatic.com'],
        imgSrc: ["'self'", 'data:', 'blob:'],
        mediaSrc: ["'self'", 'blob:'],
        connectSrc: ["'self'"],
        frameSrc: ["'self'", 'blob:'],
        baseUri: ["'self'"],
        formAction: ["'self'"],
        frameAncestors: ["'none'"],
      },
    },
  }));

  // Reject untrusted requests before parsing bodies or running any route.
  app.use(localRequestGuard(port));
  app.use(cors({ origin: [...allowedOrigins(port)], credentials: true }));

  // Every client is this machine, so this is one shared budget. It is far above what the dashboard
  // needs and only stops a runaway local script from flooding the workspace with file operations.
  // Only the API counts: the page's own files are read-only, and a refused script or stylesheet
  // leaves a blank page with no message, while a refused API call shows its error.
  app.use('/api', rateLimit({ windowMs: 60_000, limit: 3000, standardHeaders: 'draft-8', legacyHeaders: false }));

  if (options.logRequests !== false) app.use(morgan('dev'));

  // JSON body parser (10mb limit for markdown content)
  app.use(express.json({ limit: '10mb' }));
  app.use(express.urlencoded({ extended: true, limit: '10mb' }));
  // Express 5 leaves req.body undefined when a request has no body; routes expect an object.
  app.use((req, _res, next) => {
    if (req.body === undefined) req.body = {};
    next();
  });

  app.get('/health', (req: Request, res: Response) => {
    // The pid lets `gtd` tell its dashboard from an unrelated process that got a recycled PID.
    res.json({ status: 'ok', pid: process.pid, timestamp: new Date().toISOString() });
  });

  registerRoutes(app);

  // SSE endpoint for file change notifications
  app.get('/api/events', (req: Request, res: Response) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');

    res.write(`event: connected\ndata: ${JSON.stringify({ timestamp: new Date().toISOString() })}\n\n`);
    sseClients.add(res);

    const heartbeatInterval = setInterval(() => {
      res.write(': heartbeat\n\n');
    }, 30000);

    req.on('close', () => {
      clearInterval(heartbeatInterval);
      sseClients.delete(res);
    });
  });

  // Unknown API paths get a JSON 404 instead of falling through to the UI's index.html
  app.use('/api', (_req: Request, res: Response) => {
    res.status(404).json({ error: 'Not found' });
  });

  const { uiPath } = options;
  if (uiPath && fs.existsSync(uiPath)) {
    app.use(express.static(uiPath));
    app.get('/{*splat}', (req: Request, res: Response) => {
      const indexPath = path.join(uiPath, 'index.html');
      if (fs.existsSync(indexPath)) {
        // A global install often lives under a dot-folder (~/.nvm/...), which Express 5 refuses by default.
        res.sendFile(indexPath, { dotfiles: 'allow' });
      } else {
        res.status(404).json({ error: 'UI not found' });
      }
    });
  }

  // Error handler (must be last middleware)
  app.use(errorHandler);

  return app;
}
