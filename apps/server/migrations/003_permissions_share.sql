-- M2c 页面级权限 + 公开分享 + 邀请 + API Key + 管理员。
-- 权限语义：页面 visibility=workspace/restricted/private；有效权限取
-- 祖先链（parent_id / 行页的 database_id）更严者，子页收紧生效、
-- 放宽不越父级；private/restricted 仅创建者与显式授权可见，
-- 工作区 owner/admin 不绕过。
ALTER TABLE pages ADD COLUMN created_by TEXT REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE pages ADD COLUMN visibility TEXT NOT NULL DEFAULT 'workspace'
  CHECK (visibility IN ('workspace','restricted','private'));
UPDATE pages p SET created_by = w.created_by
  FROM workspaces w WHERE w.id = p.workspace_id AND p.created_by IS NULL;

CREATE TABLE page_permissions (
  page_id TEXT NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  level TEXT NOT NULL CHECK (level IN ('view','edit')),
  created_at BIGINT NOT NULL,
  PRIMARY KEY (page_id, user_id)
);
CREATE INDEX idx_page_perm_user ON page_permissions(user_id);

CREATE TABLE page_shares (
  page_id TEXT PRIMARY KEY REFERENCES pages(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  password_hash TEXT,
  expires_at BIGINT,
  created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);

CREATE TABLE workspace_invites (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  email TEXT,
  role TEXT NOT NULL CHECK (role IN ('admin','member','viewer')),
  expires_at BIGINT,
  max_uses INTEGER,
  uses INTEGER NOT NULL DEFAULT 0,
  revoked_at BIGINT,
  created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at BIGINT NOT NULL
);
CREATE INDEX idx_invites_ws ON workspace_invites(workspace_id);

CREATE TABLE api_keys (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL DEFAULT '',
  key_hash TEXT NOT NULL UNIQUE,
  prefix TEXT NOT NULL,
  scope TEXT NOT NULL CHECK (scope IN ('read','write')),
  workspace_id TEXT REFERENCES workspaces(id) ON DELETE CASCADE,
  last_used_at BIGINT,
  revoked_at BIGINT,
  created_at BIGINT NOT NULL
);
CREATE INDEX idx_api_keys_user ON api_keys(user_id);

ALTER TABLE users ADD COLUMN disabled_at BIGINT;
