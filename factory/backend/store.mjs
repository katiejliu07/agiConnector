import { isId } from '../../assets/model.mjs';
import { handles, inspectorView, REPLAY_WINDOW, snapshot, transitionCommand } from '../../command.mjs';
import { installProjectSharing, projectSharing } from './sharing.mjs';

export async function createFactoryStore(pool) {
  await pool.query(`
    CREATE SCHEMA IF NOT EXISTS factory;
    CREATE TABLE IF NOT EXISTS factory.projects (
      owner_id text NOT NULL, id uuid NOT NULL, name text NOT NULL,
      PRIMARY KEY (owner_id, id)
    );
    CREATE TABLE IF NOT EXISTS factory.runs (
      owner_id text NOT NULL, id uuid NOT NULL, request text NOT NULL,
      version integer NOT NULL, body jsonb NOT NULL, PRIMARY KEY (owner_id, id)
    );
    CREATE TABLE IF NOT EXISTS factory.events (
      owner_id text NOT NULL, run_id uuid NOT NULL, version integer NOT NULL,
      action text NOT NULL, view jsonb NOT NULL, PRIMARY KEY (owner_id, run_id, version),
      FOREIGN KEY (owner_id, run_id) REFERENCES factory.runs (owner_id, id)
    );
    CREATE TABLE IF NOT EXISTS factory.operations (
      owner_id text NOT NULL, run_id uuid NOT NULL, id text NOT NULL, request jsonb NOT NULL,
      PRIMARY KEY (owner_id, run_id, id),
      FOREIGN KEY (owner_id, run_id) REFERENCES factory.runs (owner_id, id)
    );
    ALTER TABLE factory.runs ADD COLUMN IF NOT EXISTS project_id uuid;
    ALTER TABLE factory.runs ADD COLUMN IF NOT EXISTS native boolean NOT NULL DEFAULT false;
    ALTER TABLE factory.runs ADD COLUMN IF NOT EXISTS created_at timestamptz NOT NULL DEFAULT now();
    CREATE INDEX IF NOT EXISTS factory_project_history
      ON factory.runs (owner_id, project_id, created_at DESC, id DESC);
    ALTER TABLE factory.projects ENABLE ROW LEVEL SECURITY;
    ALTER TABLE factory.projects FORCE ROW LEVEL SECURITY;
    ALTER TABLE factory.runs ENABLE ROW LEVEL SECURITY;
    ALTER TABLE factory.runs FORCE ROW LEVEL SECURITY;
    ALTER TABLE factory.events ENABLE ROW LEVEL SECURITY;
    ALTER TABLE factory.events FORCE ROW LEVEL SECURITY;
    ALTER TABLE factory.operations ENABLE ROW LEVEL SECURITY;
    ALTER TABLE factory.operations FORCE ROW LEVEL SECURITY;
    DO $policy$
    DECLARE relation text;
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'factory.runs'::regclass AND conname = 'factory_run_project') THEN
        ALTER TABLE factory.runs ADD CONSTRAINT factory_run_project FOREIGN KEY (owner_id, project_id) REFERENCES factory.projects (owner_id, id);
      END IF;
      FOREACH relation IN ARRAY ARRAY['projects', 'runs', 'events', 'operations'] LOOP
        IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'factory' AND tablename = relation AND policyname = 'account_scope') THEN
          EXECUTE format('CREATE POLICY account_scope ON factory.%I USING (owner_id = current_setting(''factory.owner_id'', true))', relation);
        END IF;
      END LOOP;
    END
    $policy$;
  `);
  await installProjectSharing(pool);

  async function scoped(owner, run) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query("SELECT set_config('factory.owner_id', $1, true)", [owner]);
      const result = await run(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async function requireProject(client, owner, project) {
    if (!project) return;
    const { rowCount } = await client.query(
      'SELECT 1 FROM factory.projects WHERE owner_id = $1 AND id = $2', [owner, project]);
    if (!rowCount) throw Object.assign(new Error('Project not found.'), { status: 404 });
  }

  function frame(project, id, version, run) {
    return { schema: 1, boardId: project ?? 'factory', runId: id, version, mode: 'snapshot', view: inspectorView(run, true) };
  }

  const sharing = projectSharing(scoped, requireProject);

  return {
    shareProject: sharing.link,
    joinProject: sharing.join,
    projects(owner) {
      return scoped(owner, async client => {
        const { rows } = await client.query(`
          SELECT id, name, shared FROM (
            SELECT id, name, false AS shared FROM factory.projects WHERE owner_id = $1
            UNION ALL
            SELECT s.id, p.name, true AS shared
            FROM factory.project_viewers AS v JOIN factory.project_shares AS s ON s.id = v.share_id
            JOIN factory.projects AS p ON p.owner_id = s.owner_id AND p.id = s.project_id
            WHERE v.viewer_id = $1
          ) AS projects ORDER BY lower(name), id
        `, [owner]);
        return rows.map(({ id, name, shared }) => shared ? { id, name, shared } : { id, name });
      });
    },
    createProject(owner, id, name) {
      return scoped(owner, async client => {
        const { rows: [project] } = await client.query(`
          INSERT INTO factory.projects (owner_id, id, name) VALUES ($1, $2, $3)
          ON CONFLICT (owner_id, id) DO UPDATE SET name = factory.projects.name
          RETURNING id, name
        `, [owner, id, name]);
        if (project.name !== name) throw Object.assign(new Error('This project ID already has a different name.'), { status: 409 });
        return project;
      });
    },
    history(owner, project) {
      return scoped(owner, async client => {
        const scope = await sharing.resolve(client, owner, project);
        if (!scope) throw Object.assign(new Error('Project not found.'), { status: 404 });
        const { rows } = await client.query(`
          SELECT id, request AS prompt, body FROM factory.runs
          WHERE owner_id = $1 AND project_id IS NOT DISTINCT FROM $2::uuid
          ORDER BY created_at DESC, id DESC LIMIT 50
        `, [scope.owner, scope.project]);
        return rows.map(({ id, prompt, body }) => ({ id, prompt, view: inspectorView(body, true) }));
      });
    },
    submit(owner, project, runId, prompt, operations, { native = false } = {}) {
      return scoped(owner, async client => {
        // Serialize duplicate delivery before evaluating or placing this run.
        await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [owner + ':' + runId]);
        const { rows: [existing] } = await client.query(
          'SELECT request, project_id, version, body, native FROM factory.runs WHERE owner_id = $1 AND id = $2', [owner, runId]);
        if (existing) {
          if (existing.request !== prompt || existing.project_id !== project || existing.native !== native) {
            throw Object.assign(new Error('This run ID already has a different request.'), { status: 409 });
          }
          return frame(project, runId, existing.version, existing.body);
        } else {
          await requireProject(client, owner, project);
          let run = null;
          const events = [];
          operations(input => {
            run = transitionCommand(run, events.length, input);
            events.push({ version: events.length + 1, action: input.action, view: inspectorView(run, true) });
            return run;
          });
          await client.query(`
            INSERT INTO factory.runs (owner_id, id, request, version, body, project_id, native)
            VALUES ($1, $2, $3, $4, $5, $6, $7)
          `, [owner, runId, prompt, events.length, run, project, native]);
          await client.query(`
            INSERT INTO factory.events (owner_id, run_id, version, action, view)
            SELECT $1, $2, version, action, view FROM jsonb_to_recordset($3::jsonb)
              AS event(version integer, action text, view jsonb)
          `, [owner, runId, JSON.stringify(events)]);
          return frame(project, runId, events.length, run);
        }
      });
    },
    command(owner, project, runId, input = null) {
      if (input !== null && !isId(input.opId)) throw Object.assign(new Error('Invalid operation ID.'), { status: 400 });
      return scoped(owner, async client => {
        if (input?.action === 'schedule') {
          await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
            ['factory-native:' + owner + ':' + (project ?? 'factory')]);
        }
        const { rows: [row] } = await client.query(`
          SELECT version, body FROM factory.runs
          WHERE owner_id = $1 AND id = $2 AND project_id IS NOT DISTINCT FROM $3::uuid AND native
          ${input === null ? '' : 'FOR UPDATE'}
        `, [owner, runId, project]);
        if (!row) return null;
        if (input === null) return snapshot(runId, row.version, row.body);

        const { rows: [operation] } = await client.query(`
          SELECT request = $4::jsonb AS same FROM factory.operations
          WHERE owner_id = $1 AND run_id = $2 AND id = $3
        `, [owner, runId, input.opId, input]);
        if (operation) {
          if (!operation.same) throw Object.assign(new Error('This operation ID already has a different request.'), { status: 409 });
          return snapshot(runId, row.version, row.body);
        }
        let otherWorkers = [];
        if (input.action === 'schedule') {
          const { rows } = await client.query(`
            SELECT body FROM factory.runs WHERE owner_id = $1 AND id <> $2 AND native
            AND project_id IS NOT DISTINCT FROM $3::uuid
          `, [owner, runId, project]);
          otherWorkers = rows.flatMap(record => handles(record.body));
        }
        const before = JSON.stringify(row.body);
        const run = transitionCommand(row.body, row.version, input, otherWorkers);
        let version = row.version;
        if (JSON.stringify(run) !== before) {
          await client.query('UPDATE factory.runs SET version = $3, body = $4 WHERE owner_id = $1 AND id = $2',
            [owner, runId, ++version, run]);
          await client.query('INSERT INTO factory.events (owner_id, run_id, version, action, view) VALUES ($1, $2, $3, $4, $5)',
            [owner, runId, version, input.action, inspectorView(run, true)]);
        }
        await client.query('INSERT INTO factory.operations (owner_id, run_id, id, request) VALUES ($1, $2, $3, $4)',
          [owner, runId, input.opId, input]);
        return snapshot(runId, version, run);
      });
    },
    async feed(owner, project, runId, after) {
      const row = await scoped(owner, async client => {
        const scope = await sharing.resolve(client, owner, project);
        if (!scope) return null;
        if (scope.shared) {
          const { rows } = await client.query(`
            SELECT version, body FROM factory.runs
            WHERE owner_id = $1 AND id = $2 AND project_id = $3
          `, [scope.owner, runId, scope.project]);
          return rows[0];
        }
        const { rows } = await client.query(`
        SELECT run.version, run.body, replay.events FROM factory.runs AS run
        LEFT JOIN LATERAL (
          SELECT jsonb_agg(jsonb_build_object('version', version, 'action', action, 'view', view)
                           ORDER BY version) AS events
          FROM factory.events
          WHERE owner_id = run.owner_id AND run_id = run.id AND version > $3::integer
        ) AS replay ON $3::integer BETWEEN GREATEST(0, run.version - $4::integer) AND run.version
        WHERE run.owner_id = $1 AND run.id = $2 AND run.project_id IS NOT DISTINCT FROM $5::uuid
        `, [owner, runId, after, REPLAY_WINDOW, project]);
        return rows[0];
      });
      if (!row) return null;
      const envelope = { schema: 1, boardId: project ?? 'factory', runId, version: row.version };
      const events = row.events ?? [];
      if (after !== null && after <= row.version && events.length === row.version - after) {
        return { ...envelope, mode: 'events', events };
      }
      return frame(project, runId, row.version, row.body);
    },
  };
}
