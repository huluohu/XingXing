//! 一次性旧数据导入（改名收尾，唯一允许提旧路径的地方）。
//!
//! 迷谷 0.2.0 起 identifier 改为 app.migu、本地库改名为 migu.db，
//! 与旧版（app.xingxing / xingxing.db）完全不混杂、不保留兼容别名。
//! 桌面端首次启动时检测旧数据目录，用户一键把旧库复制为新目录的
//! migu.db（旧目录原样保留、不删）；导入完成后本模块不再参与运行。
//! Android 跨包名读不到旧应用沙盒，走旧版导出 ZIP → 新版导入，
//! 界面文案在 DataLocation.tsx。

use rusqlite::{Connection, OptionalExtension};
use std::path::{Path, PathBuf};

/// 旧版 identifier（仅本模块使用）。
const LEGACY_IDENTIFIER: &str = "app.xingxing";
/// 旧版本地库文件名（仅本模块使用）。
const LEGACY_DB_FILE: &str = "xingxing.db";

/// 检测旧库位置，依次查：
/// 1. 旧版自定义数据目录（旧 app_config_dir 下 data-location.json 的 dataDir）；
/// 2. 旧 identifier 默认数据目录（与新默认目录同级）；
/// 3. 当前数据目录里的旧库文件（自定义目录沿用同一文件夹时）。
/// 查到存在的文件即返回；都不存在返回 None。
pub fn detect_legacy_db(
    default_dir: &Path,
    config_dir: &Path,
    current_dir: &Path,
) -> Option<PathBuf> {
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Some(parent) = config_dir.parent() {
        let legacy_config = parent.join(LEGACY_IDENTIFIER).join("data-location.json");
        if let Ok(text) = std::fs::read_to_string(&legacy_config) {
            if let Ok(v) = serde_json::from_str::<serde_json::Value>(&text) {
                if let Some(custom) = v.get("dataDir").and_then(|d| d.as_str()) {
                    if !custom.trim().is_empty() {
                        candidates.push(PathBuf::from(custom).join(LEGACY_DB_FILE));
                    }
                }
            }
        }
    }
    if let Some(parent) = default_dir.parent() {
        candidates.push(parent.join(LEGACY_IDENTIFIER).join(LEGACY_DB_FILE));
    }
    candidates.push(current_dir.join(LEGACY_DB_FILE));
    candidates
        .into_iter()
        .find(|p| p.is_file() && p.metadata().map(|m| m.len() > 0).unwrap_or(false))
}

/// 把旧库复制到 tmp_dst 并校验。走 SQLite VACUUM INTO：旧库若带
/// 未合并的 WAL 也能完整读出；旧文件不删、不改名。
pub fn copy_legacy_db(src: &Path, tmp_dst: &Path) -> Result<(), String> {
    if let Some(parent) = tmp_dst.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("创建数据目录失败：{e}"))?;
    }
    let _ = std::fs::remove_file(tmp_dst);
    let conn = Connection::open(src).map_err(|e| format!("打开旧版数据库失败：{e}"))?;
    conn.execute_batch("PRAGMA busy_timeout = 5000;")
        .map_err(|e| e.to_string())?;
    let escaped = tmp_dst.to_string_lossy().replace('\'', "''");
    conn.execute_batch(&format!("VACUUM INTO '{escaped}';"))
        .map_err(|e| format!("复制旧版数据库失败：{e}"))?;
    drop(conn);
    verify_imported_db(tmp_dst).inspect_err(|_| {
        let _ = std::fs::remove_file(tmp_dst);
    })
}

fn verify_imported_db(path: &Path) -> Result<(), String> {
    let conn = Connection::open_with_flags(path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(|e| format!("导入副本打不开：{e}"))?;
    let integrity: String = conn
        .query_row("PRAGMA integrity_check", [], |r| r.get(0))
        .map_err(|e| format!("导入副本校验失败：{e}"))?;
    if integrity != "ok" {
        return Err(format!("导入副本完整性校验未通过：{integrity}"));
    }
    let has_ws: Option<i64> = conn
        .query_row(
            "SELECT count(*) FROM sqlite_master WHERE type='table' AND name='workspaces'",
            [],
            |r| r.get(0),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    if has_ws.unwrap_or(0) == 0 {
        return Err("旧版数据库不是迷谷数据库（缺 workspaces 表），已放弃导入".into());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_root(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "migu-legacy-import-test-{name}-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn make_legacy_db(path: &Path) {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        let conn = Connection::open(path).unwrap();
        conn.execute_batch(
            "CREATE TABLE workspaces (id TEXT PRIMARY KEY, name TEXT NOT NULL);
             INSERT INTO workspaces VALUES ('ws1', '旧知识库');",
        )
        .unwrap();
    }

    #[test]
    fn detects_sibling_legacy_dir_and_copies_without_deleting() {
        let root = temp_root("sibling");
        let default_dir = root.join("app.migu");
        let config_dir = root.join("app.migu");
        let legacy = root.join(LEGACY_IDENTIFIER).join(LEGACY_DB_FILE);
        make_legacy_db(&legacy);

        let found = detect_legacy_db(&default_dir, &config_dir, &default_dir);
        assert_eq!(found.as_deref(), Some(legacy.as_path()));

        let tmp = default_dir.join("migu.db.importing");
        copy_legacy_db(&legacy, &tmp).unwrap();
        let conn = Connection::open(&tmp).unwrap();
        let name: String = conn
            .query_row("SELECT name FROM workspaces WHERE id='ws1'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(name, "旧知识库");
        assert!(legacy.is_file(), "旧库必须保留不删");
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn detects_legacy_custom_dir_from_old_config() {
        let root = temp_root("custom");
        let custom = root.join("my-data");
        let legacy = custom.join(LEGACY_DB_FILE);
        make_legacy_db(&legacy);
        let legacy_cfg_dir = root.join(LEGACY_IDENTIFIER);
        std::fs::create_dir_all(&legacy_cfg_dir).unwrap();
        std::fs::write(
            legacy_cfg_dir.join("data-location.json"),
            format!("{{\"dataDir\":{:?},\"chosen\":true}}", custom.to_string_lossy()),
        )
        .unwrap();
        let default_dir = root.join("app.migu");
        let found = detect_legacy_db(&default_dir, &default_dir, &default_dir);
        assert_eq!(found.as_deref(), Some(legacy.as_path()));
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn none_when_no_legacy_data() {
        let root = temp_root("none");
        let default_dir = root.join("app.migu");
        assert!(detect_legacy_db(&default_dir, &default_dir, &default_dir).is_none());
        let _ = std::fs::remove_dir_all(&root);
    }
}
