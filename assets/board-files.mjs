import { workerRequest } from './worker-api.mjs';
import { sharedRequest } from './shared-workspace-api.mjs';

const endpoint = '/superintellegence/api/board-workers';
const chunkBytes = 512 * 1024;
const boardIdPattern = /^[A-Za-z0-9_-]{1,80}$/;
const fileIdPattern = /^[a-f0-9]{32}$/;
const retryStatuses = new Set([408, 429, 500, 502, 503, 504]);

function filesPath(boardId) {
  if (typeof boardId !== 'string' || !boardIdPattern.test(boardId)) {
    throw new TypeError('Choose a board before using attachments.');
  }
  return '/boards/' + boardId + '/files';
}

function fileUrl(boardId, fileId, action, shared) {
  if (typeof fileId !== 'string' || !fileIdPattern.test(fileId)) {
    throw new TypeError('Invalid attachment ID.');
  }
  const path = filesPath(boardId);
  const prefix = shared ? '/board/shared/api/' + boardId + '/files' : endpoint + path;
  return prefix + '/' + fileId + '/' + action;
}

/** Return the same-origin URL that downloads a completed board file. */
export function fileDownloadUrl(boardId, fileId, shared = false) {
  return fileUrl(boardId, fileId, 'download', shared);
}

/** Return the same-origin URL for a completed board file's safe preview. */
export function filePreviewUrl(boardId, fileId, shared = false) {
  return fileUrl(boardId, fileId, 'preview', shared);
}

function encodeBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += 16384) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 16384));
  }
  return btoa(binary);
}

function delay(ms, signal) {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', abort);
      resolve();
    }, ms);
    function abort() {
      clearTimeout(timer);
      reject(signal.reason);
    }
    signal?.addEventListener('abort', abort, { once: true });
  });
}

async function post(request, path, data, signal) {
  for (let attempt = 0; ; attempt += 1) {
    signal?.throwIfAborted();
    try {
      return await request(path, data, signal);
    } catch (error) {
      signal?.throwIfAborted();
      if (attempt === 2 || (!(error instanceof TypeError) && !retryStatuses.has(error.status))) {
        throw error;
      }
      await delay(150 * (attempt + 1), signal);
    }
  }
}

/**
 * Upload a FileList or iterable of File objects in order, returning public file
 * manifests. onProgress({file,index,loaded,total,fileLoaded,fileTotal}) reports
 * durable acknowledged bytes. The optional AbortSignal cancels the batch.
 */
export async function uploadFiles({ boardId, files, target = 'talk', onProgress, signal, shared = false, clientIds }) {
  const path = filesPath(boardId) + '/uploads';
  const request = shared
    ? (url, data, abort) => sharedRequest(url.slice('/boards/'.length), data, abort)
    : (url, data, abort) => workerRequest(url, { data, signal:abort });
  const input = Array.from(files);
  signal?.throwIfAborted();
  const total = input.reduce((bytes, file) => bytes + file.size, 0);
  const completed = [];
  let uploaded = 0;
  for (const [index, file] of input.entries()) {
    const { upload } = await post(request, path, {
      name: file.name,
      size: file.size,
      mime: file.type,
      target,
      client_id: clientIds?.[index] ?? crypto.randomUUID().replaceAll('-', '')
    }, signal);
    if (typeof upload?.id !== 'string' || !fileIdPattern.test(upload.id)) {
      throw new Error('The board returned an invalid upload ID.');
    }
    const uploadPath = path + '/' + upload.id;
    const report = fileLoaded => onProgress?.({
      file, index, loaded: uploaded + fileLoaded, total, fileLoaded, fileTotal: file.size
    });
    const received = upload.received ?? 0;
    if (!Number.isInteger(received) || received < 0 || received > file.size) {
      throw new Error('The board returned an invalid upload offset.');
    }
    report(received);
    for (let offset = received; offset < file.size; offset += chunkBytes) {
      signal?.throwIfAborted();
      const end = Math.min(file.size, offset + chunkBytes);
      const data = encodeBase64(await file.slice(offset, end).arrayBuffer());
      const saved = await post(request, uploadPath + '/chunks', { offset, data }, signal);
      if (saved.upload?.id !== upload.id || saved.upload.received !== end) {
        throw new Error('The board could not confirm the uploaded bytes.');
      }
      report(end);
    }
    const saved = await post(request, uploadPath + '/complete', {}, signal);
    if (typeof saved.file?.id !== 'string' || !fileIdPattern.test(saved.file.id)) {
      throw new Error('The board could not confirm the attachment.');
    }
    completed.push(saved.file);
    uploaded += file.size;
  }
  return completed;
}
