// Browser-local editor laid over an agent CLI's own input box. Editing, selection,
// clipboard and undo stay in the browser. Each edit is mirrored to the CLI as the keys a
// person would type, so the CLI's box holds the same text and keeps its own features
// (history, completion, slash commands). The browser draft stays authoritative.
import { keySequence, submitComposed } from './terminal-input.mjs';
import {
  KEYS, beforeCaret, caretKeys, cleanDraft, clearKeys, cliKey, deliverable, findInput, graphemes, offsetOf, planEdit, sameText,
  screenOf, unsupported
} from './terminal-mirror.mjs';

const draftKey = 'lambda.board.terminal.drafts';
const keysKey = 'lambda.board.terminal.keys';
const composers = new Set();
const sending = new Set();
// One editor per session types into the CLI; other panes showing it follow the screen.
const owners = new Map();
let drafts;
let saveTimer;
let sequence = 0;

function storage() {
  try { return globalThis.sessionStorage; } catch { return undefined; }
}

function loadDrafts() {
  if (drafts) return drafts;
  drafts = new Map();
  try {
    const saved = JSON.parse(storage()?.getItem(draftKey) || '{}');
    for (const [key, value] of Object.entries(saved)) {
      if (typeof value?.text === 'string') drafts.set(key, { text: value.text, notice: typeof value.notice === 'string' ? value.notice : '' });
    }
  } catch {}
  return drafts;
}

export function flushDrafts() {
  clearTimeout(saveTimer);
  saveTimer = undefined;
  const kept = Object.fromEntries([...loadDrafts()].filter(([, value]) => value.text || value.notice));
  try { storage()?.setItem(draftKey, JSON.stringify(kept)); } catch {}
}

function saveDrafts() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(flushDrafts, 250);
}

export const draftStore = {
  get: key => loadDrafts().get(key) || { text: '', notice: '' },
  set(key, text) {
    const current = this.get(key);
    loadDrafts().set(key, { ...current, text });
    saveDrafts();
  },
  notice(key, notice = '') {
    loadDrafts().set(key, { ...this.get(key), notice });
    saveDrafts();
  },
  // Put an unsent message back ahead of anything typed since it left the editor.
  restore(key, text, notice) {
    const current = this.get(key).text;
    loadDrafts().set(key, { text: current ? text + '\n' + current : text, notice });
    flushDrafts();
    for (const composer of [...composers]) composer.restored(key, text);
  }
};

globalThis.addEventListener?.('pagehide', flushDrafts);

export function failureNotice(result, name) {
  const reason = result.error?.message ? ' (' + result.error.message.replace(/[.\s]+$/, '') + ')' : '';
  if (result.aborted) return 'Sending stopped when the terminal reconnected or changed. Your message is back in the editor; check ' + name + '’s input before resending.';
  if (result.stage === 'prompt') return name + ' stopped showing its input box, so Enter was not pressed. Your message is back in the editor.';
  if (result.stage === 'clear') return name + '’s input box could not be emptied, so nothing was sent. Your message is back in the editor.';
  if (result.stage === 'confirm') return name + ' still shows the message in its input box after Enter. It is back in the editor; check ' + name + ' before sending again.';
  if (result.stage === 'enter' && result.uncertain) {
    return 'Submission was not confirmed' + reason + '. Your message is back in the editor; check ' + name + '’s conversation before sending again.';
  }
  if (result.stage === 'enter' || result.stage === 'settle') {
    return 'The text reached ' + name + ' but Enter was not sent' + reason + '. Your message is back in the editor; use ⏎ in Terminal keys to submit what ' + name + ' already has, or clear its input before resending.';
  }
  if (result.delivered || result.uncertain) return 'Delivery uncertain' + reason + '. Your message is back in the editor; check ' + name + '’s input before resending.';
  return 'Not sent' + reason + '. Your message is back in the editor.';
}

const icons = {
  keys: '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><rect x="2.5" y="6" width="19" height="12" rx="2.5"></rect><path d="M6.5 10h1m3 0h1m3 0h1m3 0h.5M7 14h10"></path></svg>',
  send: '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 19V5m-6 6 6-6 6 6"></path></svg>'
};
const pause = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));
const abortError = () => Object.assign(new Error('Sending stopped.'), { name: 'AbortError' });
const regionId = region => region ? region.top + '|' + region.caret + '|' + region.text : '';
let measureContext;

// Wait until the CLI has taken all queued input and its input box has stopped changing.
async function settledRegion(through, { below = true, maximum = 1500, until = () => true } = {}) {
  await through.idle();
  const start = performance.now();
  let last;
  let since = start;
  for (;;) {
    if (through.signal.aborted) throw abortError();
    const region = through.ready() ? findInput(screenOf(through.terminal), { below }) : null;
    const now = performance.now();
    const id = regionId(region);
    if (id !== last) { last = id; since = now; }
    const settled = !through.pending() && now - through.lastAck() >= 200 && now - since >= 120;
    if ((settled && until(region)) || now - start >= maximum) return region;
    await pause(40);
  }
}

const speedCommands = ['/fast', '/ultrafast', '/default'];

export function terminalComposer(pane, mount) {
  let changeSpeed;
  const id = 'terminal-composer-' + (sequence += 1);
  const form = document.createElement('form');
  form.className = 'terminal-composer';
  form.hidden = true;
  form.noValidate = true;
  form.dataset.mode = 'bar';
  form.innerHTML = `<div class="composer-dock">
      <div class="composer-keys" id="${id}-keys" role="group" aria-label="Terminal keys" hidden>
        <button type="button" data-key="escape" aria-label="Send Escape" title="Escape">Esc</button>
        <button type="button" data-key="interrupt" aria-label="Send Control C" title="Interrupt (Ctrl+C)">Ctrl C</button>
        <button type="button" data-key="up" aria-label="Send Up arrow" title="Up">↑</button>
        <button type="button" data-key="down" aria-label="Send Down arrow" title="Down">↓</button>
        <button type="button" data-key="tab" aria-label="Send Tab" title="Tab">Tab</button>
        <button type="button" data-key="backtab" aria-label="Send Shift Tab" title="Shift+Tab">⇧Tab</button>
        <button type="button" data-key="enter" aria-label="Send Enter key" title="Enter key">⏎</button>
        <button type="button" data-action="direct" aria-label="Type directly in the terminal" title="Keys go straight to the CLI">Type in terminal</button>
      </div>
      <p class="composer-status" role="status"></p>
      <div class="composer-chip" role="group" aria-labelledby="${id}-chip" tabindex="-1" hidden>
        <span class="composer-chip-text" id="${id}-chip"></span>
        <button type="button" data-action="direct">Answer in terminal</button>
        <button type="button" data-action="bar">Use message box anyway</button>
        <button type="button" data-action="back">Back to message box</button>
      </div>
      <button class="chrome-button composer-toggle composer-dock-toggle" type="button" aria-label="Terminal keys" title="Terminal keys" aria-controls="${id}-keys" aria-expanded="false" data-keys-toggle>${icons.keys}</button>
    </div>
    <div class="composer-row">
      <button class="chrome-button composer-toggle" type="button" aria-label="Terminal keys" title="Terminal keys" aria-controls="${id}-keys" aria-expanded="false" data-keys-toggle>${icons.keys}</button>
      <textarea rows="1" spellcheck="true" autocomplete="off" enterkeyhint="send" aria-describedby="${id}-hint"></textarea>
      <button class="chrome-button composer-send" type="submit" aria-label="Send message" title="Send (Enter)" disabled>${icons.send}</button>
    </div>
    <span class="sr-only" id="${id}-hint">Enter sends. Shift+Enter adds a new line. Up on the first line, Down on the last line, Tab, Shift+Tab, Escape and Control+C without a selection go to the agent. Press Escape then Tab to leave the message box.</span>`;
  pane.append(form);
  const $ = selector => form.querySelector(selector);
  const keys = $('.composer-keys');
  const toggles = [...form.querySelectorAll('[data-keys-toggle]')];
  const status = $('.composer-status');
  const chip = $('.composer-chip');
  const chipText = $('.composer-chip-text');
  const row = $('.composer-row');
  const textarea = $('textarea');
  const sendButton = $('.composer-send');
  const ghost = document.createElement('div');
  ghost.className = 'composer-measure';
  ghost.setAttribute('aria-hidden', 'true');
  form.append(ghost);

  let key;
  let name = 'Agent';
  let provider = '';
  let session;
  let observer;
  let composing = false;
  let statusTimer;
  let frame = 0;
  let recheck;
  let mode = 'bar';
  let forcedBar = false;
  let explicitDirect = false;
  let lastRegion;
  let missingSince = 0;
  let seen = false;
  // Mirror state: `remote` is what the CLI input holds (text and caret, in the CLI's
  // characters). While `following`, or until `follow`, the screen wins over the editor.
  let remote;
  let deferred = false;
  let broken = false;
  let following = false;
  let follow = 0;
  let editedAt = 0;
  let failures = 0;
  let mismatches = 0;
  let repairs = 0;
  let stableId = '';
  let stableSince = 0;
  let escapedAt = 0;
  let steering = false;
  // Edits typed while the CLI answers a forwarded key are held, then applied to its answer.
  let stash = [];
  let pendingSubmit = false;
  let lastTextAt = -Infinity;
  let boundAt = 0;
  // Input box state when a key was forwarded; following ends once the CLI has answered.
  let steerFrom;
  let forwardedAt = -Infinity;
  let nudgeTimer;
  let warnedUnsupported = false;

  function announce(message, transient = false) {
    clearTimeout(statusTimer);
    status.textContent = message;
    if (transient) statusTimer = setTimeout(() => { if (status.textContent === message) status.textContent = ''; }, 2400);
  }

  function refresh() {
    const busy = Boolean(key && sending.has(key));
    form.toggleAttribute('aria-busy', busy);
    sendButton.disabled = busy || !textarea.value.trim();
  }

  function showNotice() {
    const { notice } = draftStore.get(key);
    if (!notice) return false;
    announce(notice);
    draftStore.notice(key);
    return true;
  }

  function showKeys(open) {
    keys.hidden = !open;
    for (const toggle of toggles) toggle.setAttribute('aria-expanded', String(open));
  }

  try { showKeys(localStorage.getItem(keysKey) === 'open'); } catch {}

  const terminal = () => session?.terminal;
  const live = () => Boolean(session?.ready() && terminal());
  const narrow = () => Boolean(globalThis.matchMedia?.('(max-width: 560px)').matches);
  const owner = () => !owners.has(key) || owners.get(key) === api;
  const claim = () => { if (key) owners.set(key, api); };
  const local = () => deliverable(textarea.value, provider);
  const mirroring = () => Boolean(remote) && !broken && !forcedBar && !explicitDirect && mode !== 'hidden';

  function schedule() {
    if (!frame) frame = requestAnimationFrame(layout);
  }

  function later(milliseconds) {
    clearTimeout(recheck);
    recheck = setTimeout(schedule, milliseconds);
  }

  function setMode(next) {
    if (next === mode) return;
    const previous = mode;
    const hadFocus = form.contains(document.activeElement) && document.activeElement !== chip;
    mode = next;
    form.dataset.mode = next;
    pane.dataset.composerMode = next;
    chip.hidden = !['hidden', 'direct'].includes(next);
    if (next === 'hidden') chipText.textContent = name + ' is asking something in the terminal. Your draft is kept.';
    else if (next === 'direct') chipText.textContent = 'Typing directly in ' + name + '’s terminal.';
    for (const button of chip.querySelectorAll('[data-action]')) {
      button.hidden = next === 'direct' ? button.dataset.action !== 'back' : button.dataset.action === 'back';
    }
    // A dialog must never receive keystrokes meant for the message, so focus waits on the notice.
    if (next === 'hidden' && hadFocus) chip.focus({ preventScroll: true });
    const returning = previous === 'hidden' && ['overlay', 'float', 'bar'].includes(next);
    if (returning && (document.activeElement === chip || document.activeElement === document.body || mount.contains(document.activeElement))) {
      textarea.focus({ preventScroll: true });
    }
    if (next !== 'overlay') {
      for (const property of ['left', 'top', 'width', 'height']) row.style.removeProperty(property);
      for (const property of ['height', 'font', 'line-height', 'letter-spacing']) textarea.style.removeProperty(property);
    }
  }

  function geometry(term) {
    const screen = term.element?.querySelector('.xterm-screen');
    if (!screen) return null;
    const rect = screen.getBoundingClientRect();
    if (!rect.width || !rect.height) return null;
    const box = pane.getBoundingClientRect();
    const font = term.options.fontSize + 'px ' + term.options.fontFamily;
    measureContext ??= document.createElement('canvas').getContext('2d');
    measureContext.font = font;
    const cellWidth = rect.width / term.cols;
    return {
      left: rect.left - box.left - pane.clientLeft, top: rect.top - box.top - pane.clientTop, height: rect.height,
      cellWidth, cellHeight: rect.height / term.rows, font, spacing: cellWidth - measureContext.measureText('M').width
    };
  }

  // Count the editor's visual lines and find the caret's line with an offscreen copy.
  function caretLines() {
    const style = getComputedStyle(textarea);
    ghost.style.cssText = 'position:absolute;visibility:hidden;left:-9999px;top:0;white-space:pre-wrap;overflow-wrap:anywhere;' +
      `width:${textarea.clientWidth}px;font:${style.font};letter-spacing:${style.letterSpacing};line-height:${style.lineHeight};` +
      `padding:${style.padding};box-sizing:border-box;border:0`;
    const position = textarea.selectionStart;
    ghost.textContent = textarea.value.slice(0, position);
    const marker = document.createElement('span');
    marker.textContent = '​';
    ghost.append(marker, document.createTextNode(textarea.value.slice(position) || '​'));
    const line = parseFloat(style.lineHeight) || 16;
    const padding = parseFloat(style.paddingTop) || 0;
    return { caret: Math.round((marker.offsetTop - padding) / line), total: Math.max(1, Math.round((ghost.scrollHeight - 2 * padding) / line)) };
  }

  function sizeBar() {
    textarea.style.height = 'auto';
    const limit = Math.max(60, Math.round(pane.clientHeight * 0.45));
    textarea.style.height = Math.min(textarea.scrollHeight + 2, limit) + 'px';
  }

  // Cover the CLI's input text exactly, in the terminal's font and cell grid.
  function place(region, term) {
    const size = geometry(term);
    if (!size) return;
    textarea.style.font = size.font;
    textarea.style.lineHeight = size.cellHeight + 'px';
    textarea.style.letterSpacing = size.spacing + 'px';
    row.style.left = size.left + region.column * size.cellWidth + 'px';
    row.style.width = (term.cols - region.column) * size.cellWidth + 'px';
    textarea.style.height = 'auto';
    const own = Math.max(1, Math.ceil((textarea.scrollHeight - 0.5) / size.cellHeight));
    const rows = Math.min(Math.max(own, region.bottom - region.top + 1), Math.max(1, Math.floor(term.rows * 0.6)));
    const height = rows * size.cellHeight;
    row.style.top = Math.min(size.top + region.top * size.cellHeight, size.top + size.height - height) + 'px';
    row.style.height = height + 'px';
    textarea.style.height = height + 'px';
  }

  function setText(text) {
    if (textarea.value === text) return;
    if (document.activeElement === textarea) {
      // Keep the change on the editor's undo stack.
      textarea.select();
      if (!document.execCommand?.('insertText', false, text) || textarea.value !== text) textarea.value = text;
    } else textarea.value = text;
    draftStore.set(key, textarea.value);
    for (const composer of [...composers]) if (composer !== api) composer.synced(key, textarea.value);
    refresh();
  }

  // Take the CLI's input as the draft (after history, completion or typing in the terminal).
  function adopt(region) {
    const text = cleanDraft(region.text);
    setText(text);
    remote = { text, caret: Math.min(region.caret, graphemes(text).length) };
    const caret = offsetOf(textarea.value, remote.caret);
    if (document.activeElement !== textarea) textarea.setSelectionRange(caret, caret);
  }

  function sync(region) {
    if (!remote || !sameText(region.text, local())) adopt(region);
    else remote = { text: local(), caret: Math.min(region.caret, graphemes(local()).length) };
  }

  function push() {
    const input = local().trim().toLowerCase();
    if (changeSpeed && input.startsWith('/') && speedCommands.some(command => command.startsWith(input))) return;
    if (!mirroring() || !live() || composing || !owner() || sending.has(key) || following || follow) return;
    const value = local();
    if (value === remote.text) { deferred = false; return; }
    const plan = planEdit(remote, value);
    if (plan.defer) {
      if (!deferred) announce('Large edit: it is pasted into ' + name + ' when you send.', true);
      deferred = true;
      return;
    }
    deferred = false;
    // Codex on Windows treats fast keys as a paste burst and drops editing keys that arrive
    // inside one, so Backspace, Delete, arrows and newlines wait for typed text to settle.
    const typedText = /[^\x1b\x7f]/.test(plan.keys.replace(/\x1b(?:\[[0-9;]*[~A-Za-z]|\r)/g, ''));
    const control = /[\x1b\x7f]/.test(plan.keys);
    const wait = provider === 'codex' && control ? lastTextAt + 180 - performance.now() : 0;
    if (wait > 0) { later(wait + 5); return; }
    if (plan.keys) session.write(plan.keys);
    if (typedText) lastTextAt = performance.now();
    remote = plan.remote;
    if (typedText && provider === 'codex') { clearTimeout(nudgeTimer); nudgeTimer = setTimeout(nudge, 220); }
  }

  // Codex holds the last character of a fast burst until another key arrives. Once the burst
  // is over, a Left+Right pair (no net caret movement) releases it.
  function nudge() {
    if (!remote || !live() || sending.has(key) || !owner()) return;
    const wait = lastTextAt + 200 - performance.now();
    if (wait > 0) { nudgeTimer = setTimeout(nudge, wait + 20); return; }
    if (!graphemes(remote.text).length) return;
    session.write(remote.caret > 0 ? KEYS.left + KEYS.right : KEYS.right + KEYS.left);
  }

  // Empty the CLI input and type the draft again.
  function rebuild(region) {
    const length = Math.max(graphemes(region.text).length, graphemes(remote?.text || '').length);
    if (length) session.write(clearKeys(length));
    remote = { text: '', caret: 0 };
    push();
  }

  // First contact with the CLI box: keep whichever side has text; the editor wins a conflict.
  function baseline(region) {
    if (sameText(region.text, local())) remote = { text: local(), caret: Math.min(region.caret, graphemes(local()).length) };
    // Only an untouched empty box takes text already in the CLI; a box the user cleared wins.
    else if (!textarea.value && editedAt <= boundAt) adopt(region);
    else { remote = { text: region.text, caret: region.caret }; rebuild(region); }
  }

  // The CLI's text before its caret must match the mirror; repair twice, then stop mirroring.
  function verify(region) {
    // `mismatches` holds when the drift was first seen; a CLI may draw a burst a moment late.
    if (sameText(region.before, beforeCaret(remote))) { mismatches = 0; repairs = 0; return; }
    const now = performance.now();
    // A late answer to a forwarded key (history, completion, clearing) on a busy machine: take it.
    if (forwardedAt > editedAt && now - forwardedAt < 8000) { mismatches = 0; adopt(region); return; }
    if (!mismatches) mismatches = now;
    if (now - mismatches < 3000 || now - session.lastOutput() < 1000) { later(400); return; }
    mismatches = 0;
    if (repairs >= 3) {
      broken = true;
      remote = undefined;
      announce('Lost step with ' + name + '’s input box. Your message will be pasted when you send.');
      return;
    }
    repairs += 1;
    rebuild(region);
  }

  function endFollow() {
    follow = 0;
    steering = false;
    steerFrom = undefined;
    for (const edit of stash.splice(0)) replay(edit);
    if (pendingSubmit) { pendingSubmit = false; queueMicrotask(submit); }
  }

  const replayCommands = {
    insertText: 'insertText', insertReplacementText: 'insertText', insertFromPaste: 'insertText', insertFromDrop: 'insertText',
    insertLineBreak: 'insertText', insertParagraph: 'insertText', deleteContentBackward: 'delete', deleteWordBackward: 'delete',
    deleteContentForward: 'forwardDelete', deleteWordForward: 'forwardDelete', deleteByCut: 'delete', historyUndo: 'undo', historyRedo: 'redo'
  };

  function replay(edit) {
    const command = replayCommands[edit.type];
    if (!command) return;
    // Same text as when it was typed: restore the selection it applied to.
    if (textarea.value === edit.value) textarea.setSelectionRange(edit.start, edit.end);
    const text = ['insertLineBreak', 'insertParagraph'].includes(edit.type) ? '\n' : edit.data;
    if (command === 'insertText' && !text) return;
    if (document.execCommand?.(command, false, text)) return;
    // Without focus execCommand does nothing; apply plain inserts and deletes directly.
    let { selectionStart: start, selectionEnd: end } = textarea;
    if (command === 'delete' && start === end) start = Math.max(0, start - (graphemes(textarea.value.slice(0, start)).at(-1)?.length || 0));
    if (command === 'forwardDelete' && start === end) end += graphemes(textarea.value.slice(end))[0]?.length || 0;
    if (!['insertText', 'delete', 'forwardDelete'].includes(command)) return;
    textarea.setRangeText(command === 'insertText' ? text : '', start, end, 'end');
    textarea.dispatchEvent(new Event('input'));
  }

  function mirror(region, now) {
    if (!session || !live() || explicitDirect || forcedBar || broken || sending.has(key) || composing) return;
    if (session.failures() !== failures) { failures = session.failures(); remote = undefined; }
    const settled = !session.pending() && now - session.lastAck() >= 150 && now - stableSince >= 120;
    if (!region) return;
    if (following || follow || !owner()) {
      if (!settled) { if (follow && now > follow + 3000) endFollow(); later(140); return; }
      sync(region);
      // After a forwarded key the CLI may have moved its caret (history, word moves): show it.
      if (steering && remote && document.activeElement === textarea) {
        const caret = offsetOf(textarea.value, remote.caret);
        if (textarea.selectionStart !== caret || textarea.selectionEnd !== caret) textarea.setSelectionRange(caret, caret);
      }
      if (follow && (now >= follow || (steerFrom !== undefined && stableId !== steerFrom))) endFollow();
      else if (follow) later(Math.min(140, follow - now + 10));
      return;
    }
    if (!remote) { if (settled) baseline(region); else later(140); return; }
    push();
    if (local() === remote.text && !deferred) {
      if (settled && now - editedAt > 300) verify(region);
      else later(160);
    }
  }

  function layout() {
    frame = 0;
    if (!key) return;
    const term = terminal();
    const now = performance.now();
    const region = live() ? findInput(screenOf(term)) : null;
    const id = regionId(region);
    if (id !== stableId) { stableId = id; stableSince = now; }
    if (region) {
      lastRegion = region;
      missingSince = 0;
      seen = true;
      forcedBar = false;
    } else if (!missingSince) missingSince = now;
    const recent = region || (lastRegion && now - missingSince < 450 ? lastRegion : null);
    const buffer = term?.buffer.active;
    const bottom = !buffer || buffer.type === 'alternate' || buffer.viewportY >= buffer.baseY;
    let next;
    if (explicitDirect && live()) next = 'direct';
    else if (!live() || forcedBar || narrow() || broken || (!recent && !seen)) next = 'bar';
    else if (recent) next = bottom ? 'overlay' : 'float';
    else next = 'hidden';
    setMode(next);
    if (next === 'overlay') place(recent, term);
    else if (next === 'bar' || next === 'float') sizeBar();
    mirror(region, now);
    if (!region && recent) later(480);
  }

  // Send a key the CLI handles itself, then take whatever its input box shows afterwards.
  function forward(which, data, { caret = false } = {}) {
    if (!live()) { announce(name + ' is not connected yet.'); return; }
    if (mirroring() && owner()) {
      push();
      if (caret && !deferred) {
        const target = graphemes(deliverable(textarea.value.slice(0, textarea.selectionStart), provider)).length;
        const plan = caretKeys(remote, target);
        if (plan.keys) session.write(plan.keys);
        remote = plan.remote;
      }
    }
    if (which === 'escape') escapedAt = performance.now();
    steering = true;
    forwardedAt = performance.now();
    // Written alone so an Escape can never merge with following keys into an Alt sequence.
    session.send(data).catch(error => announce('Key not sent (' + error.message.replace(/[.\s]+$/, '') + ').'));
    if (remote) {
      follow = performance.now() + 900;
      steerFrom = stableId;
    }
    schedule();
  }

  async function submit() {
    if (!key) return;
    const value = textarea.value;
    if (!value.trim()) return;
    if (sending.has(key)) { announce('Still sending the previous message…'); return; }
    const command = value.trim().toLowerCase();
    if (changeSpeed && speedCommands.includes(command)) {
      const target = key;
      sending.add(target);
      try {
        const result = await changeSpeed(command.slice(1));
        if (draftStore.get(target).text === value) {
          draftStore.set(target, '');
          for (const composer of [...composers]) composer.synced(target, '');
        }
        if (key === target) {
          const label = { normal: 'Default', fast: 'Fast', ultrafast: 'Ultrafast' }[result.speed];
          announce(label + ' speed set for the ' + (result.effective === 'next_step' ? 'next step.' : 'next turn.'));
        }
      } catch (error) {
        if (key === target) announce(error.message);
      } finally {
        sending.delete(target);
        refresh();
      }
      return;
    }
    if (!session?.ready()) { announce(name + ' is not connected yet. Your draft is kept.'); return; }
    if (mode === 'hidden') { announce(name + ' is showing a prompt in the terminal. Answer it first; your draft is kept.'); return; }
    if (!deliverable(value, provider).trim()) { announce(name + ' cannot receive this message through its terminal.'); return; }
    const target = key;
    const targetName = name;
    const through = session;
    const targetProvider = provider;
    claim();
    push();
    const model = remote;
    const mirrored = mirroring() && !deferred && !follow && model.text === local();
    sending.add(target);
    textarea.value = '';
    draftStore.set(target, '');
    for (const composer of [...composers]) composer.synced(target, '');
    announce('Sending…');
    refresh();
    let result;
    try {
      result = mirrored ? await submitMirrored(value, through, model, targetProvider) : await submitPasted(value, through, model, targetProvider);
    } catch (error) {
      result = { ok: false, stage: 'text', error, aborted: error?.name === 'AbortError', uncertain: true };
    } finally {
      sending.delete(target);
    }
    if (session === through && key === target) {
      remote = undefined;
      boundAt = performance.now();
      deferred = false;
      mismatches = 0;
      warnedUnsupported = false;
    }
    for (const composer of [...composers]) composer.settled(target, result.ok);
    if (!result.ok) draftStore.restore(target, value, failureNotice(result, targetName));
    schedule();
  }

  // The CLI already holds the text: move its caret to the end, check the text, press Enter.
  async function submitMirrored(value, through, model, targetProvider) {
    const codex = targetProvider === 'codex';
    // Codex: let a typing burst end, then move to the end with keys that also release it.
    if (codex) await pause(Math.max(0, lastTextAt + 220 - performance.now()));
    const end = graphemes(model.text).length;
    const move = caretKeys(model, end);
    const keys = move.keys + (codex && end ? KEYS.left + KEYS.right : '');
    if (keys) through.write(keys);
    const expected = deliverable(value, targetProvider);
    const region = await settledRegion(through, { below: false, maximum: 4000, until: found => found && sameText(found.text, expected) });
    if (!region) return { ok: false, stage: 'prompt' };
    if (!sameText(region.text, expected)) return submitPasted(value, through, { text: region.text, caret: region.caret }, targetProvider);
    // Codex turns an Enter that follows burst input too closely into a newline.
    if (codex) await pause(300);
    try {
      await through.send(KEYS.enter);
    } catch (error) {
      return { ok: false, stage: 'enter', error, aborted: error?.name === 'AbortError', delivered: true, uncertain: Boolean(error?.uncertain) };
    }
    return confirmSent(through, region);
  }

  // Fallback: empty the CLI input (when it is visible), paste the message, then press Enter.
  async function submitPasted(value, through, model, targetProvider) {
    const region = through.ready() ? findInput(screenOf(through.terminal)) : null;
    if (region && (region.text || model?.text)) {
      through.write(clearKeys(Math.max(graphemes(region.text).length, graphemes(model?.text || '').length)));
      const after = await settledRegion(through);
      if (!after) return { ok: false, stage: 'prompt' };
      if (after.text) return { ok: false, stage: 'clear' };
    }
    const result = await submitComposed(deliverable(value, targetProvider), through);
    return result.ok && region ? confirmSent(through, null) : result;
  }

  // After Enter the CLI empties its input (or shows something else); text left there was not sent.
  async function confirmSent(through, before) {
    try {
      const waiting = found => found && found.text && (!before || sameText(found.text, before.text));
      const after = await settledRegion(through, { maximum: 15000, until: found => !waiting(found) });
      if (waiting(after)) return { ok: false, stage: 'confirm', delivered: true };
    } catch (error) {
      if (error?.name !== 'AbortError') throw error;
    }
    return { ok: true };
  }

  textarea.addEventListener('beforeinput', event => {
    if (!follow || following || composing || event.isComposing || !event.cancelable) return;
    event.preventDefault();
    stash.push({ type: event.inputType, data: event.data ?? event.dataTransfer?.getData('text/plain') ?? '',
      start: textarea.selectionStart, end: textarea.selectionEnd, value: textarea.value });
  });
  textarea.addEventListener('compositionstart', () => { composing = true; });
  textarea.addEventListener('compositionend', () => { composing = false; editedAt = performance.now(); schedule(); });
  textarea.addEventListener('keydown', event => {
    if (composing || event.isComposing || event.keyCode === 229) return;
    const plain = !event.shiftKey && !event.altKey && !event.ctrlKey && !event.metaKey;
    if (event.key === 'Enter' && !event.shiftKey && !event.altKey && !event.ctrlKey && !event.metaKey) {
      event.preventDefault();
      if (event.repeat) return;
      if (follow) pendingSubmit = true;
      else submit();
      return;
    }
    // Alt+Enter is a newline in both CLIs, so it is one here too.
    if (event.key === 'Enter' && event.altKey && !event.ctrlKey && !event.metaKey) {
      event.preventDefault();
      if (!document.execCommand?.('insertText', false, '\n')) textarea.setRangeText('\n', textarea.selectionStart, textarea.selectionEnd, 'end');
      return;
    }
    if (!live() || mode === 'hidden') return;
    const collapsed = textarea.selectionStart === textarea.selectionEnd;
    const send = (name, data, options) => { event.preventDefault(); forward(name, data, options); };
    // Escape then Tab leaves the box, as in code editors; otherwise Tab belongs to the CLI.
    if (event.key === 'Tab' && performance.now() - escapedAt < 3000) { escapedAt = 0; return; }
    const control = cliKey(event, { selection: !collapsed || Boolean(terminal()?.hasSelection()) });
    if (control) return send(control.name, control.data);
    if ((event.key === 'ArrowUp' || event.key === 'ArrowDown') && plain && collapsed && mirroring()) {
      const { caret, total } = caretLines();
      const up = event.key === 'ArrowUp';
      if (up ? caret > 0 : caret < total - 1) return;
      const data = keySequence(up ? 'up' : 'down', { applicationCursor: session.applicationCursor() });
      return send(up ? 'up' : 'down', data, { caret: true });
    }
  });
  textarea.addEventListener('input', () => {
    if (!key) return;
    const clean = cleanDraft(textarea.value);
    if (clean !== textarea.value) {
      const caret = textarea.selectionStart + (clean.length - textarea.value.length);
      textarea.value = clean;
      textarea.setSelectionRange(Math.max(0, caret), Math.max(0, caret));
    }
    claim();
    editedAt = performance.now();
    draftStore.set(key, textarea.value);
    for (const composer of [...composers]) if (composer !== api) composer.synced(key, textarea.value);
    if (!textarea.value) warnedUnsupported = false;
    if (!warnedUnsupported && unsupported(textarea.value, provider)) {
      warnedUnsupported = true;
      announce(name + ' cannot receive emoji through its terminal; they will be left out of this message.');
    }
    if (!composing) push();
    refresh();
    schedule();
  });
  // The message box is the CLI's input: it counts as terminal focus for CLIs that track focus.
  textarea.addEventListener('focus', () => {
    claim();
    if (live()) session.reportFocus(true);
  });
  // Scrolling over the overlaid box scrolls the terminal underneath, as before.
  row.addEventListener('wheel', event => {
    if (mode !== 'overlay' || textarea.scrollHeight > textarea.clientHeight + 1) return;
    const target = terminal()?.element?.querySelector('.xterm-screen') || terminal()?.element;
    if (!target) return;
    event.preventDefault();
    target.dispatchEvent(new WheelEvent('wheel', event));
  }, { passive: false });
  form.addEventListener('submit', event => {
    event.preventDefault();
    submit();
  });
  for (const toggle of toggles) {
    toggle.addEventListener('click', () => {
      const open = keys.hidden;
      showKeys(open);
      try { localStorage.setItem(keysKey, open ? 'open' : 'closed'); } catch {}
    });
  }
  // Keep focus in the editor or terminal while pointer users press key buttons.
  form.addEventListener('pointerdown', event => {
    if (event.target.closest('.composer-keys button')) event.preventDefault();
  });
  form.addEventListener('click', event => {
    const button = event.target.closest('button');
    if (!button || !key) return;
    const action = button.dataset.action;
    if (action === 'direct') { explicitDirect = mode !== 'hidden'; session?.direct(); schedule(); return; }
    if (action === 'bar') { forcedBar = true; schedule(); textarea.focus({ preventScroll: true }); return; }
    if (action === 'back') { leaveDirect(); return; }
    if (!button.dataset.key) return;
    if (!session?.ready()) { announce(name + ' is not connected yet.'); return; }
    const data = keySequence(button.dataset.key, { applicationCursor: session.applicationCursor() });
    if (['overlay', 'float', 'bar'].includes(mode) && button.dataset.key !== 'enter') forward(button.dataset.key, data);
    else session.send(data).catch(error => announce('Key not sent (' + error.message.replace(/[.\s]+$/, '') + ').'));
  });

  function leaveDirect() {
    explicitDirect = false;
    textarea.focus({ preventScroll: true });
    schedule();
  }

  // A plain click on the terminal keeps typing in this box (the CLI still receives the click).
  mount.addEventListener('mouseup', event => {
    if (event.button !== 0 || event.shiftKey || event.altKey || explicitDirect || mode !== 'overlay') return;
    setTimeout(() => { if (!terminal()?.hasSelection() && mode === 'overlay') textarea.focus({ preventScroll: true }); }, 0);
  });
  // While the terminal has focus, keys go to the CLI directly and the editor follows it.
  pane.addEventListener('focusin', event => {
    if (mount.contains(event.target)) {
      pane.dataset.direct = '';
      following = true;
    } else if (event.target === textarea) {
      delete pane.dataset.direct;
      if (following) {
        following = false;
        follow = performance.now() + 250;
      }
      if (explicitDirect) explicitDirect = false;
      schedule();
    }
  });
  pane.addEventListener('focusout', event => {
    if (pane.contains(event.relatedTarget)) return;
    // Focus moved to another part of the page (not merely another window or tab).
    if (event.target === textarea && event.relatedTarget && live()) session.reportFocus(false);
    delete pane.dataset.direct;
    if (following) { following = false; follow = performance.now() + 250; schedule(); }
  });
  new ResizeObserver(schedule).observe(pane);

  function reset() {
    remote = undefined;
    deferred = false;
    broken = false;
    following = false;
    endFollow();
    lastRegion = undefined;
    missingSince = 0;
    seen = false;
    mismatches = 0;
    repairs = 0;
    stableId = '';
  }

  const api = {
    // Show the draft for an agent session; typing works before the driver answers.
    show(nextKey, nextName, nextProvider = '', nextChangeSpeed) {
      name = nextName || 'Agent';
      provider = nextProvider;
      changeSpeed = nextChangeSpeed;
      textarea.setAttribute('aria-label', 'Message to ' + name);
      textarea.placeholder = 'Message ' + name + '…';
      if (nextKey !== key) {
        if (key && owners.get(key) === api) owners.delete(key);
        key = nextKey;
        session = undefined;
        forcedBar = false;
        explicitDirect = false;
        warnedUnsupported = false;
        textarea.value = draftStore.get(key).text;
        if (!showNotice()) announce('');
      }
      reset();
      form.hidden = false;
      pane.dataset.composer = '';
      composers.add(api);
      setMode('bar');
      pane.dataset.composerMode = 'bar';
      sizeBar();
      refresh();
    },
    bind(next) {
      observer?.dispose();
      session = next;
      reset();
      clearTimeout(nudgeTimer);
      boundAt = performance.now();
      failures = next.failures();
      next.focusHeld = () => document.activeElement === textarea;
      observer = next.observe(schedule);
      schedule();
    },
    unbind(previous) {
      if (previous && session !== previous) return;
      observer?.dispose();
      observer = undefined;
      session = undefined;
      reset();
      schedule();
    },
    hide() {
      if (key) draftStore.set(key, textarea.value);
      if (key && owners.get(key) === api) owners.delete(key);
      observer?.dispose();
      observer = undefined;
      key = undefined;
      session = undefined;
      reset();
      clearTimeout(recheck);
      form.hidden = true;
      delete pane.dataset.composer;
      delete pane.dataset.composerMode;
      delete pane.dataset.direct;
      composers.delete(api);
      announce('');
    },
    focus() { (mode === 'hidden' ? chip : textarea).focus({ preventScroll: true }); },
    get element() { return form; },
    get mode() { return mode; },
    // Mirror state for diagnostics and tests (no draft text).
    get diagnostics() { return { composing, readOnly: textarea.readOnly, follow: Boolean(follow), following, steering, mirroring: Boolean(remote), broken, deferred, held: stash.length, owner: owner(), seen }; },
    synced(target, value) {
      if (target !== key) return;
      if (textarea.value !== value) {
        textarea.value = value;
        schedule();
      }
      refresh();
    },
    settled(target, ok) {
      if (target !== key) return;
      refresh();
      if (ok) announce('Sent', true);
    },
    restored(target, text) {
      if (!form.isConnected) { composers.delete(api); return; }
      if (target !== key) return;
      const before = textarea.value;
      const focused = document.activeElement === textarea;
      const start = textarea.selectionStart;
      const end = textarea.selectionEnd;
      textarea.value = draftStore.get(target).text;
      if (focused) {
        const shift = text.length + 1;
        if (before) textarea.setSelectionRange(start + shift, end + shift);
        else textarea.setSelectionRange(textarea.value.length, textarea.value.length);
      }
      refresh();
      showNotice();
      schedule();
    }
  };
  form.composerState = () => api.diagnostics;
  return api;
}
