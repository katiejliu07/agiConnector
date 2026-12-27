import { originalBoardRequest, withBoardMode, withoutTaskAcknowledgment } from './task-acknowledgment.mjs';
import { mountAerofyDesign } from './board-web-design.mjs?v=studio-comments';

const $ = id => document.getElementById(id);
const endpoint = '/board/api/web-dev/';
const workflowDivider = '\n\nWebsite request:\n';
export const isDeployCommand = text => text.trim().toLowerCase() === 'deploy live preview';

export function previewLinkUrl(project, selected, page, origin) {
  const historical = selected && (selected.kind === 'source' || selected.id !== project.draft);
  const development = !historical && project.livePreviewUrl;
  if ((!development && !selected) || historical && selected.kind === 'source') return null;
  const saved = selected && project.previewBase + selected.id + '/' + page.href;
  return new URL(development || (historical ? saved : project.openPreviewUrl || saved), origin);
}

export function webDevContext(board, workflow) {
  return '[Lambda Board Web Dev workflow for ' + board + ']\n' +
    'This Board is dedicated to website development. Keep the website and its source isolated to this Board. ' +
    'Use this Board’s local Web Dev workspace and read its AGENTS.md. ' +
    workflow.join(' ') + ' Keep private credentials out of frontend builds. Give delegated workers this board ID and workflow.' +
    workflowDivider;
}

export function withoutWebDevContext(text) {
  if (!text?.startsWith('[Lambda Board Web Dev workflow for ')) return text;
  const marker = text.indexOf(workflowDivider);
  return marker === -1 ? text : text.slice(marker + workflowDivider.length);
}

async function request(board, action, data, signal) {
  const response = await fetch(endpoint + encodeURIComponent(board) + (action ? '/' + action : ''), {
    signal, credentials: 'same-origin', cache: 'no-store',
    ...(data ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) } : {})
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(result.error || 'Web Dev is unavailable.');
  return result;
}

// Extra Dots bypass the main gateway. Refresh their mode when the outbox delivers.
export async function extraDotRequest(board, text, limit) {
  const project = await request(board, null, null, AbortSignal.timeout(2500)).catch(() => null);
  const message = originalBoardRequest(text, withoutWebDevContext);
  if (project?.enabled === false) return withBoardMode(message, false, limit);
  if (project?.enabled === true && Array.isArray(project.workflow) && project.workflow.length) {
    return withBoardMode(webDevContext(board, project.workflow) + message, true, limit);
  }
  // Keep any previously supplied restrictions until the setting can be verified.
  return withBoardMode(withoutTaskAcknowledgment(text), undefined, limit);
}

function element(tag, options = {}) {
  const node = document.createElement(tag);
  if (options.text) node.textContent = options.text;
  if (options.className) node.className = options.className;
  return node;
}

export function createWebDev({ open, openTalk, onError, openIntegrations, transport = request,
  splitTalk = true, openOnSelect = true, canSendDesign = () => true, allowEnable = true }) {
  const root = $('web-preview-view');
  const tab = $('web-dev-tab');
  const frame = $('web-dev-frame');
  const confirm = $('web-dev-focus');
  const publishDialog = $('web-dev-publish-dialog');
  const disableDialog = $('web-dev-disable-dialog');
  const enableTitle = $('web-dev-focus-title');
  const enableSummary = $('web-dev-focus-summary');
  const initialEnableTitle = enableTitle.textContent;
  const initialEnableSummary = enableSummary.textContent;
  const sharedToggle = $('shared-web-dev-toggle');
  const connection = $('web-dev-connections');
  const history = $('web-dev-history');
  const form = $('web-dev-supabase-form');
  const viewport = $('web-dev-viewport');
  const message = $('web-dev-status');
  const prompt = $('web-dev-start');
  const historyList = $('web-dev-history-list');
  const publishLog = $('web-dev-published-list');
  const restore = $('web-dev-restore');
  const publish = $('web-dev-publish');
  const terminalPolicy = $('web-dev-terminal-policy');
  const pagesSelect = $('web-dev-page');
  const previewAs = $('web-dev-preview-as');
  let role = 'guest';
  const rootPage = {path:'/',href:''};
  let page = rootPage, pageOptions;
  const previewLink = $('web-dev-open-preview');
  $('web-dev-connections-open').hidden = Boolean(openIntegrations);
  const previewAccess = $('web-dev-preview-access');
  const sharingChoices = [...previewAccess.querySelectorAll('[data-visibility]')];
  let board, project, load, loading, timer, selected, displayed, displayedUrl;
  let busy = false;
  let active = false;
  let autoOpen = false;
  const design = mountAerofyDesign({ root, tab, frame, status: showNotice, onChange: render, canSendDesign });

  function showNotice(text = '') { message.textContent = text; }

  function applyFrame() {
    if (!active && design.isEditing() && displayedUrl) {
      frame.hidden = true;
      prompt.hidden = true;
      return;
    }
    const historical = Boolean(selected && (selected.kind === 'source' || selected.id !== project?.draft));
    const live = Boolean(active && project?.livePreviewUrl && !historical && !design.isEditing());
    const revision = active && selected?.kind !== 'source' && selected?.id;
    let url;
    if (live && project.livePreviewEmbedUrl && !project.restorePending) {
      const entry = new URL(project.livePreviewEmbedUrl, location.origin);
      if (entry.origin === location.origin && entry.pathname.startsWith('/board/shared/preview/live/')) url = entry.href;
    } else if (!live && revision) {
      const editor = design.homepageEditor();
      const address = new URL(project.previewBase + (editor || revision + '/' + page.href), location.origin);
      if (!editor && selected.demoAuth && role !== 'guest') address.searchParams.set('lambda-preview-as', role);
      url = address.pathname + address.search + address.hash;
    }
    frame.setAttribute('sandbox', live && url ? 'allow-scripts allow-forms allow-same-origin' : 'allow-scripts allow-forms');
    frame.hidden = !url;
    prompt.hidden = Boolean(url);
    if (displayedUrl !== url) {
      displayedUrl = url;
      if (url) frame.setAttribute('src', url);
      else frame.removeAttribute('src');
    }
  }

  function renderPages(build) {
    const routes = (build?.pages || []).filter(route =>
      !(design.matches(board) && route.path === '/design-studio') &&
      typeof route.path === 'string' && /^\/(?:[\w-]+\/)*[\w-]*$/.test(route.path) &&
      typeof route.href === 'string' &&
      /^(?:#\/(?:[\w-]+\/)*[\w-]*|(?:[\w-]+\/)*[\w-]*(?:\.html)?)$/i.test(route.href));
    if (!routes.some(route => route.path === '/')) routes.unshift(rootPage);
    page = routes.find(route => route.path === page.path) || rootPage;
    pagesSelect.hidden = !build;
    previewAs.hidden = !build?.demoAuth;
    previewAs.value = role;
    const next = JSON.stringify(routes);
    if (next !== pageOptions) {
      pageOptions = next;
      pagesSelect.replaceChildren(...routes.map(route=>new Option(route.path,route.path)));
    }
    design.update({ board, available:Boolean(build), picked:page.path, visible:active });
    pagesSelect.value = page.path;
    pagesSelect.onchange = () => {
      page = routes.find(route=>route.path===pagesSelect.value) || rootPage;
      render();
    };
  }

  function render() {
    const enabled = Boolean(project?.enabled);
    terminalPolicy.hidden = !enabled;
    enableTitle.textContent = project?.configured ? 'Re-enable Web Dev for this board?' : initialEnableTitle;
    enableSummary.textContent = project?.configured
      ? 'Open the saved Live Preview and resume the website workflow for this board.'
      : initialEnableSummary;
    sharedToggle.hidden = !openIntegrations || project?.canConfigure !== true;
    sharedToggle.disabled = busy;
    sharedToggle.textContent = enabled ? 'Disable Web Dev' : 'Enable Web Dev';
    if (openIntegrations && project?.configured) {
      $('shared-open-preview').hidden = !enabled;
      $('shared-preview-access').hidden = !enabled;
    }
    tab.textContent = enabled ? (design.matches(board) ? 'Web Design' : 'Web Preview') : 'Web Dev';
    tab.dataset.enabled = String(enabled);
    if (!enabled) {
      selected = null;
      restore.hidden = true;
      publish.hidden = false;
      publish.disabled = true;
      previewLink.hidden = true;
      previewAccess.hidden = true;
      renderPages(null);
      applyFrame();
      return;
    }
    const previous = displayed;
    displayed = project.draft;
    if (!selected || selected.kind !== 'source' && selected.id === previous) selected = project.builds.find(item => item.id === project.draft);
    else if (selected.kind === 'source') {
      selected = project.checkpoints?.find(item => item.id === selected.id);
      if (selected) selected = { ...selected, kind: 'source' };
    } else selected = project.builds.find(item => item.id === selected.id);
    renderPages(selected);
    const historical = Boolean(selected && (selected.kind === 'source' || selected.id !== displayed));
    restore.hidden = !historical || project.canRestore === false;
    restore.disabled = busy || project.restorePending;
    publish.hidden = historical;
    publish.disabled = busy || project.canPublish === false || project.publishPending ||
      project.restorePending || (!project.publishWorkspace && (!displayed || !project.publishedNative && project.published === displayed));
    publish.textContent = project.publishPending ? 'Publishing…' : !project.publishWorkspace && !project.publishedNative && displayed && project.published === displayed ? 'Published' : 'Publish';
    const address = previewLinkUrl(project, selected, page, location.origin);
    previewLink.hidden = !address;
    $('web-dev-no-build').hidden = Boolean(address);
    if (address) {
      previewLink.href = address.href;
      previewLink.title = address.href;
      previewLink.setAttribute('aria-label', historical ? 'Open selected preview in a new tab' : 'Open Live Preview in a new tab');
      $('web-dev-url-text').textContent = historical ? 'Selected preview' : 'Live Preview';
    }
    previewAccess.hidden = !project.sharing;
    for (const choice of sharingChoices) {
      choice.disabled = busy || project.canChangeSharing === false;
      choice.setAttribute('aria-pressed', String(choice.dataset.visibility === project.sharing));
    }

    if (history.open) renderHistory();
    if (connection.open) $('web-dev-connection-summary').textContent = project.supabase ?
      'Connected to ' + new URL(project.supabase.url).hostname : 'No Supabase project connected';
    applyFrame();
  }

  function renderHistory() {
    const time = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
    const historyItems = [...(project?.checkpoints || []).map(item => ({ ...item, kind: 'source' })), ...(project?.builds || [])]
      .sort((a, b) => b.created_at - a.created_at);
    historyList.replaceChildren(...historyItems.map(item => {
      const group = element('li', { className: 'web-dev-release' });
      const button = element('button', { text: item.label, className: 'web-dev-release-button' });
      button.type = 'button';
      button.setAttribute('aria-pressed', String(item.id === selected?.id));
      const detail = element('span', {
        text: time.format(item.created_at) + ' · ' + item.files + ' files' + (item.kind === 'source' ? ' · Source checkpoint' : '') + (item.id === project.draft ? ' · Live Preview' : '')
      });
      button.append(detail);
      button.addEventListener('click', () => {
        selected = item;
        history.close();
        render();
      });
      group.append(button);
      return group;
    }));
    $('web-dev-no-history').hidden = Boolean(historyItems.length);
    publishLog.replaceChildren(...(project?.publications || []).map(item => {
      const release = project.builds.find(build => build.id === item.build);
      return element('li', { text: 'v' + item.version + ' · ' + (release?.label || 'Website build') + ' · ' + time.format(item.published_at) });
    }));
    $('web-dev-published-heading').hidden = !project?.publications.length;
  }

  function refresh() {
    const key = board;
    if (load) return loading;
    if (!key || document.hidden || busy) return;
    loading = fetchProject(key);
    return loading;
  }

  async function fetchProject(key) {
    const controller = new AbortController();
    load = controller;
    try {
      const result = await transport(key, null, null, controller.signal);
      if (key !== board || controller.signal.aborted) return;
      if (busy) return;
      const wasPublishing = project?.publishPending;
      const wasEnabled = project?.enabled;
      const previousFault = project?.previewFault || '';
      project = result;
      render();
      if (active && wasEnabled && !project.enabled) openTalk();
      if ((project.previewFault || '') !== previousFault) {
        showNotice(project.previewFault || 'Editable preview recovered.');
        if (displayedUrl) frame.src = displayedUrl;
      }
      if (wasPublishing && !project.publishPending) showNotice(project.publishError || 'Published to the live website.');
      if (autoOpen && project.enabled) open();
      autoOpen = false;
      return true;
    } catch (error) {
      if (!controller.signal.aborted && key === board && active) showNotice(error.message);
    } finally {
      if (load === controller) load = loading = undefined;
    }
  }

  function selectBoard(record) {
    if ((record.site ? record.id : null) === board) return;
    if (active) openTalk();
    board = record.site ? record.id : null;
    load?.abort();
    load = project = selected = displayed = undefined;
    page = rootPage;
    role = 'guest';
    autoOpen = Boolean(board && openOnSelect);
    for (const dialog of [confirm, history, connection, publishDialog, disableDialog]) if (dialog.open) dialog.close();
    tab.disabled = !board || !allowEnable;
    render();
    showNotice();
    void refresh();
  }

  function choose() {
    if (!board) return;
    autoOpen = false;
    if (project?.enabled) open();
    else if (openIntegrations) openIntegrations();
    else if (!confirm.open) confirm.showModal();
  }

  async function change(action, input, after) {
    const key = board;
    if (!key || busy) return;
    load?.abort();
    load = undefined;
    busy = true;
    root.setAttribute('aria-busy','true');
    showNotice();
    render();
    try {
      const next = await transport(key, action, input);
      if (board !== key) return;
      project = next;
      render();
      after?.();
      return true;
    } catch (error) {
      if (board === key) { showNotice(error.message); onError?.(error.message); }
      return false;
    } finally {
      busy = false;
      root.removeAttribute('aria-busy');
      render();
      if (key !== board) void refresh();
    }
  }

  $('web-dev-enable').addEventListener('click', () => {
    confirm.close();
    void change('enable', { confirmed: true }, open);
  });
  $('web-dev-disable-open').addEventListener('click', () => {
    connection.close();
    disableDialog.showModal();
  });
  sharedToggle.addEventListener('click', () => {
    if (project?.enabled) disableDialog.showModal();
    else confirm.showModal();
  });
  $('web-dev-disable').addEventListener('click', () => {
    disableDialog.close();
    void change('disable', { confirmed: true }, () => {
      if (active) openTalk();
      onError?.('Web Dev is disabled. Saved builds are available when you enable it again.');
    });
  });
  $('web-dev-history-open').addEventListener('click', () => {
    renderHistory();
    history.showModal();
    void refresh();
  });
  $('web-dev-connections-open').addEventListener('click', () => {
    if (!project?.enabled) return;
    if (openIntegrations) return openIntegrations();
    form.elements.url.value = project.supabase?.url || '';
    form.elements.key.value = '';
    $('web-dev-disconnect').hidden = !project.supabase;
    connection.showModal();
    render();
  });
  previewAccess.addEventListener('click', event => {
    const choice = event.target.closest('[data-visibility]');
    if (!choice || choice.disabled || choice.dataset.visibility === project?.sharing) return;
    void change('sharing', { visibility: choice.dataset.visibility });
  });
  form.addEventListener('submit', event => {
    event.preventDefault();
    const data = new FormData(form);
    connection.close();
    void change('supabase', { url: data.get('url'), publishableKey: data.get('key') }, () => {
      showNotice('Supabase saved. New builds will include this connection.');
    });
    form.reset();
  });
  $('web-dev-disconnect').addEventListener('click', () => {
    connection.close();
    void change('supabase', { disconnect: true }, () => showNotice('Supabase disconnected for future builds.'));
  });
  restore.addEventListener('click', () => {
    if (!selected || selected.kind !== 'source' && selected.id === displayed || project.canRestore === false) return;
    const input = selected.kind === 'source' ? { checkpoint: selected.id } : { id: selected.id };
    void change('restore', { ...input, expectedDraft: displayed ?? null }, () => {
      selected = null;
      showNotice(project.restorePending ? 'Restoring the Aerofy workspace...' : 'Restored to Live Preview.');
    });
  });
  publish.addEventListener('click', () => {
    if (publish.disabled || (selected && selected.id !== displayed) || (!project.publishWorkspace && !selected)) return;
    const native=project.workspaceMode==='git-source' && project.publishWorkspace;
    $('web-dev-publish-label').textContent = native ? 'Aerofy Git revision '+project.gitRevision.slice(0,7)
      : project.publishWorkspace ? 'Current Aerofy workspace' : selected.label;
    const destination = $('web-dev-publish-destination');
    destination.hidden = !project.publicUrl;
    if (project.publicUrl) {
      destination.href = project.publicUrl;
      destination.textContent = project.publicUrl;
    }
    const confirm=$('web-dev-confirm-publish');
    confirm.dataset.build = selected?.id ?? '';
    confirm.dataset.revision = native ? project.gitRevision : '';
    publishDialog.showModal();
  });
  $('web-dev-confirm-publish').addEventListener('click', event => {
    const {build,revision} = event.currentTarget.dataset;
    publishDialog.close();
    void publishActive(build,revision);
  });
  function publishActive(id,revision) {
    return change('publish', revision ? { workspace:true,revision } : project.publishWorkspace ? { workspace: true } : { id }, () =>
      showNotice(project.publishPending ? 'Deploying to the live website…' : 'Published to the live website.'));
  }

  async function publishFromTalk(id, text) {
    if (id !== board || !isDeployCommand(text)) return null;
    if (busy) return false;
    if (!await refresh()) {
      onError?.('Could not check the active Live Preview. Try the Talk command again.');
      return false;
    }
    if (id !== board || !project?.enabled) return null;
    if (project.workspaceMode==='git-source' && project.publishWorkspace) {
      onError?.('Use the Publish button to confirm the Aerofy Git revision.');
      return false;
    }
    if ((!project.publishWorkspace && !project.draft) || project.publishPending) {
      onError?.(project.publishPending ? 'Live Preview is already publishing.' : 'Save a Live Preview build before publishing.');
      return false;
    }
    if (!project.publishWorkspace && !project.publishedNative && project.draft === project.published) {
      onError?.('This Live Preview is already published.');
      return true;
    }
    selected = project.builds.find(item => item.id === project.draft);
    open();
    return publishActive(project.draft);
  }
  previewAs.addEventListener('change', () => {
    role = previewAs.value;
    applyFrame();
  });
  $('web-dev-reload').addEventListener('click', () => {
    if (displayedUrl) frame.src = displayedUrl;
    void refresh();
  });
  $('web-dev-sizes').addEventListener('click', event => {
    const button = event.target.closest('button[data-size]');
    if (!button) return;
    viewport.dataset.size = button.dataset.size;
    for (const child of $('web-dev-sizes').querySelectorAll('button')) child.setAttribute('aria-pressed', String(child === button));
  });

  window.addEventListener('board:viewchange', event => {
    active = event.detail.view === root.id;
    design.setVisible(active);
    document.body.classList.toggle('web-dev-active', active && splitTalk);
    applyFrame();
    clearInterval(timer);
    if (board) {
      void refresh();
      if (active) timer = setInterval(refresh, 2400);
    }
  });
  window.addEventListener('focus', refresh);

  return { selectBoard, choose, publishFromTalk,
    isEnabled: id => id === board && Boolean(project?.enabled),
    workflow: id => id === board && project?.enabled && project.workflow ? webDevContext(id, project.workflow) : ''
  };
}
