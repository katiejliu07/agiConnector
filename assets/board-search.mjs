import { isRecord, labelFor, statuses } from './model.mjs';

const assets = filename => new URL('./semantic/' + filename, import.meta.url).href;
const statusNames = new Map(statuses.map(status => [status.id, status.name]));
const compact = value => String(value ?? '').replace(/\s+/g, ' ').trim();
const normalize = value => compact(value).normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase();
const vectors = new Map();
let model;
let queue = Promise.resolve();

function searchableSections(board) {
  const sections = [board.name, board.description];
  const types = new Map(board.types.map(type => [type.id, type]));
  for (const type of board.types) sections.push([type.name, ...type.fields.map(field => field.name)].join(' '));
  for (const item of board.items) {
    const values = Object.entries(item.values).filter(([, value]) => value !== '');
    if (!isRecord(item) && !item.title && !item.notes && !item.label && !item.due && !values.length) continue;
    const fields = new Map(types.get(item.type)?.fields.map(field => [field.id, field.name]));
    sections.push([item.title, item.notes, item.label, item.due, statusNames.get(item.status), labelFor(board, item),
      ...values.map(([key, value]) => (fields.get(key) || '') + ' ' + String(value))
    ].filter(Boolean).join(' · '));
  }
  return sections.map(compact).filter(Boolean);
}

function excerpt(text, index = 0) {
  const start = Math.max(0, index - 32);
  return (start ? '…' : '') + text.slice(start, start + 112).trim() + (text.length > start + 112 ? '…' : '');
}

export function searchDocuments(records, readBoard) {
  return records.map(record => {
    const board = readBoard(record);
    return { id: record.id, name: board.name, sections: searchableSections(board) };
  });
}

export function keywordSearch(documents, query) {
  const exact = normalize(query);
  const terms = exact.split(' ');
  const results = [];
  for (const doc of documents) {
    const name = normalize(doc.name);
    const sections = doc.sections.map(normalize);
    const found = new Set();
    let best = { index: 0, hits: 0, first: 0 };
    sections.forEach((section, index) => {
      const hits = terms.filter(term => section.includes(term));
      hits.forEach(term => found.add(term));
      if (index > 0 && hits.length > best.hits) best = { index, hits: hits.length, first: section.indexOf(hits[0]) };
    });
    if (terms.every(term => found.has(term))) {
      const score = (name === exact ? 4 : name.includes(exact) ? 2 : 0) + best.hits / terms.length;
      const snippet = best.hits && !name.includes(exact) ? excerpt(doc.sections[best.index], best.first) : '';
      results.push({ id: doc.id, score, snippet });
    }
  }
  return results.sort((a, b) => b.score - a.score);
}

function addScript(filename) {
  return new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = assets(filename);
    script.onload = resolve;
    script.onerror = () => { script.remove(); reject(new Error('Search script unavailable')); };
    document.head.append(script);
  });
}

async function loadModel() {
  if (!window.tf?.ready) await addScript('tf.es2017.min.js');
  if (!window.use) await addScript('encoder.min.js');
  await window.tf.ready();
  const modelUrl = window.tf.io.browserHTTPRequest(assets('model.json'), {
    requestInit: { signal: AbortSignal.timeout(12000) },
    async fetchFunc(url, init, { isBinary } = {}) {
      const response = await fetch(url, init);
      if (!isBinary || !response.ok) return response;
      // Drain each shard before the loader waits for the remaining response headers.
      return new Response(await response.arrayBuffer(), { headers: response.headers });
    },
  });
  return window.use.load({ modelUrl, vocabUrl: assets('vocab.json') });
}

export function prepareContextSearch() {
  model ??= loadModel().catch(error => { model = undefined; throw error; });
  return model;
}

function passages(doc) {
  const chunks = [doc.name];
  let chunk = '';
  for (const section of doc.sections.slice(1)) {
    const parts = section.match(/.{1,450}(?:\s|$)|.{1,450}/gu);
    for (const part of parts) {
      if (chunk && chunk.length + part.length > 500) {
        chunks.push(chunk);
        chunk = '';
      }
      chunk += (chunk ? ' · ' : '') + part;
    }
  }
  if (chunk) chunks.push(chunk);
  return chunks;
}

function dot(first, second) {
  let total = 0;
  for (let index = 0; index < first.length; index += 1) total += first[index] * second[index];
  return total;
}

async function embed(encoder, strings) {
  const tensor = await encoder.embed(strings);
  try {
    const flat = await tensor.data();
    const width = tensor.shape[1];
    return strings.map((_, index) => {
      const vector = flat.slice(index * width, (index + 1) * width);
      const norm = Math.sqrt(dot(vector, vector)) || 1;
      return vector.map(value => value / norm);
    });
  } finally { tensor.dispose(); }
}

async function rankContext(documents, query, isCurrent, encoder) {
  if (!isCurrent()) return [];
  const entries = documents.map(doc => ({ id: doc.id, chunks: passages(doc) }));
  const input = [...new Set([query, ...entries.flatMap(entry => entry.chunks)])];
  const local = new Map(input.filter(value => vectors.has(value)).map(value => [value, vectors.get(value)]));
  const missing = input.filter(value => !local.has(value));
  for (let offset = 0; offset < missing.length; offset += 12) {
    if (!isCurrent()) return [];
    const batch = missing.slice(offset, offset + 12);
    const output = await embed(encoder, batch);
    batch.forEach((value, index) => {
      local.set(value, output[index]);
      vectors.set(value, output[index]);
    });
    while (vectors.size > 1024) vectors.delete(vectors.keys().next().value);
  }
  const exact = new Map(keywordSearch(documents, query).map(result => [result.id, result]));
  const queryVector = local.get(query);
  const matches = [];
  for (const entry of entries) {
    let best = { score: -1, snippet: '' };
    entry.chunks.forEach((chunk, index) => {
      const score = dot(queryVector, local.get(chunk));
      if (score > best.score) best = { score, snippet: index ? excerpt(chunk) : '' };
    });
    const literal = exact.get(entry.id);
    if (best.score >= 0.40 || literal) matches.push({ id: entry.id, ...best, score: best.score + (literal ? 0.12 : 0) });
  }
  return matches.sort((a, b) => b.score - a.score);
}

export function contextSearch(documents, query, isCurrent, encoder) {
  const result = queue.then(() => rankContext(documents, query, isCurrent, encoder));
  queue = result.catch(() => {});
  return result;
}
