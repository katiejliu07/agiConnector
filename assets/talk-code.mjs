const base = '/superintellegence/api/board-workers/boards';
const languages = { js: 'javascript', javascript: 'javascript', py: 'python', python: 'python' };
const maxCode = 100_000;
const maxOutput = 48_000;
const maxFiles = 12;
const maxFileBytes = 4 * 1024 * 1024;
const maxTotalFileBytes = 8 * 1024 * 1024;
const drafts = new Map();
let nextEditorId = 0;

function element(tag, className, text = '') {
  const node = document.createElement(tag);
  node.className = className;
  node.textContent = text;
  return node;
}

function button(text) {
  const node = element('button', 'talk-code-button', text);
  node.type = 'button';
  return node;
}

function fileName(value) {
  return value.replace(/[<>:"/\\|?*\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, '_')
    .trim().replace(/^[. ]+|[. ]+$/g, '').slice(0, 180) || 'output';
}

function isPreviewablePng(data) {
  if (data.byteLength < 33) return false;
  const view = new DataView(data);
  if (view.getUint32(0) !== 0x89504e47 || view.getUint32(4) !== 0x0d0a1a0a ||
      view.getUint32(8) !== 13 || view.getUint32(12) !== 0x49484452) return false;
  const width = view.getUint32(16);
  const height = view.getUint32(20);
  return width > 0 && height > 0 && width <= 4096 && height <= 4096 && width * height <= 12_000_000;
}

function download(name, data) {
  const url = URL.createObjectURL(data);
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
}

function addFiles(results, list) {
  if (!Array.isArray(list)) return;
  let size = 0;
  for (const file of list.slice(0, maxFiles)) {
    if (typeof file?.name !== 'string' || !(file.data instanceof ArrayBuffer)) continue;
    const bytes = file.data.byteLength;
    if (bytes > maxFileBytes || size + bytes > maxTotalFileBytes) continue;
    size += bytes;
    const name = fileName(file.name);
    const item = element('div', 'talk-code-file');
    if (isPreviewablePng(file.data)) {
      const image = element('img', 'talk-code-plot');
      image.alt = `Plot from ${name}`;
      image.decoding = 'async';
      const reader = new FileReader();
      reader.addEventListener('load', () => { image.src = reader.result; });
      reader.readAsDataURL(new Blob([file.data], { type: 'image/png' }));
      item.append(image);
    }
    const blob = new Blob([file.data], { type: 'application/octet-stream' });
    const save = button(`Download ${name}`);
    save.addEventListener('click', () => download(name, blob));
    item.append(save);
    results.append(item);
  }
}

function codeDraft(board, language, source, key) {
  const fresh = { source, value: source, editing: false };
  if (typeof key !== 'string' || !key || key.length > 200) return { state: fresh };
  const id = JSON.stringify([board, language, key]);
  const saved = drafts.get(id);
  const state = saved?.source === source ? saved : fresh;
  function remember() {
    drafts.delete(id);
    if (drafts.size >= 120) drafts.delete(drafts.keys().next().value);
    drafts.set(id, state);
  }
  if (saved) remember();
  return { state, remember };
}

export function codeControls(language, source, options = {}) {
  const codeLanguage = Object.hasOwn(languages, language) ? languages[language] : null;
  const board = options.boardId;
  if (!codeLanguage || typeof source !== 'string' || typeof board !== 'string' ||
      !/^[a-zA-Z0-9_-]{1,80}$/.test(board)) return null;
  const python = codeLanguage === 'python';
  const label = python ? 'Python' : 'JavaScript';
  const { state: draft, remember } = codeDraft(board, codeLanguage, source, options.stateKey);
  const original = options.sourceElement;
  const display = original?.querySelector('code');
  const panel = element('div', 'talk-code');
  const actions = element('div', 'talk-code-actions');
  const edit = button('Edit');
  const run = button('Run');
  const stop = button('Stop');
  const editor = element('textarea', 'talk-code-editor');
  const restore = button('Restore original');
  const status = element('div', 'talk-code-status');
  const output = element('pre', 'talk-code-output');
  const results = element('div', 'talk-code-files');
  let active = null;
  let count = 0;

  editor.id = `talk-code-editor-${++nextEditorId}`;
  editor.setAttribute('aria-label', `Edit ${label} code`);
  editor.spellcheck = false;
  editor.autocapitalize = 'off';
  editor.autocomplete = 'off';
  editor.wrap = 'off';
  editor.maxLength = maxCode;
  editor.rows = 7;
  editor.value = draft.value;
  edit.setAttribute('aria-controls', editor.id);
  stop.hidden = true;
  status.setAttribute('role', 'status');
  status.setAttribute('aria-atomic', 'true');
  output.setAttribute('aria-label', `${label} output`);
  output.tabIndex = 0;
  output.hidden = true;
  actions.append(edit, run, stop, restore);
  panel.append(actions, editor, status, output, results);

  function syncEditor() {
    edit.textContent = draft.editing ? 'Hide editor' : 'Edit';
    edit.setAttribute('aria-expanded', String(draft.editing));
    editor.hidden = !draft.editing;
    restore.hidden = !draft.editing || draft.value === source;
    if (original) original.hidden = draft.editing;
    if (display && display.textContent !== draft.value) display.textContent = draft.value;
  }

  function appendOutput(stream, text) {
    const clipped = text.slice(0, maxOutput - count);
    if (!clipped) return;
    const scroll = output.scrollHeight - output.scrollTop - output.clientHeight < 12;
    const followsPrevious = output.lastElementChild?.dataset.stream === stream;
    const chunk = followsPrevious ? output.lastElementChild : element('span', `talk-code-${stream}`);
    chunk.dataset.stream = stream;
    chunk.append(document.createTextNode(clipped));
    if (!followsPrevious) output.append(chunk);
    output.hidden = false;
    if (scroll) output.scrollTop = output.scrollHeight;
    count += clipped.length;
  }

  function finish(job, message) {
    if (active !== job) return;
    active = null;
    job.dispose();
    status.textContent = message;
    const focusedStop = document.activeElement === stop;
    run.disabled = false;
    stop.hidden = true;
    if (focusedStop) run.focus({ preventScroll: true });
  }

  function start() {
    if (active) return;
    const code = editor.value;
    if (code.length > maxCode) {
      status.textContent = `This block exceeds the ${maxCode.toLocaleString()} character limit.`;
      return;
    }
    if (!code.trim()) {
      status.textContent = 'Enter code to run.';
      return;
    }
    output.replaceChildren();
    output.hidden = true;
    results.replaceChildren();
    count = 0;
    const frame = document.createElement('iframe');
    frame.hidden = true;
    frame.title = `Isolated ${label} runner`;
    frame.setAttribute('sandbox', 'allow-scripts');
    frame.referrerPolicy = 'no-referrer';
    let port;
    let timeout;
    let ready = false;
    let sawRunning = false;
    let events = 0;
    const detached = new MutationObserver(() => {
      if (!frame.isConnected) finish(job, 'Stopped.');
    });
    const job = {
      dispose() {
        window.removeEventListener('message', onReady);
        detached.disconnect();
        clearTimeout(timeout);
        port?.close();
        frame.remove();
      },
    };
    const deadline = (delay, message) => {
      clearTimeout(timeout);
      timeout = setTimeout(() => finish(job, message), delay);
    };

    function receive({ data }) {
      if (active !== job || !data || typeof data !== 'object') return;
      if (data.type === 'running' && !sawRunning) {
        sawRunning = true;
        status.textContent = 'Running…';
        deadline(python ? 25_000 : 10_000, 'Stopped at the time limit.');
      } else if (data.type === 'output' && ['stdout', 'stderr'].includes(data.stream) && typeof data.text === 'string') {
        appendOutput(data.stream, data.text);
        if (++events > 1024 || count >= maxOutput) finish(job, 'Stopped at the output limit.');
      } else if (data.type === 'done') {
        addFiles(results, data.files);
        const messages = {
          ok: 'Finished.', error: 'Finished with an error.',
          'output-limit': 'Stopped at the output limit.', unavailable: `${label} runner unavailable.`,
        };
        const message = Object.hasOwn(messages, data.outcome) ? messages[data.outcome] : messages.error;
        finish(job, data.skipped === true ? `${message} Some output files exceeded the export limits.` : message);
      }
    }

    function onReady(event) {
      if (active !== job || ready || event.source !== frame.contentWindow || event.origin !== 'null' ||
          event.data?.type !== 'talk-code-ready' || event.data.language !== codeLanguage) return;
      ready = true;
      window.removeEventListener('message', onReady);
      const channel = new MessageChannel();
      port = channel.port1;
      port.onmessage = receive;
      status.textContent = python ? 'Loading Python…' : 'Starting JavaScript…';
      deadline(python ? 90_000 : 10_000, `${label} did not start in time.`);
      frame.contentWindow.postMessage({ type: 'talk-code-run', code }, '*', [channel.port2]);
    }

    active = job;
    stop.hidden = false;
    if (document.activeElement === run) stop.focus({ preventScroll: true });
    run.disabled = true;
    status.textContent = 'Opening the isolated runner…';
    deadline(12_000, 'Could not open the isolated runner.');
    frame.addEventListener('error', () => finish(job, 'Could not open the isolated runner.'), { once: true });
    window.addEventListener('message', onReady);
    frame.src = `${base}/${encodeURIComponent(board)}/code-runner/frame?language=${codeLanguage}`;
    panel.append(frame);
    detached.observe(document.documentElement, { childList: true, subtree: true });
  }

  edit.addEventListener('click', () => {
    draft.editing = !draft.editing;
    remember?.();
    syncEditor();
    if (draft.editing) editor.focus();
  });
  editor.addEventListener('input', () => {
    draft.value = editor.value;
    remember?.();
    syncEditor();
  });
  restore.addEventListener('click', () => {
    editor.value = draft.value = source;
    remember?.();
    syncEditor();
    editor.focus();
  });
  run.addEventListener('click', start);
  stop.addEventListener('click', () => { if (active) finish(active, 'Stopped.'); });
  syncEditor();
  return panel;
}
