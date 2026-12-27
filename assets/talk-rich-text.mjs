import './talk-vendor/marked-vendor.js';
import './talk-vendor/katex-vendor.js';
import { codeControls } from './talk-code.mjs';
import { renderVisual } from './talk-visuals.mjs';

const { Marked } = globalThis.marked;
const katex = globalThis.katex;
const environment = /^\\begin\{((?:equation|align|alignat|gather)\*?|aligned|alignedat|gathered|cases|[pbBvV]?matrix)\}/;
const blockMathStart = new RegExp(String.raw`(?:^|\n) {0,3}(?:\\\[|\$\$|${environment.source.slice(1)})`);
const inlineMathStart = /\\[([]|\$|\\begin\{/;
const attachmentId = /^attachment:([\da-f]{32})$/;
const fileRoute = /^\/superintellegence\/api\/board-workers\/boards\/([A-Za-z0-9_-]{1,80})\/files\/([\da-f]{32})\/(preview|download)$/;
const rasterTypes = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
const webProtocols = new Set(['https:', 'http:', 'mailto:']);
const visualFences = new Set(['lambda-chart', 'lambda-controls']);

function environmentEnd(source, name, offset) {
  const opener = `\\begin{${name}}`;
  const closer = `\\end{${name}}`;
  let nextOpen = source.indexOf(opener, offset);
  let nextClose = source.indexOf(closer, offset);
  let depth = 1;
  while (depth && nextClose !== -1) {
    if (nextOpen !== -1 && nextOpen < nextClose) {
      depth++;
      offset = nextOpen + opener.length;
      nextOpen = source.indexOf(opener, offset);
    } else {
      depth--;
      offset = nextClose + closer.length;
      nextClose = source.indexOf(closer, offset);
    }
  }
  return depth ? -1 : offset;
}

function escaped(source, index) {
  let start = index;
  while (source[start - 1] === '\\') start--;
  return (index - start) % 2 === 1;
}

function mathToken(input, block = false) {
  const indent = block ? /^ {0,3}/.exec(input)[0] : '';
  const source = input.slice(indent.length);
  const match = environment.exec(source);
  if (match) {
    const end = environmentEnd(source, match[1], match[0].length);
    if (end === -1) return;
    const tex = source.slice(0, end);
    return { type: 'talkMath', raw: indent + tex, text: tex, tex, display: true };
  }

  let left, right;
  if (source.startsWith('\\[')) [left, right] = ['\\[', '\\]'];
  else if (source.startsWith('$$')) [left, right] = ['$$', '$$'];
  else if (!block && source.startsWith('\\(')) [left, right] = ['\\(', '\\)'];
  else if (!block && /^\$[^\s$]/.test(source)) [left, right] = ['$', '$'];
  else return;

  let end = source.indexOf(right, left.length);
  while (end !== -1 && escaped(source, end)) end = source.indexOf(right, end + 1);
  if (end === -1) return;
  const text = source.slice(left.length, end);
  if (!text.trim()) return;
  // Dollar-delimited math must stay on one line. Currency in prose can use a literal dollar sign.
  if (left === '$') {
    if (/\s$|\n/.test(text) || /[\d$]/.test(source[end + 1] ?? '')) return;
    if (/^\d/.test(text) && /\s/.test(text) && /[a-z]{2}/i.test(text) && !/[\\^_=+{}<>]/.test(text)) return;
  }
  const tex = source.slice(0, end + right.length);
  return { type: 'talkMath', raw: indent + tex, text, tex, display: left === '$$' || left === '\\[' };
}

const markdown = new Marked({
  gfm: true,
  breaks: true,
  extensions: [
    { name: 'talkMath', level: 'block', start: source => source.search(blockMathStart), tokenizer: source => mathToken(source, true) },
    { name: 'talkMath', level: 'inline', start: source => source.search(inlineMathStart), tokenizer: source => mathToken(source) },
  ],
});

function element(tag, className, content) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (content !== undefined) node.textContent = content;
  return node;
}

const entityPattern = '&(?:#\\d{1,7}|#x[\\da-f]{1,6}|[a-z][\\da-z]{1,31});';
const hasEntity = new RegExp(entityPattern, 'i');
const entityOrMarkup = new RegExp(`${entityPattern}|[<>&]`, 'gi');
const markupEntities = { '<': '&lt;', '>': '&gt;', '&': '&amp;' };

function decodeEntities(value) {
  const text = String(value ?? '');
  if (!hasEntity.test(text)) return text;
  // Escape all markup and parse valid entity references in a detached document.
  const encoded = text.replace(entityOrMarkup, token => markupEntities[token] ?? token);
  return new DOMParser().parseFromString(`<body>${encoded}`, 'text/html').body.textContent;
}

function safeLink(value) {
  const href = decodeEntities(value).trim();
  if (!href || /[\u0000-\u001f\u007f]/.test(href)) return null;
  try {
    const url = new URL(href, document.baseURI);
    if (webProtocols.has(url.protocol) && !url.username && !url.password) return url.href;
  } catch { /* An invalid address remains text. */ }
  return null;
}

function scopedFileUrl(file, boardId, action) {
  const value = action === 'preview' ? file.preview_url : file.url;
  if (typeof value !== 'string') return null;
  try {
    const url = new URL(value, document.baseURI);
    const route = fileRoute.exec(url.pathname);
    if (url.origin === location.origin && !url.username && !url.password && !url.search && !url.hash &&
        route?.[2] === file.id && route[3] === action && (boardId == null || route[1] === boardId)) return url.href;
  } catch { /* The attachment stays available in the message's file list. */ }
  return null;
}

function attachmentControl(parent, file, alt, context, image) {
  const canOpen = typeof context.onArtifact === 'function' && !parent.closest('a');
  if (image && !rasterTypes.has(String(file.mime).toLowerCase().split(';')[0].trim())) return false;
  const href = scopedFileUrl(file, context.boardId, image ? 'preview' : 'download');
  if (!href) return false;

  const caption = alt || String(file.name || 'Attachment');
  let wrapper;
  if (canOpen) {
    wrapper = element('button', image ? 'talk-rich-image-button' : 'talk-rich-file-link');
    wrapper.type = 'button';
    wrapper.addEventListener('click', () => context.onArtifact(file));
  } else if (!image) {
    wrapper = element('a');
    wrapper.href = href;
  }
  if (image) {
    const img = element('img', 'talk-rich-image');
    img.alt = caption;
    img.loading = 'lazy';
    img.decoding = 'async';
    img.referrerPolicy = 'no-referrer';
    img.src = href;
    if (wrapper) wrapper.append(img);
    else wrapper = img;
  } else wrapper.textContent = caption;
  parent.append(wrapper);
  return true;
}

function overMathDepth(root) {
  const pending = [[root, 0]];
  while (pending.length) {
    const [node, depth] = pending.pop();
    if (depth > 200) return true;
    for (const child of node.children) pending.push([child, depth + 1]);
  }
  return false;
}

function renderMath(token, context) {
  const math = element('span', 'talk-rich-math');
  if (token.display) math.classList.add('talk-rich-math-display');
  const exact = context.sourceEnding === '\n' ? token.tex : token.tex.replaceAll('\n', context.sourceEnding);
  math.dataset.talkTex = exact;
  const budget = context.math;
  const length = token.text.length;
  try {
    if (++budget.count > 100 || length > 8192 || budget.chars + length > 16384 ||
        (budget.chars + length > 4096 && budget.ms >= 200)) throw new Error('Math budget reached');
    const started = performance.now();
    budget.chars += length;
    try {
      katex.render(token.text, math, {
        displayMode: token.display, output: 'htmlAndMathml', throwOnError: true,
        trust: false, strict: 'ignore', maxExpand: 1000, maxSize: 10,
      });
      if (overMathDepth(math)) throw new Error('Math nesting limit reached');
    } finally {
      budget.ms += performance.now() - started;
    }
    if (token.display) {
      math.tabIndex = 0;
      math.setAttribute('role', 'region');
      math.setAttribute('aria-label', 'Display equation');
    }
  } catch {
    math.classList.add('talk-rich-math-source');
    math.textContent = exact;
  }
  return math;
}

function copyCodeControl(code) {
  const button = element('button', 'talk-rich-copy-code', 'Copy');
  button.type = 'button';
  button.setAttribute('aria-label', 'Copy code');
  const status = element('span', 'talk-rich-copy-status');
  status.setAttribute('role', 'status');
  button.addEventListener('click', async () => {
    status.textContent = '';
    try {
      await navigator.clipboard.writeText(code.textContent);
      status.textContent = 'Code copied.';
    } catch {
      status.textContent = 'Clipboard unavailable. Select the code to copy it.';
    }
  });
  return [button, status];
}

function renderCode(token, context) {
  const index = context.codeIndex++;
  const language = token.lang?.trim().split(/\s+/, 1)[0].toLowerCase() ?? '';
  if (visualFences.has(language) && !context.previewOnly && token.text.length <= 32000) {
    try {
      const spec = JSON.parse(token.text);
      if (spec && typeof spec === 'object' && !Array.isArray(spec)) {
        const visual = renderVisual(spec, { onAsk: context.onAsk, kind: language });
        if (visual) return visual;
      }
    } catch { /* Keep malformed structured output available as source. */ }
  }

  const block = element('div', 'talk-rich-code');
  const toolbar = element('div', 'talk-rich-code-toolbar');
  toolbar.dataset.talkCopyIgnore = '';
  const pre = element('pre');
  const code = element('code', '', token.text);
  pre.append(code);
  if (language) toolbar.append(element('span', 'talk-rich-code-label', language));
  toolbar.append(...copyCodeControl(code));
  block.append(toolbar, pre);
  if (!context.previewOnly && !visualFences.has(language)) {
    try {
      const messageId = context.messageId ?? context.codeOptions?.stateKey;
      const runner = codeControls(language, token.text, {
        ...context.codeOptions,
        boardId: context.boardId,
        sourceElement: pre,
        stateKey: messageId == null ? undefined : `${messageId}:${index}`,
      });
      if (runner) {
        runner.dataset.talkCopyIgnore = '';
        block.append(runner);
      }
    } catch { /* Code and its copy control remain available. */ }
  }
  return block;
}

function renderTable(token, context, depth) {
  const wrapper = element('div', 'talk-rich-table');
  wrapper.tabIndex = 0;
  wrapper.setAttribute('role', 'region');
  wrapper.setAttribute('aria-label', 'Scrollable table');
  const table = wrapper.appendChild(element('table'));
  const head = table.createTHead();
  const body = table.createTBody();
  const row = (section, cells, header = false) => {
    const row = section.insertRow();
    cells.forEach((cell, index) => {
      const td = row.appendChild(element(header ? 'th' : 'td'));
      if (header) td.scope = 'col';
      if (['left', 'center', 'right'].includes(token.align[index])) td.className = `talk-rich-align-${token.align[index]}`;
      appendTokens(td, cell.tokens, context, depth + 1);
    });
  };
  row(head, token.header, true);
  for (const cells of token.rows) row(body, cells);
  return wrapper;
}

const containerTags = { paragraph: 'p', strong: 'strong', em: 'em', del: 'del', blockquote: 'blockquote' };

function appendTokens(parent, tokens, context, depth = 0) {
  for (const token of tokens ?? []) {
    if (depth > 50) {
      parent.append(token.raw ?? token.text ?? '');
      continue;
    }
    const appendChildren = node => appendTokens(parent.appendChild(node), token.tokens, context, depth + 1);
    const tag = Object.hasOwn(containerTags, token.type) ? containerTags[token.type] : null;
    if (tag) {
      appendChildren(element(tag));
      continue;
    }
    switch (token.type) {
      case 'space': break;
      case 'text':
        if (token.tokens) appendTokens(parent, token.tokens, context, depth + 1);
        else parent.append(decodeEntities(token.text));
        break;
      case 'escape': parent.append(token.text); break;
      case 'html': parent.append(token.raw); break;
      case 'heading': appendChildren(element(`h${Math.min(6, Math.max(1, token.depth))}`)); break;
      case 'br': case 'hr': parent.append(element(token.type)); break;
      case 'codespan': parent.append(element('code', '', token.text)); break;
      case 'code': parent.append(renderCode(token, context)); break;
      case 'table': parent.append(renderTable(token, context, depth)); break;
      case 'talkMath': parent.append(renderMath(token, context)); break;
      case 'list': {
        const list = parent.appendChild(element(token.ordered ? 'ol' : 'ul'));
        if (token.ordered && Number.isSafeInteger(token.start)) list.start = token.start;
        for (const item of token.items) {
          const li = list.appendChild(element('li'));
          if (item.task) li.className = 'talk-rich-task';
          appendTokens(li, item.tokens, context, depth + 1);
        }
        break;
      }
      case 'checkbox': {
        const input = element('input');
        input.type = 'checkbox';
        input.disabled = true;
        input.checked = token.checked;
        input.setAttribute('aria-label', token.checked ? 'Completed' : 'Incomplete');
        parent.append(input, ' ');
        break;
      }
      case 'link': case 'image': {
        const image = token.type === 'image';
        const address = decodeEntities(token.href);
        const alt = decodeEntities(token.text);
        const ref = attachmentId.exec(address);
        const file = ref && context.files.get(ref[1]);
        if (file && attachmentControl(parent, file, alt, context, image)) break;
        if (image) {
          parent.append(alt);
          break;
        }
        const href = ref ? null : safeLink(token.href);
        if (!href) {
          appendTokens(parent, token.tokens, context, depth + 1);
          break;
        }
        const link = element('a');
        link.href = href;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        if (token.title) link.title = decodeEntities(token.title);
        appendChildren(link);
        break;
      }
      default: parent.append(token.raw ?? token.text ?? '');
    }
  }
}

const copyDocuments = new WeakSet();
const mathSelector = '.talk-rich-math[data-talk-tex]';
const closest = (node, selector) => (node.nodeType === 1 ? node : node.parentElement)?.closest(selector);

function copyWithMath(event) {
  const doc = event.currentTarget;
  const selection = doc.getSelection();
  if (!event.clipboardData || !selection?.rangeCount || selection.isCollapsed) return;
  const range = selection.getRangeAt(0).cloneRange();
  if (!closest(range.commonAncestorContainer, '.talk-rich-text, #talk-view')) return;
  const start = closest(range.startContainer, mathSelector);
  const end = closest(range.endContainer, mathSelector);
  if (start) range.setStartBefore(start);
  if (end) range.setEndAfter(end);
  const copy = doc.createElement('div');
  copy.className = 'talk-rich-copy-buffer';
  copy.append(range.cloneContents());
  const formulas = [...copy.querySelectorAll(mathSelector)];
  if (!formulas.length) return;
  for (const control of copy.querySelectorAll('[data-talk-copy-ignore]')) control.remove();
  // Substitute after reading visible text to preserve whitespace inside each formula exactly.
  const marker = `\uE000${crypto.getRandomValues(new Uint32Array(2)).join('-')}\uE001`;
  formulas.forEach((math, index) => {
    const tag = math.classList.contains('talk-rich-math-display') ? 'div' : 'span';
    math.replaceWith(element(tag, '', `${marker}${index}${marker}`));
  });
  doc.body.append(copy);
  try {
    const text = copy.innerText.replace(new RegExp(`${marker}(\\d+)${marker}`, 'g'), (_, index) => formulas[index].dataset.talkTex);
    event.clipboardData.setData('text/plain', text);
    event.preventDefault();
  } finally {
    copy.remove();
  }
}

export function renderRichText(text, options = {}) {
  const block = element('div', 'talk-rich-text');
  const source = String(text ?? '');
  const previewOnly = options.previewOnly === true;
  const files = new Map();
  if (!previewOnly && Array.isArray(options.files)) {
    for (const file of options.files) if (typeof file?.id === 'string') files.set(file.id, file);
  }
  const endings = source.match(/\r\n|\r|\n/g);
  const sourceEnding = endings?.length && endings.every(ending => ending === endings[0]) ? endings[0] : '\n';
  const context = { ...options, files, previewOnly, sourceEnding, codeIndex: 0, math: { count: 0, chars: 0, ms: 0 } };
  try {
    if (source.length > 160000) throw new Error('Markdown rendering budget reached');
    appendTokens(block, markdown.lexer(source), context);
  } catch {
    block.classList.add('talk-rich-plain');
    block.textContent = source;
  }
  if (!copyDocuments.has(block.ownerDocument)) {
    block.ownerDocument.addEventListener('copy', copyWithMath);
    copyDocuments.add(block.ownerDocument);
  }
  return block;
}
