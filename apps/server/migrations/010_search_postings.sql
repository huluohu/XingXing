-- 搜索索引 v2（性能专项第2段A，docs/performance.md 瓶颈1/8）：
-- 旧 search_terms 一行一 posting，15002 页语料 732 万行/1.70GB
-- （原始文本 75 倍），且 idx_search_terms_lookup 被 PK 前缀完全覆盖。
-- 新表示：search_postings 一行 = 一个 (工作区, term, shard) 的打包
-- postings（varint delta + 分值字节，见 search.ts encodePostings），
-- shard = search_pages.seq >> 10。旧表数据不迁移：启动时按
-- SEARCH_INDEX_VERSION 从 search_pages（title/body_text）全量重建，
-- 顺带把拼音字段切到 pinyin-pro 读音。
CREATE SEQUENCE IF NOT EXISTS search_page_seq;
ALTER TABLE search_pages ADD COLUMN IF NOT EXISTS seq INTEGER;
UPDATE search_pages SET seq = nextval('search_page_seq') WHERE seq IS NULL;
ALTER TABLE search_pages ALTER COLUMN seq SET DEFAULT nextval('search_page_seq');
ALTER TABLE search_pages ALTER COLUMN seq SET NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_search_pages_seq ON search_pages(seq);

-- 工作区整数序号：postings 行里不重复存 36 字节 UUID。
CREATE SEQUENCE IF NOT EXISTS workspace_seq;
ALTER TABLE workspaces ADD COLUMN IF NOT EXISTS seq INTEGER;
UPDATE workspaces SET seq = nextval('workspace_seq') WHERE seq IS NULL;
ALTER TABLE workspaces ALTER COLUMN seq SET DEFAULT nextval('workspace_seq');
ALTER TABLE workspaces ALTER COLUMN seq SET NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_workspaces_seq ON workspaces(seq);

-- 页面级权限映射缓存的失效版本号：页面/成员/授权变更时 +1
-- （app.ts bumpAccessVersion），缓存按 (工作区,用户,version) 命中。
ALTER TABLE workspaces
  ADD COLUMN IF NOT EXISTS access_version BIGINT NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS search_postings (
  ws_seq INTEGER NOT NULL,
  term TEXT NOT NULL,
  shard INTEGER NOT NULL,
  postings BYTEA NOT NULL,
  PRIMARY KEY (ws_seq, term, shard)
);
-- 拉丁前缀查询走 LIKE 'prefix%'：默认 collation 下 PK 索引不保证可用，
-- text_pattern_ops 索引与 collation 无关（代价约数 MB，见 performance.md）。
CREATE INDEX IF NOT EXISTS idx_search_postings_term_pattern
  ON search_postings(ws_seq, term text_pattern_ops, shard);

-- 旧倒排表连同冗余索引 idx_search_terms_lookup 一并删除。
DROP TABLE IF EXISTS search_terms;
