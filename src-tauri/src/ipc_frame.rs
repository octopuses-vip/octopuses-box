//! WebView 边界分帧。Rust 内部 on_message 不经此协议；业务命令仍由 Tauri 校验和分发。
use crate::cache::{base64_decode, base64_encode};
use serde::{Deserialize, Serialize};
use std::collections::{hash_map::RandomState, HashMap};
use std::hash::BuildHasher;
use std::sync::{LazyLock, Mutex, Once};
use std::time::{Duration, Instant};
use tauri::ipc::{CallbackFn, InvokeBody, InvokeResponse, InvokeResponseBody};
use tauri::{Emitter, Manager, Webview};

// 42 KiB 原文编码后 56 KiB；回调、命令、令牌及脚本预留 4 KiB。
const PART: usize = 42 * 1024;
const MAX_TOTAL: usize = 512 * 1024 * 1024;
const INVALID: &str = "IPC 分片无效或已过期";

struct Transfer {
    data: Vec<u8>,
    size: usize,
    offset: usize,
    touched: Instant,
}

static PENDING: LazyLock<Mutex<HashMap<String, Transfer>>> = LazyLock::new(Mutex::default);

/// 令牌只在调用页持有，刷新后遗留的双向缓冲均按空闲时间回收。
fn store(data: Vec<u8>, size: usize, offset: usize) -> Result<String, &'static str> {
    static CLEANER: Once = Once::new();
    CLEANER.call_once(|| {
        tauri::async_runtime::spawn(async {
            loop {
                tokio::time::sleep(Duration::from_secs(30)).await;
                PENDING
                    .lock()
                    .unwrap()
                    .retain(|_, t| t.touched.elapsed() < Duration::from_secs(120));
            }
        });
    });
    let mut pending = PENDING.lock().unwrap();
    if pending.len() >= 64 || size > MAX_TOTAL - pending.values().map(|t| t.size).sum::<usize>() {
        return Err("IPC 暂存额度不足");
    }
    let token = format!(
        "{:016x}{:016x}",
        RandomState::new().hash_one(0),
        RandomState::new().hash_one(1)
    );
    pending.insert(
        token.clone(),
        Transfer {
            data,
            size,
            offset,
            touched: Instant::now(),
        },
    );
    Ok(token)
}

/// 只接受顺序续传；末片或异常立即释放，读令牌不能用于追加。
fn advance(token: String, offset: usize, part: Option<Vec<u8>>) -> Result<Step, &'static str> {
    let mut pending = PENDING.lock().unwrap();
    let mut t = pending.remove(&token).ok_or(INVALID)?;
    if offset != t.offset || offset >= t.size {
        return Err(INVALID);
    }
    t.touched = Instant::now();
    let step = match part {
        Some(bytes) if t.data.len() == offset && bytes.len() == PART.min(t.size - offset) => {
            t.data.extend(bytes);
            t.offset = t.data.len();
            if t.offset == t.size {
                return Ok(Step::Dispatch(t.data));
            }
            Step::Reply(token.clone())
        }
        None if t.data.len() == t.size => {
            t.offset = (offset + PART).min(t.size);
            Step::Reply(base64_encode(&t.data[offset..t.offset]))
        }
        _ => return Err(INVALID),
    };
    if t.offset < t.size {
        pending.insert(token, t);
    }
    Ok(step)
}

enum Step {
    Dispatch(Vec<u8>),
    Reply(String),
}

#[derive(Deserialize)]
struct Call {
    cmd: String,
    payload: serde_json::Value,
    headers: HashMap<String, String>,
    raw: bool,
}

/// 首片携带响应类型与总长度；二进制按需逐片编码，不构建整份 base64 副本。
fn response(result: InvokeResponse) -> Result<String, &'static str> {
    let (kind, data) = match result {
        InvokeResponse::Ok(InvokeResponseBody::Json(json)) => ('j', json.into_bytes()),
        InvokeResponse::Ok(InvokeResponseBody::Raw(bytes)) => ('b', bytes),
        InvokeResponse::Err(error) => ('e', error.0.to_string().into_bytes()),
    };
    let size = data.len();
    let first = base64_encode(&data[..size.min(PART)]);
    let token = if size > PART {
        store(data, size, PART)?
    } else {
        String::new()
    };
    Ok(format!("{kind}:{size}:{token}:{first}"))
}

/// 使用来源窗口的 URL 和运行时密钥，不信任前端传来的来源；插件同样走原 ACL。
async fn dispatch(view: Webview, data: Vec<u8>) -> Result<String, &'static str> {
    let call: Call = serde_json::from_slice(&data).map_err(|_| INVALID)?;
    drop(data);
    if call.cmd == "ipc_frame" {
        return Err(INVALID);
    }
    let mut headers = tauri::http::HeaderMap::new();
    for (key, value) in call.headers {
        headers
            .try_insert(
                tauri::http::HeaderName::from_bytes(key.as_bytes()).map_err(|_| INVALID)?,
                value.parse().map_err(|_| INVALID)?,
            )
            .map_err(|_| INVALID)?;
    }
    let body = if call.raw {
        InvokeBody::Raw(serde_json::from_value(call.payload).map_err(|_| INVALID)?)
    } else {
        InvokeBody::Json(call.payload)
    };
    let request = tauri::webview::InvokeRequest {
        cmd: call.cmd,
        url: view.url().map_err(|_| INVALID)?,
        callback: CallbackFn(0),
        error: CallbackFn(1),
        headers,
        body,
        invoke_key: view.app_handle().invoke_key().to_owned(),
    };
    let (tx, rx) = tokio::sync::oneshot::channel();
    view.on_message(
        request,
        Box::new(move |_, _, result, _, _| {
            let _ = tx.send(result);
        }),
    );
    response(rx.await.map_err(|_| "IPC 回调中断")?)
}

/// 仅主窗口使用分片入口。固定长度 ASCII 回包避免 Tauri 的 JS 字符串二次转义。
#[tauri::command]
pub async fn ipc_frame(
    webview: Webview,
    token: String,
    offset: usize,
    size: usize,
    chunk: Option<String>,
) -> Result<String, &'static str> {
    if webview.label() != crate::tray::MAIN_WINDOW || token.len() > 32 || size > MAX_TOTAL {
        return Err(INVALID);
    }
    let part = match chunk {
        Some(text) if !text.is_empty() && text.len() <= PART / 3 * 4 => {
            Some(base64_decode(&text).map_err(|_| INVALID)?)
        }
        Some(_) => return Err(INVALID),
        None => None,
    };
    let step = if token.is_empty() {
        let data = part.ok_or(INVALID)?;
        if offset != 0 || data.len() != size.min(PART) {
            return Err(INVALID);
        }
        if size > PART {
            return store(data, size, PART);
        }
        Step::Dispatch(data)
    } else {
        advance(token, offset, part)?
    };
    match step {
        Step::Dispatch(data) => dispatch(webview, data).await,
        Step::Reply(text) => Ok(text),
    }
}

/// 普通事件保留原结构；超长事件沿用原事件名，按独立编号在监听器内还原。
pub fn emit(app: &tauri::AppHandle, name: &str, event: impl Serialize) -> tauri::Result<()> {
    let json = serde_json::to_string(&event)?;
    if json.len() <= 56 * 1024 && serde_json::to_string(&json)?.len() <= 56 * 1024 {
        return app.emit_str(name, json);
    }
    let id = RandomState::new().hash_one(0).to_string();
    let count = json.len().div_ceil(PART);
    for (index, bytes) in json.as_bytes().chunks(PART).enumerate() {
        app.emit(name, serde_json::json!({"ipcPart": id, "index": index, "count": count, "chunk": base64_encode(bytes)}))?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn replies_round_trip_and_fit_after_escaping() {
        let escaped = serde_json::json!({"msg": "\x00\"\\𠮷".repeat(14000)});
        for (kind, result, expected) in [
            (
                "j",
                InvokeResponse::Ok(InvokeResponseBody::Json(escaped.to_string())),
                escaped.to_string().into_bytes(),
            ),
            (
                "e",
                InvokeResponse::Err(tauri::ipc::InvokeError(escaped.clone())),
                escaped.to_string().into_bytes(),
            ),
            (
                "b",
                InvokeResponse::Ok(InvokeResponseBody::Raw(vec![255; PART + 1])),
                vec![255; PART + 1],
            ),
        ] {
            let reply = response(result).unwrap();
            assert!(serde_json::to_string(&reply).unwrap().len() < 60 * 1024);
            let fields = reply.split(':').collect::<Vec<_>>();
            assert_eq!(fields[0], kind);
            let mut bytes = base64_decode(fields[3]).unwrap();
            while bytes.len() < expected.len() {
                let Step::Reply(chunk) = advance(fields[2].into(), bytes.len(), None).unwrap()
                else {
                    panic!()
                };
                assert!(chunk.len() <= 56 * 1024);
                bytes.extend(base64_decode(&chunk).unwrap());
            }
            assert_eq!(bytes, expected);
            assert!(advance(fields[2].into(), PART, None).is_err());
        }
    }

    #[test]
    fn uploads_reject_wrong_offset_and_consume_once() {
        let token = store(vec![0; PART], PART + 1, PART).unwrap();
        assert!(advance(token.clone(), PART - 1, Some(vec![1])).is_err());
        assert!(advance(token, PART, Some(vec![1])).is_err());
        let token = store(vec![0; PART], PART + 1, PART).unwrap();
        let Step::Dispatch(bytes) = advance(token.clone(), PART, Some(vec![1])).unwrap() else {
            panic!()
        };
        assert_eq!(bytes[PART], 1);
        assert!(advance(token, PART, Some(vec![1])).is_err());
    }
}
