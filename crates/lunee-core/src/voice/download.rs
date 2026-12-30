use super::*;

pub(super) async fn run_downloads<F>(
    root: &Path,
    downloads: &[(&Asset, PathBuf, Option<EngineKind>)],
    publish: &F,
) -> Result<u64>
where
    F: Fn(ServerEvent) + Send + Sync,
{
    let total_bytes: u64 = downloads.iter().map(|(asset, _, _)| asset.bytes).sum();
    if downloads.is_empty() {
        return Ok(0);
    }
    let client = reqwest::Client::builder()
        .user_agent(format!("lunee/{}", env!("CARGO_PKG_VERSION")))
        .connect_timeout(Duration::from_secs(20))
        .build()
        .map_err(internal)?;

    let mut base_offset = 0;
    for (asset, dest, runtime_engine) in downloads {
        download_and_place(
            &client,
            root,
            dest,
            asset,
            base_offset,
            total_bytes,
            publish,
        )
        .await?;
        if let Some(engine) = runtime_engine {
            if !has_runtime(root, *engine) {
                let _ = remove_dir(dest);
                return Err(internal(
                    "Downloaded voice runtime archive did not contain the expected native library",
                ));
            }
        }
        base_offset += asset.bytes;
    }
    Ok(total_bytes)
}

pub(super) async fn download_and_place<F>(
    client: &reqwest::Client,
    root: &Path,
    dest: &Path,
    asset: &Asset,
    base_offset: u64,
    total_bytes: u64,
    publish: &F,
) -> Result<()>
where
    F: Fn(ServerEvent) + Send + Sync,
{
    publish(ServerEvent::VoiceProgress {
        stage: format!("downloading_{}", asset.name),
        downloaded_bytes: base_offset,
        total_bytes,
        done: false,
        error: None,
    });
    let response = client.get(asset.url).send().await.map_err(|error| {
        AgentError::new(
            ErrorCode::AgentUnavailable,
            format!("Download failed: {error}"),
        )
    })?;
    if !response.status().is_success() {
        return Err(AgentError::new(
            ErrorCode::AgentUnavailable,
            format!("Download returned HTTP {}", response.status()),
        ));
    }

    let mut tmp = tempfile::NamedTempFile::new_in(root).map_err(internal)?;
    let mut hasher = Sha256::new();
    let mut downloaded = 0u64;
    let mut last_emit = 0u64;
    let mut stream = response.bytes_stream();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|error| {
            AgentError::new(
                ErrorCode::AgentUnavailable,
                format!("Download interrupted: {error}"),
            )
        })?;
        downloaded += chunk.len() as u64;
        if downloaded > asset.bytes {
            return Err(internal(format!("Unexpected size for {}", asset.name)));
        }
        tmp.as_file_mut().write_all(&chunk).map_err(internal)?;
        hasher.update(&chunk);
        if downloaded.saturating_sub(last_emit) >= 262_144 {
            last_emit = downloaded;
            publish(ServerEvent::VoiceProgress {
                stage: format!("downloading_{}", asset.name),
                downloaded_bytes: (base_offset + downloaded).min(total_bytes),
                total_bytes,
                done: false,
                error: None,
            });
        }
    }
    if downloaded != asset.bytes {
        return Err(internal(format!("Unexpected size for {}", asset.name)));
    }
    tmp.as_file().sync_all().map_err(internal)?;

    let digest = format!("{:x}", hasher.finalize());
    if !digest.eq_ignore_ascii_case(asset.sha256) {
        return Err(internal(format!(
            "SHA-256 verification failed for {} (expected {}, got {digest})",
            asset.name, asset.sha256
        )));
    }

    match asset.archive {
        ArchiveKind::RawFile(filename) => {
            fs::create_dir_all(dest).map_err(internal)?;
            let target = dest.join(filename);
            if target.exists() {
                let _ = fs::remove_file(&target);
            }
            tmp.persist(&target).map_err(|e| internal(e.error))?;
            return Ok(());
        }
        ArchiveKind::TarBz2 | ArchiveKind::TarGz | ArchiveKind::Zip => {}
    }

    publish(ServerEvent::VoiceProgress {
        stage: format!("extracting_{}", asset.name),
        downloaded_bytes: (base_offset + asset.bytes).min(total_bytes),
        total_bytes,
        done: false,
        error: None,
    });

    let archive_path = tmp.into_temp_path();
    let archive_kind = asset.archive;
    let trim_dev_files = asset.name == "runtime";
    let staging = tempfile::tempdir_in(root).map_err(internal)?;
    let staging = tokio::task::spawn_blocking(move || -> io::Result<tempfile::TempDir> {
        let extract_dir = staging.path().join("files");
        fs::create_dir(&extract_dir)?;
        match archive_kind {
            ArchiveKind::TarBz2 => {
                let file = File::open(&archive_path)?;
                let decoder = bzip2_rs::DecoderReader::new(io::BufReader::new(file));
                unpack_tar(decoder, &extract_dir, trim_dev_files)?;
            }
            ArchiveKind::TarGz => {
                let file = File::open(&archive_path)?;
                let decoder = flate2::read::GzDecoder::new(io::BufReader::new(file));
                unpack_tar(decoder, &extract_dir, trim_dev_files)?;
            }
            ArchiveKind::Zip => {
                let file = File::open(&archive_path)?;
                let mut archive = zip::ZipArchive::new(file)
                    .map_err(|e| io::Error::other(format!("Invalid zip archive: {e}")))?;
                for idx in 0..archive.len() {
                    let mut entry = archive
                        .by_index(idx)
                        .map_err(|e| io::Error::other(format!("Zip entry error: {e}")))?;
                    if entry.is_symlink() {
                        continue;
                    }
                    let Some(enclosed) = entry.enclosed_name() else {
                        continue;
                    };
                    if trim_dev_files && is_skippable_runtime_dev_file(&enclosed) {
                        continue;
                    }
                    let out_path = extract_dir.join(enclosed);
                    if entry.is_dir() {
                        fs::create_dir_all(&out_path)?;
                    } else {
                        if let Some(parent) = out_path.parent() {
                            fs::create_dir_all(parent)?;
                        }
                        let mut outfile = File::create(&out_path)?;
                        io::copy(&mut entry, &mut outfile)?;
                    }
                }
            }
            ArchiveKind::RawFile(_) => unreachable!(),
        }
        Ok(staging)
    })
    .await
    .map_err(internal)?
    .map_err(internal)?;
    if let Some(parent) = dest.parent() {
        fs::create_dir_all(parent).map_err(internal)?;
    }
    remove_dir(dest).map_err(internal)?;
    fs::rename(staging.path().join("files"), dest).map_err(internal)?;
    Ok(())
}

pub(super) fn is_skippable_runtime_dev_file(path: &Path) -> bool {
    let Some(ext) = path.extension().and_then(|e| e.to_str()) else {
        return false;
    };
    if ext.eq_ignore_ascii_case("lib") || ext.eq_ignore_ascii_case("h") {
        return true;
    }
    path.file_name()
        .and_then(|n| n.to_str())
        .is_some_and(|n| n.eq_ignore_ascii_case("whisper.dll"))
}

pub(super) fn normalize_relative_path(path: &Path) -> Option<PathBuf> {
    use std::path::Component;
    let mut parts: Vec<OsString> = Vec::new();
    for component in path.components() {
        match component {
            Component::CurDir => {}
            Component::Normal(seg) => parts.push(seg.to_os_string()),
            Component::ParentDir => {
                parts.pop()?;
            }
            Component::RootDir | Component::Prefix(_) => return None,
        }
    }
    (!parts.is_empty()).then(|| parts.into_iter().collect())
}

pub(super) fn unpack_tar<R: io::Read>(
    reader: R,
    extract_dir: &Path,
    trim_dev_files: bool,
) -> io::Result<()> {
    let mut archive = tar::Archive::new(reader);
    let mut pending_symlinks: Vec<(PathBuf, PathBuf)> = Vec::new();
    for entry in archive.entries()? {
        let mut entry = entry?;
        let kind = entry.header().entry_type();
        if kind.is_hard_link() {
            continue;
        }
        let rel_path = match entry.path() {
            Ok(path) => path.into_owned(),
            Err(_) => continue,
        };
        let Some(clean_rel) = normalize_relative_path(&rel_path) else {
            continue;
        };
        if kind.is_symlink() {
            if let Ok(Some(target)) = entry.link_name() {
                pending_symlinks.push((clean_rel, target.into_owned()));
            }
            continue;
        }
        if trim_dev_files && kind.is_file() && is_skippable_runtime_dev_file(&clean_rel) {
            continue;
        }
        entry.unpack_in(extract_dir)?;
    }

    // Recreate intra-archive relative file symlinks (such as `libcrispasr.dylib -> libcrispasr.1.dylib`
    // and `libggml.so.1 -> libggml.so.1.0.0`) after regular files exist, rejecting any link that
    // escapes `extract_dir` or points to a directory.
    #[cfg(unix)]
    if !pending_symlinks.is_empty() {
        let link_map: std::collections::HashMap<PathBuf, PathBuf> =
            pending_symlinks.iter().cloned().collect();
        for (rel_link, raw_target) in &pending_symlinks {
            if raw_target.is_absolute() {
                continue;
            }
            if resolve_tar_file_symlink(extract_dir, rel_link, &link_map).is_none() {
                continue;
            }
            let dest_link = extract_dir.join(rel_link);
            if let Some(parent) = dest_link.parent() {
                fs::create_dir_all(parent)?;
            }
            if fs::symlink_metadata(&dest_link).is_ok() {
                let _ = fs::remove_file(&dest_link);
            }
            std::os::unix::fs::symlink(raw_target, &dest_link)?;
        }
    }
    #[cfg(not(unix))]
    let _ = pending_symlinks;

    Ok(())
}

#[cfg(any(unix, test))]
pub(super) fn resolve_tar_file_symlink(
    extract_dir: &Path,
    start_rel: &Path,
    links: &std::collections::HashMap<PathBuf, PathBuf>,
) -> Option<PathBuf> {
    let mut current = start_rel.to_path_buf();
    for _ in 0..8 {
        let target = links.get(&current)?;
        if target.is_absolute() {
            return None;
        }
        let joined = match current.parent() {
            Some(parent) => parent.join(target),
            None => target.clone(),
        };
        let next = normalize_relative_path(&joined)?;
        if !links.contains_key(&next) {
            let abs = extract_dir.join(&next);
            return fs::symlink_metadata(&abs)
                .is_ok_and(|meta| meta.is_file())
                .then_some(next);
        }
        current = next;
    }
    None
}
