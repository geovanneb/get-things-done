import { Router, Request, Response } from 'express';
import { AgentRunnerService } from '../services/agentRunner';
import { openAssistantTerminal, terminalAssistant, terminalCommand } from '../services/assistantTerminal';
import { WorkspaceService } from '../services/workspace';

const router = Router();
const service = new AgentRunnerService();
const workspaceService = new WorkspaceService();

// GET /api/runner  whether the AI tool that runs commands for the dashboard is installed and signed in
router.get('/', async (_req: Request, res: Response) => {
  res.json(await service.status());
});

// GET /api/runner/terminal-command?assistant=claude-code  the command that starts the assistant in the open
// workspace's folder with the dashboard's account, to copy and run by hand (Details)
router.get('/terminal-command', (req: Request, res: Response) => {
  const assistant = terminalAssistant(req.query['assistant']);
  res.json({ assistant, command: terminalCommand(assistant, workspaceService.getWorkspacePath()) });
});

// POST /api/runner/open-terminal  { assistant? }  opens the system terminal in the open workspace's folder with the
// assistant started under the dashboard's account (#522), so the user can answer the tool's own questions there. The
// folder is always the server's open workspace: nothing in the request names a path or a program.
router.post('/open-terminal', async (req: Request, res: Response) => {
  const assistant = terminalAssistant((req.body as Record<string, unknown> | undefined)?.['assistant']);
  res.json(await openAssistantTerminal(assistant, workspaceService.getWorkspacePath()));
});

export default router;
