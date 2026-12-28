import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createProviders, requestError } from './providers.mjs';

const labels = { chatgpt: 'ChatGPT', claude: 'Claude' };

export function createAccounts({ state, base, factory = createProviders }) {
  mkdirSync(state, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(join(state, 'accounts.sqlite'));
  db.exec(`CREATE TABLE IF NOT EXISTS profiles (
    id TEXT PRIMARY KEY, provider TEXT NOT NULL, name TEXT NOT NULL, pinned INTEGER NOT NULL DEFAULT 0
  )`);
  const clients = new Map();
  for (const provider of Object.keys(labels)) {
    db.prepare('INSERT OR IGNORE INTO profiles(id,provider,name,pinned) VALUES(?,?,?,1)')
      .run(provider, provider, labels[provider]);
    clients.set(provider, base);
  }
  let signingIn;
  let startingSignIn = false;
  let closed = false;
  let snapshot;

  function profile(id) {
    const row = typeof id === 'string' && db.prepare('SELECT * FROM profiles WHERE id=?').get(id);
    if (!row) throw requestError(404, 'AI account unavailable.');
    const directory = row.pinned ? state : join(state, 'profiles', row.id);
    if (!clients.has(id)) clients.set(id, factory({ state: directory }));
    return { ...row, directory, client: clients.get(id) };
  }

  const status = async ({ client, provider }) => client.status
    ? client.status(provider) : (await client.accounts())[provider];

  function entry(row, value) {
    return { id: row.id, provider: row.provider, name: row.name, defaultProfile: Boolean(row.pinned), ...value };
  }

  function nameFor(provider, label) {
    if (!Object.hasOwn(labels, provider)) throw requestError(400, 'Choose ChatGPT or Claude.');
    const name = typeof label === 'string' ? label.trim() : '';
    if (!name || name.length > 60) throw requestError(400, 'Enter an account name up to 60 characters.');
    return name;
  }

  return {
    async list({ maxAge = 0 } = {}) {
      if (snapshot && (snapshot.checkedAt === undefined || Date.now() - snapshot.checkedAt < maxAge)) {
        return snapshot.result;
      }
      const rows = db.prepare('SELECT * FROM profiles ORDER BY pinned DESC, rowid').all();
      const check = {};
      snapshot = check;
      check.result = Promise.all(rows.map(async row => entry(row, await status(profile(row.id))))).then(result => {
        check.checkedAt = Date.now();
        return result;
      }, error => {
        if (snapshot === check) snapshot = undefined;
        throw error;
      });
      return check.result;
    },

    add(provider, name) {
      const label = nameFor(provider, name);
      const id = randomUUID();
      db.prepare('INSERT INTO profiles(id,provider,name) VALUES(?,?,?)').run(id, provider, label);
      snapshot = undefined;
      return entry(profile(id), { state: 'disconnected' });
    },

    rename(id, name) {
      const row = profile(id);
      db.prepare('UPDATE profiles SET name=? WHERE id=?').run(nameFor(row.provider, name), id);
      snapshot = undefined;
    },

    async select(provider, id) {
      if (!Object.hasOwn(labels, provider) || (id !== undefined && typeof id !== 'string')) {
        throw requestError(400, 'Choose a valid AI account.');
      }
      if (id) {
        const row = profile(id);
        if (row.provider !== provider) throw requestError(400, 'Choose an account for this provider.');
        if ((await status(row)).state === 'connected') return row;
        throw requestError(409, 'Reconnect ' + row.name + ' in Board Accounts.');
      }
      const rows = db.prepare('SELECT id FROM profiles WHERE provider=? ORDER BY pinned DESC, rowid').all(provider);
      for (const { id: candidate } of rows) {
        const row = profile(candidate);
        if ((await status(row)).state === 'connected') return row;
      }
      throw requestError(409, 'Connect ' + labels[provider] + ' in Board Accounts.');
    },

    async change(id, action, data) {
      if (closed) throw requestError(503, 'The backend is shutting down.');
      const row = profile(id);
      const connect = action === 'connect';
      if (row.provider === 'claude') {
        if (connect) await row.client.connectClaude(data?.key);
        else row.client.disconnectClaude();
        snapshot = undefined;
        return;
      }
      if (!connect) {
        await row.client.disconnectChatgpt();
        if (signingIn === id) signingIn = undefined;
        snapshot = undefined;
        return;
      }
      if (startingSignIn) throw requestError(409, 'A ChatGPT sign-in is starting.');
      startingSignIn = true;
      try {
        if (signingIn && (await status(profile(signingIn))).state === 'connecting') {
          if (signingIn === id) return;
          throw requestError(409, 'Finish the current ChatGPT sign-in first.');
        }
        if ((await status(row)).state === 'connected') return;
        signingIn = id;
        row.client.connectChatgpt();
      } finally {
        startingSignIn = false;
        snapshot = undefined;
      }
    },

    close() {
      closed = true;
      for (const client of new Set(clients.values())) client.cancelLogin?.();
      db.close();
    },
  };
}
