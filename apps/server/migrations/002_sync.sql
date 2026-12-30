-- M2b 实时同步 + 绑定/解绑 + 附件。
-- page_docs.yjs_state 已在 001 预留；本迁移补种子化 claim、附件表、kv（签名密钥）。
ALTER TABLE page_docs ADD COLUMN seed_claimed_at BIGINT;

CREATE TABLE attachments (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  sha256 TEXT NOT NULL,
  mime TEXT NOT NULL DEFAULT 'application/octet-stream',
  size BIGINT NOT NULL DEFAULT 0,
  created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at BIGINT NOT NULL,
  UNIQUE (workspace_id, sha256)
);
CREATE INDEX idx_attachments_workspace ON attachments(workspace_id);

CREATE TABLE kv (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
