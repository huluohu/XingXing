//! 本地存储核心（无 Tauri 依赖）：数据模型、迁移、双链提取、版本快照。
//!
//! Tauri command 层（storage.rs）与本地 MCP stdio 服务（mcp.rs）共用这一层，
//! 保证桌面 GUI 与 `migu mcp` 操作同一 SQLite、同一套规则。
//! 铁律同 storage.rs 头注：单写连接 + WAL、迁移 user_version、bundled SQLite。

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

pub type CmdResult<T> = Result<T, String>;

/// 本地库文件名（新名唯一，不保留旧名别名）。
pub const DB_FILE_NAME: &str = "migu.db";

/// 数据目录解析的纯输入（GUI 与本地 MCP 共用同一口径，见 mcp.rs）。
pub struct DataDirInputs {
    pub mobile: bool,
    /// 用户目录；拿不到为 None（桌面回退旧默认目录）。
    pub home_dir: Option<PathBuf>,
    /// app_data_dir（旧默认目录 / 移动端沙盒）。
    pub app_data_dir: PathBuf,
    /// 配置里的自定义目录（data-location.json 的 dataDir）。
    pub custom_dir: Option<String>,
    pub home_migration_declined: bool,
    /// ~/Migu/migu.db 是否存在且可用（有效迷谷库、已有工作区）。
    /// 空文件/坏库/无工作区的空壳不算存在——否则旧默认目录的数据
    /// 会被一个空壳静默孤立（见 db_file_state）。
    pub home_db_exists: bool,
    /// app_data_dir/migu.db 是否已存在（旧默认位置的数据）。
    pub legacy_default_db_exists: bool,
}

pub struct ResolvedDataDir {
    pub default_dir: PathBuf,
    pub current_dir: PathBuf,
    pub migration_pending: bool,
    pub using_legacy_default: bool,
    pub is_custom: bool,
}

/// 解析口径（桌面）：默认 = ~/Migu。全新用户直接用 ~/Migu；
/// ~/Migu 已有库用它；只有旧默认目录有库时继续用旧目录并标记
/// 待迁移（用户拒绝过则不再提示，但仍用旧目录）；自定义目录
/// 优先且不受影响。移动端恒沙盒目录。
pub fn resolve_data_dir_pure(input: &DataDirInputs) -> ResolvedDataDir {
    if input.mobile {
        return ResolvedDataDir {
            default_dir: input.app_data_dir.clone(),
            current_dir: input.app_data_dir.clone(),
            migration_pending: false,
            using_legacy_default: false,
            is_custom: false,
        };
    }
    let default_dir = input
        .home_dir
        .as_ref()
        .map(|h| h.join("Migu"))
        .unwrap_or_else(|| input.app_data_dir.clone());
    if let Some(dir) = input
        .custom_dir
        .as_deref()
        .map(str::trim)
        .filter(|d| !d.is_empty())
    {
        return ResolvedDataDir {
            default_dir,
            current_dir: PathBuf::from(dir),
            migration_pending: false,
            using_legacy_default: false,
            is_custom: true,
        };
    }
    if default_dir != input.app_data_dir
        && !input.home_db_exists
        && input.legacy_default_db_exists
    {
        return ResolvedDataDir {
            default_dir,
            current_dir: input.app_data_dir.clone(),
            migration_pending: !input.home_migration_declined,
            using_legacy_default: true,
            is_custom: false,
        };
    }
    ResolvedDataDir {
        current_dir: default_dir.clone(),
        default_dir,
        migration_pending: false,
        using_legacy_default: false,
        is_custom: false,
    }
}

/// 库文件状态：区分「没有 / 空壳 / 坏了 / 能用」，启动解析与迁移校验共用。
#[derive(Debug, PartialEq)]
pub enum DbFileState {
    Missing,
    /// 0 字节、或有效 SQLite 但无工作区（装上没建库就退出的空壳）。
    Empty,
    /// 打不开 / 完整性不过 / 不是迷谷库（有表但缺 workspaces）。
    Invalid(String),
    /// 有效迷谷库且已有工作区。
    Usable,
}

/// 只读校验库文件，不改它。WAL 非空不能跳过主库校验：主库文件头
/// 先单独验（垃圾主库 + 真 WAL 时 quick_check 会被 WAL 页掩盖成 ok），
/// 再照常打开做完整性/workspaces 校验。唯一例外是只读打开因缺 -shm
/// 之类打不开 WAL（正常崩溃残留、正式打开会恢复），且主库头已验过，
/// 才按 Usable 处理不误判坏库；校验明确报坏（完整性不过/不是迷谷库/
/// 空壳）时一律以校验结果为准，WAL 救不回来。
pub fn db_file_state(path: &Path) -> DbFileState {
    let Ok(meta) = std::fs::metadata(path) else {
        return DbFileState::Missing;
    };
    if !meta.is_file() {
        return DbFileState::Invalid("不是文件".into());
    }
    let wal = path.with_file_name(format!(
        "{}-wal",
        path.file_name().unwrap_or_default().to_string_lossy()
    ));
    let wal_nonempty = std::fs::metadata(&wal).map(|m| m.len() > 0).unwrap_or(false);
    if meta.len() == 0 {
        // 0 字节主库 + 非空 WAL 不是「没建库的空壳」，是异常残留
        return if wal_nonempty {
            DbFileState::Invalid("主库为空但存在 WAL 日志".into())
        } else {
            DbFileState::Empty
        };
    }
    // 主库文件头：SQLite 固定 16 字节魔数，不受 WAL 内容影响
    {
        use std::io::Read;
        let mut head = [0u8; 16];
        let read_ok = std::fs::File::open(path)
            .and_then(|mut f| f.read_exact(&mut head))
            .is_ok();
        if !read_ok || &head != b"SQLite format 3\0" {
            return DbFileState::Invalid("不是 SQLite 数据库（文件头损坏）".into());
        }
    }
    // 校验跑不起来（打开/查询直接报错）与校验明确报坏要分开：
    // 前者带 WAL 时可能是缺 -shm 的只读打开限制，后者是真坏。
    let validate = |conn: &Connection| -> Result<DbFileState, String> {
        let quick: String = conn
            .query_row("PRAGMA quick_check", [], |r| r.get(0))
            .map_err(|e| e.to_string())?;
        if quick != "ok" {
            return Ok(DbFileState::Invalid(format!(
                "完整性校验未通过：{quick}"
            )));
        }
        let has_ws: i64 = conn
            .query_row(
                "SELECT count(*) FROM sqlite_master WHERE type='table' AND name='workspaces'",
                [],
                |r| r.get(0),
            )
            .map_err(|e| e.to_string())?;
        if has_ws == 0 {
            let tables: i64 = conn
                .query_row(
                    "SELECT count(*) FROM sqlite_master WHERE type='table'",
                    [],
                    |r| r.get(0),
                )
                .map_err(|e| e.to_string())?;
            return Ok(if tables == 0 {
                DbFileState::Empty
            } else {
                DbFileState::Invalid("不是迷谷数据库（缺 workspaces 表）".into())
            });
        }
        let n: i64 = conn
            .query_row("SELECT count(*) FROM workspaces", [], |r| r.get(0))
            .map_err(|e| e.to_string())?;
        Ok(if n > 0 {
            DbFileState::Usable
        } else {
            DbFileState::Empty
        })
    };
    let outcome = Connection::open_with_flags(
        path,
        rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
    )
    .map_err(|e| e.to_string())
    .and_then(|conn| validate(&conn));
    match outcome {
        Ok(state) => state,
        Err(e) => {
            // 缺 -shm 时只读连接读不了 WAL 报 unable to open；主库头
            // 已验过、正式读写打开会恢复，按可用处理。其余报错（盘面
            // 损坏/not a database 等）是真坏，不被 WAL 掩盖。
            if wal_nonempty && e.contains("unable to open database file") {
                DbFileState::Usable
            } else {
                DbFileState::Invalid(format!("校验失败：{e}"))
            }
        }
    }
}


#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Workspace {
    pub id: String,
    pub name: String,
    pub created_at: i64,
    pub updated_at: i64,
    pub sync_state: String, // "local" | "linked"
    pub server_url: Option<String>,
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct PageMeta {
    pub id: String,
    pub workspace_id: String,
    pub parent_id: Option<String>,
    /// "page" | "database" | "row" | "skill"（行页不进侧栏树；技能页为格式预留）
    pub kind: String,
    /// 行页所属数据库页 id（M1b）
    pub database_id: Option<String>,
    pub title: String,
    pub icon: Option<String>,
    /// 封面：preset:<id> 或 data URL（M1a）
    pub cover: Option<String>,
    /// 标签 JSON 数组（M1a）
    pub tags: Vec<String>,
    /// 剪藏来源链接（P2b）；非剪藏页 None
    #[serde(default)]
    pub source_url: Option<String>,
    /// 剪藏原文快照附件 id（P2b，服务端附件引用）
    #[serde(default)]
    pub snapshot_attachment_id: Option<String>,
    /// PDF 原文件附件 id（P3b，内容寻址）
    #[serde(default)]
    pub pdf_attachment_id: Option<String>,
    #[serde(default)]
    pub pdf_page_count: Option<i64>,
    pub sort_order: f64,
    pub created_at: i64,
    pub updated_at: i64,
    pub deleted_at: Option<i64>,
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct PageDoc {
    pub page_id: String,
    /// BlockNote 文档 JSON（结构化快照，搜索/导出/分享查这一层）
    pub content: serde_json::Value,
    /// Y.Doc 状态 base64，M2 启用；M0 为 None
    pub yjs_state: Option<String>,
    pub updated_at: i64,
}

pub fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}


/// 按路径打开数据库并跑迁移（GUI 传 app_data_dir 下路径，MCP 自行解析）。
pub fn open_db_at(path: &Path) -> Result<Connection, String> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(|e| format!("create data dir: {e}"))?;
    }
    let conn = Connection::open(path).map_err(|e| format!("open sqlite: {e}"))?;
    conn.execute_batch(
        "PRAGMA journal_mode = WAL;
         PRAGMA synchronous = NORMAL;
         PRAGMA busy_timeout = 5000;
         PRAGMA foreign_keys = ON;",
    )
    .map_err(|e| format!("pragma: {e}"))?;
    migrate(&conn)?;
    Ok(conn)
}

pub fn migrate(conn: &Connection) -> Result<(), String> {
    let version: i64 = conn
        .query_row("PRAGMA user_version", [], |r| r.get(0))
        .map_err(|e| format!("user_version: {e}"))?;
    if version < 1 {
        conn.execute_batch(
            "BEGIN;
             CREATE TABLE workspaces (
                 id TEXT PRIMARY KEY,
                 name TEXT NOT NULL,
                 created_at INTEGER NOT NULL,
                 updated_at INTEGER NOT NULL,
                 sync_state TEXT NOT NULL DEFAULT 'local',
                 server_url TEXT
             );
             CREATE TABLE pages (
                 id TEXT PRIMARY KEY,
                 workspace_id TEXT NOT NULL REFERENCES workspaces(id),
                 parent_id TEXT REFERENCES pages(id),
                 title TEXT NOT NULL DEFAULT '',
                 icon TEXT,
                 sort_order REAL NOT NULL DEFAULT 0,
                 created_at INTEGER NOT NULL,
                 updated_at INTEGER NOT NULL,
                 deleted_at INTEGER
             );
             CREATE INDEX idx_pages_workspace ON pages(workspace_id);
             CREATE INDEX idx_pages_parent ON pages(parent_id);
             CREATE TABLE page_docs (
                 page_id TEXT PRIMARY KEY REFERENCES pages(id),
                 content_json TEXT NOT NULL,
                 yjs_state TEXT,
                 updated_at INTEGER NOT NULL
             );
             -- 中文全文搜索预留：应用层预分词（jieba 搜索模式 + 汉字 bigram）
             -- 后以空格分隔写入，unicode61 只负责切分；M1 接入分词与索引维护。
             CREATE VIRTUAL TABLE pages_fts USING fts5(
                 page_id UNINDEXED,
                 title,
                 body,
                 tokenize = 'unicode61'
             );
             -- 同步队列预留（M2）：离线变更上行对账
             CREATE TABLE sync_queue (
                 id INTEGER PRIMARY KEY AUTOINCREMENT,
                 workspace_id TEXT NOT NULL,
                 entity TEXT NOT NULL,
                 entity_id TEXT NOT NULL,
                 op TEXT NOT NULL,
                 payload_json TEXT,
                 created_at INTEGER NOT NULL
             );
             PRAGMA user_version = 1;
             COMMIT;",
        )
        .map_err(|e| format!("migrate v1: {e}"))?;
    }
    if version < 2 {
        conn.execute_batch(
            "BEGIN;
             -- 搜索单页记录：原文纯文本（摘要）+ 拼音全拼/首字母（子串扫描）
             CREATE TABLE search_meta (
                 page_id TEXT PRIMARY KEY,
                 title TEXT NOT NULL DEFAULT '',
                 icon TEXT,
                 body_text TEXT NOT NULL DEFAULT '',
                 title_pinyin TEXT NOT NULL DEFAULT '',
                 title_initials TEXT NOT NULL DEFAULT '',
                 body_initials TEXT NOT NULL DEFAULT '',
                 updated_at INTEGER NOT NULL DEFAULT 0
             );
             PRAGMA user_version = 2;
             COMMIT;",
        )
        .map_err(|e| format!("migrate v2: {e}"))?;
    }
    if version < 3 {
        conn.execute_batch(
            "BEGIN;
             -- M1a：封面/标签 + 双链关系表（保存时从文档提取维护）
             ALTER TABLE pages ADD COLUMN cover TEXT;
             ALTER TABLE pages ADD COLUMN tags_json TEXT NOT NULL DEFAULT '[]';
             CREATE TABLE page_links (
                 source_id TEXT NOT NULL,
                 target_id TEXT NOT NULL,
                 context TEXT NOT NULL DEFAULT '',
                 PRIMARY KEY (source_id, target_id, context)
             );
             CREATE INDEX idx_page_links_target ON page_links(target_id);
             CREATE INDEX idx_page_links_source ON page_links(source_id);
             PRAGMA user_version = 3;
             COMMIT;",
        )
        .map_err(|e| format!("migrate v3: {e}"))?;
    }
    if version < 4 {
        conn.execute_batch(
            "BEGIN;
             -- M1b 数据库：页面种类/所属库 + 定义（列/选项/视图状态 JSON）
             -- + 行属性值（values_json，sort_order 手动排序）
             ALTER TABLE pages ADD COLUMN kind TEXT NOT NULL DEFAULT 'page';
             ALTER TABLE pages ADD COLUMN database_id TEXT;
             CREATE TABLE databases (
                 page_id TEXT PRIMARY KEY REFERENCES pages(id),
                 def_json TEXT NOT NULL
             );
             CREATE TABLE row_values (
                 row_page_id TEXT PRIMARY KEY REFERENCES pages(id),
                 database_id TEXT NOT NULL,
                 values_json TEXT NOT NULL DEFAULT '{}',
                 sort_order REAL NOT NULL DEFAULT 0
             );
             CREATE INDEX idx_row_values_database ON row_values(database_id);
             PRAGMA user_version = 4;
             COMMIT;",
        )
        .map_err(|e| format!("migrate v4: {e}"))?;
    }
    if version < 5 {
        conn.execute_batch(
            "BEGIN;
             -- M1c 版本历史：快照含内容 JSON，保存时节流打版，每页留 50 版
             CREATE TABLE page_versions (
                 id TEXT PRIMARY KEY,
                 page_id TEXT NOT NULL REFERENCES pages(id),
                 title TEXT NOT NULL DEFAULT '',
                 chars INTEGER NOT NULL DEFAULT 0,
                 content_json TEXT NOT NULL,
                 created_at INTEGER NOT NULL
             );
             CREATE INDEX idx_page_versions_page ON page_versions(page_id, created_at DESC);
             -- M1c 用户模板（内置模板在前端，不落库）
             CREATE TABLE templates (
                 id TEXT PRIMARY KEY,
                 name TEXT NOT NULL,
                 icon TEXT,
                 content_json TEXT NOT NULL,
                 created_at INTEGER NOT NULL
             );
             PRAGMA user_version = 5;
             COMMIT;",
        )
        .map_err(|e| format!("migrate v5: {e}"))?;
    }
    if version < 6 {
        conn.execute_batch(
            "BEGIN;
             -- P2b 评论协作：线程（页面/块锚定）+ 评论（软删、提及 JSON）
             CREATE TABLE comment_threads (
                 id TEXT PRIMARY KEY,
                 page_id TEXT NOT NULL REFERENCES pages(id),
                 block_id TEXT,
                 block_quote TEXT,
                 resolved INTEGER NOT NULL DEFAULT 0,
                 resolved_by TEXT,
                 resolved_at INTEGER,
                 created_at INTEGER NOT NULL,
                 updated_at INTEGER NOT NULL
             );
             CREATE INDEX idx_comment_threads_page ON comment_threads(page_id, created_at);
             CREATE TABLE comments (
                 id TEXT PRIMARY KEY,
                 thread_id TEXT NOT NULL REFERENCES comment_threads(id),
                 page_id TEXT NOT NULL REFERENCES pages(id),
                 block_id TEXT,
                 author_id TEXT,
                 author_name TEXT NOT NULL DEFAULT '',
                 body TEXT NOT NULL,
                 mentions_json TEXT NOT NULL DEFAULT '[]',
                 created_at INTEGER NOT NULL,
                 updated_at INTEGER NOT NULL,
                 deleted_at INTEGER
             );
             CREATE INDEX idx_comments_page ON comments(page_id, created_at);
             CREATE INDEX idx_comments_thread ON comments(thread_id, created_at);
             PRAGMA user_version = 6;
             COMMIT;",
        )
        .map_err(|e| format!("migrate v6: {e}"))?;
    }
    if version < 7 {
        conn.execute_batch(
            "BEGIN;
             -- P2b 网页剪藏：来源链接 + 原文快照附件 id（与服务端 006 同步）
             ALTER TABLE pages ADD COLUMN source_url TEXT;
             ALTER TABLE pages ADD COLUMN snapshot_attachment_id TEXT;
             PRAGMA user_version = 7;
             COMMIT;",
        )
        .map_err(|e| format!("migrate v7: {e}"))?;
    }
    if version < 8 {
        conn.execute_batch(
            "BEGIN;
             -- P3b PDF：原文件内容寻址附件 + 批注独立增量存储
             ALTER TABLE pages ADD COLUMN pdf_attachment_id TEXT;
             ALTER TABLE pages ADD COLUMN pdf_page_count INTEGER;
             CREATE TABLE attachments (
                 id TEXT PRIMARY KEY,
                 mime TEXT NOT NULL,
                 size INTEGER NOT NULL,
                 bytes BLOB NOT NULL,
                 created_at INTEGER NOT NULL
             );
             CREATE TABLE pdf_annotations (
                 id TEXT PRIMARY KEY,
                 page_id TEXT NOT NULL REFERENCES pages(id),
                 pdf_page INTEGER NOT NULL,
                 color TEXT NOT NULL DEFAULT 'yellow',
                 quote TEXT NOT NULL DEFAULT '',
                 note TEXT NOT NULL DEFAULT '',
                 rects_json TEXT NOT NULL DEFAULT '[]',
                 created_at INTEGER NOT NULL,
                 updated_at INTEGER NOT NULL
             );
             CREATE INDEX idx_pdf_annotations_page ON pdf_annotations(page_id, pdf_page, created_at);
             PRAGMA user_version = 8;
             COMMIT;",
        )
        .map_err(|e| format!("migrate v8: {e}"))?;
    }
    if version < 9 {
        conn.execute_batch(
            "BEGIN;
             -- P3c 白板：元素一行一条增量存储
             CREATE TABLE board_elements (
                 id TEXT PRIMARY KEY,
                 page_id TEXT NOT NULL REFERENCES pages(id),
                 type TEXT NOT NULL,
                 x REAL NOT NULL DEFAULT 0, y REAL NOT NULL DEFAULT 0,
                 w REAL NOT NULL DEFAULT 0, h REAL NOT NULL DEFAULT 0,
                 z REAL NOT NULL DEFAULT 0,
                 props_json TEXT NOT NULL DEFAULT '{}',
                 created_at INTEGER NOT NULL,
                 updated_at INTEGER NOT NULL
             );
             CREATE INDEX idx_board_elements_page ON board_elements(page_id, z, created_at);
             PRAGMA user_version = 9;
             COMMIT;",
        )
        .map_err(|e| format!("migrate v9: {e}"))?;
    }
    if version < 10 {
        conn.execute_batch(
            "BEGIN;
             -- 图床二期：单机附件后端字段（与服务端 013 同形）；
             -- has_local_bytes=0 表示纯外置（字节只在 S3/图床，本机无副本）
             ALTER TABLE attachments ADD COLUMN backend TEXT NOT NULL DEFAULT 'local';
             ALTER TABLE attachments ADD COLUMN object_key TEXT;
             ALTER TABLE attachments ADD COLUMN external_url TEXT;
             ALTER TABLE attachments ADD COLUMN profile_id TEXT;
             ALTER TABLE attachments ADD COLUMN sync_state TEXT NOT NULL DEFAULT 'synced';
             ALTER TABLE attachments ADD COLUMN pending_profile_id TEXT;
             ALTER TABLE attachments ADD COLUMN last_error TEXT;
             ALTER TABLE attachments ADD COLUMN has_local_bytes INTEGER NOT NULL DEFAULT 1;
             PRAGMA user_version = 10;
             COMMIT;",
        )
        .map_err(|e| format!("migrate v10: {e}"))?;
    }
    if version < 11 {
        conn.execute_batch(
            "BEGIN;
             -- 性能优化二期 §3.2：版本快照 gzip + 增量链。
             -- 旧行 format 为空、content_json 内联直读；新行 content_json
             -- 存空串，content_gz 存 gzip 全量/增量，attachment_refs 为
             -- JSON 数组文本供孤儿扫描免解压判引用。
             ALTER TABLE page_versions ADD COLUMN format TEXT;
             ALTER TABLE page_versions ADD COLUMN base_version_id TEXT;
             ALTER TABLE page_versions ADD COLUMN content_gz BLOB;
             ALTER TABLE page_versions ADD COLUMN attachment_refs TEXT;
             PRAGMA user_version = 11;
             COMMIT;",
        )
        .map_err(|e| format!("migrate v11: {e}"))?;
    }
    Ok(())
}

pub fn row_to_workspace(row: &rusqlite::Row) -> rusqlite::Result<Workspace> {
    Ok(Workspace {
        id: row.get("id")?,
        name: row.get("name")?,
        created_at: row.get("created_at")?,
        updated_at: row.get("updated_at")?,
        sync_state: row.get("sync_state")?,
        server_url: row.get("server_url")?,
    })
}

pub fn row_to_page(row: &rusqlite::Row) -> rusqlite::Result<PageMeta> {
    Ok(PageMeta {
        id: row.get("id")?,
        workspace_id: row.get("workspace_id")?,
        parent_id: row.get("parent_id")?,
        kind: row.get("kind")?,
        database_id: row.get("database_id")?,
        title: row.get("title")?,
        icon: row.get("icon")?,
        cover: row.get("cover")?,
        tags: {
            let raw: String = row.get("tags_json")?;
            serde_json::from_str(&raw).unwrap_or_default()
        },
        source_url: row.get("source_url")?,
        snapshot_attachment_id: row.get("snapshot_attachment_id")?,
        pdf_attachment_id: row.get("pdf_attachment_id")?,
        pdf_page_count: row.get("pdf_page_count")?,
        sort_order: row.get("sort_order")?,
        created_at: row.get("created_at")?,
        updated_at: row.get("updated_at")?,
        deleted_at: row.get("deleted_at")?,
    })
}

/// 新建数据库默认定义，与 core defaultDatabaseDef 同形（状态单选+日期）。
pub fn default_database_def(page_id: &str) -> serde_json::Value {
    let uid = || uuid::Uuid::new_v4().to_string();
    let view_id = uid();
    serde_json::json!({
        "pageId": page_id,
        "titleWidth": 300,
        "properties": [
            {
                "id": uid(), "name": "状态", "type": "select",
                "width": 160, "hidden": false,
                "options": [
                    { "id": uid(), "name": "未开始", "color": "gray" },
                    { "id": uid(), "name": "进行中", "color": "blue" },
                    { "id": uid(), "name": "已完成", "color": "green" }
                ]
            },
            { "id": uid(), "name": "日期", "type": "date", "width": 160, "hidden": false }
        ],
        "filters": [],
        "sorts": [],
        "groupBy": null,
        "views": [{
            "id": view_id, "name": "表格", "type": "table",
            "filters": [], "sorts": [], "groupBy": null,
            "datePropertyId": null, "hidden": []
        }],
        "activeViewId": view_id
    })
}

/// 从 BlockNote 文档 JSON 提取双链（pageLink 内联内容），
/// 与 TS links.ts 同规则：存 pageId，context 占位符 \u{1} 查询时替换标题。
pub fn extract_links(content: &serde_json::Value) -> Vec<(String, String)> {
    fn inline_text(content: &serde_json::Value) -> String {
        let mut out = String::new();
        if let Some(items) = content.as_array() {
            for item in items {
                match item.get("type").and_then(|t| t.as_str()) {
                    Some("pageLink") => out.push('\u{1}'),
                    _ => {
                        if let Some(text) = item.get("text").and_then(|t| t.as_str()) {
                            out.push_str(text);
                        } else if let Some(inner) = item.get("content") {
                            out.push_str(&inline_text(inner));
                        }
                    }
                }
            }
        }
        out
    }
    fn collect(
        content: &serde_json::Value,
        context: &str,
        out: &mut Vec<(String, String)>,
    ) {
        if let Some(items) = content.as_array() {
            for item in items {
                if item.get("type").and_then(|t| t.as_str()) == Some("pageLink") {
                    if let Some(page_id) = item
                        .get("props")
                        .and_then(|p| p.get("pageId"))
                        .and_then(|v| v.as_str())
                    {
                        if !page_id.is_empty() {
                            out.push((page_id.to_string(), context.to_string()));
                        }
                    }
                } else if let Some(inner) = item.get("content") {
                    collect(inner, context, out);
                }
            }
        }
    }
    fn walk(list: &serde_json::Value, out: &mut Vec<(String, String)>) {
        if let Some(blocks) = list.as_array() {
            for block in blocks {
                if let Some(content) = block.get("content") {
                    if content.is_array() {
                        let context = inline_text(content).trim().to_string();
                        collect(content, &context, out);
                    }
                }
                if let Some(children) = block.get("children") {
                    walk(children, out);
                }
            }
        }
    }
    let mut out = Vec::new();
    walk(content, &mut out);
    out.sort();
    out.dedup();
    out
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PageVersionMeta {
    pub id: String,
    pub page_id: String,
    pub title: String,
    pub chars: i64,
    pub created_at: i64,
}

/// 正文字数（不含空白）：递归数 text 字段，与 TS contentChars 同规则。
pub fn content_chars(node: &serde_json::Value) -> i64 {
    match node {
        serde_json::Value::Array(items) => items.iter().map(content_chars).sum(),
        serde_json::Value::Object(map) => {
            let mut n = 0i64;
            if let Some(serde_json::Value::String(text)) = map.get("text") {
                n += text.chars().filter(|c| !c.is_whitespace()).count() as i64;
            }
            for key in ["content", "rows", "cells", "children"] {
                if let Some(v) = map.get(key) {
                    n += content_chars(v);
                }
            }
            n
        }
        _ => 0,
    }
}

/* ---------- 块级增量 + 版本压缩（性能优化二期 §1.1 期 B / §3.2） ----------
 * delta 协议与 TS storage/delta.ts、服务端同形：顶层块
 * upserts/deletes/order。版本快照 gzip 全量或 gzip 增量（周期全量），
 * 旧内联行直读兼容；修剪删旧版前物化依赖它的保留版。 */

fn block_id(b: &serde_json::Value) -> Option<String> {
    b.get("id")
        .and_then(|v| v.as_str())
        .filter(|id| !id.is_empty())
        .map(|id| id.to_string())
}

fn gzip_bytes(data: &[u8]) -> CmdResult<Vec<u8>> {
    use std::io::Write;
    let mut enc = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
    enc.write_all(data).map_err(|e| e.to_string())?;
    enc.finish().map_err(|e| e.to_string())
}

fn gunzip_bytes(data: &[u8]) -> CmdResult<Vec<u8>> {
    use std::io::Read;
    let mut dec = flate2::read::GzDecoder::new(data);
    let mut out = Vec::new();
    dec.read_to_end(&mut out).map_err(|e| e.to_string())?;
    Ok(out)
}

/// 应用块增量。base_matches=false（基线已变）且有 deletes 时返回 None
/// 让调用方退整页；无 deletes 时合并应用，服务端/本地独有块保留追加。
pub fn apply_block_delta(
    content: &serde_json::Value,
    delta: &serde_json::Value,
    base_matches: bool,
) -> Option<serde_json::Value> {
    let blocks = content.as_array()?;
    let upserts = delta.get("upserts")?.as_array()?;
    let deletes = delta.get("deletes")?.as_array()?;
    if !base_matches && !deletes.is_empty() {
        return None;
    }
    let mut by_id: std::collections::HashMap<String, serde_json::Value> =
        std::collections::HashMap::new();
    let mut server_order: Vec<String> = Vec::new();
    for b in blocks {
        let id = block_id(b)?;
        by_id.insert(id.clone(), b.clone());
        server_order.push(id);
    }
    for d in deletes {
        if let Some(id) = d.as_str() {
            by_id.remove(id);
        }
    }
    for b in upserts {
        by_id.insert(block_id(b)?, b.clone());
    }
    let mut out: Vec<serde_json::Value> = Vec::new();
    match delta.get("order") {
        Some(serde_json::Value::Array(order)) => {
            let mut placed = std::collections::HashSet::new();
            for item in order {
                let id = item.as_str()?;
                match by_id.get(id) {
                    Some(b) => {
                        out.push(b.clone());
                        placed.insert(id.to_string());
                    }
                    None => {
                        if base_matches {
                            return None;
                        }
                    }
                }
            }
            if base_matches {
                if out.len() != by_id.len() {
                    return None;
                }
            } else {
                for id in &server_order {
                    if !placed.contains(id) {
                        if let Some(b) = by_id.get(id) {
                            out.push(b.clone());
                        }
                    }
                }
            }
        }
        _ => {
            for id in &server_order {
                if let Some(b) = by_id.get(id) {
                    out.push(b.clone());
                }
            }
            let server_ids: std::collections::HashSet<&String> =
                server_order.iter().collect();
            for b in upserts {
                if let Some(id) = block_id(b) {
                    if !server_ids.contains(&id) {
                        out.push(b.clone());
                    }
                }
            }
        }
    }
    Some(serde_json::Value::Array(out))
}

/// 两版内容 diff（版本增量快照用）；变更面过大返回 None 走全量。
fn diff_blocks(
    base: &serde_json::Value,
    next: &serde_json::Value,
) -> Option<serde_json::Value> {
    let base_blocks = base.as_array()?;
    let next_blocks = next.as_array()?;
    let mut base_by_id: std::collections::HashMap<String, &serde_json::Value> =
        std::collections::HashMap::new();
    for b in base_blocks {
        let id = block_id(b)?;
        if base_by_id.insert(id, b).is_some() {
            return None;
        }
    }
    let mut seen = std::collections::HashSet::new();
    let mut upserts: Vec<serde_json::Value> = Vec::new();
    let mut order: Vec<String> = Vec::new();
    for b in next_blocks {
        let id = block_id(b)?;
        if !seen.insert(id.clone()) {
            return None;
        }
        order.push(id.clone());
        match base_by_id.get(&id) {
            Some(old) if *old == b => {}
            _ => upserts.push(b.clone()),
        }
    }
    let deletes: Vec<String> = base_by_id
        .keys()
        .filter(|id| !seen.contains(*id))
        .cloned()
        .collect();
    let changed = upserts.len() + deletes.len();
    if changed > 512 && (changed as f64) > next_blocks.len() as f64 * 0.25 {
        return None;
    }
    let order_changed = order.len() != base_blocks.len()
        || order
            .iter()
            .zip(base_blocks.iter())
            .any(|(id, b)| block_id(b).as_deref() != Some(id.as_str()));
    Some(serde_json::json!({
        "baseUpdatedAt": 0,
        "upserts": upserts,
        "deletes": deletes,
        "order": if order_changed { serde_json::json!(order) } else { serde_json::Value::Null },
    }))
}

fn attachment_refs_of(content: &serde_json::Value) -> String {
    let text = content.to_string();
    let mut ids: Vec<String> = Vec::new();
    for marker in ["attachment:", "/api/attachments/"] {
        let mut rest = text.as_str();
        while let Some(pos) = rest.find(marker) {
            let tail = &rest[pos + marker.len()..];
            let id: String = tail
                .chars()
                .take_while(|c| c.is_ascii_hexdigit() || *c == '-')
                .collect();
            if id.len() >= 36 && !ids.contains(&id) {
                ids.push(id);
            }
            rest = tail;
        }
    }
    serde_json::json!(ids).to_string()
}

/// 解析一版完整内容：旧内联直读；gzip 全量解压；增量沿链回溯。
pub fn resolve_version_content(
    conn: &Connection,
    version_id: &str,
) -> CmdResult<Option<serde_json::Value>> {
    type Row = (Option<String>, Option<String>, Option<Vec<u8>>, String);
    let mut chain: Vec<serde_json::Value> = Vec::new();
    let mut cur_id = version_id.to_string();
    let mut seen = std::collections::HashSet::new();
    for _ in 0..64 {
        if !seen.insert(cur_id.clone()) {
            return Err(format!("版本 {version_id} 增量链成环"));
        }
        let row: Option<Row> = conn
            .query_row(
                "SELECT format, base_version_id, content_gz, content_json
                 FROM page_versions WHERE id = ?1",
                params![cur_id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
            .optional()
            .map_err(|e| e.to_string())?;
        let Some((format, base_id, gz, content_json)) = row else {
            return Ok(None);
        };
        match format.as_deref() {
            None => {
                let mut content: serde_json::Value =
                    serde_json::from_str(&content_json).unwrap_or(serde_json::json!([]));
                for delta in chain.iter().rev() {
                    content = apply_block_delta(&content, delta, true)
                        .ok_or_else(|| format!("版本 {version_id} 增量应用失败"))?;
                }
                return Ok(Some(content));
            }
            Some("gzip-full") => {
                let bytes = gz.ok_or_else(|| format!("版本 {cur_id} 缺压缩数据"))?;
                let mut content: serde_json::Value =
                    serde_json::from_slice(&gunzip_bytes(&bytes)?)
                        .map_err(|e| e.to_string())?;
                for delta in chain.iter().rev() {
                    content = apply_block_delta(&content, delta, true)
                        .ok_or_else(|| format!("版本 {version_id} 增量应用失败"))?;
                }
                return Ok(Some(content));
            }
            Some("gzip-delta") => {
                let bytes = gz.ok_or_else(|| format!("版本 {cur_id} 缺压缩数据"))?;
                let delta: serde_json::Value =
                    serde_json::from_slice(&gunzip_bytes(&bytes)?)
                        .map_err(|e| e.to_string())?;
                chain.push(delta);
                cur_id = base_id.ok_or_else(|| format!("版本 {version_id} 增量链断裂"))?;
            }
            Some(other) => return Err(format!("未知版本格式 {other}")),
        }
    }
    Err(format!("版本 {version_id} 增量链过长"))
}

const VERSION_FULL_EVERY: usize = 10;

pub fn write_snapshot(
    conn: &Connection,
    page_id: &str,
    content: &serde_json::Value,
    chars: i64,
) -> CmdResult<PageVersionMeta> {
    let title: String = conn
        .query_row("SELECT title FROM pages WHERE id = ?1", params![page_id], |r| {
            r.get(0)
        })
        .optional()
        .map_err(|e| e.to_string())?
        .unwrap_or_default();
    let meta = PageVersionMeta {
        id: uuid::Uuid::new_v4().to_string(),
        page_id: page_id.to_string(),
        title,
        chars,
        created_at: now_ms(),
    };
    // 增量优先：与上一版 diff 小且链未满周期只存 gzip delta；
    // 解析上一版失败退 gzip 全量，不因压缩链问题丢快照。
    let mut format = "gzip-full";
    let mut base_version_id: Option<String> = None;
    let mut gz = gzip_bytes(content.to_string().as_bytes())?;
    let latest: Option<(String, Option<String>)> = conn
        .query_row(
            "SELECT id, format FROM page_versions
             WHERE page_id = ?1 ORDER BY created_at DESC LIMIT 1",
            params![page_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    if let Some((latest_id, _)) = latest {
        // 数增量链长
        let mut chain_len = 0usize;
        let mut cur = Some(latest_id.clone());
        while chain_len <= VERSION_FULL_EVERY {
            let Some(id) = cur else { break };
            let row: Option<(Option<String>, Option<String>)> = conn
                .query_row(
                    "SELECT format, base_version_id FROM page_versions WHERE id = ?1",
                    params![id],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .optional()
                .map_err(|e| e.to_string())?;
            match row {
                Some((Some(f), base)) if f == "gzip-delta" => {
                    chain_len += 1;
                    cur = base;
                }
                _ => break,
            }
        }
        if chain_len < VERSION_FULL_EVERY - 1 {
            if let Ok(Some(latest_content)) = resolve_version_content(conn, &latest_id) {
                if let Some(delta) = diff_blocks(&latest_content, content) {
                    format = "gzip-delta";
                    base_version_id = Some(latest_id);
                    gz = gzip_bytes(delta.to_string().as_bytes())?;
                }
            }
        }
    }
    conn.execute(
        "INSERT INTO page_versions
           (id, page_id, title, chars, content_json, created_at,
            format, base_version_id, content_gz, attachment_refs)
         VALUES (?1, ?2, ?3, ?4, '', ?5, ?6, ?7, ?8, ?9)",
        params![
            meta.id,
            meta.page_id,
            meta.title,
            meta.chars,
            meta.created_at,
            format,
            base_version_id,
            gz,
            attachment_refs_of(content)
        ],
    )
    .map_err(|e| e.to_string())?;
    prune_versions(conn, page_id)?;
    Ok(meta)
}

/// 保留最近 50 版：删旧版前把依赖它的保留版物化为 gzip 全量。
fn prune_versions(conn: &Connection, page_id: &str) -> CmdResult<()> {
    let mut stmt = conn
        .prepare(
            "SELECT id, format, base_version_id FROM page_versions
             WHERE page_id = ?1 ORDER BY created_at DESC",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map(params![page_id], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, Option<String>>(1)?,
                r.get::<_, Option<String>>(2)?,
            ))
        })
        .map_err(|e| e.to_string())?;
    let mut records: Vec<(String, Option<String>, Option<String>)> = Vec::new();
    for row in rows {
        records.push(row.map_err(|e| e.to_string())?);
    }
    drop(stmt);
    if records.len() <= 50 {
        return Ok(());
    }
    let drop_ids: std::collections::HashSet<String> =
        records[50..].iter().map(|r| r.0.clone()).collect();
    let by_id: std::collections::HashMap<String, (Option<String>, Option<String>)> =
        records
            .iter()
            .map(|r| (r.0.clone(), (r.1.clone(), r.2.clone())))
            .collect();
    for (id, format, _) in &records[..50] {
        if format.as_deref() != Some("gzip-delta") {
            continue;
        }
        let mut needs = false;
        let mut cur = Some(id.clone());
        let mut seen = std::collections::HashSet::new();
        while let Some(cur_id) = cur {
            if !seen.insert(cur_id.clone()) {
                break;
            }
            match by_id.get(&cur_id) {
                Some((Some(f), Some(base))) if f == "gzip-delta" => {
                    if drop_ids.contains(base) {
                        needs = true;
                        break;
                    }
                    cur = Some(base.clone());
                }
                _ => break,
            }
        }
        if needs {
            if let Some(content) = resolve_version_content(conn, id)? {
                conn.execute(
                    "UPDATE page_versions SET format = 'gzip-full',
                       base_version_id = NULL, content_gz = ?2 WHERE id = ?1",
                    params![id, gzip_bytes(content.to_string().as_bytes())?],
                )
                .map_err(|e| e.to_string())?;
            }
        }
    }
    for id in &drop_ids {
        conn.execute("DELETE FROM page_versions WHERE id = ?1", params![id])
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// 节流：距上一版 ≥5 分钟、或字数变化 ≥20% 且 ≥200 字才打一版。
pub fn maybe_snapshot(
    conn: &Connection,
    page_id: &str,
    content: &serde_json::Value,
) -> CmdResult<()> {
    let latest: Option<(i64, i64)> = conn
        .query_row(
            "SELECT chars, created_at FROM page_versions
             WHERE page_id = ?1 ORDER BY created_at DESC LIMIT 1",
            params![page_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    let chars = content_chars(content);
    if let Some((latest_chars, latest_at)) = latest {
        let aged = now_ms() - latest_at >= 5 * 60 * 1000;
        let delta = (chars - latest_chars).abs();
        let big_change = delta >= 200 && (delta as f64) >= latest_chars as f64 * 0.2;
        if !aged && !big_change {
            return Ok(());
        }
    }
    write_snapshot(conn, page_id, content, chars)?;
    Ok(())
}

