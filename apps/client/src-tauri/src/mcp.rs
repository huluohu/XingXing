//! 本地 MCP Server（AI 集成阶段 B）：`migu mcp` stdio 子命令。
//!
//! 直连本地 SQLite（与桌面 GUI 同一库、同一 store_core 规则），单工作区、
//! 免鉴权但只绑 stdio——进程由 MCP 客户端拉起，标准输入输出即通道，
//! 不开任何网络端口。工具集与远程 MCP（apps/server/src/mcp.ts）一致；
//! 写操作强制打版本快照（update 存改前版、create 存初始版）可回滚。
//! 协议协商同远程：握手版 2024-11-05…2025-11-25，无握手直调亦可。
//!
//! 数据库路径解析顺序：--db <path> > 环境变量 MIGU_DB > 与 GUI
//! 同一口径（store_core::resolve_data_dir_pure：默认 ~/Migu，旧默认
//! 目录未迁移时跟随旧目录，自定义跟随 data-location.json）。

use crate::markdown::{blocks_to_markdown, parse_markdown};
use crate::store_core::{
    content_chars, default_database_def, extract_links, now_ms, open_db_at, row_to_page,
    write_snapshot, PageMeta,
};
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::{BufRead, Write};
use std::path::PathBuf;

const SUPPORTED_VERSIONS: [&str; 4] = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const INSTRUCTIONS: &str = "迷谷 MIGU 本地知识库。先用 search_pages / list_pages 找到页面，再 get_page 读 Markdown；写入用 create_page / update_page（append 追加、replace 替换），正文为 Markdown，[[页面标题]] 双链命中已有页时自动成链。所有写入进版本历史可回滚。不要臆造 pageId：id 一律来自搜索/列表结果。";

fn tools_list() -> Value {
    json!([
        {
            "name": "search_pages",
            "description": "全文搜索本地知识库（中文分词）。返回命中页面 id、标题、摘要片段。找页面先用它，不要凭标题猜 id。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "query": { "type": "string", "description": "搜索词" },
                    "limit": { "type": "integer", "minimum": 1, "maximum": 50, "default": 20 }
                },
                "required": ["query"]
            },
            "annotations": { "readOnlyHint": true, "openWorldHint": false }
        },
        {
            "name": "list_pages",
            "description": "列出本地工作区页面树（不含数据库行页与回收站）。parentId 传 null 只看根级。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "parentId": { "type": ["string", "null"] },
                    "limit": { "type": "integer", "minimum": 1, "maximum": 500, "default": 200 }
                }
            },
            "annotations": { "readOnlyHint": true, "openWorldHint": false }
        },
        {
            "name": "get_page",
            "description": "读一页的完整内容，Markdown 返回（首行 H1 为标题）。双链以 [[标题]] 呈现。",
            "inputSchema": {
                "type": "object",
                "properties": { "pageId": { "type": "string" } },
                "required": ["pageId"]
            },
            "annotations": { "readOnlyHint": true, "openWorldHint": false }
        },
        {
            "name": "create_page",
            "description": "新建页面（kind: page 普通页 / skill 技能页 / database 数据库页）。markdown 为正文，首个 H1 在未给 title 时作标题。写入进版本历史。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "title": { "type": "string" },
                    "markdown": { "type": "string" },
                    "parentId": { "type": "string" },
                    "kind": { "type": "string", "enum": ["page", "skill", "database"], "default": "page" }
                }
            },
            "annotations": { "readOnlyHint": false, "destructiveHint": false, "openWorldHint": false }
        },
        {
            "name": "update_page",
            "description": "更新页面正文。mode=append 文末追加，mode=replace 整页替换；markdown 首个 H1 保留为正文标题，除非同时传 title 改名。改前内容自动存版本快照可回滚。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "pageId": { "type": "string" },
                    "mode": { "type": "string", "enum": ["append", "replace"] },
                    "markdown": { "type": "string" },
                    "title": { "type": "string" }
                },
                "required": ["pageId", "mode", "markdown"]
            },
            "annotations": { "readOnlyHint": false, "destructiveHint": true, "openWorldHint": false }
        },
        {
            "name": "get_backlinks",
            "description": "列出引用本页（双链 [[ / @ 提及）的来源页面与引用处片段。",
            "inputSchema": {
                "type": "object",
                "properties": { "pageId": { "type": "string" } },
                "required": ["pageId"]
            },
            "annotations": { "readOnlyHint": true, "openWorldHint": false }
        },
        {
            "name": "query_database",
            "description": "查数据库页的行：按 databaseId 或数据库名称定位，返回列定义与各行属性值（单选/多选已解析为选项名）。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "databaseId": { "type": "string" },
                    "name": { "type": "string" },
                    "limit": { "type": "integer", "minimum": 1, "maximum": 500, "default": 100 }
                }
            },
            "annotations": { "readOnlyHint": true, "openWorldHint": false }
        },
        {
            "name": "append_blocks",
            "description": "在页面文末追加块：markdown 解析为块追加。改前内容自动存版本快照。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "pageId": { "type": "string" },
                    "markdown": { "type": "string" }
                },
                "required": ["pageId", "markdown"]
            },
            "annotations": { "readOnlyHint": false, "destructiveHint": false, "openWorldHint": false }
        },
        {
            "name": "update_block",
            "description": "按 blockId 替换单个块（含嵌套子块；id 来自 get_page 结构化结果的 blocks）。markdown 解析为新块原地替换。改前内容自动存版本快照。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "pageId": { "type": "string" },
                    "blockId": { "type": "string" },
                    "markdown": { "type": "string" }
                },
                "required": ["pageId", "blockId", "markdown"]
            },
            "annotations": { "readOnlyHint": false, "destructiveHint": true, "openWorldHint": false }
        },
        {
            "name": "create_database_row",
            "description": "给数据库新建一行：databaseId 或 name 定位，title 行标题，values 按属性名填值（单选/多选填选项名，多选传数组），markdown 为行页正文（可选）。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "databaseId": { "type": "string" },
                    "name": { "type": "string" },
                    "title": { "type": "string" },
                    "values": { "type": "object", "additionalProperties": true },
                    "markdown": { "type": "string" }
                }
            },
            "annotations": { "readOnlyHint": false, "destructiveHint": false, "openWorldHint": false }
        }
    ])
}

/* ---------- 路径 / 工作区 ---------- */

/// 返回 (库路径, 是否配置里的自定义目录)。自定义目录却没库/空壳/坏库
/// 时 run_stdio 拒绝打开——与 GUI 只读回退同口径，绝不在自定义目录
/// 新建空库把真数据孤立掉；显式 --db/MIGU_DB 是用户当场指定的，不拦。
fn default_db_path() -> (PathBuf, bool) {
    // 与 GUI 同口径：app_data_dir = data_dir / identifier(app.migu)，
    // 默认目录已改为 ~/Migu；旧数据未迁移、自定义目录都跟随 GUI。
    let base = if cfg!(target_os = "macos") {
        std::env::var_os("HOME")
            .map(|h| PathBuf::from(h).join("Library/Application Support"))
    } else if cfg!(target_os = "windows") {
        std::env::var_os("APPDATA").map(PathBuf::from)
    } else {
        std::env::var_os("XDG_DATA_HOME")
            .map(PathBuf::from)
            .or_else(|| std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".local/share")))
    };
    let app_data_dir = base
        .unwrap_or_else(|| PathBuf::from("."))
        .join("app.migu");
    let home_dir = if cfg!(target_os = "windows") {
        std::env::var_os("USERPROFILE").map(PathBuf::from)
    } else {
        std::env::var_os("HOME").map(PathBuf::from)
    };
    // 配置在 app_config_dir 下 data-location.json（mac/win 与 app_data
    // 同基目录，Linux 为 XDG_CONFIG_HOME 或 ~/.config）
    let config_base = if cfg!(target_os = "linux") {
        std::env::var_os("XDG_CONFIG_HOME")
            .map(PathBuf::from)
            .or_else(|| std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".config")))
            .map(|b| b.join("app.migu"))
    } else {
        Some(app_data_dir.clone())
    };
    let (mut custom_dir, mut declined) = (None, false);
    if let Some(dir) = config_base {
        if let Ok(text) = std::fs::read_to_string(dir.join("data-location.json")) {
            if let Ok(v) = serde_json::from_str::<serde_json::Value>(&text) {
                custom_dir = v
                    .get("dataDir")
                    .and_then(|d| d.as_str())
                    .map(|d| d.to_string());
                declined = v
                    .get("homeMigrationDeclined")
                    .and_then(|d| d.as_bool())
                    .unwrap_or(false);
            }
        }
    }
    let resolved = crate::store_core::resolve_data_dir_pure(&crate::store_core::DataDirInputs {
        mobile: false,
        // 与 GUI 同口径：空/坏 migu.db 不算已有库，旧库不被空壳孤立
        home_db_exists: home_dir
            .as_ref()
            .map(|h| {
                matches!(
                    crate::store_core::db_file_state(
                        &h.join("Migu").join(crate::store_core::DB_FILE_NAME)
                    ),
                    crate::store_core::DbFileState::Usable
                )
            })
            .unwrap_or(false),
        legacy_default_db_exists: app_data_dir
            .join(crate::store_core::DB_FILE_NAME)
            .is_file(),
        home_dir,
        app_data_dir,
        custom_dir,
        home_migration_declined: declined,
    });
    (
        resolved.current_dir.join(crate::store_core::DB_FILE_NAME),
        resolved.is_custom,
    )
}

fn resolve_db_path(args: &[String]) -> (PathBuf, bool) {
    let mut i = 0;
    while i < args.len() {
        if args[i] == "--db" {
            if let Some(p) = args.get(i + 1) {
                return (PathBuf::from(p), false);
            }
        }
        if let Some(p) = args[i].strip_prefix("--db=") {
            return (PathBuf::from(p), false);
        }
        i += 1;
    }
    if let Ok(p) = std::env::var("MIGU_DB") {
        if !p.is_empty() {
            return (PathBuf::from(p), false);
        }
    }
    default_db_path()
}

/// 本地单工作区：取第一个；空库时建默认工作区（装上就能用）。
fn ensure_workspace(conn: &Connection) -> Result<String, String> {
    let existing: Option<String> = conn
        .query_row("SELECT id FROM workspaces ORDER BY created_at LIMIT 1", [], |r| {
            r.get(0)
        })
        .optional()
        .map_err(|e| e.to_string())?;
    if let Some(id) = existing {
        return Ok(id);
    }
    let id = uuid::Uuid::new_v4().to_string();
    let now = now_ms();
    conn.execute(
        "INSERT INTO workspaces (id, name, created_at, updated_at, sync_state, server_url)
         VALUES (?1, '我的知识库', ?2, ?2, 'local', NULL)",
        params![id, now],
    )
    .map_err(|e| e.to_string())?;
    Ok(id)
}

/* ---------- 索引维护（MCP 写入同步 search_meta / FTS） ---------- */

fn inline_text(content: &Value) -> String {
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

fn block_text(block: &Value) -> String {
    match block.get("content") {
        Some(c) if c.is_array() => inline_text(c),
        Some(c) => {
            let mut parts: Vec<String> = Vec::new();
            if let Some(rows) = c.get("rows").and_then(|r| r.as_array()) {
                for row in rows {
                    if let Some(cells) = row.get("cells").and_then(|v| v.as_array()) {
                        for cell in cells {
                            if cell.is_array() {
                                parts.push(inline_text(cell));
                            } else if let Some(inner) = cell.get("content") {
                                parts.push(inline_text(inner));
                            }
                        }
                    }
                }
            }
            parts
                .into_iter()
                .filter(|p| !p.is_empty())
                .collect::<Vec<_>>()
                .join(" ")
        }
        None => String::new(),
    }
}

fn extract_text(content: &Value) -> String {
    fn walk(list: &Value, lines: &mut Vec<String>) {
        if let Some(blocks) = list.as_array() {
            for block in blocks {
                let text = block_text(block).trim().to_string();
                if !text.is_empty() {
                    lines.push(text);
                }
                if let Some(children) = block.get("children") {
                    walk(children, lines);
                }
            }
        }
    }
    let mut lines = Vec::new();
    walk(content, &mut lines);
    lines.join("\n")
}

fn is_han(c: char) -> bool {
    matches!(c, '\u{3400}'..='\u{4dbf}' | '\u{4e00}'..='\u{9fff}' | '\u{f900}'..='\u{faff}')
}

/// 预分词（与 TS search/core 同规则）：汉字 unigram+bigram、英文数字词小写。
/// 返回空格分隔、保留词频的文本，写 FTS5 unicode61 表。
fn segmented(text: &str) -> String {
    let mut terms: Vec<String> = Vec::new();
    let mut han_run: Vec<char> = Vec::new();
    let mut word = String::new();
    let flush_han = |run: &mut Vec<char>, terms: &mut Vec<String>| {
        for c in run.iter() {
            terms.push(c.to_string());
        }
        for w in run.windows(2) {
            terms.push(w.iter().collect());
        }
        run.clear();
    };
    let flush_word = |word: &mut String, terms: &mut Vec<String>| {
        if !word.is_empty() {
            terms.push(std::mem::take(word));
        }
    };
    for c in text.chars() {
        if is_han(c) {
            flush_word(&mut word, &mut terms);
            han_run.push(c);
        } else if c.is_ascii_alphanumeric() {
            flush_han(&mut han_run, &mut terms);
            word.push(c.to_ascii_lowercase());
        } else {
            flush_han(&mut han_run, &mut terms);
            flush_word(&mut word, &mut terms);
        }
    }
    flush_han(&mut han_run, &mut terms);
    flush_word(&mut word, &mut terms);
    terms.join(" ")
}

/// 查询词 → FTS 词项：汉字串取 bigram（单字取 unigram）、英文词前缀匹配。
fn query_terms(query: &str) -> Vec<String> {
    let mut terms: Vec<String> = Vec::new();
    let mut han_run: Vec<char> = Vec::new();
    let mut word = String::new();
    let flush_han = |run: &mut Vec<char>, terms: &mut Vec<String>| {
        if run.len() == 1 {
            terms.push(run[0].to_string());
        } else {
            for w in run.windows(2) {
                terms.push(w.iter().collect());
            }
        }
        run.clear();
    };
    let flush_word = |word: &mut String, terms: &mut Vec<String>| {
        if !word.is_empty() {
            terms.push(std::mem::take(word));
        }
    };
    for c in query.chars() {
        if is_han(c) {
            flush_word(&mut word, &mut terms);
            han_run.push(c);
        } else if c.is_ascii_alphanumeric() {
            flush_han(&mut han_run, &mut terms);
            word.push(c.to_ascii_lowercase());
        } else {
            flush_han(&mut han_run, &mut terms);
            flush_word(&mut word, &mut terms);
        }
    }
    flush_han(&mut han_run, &mut terms);
    flush_word(&mut word, &mut terms);
    terms.sort();
    terms.dedup();
    terms
}

/// MCP 写入后维护搜索索引。拼音字段保留旧值（Rust 侧无拼音库；
/// MCP 新建页拼音为空，桌面端下次保存该页时由 TS 索引补齐）。
fn index_page(
    conn: &Connection,
    page_id: &str,
    title: &str,
    icon: Option<&str>,
    content: &Value,
) -> Result<(), String> {
    let body_text = extract_text(content);
    conn.execute(
        "INSERT INTO search_meta (page_id, title, icon, body_text, title_pinyin,
                                  title_initials, body_initials, updated_at)
         VALUES (?1, ?2, ?3, ?4, '', '', '', ?5)
         ON CONFLICT(page_id) DO UPDATE SET
             title = excluded.title, icon = excluded.icon,
             body_text = excluded.body_text, updated_at = excluded.updated_at",
        params![page_id, title, icon, body_text, now_ms()],
    )
    .map_err(|e| e.to_string())?;
    conn.execute("DELETE FROM pages_fts WHERE page_id = ?1", params![page_id])
        .map_err(|e| e.to_string())?;
    conn.execute(
        "INSERT INTO pages_fts (page_id, title, body) VALUES (?1, ?2, ?3)",
        params![page_id, segmented(title), segmented(&body_text)],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

/* ---------- 页面读写 ---------- */

fn get_page(conn: &Connection, page_id: &str) -> Result<PageMeta, String> {
    let page: Option<PageMeta> = conn
        .query_row("SELECT * FROM pages WHERE id = ?1", params![page_id], row_to_page)
        .optional()
        .map_err(|e| e.to_string())?;
    match page {
        Some(p) if p.deleted_at.is_none() => Ok(p),
        _ => Err("页面不存在".to_string()),
    }
}

fn doc_content(conn: &Connection, page_id: &str) -> Result<Value, String> {
    let raw: Option<String> = conn
        .query_row(
            "SELECT content_json FROM page_docs WHERE page_id = ?1",
            params![page_id],
            |r| r.get(0),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    Ok(raw
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_else(|| json!([])))
}

fn title_maps(
    conn: &Connection,
    workspace_id: &str,
) -> Result<(HashMap<String, String>, HashMap<String, String>), String> {
    let mut stmt = conn
        .prepare(
            "SELECT id, title FROM pages
             WHERE workspace_id = ?1 AND deleted_at IS NULL",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map(params![workspace_id], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
        })
        .map_err(|e| e.to_string())?;
    let mut by_id = HashMap::new();
    let mut by_title = HashMap::new();
    for row in rows {
        let (id, title) = row.map_err(|e| e.to_string())?;
        if !title.is_empty() {
            by_title.entry(title.clone()).or_insert_with(|| id.clone());
        }
        by_id.insert(id, title);
    }
    Ok((by_id, by_title))
}

/// 写文档全套：落库 + 反链 + 索引 + 版本快照（快照内容由调用方定）。
fn save_doc(
    conn: &Connection,
    page: &PageMeta,
    content: &Value,
    snapshot: Option<&Value>,
) -> Result<(), String> {
    let now = now_ms();
    conn.execute(
        "INSERT INTO page_docs (page_id, content_json, yjs_state, updated_at)
         VALUES (?1, ?2, NULL, ?3)
         ON CONFLICT(page_id) DO UPDATE SET
             content_json = excluded.content_json,
             updated_at = excluded.updated_at",
        params![page.id, content.to_string(), now],
    )
    .map_err(|e| e.to_string())?;
    conn.execute(
        "UPDATE pages SET updated_at = ?1 WHERE id = ?2",
        params![now, page.id],
    )
    .map_err(|e| e.to_string())?;
    conn.execute(
        "DELETE FROM page_links WHERE source_id = ?1",
        params![page.id],
    )
    .map_err(|e| e.to_string())?;
    for (target_id, context) in extract_links(content) {
        conn.execute(
            "INSERT OR IGNORE INTO page_links (source_id, target_id, context)
             VALUES (?1, ?2, ?3)",
            params![page.id, target_id, context],
        )
        .map_err(|e| e.to_string())?;
    }
    index_page(conn, &page.id, &page.title, page.icon.as_deref(), content)?;
    if let Some(snap) = snapshot {
        write_snapshot(conn, &page.id, snap, content_chars(snap))?;
    }
    Ok(())
}

fn page_summary(p: &PageMeta) -> Value {
    json!({
        "id": p.id,
        "title": if p.title.is_empty() { "无标题".to_string() } else { p.title.clone() },
        "kind": p.kind,
        "parentId": p.parent_id,
        "updatedAt": p.updated_at,
    })
}

fn arg_str<'a>(args: &'a Value, key: &str) -> Option<&'a str> {
    args.get(key).and_then(|v| v.as_str()).filter(|s| !s.is_empty())
}

fn arg_limit(args: &Value, dflt: usize, max: usize) -> usize {
    args.get("limit")
        .and_then(|v| v.as_u64())
        .map(|n| (n as usize).clamp(1, max))
        .unwrap_or(dflt)
}

fn snippet(body: &str, query: &str) -> String {
    let body = body.replace('\u{1}', "");
    let lower = body.to_lowercase();
    let q = query.trim().to_lowercase();
    let pos = if q.is_empty() {
        None
    } else {
        lower.find(&q)
    };
    let chars: Vec<char> = body.chars().collect();
    let start = match pos {
        Some(byte_pos) => body[..byte_pos].chars().count().saturating_sub(30),
        None => 0,
    };
    let text: String = chars.iter().skip(start).take(120).collect();
    let text = text.replace('\n', " ");
    if start > 0 {
        format!("…{text}")
    } else {
        text
    }
}


/// markdown → 块数组（首个 H1 保留为标题块，与 update_page 同口径）。
fn markdown_blocks(
    conn: &Connection,
    workspace_id: &str,
    markdown: &str,
) -> Result<Vec<Value>, String> {
    let (_, by_title) = title_maps(conn, workspace_id)?;
    let parsed = parse_markdown(markdown, &by_title);
    let mut blocks = parsed.blocks;
    if let Some(h1) = &parsed.title {
        blocks.insert(
            0,
            json!({
                "id": uuid::Uuid::new_v4().to_string(),
                "type": "heading",
                "props": { "level": 1 },
                "content": [{ "type": "text", "text": h1, "styles": {} }],
                "children": [],
            }),
        );
    }
    Ok(blocks)
}

/// 递归替换块：命中 block_id 换成 replacement；返回是否命中。
fn replace_block(blocks: &mut Vec<Value>, block_id: &str, replacement: &[Value]) -> bool {
    for i in 0..blocks.len() {
        if blocks[i].get("id").and_then(|v| v.as_str()) == Some(block_id) {
            blocks.splice(i..=i, replacement.iter().cloned());
            return true;
        }
        if let Some(children) = blocks[i]
            .get_mut("children")
            .and_then(|c| c.as_array_mut())
        {
            if replace_block(children, block_id, replacement) {
                return true;
            }
        }
    }
    false
}

/// values（属性名→值）→ 落库值（属性 id→值）；未知属性/选项报错。
fn convert_row_values(properties: &[Value], raw: Option<&Value>) -> Result<Value, String> {
    let mut out = serde_json::Map::new();
    let Some(raw) = raw else { return Ok(Value::Object(out)) };
    let obj = raw
        .as_object()
        .ok_or_else(|| "values 须为对象（属性名 → 值）".to_string())?;
    for (key, value) in obj {
        let prop = properties
            .iter()
            .find(|p| p.get("name").and_then(|v| v.as_str()) == Some(key.as_str()))
            .or_else(|| {
                properties
                    .iter()
                    .find(|p| p.get("id").and_then(|v| v.as_str()) == Some(key.as_str()))
            })
            .ok_or_else(|| format!("数据库没有属性「{key}」"))?;
        let prop_id = prop.get("id").and_then(|v| v.as_str()).unwrap_or("");
        let prop_name = prop.get("name").and_then(|v| v.as_str()).unwrap_or("");
        if value.is_null() {
            out.insert(prop_id.to_string(), Value::Null);
            continue;
        }
        let opt_id = |v: &Value| -> Result<Value, String> {
            prop.get("options")
                .and_then(|o| o.as_array())
                .and_then(|opts| {
                    opts.iter().find(|o| {
                        o.get("id") == Some(v)
                            || o.get("name").and_then(|n| n.as_str())
                                == v.as_str()
                    })
                })
                .and_then(|o| o.get("id").cloned())
                .ok_or_else(|| format!("属性「{prop_name}」没有选项「{v}」"))
        };
        let converted = match prop.get("type").and_then(|t| t.as_str()) {
            Some("select") => opt_id(value)?,
            Some("multiSelect") => {
                let arr = value.as_array().cloned().unwrap_or_else(|| vec![value.clone()]);
                let mut ids = Vec::new();
                for v in &arr {
                    ids.push(opt_id(v)?);
                }
                Value::Array(ids)
            }
            Some("number") => {
                let n = value
                    .as_f64()
                    .or_else(|| value.as_str().and_then(|s| s.parse::<f64>().ok()))
                    .ok_or_else(|| format!("属性「{prop_name}」须为数字"))?;
                json!(n)
            }
            Some("checkbox") => json!(
                value.as_bool().unwrap_or(false)
                    || value.as_str() == Some("true")
                    || value.as_str() == Some("Yes")
            ),
            Some("relation") => {
                let arr = value.as_array().cloned().unwrap_or_else(|| vec![value.clone()]);
                Value::Array(
                    arr.iter()
                        .map(|v| json!(v.as_str().unwrap_or_default()))
                        .collect(),
                )
            }
            _ => json!(value.as_str().map(|s| s.to_string()).unwrap_or_else(|| value.to_string())),
        };
        out.insert(prop_id.to_string(), converted);
    }
    Ok(Value::Object(out))
}

fn call_tool(conn: &mut Connection, name: &str, args: &Value) -> Result<(String, Value), String> {
    let workspace_id = ensure_workspace(conn)?;
    match name {
        "search_pages" => {
            let query = arg_str(args, "query").ok_or("缺少 query")?;
            let limit = arg_limit(args, 20, 50);
            let terms = query_terms(query);
            let mut scores: HashMap<String, f64> = HashMap::new();
            if !terms.is_empty() {
                let match_expr = terms
                    .iter()
                    .map(|t| {
                        if t.chars().all(|c| c.is_ascii_alphanumeric()) {
                            format!("\"{t}\"*")
                        } else {
                            format!("\"{t}\"")
                        }
                    })
                    .collect::<Vec<_>>()
                    .join(" OR ");
                let mut stmt = conn
                    .prepare(
                        "SELECT page_id, bm25(pages_fts, 0.0, 10.0, 1.0) AS rank
                         FROM pages_fts WHERE pages_fts MATCH ?1",
                    )
                    .map_err(|e| e.to_string())?;
                let rows = stmt
                    .query_map(params![match_expr], |r| {
                        Ok((r.get::<_, String>(0)?, r.get::<_, f64>(1)?))
                    })
                    .map_err(|e| e.to_string())?;
                for row in rows {
                    let (page_id, rank) = row.map_err(|e| e.to_string())?;
                    *scores.entry(page_id).or_insert(0.0) += -rank;
                }
            }
            // 标题/正文原样包含加分（与桌面搜索 bonusScore 同口径）
            let q_lower = query.trim().to_lowercase();
            let mut stmt = conn
                .prepare("SELECT page_id, title, body_text FROM search_meta")
                .map_err(|e| e.to_string())?;
            let rows = stmt
                .query_map([], |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, String>(2)?,
                    ))
                })
                .map_err(|e| e.to_string())?;
            let mut meta: HashMap<String, (String, String)> = HashMap::new();
            for row in rows {
                let (page_id, title, body) = row.map_err(|e| e.to_string())?;
                if !q_lower.is_empty() {
                    if title.to_lowercase().contains(&q_lower) {
                        *scores.entry(page_id.clone()).or_insert(0.0) += 30.0;
                    } else if body.to_lowercase().contains(&q_lower) {
                        *scores.entry(page_id.clone()).or_insert(0.0) += 10.0;
                    }
                }
                meta.insert(page_id, (title, body));
            }
            let mut ranked: Vec<(String, f64)> =
                scores.into_iter().filter(|(_, s)| *s > 0.0).collect();
            ranked.sort_by(|a, b| b.1.partial_cmp(&a.1).unwrap_or(std::cmp::Ordering::Equal));
            ranked.truncate(limit);
            let results: Vec<Value> = ranked
                .iter()
                .filter_map(|(page_id, _)| {
                    let (title, body) = meta.get(page_id)?;
                    // 只回本工作区未删除页
                    let alive: Option<i64> = conn
                        .query_row(
                            "SELECT 1 FROM pages WHERE id = ?1 AND workspace_id = ?2
                             AND deleted_at IS NULL",
                            params![page_id, workspace_id],
                            |r| r.get(0),
                        )
                        .optional()
                        .ok()?;
                    alive?;
                    Some(json!({
                        "pageId": page_id,
                        "title": if title.is_empty() { "无标题".to_string() } else { title.clone() },
                        "snippet": snippet(body, query),
                    }))
                })
                .collect();
            let text = if results.is_empty() {
                "没有命中页面。".to_string()
            } else {
                results
                    .iter()
                    .map(|r| {
                        format!(
                            "- [{}] {}\n  {}",
                            r["pageId"].as_str().unwrap_or(""),
                            r["title"].as_str().unwrap_or(""),
                            r["snippet"].as_str().unwrap_or("")
                        )
                    })
                    .collect::<Vec<_>>()
                    .join("\n")
            };
            Ok((text, json!({ "workspaceId": workspace_id, "results": results })))
        }

        "list_pages" => {
            let limit = arg_limit(args, 200, 500);
            let mut stmt = conn
                .prepare(
                    "SELECT * FROM pages WHERE workspace_id = ?1
                     AND deleted_at IS NULL AND kind <> 'row'
                     ORDER BY sort_order, created_at",
                )
                .map_err(|e| e.to_string())?;
            let rows = stmt
                .query_map(params![workspace_id], row_to_page)
                .map_err(|e| e.to_string())?;
            let mut pages: Vec<PageMeta> = Vec::new();
            for row in rows {
                pages.push(row.map_err(|e| e.to_string())?);
            }
            if let Some(pid) = args.get("parentId") {
                let pid = pid.as_str().map(|s| s.to_string());
                pages.retain(|p| p.parent_id == pid);
            }
            pages.truncate(limit);
            let list: Vec<Value> = pages.iter().map(page_summary).collect();
            let text = if list.is_empty() {
                "工作区还没有页面。".to_string()
            } else {
                list.iter()
                    .map(|p| {
                        format!(
                            "- [{}] {}（{}）",
                            p["id"].as_str().unwrap_or(""),
                            p["title"].as_str().unwrap_or(""),
                            p["kind"].as_str().unwrap_or("")
                        )
                    })
                    .collect::<Vec<_>>()
                    .join("\n")
            };
            Ok((text, json!({ "workspaceId": workspace_id, "pages": list })))
        }

        "get_page" => {
            let page_id = arg_str(args, "pageId").ok_or("缺少 pageId")?;
            let page = get_page(conn, page_id)?;
            let content = doc_content(conn, page_id)?;
            let (by_id, _) = title_maps(conn, &workspace_id)?;
            let body = blocks_to_markdown(&content, &by_id);
            let title = if page.title.is_empty() {
                "无标题".to_string()
            } else {
                page.title.clone()
            };
            let markdown = format!("# {title}\n\n{body}\n");
            Ok((
                markdown.clone(),
                json!({ "page": page_summary(&page), "markdown": markdown, "blocks": content }),
            ))
        }

        "create_page" => {
            let kind = arg_str(args, "kind").unwrap_or("page");
            if !matches!(kind, "page" | "skill" | "database") {
                return Err("kind 只能是 page / skill / database".to_string());
            }
            let parent_id = arg_str(args, "parentId").map(|s| s.to_string());
            if let Some(pid) = &parent_id {
                get_page(conn, pid)?;
            }
            let markdown = args
                .get("markdown")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let (_, by_title) = title_maps(conn, &workspace_id)?;
            let parsed = parse_markdown(markdown, &by_title);
            let title = arg_str(args, "title")
                .map(|s| s.to_string())
                .or(parsed.title)
                .unwrap_or_default();
            let max_order: Option<f64> = conn
                .query_row(
                    "SELECT MAX(sort_order) FROM pages
                     WHERE workspace_id = ?1 AND parent_id IS ?2 AND deleted_at IS NULL",
                    params![workspace_id, parent_id],
                    |r| r.get(0),
                )
                .map_err(|e| e.to_string())?;
            let now = now_ms();
            let page = PageMeta {
                id: uuid::Uuid::new_v4().to_string(),
                workspace_id: workspace_id.clone(),
                parent_id: parent_id.clone(),
                kind: kind.to_string(),
                database_id: None,
                title: title.clone(),
                icon: None,
                cover: None,
                tags: Vec::new(),
                source_url: None,
                snapshot_attachment_id: None,
                pdf_attachment_id: None,
                pdf_page_count: None,
                sort_order: max_order.map(|m| m + 1.0).unwrap_or(0.0),
                created_at: now,
                updated_at: now,
                deleted_at: None,
            };
            let tx = conn.transaction().map_err(|e| e.to_string())?;
            tx.execute(
                "INSERT INTO pages (id, workspace_id, parent_id, kind, database_id, title,
                                    icon, cover, tags_json, sort_order, created_at,
                                    updated_at, deleted_at)
                 VALUES (?1, ?2, ?3, ?4, NULL, ?5, NULL, NULL, '[]', ?6, ?7, ?7, NULL)",
                params![
                    page.id,
                    page.workspace_id,
                    page.parent_id,
                    page.kind,
                    page.title,
                    page.sort_order,
                    now
                ],
            )
            .map_err(|e| e.to_string())?;
            if kind == "database" {
                tx.execute(
                    "INSERT INTO databases (page_id, def_json) VALUES (?1, ?2)",
                    params![page.id, default_database_def(&page.id).to_string()],
                )
                .map_err(|e| e.to_string())?;
            }
            let content = Value::Array(parsed.blocks);
            if !content.as_array().map(|a| a.is_empty()).unwrap_or(true) {
                // 初始版快照：AI 建的页从第一版起可回滚/对照
                save_doc(&tx, &page, &content, Some(&content))?;
            } else {
                index_page(&tx, &page.id, &page.title, None, &content)?;
            }
            tx.commit().map_err(|e| e.to_string())?;
            Ok((
                format!(
                    "已创建页面 [{}] {}（{}）",
                    page.id,
                    if title.is_empty() { "无标题".to_string() } else { title },
                    kind
                ),
                json!({ "page": { "id": page.id, "title": page.title, "kind": kind, "parentId": parent_id } }),
            ))
        }

        "update_page" => {
            let page_id = arg_str(args, "pageId").ok_or("缺少 pageId")?;
            let mode = arg_str(args, "mode").ok_or("缺少 mode")?;
            if mode != "append" && mode != "replace" {
                return Err("mode 只能是 append / replace".to_string());
            }
            let markdown = args
                .get("markdown")
                .and_then(|v| v.as_str())
                .ok_or("缺少 markdown")?;
            let mut page = get_page(conn, page_id)?;
            let (_, by_title) = title_maps(conn, &workspace_id)?;
            let parsed = parse_markdown(markdown, &by_title);
            let new_title = arg_str(args, "title").map(|s| s.to_string());
            let mut blocks = parsed.blocks;
            if let Some(h1) = &parsed.title {
                if new_title.is_none() {
                    // 正文首个 H1 不丢：保留为正文标题块（改名须显式传 title）
                    blocks.insert(
                        0,
                        json!({
                            "id": uuid::Uuid::new_v4().to_string(),
                            "type": "heading",
                            "props": { "level": 1 },
                            "content": [{ "type": "text", "text": h1, "styles": {} }],
                            "children": [],
                        }),
                    );
                }
            }
            let tx = conn.transaction().map_err(|e| e.to_string())?;
            let before = doc_content(&tx, page_id)?;
            let next = if mode == "append" {
                let mut all = before.as_array().cloned().unwrap_or_default();
                all.extend(blocks);
                Value::Array(all)
            } else {
                Value::Array(blocks)
            };
            if let Some(t) = &new_title {
                tx.execute(
                    "UPDATE pages SET title = ?1 WHERE id = ?2",
                    params![t, page_id],
                )
                .map_err(|e| e.to_string())?;
                page.title = t.clone();
            }
            // 改前版快照：AI 改坏了从版本历史恢复到改前
            save_doc(&tx, &page, &next, Some(&before))?;
            tx.commit().map_err(|e| e.to_string())?;
            Ok((
                format!(
                    "已{}页面 [{}]，改前内容已存版本快照。",
                    if mode == "append" { "追加到" } else { "替换" },
                    page_id
                ),
                json!({ "pageId": page_id, "mode": mode, "title": page.title }),
            ))
        }

        "get_backlinks" => {
            let page_id = arg_str(args, "pageId").ok_or("缺少 pageId")?;
            let page = get_page(conn, page_id)?;
            let target_title = if page.title.is_empty() {
                "无标题".to_string()
            } else {
                page.title.clone()
            };
            let mut stmt = conn
                .prepare(
                    "SELECT p.id, p.title, p.icon, l.context, p.updated_at
                     FROM page_links l JOIN pages p ON p.id = l.source_id
                     WHERE l.target_id = ?1 AND l.source_id != ?1
                       AND p.deleted_at IS NULL
                     ORDER BY p.updated_at DESC",
                )
                .map_err(|e| e.to_string())?;
            let rows = stmt
                .query_map(params![page_id], |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, Option<String>>(2)?,
                        row.get::<_, String>(3)?,
                        row.get::<_, i64>(4)?,
                    ))
                })
                .map_err(|e| e.to_string())?;
            let mut seen = std::collections::HashSet::new();
            let mut backlinks: Vec<Value> = Vec::new();
            for row in rows {
                let (id, title, icon, context, updated_at) =
                    row.map_err(|e| e.to_string())?;
                if !seen.insert(id.clone()) {
                    continue;
                }
                backlinks.push(json!({
                    "pageId": id,
                    "title": title,
                    "icon": icon,
                    "snippet": context.replace('\u{1}', &target_title),
                    "updatedAt": updated_at,
                }));
            }
            let text = if backlinks.is_empty() {
                "没有页面引用本页。".to_string()
            } else {
                backlinks
                    .iter()
                    .map(|b| {
                        format!(
                            "- [{}] {}\n  {}",
                            b["pageId"].as_str().unwrap_or(""),
                            b["title"].as_str().unwrap_or(""),
                            b["snippet"].as_str().unwrap_or("")
                        )
                    })
                    .collect::<Vec<_>>()
                    .join("\n")
            };
            Ok((text, json!({ "pageId": page_id, "backlinks": backlinks })))
        }

        "query_database" => {
            let db_page = if let Some(id) = arg_str(args, "databaseId") {
                get_page(conn, id)?
            } else if let Some(name) = arg_str(args, "name") {
                let found: Option<PageMeta> = conn
                    .query_row(
                        "SELECT * FROM pages WHERE workspace_id = ?1
                         AND kind = 'database' AND deleted_at IS NULL AND title = ?2
                         ORDER BY created_at LIMIT 1",
                        params![workspace_id, name],
                        row_to_page,
                    )
                    .optional()
                    .map_err(|e| e.to_string())?;
                found.ok_or_else(|| format!("找不到名为「{name}」的数据库"))?
            } else {
                return Err("需要 databaseId 或 name".to_string());
            };
            if db_page.kind != "database" {
                return Err("该页面不是数据库页".to_string());
            }
            let def_json: Option<String> = conn
                .query_row(
                    "SELECT def_json FROM databases WHERE page_id = ?1",
                    params![db_page.id],
                    |r| r.get(0),
                )
                .optional()
                .map_err(|e| e.to_string())?;
            let def: Value = def_json
                .and_then(|s| serde_json::from_str(&s).ok())
                .ok_or("数据库定义不存在")?;
            let properties = def
                .get("properties")
                .and_then(|p| p.as_array())
                .cloned()
                .unwrap_or_default();
            let limit = arg_limit(args, 100, 500);
            let mut stmt = conn
                .prepare(
                    "SELECT p.id, p.title, rv.values_json
                     FROM row_values rv JOIN pages p ON p.id = rv.row_page_id
                     WHERE rv.database_id = ?1 AND p.deleted_at IS NULL
                     ORDER BY rv.sort_order, p.created_at",
                )
                .map_err(|e| e.to_string())?;
            let rows = stmt
                .query_map(params![db_page.id], |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, String>(2)?,
                    ))
                })
                .map_err(|e| e.to_string())?;
            let resolve = |prop: &Value, v: &Value| -> Value {
                if v.is_null() {
                    return Value::Null;
                }
                let opt_name = |id: &Value| -> Value {
                    prop.get("options")
                        .and_then(|o| o.as_array())
                        .and_then(|opts| {
                            opts.iter().find(|o| o.get("id") == Some(id))
                        })
                        .and_then(|o| o.get("name").cloned())
                        .unwrap_or_else(|| json!(id.as_str().unwrap_or_default()))
                };
                match prop.get("type").and_then(|t| t.as_str()) {
                    Some("select") => opt_name(v),
                    Some("multiSelect") => match v.as_array() {
                        Some(ids) => Value::Array(ids.iter().map(&opt_name).collect()),
                        None => v.clone(),
                    },
                    _ => v.clone(),
                }
            };
            let mut out_rows: Vec<Value> = Vec::new();
            for row in rows {
                let (id, title, values_json) = row.map_err(|e| e.to_string())?;
                if out_rows.len() >= limit {
                    break;
                }
                let values: Value =
                    serde_json::from_str(&values_json).unwrap_or_else(|_| json!({}));
                let mut out = serde_json::Map::new();
                for prop in &properties {
                    let prop_id = prop.get("id").and_then(|v| v.as_str()).unwrap_or("");
                    let prop_name = prop.get("name").and_then(|v| v.as_str()).unwrap_or("");
                    let v = values.get(prop_id).cloned().unwrap_or(Value::Null);
                    out.insert(prop_name.to_string(), resolve(prop, &v));
                }
                out_rows.push(json!({
                    "id": id,
                    "title": if title.is_empty() { "无标题".to_string() } else { title },
                    "values": Value::Object(out),
                }));
            }
            let columns: Vec<Value> = properties
                .iter()
                .map(|p| {
                    json!({
                        "name": p.get("name").cloned().unwrap_or(Value::Null),
                        "type": p.get("type").cloned().unwrap_or(Value::Null),
                    })
                })
                .collect();
            let header = std::iter::once("标题".to_string())
                .chain(
                    columns
                        .iter()
                        .map(|c| c["name"].as_str().unwrap_or("").to_string()),
                )
                .collect::<Vec<_>>()
                .join(" | ");
            let lines: Vec<String> = out_rows
                .iter()
                .map(|r| {
                    let mut cols = vec![r["title"].as_str().unwrap_or("").to_string()];
                    for c in &columns {
                        let v = &r["values"][c["name"].as_str().unwrap_or("")];
                        cols.push(match v {
                            Value::Null => String::new(),
                            Value::Array(items) => items
                                .iter()
                                .map(|i| i.as_str().unwrap_or_default().to_string())
                                .collect::<Vec<_>>()
                                .join("、"),
                            Value::String(s) => s.clone(),
                            other => other.to_string(),
                        });
                    }
                    cols.join(" | ")
                })
                .collect();
            let text = format!(
                "数据库「{}」共 {} 行\n{}\n{}",
                if db_page.title.is_empty() {
                    "无标题".to_string()
                } else {
                    db_page.title.clone()
                },
                out_rows.len(),
                header,
                lines.join("\n")
            );
            Ok((
                text,
                json!({
                    "database": { "id": db_page.id, "title": db_page.title },
                    "columns": columns,
                    "rows": out_rows,
                }),
            ))
        }


        "append_blocks" => {
            let page_id = arg_str(args, "pageId").ok_or("缺少 pageId")?;
            let markdown = args
                .get("markdown")
                .and_then(|v| v.as_str())
                .filter(|m| !m.trim().is_empty())
                .ok_or("缺少 markdown")?;
            let page = get_page(conn, page_id)?;
            let blocks = markdown_blocks(conn, &workspace_id, markdown)?;
            if blocks.is_empty() {
                return Err("markdown 没有可追加的内容".to_string());
            }
            let appended = blocks.len();
            let tx = conn.transaction().map_err(|e| e.to_string())?;
            let before = doc_content(&tx, page_id)?;
            let mut all = before.as_array().cloned().unwrap_or_default();
            all.extend(blocks);
            save_doc(&tx, &page, &Value::Array(all), Some(&before))?;
            tx.commit().map_err(|e| e.to_string())?;
            Ok((
                format!("已向页面 [{page_id}] 追加 {appended} 个块，改前内容已存版本快照。"),
                json!({ "pageId": page_id, "appended": appended }),
            ))
        }

        "update_block" => {
            let page_id = arg_str(args, "pageId").ok_or("缺少 pageId")?;
            let block_id = arg_str(args, "blockId").ok_or("缺少 blockId")?;
            let markdown = args
                .get("markdown")
                .and_then(|v| v.as_str())
                .filter(|m| !m.trim().is_empty())
                .ok_or("缺少 markdown")?;
            let page = get_page(conn, page_id)?;
            let replacement = markdown_blocks(conn, &workspace_id, markdown)?;
            if replacement.is_empty() {
                return Err("markdown 没有可替换的内容".to_string());
            }
            let replaced_with = replacement.len();
            let tx = conn.transaction().map_err(|e| e.to_string())?;
            let before = doc_content(&tx, page_id)?;
            let mut next = before.as_array().cloned().unwrap_or_default();
            if !replace_block(&mut next, block_id, &replacement) {
                return Err(format!(
                    "页面里找不到块 {block_id}（先 get_page 看 blocks 里的 id）"
                ));
            }
            save_doc(&tx, &page, &Value::Array(next), Some(&before))?;
            tx.commit().map_err(|e| e.to_string())?;
            Ok((
                format!("已替换页面 [{page_id}] 的块 {block_id}，改前内容已存版本快照。"),
                json!({ "pageId": page_id, "blockId": block_id, "replacedWith": replaced_with }),
            ))
        }

        "create_database_row" => {
            let db_page = if let Some(id) = arg_str(args, "databaseId") {
                get_page(conn, id)?
            } else if let Some(name) = arg_str(args, "name") {
                let found: Option<PageMeta> = conn
                    .query_row(
                        "SELECT * FROM pages WHERE workspace_id = ?1
                         AND kind = 'database' AND deleted_at IS NULL AND title = ?2
                         ORDER BY created_at LIMIT 1",
                        params![workspace_id, name],
                        row_to_page,
                    )
                    .optional()
                    .map_err(|e| e.to_string())?;
                found.ok_or_else(|| format!("找不到名为「{name}」的数据库"))?
            } else {
                return Err("需要 databaseId 或 name".to_string());
            };
            if db_page.kind != "database" {
                return Err("该页面不是数据库页".to_string());
            }
            let def_json: Option<String> = conn
                .query_row(
                    "SELECT def_json FROM databases WHERE page_id = ?1",
                    params![db_page.id],
                    |r| r.get(0),
                )
                .optional()
                .map_err(|e| e.to_string())?;
            let def: Value = def_json
                .and_then(|s| serde_json::from_str(&s).ok())
                .ok_or("数据库定义不存在")?;
            let properties = def
                .get("properties")
                .and_then(|p| p.as_array())
                .cloned()
                .unwrap_or_default();
            let values = convert_row_values(&properties, args.get("values"))?;
            let markdown = args.get("markdown").and_then(|v| v.as_str()).unwrap_or("");
            let (_, by_title) = title_maps(conn, &workspace_id)?;
            let parsed = parse_markdown(markdown, &by_title);
            let title = arg_str(args, "title")
                .map(|s| s.to_string())
                .or(parsed.title)
                .unwrap_or_default();
            let max_order: Option<f64> = conn
                .query_row(
                    "SELECT MAX(sort_order) FROM row_values WHERE database_id = ?1",
                    params![db_page.id],
                    |r| r.get(0),
                )
                .map_err(|e| e.to_string())?;
            let now = now_ms();
            let page = PageMeta {
                id: uuid::Uuid::new_v4().to_string(),
                workspace_id: workspace_id.clone(),
                parent_id: None,
                kind: "row".to_string(),
                database_id: Some(db_page.id.clone()),
                title: title.clone(),
                icon: None,
                cover: None,
                tags: Vec::new(),
                source_url: None,
                snapshot_attachment_id: None,
                pdf_attachment_id: None,
                pdf_page_count: None,
                sort_order: 0.0,
                created_at: now,
                updated_at: now,
                deleted_at: None,
            };
            let tx = conn.transaction().map_err(|e| e.to_string())?;
            tx.execute(
                "INSERT INTO pages (id, workspace_id, parent_id, kind, database_id, title,
                                    icon, cover, tags_json, sort_order, created_at,
                                    updated_at, deleted_at)
                 VALUES (?1, ?2, NULL, 'row', ?3, ?4, NULL, NULL, '[]', 0, ?5, ?5, NULL)",
                params![page.id, page.workspace_id, db_page.id, page.title, now],
            )
            .map_err(|e| e.to_string())?;
            tx.execute(
                "INSERT INTO row_values (row_page_id, database_id, values_json, sort_order)
                 VALUES (?1, ?2, ?3, ?4)",
                params![
                    page.id,
                    db_page.id,
                    values.to_string(),
                    max_order.map(|m| m + 1.0).unwrap_or(0.0)
                ],
            )
            .map_err(|e| e.to_string())?;
            let content = Value::Array(parsed.blocks);
            if !content.as_array().map(|a| a.is_empty()).unwrap_or(true) {
                save_doc(&tx, &page, &content, Some(&content))?;
            } else {
                index_page(&tx, &page.id, &page.title, None, &content)?;
            }
            tx.commit().map_err(|e| e.to_string())?;
            Ok((
                format!(
                    "已在数据库「{}」新建行 [{}] {}。",
                    if db_page.title.is_empty() { "无标题".to_string() } else { db_page.title.clone() },
                    page.id,
                    if title.is_empty() { "无标题".to_string() } else { title }
                ),
                json!({
                    "database": { "id": db_page.id, "title": db_page.title },
                    "row": { "id": page.id, "title": page.title },
                    "values": args.get("values").cloned().unwrap_or_else(|| json!({})),
                }),
            ))
        }

        _ => Err(format!("未知工具 {name}")),
    }
}

/* ---------- JSON-RPC stdio ---------- */

fn handle_rpc(conn: &mut Connection, msg: &Value) -> Option<Value> {
    let id = msg.get("id").cloned();
    let is_notification = id.is_none() || id == Some(Value::Null);
    let reply = |result: Value| -> Option<Value> {
        if is_notification {
            None
        } else {
            Some(json!({ "jsonrpc": "2.0", "id": id, "result": result }))
        }
    };
    let reply_error = |code: i64, message: &str| -> Option<Value> {
        if is_notification {
            None
        } else {
            Some(json!({
                "jsonrpc": "2.0", "id": id,
                "error": { "code": code, "message": message }
            }))
        }
    };
    let method = msg.get("method").and_then(|m| m.as_str()).unwrap_or("");
    match method {
        "initialize" => {
            let wanted = msg
                .get("params")
                .and_then(|p| p.get("protocolVersion"))
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let version = if SUPPORTED_VERSIONS.contains(&wanted) {
                wanted
            } else {
                SUPPORTED_VERSIONS[0]
            };
            reply(json!({
                "protocolVersion": version,
                "capabilities": { "tools": { "listChanged": false } },
                "serverInfo": { "name": "migu", "title": "迷谷 MIGU", "version": "0.1.0" },
                "instructions": INSTRUCTIONS,
            }))
        }
        "notifications/initialized" | "notifications/cancelled" => None,
        "ping" => reply(json!({})),
        "server/discover" => reply(json!({
            "protocolVersions": ["2026-07-28", "2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"],
            "capabilities": { "tools": { "listChanged": false } },
            "serverInfo": { "name": "migu", "title": "迷谷 MIGU", "version": "0.1.0" },
            "instructions": INSTRUCTIONS,
        })),
        "tools/list" => reply(json!({ "tools": tools_list() })),
        "tools/call" => {
            let params = msg.get("params").cloned().unwrap_or_else(|| json!({}));
            let Some(name) = params.get("name").and_then(|n| n.as_str()) else {
                return reply_error(-32602, "缺少工具名");
            };
            let args = params
                .get("arguments")
                .cloned()
                .unwrap_or_else(|| json!({}));
            match call_tool(conn, name, &args) {
                Ok((text, structured)) => reply(json!({
                    "content": [{ "type": "text", "text": text }],
                    "structuredContent": structured,
                    "isError": false,
                })),
                Err(e) => {
                    if e.starts_with("未知工具") {
                        reply_error(-32602, &e)
                    } else {
                        // 工具级错误按规范回 isError 结果
                        reply(json!({
                            "content": [{ "type": "text", "text": e }],
                            "isError": true,
                        }))
                    }
                }
            }
        }
        _ => reply_error(-32601, &format!("方法不存在：{method}")),
    }
}

/// `migu mcp [--db <path>]` 入口：stdin 逐行 JSON-RPC，stdout 逐行回。
/// 日志只走 stderr，不污染协议通道。
pub fn run_stdio(args: &[String]) -> i32 {
    let (db_path, is_custom) = resolve_db_path(args);
    if is_custom
        && !matches!(
            crate::store_core::db_file_state(&db_path),
            crate::store_core::DbFileState::Usable
        )
    {
        eprintln!(
            "migu mcp: 自定义数据目录里的数据库不可用（{}），拒绝新建空库；请修复该目录，或先打开迷谷在设置 → 存储里处理。",
            db_path.display()
        );
        return 1;
    }
    let mut conn = match open_db_at(&db_path) {
        Ok(c) => c,
        Err(e) => {
            eprintln!("migu mcp: 打开本地数据库失败（{}）：{e}", db_path.display());
            return 1;
        }
    };
    let stdin = std::io::stdin();
    let mut stdout = std::io::stdout().lock();
    for line in stdin.lock().lines() {
        let Ok(line) = line else { break };
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        let msg: Value = match serde_json::from_str(line) {
            Ok(v) => v,
            Err(_) => {
                let err = json!({
                    "jsonrpc": "2.0", "id": null,
                    "error": { "code": -32700, "message": "JSON 解析失败" }
                });
                let _ = writeln!(stdout, "{err}");
                let _ = stdout.flush();
                continue;
            }
        };
        if let Some(resp) = handle_rpc(&mut conn, &msg) {
            let _ = writeln!(stdout, "{resp}");
            let _ = stdout.flush();
        }
    }
    0
}
