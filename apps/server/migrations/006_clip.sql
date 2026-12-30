-- P2b 网页剪藏：页面来源链接 + 原文快照附件 id（防链接失效）。
-- 快照本体走 attachments 内容寻址存储，这里只挂引用。
ALTER TABLE pages ADD COLUMN source_url TEXT;
ALTER TABLE pages ADD COLUMN snapshot_attachment_id TEXT;
