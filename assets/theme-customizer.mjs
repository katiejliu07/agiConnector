// Personal color customizer for the Board chrome button that used to toggle dark/light.
// Choices are per browser (localStorage). "Pink" presets clear all overrides so board.css applies unchanged.
// Primary drives the accent tokens; Secondary tints every surface. Lightness is derived per mode with
// contrast checks, so any hue/saturation picked on the wheel stays readable. Status and pen colors keep their meaning.

const STORE = 'lambda.board.palette', LEGACY = 'lambda.board.theme';
const ACCENT = ['--accent', '--accent-active', '--accent-soft', '--on-accent', '--highlight', '--selection-wash'];
const SURFACE = ['--field', '--paper', '--raised', '--line', '--control-line', '--ink', '--muted', '--grid-dot', '--note-surface', '--scrim', '--glass-base', '--glass-rim', '--glass-reflection', '--glass-sheen', '--glass-inset'];
const PINK = { dark: { accent: '#ff3b92', field: '#101015', paper: '#191920' }, light: { accent: '#a90b53', field: '#f8f5f8', paper: '#ffffff' } };
const defaultPalette = mode => ({ mode, primary: '#419b62', secondary: '#234a32' });

const clamp = (v, a = 0, b = 1) => Math.min(b, Math.max(a, v));
export function hexToRgb(hex) { const n = parseInt(hex.slice(1), 16); return [n >> 16 & 255, n >> 8 & 255, n & 255]; }
const rgbToHex = rgb => '#' + rgb.map(v => Math.round(clamp(v, 0, 255)).toString(16).padStart(2, '0')).join('');
export function hexToHsl(hex) {
  const [r, g, b] = hexToRgb(hex).map(v => v / 255), max = Math.max(r, g, b), min = Math.min(r, g, b), l = (max + min) / 2, d = max - min;
  if (!d) return [0, 0, l];
  const s = d / (1 - Math.abs(2 * l - 1));
  const h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return [(h * 60 + 360) % 360, s, l];
}
export function hsl(h, s, l) {
  s = clamp(s); l = clamp(l);
  const c = (1 - Math.abs(2 * l - 1)) * s, x = c * (1 - Math.abs((h / 60) % 2 - 1)), m = l - c / 2;
  const [r, g, b] = h < 60 ? [c, x, 0] : h < 120 ? [x, c, 0] : h < 180 ? [0, c, x] : h < 240 ? [0, x, c] : h < 300 ? [x, 0, c] : [c, 0, x];
  return rgbToHex([r, g, b].map(v => (v + m) * 255));
}
const luminance = hex => { const [r, g, b] = hexToRgb(hex).map(v => { v /= 255; return v <= .03928 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4; }); return .2126 * r + .7152 * g + .0722 * b; };
export const contrast = (a, b) => { const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p); return (x + .05) / (y + .05); };
const mix = (a, b, t) => { const p = hexToRgb(a), q = hexToRgb(b); return rgbToHex(p.map((v, i) => v + (q[i] - v) * t)); };
// Walk lightness from `start` in `step` until `ok` holds; returns the first readable lightness.
const findL = (start, step, ok) => { let l = start; while (l > 0 && l < 1 && !ok(l)) l += step; return clamp(l); };

export function accentTokens(hex, mode, field, paper = field) {
  const [h, s] = hexToHsl(hex), sat = Math.max(s, .35);
  let l, accent;
  if (mode === 'dark') { l = findL(.5, .02, x => contrast(hsl(h, sat, x), paper) >= 4.6 && contrast(hsl(h, sat, x), '#101015') >= 4.6); accent = hsl(h, sat, l); }
  else { l = findL(.45, -.02, x => contrast(hsl(h, sat, x), '#ffffff') >= 4.8 && contrast(hsl(h, sat, x), field) >= 4.5 && contrast(hsl(h, sat, x), paper) >= 4.5); accent = hsl(h, sat, l); }
  const dark = mode === 'dark';
  return {
    '--accent': accent,
    '--accent-active': hsl(h, sat, dark ? l + .08 : l - .07),
    '--accent-soft': dark ? hsl(h, sat, Math.min(l + .18, .88)) : accent,
    '--on-accent': contrast(accent, '#101015') >= contrast(accent, '#ffffff') ? '#101015' : '#ffffff',
    '--highlight': mix(field, accent, dark ? .16 : .12),
    '--selection-wash': accent + (dark ? '17' : '12'),
  };
}

export function surfaceTokens(hex, mode) {
  const [h, s0] = hexToHsl(hex), s = s0 * .4; // keep surfaces calm: full wheel saturation becomes a strong tint, not neon
  if (mode === 'dark') {
    const field = hsl(h, s, .07), paper = hsl(h, s, .11), raised = hsl(h, s, .15);
    const muted = hsl(h, s * .6, findL(.66, .02, x => contrast(hsl(h, s * .6, x), raised) >= 4.5));
    return { '--field': field, '--paper': paper, '--raised': raised, '--line': hsl(h, s, .22), '--control-line': hsl(h, s * .6, .47),
      '--ink': hsl(h, s * .5, .95), '--muted': muted, '--grid-dot': muted + '2b', '--note-surface': hsl(h, s, .17), '--scrim': hsl(h, s, .03) + 'c2',
      '--glass-base': hsl(h, s, .14) + 'df', '--glass-rim': hsl(h, s, .92) + '52', '--glass-reflection': hsl(h, s, .97) + '32', '--glass-sheen': hsl(h, s, .92) + '15', '--glass-inset': hsl(h, s, .99) + '30' };
  }
  const field = hsl(h, s, .97), paper = hsl(h, s, .995), raised = hsl(h, s, .93);
  const muted = hsl(h, s * .6, findL(.42, -.02, x => contrast(hsl(h, s * .6, x), raised) >= 4.5));
  return { '--field': field, '--paper': paper, '--raised': raised, '--line': hsl(h, s, .84), '--control-line': hsl(h, s * .6, findL(.52, -.02, x => contrast(hsl(h, s * .6, x), paper) >= 3)),
    '--ink': hsl(h, s * .5, .13), '--muted': muted, '--grid-dot': muted + '29', '--note-surface': hsl(h, s, .95), '--scrim': hsl(h, s, .13) + '70',
    '--glass-base': hsl(h, s, .975) + 'dc', '--glass-rim': hsl(h, s * .6, .57) + '70', '--glass-reflection': '#ffffffed', '--glass-sheen': hsl(h, s, .99) + '89', '--glass-inset': '#ffffffd6' };
}

const valid = v => typeof v === 'string' && /^#[0-9a-f]{6}$/i.test(v);
// Browser privacy settings can throw when the storage property itself is read. Keep the Board usable without persistence.
const browserStorage = () => { try { return globalThis.localStorage; } catch { return null; } };
export function loadPalette(storage = browserStorage()) {
  try {
    const saved = JSON.parse(storage.getItem(STORE) || 'null');
    if (saved && (saved.mode === 'dark' || saved.mode === 'light'))
      return { mode: saved.mode, primary: valid(saved.primary) ? saved.primary : null, secondary: valid(saved.secondary) ? saved.secondary : null };
    return defaultPalette(storage.getItem(LEGACY) === 'light' ? 'light' : 'dark');
  } catch { return defaultPalette('dark'); }
}

export function applyPalette(palette, root = document.documentElement) {
  root.dataset.theme = palette.mode;
  for (const name of [...ACCENT, ...SURFACE]) root.style.removeProperty(name);
  const surfaces = palette.secondary ? surfaceTokens(palette.secondary, palette.mode) : {};
  const { field, paper } = surfaces['--field'] ? { field: surfaces['--field'], paper: surfaces['--paper'] } : PINK[palette.mode];
  const accents = palette.primary ? accentTokens(palette.primary, palette.mode, field, paper) : {};
  for (const [name, value] of Object.entries({ ...surfaces, ...accents })) root.style.setProperty(name, value);
  root.dataset.palette = palette.primary || palette.secondary ? 'custom' : 'pink';
}

const CSS = `
.theme-panel{position:fixed;z-index:40;top:calc(var(--dock-inset) + var(--chrome-size) + 8px);right:var(--dock-inset);width:min(300px,calc(100vw - 2*var(--dock-inset)));
 max-height:calc(100vh - var(--dock-inset)*2 - var(--chrome-size) - 8px);overflow:auto;padding:14px;border-radius:var(--radius-dialog);border:1px solid var(--glass-rim);
 background:var(--glass-base);backdrop-filter:blur(18px) saturate(1.3);box-shadow:var(--glass-shadow);color:var(--ink);font-size:13px;display:grid;gap:12px}
.theme-panel h2{font-size:14px;font-weight:650}
.theme-panel .tp-label{font-size:11px;letter-spacing:.06em;text-transform:uppercase;color:var(--muted)}
.theme-panel .tp-row{display:grid;grid-template-columns:1fr 1fr;gap:6px}
.theme-panel button{border:1px solid var(--line);background:var(--paper);border-radius:var(--radius-control);padding:7px 9px;display:flex;align-items:center;gap:8px;min-height:34px;text-align:left}
.theme-panel button[aria-pressed=true]{border-color:var(--accent);box-shadow:inset 0 0 0 1px var(--accent)}
.theme-panel .tp-swatch{width:18px;height:18px;border-radius:50%;flex:none;border:1px solid var(--control-line)}
.theme-panel .tp-preset .tp-swatch{background:conic-gradient(var(--a) 0 50%,var(--f) 0)}
.theme-panel .tp-slot{display:grid;grid-template-columns:auto 1fr;column-gap:8px}
.theme-panel .tp-slot small{grid-column:2;color:var(--muted);font-size:11px;line-height:1.25}
.theme-panel .tp-wheel{position:relative;width:180px;height:180px;margin:2px auto;border-radius:50%;touch-action:none;cursor:crosshair;
 background:radial-gradient(circle closest-side,#fff,#fff0),conic-gradient(from 90deg,#f00,#f0f,#00f,#0ff,#0f0,#ff0,#f00)}
.theme-panel .tp-wheel:focus-visible{outline-offset:4px}
.theme-panel .tp-dot{position:absolute;width:18px;height:18px;margin:-9px 0 0 -9px;border-radius:50%;border:2px solid #fff;box-shadow:0 0 0 1px #0008,0 2px 6px #0006;pointer-events:none}
.theme-panel .tp-hex{display:flex;gap:6px;align-items:center}
.theme-panel input{flex:1;min-width:0;font-family:var(--font-data);font-size:12px;padding:7px 8px;border-radius:var(--radius-control);border:1px solid var(--control-line);background:var(--paper);color:var(--ink)}
.theme-panel .tp-note{font-size:11px;color:var(--muted)}
`;
// External deployments ship these same styles as a reviewed stylesheet instead of weakening their style-src CSP.
export const themeCustomizerCSS = CSS;

const PALETTE_ICON = '<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3a9 9 0 1 0 0 18c1.1 0 1.8-.9 1.8-1.8 0-.5-.2-.9-.5-1.2-.3-.3-.5-.7-.5-1.2 0-1 .8-1.8 1.8-1.8H16a5 5 0 0 0 5-5c0-3.9-4-7-9-7Z"/><circle cx="7.5" cy="11" r="1.1" fill="currentColor"/><circle cx="10" cy="7" r="1.1" fill="currentColor"/><circle cx="14.5" cy="7" r="1.1" fill="currentColor"/></svg>';

export function initThemeCustomizer(button, themeColor, { storage = browserStorage(), onChange, externalStyles = false } = {}) {
  let palette = loadPalette(storage), slot = 'primary';
  const save = () => { try { storage.setItem(STORE, JSON.stringify(palette)); storage.setItem(LEGACY, palette.mode); } catch {} };
  const commit = () => {
    applyPalette(palette);
    if (themeColor) themeColor.content = getComputedStyle(document.documentElement).getPropertyValue('--field').trim();
    save(); render(); onChange?.(palette);
  };

  if (!externalStyles) { const style = document.createElement('style'); style.textContent = CSS; document.head.append(style); }
  button.innerHTML = PALETTE_ICON;
  button.setAttribute('aria-label', 'Customize colors');
  button.setAttribute('aria-haspopup', 'dialog');
  button.setAttribute('aria-expanded', 'false');

  const panel = document.createElement('div');
  panel.className = 'theme-panel'; panel.id = 'theme-panel'; panel.hidden = true;
  panel.setAttribute('role', 'dialog'); panel.setAttribute('aria-label', 'Colors');
  button.setAttribute('aria-controls', panel.id);
  panel.innerHTML = `<h2>Colors</h2>
    <div class="tp-label">Default</div>
    <div class="tp-row">
      <button type="button" class="tp-preset" data-preset="dark"><span class="tp-swatch"></span>Pink · Dark</button>
      <button type="button" class="tp-preset" data-preset="light"><span class="tp-swatch"></span>Pink · Light</button>
    </div>
    <div class="tp-label">Custom</div>
    <div class="tp-row">
      <button type="button" data-mode="dark">Dark base</button>
      <button type="button" data-mode="light">Light base</button>
    </div>
    <div class="tp-row">
      <button type="button" class="tp-slot" data-slot="primary"><span class="tp-swatch"></span>Primary<small>Buttons, links, selection</small></button>
      <button type="button" class="tp-slot" data-slot="secondary"><span class="tp-swatch"></span>Secondary<small>Background tint</small></button>
    </div>
    <div class="tp-wheel" role="slider" tabindex="0" aria-label="Color wheel" aria-valuemin="0" aria-valuemax="359"><span class="tp-dot"></span></div>
    <div class="tp-hex"><input aria-label="Hex color" maxlength="7" spellcheck="false" autocomplete="off"><button type="button" data-reset>Default</button></div>
    <p class="tp-note">Brightness is set automatically so text stays readable in either base. Saved on this browser only.</p>`;
  document.body.append(panel);
  // CSSOM assignments work with the external board's strict style policy; inline HTML style attributes do not.
  for (const preset of panel.querySelectorAll('[data-preset]')) {
    preset.style.setProperty('--a', PINK[preset.dataset.preset].accent);
    preset.style.setProperty('--f', PINK[preset.dataset.preset].field);
  }

  const $ = s => panel.querySelector(s), wheel = $('.tp-wheel'), dot = $('.tp-dot'), hex = $('input');
  const shown = () => palette[slot] || (slot === 'primary' ? PINK[palette.mode].accent : getComputedStyle(document.documentElement).getPropertyValue('--paper').trim() || PINK[palette.mode].paper);

  function render() {
    for (const b of panel.querySelectorAll('[data-preset]')) b.setAttribute('aria-pressed', String(!palette.primary && !palette.secondary && palette.mode === b.dataset.preset));
    for (const b of panel.querySelectorAll('[data-mode]')) b.setAttribute('aria-pressed', String(palette.mode === b.dataset.mode));
    for (const b of panel.querySelectorAll('[data-slot]')) {
      b.setAttribute('aria-pressed', String(slot === b.dataset.slot));
      b.querySelector('.tp-swatch').style.background = b.dataset.slot === 'primary' ? 'var(--accent)' : 'var(--field)';
    }
    const value = shown(), [h, s] = hexToHsl(value), r = clamp(s) * 90;
    dot.style.left = 90 + r * Math.cos(h * Math.PI / 180) + 'px';
    dot.style.top = 90 - r * Math.sin(h * Math.PI / 180) + 'px';
    dot.style.background = hsl(h, s, .5);
    wheel.setAttribute('aria-valuenow', String(Math.round(h)));
    wheel.setAttribute('aria-valuetext', `${slot} hue ${Math.round(h)}°, saturation ${Math.round(s * 100)}%`);
    if (document.activeElement !== hex) hex.value = palette[slot] || '';
    hex.placeholder = value;
    $('[data-reset]').disabled = !palette[slot];
  }

  const pick = (h, s) => { palette = { ...palette, [slot]: hsl((h + 360) % 360, clamp(s), .5) }; commit(); };
  const fromPointer = event => {
    const box = wheel.getBoundingClientRect(), x = event.clientX - box.left - box.width / 2, y = box.top + box.height / 2 - event.clientY;
    pick(Math.atan2(y, x) * 180 / Math.PI, Math.hypot(x, y) / (box.width / 2));
  };
  wheel.addEventListener('pointerdown', event => { wheel.setPointerCapture(event.pointerId); fromPointer(event); });
  wheel.addEventListener('pointermove', event => { if (wheel.hasPointerCapture(event.pointerId)) fromPointer(event); });
  wheel.addEventListener('keydown', event => {
    const [h, s] = hexToHsl(shown()), step = event.shiftKey ? 15 : 5;
    const moves = { ArrowLeft: [h + step, s], ArrowRight: [h - step, s], ArrowUp: [h, s + .05], ArrowDown: [h, s - .05] };
    if (moves[event.key]) { event.preventDefault(); pick(...moves[event.key]); }
  });
  hex.addEventListener('input', () => {
    const v = hex.value.trim().replace(/^([0-9a-f]{6})$/i, '#$1');
    if (valid(v)) { palette = { ...palette, [slot]: v.toLowerCase() }; commit(); }
  });
  hex.addEventListener('blur', render);
  panel.addEventListener('click', event => {
    const b = event.target.closest('button'); if (!b) return;
    if (b.dataset.preset) palette = { mode: b.dataset.preset, primary: null, secondary: null };
    else if (b.dataset.mode) palette = { ...palette, mode: b.dataset.mode };
    else if (b.dataset.slot) { slot = b.dataset.slot; return render(); }
    else if ('reset' in b.dataset) palette = { ...palette, [slot]: null };
    else return;
    commit();
  });

  const open = value => { panel.hidden = !value; button.setAttribute('aria-expanded', String(value)); if (value) { render(); wheel.focus({ preventScroll: true }); } };
  button.addEventListener('click', () => open(panel.hidden));
  document.addEventListener('pointerdown', event => { if (!panel.hidden && !panel.contains(event.target) && !button.contains(event.target)) open(false); });
  document.addEventListener('keydown', event => { if (event.key === 'Escape' && !panel.hidden) { open(false); button.focus(); } });

  commit();
  return { get palette() { return palette; }, open };
}
