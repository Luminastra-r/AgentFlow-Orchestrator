/** Durable single-owner lease for a running Host.
 * SQLite is the existing coordination store; this adds no second scheduler. */
export const hostLeaseSql = `
CREATE TABLE IF NOT EXISTS host_leases(
  project_id TEXT PRIMARY KEY,
  host_instance_id TEXT NOT NULL,
  owner TEXT NOT NULL,
  generation INTEGER NOT NULL,
  expires_at TEXT NOT NULL,
  heartbeat_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS host_leases_expiry ON host_leases(expires_at);
`;
