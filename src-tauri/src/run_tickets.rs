//! 主窗口轮间断点只在本进程交接，不写磁盘，也不保存请求正文。
use std::collections::HashMap;
use std::sync::{LazyLock, Mutex, MutexGuard};
use std::time::Instant;

#[derive(Default)]
struct Tickets {
    active: HashMap<String, String>,
    interrupted: HashMap<String, (Instant, String)>,
}

impl Tickets {
    /// 同一次执行只保留最新断点；取消也撤销尚未领取的交接。
    fn set(&mut self, key: String, ticket: Option<String>) {
        self.interrupted.remove(&key);
        self.active.remove(&key);
        if let Some(value) = ticket.filter(|s| !s.is_empty() && s.len() <= 2048) {
            if !key.is_empty() && key.len() <= 128 {
                self.active.insert(key, value);
            }
        }
    }

    /// 仅换页事件能把运行中的票据变成可领取状态。
    fn interrupt(&mut self, now: Instant) {
        self.interrupted.clear();
        for (key, value) in self.active.drain() {
            self.interrupted.insert(key, (now, value));
        }
    }

    /// 与流式请求交接使用相同的 90 秒领取窗口。
    fn take(&mut self) -> Vec<String> {
        self.interrupted
            .drain()
            .filter_map(|(_, (at, value))| (at.elapsed().as_secs() < 90).then_some(value))
            .collect()
    }
}

static TICKETS: LazyLock<Mutex<Tickets>> = LazyLock::new(Mutex::default);

fn tickets() -> MutexGuard<'static, Tickets> {
    TICKETS.lock().unwrap_or_else(|err| err.into_inner())
}

/// 主窗口登记或撤销已保存的安全断点。
#[tauri::command]
pub fn set_run_ticket(window: tauri::WebviewWindow, key: String, ticket: Option<String>) {
    if window.label() == crate::tray::MAIN_WINDOW {
        tickets().set(key, ticket);
    }
}

/// 主窗口加载时冻结旧页面登记的轮间票据。
pub(crate) fn main_page_started() {
    tickets().interrupt(Instant::now());
}

/// 由主窗口的 take_interrupted_streams 一并领取。
pub(crate) fn take() -> Vec<String> {
    tickets().take()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_latest_live_checkpoint_is_handed_over_once() {
        let mut tickets = Tickets::default();
        for key in ["run", "done", "stop"] {
            tickets.set(key.into(), Some("old".into()));
        }
        tickets.set("run".into(), Some("new".into()));
        tickets.set("done".into(), None);
        assert!(tickets.take().is_empty());
        tickets.interrupt(Instant::now());
        tickets.set("stop".into(), None);
        assert_eq!(tickets.take(), ["new"]);
        assert!(tickets.take().is_empty());
    }

    #[test]
    fn oversized_expired_or_previous_page_tickets_are_discarded() {
        let mut tickets = Tickets::default();
        tickets.set("run".into(), Some("x".repeat(2049)));
        tickets.interrupt(Instant::now());
        assert!(tickets.take().is_empty());
        tickets.set("run".into(), Some("old".into()));
        tickets.interrupt(Instant::now() - std::time::Duration::from_secs(90));
        assert!(tickets.take().is_empty());
        tickets.set("run".into(), Some("old".into()));
        tickets.interrupt(Instant::now());
        tickets.interrupt(Instant::now());
        assert!(tickets.take().is_empty());
    }
}
