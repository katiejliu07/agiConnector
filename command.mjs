import { createHash, randomUUID } from 'node:crypto';
import { isId } from './assets/model.mjs';

export const REPLAY_WINDOW = 64;
const MAX_TOKENS = 1000000000;

function reject(message, status = 400) {
  throw Object.assign(Error(message), { status });
}

function id(value, name) {
  if (!isId(value)) reject('Invalid ' + name + '.');
  return value;
}

function integer(value, min, max, name) {
  if (!Number.isSafeInteger(value) || value < min || value > max) reject('Invalid ' + name + '.');
  return value;
}

function label(value, name) {
  if (typeof value !== 'string' || !value.trim() || value.length > 300) reject('Invalid ' + name + '.');
  return value.trim();
}

function identifiers(value, min, max, name) {
  if (!Array.isArray(value) || value.length < min || value.length > max) reject('Invalid ' + name + '.');
  const values = value.map(item => id(item, name));
  if (new Set(values).size !== values.length) reject('Duplicate ' + name + '.');
  return values.sort();
}

function planFor(input) {
  if (!Array.isArray(input?.steps) || !input.steps.length || input.steps.length > 64) {
    reject('Command plans require 1 to 64 steps.');
  }
  const plan = {
    goal: label(input.goal, 'goal'),
    parallel: integer(input.parallel, 1, 32, 'parallel limit'),
    newWorkers: integer(input.newWorkers, 0, 32, 'worker limit'),
    budget: integer(input.budget, 1, 1000000000, 'token allowance'),
    steps: [],
  };
  if (input.metered !== undefined && typeof input.metered !== 'boolean') reject('Invalid metered plan mode.');
  if (input.metered) plan.metered = true;
  const remaining = new Map();
  for (const item of input.steps) {
    const step = {
      id: id(item?.id, 'step ID'),
      title: label(item.title, 'step title'),
      needs: identifiers(item.needs, 1, 12, 'capabilities'),
      after: identifiers(item.after ?? [], 0, 63, 'prerequisites'),
      checks: identifiers(item.checks, 1, 16, 'required checks'),
      tokens: integer(item.tokens, 1, 1000000000, 'step token allowance'),
    };
    if (plan.metered) step.outputTokens = integer(item.outputTokens, 1, MAX_TOKENS, 'output allowance');
    if (remaining.has(step.id)) reject('Duplicate step ID.');
    remaining.set(step.id, step);
  }
  const known = new Set(remaining.keys());
  if ([...remaining.values()].some(step => step.after.some(key => !known.has(key)))) {
    reject('A step references an unknown prerequisite.');
  }
  const planned = new Set();
  while (remaining.size) {
    const before = remaining.size;
    for (const [key, step] of remaining) {
      if (!step.after.every(dep => planned.has(dep))) continue;
      plan.steps.push(step);
      planned.add(key);
      remaining.delete(key);
    }
    if (remaining.size === before) reject('A Command plan cannot contain a prerequisite cycle.');
  }
  return plan;
}

function inventory(input, withStatus) {
  if (!Array.isArray(input) || input.length > 200) reject('Invalid worker inventory.');
  const entries = new Map();
  for (const row of input) {
    const key = id(row?.id, 'worker or profile ID');
    if (entries.has(key)) reject('Duplicate worker or profile ID.');
    const entry = { id: key, capabilities: identifiers(row.capabilities, 1, 24, 'worker capabilities') };
    if (withStatus) {
      if (!['idle', 'busy', 'offline'].includes(row.status)) reject('Invalid worker status.');
      entry.status = row.status;
    } else if (row.metering !== undefined) {
      entry.metering = {
        runtime: id(row.metering?.runtime, 'metered runtime'),
        inputOverhead: integer(row.metering?.inputOverhead, 0, MAX_TOKENS, 'runtime input overhead'),
      };
    }
    entries.set(key, entry);
  }
  return [...entries.values()].sort((a, b) =>
    a.capabilities.length - b.capabilities.length || a.id.localeCompare(b.id));
}

const pending = step => ({ id: step.id, state: 'pending' });
export const handles = run => [
  ...run.steps.flatMap(step => step.state === 'active' ? [step.assignment] : []),
  ...run.cancelling,
];

function createRun(input) {
  const plan = planFor(input);
  return { plan, steps: plan.steps.map(pending), cancelling: [], reserved: 0, spawned: 0, attempt: 0 };
}

function revise(run, input) {
  const plan = planFor(input);
  if (plan.metered !== run.plan.metered) reject('A plan cannot change how its attempts are metered.', 409);
  if (plan.budget < run.reserved || plan.newWorkers < run.spawned) {
    reject('The revised plan cannot remove tokens or workers already committed.', 409);
  }
  const specs = new Map(run.plan.steps.map(step => [step.id, JSON.stringify(step)]));
  const previous = new Map(run.steps.map(step => [step.id, step]));
  const retained = new Set();
  const sameGoal = plan.goal === run.plan.goal;
  const steps = plan.steps.map(step => {
    if (sameGoal && specs.get(step.id) === JSON.stringify(step) && step.after.every(key => retained.has(key))) {
      retained.add(step.id);
      return previous.get(step.id);
    }
    return pending(step);
  });
  for (const previousStep of run.steps) {
    if (previousStep.state === 'active' && !retained.has(previousStep.id)) {
      run.cancelling.push(previousStep.assignment);
    }
  }
  run.plan = plan;
  run.steps = steps;
}

function reuseWorkers(candidates) {
  const inUse = new Map();
  function reserve(candidate, seen) {
    for (const worker of candidate.idle) {
      if (seen.has(worker.id)) continue;
      seen.add(worker.id);
      const previous = inUse.get(worker.id);
      if (previous && !reserve(previous.candidate, seen)) continue;
      inUse.set(worker.id, { worker, candidate });
      return true;
    }
    return false;
  }
  for (const candidate of candidates) reserve(candidate, new Set());
  return new Map([...inUse.values()].map(({ worker, candidate }) => [candidate.spec.id, worker]));
}

function schedule(run, input, otherWorkers) {
  if (run.budgetOverrun || !run.steps.some(step => step.state === 'pending') ||
      handles(run).some(assignment => assignment.usagePending)) return;
  const inventoryWorkers = inventory(input.workers, true).filter(worker => worker.status !== 'offline');
  const workers = run.plan.metered ? [] : inventoryWorkers;
  const profiles = inventory(input.profiles ?? [], false);
  const meteredProfiles = run.plan.metered ? profiles.filter(entry => entry.metering)
    .sort((a,b) => a.metering.inputOverhead-b.metering.inputOverhead) : [];
  const slots = integer(input.slots, 0, 200, 'worker slots');
  const available = Math.min(slots - otherWorkers.length, run.plan.parallel);
  const active = handles(run);
  const busy = new Set([...active, ...otherWorkers].map(assignment => assignment.worker));
  let free = Math.max(0, available - active.length);
  const completed = new Set(run.steps.filter(step => step.state === 'verified').map(step => step.id));
  const candidates = [];
  const capable = (entry, spec) => spec.needs.every(capability => entry.capabilities.includes(capability));

  run.steps.forEach((step, index) => {
    if (step.state !== 'pending') return;
    const spec = run.plan.steps[index];
    if (!spec.after.every(dep => completed.has(dep))) {
      step.waiting = 'prerequisites';
    } else {
      const matching = workers.filter(worker => capable(worker, spec));
      const idle = matching.filter(worker => worker.status === 'idle' && !busy.has(worker.id));
      candidates.push({ step, spec, matching, idle });
    }
  });
  // A worker can move between uncommitted proposals to fit more ready work.
  // Existing leases are part of the busy set and never move here.
  const reuse = reuseWorkers(candidates.filter(({ spec }) => run.reserved + spec.tokens <= run.plan.budget));
  candidates.sort((a, b) => Number(reuse.has(b.spec.id)) - Number(reuse.has(a.spec.id)));
  for (const { step, spec, matching, idle } of candidates) {
    const worker = reuse.get(spec.id) || idle.find(candidate => !busy.has(candidate.id));
    const profile = matching.length ? null : (run.plan.metered ? meteredProfiles : profiles).find(entry => capable(entry, spec));
    const limits = profile?.metering && run.plan.metered ? {
      ...profile.metering, inputTokens: spec.tokens + profile.metering.inputOverhead, outputTokens: spec.outputTokens,
    } : null;
    const tokens = (limits?.inputTokens ?? spec.tokens) + (spec.outputTokens ?? 0);
    if (run.plan.metered) step.requiredTokens = tokens;
    if (run.reserved + tokens > run.plan.budget) {
      step.waiting = 'token-budget';
      continue;
    }
    if (!worker && matching.length) {
      step.waiting = 'worker-busy';
      continue;
    }
    if (!worker && !profile) {
      step.waiting = run.plan.metered ? 'bounded-runtime-unavailable' : 'missing-capability';
      continue;
    }
    if (!worker && run.spawned >= run.plan.newWorkers) {
      step.waiting = 'new-worker-limit';
      continue;
    }
    if (!free) {
      step.waiting = 'capacity';
      continue;
    }
    const assignment = {
      attempt: ++run.attempt,
      worker: worker?.id ?? 'command-' + randomUUID(),
      kind: worker ? 'reuse' : 'spawn',
      ...(profile ? { profile: profile.id } : {}),
      tokens,
      ...(limits ? { limits } : {}),
    };
    if (!worker) run.spawned++;
    run.reserved += tokens;
    free--;
    busy.add(assignment.worker);
    delete step.waiting;
    delete step.requiredTokens;
    step.state = 'active';
    step.assignment = assignment;
  }
}

function activeStep(run, input) {
  const index = run.steps.findIndex(step => step.id === input.step);
  const step = run.steps[index];
  if (step?.state !== 'active' || step.assignment.attempt !== input.attempt || step.assignment.worker !== input.worker) {
    reject('The worker assignment is no longer active.', 409);
  }
  return { step, spec: run.plan.steps[index] };
}

function recordHandoff(run, input) {
  const { step } = activeStep(run, input);
  const { assignment } = step;
  const nativeTask = id(input.nativeTask, 'native task ID');
  id('native-' + nativeTask, 'native evidence ID');
  if (assignment.kind !== 'spawn' || (assignment.nativeTask && assignment.nativeTask !== nativeTask)) {
    reject('The reservation cannot be bound to this native task.', 409);
  }
  if (run.steps.some(other => other !== step && other.assignment?.nativeTask === nativeTask) ||
      [...run.cancelling, ...(run.cancelled ?? [])].some(other => other.nativeTask === nativeTask)) {
    reject('The native task already belongs to another reservation.', 409);
  }
  assignment.nativeTask = nativeTask;
}

function reconcileUsage(run, assignment, raw) {
  if (!assignment.limits) {
    if (raw !== undefined) reject('Usage receipts require a metered reservation.', 409);
    return true;
  }
  if (raw === undefined) reject('Complete provider usage is required to settle this reservation.', 409);
  const inputTokens = integer(raw?.inputTokens, 0, MAX_TOKENS, 'reported input tokens');
  const outputTokens = integer(raw?.outputTokens, 0, MAX_TOKENS, 'reported output tokens');
  const cachedInputTokens = raw?.cachedInputTokens == null ? null :
    integer(raw.cachedInputTokens, 0, inputTokens, 'reported cached input tokens');
  assignment.usage = { inputTokens, cachedInputTokens, outputTokens };
  delete assignment.usagePending;
  const totals = run.usage ??= { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 };
  totals.inputTokens += inputTokens;
  totals.outputTokens += outputTokens;
  totals.cachedInputTokens = totals.cachedInputTokens === null || cachedInputTokens === null ?
    null : totals.cachedInputTokens + cachedInputTokens;
  run.reserved += inputTokens + outputTokens - assignment.tokens;
  return inputTokens <= assignment.limits.inputTokens && outputTokens <= assignment.limits.outputTokens;
}

function markUsageUnknown(run, input) {
  const assignment = handles(run).find(item => item.attempt === input.attempt && item.worker === input.worker);
  if (!assignment?.limits) reject('This metered attempt is no longer unsettled.', 409);
  assignment.usagePending = true;
}

function verify(run, input) {
  const { step, spec } = activeStep(run, input);
  const checks = identifiers(input.checks, 1, 16, 'verified checks');
  if (!spec.checks.every(check => checks.includes(check))) {
    reject('The receipt does not satisfy every required check.', 409);
  }
  const evidence = identifiers(input.evidence, 1, 24, 'evidence references');
  if (step.assignment.limits && !step.assignment.nativeTask) {
    reject('A metered result requires its native handoff identity.', 409);
  }
  if (step.assignment.nativeTask && !evidence.includes('native-' + step.assignment.nativeTask)) {
    reject('The receipt does not reference the bound native task.', 409);
  }
  const summary = input.summary === undefined ? undefined : label(input.summary, 'verified summary');
  if (!reconcileUsage(run, step.assignment, input.usage)) {
    step.state = 'blocked';
    step.failure = 'The runtime exceeded its token reservation.';
    run.budgetOverrun = true;
    return;
  }
  step.state = 'verified';
  step.receipt = { checks, evidence, ...(summary === undefined ? {} : { summary }),
    ...(step.assignment.usage ? { usage: step.assignment.usage } : {}) };
}

function fail(run, input) {
  const { step } = activeStep(run, input);
  if (!reconcileUsage(run, step.assignment, input.usage)) run.budgetOverrun = true;
  step.state = 'blocked';
  step.failure = label(input.reason, 'failure reason');
}

function acknowledgeCancellation(run, input) {
  const index = run.cancelling.findIndex(item => item.attempt === input.attempt && item.worker === input.worker);
  if (index === -1) reject('The cancellation is no longer outstanding.', 409);
  const [assignment] = run.cancelling.splice(index, 1);
  if (!reconcileUsage(run, assignment, input.usage)) run.budgetOverrun = true;
  if (assignment.nativeTask) run.cancelled = [...(run.cancelled ?? []), assignment].slice(-REPLAY_WINDOW);
}

function runState(run) {
  const verified = new Set(run.steps.filter(step => step.state === 'verified').map(step => step.id));
  if (run.budgetOverrun || handles(run).some(assignment => assignment.usagePending)) return 'blocked';
  if (verified.size === run.steps.length) return run.cancelling.length ? 'cancelling' : 'complete';
  if (handles(run).length) return 'running';
  if (run.steps.some(step => step.state === 'blocked')) return 'blocked';
  const allowance = run.plan.budget - run.reserved;
  return run.plan.steps.every((spec,index) => {
    const ready = !verified.has(spec.id) && spec.after.every(key => verified.has(key));
    return !ready || (run.steps[index].requiredTokens ?? spec.tokens + (spec.outputTokens ?? 0)) > allowance;
  }) ? 'incomplete' : 'waiting';
}

export function snapshot(id, version, run) {
  return { id, version, state: runState(run), ...run };
}

export function inspectorView(run, includeProfile = false) {
  const workers = [];
  function add(assignment, state, title, result) {
    if (!assignment?.nativeTask) return;
    workers.push({
      id: assignment.nativeTask, worker: assignment.worker, attempt: assignment.attempt, state, title,
      ...(includeProfile && assignment.profile ? { profile: assignment.profile } : {}),
      ...(result ? { result } : {}),
    });
  }
  for (const assignment of run.cancelled ?? []) add(assignment, 'cancelled', 'Assignment withdrawn');
  for (const assignment of run.cancelling) add(assignment, 'cancelling', 'Stopping this assignment');
  for (const [index, step] of run.steps.entries()) {
    add(step.assignment, step.state, run.plan.steps[index].title, step.receipt);
  }
  return { state: runState(run), workers };
}

export function transitionCommand(run, version, input, otherWorkers = []) {
  if (input.action === 'submit') {
    if (run) reject('This Command plan already exists.', 409);
    return createRun(input.plan);
  }
  if (!run) reject('Command plan was not found.', 404);
  switch (input.action) {
    case 'schedule': schedule(run, input, otherWorkers); break;
    case 'handoff': recordHandoff(run, input); break;
    case 'verify': verify(run, input); break;
    case 'usage-unknown': markUsageUnknown(run, input); break;
    case 'fail': fail(run, input); break;
    case 'revise':
      if (input.version !== version) reject('The Command plan has changed.', 409);
      revise(run, input.plan);
      break;
    case 'cancelled': acknowledgeCancellation(run, input); break;
    default: reject('Unknown Command operation.');
  }
  return run;
}

export function createCommandStore(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS command_runs (
      board_id TEXT NOT NULL, id TEXT NOT NULL, version INTEGER NOT NULL, body TEXT NOT NULL,
      active_count INTEGER NOT NULL,
      PRIMARY KEY (board_id, id)
    );
    CREATE INDEX IF NOT EXISTS active_command_runs ON command_runs (board_id) WHERE active_count > 0;
    CREATE TABLE IF NOT EXISTS command_operations (
      board_id TEXT NOT NULL, run_id TEXT NOT NULL, id TEXT NOT NULL, fingerprint TEXT NOT NULL,
      PRIMARY KEY (board_id, run_id, id)
    );
    CREATE TABLE IF NOT EXISTS command_feed (
      board_id TEXT NOT NULL, run_id TEXT NOT NULL, version INTEGER NOT NULL,
      action TEXT NOT NULL, view TEXT NOT NULL,
      PRIMARY KEY (board_id, run_id, version)
    );
  `);
  const get = db.prepare('SELECT version,body FROM command_runs WHERE board_id=? AND id=?');
  const other = db.prepare('SELECT body FROM command_runs WHERE board_id=? AND id<>? AND active_count > 0');
  const insert = db.prepare('INSERT INTO command_runs VALUES (?,?,?,?,0)');
  const update = db.prepare('UPDATE command_runs SET version=?,body=?,active_count=? WHERE board_id=? AND id=?');
  const remembered = db.prepare('SELECT fingerprint FROM command_operations WHERE board_id=? AND run_id=? AND id=?');
  const remember = db.prepare('INSERT INTO command_operations VALUES (?,?,?,?)');
  const recordEvent = db.prepare('INSERT INTO command_feed VALUES (?,?,?,?,?)');
  const pruneEvents = db.prepare('DELETE FROM command_feed WHERE board_id=? AND run_id=? AND version<=?');
  const replayEvents = db.prepare(`SELECT version,action,view FROM command_feed
    WHERE board_id=? AND run_id=? AND version>? AND version<=? ORDER BY version`);
  const board = db.prepare('SELECT archived FROM site_workspaces WHERE id=?');

  function requireWorkspace(boardId) {
    if (board.get(boardId)?.archived !== 0) reject('This board is unavailable.', 404);
  }

  return {
    get(boardId, runId) {
      requireWorkspace(boardId);
      const row = get.get(boardId, runId);
      if (!row) reject('Command plan was not found.', 404);
      return snapshot(runId, row.version, JSON.parse(row.body));
    },
    feed(boardId, runId, after = null) {
      requireWorkspace(boardId);
      if (after !== null) integer(after, 0, Number.MAX_SAFE_INTEGER, 'feed cursor');
      const row = get.get(boardId, runId);
      if (!row) reject('Command plan was not found.', 404);
      const envelope = { schema: 1, boardId, runId, version: row.version };
      if (after !== null && after <= row.version && row.version - after <= REPLAY_WINDOW) {
        const events = replayEvents.all(boardId, runId, after, row.version);
        if (events.length === row.version - after && events.every((event, i) => event.version === after+i+1)) {
          return { ...envelope, mode: 'events', events: events.map(event => ({ ...event, view: JSON.parse(event.view) })) };
        }
      }
      return { ...envelope, mode: 'snapshot', view: inspectorView(JSON.parse(row.body)) };
    },
    apply(boardId, runId, input) {
      const operation = id(input.opId, 'operation ID');
      const fingerprint = createHash('sha256').update(JSON.stringify(input)).digest('hex');
      db.exec('BEGIN IMMEDIATE');
      try {
        requireWorkspace(boardId);
        const row = get.get(boardId, runId);
        const receipt = remembered.get(boardId, runId, operation);
        if (receipt) {
          if (receipt.fingerprint !== fingerprint) reject('This operation ID already has a different request.', 409);
          const response = snapshot(runId, row.version, JSON.parse(row.body));
          db.exec('COMMIT');
          return response;
        }
        const previous = row ? JSON.parse(row.body) : null;
        const otherWorkers = input.action === 'schedule'
          ? other.all(boardId, runId).flatMap(record => handles(JSON.parse(record.body))) : [];
        const run = transitionCommand(previous, row?.version ?? 0, input, otherWorkers);
        const body = JSON.stringify(run);
        let version = row?.version ?? 0;
        if (!row) insert.run(boardId, runId, ++version, body);
        else if (body !== row.body) update.run(++version, body, handles(run).length, boardId, runId);
        if (version !== row?.version) {
          recordEvent.run(boardId, runId, version, input.action, JSON.stringify(inspectorView(run)));
          pruneEvents.run(boardId, runId, version-REPLAY_WINDOW);
        }
        remember.run(boardId, runId, operation, fingerprint);
        db.exec('COMMIT');
        return snapshot(runId, version, run);
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
  };
}
