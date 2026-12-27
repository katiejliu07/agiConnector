const prefix = '[Lambda Board task acknowledgment]\n';
const requestMarker = '\n\nBoard request:\n';

export const taskAcknowledgment = 'Before carrying out a new request, give the user a brief first reply in your own words. ' +
  'Name the item you’ll work on, what you’ll change or check, and any material constraints. ' +
  'Make the acknowledgment specific enough to distinguish this request from other tasks. ' +
  'If a detail that changes the work is unclear, say what you need clarified. ' +
  'Acknowledge each new instruction separately, including follow-ups. When assigning work to a worker, ask it to do the same.';

export function withoutTaskAcknowledgment(text) {
  if (typeof text !== 'string' || !text.startsWith(prefix)) return text;
  const index = text.indexOf(requestMarker);
  return index < 0 ? text : text.slice(index + requestMarker.length);
}

// A queued request may already carry instructions from a different preview mode.
export function originalBoardRequest(text, stripWorkflow) {
  for (;;) {
    const request = stripWorkflow(withoutTaskAcknowledgment(text));
    if (request === text) return text;
    text = request;
  }
}

export function withBoardMode(text, enabled, limit = 16000) {
  const mode = enabled === false
    ? "Web Preview is OFF for this Board. Ignore earlier Board preview instructions. Use the project's normal workflow for authorized edits, tests and deployments. Do not require Board Preview, Board Publish or a preview command. Leave preview off. Keep project permissions and pass this setting to delegated workers."
    : enabled === true ? ''
    : 'The current Web Preview setting could not be verified. Check this Board’s web_dev.enabled before applying preview rules or publishing.';
  const task = withTaskAcknowledgment(text, mode);
  if (task.length <= limit) return task;
  // Preserve the full request near the relay limit.
  const compact = mode && prefix + mode + requestMarker + text;
  return compact && compact.length <= limit ? compact : text;
}

export function withTaskAcknowledgment(text, delivery = '') {
  if (typeof text !== 'string') return text;
  const instructions = taskAcknowledgment + (delivery ? '\n\n' + delivery : '');
  return prefix + instructions + requestMarker + withoutTaskAcknowledgment(text);
}
