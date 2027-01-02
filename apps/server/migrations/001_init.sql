-- 迷谷服务端初始 schema（M2a）。
-- 与客户端模型对齐（packages/core）：ID 本地生成可上行（M2b 绑定合并），
-- 时间戳统一 epoch 毫秒 bigint，文档 JSONB + yjs_state 预留（M2b 同步）。
CREATE TABLE users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL DEFAULT '',
  password_hash TEXT NOT NULL,
  is_admin BOOLEAN NOT NULL DEFAULT FALSE,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);

CREATE TABLE sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  access_token_hash TEXT NOT NULL UNIQUE,
  refresh_token_hash TEXT NOT NULL UNIQUE,
  access_expires_at BIGINT NOT NULL,
  refresh_expires_at BIGINT NOT NULL,
  created_at BIGINT NOT NULL,
  last_used_at BIGINT NOT NULL
);
CREATE INDEX idx_sessions_user ON sessions(user_id);

CREATE TABLE workspaces (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);

CREATE TABLE workspace_members (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('owner','admin','member','viewer')),
  created_at BIGINT NOT NULL,
  PRIMARY KEY (workspace_id, user_id)
);
CREATE INDEX idx_members_user ON workspace_members(user_id);

CREATE TABLE pages (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  parent_id TEXT REFERENCES pages(id) ON DELETE SET NULL,
  kind TEXT NOT NULL DEFAULT 'page' CHECK (kind IN ('page','database','row')),
  database_id TEXT REFERENCES pages(id) ON DELETE CASCADE,
  title TEXT NOT NULL DEFAULT '',
  icon TEXT,
  cover TEXT,
  tags JSONB NOT NULL DEFAULT '[]'::jsonb,
  sort_order DOUBLE PRECISION NOT NULL DEFAULT 0,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  deleted_at BIGINT
);
CREATE INDEX idx_pages_workspace ON pages(workspace_id, deleted_at);
CREATE INDEX idx_pages_parent ON pages(parent_id);
CREATE INDEX idx_pages_database ON pages(database_id);

CREATE TABLE page_docs (
  page_id TEXT PRIMARY KEY REFERENCES pages(id) ON DELETE CASCADE,
  content JSONB NOT NULL DEFAULT '[]'::jsonb,
  yjs_state BYTEA,
  updated_at BIGINT NOT NULL
);

CREATE TABLE databases (
  page_id TEXT PRIMARY KEY REFERENCES pages(id) ON DELETE CASCADE,
  def JSONB NOT NULL,
  updated_at BIGINT NOT NULL
);

CREATE TABLE row_values (
  row_page_id TEXT PRIMARY KEY REFERENCES pages(id) ON DELETE CASCADE,
  database_id TEXT NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
  values JSONB NOT NULL DEFAULT '{}'::jsonb,
  sort_order DOUBLE PRECISION NOT NULL DEFAULT 0,
  updated_at BIGINT NOT NULL
);
CREATE INDEX idx_row_values_db ON row_values(database_id, sort_order);

CREATE TABLE page_links (
  source_page_id TEXT NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
  target_page_id TEXT NOT NULL,
  context TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (source_page_id, target_page_id, context)
);
CREATE INDEX idx_page_links_target ON page_links(target_page_id);

CREATE TABLE page_versions (
  id TEXT PRIMARY KEY,
  page_id TEXT NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
  title TEXT NOT NULL DEFAULT '',
  chars INTEGER NOT NULL DEFAULT 0,
  content JSONB NOT NULL,
  created_at BIGINT NOT NULL
);
CREATE INDEX idx_page_versions_page ON page_versions(page_id, created_at DESC);

CREATE TABLE templates (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  icon TEXT,
  content JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at BIGINT NOT NULL
);
CREATE INDEX idx_templates_workspace ON templates(workspace_id);

-- 服务端搜索：与客户端同规则预分词（bigram+拼音），倒排表 + 单页记录。
CREATE TABLE search_pages (
  page_id TEXT PRIMARY KEY REFERENCES pages(id) ON DELETE CASCADE,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  title TEXT NOT NULL DEFAULT '',
  icon TEXT,
  body_text TEXT NOT NULL DEFAULT '',
  title_pinyin TEXT NOT NULL DEFAULT '',
  title_initials TEXT NOT NULL DEFAULT '',
  body_initials TEXT NOT NULL DEFAULT '',
  updated_at BIGINT NOT NULL
);
CREATE INDEX idx_search_pages_ws ON search_pages(workspace_id);

CREATE TABLE search_terms (
  workspace_id TEXT NOT NULL,
  term TEXT NOT NULL,
  page_id TEXT NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
  score INTEGER NOT NULL,
  PRIMARY KEY (workspace_id, term, page_id)
);
CREATE INDEX idx_search_terms_lookup ON search_terms(workspace_id, term);
CREATE INDEX idx_search_terms_page ON search_terms(page_id);
