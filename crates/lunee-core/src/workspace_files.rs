use std::{
    fs,
    io::{self, Write},
    path::{Component, Path, PathBuf},
    time::UNIX_EPOCH,
};

use lunee_agent_api::Result;
use lunee_proto::rpc::{
    WorkspaceCreateEntryParams, WorkspaceDeleteEntryParams, WorkspaceDirEntry, WorkspaceDirParams,
    WorkspaceDirResult, WorkspaceDuplicateEntryParams, WorkspaceEntryResult,
    WorkspaceRenameEntryParams, WorkspaceWriteParams, WorkspaceWriteResult,
};

use crate::{bad_request, files, internal};

const WRITE_LIMIT: usize = 4 * 1024 * 1024;
const MAX_DIR_ENTRIES: usize = 2000;

pub(crate) fn modified_ms(meta: &fs::Metadata) -> Option<i64> {
    meta.modified()
        .ok()?
        .duration_since(UNIX_EPOCH)
        .ok()
        .and_then(|d| i64::try_from(d.as_millis()).ok())
}

fn is_git_segment(name: &std::ffi::OsStr) -> bool {
    let text = name.to_string_lossy();
    let trimmed = if cfg!(windows) {
        text.trim_end_matches(['.', ' '])
    } else {
        &text
    };
    trimmed.eq_ignore_ascii_case(".git")
}

fn validate_rel_path(raw: &str, allow_empty: bool) -> Result<PathBuf> {
    let trimmed = raw.trim().replace('\\', "/");
    let trimmed = trimmed.trim_start_matches("./");
    if trimmed.is_empty() || trimmed == "." {
        if allow_empty {
            return Ok(PathBuf::new());
        }
        return Err(bad_request("Path cannot be empty"));
    }
    if trimmed.contains('\0') {
        return Err(bad_request("Invalid path"));
    }
    let path = Path::new(trimmed);
    if path.is_absolute() {
        return Err(bad_request("Path must be relative to the workspace"));
    }
    let mut clean = PathBuf::new();
    for part in path.components() {
        match part {
            Component::Normal(name) => {
                if is_git_segment(name) {
                    return Err(bad_request("Git metadata cannot be modified here"));
                }
                clean.push(name);
            }
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err(bad_request("Path must stay inside the workspace"));
            }
        }
    }
    if clean.as_os_str().is_empty() && !allow_empty {
        return Err(bad_request("Path cannot be empty"));
    }
    Ok(clean)
}

fn to_slash(path: &Path) -> String {
    path.components()
        .filter_map(|c| match c {
            Component::Normal(name) => Some(name.to_string_lossy().into_owned()),
            _ => None,
        })
        .collect::<Vec<_>>()
        .join("/")
}

fn resolve_checked(cwd: &Path, rel: &Path) -> Result<PathBuf> {
    let root = fs::canonicalize(cwd).map_err(|_| bad_request("Workspace folder does not exist"))?;
    if !root.is_dir() {
        return Err(bad_request("Workspace path is not a directory"));
    }
    if rel.as_os_str().is_empty() {
        return Ok(root);
    }
    let candidate = root.join(rel);
    // Validate existing path segments do not escape via symlinks; keep the full candidate path
    // because reject_links_under stops at the first missing segment.
    let _ = files::reject_links_under(&root, &candidate)?;
    if !candidate.starts_with(&root) {
        return Err(bad_request("Path is outside the workspace"));
    }
    Ok(candidate)
}

pub(crate) fn list_dir(cwd: &Path, params: &WorkspaceDirParams) -> Result<WorkspaceDirResult> {
    let rel = validate_rel_path(params.path.as_deref().unwrap_or(""), true)?;
    let target = resolve_checked(cwd, &rel)?;
    if !target.is_dir() {
        return Err(bad_request("Path is not a directory"));
    }
    let show_hidden = params.show_hidden.unwrap_or(false);
    let mut entries = Vec::new();
    let rd =
        fs::read_dir(&target).map_err(|e| bad_request(format!("Could not read directory: {e}")))?;
    for item in rd {
        let Ok(entry) = item else { continue };
        let raw_name = entry.file_name();
        if is_git_segment(&raw_name) {
            continue;
        }
        let name = raw_name.to_string_lossy().into_owned();
        if !show_hidden && name.starts_with('.') {
            continue;
        }
        let Ok(meta) = fs::symlink_metadata(entry.path()) else {
            continue;
        };
        let is_symlink = meta.file_type().is_symlink();
        let effective = if is_symlink {
            fs::metadata(entry.path()).unwrap_or(meta.clone())
        } else {
            meta
        };
        let child_rel = if rel.as_os_str().is_empty() {
            PathBuf::from(&name)
        } else {
            rel.join(&name)
        };
        entries.push(WorkspaceDirEntry {
            name,
            path: to_slash(&child_rel),
            is_dir: effective.is_dir(),
            size_bytes: if effective.is_file() {
                effective.len()
            } else {
                0
            },
            modified_ms: modified_ms(&effective),
            is_symlink,
        });
        if entries.len() >= MAX_DIR_ENTRIES {
            break;
        }
    }
    entries.sort_by(|a, b| {
        b.is_dir
            .cmp(&a.is_dir)
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
            .then_with(|| a.name.cmp(&b.name))
    });
    Ok(WorkspaceDirResult {
        path: to_slash(&rel),
        entries,
    })
}

pub(crate) fn write_file(
    cwd: &Path,
    params: &WorkspaceWriteParams,
) -> Result<WorkspaceWriteResult> {
    if params.content.len() > WRITE_LIMIT {
        return Err(bad_request("File exceeds 4 MB write limit"));
    }
    let rel = validate_rel_path(&params.path, false)?;
    let target = resolve_checked(cwd, &rel)?;
    let existing_meta = match fs::symlink_metadata(&target) {
        Ok(meta) if meta.file_type().is_symlink() => {
            return Err(bad_request("Cannot overwrite a symbolic link directly"));
        }
        Ok(meta) => Some(meta),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
        Err(error) => return Err(internal(error)),
    };
    if existing_meta.as_ref().is_some_and(fs::Metadata::is_dir) {
        return Err(bad_request("Cannot overwrite a directory"));
    }
    if let (Some(expected), Some(meta)) = (params.expected_modified_ms, existing_meta.as_ref()) {
        if let Some(current) = modified_ms(meta) {
            if (current - expected).abs() > 1 {
                return Ok(WorkspaceWriteResult {
                    path: to_slash(&rel),
                    size_bytes: meta.len(),
                    modified_ms: Some(current),
                    conflict: true,
                });
            }
        }
    }
    let parent = target
        .parent()
        .ok_or_else(|| bad_request("Invalid target path"))?;
    if !parent.is_dir() {
        fs::create_dir_all(parent).map_err(internal)?;
    }
    let mut temp = tempfile::NamedTempFile::new_in(parent).map_err(internal)?;
    temp.write_all(params.content.as_bytes())
        .map_err(internal)?;
    temp.flush().map_err(internal)?;
    if let Some(meta) = existing_meta {
        temp.as_file()
            .set_permissions(meta.permissions())
            .map_err(internal)?;
    }
    temp.persist(&target).map_err(|e| internal(e.error))?;
    let meta = fs::metadata(&target).map_err(internal)?;
    Ok(WorkspaceWriteResult {
        path: to_slash(&rel),
        size_bytes: meta.len(),
        modified_ms: modified_ms(&meta),
        conflict: false,
    })
}

pub(crate) fn create_entry(
    cwd: &Path,
    params: &WorkspaceCreateEntryParams,
) -> Result<WorkspaceEntryResult> {
    let rel = validate_rel_path(&params.path, false)?;
    let target = resolve_checked(cwd, &rel)?;
    if target.exists() {
        return Err(bad_request("An entry with that name already exists"));
    }
    if params.is_dir {
        fs::create_dir_all(&target).map_err(|e| bad_request(format!("Create failed: {e}")))?;
    } else {
        if let Some(parent) = target.parent() {
            if !parent.is_dir() {
                fs::create_dir_all(parent).map_err(internal)?;
            }
        }
        fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&target)
            .map_err(|e| bad_request(format!("Create failed: {e}")))?;
    }
    Ok(WorkspaceEntryResult {
        path: to_slash(&rel),
    })
}

pub(crate) fn rename_entry(
    cwd: &Path,
    params: &WorkspaceRenameEntryParams,
) -> Result<WorkspaceEntryResult> {
    let from_rel = validate_rel_path(&params.from, false)?;
    let to_rel = validate_rel_path(&params.to, false)?;
    let from = resolve_checked(cwd, &from_rel)?;
    let to = resolve_checked(cwd, &to_rel)?;
    if !from.exists() {
        return Err(bad_request("Source entry does not exist"));
    }
    if to.exists() {
        return Err(bad_request("Target name already exists"));
    }
    if let Some(parent) = to.parent() {
        if !parent.is_dir() {
            fs::create_dir_all(parent).map_err(internal)?;
        }
    }
    fs::rename(&from, &to).map_err(|e| bad_request(format!("Rename failed: {e}")))?;
    Ok(WorkspaceEntryResult {
        path: to_slash(&to_rel),
    })
}

fn copy_dir_recursive(src: &Path, dst: &Path) -> io::Result<()> {
    fs::create_dir_all(dst)?;
    for entry in fs::read_dir(src)? {
        let entry = entry?;
        let name = entry.file_name();
        if name == ".git" {
            continue;
        }
        let from = entry.path();
        let to = dst.join(name);
        let meta = fs::symlink_metadata(&from)?;
        if meta.is_dir() {
            copy_dir_recursive(&from, &to)?;
        } else if meta.is_file() {
            fs::copy(&from, &to)?;
        }
    }
    Ok(())
}

pub(crate) fn duplicate_entry(
    cwd: &Path,
    params: &WorkspaceDuplicateEntryParams,
) -> Result<WorkspaceEntryResult> {
    let rel = validate_rel_path(&params.path, false)?;
    let src = resolve_checked(cwd, &rel)?;
    if !src.exists() {
        return Err(bad_request("Source entry does not exist"));
    }
    let parent_rel = rel.parent().unwrap_or_else(|| Path::new(""));
    let file_name = rel
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or_else(|| bad_request("Invalid file name"))?;
    let (stem, ext) = match file_name.rfind('.') {
        Some(idx) if idx > 0 && !src.is_dir() => (&file_name[..idx], &file_name[idx..]),
        _ => (file_name, ""),
    };
    let mut candidate_rel = parent_rel.join(format!("{stem} copy{ext}"));
    let mut n = 2u32;
    while resolve_checked(cwd, &candidate_rel)?.exists() {
        candidate_rel = parent_rel.join(format!("{stem} copy {n}{ext}"));
        n += 1;
        if n > 999 {
            return Err(bad_request("Too many copies"));
        }
    }
    let dst = resolve_checked(cwd, &candidate_rel)?;
    if src.is_dir() {
        copy_dir_recursive(&src, &dst)
            .map_err(|e| bad_request(format!("Duplicate failed: {e}")))?;
    } else {
        fs::copy(&src, &dst).map_err(|e| bad_request(format!("Duplicate failed: {e}")))?;
    }
    Ok(WorkspaceEntryResult {
        path: to_slash(&candidate_rel),
    })
}

pub(crate) fn delete_entry(
    cwd: &Path,
    params: &WorkspaceDeleteEntryParams,
) -> Result<WorkspaceEntryResult> {
    let rel = validate_rel_path(&params.path, false)?;
    let target = resolve_checked(cwd, &rel)?;
    if !target.exists() && fs::symlink_metadata(&target).is_err() {
        return Err(bad_request("Entry does not exist"));
    }
    let meta = fs::symlink_metadata(&target).map_err(internal)?;
    if meta.file_type().is_dir() && !meta.file_type().is_symlink() {
        fs::remove_dir_all(&target).map_err(|e| bad_request(format!("Delete failed: {e}")))?;
    } else {
        fs::remove_file(&target).map_err(|e| bad_request(format!("Delete failed: {e}")))?;
    }
    Ok(WorkspaceEntryResult {
        path: to_slash(&rel),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dir_crud_round_trip_and_blocks_escape() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        assert!(validate_rel_path("../secret", false).is_err());
        assert!(validate_rel_path(".git/config", false).is_err());

        create_entry(
            root,
            &WorkspaceCreateEntryParams {
                cwd: root.to_string_lossy().into_owned(),
                path: "notes/hello.md".into(),
                is_dir: false,
            },
        )
        .unwrap();
        let wrote = write_file(
            root,
            &WorkspaceWriteParams {
                cwd: root.to_string_lossy().into_owned(),
                path: "notes/hello.md".into(),
                content: "hello world".into(),
                expected_modified_ms: None,
            },
        )
        .unwrap();
        assert!(!wrote.conflict);
        let conflict = write_file(
            root,
            &WorkspaceWriteParams {
                cwd: root.to_string_lossy().into_owned(),
                path: "notes/hello.md".into(),
                content: "overwrite".into(),
                expected_modified_ms: Some(1),
            },
        )
        .unwrap();
        assert!(conflict.conflict);

        let dup = duplicate_entry(
            root,
            &WorkspaceDuplicateEntryParams {
                cwd: root.to_string_lossy().into_owned(),
                path: "notes/hello.md".into(),
            },
        )
        .unwrap();
        assert_eq!(dup.path, "notes/hello copy.md");

        let renamed = rename_entry(
            root,
            &WorkspaceRenameEntryParams {
                cwd: root.to_string_lossy().into_owned(),
                from: dup.path,
                to: "notes/renamed.md".into(),
            },
        )
        .unwrap();
        assert_eq!(renamed.path, "notes/renamed.md");

        let listing = list_dir(
            root,
            &WorkspaceDirParams {
                cwd: root.to_string_lossy().into_owned(),
                path: Some("notes".into()),
                show_hidden: Some(false),
            },
        )
        .unwrap();
        assert_eq!(listing.entries.len(), 2);

        delete_entry(
            root,
            &WorkspaceDeleteEntryParams {
                cwd: root.to_string_lossy().into_owned(),
                path: "notes/renamed.md".into(),
            },
        )
        .unwrap();
        let listing = list_dir(
            root,
            &WorkspaceDirParams {
                cwd: root.to_string_lossy().into_owned(),
                path: Some("notes".into()),
                show_hidden: Some(false),
            },
        )
        .unwrap();
        assert_eq!(listing.entries.len(), 1);
    }

    #[test]
    fn rejects_case_variant_git_paths_and_symlinks_and_preserves_mode() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        assert!(validate_rel_path(".GIT/config", false).is_err());
        assert!(validate_rel_path("sub/.Git/HEAD", false).is_err());

        let cwd = root.to_string_lossy().into_owned();
        let script = root.join("run.sh");
        fs::write(&script, "#!/bin/sh\necho old\n").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&script, fs::Permissions::from_mode(0o755)).unwrap();
        }
        write_file(
            root,
            &WorkspaceWriteParams {
                cwd: cwd.clone(),
                path: "run.sh".into(),
                content: "#!/bin/sh\necho new\n".into(),
                expected_modified_ms: None,
            },
        )
        .unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(&script).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o755);
        }

        #[cfg(unix)]
        {
            let link = root.join("link.sh");
            std::os::unix::fs::symlink(&script, &link).unwrap();
            assert!(write_file(
                root,
                &WorkspaceWriteParams {
                    cwd,
                    path: "link.sh".into(),
                    content: "nope".into(),
                    expected_modified_ms: None,
                },
            )
            .is_err());
            assert!(fs::symlink_metadata(&link)
                .unwrap()
                .file_type()
                .is_symlink());
        }
    }
}
