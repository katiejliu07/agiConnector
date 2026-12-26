import { randomUUID } from 'node:crypto';

export async function installProjectSharing(pool) {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS factory.project_shares (
      owner_id text NOT NULL, project_id uuid NOT NULL, id uuid NOT NULL UNIQUE,
      access_key uuid NOT NULL UNIQUE,
      PRIMARY KEY (owner_id, project_id),
      FOREIGN KEY (owner_id, project_id) REFERENCES factory.projects (owner_id, id)
    );
    CREATE TABLE IF NOT EXISTS factory.project_viewers (
      viewer_id text NOT NULL, share_id uuid NOT NULL REFERENCES factory.project_shares (id) ON DELETE CASCADE,
      PRIMARY KEY (viewer_id, share_id)
    );
    ALTER TABLE factory.project_shares ENABLE ROW LEVEL SECURITY;
    ALTER TABLE factory.project_shares FORCE ROW LEVEL SECURITY;
    ALTER TABLE factory.project_viewers ENABLE ROW LEVEL SECURITY;
    ALTER TABLE factory.project_viewers FORCE ROW LEVEL SECURITY;
    DO $sharing$
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'factory'
          AND tablename = 'project_shares' AND policyname = 'share_owner') THEN
        CREATE POLICY share_owner ON factory.project_shares
          USING (owner_id = current_setting('factory.owner_id', true));
        CREATE POLICY share_viewer ON factory.project_viewers
          USING (viewer_id = current_setting('factory.owner_id', true));
        CREATE POLICY share_admission ON factory.project_shares FOR SELECT USING (
          access_key::text = current_setting('factory.share_key', true)
          OR EXISTS (SELECT 1 FROM factory.project_viewers WHERE share_id = project_shares.id)
        );
        CREATE POLICY shared_project_read ON factory.projects FOR SELECT USING (
          EXISTS (SELECT 1 FROM factory.project_shares AS s JOIN factory.project_viewers AS v ON v.share_id = s.id
            WHERE s.owner_id = projects.owner_id AND s.project_id = projects.id)
        );
        CREATE POLICY shared_run_read ON factory.runs FOR SELECT USING (
          EXISTS (SELECT 1 FROM factory.project_shares AS s JOIN factory.project_viewers AS v ON v.share_id = s.id
            WHERE s.owner_id = runs.owner_id AND s.project_id = runs.project_id)
        );
      END IF;
    END
    $sharing$;
  `);
}

export function projectSharing(scoped, requireProject) {
  return {
    async resolve(client, owner, project) {
      if (project === null) return { owner, project };
      const { rows: [owned] } = await client.query(
        'SELECT 1 FROM factory.projects WHERE owner_id = $1 AND id = $2', [owner, project]);
      if (owned) return { owner, project };
      const { rows: [share] } = await client.query(`
        SELECT s.owner_id AS owner, s.project_id AS project, true AS shared
        FROM factory.project_viewers AS v JOIN factory.project_shares AS s ON s.id = v.share_id
        WHERE v.viewer_id = $1 AND s.id = $2
      `, [owner, project]);
      return share ?? null;
    },
    link(owner, project, method) {
      return scoped(owner, async client => {
        await requireProject(client, owner, project);
        if (method === 'DELETE') {
          await client.query('DELETE FROM factory.project_shares WHERE owner_id = $1 AND project_id = $2', [owner, project]);
          return { key: null };
        }
        const { rows: [link] } = method === 'POST'
          ? await client.query(`
            INSERT INTO factory.project_shares (owner_id, project_id, id, access_key)
            VALUES ($1, $2, $3, $4)
            ON CONFLICT (owner_id, project_id) DO UPDATE SET access_key = project_shares.access_key
            RETURNING access_key AS key
          `, [owner, project, randomUUID(), randomUUID()])
          : await client.query('SELECT access_key AS key FROM factory.project_shares WHERE owner_id = $1 AND project_id = $2',
            [owner, project]);
        return { key: link?.key ?? null };
      });
    },
    join(viewer, key) {
      return scoped(viewer, async client => {
        await client.query("SELECT set_config('factory.share_key', $1, true)", [key]);
        const { rows: [share] } = await client.query(
          'SELECT id, owner_id, project_id FROM factory.project_shares WHERE access_key = $1', [key]);
        if (!share) throw Object.assign(new Error('This project link is no longer available.'), { status: 404 });
        if (share.owner_id !== viewer) {
          try {
            await client.query(`
              INSERT INTO factory.project_viewers (viewer_id, share_id) VALUES ($1, $2)
              ON CONFLICT (viewer_id, share_id) DO NOTHING
            `, [viewer, share.id]);
          } catch (error) {
            if (error.code === '23503') throw Object.assign(new Error('This project link is no longer available.'), { status: 404 });
            throw error;
          }
        }
        const { rows: [project] } = await client.query(
          'SELECT name FROM factory.projects WHERE owner_id = $1 AND id = $2', [share.owner_id, share.project_id]);
        return share.owner_id === viewer ? { id: share.project_id, name: project.name } :
          { id: share.id, name: project.name, shared: true };
      });
    },
  };
}
