import { randomBytes } from 'node:crypto';
import { closeSync, mkdirSync, openSync, readSync, statSync, writeSync } from 'node:fs';
import { createReadStream } from 'node:fs';
import { join } from 'node:path';
import { requestError } from './providers.mjs';

const limit = 20 * 1024 * 1024;
const imageTypes = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp']);
const fileId = /^[a-f0-9]{32}$/;
const manifest = row => ({ id: row.id, name: row.name, mime: row.mime, size: row.size });

export function createFiles(db, state) {
  const folder = join(state, 'files');
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  db.exec(`CREATE TABLE IF NOT EXISTS local_files (
    board TEXT, id TEXT PRIMARY KEY, client TEXT, name TEXT, size INTEGER, mime TEXT,
    received INTEGER DEFAULT 0, complete INTEGER DEFAULT 0, UNIQUE(board,client)
  )`);
  const byId = db.prepare('SELECT * FROM local_files WHERE board=? AND id=?');
  const bodyPath = id => join(folder, id);
  function get(board, id, complete = false) {
    const row = typeof id === 'string' && fileId.test(id) ? byId.get(board, id) : null;
    if (!row || (complete && !row.complete)) throw requestError(404, 'Attachment unavailable.');
    return row;
  }

  return {
    manifest(board, ids) {
      return ids.map(id => manifest(get(board, id, true)));
    },
    images(board, attachments) {
      return attachments.filter(file => imageTypes.has(file.mime) && file.size <= 5 * 1024 * 1024).slice(0, 4)
        .map(file => ({ path: bodyPath(get(board, file.id, true).id), mime: file.mime }));
    },
    prompt(board, text, attachments) {
      let remaining = 6000;
      const notes = attachments.map(file => {
        const row = get(board, file.id, true);
        const plain = row.mime.startsWith('text/') || row.mime === 'application/json' || /\.(?:md|txt|csv|json)$/i.test(row.name);
        if (!plain) return '[Attachment: ' + row.name + ']';
        if (remaining < 1) return '[Attachment: ' + row.name + ' | text omitted due to the excerpt limit]';
        const data = Buffer.alloc(Math.min(remaining, row.size));
        const fd = openSync(bodyPath(row.id), 'r');
        try {
          const bytes = readSync(fd, data);
          remaining -= bytes;
          const label = bytes < row.size ? ' | excerpt: ' + bytes + ' of ' + row.size + ' bytes' : '';
          return '[Attachment: ' + row.name + label + ']\n' + data.subarray(0, bytes).toString('utf8');
        } finally { closeSync(fd); }
      });
      return [text, ...notes].filter(Boolean).join('\n\n');
    },
    upload(board, id, action, data) {
      if (!id) {
        const { client_id: client, name, size, mime } = data || {};
        if (typeof client !== 'string' || !fileId.test(client) || typeof name !== 'string' || !name.trim() ||
            name.length > 200 || !Number.isInteger(size) || size < 0 || size > limit) {
          throw requestError(400, 'Choose a file up to 20 MB.');
        }
        let row = db.prepare('SELECT * FROM local_files WHERE board=? AND client=?').get(board, client);
        if (row && (row.name !== name || row.size !== size)) throw requestError(409, 'Upload ID already belongs to another file.');
        if (!row) {
          const generated = randomBytes(16).toString('hex');
          closeSync(openSync(bodyPath(generated), 'wx', 0o600));
          const type = typeof mime === 'string' && /^[\w.+-]+\/[\w.+-]+$/.test(mime) ? mime : 'application/octet-stream';
          db.prepare('INSERT INTO local_files(board,id,client,name,size,mime) VALUES(?,?,?,?,?,?)')
            .run(board, generated, client, name, size, type);
          row = get(board, generated);
        }
        return { upload: { id: row.id, received: row.received } };
      }
      const row = get(board, id);
      if (action === 'complete') {
        if (row.received !== row.size || statSync(bodyPath(id)).size !== row.size) throw requestError(409, 'The upload is incomplete.');
        db.prepare('UPDATE local_files SET complete=1 WHERE id=?').run(id);
        return { file: manifest(row) };
      }
      const { offset, data: chunk } = data || {};
      if (action !== 'chunks' || typeof chunk !== 'string' || !/^[A-Za-z0-9+/]*={0,2}$/.test(chunk) ||
          !Number.isInteger(offset) || offset < 0 || offset > row.received) {
        throw requestError(400, 'Invalid attachment chunk.');
      }
      const bytes = Buffer.from(chunk, 'base64');
      const end = offset + bytes.length;
      if (!bytes.length || bytes.length > 512 * 1024 || end > row.size) throw requestError(400, 'Invalid attachment chunk size.');
      const fd = openSync(bodyPath(id), row.complete ? 'r' : 'r+');
      try {
        if (offset < row.received) {
          const existing = Buffer.alloc(bytes.length);
          if (end > row.received || readSync(fd, existing, 0, bytes.length, offset) !== bytes.length || !existing.equals(bytes)) {
            throw requestError(409, 'The attachment chunk differs from the saved bytes.');
          }
        } else {
          if (row.complete) throw requestError(409, 'The upload is already complete.');
          if (writeSync(fd, bytes, 0, bytes.length, offset) !== bytes.length) throw requestError(503, 'Could not save the whole attachment chunk.');
          db.prepare('UPDATE local_files SET received=? WHERE id=?').run(end, id);
        }
      } finally { closeSync(fd); }
      return { upload: { id, received: end } };
    },
    download(board, id, action, res) {
      const row = get(board, id, true);
      const path = bodyPath(id);
      if (statSync(path).size !== row.size) throw requestError(404, 'Attachment unavailable.');
      const inline = action === 'preview' && (imageTypes.has(row.mime) || row.mime === 'application/pdf' || row.mime.startsWith('text/'));
      const type = inline ? (row.mime.startsWith('text/') ? 'text/plain; charset=utf-8' : row.mime) : 'application/octet-stream';
      const encodedName = encodeURIComponent(row.name.toWellFormed()).replace(/['()*]/g, char =>
        '%' + char.charCodeAt(0).toString(16).toUpperCase());
      res.writeHead(200, { 'Content-Type': type, 'Content-Length': row.size,
        'Content-Security-Policy': "sandbox; default-src 'none'",
        'Content-Disposition': (inline ? 'inline' : 'attachment') + "; filename*=UTF-8''" + encodedName });
      createReadStream(path).on('error', () => res.destroy()).pipe(res);
    },
  };
}
