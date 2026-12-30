//! 块 ↔ Markdown（本地 MCP 用），与 TS 实现同子集同规则：
//! apps/client/src/io/markdown.ts（客户端导入导出）、apps/server/src/markdown.ts（远程 MCP）。
//! 规则变更时三处同步。

use serde_json::{json, Value};
use std::collections::HashMap;

fn as_blocks(content: &Value) -> Vec<Value> {
    content.as_array().cloned().unwrap_or_default()
}

fn inline_md(content: &Value, titles: &HashMap<String, String>) -> String {
    let mut out = String::new();
    let Some(items) = content.as_array() else { return out };
    for item in items {
        match item.get("type").and_then(|t| t.as_str()) {
            Some("pageLink") => {
                let page_id = item
                    .get("props")
                    .and_then(|p| p.get("pageId"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                match titles.get(page_id) {
                    Some(title) => out.push_str(&format!("[[{title}]]")),
                    None => out.push_str("[[已删除页面]]"),
                }
            }
            Some("link") => {
                let text = item
                    .get("content")
                    .map(|c| inline_md(c, titles))
                    .unwrap_or_default();
                let href = item.get("href").and_then(|h| h.as_str()).unwrap_or("");
                out.push_str(&format!("[{text}]({href})"));
            }
            _ => {
                if let Some(text) = item.get("text").and_then(|t| t.as_str()) {
                    let styles = item.get("styles");
                    let has = |k: &str| {
                        styles
                            .and_then(|s| s.get(k))
                            .and_then(|v| v.as_bool())
                            .unwrap_or(false)
                    };
                    let mut text = text.to_string();
                    if has("code") {
                        text = format!("`{text}`");
                    } else {
                        if has("bold") {
                            text = format!("**{text}**");
                        }
                        if has("italic") {
                            text = format!("*{text}*");
                        }
                        if has("strike") {
                            text = format!("~~{text}~~");
                        }
                        if has("underline") {
                            text = format!("<u>{text}</u>");
                        }
                    }
                    out.push_str(&text);
                } else if let Some(inner) = item.get("content") {
                    out.push_str(&inline_md(inner, titles));
                }
            }
        }
    }
    out
}

fn table_rows(block: &Value) -> Vec<Vec<Value>> {
    let Some(rows) = block
        .get("content")
        .and_then(|c| c.get("rows"))
        .and_then(|r| r.as_array())
    else {
        return Vec::new();
    };
    rows.iter()
        .map(|row| {
            let Some(cells) = row.get("cells").and_then(|c| c.as_array()) else {
                return Vec::new();
            };
            cells
                .iter()
                .map(|cell| {
                    if cell.is_array() {
                        cell.clone()
                    } else {
                        cell.get("content").cloned().unwrap_or_else(|| json!([]))
                    }
                })
                .collect()
        })
        .collect()
}

fn is_list_type(t: &str) -> bool {
    matches!(
        t,
        "bulletListItem" | "numberedListItem" | "checkListItem" | "toggleListItem"
    )
}

fn blocks_md(
    blocks: &[Value],
    titles: &HashMap<String, String>,
    depth: usize,
    lines: &mut Vec<String>,
) {
    let mut numbered = 0usize;
    for block in blocks {
        let ty = block.get("type").and_then(|t| t.as_str()).unwrap_or("");
        let props = block.get("props").cloned().unwrap_or_else(|| json!({}));
        let indent = "  ".repeat(depth);
        let text = block
            .get("content")
            .map(|c| inline_md(c, titles))
            .unwrap_or_default();
        if ty != "numberedListItem" {
            numbered = 0;
        }
        match ty {
            "heading" => {
                let level = props
                    .get("level")
                    .and_then(|v| v.as_u64())
                    .unwrap_or(1)
                    .clamp(1, 6) as usize;
                lines.push(format!("{} {}", "#".repeat(level), text));
                lines.push(String::new());
            }
            "paragraph" => {
                if !text.trim().is_empty() {
                    lines.push(format!("{indent}{text}"));
                    lines.push(String::new());
                }
            }
            "bulletListItem" | "toggleListItem" => {
                lines.push(format!("{indent}- {text}"));
            }
            "numberedListItem" => {
                numbered += 1;
                lines.push(format!("{indent}{numbered}. {text}"));
            }
            "checkListItem" => {
                let checked = props
                    .get("checked")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false);
                lines.push(format!("{indent}- [{}] {text}", if checked { "x" } else { " " }));
            }
            "quote" => {
                lines.push(format!("> {text}"));
                lines.push(String::new());
            }
            "codeBlock" => {
                let lang = props.get("language").and_then(|v| v.as_str()).unwrap_or("");
                lines.push(format!("```{lang}"));
                lines.push(text);
                lines.push("```".to_string());
                lines.push(String::new());
            }
            "divider" => {
                lines.push("---".to_string());
                lines.push(String::new());
            }
            "image" => {
                let url = props.get("url").and_then(|v| v.as_str()).unwrap_or("");
                let caption = props.get("caption").and_then(|v| v.as_str()).unwrap_or("");
                if !url.is_empty() {
                    lines.push(format!("![{caption}]({url})"));
                    lines.push(String::new());
                }
            }
            "video" | "audio" | "file" => {
                let url = props.get("url").and_then(|v| v.as_str()).unwrap_or("");
                let name = props
                    .get("name")
                    .or_else(|| props.get("caption"))
                    .and_then(|v| v.as_str())
                    .unwrap_or(url);
                if !url.is_empty() {
                    lines.push(format!("[{name}]({url})"));
                    lines.push(String::new());
                }
            }
            "table" => {
                let rows = table_rows(block);
                if !rows.is_empty() {
                    let cells: Vec<Vec<String>> = rows
                        .iter()
                        .map(|r| {
                            r.iter()
                                .map(|c| {
                                    inline_md(c, titles)
                                        .replace("**", "")
                                        .replace('|', "\\|")
                                        .replace('\n', " ")
                                })
                                .collect()
                        })
                        .collect();
                    let width = cells.iter().map(|r| r.len()).max().unwrap_or(0);
                    let pad = |r: &[String]| {
                        let cols: Vec<String> = (0..width)
                            .map(|i| r.get(i).cloned().unwrap_or_default())
                            .collect();
                        format!("| {} |", cols.join(" | "))
                    };
                    lines.push(pad(&cells[0]));
                    lines.push(format!(
                        "| {} |",
                        vec!["---"; width].join(" | ")
                    ));
                    for r in &cells[1..] {
                        lines.push(pad(r));
                    }
                    lines.push(String::new());
                }
            }
            _ => {
                if !text.trim().is_empty() {
                    lines.push(format!("{indent}{text}"));
                    lines.push(String::new());
                }
            }
        }
        if let Some(children) = block.get("children").and_then(|c| c.as_array()) {
            if !children.is_empty() {
                let child_depth = if is_list_type(ty) { depth + 1 } else { depth };
                blocks_md(children, titles, child_depth, lines);
                if is_list_type(ty) {
                    lines.push(String::new());
                }
            }
        }
    }
}

/// 正文 Markdown（不含标题行；标题由调用方单独给出）。
pub fn blocks_to_markdown(content: &Value, titles: &HashMap<String, String>) -> String {
    let mut lines = Vec::new();
    blocks_md(&as_blocks(content), titles, 0, &mut lines);
    let joined = lines.join("\n");
    // 压缩 3+ 连续空行为 2（与 TS 版一致）
    let mut out = String::new();
    let mut blank_run = 0usize;
    for line in joined.split('\n') {
        if line.is_empty() {
            blank_run += 1;
            if blank_run > 2 {
                continue;
            }
        } else {
            blank_run = 0;
        }
        if !out.is_empty() {
            out.push('\n');
        }
        out.push_str(line);
    }
    out.trim().to_string()
}

/* ---------- Markdown → 块 ---------- */

pub struct ParsedMarkdown {
    pub title: Option<String>,
    pub blocks: Vec<Value>,
}

fn mk_block(ty: &str, content: Value, props: Value, children: Vec<Value>) -> Value {
    json!({
        "id": uuid::Uuid::new_v4().to_string(),
        "type": ty,
        "props": props,
        "content": content,
        "children": children,
    })
}

fn text_inline(text: &str, styles: Value) -> Value {
    json!({ "type": "text", "text": text, "styles": styles })
}

/// 行内解析：**粗** *斜* `码` ~~删~~ [链](url) [[双链]]，其余纯文本。
/// 手写扫描（无 regex 依赖），规则对齐 TS parseInline。
pub fn parse_inline(text: &str, by_title: &HashMap<String, String>) -> Vec<Value> {
    let chars: Vec<char> = text.chars().collect();
    let mut out: Vec<Value> = Vec::new();
    let mut buf = String::new();
    let flush = |buf: &mut String, out: &mut Vec<Value>| {
        if !buf.is_empty() {
            out.push(text_inline(buf, json!({})));
            buf.clear();
        }
    };
    let find = |from: usize, pat: &[char]| -> Option<usize> {
        if pat.is_empty() || from + pat.len() > chars.len() {
            return None;
        }
        (from..=chars.len() - pat.len()).find(|&i| &chars[i..i + pat.len()] == pat)
    };
    let slice = |a: usize, b: usize| -> String { chars[a..b].iter().collect() };

    let mut i = 0usize;
    while i < chars.len() {
        let rest: String = chars[i..].iter().collect();
        // [[双链]]
        if rest.starts_with("[[") {
            if let Some(end) = find(i + 2, &[']', ']']) {
                let inner = slice(i + 2, end);
                if !inner.is_empty() && !inner.contains(']') {
                    flush(&mut buf, &mut out);
                    match by_title.get(inner.trim()) {
                        Some(page_id) => out.push(json!({
                            "type": "pageLink",
                            "props": { "pageId": page_id },
                        })),
                        None => out.push(text_inline(&format!("[[{inner}]]"), json!({}))),
                    }
                    i = end + 2;
                    continue;
                }
            }
        }
        // [文本](url)
        if chars[i] == '[' {
            if let Some(close) = find(i + 1, &[']']) {
                if chars.get(close + 1) == Some(&'(') {
                    if let Some(end) = find(close + 2, &[')']) {
                        let label = slice(i + 1, close);
                        let url = slice(close + 2, end);
                        if !url.is_empty() && !url.contains(char::is_whitespace) {
                            flush(&mut buf, &mut out);
                            let label = if label.is_empty() { url.clone() } else { label };
                            out.push(json!({
                                "type": "link",
                                "href": url,
                                "content": [text_inline(&label, json!({}))],
                            }));
                            i = end + 1;
                            continue;
                        }
                    }
                }
            }
        }
        // **粗** / __粗__
        let mut matched = false;
        for (pat, style) in [
            ("**", json!({ "bold": true })),
            ("__", json!({ "bold": true })),
            ("~~", json!({ "strike": true })),
        ] {
            if rest.starts_with(pat) {
                let pat_chars: Vec<char> = pat.chars().collect();
                if let Some(end) = find(i + 2, &pat_chars) {
                    let inner = slice(i + 2, end);
                    if !inner.is_empty() && !inner.contains(pat.chars().next().unwrap()) {
                        flush(&mut buf, &mut out);
                        out.push(text_inline(&inner, style));
                        i = end + 2;
                        matched = true;
                    }
                }
            }
            if matched {
                break;
            }
        }
        if matched {
            continue;
        }
        // *斜* / `码`
        if chars[i] == '*' || chars[i] == '`' {
            let mark = chars[i];
            if let Some(end) = find(i + 1, &[mark]) {
                let inner = slice(i + 1, end);
                if !inner.is_empty() {
                    flush(&mut buf, &mut out);
                    let style = if mark == '*' {
                        json!({ "italic": true })
                    } else {
                        json!({ "code": true })
                    };
                    out.push(text_inline(&inner, style));
                    i = end + 1;
                    continue;
                }
            }
        }
        buf.push(chars[i]);
        i += 1;
    }
    flush(&mut buf, &mut out);
    if out.is_empty() {
        out.push(text_inline("", json!({})));
    }
    out
}

fn split_table_row(line: &str) -> Vec<String> {
    line.trim()
        .trim_start_matches('|')
        .trim_end_matches('|')
        .split('|')
        .map(|c| c.trim().replace("\\|", "|"))
        .collect()
}

fn is_table_sep(line: &str) -> bool {
    let t = line.trim();
    t.contains('-')
        && t.chars()
            .all(|c| matches!(c, '|' | ':' | '-' | ' ' | '\t'))
}

/// 解析 Markdown 为块。首个 H1 作标题并从正文移除（调用方决定是否采用）。
pub fn parse_markdown(md: &str, by_title: &HashMap<String, String>) -> ParsedMarkdown {
    let normalized = md.replace("\r\n", "\n").replace('\r', "\n");
    let lines: Vec<&str> = normalized.split('\n').collect();
    let mut blocks: Vec<Value> = Vec::new();
    let mut title: Option<String> = None;
    // 列表栈：(indent, block 在父 children 或根中的路径)——用索引路径实现挂接
    let mut list_stack: Vec<(usize, Vec<usize>)> = Vec::new();

    fn push_at(blocks: &mut Vec<Value>, path: &[usize], block: Value) -> Vec<usize> {
        if path.is_empty() {
            blocks.push(block);
            return vec![blocks.len() - 1];
        }
        let mut cur = &mut blocks[path[0]];
        for &idx in &path[1..] {
            cur = &mut cur["children"][idx];
        }
        let children = cur["children"].as_array_mut().expect("children array");
        children.push(block);
        let mut p = path.to_vec();
        p.push(children.len() - 1);
        p
    }

    let add_block = |blocks: &mut Vec<Value>,
                         list_stack: &mut Vec<(usize, Vec<usize>)>,
                         block: Value,
                         indent: Option<usize>| {
        match indent {
            None => {
                list_stack.clear();
                blocks.push(block);
            }
            Some(indent) => {
                while list_stack.last().map(|(i, _)| *i >= indent).unwrap_or(false) {
                    list_stack.pop();
                }
                let parent_path = list_stack
                    .last()
                    .map(|(_, p)| p.clone())
                    .unwrap_or_default();
                let path = push_at(blocks, &parent_path, block);
                list_stack.push((indent, path));
            }
        }
    };

    let mut i = 0usize;
    while i < lines.len() {
        let line = lines[i];
        let trimmed = line.trim();
        if trimmed.is_empty() {
            i += 1;
            continue;
        }

        if let Some(rest) = trimmed.strip_prefix("```") {
            let lang = rest.split_whitespace().next().unwrap_or("");
            let mut code: Vec<&str> = Vec::new();
            i += 1;
            while i < lines.len() && !lines[i].trim().starts_with("```") {
                code.push(lines[i]);
                i += 1;
            }
            i += 1; // 跳过闭合 fence（或越界）
            add_block(
                &mut blocks,
                &mut list_stack,
                mk_block(
                    "codeBlock",
                    json!([text_inline(&code.join("\n"), json!({}))]),
                    json!({ "language": if lang.is_empty() { "text" } else { lang } }),
                    vec![],
                ),
                None,
            );
            continue;
        }

        let heading_level = trimmed.chars().take_while(|c| *c == '#').count();
        if (1..=6).contains(&heading_level)
            && trimmed[heading_level..].starts_with(char::is_whitespace)
        {
            let text = trimmed[heading_level..]
                .trim()
                .trim_end_matches('#')
                .trim()
                .to_string();
            if heading_level == 1 && title.is_none() && blocks.is_empty() {
                title = Some(
                    text.chars()
                        .filter(|c| !matches!(c, '*' | '_' | '`' | '[' | ']'))
                        .collect::<String>()
                        .trim()
                        .to_string(),
                );
            } else {
                add_block(
                    &mut blocks,
                    &mut list_stack,
                    mk_block(
                        "heading",
                        Value::Array(parse_inline(&text, by_title)),
                        json!({ "level": heading_level }),
                        vec![],
                    ),
                    None,
                );
            }
            i += 1;
            continue;
        }

        if trimmed.len() >= 3
            && (trimmed.chars().all(|c| c == '-')
                || trimmed.chars().all(|c| c == '*')
                || trimmed.chars().all(|c| c == '_'))
        {
            add_block(
                &mut blocks,
                &mut list_stack,
                mk_block("divider", Value::Null, json!({}), vec![]),
                None,
            );
            i += 1;
            continue;
        }

        if trimmed.contains('|') && i + 1 < lines.len() && is_table_sep(lines[i + 1]) {
            let mut rows: Vec<Vec<String>> = vec![split_table_row(trimmed)];
            i += 2;
            while i < lines.len() && lines[i].trim().contains('|') {
                rows.push(split_table_row(lines[i]));
                i += 1;
            }
            let width = rows[0].len();
            let content = json!({
                "type": "tableContent",
                "columnWidths": vec![180; width],
                "headerRows": 1,
                "rows": rows.iter().enumerate().map(|(ri, r)| {
                    json!({ "cells": r.iter().map(|c| {
                        let mut inlines = parse_inline(c, by_title);
                        if ri == 0 {
                            for inline in &mut inlines {
                                if inline.get("type").and_then(|t| t.as_str()) == Some("text") {
                                    inline["styles"] = json!({ "bold": true });
                                }
                            }
                        }
                        Value::Array(inlines)
                    }).collect::<Vec<_>>() })
                }).collect::<Vec<_>>(),
            });
            add_block(
                &mut blocks,
                &mut list_stack,
                mk_block("table", content, json!({}), vec![]),
                None,
            );
            continue;
        }

        if trimmed.starts_with("![") {
            if let Some(close) = trimmed.find("](") {
                if trimmed.ends_with(')') {
                    let caption = &trimmed[2..close];
                    let url = &trimmed[close + 2..trimmed.len() - 1];
                    if !url.contains(char::is_whitespace) {
                        add_block(
                            &mut blocks,
                            &mut list_stack,
                            mk_block(
                                "image",
                                Value::Null,
                                json!({ "url": url, "caption": caption }),
                                vec![],
                            ),
                            None,
                        );
                        i += 1;
                        continue;
                    }
                }
            }
        }

        if trimmed.starts_with('>') {
            let mut quote_lines: Vec<String> = Vec::new();
            while i < lines.len() && lines[i].trim().starts_with('>') {
                quote_lines.push(
                    lines[i]
                        .trim()
                        .trim_start_matches('>')
                        .trim_start()
                        .to_string(),
                );
                i += 1;
            }
            add_block(
                &mut blocks,
                &mut list_stack,
                mk_block(
                    "quote",
                    Value::Array(parse_inline(&quote_lines.join(" "), by_title)),
                    json!({}),
                    vec![],
                ),
                None,
            );
            continue;
        }

        let indent = line.len() - line.trim_start().len();
        let list_rest = ["- ", "* ", "+ "]
            .iter()
            .find_map(|p| trimmed.strip_prefix(p));
        if let Some(rest) = list_rest {
            if let Some(after) = rest.strip_prefix("[ ] ").or_else(|| rest.strip_prefix("[x] ")).or_else(|| rest.strip_prefix("[X] ")) {
                let checked = !rest.starts_with("[ ]");
                add_block(
                    &mut blocks,
                    &mut list_stack,
                    mk_block(
                        "checkListItem",
                        Value::Array(parse_inline(after, by_title)),
                        json!({ "checked": checked }),
                        vec![],
                    ),
                    Some(indent),
                );
            } else {
                add_block(
                    &mut blocks,
                    &mut list_stack,
                    mk_block(
                        "bulletListItem",
                        Value::Array(parse_inline(rest, by_title)),
                        json!({}),
                        vec![],
                    ),
                    Some(indent),
                );
            }
            i += 1;
            continue;
        }
        let numbered = {
            let digits: String = trimmed.chars().take_while(|c| c.is_ascii_digit()).collect();
            if !digits.is_empty() {
                trimmed[digits.len()..]
                    .strip_prefix(". ")
                    .or_else(|| trimmed[digits.len()..].strip_prefix(") "))
            } else {
                None
            }
        };
        if let Some(rest) = numbered {
            add_block(
                &mut blocks,
                &mut list_stack,
                mk_block(
                    "numberedListItem",
                    Value::Array(parse_inline(rest, by_title)),
                    json!({}),
                    vec![],
                ),
                Some(indent),
            );
            i += 1;
            continue;
        }

        // 段落：合并连续普通行
        let mut para: Vec<&str> = vec![trimmed];
        while i + 1 < lines.len() {
            let next = lines[i + 1].trim();
            let next_heading = {
                let n = next.chars().take_while(|c| *c == '#').count();
                (1..=6).contains(&n) && next[n..].starts_with(char::is_whitespace)
            };
            if next.is_empty()
                || next_heading
                || next.starts_with("- ")
                || next.starts_with("* ")
                || next.starts_with("+ ")
                || next.starts_with('>')
                || next.starts_with("```")
                || next.starts_with("![")
            {
                break;
            }
            para.push(next);
            i += 1;
        }
        add_block(
            &mut blocks,
            &mut list_stack,
            mk_block(
                "paragraph",
                Value::Array(parse_inline(&para.join(" "), by_title)),
                json!({}),
                vec![],
            ),
            None,
        );
        i += 1;
    }
    ParsedMarkdown { title, blocks }
}
