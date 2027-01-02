//! MCP Client 的 stdio 传输（P2c）：内置 AI 调用外部 MCP Server（桌面端）。
//! 每次操作 spawn 一次子进程：逐行写入 JSON-RPC 消息（initialize →
//! notifications/initialized → tools/list 或 tools/call），收集带 id 的响应行，
//! 超时杀进程。无状态、不留常驻进程；命令以用户系统权限运行，
//! 配置界面已明示只添加可信命令。

use std::io::{BufRead, BufReader, Write};
use std::process::{Child, Command, Stdio};
use std::sync::mpsc;
use std::time::{Duration, Instant};

/// 执行一组 JSON-RPC 消息，返回全部带 id 的响应（顺序为到达顺序）。
/// `messages` 中无 id 的是通知，不等响应。
#[tauri::command]
pub fn mcp_stdio(
    command: String,
    args: Vec<String>,
    messages: Vec<serde_json::Value>,
    timeout_ms: Option<u64>,
) -> Result<Vec<serde_json::Value>, String> {
    let command = command.trim().to_string();
    if command.is_empty() {
        return Err("命令为空".to_string());
    }
    let expected: Vec<serde_json::Value> = messages
        .iter()
        .filter_map(|m| m.get("id").cloned())
        .collect();
    if expected.is_empty() {
        return Err("没有需要响应的 JSON-RPC 请求".to_string());
    }
    let timeout = Duration::from_millis(timeout_ms.unwrap_or(30_000).clamp(1_000, 120_000));

    let mut child: Child = Command::new(&command)
        .args(&args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| format!("无法启动命令 {command}：{e}"))?;

    let mut stdin = child.stdin.take().ok_or("无法打开子进程 stdin")?;
    let stdout = child.stdout.take().ok_or("无法打开子进程 stdout")?;

    // 读线程：逐行转发，进程退出/EOF 时通道关闭
    let (tx, rx) = mpsc::channel::<String>();
    let reader = std::thread::spawn(move || {
        let mut lines = BufReader::new(stdout).lines();
        while let Some(Ok(line)) = lines.next() {
            if tx.send(line).is_err() {
                break;
            }
        }
    });

    // 写入全部消息后关 stdin：多数 stdio Server 在 EOF 后处理完即退出
    let write_result = (|| -> Result<(), String> {
        for msg in &messages {
            let line = serde_json::to_string(msg).map_err(|e| e.to_string())?;
            writeln!(stdin, "{line}").map_err(|e| format!("写入子进程失败：{e}"))?;
        }
        stdin.flush().map_err(|e| format!("写入子进程失败：{e}"))?;
        Ok(())
    })();
    drop(stdin);
    if let Err(e) = write_result {
        let _ = child.kill();
        let _ = child.wait();
        return Err(e);
    }

    let deadline = Instant::now() + timeout;
    let mut responses: Vec<serde_json::Value> = Vec::new();
    let mut failure: Option<String> = None;
    while responses.len() < expected.len() {
        let remain = deadline.saturating_duration_since(Instant::now());
        if remain.is_zero() {
            failure = Some(format!(
                "外部 MCP Server 超时未响应（{} 秒，命令 {command}）",
                timeout.as_secs()
            ));
            break;
        }
        match rx.recv_timeout(remain) {
            Ok(line) => {
                let trimmed = line.trim();
                if trimmed.is_empty() {
                    continue;
                }
                // 非 JSON 行（Server 的日志输出）跳过，不当协议错误
                if let Ok(value) = serde_json::from_str::<serde_json::Value>(trimmed) {
                    if let Some(id) = value.get("id") {
                        if expected.contains(id)
                            && !responses.iter().any(|r| r.get("id") == Some(id))
                        {
                            responses.push(value);
                        }
                    }
                }
            }
            Err(mpsc::RecvTimeoutError::Timeout) => {
                failure = Some(format!(
                    "外部 MCP Server 超时未响应（{} 秒，命令 {command}）",
                    timeout.as_secs()
                ));
                break;
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                failure = Some(format!(
                    "外部 MCP Server 进程提前退出（命令 {command}），\
                     请检查命令与参数是否正确、依赖是否已安装"
                ));
                break;
            }
        }
    }

    let _ = child.kill();
    let _ = child.wait();
    let _ = reader.join();

    match failure {
        Some(e) if responses.is_empty() => Err(e),
        // 已拿到部分响应时把响应交回前端，由前端按缺失的 id 报具体环节
        _ => Ok(responses),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fake_server_script() -> std::path::PathBuf {
        let path = std::env::temp_dir().join("migu-fake-mcp-server.cjs");
        std::fs::write(
            &path,
            r#"
const readline = require("node:readline");
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id,
      result: { protocolVersion: "2025-03-26", capabilities: {},
        serverInfo: { name: "fake", version: "0" } } }));
  } else if (msg.method === "tools/list") {
    console.log("fake server log line (not json)");
    console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id,
      result: { tools: [{ name: "echo", description: "回声",
        inputSchema: { type: "object", properties: {} } }] } }));
  }
});
"#,
        )
        .unwrap();
        path
    }

    #[test]
    fn stdio_initialize_and_list_tools() {
        let script = fake_server_script();
        let responses = mcp_stdio(
            "node".to_string(),
            vec![script.to_string_lossy().to_string()],
            vec![
                serde_json::json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}),
                serde_json::json!({"jsonrpc":"2.0","method":"notifications/initialized"}),
                serde_json::json!({"jsonrpc":"2.0","id":2,"method":"tools/list"}),
            ],
            Some(10_000),
        )
        .expect("stdio 调用应成功");
        assert_eq!(responses.len(), 2);
        let list = responses
            .iter()
            .find(|r| r.get("id") == Some(&serde_json::json!(2)))
            .expect("应有 tools/list 响应");
        assert_eq!(list["result"]["tools"][0]["name"], "echo");
    }

    #[test]
    fn stdio_bad_command_errors() {
        let err = mcp_stdio(
            "migu-no-such-command-xyz".to_string(),
            vec![],
            vec![serde_json::json!({"jsonrpc":"2.0","id":1,"method":"initialize"})],
            Some(5_000),
        )
        .expect_err("坏命令应报错");
        assert!(err.contains("无法启动命令"), "err={err}");
    }
}
