//! 本地存储核心（无 Tauri 依赖）：数据模型、迁移、双链提取、版本快照。
//!
//! Tauri command 层（storage.rs）与本地 MCP stdio 服务（mcp.rs）共用这一层，
//! 保证桌面 GUI 与 `xingxing mcp` 操作同一 SQLite、同一套规则。
//! 铁律同 storage.rs 头注：单写连接 + WAL、迁移 user_version、bundled SQLite。

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use std::path::Path;

pub type CmdResult<T> = Result<T, String>;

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
    conn.execute(
        "INSERT INTO page_versions (id, page_id, title, chars, content_json, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        params![
            meta.id,
            meta.page_id,
            meta.title,
            meta.chars,
            content.to_string(),
            meta.created_at
        ],
    )
    .map_err(|e| e.to_string())?;
    // 每页保留最近 50 版
    conn.execute(
        "DELETE FROM page_versions WHERE page_id = ?1 AND id NOT IN (
             SELECT id FROM page_versions WHERE page_id = ?1
             ORDER BY created_at DESC LIMIT 50)",
        params![page_id],
    )
    .map_err(|e| e.to_string())?;
    Ok(meta)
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

