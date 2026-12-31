-- P3b PDF 阅读批注：pdf 页类型 + 原文件附件引用 + 批注独立增量存储。
-- 原文件走既有 attachments 内容寻址去重（workspace+sha256 唯一）；
-- 批注只存页码/归一化矩形/原文锚点/笔记，改一条只更新一行，不重写全文。
ALTER TABLE pages DROP CONSTRAINT IF EXISTS pages_kind_check;
ALTER TABLE pages ADD CONSTRAINT pages_kind_check
  CHECK (kind IN ('page', 'database', 'row', 'skill', 'pdf'));
ALTER TABLE pages ADD COLUMN pdf_attachment_id TEXT;
ALTER TABLE pages ADD COLUMN pdf_page_count INTEGER;

CREATE TABLE pdf_annotations (
  id TEXT PRIMARY KEY,
  page_id TEXT NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
  pdf_page INTEGER NOT NULL,
  color TEXT NOT NULL DEFAULT 'yellow',
  quote TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  rects JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);
CREATE INDEX idx_pdf_annotations_page ON pdf_annotations(page_id, pdf_page, created_at);
