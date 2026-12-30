//! 每次运行独占一个内置 Node；页面只读快照，不参与工具调用或模型流传输。
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::{BufRead, BufReader, BufWriter, Write};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::{mpsc, LazyLock, Mutex, MutexGuard};
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::ipc::{CallbackFn, InvokeBody, InvokeResponse, InvokeResponseBody};
use tauri::{webview::InvokeRequest, Manager, Webview};

const LINE_BYTES: usize = 48 * 1024;
const PART_BYTES: usize = 8000;
type Sender = mpsc::Sender<Value>;

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    id: String,
    thread_id: String,
    started_at: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    automation_run_id: Option<String>,
}

#[derive(Deserialize)]
struct Input {
    #[serde(rename = "startedAt")]
    started_at: Option<u64>,
    active: Option<Active>,
}

#[derive(Deserialize)]
struct Active {
    #[serde(rename = "automationRunId")]
    automation_run_id: Option<String>,
}

#[derive(Default, Serialize)]
pub struct Snapshot {
    seq: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    state: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    result: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}

impl Snapshot {
    /// 终态在明确确认之前一直可读，换页从 0 重新取最后一次状态。
    fn poll(&self, after: u64) -> Self {
        Self {
            seq: self.seq,
            state: if self.seq > after {
                self.state.clone()
            } else {
                None
            },
            result: self.result.clone(),
            error: self.error.clone(),
        }
    }
}

struct Run {
    entry: Entry,
    scope: String,
    snapshot: Snapshot,
    process: Option<(Child, Sender)>,
}

#[derive(Default)]
struct Registry {
    runs: HashMap<String, Run>,
    closing: bool,
}

impl Registry {
    /// 启动与占位共用一把锁，未确认的终态也占用线程。
    fn check(&self, id: &str, scope: &str, thread: &str) -> Result<(), String> {
        if self.closing || id.is_empty() || thread.is_empty() {
            return Err("无法启动 Agent 运行".into());
        }
        if self.runs.contains_key(id)
            || self
                .runs
                .values()
                .any(|r| r.scope == scope && r.entry.thread_id == thread)
        {
            return Err("该会话已有运行或尚未确认的结果".into());
        }
        Ok(())
    }
}

fn registry() -> MutexGuard<'static, Registry> {
    static REGISTRY: LazyLock<Mutex<Registry>> = LazyLock::new(Mutex::default);
    REGISTRY.lock().unwrap_or_else(|e| e.into_inner())
}

fn main_only(webview: &Webview) -> Result<(), String> {
    if webview.label() != crate::tray::MAIN_WINDOW {
        return Err("仅主窗口可以访问 Agent 运行".into());
    }
    Ok(())
}

/// 仅使用随包分发的解释器，不从工作目录、PATH 或用户传参解析可执行文件。
fn command(webview: &Webview) -> Result<Command, String> {
    let root = if cfg!(debug_assertions) {
        PathBuf::from(env!("CARGO_MANIFEST_DIR"))
    } else {
        webview.path().resource_dir().map_err(|e| e.to_string())?
    };
    let node = root.join(if cfg!(windows) {
        "runtime/node.exe"
    } else {
        "runtime/node"
    });
    let script = root.join("agent/runtime.mjs");
    if !node.is_file() || !script.is_file() {
        return Err("缺少内置 Agent 运行资源".into());
    }
    let mut cmd = Command::new(node);
    cmd.arg(script)
        .env_remove("NODE_OPTIONS")
        .env_remove("NODE_PATH")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    crate::platform::hide_console(&mut cmd);
    Ok(cmd)
}

/// 单写者保证并发 RPC、信号和 SSE 的分片不会交错。
fn write_message(out: &mut impl Write, message: &Value) -> std::io::Result<()> {
    let text = message.to_string();
    if text.len() <= LINE_BYTES {
        writeln!(out, "{text}")?;
    } else {
        let mut rest = text.as_str();
        while !rest.is_empty() {
            let mut end = rest.len().min(PART_BYTES);
            while !rest.is_char_boundary(end) {
                end -= 1;
            }
            let (part, tail) = rest.split_at(end);
            writeln!(out, "{}", json!({"part":part,"last":tail.is_empty()}))?;
            rest = tail;
        }
    }
    out.flush()
}

#[derive(Deserialize)]
#[serde(untagged)]
enum Message {
    Part { part: String, last: bool },
    State { state: String },
    Result { result: String },
    Error { error: String },
    Rpc { rpc: u64, cmd: String, args: Value },
}

/// 仅按完整 JSON 帧派发；禁止把未完成的分片与下一条消息拼接。
fn decode(line: &str, pending: &mut String) -> Result<Option<Message>, String> {
    let invalid = "Agent 运行协议无效";
    if line.len() > LINE_BYTES {
        return Err(invalid.into());
    }
    match serde_json::from_str(line).map_err(|_| invalid)? {
        Message::Part { part, last } if part.len() <= PART_BYTES => {
            pending.push_str(&part);
            if !last {
                return Ok(None);
            }
            let message = serde_json::from_str(pending).map_err(|_| invalid)?;
            pending.clear();
            Ok(Some(message))
        }
        Message::Part { .. } => Err(invalid.into()),
        message if pending.is_empty() => Ok(Some(message)),
        _ => Err(invalid.into()),
    }
}

/// 内部 RPC 只进入业务命令，不能再进入页面代理、运行管理或插件入口。
fn allowed(cmd: &str) -> bool {
    matches!(
        cmd,
        "run_shell"
            | "read_skill"
            | "scan_skills"
            | "scan_agents"
            | "review_github"
            | "context_read_path"
            | "file_read_bytes"
            | "document_attachment_read"
            | "office_render"
            | "web_fetch"
            | "browser_preview_open"
            | "prepare_container"
            | "integration_paths"
            | "usage_record"
            | "usage_summary"
            | "ipc_upload_begin"
            | "ipc_upload_append"
            | "ipc_upload_drop"
    ) || [
        "model_",
        "workspace_",
        "cache_",
        "artifact_",
        "knowledge_",
        "control_",
        "computer_",
        "companion_",
        "mcp_",
        "ssh_",
        "git_",
        "audio_",
        "video_",
        "local_llm_",
        "parallel_",
        "session_db_",
        "journal_",
        "client_",
    ]
    .iter()
    .any(|prefix| cmd.starts_with(prefix))
}

/// 运行不依赖页面生命周期，所有页面重放票据都不应登记。
fn prepare_rpc(cmd: &str, args: &mut Value) -> Result<bool, String> {
    if cmd == "set_run_ticket" {
        return Ok(false);
    }
    if !allowed(cmd) || !args.is_object() {
        return Err("不支持的 Agent RPC".into());
    }
    if cmd == "journal_replace" {
        args["gap"] = Value::Null;
    }
    Ok(true)
}

struct Stream {
    run: String,
    tx: Sender,
}

fn streams() -> MutexGuard<'static, HashMap<String, Stream>> {
    static STREAMS: LazyLock<Mutex<HashMap<String, Stream>>> = LazyLock::new(Mutex::default);
    STREAMS.lock().unwrap_or_else(|e| e.into_inner())
}

pub(crate) fn owns_stream(id: &str) -> bool {
    streams().contains_key(id)
}

/// 路由直到原命令完成才释放，即使 Node 提前退出也不回退到 WebKit。
pub(crate) fn forward_event(id: &str, payload: &impl Serialize) -> bool {
    let Some(tx) = streams().get(id).map(|s| s.tx.clone()) else {
        return false;
    };
    let _ = tx.send(json!({"event":"model-stream","payload":payload}));
    true
}

/// 使用原 handler 的 Rust responder，不执行脚本，也不把 invoke key 传给 Node。
fn dispatch(
    view: &Webview,
    run: &str,
    tx: &Sender,
    rpc: u64,
    cmd: String,
    mut args: Value,
) -> Result<(), String> {
    if !prepare_rpc(&cmd, &mut args)? {
        let _ = tx.send(json!({"rpc":rpc, "value":null}));
        return Ok(());
    }
    let url = if cfg!(windows) {
        "http://tauri.localhost"
    } else {
        "tauri://localhost"
    };
    let url = tauri::Url::parse(url).map_err(|e| e.to_string())?;
    let stream = if cmd == "model_stream" {
        let id = args["requestId"]
            .as_str()
            .ok_or("缺少模型请求编号")?
            .to_owned();
        let mut routes = streams();
        if routes.contains_key(&id) {
            return Err("模型请求编号重复".into());
        }
        routes.insert(
            id.clone(),
            Stream {
                run: run.into(),
                tx: tx.clone(),
            },
        );
        Some(id)
    } else {
        None
    };
    let tx = tx.clone();
    view.clone().on_message(
        InvokeRequest {
            cmd,
            url,
            callback: CallbackFn(0),
            error: CallbackFn(1),
            headers: Default::default(),
            body: InvokeBody::Json(args),
            invoke_key: view.app_handle().invoke_key().to_owned(),
        },
        Box::new(move |_, _, response, _, _| {
            if let Some(id) = stream {
                streams().remove(&id);
            }
            let response = match response {
                InvokeResponse::Ok(InvokeResponseBody::Json(text)) => {
                    serde_json::from_str::<Value>(&text).map_err(|e| e.to_string())
                }
                InvokeResponse::Ok(InvokeResponseBody::Raw(bytes)) => Ok(Value::from(bytes)),
                InvokeResponse::Err(error) => Err(match error.0 {
                    Value::String(s) => s,
                    value => value.to_string(),
                }),
            };
            let _ = tx.send(match response {
                Ok(value) => json!({"rpc":rpc,"value":value}),
                Err(error) => json!({"rpc":rpc,"error":error}),
            });
        }),
    );
    Ok(())
}

fn receive(
    view: &Webview,
    id: &str,
    tx: &Sender,
    mut reader: impl BufRead,
) -> Result<String, String> {
    use std::io::Read;
    let mut pending = String::new();
    let mut line = String::new();
    loop {
        line.clear();
        if reader
            .by_ref()
            .take((LINE_BYTES + 1) as u64)
            .read_line(&mut line)
            .map_err(|e| e.to_string())?
            == 0
        {
            break;
        }
        let line = line.strip_suffix('\n').ok_or("Agent 消息超限或不完整")?;
        let Some(message) = decode(line, &mut pending)? else {
            continue;
        };
        match message {
            Message::State { state } => {
                let mut registry = registry();
                let run = registry.runs.get_mut(id).ok_or("运行已停止")?;
                run.snapshot.seq += 1;
                run.snapshot.state = Some(state);
            }
            Message::Result { result } => return Ok(result),
            Message::Error { error } => return Err(error),
            Message::Rpc { rpc, cmd, args } => {
                if let Err(error) = dispatch(view, id, tx, rpc, cmd, args) {
                    let _ = tx.send(json!({"rpc":rpc,"error":error}));
                }
            }
            Message::Part { .. } => return Err("Agent 不支持嵌套帧".into()),
        }
    }
    Err("Agent 进程意外退出".into())
}

fn stop(run: &mut Run) {
    if let Some((mut child, _)) = run.process.take() {
        let _ = child.kill();
        let _ = child.wait();
    }
}

/// 在接收信号前将初始输入放入队列，首帧永远是 input。
#[tauri::command]
pub async fn agent_start(
    webview: Webview,
    id: String,
    thread_id: String,
    scope: String,
    input: String,
) -> Result<(), String> {
    main_only(&webview)?;
    let metadata: Input = serde_json::from_str(&input).map_err(|_| "Agent 输入无效")?;
    let entry = Entry {
        id: id.clone(),
        thread_id,
        started_at: metadata.started_at.unwrap_or_else(|| {
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_millis() as u64
        }),
        automation_run_id: metadata.active.and_then(|a| a.automation_run_id),
    };
    let mut cmd = command(&webview)?;
    let (tx, rx) = mpsc::channel();
    tx.send(json!({"input":input})).map_err(|e| e.to_string())?;
    let mut registry_guard = registry();
    registry_guard.check(&id, &scope, &entry.thread_id)?;
    let mut child = cmd.spawn().map_err(|e| format!("启动 Agent 失败：{e}"))?;
    let mut out = BufWriter::new(child.stdin.take().unwrap());
    let reader = BufReader::new(child.stdout.take().unwrap());
    registry_guard.runs.insert(
        id.clone(),
        Run {
            entry,
            scope,
            snapshot: Snapshot::default(),
            process: Some((child, tx.clone())),
        },
    );
    drop(registry_guard);
    tauri::async_runtime::spawn_blocking(move || {
        for message in rx {
            if write_message(&mut out, &message).is_err() {
                break;
            }
        }
    });
    tauri::async_runtime::spawn_blocking(move || {
        let result = receive(&webview, &id, &tx, reader);
        let pending: Vec<String> = streams()
            .iter()
            .filter(|(_, s)| s.run == id)
            .map(|(request_id, _)| request_id.clone())
            .collect();
        for request_id in pending {
            crate::model_proxy::model_abort(webview.app_handle().clone(), request_id);
        }
        if let Some(run) = registry().runs.get_mut(&id) {
            stop(run);
            run.snapshot.seq += 1;
            match result {
                Ok(result) => run.snapshot.result = Some(result),
                Err(error) => run.snapshot.error = Some(error),
            }
        }
    });
    Ok(())
}

#[tauri::command]
pub fn agent_list(webview: Webview, scope: String) -> Result<Vec<Entry>, String> {
    main_only(&webview)?;
    Ok(registry()
        .runs
        .values()
        .filter(|run| run.scope == scope)
        .map(|run| run.entry.clone())
        .collect())
}

#[tauri::command]
pub async fn agent_poll(webview: Webview, id: String, after: u64) -> Result<Snapshot, String> {
    main_only(&webview)?;
    Ok(registry()
        .runs
        .get(&id)
        .ok_or("Agent 运行不存在")?
        .snapshot
        .poll(after))
}

#[tauri::command]
pub fn agent_ack(webview: Webview, id: String) -> Result<(), String> {
    main_only(&webview)?;
    let mut registry = registry();
    if registry
        .runs
        .get(&id)
        .is_some_and(|run| run.process.is_some())
    {
        return Err("Agent 尚未结束".into());
    }
    registry.runs.remove(&id);
    Ok(())
}

#[tauri::command]
pub fn agent_signal(webview: Webview, id: String, signal: String) -> Result<(), String> {
    main_only(&webview)?;
    let tx = registry()
        .runs
        .get(&id)
        .and_then(|run| run.process.as_ref())
        .map(|(_, tx)| tx.clone())
        .ok_or("Agent 未运行")?;
    tx.send(json!({"signal":signal}))
        .map_err(|_| "Agent 已退出".into())
}

/// 只有应用真正退出才停止运行，隐藏窗口和页面重载不触发清理。
pub(crate) fn stop_children() {
    let mut registry = registry();
    registry.closing = true;
    for (_, mut run) in registry.runs.drain() {
        stop(&mut run);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn line_boundary_and_utf8_fragments_round_trip() {
        let overhead = json!({"state":""}).to_string().len();
        for text in [
            "x".repeat(LINE_BYTES - overhead),
            "x".repeat(LINE_BYTES - overhead + 1),
            "中文𠀀\n\"\\".repeat(12000),
        ] {
            let packet = json!({"state":text});
            let mut output = Vec::new();
            write_message(&mut output, &packet).unwrap();
            let lines = std::str::from_utf8(&output).unwrap();
            assert_eq!(
                lines.lines().count() == 1,
                packet.to_string().len() <= LINE_BYTES
            );
            let mut pending = String::new();
            let mut results = Vec::new();
            for line in lines.lines() {
                if let Some(message) = decode(line, &mut pending).unwrap() {
                    let Message::State { state } = message else {
                        panic!()
                    };
                    results.push(state);
                }
            }
            assert!(pending.is_empty());
            assert_eq!(results, [text]);
        }
    }

    #[test]
    fn incomplete_frame_cannot_be_followed_by_a_terminal() {
        let mut pending = String::new();
        assert!(decode(r#"{"part":"{","last":false}"#, &mut pending)
            .unwrap()
            .is_none());
        assert!(decode(r#"{"result":"done"}"#, &mut pending).is_err());
    }

    #[test]
    fn terminal_blocks_same_thread_until_ack_and_survives_poll() {
        let mut registry = Registry::default();
        let entry = Entry {
            id: "r".into(),
            thread_id: "t".into(),
            started_at: 123,
            automation_run_id: Some("a".into()),
        };
        assert_eq!(
            serde_json::to_value(&entry).unwrap(),
            json!({"id":"r","threadId":"t","startedAt":123,"automationRunId":"a"})
        );
        let snapshot = Snapshot {
            seq: 2,
            state: Some("latest".into()),
            result: Some("done".into()),
            error: None,
        };
        assert_eq!(snapshot.poll(2).state, None);
        assert_eq!(snapshot.poll(2).result.as_deref(), Some("done"));
        assert_eq!(snapshot.poll(0).state.as_deref(), Some("latest"));
        registry.runs.insert(
            "r".into(),
            Run {
                entry,
                scope: "s".into(),
                snapshot,
                process: None,
            },
        );
        assert!(registry.check("new", "s", "t").is_err());
        assert!(registry.check("new", "other", "t").is_ok());
        assert!(registry.check("r", "other", "t").is_err());
        registry.runs.remove("r");
        assert!(registry.check("new", "s", "t").is_ok());
    }

    #[test]
    fn no_recursive_rpc_or_page_tickets() {
        let mut args = json!({"gap":{"key":"pending"},"contents":"x"});
        assert!(!prepare_rpc("set_run_ticket", &mut args).unwrap());
        assert!(prepare_rpc("journal_replace", &mut args).unwrap());
        assert_eq!(args, json!({"gap":null,"contents":"x"}));
        for command in [
            "agent_start",
            "agent_poll",
            "ipc_frame",
            "plugin:dialog|open",
            "take_interrupted_streams",
        ] {
            assert!(prepare_rpc(command, &mut args).is_err());
        }
    }

    #[test]
    fn stream_events_are_exclusive_even_if_the_process_exits() {
        let (tx, rx) = mpsc::channel();
        let id = "agent-test-stream";
        streams().insert(
            id.into(),
            Stream {
                run: "r".into(),
                tx,
            },
        );
        let payload = json!({"requestId":id,"kind":"chunk","text":"数据"});
        assert!(owns_stream(id));
        assert!(forward_event(id, &payload));
        assert_eq!(
            rx.try_recv().unwrap(),
            json!({"event":"model-stream","payload":payload})
        );
        drop(rx);
        assert!(forward_event(id, &payload));
        streams().remove(id);
        assert!(!forward_event(id, &payload));
    }
}
