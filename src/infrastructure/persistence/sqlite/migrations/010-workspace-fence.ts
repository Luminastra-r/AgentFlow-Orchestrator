// Workspace ownership is mutable coordination, not an acceptance or Task state.
// Expiry alone never releases a holder whose process state is unknown.
export const workspaceFenceSql = `
CREATE TABLE workspace_fences (
 identity TEXT PRIMARY KEY,
 generation INTEGER NOT NULL CHECK(generation > 0),
 owner TEXT NOT NULL,
 state TEXT NOT NULL CHECK(state IN ('HELD','QUARANTINED','RELEASED')),
 updated_at TEXT NOT NULL
) STRICT;
`;
