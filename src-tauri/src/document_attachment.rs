//! Private, immutable copies of user-selected documents. No decoding beyond the transport encoding.
use std::{fs, io::{Read, Write}, path::{Path, PathBuf}};

const MAX_BYTES: usize = 10 * 1024 * 1024;

fn target(cache: &Path, id: &str, create: bool) -> Result<PathBuf, String> {
    if !cache.is_absolute() || id.len() != 32 || !id.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err("文档附件标识或缓存路径无效".into());
    }
    let root = cache.canonicalize().map_err(|_| "附件缓存目录不可用")?;
    let mut dir = root;
    for component in ["sessions", "attachments", "documents"] {
        dir.push(component);
        if create {
            match fs::create_dir(&dir) {
                Ok(()) => (),
                Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => (),
                Err(_) => return Err("无法创建文档附件目录".into()),
            }
        }
        let meta = fs::symlink_metadata(&dir).map_err(|_| "文档附件目录不存在")?;
        if !meta.is_dir() { return Err("文档附件目录必须为普通目录，不能使用符号链接".into()); }
    }
    let path = dir.join(id);
    if path.is_symlink() { return Err("文档附件不能使用符号链接".into()); }
    Ok(path)
}

fn save(cache: &Path, id: &str, data: &str) -> Result<(), String> {
    if data.len() > MAX_BYTES.div_ceil(3) * 4 { return Err("文档附件超过 10 MB".into()); }
    let bytes = crate::cache::base64_decode(data).map_err(|_| "文档附件传输数据无效")?;
    if bytes.is_empty() || bytes.len() > MAX_BYTES { return Err("文档附件为空或超过 10 MB".into()); }
    let path = target(cache, id, true)?;
    let mut temp = tempfile::NamedTempFile::new_in(path.parent().ok_or("文档附件目录不存在")?)
        .map_err(|_| "无法创建文档附件临时文件")?;
    temp.write_all(&bytes).and_then(|_| temp.as_file().sync_all()).map_err(|_| "无法保存文档附件，请检查磁盘空间")?;
    temp.persist_noclobber(path).map_err(|_| "无法保存文档附件，或该附件已存在")?;
    Ok(())
}

fn read(cache: &Path, id: &str, size: usize) -> Result<String, String> {
    if !(1..=MAX_BYTES).contains(&size) { return Err("文档附件大小无效".into()); }
    let path = target(cache, id, false)?;
    let meta = fs::symlink_metadata(&path).map_err(|_| "文档附件原文件不存在")?;
    if !meta.is_file() || meta.len() != size as u64 { return Err("文档附件已改变，请重新添加".into()); }
    let file = fs::File::open(path).map_err(|_| "无法打开文档附件")?;
    let mut bytes = Vec::with_capacity(size);
    file.take(size as u64 + 1).read_to_end(&mut bytes).map_err(|_| "无法读取文档附件")?;
    if bytes.len() != size { return Err("文档附件已改变，请重新添加".into()); }
    Ok(crate::cache::base64_encode(&bytes))
}

#[tauri::command]
pub async fn document_attachment_save(cache_dir: String, id: String, data: Option<String>, upload_id: Option<String>) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let data: String = crate::ipc_upload::resolve("document_attachment_save", data, upload_id)?;
        save(Path::new(&cache_dir), &id, &data)
    }).await.map_err(|_| "无法保存文档附件".to_string())?
}

#[tauri::command]
pub async fn document_attachment_read(cache_dir: String, id: String, size: usize) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let data = read(Path::new(&cache_dir), &id, size)?;
        crate::cache::journal::begin_read(serde_json::to_string(&data).map_err(|_| "无法封装文档附件")?, 1)
    }).await.map_err(|_| "无法读取文档附件".to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn preserves_opaque_bytes_and_rejects_invalid_references() {
        let dir = tempfile::tempdir().unwrap();
        let id = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
        let raw = b"%PDF-1.7\n\0\xffopaque";
        let data = crate::cache::base64_encode(raw);
        save(dir.path(), id, &data).unwrap();
        assert_eq!(read(dir.path(), id, raw.len()).unwrap(), data);
        assert!(save(dir.path(), id, "eA==").is_err());
        assert_eq!(read(dir.path(), id, raw.len()).unwrap(), data);
        assert!(read(dir.path(), id, 1).is_err());
        assert!(read(dir.path(), "../../file", 1).is_err());
        assert!(save(dir.path(), id, "").is_err());
    }
}
