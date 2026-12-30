//! 单次消费的大字段暂存。只在内存中保留，按声明字节数预占总额度。
use serde::de::DeserializeOwned;
use std::collections::{hash_map::RandomState, HashMap};
use std::hash::BuildHasher;
use std::sync::{LazyLock, Mutex, MutexGuard, Once};
use std::time::{Duration, Instant};

const MAX_BYTES: usize = 64 * 1024 * 1024;
const MAX_TOTAL: usize = 128 * 1024 * 1024;
const CHUNK_BYTES: usize = 56 * 1024;
const TTL: Duration = Duration::from_secs(120);
const INVALID: &str = "IPC 上传无效或已过期";

struct Upload {
    command: String,
    bytes: usize,
    chunks: usize,
    json: String,
    touched: Instant,
}

type Pending = HashMap<String, Upload>;
static PENDING: LazyLock<Mutex<Pending>> = LazyLock::new(Mutex::default);

/// 每次取锁先收回过期配额；定时清理覆盖窗口退出后再无调用的情况。
fn pending() -> MutexGuard<'static, Pending> {
    let mut entries = PENDING.lock().unwrap_or_else(|e| e.into_inner());
    entries.retain(|_, entry| entry.touched.elapsed() < TTL);
    entries
}

/// 上传仅限受支持的命令，避免将任意外部字符串写入日志。
#[tauri::command]
pub fn ipc_upload_begin(command: String, bytes: usize) -> Result<String, String> {
    if !matches!(
        command.as_str(),
        "model_stream"
            | "session_db_save"
            | "session_db_import_legacy"
            | "cache_write_atomic"
            | "journal_replace"
            | "workspace_apply_patch"
            | "workspace_write_file"
            | "artifact_write"
            | "artifact_write_bytes"
            | "audio_checkpoint_save"
            | "document_attachment_save"
            | "cache_write"
            | "cache_append"
    ) || !(1..=MAX_BYTES).contains(&bytes)
    {
        return Err(INVALID.into());
    }
    static CLEANER: Once = Once::new();
    CLEANER.call_once(|| {
        tauri::async_runtime::spawn(async {
            loop {
                tokio::time::sleep(Duration::from_secs(30)).await;
                drop(pending());
            }
        });
    });
    let mut entries = pending();
    if entries.len() >= 16
        || entries.values().map(|entry| entry.bytes).sum::<usize>() + bytes > MAX_TOTAL
    {
        return Err("IPC 上传暂存额度不足".into());
    }
    let id = format!(
        "{:016x}{:016x}",
        RandomState::new().hash_one(0),
        RandomState::new().hash_one(1)
    );
    crate::trace::write(&format!("IPC begin command={command} bytes={bytes}"));
    entries.insert(
        id.clone(),
        Upload {
            command,
            bytes,
            chunks: 0,
            json: String::with_capacity(bytes),
            touched: Instant::now(),
        },
    );
    Ok(id)
}

/// 拒绝重复、乱序、空片和越界；错误后不再接受该上传的任何部分。
#[tauri::command]
pub fn ipc_upload_append(upload_id: String, index: usize, chunk: String) -> Result<(), String> {
    let mut entries = pending();
    let entry = entries.get_mut(&upload_id).ok_or(INVALID)?;
    if index != entry.chunks
        || index >= MAX_BYTES / (CHUNK_BYTES / 4) + 1
        || chunk.is_empty()
        || chunk.len() > CHUNK_BYTES
        || entry.json.len() + chunk.len() > entry.bytes
    {
        entries.remove(&upload_id);
        return Err(INVALID.into());
    }
    entry.json.push_str(&chunk);
    entry.chunks += 1;
    entry.touched = Instant::now();
    Ok(())
}

/// 请求取消或原命令失败时幂等释放。
#[tauri::command]
pub fn ipc_upload_drop(upload_id: String) {
    pending().remove(&upload_id);
}

/// 内联参数与上传互斥；取出后在锁外解析，错误消息不包含正文。
pub(crate) fn resolve<T: DeserializeOwned>(
    command: &str,
    inline: Option<T>,
    upload_id: Option<String>,
) -> Result<T, String> {
    let Some(id) = upload_id else {
        return inline.ok_or_else(|| INVALID.into());
    };
    let entry = pending().remove(&id).ok_or(INVALID)?;
    if inline.is_some() || entry.command != command || entry.json.len() != entry.bytes {
        return Err(INVALID.into());
    }
    crate::trace::write(&format!(
        "IPC upload command={} bytes={} chunks={}",
        entry.command, entry.bytes, entry.chunks
    ));
    serde_json::from_str(&entry.json).map_err(|_| "IPC 上传数据格式无效".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    const CMD: &str = "journal_replace";

    #[test]
    fn consumes_exact_bytes_once() {
        let json = "\"测试\"";
        let id = ipc_upload_begin(CMD.into(), json.len()).unwrap();
        ipc_upload_append(id.clone(), 0, "\"测".into()).unwrap();
        ipc_upload_append(id.clone(), 1, "试\"".into()).unwrap();
        assert_eq!(
            resolve::<String>(CMD, None, Some(id.clone())).unwrap(),
            "测试"
        );
        assert!(resolve::<String>(CMD, None, Some(id)).is_err());
        assert_eq!(resolve(CMD, Some(42), None).unwrap(), 42);
    }

    #[test]
    fn rejects_invalid_or_abandoned_uploads() {
        assert!(ipc_upload_begin(CMD.into(), MAX_BYTES + 1).is_err());
        assert!(ipc_upload_begin("unknown".into(), 1).is_err());
        for command in [
            "cache_write",
            "cache_append",
            "cache_write_atomic",
            "session_db_save",
            "model_stream",
        ] {
            ipc_upload_drop(ipc_upload_begin(command.into(), 1).unwrap());
        }
        let start = || ipc_upload_begin(CMD.into(), 2).unwrap();
        for (index, chunk) in [(1, "x"), (0, "abc"), (0, "")] {
            let id = start();
            assert!(ipc_upload_append(id.clone(), index, chunk.into()).is_err());
            assert!(!pending().contains_key(&id));
        }
        let id = start();
        assert!(resolve::<String>(CMD, None, Some(id)).is_err());
        let id = start();
        ipc_upload_append(id.clone(), 0, "42".into()).unwrap();
        assert!(resolve::<usize>("model_stream", None, Some(id)).is_err());
        let id = start();
        pending().get_mut(&id).unwrap().touched -= TTL;
        assert!(!pending().contains_key(&id));
        let id = start();
        ipc_upload_drop(id.clone());
        assert!(!pending().contains_key(&id));
    }
}
