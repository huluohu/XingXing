-- 图床一期：附件后端字段（方案 docs/image-hosting-plan.md §4.1/§6 一期）。
-- 正文引用仍只认 attachment:<id> / 签名 URL，字节放哪由本表映射：
-- backend=local（默认，旧数据与未配置 S3 时行为不变）/ s3（object_key
-- 指向 S3 兼容桶内对象）/ external（external_url 外链，二期图床模式预留，
-- 本期不产生）。sync_state=pending 表示本应进 S3 但上传失败已回退本地，
-- 待迁移/重试任务补传；sync_error 只记状态码类摘要，不记凭据。
ALTER TABLE attachments
  ADD COLUMN backend TEXT NOT NULL DEFAULT 'local'
    CHECK (backend IN ('local', 's3', 'external')),
  ADD COLUMN object_key TEXT,
  ADD COLUMN external_url TEXT,
  ADD COLUMN sync_state TEXT NOT NULL DEFAULT 'synced'
    CHECK (sync_state IN ('synced', 'pending')),
  ADD COLUMN sync_error TEXT,
  ADD COLUMN sync_attempts INTEGER NOT NULL DEFAULT 0;

CREATE INDEX idx_attachments_backend ON attachments(workspace_id, backend);
CREATE INDEX idx_attachments_pending ON attachments(sync_state)
  WHERE sync_state = 'pending';
