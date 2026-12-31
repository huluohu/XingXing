-- P3c 白板画布：whiteboard 页类型 + 元素一行一条增量存储。
-- 改一个元素只 upsert 一行，不整板重写；props 存类型专有字段
-- （text/pageRefId/fromId/toId/points/color/fill/src）。
ALTER TABLE pages DROP CONSTRAINT IF EXISTS pages_kind_check;
ALTER TABLE pages ADD CONSTRAINT pages_kind_check
  CHECK (kind IN ('page', 'database', 'row', 'skill', 'pdf', 'whiteboard'));

CREATE TABLE board_elements (
  id TEXT PRIMARY KEY,
  page_id TEXT NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
  type TEXT NOT NULL,
  x DOUBLE PRECISION NOT NULL DEFAULT 0,
  y DOUBLE PRECISION NOT NULL DEFAULT 0,
  w DOUBLE PRECISION NOT NULL DEFAULT 0,
  h DOUBLE PRECISION NOT NULL DEFAULT 0,
  z DOUBLE PRECISION NOT NULL DEFAULT 0,
  props JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);
CREATE INDEX idx_board_elements_page ON board_elements(page_id, z, created_at);
