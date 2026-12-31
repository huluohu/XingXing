-- 性能优化二期（docs/performance-optimization-plan.md §3.2）：
-- 版本快照 gzip 压缩 + 增量链。旧行 format 为空、content 内联直读兼容；
-- 新行 content 为空，content_gz 存 gzip 全量（format='gzip-full'）或
-- gzip 块增量（format='gzip-delta'，base_version_id 指上一版，周期全量）。
-- attachment_refs 为落库时提取的附件引用，孤儿扫描免解压判引用。
ALTER TABLE page_versions
  ADD COLUMN format TEXT,
  ADD COLUMN base_version_id TEXT,
  ADD COLUMN content_gz BYTEA,
  ADD COLUMN attachment_refs TEXT[];
ALTER TABLE page_versions ALTER COLUMN content DROP NOT NULL;
