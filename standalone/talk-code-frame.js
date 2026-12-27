// Trusted frame code. Only the dedicated worker evaluates snippets. Its
// private port is captured before evaluation, independently of worker globals.
function workerMain(config) {
  const startTimer = self.setTimeout.bind(self);
  const startInterval = self.setInterval.bind(self);
  const clearTimer = self.clearTimeout.bind(self);
  const encode = new TextEncoder();
  const AsyncFunction = (async () => {}).constructor;
  const textSlice = Function.call.bind(String.prototype.slice);
  const append = Function.call.bind(Array.prototype.push);
  const bufferLength = Function.call.bind(Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, 'byteLength').get);
  const asString = String;
  const controlledGlobals = ['Worker', 'SharedWorker', 'BroadcastChannel', 'WebSocket',
    'WebTransport', 'EventSource', 'XMLHttpRequest', 'postMessage', 'importScripts'];

  function restrictNetwork() {
    const nativeFetch = self.fetch.bind(self);
    const asRequest = self.Request;
    const asUrl = self.URL;
    const runtime = config.runtime;
    const secureFetch = (input, init) => {
      const request = new asRequest(input, init);
      const url = new asUrl(request.url);
      if (!runtime || !url.href.startsWith(runtime) || request.method !== 'GET' || url.search) {
        return Promise.reject(new TypeError('Network access is unavailable for this request.'));
      }
      return nativeFetch(url.href, { credentials: 'omit', redirect: 'error', signal: request.signal });
    };
    for (let scope = self; scope; scope = Object.getPrototypeOf(scope)) {
      if (Object.hasOwn(scope, 'fetch')) Object.defineProperty(scope, 'fetch', { value: secureFetch });
    }
    Object.defineProperty(self, 'fetch', { value: secureFetch });
    for (const name of controlledGlobals) {
      // Remove inherited copies too, so a snippet cannot obtain their native methods.
      for (let scope = self; scope; scope = Object.getPrototypeOf(scope)) {
        if (Object.hasOwn(scope, name)) Object.defineProperty(scope, name, { value: undefined });
      }
      Object.defineProperty(self, name, { value: undefined });
    }
  }

  function makeOutput(port) {
    const send = port.postMessage.bind(port);
    const files = [];
    const transfer = [];
    let size = 0;
    let characters = 0;
    let events = 0;
    let finished = false;
    let skipped = false;

    function finish(outcome) {
      if (finished) return;
      finished = true;
      send({ type: 'done', outcome, files, skipped }, transfer);
    }

    function write(stream, text) {
      if (finished) return;
      const chunk = textSlice(text, 0, config.output - characters);
      if (chunk && events < config.outputEvents) {
        send({ type: 'output', stream, text: chunk });
        characters += chunk.length;
        events++;
      }
      if (characters >= config.output || events >= config.outputEvents) finish('output-limit');
    }

    function fits(bytes) {
      const fit = files.length < config.files && bytes <= config.fileBytes && size + bytes <= config.totalFileBytes;
      if (!fit) skipped = true;
      return fit;
    }

    function file(name, data) {
      const bytes = bufferLength(data);
      if (finished || !fits(bytes)) return false;
      append(files, { name: textSlice(asString(name), 0, 200), data });
      append(transfer, data);
      size += bytes;
      return true;
    }

    return {
      write, finish, file, fits,
      skip: () => { skipped = true; },
      done: () => finished,
      running: () => send({ type: 'running' }),
    };
  }

  function errorText(error) {
    return String(error?.message ?? error).slice(0, config.output);
  }

  function format(value) {
    if (value === null || typeof value !== 'object') return String(value).slice(0, config.output);
    if (value instanceof Error) return `${value.name}: ${errorText(value)}`;
    const seen = new WeakSet();
    let entries = 0;
    try {
      return JSON.stringify(value, (_, item) => {
        if (++entries > 300) throw new RangeError();
        if (typeof item === 'bigint') return `${item}n`;
        if (typeof item === 'string') return item.slice(0, 1000);
        if (item && typeof item === 'object') {
          if (seen.has(item)) return '[Circular]';
          seen.add(item);
        }
        return item;
      }) ?? String(value);
    } catch {
      return '[Object]';
    }
  }

  async function runJavaScript(code, output) {
    const active = new Set();
    let returned = false;
    let callbacks = 0;
    const idle = () => returned && active.size === 0 && callbacks === 0;
    const finishIfIdle = () => {
      if (idle()) startTimer(() => { if (idle()) output.finish('ok'); }, 30);
    };
    const fail = error => {
      output.write('stderr', `${error instanceof Error ? `${error.name}: ` : ''}${errorText(error)}\n`);
      output.finish('error');
    };
    const timer = (schedule, repeat) => (callback, delay, ...args) => {
      if (typeof callback !== 'function') throw new TypeError('A timer callback must be a function.');
      const id = schedule(() => {
        if (!repeat) active.delete(id);
        callbacks++;
        Promise.resolve().then(() => callback(...args)).catch(fail).finally(() => {
          callbacks--;
          finishIfIdle();
        });
      }, delay);
      active.add(id);
      return id;
    };
    self.setTimeout = timer(startTimer, false);
    self.setInterval = timer(startInterval, true);
    self.clearTimeout = self.clearInterval = id => {
      active.delete(id);
      clearTimer(id);
      finishIfIdle();
    };
    self.addEventListener('unhandledrejection', event => { event.preventDefault(); fail(event.reason); });
    const log = stream => (...values) => {
      let text = '';
      for (const value of values) {
        text += (text ? ' ' : '') + format(value);
        if (text.length >= config.output) break;
      }
      output.write(stream, `${text}\n`);
    };
    const stdout = log('stdout');
    const stderr = log('stderr');
    self.console = {
      log: stdout, info: stdout, debug: stdout, table: stdout, dir: stdout,
      warn: stderr, error: stderr, assert: (pass, ...values) => { if (!pass) stderr('Assertion failed', ...values); },
    };
    self.saveFile = async (name, contents) => {
      if (typeof contents === 'string' && !output.fits(contents.length)) return false;
      if (typeof contents === 'string') contents = encode.encode(contents);
      if (contents instanceof Blob) {
        if (!output.fits(contents.size)) return false;
        contents = await contents.arrayBuffer();
      }
      if (ArrayBuffer.isView(contents)) {
        if (!output.fits(contents.byteLength)) return false;
        contents = new Uint8Array(contents.buffer, contents.byteOffset, contents.byteLength).slice().buffer;
      }
      if (!(contents instanceof ArrayBuffer)) throw new TypeError('Use text, bytes, or a Blob for saveFile.');
      if (!output.fits(contents.byteLength)) return false;
      return output.file(name, contents.slice(0));
    };
    output.running();
    try {
      const result = await new AsyncFunction(code)();
      if (result !== undefined) stdout(result);
      returned = true;
      finishIfIdle();
    } catch (error) {
      fail(error);
    }
  }

  const pythonOutput = '/talk-output';
  function collectFiles(fs, output) {
    let entries = 0;
    function visit(folder, prefix, depth) {
      for (const name of fs.readdir(folder)) {
        if (name === '.' || name === '..') continue;
        if (++entries > 300) { output.skip(); return; }
        const path = `${folder}/${name}`;
        const label = `${prefix}${name}`;
        const stat = fs.lstat(path);
        if (fs.isDir(stat.mode) && depth < 4) visit(path, `${label}/`, depth + 1);
        if (!fs.isFile(stat.mode) || !output.fits(stat.size)) continue;
        const bytes = fs.readFile(path);
        output.file(label, bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
      }
    }
    visit(pythonOutput, '', 0);
  }

  async function runPython(code, output) {
    let pyodide;
    try {
      const { loadPyodide } = await import(`${config.runtime}pyodide.mjs`);
      pyodide = await loadPyodide({ indexURL: config.runtime });
      pyodide.setStdout({ batched: text => output.write('stdout', `${text}\n`) });
      pyodide.setStderr({ batched: text => output.write('stderr', `${text}\n`) });
      pyodide.setStdin({ stdin: () => null });
      pyodide.FS.mkdir(pythonOutput);
      pyodide.FS.chdir(pythonOutput);
      pyodide.runPython("import os\nos.environ['MPLBACKEND'] = 'Agg'");
    } catch (error) {
      output.write('stderr', `The Python runtime could not load. ${errorText(error)}\n`);
      output.finish('unavailable');
      return;
    }

    try {
      await pyodide.loadPackagesFromImports(code, {
        messageCallback: () => {},
        errorCallback: text => output.write('stderr', `${text}\n`),
      });
    } catch (error) {
      output.write('stderr', `A Python package could not load. ${errorText(error)}\n`);
      output.finish('unavailable');
      return;
    }

    output.running();
    let outcome = 'ok';
    try {
      const result = await pyodide.runPythonAsync(code);
      result?.destroy?.();
    } catch (error) {
      outcome = 'error';
      output.write('stderr', `${errorText(error)}\n`);
    }
    if (output.done()) return;
    try {
      pyodide.runPython(`
def _talk_capture_plots():
    import os, sys
    sys.stdout.flush()
    sys.stderr.flush()
    pyplot = sys.modules.get('matplotlib.pyplot')
    if pyplot is None:
        return
    for number in pyplot.get_fignums()[:${config.files}]:
        filename = f'${pythonOutput}/plot-{number}.png'
        if not os.path.exists(filename):
            pyplot.figure(number).savefig(filename, dpi=100)
_talk_capture_plots()
del _talk_capture_plots
`);
    } catch (error) {
      output.write('stderr', `The plot could not be captured. ${errorText(error)}\n`);
    }
    try {
      collectFiles(pyodide.FS, output);
    } catch {
      output.skip();
    }
    output.finish(outcome);
  }

  self.onmessage = async event => {
    self.onmessage = null;
    const output = makeOutput(event.ports[0]);
    try {
      restrictNetwork();
      await (config.language === 'python' ? runPython : runJavaScript)(event.data, output);
    } catch (error) {
      output.write('stderr', `The isolated runner could not start. ${errorText(error)}\n`);
      output.finish('unavailable');
    }
  };
}

function attachWorker(event) {
  if (event.source !== window.parent || event.origin !== new URL(window.location.href).origin) return;
  if (event.data?.type !== 'talk-code-run' || typeof event.data.code !== 'string' ||
      event.data.code.length > config.code || event.ports.length !== 1) return;
  window.removeEventListener('message', attachWorker);
  const client = event.ports[0];
  const channel = new MessageChannel();
  const workerSource = `"use strict"; (${workerMain})(${JSON.stringify(config)});`;
  const url = URL.createObjectURL(new Blob([workerSource], { type: 'text/javascript' }));
  let worker;
  let done = false;
  function finish(result) {
    if (done) return;
    done = true;
    worker?.terminate();
    URL.revokeObjectURL(url);
    channel.port1.close();
    client.postMessage(result, result.files?.map(file => file.data) ?? []);
    client.close();
  }

  try {
    worker = new Worker(url, { name: 'Talk code runner' });
    worker.onerror = event => {
      event.preventDefault();
      finish({ type: 'done', outcome: 'unavailable' });
    };
    channel.port1.onmessage = event => {
      if (event.data.type === 'done') finish(event.data);
      else if (!done) client.postMessage(event.data);
    };
    worker.postMessage(event.data.code, [channel.port2]);
  } catch {
    finish({ type: 'done', outcome: 'unavailable' });
  }
}

window.addEventListener('message', attachWorker);
window.parent.postMessage({ type: 'talk-code-ready', language: config.language }, '*');
