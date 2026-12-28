//! 断点只跨 IPC 传一条任务；原始 JSON 字段顺序参与重载指纹，不可重新排序。
use serde::Deserialize;
use serde_json::value::RawValue;
use std::{
    collections::{hash_map::RandomState, HashMap, HashSet},
    fs,
    hash::BuildHasher,
    path::{Path, PathBuf},
    sync::{LazyLock, Mutex, MutexGuard, Once},
    time::{Duration, Instant},
};

static WRITER: Mutex<()> = Mutex::new(());

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Header {
    id: String,
    thread_id: String,
    status: String,
    revision: Option<u64>,
    #[serde(rename = "prompt")]
    _prompt: String,
    #[serde(rename = "attachments")]
    _attachments: Vec<serde::de::IgnoredAny>,
    checkpoint: Option<serde::de::IgnoredAny>,
}

impl Header {
    fn parse(raw: &str) -> Result<Self, String> {
        let header: Self = serde_json::from_str(raw).map_err(|_| "任务日志已损坏")?;
        match header.status.as_str() {
            "queued" | "running" | "success" | "failed" | "aborted" | "recovered" => Ok(header),
            _ => Err("任务日志状态无效".into()),
        }
    }

    fn pending(&self) -> bool {
        matches!(self.status.as_str(), "running" | "queued")
            || (self.status == "failed" && self.checkpoint.is_some())
    }
}

fn location(root: &Path) -> Result<PathBuf, String> {
    let root = root.canonicalize().map_err(|e| e.to_string())?;
    let parent = root.join("tasks");
    fs::create_dir_all(&parent).map_err(|e| e.to_string())?;
    let target = parent.join("run-journal.json");
    if !parent
        .canonicalize()
        .map_err(|e| e.to_string())?
        .starts_with(root)
        || target.is_symlink()
    {
        return Err("任务日志路径越界".into());
    }
    Ok(target)
}

fn load(target: &Path) -> Result<String, String> {
    match fs::read_to_string(target) {
        Ok(data) => Ok(data),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok("[]".into()),
        Err(e) => Err(e.to_string()),
    }
}

fn entries(data: &str) -> Result<Vec<(Header, &RawValue)>, String> {
    let rows: Vec<&RawValue> = serde_json::from_str(data).map_err(|_| "任务日志已损坏")?;
    let mut seen = HashSet::new();
    rows.into_iter()
        .map(|row| {
            let header = Header::parse(row.get())?;
            if !seen.insert(header.id.clone()) {
                return Err("任务日志存在重复编号".into());
            }
            Ok((header, row))
        })
        .collect()
}

// JSON 文本内的引号与反斜线在返回时会再次转义，留出一倍空间及封装余量。
const CHUNK_BYTES: usize = 26 * 1024;
const INLINE_BYTES: usize = CHUNK_BYTES;
const TOTAL_BYTES: usize = 128 * 1024 * 1024;
const TTL: Duration = Duration::from_secs(120);
const INVALID: &str = "任务日志快照无效或已过期";

struct Snapshot {
    data: Box<str>,
    offset: usize,
    touched: Instant,
}

type Reads = HashMap<String, Snapshot>;
static READS: LazyLock<Mutex<Reads>> = LazyLock::new(Mutex::default);

fn snapshots() -> MutexGuard<'static, Reads> {
    let mut reads = READS.lock().unwrap_or_else(|e| e.into_inner());
    reads.retain(|_, read| read.touched.elapsed() < TTL);
    reads
}

/// 小结果仍返回数组文本；大结果仅传清单，后续读取不再访问磁盘。
pub(crate) fn begin_read(response: String, records: usize) -> Result<String, String> {
    let bytes = response.len();
    if bytes <= INLINE_BYTES {
        return Ok(response);
    }
    static CLEANER: Once = Once::new();
    CLEANER.call_once(|| {
        tauri::async_runtime::spawn(async {
            loop {
                tokio::time::sleep(Duration::from_secs(30)).await;
                drop(snapshots());
            }
        });
    });
    let mut reads = snapshots();
    if reads.len() >= 16
        || reads.values().map(|r| r.data.len()).sum::<usize>() + bytes > TOTAL_BYTES
    {
        return Err("任务日志快照暂存额度不足".into());
    }
    let id = format!(
        "{:016x}{:016x}",
        RandomState::new().hash_one(0),
        RandomState::new().hash_one(1)
    );
    reads.insert(
        id.clone(),
        Snapshot {
            data: response.into_boxed_str(),
            offset: 0,
            touched: Instant::now(),
        },
    );
    drop(reads);
    crate::trace::write(&format!(
        "IPC snapshot bytes={bytes} records={records}"
    ));
    Ok(serde_json::json!({"readId": id, "bytes": bytes}).to_string())
}

/// 偏移按 UTF-8 字节计算；乱序、重复或读完均释放快照。
#[tauri::command]
pub fn journal_read_chunk(read_id: String, offset: usize) -> Result<String, String> {
    let mut reads = snapshots();
    let read = reads.get_mut(&read_id).ok_or(INVALID)?;
    if read.offset != offset {
        reads.remove(&read_id);
        return Err(INVALID.into());
    }
    let mut end = (offset + CHUNK_BYTES).min(read.data.len());
    while !read.data.is_char_boundary(end) {
        end -= 1;
    }
    let chunk = read.data[offset..end].to_owned();
    read.offset = end;
    read.touched = Instant::now();
    if end == read.data.len() {
        reads.remove(&read_id);
    }
    Ok(chunk)
}

#[tauri::command]
pub fn journal_read_drop(read_id: String) {
    snapshots().remove(&read_id);
}

#[tauri::command]
pub async fn journal_read(
    path: String,
    id: Option<String>,
    thread_id: Option<String>,
    pending_only: bool,
) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let data = load(&location(Path::new(&path))?)?;
        let rows: Vec<_> = entries(&data)?
            .into_iter()
            .filter(|(h, _)| {
                id.as_ref().is_none_or(|v| v == &h.id)
                    && thread_id.as_ref().is_none_or(|v| v == &h.thread_id)
                    && (!pending_only || h.pending())
            })
            .map(|(_, raw)| raw)
            .collect();
        let bytes =
            2 + rows.len().saturating_sub(1) + rows.iter().map(|r| r.get().len()).sum::<usize>();
        if bytes > TOTAL_BYTES {
            return Err("任务日志读取结果超过暂存上限".into());
        }
        let response = serde_json::to_string(&rows).map_err(|_| "任务日志序列化失败")?;
        begin_read(response, rows.len())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// 在同一临界区校验磁盘版本并替换，拒绝旧 WebView 遗留的迟到写入。
fn replace(root: &Path, contents: &str, expected: Option<u64>) -> Result<(), String> {
    let next = Header::parse(contents)?;
    let raw: &RawValue = serde_json::from_str(contents).map_err(|e| e.to_string())?;
    let _guard = WRITER.lock().map_err(|_| "任务日志写锁不可用")?;
    let target = location(root)?;
    let data = load(&target)?;
    let mut previous = None;
    let mut pending = Vec::new();
    let mut settled = Vec::new();
    for (h, row) in entries(&data)? {
        if h.id == next.id {
            previous = Some(h.revision.unwrap_or(0));
        } else if h.pending() {
            pending.push(row);
        } else {
            settled.push(row);
        }
    }
    if previous != expected
        || next.revision != Some(expected.unwrap_or(0).checked_add(1).ok_or("任务版本无效")?)
    {
        return Err("任务状态已变化，请刷新后重试。".into());
    }
    if next.pending() {
        pending.push(raw);
    } else {
        settled.push(raw);
    }
    settled.drain(..settled.len().saturating_sub(200));
    settled.extend(pending);
    crate::json_store::write_atomic(
        &target,
        &serde_json::to_string(&settled).map_err(|e| e.to_string())?,
    )
}

#[tauri::command]
pub async fn journal_replace(
    window: tauri::WebviewWindow,
    path: String,
    expected: Option<u64>,
    contents: Option<String>,
    upload_id: Option<String>,
    gap: Option<crate::run_tickets::GapTicket>,
) -> Result<(), String> {
    let gap = gap.filter(|_| window.label() == crate::tray::MAIN_WINDOW);
    if let Some(ticket) = &gap {
        ticket.begin();
    }
    tauri::async_runtime::spawn_blocking(move || {
        let write = || {
            let contents = crate::ipc_upload::resolve("journal_replace", contents, upload_id)?;
            replace(Path::new(&path), &contents, expected)
        };
        match gap {
            Some(ticket) => ticket.commit(write),
            None => write(),
        }
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn snapshot_is_stable_across_rewrites_and_released_on_completion() {
        let dir = tempfile::tempdir().unwrap();
        let file = location(dir.path()).unwrap();
        let body = format!(
            r#"[{{"id":"keep","threadId":"a","status":"queued","prompt":"{}","attachments":[],"checkpoint":{{"z":1,"a":2}}}}]"#,
            "汉字𠮷".repeat(100_000)
        );
        fs::write(&file, &body).unwrap();
        let manifest = tauri::async_runtime::block_on(journal_read(
            dir.path().to_string_lossy().into_owned(),
            None,
            Some("a".into()),
            true,
        ))
        .unwrap();
        assert!(manifest.len() < 128);
        let meta: serde_json::Value = serde_json::from_str(&manifest).unwrap();
        assert_eq!(meta["bytes"], body.len());
        let id = meta["readId"].as_str().unwrap().to_owned();
        fs::write(file, "[]").unwrap();
        let mut result = String::new();
        while result.len() < body.len() {
            let chunk = journal_read_chunk(id.clone(), result.len()).unwrap();
            assert!((1..=CHUNK_BYTES).contains(&chunk.len()));
            result.push_str(&chunk);
        }
        assert!(result == body);
        assert!(!snapshots().contains_key(&id));
    }

    #[test]
    fn snapshot_enforces_threshold_order_expiry_and_cancellation() {
        let inline = "x".repeat(INLINE_BYTES);
        assert!(begin_read(inline.clone(), 1).unwrap() == inline);
        let open = || {
            let manifest = begin_read("x".repeat(INLINE_BYTES + 1), 1).unwrap();
            serde_json::from_str::<serde_json::Value>(&manifest).unwrap()["readId"]
                .as_str()
                .unwrap()
                .to_owned()
        };
        let id = open();
        journal_read_chunk(id.clone(), 0).unwrap();
        assert!(journal_read_chunk(id.clone(), 0).is_err());
        assert!(!snapshots().contains_key(&id));
        let id = open();
        snapshots().get_mut(&id).unwrap().touched = Instant::now() - TTL;
        assert!(journal_read_chunk(id, 0).is_err());
        let id = open();
        journal_read_drop(id.clone());
        assert!(journal_read_chunk(id, 0).is_err());
    }

    #[test]
    fn large_history_stays_native_and_only_settled_entries_are_trimmed() {
        let dir =
            std::env::temp_dir().join(format!("octopuses-large-journal-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let file = location(&dir).unwrap();
        let mut history: Vec<_> = (0..201).map(|i| serde_json::json!({
            "id": format!("old-{i}"), "threadId": "old", "status": "success", "prompt": "done", "attachments": []
        })).collect();
        history.push(serde_json::json!({"id":"keep","threadId":"old","status":"queued","prompt":"old","attachments":["a".repeat(10 * 1024 * 1024)]}));
        fs::write(&file, serde_json::to_vec(&history).unwrap()).unwrap();
        let new = r#"{"id":"new","threadId":"a","prompt":"新","status":"running","attachments":[],"revision":1}"#;
        replace(&dir, new, None).unwrap();
        let selected = tauri::async_runtime::block_on(journal_read(
            dir.to_string_lossy().into_owned(),
            Some("new".into()),
            None,
            false,
        ))
        .unwrap();
        assert_eq!(selected, format!("[{new}]"));
        let data = load(&file).unwrap();
        let rows = entries(&data).unwrap();
        assert_eq!(rows.len(), 202);
        assert_eq!(rows[0].0.id, "old-1");
        assert_eq!(rows[200].0.id, "keep");
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn journal_preserves_history_and_rejects_stale_or_corrupt_writes() {
        let dir = std::env::temp_dir().join(format!("octopuses-journal-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let file = location(&dir).unwrap();
        let old = r#"{"id":"old","threadId":"b","prompt":"历史","status":"failed","attachments":[],"checkpoint":{"z":1,"a":2}}"#;
        let new = r#"{"id":"new","threadId":"a","prompt":"新","status":"running","attachments":[],"revision":1}"#;
        fs::write(&file, format!("[{old}]")).unwrap();
        replace(&dir, new, None).unwrap();
        assert_eq!(load(&file).unwrap(), format!("[{old},{new}]"));
        assert!(replace(&dir, new, None).is_err());
        let changed = new.replace("running", "success").replace(":1}", ":2}");
        replace(&dir, &changed, Some(1)).unwrap();
        let result = tauri::async_runtime::block_on(journal_read(
            dir.to_string_lossy().into_owned(),
            None,
            Some("b".into()),
            true,
        ))
        .unwrap();
        assert_eq!(result, format!("[{old}]"));
        for invalid in [format!("[{old},{old}]"), "[{}]".into(), "[".into()] {
            fs::write(&file, &invalid).unwrap();
            assert!(replace(&dir, new, None).is_err());
            assert_eq!(load(&file).unwrap(), invalid);
        }
        fs::remove_dir_all(dir).unwrap();
    }
}
