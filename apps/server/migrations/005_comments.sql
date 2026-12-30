-- P2b 评论协作：线程（页面/块锚定）+ 评论（软删、@提及）。
-- 权限语义：能看页面即可评论（view 可评论）；删评论仅作者本人，
-- 公开页匿名评论（author_id 为空）由页面可编辑者删除。
-- 评论不进搜索索引。
CREATE TABLE comment_threads (
  id TEXT PRIMARY KEY,
  page_id TEXT NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
  block_id TEXT,
  block_quote TEXT,
  resolved BOOLEAN NOT NULL DEFAULT FALSE,
  resolved_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  resolved_at BIGINT,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);
CREATE INDEX idx_comment_threads_page ON comment_threads(page_id, created_at);

CREATE TABLE comments (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL REFERENCES comment_threads(id) ON DELETE CASCADE,
  page_id TEXT NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
  block_id TEXT,
  author_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  author_name TEXT NOT NULL DEFAULT '',
  body TEXT NOT NULL,
  mentions JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  deleted_at BIGINT
);
CREATE INDEX idx_comments_page ON comments(page_id, created_at);
CREATE INDEX idx_comments_thread ON comments(thread_id, created_at);

-- 公开分享页评论开关（默认关；开后匿名可评，密码门内才可评）。
ALTER TABLE page_shares ADD COLUMN allow_comments BOOLEAN NOT NULL DEFAULT FALSE;
