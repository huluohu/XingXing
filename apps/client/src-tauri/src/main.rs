// Windows 发布版隐藏控制台窗口（stdio MCP 由客户端以管道拉起，句柄照常可用）
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    // `xingxing mcp [--db <path>]`：本地 MCP stdio 服务，不起 GUI
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.first().map(|a| a == "mcp").unwrap_or(false) {
        std::process::exit(xingxing_lib::run_mcp(&args[1..]));
    }
    xingxing_lib::run()
}
