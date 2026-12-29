//! Images attached to drafts. A client hands each one over once and refers to it by id when it
//! sends, so messages stay small and a draft keeps its images across restarts.

use std::{
    fs::{self, File},
    io::{self, Read, Write},
    path::{Path, PathBuf},
    time::{Duration, SystemTime},
};

use base64::{engine::general_purpose::STANDARD, Engine};
use lunee_agent_api::Result;
use lunee_proto::{rpc::Attachment, ContentBlock, Item, ItemKind};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::{
    bad_request,
    home::{atomic, secret, Home},
    internal, not_found,
};

pub(crate) const IMAGE_LIMIT: usize = 20 * 1024 * 1024;
/// Base64 of this much is 32 MiB, the most the agents' own services take in one request.
const MESSAGE_LIMIT: u64 = 24 * 1024 * 1024;
const TOTAL_LIMIT: u64 = 256 * 1024 * 1024;
const KEEP: Duration = Duration::from_secs(14 * 24 * 60 * 60);
const SENT_DIR: &str = "sent";
const FILES_DIR: &str = "files";
pub(crate) const FILE_LIMIT: usize = 50 * 1024 * 1024;
const FILE_TOTAL_LIMIT: u64 = 512 * 1024 * 1024;
const MAX_UPLOAD_NAME_CHARS: usize = 120;
const SENT_KEEP: Duration = Duration::from_secs(30 * 24 * 60 * 60);
const SENT_TOTAL_LIMIT: u64 = 256 * 1024 * 1024;
const LOCAL_IMAGE_LIMIT: u64 = 8 * 1024 * 1024;
const SCHEME: &str = "lunee-attachment:";
const LOCAL: &str = "local";

pub(crate) enum Rejected {
    TooLarge,
    NotAnImage,
}

fn image_type(data: &[u8]) -> Option<&'static str> {
    if data.starts_with(b"\x89PNG\r\n\x1a\n") {
        Some("image/png")
    } else if data.starts_with(b"\xff\xd8\xff") {
        Some("image/jpeg")
    } else if data.starts_with(b"GIF87a") || data.starts_with(b"GIF89a") {
        Some("image/gif")
    } else if data.starts_with(b"RIFF") && data.get(8..12) == Some(b"WEBP") {
        Some("image/webp")
    } else {
        None
    }
}

fn root(home: &Home) -> PathBuf {
    home.root().join("attachments")
}

fn folder_name(device: &str) -> String {
    format!("{:x}", Sha256::digest(device.as_bytes()))
}

fn path(home: &Home, device: &str, id: &str) -> Result<PathBuf> {
    if id.len() != 32
        || !id
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    {
        return Err(bad_request("Invalid attachment ID"));
    }
    Ok(root(home).join(folder_name(device)).join(id))
}

fn gone() -> lunee_agent_api::AgentError {
    not_found("An attached image is no longer available. Remove it and add it again.")
}

pub(crate) fn store(
    home: &Home,
    device: &str,
    data: &[u8],
) -> Result<std::result::Result<Attachment, Rejected>> {
    if data.len() > IMAGE_LIMIT {
        return Ok(Err(Rejected::TooLarge));
    }
    let Some(mime_type) = image_type(data) else {
        return Ok(Err(Rejected::NotAnImage));
    };
    let id = secret(16)?;
    let target = path(home, device, &id)?;
    fs::create_dir_all(target.parent().unwrap()).map_err(internal)?;
    atomic(&target, |file| file.write_all(data))?;
    trim(home);
    Ok(Ok(Attachment {
        id,
        mime_type: mime_type.into(),
        size_bytes: data.len() as u64,
    }))
}

pub(crate) fn store_file(
    home: &Home,
    device: &str,
    source: &Path,
) -> Result<std::result::Result<Attachment, Rejected>> {
    if !source.is_absolute() {
        return Err(bad_request("Expected an absolute path"));
    }
    let metadata = fs::metadata(source).map_err(|error| not_found(error.to_string()))?;
    if !metadata.is_file() {
        return Ok(Err(Rejected::NotAnImage));
    }
    let mut data = Vec::new();
    File::open(source)
        .map_err(internal)?
        .take(IMAGE_LIMIT as u64 + 1)
        .read_to_end(&mut data)
        .map_err(internal)?;
    store(home, device, &data)
}

pub(crate) fn read(home: &Home, device: &str, id: &str) -> Result<(&'static str, Vec<u8>)> {
    let data = fs::read(path(home, device, id)?).map_err(|error| match error.kind() {
        io::ErrorKind::NotFound => gone(),
        _ => internal(error),
    })?;
    let mime_type = image_type(&data).ok_or_else(gone)?;
    Ok((mime_type, data))
}

pub(crate) fn remove(home: &Home, device: &str, id: &str) -> Result<()> {
    match fs::remove_file(path(home, device, id)?) {
        Err(error) if error.kind() != io::ErrorKind::NotFound => Err(internal(error)),
        _ => Ok(()),
    }
}

/// Replaces the references in a message with the images themselves, which is what agents take.
pub(crate) fn resolve(home: &Home, device: &str, content: &mut [ContentBlock]) -> Result<()> {
    let mut total = 0;
    for block in content {
        let ContentBlock::Image {
            mime_type,
            data,
            uri,
        } = block
        else {
            continue;
        };
        let Some(id) = uri.as_deref().and_then(|uri| uri.strip_prefix(SCHEME)) else {
            continue;
        };
        let (kind, bytes) = read(home, device, id)?;
        total += bytes.len() as u64;
        if total > MESSAGE_LIMIT {
            return Err(bad_request(
                "The images in one message can be up to 24 MB together",
            ));
        }
        *mime_type = kind.into();
        *data = Some(STANDARD.encode(bytes));
        *uri = None;
    }
    Ok(())
}

pub(crate) fn forget_device(home: &Home, device: &str) {
    let key = folder_name(device);
    for dir in [root(home).join(&key), root(home).join(FILES_DIR).join(&key)] {
        match fs::remove_dir_all(dir) {
            Err(error) if error.kind() != io::ErrorKind::NotFound => {
                home.log(&format!("Could not remove a device's attachments: {error}"));
            }
            _ => {}
        }
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct UploadedFile {
    pub id: String,
    pub name: String,
    pub path: String,
    pub size_bytes: u64,
}

fn sanitize_file_name(raw: &str) -> String {
    let tail = raw.rsplit(['/', '\\']).next().unwrap_or("");
    let cleaned: String = tail
        .chars()
        .filter(|ch| !ch.is_control() && !matches!(ch, '/' | '\\' | '\0'))
        .collect();
    let trimmed = cleaned.trim().trim_matches('.');
    let limited: String = trimmed.chars().take(MAX_UPLOAD_NAME_CHARS).collect();
    if limited.is_empty() {
        "file".into()
    } else {
        limited
    }
}

pub(crate) fn store_uploaded_file(
    home: &Home,
    device: &str,
    raw_name: &str,
    data: &[u8],
) -> Result<std::result::Result<UploadedFile, Rejected>> {
    if data.len() > FILE_LIMIT {
        return Ok(Err(Rejected::TooLarge));
    }
    let id = secret(16)?;
    let name = sanitize_file_name(raw_name);
    let dir = root(home)
        .join(FILES_DIR)
        .join(folder_name(device))
        .join(&id);
    fs::create_dir_all(&dir).map_err(internal)?;
    let target = dir.join(&name);
    atomic(&target, |file| file.write_all(data))?;
    trim_uploaded_files(home);
    Ok(Ok(UploadedFile {
        id,
        name,
        path: target.to_string_lossy().into_owned(),
        size_bytes: data.len() as u64,
    }))
}

fn trim_uploaded_files(home: &Home) {
    let files_dir = root(home).join(FILES_DIR);
    let mut entries: Vec<(SystemTime, u64, PathBuf)> = Vec::new();
    let now = SystemTime::now();
    for dev in fs::read_dir(&files_dir).into_iter().flatten().flatten() {
        for item in fs::read_dir(dev.path()).into_iter().flatten().flatten() {
            let item_path = item.path();
            let mut size = 0u64;
            let mut modified = SystemTime::UNIX_EPOCH;
            for file in fs::read_dir(&item_path).into_iter().flatten().flatten() {
                if let Ok(meta) = file.metadata() {
                    size += meta.len();
                    if let Ok(m) = meta.modified() {
                        modified = modified.max(m);
                    }
                }
            }
            if now.duration_since(modified).unwrap_or_default() > KEEP {
                let _ = fs::remove_dir_all(&item_path);
            } else {
                entries.push((modified, size, item_path));
            }
        }
    }
    entries.sort_by_key(|(time, _, _)| *time);
    let mut total: u64 = entries.iter().map(|(_, size, _)| *size).sum();
    for (_, size, path) in entries {
        if total <= FILE_TOTAL_LIMIT {
            break;
        }
        if fs::remove_dir_all(&path).is_ok() {
            total = total.saturating_sub(size);
        }
    }
}

/// Drops what no draft can still need: old files and those of devices no longer paired.
pub(crate) fn prune(home: &Home) {
    let known: Vec<_> = home.read_state(|state| {
        state
            .devices
            .keys()
            .map(String::as_str)
            .chain([LOCAL])
            .map(folder_name)
            .collect()
    });
    for entry in fs::read_dir(root(home)).into_iter().flatten().flatten() {
        let name = entry.file_name();
        if name == SENT_DIR || name == FILES_DIR {
            continue;
        }
        if !known.iter().any(|known| name == known.as_str()) {
            let _ = fs::remove_dir_all(entry.path());
        }
    }
    trim(home);
    trim_sent(home);
}

fn sent_root(home: &Home) -> PathBuf {
    root(home).join(SENT_DIR)
}

fn thread_sent_dir(home: &Home, thread_id: &str) -> PathBuf {
    sent_root(home).join(folder_name(thread_id))
}

#[derive(Debug, Serialize, Deserialize)]
struct SentImage {
    id: String,
    mime_type: String,
}

#[derive(Debug, Serialize, Deserialize)]
struct SentEntry {
    text_key: String,
    images: Vec<SentImage>,
}

fn text_key(content: &[ContentBlock]) -> String {
    let mut hasher = Sha256::new();
    let mut first = true;
    for block in content {
        if let ContentBlock::Text { text } = block {
            let trimmed = text.trim();
            if trimmed.is_empty() {
                continue;
            }
            if !first {
                hasher.update(b"\n");
            }
            hasher.update(trimmed.as_bytes());
            first = false;
        }
    }
    format!("{:x}", hasher.finalize())
}

fn is_renderable_image(block: &ContentBlock) -> bool {
    match block {
        ContentBlock::Image { data: Some(_), .. } => true,
        ContentBlock::Image { uri: Some(uri), .. } => {
            let lower = uri.to_ascii_lowercase();
            lower.starts_with("http://")
                || lower.starts_with("https://")
                || lower.starts_with("blob:")
                || lower.starts_with("data:image/")
        }
        _ => false,
    }
}

fn read_manifest(dir: &Path) -> Vec<SentEntry> {
    fs::read(dir.join("manifest.json"))
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or_default()
}

/// Persists user-sent inline images for a thread under `~/.lunee/attachments/sent/` so agents
/// whose native `session/load` replay drops images still display them after a server restart.
pub(crate) fn record_sent(home: &Home, thread_id: &str, content: &[ContentBlock]) {
    let mut images = Vec::new();
    let dir = thread_sent_dir(home, thread_id);
    for block in content {
        let ContentBlock::Image {
            data: Some(encoded),
            ..
        } = block
        else {
            continue;
        };
        let Ok(bytes) = STANDARD.decode(encoded) else {
            continue;
        };
        if bytes.is_empty() || bytes.len() > IMAGE_LIMIT {
            continue;
        }
        let Some(mime_type) = image_type(&bytes) else {
            continue;
        };
        let id = format!("{:x}", Sha256::digest(&bytes));
        let target = dir.join(&id);
        if fs::create_dir_all(&dir).is_err() {
            return;
        }
        if !target.is_file() && atomic(&target, |file| file.write_all(&bytes)).is_err() {
            continue;
        }
        images.push(SentImage {
            id,
            mime_type: mime_type.into(),
        });
    }
    if images.is_empty() {
        return;
    }
    let mut manifest = read_manifest(&dir);
    manifest.push(SentEntry {
        text_key: text_key(content),
        images,
    });
    if let Ok(json) = serde_json::to_vec(&manifest) {
        let _ = atomic(&dir.join("manifest.json"), |file| file.write_all(&json));
    }
    trim_sent(home);
}

fn hydrate_local_image(block: &mut ContentBlock) {
    let ContentBlock::Image {
        mime_type,
        data,
        uri,
    } = block
    else {
        return;
    };
    if data.is_some() {
        return;
    }
    let Some(raw) = uri.as_deref() else {
        return;
    };
    let lower = raw.to_ascii_lowercase();
    if lower.starts_with("http://")
        || lower.starts_with("https://")
        || lower.starts_with("blob:")
        || lower.starts_with("data:")
    {
        return;
    }
    let path = Path::new(raw.strip_prefix("file://").unwrap_or(raw));
    if !path.is_absolute() {
        return;
    }
    let Ok(meta) = fs::metadata(path) else {
        return;
    };
    if !meta.is_file() || meta.len() == 0 || meta.len() > LOCAL_IMAGE_LIMIT {
        return;
    }
    let Ok(bytes) = fs::read(path) else {
        return;
    };
    let Some(kind) = image_type(&bytes) else {
        return;
    };
    *mime_type = kind.into();
    *data = Some(STANDARD.encode(bytes));
    *uri = None;
}

/// Restores missing user images on a timeline page from `~/.lunee/attachments/sent/` and
/// hydrates local-path image blocks (such as Codex `localImage`) after verifying image magic bytes.
pub(crate) fn restore_images(
    home: &Home,
    thread_id: &str,
    items: &mut [Item],
    prior_user_keys: &[String],
) {
    let mut needs_sent = false;
    for item in items.iter_mut() {
        if let ItemKind::UserMessage { content } = &mut item.kind {
            for block in content.iter_mut() {
                hydrate_local_image(block);
            }
            if !content.iter().any(is_renderable_image) {
                needs_sent = true;
            }
        }
    }
    if !needs_sent {
        return;
    }
    let dir = thread_sent_dir(home, thread_id);
    let manifest_path = dir.join("manifest.json");
    if !manifest_path.is_file() {
        return;
    }
    let manifest = read_manifest(&dir);
    if manifest.is_empty() {
        return;
    }
    let mut used = vec![false; manifest.len()];
    for key in prior_user_keys {
        if let Some((idx, _)) = manifest
            .iter()
            .enumerate()
            .find(|(idx, entry)| !used[*idx] && entry.text_key == *key)
        {
            used[idx] = true;
        }
    }
    for item in items {
        let ItemKind::UserMessage { content } = &mut item.kind else {
            continue;
        };
        if content.iter().any(is_renderable_image) {
            continue;
        }
        let key = text_key(content);
        let Some((idx, entry)) = manifest
            .iter()
            .enumerate()
            .find(|(idx, entry)| !used[*idx] && entry.text_key == key)
        else {
            continue;
        };
        used[idx] = true;
        for image in &entry.images {
            if let Ok(bytes) = fs::read(dir.join(&image.id)) {
                if let Some(kind) = image_type(&bytes) {
                    content.push(ContentBlock::Image {
                        mime_type: kind.into(),
                        data: Some(STANDARD.encode(bytes)),
                        uri: None,
                    });
                }
            }
        }
    }
}

pub(crate) fn has_sent_manifest(home: &Home, thread_id: &str) -> bool {
    thread_sent_dir(home, thread_id)
        .join("manifest.json")
        .is_file()
}

pub(crate) fn message_text_key(content: &[ContentBlock]) -> String {
    text_key(content)
}

pub(crate) fn forget_threads(home: &Home, ids: &[String]) {
    let base = sent_root(home);
    for id in ids {
        match fs::remove_dir_all(base.join(folder_name(id))) {
            Err(error) if error.kind() != io::ErrorKind::NotFound => {
                home.log(&format!("Could not remove cached sent images: {error}"));
            }
            _ => {}
        }
    }
}

fn trim_sent(home: &Home) {
    let mut dirs: Vec<_> = fs::read_dir(sent_root(home))
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|entry| {
            let path = entry.path();
            if !path.is_dir() {
                return None;
            }
            let modified = entry.metadata().ok()?.modified().ok();
            let size: u64 = fs::read_dir(&path)
                .ok()?
                .flatten()
                .filter_map(|file| file.metadata().ok().map(|m| m.len()))
                .sum();
            Some((modified, size, path))
        })
        .collect();
    dirs.sort_by_key(|(modified, ..)| std::cmp::Reverse(*modified));
    let cutoff = SystemTime::now().checked_sub(SENT_KEEP);
    let mut total = 0;
    for (modified, size, path) in dirs {
        total += size;
        if total > SENT_TOTAL_LIMIT || modified.zip(cutoff).is_none_or(|(at, cutoff)| at < cutoff) {
            let _ = fs::remove_dir_all(path);
        }
    }
}

fn trim(home: &Home) {
    let mut files: Vec<_> = fs::read_dir(root(home))
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|entry| fs::read_dir(entry.path()).ok())
        .flatten()
        .flatten()
        .filter_map(|entry| {
            let metadata = entry.metadata().ok()?;
            Some((metadata.modified().ok(), metadata.len(), entry.path()))
        })
        .collect();
    files.sort_by_key(|(modified, ..)| std::cmp::Reverse(*modified));
    let cutoff = SystemTime::now().checked_sub(KEEP);
    let mut total = 0;
    for (modified, len, path) in files {
        total += len;
        if total > TOTAL_LIMIT || modified.zip(cutoff).is_none_or(|(at, cutoff)| at < cutoff) {
            let _ = fs::remove_file(path);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const PNG: &[u8] = b"\x89PNG\r\n\x1a\nrest";

    fn home() -> (tempfile::TempDir, Home) {
        let parent = tempfile::tempdir().unwrap();
        let home = Home::open(parent.path().join(".lunee"), parent.path().into()).unwrap();
        (parent, home)
    }

    fn add(home: &Home, device: &str, data: &[u8]) -> Attachment {
        store(home, device, data).unwrap().ok().unwrap()
    }

    fn image(uri: String) -> ContentBlock {
        ContentBlock::Image {
            mime_type: "image/anything".into(),
            data: None,
            uri: Some(uri),
        }
    }

    fn age(home: &Home, device: &str, id: &str, seconds: u64) {
        File::options()
            .write(true)
            .open(path(home, device, id).unwrap())
            .unwrap()
            .set_modified(SystemTime::now() - Duration::from_secs(seconds))
            .unwrap();
    }

    #[test]
    fn references_become_the_image_only_for_the_device_that_added_it() {
        let (_parent, home) = home();
        let added = add(&home, LOCAL, PNG);
        assert_eq!(
            (added.mime_type.as_str(), added.size_bytes),
            ("image/png", 12)
        );
        let reference = format!("{SCHEME}{}", added.id);
        let mut content = vec![
            ContentBlock::Text {
                text: reference.clone(),
            },
            image(reference.clone()),
            image("https://example.com/a.png".into()),
        ];
        let untouched = [content[0].clone(), content[2].clone()];
        resolve(&home, LOCAL, &mut content).unwrap();
        assert_eq!([content[0].clone(), content[2].clone()], untouched);
        assert_eq!(
            content[1],
            ContentBlock::Image {
                mime_type: "image/png".into(),
                data: Some(STANDARD.encode(PNG)),
                uri: None,
            }
        );
        let missing = |device: &str| {
            resolve(&home, device, &mut [image(reference.clone())])
                .unwrap_err()
                .code
        };
        assert_eq!(missing("phone"), lunee_proto::rpc::ErrorCode::NotFound);
        remove(&home, "phone", &added.id).unwrap();
        assert!(read(&home, LOCAL, &added.id).is_ok());
        remove(&home, LOCAL, &added.id).unwrap();
        remove(&home, LOCAL, &added.id).unwrap();
        assert_eq!(missing(LOCAL), lunee_proto::rpc::ErrorCode::NotFound);
        for id in ["", "../../state.json", &"A".repeat(32)] {
            assert!(read(&home, LOCAL, id).is_err());
        }
    }

    #[test]
    fn only_supported_images_within_the_limits_are_taken() {
        let (parent, home) = home();
        assert!(matches!(
            store(&home, LOCAL, b"BM bitmap").unwrap(),
            Err(Rejected::NotAnImage)
        ));
        let mut large = PNG.to_vec();
        large.resize(IMAGE_LIMIT + 1, 0);
        assert!(matches!(
            store(&home, LOCAL, &large).unwrap(),
            Err(Rejected::TooLarge)
        ));
        let file = parent.path().join("large.png");
        fs::write(&file, &large).unwrap();
        assert!(matches!(
            store_file(&home, LOCAL, &file).unwrap(),
            Err(Rejected::TooLarge)
        ));
        assert!(matches!(
            store_file(&home, LOCAL, parent.path()).unwrap(),
            Err(Rejected::NotAnImage)
        ));
        assert!(store_file(&home, LOCAL, Path::new("relative.png")).is_err());

        large.truncate(IMAGE_LIMIT);
        fs::write(&file, &large).unwrap();
        let first = store_file(&home, LOCAL, &file).unwrap().ok().unwrap();
        let reference = || image(format!("{SCHEME}{}", first.id));
        resolve(&home, LOCAL, &mut [reference()]).unwrap();
        assert_eq!(
            resolve(&home, LOCAL, &mut [reference(), reference()])
                .unwrap_err()
                .code,
            lunee_proto::rpc::ErrorCode::BadRequest
        );
    }

    #[test]
    fn unused_images_go_with_age_size_and_their_device() {
        let (_parent, home) = home();
        let stale = add(&home, LOCAL, PNG);
        age(&home, LOCAL, &stale.id, KEEP.as_secs() + 60);
        let kept = add(&home, LOCAL, PNG);
        let orphan = add(&home, "unpaired", PNG);
        prune(&home);
        assert!(read(&home, LOCAL, &stale.id).is_err());
        assert!(read(&home, LOCAL, &kept.id).is_ok());
        assert!(read(&home, "unpaired", &orphan.id).is_err());

        age(&home, LOCAL, &kept.id, 60);
        let large = root(&home).join(folder_name(LOCAL)).join("f".repeat(32));
        File::create(&large).unwrap().set_len(TOTAL_LIMIT).unwrap();
        trim(&home);
        assert!(large.exists());
        assert!(read(&home, LOCAL, &kept.id).is_err());

        forget_device(&home, LOCAL);
        assert_eq!(fs::read_dir(root(&home)).unwrap().count(), 0);
        forget_device(&home, LOCAL);
    }

    #[test]
    fn sent_images_restore_by_text_key_and_survive_prune_until_forgotten() {
        let (_parent, home) = home();
        let gif = b"GIF89a-second";
        let sent_first = vec![
            ContentBlock::Text {
                text: "same prompt".into(),
            },
            ContentBlock::Image {
                mime_type: "image/png".into(),
                data: Some(STANDARD.encode(PNG)),
                uri: None,
            },
        ];
        let sent_second = vec![
            ContentBlock::Text {
                text: "same prompt".into(),
            },
            ContentBlock::Image {
                mime_type: "image/gif".into(),
                data: Some(STANDARD.encode(gif)),
                uri: None,
            },
        ];
        record_sent(&home, "t1", &sent_first);
        record_sent(&home, "t1", &sent_second);
        prune(&home);
        assert!(has_sent_manifest(&home, "t1"));

        let mut page = vec![Item {
            id: "u2".into(),
            ordinal: 2,
            ts: None,
            turn_id: None,
            kind: ItemKind::UserMessage {
                content: vec![ContentBlock::Text {
                    text: "same prompt".into(),
                }],
            },
        }];
        let prior = vec![message_text_key(&sent_first)];
        restore_images(&home, "t1", &mut page, &prior);
        match &page[0].kind {
            ItemKind::UserMessage { content } => {
                assert_eq!(content.len(), 2);
                assert!(matches!(
                    &content[1],
                    ContentBlock::Image { mime_type, data: Some(d), .. }
                        if mime_type == "image/gif" && d == &STANDARD.encode(gif)
                ));
            }
            _ => panic!("expected user message"),
        }

        // Restoring again does not duplicate an already-present image.
        restore_images(&home, "t1", &mut page, &prior);
        if let ItemKind::UserMessage { content } = &page[0].kind {
            assert_eq!(content.len(), 2);
        }

        forget_threads(&home, &["t1".into()]);
        assert!(!has_sent_manifest(&home, "t1"));
    }

    #[test]
    fn hydrates_valid_local_images_and_ignores_non_images() {
        let (parent, home) = home();
        let real = parent.path().join("ok.png");
        let fake = parent.path().join("fake.png");
        fs::write(&real, PNG).unwrap();
        fs::write(&fake, b"not-an-image").unwrap();
        let mut items = vec![Item {
            id: "u1".into(),
            ordinal: 1,
            ts: None,
            turn_id: None,
            kind: ItemKind::UserMessage {
                content: vec![
                    ContentBlock::Image {
                        mime_type: String::new(),
                        data: None,
                        uri: Some(real.to_string_lossy().into_owned()),
                    },
                    ContentBlock::Image {
                        mime_type: String::new(),
                        data: None,
                        uri: Some(fake.to_string_lossy().into_owned()),
                    },
                ],
            },
        }];
        restore_images(&home, "t-local", &mut items, &[]);
        if let ItemKind::UserMessage { content } = &items[0].kind {
            assert!(matches!(
                &content[0],
                ContentBlock::Image { mime_type, data: Some(d), uri: None }
                    if mime_type == "image/png" && d == &STANDARD.encode(PNG)
            ));
            assert!(matches!(
                &content[1],
                ContentBlock::Image {
                    data: None,
                    uri: Some(_),
                    ..
                }
            ));
        }
    }

    #[test]
    fn stores_generic_uploaded_files_with_sanitized_names_and_cleans_on_forget() {
        let dir = tempfile::tempdir().unwrap();
        let home = Home::open(dir.path().join(".lunee"), dir.path().into()).unwrap();
        let uploaded = store_uploaded_file(&home, "remote-mac", "../../evil/report.pdf", b"hello")
            .unwrap()
            .ok()
            .unwrap();
        assert_eq!(uploaded.name, "report.pdf");
        assert_eq!(uploaded.size_bytes, 5);
        assert_eq!(fs::read(&uploaded.path).unwrap(), b"hello");

        let oversized = vec![0u8; FILE_LIMIT + 1];
        assert!(matches!(
            store_uploaded_file(&home, "remote-mac", "big.bin", &oversized),
            Ok(Err(Rejected::TooLarge))
        ));

        forget_device(&home, "remote-mac");
        assert!(!Path::new(&uploaded.path).exists());
    }
}
