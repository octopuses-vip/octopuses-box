//! 模型服务请求代理。
//!
//! 桌面窗口（WKWebView）里直接 `fetch` 模型网关会被跨域校验拦下：管理端下发的网关在**成功响应**
//! 中回了两条 `Access-Control-Allow-Origin`，而该响应头不是列表型头，按 Fetch 规范出现多个取值
//! 即判定为跨域失败，前端只能拿到 `TypeError: Load failed`（失败响应只回一条，所以 401 反而「正常」）。
//! 第三方网关的行为客户端改不了，因此把模型请求整体挪到 Rust 侧发起，前端只消费回传结果。
//!
//! 这里刻意**不解析 OpenAI 协议**：请求体仍由前端构造，Rust 只负责「注入 Bearer、发出去、
//! 把原始 SSE 文本按块回传」。协议实现只在前端存在一份，避免两处各写一遍再各自维护。

use std::collections::HashMap;
use std::sync::{Mutex, MutexGuard};

use futures::channel::oneshot;
use futures::StreamExt;
use serde::Serialize;
use serde_json::Value;
use tauri::{AppHandle, Manager};

use crate::client_api::client_for;

/// 流式分片的事件名；前端按事件里的 `requestId` 区分并行会话
const STREAM_EVENT: &str = "model-stream";

/// 进行中请求的取消句柄表。
///
/// 停止按钮与请求超时都要能**即时**掐断上游连接：`reqwest` 的响应流只有被丢弃时才关闭，
/// 单靠前端不再消费并不会让上游停下来，因此把取消信号的发送端托管在这里，
/// 由 [`model_abort`] 取出并触发。
#[derive(Default)]
pub struct ModelProxyState {
    requests: Mutex<Requests>,
}

#[derive(Default)]
struct Requests {
    inflight: HashMap<String, (oneshot::Sender<()>, Option<String>)>,
    interrupted: HashMap<String, (std::time::Instant, String)>,
}

impl ModelProxyState {
    /// 取消、结束、换页在同一把锁下竞争，只有换页先到才允许恢复。
    fn requests(&self) -> MutexGuard<'_, Requests> {
        self.requests
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// 登记一次请求，返回取消信号的接收端供请求任务 `select!` 监听
    pub(crate) fn begin(&self, request_id: &str) -> oneshot::Receiver<()> {
        self.begin_stream(request_id, None)
    }

    fn begin_stream(&self, request_id: &str, ticket: Option<String>) -> oneshot::Receiver<()> {
        let (sender, receiver) = oneshot::channel();
        self.requests().inflight.insert(
            request_id.to_string(),
            (sender, ticket.filter(|t| !t.is_empty() && t.len() <= 2048)),
        );
        receiver
    }

    /// 注销一次请求；正常结束与主动中断都要调用，否则句柄表会一直增长
    pub(crate) fn finish(&self, request_id: &str) {
        self.requests().inflight.remove(request_id);
    }

    /// 主动停止也撤销刚交接、尚未领取的请求。
    fn cancel(&self, request_id: &str) {
        let mut requests = self.requests();
        requests.interrupted.remove(request_id);
        if let Some((sender, _)) = requests.inflight.remove(request_id) {
            let _ = sender.send(());
        }
    }

    /// 只交接标记过的普通对话流。丢弃 sender 使旧任务的 select! 停止等待上游。
    pub(crate) fn main_page_started(&self) -> usize {
        let mut requests = self.requests();
        let Requests { inflight, interrupted } = &mut *requests;
        interrupted.clear();
        let now = std::time::Instant::now();
        inflight.retain(|id, (_, ticket)| match ticket.take() {
            Some(value) => {
                interrupted.insert(id.clone(), (now, value));
                false
            }
            None => true,
        });
        interrupted.len()
    }

    /// 只在本进程留存一次；不依赖 pid 或前端持久化的「运行中」标记。
    fn take_interrupted(&self) -> Vec<String> {
        self.requests()
            .interrupted
            .drain()
            .filter_map(|(_, (at, value))| (at.elapsed().as_secs() < 90).then_some(value))
            .collect()
    }
}

/// 新页面只可领取主窗口自己的交接信息，不返回请求体、响应或连接密钥。
#[tauri::command]
pub fn take_interrupted_streams(
    window: tauri::WebviewWindow,
    state: tauri::State<'_, ModelProxyState>,
) -> Vec<String> {
    if window.label() != crate::tray::MAIN_WINDOW {
        return Vec::new();
    }
    let mut tickets = state.take_interrupted();
    tickets.extend(crate::run_tickets::take());
    tickets
}

/// 回传给前端的流式事件。
///
/// 各类字段一次性备好并跳过 `None`：前端按 `kind` 分发即可，不必为每种事件准备不同形状的类型。
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct StreamEvent<'a> {
    /// 事件种类：`chunk` / `done` / `httpError` / `error` / `aborted`
    kind: &'a str,
    /// 关联的请求 id
    request_id: &'a str,
    /// `chunk` 携带的原始 SSE 文本
    #[serde(skip_serializing_if = "Option::is_none")]
    text: Option<String>,
    /// `httpError` 携带的上游状态码
    #[serde(skip_serializing_if = "Option::is_none")]
    status: Option<u16>,
    /// `httpError` 携带的上游响应体原文
    #[serde(skip_serializing_if = "Option::is_none")]
    body: Option<String>,
    /// `error` 携带的传输层失败原因
    #[serde(skip_serializing_if = "Option::is_none")]
    message: Option<String>,
}

/// 构造一个只填了必填字段的事件，其余字段由调用处按需补齐
fn event<'a>(kind: &'a str, request_id: &'a str) -> StreamEvent<'a> {
    StreamEvent {
        kind,
        request_id,
        text: None,
        status: None,
        body: None,
        message: None,
    }
}

// 请求 id 最坏转义占 3 KiB，另留 1 KiB 给事件字段与 Tauri 封装。
const MAX_REQUEST_ID_BYTES: usize = 512;
const STREAM_FIELD_BYTES: usize = 56 * 1024;

/// 按 serde_json 字符串转义后的字节数取前缀，不在 UTF-8 字符内部切分。
fn stream_prefix(text: &str) -> usize {
    let mut remaining = STREAM_FIELD_BYTES;
    for (index, ch) in text.char_indices() {
        let size = match ch {
            '"' | '\\' | '\n' | '\r' | '\t' | '\x08' | '\x0c' => 2,
            '\x00'..='\x1f' => 6,
            _ => ch.len_utf8(),
        };
        if size > remaining {
            return index;
        }
        remaining -= size;
    }
    text.len()
}

/// SSE 只切传输边界；错误终态只能发送一次，保留状态码与可容纳的诊断前缀。
fn bounded_events<'a>(mut item: StreamEvent<'a>, mut send: impl FnMut(StreamEvent<'a>)) {
    if let Some(text) = item.text.take() {
        let mut rest = text.as_str();
        while !rest.is_empty() {
            let (part, tail) = rest.split_at(stream_prefix(rest));
            let mut chunk = event("chunk", item.request_id);
            chunk.text = Some(part.to_owned());
            send(chunk);
            rest = tail;
        }
        return;
    }
    if let Some(detail) = item.body.as_mut().or(item.message.as_mut()) {
        detail.truncate(stream_prefix(detail));
    }
    send(item);
}

/// 发送一个流式事件；窗口已销毁等情况下发送失败不影响请求本身
fn emit(app: &AppHandle, event: StreamEvent<'_>) {
    // 先注销再发布终态，避免工具已经交给前端时仍被判为等待模型。
    if event.kind != "chunk" {
        app.state::<ModelProxyState>().finish(event.request_id);
    }
    if crate::agent_runtime::forward_event(event.request_id, &event) {
        return;
    }
    bounded_events(event, |part| {
        let _ = crate::ipc_frame::emit(app, STREAM_EVENT, part);
    });
}

/// 发送一个传输层错误事件
fn emit_error(app: &AppHandle, request_id: &str, message: String) {
    let mut failed = event("error", request_id);
    failed.message = Some(message);
    emit(app, failed);
}

/// 从缓冲中取出可安全解码的文本：完整部分立即回传，末尾不完整的多字节字符留待下一块。
///
/// SSE 是 UTF-8 文本，而网络分块不保证落在字符边界上；若直接按块 `from_utf8_lossy`，
/// 被劈开的多字节字符会变成替换字符，正文与思维链里就会出现乱码。
fn take_text(pending: &mut Vec<u8>) -> Option<String> {
    if pending.is_empty() {
        return None;
    }
    match std::str::from_utf8(pending) {
        Ok(text) => {
            let text = text.to_string();
            pending.clear();
            Some(text)
        }
        // 末尾是不完整的多字节序列：先回传它前面的完整部分，剩余字节等下一块补齐
        Err(error) if error.error_len().is_none() => {
            let valid = error.valid_up_to();
            if valid == 0 {
                return None;
            }
            let text = String::from_utf8_lossy(&pending[..valid]).into_owned();
            pending.drain(..valid);
            Some(text)
        }
        // 真正的非法字节（上游编码就不是 UTF-8）：按替换字符处理，避免缓冲无限增长
        Err(_) => {
            let text = String::from_utf8_lossy(pending).into_owned();
            pending.clear();
            Some(text)
        }
    }
}

/// 经 Rust 侧发起一次**流式**模型请求，把原始 SSE 文本按块通过 [`STREAM_EVENT`] 回传。
///
/// 请求体由前端构造（OpenAI 协议只在前端实现一份），这里只做传输与鉴权注入。
/// 上游的非 2xx、传输层错误、主动中断一律以事件回传、命令本身返回 `Ok`——
/// 让前端只需处理一种「流式结果」，不必再区分「命令被拒」和「事件报错」两条路径。
#[tauri::command]
pub async fn model_stream(
    app: AppHandle,
    request_id: String,
    url: String,
    key: String,
    payload: Option<Value>,
    upload_id: Option<String>,
    reload_ticket: Option<String>,
    window: tauri::WebviewWindow,
) -> Result<(), String> {
    if request_id.len() > MAX_REQUEST_ID_BYTES {
        return Err("模型请求编号过长".into());
    }
    let cancel = app.state::<ModelProxyState>().begin_stream(
        &request_id,
        reload_ticket.filter(|_| {
            window.label() == crate::tray::MAIN_WINDOW
                && !crate::agent_runtime::owns_stream(&request_id)
        }),
    );
    // 先登记取消句柄，再解析大包；解析失败也走统一注销路径。
    let result = match crate::ipc_upload::resolve("model_stream", payload, upload_id) {
        Ok(payload) => {
            forward_stream(&app, &request_id, &url, &key, payload, cancel).await;
            Ok(())
        }
        Err(error) => Err(error),
    };
    app.state::<ModelProxyState>().finish(&request_id);
    result
}

/// 流式转发本体：与 [`model_stream`] 拆开，便于「登记 → 转发 → 注销」的时序在命令里一目了然
async fn forward_stream(
    app: &AppHandle,
    request_id: &str,
    url: &str,
    key: &str,
    payload: Value,
    mut cancel: oneshot::Receiver<()>,
) {
    let mut builder = client_for(url)
        .post(url)
        // 浏览器发 fetch 时默认带 `Accept: */*`，这里对齐，避免上游按请求头区分行为
        .header(reqwest::header::ACCEPT, "*/*")
        .header(reqwest::header::CONTENT_TYPE, "application/json")
        .body(payload.to_string());
    if !key.is_empty() {
        builder = builder.bearer_auth(key);
    }

    let sent = tokio::select! {
        _ = &mut cancel => {
            emit(app, event("aborted", request_id));
            return;
        }
        result = builder.send() => result,
    };
    let response = match sent {
        Ok(response) => response,
        Err(error) => {
            emit_error(app, request_id, format!("请求模型服务失败：{error}"));
            return;
        }
    };

    let status = response.status();
    if !status.is_success() {
        let body = response.text().await.unwrap_or_default();
        let mut failed = event("httpError", request_id);
        failed.status = Some(status.as_u16());
        failed.body = Some(body);
        emit(app, failed);
        return;
    }

    let mut stream = response.bytes_stream();
    // 跨块拼接的字节缓冲：文本边界与网络分块边界无关，必须自己攒够再解码
    let mut pending: Vec<u8> = Vec::new();
    loop {
        let next = tokio::select! {
            _ = &mut cancel => {
                emit(app, event("aborted", request_id));
                return;
            }
            item = stream.next() => item,
        };
        match next {
            Some(Ok(bytes)) => {
                pending.extend_from_slice(&bytes);
                if let Some(text) = take_text(&mut pending) {
                    let mut chunk = event("chunk", request_id);
                    chunk.text = Some(text);
                    emit(app, chunk);
                }
            }
            Some(Err(error)) => {
                emit_error(app, request_id, format!("读取模型服务响应失败：{error}"));
                return;
            }
            None => {
                // 收尾：补齐最后一段完整文本（不完整的多字节残留没有意义，直接丢弃）
                if let Some(text) = take_text(&mut pending) {
                    let mut chunk = event("chunk", request_id);
                    chunk.text = Some(text);
                    emit(app, chunk);
                }
                emit(app, event("done", request_id));
                return;
            }
        }
    }
}

/// 中断一次进行中的模型请求（停止按钮、请求超时）。
///
/// 请求已结束时是空操作：前端可能在收到终态事件之后才触发中断，不应因此报错。
#[tauri::command]
pub fn model_abort(app: AppHandle, request_id: String) {
    app.state::<ModelProxyState>().cancel(&request_id);
}

/// 非流式代理的返回体
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelFetchResult {
    /// 上游 HTTP 状态码；被中断时为 0（此时以 `aborted` 为准）
    pub status: u16,
    /// 上游响应体原文，由前端按各自协议解析
    pub body: String,
    /// 是否被调用方主动中断
    pub aborted: bool,
}

/// 经 Rust 侧发起一次**非流式**模型请求（模型列表探测、图像生成、旁路对话）。
///
/// 只放行 `GET` / `POST` / `DELETE`：查询、提交与取消任务，放开任意方法并无用途，
/// 收窄取值也避免把前端传错的方法原样打到上游。
#[tauri::command]
pub async fn model_fetch(
    app: AppHandle,
    request_id: String,
    method: String,
    url: String,
    key: String,
    body: Option<String>,
    timeout_secs: Option<u64>,
) -> Result<ModelFetchResult, String> {
    let http_method = match method.as_str() {
        "GET" => reqwest::Method::GET,
        "POST" => reqwest::Method::POST,
        "DELETE" => reqwest::Method::DELETE,
        other => return Err(format!("不支持的模型请求方法：{other}")),
    };

    let cancel = app.state::<ModelProxyState>().begin(&request_id);
    let timeout = timeout_secs.map(|seconds| std::time::Duration::from_secs(seconds.clamp(1, 600)));
    let result = fetch_once(http_method, &url, &key, body, timeout, cancel).await;
    app.state::<ModelProxyState>().finish(&request_id);
    result
}

/// 非流式转发本体
async fn fetch_once(
    method: reqwest::Method,
    url: &str,
    key: &str,
    body: Option<String>,
    timeout: Option<std::time::Duration>,
    mut cancel: oneshot::Receiver<()>,
) -> Result<ModelFetchResult, String> {
    let mut builder = client_for(url)
        .request(method, url)
        .header(reqwest::header::ACCEPT, "*/*");
    if let Some(timeout) = timeout {
        builder = builder.timeout(timeout);
    }
    if !key.is_empty() {
        builder = builder.bearer_auth(key);
    }
    if let Some(body) = body {
        builder = builder
            .header(reqwest::header::CONTENT_TYPE, "application/json")
            .body(body);
    }

    // A response may send headers and then stall; cancellation and timeout must cover its body too.
    let fetch = async {
        let response = builder
            .send()
            .await
            .map_err(|error| fetch_error("请求", error))?;
        let status = response.status().as_u16();
        let body = response
            .text()
            .await
            .map_err(|error| fetch_error("读取响应", error))?;
        Ok(ModelFetchResult {
            status,
            body,
            aborted: false,
        })
    };
    tokio::select! {
        _ = &mut cancel => {
            return Ok(ModelFetchResult {
                status: 0,
                body: String::new(),
                aborted: true,
            });
        }
        result = fetch => result,
    }
}

/// 经 Rust 侧下载一个 URL 的二进制内容并编码为 base64（图像接口返回 `url` 而非 `b64_json` 时的兜底）。
///
/// 图片是二进制，走 [`model_fetch`] 的 UTF-8 文本通道会把非法字节替换成替换字符、无法还原原图，
/// 因此单独提供按字节读取的命令，返回体 `body` 为 base64 编码。
#[tauri::command]
pub async fn model_fetch_base64(
    app: AppHandle,
    request_id: String,
    url: String,
    key: String,
    timeout_secs: Option<u64>,
) -> Result<ModelFetchResult, String> {
    let cancel = app.state::<ModelProxyState>().begin(&request_id);
    let timeout = timeout_secs.map(|seconds| std::time::Duration::from_secs(seconds.clamp(1, 600)));
    let result = fetch_bytes(&url, &key, timeout, cancel).await;
    app.state::<ModelProxyState>().finish(&request_id);
    result
}

/// 二进制下载本体：按字节读取并 base64 编码，取消与超时同样覆盖响应体。
async fn fetch_bytes(
    url: &str,
    key: &str,
    timeout: Option<std::time::Duration>,
    mut cancel: oneshot::Receiver<()>,
) -> Result<ModelFetchResult, String> {
    let mut builder = client_for(url)
        .get(url)
        .header(reqwest::header::ACCEPT, "*/*");
    if let Some(timeout) = timeout {
        builder = builder.timeout(timeout);
    }
    if !key.is_empty() {
        builder = builder.bearer_auth(key);
    }

    let fetch = async {
        let response = builder
            .send()
            .await
            .map_err(|error| fetch_error("请求", error))?;
        let status = response.status().as_u16();
        let bytes = response
            .bytes()
            .await
            .map_err(|error| fetch_error("读取响应", error))?;
        Ok(ModelFetchResult {
            status,
            body: crate::cache::base64_encode(&bytes),
            aborted: false,
        })
    };
    tokio::select! {
        _ = &mut cancel => {
            return Ok(ModelFetchResult {
                status: 0,
                body: String::new(),
                aborted: true,
            });
        }
        result = fetch => result,
    }
}

/// Preserve the cause of a failed connection instead of displaying only the request URL.
fn fetch_error(stage: &str, error: reqwest::Error) -> String {
    use std::error::Error;
    if error.is_timeout() {
        return format!("模型服务{stage}超时");
    }
    let mut detail = error.to_string();
    let mut cause = error.source();
    for _ in 0..4 {
        let Some(source) = cause else { break };
        let text = source.to_string();
        if !detail.contains(&text) {
            detail.push_str(&format!("：{text}"));
        }
        cause = source.source();
    }
    format!("模型服务{stage}失败：{detail}")
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    #[test]
    fn bounded_events_preserve_sse_and_limit_serialized_terminals() {
        let id = "\x01".repeat(MAX_REQUEST_ID_BYTES);
        let text = "data: {\"正文\":\"界𠮷\\\"}\r\n\r\n\x01\t".repeat(10_000);
        let mut chunk = event("chunk", &id);
        chunk.text = Some(text.clone());
        let mut result = String::new();
        bounded_events(chunk, |part| {
            assert_eq!(part.request_id, id);
            assert_eq!(part.kind, "chunk");
            assert!(serde_json::to_vec(&part).unwrap().len() < 60 * 1024);
            result.push_str(&part.text.unwrap());
        });
        assert_eq!(result, text);
        for kind in ["httpError", "error"] {
            let mut failed = event(kind, &id);
            if kind == "httpError" {
                failed.status = Some(502);
                failed.body = Some(text.clone());
            } else {
                failed.message = Some(text.clone());
            }
            let mut count = 0;
            bounded_events(failed, |part| {
                count += 1;
                assert_eq!(part.kind, kind);
                assert!(serde_json::to_vec(&part).unwrap().len() < 60 * 1024);
                assert!(text.starts_with(&part.body.or(part.message).unwrap()));
            });
            assert_eq!(count, 1);
        }
    }

    /// Reproduce servers that send headers but leave the body pending indefinitely.
    async fn stalled_body_server() -> (String, oneshot::Receiver<()>, tokio::task::JoinHandle<()>) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/status", listener.local_addr().unwrap());
        let (sent, received) = oneshot::channel();
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut request = [0; 2048];
            socket.read(&mut request).await.unwrap();
            socket
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 10\r\n\r\na")
                .await
                .unwrap();
            let _ = sent.send(());
            std::future::pending::<()>().await;
        });
        (url, received, server)
    }

    #[tokio::test]
    async fn fetch_timeout_covers_a_stalled_response_body() {
        let (url, _headers, server) = stalled_body_server().await;
        let (_sender, cancel) = oneshot::channel();
        let result = tokio::time::timeout(
            std::time::Duration::from_secs(2),
            fetch_once(
                reqwest::Method::GET,
                &url,
                "",
                None,
                Some(std::time::Duration::from_millis(100)),
                cancel,
            ),
        )
        .await
        .expect("read must have a deadline");
        server.abort();
        assert!(result.err().expect("must time out").contains("超时"));
    }

    #[tokio::test]
    async fn fetch_cancel_interrupts_body_after_response_headers() {
        let (url, headers, server) = stalled_body_server().await;
        let (sender, cancel) = oneshot::channel();
        let query = tokio::spawn(async move {
            fetch_once(reqwest::Method::GET, &url, "", None, None, cancel).await
        });
        headers.await.unwrap();
        sender.send(()).unwrap();
        let response = tokio::time::timeout(std::time::Duration::from_secs(2), query)
            .await
            .expect("cancel must interrupt the body")
            .unwrap()
            .unwrap();
        server.abort();
        assert!(response.aborted);
        assert_eq!(response.status, 0);
    }

    #[tokio::test]
    async fn fetch_connection_error_keeps_the_underlying_cause() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/status", listener.local_addr().unwrap());
        drop(listener);
        let (_sender, cancel) = oneshot::channel();
        let result = fetch_once(
            reqwest::Method::GET,
            &url,
            "",
            None,
            Some(std::time::Duration::from_secs(2)),
            cancel,
        )
        .await;
        let error = result.err().expect("closed port must fail");
        assert!(
            error.contains("Connection refused")
                || error.contains("os error")
                || error.contains("tcp connect"),
            "{error}"
        );
    }

    #[test]
    fn take_text_passes_through_complete_text() {
        let mut pending = b"data: {\"a\":1}\n\n".to_vec();
        assert_eq!(
            take_text(&mut pending).as_deref(),
            Some("data: {\"a\":1}\n\n")
        );
        assert!(pending.is_empty());
    }

    #[test]
    fn take_text_keeps_incomplete_multibyte_for_next_chunk() {
        // 「你」的 UTF-8 是三字节，这里只给前两字节，必须攒着而不是解成替换字符
        let mut pending = "你".as_bytes()[..2].to_vec();
        assert!(take_text(&mut pending).is_none());
        assert_eq!(pending.len(), 2);

        pending.extend_from_slice(&"你".as_bytes()[2..]);
        assert_eq!(take_text(&mut pending).as_deref(), Some("你"));
        assert!(pending.is_empty());
    }

    #[test]
    fn take_text_emits_valid_prefix_before_incomplete_tail() {
        let mut pending = "好".as_bytes().to_vec();
        pending.extend_from_slice(&"你".as_bytes()[..2]);
        assert_eq!(take_text(&mut pending).as_deref(), Some("好"));
        assert_eq!(pending, "你".as_bytes()[..2].to_vec());
    }

    #[test]
    fn take_text_replaces_invalid_bytes_instead_of_stalling() {
        // 0xFF 在任何位置都是非法字节，不能一直留在缓冲里等「补齐」
        let mut pending = vec![b'a', 0xFF];
        assert_eq!(take_text(&mut pending).as_deref(), Some("a\u{FFFD}"));
        assert!(pending.is_empty());
    }

    #[test]
    fn state_cancel_only_consumes_registered_request() {
        let state = ModelProxyState::default();
        let mut receiver = state.begin("req-1");
        state.cancel("req-1");
        assert!(receiver.try_recv().is_ok());

        // 已注销的请求再次取消是空操作，不应 panic
        state.cancel("req-1");
    }

    #[test]
    fn page_load_only_hands_off_active_tagged_requests_once() {
        let state = ModelProxyState::default();
        let mut other = state.begin("other");
        let mut live = state.begin_stream("live", Some("ticket".into()));
        let _done = state.begin_stream("done", Some("old".into()));
        state.finish("done");
        let _stopped = state.begin_stream("stopped", Some("stop".into()));
        state.cancel("stopped");
        assert!(state.take_interrupted().is_empty());
        assert_eq!(state.main_page_started(), 1);
        assert!(live.try_recv().is_err());
        assert_eq!(other.try_recv(), Ok(None));
        state.finish("live");
        assert!(ModelProxyState::default().take_interrupted().is_empty());
        assert_eq!(state.take_interrupted(), vec!["ticket"]);
        assert!(state.take_interrupted().is_empty());
    }

    #[test]
    fn cancel_late_or_expire_drops_reload_ticket() {
        let state = ModelProxyState::default();
        let _a = state.begin_stream("a", Some("cancel".into()));
        let _b = state.begin_stream("b", Some("expired".into()));
        assert_eq!(state.main_page_started(), 2);
        state.cancel("a");
        state.requests().interrupted.get_mut("b").unwrap().0 -= std::time::Duration::from_secs(91);
        assert!(state.take_interrupted().is_empty());
        let _c = state.begin_stream("c", Some("old page".into()));
        assert_eq!(state.main_page_started(), 1);
        assert_eq!(state.main_page_started(), 0);
        assert!(state.take_interrupted().is_empty());
    }

    #[test]
    fn state_finish_drops_handle() {
        let state = ModelProxyState::default();
        let mut receiver = state.begin("req-2");
        state.finish("req-2");
        state.cancel("req-2");
        assert!(receiver.try_recv().is_err());
    }
}
