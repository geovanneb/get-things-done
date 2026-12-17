/** What the server says about a deliverable's team review (GET /api/tasks/:id/deliverables/:delId/team-review). */
export interface TeamReviewState {
  unavailable?: string;
  review: {
    round: string;
    folder: string;
    status: 'converted' | 'open' | 'closed';
    converted_at: string;
    artifact_url?: string;
    slides: number;
    not_converted: string[];
    source_changed: boolean;
    ready_for_feedback: boolean;
  } | null;
}

/**
 * Whether a deliverable can be offered for team review: a finished PowerPoint deck in a workspace set up for Claude
 * Code (`team_review` from the server; team review needs Claude's artifact tools). The server checks the rest (the file, the task) when asked.
 */
export function teamReviewEligible(item: { id?: string; status?: string; file_path?: string }, claudeCode: boolean | undefined): boolean {
  return !!item.id && item.status === 'complete' && /\.pptx$/i.test(item.file_path ?? '') && claudeCode === true;
}
