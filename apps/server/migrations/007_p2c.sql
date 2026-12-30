-- P2c 服务端：Webhook 派发 + 数据库自动化规则 + 联机向量索引。
-- 时间戳统一 epoch 毫秒 bigint（与既有表一致）。

-- 工作区 Webhook：events 为订阅事件名数组（JSONB），secret 为 HMAC 签名密钥，
-- 仅创建时经 API 返回一次，之后列表/详情不再回显。
CREATE TABLE webhooks (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  url TEXT NOT NULL,
  events JSONB NOT NULL DEFAULT '[]'::jsonb,
  secret TEXT NOT NULL,
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at BIGINT NOT NULL
);
CREATE INDEX idx_webhooks_workspace ON webhooks(workspace_id, created_at);

-- 投递记录：一次事件对一个 hook 一行；重试在同一行累计 attempts。
-- hook 删除后记录保留（webhook_id 置空），日志可追溯。
-- payload 为实际发送的信封 {event, workspaceId, timestamp, data}，重试原样重发。
CREATE TABLE webhook_deliveries (
  id TEXT PRIMARY KEY,
  webhook_id TEXT REFERENCES webhooks(id) ON DELETE SET NULL,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  event_type TEXT NOT NULL,
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'success', 'failed')),
  attempts INTEGER NOT NULL DEFAULT 0,
  last_status_code INTEGER,
  last_error TEXT,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);
CREATE INDEX idx_webhook_deliveries_ws
  ON webhook_deliveries(workspace_id, created_at DESC);
CREATE INDEX idx_webhook_deliveries_hook
  ON webhook_deliveries(webhook_id, created_at DESC);

-- 自动化规则：database_id 为数据库页 id；trigger={propertyId,toValue}，
-- 行属性由非 toValue 变为 toValue 时触发；actions 为动作数组
-- （comment / set_property / webhook，结构见 app.ts P2c 段注释）。
CREATE TABLE automation_rules (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  database_id TEXT NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
  name TEXT NOT NULL DEFAULT '',
  trigger JSONB NOT NULL DEFAULT '{}'::jsonb,
  actions JSONB NOT NULL DEFAULT '[]'::jsonb,
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at BIGINT NOT NULL
);
CREATE INDEX idx_automation_rules_db
  ON automation_rules(database_id, created_at);
CREATE INDEX idx_automation_rules_ws
  ON automation_rules(workspace_id, created_at);

-- 自动化执行日志：一条规则对一行触发一次一行，detail 记各动作结果/失败原因。
-- 规则删除后日志保留（rule_id 置空）。
CREATE TABLE automation_logs (
  id TEXT PRIMARY KEY,
  rule_id TEXT REFERENCES automation_rules(id) ON DELETE SET NULL,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  row_page_id TEXT REFERENCES pages(id) ON DELETE SET NULL,
  status TEXT NOT NULL CHECK (status IN ('success', 'failed')),
  detail TEXT NOT NULL DEFAULT '',
  created_at BIGINT NOT NULL
);
CREATE INDEX idx_automation_logs_ws
  ON automation_logs(workspace_id, created_at DESC);

-- 联机向量索引：pgvector 需数据库扩展、PGlite 不支持，故向量以 JSON 数组
-- 落库，搜索时服务端全量拉取做余弦排序（工作区量级够用；量大后再迁
-- pgvector/外部向量库，接口不变）。一页多块，PK(page_id, chunk_index)，
-- 写入为整页全量替换。
CREATE TABLE page_embeddings (
  page_id TEXT NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  chunk_index INTEGER NOT NULL,
  chunk_text TEXT NOT NULL DEFAULT '',
  embedding JSONB NOT NULL DEFAULT '[]'::jsonb,
  model TEXT NOT NULL DEFAULT '',
  updated_at BIGINT NOT NULL,
  PRIMARY KEY (page_id, chunk_index)
);
CREATE INDEX idx_page_embeddings_ws ON page_embeddings(workspace_id);
