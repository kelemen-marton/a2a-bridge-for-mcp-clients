/** Turns normalised A2A results into the text returned by the MCP tools. */
import { answerText, type AskResult, type NormalisedTask } from './a2a.ts';
import { HttpError } from './http.ts';

function footer(fields: Record<string, string | undefined>): string {
  const lines = Object.entries(fields)
    .filter(([, value]) => value)
    .map(([key, value]) => `${key}: ${value}`);
  return lines.length ? `\n\n---\n${lines.join('\n')}` : '';
}

const STATE_NOTES: Partial<Record<NormalisedTask['state'], string>> = {
  'input-required': 'Rovo needs more input. Reply with ask_rovo, passing this contextId and taskId.',
  'auth-required': 'Rovo needs additional authorisation before it can continue.',
  failed: 'The Rovo task failed.',
  rejected: 'Rovo declined the task.',
  canceled: 'The Rovo task was canceled.',
};

export function formatTask(task: NormalisedTask, timedOut = false): string {
  const parts: string[] = [];
  const note = timedOut
    ? 'Rovo is still working. Call get_rovo_task with this taskId to check again.'
    : STATE_NOTES[task.state];
  if (note) parts.push(`_${note}_`);
  const answer = answerText(task);
  if (answer) parts.push(answer);
  else if (!note) parts.push('(Rovo returned no text)');

  return parts.join('\n\n') + footer({ contextId: task.contextId, taskId: task.id, state: task.state });
}

export function formatAskResult(result: AskResult): string {
  if (result.kind === 'task') return formatTask(result.task, result.timedOut);
  const { message } = result;
  return (message.text || '(Rovo returned an empty message)') + footer({ contextId: message.contextId, taskId: message.taskId });
}

/** Adds actionable hints to the failures users are most likely to hit. */
export function formatError(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  if (err instanceof HttpError && err.status === 403) {
    return `${message}\n\nAccess denied. An Atlassian org admin must enable A2A under Atlassian Administration -> Agent2Agent connections, and your account needs Rovo access.`;
  }
  if (err instanceof HttpError && err.status === 401) {
    return `${message}\n\nAuthentication failed even after renewing the token. Run \`atlassian-rovo-a2a-bridge logout\` and then \`atlassian-rovo-a2a-bridge login\`.`;
  }
  return message;
}
