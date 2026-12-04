CREATE TABLE IF NOT EXISTS solver_links (
  discord_id TEXT PRIMARY KEY NOT NULL,
  github_id TEXT NOT NULL UNIQUE,
  github_login TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  next_sync_at INTEGER NOT NULL DEFAULT 0,
  lease_until INTEGER NOT NULL DEFAULT 0,
  lease_token TEXT
);

CREATE INDEX IF NOT EXISTS solver_links_due ON solver_links (next_sync_at);
