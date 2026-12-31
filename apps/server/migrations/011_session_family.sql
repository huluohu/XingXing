-- 安全加固批：refresh token 重用检测（会话族吊销）。
-- 编号说明：010 预留给性能专项，本批用 011；合并时核对迁移序号
-- （若性能专项 010 未合入，011 先行无碍——迁移按文件名序执行、
--  已应用记录在 schema_migrations，010 后补仍会执行）。
-- sessions.family_id：同一登录链（issueTokens 起、refresh 轮换延续）
-- 共享一个族 id；旧行回填为自身 id（各自成族）。
-- refresh_token_history：轮换掉的旧 refresh token 哈希留档；旧 token
-- 再被出示 = 重用（疑似窃取），整族会话吊销。历史行随用户删除级联；
-- 族吊销后保留历史行，后续再出示仍命中并重复吊销（幂等）。
ALTER TABLE sessions ADD COLUMN family_id TEXT;
UPDATE sessions SET family_id = id WHERE family_id IS NULL;
CREATE INDEX idx_sessions_family ON sessions(family_id);

CREATE TABLE refresh_token_history (
  token_hash TEXT PRIMARY KEY,
  family_id TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  rotated_at BIGINT NOT NULL
);
CREATE INDEX idx_refresh_history_family ON refresh_token_history(family_id);
