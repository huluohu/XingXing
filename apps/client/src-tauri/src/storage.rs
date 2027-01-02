//! 本地存储 Tauri command 层，镜像 packages/core 的 Storage 接口。
//! 数据模型/迁移/快照等无 Tauri 依赖的核心在 store_core.rs，
//! 与本地 MCP（mcp.rs）共用；本文件只做 command 适配。
//!
//! 铁律（docs/research-tech-stack.md）：
//! - 不用 tauri-plugin-sql（连接池无事务原语，多表原子写会锁库）；
//!   单写连接 Mutex 串行 + WAL，迁移用 user_version。
//! - bundled SQLite（FTS5 版本锁死自己手里），不用系统版。
//! - 中文搜索走应用层预分词（TS search/core：汉字 bigram+unigram、拼音）
//!   写入 unicode61 FTS5 表；search_meta 存原文与拼音供摘要/拼音扫描。
//! - ID 本地生成全局唯一；同步状态是工作区属性，不分裂命名空间。

use crate::store_core::{
    apply_block_delta, content_chars, db_file_state, default_database_def, extract_links,
    maybe_snapshot, now_ms, open_db_at, resolve_data_dir_pure, resolve_version_content,
    row_to_page, row_to_workspace, write_snapshot, CmdResult, DataDirInputs, DbFileState,
    DB_FILE_NAME,
};
pub use crate::store_core::{PageDoc, PageMeta, PageVersionMeta, Workspace};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use std::sync::Mutex;
use tauri::{AppHandle, Manager, State};

pub struct DbState(pub Mutex<Connection>, pub DataDirInfo, pub WriteGate);

/// 写门禁：数据位置迁移完成待重启（frozen）或自定义目录不可用回退
/// 只读（read_only，见 resolve_data_dir）时，所有写 command 一律拒绝。
/// 冻结在 Rust 侧而非只靠前端提示——重启前继续编辑写进旧库、重启后
/// 切到新库，那些编辑就「消失」了；只读回退同理防两库分叉。
#[derive(Default)]
pub struct WriteGate {
    pub frozen_for_restart: std::sync::atomic::AtomicBool,
    pub read_only: std::sync::atomic::AtomicBool,
}

/// 本地数据目录信息（启动时解析，设置页展示/更改）。
#[derive(Clone)]
pub struct DataDirInfo {
    pub current_dir: PathBuf,
    /// 桌面默认目录：用户目录下的 Migu（~/Migu）；移动端为沙盒 app_data_dir。
    pub default_dir: PathBuf,
    /// 旧默认目录（app_data_dir）：默认改 ~/Migu 前的数据在这里，
    /// 未迁移时继续用它，绝不静默搬家。
    pub legacy_default_dir: PathBuf,
    pub config_path: PathBuf,
    pub chosen: bool,
    /// 旧默认目录有库、~/Migu 无库、用户还没处理过：启动弹迁移提示。
    pub migration_pending: bool,
    /// 当前正用旧默认目录（待迁移或已拒绝迁移）。
    pub using_legacy_default: bool,
    pub warning: Option<String>,
    /// 自定义目录不可用回退默认位置：本次只读打开回退库，绝不往里写
    /// （写了就与自定义目录里的真数据分叉）。修好目录重启即恢复。
    pub read_only_fallback: bool,
    /// 一次性旧数据导入检测结果（见 legacy_import.rs）；移动端恒 None。
    pub legacy_db: Option<PathBuf>,
}

#[derive(Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
struct DataLocationConfig {
    data_dir: Option<String>,
    chosen: bool,
    /// 用户已选「暂不迁移」到 ~/Migu：继续用旧默认目录，不再反复弹，
    /// 设置 → 存储里仍可随时迁移。迁到默认位置后清掉。
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    home_migration_declined: bool,
}

fn read_location_config(path: &PathBuf) -> DataLocationConfig {
    std::fs::read_to_string(path)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

fn write_location_config(path: &PathBuf, cfg: &DataLocationConfig) -> CmdResult<()> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("创建配置目录失败：{e}"))?;
    }
    let tmp = path.with_extension("json.tmp");
    std::fs::write(&tmp, serde_json::to_string_pretty(cfg).unwrap_or_default())
        .map_err(|e| format!("写入数据位置配置失败：{e}"))?;
    std::fs::rename(&tmp, path).map_err(|e| format!("保存数据位置配置失败：{e}"))
}

/// 解析数据目录：配置文件在 app_config_dir（不在数据目录内，避免鸡生蛋）。
/// 自定义目录不可用时回退默认位置但只读打开（read_only_fallback）：
/// 能看不能写，绝不往回退库写新数据与自定义目录里的真数据分叉；
/// 修好/重选目录重启即恢复。~/Migu 有空/坏 migu.db 而旧默认目录有
/// 数据时，按旧库待迁移处理并明示，不让空壳把旧数据静默孤立。
pub fn resolve_data_dir(app: &AppHandle) -> Result<DataDirInfo, String> {
    let app_data_dir: PathBuf = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("app_data_dir: {e}"))?;
    let config_dir: PathBuf = app
        .path()
        .app_config_dir()
        .map_err(|e| format!("app_config_dir: {e}"))?;
    let config_path = config_dir.join("data-location.json");
    let cfg = read_location_config(&config_path);
    let home_dir = if cfg!(mobile) {
        None
    } else {
        app.path().home_dir().ok()
    };
    // ~/Migu 的库先校验再判定「已有库」：空文件/坏库/无工作区空壳
    // 不算，旧默认目录的数据照常走待迁移，不被空壳孤立。
    let home_db_state = home_dir
        .as_ref()
        .map(|h| db_file_state(&h.join("Migu").join(DB_FILE_NAME)));
    let home_db_usable = matches!(home_db_state, Some(DbFileState::Usable));
    let inputs = |custom_dir: Option<String>| DataDirInputs {
        mobile: cfg!(mobile),
        home_db_exists: home_db_usable,
        legacy_default_db_exists: app_data_dir.join(DB_FILE_NAME).is_file(),
        home_dir: home_dir.clone(),
        app_data_dir: app_data_dir.clone(),
        custom_dir,
        home_migration_declined: cfg.home_migration_declined,
    };
    let mut warning = None;
    let mut read_only_fallback = false;
    let mut resolved = resolve_data_dir_pure(&inputs(cfg.data_dir.clone()));
    if resolved.is_custom {
        // 目录能建出来还不够：库文件本身坏了/不可读同样算不可用，
        // 不能打开一个坏库或在旁边新建空库把真数据分叉掉。
        let custom_db = resolved.current_dir.join(DB_FILE_NAME);
        let unusable = match std::fs::create_dir_all(&resolved.current_dir) {
            Err(e) => Some(format!("{e}")),
            Ok(()) => match db_file_state(&custom_db) {
                DbFileState::Usable => None,
                // 配置里有自定义目录却没库/只有空壳：同样是异常（目录
                // 被移动/硬盘未挂载/库被删），不能在那里新建空库把真
                // 数据孤立掉，与坏库同走只读回退。
                DbFileState::Missing => {
                    Some("数据库不存在（migu.db 缺失）".into())
                }
                DbFileState::Empty => {
                    Some("数据库为空（migu.db 没有数据）".into())
                }
                DbFileState::Invalid(reason) => Some(format!("数据库{reason}")),
            },
        };
        if let Some(reason) = unusable {
            warning = Some(format!(
                "自定义数据目录 {} 不可用（{reason}）。本次以只读方式打开默认位置的数据，\
                 不能编辑，以免两处数据分叉；请修复该目录（接上移动硬盘/恢复权限）后重启，\
                 或在设置 → 存储里重新选择数据位置。",
                resolved.current_dir.display()
            ));
            read_only_fallback = true;
            resolved = resolve_data_dir_pure(&inputs(None));
        }
    }
    // ~/Migu 空/坏库 + 旧默认目录有数据：明示并走迁移提示（迁移时
    // set_data_location 会先把空/坏文件改名留底再落位，不直接覆盖）。
    if warning.is_none() && resolved.using_legacy_default {
        match &home_db_state {
            Some(DbFileState::Empty) => {
                warning = Some(
                    "默认位置 ~/Migu 里有一个空的 migu.db（没有数据），你的数据还在旧位置。\
                     迁移时会先把这个空文件改名留底，再把旧数据复制过去。"
                        .into(),
                );
            }
            Some(DbFileState::Invalid(reason)) => {
                warning = Some(format!(
                    "默认位置 ~/Migu 里的 migu.db 已损坏（{reason}），你的数据还在旧位置。\
                     迁移时会先把坏文件改名留底，再把旧数据复制过去。"
                ));
            }
            _ => {}
        }
    }
    // 最终落点就是 ~/Migu 而那里的库已损坏（且没有旧库可迁）：把坏
    // 文件改名留底再新建空库，应用至少能启动，坏文件不删可人工抢救。
    if !cfg!(mobile)
        && resolved.current_dir == resolved.default_dir
        && matches!(home_db_state, Some(DbFileState::Invalid(_)))
    {
        let bad = resolved.current_dir.join(DB_FILE_NAME);
        let kept = resolved
            .current_dir
            .join(format!("{DB_FILE_NAME}.broken-{}", now_ms()));
        if std::fs::rename(&bad, &kept).is_ok() {
            // -wal/-shm 一并改名留底：旧日志留在原地会污染随后新建的空库
            let stamp = kept
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_default();
            for suffix in ["-wal", "-shm"] {
                let from = resolved.current_dir.join(format!("{DB_FILE_NAME}{suffix}"));
                if from.exists() {
                    let _ = std::fs::rename(
                        &from,
                        resolved.current_dir.join(format!("{stamp}{suffix}")),
                    );
                }
            }
            let note = format!(
                "默认位置的 migu.db 已损坏，已改名保留为 {} 并新建空库；如需抢救旧数据请保留该文件。",
                kept.display()
            );
            warning = Some(match warning {
                Some(w) => format!("{w} {note}"),
                None => note,
            });
        }
    }
    // 一次性旧数据检测（桌面端）：旧目录有库则首次启动提供一键导入。
    // 旧默认目录的同级才是旧 identifier 目录，不能拿 ~/Migu 当基准。
    let legacy_db = if cfg!(mobile) {
        None
    } else {
        crate::legacy_import::detect_legacy_db(
            &app_data_dir,
            &config_dir,
            &resolved.current_dir,
        )
    };
    Ok(DataDirInfo {
        current_dir: resolved.current_dir,
        default_dir: resolved.default_dir,
        legacy_default_dir: app_data_dir,
        config_path,
        legacy_db,
        migration_pending: resolved.migration_pending,
        using_legacy_default: resolved.using_legacy_default,
        // 移动端沙盒目录由系统管理，不弹选择、不允许改
        chosen: cfg.chosen || cfg!(mobile),
        warning,
        read_only_fallback,
    })
}

/// 打开数据库并跑迁移。附件字节也在库内，迁移只需搬 migu.db。
/// 只读回退（自定义目录不可用）：回退库只读打开、不跑迁移不写一字；
/// 回退位置也没库时用内存空库顶着（不在回退位置新建空壳库文件），
/// 界面靠 warning 说明，写操作全被 WriteGate 拒绝。
pub fn open_db(info: &DataDirInfo) -> Result<Connection, String> {
    let db_path = info.current_dir.join(DB_FILE_NAME);
    if info.read_only_fallback {
        if db_path.is_file()
            && matches!(
                db_file_state(&db_path),
                DbFileState::Usable | DbFileState::Empty
            )
        {
            let conn = Connection::open_with_flags(
                &db_path,
                rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
            )
            .map_err(|e| format!("只读打开回退数据库失败：{e}"))?;
            let _ = conn.execute_batch("PRAGMA query_only = ON; PRAGMA busy_timeout = 5000;");
            return Ok(conn);
        }
        let conn =
            Connection::open_in_memory().map_err(|e| format!("open sqlite: {e}"))?;
        crate::store_core::migrate(&conn)?;
        return Ok(conn);
    }
    std::fs::create_dir_all(&info.current_dir)
        .map_err(|e| format!("创建数据目录失败：{e}"))?;
    open_db_at(&db_path)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DataLocationOut {
    pub current_dir: String,
    pub default_dir: String,
    pub db_path: String,
    pub db_size_bytes: i64,
    pub is_custom: bool,
    pub chosen: bool,
    pub mobile: bool,
    pub default_db_exists: bool,
    /// 旧默认目录（app_data_dir），迁移提示文案用。
    pub legacy_default_dir: String,
    /// 旧数据待迁移到 ~/Migu 且用户未处理：启动弹窗提示。
    pub migration_pending: bool,
    /// 当前正用旧默认目录（待迁移或已拒绝，设置里可迁）。
    pub using_legacy_default: bool,
    pub warning: Option<String>,
    /// 自定义目录不可用回退：本次只读，不能编辑（见 resolve_data_dir）。
    pub read_only: bool,
    /// 数据位置已更改、写入已冻结，必须重启生效。
    pub restart_pending: bool,
    /// 检测到的旧版数据库路径（一次性导入用，见 legacy_import.rs）。
    pub legacy_db_path: Option<String>,
    /// 旧库存在且新库尚无页面时可一键导入（防覆盖已有新数据）。
    pub legacy_import_available: bool,
}

/// 新库是否已有页面（有则拒绝覆盖导入，旧数据仍原样保留在旧目录）。
fn current_db_has_pages(state: &State<'_, DbState>) -> bool {
    match lock(state) {
        Ok(conn) => conn
            .query_row("SELECT count(*) FROM pages", [], |r| r.get::<_, i64>(0))
            .map(|n| n > 0)
            .unwrap_or(true),
        Err(_) => true,
    }
}

#[tauri::command]
pub fn get_data_location(state: State<'_, DbState>) -> DataLocationOut {
    let info = &state.1;
    let db_path = info.current_dir.join(DB_FILE_NAME);
    DataLocationOut {
        db_size_bytes: std::fs::metadata(&db_path).map(|m| m.len() as i64).unwrap_or(0),
        current_dir: info.current_dir.to_string_lossy().into_owned(),
        default_dir: info.default_dir.to_string_lossy().into_owned(),
        db_path: db_path.to_string_lossy().into_owned(),
        // 旧默认目录不算自定义（是改默认前的老位置，单独标记）
        is_custom: info.current_dir != info.default_dir && !info.using_legacy_default,
        chosen: info.chosen,
        mobile: cfg!(mobile),
        default_db_exists: info.default_dir.join(DB_FILE_NAME).exists(),
        legacy_default_dir: info.legacy_default_dir.to_string_lossy().into_owned(),
        migration_pending: info.migration_pending,
        using_legacy_default: info.using_legacy_default,
        warning: info.warning.clone(),
        read_only: state
            .2
            .read_only
            .load(std::sync::atomic::Ordering::SeqCst),
        restart_pending: state
            .2
            .frozen_for_restart
            .load(std::sync::atomic::Ordering::SeqCst),
        legacy_db_path: info
            .legacy_db
            .as_ref()
            .map(|p| p.to_string_lossy().into_owned()),
        legacy_import_available: info.legacy_db.is_some()
            && !cfg!(mobile)
            && !current_db_has_pages(&state),
    }
}

/// 一键导入旧版数据：把旧库复制为当前目录的 migu.db 并切换连接，
/// 旧目录原样保留不删。新库已有页面时拒绝（防覆盖），失败回滚原库。
#[tauri::command]
pub fn import_legacy_data(state: State<'_, DbState>) -> CmdResult<()> {
    if cfg!(mobile) {
        return Err("移动端读不到旧版数据，请在旧版导出 ZIP 后到新版导入。".into());
    }
    // 冻结待重启/只读回退期不许整库替换（会与待生效的新位置打架）
    let _gate = lock_write(&state)?;
    drop(_gate);
    let info = &state.1;
    let legacy = info
        .legacy_db
        .clone()
        .ok_or_else(|| "没有检测到旧版数据".to_string())?;
    if current_db_has_pages(&state) {
        return Err(
            "新版里已有页面，为防覆盖不能整库导入；旧数据仍保留在旧目录，可在旧版导出 ZIP 后到新版导入合并。"
                .into(),
        );
    }
    let tmp = info.current_dir.join(format!("{DB_FILE_NAME}.importing"));
    crate::legacy_import::copy_legacy_db(&legacy, &tmp)?;
    let db_path = info.current_dir.join(DB_FILE_NAME);
    let backup = info.current_dir.join(format!("{DB_FILE_NAME}.pre-import"));
    let mut conn = lock(&state)?;
    // 复制期间另一路迁移可能已冻结：持锁后再查门禁，不许整库替换
    if let Err(e) = check_write_gate(&state.2) {
        let _ = std::fs::remove_file(&tmp);
        return Err(e);
    }
    let _ = conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);");
    // 先关当前连接再换文件（Windows 上开着的文件不能改名覆盖）
    let old = std::mem::replace(
        &mut *conn,
        Connection::open_in_memory().map_err(|e| e.to_string())?,
    );
    drop(old);
    let _ = std::fs::remove_file(info.current_dir.join(format!("{DB_FILE_NAME}-wal")));
    let _ = std::fs::remove_file(info.current_dir.join(format!("{DB_FILE_NAME}-shm")));
    let _ = std::fs::remove_file(&backup);
    let had_db = db_path.exists();
    if had_db {
        if let Err(e) = std::fs::rename(&db_path, &backup) {
            *conn = open_db_at(&db_path)?;
            return Err(format!("导入落位失败：{e}"));
        }
    }
    if let Err(e) = std::fs::rename(&tmp, &db_path) {
        if had_db {
            let _ = std::fs::rename(&backup, &db_path);
        }
        *conn = open_db_at(&db_path)?;
        return Err(format!("导入落位失败：{e}"));
    }
    match open_db_at(&db_path) {
        Ok(new_conn) => {
            *conn = new_conn;
            let _ = std::fs::remove_file(&backup);
        }
        Err(e) => {
            let _ = std::fs::remove_file(&db_path);
            if had_db {
                let _ = std::fs::rename(&backup, &db_path);
            }
            *conn = open_db_at(&db_path)?;
            return Err(format!("导入后打开数据库失败，已回滚：{e}"));
        }
    }
    drop(conn);
    // 导入完成即视为已选定数据位置，不再弹首次选择
    let mut cfg = read_location_config(&info.config_path);
    cfg.chosen = true;
    write_location_config(&info.config_path, &cfg)
}

/// 首次使用确认用默认位置（或老用户升级静默标记），之后不再弹选择。
#[tauri::command]
pub fn confirm_default_data_location(state: State<'_, DbState>) -> CmdResult<()> {
    let info = &state.1;
    let mut cfg = read_location_config(&info.config_path);
    cfg.chosen = true;
    write_location_config(&info.config_path, &cfg)
}

/// 旧数据迁移提示选「暂不迁移」：记住已拒绝，继续用旧默认目录，
/// 不再反复弹；设置 → 存储里仍可迁移到 ~/Migu。
#[tauri::command]
pub fn decline_home_migration(state: State<'_, DbState>) -> CmdResult<()> {
    let info = &state.1;
    let mut cfg = read_location_config(&info.config_path);
    cfg.home_migration_declined = true;
    cfg.chosen = true;
    write_location_config(&info.config_path, &cfg)
}

fn verify_db_file(path: &PathBuf) -> CmdResult<()> {
    match db_file_state(path) {
        DbFileState::Usable | DbFileState::Empty => {}
        DbFileState::Missing => return Err("目标目录里没有 migu.db".into()),
        DbFileState::Invalid(reason) => {
            return Err(format!("目标数据库不可用：{reason}"));
        }
    }
    // 带 WAL 的库只读打开可能缺 -shm 读不了：读写打开先 checkpoint
    // 并回主库再做完整性校验（这份库马上要成为当前库，合并无副作用）。
    let wal = path.with_file_name(format!("{DB_FILE_NAME}-wal"));
    let conn = if std::fs::metadata(&wal).map(|m| m.len() > 0).unwrap_or(false) {
        let conn = Connection::open(path)
            .map_err(|e| format!("目标数据库打不开：{e}"))?;
        conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);")
            .map_err(|e| format!("合并目标数据库日志失败：{e}"))?;
        conn
    } else {
        Connection::open_with_flags(path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)
            .map_err(|e| format!("目标数据库打不开：{e}"))?
    };
    let integrity: String = conn
        .query_row("PRAGMA integrity_check", [], |r| r.get(0))
        .map_err(|e| format!("目标数据库校验失败：{e}"))?;
    if integrity != "ok" {
        return Err(format!("目标数据库完整性校验未通过：{integrity}"));
    }
    let has_ws: i64 = conn
        .query_row(
            "SELECT count(*) FROM sqlite_master WHERE type='table' AND name='workspaces'",
            [],
            |r| r.get(0),
        )
        .map_err(|e| e.to_string())?;
    if has_ws == 0 {
        return Err("目标目录里的 migu.db 不是迷谷数据库（缺 workspaces 表）".into());
    }
    Ok(())
}

/// 更改本地数据位置。mode=migrate 把当前库快照到目标（目标已有可用库
/// 则拒绝防覆盖；空/坏文件改名留底后落位）；mode=adopt 指向目标已有库
/// （校验通过才切换）。全程持 DB 锁：快照用 VACUUM INTO（一致性副本，
/// 含 WAL 里未合并的数据），不再 checkpoint 后放锁复制——放锁后继续
/// 编辑写进旧库、重启切新库即消失。成功写配置后立刻冻结全部写入，
/// 必须重启生效，重启前编辑会被明确拒绝而不是悄悄丢失。
/// 原目录数据保留不删，可随时切回。
#[tauri::command]
pub fn set_data_location(
    state: State<'_, DbState>,
    path: String,
    mode: String,
) -> CmdResult<()> {
    if cfg!(mobile) {
        return Err("移动端数据目录由系统沙盒管理，不能更改；请用导出/同步迁移数据。".into());
    }
    use std::sync::atomic::Ordering;
    if state.2.frozen_for_restart.load(Ordering::SeqCst) {
        return Err("数据位置已更改并等待重启生效，请先重启应用再做其他更改。".into());
    }
    // 只读回退期禁用 migrate：当前打开的是回退库（甚至内存空库），
    // 把它的快照迁走并改指针会丢掉自定义目录里的真数据。只许 adopt
    // 指向已有库（修好的自定义目录/默认位置已有库），或修复后重启。
    let check_read_only_migrate = |state: &State<'_, DbState>| -> CmdResult<()> {
        if mode == "migrate" && state.2.read_only.load(Ordering::SeqCst) {
            return Err(
                "当前为只读模式（自定义数据目录不可用），不能迁移数据，以免覆盖自定义目录里的真数据；请修复该目录后重启，或选择「指向已有数据目录」。"
                    .into(),
            );
        }
        Ok(())
    };
    check_read_only_migrate(&state)?;
    let info = &state.1;
    let target = PathBuf::from(path.trim());
    if !target.is_absolute() {
        return Err("请选择绝对路径目录".into());
    }
    if target == info.current_dir && !info.read_only_fallback {
        return Err("这已经是当前数据目录".into());
    }
    std::fs::create_dir_all(&target).map_err(|e| format!("目标目录不可用：{e}"))?;
    // 可写探针
    let probe = target.join(".migu-write-probe");
    std::fs::write(&probe, b"ok").map_err(|e| format!("目标目录不可写：{e}"))?;
    let _ = std::fs::remove_file(&probe);
    let target_db = target.join(DB_FILE_NAME);
    // 持锁完成快照/校验/落位/写配置/冻结，中间不放锁、不留写窗口。
    let conn = lock(&state)?;
    // 抢锁后再查一遍：堵在锁上期间另一路迁移可能已完成并冻结，
    // 不能再改一次指针覆盖它（与 lock_write 同一竞态）。
    if state.2.frozen_for_restart.load(Ordering::SeqCst) {
        return Err("数据位置已更改并等待重启生效，请先重启应用再做其他更改。".into());
    }
    check_read_only_migrate(&state)?;
    match mode.as_str() {
        "migrate" => {
            match db_file_state(&target_db) {
                DbFileState::Usable => {
                    return Err(
                        "目标目录已有 migu.db。为防覆盖已拒绝迁移；想用那份数据请选「指向已有数据目录」，想迁移请换空目录。"
                            .into(),
                    );
                }
                DbFileState::Empty | DbFileState::Invalid(_) => {
                    // 空壳/坏文件改名留底（含 -wal/-shm，防旧日志污染新库）
                    let stamp = now_ms();
                    for suffix in ["", "-wal", "-shm"] {
                        let from = target.join(format!("{DB_FILE_NAME}{suffix}"));
                        if from.exists() {
                            let kept =
                                target.join(format!("{DB_FILE_NAME}.replaced-{stamp}{suffix}"));
                            std::fs::rename(&from, &kept).map_err(|e| {
                                format!("目标目录旧文件改名留底失败：{e}")
                            })?;
                        }
                    }
                }
                DbFileState::Missing => {}
            }
            let tmp = target.join(format!("{DB_FILE_NAME}.migrating"));
            let _ = std::fs::remove_file(&tmp);
            // VACUUM INTO 生成含 WAL 的一致性快照；路径单引号转义。
            let escaped = tmp.to_string_lossy().replace('\'', "''");
            conn.execute_batch(&format!("VACUUM INTO '{escaped}';"))
                .map_err(|e| format!("复制数据库失败：{e}"))?;
            if let Err(e) = verify_db_file(&tmp) {
                let _ = std::fs::remove_file(&tmp);
                return Err(format!("迁移副本校验未通过，已放弃切换：{e}"));
            }
            std::fs::rename(&tmp, &target_db)
                .map_err(|e| format!("迁移落位失败：{e}"))?;
        }
        "adopt" => {
            if !target_db.exists() {
                return Err("目标目录里没有 migu.db，不是已有数据目录".into());
            }
            verify_db_file(&target_db)?;
        }
        _ => return Err(format!("未知模式：{mode}")),
    }
    let cfg = DataLocationConfig {
        data_dir: if target == info.default_dir {
            None
        } else {
            Some(target.to_string_lossy().into_owned())
        },
        chosen: true,
        // 迁到默认位置（~/Migu）即处理完迁移提示；迁去别处保留原标记
        home_migration_declined: target != info.default_dir
            && read_location_config(&info.config_path).home_migration_declined,
    };
    write_location_config(&info.config_path, &cfg)?;
    // 配置已落盘、重启即切新库：冻结写入，重启前的编辑明确拒绝。
    state.2.frozen_for_restart.store(true, Ordering::SeqCst);
    drop(conn);
    Ok(())
}

/// 导出保存：前端先弹系统保存对话框（plugin-dialog save）拿到用户
/// 选的路径，再把字节以 raw body 传进来、路径放请求头（百分号编码，
/// 中文路径不走 header 原文）。这里只做合理边界校验后写文件：
/// 绝对路径、导出类扩展名、父目录存在、非系统目录；正常保存路径全放行。
#[tauri::command]
pub fn save_export_file(request: tauri::ipc::Request<'_>) -> CmdResult<String> {
    let encoded = request
        .headers()
        .get("x-migu-save-path")
        .and_then(|v| v.to_str().ok())
        .ok_or_else(|| "缺少保存路径".to_string())?;
    let path = PathBuf::from(percent_decode(encoded)?);
    validate_export_path(&path)?;
    let bytes: &[u8] = match request.body() {
        tauri::ipc::InvokeBody::Raw(b) => b,
        _ => return Err("导出内容为空".into()),
    };
    std::fs::write(&path, bytes).map_err(|e| format!("保存失败：{e}"))?;
    Ok(path.to_string_lossy().into_owned())
}

fn percent_decode(s: &str) -> CmdResult<String> {
    let raw = s.as_bytes();
    let mut out: Vec<u8> = Vec::with_capacity(raw.len());
    let mut i = 0;
    while i < raw.len() {
        if raw[i] == b'%' && i + 2 < raw.len() {
            let hex = std::str::from_utf8(&raw[i + 1..i + 3]).unwrap_or("");
            match u8::from_str_radix(hex, 16) {
                Ok(b) => {
                    out.push(b);
                    i += 3;
                    continue;
                }
                Err(_) => return Err("保存路径编码无效".into()),
            }
        }
        out.push(raw[i]);
        i += 1;
    }
    String::from_utf8(out).map_err(|_| "保存路径编码无效".to_string())
}

/// 导出保存路径边界：只拦明显不该写的地方，不替用户做主。
pub fn validate_export_path(path: &std::path::Path) -> CmdResult<()> {
    if !path.is_absolute() {
        return Err("保存路径必须是绝对路径".into());
    }
    let name = path
        .file_name()
        .and_then(|n| n.to_str())
        .filter(|n| !n.trim().is_empty())
        .ok_or_else(|| "保存文件名为空".to_string())?;
    let ext = name
        .rsplit_once('.')
        .map(|(_, e)| e.to_ascii_lowercase())
        .unwrap_or_default();
    if !matches!(
        ext.as_str(),
        "md" | "markdown" | "html" | "htm" | "zip" | "png" | "txt"
    ) {
        return Err(format!("不支持导出为 .{ext} 文件"));
    }
    let parent = path.parent().ok_or_else(|| "保存路径无效".to_string())?;
    if !parent.is_dir() {
        return Err("保存目录不存在".into());
    }
    // 系统目录不写（用户目录、桌面、文档、下载、外置盘等全放行）
    let lower = path.to_string_lossy().to_ascii_lowercase().replace('\\', "/");
    for sys in [
        "/system/", "/usr/", "/bin/", "/sbin/", "/etc/", "/private/etc/",
        "c:/windows/", "c:/program files/", "c:/program files (x86)/",
    ] {
        if lower.starts_with(sys) {
            return Err("不能保存到系统目录，请换个位置".into());
        }
    }
    Ok(())
}

#[tauri::command]
pub fn restart_app(app: AppHandle) {
    app.restart();
}

fn lock<'a>(state: &'a State<'_, DbState>) -> CmdResult<std::sync::MutexGuard<'a, Connection>> {
    state.0.lock().map_err(|_| "db lock poisoned".to_string())
}

/// 写门禁检查（冻结待重启 / 只读回退）。调用方必须已持有 DB 锁，
/// 或只作快速预检——预检通过不算数，最终以持锁后的检查为准。
fn check_write_gate(gate: &WriteGate) -> CmdResult<()> {
    use std::sync::atomic::Ordering;
    if gate.frozen_for_restart.load(Ordering::SeqCst) {
        return Err(
            "数据位置已更改，正在等待重启生效；为防重启后编辑丢失，重启前不能再修改数据，请立即重启应用。"
                .into(),
        );
    }
    if gate.read_only.load(Ordering::SeqCst) {
        return Err(
            "自定义数据目录不可用，本次为只读模式，不能修改数据；请修复该目录后重启，或在设置 → 存储里指向已有数据目录。"
                .into(),
        );
    }
    Ok(())
}

/// 写命令专用锁：迁移待重启冻结期 / 只读回退期一律拒绝写入并说明，
/// 防止编辑写进旧库（重启后消失）或回退库（与真数据分叉）。
/// 必须先抢锁再查门禁：迁移全程持锁并在锁内冻结，若先查门禁再抢锁，
/// 写命令会在迁移期间堵在锁上、迁移完成放锁后照样写进旧库。
fn lock_write<'a>(
    state: &'a State<'_, DbState>,
) -> CmdResult<std::sync::MutexGuard<'a, Connection>> {
    let conn = lock(state)?;
    check_write_gate(&state.2)?;
    Ok(conn)
}

#[tauri::command]
pub fn get_workspace(state: State<'_, DbState>) -> CmdResult<Option<Workspace>> {
    let conn = lock(&state)?;
    conn.query_row("SELECT * FROM workspaces LIMIT 1", [], row_to_workspace)
        .optional()
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn create_workspace(state: State<'_, DbState>, name: String) -> CmdResult<Workspace> {
    let conn = lock_write(&state)?;
    let now = now_ms();
    let ws = Workspace {
        id: uuid::Uuid::new_v4().to_string(),
        name,
        created_at: now,
        updated_at: now,
        sync_state: "local".to_string(),
        server_url: None,
    };
    conn.execute(
        "INSERT INTO workspaces (id, name, created_at, updated_at, sync_state, server_url)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        params![ws.id, ws.name, ws.created_at, ws.updated_at, ws.sync_state, ws.server_url],
    )
    .map_err(|e| e.to_string())?;
    Ok(ws)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspacePatch {
    pub name: Option<String>,
    pub sync_state: Option<String>,
    pub server_url: Option<Option<String>>,
}

#[tauri::command]
pub fn update_workspace(state: State<'_, DbState>, patch: WorkspacePatch) -> CmdResult<()> {
    let conn = lock_write(&state)?;
    let ws: Option<Workspace> = conn
        .query_row("SELECT * FROM workspaces LIMIT 1", [], row_to_workspace)
        .optional()
        .map_err(|e| e.to_string())?;
    let Some(mut ws) = ws else { return Ok(()) };
    if let Some(name) = patch.name {
        ws.name = name;
    }
    if let Some(sync_state) = patch.sync_state {
        ws.sync_state = sync_state;
    }
    if let Some(server_url) = patch.server_url {
        ws.server_url = server_url;
    }
    conn.execute(
        "UPDATE workspaces SET name = ?1, sync_state = ?2, server_url = ?3, updated_at = ?4
         WHERE id = ?5",
        params![ws.name, ws.sync_state, ws.server_url, now_ms(), ws.id],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
pub fn list_pages(state: State<'_, DbState>, workspace_id: String) -> CmdResult<Vec<PageMeta>> {
    let conn = lock(&state)?;
    let mut stmt = conn
        .prepare("SELECT * FROM pages WHERE workspace_id = ?1")
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map(params![workspace_id], row_to_page)
        .map_err(|e| e.to_string())?;
    let mut pages = Vec::new();
    for row in rows {
        pages.push(row.map_err(|e| e.to_string())?);
    }
    Ok(pages)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreatePageInput {
    pub workspace_id: String,
    pub parent_id: Option<String>,
    pub title: Option<String>,
    pub kind: Option<String>,
}

#[tauri::command]
pub fn create_page(state: State<'_, DbState>, input: CreatePageInput) -> CmdResult<PageMeta> {
    let conn = lock_write(&state)?;
    let max_order: Option<f64> = conn
        .query_row(
            "SELECT MAX(sort_order) FROM pages
             WHERE workspace_id = ?1 AND parent_id IS ?2 AND deleted_at IS NULL",
            params![input.workspace_id, input.parent_id],
            |r| r.get(0),
        )
        .map_err(|e| e.to_string())?;
    let now = now_ms();
    let page = PageMeta {
        id: uuid::Uuid::new_v4().to_string(),
        workspace_id: input.workspace_id,
        parent_id: input.parent_id,
        kind: input.kind.unwrap_or_else(|| "page".to_string()),
        database_id: None,
        title: input.title.unwrap_or_default(),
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
    conn.execute(
        "INSERT INTO pages (id, workspace_id, parent_id, kind, database_id, title,
                            icon, cover, tags_json, sort_order, created_at,
                            updated_at, deleted_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)",
        params![
            page.id,
            page.workspace_id,
            page.parent_id,
            page.kind,
            page.database_id,
            page.title,
            page.icon,
            page.cover,
            serde_json::to_string(&page.tags).unwrap_or_else(|_| "[]".to_string()),
            page.sort_order,
            page.created_at,
            page.updated_at,
            page.deleted_at
        ],
    )
    .map_err(|e| e.to_string())?;
    if page.kind == "database" {
        conn.execute(
            "INSERT INTO databases (page_id, def_json) VALUES (?1, ?2)",
            params![page.id, default_database_def(&page.id).to_string()],
        )
        .map_err(|e| e.to_string())?;
    }
    Ok(page)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PagePatch {
    pub title: Option<String>,
    pub icon: Option<Option<String>>,
    pub cover: Option<Option<String>>,
    pub tags: Option<Vec<String>>,
    pub source_url: Option<Option<String>>,
    pub snapshot_attachment_id: Option<Option<String>>,
    pub pdf_attachment_id: Option<Option<String>>,
    pub pdf_page_count: Option<Option<i64>>,
    pub parent_id: Option<Option<String>>,
    pub sort_order: Option<f64>,
    pub deleted_at: Option<Option<i64>>,
}

#[tauri::command]
pub fn update_page(state: State<'_, DbState>, id: String, patch: PagePatch) -> CmdResult<()> {
    let conn = lock_write(&state)?;
    let page: Option<PageMeta> = conn
        .query_row("SELECT * FROM pages WHERE id = ?1", params![id], row_to_page)
        .optional()
        .map_err(|e| e.to_string())?;
    let Some(mut page) = page else { return Ok(()) };
    if let Some(title) = patch.title {
        page.title = title;
    }
    if let Some(icon) = patch.icon {
        page.icon = icon;
    }
    if let Some(cover) = patch.cover {
        page.cover = cover;
    }
    if let Some(tags) = patch.tags {
        page.tags = tags;
    }
    if let Some(source_url) = patch.source_url {
        page.source_url = source_url;
    }
    if let Some(snapshot_attachment_id) = patch.snapshot_attachment_id {
        page.snapshot_attachment_id = snapshot_attachment_id;
    }
    if let Some(pdf_attachment_id) = patch.pdf_attachment_id {
        page.pdf_attachment_id = pdf_attachment_id;
    }
    if let Some(pdf_page_count) = patch.pdf_page_count {
        page.pdf_page_count = pdf_page_count;
    }
    if let Some(parent_id) = patch.parent_id {
        page.parent_id = parent_id;
    }
    if let Some(sort_order) = patch.sort_order {
        page.sort_order = sort_order;
    }
    if let Some(deleted_at) = patch.deleted_at {
        page.deleted_at = deleted_at;
    }
    conn.execute(
        "UPDATE pages SET title = ?1, icon = ?2, cover = ?3, tags_json = ?4,
                          parent_id = ?5, sort_order = ?6, deleted_at = ?7,
                          updated_at = ?8, source_url = ?9,
                          snapshot_attachment_id = ?10,
                          pdf_attachment_id = ?11, pdf_page_count = ?12
         WHERE id = ?13",
        params![
            page.title,
            page.icon,
            page.cover,
            serde_json::to_string(&page.tags).unwrap_or_else(|_| "[]".to_string()),
            page.parent_id,
            page.sort_order,
            page.deleted_at,
            now_ms(),
            page.source_url,
            page.snapshot_attachment_id,
            page.pdf_attachment_id,
            page.pdf_page_count,
            page.id
        ],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
pub fn purge_page(state: State<'_, DbState>, id: String) -> CmdResult<()> {
    let mut conn = lock_write(&state)?;
    let tx = conn.transaction().map_err(|e| e.to_string())?;
    purge_page_tx(&tx, &id)?;
    tx.commit().map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
pub fn get_page_doc(state: State<'_, DbState>, page_id: String) -> CmdResult<Option<PageDoc>> {
    let conn = lock(&state)?;
    let row: Option<(String, Option<String>, i64)> = conn
        .query_row(
            "SELECT content_json, yjs_state, updated_at FROM page_docs WHERE page_id = ?1",
            params![page_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    match row {
        None => Ok(None),
        Some((content_json, yjs_state, updated_at)) => Ok(Some(PageDoc {
            page_id,
            content: serde_json::from_str(&content_json).unwrap_or(serde_json::Value::Null),
            yjs_state,
            updated_at,
        })),
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Backlink {
    pub page_id: String,
    pub title: String,
    pub icon: Option<String>,
    pub snippet: String,
    pub updated_at: i64,
}

#[tauri::command]
pub fn get_backlinks(state: State<'_, DbState>, page_id: String) -> CmdResult<Vec<Backlink>> {
    let conn = lock(&state)?;
    let target_title: String = conn
        .query_row(
            "SELECT title FROM pages WHERE id = ?1",
            params![page_id],
            |r| r.get(0),
        )
        .optional()
        .map_err(|e| e.to_string())?
        .unwrap_or_default();
    let target_title = if target_title.is_empty() {
        "无标题".to_string()
    } else {
        target_title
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
    let mut out = Vec::new();
    for row in rows {
        let (id, title, icon, context, updated_at) = row.map_err(|e| e.to_string())?;
        if !seen.insert(id.clone()) {
            continue;
        }
        out.push(Backlink {
            page_id: id,
            title,
            icon,
            snippet: context.replace('\u{1}', &target_title),
            updated_at,
        });
    }
    Ok(out)
}

fn persist_doc_tx(
    tx: &rusqlite::Transaction,
    page_id: &str,
    content: &serde_json::Value,
    yjs_state: &Option<String>,
    updated_at: i64,
) -> CmdResult<()> {
    let content_json = serde_json::to_string(content).map_err(|e| e.to_string())?;
    let links = extract_links(content);
    tx.execute(
        "INSERT INTO page_docs (page_id, content_json, yjs_state, updated_at)
         VALUES (?1, ?2, ?3, ?4)
         ON CONFLICT(page_id) DO UPDATE SET
             content_json = excluded.content_json,
             yjs_state = excluded.yjs_state,
             updated_at = excluded.updated_at",
        params![page_id, content_json, yjs_state, updated_at],
    )
    .map_err(|e| e.to_string())?;
    tx.execute(
        "DELETE FROM page_links WHERE source_id = ?1",
        params![page_id],
    )
    .map_err(|e| e.to_string())?;
    for (target_id, context) in links {
        tx.execute(
            "INSERT OR IGNORE INTO page_links (source_id, target_id, context)
             VALUES (?1, ?2, ?3)",
            params![page_id, target_id, context],
        )
        .map_err(|e| e.to_string())?;
    }
    // M1c 节流快照（与 IndexedDB 实现同规则）
    maybe_snapshot(tx, page_id, content)?;
    Ok(())
}

#[tauri::command]
pub fn save_page_doc(state: State<'_, DbState>, doc: PageDoc) -> CmdResult<()> {
    let mut conn = lock_write(&state)?;
    let tx = conn.transaction().map_err(|e| e.to_string())?;
    persist_doc_tx(&tx, &doc.page_id, &doc.content, &doc.yjs_state, doc.updated_at)?;
    tx.commit().map_err(|e| e.to_string())?;
    Ok(())
}

/// 块级增量保存（性能优化二期 §1.1 期 B）：只传变更块，本地应用。
/// 返回 false = 基线冲突（有 deletes 且基线已变），TS 侧退整页保存；
/// 真错误走 Err，不与冲突混淆。
#[tauri::command]
pub fn save_page_doc_delta(
    state: State<'_, DbState>,
    page_id: String,
    delta: serde_json::Value,
    updated_at: i64,
) -> CmdResult<bool> {
    let mut conn = lock_write(&state)?;
    let row: Option<(String, Option<String>, i64)> = conn
        .query_row(
            "SELECT content_json, yjs_state, updated_at FROM page_docs
             WHERE page_id = ?1",
            params![page_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    let Some((content_json, yjs_state, current_updated_at)) = row else {
        return Ok(false);
    };
    let content: serde_json::Value =
        serde_json::from_str(&content_json).unwrap_or(serde_json::json!([]));
    let base_updated_at = delta
        .get("baseUpdatedAt")
        .and_then(|v| v.as_i64())
        .unwrap_or(-1);
    let Some(next) = apply_block_delta(
        &content,
        &delta,
        base_updated_at == current_updated_at,
    ) else {
        return Ok(false);
    };
    let tx = conn.transaction().map_err(|e| e.to_string())?;
    persist_doc_tx(&tx, &page_id, &next, &yjs_state, updated_at)?;
    tx.commit().map_err(|e| e.to_string())?;
    Ok(true)
}

/* ---------- 本地搜索（FTS5 预分词镜像） ---------- */

/// TS 侧算好的单页索引记录（分词/拼音双端共用 search/core 规则）。
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchIndexRecord {
    pub page_id: String,
    pub title: String,
    pub icon: Option<String>,
    pub body_text: String,
    pub title_pinyin: String,
    pub title_initials: String,
    pub body_initials: String,
    /// 预分词文本（空格分隔、保留词频），写 FTS5 unicode61 表
    pub segmented_title: String,
    pub segmented_body: String,
    pub updated_at: i64,
}

#[tauri::command]
pub fn index_page(state: State<'_, DbState>, record: SearchIndexRecord) -> CmdResult<()> {
    let mut conn = lock_write(&state)?;
    let tx = conn.transaction().map_err(|e| e.to_string())?;
    tx.execute(
        "INSERT INTO search_meta (page_id, title, icon, body_text, title_pinyin,
                                  title_initials, body_initials, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
         ON CONFLICT(page_id) DO UPDATE SET
             title = excluded.title, icon = excluded.icon,
             body_text = excluded.body_text, title_pinyin = excluded.title_pinyin,
             title_initials = excluded.title_initials,
             body_initials = excluded.body_initials,
             updated_at = excluded.updated_at",
        params![
            record.page_id,
            record.title,
            record.icon,
            record.body_text,
            record.title_pinyin,
            record.title_initials,
            record.body_initials,
            record.updated_at
        ],
    )
    .map_err(|e| e.to_string())?;
    tx.execute(
        "DELETE FROM pages_fts WHERE page_id = ?1",
        params![record.page_id],
    )
    .map_err(|e| e.to_string())?;
    tx.execute(
        "INSERT INTO pages_fts (page_id, title, body) VALUES (?1, ?2, ?3)",
        params![record.page_id, record.segmented_title, record.segmented_body],
    )
    .map_err(|e| e.to_string())?;
    tx.commit().map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
pub fn remove_page_index(state: State<'_, DbState>, page_id: String) -> CmdResult<()> {
    let mut conn = lock_write(&state)?;
    let tx = conn.transaction().map_err(|e| e.to_string())?;
    tx.execute("DELETE FROM pages_fts WHERE page_id = ?1", params![page_id])
        .map_err(|e| e.to_string())?;
    tx.execute("DELETE FROM search_meta WHERE page_id = ?1", params![page_id])
        .map_err(|e| e.to_string())?;
    tx.commit().map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
pub fn search_index_count(state: State<'_, DbState>) -> CmdResult<i64> {
    let conn = lock(&state)?;
    conn.query_row("SELECT COUNT(*) FROM search_meta", [], |r| r.get(0))
        .map_err(|e| e.to_string())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchInput {
    pub terms: Vec<String>,
    pub prefix_terms: Vec<String>,
    pub phrases: Vec<String>,
    pub pinyin: Option<String>,
    pub limit: i64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchRow {
    pub page_id: String,
    pub title: String,
    pub icon: Option<String>,
    pub score: f64,
    pub body_text: String,
}

/// FTS MATCH（bm25 标题列权重 10）+ 短语/拼音加分，与 Web 端同一套权重口径。
#[tauri::command]
pub fn search_pages(state: State<'_, DbState>, input: SearchInput) -> CmdResult<Vec<SearchRow>> {
    let conn = lock(&state)?;
    let mut scores: std::collections::HashMap<String, f64> = std::collections::HashMap::new();

    let mut match_parts: Vec<String> = Vec::new();
    for term in &input.terms {
        match_parts.push(format!("\"{}\"", term.replace('"', "")));
    }
    for prefix in &input.prefix_terms {
        match_parts.push(format!("\"{}\"*", prefix.replace('"', "")));
    }
    if !match_parts.is_empty() {
        let match_expr = match_parts.join(" OR ");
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
            // bm25 越小越相关（负值），取负作正分
            *scores.entry(page_id).or_insert(0.0) += -rank;
        }
    }

    // 短语/拼音加分：扫 search_meta（标题权重远高于正文，与 Web bonusScore 一致）
    let mut stmt = conn
        .prepare(
            "SELECT page_id, title, body_text, title_pinyin, title_initials,
                    body_initials FROM search_meta",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, String>(3)?,
                r.get::<_, String>(4)?,
                r.get::<_, String>(5)?,
            ))
        })
        .map_err(|e| e.to_string())?;
    for row in rows {
        let (page_id, title, body, t_py, t_init, b_init) =
            row.map_err(|e| e.to_string())?;
        let mut bonus = 0.0;
        let title_l = title.to_lowercase();
        let body_l = body.to_lowercase();
        for phrase in &input.phrases {
            if title_l.contains(phrase.as_str()) {
                bonus += 30.0;
            } else if body_l.contains(phrase.as_str()) {
                bonus += 10.0;
            }
        }
        if let Some(py) = &input.pinyin {
            if t_py.contains(py.as_str()) {
                bonus += 50.0;
            } else if t_init.contains(py.as_str()) {
                bonus += 45.0;
            } else if b_init.contains(py.as_str()) {
                bonus += 6.0;
            }
        }
        if bonus > 0.0 {
            *scores.entry(page_id).or_insert(0.0) += bonus;
        }
    }

    let mut ranked: Vec<(String, f64)> = scores
        .into_iter()
        .filter(|(_, s)| *s > 0.0)
        .collect();
    ranked.sort_by(|a, b| b.1.partial_cmp(&a.1).unwrap_or(std::cmp::Ordering::Equal));
    ranked.truncate(input.limit.max(0) as usize);

    let mut out = Vec::new();
    for (page_id, score) in ranked {
        let row: Option<(String, Option<String>, String)> = conn
            .query_row(
                "SELECT title, icon, body_text FROM search_meta WHERE page_id = ?1",
                params![page_id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()
            .map_err(|e| e.to_string())?;
        if let Some((title, icon, body_text)) = row {
            out.push(SearchRow {
                page_id,
                title,
                icon,
                score,
                body_text,
            });
        }
    }
    Ok(out)
}

/* ---------- 数据库（M1b，镜像 core Storage 数据库接口） ---------- */

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DatabaseRow {
    pub page: PageMeta,
    pub values: serde_json::Value,
    pub sort_order: f64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DatabaseData {
    pub def: serde_json::Value,
    pub rows: Vec<DatabaseRow>,
}

#[tauri::command]
pub fn get_database(state: State<'_, DbState>, page_id: String) -> CmdResult<Option<DatabaseData>> {
    let conn = lock(&state)?;
    let def_json: Option<String> = conn
        .query_row(
            "SELECT def_json FROM databases WHERE page_id = ?1",
            params![page_id],
            |r| r.get(0),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    let Some(def_json) = def_json else { return Ok(None) };
    let mut stmt = conn
        .prepare(
            "SELECT p.*, rv.values_json, rv.sort_order AS row_sort
             FROM row_values rv JOIN pages p ON p.id = rv.row_page_id
             WHERE rv.database_id = ?1 AND p.deleted_at IS NULL
             ORDER BY rv.sort_order, p.created_at",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map(params![page_id], |row| {
            let values_raw: String = row.get("values_json")?;
            Ok(DatabaseRow {
                page: row_to_page(row)?,
                values: serde_json::from_str(&values_raw)
                    .unwrap_or_else(|_| serde_json::json!({})),
                sort_order: row.get("row_sort")?,
            })
        })
        .map_err(|e| e.to_string())?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row.map_err(|e| e.to_string())?);
    }
    Ok(Some(DatabaseData {
        def: serde_json::from_str(&def_json).unwrap_or(serde_json::Value::Null),
        rows: out,
    }))
}

#[tauri::command]
pub fn save_database_def(state: State<'_, DbState>, def: serde_json::Value) -> CmdResult<()> {
    let conn = lock_write(&state)?;
    let page_id = def
        .get("pageId")
        .and_then(|v| v.as_str())
        .ok_or("def.pageId missing")?
        .to_string();
    conn.execute(
        "INSERT INTO databases (page_id, def_json) VALUES (?1, ?2)
         ON CONFLICT(page_id) DO UPDATE SET def_json = excluded.def_json",
        params![page_id, def.to_string()],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
pub fn create_row(
    state: State<'_, DbState>,
    database_id: String,
    title: Option<String>,
) -> CmdResult<PageMeta> {
    let mut conn = lock_write(&state)?;
    let workspace_id: String = conn
        .query_row(
            "SELECT workspace_id FROM pages WHERE id = ?1",
            params![database_id],
            |r| r.get(0),
        )
        .map_err(|e| e.to_string())?;
    let max_order: Option<f64> = conn
        .query_row(
            "SELECT MAX(sort_order) FROM row_values WHERE database_id = ?1",
            params![database_id],
            |r| r.get(0),
        )
        .map_err(|e| e.to_string())?;
    let now = now_ms();
    let page = PageMeta {
        id: uuid::Uuid::new_v4().to_string(),
        workspace_id,
        parent_id: None,
        kind: "row".to_string(),
        database_id: Some(database_id.clone()),
        title: title.unwrap_or_default(),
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
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)",
        params![
            page.id,
            page.workspace_id,
            page.parent_id,
            page.kind,
            page.database_id,
            page.title,
            page.icon,
            page.cover,
            "[]",
            page.sort_order,
            page.created_at,
            page.updated_at,
            page.deleted_at
        ],
    )
    .map_err(|e| e.to_string())?;
    tx.execute(
        "INSERT INTO row_values (row_page_id, database_id, values_json, sort_order)
         VALUES (?1, ?2, '{}', ?3)",
        params![
            page.id,
            database_id,
            max_order.map(|m| m + 1.0).unwrap_or(0.0)
        ],
    )
    .map_err(|e| e.to_string())?;
    tx.commit().map_err(|e| e.to_string())?;
    Ok(page)
}

#[tauri::command]
pub fn update_row_values(
    state: State<'_, DbState>,
    row_page_id: String,
    values: serde_json::Value,
) -> CmdResult<()> {
    let conn = lock_write(&state)?;
    conn.execute(
        "UPDATE row_values SET values_json = ?1 WHERE row_page_id = ?2",
        params![values.to_string(), row_page_id],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
pub fn reorder_rows(
    state: State<'_, DbState>,
    database_id: String,
    ordered_row_ids: Vec<String>,
) -> CmdResult<()> {
    let mut conn = lock_write(&state)?;
    let tx = conn.transaction().map_err(|e| e.to_string())?;
    for (i, id) in ordered_row_ids.iter().enumerate() {
        tx.execute(
            "UPDATE row_values SET sort_order = ?1
             WHERE row_page_id = ?2 AND database_id = ?3",
            params![i as f64, id, database_id],
        )
        .map_err(|e| e.to_string())?;
    }
    tx.commit().map_err(|e| e.to_string())?;
    Ok(())
}

/* ---------- 版本历史 + 模板（M1c，镜像 core Storage） ---------- */

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PageVersion {
    pub id: String,
    pub page_id: String,
    pub title: String,
    pub chars: i64,
    pub created_at: i64,
    pub content: serde_json::Value,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PageTemplate {
    pub id: String,
    pub name: String,
    pub icon: Option<String>,
    pub content: serde_json::Value,
    pub created_at: i64,
}

#[tauri::command]
pub fn list_versions(
    state: State<'_, DbState>,
    page_id: String,
) -> CmdResult<Vec<PageVersionMeta>> {
    let conn = lock(&state)?;
    let mut stmt = conn
        .prepare(
            "SELECT id, page_id, title, chars, created_at FROM page_versions
             WHERE page_id = ?1 ORDER BY created_at DESC",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map(params![page_id], |row| {
            Ok(PageVersionMeta {
                id: row.get(0)?,
                page_id: row.get(1)?,
                title: row.get(2)?,
                chars: row.get(3)?,
                created_at: row.get(4)?,
            })
        })
        .map_err(|e| e.to_string())?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row.map_err(|e| e.to_string())?);
    }
    Ok(out)
}

#[tauri::command]
pub fn get_version(
    state: State<'_, DbState>,
    version_id: String,
) -> CmdResult<Option<PageVersion>> {
    let conn = lock(&state)?;
    let row: Option<(String, String, String, i64, i64)> = conn
        .query_row(
            "SELECT id, page_id, title, chars, created_at
             FROM page_versions WHERE id = ?1",
            params![version_id],
            |r| {
                Ok((
                    r.get(0)?,
                    r.get(1)?,
                    r.get(2)?,
                    r.get(3)?,
                    r.get(4)?,
                ))
            },
        )
        .optional()
        .map_err(|e| e.to_string())?;
    let Some((id, page_id, title, chars, created_at)) = row else {
        return Ok(None);
    };
    // 旧内联直读 / gzip 全量 / gzip 增量链统一解析
    let content = resolve_version_content(&conn, &version_id)?
        .unwrap_or(serde_json::Value::Null);
    Ok(Some(PageVersion {
        id,
        page_id,
        title,
        chars,
        created_at,
        content,
    }))
}

#[tauri::command]
pub fn create_version(
    state: State<'_, DbState>,
    page_id: String,
) -> CmdResult<Option<PageVersionMeta>> {
    let conn = lock_write(&state)?;
    let content_json: Option<String> = conn
        .query_row(
            "SELECT content_json FROM page_docs WHERE page_id = ?1",
            params![page_id],
            |r| r.get(0),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    match content_json {
        None => Ok(None),
        Some(json) => {
            let content: serde_json::Value =
                serde_json::from_str(&json).unwrap_or(serde_json::Value::Null);
            let chars = content_chars(&content);
            Ok(Some(write_snapshot(&conn, &page_id, &content, chars)?))
        }
    }
}

#[tauri::command]
pub fn list_templates(state: State<'_, DbState>) -> CmdResult<Vec<PageTemplate>> {
    let conn = lock(&state)?;
    let mut stmt = conn
        .prepare(
            "SELECT id, name, icon, content_json, created_at FROM templates
             ORDER BY created_at DESC",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |row| {
            let content_json: String = row.get(3)?;
            Ok(PageTemplate {
                id: row.get(0)?,
                name: row.get(1)?,
                icon: row.get(2)?,
                content: serde_json::from_str(&content_json)
                    .unwrap_or(serde_json::Value::Null),
                created_at: row.get(4)?,
            })
        })
        .map_err(|e| e.to_string())?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row.map_err(|e| e.to_string())?);
    }
    Ok(out)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveTemplateInput {
    pub name: String,
    pub icon: Option<String>,
    pub content: serde_json::Value,
}

#[tauri::command]
pub fn save_template(
    state: State<'_, DbState>,
    input: SaveTemplateInput,
) -> CmdResult<PageTemplate> {
    let conn = lock_write(&state)?;
    let template = PageTemplate {
        id: uuid::Uuid::new_v4().to_string(),
        name: input.name,
        icon: input.icon,
        content: input.content,
        created_at: now_ms(),
    };
    conn.execute(
        "INSERT INTO templates (id, name, icon, content_json, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5)",
        params![
            template.id,
            template.name,
            template.icon,
            template.content.to_string(),
            template.created_at
        ],
    )
    .map_err(|e| e.to_string())?;
    Ok(template)
}

#[tauri::command]
pub fn delete_template(state: State<'_, DbState>, id: String) -> CmdResult<()> {
    let conn = lock_write(&state)?;
    conn.execute("DELETE FROM templates WHERE id = ?1", params![id])
        .map_err(|e| e.to_string())?;
    Ok(())
}


/* ---------- 评论协作（P2b，镜像 core Storage 评论接口） ---------- */

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Comment {
    pub id: String,
    pub thread_id: String,
    pub page_id: String,
    pub block_id: Option<String>,
    pub author_id: Option<String>,
    pub author_name: String,
    pub body: String,
    pub mentions: Vec<String>,
    pub created_at: i64,
    pub updated_at: i64,
    pub deleted_at: Option<i64>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CommentThread {
    pub id: String,
    pub page_id: String,
    pub block_id: Option<String>,
    pub block_quote: Option<String>,
    pub resolved: bool,
    pub resolved_by: Option<String>,
    pub resolved_at: Option<i64>,
    pub created_at: i64,
    pub updated_at: i64,
    pub comments: Vec<Comment>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateCommentInput {
    pub page_id: String,
    pub block_id: Option<String>,
    pub block_quote: Option<String>,
    pub body: String,
    pub author_name: String,
    pub author_id: Option<String>,
    pub mentions: Option<Vec<String>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReplyCommentInput {
    pub body: String,
    pub author_name: String,
    pub author_id: Option<String>,
    pub mentions: Option<Vec<String>>,
}

fn row_to_comment(row: &rusqlite::Row) -> rusqlite::Result<Comment> {
    let mentions_json: String = row.get("mentions_json")?;
    Ok(Comment {
        id: row.get("id")?,
        thread_id: row.get("thread_id")?,
        page_id: row.get("page_id")?,
        block_id: row.get("block_id")?,
        author_id: row.get("author_id")?,
        author_name: row.get("author_name")?,
        body: row.get("body")?,
        mentions: serde_json::from_str(&mentions_json).unwrap_or_default(),
        created_at: row.get("created_at")?,
        updated_at: row.get("updated_at")?,
        deleted_at: row.get("deleted_at")?,
    })
}

#[tauri::command]
pub fn list_comments(
    state: State<'_, DbState>,
    page_id: String,
) -> CmdResult<Vec<CommentThread>> {
    let conn = lock(&state)?;
    let mut stmt = conn
        .prepare(
            "SELECT * FROM comments WHERE page_id = ?1 AND deleted_at IS NULL
             ORDER BY created_at",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map(params![page_id], row_to_comment)
        .map_err(|e| e.to_string())?;
    let mut by_thread: std::collections::HashMap<String, Vec<Comment>> =
        std::collections::HashMap::new();
    for row in rows {
        let c = row.map_err(|e| e.to_string())?;
        by_thread.entry(c.thread_id.clone()).or_default().push(c);
    }
    let mut stmt = conn
        .prepare(
            "SELECT * FROM comment_threads WHERE page_id = ?1 ORDER BY created_at",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map(params![page_id], |row| {
            Ok(CommentThread {
                id: row.get("id")?,
                page_id: row.get("page_id")?,
                block_id: row.get("block_id")?,
                block_quote: row.get("block_quote")?,
                resolved: row.get::<_, i64>("resolved")? != 0,
                resolved_by: row.get("resolved_by")?,
                resolved_at: row.get("resolved_at")?,
                created_at: row.get("created_at")?,
                updated_at: row.get("updated_at")?,
                comments: Vec::new(),
            })
        })
        .map_err(|e| e.to_string())?;
    let mut out = Vec::new();
    for row in rows {
        let mut t = row.map_err(|e| e.to_string())?;
        t.comments = by_thread.remove(&t.id).unwrap_or_default();
        if !t.comments.is_empty() {
            out.push(t);
        }
    }
    Ok(out)
}

#[tauri::command]
pub fn create_comment(
    state: State<'_, DbState>,
    input: CreateCommentInput,
) -> CmdResult<CommentThread> {
    let conn = lock_write(&state)?;
    let now = now_ms();
    let thread_id = uuid::Uuid::new_v4().to_string();
    conn.execute(
        "INSERT INTO comment_threads (id, page_id, block_id, block_quote, resolved,
            created_at, updated_at) VALUES (?1, ?2, ?3, ?4, 0, ?5, ?5)",
        params![thread_id, input.page_id, input.block_id, input.block_quote, now],
    )
    .map_err(|e| e.to_string())?;
    let comment = Comment {
        id: uuid::Uuid::new_v4().to_string(),
        thread_id: thread_id.clone(),
        page_id: input.page_id.clone(),
        block_id: input.block_id.clone(),
        author_id: input.author_id.clone(),
        author_name: if input.author_name.is_empty() {
            "我".to_string()
        } else {
            input.author_name.clone()
        },
        body: input.body.clone(),
        mentions: input.mentions.clone().unwrap_or_default(),
        created_at: now,
        updated_at: now,
        deleted_at: None,
    };
    conn.execute(
        "INSERT INTO comments (id, thread_id, page_id, block_id, author_id,
            author_name, body, mentions_json, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?9)",
        params![
            comment.id,
            comment.thread_id,
            comment.page_id,
            comment.block_id,
            comment.author_id,
            comment.author_name,
            comment.body,
            serde_json::to_string(&comment.mentions).unwrap_or_else(|_| "[]".into()),
            now
        ],
    )
    .map_err(|e| e.to_string())?;
    Ok(CommentThread {
        id: thread_id,
        page_id: input.page_id,
        block_id: input.block_id,
        block_quote: input.block_quote,
        resolved: false,
        resolved_by: None,
        resolved_at: None,
        created_at: now,
        updated_at: now,
        comments: vec![comment],
    })
}

#[tauri::command]
pub fn reply_comment(
    state: State<'_, DbState>,
    page_id: String,
    thread_id: String,
    input: ReplyCommentInput,
) -> CmdResult<Comment> {
    let conn = lock_write(&state)?;
    let block_id: Option<String> = conn
        .query_row(
            "SELECT block_id FROM comment_threads WHERE id = ?1 AND page_id = ?2",
            params![thread_id, page_id],
            |r| r.get(0),
        )
        .optional()
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "评论线程不存在".to_string())?;
    let now = now_ms();
    let comment = Comment {
        id: uuid::Uuid::new_v4().to_string(),
        thread_id: thread_id.clone(),
        page_id,
        block_id,
        author_id: input.author_id.clone(),
        author_name: if input.author_name.is_empty() {
            "我".to_string()
        } else {
            input.author_name.clone()
        },
        body: input.body.clone(),
        mentions: input.mentions.clone().unwrap_or_default(),
        created_at: now,
        updated_at: now,
        deleted_at: None,
    };
    conn.execute(
        "INSERT INTO comments (id, thread_id, page_id, block_id, author_id,
            author_name, body, mentions_json, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?9)",
        params![
            comment.id,
            comment.thread_id,
            comment.page_id,
            comment.block_id,
            comment.author_id,
            comment.author_name,
            comment.body,
            serde_json::to_string(&comment.mentions).unwrap_or_else(|_| "[]".into()),
            now
        ],
    )
    .map_err(|e| e.to_string())?;
    // 回复已解决线程自动重开（与服务端一致）
    conn.execute(
        "UPDATE comment_threads SET resolved = 0, resolved_by = NULL,
            resolved_at = NULL, updated_at = ?1 WHERE id = ?2",
        params![now, thread_id],
    )
    .map_err(|e| e.to_string())?;
    Ok(comment)
}

#[tauri::command]
pub fn resolve_thread(
    state: State<'_, DbState>,
    page_id: String,
    thread_id: String,
    resolved: bool,
) -> CmdResult<()> {
    let conn = lock_write(&state)?;
    let now = now_ms();
    conn.execute(
        "UPDATE comment_threads SET resolved = ?1,
            resolved_at = CASE WHEN ?1 = 1 THEN ?2 ELSE NULL END,
            updated_at = ?2 WHERE id = ?3 AND page_id = ?4",
        params![if resolved { 1 } else { 0 }, now, thread_id, page_id],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
pub fn delete_comment(
    state: State<'_, DbState>,
    page_id: String,
    comment_id: String,
) -> CmdResult<()> {
    let conn = lock_write(&state)?;
    let now = now_ms();
    conn.execute(
        "UPDATE comments SET deleted_at = ?1, updated_at = ?1
         WHERE id = ?2 AND page_id = ?3",
        params![now, comment_id, page_id],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}


/* ---------- PDF 阅读批注（P3b） ---------- */

fn b64_decode(input: &str) -> Result<Vec<u8>, String> {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut rev = [255u8; 256];
    for (i, c) in TABLE.iter().enumerate() { rev[*c as usize] = i as u8; }
    let clean: Vec<u8> = input.bytes().filter(|b| !b.is_ascii_whitespace()).collect();
    let mut out = Vec::with_capacity(clean.len() * 3 / 4);
    for chunk in clean.chunks(4) {
        if chunk.len() < 2 { return Err("base64 长度不合法".into()); }
        let mut vals = [0u8; 4];
        let mut pad = 0;
        for (i, c) in chunk.iter().enumerate() {
            if *c == b'=' { pad += 1; } else {
                let v = rev[*c as usize];
                if v == 255 { return Err("base64 字符不合法".into()); }
                vals[i] = v;
            }
        }
        out.push((vals[0] << 2) | (vals[1] >> 4));
        if pad < 2 && chunk.len() > 2 { out.push((vals[1] << 4) | (vals[2] >> 2)); }
        if pad < 1 && chunk.len() > 3 { out.push((vals[2] << 6) | vals[3]); }
    }
    Ok(out)
}

fn b64_encode(data: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity((data.len() + 2) / 3 * 4);
    for chunk in data.chunks(3) {
        let b = [chunk[0], *chunk.get(1).unwrap_or(&0), *chunk.get(2).unwrap_or(&0)];
        out.push(TABLE[(b[0] >> 2) as usize] as char);
        out.push(TABLE[(((b[0] & 3) << 4) | (b[1] >> 4)) as usize] as char);
        out.push(if chunk.len() > 1 { TABLE[(((b[1] & 15) << 2) | (b[2] >> 6)) as usize] as char } else { '=' });
        out.push(if chunk.len() > 2 { TABLE[(b[2] & 63) as usize] as char } else { '=' });
    }
    out
}

/// id 由 TS 侧算 sha256（内容寻址去重），Rust 只落 blob。
/// 已有记录时只补本机字节副本，不覆盖图床后端字段（双写/缓存回填）。
#[tauri::command]
pub fn put_attachment(state: State<'_, DbState>, id: String, mime: String, base64: String) -> CmdResult<String> {
    let conn = lock_write(&state)?;
    let bytes = b64_decode(&base64)?;
    conn.execute(
        "INSERT INTO attachments(id,mime,size,bytes,created_at,has_local_bytes)
         VALUES(?1,?2,?3,?4,?5,1)
         ON CONFLICT(id) DO UPDATE SET bytes=excluded.bytes, has_local_bytes=1",
        params![id, mime, bytes.len() as i64, bytes, now_ms()],
    ).map_err(|e| e.to_string())?;
    Ok(id)
}

#[tauri::command]
pub fn get_attachment(state: State<'_, DbState>, id: String) -> CmdResult<Option<String>> {
    let conn = lock(&state)?;
    let row: Option<Vec<u8>> = conn
        .query_row(
            "SELECT bytes FROM attachments WHERE id=?1 AND has_local_bytes=1",
            params![id], |r| r.get(0))
        .optional().map_err(|e| e.to_string())?;
    Ok(row.filter(|b| !b.is_empty()).map(|b| b64_encode(&b)))
}

/// 附件记录（图床二期）：后端字段与 TS AttachmentRecord 同形。
#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct AttachmentRecord {
    pub id: String,
    pub mime: String,
    pub size: i64,
    pub created_at: i64,
    pub backend: String,
    pub object_key: Option<String>,
    pub external_url: Option<String>,
    pub profile_id: Option<String>,
    pub sync_state: String,
    pub pending_profile_id: Option<String>,
    pub last_error: Option<String>,
    pub has_local_bytes: bool,
}

fn row_to_attachment_record(row: &rusqlite::Row) -> rusqlite::Result<AttachmentRecord> {
    Ok(AttachmentRecord {
        id: row.get("id")?,
        mime: row.get("mime")?,
        size: row.get("size")?,
        created_at: row.get("created_at")?,
        backend: row.get("backend")?,
        object_key: row.get("object_key")?,
        external_url: row.get("external_url")?,
        profile_id: row.get("profile_id")?,
        sync_state: row.get("sync_state")?,
        pending_profile_id: row.get("pending_profile_id")?,
        last_error: row.get("last_error")?,
        has_local_bytes: row.get::<_, i64>("has_local_bytes")? != 0,
    })
}

const ATTACHMENT_RECORD_COLS: &str =
    "id,mime,size,created_at,backend,object_key,external_url,profile_id,\
     sync_state,pending_profile_id,last_error,has_local_bytes";

#[tauri::command]
pub fn get_attachment_record(
    state: State<'_, DbState>, id: String,
) -> CmdResult<Option<AttachmentRecord>> {
    let conn = lock(&state)?;
    conn.query_row(
        &format!("SELECT {ATTACHMENT_RECORD_COLS} FROM attachments WHERE id=?1"),
        params![id],
        row_to_attachment_record,
    )
    .optional()
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn list_attachment_records(
    state: State<'_, DbState>,
) -> CmdResult<Vec<AttachmentRecord>> {
    let conn = lock(&state)?;
    let mut stmt = conn
        .prepare(&format!("SELECT {ATTACHMENT_RECORD_COLS} FROM attachments"))
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], row_to_attachment_record)
        .map_err(|e| e.to_string())?;
    rows.collect::<Result<_, _>>().map_err(|e| e.to_string())
}

/// 落附件记录：新记录字节占位空 blob（has_local_bytes 决定本机是否有副本），
/// 已有记录只更新元数据字段，不动字节。
#[tauri::command]
pub fn put_attachment_record(
    state: State<'_, DbState>, record: AttachmentRecord,
) -> CmdResult<()> {
    let conn = lock_write(&state)?;
    conn.execute(
        "INSERT INTO attachments(id,mime,size,bytes,created_at,backend,object_key,
            external_url,profile_id,sync_state,pending_profile_id,last_error,has_local_bytes)
         VALUES(?1,?2,?3,X'',?4,?5,?6,?7,?8,?9,?10,?11,?12)
         ON CONFLICT(id) DO UPDATE SET
            mime=excluded.mime, size=excluded.size, backend=excluded.backend,
            object_key=excluded.object_key, external_url=excluded.external_url,
            profile_id=excluded.profile_id, sync_state=excluded.sync_state,
            pending_profile_id=excluded.pending_profile_id,
            last_error=excluded.last_error,
            has_local_bytes=excluded.has_local_bytes",
        params![
            record.id, record.mime, record.size, record.created_at,
            record.backend, record.object_key, record.external_url,
            record.profile_id, record.sync_state, record.pending_profile_id,
            record.last_error, record.has_local_bytes as i64,
        ],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

/// 删本机字节副本（清缓存）；记录与图床原件不动。
#[tauri::command]
pub fn delete_attachment_bytes(state: State<'_, DbState>, id: String) -> CmdResult<()> {
    let conn = lock_write(&state)?;
    conn.execute(
        "UPDATE attachments SET bytes=X'', has_local_bytes=0 WHERE id=?1",
        params![id],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct PdfAnnotation {
    pub id: String,
    pub page_id: String,
    pub pdf_page: i64,
    pub color: String,
    pub quote: String,
    pub note: String,
    pub rects: serde_json::Value,
    pub created_at: i64,
    pub updated_at: i64,
}

fn row_to_annotation(row: &rusqlite::Row) -> rusqlite::Result<PdfAnnotation> {
    let rects_raw: String = row.get("rects_json")?;
    Ok(PdfAnnotation {
        id: row.get("id")?,
        page_id: row.get("page_id")?,
        pdf_page: row.get("pdf_page")?,
        color: row.get("color")?,
        quote: row.get("quote")?,
        note: row.get("note")?,
        rects: serde_json::from_str(&rects_raw).unwrap_or(serde_json::json!([])),
        created_at: row.get("created_at")?,
        updated_at: row.get("updated_at")?,
    })
}

#[tauri::command]
pub fn list_annotations(state: State<'_, DbState>, page_id: String) -> CmdResult<Vec<PdfAnnotation>> {
    let conn = lock(&state)?;
    let mut stmt = conn.prepare(
        "SELECT * FROM pdf_annotations WHERE page_id=?1 ORDER BY pdf_page, created_at",
    ).map_err(|e| e.to_string())?;
    let rows = stmt.query_map(params![page_id], row_to_annotation).map_err(|e| e.to_string())?;
    let mut out = Vec::new();
    for r in rows { out.push(r.map_err(|e| e.to_string())?); }
    Ok(out)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateAnnotationInput {
    pub page_id: String,
    pub pdf_page: i64,
    pub color: String,
    pub quote: String,
    pub note: Option<String>,
    pub rects: serde_json::Value,
}

#[tauri::command]
pub fn create_annotation(state: State<'_, DbState>, input: CreateAnnotationInput) -> CmdResult<PdfAnnotation> {
    let conn = lock_write(&state)?;
    let now = now_ms();
    let ann = PdfAnnotation {
        id: uuid::Uuid::new_v4().to_string(),
        page_id: input.page_id,
        pdf_page: input.pdf_page,
        color: input.color,
        quote: input.quote,
        note: input.note.unwrap_or_default(),
        rects: input.rects,
        created_at: now,
        updated_at: now,
    };
    conn.execute(
        "INSERT INTO pdf_annotations(id,page_id,pdf_page,color,quote,note,rects_json,created_at,updated_at)
         VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?8)",
        params![ann.id, ann.page_id, ann.pdf_page, ann.color, ann.quote, ann.note,
                ann.rects.to_string(), now],
    ).map_err(|e| e.to_string())?;
    Ok(ann)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AnnotationPatch {
    pub color: Option<String>,
    pub note: Option<String>,
}

#[tauri::command]
pub fn update_annotation(state: State<'_, DbState>, page_id: String, id: String, patch: AnnotationPatch) -> CmdResult<()> {
    let conn = lock_write(&state)?;
    if let Some(color) = patch.color {
        conn.execute("UPDATE pdf_annotations SET color=?1, updated_at=?2 WHERE id=?3 AND page_id=?4",
            params![color, now_ms(), id, page_id]).map_err(|e| e.to_string())?;
    }
    if let Some(note) = patch.note {
        conn.execute("UPDATE pdf_annotations SET note=?1, updated_at=?2 WHERE id=?3 AND page_id=?4",
            params![note, now_ms(), id, page_id]).map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
pub fn delete_annotation(state: State<'_, DbState>, page_id: String, id: String) -> CmdResult<()> {
    let conn = lock_write(&state)?;
    conn.execute("DELETE FROM pdf_annotations WHERE id=?1 AND page_id=?2",
        params![id, page_id]).map_err(|e| e.to_string())?;
    Ok(())
}

/* ---------- 白板画布（P3c）：元素增量存储 ---------- */

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct BoardElement {
    pub id: String,
    pub page_id: String,
    #[serde(rename = "type")]
    pub kind: String,
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
    pub z: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub page_ref_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub from_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub to_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub points: Option<serde_json::Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub color: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fill: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub src: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
}

fn row_to_board_element(row: &rusqlite::Row) -> rusqlite::Result<BoardElement> {
    let props_raw: String = row.get("props_json")?;
    let props: serde_json::Value =
        serde_json::from_str(&props_raw).unwrap_or(serde_json::json!({}));
    let get_s = |k: &str| props.get(k).and_then(|v| v.as_str()).map(|s| s.to_string());
    Ok(BoardElement {
        id: row.get("id")?,
        page_id: row.get("page_id")?,
        kind: row.get("type")?,
        x: row.get("x")?,
        y: row.get("y")?,
        w: row.get("w")?,
        h: row.get("h")?,
        z: row.get("z")?,
        text: get_s("text"),
        page_ref_id: get_s("pageRefId"),
        from_id: get_s("fromId"),
        to_id: get_s("toId"),
        points: props.get("points").cloned(),
        color: get_s("color"),
        fill: get_s("fill"),
        src: get_s("src"),
        created_at: row.get("created_at")?,
        updated_at: row.get("updated_at")?,
    })
}

#[tauri::command]
pub fn list_board_elements(
    state: State<'_, DbState>,
    page_id: String,
    offset: Option<i64>,
    limit: Option<i64>,
) -> CmdResult<Vec<BoardElement>> {
    let conn = lock(&state)?;
    let mut stmt = conn
        .prepare(
            "SELECT * FROM board_elements WHERE page_id=?1 ORDER BY z, created_at LIMIT ?2 OFFSET ?3",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map(
            params![page_id, limit.unwrap_or(-1), offset.unwrap_or(0)],
            row_to_board_element,
        )
        .map_err(|e| e.to_string())?;
    let mut out = Vec::new();
    for r in rows {
        out.push(r.map_err(|e| e.to_string())?);
    }
    Ok(out)
}

#[tauri::command]
pub fn upsert_board_elements(
    state: State<'_, DbState>,
    page_id: String,
    elements: Vec<BoardElement>,
) -> CmdResult<()> {
    let mut conn = lock_write(&state)?;
    let tx = conn.transaction().map_err(|e| e.to_string())?;
    let now = now_ms();
    for el in &elements {
        let mut props = serde_json::Map::new();
        let mut put = |k: &str, v: &Option<String>| {
            if let Some(v) = v {
                props.insert(k.to_string(), serde_json::Value::String(v.clone()));
            }
        };
        put("text", &el.text);
        put("pageRefId", &el.page_ref_id);
        put("fromId", &el.from_id);
        put("toId", &el.to_id);
        put("color", &el.color);
        put("fill", &el.fill);
        put("src", &el.src);
        if let Some(points) = &el.points {
            props.insert("points".to_string(), points.clone());
        }
        tx.execute(
            "INSERT INTO board_elements(id,page_id,type,x,y,w,h,z,props_json,created_at,updated_at)
             VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11)
             ON CONFLICT(id) DO UPDATE SET type=excluded.type,x=excluded.x,y=excluded.y,
               w=excluded.w,h=excluded.h,z=excluded.z,props_json=excluded.props_json,
               updated_at=excluded.updated_at
             WHERE board_elements.page_id=excluded.page_id",
            params![
                el.id, page_id, el.kind, el.x, el.y, el.w, el.h, el.z,
                serde_json::Value::Object(props).to_string(),
                if el.created_at > 0 { el.created_at } else { now },
                now
            ],
        )
        .map_err(|e| e.to_string())?;
    }
    tx.commit().map_err(|e| e.to_string())
}

#[tauri::command]
pub fn delete_board_elements(
    state: State<'_, DbState>,
    page_id: String,
    ids: Vec<String>,
) -> CmdResult<()> {
    let conn = lock_write(&state)?;
    for id in &ids {
        conn.execute(
            "DELETE FROM board_elements WHERE id=?1 AND page_id=?2",
            params![id, page_id],
        )
        .map_err(|e| e.to_string())?;
    }
    Ok(())
}

/* ---------- 存储管理（性能专项第2段C，桌面 SQLite 估算口径） ----------
 * 分类字节为内容文本的 UTF-8 长度合计（length(cast(x as blob))），
 * 与服务端逻辑字节同口径；向量索引在本机 IDB（migu-rag），
 * 由 TS 侧合并进面板，Rust 只报 SQLite 部分。 */

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StorageCategory {
    pub key: String,
    pub label: String,
    pub count: i64,
    pub bytes: i64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StorageOrphans {
    pub count: i64,
    pub bytes: i64,
    pub oldest_at: Option<i64>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StorageStatsOut {
    pub mode: String,
    pub total_bytes: i64,
    pub categories: Vec<StorageCategory>,
    pub trash_oldest_at: Option<i64>,
    pub orphans: StorageOrphans,
}

fn scalar(conn: &Connection, sql: &str, ws: &str) -> CmdResult<i64> {
    conn.query_row(sql, params![ws], |r| r.get::<_, Option<i64>>(0))
        .map(|v| v.unwrap_or(0))
        .map_err(|e| e.to_string())
}

struct AttachmentRow {
    id: String,
    size: i64,
    created_at: i64,
    has_local_bytes: bool,
}

fn attachment_inventory(
    conn: &Connection,
    workspace_id: &str,
) -> CmdResult<(Vec<AttachmentRow>, std::collections::HashSet<String>, std::collections::HashSet<String>)> {
    let mut stmt = conn
        .prepare("SELECT id, size, created_at, has_local_bytes FROM attachments")
        .map_err(|e| e.to_string())?;
    let attachments: Vec<AttachmentRow> = stmt
        .query_map([], |r| {
            Ok(AttachmentRow {
                id: r.get(0)?, size: r.get(1)?, created_at: r.get(2)?,
                has_local_bytes: r.get::<_, i64>(3)? != 0,
            })
        })
        .map_err(|e| e.to_string())?
        .collect::<Result<_, _>>()
        .map_err(|e| e.to_string())?;
    drop(stmt);

    let mut referenced = std::collections::HashSet::new();
    let mut snapshot_ids = std::collections::HashSet::new();
    {
        let mut stmt = conn
            .prepare(
                "SELECT cover, snapshot_attachment_id, pdf_attachment_id
                 FROM pages WHERE workspace_id = ?1",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(params![workspace_id], |r| {
                Ok((
                    r.get::<_, Option<String>>(0)?,
                    r.get::<_, Option<String>>(1)?,
                    r.get::<_, Option<String>>(2)?,
                ))
            })
            .map_err(|e| e.to_string())?;
        for row in rows {
            let (cover, snapshot, pdf) = row.map_err(|e| e.to_string())?;
            if let Some(c) = cover {
                if let Some(id) = c.strip_prefix("attachment:") {
                    referenced.insert(id.to_string());
                }
            }
            if let Some(id) = snapshot {
                snapshot_ids.insert(id.clone());
                referenced.insert(id);
            }
            if let Some(id) = pdf {
                referenced.insert(id);
            }
        }
    }
    // 正文/版本/模板/白板/行值/评论里出现的附件 id（attachment:<id> 等形态）
    let mut texts: Vec<String> = Vec::new();
    for sql in [
        "SELECT content_json FROM page_docs",
        "SELECT content_json FROM page_versions",
        "SELECT coalesce(attachment_refs, '') FROM page_versions",
        "SELECT content_json FROM templates",
        "SELECT props_json FROM board_elements",
        "SELECT values_json FROM row_values",
        "SELECT body FROM comments",
    ] {
        let mut stmt = conn.prepare(sql).map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |r| r.get::<_, String>(0))
            .map_err(|e| e.to_string())?;
        for row in rows {
            texts.push(row.map_err(|e| e.to_string())?);
        }
    }
    for att in &attachments {
        if !referenced.contains(&att.id)
            && texts.iter().any(|t| t.contains(&att.id))
        {
            referenced.insert(att.id.clone());
        }
    }
    Ok((attachments, referenced, snapshot_ids))
}

#[tauri::command]
pub fn storage_stats(
    state: State<'_, DbState>,
    workspace_id: String,
) -> CmdResult<StorageStatsOut> {
    let conn = lock(&state)?;
    let ws = workspace_id.as_str();
    let (attachments, referenced, snapshot_ids) = attachment_inventory(&conn, ws)?;
    let (mut snap_c, mut snap_b, mut ref_c, mut ref_b, mut orp_c, mut orp_b) =
        (0i64, 0i64, 0i64, 0i64, 0i64, 0i64);
    let mut orp_oldest: Option<i64> = None;
    for a in &attachments {
        // 纯外置附件本机无字节，不占本机空间
        let local_size = if a.has_local_bytes { a.size } else { 0 };
        if snapshot_ids.contains(&a.id) {
            snap_c += 1;
            snap_b += local_size;
        } else if referenced.contains(&a.id) {
            ref_c += 1;
            ref_b += local_size;
        } else {
            orp_c += 1;
            orp_b += local_size;
            orp_oldest = Some(orp_oldest.map_or(a.created_at, |v| v.min(a.created_at)));
        }
    }
    let cat = |key: &str, label: &str, count: i64, bytes: i64| StorageCategory {
        key: key.into(),
        label: label.into(),
        count,
        bytes,
    };
    let categories = vec![
        cat("docs", "页面正文",
            scalar(&conn, "SELECT count(*) FROM pages WHERE workspace_id=?1 AND deleted_at IS NULL", ws)?,
            scalar(&conn, "SELECT coalesce(sum(length(cast(d.content_json as blob))),0) FROM page_docs d JOIN pages p ON p.id=d.page_id WHERE p.workspace_id=?1 AND p.deleted_at IS NULL", ws)?),
        cat("trash", "回收站",
            scalar(&conn, "SELECT count(*) FROM pages WHERE workspace_id=?1 AND deleted_at IS NOT NULL", ws)?,
            scalar(&conn, "SELECT coalesce(sum(length(cast(d.content_json as blob))),0) FROM page_docs d JOIN pages p ON p.id=d.page_id WHERE p.workspace_id=?1 AND p.deleted_at IS NOT NULL", ws)?),
        cat("versions", "版本历史",
            scalar(&conn, "SELECT count(*) FROM page_versions v JOIN pages p ON p.id=v.page_id WHERE p.workspace_id=?1", ws)?,
            scalar(&conn, "SELECT coalesce(sum(length(cast(v.content_json as blob)) + coalesce(length(v.content_gz),0)),0) FROM page_versions v JOIN pages p ON p.id=v.page_id WHERE p.workspace_id=?1", ws)?),
        cat("snapshots", "剪藏快照", snap_c, snap_b),
        cat("attachments", "附件（被引用）", ref_c, ref_b),
        cat("orphans", "孤儿附件", orp_c, orp_b),
        cat("searchIndex", "搜索索引",
            scalar(&conn, "SELECT count(*) FROM search_meta", ws)?,
            scalar(&conn, "SELECT coalesce(sum(length(cast(body_text as blob))+length(cast(title_pinyin as blob))+length(cast(title_initials as blob))+length(cast(body_initials as blob))),0) FROM search_meta", ws)?),
        // 向量索引在 TS 侧合并（本机 IDB），这里占位零
        cat("embeddings", "向量索引", 0, 0),
        cat("comments", "评论",
            scalar(&conn, "SELECT count(*) FROM comments c JOIN pages p ON p.id=c.page_id WHERE p.workspace_id=?1", ws)?,
            scalar(&conn, "SELECT coalesce(sum(length(cast(c.body as blob))),0) FROM comments c JOIN pages p ON p.id=c.page_id WHERE p.workspace_id=?1", ws)?),
        cat("yjs", "Yjs 同步状态",
            scalar(&conn, "SELECT count(*) FROM page_docs d JOIN pages p ON p.id=d.page_id WHERE p.workspace_id=?1 AND d.yjs_state IS NOT NULL", ws)?,
            scalar(&conn, "SELECT coalesce(sum(length(cast(d.yjs_state as blob))),0) FROM page_docs d JOIN pages p ON p.id=d.page_id WHERE p.workspace_id=?1", ws)?),
        cat("databases", "数据库行",
            scalar(&conn, "SELECT count(*) FROM row_values rv JOIN pages p ON p.id=rv.row_page_id WHERE p.workspace_id=?1", ws)?,
            scalar(&conn, "SELECT coalesce(sum(length(cast(rv.values_json as blob))),0) FROM row_values rv JOIN pages p ON p.id=rv.row_page_id WHERE p.workspace_id=?1", ws)?
                + scalar(&conn, "SELECT coalesce(sum(length(cast(db.def_json as blob))),0) FROM databases db JOIN pages p ON p.id=db.page_id WHERE p.workspace_id=?1", ws)?),
        cat("other", "模板/白板/批注/双链", 0,
            scalar(&conn, "SELECT coalesce(sum(length(cast(content_json as blob))),0) FROM templates", ws)?
                + scalar(&conn, "SELECT coalesce(sum(length(cast(be.props_json as blob))),0) FROM board_elements be JOIN pages p ON p.id=be.page_id WHERE p.workspace_id=?1", ws)?
                + scalar(&conn, "SELECT coalesce(sum(length(cast(a.quote as blob))+length(cast(a.note as blob))+length(cast(a.rects_json as blob))),0) FROM pdf_annotations a JOIN pages p ON p.id=a.page_id WHERE p.workspace_id=?1", ws)?
                + scalar(&conn, "SELECT coalesce(sum(length(cast(l.context as blob))),0) FROM page_links l JOIN pages p ON p.id=l.source_id WHERE p.workspace_id=?1", ws)?),
    ];
    let trash_oldest_at = conn
        .query_row(
            "SELECT min(deleted_at) FROM pages WHERE workspace_id=?1 AND deleted_at IS NOT NULL",
            params![ws],
            |r| r.get::<_, Option<i64>>(0),
        )
        .map_err(|e| e.to_string())?;
    Ok(StorageStatsOut {
        mode: "local".into(),
        total_bytes: categories.iter().map(|c| c.bytes).sum(),
        categories,
        trash_oldest_at,
        orphans: StorageOrphans { count: orp_c, bytes: orp_b, oldest_at: orp_oldest },
    })
}

/// 彻底删除一页及其附属数据（含数据库行页，与服务端 FK 级联同语义）。
fn purge_page_tx(tx: &rusqlite::Transaction, id: &str) -> CmdResult<()> {
    // 数据库页：先清行页（行页本身可能不在回收站）
    let row_ids: Vec<String> = {
        let mut stmt = tx
            .prepare("SELECT id FROM pages WHERE database_id = ?1")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(params![id], |r| r.get::<_, String>(0))
            .map_err(|e| e.to_string())?;
        rows.collect::<Result<_, _>>().map_err(|e| e.to_string())?
    };
    for row_id in &row_ids {
        purge_page_tx(tx, row_id)?;
    }
    for sql in [
        "DELETE FROM page_docs WHERE page_id = ?1",
        "DELETE FROM pages_fts WHERE page_id = ?1",
        "DELETE FROM search_meta WHERE page_id = ?1",
        "DELETE FROM page_links WHERE source_id = ?1 OR target_id = ?1",
        "DELETE FROM databases WHERE page_id = ?1",
        "DELETE FROM row_values WHERE row_page_id = ?1 OR database_id = ?1",
        "DELETE FROM page_versions WHERE page_id = ?1",
        "DELETE FROM comments WHERE page_id = ?1",
        "DELETE FROM comment_threads WHERE page_id = ?1",
        "DELETE FROM board_elements WHERE page_id = ?1",
        "DELETE FROM pdf_annotations WHERE page_id = ?1",
        "DELETE FROM pages WHERE id = ?1",
    ] {
        tx.execute(sql, params![id]).map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct StorageCleanupOpts {
    pub trash: bool,
    pub trash_max_age_days: Option<i64>,
    pub orphan_attachments: bool,
    pub orphan_grace_hours: Option<i64>,
    pub expired_snapshots: bool,
    pub snapshot_max_age_days: Option<i64>,
}

#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct StorageCleanupOut {
    pub trash: Option<serde_json::Value>,
    pub orphans: Option<serde_json::Value>,
    pub snapshots: Option<serde_json::Value>,
}

#[tauri::command]
pub fn storage_cleanup(
    state: State<'_, DbState>,
    workspace_id: String,
    opts: StorageCleanupOpts,
) -> CmdResult<StorageCleanupOut> {
    let mut conn = lock_write(&state)?;
    let ws = workspace_id.as_str();
    let day_ms: i64 = 24 * 3600 * 1000;
    let mut out = StorageCleanupOut::default();

    if opts.expired_snapshots {
        let cutoff = now_ms() - opts.snapshot_max_age_days.unwrap_or(90).max(0) * day_ms;
        let rows: Vec<(String, i64)> = {
            let mut stmt = conn
                .prepare(
                    "SELECT p.id, coalesce(a.size, 0) FROM pages p
                     LEFT JOIN attachments a ON a.id = p.snapshot_attachment_id
                     WHERE p.workspace_id = ?1 AND p.snapshot_attachment_id IS NOT NULL
                       AND coalesce(a.created_at, p.created_at) <= ?2",
                )
                .map_err(|e| e.to_string())?;
            let mapped = stmt
                .query_map(params![ws, cutoff], |r| {
                    Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?))
                })
                .map_err(|e| e.to_string())?;
            mapped.collect::<Result<_, _>>().map_err(|e| e.to_string())?
        };
        let bytes: i64 = rows.iter().map(|r| r.1).sum();
        for (id, _) in &rows {
            conn.execute(
                "UPDATE pages SET snapshot_attachment_id = NULL WHERE id = ?1",
                params![id],
            )
            .map_err(|e| e.to_string())?;
        }
        out.snapshots = Some(serde_json::json!({ "pages": rows.len(), "bytes": bytes }));
    }

    if opts.trash {
        let cutoff = opts.trash_max_age_days.map(|d| now_ms() - d * day_ms);
        let mut purged = 0i64;
        let mut bytes = 0i64;
        let mut skipped = 0i64;
        for _ in 0..20 {
            let rows: Vec<(String, i64, bool)> = {
                let mut stmt = conn
                    .prepare(
                        "SELECT p.id,
                                coalesce(length(cast(d.content_json as blob)), 0),
                                EXISTS (SELECT 1 FROM pages c
                                        WHERE (c.parent_id = p.id OR c.database_id = p.id)
                                          AND c.deleted_at IS NULL)
                         FROM pages p LEFT JOIN page_docs d ON d.page_id = p.id
                         WHERE p.workspace_id = ?1 AND p.deleted_at IS NOT NULL
                           AND (?2 IS NULL OR p.deleted_at <= ?2)",
                    )
                    .map_err(|e| e.to_string())?;
                let mapped = stmt
                    .query_map(params![ws, cutoff], |r| {
                        Ok((
                            r.get::<_, String>(0)?,
                            r.get::<_, i64>(1)?,
                            r.get::<_, bool>(2)?,
                        ))
                    })
                    .map_err(|e| e.to_string())?;
                mapped.collect::<Result<_, _>>().map_err(|e| e.to_string())?
            };
            let purgeable: Vec<&(String, i64, bool)> =
                rows.iter().filter(|r| !r.2).collect();
            skipped = (rows.len() - purgeable.len()) as i64;
            if purgeable.is_empty() {
                break;
            }
            let tx = conn.transaction().map_err(|e| e.to_string())?;
            for (id, doc_bytes, _) in &purgeable {
                purge_page_tx(&tx, id)?;
                purged += 1;
                bytes += doc_bytes;
            }
            tx.commit().map_err(|e| e.to_string())?;
            if skipped == 0 {
                break;
            }
        }
        out.trash = Some(serde_json::json!({
            "pages": purged, "bytes": bytes, "skipped": skipped
        }));
    }

    if opts.orphan_attachments {
        let grace_ms = opts.orphan_grace_hours.unwrap_or(24).max(0) * 3600 * 1000;
        let cutoff = now_ms() - grace_ms;
        let (attachments, referenced, snapshot_ids) = attachment_inventory(&conn, ws)?;
        let targets: Vec<&AttachmentRow> = attachments
            .iter()
            .filter(|a| {
                !referenced.contains(&a.id)
                    && !snapshot_ids.contains(&a.id)
                    && a.created_at <= cutoff
            })
            .collect();
        let kept = attachments
            .iter()
            .filter(|a| !referenced.contains(&a.id) && a.created_at > cutoff)
            .count();
        let bytes: i64 = targets.iter().map(|a| a.size).sum();
        for a in &targets {
            conn.execute("DELETE FROM attachments WHERE id = ?1", params![a.id])
                .map_err(|e| e.to_string())?;
        }
        out.orphans = Some(serde_json::json!({
            "count": targets.len(), "bytes": bytes, "keptInGrace": kept
        }));
    }
    Ok(out)
}

#[cfg(test)]
mod data_dir_tests {
    use super::*;

    fn inputs() -> DataDirInputs {
        DataDirInputs {
            mobile: false,
            home_dir: Some(PathBuf::from("/home/u")),
            app_data_dir: PathBuf::from("/home/u/.local/share/app.migu"),
            custom_dir: None,
            home_migration_declined: false,
            home_db_exists: false,
            legacy_default_db_exists: false,
        }
    }

    #[test]
    fn fresh_user_defaults_to_home_migu() {
        let r = resolve_data_dir_pure(&inputs());
        assert_eq!(r.default_dir, PathBuf::from("/home/u/Migu"));
        assert_eq!(r.current_dir, PathBuf::from("/home/u/Migu"));
        assert!(!r.migration_pending && !r.using_legacy_default && !r.is_custom);
    }

    #[test]
    fn legacy_data_stays_put_and_prompts_migration() {
        let mut i = inputs();
        i.legacy_default_db_exists = true;
        let r = resolve_data_dir_pure(&i);
        assert_eq!(r.current_dir, i.app_data_dir);
        assert_eq!(r.default_dir, PathBuf::from("/home/u/Migu"));
        assert!(r.migration_pending && r.using_legacy_default && !r.is_custom);
    }

    #[test]
    fn declined_migration_keeps_legacy_without_prompting() {
        let mut i = inputs();
        i.legacy_default_db_exists = true;
        i.home_migration_declined = true;
        let r = resolve_data_dir_pure(&i);
        assert_eq!(r.current_dir, i.app_data_dir);
        assert!(!r.migration_pending && r.using_legacy_default);
    }

    #[test]
    fn home_db_wins_over_legacy() {
        let mut i = inputs();
        i.legacy_default_db_exists = true;
        i.home_db_exists = true;
        let r = resolve_data_dir_pure(&i);
        assert_eq!(r.current_dir, PathBuf::from("/home/u/Migu"));
        assert!(!r.migration_pending && !r.using_legacy_default);
    }

    #[test]
    fn custom_dir_unaffected() {
        let mut i = inputs();
        i.custom_dir = Some("/data/my-migu".into());
        i.legacy_default_db_exists = true;
        let r = resolve_data_dir_pure(&i);
        assert_eq!(r.current_dir, PathBuf::from("/data/my-migu"));
        assert_eq!(r.default_dir, PathBuf::from("/home/u/Migu"));
        assert!(r.is_custom && !r.migration_pending);
    }

    #[test]
    fn mobile_stays_in_sandbox() {
        let mut i = inputs();
        i.mobile = true;
        i.legacy_default_db_exists = true;
        i.custom_dir = Some("/data/my-migu".into());
        let r = resolve_data_dir_pure(&i);
        assert_eq!(r.current_dir, i.app_data_dir);
        assert_eq!(r.default_dir, i.app_data_dir);
        assert!(!r.migration_pending && !r.is_custom);
    }

    #[test]
    fn no_home_dir_falls_back_to_app_data() {
        let mut i = inputs();
        i.home_dir = None;
        i.legacy_default_db_exists = true;
        let r = resolve_data_dir_pure(&i);
        assert_eq!(r.current_dir, i.app_data_dir);
        assert!(!r.migration_pending);
    }

    #[test]
    fn export_path_validation() {
        let dir = std::env::temp_dir();
        assert!(validate_export_path(&dir.join("页面.md")).is_ok());
        assert!(validate_export_path(&dir.join("ws.zip")).is_ok());
        assert!(validate_export_path(&dir.join("board.PNG")).is_ok());
        assert!(validate_export_path(&dir.join("evil.sh")).is_err());
        assert!(validate_export_path(&PathBuf::from("relative.md")).is_err());
        assert!(validate_export_path(&PathBuf::from("/etc/cron.md")).is_err());
        assert!(validate_export_path(&dir.join("no-such-dir/x.md")).is_err());
    }

    #[test]
    fn db_file_state_distinguishes_empty_bad_usable() {
        let dir = std::env::temp_dir().join(format!("migu-dbstate-{}", now_ms()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join(DB_FILE_NAME);
        assert_eq!(db_file_state(&path), DbFileState::Missing);
        std::fs::write(&path, b"").unwrap();
        assert_eq!(db_file_state(&path), DbFileState::Empty);
        std::fs::write(&path, b"not a sqlite database at all........").unwrap();
        assert!(matches!(db_file_state(&path), DbFileState::Invalid(_)));
        // 有效库但无工作区 = 空壳；建工作区后 = 可用
        std::fs::remove_file(&path).unwrap();
        let conn = open_db_at(&path).unwrap();
        conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);").unwrap();
        drop(conn);
        assert_eq!(db_file_state(&path), DbFileState::Empty);
        let conn = open_db_at(&path).unwrap();
        conn.execute(
            "INSERT INTO workspaces (id, name, created_at, updated_at, sync_state)
             VALUES ('w1', 'ws', 0, 0, 'local')",
            [],
        )
        .unwrap();
        conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);").unwrap();
        drop(conn);
        assert_eq!(db_file_state(&path), DbFileState::Usable);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn db_file_state_wal_does_not_bypass_main_validation() {
        let dir = std::env::temp_dir().join(format!("migu-dbstate-wal-{}", now_ms()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join(DB_FILE_NAME);
        let wal = dir.join(format!("{DB_FILE_NAME}-wal"));
        // 垃圾主库 + 非空 WAL：不能判 Usable
        std::fs::write(&path, b"not a sqlite database at all........").unwrap();
        std::fs::write(&wal, b"junk wal content").unwrap();
        assert!(matches!(db_file_state(&path), DbFileState::Invalid(_)));
        // 0 字节主库 + 非空 WAL：异常残留，不是空壳
        std::fs::write(&path, b"").unwrap();
        assert!(matches!(db_file_state(&path), DbFileState::Invalid(_)));
        std::fs::remove_file(&path).unwrap();
        std::fs::remove_file(&wal).unwrap();
        // 有效空壳库带未合并 WAL：仍是 Empty，不被 WAL 抬成 Usable
        let conn = open_db_at(&path).unwrap();
        assert!(
            std::fs::metadata(&wal).map(|m| m.len() > 0).unwrap_or(false),
            "前置条件：WAL 应非空"
        );
        assert_eq!(db_file_state(&path), DbFileState::Empty);
        // 建工作区（只进 WAL、未 checkpoint）：可用
        conn.execute(
            "INSERT INTO workspaces (id, name, created_at, updated_at, sync_state)
             VALUES ('w1', 'ws', 0, 0, 'local')",
            [],
        )
        .unwrap();
        assert_eq!(db_file_state(&path), DbFileState::Usable);
        drop(conn);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn percent_decode_roundtrip() {
        assert_eq!(
            percent_decode("%2Fhome%2Fu%2F%E6%A1%8C%E9%9D%A2%2Fa.md").unwrap(),
            "/home/u/桌面/a.md"
        );
        assert!(percent_decode("%zz").is_err());
    }
}
