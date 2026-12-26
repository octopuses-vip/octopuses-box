//! 文件搬运与工作区文件通道（开发者 Jan）。
//!
//! 这里只做「把一个已存在的文件搬到另一个位置」「读出文件字节」这类与业务无关的动作，
//! 由三条链路共用，避免导入、导出、预览各写一套复制/读取逻辑：
//!   * 导入：用户拖入或选中的本机图纸 → 会话工作目录的 `imports/` 子目录；
//!   * 导出：产物或工作区里的文件 → 用户在系统「另存为」对话框里选定的位置；
//!   * 预览：工作区里的二进制图纸（STEP / IGES）→ base64 交给前端 WASM 解析。
//!
//! 位置一律用 [`FileLocation`] 描述，读写两侧共用同一套校验：工作区路径走
//! [`workspace::resolve_path`]（拒绝逃逸工作区），产物走调用方给出的产物目录（项目 `output/`
//! 或缓存 `outputs/<日期>/`），本机绝对路径只会在用户主动触发（拖放 / 文件对话框）时出现。

use std::fs;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::cache;
use crate::workspace;

/// 单个导入文件的大小上限。
///
/// 导入会把整个文件复制进工作区，超大文件既拖慢界面也未必是图纸，
/// 因此在边界上直接拒绝，由前端把失败原因原样展示给用户。
const MAX_IMPORT_BYTES: u64 = 200 * 1024 * 1024;
/// 同名文件自动加序号时的最大试探次数，用尽即报错，不做无限循环
const MAX_NAME_ATTEMPTS: u32 = 1000;
const MAX_CONTEXT_BYTES: u64 = 10 * 1024 * 1024;
const MAX_CONTEXT_ENTRIES: usize = 200;

#[derive(Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ContextPathData {
    File {
        name: String,
        encoded: String,
    },
    Folder {
        entries: Vec<String>,
        truncated: bool,
    },
}

/// 函数级说明（开发者 Jan）：执行 resolve_context_path 的单一职责，并返回可供调用方继续处理的结果。
fn resolve_context_path(path: &str, base: Option<&str>) -> Result<PathBuf, String> {
    let path = path.trim();
    if path.is_empty() {
        return Err("上下文路径不能为空".to_string());
    }
    if path == "~" || path.starts_with("~/") || path.starts_with("~\\") {
        let home = std::env::var_os("HOME")
            .or_else(|| std::env::var_os("USERPROFILE"))
            .ok_or_else(|| "无法定位用户主目录，请填写绝对路径".to_string())?;
        return Ok(PathBuf::from(home).join(path.get(2..).unwrap_or("")));
    }
    let target = PathBuf::from(path);
    if target.is_absolute() {
        return Ok(target);
    }
    let root = base
        .filter(|value| !value.trim().is_empty())
        .ok_or_else(|| "相对路径需要会话工作目录，请选择工作目录或填写绝对路径".to_string())?;
    let root = Path::new(root);
    if !root.is_absolute() {
        return Err("会话工作目录必须是绝对路径".to_string());
    }
    Ok(root.join(target))
}

/// 函数级说明（开发者 Jan）：执行 read_context_path 的单一职责，并返回可供调用方继续处理的结果。
fn read_context_path(path: &Path) -> Result<ContextPathData, String> {
    read_context_path_with_limit(path, MAX_CONTEXT_BYTES)
}

/// 知识库可传入用户配置的读取上限；元信息检查与实际读取共用同一限制。
fn read_context_path_with_limit(path: &Path, max_bytes: u64) -> Result<ContextPathData, String> {
    let metadata =
        fs::metadata(path).map_err(|error| format!("读取 {} 失败：{error}", path.display()))?;
    if metadata.is_dir() {
        let iterator = fs::read_dir(path).map_err(|error| format!("读取目录失败：{error}"))?;
        let mut entries = Vec::new();
        for entry in iterator.take(MAX_CONTEXT_ENTRIES + 1) {
            let entry = entry.map_err(|error| format!("读取目录项失败：{error}"))?;
            let suffix = if entry.file_type().map(|kind| kind.is_dir()).unwrap_or(false) {
                "/"
            } else {
                ""
            };
            entries.push(format!("{}{suffix}", entry.file_name().to_string_lossy()));
        }
        let truncated = entries.len() > MAX_CONTEXT_ENTRIES;
        entries.truncate(MAX_CONTEXT_ENTRIES);
        entries.sort();
        return Ok(ContextPathData::Folder { entries, truncated });
    }
    if !metadata.is_file() {
        return Err("上下文只支持普通文件或目录".to_string());
    }
    if metadata.len() > max_bytes {
        return Err(format!("文件超过 {} MB，请调整上传限制或拆分后添加", max_bytes / (1024 * 1024)));
    }
    // take 同时约束检查大小之后仍可能增长的文件，避免一次读取吞掉全部内存。
    let file = fs::File::open(path).map_err(|error| format!("打开文件失败：{error}"))?;
    let mut bytes = Vec::new();
    file.take(max_bytes + 1)
        .read_to_end(&mut bytes)
        .map_err(|error| format!("读取文件失败：{error}"))?;
    if bytes.len() as u64 > max_bytes {
        return Err(format!("文件超过 {} MB，请调整上传限制或拆分后添加", max_bytes / (1024 * 1024)));
    }
    Ok(ContextPathData::File {
        name: file_label(path),
        encoded: cache::base64_encode(&bytes),
    })
}

/// 用户主动附加的会话上下文：只读、限长，不借助 shell，路径规则跟随本机平台。
#[tauri::command]
pub async fn context_read_path(
    path: String,
    base: Option<String>,
    max_file_mb: Option<u64>,
) -> Result<ContextPathData, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let target = resolve_context_path(&path, base.as_deref())?;
        match max_file_mb {
            None => read_context_path(&target),
            Some(limit) if (1..=200).contains(&limit) => read_context_path_with_limit(&target, limit * 1024 * 1024),
            Some(_) => Err("单文件大小上限必须为 1–200 MB".into()),
        }
    })
    .await
    .map_err(|error| format!("读取上下文失败：{error}"))?
}

/// 一个文件所在的位置：三条链路的统一描述。
///
/// 前端传出的键名与其余命令一致用 camelCase，因此各变体单独声明 `rename_all`。
#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum FileLocation {
    /// 会话工作目录内的文件（相对工作区的路径）
    #[serde(rename_all = "camelCase")]
    Workspace { project_path: String, path: String },
    /// 产物目录（项目 `output/` 或缓存 `outputs/<日期>/`）下由模型写出的产物
    #[serde(rename_all = "camelCase")]
    Artifact { dir: String, name: String },
    /// 本机绝对路径
    Absolute { path: String },
}

/// 一次导入的结果：逐项返回，整批不因单项失败而中断
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportOutcome {
    /// 导入前的本机绝对路径
    source: String,
    /// 导入后相对工作区的路径（正斜杠）；失败时空串
    path: String,
    /// 落盘字节数；失败时为 0
    bytes: u64,
    ok: bool,
    /// 失败原因；成功时空串
    error: String,
}

/// 一次另存为 / 读取的结果
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileTransferResult {
    /// 落盘后的绝对路径
    path: String,
    bytes: u64,
}

/// 工作区某个目录下的一项文件（与 `cache::ArtifactInfo` 同形，前端可复用同一套渲染）
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DirEntryInfo {
    /// 文件名（不含路径）
    name: String,
    bytes: u64,
    /// 最后写入时间（Unix 秒）
    modified_at: u64,
}

/* ============================ 路径与校验 ============================ */

/// 校验一个本机绝对路径确实是可读的普通文件
fn ensure_absolute_file(path: &Path) -> Result<(), String> {
    if !path.is_absolute() {
        return Err(format!("需要本机绝对路径：{}", path.display()));
    }
    let meta =
        fs::metadata(path).map_err(|error| format!("读取 {} 失败：{error}", path.display()))?;
    if !meta.is_file() {
        return Err(format!("不是文件：{}", path.display()));
    }
    Ok(())
}

/// 取文件名用于展示与报错；拿不到时退回完整路径
fn file_label(path: &Path) -> String {
    path.file_name()
        .map(|value| value.to_string_lossy().into_owned())
        .unwrap_or_else(|| path.display().to_string())
}

/// 把 [`FileLocation`] 解析成可读的磁盘路径，同时给出供报错使用的展示名
fn resolve_source(source: &FileLocation) -> Result<(String, PathBuf), String> {
    match source {
        FileLocation::Workspace { project_path, path } => {
            let (root, target) = workspace::resolve_path(project_path, path, false)?;
            Ok((workspace::display_path(&root, &target), target))
        }
        FileLocation::Artifact { dir, name } => {
            let target = cache::artifact_path(Path::new(dir), name)?;
            Ok((name.clone(), target))
        }
        FileLocation::Absolute { path } => {
            let target = PathBuf::from(path);
            ensure_absolute_file(&target)?;
            Ok((file_label(&target), target))
        }
    }
}

/// 在目标目录里找一个不冲突的文件名：`cube.step` → `cube (1).step` → `cube (2).step` ……
///
/// 导入的语义是「搬进来」而不是「覆盖」，因此同名一律让位，绝不动工作区里已有的文件。
fn unique_target(dest: &Path, name: &str) -> Result<PathBuf, String> {
    let candidate = dest.join(name);
    if !candidate.exists() {
        return Ok(candidate);
    }
    // 拆成「主干 + 扩展名」再拼序号，保证 `a.step` 得到 `a (1).step` 而不是 `a.step (1)`
    let path = Path::new(name);
    let stem = path
        .file_stem()
        .and_then(|value| value.to_str())
        .unwrap_or(name);
    let extension = path
        .extension()
        .and_then(|value| value.to_str())
        .unwrap_or("");
    for index in 1..=MAX_NAME_ATTEMPTS {
        let file_name = if extension.is_empty() {
            format!("{stem} ({index})")
        } else {
            format!("{stem} ({index}).{extension}")
        };
        let candidate = dest.join(&file_name);
        if !candidate.exists() {
            return Ok(candidate);
        }
    }
    Err(format!("目标目录里同名文件过多，请先清理后再导入：{name}"))
}

/// 复制单个文件进工作区，返回这一项的成败与原因
fn import_one(root: &Path, dest: &Path, source: &str) -> ImportOutcome {
    let failure = |error: String| ImportOutcome {
        source: source.to_string(),
        path: String::new(),
        bytes: 0,
        ok: false,
        error,
    };

    let from = PathBuf::from(source.trim());
    if let Err(error) = ensure_absolute_file(&from) {
        return failure(error);
    }
    let size = fs::metadata(&from).map(|meta| meta.len()).unwrap_or(0);
    if size > MAX_IMPORT_BYTES {
        return failure(format!(
            "文件超过 {} MB 上限：{}",
            MAX_IMPORT_BYTES / (1024 * 1024),
            file_label(&from)
        ));
    }

    let target = match unique_target(dest, &file_label(&from)) {
        Ok(target) => target,
        Err(error) => return failure(error),
    };
    if let Some(parent) = target.parent() {
        if let Err(error) = fs::create_dir_all(parent) {
            return failure(format!("创建目录 {} 失败：{error}", parent.display()));
        }
    }
    match fs::copy(&from, &target) {
        Ok(bytes) => ImportOutcome {
            source: source.to_string(),
            path: workspace::display_path(root, &target),
            bytes,
            ok: true,
            error: String::new(),
        },
        Err(error) => failure(format!("复制到工作区失败：{error}")),
    }
}

/* ============================ Tauri 命令 ============================ */

/// 把一批本机文件复制进工作区的指定子目录（图纸导入用，前端传 `imports`）。
///
/// 逐项返回结果：某个文件不合格（不存在、非文件、超限、重名过多）只记这一项的失败，
/// 其余照常导入——拖进来十个文件只因为一个坏了就全丢，对用户没有好处。
#[tauri::command]
pub async fn workspace_import_files(
    project_path: String,
    dest_dir: String,
    sources: Vec<String>,
) -> Result<Vec<ImportOutcome>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        // 目标目录同样要在工作区内：复用与读写文件一致的相对路径校验
        let (root, dest) = workspace::resolve_path(&project_path, &dest_dir, true)?;
        fs::create_dir_all(&dest)
            .map_err(|error| format!("创建目录 {} 失败：{error}", dest.display()))?;
        Ok(sources
            .iter()
            .map(|source| import_one(&root, &dest, source))
            .collect())
    })
    .await
    .map_err(|error| format!("导入文件失败：{error}"))?
}

/// 把产物 / 工作区文件 / 本机文件另存到用户选定的位置。
///
/// 目标路径来自系统「另存为」对话框，用户已经确认过覆盖，因此这里直接写、不再二次确认。
/// 复制走 `fs::copy`，不让文件内容经 base64 绕一圈。
#[tauri::command]
pub async fn file_save_as(
    source: FileLocation,
    target_path: String,
) -> Result<FileTransferResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let (_, from) = resolve_source(&source)?;
        let target = PathBuf::from(target_path.trim());
        if !target.is_absolute() {
            return Err("另存为的目标必须是绝对路径".to_string());
        }
        if let Some(parent) = target.parent() {
            fs::create_dir_all(parent)
                .map_err(|error| format!("创建目录 {} 失败：{error}", parent.display()))?;
        }
        let bytes = fs::copy(&from, &target)
            .map_err(|error| format!("保存到 {} 失败：{error}", target.display()))?;
        Ok(FileTransferResult {
            path: target.display().to_string(),
            bytes,
        })
    })
    .await
    .map_err(|error| format!("另存为失败：{error}"))?
}

/// 读取一个文件的原始字节，以 base64 返回。
///
/// 二进制文件没法走 `workspace_read_file` 的文本通道（`read_to_string` 读不了 STEP），
/// 这里复用缓存侧同一套 base64，前端 `decodeBase64` 解出 `Uint8Array` 直接交给 WASM 解析。
#[tauri::command]
pub async fn file_read_bytes(source: FileLocation) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let (_, target) = resolve_source(&source)?;
        let bytes = fs::read(&target)
            .map_err(|error| format!("读取 {} 失败：{error}", target.display()))?;
        Ok(cache::base64_encode(&bytes))
    })
    .await
    .map_err(|error| format!("读取文件失败：{error}"))?
}

/// 列出工作区某个目录下的文件（按最后写入时间倒序）。
///
/// 目录不存在视为「空」：`imports/` 是随用随建的，用户还没导入过任何图纸时不该报错。
#[tauri::command]
pub async fn workspace_list_dir(
    project_path: String,
    path: String,
) -> Result<Vec<DirEntryInfo>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let (_, target) = workspace::resolve_path(&project_path, &path, true)?;
        if !target.is_dir() {
            return Ok(Vec::new());
        }
        let entries = fs::read_dir(&target)
            .map_err(|error| format!("读取目录 {} 失败：{error}", target.display()))?;
        let mut out = Vec::new();
        for entry in entries {
            let entry = entry.map_err(|error| format!("读取目录项失败：{error}"))?;
            let meta = entry
                .metadata()
                .map_err(|error| format!("读取文件信息失败：{error}"))?;
            if !meta.is_file() {
                continue;
            }
            let modified_at = meta
                .modified()
                .ok()
                .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|elapsed| elapsed.as_secs())
                .unwrap_or(0);
            out.push(DirEntryInfo {
                name: entry.file_name().to_string_lossy().into_owned(),
                bytes: meta.len(),
                modified_at,
            });
        }
        out.sort_by(|left, right| {
            right
                .modified_at
                .cmp(&left.modified_at)
                .then_with(|| left.name.cmp(&right.name))
        });
        Ok(out)
    })
    .await
    .map_err(|error| format!("列出目录失败：{error}"))?
}

#[cfg(test)]
mod context_tests {
    use super::*;

    struct TestDirectory(PathBuf);
    impl TestDirectory {
/// 函数级说明（开发者 Jan）：执行 new 的单一职责，并返回可供调用方继续处理的结果。
        fn new() -> Self {
            let nonce = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos();
            let path =
                std::env::temp_dir().join(format!("octopuses-context-{}-{nonce}", std::process::id()));
            fs::create_dir_all(&path).unwrap();
            Self(path)
        }
    }
    impl Drop for TestDirectory {
/// 函数级说明（开发者 Jan）：执行 drop 的单一职责，并返回可供调用方继续处理的结果。
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
/// 函数级说明（开发者 Jan）：执行 resolves_relative_context_against_explicit_workspace 的单一职责，并返回可供调用方继续处理的结果。
    fn resolves_relative_context_against_explicit_workspace() {
        let dir = TestDirectory::new();
        let resolved = resolve_context_path("docs/report.pdf", dir.0.to_str()).unwrap();
        assert_eq!(resolved, dir.0.join("docs/report.pdf"));
        assert!(resolve_context_path("report.pdf", None).is_err());
        assert!(resolve_context_path("report.pdf", Some("relative-root")).is_err());
        assert_eq!(
            resolve_context_path(dir.0.to_str().unwrap(), None).unwrap(),
            dir.0
        );
    }

    #[test]
/// 函数级说明（开发者 Jan）：执行 expands_home_context_without_shell 的单一职责，并返回可供调用方继续处理的结果。
    fn expands_home_context_without_shell() {
        if let Some(home) = std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE")) {
            assert_eq!(
                resolve_context_path("~/docs/report.pdf", None).unwrap(),
                PathBuf::from(home).join("docs/report.pdf")
            );
        }
    }

    #[test]
/// 函数级说明（开发者 Jan）：执行 reads_context_as_bytes_and_preserves_literal_file_names 的单一职责，并返回可供调用方继续处理的结果。
    fn reads_context_as_bytes_and_preserves_literal_file_names() {
        let dir = TestDirectory::new();
        let path = dir.0.join("notes ' $script.txt");
        fs::write(&path, b"hello").unwrap();
        match read_context_path(&path).unwrap() {
            ContextPathData::File { name, encoded } => {
                assert_eq!(name, "notes ' $script.txt");
                assert_eq!(encoded, "aGVsbG8=");
            }
            _ => panic!("expected a file"),
        }
    }

    #[test]
/// 函数级说明（开发者 Jan）：执行 detects_directory_without_trailing_slash 的单一职责，并返回可供调用方继续处理的结果。
    fn detects_directory_without_trailing_slash() {
        let dir = TestDirectory::new();
        fs::create_dir(dir.0.join("docs")).unwrap();
        fs::write(dir.0.join("a.txt"), b"a").unwrap();
        match read_context_path(&dir.0).unwrap() {
            ContextPathData::Folder { entries, truncated } => {
                assert_eq!(entries, vec!["a.txt", "docs/"]);
                assert!(!truncated);
            }
            _ => panic!("expected a directory"),
        }
    }

    #[test]
/// 函数级说明（开发者 Jan）：执行 rejects_oversized_and_missing_context_files 的单一职责，并返回可供调用方继续处理的结果。
    fn rejects_oversized_and_missing_context_files() {
        let dir = TestDirectory::new();
        let path = dir.0.join("large.pdf");
        fs::File::create(&path)
            .unwrap()
            .set_len(MAX_CONTEXT_BYTES + 1)
            .unwrap();
        assert!(read_context_path(&path).err().unwrap().contains("10 MB"));
        assert!(read_context_path(&dir.0.join("missing.pdf")).is_err());
    }

    #[test]
/// 函数级说明（开发者 Jan）：执行 bounds_directory_entries_and_reports_truncation 的单一职责，并返回可供调用方继续处理的结果。
    fn bounds_directory_entries_and_reports_truncation() {
        let dir = TestDirectory::new();
        for index in 0..=MAX_CONTEXT_ENTRIES {
            fs::write(dir.0.join(format!("{index}.txt")), b"").unwrap();
        }
        match read_context_path(&dir.0).unwrap() {
            ContextPathData::Folder { entries, truncated } => {
                assert_eq!(entries.len(), MAX_CONTEXT_ENTRIES);
                assert!(truncated);
            }
            _ => panic!("expected a directory"),
        }
    }

    #[tokio::test]
    async fn configured_knowledge_limit_reaches_native_reader() {
        let dir = TestDirectory::new();
        let path = dir.0.join("large.md");
        fs::File::create(&path).unwrap().set_len(11 * 1024 * 1024).unwrap();
        let name = path.to_string_lossy().into_owned();
        assert!(context_read_path(name.clone(), None, None).await.err().unwrap().contains("10 MB"));
        assert!(matches!(context_read_path(name.clone(), None, Some(12)).await.unwrap(), ContextPathData::File { .. }));
        assert!(context_read_path(name.clone(), None, Some(1)).await.err().unwrap().contains("1 MB"));
        assert!(context_read_path(name.clone(), None, Some(0)).await.is_err());
        assert!(context_read_path(name, None, Some(201)).await.is_err());
        fs::File::create(&path).unwrap().set_len(1024 * 1024).unwrap();
        assert!(read_context_path_with_limit(&path, 1024 * 1024).is_ok());
    }
}

/// 扫描一段字节，检查是否存在含 MPEG-4 Part 2 视频轨（fourcc `mp4v`）的 `stsd` box。
///
/// 传入片段可能是文件头部或尾部，尾部起始未必落在 box 边界，因此按 `stsd` 字面量定位，
/// 再用 box size 与 sample entry size 双重校验排除媒体数据区里的偶发命中；扫不到即返回
/// false——检测是加固而非准入。
fn mp4_is_unsupported(bytes: &[u8]) -> bool {
    let mut pos = 0;
    while pos + 20 <= bytes.len() {
        if &bytes[pos..pos + 4] == b"stsd" && pos >= 4 {
            // pos 指向 'stsd'，其前 4 字节是 box size；box 必须完整落在片段内才算数
            let size = u32::from_be_bytes([bytes[pos - 4], bytes[pos - 3], bytes[pos - 2], bytes[pos - 1]]) as usize;
            if size >= 16 && pos - 4 + size <= bytes.len() {
                // stsd：'stsd' 后接 version/flags(4) + entry_count(4)，sample entry fourcc 再偏移 4
                let entry = pos + 12;
                let entry_size =
                    u32::from_be_bytes([bytes[entry], bytes[entry + 1], bytes[entry + 2], bytes[entry + 3]]) as usize;
                if entry_size >= 8 && &bytes[entry + 4..entry + 8] == b"mp4v" {
                    return true;
                }
            }
        }
        pos += 1;
    }
    false
}

/// 每次扫描的头部 / 尾部字节数。
///
/// `moov`（含 `stsd`）在 faststart 文件里紧跟前几个 box 靠前，在普通转码/下载文件里落在尾部，
/// 因此头尾各扫这一段即可覆盖绝大多数布局；单个片段扫不到另一片段的 box，不会产生误报。
const MP4_SCAN_BYTES: u64 = 1024 * 1024;

/// 读文件头部与尾部各一段，判断是否含系统播放器解不出的 MPEG-4 Part 2 视频轨。
fn mp4_file_is_unsupported(path: &Path) -> Result<bool, String> {
    let size = fs::metadata(path).map_err(|e| e.to_string())?.len();
    let mut file = fs::File::open(path).map_err(|e| e.to_string())?;

    let mut head = vec![0u8; MP4_SCAN_BYTES as usize];
    let head_read = file.read(&mut head).map_err(|e| e.to_string())?;
    head.truncate(head_read);
    if mp4_is_unsupported(&head) {
        return Ok(true);
    }

    if size > MP4_SCAN_BYTES {
        file.seek(SeekFrom::Start(size - MP4_SCAN_BYTES))
            .map_err(|e| e.to_string())?;
        let mut tail = vec![0u8; MP4_SCAN_BYTES as usize];
        let tail_read = file.read(&mut tail).map_err(|e| e.to_string())?;
        tail.truncate(tail_read);
        if mp4_is_unsupported(&tail) {
            return Ok(true);
        }
    }
    Ok(false)
}

/// 定位随包分发的 ffmpeg sidecar 二进制。
///
/// 打包后 sidecar 与主程序同目录（macOS 的 `Contents/MacOS/`、Windows 与 Linux 的可执行文件同目录），
/// 开发态 Tauri 也会把它拷到 `target/{debug,release}/`，因此一律以当前可执行文件所在目录为准；
/// Windows 需要额外的 `.exe` 后缀。
fn sidecar_binary(name: &str) -> Result<PathBuf, String> {
    let exe = std::env::current_exe().map_err(|e| format!("无法定位可执行文件：{e}"))?;
    let dir = exe.parent().ok_or("无法定位可执行文件所在目录")?;
    let candidate = if cfg!(windows) {
        dir.join(format!("{name}.exe"))
    } else {
        dir.join(name)
    };
    if candidate.is_file() {
        return Ok(candidate);
    }
    Err(format!(
        "缺少内置转码组件 {name}（期望位置 {}），无法预览该视频。",
        candidate.display()
    ))
}

/// 计算文件 SHA-256 十六进制摘要，作为转码缓存的唯一键。
///
/// 按内容取键而不是按文件名：同名文件被覆盖成不同内容后仍能命中正确的缓存，
/// 不会把旧转码结果播给新内容。
fn sha256_hex(path: &Path) -> Result<String, String> {
    use sha2::{Digest, Sha256};
    let mut file = fs::File::open(path).map_err(|e| e.to_string())?;
    let mut hasher = Sha256::new();
    let mut buffer = [0u8; 64 * 1024];
    loop {
        let read = file.read(&mut buffer).map_err(|e| e.to_string())?;
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);
    }
    let digest = hasher.finalize();
    let mut hex = String::with_capacity(digest.len() * 2);
    for &byte in digest.iter() {
        use std::fmt::Write;
        let _ = write!(hex, "{byte:02x}");
    }
    Ok(hex)
}

/// 调用 ffmpeg 把 MPEG-4 Part 2 视频转成 H.264（`libx264`），并落盘到 `output`。
///
/// `-pix_fmt yuv420p` 保证 WKWebView 兼容；`-movflags +faststart` 把 `moov` 提到文件头，
/// 让 asset 协议能按 range 边下边播；`-loglevel error` 只在失败时留 stderr，避免刷屏。
///
/// `-f mp4` 显式指定输出容器：转码先落到 `.part` 临时文件，其扩展名 ffmpeg 无法据此推断
/// muxer，若不显式指定会报「Unable to choose an output format」。
fn run_transcode(ffmpeg: &Path, input: &Path, output: &Path) -> Result<(), String> {
    let result = std::process::Command::new(ffmpeg)
        .arg("-y")
        .arg("-i")
        .arg(input)
        .arg("-c:v")
        .arg("libx264")
        .arg("-pix_fmt")
        .arg("yuv420p")
        .arg("-c:a")
        .arg("aac")
        .arg("-movflags")
        .arg("+faststart")
        .arg("-loglevel")
        .arg("error")
        .arg("-f")
        .arg("mp4")
        .arg(output)
        .output()
        .map_err(|e| format!("无法启动转码组件：{e}"))?;
    if !result.status.success() {
        return Err(format!("视频转码失败：{}", String::from_utf8_lossy(&result.stderr).trim()));
    }
    Ok(())
}

/// 把源视频转码为 H.264 并缓存，返回可直接播放的文件路径（阻塞，供 `spawn_blocking` 使用）。
///
/// 缓存落在 `cache_dir/transcode/<sha256>.mp4`；已转过的直接复用，转码中断不会留下半成品——
/// 先写 `.part` 临时文件，成功后一次 `rename` 到位。
fn transcode_to_h264(source: &Path, cache_dir: &Path) -> Result<PathBuf, String> {
    let ffmpeg = sidecar_binary("ffmpeg")?;
    let hash = sha256_hex(source)?;
    let transcode_dir = cache_dir.join("transcode");
    let target = transcode_dir.join(format!("{hash}.mp4"));
    if target.is_file() {
        return Ok(target);
    }
    fs::create_dir_all(&transcode_dir).map_err(|e| format!("创建转码缓存目录失败：{e}"))?;
    let temp = transcode_dir.join(format!(".{hash}.{}.part", std::process::id()));
    run_transcode(&ffmpeg, source, &temp)?;
    fs::rename(&temp, &target).map_err(|e| format!("转码结果落盘失败：{e}"))?;
    Ok(target)
}

/// 解析转码缓存的根目录：前端未传缓存目录时退回系统临时目录，保证仍能转码播放。
fn transcode_cache_root(cache_dir: &str) -> PathBuf {
    let root = PathBuf::from(cache_dir.trim());
    if root.as_os_str().is_empty() {
        return std::env::temp_dir().join("octopuses-transcode");
    }
    root
}

/// 取视频可被内置播放器直接播放的路径：系统能解码的直接返回源文件，
/// 解不出的 MPEG-4 Part 2 转码成 H.264 后返回转码结果。
#[tauri::command]
pub async fn video_preview_path(
    app: tauri::AppHandle,
    source: FileLocation,
    cache_dir: String,
) -> Result<String, String> {
    use tauri::Manager;
    if matches!(source, FileLocation::Absolute { .. }) {
        return Err("视频预览仅支持当前工作区和产物文件".into());
    }
    let (_, path) = resolve_source(&source)?;
    let path = path.canonicalize().map_err(|e| e.to_string())?;
    ensure_absolute_file(&path)?;
    if let FileLocation::Artifact { dir, .. } = &source {
        let root = Path::new(dir).canonicalize().map_err(|e| e.to_string())?;
        if path.parent() != Some(root.as_path()) { return Err("视频文件位于产物目录外".into()); }
    }
    if !path.extension().and_then(|s| s.to_str()).is_some_and(|s| s.eq_ignore_ascii_case("mp4")) {
        return Err("请选择 MP4 视频文件".into());
    }
    // MPEG-4 Part 2（fourcc `mp4v`）系统播放器解不出画面：转码成 H.264 后再交给内置播放器，
    // 而不是像此前那样报「另存后播放」——这才是真正的内置预览
    let playable = if mp4_file_is_unsupported(&path)? {
        let source_for_block = path.clone();
        let cache_root = transcode_cache_root(&cache_dir);
        tauri::async_runtime::spawn_blocking(move || transcode_to_h264(&source_for_block, &cache_root))
            .await
            .map_err(|e| format!("视频转码失败：{e}"))??
    } else {
        path
    };
    app.asset_protocol_scope().allow_file(&playable).map_err(|e| e.to_string())?;
    Ok(playable.to_string_lossy().into_owned())
}

#[cfg(test)]
mod mp4_codec_tests {
    use super::{mp4_file_is_unsupported, mp4_is_unsupported, sha256_hex, transcode_cache_root, MP4_SCAN_BYTES};
    use std::fs;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicU64, Ordering};

    /// 全局自增序号，保证并发运行的用例拿到互不相同的临时文件路径
    static FILE_SEQ: AtomicU64 = AtomicU64::new(0);

    fn temp_mp4_path() -> PathBuf {
        let seq = FILE_SEQ.fetch_add(1, Ordering::SeqCst);
        std::env::temp_dir().join(format!("octopuses-mp4-{}-{seq}.mp4", std::process::id()))
    }

    /// 构造一个最小 box：size(4) + type(4) + payload
    fn box_bytes(kind: &[u8; 4], payload: &[u8]) -> Vec<u8> {
        let mut out = Vec::with_capacity(payload.len() + 8);
        out.extend_from_slice(&((payload.len() + 8) as u32).to_be_bytes());
        out.extend_from_slice(kind);
        out.extend_from_slice(payload);
        out
    }

    /// 构造一个只含单条视频轨的 moov，sample entry 的 fourcc 由调用方指定
    fn moov_with_video_fourcc(fourcc: &[u8; 4]) -> Vec<u8> {
        // stsd payload：version/flags(4) + entry_count(4) + sample entry(size 8 + fourcc 4)
        let mut stsd_payload = Vec::new();
        stsd_payload.extend_from_slice(&[0u8; 4]); // version/flags
        stsd_payload.extend_from_slice(&1u32.to_be_bytes()); // entry_count = 1
        stsd_payload.extend_from_slice(&8u32.to_be_bytes()); // sample entry size（仅含 fourcc，最小即可）
        stsd_payload.extend_from_slice(fourcc);
        let stsd = box_bytes(b"stsd", &stsd_payload);
        let stbl = box_bytes(b"stbl", &stsd);
        let minf = box_bytes(b"minf", &stbl);
        let mdia = box_bytes(b"mdia", &minf);
        let trak = box_bytes(b"trak", &mdia);
        box_bytes(b"moov", &trak)
    }

    #[test]
    fn flags_mpeg4_part2_as_unsupported() {
        assert!(mp4_is_unsupported(&moov_with_video_fourcc(b"mp4v")));
    }

    #[test]
    fn passes_h264_avc1() {
        assert!(!mp4_is_unsupported(&moov_with_video_fourcc(b"avc1")));
    }

    #[test]
    fn passes_when_no_moov_present() {
        assert!(!mp4_is_unsupported(&box_bytes(b"ftyp", &[0u8; 8])));
    }

    /// 模拟 moov 落在文件尾部的普通 MP4（前段用超过一个扫描片的无关数据填充），
    /// 验证文件级检测会读尾部而不是只看头部
    #[test]
    fn file_scan_detects_moov_at_tail() {
        let path = temp_mp4_path();
        let mut data = vec![0u8; MP4_SCAN_BYTES as usize + 1024];
        data.extend_from_slice(&moov_with_video_fourcc(b"mp4v"));
        fs::write(&path, &data).unwrap();
        assert!(mp4_file_is_unsupported(&path).unwrap());
        let _ = fs::remove_file(path);
    }

    #[test]
    fn file_scan_passes_plain_h264() {
        let path = temp_mp4_path();
        fs::write(&path, moov_with_video_fourcc(b"avc1")).unwrap();
        assert!(!mp4_file_is_unsupported(&path).unwrap());
        let _ = fs::remove_file(path);
    }

    #[test]
    fn sha256_hex_hashes_file_contents() {
        let path = temp_mp4_path();
        fs::write(&path, b"hello").unwrap();
        assert_eq!(
            sha256_hex(&path).unwrap(),
            "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824"
        );
        let _ = fs::remove_file(path);
    }

    #[test]
    fn transcode_cache_root_falls_back_to_temp_when_empty() {
        assert!(transcode_cache_root("").starts_with(std::env::temp_dir()));
        assert!(transcode_cache_root("   ").starts_with(std::env::temp_dir()));
        assert_eq!(
            transcode_cache_root("/tmp/my-cache"),
            std::path::PathBuf::from("/tmp/my-cache")
        );
    }
}
