// Live mirror between the browser editor and a CLI's own input box.
// Pure logic (no DOM): edit planning and reading the CLI input from a screen snapshot.
// Verified against Codex and Claude Code through ConPTY: Left/Right/Backspace/Delete edit
// by grapheme, Alt+Enter inserts a newline in both, and Enter submits.

export const KEYS = {
  left: '\x1b[D', right: '\x1b[C', backspace: '\x7f', delete: '\x1b[3~', newline: '\x1b\r', enter: '\r',
  up: '\x1b[A', down: '\x1b[B', tab: '\t', backtab: '\x1b[Z', escape: '\x1b', interrupt: '\x03'
};
const PROMPTS = new Set(['❯', '›']);
const TEXT_COLUMN = 2;
const segmenter = globalThis.Intl?.Segmenter ? new Intl.Segmenter(undefined, { granularity: 'grapheme' }) : undefined;

export function graphemes(text) {
  return segmenter ? Array.from(segmenter.segment(text), part => part.segment) : Array.from(text);
}

// Grapheme index of a UTF-16 offset (for mapping a textarea caret to CLI caret moves).
export function graphemeAt(text, offset) {
  return graphemes(text.slice(0, Math.max(0, offset))).length;
}

export function offsetOf(text, index) {
  return graphemes(text).slice(0, Math.max(0, index)).join('').length;
}

// Whitespace-insensitive comparison: CLI word wrapping cannot be reversed exactly.
export function sameText(a, b) {
  const flat = text => String(text).replace(/\s+/g, ' ').trim();
  return flat(a) === flat(b);
}

// Text the editor accepts: tabs would trigger CLI completion, other controls are dropped.
export function cleanDraft(text) {
  return String(text).replace(/\r\n?/g, '\n').replace(/\t/g, '    ').replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '');
}

function typed(text) {
  return cleanDraft(text).split('\n').join(KEYS.newline);
}

function moves(from, to) {
  return from > to ? KEYS.left.repeat(from - to) : KEYS.right.repeat(to - from);
}

export function caretKeys(remote, target) {
  const size = graphemes(remote.text).length;
  const clamp = value => Math.max(0, Math.min(size, value));
  return { keys: moves(clamp(remote.caret), clamp(target)), remote: { text: remote.text, caret: clamp(target) } };
}

// Keys that turn the CLI input `remote` into `next`, editing only the changed span.
// Large inserts are deferred: CLIs collapse paste-sized bursts into placeholders.
export function planEdit(remote, next, { maxKeys = 4000, maxInsert = 400 } = {}) {
  const before = graphemes(remote.text);
  const after = graphemes(next);
  let start = 0;
  while (start < before.length && start < after.length && before[start] === after[start]) start += 1;
  let tail = 0;
  while (tail < before.length - start && tail < after.length - start &&
    before[before.length - 1 - tail] === after[after.length - 1 - tail]) tail += 1;
  const end = before.length - tail;
  const inserted = after.slice(start, after.length - tail);
  const deleted = end - start;
  let caret = Math.max(0, Math.min(before.length, remote.caret));
  let keys = '';
  if (deleted || inserted.length) {
    const fromEnd = deleted && Math.abs(caret - end) <= Math.abs(caret - start);
    keys += moves(caret, fromEnd ? end : start);
    if (deleted) keys += (fromEnd ? KEYS.backspace : KEYS.delete).repeat(deleted);
    keys += typed(inserted.join(''));
    caret = start + inserted.length;
  }
  if (keys.length > maxKeys || inserted.length > maxInsert) return { defer: true };
  return { keys, remote: { text: next, caret } };
}

// Keys that empty the CLI input whatever its caret position (extra presses are no-ops).
export function clearKeys(length) {
  const count = Math.max(0, length) + 8;
  return KEYS.delete.repeat(count) + KEYS.backspace.repeat(count);
}

function blank(cell) {
  return !cell || cell.dim || cell.ch === '' || cell.ch === ' ' || cell.ch === ' ';
}

function rule(cells) {
  const text = cells.map(cell => cell.ch || ' ').join('').trim();
  return text.length >= 8 && /^[─━═╌┄-]+$/.test(text);
}

// Characters of one input row with their columns. Dim cells (placeholders, ghost suggestions)
// read as blanks; trailing blanks are dropped except those before the caret column.
// On the caret row, grey text after the caret is a hint (Claude's "[model]" argument hints).
function rowChars(cells, from, keep = 0, caret = Infinity) {
  const chars = [];
  for (let x = from; x < cells.length; x += 1) {
    const cell = cells[x];
    if (cell.width === 0) continue;
    // Claude draws its caret over the first letter of a dim placeholder without dimming it.
    const placeholder = x === caret && cells[x + 1]?.dim && cells[x + 1].ch && cells[x + 1].ch !== ' ';
    const ch = cell.dim || placeholder || (cell.gray && x > caret) || !cell.ch || cell.ch === ' ' ? ' ' : cell.ch;
    chars.push({ x, ch, end: x + (cell.width || 1) });
  }
  while (chars.length && chars.at(-1).ch === ' ' && chars.at(-1).x >= keep) chars.pop();
  return chars;
}

const textOf = chars => chars.map(char => char.ch).join('');

// Locate the CLI's input box from the caret: Codex shows the cursor on its caret, Claude
// parks the hidden cursor on an inverse caret cell. Returns rows, text, caret and the text
// before the caret, or null when the CLI shows something else (dialogs, menus, full screens).
export function findInput(screen, { below = true } = {}) {
  const { cursor, cols } = screen;
  const height = screen.rows;
  if (!cursor || cursor.y < 0 || cursor.y >= height || cursor.x < TEXT_COLUMN) return null;
  let top = -1;
  for (let y = cursor.y; y >= Math.max(0, cursor.y - 80); y -= 1) {
    const cells = screen.row(y);
    if (PROMPTS.has(cells[0]?.ch) && blank(cells[1])) { top = y; break; }
    if (!blank(cells[0]) || !blank(cells[1]) || rule(cells)) return null;
  }
  if (top < 0) return null;
  let bottom = cursor.y;
  while (bottom + 1 < height) {
    const cells = screen.row(bottom + 1);
    if (!blank(cells[0]) || !blank(cells[1]) || rule(cells) || !rowChars(cells, TEXT_COLUMN).length) break;
    bottom += 1;
  }
  // A hidden cursor marks the caret only on an inverse caret cell or inside a ruled box
  // (Claude Code draws its input between two rules and stops drawing its caret when unfocused).
  const caretCell = screen.row(cursor.y)[cursor.x];
  const ruled = top > 0 && rule(screen.row(top - 1)) && bottom + 1 < height && rule(screen.row(bottom + 1));
  if (!screen.showCursor && !caretCell?.inverse && !ruled) return null;
  if (!below) bottom = cursor.y;
  const width = cols - TEXT_COLUMN;
  let text = '';
  let before = '';
  let previous;
  for (let y = top; y <= bottom; y += 1) {
    const chars = y === cursor.y ? rowChars(screen.row(y), TEXT_COLUMN, cursor.x, cursor.x) : rowChars(screen.row(y), TEXT_COLUMN);
    if (previous) {
      // Rejoin soft-wrapped rows: a row that ends near the edge, or whose next word could
      // not have fitted, was wrapped by the CLI; otherwise the user typed a newline.
      const used = previous.length ? previous.at(-1).end - TEXT_COLUMN : 0;
      const word = /^\S*/.exec(textOf(chars))[0].length;
      text += used >= width - 1 ? '' : previous.length && word && used + 1 + word > width - 1 ? ' ' : '\n';
    }
    if (y === cursor.y) before = text + textOf(chars.filter(char => char.x < cursor.x));
    text += textOf(chars);
    previous = chars;
  }
  if (!text.trim()) { text = ''; before = ''; }
  return { top, bottom, column: TEXT_COLUMN, text, before, caret: Math.min(graphemes(text).length, graphemes(before).length) };
}

function gray(cell) {
  if (!cell.isFgRGB()) return false;
  const value = cell.getFgColor();
  const red = value >> 16 & 255, green = value >> 8 & 255, blue = value & 255;
  return red === green && green === blue && red >= 0x60 && red <= 0xc0;
}

// Characters a CLI cannot receive through the PTY. Codex on Windows drops astral-plane
// characters (emoji) however they arrive, typed or pasted; Claude Code accepts them.
const astral = /[\u{10000}-\u{10ffff}]/gu;
export function unsupported(text, provider) {
  return provider === 'codex' ? (String(text).match(astral) || []).length : 0;
}
export function deliverable(text, provider) {
  return provider === 'codex' ? String(text).replace(astral, '') : String(text);
}

// Keys typed in the message box that belong to the CLI rather than to text editing.
// Editing keys stay local: characters, arrows inside the text, Home/End, Backspace/Delete,
// Shift selection, Ctrl+A/C(with a selection)/V/X/Z/Y and Ctrl+Arrow word moves. AltGr
// (reported as Ctrl+Alt) types characters locally. F5, F11 and F12 stay with the browser.
const functionKeys = {
  F1: '\x1bOP', F2: '\x1bOQ', F3: '\x1bOR', F4: '\x1bOS',
  F6: '\x1b[17~', F7: '\x1b[18~', F8: '\x1b[19~', F9: '\x1b[20~', F10: '\x1b[21~'
};
const localControl = new Set(['a', 'c', 'v', 'x', 'y', 'z']);
const altArrows = { ArrowUp: 'A', ArrowDown: 'B', ArrowRight: 'C', ArrowLeft: 'D' };

export function cliKey({ key, ctrlKey: ctrl = false, altKey: alt = false, shiftKey: shift = false, metaKey: meta = false }, { selection = false } = {}) {
  if (meta || (ctrl && alt)) return null;
  if (key === 'Escape' && !ctrl && !shift) return { name: 'escape', data: alt ? '\x1b\x1b' : '\x1b' };
  if (key === 'Tab' && !ctrl && !alt) return shift ? { name: 'backtab', data: '\x1b[Z' } : { name: 'tab', data: '\t' };
  if (Object.hasOwn(functionKeys, key) && !ctrl && !alt && !shift) return { name: key, data: functionKeys[key] };
  if ((key === 'PageUp' || key === 'PageDown') && !ctrl && !alt && !shift) return { name: key, data: key === 'PageUp' ? '\x1b[5~' : '\x1b[6~' };
  if (ctrl && /^[a-z]$/i.test(key)) {
    const letter = key.toLowerCase();
    if (shift) return null;
    if (letter === 'c') return selection ? null : { name: 'interrupt', data: '\x03' };
    if (localControl.has(letter)) return null;
    return { name: 'ctrl-' + letter, data: String.fromCharCode(letter.charCodeAt(0) - 96) };
  }
  if (alt && !ctrl) {
    if ([...key].length === 1) return { name: 'alt-' + key, data: '\x1b' + key };
    if (Object.hasOwn(altArrows, key)) return { name: 'alt-' + key, data: '\x1b[1;3' + altArrows[key] };
    if (key === 'Backspace') return { name: 'alt-backspace', data: '\x1b\x7f' };
  }
  return null;
}

// The part of the CLI input before its caret, for checking that the mirror is in step.
export function beforeCaret(remote) {
  return graphemes(remote.text).slice(0, remote.caret).join('');
}

// Adapter from an xterm.js Terminal to the screen shape findInput reads (rows on demand).
export function screenOf(term) {
  const buffer = term.buffer.active;
  const cache = new Map();
  const scratch = buffer.getNullCell?.();
  return {
    cols: term.cols, rows: term.rows, showCursor: term.modes.showCursor,
    cursor: { x: buffer.cursorX, y: buffer.cursorY },
    row(y) {
      if (cache.has(y)) return cache.get(y);
      const line = buffer.getLine(buffer.baseY + y);
      const cells = [];
      for (let x = 0; x < term.cols; x += 1) {
        const cell = line?.getCell(x, scratch);
        cells.push(cell ? { ch: cell.getChars(), width: cell.getWidth(), dim: Boolean(cell.isDim()), inverse: Boolean(cell.isInverse()), gray: gray(cell) }
          : { ch: '', width: 1, dim: false, inverse: false, gray: false });
      }
      cache.set(y, cells);
      return cells;
    }
  };
}
