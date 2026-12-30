import { randomUUID } from 'node:crypto';
import { profileModels } from '../assets/local-models.mjs';
import { withoutTaskAcknowledgment } from '../assets/task-acknowledgment.mjs';
import { createDotContext, mainContextInstructions } from './dot-context.mjs';
import { requestError } from './providers.mjs';
import { teamGoal, teamHierarchyRequested } from './teams.mjs';

const persona = { codex: 'chatgpt', claude: 'claude' };
const identifier = /^[a-zA-Z0-9_-]{1,80}$/;
const uuid = /^[a-f0-9-]{36}$/i;
const essentials = 'seq, id, client_id, role, text, created, status, error, attachments';
const transcript = ({ team_plan, reply_to, ...row }) => ({ ...row, attachments: JSON.parse(row.attachments) });

function isUnfinishedDraft(request, answer) {
  const writing = /^(?:please\s+)?(?:(?:can|could|would) you (?:please )?)?(?:write|draft|compose|prepare|create|give me)\b/i;
  const length = /\b(?:[3-9]\d{2}|[1-9]\d{3,})\s*[-– ]\s*words?\b/i;
  const opening = /^(?:(?:sure|absolutely|of course|got it)[,.!–:]\s*)?i(?:['’]ll| will| can|['’]m going to| am going to)\s+(?:write|draft|compose|prepare|produce|provide|create|put together)\b/i;
  const hold = /\b(?:wait (?:for|until)|hold off|(?:just|only) (?:acknowledge|confirm)|after (?:I approve|my approval))\b/i;
  const text = answer.trim();
  return writing.test(request.trim()) && length.test(request) && !hold.test(request) && text.length <= 420 && opening.test(text) &&
    !/[\n?]/.test(text) && !/[.!]\s+\S|\b(?:but|however|need more|before I can|cannot|unable)\b/i.test(text);
}

export function createTalk({ db, profiles, ask, files, settings, teams }) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS dots (
      board TEXT, id TEXT, name TEXT, provider TEXT, model TEXT DEFAULT 'default',
      effort TEXT DEFAULT 'default', closed INTEGER DEFAULT 0, created INTEGER,
      PRIMARY KEY(board, id)
    );
    CREATE TABLE IF NOT EXISTS talk (
      seq INTEGER PRIMARY KEY, board TEXT, dot TEXT, id TEXT UNIQUE, client_id TEXT,
      role TEXT, text TEXT, created INTEGER, status TEXT, error TEXT DEFAULT '',
      attachments TEXT DEFAULT '[]', dispatch TEXT DEFAULT 'done',
      UNIQUE(board, dot, client_id)
    );
    UPDATE talk SET dispatch='done', status='failed', error='The backend restarted before this reply finished.'
      WHERE dispatch IN ('queued', 'active');
  `);
  if (!db.prepare('PRAGMA table_info(dots)').all().some(column => column.name === 'account')) {
    db.exec('ALTER TABLE dots ADD COLUMN account TEXT');
  }
  const talkColumns = new Set(db.prepare('PRAGMA table_info(talk)').all().map(column => column.name));
  if (!talkColumns.has('team_plan')) {
    db.exec('ALTER TABLE talk ADD COLUMN team_plan TEXT');
  }
  if (!talkColumns.has('reply_to')) {
    db.exec('ALTER TABLE talk ADD COLUMN reply_to INTEGER');
  }
  db.exec('CREATE INDEX IF NOT EXISTS talk_turn_order ON talk(board,dot,COALESCE(reply_to,seq),seq)');
  const active = new Map();
  let closed = false;
  const key = dot => dot.board + '/' + dot.id;
  const status = dot => active.has(key(dot)) ? 'running' : 'idle';
  const publicDot = dot => ({
    id: dot.id, name: dot.name, provider: dot.provider, closed: Boolean(dot.closed), status: status(dot),
  });
  const read = db.prepare('SELECT * FROM dots WHERE board=? AND id=?');
  const boardDots = db.prepare('SELECT * FROM dots WHERE board=? ORDER BY created,id');
  const ensure = db.prepare('INSERT OR IGNORE INTO dots(board,id,name,provider,created) VALUES(?,?,?,?,?)');
  const add = db.prepare(`INSERT INTO talk(board,dot,id,client_id,role,text,created,status,attachments,dispatch,team_plan,reply_to)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`);
  const completed = db.prepare("UPDATE talk SET dispatch='done', status=?, error=? WHERE id=?");
  const lookup = db.prepare('SELECT ' + essentials + ', team_plan FROM talk WHERE board=? AND dot=? AND client_id=?');
  const connected = (dot, available) => available.some(profile => profile.provider === persona[dot.provider] &&
    (!dot.account || profile.id === dot.account) && profile.state === 'connected');

  function dotFor(board, id) {
    if (!identifier.test(board) || !identifier.test(id)) throw requestError(400, 'Invalid Board or Dot.');
    if (id === 'primary') ensure.run(board, id, 'Dot', settings().prefer === 'claude' ? 'claude' : 'codex', Date.now());
    const dot = read.get(board, id);
    if (!dot) throw requestError(404, 'Dot unavailable.');
    return dot;
  }

  function history(dot) {
    return db.prepare('SELECT ' + essentials + ', reply_to FROM talk WHERE board=? AND dot=? ORDER BY seq DESC LIMIT 150')
      .all(dot.board, dot.id).reverse();
  }

  const recentPeerTurns = db.prepare(`SELECT ${essentials}, reply_to FROM talk WHERE board=? AND dot=? AND
    (role='assistant' OR (role='user' AND status='seen')) ORDER BY COALESCE(reply_to,seq) DESC, seq DESC LIMIT ?`);
  const dotContext = createDotContext(db, (board, dot, limit = 12) => {
    let lastOwnerTurn;
    return recentPeerTurns.all(board, dot, limit).reverse().map(row => {
      const { role, text, attachments } = transcript(row);
      if (role === 'user') lastOwnerTurn = row.seq;
      // Older transcripts can predate explicit reply links.
      const turn = row.reply_to ?? lastOwnerTurn ?? row.seq;
      return { turn, author: role === 'user' ? 'Owner' : 'Dot', text: withoutTaskAcknowledgment(text).slice(0, 900),
        ...(attachments.length > 0 && { files: attachments.map(file => file.name).filter(Boolean).slice(0, 8) }) };
    });
  });

  function providerContext(dot, next) {
    // A reply can be saved after later messages enter the queue. Order provider context by turns.
    const previous = db.prepare(`SELECT ${essentials} FROM talk WHERE board=? AND dot=? AND COALESCE(reply_to,seq)<? AND
       (role='assistant' OR (role='user' AND status='seen')) ORDER BY COALESCE(reply_to,seq) DESC, seq DESC LIMIT 24`)
      .all(dot.board, dot.id, next.seq).reverse().map(transcript);
    while (previous[0]?.role === 'assistant') previous.shift();
    const turns = previous.concat(transcript(next)).map(row => {
      const text = row.role === 'user' ? withoutTaskAcknowledgment(row.text) : row.text;
      return {
        row, text,
        message: {
          role: row.role,
          content: files.prompt(dot.board, text, row.attachments),
          images: files.images(dot.board, row.attachments),
        },
      };
    });
    while (turns.length > 1 && turns.reduce((size, turn) => size + turn.message.content.length, 0) > 30000) {
      turns.splice(0, 2);
    }
    const context = turns.map(turn => turn.message);
    // File contents can inform a reply or a worker report. Only the Talk dialogue can launch a team.
    const dialogue = turns.some(({ row }) => row.attachments.length > 0) ? turns.map(({ row, text }) => ({
      role: row.role,
      content: row.attachments.length ? text + '\n\n[Files attached]' : text,
    })) : null;
    return { context, dialogue };
  }

  async function advance(dot) {
    if (closed || active.has(key(dot)) || dot.closed) return;
    const next = db.prepare("SELECT * FROM talk WHERE board=? AND dot=? AND dispatch='queued' ORDER BY seq LIMIT 1")
      .get(dot.board, dot.id);
    if (!next) return;
    const controller = new AbortController();
    active.set(key(dot), controller);
    db.prepare("UPDATE talk SET dispatch='active' WHERE id=?").run(next.id);
    try {
      const dots = boardDots.all(dot.board).map(publicDot);
      const peer = dotContext.prepare(dot, next.text, dots);
      let answer = peer.answer;
      let seenNotes = [];
      if (answer === undefined) {
        const { context, dialogue } = providerContext(dot, next);
        const provider = persona[dot.provider];
        const options = { model: dot.model, effort: dot.effort, accountId: dot.account || undefined, completeTalkReply: true };
        const { signal } = controller;
        const notes = dotContext.pending(dot);
        const explicit = dot.id === 'primary' && teamGoal(next.text);
        const decision = explicit ? { objective: explicit, supplied: JSON.parse(next.team_plan || 'null'),
          hierarchy: teamHierarchyRequested(next.text) }
          : dot.id === 'primary' && !peer.reference
            ? await teams.decide(provider, dialogue || context, signal, options, Boolean(dialogue || notes.length), next.text) : {};
        if (decision.objective) {
          answer = await teams.run({
            board: dot.board, objective: decision.objective, supplied: decision.supplied, totalWorkers: decision.totalWorkers,
            requiredWorkers: decision.requiredWorkers, hierarchy: decision.hierarchy,
            choices: decision.choices, rootProvider: provider, rootAccount: options.accountId, rootEffort: dot.effort,
            rootModel: dot.model, context, signal,
          });
        } else {
          const sourceThread = peer.overview ? context.slice(-1) : context;
          const input = peer.reference || notes.length
            ? dotContext.attach(sourceThread, peer.reference, notes, dots) : sourceThread;
          const replyOptions = peer.main ? { ...options, instructions: mainContextInstructions } : options;
          answer = decision.reply ?? await ask(provider, input, signal, replyOptions);
          if (isUnfinishedDraft(next.text, answer)) {
            answer = await ask(provider, input, signal, { ...replyOptions, finishDraft: true });
            if (isUnfinishedDraft(next.text, answer)) {
              throw requestError(502, 'Dot acknowledged the request twice without delivering the draft. Send the request again to retry.');
            }
          }
          seenNotes = notes;
        }
      }
      if (closed || controller.signal.aborted) throw Error('Turn stopped.');
      db.exec('BEGIN');
      try {
        if (peer.note) dotContext.deliver(dot, next.id, peer.note);
        dotContext.markSeen(dot, seenNotes);
        completed.run('seen', '', next.id);
        add.run(dot.board, dot.id, randomUUID(), null, 'assistant', answer, Date.now(), 'delivered', '[]', 'done', null, next.seq);
        db.exec('COMMIT');
      } catch (error) { db.exec('ROLLBACK'); throw error; }
    } catch (error) {
      if (!closed) {
        const message = controller.signal.aborted ? 'Turn stopped.' : (error.status ? error.message : 'Dot could not complete that message.');
        completed.run('failed', message, next.id);
      }
    } finally {
      active.delete(key(dot));
      if (!closed) queueMicrotask(() => void advance(dotFor(dot.board, dot.id)));
    }
  }

  function rename(value) {
    const name = typeof value === 'string' ? value.trim() : '';
    if (!name || name.length > 80) throw requestError(400, 'Enter a Dot name up to 80 characters.');
    return name;
  }

  return {
    async conversation(board, id, action, body) {
      let dot = dotFor(board, id);
      if (dot.closed) throw requestError(410, 'This Dot is closed.');
      if (!action) {
        const available = await profiles();
        dot = dotFor(board, id);
        if (dot.closed) throw requestError(410, 'This Dot is closed.');
        let ready = connected(dot, available);
        const messages = history(dot).map(transcript);
        const other = dot.provider === 'codex' ? 'claude' : 'codex';
        if (id === 'primary' && !ready && !dot.account && !messages.length &&
            available.some(profile => profile.provider === persona[other] && profile.state === 'connected')) {
          db.prepare("UPDATE dots SET provider=?, model='default', effort='default' WHERE board=? AND id=?").run(other, board, id);
          dot = dotFor(board, id);
          ready = true;
        }
        return {
          conversation: { id, title: dot.name },
          messages, dot: publicDot(dot),
          capabilities: { send: ready, files: true, keep_working: false, local_team: id === 'primary',
            ...(!ready && { reason: 'Connect ' + (dot.provider === 'codex' ? 'ChatGPT' : 'Claude') + ' in Board Accounts.' }) },
          work: null,
        };
      }
      if (action === 'stop') {
        active.get(key(dot))?.abort();
        db.prepare("UPDATE talk SET status='failed', dispatch='done', error='Turn stopped.' WHERE board=? AND dot=? AND dispatch='queued'").run(board, id);
        return { stopped: true, status: 'stopped', work: null };
      }
      if (action !== 'messages') throw requestError(404, 'Talk action unavailable on this installation.');
      const { client_id: client, text: deliveredText, attachments = [] } = body || {};
      const text = withoutTaskAcknowledgment(deliveredText);
      if (typeof client !== 'string' || !uuid.test(client) || typeof text !== 'string' || text.length > 16000 ||
          !Array.isArray(attachments) || attachments.length > 20 || (!text.trim() && !attachments.length)) {
        throw requestError(400, 'Enter a message up to 16,000 characters or attach local files.');
      }
      const attachmentsInfo = files.manifest(board, attachments);
      if (body.team !== undefined && (id !== 'primary' || !teamGoal(text))) {
        throw requestError(400, 'Start a team through the primary Dot.');
      }
      const plan = body.team === undefined ? null : teams.prepare(body.team);
      const team = plan && JSON.stringify(plan);
      const previous = lookup.get(board, id, client);
      if (previous) {
        if (withoutTaskAcknowledgment(previous.text) !== text || previous.attachments !== JSON.stringify(attachmentsInfo) || previous.team_plan !== team) {
          throw requestError(409, 'That message ID belongs to different content.');
        }
        return { message: transcript(previous) };
      }
      if (plan) await teams.checkAccounts(plan);
      const available = await profiles();
      // Recheck after account status, since another tab can retry an operation while the CLI is checked.
      const current = lookup.get(board, id, client);
      if (current) {
        if (withoutTaskAcknowledgment(current.text) !== text || current.attachments !== JSON.stringify(attachmentsInfo) || current.team_plan !== team) {
          throw requestError(409, 'That message ID belongs to different content.');
        }
        return { message: transcript(current) };
      }
      dot = dotFor(board, id);
      if (dot.closed) throw requestError(410, 'This Dot is closed.');
      if (!connected(dot, available)) throw requestError(409, 'Connect this Dot’s account in Board Accounts.');
      add.run(board, id, randomUUID(), client, 'user', text, Date.now(), 'delivered', JSON.stringify(attachmentsInfo), 'queued', team, null);
      const receipt = transcript(lookup.get(board, id, client));
      void advance(dot);
      return { message: receipt };
    },

    async dots(board, id, action, body) {
      dotFor(board, 'primary');
      if (!id && !action) return { dots: boardDots.all(board).map(publicDot), editable: true };
      if (action === 'create') {
        const provider = body?.provider || settings().prefer;
        if (!Object.hasOwn(persona, provider)) throw requestError(400, 'Choose ChatGPT or Claude.');
        const fresh = randomUUID();
        const count = db.prepare('SELECT count(*) AS count FROM dots WHERE board=?').get(board).count;
        ensure.run(board, fresh, body?.name ? rename(body.name) : 'Dot ' + (count + 1), provider, Date.now());
        return publicDot(dotFor(board, fresh));
      }
      const dot = dotFor(board, id);
      if (action === 'rename') {
        db.prepare('UPDATE dots SET name=? WHERE board=? AND id=?').run(rename(body?.name), board, id);
      } else if (action === 'close') {
        await this.conversation(board, id, 'stop');
        db.prepare('UPDATE dots SET closed=1 WHERE board=? AND id=?').run(board, id);
      } else if (action === 'restore' || action === 'reopen') {
        db.prepare('UPDATE dots SET closed=0 WHERE board=? AND id=?').run(board, id);
      } else if (action === 'fork') {
        const fresh = body?.client_id;
        if (typeof fresh !== 'string' || !uuid.test(fresh) || fresh === id) throw requestError(400, 'Invalid fork identity.');
        if (read.get(board, fresh)) return { ...publicDot(dotFor(board, fresh)), mode: 'transcript' };
        db.exec('BEGIN');
        try {
          ensure.run(board, fresh, rename(body.name), dot.provider, Date.now());
          db.prepare('UPDATE dots SET model=?, effort=?, account=? WHERE board=? AND id=?')
            .run(dot.model, dot.effort, dot.account, board, fresh);
          const copied = new Map();
          for (const row of history(dot)) {
            const entry = add.run(board, fresh, randomUUID(), null, row.role, row.text, row.created, row.status,
              row.attachments, 'done', null, copied.get(row.reply_to) ?? null);
            copied.set(row.seq, entry.lastInsertRowid);
          }
          db.exec('COMMIT');
        } catch (error) { db.exec('ROLLBACK'); throw error; }
        return { ...publicDot(dotFor(board, fresh)), mode: 'transcript' };
      } else if (action === 'settings') {
        const available = await profiles();
        const option = (id, provider, label, account = null, model = 'default') => ({
          id, provider, label, account, model, default_effort: 'default',
          efforts: (provider === 'codex' ? ['default', 'low', 'medium', 'high'] : ['default']).map(id => ({ id })),
        });
        const models = Object.entries(persona)
          .map(([provider, key]) => option(provider + '-default', provider, (key === 'claude' ? 'Claude' : 'ChatGPT') + ' default'));
        for (const profile of available.filter(item => item.state === 'connected' || item.id === dot.account)) {
          const provider = profile.provider === 'claude' ? 'claude' : 'codex';
          const service = profile.provider === 'claude' ? 'Claude' : 'ChatGPT';
          const label = (profile.name === service ? service : service + ' · ' + profile.name) + (profile.state === 'connected' ? '' : ' (signed out)');
          const account = 'account:' + profile.id;
          models.push(option(account, provider, label, profile.id));
          if (profile.state === 'connected') for (const model of profileModels(profile)) {
            models.push(option(account + ':' + model.id, provider, model.label + ' · ' + profile.name, profile.id, model.id));
          }
        }
        const currentModel = dot.account ? 'account:' + dot.account + (dot.model === 'default' ? '' : ':' + dot.model)
          : dot.provider + '-default';
        if (!body) {
          if (!models.some(choice => choice.id === currentModel)) {
            models.push(option(currentModel, dot.provider, dot.model + ' (unavailable)', dot.account, dot.model));
          }
          return { models, model: currentModel, effort: dot.effort };
        }
        const selected = models.find(model => model.id === body.model && model.efforts.some(level => level.id === body.effort));
        if (!selected) {
          throw requestError(400, 'Choose a model and supported effort.');
        }
        if (active.has(key(dot))) throw requestError(409, 'Wait for the Dot to finish before changing its provider.');
        db.prepare('UPDATE dots SET provider=?, model=?, effort=?, account=? WHERE board=? AND id=?')
          .run(selected.provider, selected.model, body.effort, selected.account, board, id);
      } else throw requestError(404, 'Dot action unavailable.');
      return publicDot(dotFor(board, id));
    },

    close() {
      closed = true;
      for (const controller of active.values()) controller.abort();
    },
  };
}
