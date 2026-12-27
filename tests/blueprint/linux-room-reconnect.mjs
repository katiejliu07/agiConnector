import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

const image = 'postgres:17-alpine';
const workerScript = String.raw`
psql_fixture() { psql -X -qAt -v ON_ERROR_STOP=1 "$@"; }
test "$(uname -s)" = Linux
claimed="$(psql_fixture <<'SQL'
UPDATE job SET attempt=attempt+1, state='running', lease_until=now()+interval '8 seconds'
WHERE state='queued' OR (state='running' AND lease_until<=now())
RETURNING attempt;
SQL
)"
test "$claimed" = "$EXPECTED_ATTEMPT"
psql_fixture -v attempt="$claimed" <<'SQL'
BEGIN;
INSERT INTO provider_attempt SELECT id,attempt FROM job WHERE attempt=:'attempt';
INSERT INTO receipt
SELECT id,split_part(prompt,' ',2)::integer + trim(trailing '.' from split_part(prompt,' ',4))::integer
FROM job WHERE attempt=:'attempt' ON CONFLICT (id) DO NOTHING;
COMMIT;
SQL
echo "Linux worker receipt committed"
if [ "$EXPECTED_ATTEMPT" = 1 ]; then
  exec sleep 60
fi
psql_fixture -v attempt="$claimed" <<'SQL'
WITH completed AS (
  UPDATE job SET state='done',lease_until=NULL
  WHERE state='running' AND attempt=:'attempt' AND lease_until>now()
  RETURNING id,board,room
)
INSERT INTO outbox (id,board,room,answer)
SELECT completed.id,completed.board,completed.room,receipt.answer FROM completed JOIN receipt USING (id);
SQL
`;

function docker(args, options = {}) {
  return execFileSync('docker', args, {
    encoding: 'utf8', timeout: 15000, windowsHide: true, ...options
  }).trim();
}

async function waitUntil(description, check) {
  const until = Date.now() + 16000;
  do {
    if (check()) return;
    await delay(100);
  } while (Date.now() < until);
  assert.fail('Timed out waiting for ' + description);
}

function fixtureDatabase() {
  const suffix = randomUUID().slice(0, 12);
  const name = 'lambda-reconnect-' + suffix;
  const password = randomUUID();
  const containers = [];
  const run = (service, options, entry) => {
    const id = docker(['run', '--detach', '--pull', 'never', '--name', name + '-' + service,
      '--label', 'lambda.fixture=' + name, ...options, image, ...entry], {
      env: { ...process.env, POSTGRES_PASSWORD: password, PGPASSWORD: password }
    });
    containers.push(id);
    return id;
  };
  let db;
  const sql = (input, variables = {}) => docker(['exec', '-i', db, 'psql', '-X', '-qAt',
    '-U', 'fixture', '-d', 'fixture', '-v', 'ON_ERROR_STOP=1',
    ...Object.entries(variables).flatMap(([key,value]) => ['-v', key + '=' + value])], { input });
  return {
    async start() {
      db = run('db', ['--network', 'none', '-e', 'POSTGRES_PASSWORD',
        '-e', 'POSTGRES_USER=fixture', '-e', 'POSTGRES_DB=fixture'], []);
      await waitUntil('fixture database readiness', () => {
        try { return docker(['exec', db, 'pg_isready', '-h', '127.0.0.1']).includes('accepting'); }
        catch { return false; }
      });
      sql(`
        CREATE TABLE job (
          id text PRIMARY KEY, board text NOT NULL, room text NOT NULL, prompt text NOT NULL,
          state text NOT NULL DEFAULT 'queued', attempt int NOT NULL DEFAULT 0, lease_until timestamptz
        );
        CREATE TABLE provider_attempt (id text REFERENCES job, attempt int, PRIMARY KEY(id,attempt));
        CREATE TABLE receipt (id text PRIMARY KEY REFERENCES job, answer int NOT NULL);
        CREATE TABLE outbox (
          id text PRIMARY KEY REFERENCES job, board text NOT NULL, room text NOT NULL,
          answer int NOT NULL, delivered boolean NOT NULL DEFAULT false
        );
      `);
    },
    worker(attempt) {
      return run('run-' + attempt, ['--network', 'container:' + db, '-e', 'PGPASSWORD',
        '-e', 'PGHOST=127.0.0.1', '-e', 'PGUSER=fixture', '-e', 'PGDATABASE=fixture',
        '-e', 'EXPECTED_ATTEMPT=' + attempt, '--entrypoint', 'sh'], ['-ec', workerScript]);
    },
    sql,
    close() {
      if (containers.length) docker(['rm', '--force', ...containers.reverse()]);
    }
  };
}

async function nextBoard(stream) {
  for (;;) {
    const event = await stream.next();
    assert.ok(event, 'Board stream closed before a snapshot');
    if (event.type === 'board') return event.data;
  }
}

export async function linuxRoomReconnect({ create, edit, openEvents, workspace, read }) {
  const fixture = fixtureDatabase();
  const board = 'linux-reconnect';
  const job = 'research-prompt';
  const room = 'room-research';
  const prompt = 'Add 8 and 5.';
  const resultId = 'answer-' + job;
  const answers = snapshot => snapshot.board.items.filter(item => item.id === resultId);
  let stream;
  try {
    await fixture.start();
    await create(board, 'Research fixture');
    stream = await openEvents(workspace(board, 'events'), 30000);
    assert.equal((await nextBoard(stream)).revision, 0);

    await edit(board, 'submit-' + job, { items: [{ id: job, create: true, patch: {
      kind: 'card', title: 'Research prompt', status: 'active', values: { room,prompt }
    } }] });
    const submitted = await nextBoard(stream);
    assert.equal(submitted.revision, 1);
    assert.deepEqual(submitted.board.items.find(item => item.id === job).values, { room,prompt });
    fixture.sql(`INSERT INTO job (id,board,room,prompt) VALUES (:'id',:'board',:'room',:'prompt');`,
      { id: job, board: submitted.id, ...submitted.board.items.find(item => item.id === job).values });

    let worker = fixture.worker(1);
    await waitUntil('first Linux worker receipt', () =>
      docker(['logs', worker]).includes('Linux worker receipt committed'));
    assert.equal(fixture.sql('SELECT (SELECT count(*) FROM receipt),(SELECT count(*) FROM outbox);'), '1|0');
    stream.close();
    docker(['kill', '--signal', 'KILL', worker]);
    assert.equal(docker(['wait', worker]), '137');

    stream = await openEvents(workspace(board, 'events'), 30000);
    const resumed = await nextBoard(stream);
    assert.equal(resumed.revision, submitted.revision);
    assert.equal(answers(resumed).length, 0, 'Reconnect must precede result publication');
    await waitUntil('first lease expiry', () => fixture.sql('SELECT lease_until<=now() FROM job;') === 't');
    worker = fixture.worker(2);
    assert.equal(docker(['wait', worker]), '0', docker(['logs', worker]));
    assert.equal(fixture.sql(`
      SELECT state,attempt,(SELECT count(*) FROM receipt),(SELECT count(*) FROM provider_attempt),
             (SELECT count(*) FROM outbox) FROM job;
    `), 'done|2|1|2|1');

    const item = JSON.parse(fixture.sql('SELECT row_to_json(outbox) FROM outbox WHERE NOT delivered;'));
    assert.deepEqual(item, { id:job, board, room, answer:13, delivered:false });
    const outcome = { items: [{ id: resultId, create: true, patch: {
      kind: 'note', title: 'Research result', status: 'done', values: { job:item.id, room:item.room, answer:item.answer }
    } }] };
    const published = await edit(item.board, 'complete-' + item.id, outcome);
    assert.equal(published.revision, 2);
    const delivered = await nextBoard(stream);
    assert.equal(delivered.revision, 2);
    assert.deepEqual(answers(delivered).map(item => item.values), [{ job,room,answer:13 }]);

    // The relay has not saved its acknowledgement yet. Retry the same outbox command.
    assert.equal(fixture.sql('SELECT delivered FROM outbox;'), 'f');
    const repeated = await edit(item.board, 'complete-' + item.id, outcome);
    assert.equal(repeated.revision, published.revision);
    fixture.sql('UPDATE outbox SET delivered=true;');

    // A known later event proves the retransmit emitted no extra Board snapshot.
    const probe = await edit(board, 'verify-stream-order', { meta: { description: 'Stream order check' } });
    assert.equal(probe.revision, 3);
    const fence = await nextBoard(stream);
    assert.equal(fence.revision, 3);
    assert.equal(answers(fence).length, 1);
    assert.deepEqual(answers(await read(workspace(board))).map(item => item.values), [{ job,room,answer:13 }]);
  } finally {
    stream?.close();
    fixture.close();
  }
}
