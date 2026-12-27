const SVG_NS = 'http://www.w3.org/2000/svg';
const MAX_POINTS = 1200;
const MAX_CATEGORIES = 40;
const MAX_NUMBER = 1e100;
const SERIES_COLORS = ['#82b9ff', '#65ddb1', '#ff9cc8', '#ffc46b', '#c5a9fa', '#ff897f'];
const LINE_DASHES = ['', '8 3', '2 3', '10 3 2 3', '5 3', '14 3'];
const operations = new Map([
  ['add', [2, (a, b) => a + b]], ['sub', [2, (a, b) => a - b]],
  ['mul', [2, (a, b) => a * b]], ['div', [2, (a, b) => a / b]],
  ['pow', [2, Math.pow]], ['min', [2, Math.min]], ['max', [2, Math.max]],
  ['neg', [1, value => -value]], ['abs', [1, Math.abs]], ['sqrt', [1, Math.sqrt]],
  ['sin', [1, Math.sin]], ['cos', [1, Math.cos]], ['tan', [1, Math.tan]],
  ['exp', [1, Math.exp]], ['log', [1, Math.log]], ['floor', [1, Math.floor]],
  ['ceil', [1, Math.ceil]], ['round', [1, Math.round]],
]);

function valid(test, message) {
  if (!test) throw new TypeError(message);
}

function record(value, keys, name) {
  valid(value && typeof value === 'object' && !Array.isArray(value), `${name} must be an object.`);
  valid(Object.keys(value).every(key => keys.includes(key)), `${name} has an unsupported field.`);
}

function label(value, max, name) {
  valid(typeof value === 'string' && value.trim() && value.length <= max &&
    !/[\u0000-\u001f\u007f-\u009f\ud800-\udfff\ufffe\uffff]/u.test(value),
  `${name} must be one line of text, up to ${max} characters.`);
  return value.trim();
}

function isNumber(value) {
  return Number.isFinite(value) && Math.abs(value) <= MAX_NUMBER;
}

function quantity(value, name) {
  valid(isNumber(value), `${name} must be a finite number with magnitude at most 1e100.`);
  return value;
}

function expression(source, controls, allowX) {
  let nodes = 0;

  function compile(node, depth) {
    valid(++nodes <= 64 && depth <= 14, 'A formula can contain up to 64 nodes and 14 nested levels.');
    if (isNumber(node)) return () => node;
    if (Array.isArray(node)) {
      const operation = operations.get(node[0]);
      valid(operation && node.length === operation[0] + 1, 'A formula has an unsupported operation or wrong number of arguments.');
      const args = node.slice(1).map(arg => compile(arg, depth + 1));
      return (params, x) => {
        const values = args.map(arg => arg(params, x));
        return values.every(Number.isFinite) ? operation[1](...values) : NaN;
      };
    }
    record(node, ['var', 'param'], 'A formula reference');
    valid(Object.keys(node).length === 1, 'A formula reference must have one field.');
    if (Object.hasOwn(node, 'var')) {
      valid(allowX && node.var === 'x', 'Only a chart formula can refer to x.');
      return (_, x) => x;
    }
    valid(controls.get(node.param)?.numeric, 'A formula must refer to a declared numeric control.');
    return params => params.get(node.param);
  }

  return compile(source, 1);
}

function parseControl(input) {
  record(input, ['id', 'type', 'label', 'value', 'min', 'max', 'step', 'options'], 'A control');
  valid(typeof input.id === 'string' && /^[A-Za-z][A-Za-z0-9_-]{0,31}$/.test(input.id), 'A control id must start with a letter and have up to 32 letters, numbers, hyphens or underscores.');
  const { id, type, value, min, max, step } = input;
  const name = label(input.label, 64, 'A control label');
  if (type === 'toggle') {
    valid(typeof value === 'boolean' && min === undefined && max === undefined && step === undefined && input.options === undefined, 'A toggle needs a true or false value.');
    return { id, type, name, value };
  }
  if (type === 'select') {
    valid(min === undefined && max === undefined && step === undefined && Array.isArray(input.options) &&
      input.options.length >= 1 && input.options.length <= 16, 'A select needs between 1 and 16 choices.');
    const options = input.options.map(option => {
      record(option, ['label', 'value'], 'A select choice');
      return {
        name: label(option.label, 64, 'A choice label'),
        value: typeof option.value === 'string' ? label(option.value, 64, 'A choice value') : quantity(option.value, 'A choice value'),
      };
    });
    const values = new Set(options.map(option => option.value));
    valid(values.size === options.length && values.has(value), 'Select choices need distinct values, including the initial value.');
    return { id, type, name, value, options, numeric: options.every(option => isNumber(option.value)) };
  }
  valid((type === 'slider' || type === 'number') && input.options === undefined, 'A control type must be slider, number, select or toggle.');
  const span = quantity(max, 'A maximum') - quantity(min, 'A minimum');
  valid(span > 0 && quantity(step, 'A step') > 0 && step <= span && span / step <= 1e6, 'A numeric range needs a positive step and at most one million steps.');
  const offset = (quantity(value, 'An initial value') - min) / step;
  const tolerance = Math.max(1, Math.abs(offset)) * Number.EPSILON * 8;
  valid(value >= min && value <= max && Math.abs(offset - Math.round(offset)) <= tolerance, 'The initial value must be in range and align with the step.');
  return { id, type, name, value, min, max, step, numeric: true };
}

function parseChart(input, controls) {
  record(input, ['type', 'title', 'xLabel', 'yLabel', 'series'], 'The chart');
  const { type } = input;
  valid(['line', 'bar', 'scatter'].includes(type), 'A chart type must be line, bar or scatter.');
  const title = label(input.title, 110, 'The chart title');
  const xLabel = label(input.xLabel, 64, 'The horizontal axis label');
  const yLabel = label(input.yLabel, 64, 'The vertical axis label');
  valid(Array.isArray(input.series) && input.series.length >= 1 && input.series.length <= SERIES_COLORS.length, 'A chart needs between 1 and 6 series.');
  let pointCount = 0;
  const categories = new Set();
  const names = new Set();
  const series = input.series.map((item, index) => {
    record(item, ['name', 'points', 'model', 'visibleWhen'], 'A series');
    const name = label(item.name, 64, 'A series name');
    valid(!names.has(name), 'Series names must be distinct.');
    names.add(name);

    let visibleWhen;
    if (Object.hasOwn(item, 'visibleWhen')) {
      record(item.visibleWhen, ['control', 'equals'], 'A series visibility condition');
      const { control, equals } = item.visibleWhen;
      const source = controls.get(control);
      valid((source?.type === 'toggle' && typeof equals === 'boolean') ||
        (source?.type === 'select' && source.options.some(option => option.value === equals)), 'A visibility condition needs a declared toggle or select choice.');
      visibleWhen = { control, equals };
    }

    const hasPoints = Object.hasOwn(item, 'points');
    valid(hasPoints !== Object.hasOwn(item, 'model'), 'A series needs either points or a formula model.');
    if (hasPoints) {
      valid(Array.isArray(item.points) && item.points.length > 0 && (pointCount += item.points.length) <= MAX_POINTS, 'A chart can contain up to 1,200 points across its series.');
      const seen = new Set();
      const points = item.points.map(pair => {
        valid(Array.isArray(pair) && pair.length === 2, 'Each point needs one x value and one y value.');
        const x = type === 'bar' && typeof pair[0] === 'string' ? label(pair[0], 64, 'A bar category') : quantity(pair[0], 'An x value');
        const y = pair[1] === null ? null : quantity(pair[1], 'A y value');
        if (type === 'bar') {
          valid(!seen.has(x), 'A bar series can contain each category only once.');
          seen.add(x);
          categories.add(x);
          valid(categories.size <= MAX_CATEGORIES, 'A bar chart can contain up to 40 categories.');
        }
        return [x, y];
      });
      return { name, index, points, visibleWhen };
    }

    valid(type !== 'bar' && controls.size > 0, 'A formula model needs a line or scatter chart in a controls block.');
    record(item.model, ['x', 'y'], 'A formula model');
    record(item.model.x, ['min', 'max', 'samples'], 'A formula model’s x range');
    const { min, max, samples } = item.model.x;
    valid(quantity(max, 'A model maximum') > quantity(min, 'A model minimum') &&
      Number.isInteger(samples) && samples >= 2 && samples <= 601 && (pointCount += samples) <= MAX_POINTS,
    'A model needs an increasing x range with 2 to 601 samples and at most 1,200 points across the chart.');
    const compute = expression(item.model.y, controls, true);
    const xValues = Array.from({ length: samples }, (_, i) => i === samples - 1 ? max : min + (max - min) * (i / (samples - 1)));
    return { name, index, model: { compute, xValues }, visibleWhen };
  });
  return { type, title, xLabel, yLabel, series };
}

function parseVisual(spec, kind) {
  const isControls = kind === 'lambda-controls' || (kind === undefined && spec && Object.hasOwn(spec, 'controls'));
  const controls = new Map();
  if (!isControls) return { chart: parseChart(spec, controls) };

  record(spec, ['title', 'controls', 'chart', 'outputs'], 'The controls block');
  const title = label(spec.title, 110, 'The controls title');
  valid(Array.isArray(spec.controls) && spec.controls.length >= 1 && spec.controls.length <= 8, 'A controls block needs between 1 and 8 controls.');
  for (const item of spec.controls) {
    const control = parseControl(item);
    valid(!controls.has(control.id), 'Control ids must be distinct.');
    controls.set(control.id, control);
  }
  let outputs = [];
  if (Object.hasOwn(spec, 'outputs')) {
    valid(Array.isArray(spec.outputs) && spec.outputs.length >= 1 && spec.outputs.length <= 8, 'A controls block can show up to 8 results.');
    outputs = spec.outputs.map(output => {
      record(output, ['label', 'value'], 'A calculated output');
      return { name: label(output.label, 64, 'An output label'), compute: expression(output.value, controls, false) };
    });
  }
  const chart = Object.hasOwn(spec, 'chart') ? parseChart(spec.chart, controls) : null;
  valid(chart || outputs.length, 'A controls block needs a chart or calculated outputs.');
  return { title, controls, chart, outputs };
}

function html(tag, className, content) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (content !== undefined) node.textContent = content;
  return node;
}

function svg(tag, attributes, content) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, value);
  if (content !== undefined) node.textContent = content;
  return node;
}

function button(text, action) {
  const node = html('button', 'talk-visual-button', text);
  node.type = 'button';
  node.addEventListener('click', action);
  return node;
}

function shortened(text, maximum) {
  const chars = Array.from(String(text));
  return chars.length <= maximum ? chars.join('') : `${chars.slice(0, maximum - 1).join('')}…`;
}

function svgText(parent, value, x, y, attributes = {}) {
  parent.append(svg('text', { x, y, ...attributes }, value));
}

function formatNumber(value, precision) {
  return String(precision === undefined ? value : Number(value.toPrecision(precision)));
}

function extent(values, includeZero = false) {
  const low = Math.min(...values, ...(includeZero ? [0] : []));
  const high = Math.max(...values, ...(includeZero ? [0] : []));
  if (low !== high) return [low, high];
  if (includeZero) return [0, 1];
  const padding = low === 0 ? 1 : Math.max(Math.abs(low) * 0.06, Number.MIN_VALUE);
  return [low - padding, high + padding];
}

function ticks([min, max], count) {
  const values = [...new Set(Array.from({ length: count }, (_, i) => i === count - 1 ? max : min + (max - min) * (i / (count - 1))))];
  let labels = values.map(value => formatNumber(value, 4));
  if (new Set(labels).size < values.length) labels = values.map(value => formatNumber(value));
  return values.map((value, i) => [value, labels[i]]);
}

function chartData(chart, params) {
  const series = [];
  const rows = new Map();
  const categories = new Map();
  for (const item of chart.series) {
    if (item.visibleWhen && params.get(item.visibleWhen.control) !== item.visibleWhen.equals) continue;
    const values = item.points ?? item.model.xValues.map(x => {
      const y = item.model.compute(params, x);
      return [x, isNumber(y) ? y : null];
    });
    const points = values.map(([x, y], index) => {
      if (chart.type === 'bar' && !categories.has(x)) categories.set(x, categories.size);
      const point = { x, y, name: item.name, key: `${item.index}-${index}` };
      if (y !== null) rows.set(point.key, point);
      return point;
    });
    series.push({ ...item, points });
  }
  return { series, rows, categories };
}

function drawChart(chart, { series, rows, categories }) {
  const width = 720;
  const plot = { left: 100, right: 691, top: 61, bottom: 277 };
  const height = 336 + Math.ceil(series.length / 3) * 24;
  const canvas = svg('svg', {
    role: 'img', 'aria-label': `${chart.title}. ${chart.type} chart. Horizontal axis ${chart.xLabel}. Vertical axis ${chart.yLabel}.`,
    viewBox: `0 0 ${width} ${height}`, width, height, 'font-family': 'system-ui, sans-serif',
  });
  canvas.append(svg('title', {}, chart.title), svg('desc', {}, `${chart.type} chart of ${chart.yLabel} by ${chart.xLabel}.`));
  canvas.append(svg('rect', { width, height, rx: 9, fill: '#191920', 'data-tone': 'surface' }));
  const ink = { fill: '#f4f1f5', 'data-tone': 'ink' };
  const muted = { fill: '#b7afbf', 'data-tone': 'muted' };
  svgText(canvas, shortened(chart.title, 61), 22, 33, { ...ink, 'font-size': 20, 'font-weight': 650 });
  svgText(canvas, shortened(chart.xLabel, 54), (plot.left + plot.right) / 2, 322, { ...ink, 'font-size': 14, 'text-anchor': 'middle' });
  svgText(canvas, shortened(chart.yLabel, 28), 20, 169, { ...ink, 'font-size': 14, 'text-anchor': 'middle', transform: 'rotate(-90 20 169)' });

  const marks = new Map();
  if (!rows.size) svgText(canvas, 'No values to display', width / 2, 171, { ...muted, 'text-anchor': 'middle' });
  else {
    const bar = chart.type === 'bar';
    const data = [...rows.values()];
    const xDomain = bar ? null : extent(series.flatMap(item => item.points.map(point => point.x)));
    const yDomain = extent(data.map(point => point.y), bar);
    const band = (plot.right - plot.left) / Math.max(1, categories.size);
    const scaleX = x => bar ? plot.left + band * (categories.get(x) + 0.5) :
      plot.left + (plot.right - plot.left) * ((x - xDomain[0]) / (xDomain[1] - xDomain[0]));
    const scaleY = y => plot.bottom - (plot.bottom - plot.top) * ((y - yDomain[0]) / (yDomain[1] - yDomain[0]));
    const axis = { stroke: '#787080', 'data-tone': 'axis' };
    const grid = { stroke: '#38333f', 'data-tone': 'grid' };
    for (const [value, tick] of ticks(yDomain, 5)) {
      const y = scaleY(value);
      canvas.append(svg('line', { x1: plot.left, x2: plot.right, y1: y, y2: y, ...grid }));
      svgText(canvas, shortened(tick, 15), plot.left - 9, y + 4, { ...muted, 'font-size': 11, 'text-anchor': 'end' });
    }
    canvas.append(svg('path', { d: `M ${plot.left} ${plot.top} V ${plot.bottom} H ${plot.right}`, fill: 'none', ...axis }));
    if (bar && yDomain[0] < 0 && yDomain[1] > 0) {
      const zero = scaleY(0);
      canvas.append(svg('line', { x1: plot.left, x2: plot.right, y1: zero, y2: zero, ...axis }));
    }
    const xTicks = bar ? [...categories.keys()].filter((_, i) => i % Math.ceil(categories.size / 7) === 0).map(value => [value, value]) : ticks(xDomain, 5);
    for (const [value, tick] of xTicks) {
      const x = scaleX(value);
      canvas.append(svg('line', { x1: x, x2: x, y1: plot.bottom, y2: plot.bottom + 4, ...axis }));
      svgText(canvas, shortened(tick, 13), x, plot.bottom + 19, { ...muted, 'font-size': 11, 'text-anchor': 'middle' });
    }

    const barWidth = Math.min(38, band * 0.78 / series.length);
    series.forEach(({ index, points }, slot) => {
      const group = svg('g', { color: SERIES_COLORS[index], 'data-series': index });
      if (chart.type === 'line') {
        let next = 'M';
        const commands = [];
        for (const { x, y } of points) {
          if (y === null) next = 'M';
          else {
            commands.push(`${next} ${scaleX(x)} ${scaleY(y)}`);
            next = 'L';
          }
        }
        group.append(svg('path', { d: commands.join(' '), fill: 'none', stroke: 'currentColor', 'stroke-width': 2.5, 'stroke-dasharray': LINE_DASHES[index] || 'none', 'pointer-events': 'none' }));
      }
      for (const point of points) {
        if (point.y === null) continue;
        const x = scaleX(point.x);
        const y = scaleY(point.y);
        const common = { fill: 'currentColor', 'data-point': point.key, class: 'talk-visual-mark' };
        const mark = bar ? svg('rect', {
          ...common, x: x + barWidth * (slot - (series.length - 1) / 2 - 0.44), y: point.y === 0 ? y - 0.5 : Math.min(y, scaleY(0)),
          width: barWidth * 0.88, height: Math.max(1, Math.abs(y - scaleY(0))), rx: 1,
        }) : svg('circle', { ...common, cx: x, cy: y, r: chart.type === 'line' ? 3 : 4.5, stroke: 'transparent', 'stroke-width': 11, 'paint-order': 'stroke fill' });
        marks.set(point.key, mark);
        group.append(mark);
      }
      canvas.append(group);
    });
  }

  series.forEach(({ index, name }, slot) => {
    const x = 23 + (slot % 3) * 229;
    const y = 348 + Math.floor(slot / 3) * 24;
    const legend = svg('g', { color: SERIES_COLORS[index], 'data-series': index });
    if (chart.type === 'line') legend.append(svg('line', { x1: x, x2: x + 19, y1: y, y2: y, stroke: 'currentColor', 'stroke-width': 3, 'stroke-dasharray': LINE_DASHES[index] || 'none' }));
    else legend.append(svg('circle', { cx: x + 8, cy: y, r: 4.5, fill: 'currentColor' }));
    svgText(legend, shortened(name, 26), x + 26, y + 4, { ...ink, 'font-size': 12 });
    legend.append(svg('title', {}, name));
    canvas.append(legend);
  });
  return { canvas, marks };
}

function csvCell(value) {
  if (typeof value === 'number') return String(value);
  const text = /^\s*[=+@-]/u.test(value) ? `'${value}` : value;
  return `"${text.replaceAll('"', '""')}"`;
}

function download(data, mime, title, extension) {
  const name = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 65) || 'chart';
  const url = URL.createObjectURL(new Blob([data], { type: mime }));
  const link = html('a');
  link.href = url;
  link.download = `${name}.${extension}`;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}

function chartView(chart, onAsk, describeParams = () => '') {
  const root = html('figure', 'talk-visual-chart');
  const stage = html('div', 'talk-visual-plot');
  stage.tabIndex = 0;
  stage.setAttribute('role', 'region');
  stage.setAttribute('aria-label', `${chart.title} plot`);
  const info = html('p', 'talk-visual-reading');
  const announce = html('span', 'talk-visual-sr');
  announce.setAttribute('role', 'status');
  const details = html('details', 'talk-visual-data');
  details.append(html('summary', '', 'Data table'));
  const toolbar = html('div', 'talk-visual-actions');
  let canvas, marks, rows, visiblePoints, hovered, selected;
  let settings = '';
  let tableDirty = true;

  function pointText(point) {
    return `${point.name} · ${chart.xLabel} = ${point.x} · ${chart.yLabel} = ${point.y}`;
  }

  function refreshReading() {
    const point = rows.get(hovered ?? selected);
    info.textContent = point ? pointText(point) : '';
    if (ask) ask.disabled = !rows.has(selected);
  }

  function select(key) {
    if (!rows.has(key)) return;
    marks.get(selected)?.classList.remove('is-selected');
    selected = key;
    marks.get(selected)?.classList.add('is-selected');
    announce.textContent = `Selected ${pointText(rows.get(key))}`;
    for (const control of details.querySelectorAll('[data-select-point]')) {
      control.setAttribute('aria-pressed', String(control.dataset.selectPoint === key));
    }
    refreshReading();
  }

  function hover(key) {
    if (key === hovered) return;
    marks.get(hovered)?.classList.remove('is-hovered');
    hovered = key;
    marks.get(hovered)?.classList.add('is-hovered');
    refreshReading();
  }

  function showTable() {
    if (!details.open || !tableDirty) return;
    details.querySelector('.talk-visual-table')?.remove();
    const wrapper = html('div', 'talk-visual-table');
    const table = html('table');
    table.append(html('caption', 'talk-visual-sr', `${chart.title} data`));
    const headings = table.createTHead().insertRow();
    for (const title of ['Series', chart.xLabel, chart.yLabel, ...(ask ? ['Selection'] : [])]) {
      const cell = html('th', '', title);
      cell.scope = 'col';
      headings.append(cell);
    }
    const body = table.createTBody();
    for (const point of visiblePoints) {
      const { key } = point;
      const row = body.insertRow();
      for (const value of [point.name, point.x, point.y ?? 'Missing']) row.insertCell().textContent = value;
      if (ask) {
        const cell = row.insertCell();
        if (point.y !== null) {
          const control = button('Select', () => select(key));
          control.dataset.selectPoint = key;
          control.setAttribute('aria-label', `Select ${pointText(point)}`);
          control.setAttribute('aria-pressed', String(selected === key));
          cell.append(control);
        }
      }
    }
    if (!visiblePoints.length) {
      const cell = body.insertRow().insertCell();
      cell.colSpan = ask ? 4 : 3;
      cell.textContent = 'No values to display';
    }
    wrapper.append(table);
    details.append(wrapper);
    tableDirty = false;
  }

  const ask = typeof onAsk === 'function' ? button('Ask Dot about selected point', () => {
    const point = rows.get(selected);
    if (point) onAsk(`Explain this point in the chart “${chart.title}”: ${pointText(point)}.${settings}`);
  }) : null;
  toolbar.dataset.talkCopyIgnore = '';
  toolbar.append(button('Download CSV', () => {
    const values = [['Series', chart.xLabel, chart.yLabel], ...visiblePoints.map(point => [point.name, point.x, point.y ?? ''])];
    const data = `\ufeff${values.map(row => row.map(csvCell).join(',')).join('\r\n')}\r\n`;
    download(data, 'text/csv;charset=utf-8', chart.title, 'csv');
  }), button('Download SVG', () => {
    const standalone = canvas.cloneNode(true);
    const data = new XMLSerializer().serializeToString(standalone);
    download(data, 'image/svg+xml;charset=utf-8', chart.title, 'svg');
  }));
  if (ask) {
    root.dataset.selectable = '';
    toolbar.append(ask);
  }
  stage.addEventListener('pointerover', event => hover(event.target.closest('[data-point]')?.dataset.point));
  stage.addEventListener('pointerleave', () => hover(undefined));
  if (ask) stage.addEventListener('click', event => select(event.target.closest('[data-point]')?.dataset.point));
  details.addEventListener('toggle', showTable);
  root.append(stage, info, announce, toolbar, details);

  return {
    root,
    update(params) {
      const data = chartData(chart, params);
      settings = describeParams(params);
      rows = data.rows;
      visiblePoints = data.series.flatMap(item => item.points);
      ({ canvas, marks } = drawChart(chart, data));
      stage.replaceChildren(canvas);
      hovered = undefined;
      if (!rows.has(selected)) selected = undefined;
      else marks.get(selected).classList.add('is-selected');
      tableDirty = true;
      refreshReading();
      showTable();
    },
  };
}

function mountControl(control, params, update) {
  const field = html('label', 'talk-visual-field');
  const name = html('span', 'talk-visual-field-name', control.name);
  const input = html(control.type === 'select' ? 'select' : 'input');
  field.append(name, input);
  let valueLabel;

  if (control.type === 'select') {
    control.options.forEach((option, index) => input.append(new Option(option.name, String(index), false, option.value === control.value)));
  } else if (control.type === 'toggle') {
    input.type = 'checkbox';
    input.checked = control.value;
  } else {
    input.type = control.type === 'slider' ? 'range' : 'number';
    input.min = control.min;
    input.max = control.max;
    input.step = control.step;
    input.value = control.value;
    if (control.type === 'slider') {
      valueLabel = html('span', 'talk-visual-range-value', input.value);
      valueLabel.setAttribute('aria-hidden', 'true');
      field.append(valueLabel);
    }
  }

  function changed() {
    let value;
    if (control.type === 'select') value = control.options[input.selectedIndex]?.value;
    else if (control.type === 'toggle') value = input.checked;
    else {
      value = input.valueAsNumber;
      const invalid = !input.validity.valid || !isNumber(value);
      input.setAttribute('aria-invalid', String(invalid));
      if (invalid) return;
    }
    if (value === undefined || value === params.get(control.id)) return;
    params.set(control.id, value);
    if (valueLabel) valueLabel.textContent = input.value;
    update();
  }

  input.addEventListener('input', changed);
  input.addEventListener('change', changed);
  return field;
}

export function renderVisual(spec, { onAsk, kind } = {}) {
  let model;
  try {
    model = parseVisual(spec, kind);
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
    return html('p', 'talk-visual-error', error.message);
  }

  const params = new Map();
  if (!model.controls) {
    const view = chartView(model.chart, onAsk);
    view.update(params);
    return view.root;
  }

  const section = html('section', 'talk-visual-controls');
  section.append(html('h3', 'talk-visual-heading', model.title));
  const fields = html('div', 'talk-visual-fields');
  section.append(fields);
  for (const { id, value } of model.controls.values()) params.set(id, value);
  const describeParams = current => {
    const settings = [...model.controls.values()].map(control => {
      const value = current.get(control.id);
      const option = control.options?.find(choice => choice.value === value);
      return `${control.name} = ${option && option.name !== String(value) ? `${option.name} (${value})` : value}`;
    });
    return ` Settings: ${settings.join(', ')}.`;
  };
  const chart = model.chart && chartView(model.chart, onAsk, describeParams);
  const outputs = html('dl', 'talk-visual-outputs');
  const results = model.outputs.map(output => {
    const item = html('div');
    const value = html('dd');
    item.append(html('dt', '', output.name), value);
    outputs.append(item);
    return { ...output, value };
  });
  if (results.length) section.append(outputs);
  if (chart) section.append(chart.root);

  function redraw() {
    for (const result of results) {
      const value = result.compute(params);
      result.value.textContent = isNumber(value) ? formatNumber(value, 12) : 'Undefined';
    }
    chart?.update(params);
  }

  let redrawPending = false;
  function scheduleRedraw() {
    if (redrawPending) return;
    redrawPending = true;
    requestAnimationFrame(() => {
      redrawPending = false;
      redraw();
    });
  }

  for (const control of model.controls.values()) fields.append(mountControl(control, params, scheduleRedraw));
  redraw();
  return section;
}
