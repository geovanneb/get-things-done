import { useEffect, useMemo, useState } from 'react';
import { useAppState, useDataVersion } from '../store';
import { apiFor } from '../utils/api';
import { taskProgress, type ProgressTask, type TaskProgress, type TaskWorkProgress } from '../utils/deliverableProgress';

/** How often "saved 3 minutes ago" and the quiet notice are brought up to date when nothing else changes. */
const TICK_MS = 30_000;

/**
 * The task's deliverable steps, from its folder: read again whenever a task file changes on disk (the live file
 * events), times refreshed every half minute. Every request names the workspace the page shows, so the server refuses
 * it when another tab opened another workspace, and an answer for another workspace or task is never used. Null while
 * not known (loading, refused, unreadable, or `enabled` false): the rows then show only what the task file says.
 */
export function useDeliverableProgress(task: ProgressTask & { id: string }, enabled: boolean): TaskProgress | null {
  const { workspace } = useAppState();
  const workspacePath = workspace?.path ?? null;
  const tasksVersion = useDataVersion('tasks');
  const [read, setRead] = useState<{ workspace: string; taskId: string; data: TaskWorkProgress } | null>(null);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (!enabled || !workspacePath) return;
    let current = true;
    const taskId = task.id;
    apiFor(workspacePath).get<TaskWorkProgress>(`/api/tasks/${encodeURIComponent(taskId)}/progress`)
      .then((data) => { if (current) { setRead({ workspace: workspacePath, taskId, data }); setNow(Date.now()); } })
      .catch(() => { if (current) setRead(null); });
    return () => { current = false; };
  }, [task.id, workspacePath, tasksVersion, enabled]);

  useEffect(() => {
    if (!enabled) return;
    const timer = setInterval(() => setNow(Date.now()), TICK_MS);
    return () => clearInterval(timer);
  }, [enabled]);

  const { status, start_date, change_requests, deliverables } = task;
  return useMemo(() => {
    if (!enabled || !read || read.workspace !== workspacePath || read.taskId !== task.id) return null;
    return taskProgress({ status, start_date, change_requests, deliverables }, read.data, now);
  }, [enabled, read, workspacePath, task.id, status, start_date, change_requests, deliverables, now]);
}
