import { sharedRequest } from './shared-workspace-api.mjs';

function element(tag, className, text) {
  const item = document.createElement(tag);
  if (className) item.className = className;
  if (text) item.textContent = text;
  return item;
}

function button(text, handler, className = 'submissions-db-entry') {
  const item = element('button', className, text);
  item.type = 'button';
  item.addEventListener('click', handler);
  return item;
}

function bytes(value) {
  if (value < 1024) return value + ' B';
  if (value < 1024 ** 2) return (value / 1024).toFixed(1) + ' KB';
  return (value / 1024 ** 2).toFixed(1) + ' MB';
}

const storageDate = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const statusLabels = { submitted: 'Pending review', approved: 'Approved' };

export function connectSubmissionsDatabase({ panel, overview, launch, board }) {
  const path = board + '/submissions-db';
  const folderTree = panel.querySelector('[data-db-tree]');
  const breadcrumb = panel.querySelector('[data-db-path]');
  const files = panel.querySelector('[data-db-files]');
  const status = panel.querySelector('[data-db-status]');
  const summary = panel.querySelector('[data-db-file-summary]');
  const inspector = panel.querySelector('[data-db-inspector]');
  const text = inspector.querySelector('pre');
  const refresh = panel.querySelector('[data-db-refresh]');
  const up = panel.querySelector('[data-db-up]');
  const known = new Map();
  let selected = '';
  let request;
  let preview;

  function get(query, signal) {
    return sharedRequest(path + '?' + new URLSearchParams(query), undefined, signal);
  }

  function download(file) {
    const item = element('a', 'button secondary', 'Download');
    item.href = '/board/shared/api/' + path + '?' + new URLSearchParams({ download: file.path });
    item.download = file.name;
    return item;
  }

  function folderLabel(folder) {
    if (!folder) return 'Submissions';
    const parts = folder.split('/');
    if (parts.length === 1) {
      return known.get('')?.find(item => item.path === folder)?.label ?? folder;
    }
    return { 'flight-a': 'Flight A', 'flight-b': 'Flight B', 'other-files': 'Other files' }[parts.at(-1)] ?? parts.at(-1);
  }

  function folderButton(folder, className) {
    const item = button(folderLabel(folder), () => void openFolder(folder), className);
    if (folder === selected) item.setAttribute('aria-current', 'location');
    return item;
  }

  function updateNavigation() {
    folderTree.replaceChildren(folderButton('', 'submissions-db-entry submissions-db-folder'));
    for (const row of known.get('') ?? []) {
      if (row.type !== 'folder') continue;
      const item = folderButton(row.path, 'submissions-db-entry submissions-db-folder submissions-db-child');
      folderTree.append(item);
      if (selected !== row.path && !selected.startsWith(row.path + '/')) continue;
      for (const entry of known.get(row.path) ?? []) {
        if (entry.type === 'folder') folderTree.append(folderButton(entry.path,
          'submissions-db-entry submissions-db-folder submissions-db-grandchild'));
      }
    }
    breadcrumb.replaceChildren(folderButton(''));
    let current = '';
    for (const item of selected.split('/').filter(Boolean)) {
      current = current ? current + '/' + item : item;
      breadcrumb.append(element('span', 'submissions-db-separator', '/'), folderButton(current));
    }
    up.disabled = !selected;
  }

  function closeFile() {
    preview?.abort();
    inspector.hidden = true;
    summary.replaceChildren();
    text.textContent = '';
  }

  async function showFile(file) {
    closeFile();
    inspector.hidden = false;
    summary.append(element('strong', '', file.name), download(file));
    if (!/\.(json|md)$/.test(file.name)) {
      text.textContent = bytes(file.bytes) + ' · ' + storageDate.format(new Date(file.modified));
      return;
    }
    preview = new AbortController();
    const signal = preview.signal;
    text.textContent = 'Loading file…';
    try {
      const result = await get({ inspect: file.path }, signal);
      if (!signal.aborted) text.textContent = result.text;
    } catch (error) {
      if (!signal.aborted) text.textContent = error.message;
    }
  }

  function render(entries) {
    files.replaceChildren();
    for (const entry of entries) {
      const row = element('tr');
      const first = element('td');
      const isFolder = entry.type === 'folder';
      first.append(button(isFolder ? folderLabel(entry.path) : entry.name,
        () => void (isFolder ? openFolder(entry.path) : showFile(entry)), 'submissions-db-entry ' +
        (isFolder ? 'submissions-db-folder' : 'submissions-db-document')));
      const type = statusLabels[entry.status] ?? (isFolder ? 'Folder' : entry.name.split('.').at(-1).toUpperCase());
      row.append(first, element('td','',type), element('td','',isFolder ? '—' : bytes(entry.bytes)),
        element('td','', isFolder ? '—' : storageDate.format(new Date(entry.modified))));
      files.append(row);
    }
    status.textContent = entries.length ? entries.length + (entries.length === 1 ? ' item' : ' items') : 'This folder is empty.';
  }

  async function openFolder(folder) {
    request?.abort();
    closeFile();
    request = new AbortController();
    const signal = request.signal;
    selected = folder;
    updateNavigation();
    files.replaceChildren();
    refresh.disabled = true;
    status.textContent = 'Loading folder…';
    try {
      const result = await get({ folder }, signal);
      if (signal.aborted) return;
      known.set(folder, result.entries);
      updateNavigation();
      render(result.entries);
    } catch (error) {
      if (!signal.aborted) status.textContent = error.message;
    } finally {
      if (!signal.aborted) refresh.disabled = false;
    }
  }

  refresh.addEventListener('click', () => void openFolder(selected));
  up.addEventListener('click', () => void openFolder(selected.split('/').slice(0, -1).join('/')));
  panel.querySelector('[data-db-close]').addEventListener('click', closeFile);
  const title = panel.querySelector('#submissions-db-title');
  launch.addEventListener('click', () => {
    if (launch.hidden) return;
    overview.hidden = true;
    panel.hidden = false;
    title.focus();
    void openFolder(selected);
  });

  function close() {
    if (panel.hidden) return;
    request?.abort();
    closeFile();
    panel.hidden = true;
    overview.hidden = false;
  }

  panel.querySelector('[data-db-back]').addEventListener('click', () => {
    close();
    launch.focus();
  });

  return {
    close,
    setAvailable(available) {
      launch.hidden = !available;
      if (available) return;
      close();
      known.clear();
      files.replaceChildren();
      folderTree.replaceChildren();
      breadcrumb.replaceChildren();
      status.textContent = '';
      selected = '';
    },
  };
}
