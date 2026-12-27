// Endpoint-free DOM scaffold for the external adapter; interactions and drawing stay in the common canvas module.
// Keep all user text out of this template. Render user content through the escaped drawing/DOM APIs.
export const surfaceMarkup = `  <section id="canvas-view" class="canvas-view" data-embedded role="tabpanel" aria-labelledby="dashboard-tab">
    <svg id="canvas-stage" aria-label="Vector drawing surface" tabindex="0" xmlns="http://www.w3.org/2000/svg">
      <defs>
        <pattern id="canvas-grid" width="24" height="24" patternUnits="userSpaceOnUse"><circle cx="1" cy="1" r="0.85"></circle></pattern>
        <marker id="arrow-tip" markerWidth="7" markerHeight="7" refX="6" refY="3.5" orient="auto" markerUnits="strokeWidth"><path d="M0 0L7 3.5L0 7Z" fill="context-stroke"></path></marker>
      </defs>
      <rect width="100%" height="100%" fill="url(#canvas-grid)"></rect>
      <g id="canvas-world"><g id="canvas-items"></g><g id="canvas-draft" pointer-events="none"></g></g>
      <g id="canvas-overlay" pointer-events="none"></g>
      <g id="canvas-peers" pointer-events="none"></g>
    </svg>

    <div class="tool-dock" id="tool-dock" data-edge="left">
      <button class="chrome-button active-tool" id="active-tool" type="button" aria-label="Choose tool" aria-describedby="dock-instructions" aria-expanded="false" aria-controls="tool-palette dock-actions">
        <span id="active-tool-icon"></span><span class="chooser-chevron" aria-hidden="true">›</span>
      </button>
      <div class="tool-palette dock-track dock-leading" id="tool-palette" role="group" aria-label="Drawing tools" hidden>
        <button class="chrome-button" type="button" data-tool="select" aria-label="Select" aria-keyshortcuts="V"></button>
        <button class="chrome-button" type="button" data-tool="lasso" aria-label="Lasso" aria-keyshortcuts="L"></button>
        <button class="chrome-button" type="button" data-tool="pan" aria-label="Pan" aria-keyshortcuts="H Space"></button>
        <button class="chrome-button" type="button" data-tool="pen" aria-label="Pen" aria-keyshortcuts="P"></button>
        <button class="chrome-button" type="button" data-tool="eraser" aria-label="Eraser" aria-keyshortcuts="E"></button>
        <button class="chrome-button" type="button" data-tool="box" aria-label="Box" aria-keyshortcuts="B"></button>
      </div>
      <div id="dock-actions" class="dock-actions dock-track dock-trailing" role="group" aria-label="More tools, settings and history" hidden>
        <button class="chrome-button" type="button" data-tool="ellipse" aria-label="Ellipse" aria-keyshortcuts="O"></button>
        <button class="chrome-button" type="button" data-tool="arrow" aria-label="Arrow" aria-keyshortcuts="A"></button>
        <button class="chrome-button" type="button" data-tool="text" aria-label="Text" aria-keyshortcuts="T"></button>
        <span class="dock-divider" aria-hidden="true"></span>
        <button class="chrome-button" type="button" id="board-menu-button" aria-label="Board options" aria-expanded="false" aria-controls="board-menu">
          <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round"><path d="M5 12h.01m7 0h.01m7 0h.01"></path></svg>
        </button>
        <button class="chrome-button" type="button" id="tool-settings" aria-label="Tool settings"><span class="tool-color"></span></button>
        <button class="chrome-button" id="undo-edit" type="button" aria-label="Undo" aria-keyshortcuts="Control+Z Meta+Z" disabled>
          <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M9 6 5 10l4 4m-4-4h9a4 4 0 1 1 0 8h-3"></path></svg>
        </button>
        <button class="chrome-button" id="redo-edit" type="button" aria-label="Redo" aria-keyshortcuts="Control+Shift+Z Meta+Shift+Z" disabled>
          <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="m15 6 4 4-4 4m4-4h-9a4 4 0 1 0 0 8h3"></path></svg>
        </button>
      </div>
    </div>
    <div id="board-menu" class="floating-menu" hidden>
      <button type="button" id="edit-workspace">Rename board</button>
      <button type="button" id="add-item">Add card or note</button>
      <button type="button" id="share-board"><span id="share-label">Copy board link</span></button>
      <label class="dock-position-control" for="dock-position">Toolbar position
        <select id="dock-position">
          <option value="top">Top</option>
          <option value="left" selected>Left</option>
          <option value="right">Right</option>
          <option value="bottom">Bottom</option>
        </select>
      </label>
      <p id="save-state" role="status" hidden></p>
    </div>
    <span id="dock-instructions" class="sr-only">Drag to dock on any edge, or choose a toolbar position from the Board menu.</span>
    <span id="dock-announcement" class="sr-only" role="status"></span>
    <div id="dock-target" class="dock-target" aria-hidden="true" hidden></div>

    <div id="selection-count" class="sr-only" aria-live="polite"></div>
    <div class="canvas-zoom" aria-label="Canvas zoom">
      <button id="zoom-out" type="button" aria-label="Zoom out">−</button>
      <button id="canvas-zoom" type="button" aria-label="Reset zoom">100%</button>
      <button id="zoom-in" type="button" aria-label="Zoom in">+</button>
      <button id="fit-canvas" type="button" title="Fit drawing (F)">Fit</button>
    </div>
  </section>
  <div id="context-menu" class="context-menu" hidden>
    <strong id="context-title">Tool settings</strong>
    <div id="context-colors" class="swatches" role="group" aria-label="Color"></div>
    <label id="stroke-settings">Stroke <input id="stroke-width" type="range" min="1" max="24" value="3"></label>
    <fieldset id="eraser-settings" class="eraser-settings" hidden>
      <legend>Erase mode</legend>
      <div class="segmented-picker">
        <label><input class="sr-only" type="radio" name="erase-mode" value="partial" checked><span>Partial</span></label>
        <label><input class="sr-only" type="radio" name="erase-mode" value="stroke"><span>Whole stroke</span></label>
      </div>
    </fieldset>
    <div class="context-actions">
      <button id="context-undo" type="button">Undo</button><button id="context-redo" type="button">Redo</button>
    </div>
  </div>
  <div id="quick-wheel" class="quick-wheel" aria-label="Quick tools" hidden>
    <span data-wheel="pen">Pen</span><span data-wheel="eraser">Eraser</span><span data-wheel="undo">Undo</span><span data-wheel="redo">Redo</span><span class="wheel-center">Cancel</span>
  </div>

`;
