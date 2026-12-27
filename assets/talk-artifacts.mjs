import { fileDownloadUrl, filePreviewUrl } from './board-files.mjs';

const MAX_FILE_BYTES = 25 * 1024 * 1024;
const MAX_PREVIEW_JSON_BYTES = 4 * 1024 * 1024;
const MAX_SELECTION_LENGTH = 4000;
const RASTER_MIMES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
const FILE_LABELS = {
  image: 'Image', pdf: 'PDF', text: 'Text', csv: 'CSV', json: 'JSON',
  html: 'HTML', markdown: 'Markdown', latex: 'LaTeX', binary: 'File',
};
const STYLESHEET = new URL('./talk-artifacts.css', import.meta.url).href;

let activeViewer;
let pdfLibraryPromise;
let preferredWidth;

function element(tag, className = '', text = '') {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

function button(label, className = 'talk-artifact-control') {
  const control = element('button', className, label);
  control.type = 'button';
  return control;
}

function ensureStyles() {
  if ([...document.querySelectorAll('link[rel="stylesheet"]')].some(link => link.href === STYLESHEET)) return;
  const link = element('link');
  link.rel = 'stylesheet';
  link.href = STYLESHEET;
  document.head.append(link);
}

function fileName(file) {
  return typeof file?.name === 'string' && file.name.trim() ? file.name : 'Attachment';
}

function mediaType(value) {
  return typeof value === 'string' ? value.split(';')[0].trim().toLowerCase() : '';
}

function fileKind(file, kind = file?.kind) {
  const name = fileName(file);
  const mime = mediaType(file?.mime);
  if (kind === 'text' || !kind) {
    if (/\.(?:md|mdown|markdown)$/i.test(name) || mime === 'text/markdown') return 'markdown';
    if (/\.(?:tex|latex)$/i.test(name) || mime === 'application/x-latex' || mime === 'text/x-tex') return 'latex';
  }
  if (Object.hasOwn(FILE_LABELS, kind)) return kind;
  if (RASTER_MIMES.has(mime)) return 'image';
  if (mime === 'application/pdf') return 'pdf';
  return 'binary';
}

function fileDescription(file) {
  const kind = FILE_LABELS[fileKind(file)];
  if (!Number.isSafeInteger(file?.size) || file.size < 0) return kind;
  const bytes = file.size;
  const size = bytes < 1024
    ? `${bytes} B`
    : bytes < 1024 * 1024
      ? `${(bytes / 1024).toLocaleString(undefined, { maximumFractionDigits: 1 })} KB`
      : `${(bytes / (1024 * 1024)).toLocaleString(undefined, { maximumFractionDigits: 1 })} MB`;
  return `${kind} · ${size}`;
}

function fileScope(file, boardOption) {
  const boardId = typeof boardOption === 'function' ? boardOption() : boardOption;
  if (typeof boardId !== 'string' || !/^[\w-]{1,80}$/.test(boardId)) return null;
  if (typeof file?.id !== 'string' || !/^[a-f0-9]{32}$/.test(file.id)) return null;
  const shared = file.url === fileDownloadUrl(boardId, file.id, true);
  return {
    boardId,
    download: fileDownloadUrl(boardId, file.id, shared),
    preview: filePreviewUrl(boardId, file.id, shared),
  };
}

function downloadLink(file, scope, label = 'Download file') {
  const link = element('a', 'talk-artifact-control', label);
  link.href = scope.download;
  link.download = fileName(file);
  return link;
}

export function artifactCard(file, options = {}) {
  ensureStyles();
  const scope = fileScope(file, options.boardId);
  const kind = fileKind(file);
  const card = element('div', 'talk-artifact-card');
  const name = element('bdi', 'talk-artifact-name', fileName(file));
  const description = element('span', 'talk-artifact-meta', fileDescription(file));
  const content = element('div', 'talk-artifact-card-details');
  content.append(name, description);

  if (!scope) {
    card.append(content);
    return card;
  }

  const open = button('', 'talk-artifact-card-open');
  open.setAttribute('aria-label', `Open ${fileName(file)}`);
  if (kind === 'image' && RASTER_MIMES.has(mediaType(file?.mime))) {
    const thumbnail = element('img', 'talk-artifact-thumbnail');
    thumbnail.alt = '';
    thumbnail.loading = 'lazy';
    thumbnail.decoding = 'async';
    thumbnail.addEventListener('error', () => thumbnail.remove(), { once: true });
    thumbnail.src = scope.preview;
    open.append(thumbnail);
    card.classList.add('talk-artifact-card-image');
  }
  open.append(content);
  open.addEventListener('click', () => {
    const opts = { boardId: scope.boardId, onAsk: options.onAsk, trigger: open };
    (options.onOpen ?? openArtifact)(file, opts);
  });
  const download = downloadLink(file, scope, 'Download');
  download.setAttribute('aria-label', `Download ${fileName(file)}`);
  card.append(open, download);
  return card;
}

export function closeArtifact() {
  activeViewer?.close();
}

export function openArtifact(file, { boardId, onAsk, trigger = document.activeElement } = {}) {
  ensureStyles();
  if (activeViewer?.dialog.contains(trigger)) trigger = activeViewer.trigger;
  activeViewer?.close(false);

  const scope = fileScope(file, boardId);
  const dialog = element('dialog', 'talk-artifact-dialog');
  dialog.setAttribute('aria-labelledby', 'talk-artifact-title');
  const head = element('header', 'talk-artifact-head');
  const heading = element('div', 'talk-artifact-heading');
  const title = element('h2');
  title.id = 'talk-artifact-title';
  title.append(element('bdi', '', fileName(file)));
  heading.append(title, element('p', 'talk-artifact-meta', fileDescription(file)));
  const close = button('Close');
  close.autofocus = true;
  close.setAttribute('aria-label', 'Close file preview');
  head.append(heading, close);

  const toolbar = element('div', 'talk-artifact-toolbar');
  const modes = element('div', 'talk-artifact-actions talk-artifact-modes');
  modes.hidden = true;
  modes.setAttribute('role', 'group');
  modes.setAttribute('aria-label', 'File view');
  const actions = element('div', 'talk-artifact-actions');
  if (scope) actions.append(downloadLink(file, scope));
  const ask = scope && typeof onAsk === 'function' ? button('Ask Dot', 'talk-artifact-control talk-artifact-ask') : null;
  if (ask) actions.append(ask);
  if (scope) toolbar.append(modes, actions);

  const body = element('div', 'talk-artifact-body');
  body.id = 'talk-artifact-content';
  const status = element('p', 'talk-artifact-status', scope ? 'Loading preview…' : 'This file is unavailable on this board.');
  status.setAttribute('role', 'status');
  body.append(status);
  dialog.append(head);
  if (scope) dialog.append(toolbar);
  dialog.append(body);

  const controller = new AbortController();
  const { signal } = controller;
  const viewer = {
    dialog, body, modes, status, signal, trigger,
    selectionFrame: null,
    selection: '',
    updateSelection() {
      const selection = viewer.selectionFrame?.contentWindow?.getSelection() ?? document.getSelection();
      const root = viewer.selectionFrame?.contentDocument?.body ?? body;
      const range = selection?.rangeCount ? selection.getRangeAt(0) : null;
      const selected = range && root.contains(range.startContainer) && root.contains(range.endContainer)
        ? selection.toString()
        : '';
      viewer.selection = selected.trim() ? selected.slice(0, MAX_SELECTION_LENGTH) : '';
      if (ask) ask.textContent = viewer.selection ? 'Ask Dot about selection' : 'Ask Dot';
    },
    close(restoreFocus = true) {
      if (activeViewer !== viewer) return;
      activeViewer = null;
      controller.abort();
      if (dialog.open) dialog.close();
      dialog.remove();
      if (restoreFocus && trigger?.isConnected) trigger.focus({ preventScroll: true });
    },
  };
  activeViewer = viewer;
  close.addEventListener('click', () => viewer.close(), { signal });
  dialog.addEventListener('cancel', event => {
    event.preventDefault();
    viewer.close();
  }, { signal });
  dialog.addEventListener('close', () => viewer.close(), { signal });
  document.addEventListener('selectionchange', viewer.updateSelection, { signal });
  ask?.addEventListener('pointerdown', event => {
    if (event.pointerType === 'mouse' && viewer.selection) {
      event.preventDefault();
      ask.focus({ preventScroll: true });
    }
  }, { signal });
  ask?.addEventListener('click', () => {
    const selection = viewer.selection;
    viewer.close();
    onAsk({ file, selection });
  }, { signal });

  addResizer(dialog, signal);
  document.body.append(dialog);
  dialog.showModal();
  close.focus();
  if (scope) {
    loadPreview(file, scope, viewer).catch(error => {
      if (!signal.aborted) {
        if (error.status === 401 || error.status === 403) status.textContent = 'Sign in to preview this file.';
        else if (error.status === 404) status.textContent = 'This file is unavailable on this board.';
        else status.textContent = 'This preview could not be opened. You can download the file.';
      }
    });
  }
  return dialog;
}

function addResizer(dialog, signal) {
  const handle = element('div', 'talk-artifact-resizer');
  handle.tabIndex = 0;
  handle.setAttribute('role', 'separator');
  handle.setAttribute('aria-label', 'File preview width');
  handle.setAttribute('aria-orientation', 'vertical');
  handle.setAttribute('aria-controls', 'talk-artifact-content');
  dialog.append(handle);

  const minimum = 340;
  const maximum = () => Math.max(minimum, Math.min(1160, window.innerWidth - 48));
  const setWidth = value => {
    const width = Math.round(Math.max(minimum, Math.min(maximum(), value)));
    dialog.style.setProperty('--talk-artifact-width', `${width}px`);
    handle.setAttribute('aria-valuemin', String(minimum));
    handle.setAttribute('aria-valuemax', String(maximum()));
    handle.setAttribute('aria-valuenow', String(width));
    handle.setAttribute('aria-valuetext', `${width} pixels`);
    return width;
  };
  const refreshWidth = () => setWidth(preferredWidth ?? Math.max(500, window.innerWidth * 0.46));
  refreshWidth();
  window.addEventListener('resize', refreshWidth, { signal });
  handle.addEventListener('keydown', event => {
    const width = dialog.offsetWidth;
    const value = {
      ArrowLeft: width + 24, ArrowRight: width - 24, Home: minimum, End: maximum(),
    }[event.key];
    if (value === undefined) return;
    event.preventDefault();
    preferredWidth = setWidth(value);
  }, { signal });
  let drag;
  handle.addEventListener('pointerdown', event => {
    if (!event.isPrimary || event.button !== 0) return;
    drag = { x: event.clientX, width: dialog.offsetWidth };
    handle.setPointerCapture(event.pointerId);
    handle.focus();
    event.preventDefault();
  }, { signal });
  handle.addEventListener('pointermove', event => {
    if (drag && handle.hasPointerCapture(event.pointerId)) {
      preferredWidth = setWidth(drag.width + drag.x - event.clientX);
    }
  }, { signal });
  handle.addEventListener('lostpointercapture', () => { drag = null; }, { signal });
}

async function readBytes(response, limit) {
  if (Number(response.headers.get('Content-Length')) > limit) throw new Error('Preview exceeds the size limit.');
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) throw new Error('Preview exceeds the size limit.');
      chunks.push(value);
    }
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

async function loadPreview(file, scope, viewer) {
  const { body, status, signal } = viewer;
  const deadline = AbortSignal.timeout(60000);
  const request = AbortSignal.any([signal, deadline]);
  const response = await fetch(scope.preview, {
    credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal: request,
  });
  if (!response.ok) throw Object.assign(new Error('Preview request failed.'), { status: response.status });
  const mime = mediaType(response.headers.get('Content-Type'));

  if (mime === 'application/pdf') {
    const bytes = await readBytes(response, MAX_FILE_BYTES);
    if (!signal.aborted) await renderPdf(bytes, file, viewer, request);
    return;
  }
  if (RASTER_MIMES.has(mime)) {
    const bytes = await readBytes(response, MAX_FILE_BYTES);
    if (signal.aborted) return;
    const url = URL.createObjectURL(new Blob([bytes], { type: mime }));
    signal.addEventListener('abort', () => URL.revokeObjectURL(url), { once: true });
    const image = element('img', 'talk-artifact-image');
    image.alt = fileName(file);
    image.src = url;
    try {
      await image.decode();
    } catch (error) {
      URL.revokeObjectURL(url);
      throw error;
    }
    if (!signal.aborted) body.replaceChildren(image);
    return;
  }
  if (mime !== 'application/json') {
    await response.body?.cancel();
    status.textContent = 'Download this file to open it.';
    return;
  }

  const bytes = await readBytes(response, MAX_PREVIEW_JSON_BYTES);
  if (signal.aborted) return;
  const preview = JSON.parse(new TextDecoder().decode(bytes));
  await renderDocument(file, preview, viewer, scope);
}

function codeText(text) {
  const source = element('pre', 'talk-artifact-source', text);
  source.tabIndex = 0;
  return source;
}

function csvTable(rows) {
  if (!Array.isArray(rows) || !rows[0]?.length) return element('p', 'talk-artifact-status', 'This table is empty.');
  const wrapper = element('div', 'talk-artifact-table-wrap');
  wrapper.tabIndex = 0;
  wrapper.setAttribute('role', 'region');
  wrapper.setAttribute('aria-label', 'CSV table');
  const table = element('table', 'talk-artifact-table');
  const headings = table.createTHead().insertRow();
  for (const value of rows[0]) {
    const cell = element('th', '', String(value));
    cell.scope = 'col';
    headings.append(cell);
  }
  const data = table.createTBody();
  for (const values of rows.slice(1)) {
    const row = data.insertRow();
    for (const value of values) row.insertCell().textContent = String(value);
  }
  wrapper.append(table);
  return wrapper;
}

function jsonDisplay(text) {
  try {
    return JSON.stringify(JSON.parse(text), null, 2);
  } catch {
    return text;
  }
}

function latexDisplay(text) {
  // A .tex preview renders its math. Full document layout requires a TeX engine.
  const documentBody = /\\begin\{document\}([\s\S]*?)\\end\{document\}/.exec(text)?.[1];
  const body = (documentBody ?? text).trim();
  const hasMathDelimiters = /\$|\\[([]|\\begin\{/.test(body);
  if (documentBody !== undefined || hasMathDelimiters) return body;
  return `$$\n${body}\n$$`;
}

async function renderDocument(file, preview, viewer, scope) {
  const { body, modes, status, signal } = viewer;
  const kind = fileKind(file, preview.kind);
  const text = typeof preview.text === 'string' ? preview.text : '';
  if (typeof preview.text !== 'string') {
    status.textContent = 'Download this file to open it.';
    return;
  }

  let display;
  let formatUnavailable = false;
  if (kind === 'csv' && Array.isArray(preview.rows)) display = csvTable(preview.rows);
  if (kind === 'json') display = codeText(jsonDisplay(text));
  if (kind === 'html') display = htmlFrame(text);
  if (kind === 'markdown' || kind === 'latex') {
    try {
      const { renderRichText } = await import('./talk-rich-text.mjs');
      display = renderRichText(kind === 'latex' ? latexDisplay(text) : text, { previewOnly: true });
      display.classList.add('talk-artifact-document');
    } catch {
      formatUnavailable = true;
    }
  }
  if (signal.aborted) return;

  const source = text ? codeText(text) : element('p', 'talk-artifact-status', 'This file is empty.');
  const notice = preview.truncated
    ? element('p', 'talk-artifact-notice', 'Partial preview. Download the complete file.')
    : null;
  const fallback = formatUnavailable
    ? element('p', 'talk-artifact-notice', 'Formatted preview unavailable. Showing the source.')
    : null;
  if (!display || !text) {
    body.replaceChildren(...[notice, fallback, text ? display ?? source : source].filter(Boolean));
    return;
  }

  const showDisplay = button('Preview');
  const showSource = button('Source');
  const runInteractive = kind === 'html' ? button('Run interactive') : null;
  let mode;
  modes.hidden = false;
  modes.append(showDisplay, showSource);
  if (runInteractive) modes.append(runInteractive);
  const show = nextMode => {
    if (nextMode === mode) return;
    mode = nextMode;
    showDisplay.setAttribute('aria-pressed', String(mode === 'preview'));
    showSource.setAttribute('aria-pressed', String(mode === 'source'));
    runInteractive?.setAttribute('aria-pressed', String(mode === 'interactive'));
    viewer.selectionFrame = mode === 'preview' && kind === 'html' ? display : null;
    if (mode === 'interactive') {
      // Use the authenticated HTML response so its sandbox and network CSP
      // apply to the uploaded scripts. The opaque frame has no host bridge.
      const frame = element('iframe', 'talk-artifact-html');
      frame.title = 'Interactive HTML preview';
      frame.setAttribute('sandbox', 'allow-scripts');
      frame.referrerPolicy = 'no-referrer';
      frame.src = scope.preview.replace(/\/preview$/, '/render');
      body.replaceChildren(frame);
    } else {
      body.replaceChildren(...[notice, mode === 'source' ? source : display].filter(Boolean));
    }
    body.scrollTop = 0;
    viewer.updateSelection();
  };
  showDisplay.addEventListener('click', () => show('preview'), { signal });
  showSource.addEventListener('click', () => show('source'), { signal });
  runInteractive?.addEventListener('click', () => show('interactive'), { signal });
  if (kind === 'html') {
    display.addEventListener('load', () => {
      const frameDocument = display.contentDocument;
      frameDocument?.addEventListener('selectionchange', viewer.updateSelection, { signal });
      frameDocument?.addEventListener('keydown', event => {
        if (event.key === 'Escape') viewer.close();
      }, { signal });
    }, { signal });
  }
  show('preview');
}

const HTML_TAGS = new Set((
  'a abbr article aside b blockquote br caption code col colgroup dd del details div dl dt em figcaption figure ' +
  'footer h1 h2 h3 h4 h5 h6 header hr i img kbd li main mark nav ol p pre q s samp section small span strong ' +
  'style sub summary sup table tbody td tfoot th thead time tr u ul var'
).split(' '));
const HTML_ATTRIBUTES = new Set((
  'alt aria-hidden aria-label class colspan datetime dir height id lang open role rowspan scope span start style title width'
).split(' '));
const DATA_IMAGE = /^data:image\/(?:png|jpeg|gif|webp);base64,[a-z0-9+/=\s]+$/i;
const HTML_POLICY = [
  "default-src 'none'", "style-src 'unsafe-inline'", 'img-src data:',
  "script-src 'none'", "form-action 'none'", "base-uri 'none'",
].join('; ');

function htmlFrame(text) {
  // Templates parse without starting image requests or running document code.
  const template = element('template');
  template.innerHTML = text;
  for (const node of template.content.querySelectorAll('*')) {
    if (!HTML_TAGS.has(node.localName) || node.namespaceURI !== 'http://www.w3.org/1999/xhtml') {
      node.remove();
      continue;
    }
    for (const attribute of [...node.attributes]) {
      const safeImage = node.localName === 'img' && attribute.name === 'src' && DATA_IMAGE.test(attribute.value);
      if (!HTML_ATTRIBUTES.has(attribute.name) && !safeImage) node.removeAttribute(attribute.name);
    }
  }
  const frame = element('iframe', 'talk-artifact-html');
  frame.title = 'HTML file preview';
  // The parent can read text selections. The sandbox still blocks scripts,
  // forms, popups, top-level navigation, and downloads inside the frame.
  frame.setAttribute('sandbox', 'allow-same-origin');
  frame.srcdoc = `<!doctype html><html><head><meta charset="utf-8">
    <meta http-equiv="Content-Security-Policy" content="${HTML_POLICY}">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <style>body{margin:16px;overflow-wrap:anywhere;font:16px/1.5 system-ui}img{max-width:100%;height:auto}
    pre{overflow:auto}table{border-collapse:collapse}th,td{padding:.25rem .5rem;border:1px solid #bbb}</style>
    </head><body>${template.innerHTML}</body></html>`;
  return frame;
}

function loadPdf() {
  if (!pdfLibraryPromise) {
    pdfLibraryPromise = import('./talk-vendor/pdf/pdf-vendor.js').then(library => {
      library.GlobalWorkerOptions.workerSrc = new URL(
        './talk-vendor/pdf/pdf-worker-vendor.js', import.meta.url,
      ).href;
      return library;
    }).catch(error => {
      pdfLibraryPromise = null;
      throw error;
    });
  }
  return pdfLibraryPromise;
}

async function renderPdf(bytes, file, viewer, request) {
  const { body, signal } = viewer;
  const library = await loadPdf();
  request.throwIfAborted();
  const loading = library.getDocument({
    data: bytes,
    isEvalSupported: false,
    useWasm: false,
    isOffscreenCanvasSupported: false,
    isImageDecoderSupported: false,
    disableWorkerRendering: true,
    useSystemFonts: true,
    maxImageSize: 16_000_000,
  });
  let destroyed = false;
  const destroy = () => {
    if (!destroyed) {
      destroyed = true;
      void loading.destroy().catch(() => {});
    }
  };
  request.addEventListener('abort', destroy, { once: true });
  loading.onPassword = destroy;
  let pdf;
  try {
    pdf = await loading.promise;
  } catch (error) {
    destroy();
    throw error;
  } finally {
    request.removeEventListener('abort', destroy);
  }
  if (signal.aborted) {
    destroy();
    return;
  }
  signal.addEventListener('abort', destroy, { once: true });

  const count = pdf.numPages;
  const controls = element('div', 'talk-artifact-pdf-controls');
  controls.setAttribute('role', 'group');
  controls.setAttribute('aria-label', 'PDF controls');
  const pageStatus = element('p', 'talk-artifact-status talk-artifact-pdf-status');
  pageStatus.setAttribute('role', 'status');
  const scroll = element('div', 'talk-artifact-pdf-scroll');
  scroll.tabIndex = 0;
  scroll.setAttribute('role', 'region');
  scroll.setAttribute('aria-label', 'PDF page');

  let pageNumber = 1;
  let zoom = 1;
  let fitWidth = 0;
  let renderSequence = 0;
  let paintTask;
  let layerTask;
  let resizeFrame = 0;

  const previous = button('Previous');
  previous.addEventListener('click', () => setPage(pageNumber - 1), { signal });
  const next = button('Next');
  next.addEventListener('click', () => setPage(pageNumber + 1), { signal });
  const page = element('input', 'talk-artifact-page-number');
  page.type = 'number';
  page.min = '1';
  page.max = String(count);
  page.step = '1';
  page.setAttribute('aria-label', 'Page number');
  page.addEventListener('change', () => setPage(page.valueAsNumber), { signal });
  page.addEventListener('keydown', event => {
    if (event.key === 'Enter') {
      event.preventDefault();
      setPage(page.valueAsNumber);
    }
  }, { signal });
  const pages = element('div', 'talk-artifact-actions');
  pages.append(previous, page, element('span', 'talk-artifact-meta', `of ${count}`), next);

  const zoomOut = button('−');
  zoomOut.setAttribute('aria-label', 'Zoom out');
  zoomOut.addEventListener('click', () => setZoom(zoom - 0.25), { signal });
  const zoomIn = button('+');
  zoomIn.setAttribute('aria-label', 'Zoom in');
  zoomIn.addEventListener('click', () => setZoom(zoom + 0.25), { signal });
  const zoomReset = button('Fit width');
  zoomReset.addEventListener('click', () => setZoom(1), { signal });
  const scaleLabel = element('span', 'talk-artifact-meta talk-artifact-zoom-level');
  scaleLabel.title = 'Zoom relative to fit width';
  const zooms = element('div', 'talk-artifact-actions');
  zooms.append(zoomOut, scaleLabel, zoomIn, zoomReset);
  controls.append(pages, zooms);

  const pageText = element('details', 'talk-artifact-page-text');
  const transcription = codeText('');
  pageText.append(element('summary', '', 'Page text'), transcription);
  body.classList.add('talk-artifact-body-pdf');
  body.replaceChildren(controls, pageStatus, scroll, pageText);

  function updateControls() {
    const active = document.activeElement;
    page.value = String(pageNumber);
    previous.disabled = pageNumber <= 1;
    next.disabled = pageNumber >= count;
    zoomOut.disabled = zoom <= 0.5;
    zoomIn.disabled = zoom >= 3;
    scaleLabel.textContent = `${Math.round(zoom * 100)}%`;
    if (controls.contains(active) && active.disabled) {
      const focusTarget = pages.contains(active) ? page : zoomReset;
      focusTarget.focus({ preventScroll: true });
    }
  }

  function setPage(value) {
    const changed = Number.isInteger(value) && value >= 1 && value <= count && value !== pageNumber;
    if (!changed) {
      updateControls();
      return;
    }
    pageNumber = value;
    scroll.replaceChildren();
    transcription.textContent = '';
    viewer.updateSelection();
    void renderPage();
  }

  function setZoom(value) {
    const next = Math.max(0.5, Math.min(3, value));
    if (next === zoom) return;
    zoom = next;
    void renderPage();
  }

  function viewportWidth() {
    const style = getComputedStyle(scroll);
    return Math.max(1, scroll.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight) - 1);
  }

  async function renderPage() {
    const sequence = ++renderSequence;
    const number = pageNumber;
    const current = () => !signal.aborted && sequence === renderSequence;
    paintTask?.cancel();
    layerTask?.cancel();
    fitWidth = viewportWidth();
    updateControls();
    pageStatus.textContent = `Loading page ${number}…`;
    let pdfPage;
    try {
      pdfPage = await pdf.getPage(number);
      if (!current()) return;
      const base = pdfPage.getViewport({ scale: 1 });
      const scale = Math.min(4, fitWidth / base.width * zoom, 12000 / Math.max(base.width, base.height));
      const viewport = pdfPage.getViewport({ scale });
      const density = Math.min(window.devicePixelRatio || 1, 2, Math.sqrt(8_000_000 / (viewport.width * viewport.height)));
      const sheet = element('div', 'talk-artifact-pdf-sheet');
      sheet.style.setProperty('--total-scale-factor', String(viewport.scale * viewport.userUnit));
      const canvas = element('canvas');
      canvas.setAttribute('role', 'img');
      canvas.setAttribute('aria-label', `${fileName(file)}, page ${number} of ${count}`);
      canvas.width = Math.max(1, Math.floor(viewport.width * density));
      canvas.height = Math.max(1, Math.floor(viewport.height * density));
      canvas.style.width = `${viewport.width}px`;
      canvas.style.height = `${viewport.height}px`;
      sheet.append(canvas);
      paintTask = pdfPage.render({
        canvasContext: canvas.getContext('2d', { alpha: false }),
        viewport,
        transform: [density, 0, 0, density, 0, 0],
      });
      await paintTask.promise;
      if (!current()) return;
      const oldSheet = scroll.firstElementChild;
      const left = oldSheet ? scroll.scrollLeft / oldSheet.offsetWidth * viewport.width : 0;
      const top = oldSheet ? scroll.scrollTop / oldSheet.offsetHeight * viewport.height : 0;
      scroll.replaceChildren(sheet);
      scroll.scrollTo(left, top);
      transcription.textContent = '';
      pageStatus.textContent = `Page ${number} of ${count}`;

      const words = await pdfPage.getTextContent();
      if (!current()) return;
      transcription.textContent = words.items.map(item => (item.str ?? '') + (item.hasEOL ? '\n' : '')).join('')
        || 'There is no selectable text on this page.';
      const layer = element('div', 'textLayer');
      layerTask = new library.TextLayer({ textContentSource: words, container: layer, viewport });
      await layerTask.render();
      if (current()) sheet.append(layer);
    } catch (error) {
      if (current() && error.name !== 'RenderingCancelledException') {
        if (!scroll.firstElementChild) pageStatus.textContent = 'This page could not be displayed.';
        else if (!transcription.textContent) transcription.textContent = 'Page text is unavailable.';
      }
    } finally {
      pdfPage?.cleanup();
    }
  }

  scroll.addEventListener('keydown', event => {
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      if (scroll.scrollWidth > scroll.clientWidth || event.shiftKey) return;
      event.preventDefault();
      setPage(pageNumber + (event.key === 'ArrowLeft' ? -1 : 1));
    }
  }, { signal });
  const observer = new ResizeObserver(() => {
    if (viewportWidth() === fitWidth) return;
    cancelAnimationFrame(resizeFrame);
    resizeFrame = requestAnimationFrame(() => { if (!signal.aborted) void renderPage(); });
  });
  observer.observe(scroll);
  signal.addEventListener('abort', () => {
    observer.disconnect();
    cancelAnimationFrame(resizeFrame);
    paintTask?.cancel();
    layerTask?.cancel();
  }, { once: true });
  void renderPage();
}
