// Ordered PTY input and composed-message submission for board terminals.
// Kept free of DOM access so the delivery rules can be tested in isolation.

export const INPUT_CHUNK = 8192;
const SEQUENCE = /^\x1b(?:\[[0-?]*[ -/]*[@-~]|O.|[^[O])/;

function abortError() {
  return Object.assign(new Error('Sending stopped.'), { name: 'AbortError' });
}

// Split before a surrogate pair or an escape sequence would be cut in two.
export function nextPiece(text, start = 0, size = INPUT_CHUNK) {
  let end = Math.min(text.length, start + size);
  if (end === text.length) return text.slice(start);
  if (/[\uD800-\uDBFF]/.test(text[end - 1])) end -= 1;
  const escape = text.lastIndexOf('\x1b', end - 1);
  if (escape > start && end - escape < 32 && !SEQUENCE.test(text.slice(escape, end))) end = escape;
  return text.slice(start, end);
}

// Encode a composed message exactly like an xterm paste (newlines become CR and
// the text is bracketed when the CLI enabled bracketed paste), minus stray controls.
export function encodePaste(text, { bracketed = false } = {}) {
  const clean = String(text).replace(/^[\r\n]+|[\r\n]+$/g, '').replace(/\r\n?|\n/g, '\r')
    .replace(/\x1b/g, '␛').replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g, '');
  if (!clean) return '';
  return bracketed ? '\x1b[200~' + clean + '\x1b[201~' : clean;
}

export const terminalKeys = {
  escape: () => '\x1b',
  interrupt: () => '\x03',
  up: application => application ? '\x1bOA' : '\x1b[A',
  down: application => application ? '\x1bOB' : '\x1b[B',
  tab: () => '\t',
  backtab: () => '\x1b[Z',
  enter: () => '\r'
};

export function keySequence(name, { applicationCursor = false } = {}) {
  if (!Object.hasOwn(terminalKeys, name)) throw new Error('Unknown terminal key.');
  return terminalKeys[name](applicationCursor);
}

function deliveryError(error, partial, uncertain) {
  return Object.assign(new Error(error?.message || 'Terminal input failed.'), {
    name: error?.name === 'AbortError' ? 'AbortError' : 'DeliveryError', cause: error, status: error?.status, partial, uncertain
  });
}

// A request may have reached the PTY unless the bridge answered with a 4xx status.
export function deliveryUncertain(error) {
  return error?.name === 'AbortError' || !(error?.status >= 400 && error.status < 500);
}

// One ordered queue per open session. Raw terminal data (keystrokes and terminal
// replies) coalesces as before; send() data is written alone and acknowledged.
export function inputQueue(post, { delay = 8, chunk = INPUT_CHUNK, onError, timers = globalThis, now = () => performance.now() } = {}) {
  const entries = [];
  const waiters = [];
  let timer;
  let flight;
  let closed = false;
  let failures = 0;
  let lastAck = -Infinity;

  function schedule() {
    if (flight || timer !== undefined || closed || !entries.length) {
      if (!flight && !entries.length) for (const resolve of waiters.splice(0)) resolve();
      return;
    }
    timer = timers.setTimeout(flush, delay);
  }

  async function flush() {
    timer = undefined;
    const entry = entries[0];
    if (!entry || closed) return;
    const piece = nextPiece(entry.data, entry.offset, chunk);
    flight = entry;
    try {
      await post(piece);
      entry.offset += piece.length;
      lastAck = now();
    } catch (error) {
      if (closed) return;
      failures += 1;
      if (entry.alone) {
        entries.shift();
        entry.reject(deliveryError(error, entry.offset > 0, deliveryUncertain(error)));
      } else {
        entry.offset += piece.length;
        onError?.(error);
      }
    } finally {
      flight = undefined;
    }
    if (closed) return;
    if (entries[0] === entry && entry.offset >= entry.data.length) {
      entries.shift();
      entry.resolve?.();
    }
    schedule();
  }

  function write(data) {
    if (closed || !data) return;
    const last = entries.at(-1);
    if (last && !last.alone) last.data += data;
    else entries.push({ data, offset: 0, alone: false });
    schedule();
  }

  function send(data) {
    if (closed) return Promise.reject(deliveryError(abortError(), false, false));
    if (!data) return Promise.resolve();
    return new Promise((resolve, reject) => {
      entries.push({ data, offset: 0, alone: true, resolve, reject });
      schedule();
    });
  }

  function close() {
    if (closed) return;
    closed = true;
    timers.clearTimeout(timer);
    timer = undefined;
    for (const entry of entries.splice(0)) {
      entry.reject?.(deliveryError(abortError(), entry.offset > 0, entry === flight));
    }
    for (const resolve of waiters.splice(0)) resolve();
  }

  // Resolves once everything queued so far has been written or dropped.
  function idle() {
    if (closed || (!flight && !entries.length)) return Promise.resolve();
    return new Promise(resolve => waiters.push(resolve));
  }

  return {
    write, send, close, idle,
    get pending() { return entries.length + (flight ? 1 : 0); },
    get failures() { return failures; },
    get lastAck() { return lastAck; }
  };
}

// Keep PTY resizes in order and collapse drag/viewport bursts to the latest
// dimensions. Concurrent HTTP resize requests can otherwise arrive out of order.
export function resizeQueue(post, { delay = 60, timers = globalThis } = {}) {
  let latest, timer, flight = false, closed = false;
  function schedule() {
    if (closed || flight || timer !== undefined || !latest) return;
    timer = timers.setTimeout(async () => {
      timer = undefined;
      const size = latest;
      latest = undefined;
      flight = true;
      try { await post(size); } catch {}
      finally { flight = false; schedule(); }
    }, delay);
  }
  return {
    write(size) { if (!closed) { latest = size; schedule(); } },
    close() { closed = true; latest = undefined; timers.clearTimeout(timer); }
  };
}

export function settleDelay(length) {
  return Math.min(1250, 250 + Math.ceil(length / 40));
}

export function sleep(milliseconds, signal, timers = globalThis) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(abortError()); return; }
    const done = () => { signal?.removeEventListener('abort', stop); resolve(); };
    const id = timers.setTimeout(done, Math.max(0, milliseconds));
    function stop() { timers.clearTimeout(id); reject(abortError()); }
    signal?.addEventListener('abort', stop, { once: true });
  });
}

// Give the CLI time to finish handling the pasted text (Codex on Windows detects
// pastes by timing), and prefer a moment of output quiet before pressing Enter.
export async function settle({ length = 0, lastOutput = () => -Infinity, now = () => performance.now(),
  wait = sleep, signal, quiet = 120, maximum = 1000 } = {}) {
  await wait(settleDelay(length), signal);
  const deadline = now() + maximum;
  for (;;) {
    const remaining = deadline - now();
    const idle = now() - lastOutput();
    if (idle >= quiet || remaining <= 0) return;
    await wait(Math.min(quiet - idle, remaining), signal);
  }
}

// Paste the composed text, wait for it to settle, then press Enter as a separate write.
export async function submitComposed(text, session, options = {}) {
  const payload = encodePaste(text, { bracketed: session.bracketed() });
  if (!payload) return { ok: false, stage: 'empty' };
  let stage = 'text';
  try {
    await session.send(payload);
    stage = 'settle';
    await settle({ length: payload.length, lastOutput: session.lastOutput, signal: session.signal, ...options });
    stage = 'enter';
    await session.send(keySequence('enter'));
    return { ok: true };
  } catch (error) {
    return {
      ok: false, stage, error, aborted: error?.name === 'AbortError',
      delivered: stage !== 'text' || Boolean(error?.partial), uncertain: Boolean(error?.uncertain)
    };
  }
}
