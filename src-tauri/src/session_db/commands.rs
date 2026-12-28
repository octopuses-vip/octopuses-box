use std::path::Path;

use super::read::*;
use super::schema::*;
use super::types::*;
use super::usage::*;
use super::write::*;

/// 把一段阻塞型 SQLite 读/写放到后台线程执行，避免同步命令占用主线程（开发者 Jan）。
///
/// 会话库命令此前全是同步 `#[tauri::command]`，在 Tauri 里跑在主线程。子代理并发执行时，
/// 主线程一旦被 `session_db_save` 的 SQLite 写入卡住，子代理的 `execute` 就停在
/// `saveStoredConversation` 这一步，连第一次模型请求都发不出去（表现为主线程「工作中」无限计时、
/// 后端无请求）。统一改造成 `spawn_blocking` 后，阻塞 I/O 落到线程池，主线程不再被占用。
macro_rules! blocking {
    ($body:expr) => {
        tauri::async_runtime::spawn_blocking(move || $body)
            .await
            .map_err(|error| error.to_string())?
    };
}

/// 在 SQLite 后台线程生成一次读取快照，后续分片不再重复查库。
fn session_snapshot(rows: Vec<StoredConversation>, single: bool) -> Result<String, String> {
    let json = if single {
        serde_json::to_string(&rows.first())
    } else {
        serde_json::to_string(&rows)
    }
    .map_err(|error| format!("序列化会话失败: {error}"))?;
    crate::cache::journal::begin_read(json, rows.len())
}

/// 仅读取会话元数据，消息列表保持为空。
#[tauri::command]
pub async fn session_db_list(cache_dir: String) -> Result<String, String> {
    blocking!({
        let rows = read_conversations(Path::new(&cache_dir), None, false)?;
        session_snapshot(rows, false)
    })
}

/// 按主键读取会话及消息，不存在时返回 JSON null。
#[tauri::command]
pub async fn session_db_get(cache_dir: String, id: String) -> Result<String, String> {
    blocking!({
        let rows = read_conversations(Path::new(&cache_dir), Some(&id), true)?;
        session_snapshot(rows, true)
    })
}

/// 在事务开始前完整解析旧会话，上传不完整时不写入迁移标记。
#[tauri::command]
pub async fn session_db_import_legacy(
    cache_dir: String,
    conversations: Option<Vec<StoredConversation>>,
    upload_id: Option<String>,
) -> Result<(), String> {
    blocking!({
        let conversations = crate::ipc_upload::resolve("session_db_import_legacy", conversations, upload_id)?;
        import_legacy(Path::new(&cache_dir), &conversations)
    })
}

/// 确保会话库就绪（目录 / 库不存在则创建并建表）
#[tauri::command]
pub async fn session_db_ensure(cache_dir: String) -> Result<SessionDbInfo, String> {
    blocking!(ensure(Path::new(&cache_dir)))
}

/// 全量读取会话库
#[tauri::command]
pub async fn session_db_load(cache_dir: String) -> Result<String, String> {
    blocking!(session_snapshot(load(Path::new(&cache_dir))?, false))
}

/// 保存单个会话到会话库
#[tauri::command]
pub async fn session_db_save(
    cache_dir: String,
    conversation: Option<StoredConversation>,
    upload_id: Option<String>,
) -> Result<(), String> {
    blocking!({
        let conversation = crate::ipc_upload::resolve("session_db_save", conversation, upload_id)?;
        save(Path::new(&cache_dir), &conversation)
    })
}

/// 从会话库删除单个会话（会话 + 消息 + 片段 + 用量）
#[tauri::command]
pub async fn session_db_delete(cache_dir: String, id: String) -> Result<(), String> {
    blocking!(delete(Path::new(&cache_dir), &id))
}

/// 记录一次运行的 token 用量
#[tauri::command]
pub async fn usage_record(cache_dir: String, record: UsageRecord) -> Result<(), String> {
    blocking!(save_usage(Path::new(&cache_dir), &record))
}

/// 汇总 token 用量；会话与项目过滤条件可省略（省略即不按该维度过滤）
#[tauri::command]
pub async fn usage_summary(
    cache_dir: String,
    conversation_id: Option<String>,
    project_id: Option<String>,
) -> Result<UsageSummary, String> {
    blocking!(summarize_usage(
        Path::new(&cache_dir),
        conversation_id.as_deref(),
        project_id.as_deref(),
    ))
}

/// Restore jobs independently of the lazy-loaded conversation and selected answer version.
#[tauri::command]
pub async fn video_jobs(cache_dir: String) -> Result<Vec<String>, String> {
    blocking!({
        let (db, _) = open(Path::new(&cache_dir))?;
        let mut query = db.prepare("SELECT payload FROM video_job").map_err(|e| e.to_string())?;
        let rows = query.query_map([], |row| row.get(0)).map_err(|e| e.to_string())?;
        rows.collect::<rusqlite::Result<_>>().map_err(|e| e.to_string())
    })
}

/// Reserve a submission before contacting the provider. Updates cannot recreate a deleted job.
#[tauri::command]
pub async fn video_save_job(cache_dir: String, thread_id: String, id: String, payload: String, create: bool) -> Result<(), String> {
    blocking!({
        let (db, _) = open(Path::new(&cache_dir))?;
        let sql = if create {
            "INSERT INTO video_job (payload, id, conversation_id) VALUES (?1, ?2, ?3)"
        } else {
            "UPDATE video_job SET payload = ?1 WHERE id = ?2 AND conversation_id = ?3"
        };
        let count = db.execute(sql, rusqlite::params![payload, id, thread_id]).map_err(|e| e.to_string())?;
        if count == 0 { return Err("视频任务已移除".into()); }
        Ok(())
    })
}
