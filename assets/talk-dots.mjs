export const primaryDot = 'primary';

export async function dotRequest(board, dot, action, { data, signal = AbortSignal.timeout(10000) } = {}) {
  const path = ['/board/api/dots', encodeURIComponent(board), dot && encodeURIComponent(dot), action].filter(Boolean).join('/');
  const response = await fetch(path, {
    method: data === undefined ? 'GET' : 'POST', credentials: 'same-origin', signal,
    headers: data === undefined ? {} : { 'Content-Type': 'application/json', 'X-Lambda-Request': '1' },
    body: data === undefined ? undefined : JSON.stringify(data)
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw Object.assign(new Error(result.error || 'Could not reach the Dot manager.'), { status: response.status });
  return result;
}

function node(tag, text = '', className = '') {
  const item = document.createElement(tag);
  item.textContent = text;
  item.className = className;
  return item;
}

function button(label, className, action) {
  const item = node('button', label, className);
  item.type = 'button';
  item.addEventListener('click', action);
  return item;
}

const phase = { queued: 'Queued', running: 'Working', stopping: 'Stopping', failed: 'Needs attention', stopped: 'Stopped' };

export function createDotManager(root, select, report, { singleDot = false, transport = dotRequest } = {}) {
  const sidebar = node('aside', '', 'talk-dot-manager');
  sidebar.setAttribute('aria-label', 'Dot manager');
  const header = node('header', '', 'talk-dot-header');
  const heading = node('h2', 'Dots');
  const personal = transport === dotRequest;
  const add = button('+', 'talk-dot-add', () => {
    if (personal) providerDialog.showModal();
    else void update(null, 'create', {});
  });
  add.setAttribute('aria-label', 'Add Dot');
  add.title = singleDot ? 'This driver supplies one Dot' : 'Add Dot';
  const canFork = !singleDot && transport === dotRequest;
  const fork = button('Fork', 'talk-dot-action talk-dot-fork', () => edit(selected, 'fork'));
  header.append(heading);
  if (canFork) header.append(fork);
  header.append(add);
  const list = node('ul', '', 'talk-dot-list');
  list.setAttribute('aria-label', 'Open Dots');
  const closed = node('details', '', 'talk-dot-closed');
  const closedTitle = node('summary', 'Closed Dots');
  const archive = node('ul', '', 'talk-dot-list');
  closed.append(closedTitle, archive);
  const status = node('p', '', 'talk-dot-status');
  status.setAttribute('role', 'status');
  sidebar.append(header, list, closed, status);
  root.prepend(sidebar);

  const providerDialog = node('dialog', '', 'talk-dot-dialog');
  const providerTitle = node('h2', 'Choose a provider for your new Dot');
  providerTitle.id = 'talk-dot-provider-title';
  providerDialog.setAttribute('aria-labelledby', providerTitle.id);
  const providerActions = node('div', '', 'talk-dot-actions');
  for (const [provider, label] of [['codex', 'Codex'], ['claude', 'Claude']]) {
    providerActions.append(button(label, 'button primary', () => {
      providerDialog.close();
      void update(null, 'create', { provider });
    }));
  }
  providerActions.append(button('Cancel', 'button secondary', () => providerDialog.close()));
  providerDialog.append(providerTitle, providerActions);
  if (personal && !singleDot) root.append(providerDialog);

  const dialog = node('dialog', '', 'talk-dot-dialog');
  const form = node('form');
  const title = node('h2');
  title.id = 'talk-dot-dialog-title';
  dialog.setAttribute('aria-labelledby', title.id);
  const copy = node('p');
  copy.id = 'talk-dot-action-description';
  const label = node('label', 'Name');
  const input = node('input');
  input.name = 'name';
  input.maxLength = 40;
  input.required = true;
  label.append(input);
  const modelFields = node('fieldset', '', 'talk-dot-model-fields');
  const modelField = node('div', '', 'talk-dot-field');
  const modelLabel = node('label', 'Model and account');
  const modelSelect = node('select');
  modelSelect.id = 'talk-dot-model';
  modelLabel.htmlFor = modelSelect.id;
  modelField.append(modelLabel, modelSelect);
  const effortField = node('div', '', 'talk-dot-field');
  const effortLabel = node('label', 'Reasoning effort');
  const effortSelect = node('select');
  effortSelect.id = 'talk-dot-effort';
  effortLabel.htmlFor = effortSelect.id;
  effortField.append(effortLabel, effortSelect);
  modelFields.append(modelField, effortField);
  modelFields.hidden = true;
  const feedback = node('p', '', 'talk-dot-status');
  feedback.setAttribute('role', 'status');
  const footer = node('div', '', 'talk-dot-actions');
  const cancel = button('Cancel', 'button secondary', () => dialog.close());
  const save = node('button', '', 'button primary');
  save.type = 'submit';
  footer.append(cancel, save);
  form.append(title, copy, label, modelFields, feedback, footer);
  dialog.append(form);
  root.append(dialog);

  let board, selected, dots, timer, load, dialogAction, pending, version;
  let available = false;
  let active = false;
  let rendered = '';
  const initial = { id: primaryDot, name: 'Dot', status: 'idle', closed: false };

  function key(id) { return 'lambda-board:talk:selected-dot:' + encodeURIComponent(id); }

  function remembered(id) {
    try { return localStorage.getItem(key(id)); } catch { return null; }
  }

  function choose(id) {
    selected = id;
    if (board && id) {
      try { localStorage.setItem(key(board), id); } catch {}
    }
    const dot = dots?.find(item => item.id === id && !item.closed);
    select(board, dot);
    paint();
  }

  function paint() {
    sidebar.hidden = !board;
    add.disabled = !available || Boolean(pending);
    const source = dots?.find(item => item.id === selected && !item.closed);
    fork.disabled = !available || !source || Boolean(pending);
    fork.title = source ? 'Fork ' + source.name + ' into a new Dot' : 'Choose an open Dot to fork';
    fork.setAttribute('aria-label', source ? 'Fork conversation with ' + source.name : 'Fork current conversation');
    const current = JSON.stringify([dots, selected, available, Boolean(pending)]);
    if (rendered === current) return;
    rendered = current;
    const shown = dots || [];
    list.replaceChildren(...shown.filter(item => !item.closed).map(dot => {
      const li = node('li', '', 'talk-dot-row');
      const chooseDot = button('', 'talk-dot-choice', () => choose(dot.id));
      chooseDot.setAttribute('aria-pressed', String(dot.id === selected));
      const mark = node('span', '', 'talk-dot-mark');
      mark.dataset.phase = dot.status || 'idle';
      mark.setAttribute('aria-hidden','true');
      const name = node('span', dot.name, 'talk-dot-name');
      chooseDot.append(mark, name);
      if (phase[dot.status]) chooseDot.append(node('span', phase[dot.status], 'talk-dot-phase'));
      const settings = node('button', '…', 'talk-dot-settings');
      const settingsLabel = 'Settings for ' + dot.name;
      settings.type = 'button';
      settings.setAttribute('aria-label', settingsLabel);
      settings.title = settingsLabel;
      settings.disabled = !available || Boolean(pending);
      const menu = node('div', '', 'talk-dot-menu');
      menu.popover = 'auto';
      settings.popoverTargetElement = menu;
      menu.addEventListener('beforetoggle', event => {
        if (event.newState !== 'open') return;
        const anchor = settings.getBoundingClientRect();
        const height = canFork ? 142 : transport === dotRequest ? 106 : 76;
        menu.style.left = Math.max(8, anchor.right - 156) + 'px';
        menu.style.top = anchor.bottom + height > window.innerHeight ? 'auto' : anchor.bottom + 4 + 'px';
        menu.style.bottom = anchor.bottom + height > window.innerHeight ? window.innerHeight - anchor.top + 4 + 'px' : 'auto';
      });
      if (transport === dotRequest) menu.append(button('Model and effort', 'talk-dot-menu-option', () => {
        menu.hidePopover();
        void editSettings(dot);
      }));
      if (canFork) menu.append(button('Fork', 'talk-dot-menu-option', () => {
        menu.hidePopover();
        edit(dot.id, 'fork');
      }));
      menu.append(
        button('Rename', 'talk-dot-menu-option', () => { menu.hidePopover(); edit(dot.id, 'rename'); }),
        button('Close', 'talk-dot-menu-option', () => { menu.hidePopover(); edit(dot.id, 'close'); })
      );
      li.append(chooseDot, settings, menu);
      return li;
    }));
    const hiddenDots = shown.filter(item => item.closed);
    closed.hidden = !hiddenDots.length;
    closedTitle.textContent = 'Closed Dots (' + hiddenDots.length + ')';
    archive.replaceChildren(...hiddenDots.map(dot => {
      const li = node('li', '', 'talk-dot-archived');
      const reopen = button('Reopen', 'talk-dot-action', () => void update(dot.id, 'reopen', {}, dot.id));
      reopen.setAttribute('aria-label', 'Reopen ' + dot.name);
      reopen.disabled = !available || Boolean(pending);
      li.append(node('span', dot.name, 'talk-dot-name'), reopen);
      return li;
    }));
  }

  function applySelection(saved, prefer) {
    dots = saved;
    const open = dots.filter(d => !d.closed);
    const id = [prefer, selected, remembered(board), open[0]?.id].find(candidate => open.some(d => d.id === candidate));
    choose(id);
  }

  async function refresh(prefer) {
    const target = board;
    if (!target || load || pending?.action === 'fork') return;
    if (singleDot) {
      applySelection(dots || [initial], primaryDot);
      return;
    }
    const controller = new AbortController();
    const generation = version;
    load = controller;
    try {
      const result = await transport(target, null, null, {
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(8000)])
      });
      if (target !== board || generation !== version || controller.signal.aborted) return;
      if (!Array.isArray(result.dots)) throw new Error('Dot list is unavailable.');
      available = result.editable !== false;
      status.textContent = result.available === false ? 'Your driver currently supports one Dot.' : '';
      applySelection(result.dots, prefer);
    } catch (error) {
      if (target !== board || controller.signal.aborted) return;
      available = false;
      if (!dots) applySelection([initial], primaryDot);
      status.textContent = 'Could not load the Dot manager.';
      paint();
    } finally {
      if (load === controller) load = undefined;
    }
  }

  async function update(dot, action, data, prefer) {
    const target = board;
    if (!target || pending || !available) return;
    const mutation = {};
    pending = mutation;
    load?.abort();
    load = undefined;
    version++;
    paint();
    try {
      const result = await transport(target, dot, action, { data });
      if (target === board && pending === mutation) {
        if (action === 'create' && data.provider && result.provider !== data.provider) {
          throw new Error('Could not confirm the provider for the new Dot.');
        }
        if (action === 'close' && dot === selected) {
          dots = dots.map(item => item.id === dot ? { ...item, closed: true } : item);
          applySelection(dots);
        }
        await refresh(prefer || result.id);
      }
    } catch (error) {
      if (target === board) report(error.message);
    } finally {
      if (pending === mutation) pending = undefined;
      paint();
    }
  }

  function forkName(dot) {
    const used = new Set(dots.map(item => item.name.toLowerCase()));
    for (let index = 1; ; index++) {
      const suffix = index === 1 ? ' (fork)' : ' (fork ' + index + ')';
      const base = dot.name.slice(0, 40 - suffix.length).replace(/[\ud800-\udbff]$/, '').trimEnd();
      const name = base + suffix;
      if (!used.has(name.toLowerCase())) return name;
    }
  }

  function edit(id, action) {
    const dot = dots?.find(item => item.id === id && !item.closed);
    if (!dot) return;
    dialogAction = { board, dot: dot.id, action };
    const forking = action === 'fork';
    const editing = action === 'rename' || forking;
    if (forking) dialogAction.client = crypto.randomUUID();
    title.textContent = forking ? 'Fork ' + dot.name : editing ? 'Rename Dot' : 'Close ' + dot.name + '?';
    copy.textContent = forking
      ? 'The new Dot gets this conversation and model settings on the same Board. It waits for your first message. ' + dot.name + ' keeps its current work.'
      : editing ? '' : 'Closing stops this Dot’s active work and keeps its conversation available to reopen.';
    copy.hidden = editing && !forking;
    if (forking) dialog.setAttribute('aria-describedby', copy.id);
    else dialog.removeAttribute('aria-describedby');
    label.hidden = !editing;
    input.disabled = !editing;
    input.value = forking ? forkName(dot) : editing ? dot.name : '';
    modelFields.hidden = true;
    feedback.textContent = '';
    save.disabled = false;
    save.textContent = forking ? 'Fork Dot' : editing ? 'Save name' : 'Close Dot';
    dialog.showModal();
    if (editing) { input.focus(); input.select(); }
    else cancel.focus();
  }

  function showEfforts(settings, preferred) {
    const model = settings.models.find(item => item.id === modelSelect.value);
    const levels = model?.efforts || [];
    effortSelect.replaceChildren(...levels.map(level => {
      const label = level.label || level.id.replace(/^./, character => character.toUpperCase()).replaceAll('_', ' ');
      const option = new Option(label, level.id);
      option.title = level.description || '';
      return option;
    }));
    if (levels.some(level => level.id === preferred)) effortSelect.value = preferred;
    else if (levels.some(level => level.id === model.default_effort)) effortSelect.value = model.default_effort;
    save.disabled = !effortSelect.value;
  }

  async function editSettings(dot) {
    const current = { board, dot: dot.id, action: 'settings' };
    dialogAction = current;
    dialog.removeAttribute('aria-describedby');
    title.textContent = 'Settings for ' + dot.name;
    copy.textContent = 'Changes apply on the next turn.';
    copy.hidden = false;
    label.hidden = true;
    input.disabled = true;
    modelFields.hidden = false;
    modelFields.disabled = true;
    modelSelect.replaceChildren();
    effortSelect.replaceChildren();
    save.disabled = true;
    save.textContent = 'Save settings';
    feedback.textContent = 'Loading model settings…';
    dialog.showModal();
    try {
      const result = await transport(current.board, current.dot, 'settings');
      if (dialogAction !== current || !dialog.open) return;
      current.models = result.models;
      modelSelect.replaceChildren(...result.models.map(model => new Option(model.label, model.id)));
      if (result.models.some(model => model.id === result.model)) modelSelect.value = result.model;
      showEfforts(current, result.effort);
      modelFields.disabled = !result.models.length;
      feedback.textContent = result.models.length ? '' : 'No models are available on this driver.';
      if (result.models.length) modelSelect.focus();
    } catch (error) {
      if (dialogAction === current && dialog.open) feedback.textContent = error.message;
    }
  }

  modelSelect.addEventListener('change', () => showEfforts(dialogAction, effortSelect.value));

  dialog.addEventListener('cancel', event => { if (cancel.disabled) event.preventDefault(); });

  async function forkDot(current) {
    if (!canFork || !available || pending || !dialog.open || board !== current.board) return;
    if (!input.value.trim()) {
      feedback.textContent = 'Enter a name for the new Dot.';
      input.focus();
      return;
    }
    pending = current;
    load?.abort();
    load = undefined;
    version++;
    feedback.textContent = 'Forking conversation…';
    cancel.disabled = save.disabled = input.disabled = true;
    paint();
    try {
      const result = await transport(board, current.dot, 'fork', {
        data: { name: input.value.trim(), client_id: current.client }, signal: AbortSignal.timeout(40000)
      });
      if (pending !== current || board !== current.board) return;
      if (!result.id || result.id === current.dot) throw new Error('Couldn’t confirm the new Dot. Try again.');
      dialog.close();
      dots = [...dots.filter(item => item.id !== result.id), result];
      applySelection(dots, result.id);
      status.textContent = result.mode === 'transcript'
        ? 'Fork ready with the visible chat history. The original provider session was unavailable.'
        : 'Fork ready. Send a message to start.';
      list.querySelector('[aria-pressed="true"]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    } catch (error) {
      if (pending === current && board === current.board) {
        feedback.textContent = error.name === 'TimeoutError'
          ? 'Couldn’t confirm the fork. Retry here to check without creating a duplicate.'
          : error.message;
      }
    } finally {
      if (pending === current) {
        pending = undefined;
        cancel.disabled = save.disabled = input.disabled = false;
        paint();
        if (dialog.open) input.focus();
      }
    }
  }

  form.addEventListener('submit', async event => {
    event.preventDefault();
    const current = dialogAction;
    const { board: original, dot, action } = current;
    if (action === 'fork') return forkDot(current);
    if (action === 'settings') {
      if (original !== board || save.disabled) return;
      modelFields.disabled = true;
      save.disabled = true;
      feedback.textContent = 'Saving settings…';
      try {
        const result = await transport(original, dot, action, { data: { model: modelSelect.value, effort: effortSelect.value } });
        if (dialogAction !== current || !dialog.open) return;
        const speed = { normal: 'Default', fast: 'Fast' }[result.speed];
        feedback.textContent = 'Saved for the next turn.' + (speed ? ' Speed is now ' + speed + '.' : '');
      } catch (error) {
        if (dialogAction === current && dialog.open) feedback.textContent = error.message;
      } finally {
        if (dialogAction === current && dialog.open) {
          modelFields.disabled = false;
          save.disabled = false;
        }
      }
      return;
    }
    dialog.close();
    if (original === board) void update(dot, action, action === 'rename' ? { name: input.value } : {});
  });

  function setBoard(id) {
    if (id === board) return;
    if (dialog.open) dialog.close();
    if (providerDialog.open) providerDialog.close();
    cancel.disabled = save.disabled = input.disabled = false;
    version = (version || 0) + 1;
    board = id;
    load?.abort();
    load = pending = selected = dots = undefined;
    available = false;
    status.textContent = '';
    paint();
    select(board, undefined);
    if (active || singleDot) void refresh();
  }

  function setActive(value) {
    active = value;
    clearInterval(timer);
    if (value) {
      void refresh();
      if (!singleDot) timer = setInterval(() => { if (!document.hidden && !pending) void refresh(); }, 6000);
    }
  }

  function setPrimaryStatus(status) {
    if (!singleDot || !board || !dots?.length || dots[0].status === status) return;
    dots = [{ ...initial, status: status || 'idle' }];
    paint();
  }

  return { setBoard, setActive, setPrimaryStatus, refresh, close() { clearInterval(timer); load?.abort(); sidebar.remove(); dialog.remove(); providerDialog.remove(); } };
}
