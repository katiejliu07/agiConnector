import { Buffer } from 'node:buffer';

const outputAllowance = 20;
const runtime = 'arithmetic-fixture';
const sum = (a, b) => a + b;
const difference = (a, b) => a - b;
const product = (a, b) => a * b;

function independentProduct(a, b) {
  let factor = b < 0n ? -b : b;
  let term = b < 0n ? -a : a;
  let result = 0n;
  while (factor) {
    if (factor % 2n) result += term;
    factor /= 2n;
    term += term;
  }
  return result;
}

export function fixturePlan(prompt, runId, { reserveOnly = false, promptAllowance = 0, inputOverhead = 0 } = {}) {
  const team = /^\/team(?:\s+|$)/i.exec(prompt);
  const expression = team ? prompt.slice(team[0].length) : prompt;
  const match = /^(?:calculate\s+)?(-?\d{1,9})\s*([+*\-])\s*(-?\d{1,9})\s*[?=]?$/i.exec(expression);
  if (!match) throw Object.assign(new Error('Try 9 + 5 or /team 9 + 5. Factory currently accepts arithmetic.'), { status: 422 });

  const [, left, operator, right] = match;
  const a = BigInt(left);
  const b = BigInt(right);
  const outcomes = new Map();
  const calculate = ({ '+': sum, '-': difference, '*': product })[operator];
  const review = ({ '+': (a, b) => -(-a - b), '-': (a, b) => a + -b, '*': independentProduct })[operator];
  const work = [{ id: 'calculate', title: 'Calculate ' + expression, role: 'arithmetic', execute: () => calculate(a, b) }];
  if (team) {
    work.push(
      { id: 'review', title: 'Independent review', role: 'arithmetic-review', execute: () => review(a, b) },
      { id: 'deliver', title: 'Deliver verified result', role: 'arithmetic-delivery', after: ['calculate', 'review'],
        execute() {
          const result = outcomes.get('calculate');
          if (result !== outcomes.get('review')) throw new Error('The worker results disagree.');
          return result;
        } },
    );
  }

  const inputTokens = Buffer.byteLength(prompt);
  const checks = ['arithmetic'];
  const profiles = work.map(({ role }) => ({ id: role, capabilities: [role], metering: { runtime, inputOverhead: 0 } }));
  const steps = work.map(({ id, title, role, after }) =>
    ({ id, title, needs: [role], after, checks, tokens: inputTokens + promptAllowance + (after?.length || 0) * outputAllowance,
      outputTokens: outputAllowance }));
  const parallel = team ? 2 : 1;
  const byStep = new Map(work.map(step => [step.id,step]));

  return advance => {
    advance({ action: 'submit', plan: {
      goal: prompt, metered: true, parallel, newWorkers: steps.length,
      budget: steps.reduce((total, step) => total + step.tokens + step.outputTokens + inputOverhead, 0), steps,
    } });
    if (reserveOnly) return;
    while (outcomes.size < steps.length) {
      const run = advance({ action: 'schedule', workers: [], profiles, slots: parallel });
      const active = run.steps.filter(step => step.state === 'active');
      if (!active.length) throw new Error('Command could not admit the fixture work.');

      const handoffs = active.map(step => {
        const ticket = { step: step.id, attempt: step.assignment.attempt, worker: step.assignment.worker };
        const nativeTask = 'fixture-' + runId + (team ? '-' + step.id : '');
        advance({ action: 'handoff', ...ticket, nativeTask });
        return { ticket,nativeTask };
      });
      for (const { ticket,nativeTask } of handoffs) {
        const job = byStep.get(ticket.step);
        const result = job.execute();
        const valid = operator === '+' ? result - b === a : operator === '-' ? result + b === a :
          b === 0n ? result === 0n : result / b === a && result % b === 0n;
        if (!valid) throw new Error('The arithmetic result failed its acceptance check.');
        const summary = result.toString();
        const evidenceTokens = (job.after ?? []).reduce((total, step) =>
          total + Buffer.byteLength(outcomes.get(step).toString()), 0);
        const usage = { inputTokens: inputTokens + evidenceTokens, outputTokens: Buffer.byteLength(summary) };
        advance({ action: 'verify', ...ticket, summary, usage, checks, evidence: ['native-' + nativeTask] });
        outcomes.set(ticket.step,result);
      }
    }
  };
}
