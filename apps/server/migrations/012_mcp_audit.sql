-- MCP 审计日志：远程 MCP 每次 tools/call 一行（调用者 / API Key / 工具 /
-- 结果 / 时间），实例管理员在后台可见（GET /api/admin/mcp-audit）。
-- 只记元数据不记参数与正文，避免把知识库内容抄进日志表。
-- user_id / api_key_id 不设外键：用户或 Key 删除后审计仍可追溯。
CREATE TABLE mcp_audit_log (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  user_email TEXT NOT NULL DEFAULT '',
  api_key_id TEXT,
  tool TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('ok', 'error')),
  detail TEXT NOT NULL DEFAULT '',
  created_at BIGINT NOT NULL
);
CREATE INDEX idx_mcp_audit_created ON mcp_audit_log(created_at DESC);
CREATE INDEX idx_mcp_audit_user ON mcp_audit_log(user_id, created_at DESC);
