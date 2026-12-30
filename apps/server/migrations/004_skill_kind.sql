-- AI 集成阶段 B：页面种类增加 skill（工作区技能页，格式预留不做执行宿主）。
-- kind 是 TEXT + CHECK 约束，加值只需换约束，无数据迁移。
ALTER TABLE pages DROP CONSTRAINT IF EXISTS pages_kind_check;
ALTER TABLE pages ADD CONSTRAINT pages_kind_check
  CHECK (kind IN ('page', 'database', 'row', 'skill'));
