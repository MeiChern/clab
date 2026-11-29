export type ProjectTaskRunState = 'running' | 'review' | 'failed' | 'accepted';

export interface ProjectTaskRun {
  id: string;
  agentId: string;
  sessionId: string | null;
  messageId: string | null;
  workspace: string | null;
  status: ProjectTaskRunState;
  progress: string | null;
  result: string | null;
  error: string | null;
  fileCount: number;
  startedAt: number;
}

export type ProjectTaskLink = { id: string; title: string; projectId: string; projectName: string };

export interface ConnectProjectTask extends ProjectTaskLink {
  run: Pick<ProjectTaskRun, 'id' | 'agentId' | 'sessionId' | 'status' | 'result' | 'error' | 'fileCount' | 'progress'>;
}

export const CLAB_CONNECT_ORIGIN = 'https://connect.clab.work';

export function connectTaskUrl(taskId: string, origin = CLAB_CONNECT_ORIGIN, hostId?: string) {
  const url = new URL('/', origin);
  url.searchParams.set('task', taskId);
  if (hostId) url.searchParams.set('host', hostId);
  return url.toString();
}

export function desktopTaskPath(projectId: string, taskId: string) {
  return `/projects/${encodeURIComponent(projectId)}?task=${encodeURIComponent(taskId)}`;
}
