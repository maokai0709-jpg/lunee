use std::{
    collections::{HashMap, HashSet},
    env,
    ffi::{OsStr, OsString},
    fs,
    io::Read,
    path::{Path, PathBuf},
    process::Stdio,
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Mutex,
    },
    time::Duration,
};

use lunee_agent_api::Result;
use lunee_proto::rpc::{LspServerInfo, LspServersResult, LspStartResult, ServerEvent};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    process::Command,
    sync::{broadcast, mpsc, watch},
};

use crate::{bad_request, internal};

const MAX_LSP_SESSIONS: usize = 8;
const MAX_FRAME_BYTES: usize = 8 * 1024 * 1024;
const MAX_HEADER_LINES: usize = 64;
const MAX_HEADER_LINE_BYTES: usize = 16 * 1024;

struct ServerSpec {
    language: &'static str,
    command: &'static str,
    args: &'static [&'static str],
}

const KNOWN_SERVERS: &[ServerSpec] = &[
    ServerSpec {
        language: "rust",
        command: "rust-analyzer",
        args: &[],
    },
    ServerSpec {
        language: "dart",
        command: "dart",
        args: &["language-server", "--protocol=lsp"],
    },
    ServerSpec {
        language: "kotlin",
        command: "kotlin-language-server",
        args: &[],
    },
    ServerSpec {
        language: "typescript",
        command: "typescript-language-server",
        args: &["--stdio"],
    },
    ServerSpec {
        language: "javascript",
        command: "typescript-language-server",
        args: &["--stdio"],
    },
    ServerSpec {
        language: "python",
        command: "pyright-langserver",
        args: &["--stdio"],
    },
    ServerSpec {
        language: "python",
        command: "pylsp",
        args: &[],
    },
    ServerSpec {
        language: "go",
        command: "gopls",
        args: &[],
    },
    ServerSpec {
        language: "c",
        command: "clangd",
        args: &[],
    },
    ServerSpec {
        language: "cpp",
        command: "clangd",
        args: &[],
    },
    ServerSpec {
        language: "json",
        command: "vscode-json-language-server",
        args: &["--stdio"],
    },
    ServerSpec {
        language: "css",
        command: "vscode-css-language-server",
        args: &["--stdio"],
    },
    ServerSpec {
        language: "html",
        command: "vscode-html-language-server",
        args: &["--stdio"],
    },
    ServerSpec {
        language: "java",
        command: "jdtls",
        args: &[],
    },
    ServerSpec {
        language: "swift",
        command: "sourcekit-lsp",
        args: &[],
    },
    ServerSpec {
        language: "vue",
        command: "vue-language-server",
        args: &["--stdio"],
    },
    ServerSpec {
        language: "yaml",
        command: "yaml-language-server",
        args: &["--stdio"],
    },
];

fn is_dir_group_key(key: &str) -> bool {
    matches!(key, "rust" | "go" | "kotlin" | "java")
}

#[cfg(unix)]
fn set_dir_bins_executable(dir: &Path) {
    use std::os::unix::fs::PermissionsExt;
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_file() {
            if let Ok(meta) = fs::metadata(&path) {
                let mode = meta.permissions().mode();
                if mode & 0o111 == 0 {
                    let _ = fs::set_permissions(&path, fs::Permissions::from_mode(mode | 0o100));
                }
            }
        }
    }
}

/// Puts `staging` in place of `target`, putting the previous directory back when that fails.
fn replace_dir(staging: &Path, target: &Path) -> Result<()> {
    let backup = target.with_extension("old");
    if backup.exists() {
        if target.exists() {
            fs::remove_dir_all(&backup).map_err(internal)?;
        } else {
            fs::rename(&backup, target).map_err(internal)?;
        }
    }
    let replaced = target.exists();
    if replaced {
        fs::rename(target, &backup).map_err(internal)?;
    }
    if let Err(error) = fs::rename(staging, target) {
        if replaced {
            fs::rename(&backup, target).map_err(|restore| {
                internal(format!(
                    "{error}; the previous version is kept at {}: {restore}",
                    backup.display()
                ))
            })?;
        }
        return Err(internal(error));
    }
    if replaced {
        let _ = fs::remove_dir_all(&backup);
    }
    Ok(())
}

fn verify_sha256(bytes: &[u8], expected: &str) -> Result<()> {
    use sha2::{Digest, Sha256};
    let actual: String = Sha256::digest(bytes)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect();
    if actual == expected {
        Ok(())
    } else {
        Err(bad_request(
            "The download does not match its expected checksum, so it was not installed",
        ))
    }
}

#[cfg(not(windows))]
fn gunzip_limited(bytes: &[u8], max_bytes: u64) -> Result<Vec<u8>> {
    let mut out = Vec::new();
    flate2::read::GzDecoder::new(bytes)
        .take(max_bytes + 1)
        .read_to_end(&mut out)
        .map_err(internal)?;
    if out.len() as u64 > max_bytes {
        return Err(bad_request("Unpacked archive exceeded size limit"));
    }
    Ok(out)
}

#[cfg(windows)]
fn unzip_file_limited(bytes: &[u8], file_name: &str, max_bytes: u64) -> Result<Vec<u8>> {
    let mut archive = zip::ZipArchive::new(std::io::Cursor::new(bytes))
        .map_err(|e| internal(format!("Invalid zip: {e}")))?;
    for i in 0..archive.len() {
        let entry = archive.by_index(i).map_err(|e| internal(e.to_string()))?;
        let matches = !entry.is_symlink()
            && entry
                .enclosed_name()
                .is_some_and(|path| path.file_name() == Some(OsStr::new(file_name)));
        if !matches {
            continue;
        }
        let mut out = Vec::new();
        entry
            .take(max_bytes + 1)
            .read_to_end(&mut out)
            .map_err(internal)?;
        if out.len() as u64 > max_bytes {
            return Err(bad_request("Unpacked archive exceeded size limit"));
        }
        return Ok(out);
    }
    Err(internal(format!("Archive did not contain {file_name}")))
}

fn extract_zip_safe(bytes: &[u8], dest: &Path) -> Result<()> {
    fs::create_dir_all(dest).map_err(internal)?;
    let cursor = std::io::Cursor::new(bytes);
    let mut archive =
        zip::ZipArchive::new(cursor).map_err(|e| internal(format!("Invalid zip archive: {e}")))?;
    let mut total: u64 = 0;
    for i in 0..archive.len() {
        let mut entry = archive.by_index(i).map_err(|e| internal(e.to_string()))?;
        if entry.is_symlink() {
            continue;
        }
        let Some(rel) = entry.enclosed_name() else {
            continue;
        };
        let out_path = dest.join(rel);
        if entry.is_dir() {
            fs::create_dir_all(&out_path).map_err(internal)?;
            continue;
        }
        if let Some(parent) = out_path.parent() {
            fs::create_dir_all(parent).map_err(internal)?;
        }
        let mut out = fs::File::create(&out_path).map_err(internal)?;
        let mut limited = (&mut entry).take(MAX_UNPACKED_BYTES.saturating_sub(total) + 1);
        let copied = std::io::copy(&mut limited, &mut out).map_err(internal)?;
        total = total.saturating_add(copied);
        if total > MAX_UNPACKED_BYTES {
            return Err(bad_request("Unpacked archive exceeded size limit"));
        }
    }
    Ok(())
}

fn extract_tar_gz_safe(bytes: &[u8], dest: &Path) -> Result<()> {
    use flate2::read::GzDecoder;
    use std::path::Component;

    fs::create_dir_all(dest).map_err(internal)?;
    let gz = GzDecoder::new(bytes);
    let mut archive = tar::Archive::new(gz);
    let mut total: u64 = 0;
    for entry in archive.entries().map_err(internal)? {
        let mut entry = entry.map_err(internal)?;
        let entry_type = entry.header().entry_type();
        if !entry_type.is_file() && !entry_type.is_dir() {
            continue;
        }
        let path = entry.path().map_err(internal)?.into_owned();
        if path.is_absolute()
            || path.components().any(|c| {
                matches!(
                    c,
                    Component::ParentDir | Component::RootDir | Component::Prefix(_)
                )
            })
        {
            continue;
        }
        let out_path = dest.join(path);
        if entry_type.is_dir() {
            fs::create_dir_all(&out_path).map_err(internal)?;
            continue;
        }
        if let Some(parent) = out_path.parent() {
            fs::create_dir_all(parent).map_err(internal)?;
        }
        let mut out = fs::File::create(&out_path).map_err(internal)?;
        let mut limited = (&mut entry).take(MAX_UNPACKED_BYTES.saturating_sub(total) + 1);
        let copied = std::io::copy(&mut limited, &mut out).map_err(internal)?;
        total = total.saturating_add(copied);
        if total > MAX_UNPACKED_BYTES {
            return Err(bad_request("Unpacked archive exceeded size limit"));
        }
    }
    Ok(())
}

#[cfg(unix)]
fn ensure_bin_dir_executable(prefix: &Path) {
    use std::os::unix::fs::PermissionsExt;
    let bin_dir = prefix.join("node_modules").join(".bin");
    let Ok(prefix_canon) = fs::canonicalize(prefix) else {
        return;
    };
    let Ok(entries) = fs::read_dir(&bin_dir) else {
        return;
    };
    for entry in entries.flatten() {
        let Ok(target) = fs::canonicalize(entry.path()) else {
            continue;
        };
        if !target.starts_with(&prefix_canon) || !target.is_file() {
            continue;
        }
        let Ok(meta) = fs::metadata(&target) else {
            continue;
        };
        let mode = meta.permissions().mode();
        if mode & 0o111 == 0 {
            let _ = fs::set_permissions(&target, fs::Permissions::from_mode(mode | 0o100));
        }
    }
}

#[cfg(not(windows))]
fn is_executable(path: &Path) -> bool {
    use std::os::unix::fs::PermissionsExt;
    path.metadata()
        .is_ok_and(|meta| meta.is_file() && meta.permissions().mode() & 0o111 != 0)
}

fn package_name_only(spec: &str) -> &str {
    match spec.rfind('@') {
        Some(idx) if idx > 0 => &spec[..idx],
        _ => spec,
    }
}

/// The release asset for this platform and its published SHA-256.
fn rust_analyzer_asset() -> Option<(String, &'static str)> {
    let (triple, sha256) = if cfg!(target_os = "macos") && cfg!(target_arch = "aarch64") {
        (
            "aarch64-apple-darwin",
            "eb71f5344cb3ab3c91ebd392390388d829c82fe2629a421871cc7247534aad7d",
        )
    } else if cfg!(target_os = "macos") && cfg!(target_arch = "x86_64") {
        (
            "x86_64-apple-darwin",
            "fab6a5fbfcfd6acfd5367de920f25b2cc48a2be6fb20eb3e6a15afdd1db04bd1",
        )
    } else if cfg!(target_os = "linux") && cfg!(target_env = "musl") && cfg!(target_arch = "x86_64")
    {
        (
            "x86_64-unknown-linux-musl",
            "713349d63265548d9b8cebceb0e7d129fde41b3af468a46477641a7a9b59a250",
        )
    } else if cfg!(target_os = "linux") && cfg!(target_arch = "x86_64") {
        (
            "x86_64-unknown-linux-gnu",
            "bd94a6cf8f3487179a19b5d3f398670ea21054b0e27c75ca69fae6f2dbd6c84c",
        )
    } else if cfg!(target_os = "linux") && cfg!(target_arch = "aarch64") {
        (
            "aarch64-unknown-linux-gnu",
            "4f541d0f7a0d2960bceb84429d4bf572ae50bc5aca9dc05034cb5529e3ab257d",
        )
    } else if cfg!(target_os = "windows") && cfg!(target_arch = "x86_64") {
        (
            "x86_64-pc-windows-msvc",
            "7017954a289487bf62a7d72a95f122ad70278a24bbbb8914b30492bb73ab7138",
        )
    } else if cfg!(target_os = "windows") && cfg!(target_arch = "aarch64") {
        (
            "aarch64-pc-windows-msvc",
            "2ef63798abd7aa687d9db8a049c98f586855e393780ae67117e26878d2eedbac",
        )
    } else {
        return None;
    };
    let ext = if cfg!(windows) { "zip" } else { "gz" };
    Some((format!(
        "https://github.com/rust-lang/rust-analyzer/releases/download/{RUST_ANALYZER_RELEASE}/rust-analyzer-{triple}.{ext}"
    ), sha256))
}

fn canonical_language(raw: &str) -> &str {
    let lower = raw.trim().to_ascii_lowercase();
    match lower.as_str() {
        "ts" | "tsx" | "typescriptreact" => "typescript",
        "js" | "jsx" | "javascriptreact" => "javascript",
        "py" => "python",
        "rs" => "rust",
        "kt" | "kts" => "kotlin",
        "yml" => "yaml",
        "h" => "c",
        "cc" | "cxx" | "hpp" | "hxx" => "cpp",
        "jsonc" => "json",
        "scss" | "less" => "css",
        other => KNOWN_SERVERS
            .iter()
            .find(|spec| spec.language == other)
            .map_or(raw.trim(), |spec| spec.language),
    }
}

struct InstallGroup {
    id: &'static str,
    npm_packages: &'static [&'static str],
}

const RUST_ANALYZER_RELEASE: &str = "2026-12-21";
const KOTLIN_LS_URL: &str =
    "https://github.com/fwcd/kotlin-language-server/releases/download/1.3.13/server.zip";
const KOTLIN_LS_SHA256: &str = "4fe7d71d087b307c7869036171bd9d8c6a4284cd7c25b89098b0a24eb2d9b6d2";
const JDTLS_URL: &str = "https://download.eclipse.org/jdtls/milestones/1.64.0/jdt-language-server-1.64.0-202612071418.tar.gz";
const JDTLS_SHA256: &str = "3621cbc4649c676873676bfde8bcf07bf3ed08da19e04bd98ab8aff5debdf6fd";
const GOPLS_PACKAGE: &str = "golang.org/x/tools/gopls@v0.25.0";
const MAX_ARCHIVE_BYTES: usize = 200 * 1024 * 1024;
const MAX_UNPACKED_BYTES: u64 = 512 * 1024 * 1024;

fn npm_group_for_language(language: &str) -> Option<&'static InstallGroup> {
    const TS: InstallGroup = InstallGroup {
        id: "typescript",
        npm_packages: &["typescript@5.9.3", "typescript-language-server@6.1.0"],
    };
    const PY: InstallGroup = InstallGroup {
        id: "python",
        npm_packages: &["pyright@1.1.414"],
    };
    const WEB: InstallGroup = InstallGroup {
        id: "web-langservers",
        npm_packages: &["vscode-langservers-extracted@4.10.0"],
    };
    const VUE: InstallGroup = InstallGroup {
        id: "vue",
        npm_packages: &["@vue/language-server@3.4.4"],
    };
    const YAML: InstallGroup = InstallGroup {
        id: "yaml",
        npm_packages: &["yaml-language-server@2.0.0"],
    };
    match canonical_language(language) {
        "typescript" | "javascript" => Some(&TS),
        "python" => Some(&PY),
        "json" | "css" | "html" => Some(&WEB),
        "vue" => Some(&VUE),
        "yaml" => Some(&YAML),
        _ => None,
    }
}

fn language_installable(language: &str) -> bool {
    matches!(
        canonical_language(language),
        "rust" | "go" | "kotlin" | "java"
    ) || npm_group_for_language(language).is_some()
}

fn push_dir_unique(out: &mut Vec<PathBuf>, dir: PathBuf) {
    if !out.contains(&dir) {
        out.push(dir);
    }
}

/// `v22.1.0` as `[22, 1, 0]`; names that are no version, such as `latest`, are empty.
fn version_key(path: &Path) -> Vec<u64> {
    let name = path.file_name().unwrap_or_default().to_string_lossy();
    name.trim_start_matches('v')
        .split('.')
        .map_while(|part| {
            let digits = part.bytes().take_while(u8::is_ascii_digit).count();
            part[..digits].parse().ok()
        })
        .collect()
}

fn versioned_node_dirs(root: &Path, suffix: &[&str], limit: usize) -> Vec<PathBuf> {
    let Ok(rd) = fs::read_dir(root) else {
        return Vec::new();
    };
    let mut dirs: Vec<PathBuf> = rd
        .filter_map(|entry| entry.ok())
        .map(|entry| entry.path())
        .filter(|path| path.is_dir())
        .collect();
    dirs.sort_by_cached_key(|dir| std::cmp::Reverse((version_key(dir), dir.clone())));
    let mut out = Vec::new();
    for dir in dirs.into_iter().take(limit) {
        let mut p = dir;
        for part in suffix {
            p.push(part);
        }
        if p.is_dir() {
            out.push(p);
        }
    }
    out
}

fn search_dirs_for(
    user_home: Option<&Path>,
    lsp_root: &Path,
    env_path: Option<&OsStr>,
) -> Vec<PathBuf> {
    let mut out: Vec<PathBuf> = Vec::new();
    if !lsp_root.as_os_str().is_empty() {
        push_dir_unique(
            &mut out,
            lsp_root.join("npm").join("node_modules").join(".bin"),
        );
        push_dir_unique(&mut out, lsp_root.join("rust").join("bin"));
        push_dir_unique(&mut out, lsp_root.join("go").join("bin"));
        push_dir_unique(&mut out, lsp_root.join("kotlin").join("server").join("bin"));
        push_dir_unique(&mut out, lsp_root.join("java").join("bin"));
    }
    if let Some(path_var) = env_path {
        for dir in env::split_paths(path_var) {
            push_dir_unique(&mut out, dir);
        }
    }
    if let Some(home) = user_home {
        for rel in [
            ".local/bin",
            ".cargo/bin",
            "go/bin",
            ".bun/bin",
            ".deno/bin",
            ".volta/bin",
            ".local/share/pnpm",
            ".local/share/mise/shims",
            ".asdf/shims",
        ] {
            let dir = home.join(rel);
            if dir.is_dir() {
                push_dir_unique(&mut out, dir);
            }
        }
        let node_roots: Vec<(PathBuf, &[&str])> = vec![
            (home.join(".local/share/mise/installs/node"), &["bin"]),
            (home.join(".nvm/versions/node"), &["bin"]),
            (
                home.join(".local/share/fnm/node-versions"),
                &["installation", "bin"],
            ),
            (home.join(".asdf/installs/nodejs"), &["bin"]),
        ];
        for (root, suffix) in node_roots {
            for dir in versioned_node_dirs(&root, suffix, 4) {
                push_dir_unique(&mut out, dir);
            }
        }
    }
    out
}

fn find_binary_in(dirs: &[PathBuf], command: &str) -> Option<(PathBuf, PathBuf)> {
    for dir in dirs {
        // Packages put a shell script without an extension next to these, which Windows cannot run.
        #[cfg(windows)]
        for ext in ["exe", "cmd", "bat"] {
            let win = dir.join(format!("{command}.{ext}"));
            if win.is_file() {
                return Some((win, dir.clone()));
            }
        }
        #[cfg(not(windows))]
        {
            let candidate = dir.join(command);
            if is_executable(&candidate) {
                return Some((candidate, dir.clone()));
            }
        }
    }
    None
}

fn is_path_within(root: &Path, candidate: &Path) -> bool {
    candidate != root && candidate.starts_with(root)
}

fn join_paths_env(dirs: &[PathBuf]) -> Option<OsString> {
    env::join_paths(dirs.iter().map(|p| p.as_os_str())).ok()
}

pub(crate) fn encode_frame(body: &str) -> Vec<u8> {
    let bytes = body.as_bytes();
    let header = format!("Content-Length: {}\r\n\r\n", bytes.len());
    let mut out = Vec::with_capacity(header.len() + bytes.len());
    out.extend_from_slice(header.as_bytes());
    out.extend_from_slice(bytes);
    out
}

pub(crate) async fn read_frame<R: tokio::io::AsyncBufRead + Unpin>(
    reader: &mut R,
) -> std::io::Result<Option<String>> {
    let mut content_length: Option<usize> = None;
    let mut line = Vec::new();
    let mut headers = 0usize;
    loop {
        line.clear();
        let mut read = 0usize;
        loop {
            let available = reader.fill_buf().await?;
            if available.is_empty() {
                if read == 0 && headers == 0 {
                    return Ok(None);
                }
                return Err(std::io::Error::new(
                    std::io::ErrorKind::UnexpectedEof,
                    "truncated LSP header",
                ));
            }
            if let Some(pos) = available.iter().position(|&b| b == b'\n') {
                let take = pos + 1;
                if read + take > MAX_HEADER_LINE_BYTES {
                    return Err(std::io::Error::new(
                        std::io::ErrorKind::InvalidData,
                        "LSP header line exceeded maximum size",
                    ));
                }
                line.extend_from_slice(&available[..take]);
                reader.consume(take);
                break;
            }
            let take = available.len();
            if read + take > MAX_HEADER_LINE_BYTES {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::InvalidData,
                    "LSP header line exceeded maximum size",
                ));
            }
            line.extend_from_slice(available);
            reader.consume(take);
            read += take;
        }
        let header = std::str::from_utf8(&line)
            .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e))?;
        let trimmed = header.trim_end_matches(['\r', '\n']);
        if trimmed.is_empty() {
            break;
        }
        headers += 1;
        if headers > MAX_HEADER_LINES {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                "too many LSP header lines",
            ));
        }
        if let Some((key, value)) = trimmed.split_once(':') {
            if key.trim().eq_ignore_ascii_case("content-length") {
                content_length = value.trim().parse::<usize>().ok();
            }
        }
    }
    let Some(len) = content_length else {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "missing Content-Length header",
        ));
    };
    if len > MAX_FRAME_BYTES {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "LSP frame exceeded maximum size",
        ));
    }
    let mut buf = vec![0u8; len];
    reader.read_exact(&mut buf).await?;
    String::from_utf8(buf)
        .map(Some)
        .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e))
}

struct LspSession {
    tx: mpsc::Sender<Vec<u8>>,
    kill: mpsc::Sender<()>,
    pid: Option<u32>,
    /// The install group of a server Lunee installed, whose files an update replaces.
    managed_group: Option<String>,
    /// Closes once the process has exited.
    exited: watch::Receiver<()>,
}

fn kill_process_tree(pid: Option<u32>) {
    #[cfg(unix)]
    if let Some(pid) = pid.and_then(|p| i32::try_from(p).ok()).filter(|&p| p > 0) {
        unsafe {
            libc::killpg(pid, libc::SIGKILL);
        }
    }
    #[cfg(not(unix))]
    let _ = pid;
}

async fn blocking<T: Send + 'static>(
    work: impl FnOnce() -> Result<T> + Send + 'static,
) -> Result<T> {
    tokio::task::spawn_blocking(work).await.map_err(internal)?
}

struct InstallBusyGuard {
    set: Arc<Mutex<HashSet<String>>>,
    key: String,
}

impl Drop for InstallBusyGuard {
    fn drop(&mut self) {
        self.set.lock().unwrap().remove(&self.key);
    }
}

pub(crate) struct LspManager {
    next_id: AtomicU64,
    sessions: Arc<Mutex<HashMap<String, LspSession>>>,
    starting: Mutex<usize>,
    lsp_root: PathBuf,
    installing: Arc<Mutex<HashSet<String>>>,
    install_lock: Arc<tokio::sync::Mutex<()>>,
}

impl Default for LspManager {
    fn default() -> Self {
        Self::new(PathBuf::new())
    }
}

struct StartGuard<'a>(&'a Mutex<usize>);

impl Drop for StartGuard<'_> {
    fn drop(&mut self) {
        let mut starting = self.0.lock().unwrap();
        *starting = starting.saturating_sub(1);
    }
}

impl LspManager {
    pub(crate) fn new(lsp_root: PathBuf) -> Self {
        Self {
            next_id: AtomicU64::new(0),
            sessions: Arc::new(Mutex::new(HashMap::new())),
            starting: Mutex::new(0),
            lsp_root,
            installing: Arc::new(Mutex::new(HashSet::new())),
            install_lock: Arc::new(tokio::sync::Mutex::new(())),
        }
    }

    fn search_dirs(&self) -> Vec<PathBuf> {
        search_dirs_for(
            env::home_dir().as_deref(),
            &self.lsp_root,
            env::var_os("PATH").as_deref(),
        )
    }

    fn pick_spec(&self, language: &str) -> Option<(&'static ServerSpec, PathBuf)> {
        let lang = canonical_language(language);
        let dirs = self.search_dirs();
        for spec in KNOWN_SERVERS {
            if spec.language == lang {
                if let Some((bin, _dir)) = find_binary_in(&dirs, spec.command) {
                    return Some((spec, bin));
                }
            }
        }
        None
    }

    pub(crate) fn servers(&self) -> LspServersResult {
        let dirs = self.search_dirs();
        let installing = self.installing.lock().unwrap();
        let mut seen = Vec::new();
        let mut out = Vec::new();
        for pass in [true, false] {
            for spec in KNOWN_SERVERS {
                if seen.contains(&spec.language) {
                    continue;
                }
                let found = find_binary_in(&dirs, spec.command);
                if found.is_some() != pass {
                    continue;
                }
                seen.push(spec.language);
                let group_installing =
                    if let Some(key) = Self::group_key_for_language(spec.language) {
                        installing.contains(&key)
                    } else {
                        false
                    };
                let managed = found.as_ref().is_some_and(|(bin, _)| {
                    !self.lsp_root.as_os_str().is_empty() && is_path_within(&self.lsp_root, bin)
                });
                out.push(LspServerInfo {
                    language: spec.language.to_owned(),
                    command: spec.command.to_owned(),
                    available: pass,
                    installable: !self.lsp_root.as_os_str().is_empty()
                        && language_installable(spec.language),
                    installing: group_installing,
                    managed,
                });
            }
        }
        LspServersResult { servers: out }
    }

    fn begin_group_busy(&self, group_key: &str) -> Result<InstallBusyGuard> {
        {
            let mut set = self.installing.lock().unwrap();
            if !set.insert(group_key.to_owned()) {
                return Err(bad_request(
                    "This language server operation is already in progress",
                ));
            }
        }
        Ok(InstallBusyGuard {
            set: self.installing.clone(),
            key: group_key.to_owned(),
        })
    }

    fn group_key_for_language(language: &str) -> Option<String> {
        let canon = canonical_language(language);
        if is_dir_group_key(canon) {
            Some(canon.to_owned())
        } else {
            npm_group_for_language(language).map(|g| g.id.to_owned())
        }
    }

    pub(crate) async fn install(&self, language: &str) -> Result<LspServersResult> {
        if self.lsp_root.as_os_str().is_empty() {
            return Err(bad_request("Managed LSP directory is not configured"));
        }
        if !language_installable(language) {
            return Err(bad_request(format!(
                "One-click install is not supported for '{language}'"
            )));
        }
        let group_key = Self::group_key_for_language(language)
            .ok_or_else(|| bad_request("Unsupported language"))?;
        let _busy = self.begin_group_busy(&group_key)?;
        let _lock = self.install_lock.lock().await;

        match group_key.as_str() {
            "rust" => self.install_rust_analyzer().await?,
            "go" => self.install_gopls().await?,
            "kotlin" => self.install_kotlin_ls().await?,
            "java" => self.install_jdtls().await?,
            _ => {
                let group = npm_group_for_language(language)
                    .ok_or_else(|| bad_request("Unsupported npm language group"))?;
                self.run_npm_group(group, true).await?;
            }
        }
        Ok(self.servers())
    }

    pub(crate) async fn uninstall(&self, language: &str) -> Result<LspServersResult> {
        if self.lsp_root.as_os_str().is_empty() || !self.lsp_root.is_absolute() {
            return Err(bad_request("Managed LSP directory is not configured"));
        }
        let group_key = Self::group_key_for_language(language).ok_or_else(|| {
            bad_request(format!(
                "Managed uninstall is not supported for '{language}'"
            ))
        })?;
        let _busy = self.begin_group_busy(&group_key)?;
        let _lock = self.install_lock.lock().await;
        if is_dir_group_key(&group_key) {
            self.stop_group(&group_key).await?;
            let dir = self.lsp_root.join(&group_key);
            if !is_path_within(&self.lsp_root, &dir) {
                return Err(bad_request("Invalid managed directory"));
            }
            blocking(move || {
                for dir in [dir.with_extension("old"), dir] {
                    if dir.exists() {
                        fs::remove_dir_all(&dir).map_err(internal)?;
                    }
                }
                Ok(())
            })
            .await?;
        } else {
            let group = npm_group_for_language(language)
                .ok_or_else(|| bad_request("Unsupported npm group"))?;
            self.run_npm_group(group, false).await?;
        }
        Ok(self.servers())
    }

    fn npm_invocation(&self, package_args: &[String]) -> Result<(PathBuf, Vec<OsString>)> {
        let dirs = self.search_dirs();
        #[cfg(windows)]
        {
            if let Some((node, node_dir)) = find_binary_in(&dirs, "node") {
                let cli = node_dir
                    .join("node_modules")
                    .join("npm")
                    .join("bin")
                    .join("npm-cli.js");
                if cli.is_file() {
                    let mut args = vec![cli.into_os_string()];
                    args.extend(package_args.iter().map(OsString::from));
                    return Ok((node, args));
                }
            }
        }
        if let Some((npm, _dir)) = find_binary_in(&dirs, "npm") {
            if cfg!(windows)
                && npm
                    .extension()
                    .is_some_and(|ext| ext == "cmd" || ext == "bat")
            {
                let quoted = package_args
                    .iter()
                    .map(|a| format!("\"{}\"", a.replace('"', "")))
                    .collect::<Vec<_>>()
                    .join(" ");
                let line = format!("\"{}\" {}", npm.to_string_lossy(), quoted);
                return Ok((
                    PathBuf::from("cmd.exe"),
                    vec![OsString::from("/C"), OsString::from(line)],
                ));
            }
            let mut args: Vec<OsString> = package_args.iter().map(OsString::from).collect();
            args.shrink_to_fit();
            return Ok((npm, args));
        }
        Err(bad_request(
            "npm was not found on this machine. Install Node.js first to install this language server.",
        ))
    }

    async fn run_npm_group(&self, group: &InstallGroup, install: bool) -> Result<()> {
        let prefix = self.lsp_root.join("npm");
        let dir = prefix.clone();
        blocking(move || {
            fs::create_dir_all(&dir).map_err(internal)?;
            let pkg_json = dir.join("package.json");
            if !pkg_json.exists() {
                fs::write(
                    &pkg_json,
                    b"{\n  \"name\": \"lunee-lsp-servers\",\n  \"private\": true\n}\n",
                )
                .map_err(internal)?;
            }
            Ok(())
        })
        .await?;
        let mut package_args: Vec<String> = if install {
            vec![
                "install".into(),
                "--prefix".into(),
                prefix.to_string_lossy().into_owned(),
                "--no-audit".into(),
                "--no-fund".into(),
                "--ignore-scripts".into(),
                "--loglevel=error".into(),
                "--save-exact".into(),
            ]
        } else {
            vec![
                "uninstall".into(),
                "--prefix".into(),
                prefix.to_string_lossy().into_owned(),
                "--no-audit".into(),
                "--no-fund".into(),
                "--loglevel=error".into(),
            ]
        };
        for p in group.npm_packages {
            package_args.push(if install {
                (*p).to_owned()
            } else {
                package_name_only(p).to_owned()
            });
        }
        let (program, args) = self.npm_invocation(&package_args)?;
        self.stop_group(group.id).await?;
        self.spawn_limited(&program, &args, &prefix, &[]).await?;
        #[cfg(unix)]
        if install {
            blocking(move || {
                ensure_bin_dir_executable(&prefix);
                Ok(())
            })
            .await?;
        }
        Ok(())
    }

    async fn spawn_limited(
        &self,
        program: &Path,
        args: &[OsString],
        cwd: &Path,
        extra_env: &[(&str, &OsStr)],
    ) -> Result<()> {
        let mut cmd = tokio::process::Command::new(program);
        cmd.args(args)
            .current_dir(cwd)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true)
            .env("PATH", self.augmented_child_path(program.parent()))
            .env("NO_COLOR", "1")
            .env("npm_config_update_notifier", "false");
        for (k, v) in extra_env {
            cmd.env(k, v);
        }
        #[cfg(unix)]
        cmd.process_group(0);
        #[cfg(windows)]
        cmd.creation_flags(0x0800_0000);
        let child = cmd
            .spawn()
            .map_err(|e| internal(format!("Could not run npm: {e}")))?;
        let pid = child.id();
        match tokio::time::timeout(Duration::from_secs(240), child.wait_with_output()).await {
            Ok(Ok(out)) if out.status.success() => Ok(()),
            Ok(Ok(out)) => {
                let err_text = String::from_utf8_lossy(&out.stderr);
                let out_text = String::from_utf8_lossy(&out.stdout);
                let combined = format!("{err_text}{out_text}");
                let tail: String = combined
                    .chars()
                    .rev()
                    .take(700)
                    .collect::<String>()
                    .chars()
                    .rev()
                    .collect();
                Err(bad_request(format!(
                    "Package manager exited with {}: {}",
                    out.status,
                    tail.trim()
                )))
            }
            Ok(Err(e)) => Err(internal(format!("Package manager failed: {e}"))),
            Err(_) => {
                kill_process_tree(pid);
                Err(bad_request("Language server installation timed out"))
            }
        }
    }

    fn http_client(&self) -> Result<reqwest::Client> {
        reqwest::Client::builder()
            .user_agent(format!("lunee/{}", env!("CARGO_PKG_VERSION")))
            .connect_timeout(Duration::from_secs(20))
            .timeout(Duration::from_secs(240))
            .build()
            .map_err(internal)
    }

    async fn download_verified(&self, url: &str, sha256: &'static str) -> Result<Vec<u8>> {
        let bytes = self.download_limited(url, MAX_ARCHIVE_BYTES).await?;
        blocking(move || {
            verify_sha256(&bytes, sha256)?;
            Ok(bytes)
        })
        .await
    }

    async fn download_limited(&self, url: &str, max_bytes: usize) -> Result<Vec<u8>> {
        use futures_util::StreamExt;
        let http = self.http_client()?;
        let response = http.get(url).send().await.map_err(internal)?;
        if !response.status().is_success() {
            return Err(bad_request(format!(
                "Download failed with HTTP {}",
                response.status()
            )));
        }
        if response
            .content_length()
            .is_some_and(|len| len > max_bytes as u64)
        {
            return Err(bad_request("Downloaded archive is too large"));
        }
        let mut stream = response.bytes_stream();
        let mut buf = Vec::new();
        while let Some(chunk) = stream.next().await {
            let chunk = chunk.map_err(internal)?;
            if buf.len().saturating_add(chunk.len()) > max_bytes {
                return Err(bad_request("Downloaded archive is too large"));
            }
            buf.extend_from_slice(&chunk);
        }
        Ok(buf)
    }

    fn ensure_java_available(&self) -> Result<()> {
        let dirs = self.search_dirs();
        if find_binary_in(&dirs, "java").is_some() {
            Ok(())
        } else {
            Err(bad_request(
                "Java (JDK) was not found on this machine. Install a JDK first to install this language server.",
            ))
        }
    }

    async fn install_gopls(&self) -> Result<()> {
        let dirs = self.search_dirs();
        let Some((go_bin, _)) = find_binary_in(&dirs, "go") else {
            return Err(bad_request(
                "go was not found on this machine. Install Go first to install gopls.",
            ));
        };
        let gobin = self.lsp_root.join("go").join("bin");
        let dir = gobin.clone();
        blocking(move || fs::create_dir_all(&dir).map_err(internal)).await?;
        let args = vec![OsString::from("install"), OsString::from(GOPLS_PACKAGE)];
        self.stop_group("go").await?;
        self.spawn_limited(&go_bin, &args, &gobin, &[("GOBIN", gobin.as_os_str())])
            .await?;
        #[cfg(unix)]
        blocking(move || {
            set_dir_bins_executable(&gobin);
            Ok(())
        })
        .await?;
        Ok(())
    }

    async fn install_kotlin_ls(&self) -> Result<()> {
        self.ensure_java_available()?;
        let bytes = self
            .download_verified(KOTLIN_LS_URL, KOTLIN_LS_SHA256)
            .await?;
        self.install_archive(
            "kotlin",
            "server/bin",
            "kotlin-language-server",
            move |dir| extract_zip_safe(&bytes, dir),
        )
        .await
    }

    async fn install_jdtls(&self) -> Result<()> {
        self.ensure_java_available()?;
        let bytes = self.download_verified(JDTLS_URL, JDTLS_SHA256).await?;
        self.install_archive("java", "bin", "jdtls", move |dir| {
            extract_tar_gz_safe(&bytes, dir)
        })
        .await
    }

    /// Unpacks beside the installed version and only then stops its sessions and replaces it.
    async fn install_archive(
        &self,
        group: &'static str,
        bin_dir: &'static str,
        bin_name: &'static str,
        extract: impl FnOnce(&Path) -> Result<()> + Send + 'static,
    ) -> Result<()> {
        let target = self.lsp_root.join(group);
        let staging = self
            .lsp_root
            .join(format!("{group}.new-{}", std::process::id()));
        let dir = staging.clone();
        let unpacked = blocking(move || {
            if dir.exists() {
                fs::remove_dir_all(&dir).map_err(internal)?;
            }
            extract(&dir)?;
            let bin_dir = dir.join(bin_dir);
            #[cfg(unix)]
            set_dir_bins_executable(&bin_dir);
            if !bin_dir.join(bin_name).is_file() {
                return Err(internal(format!("The archive was missing {bin_name}")));
            }
            Ok(())
        })
        .await;
        let installed = match unpacked {
            Ok(()) => match self.stop_group(group).await {
                Ok(()) => {
                    let staging = staging.clone();
                    blocking(move || replace_dir(&staging, &target)).await
                }
                Err(error) => Err(error),
            },
            Err(error) => Err(error),
        };
        if installed.is_err() {
            let _ = blocking(move || fs::remove_dir_all(&staging).map_err(internal)).await;
        }
        installed
    }

    async fn install_rust_analyzer(&self) -> Result<()> {
        let (url, sha256) = rust_analyzer_asset().ok_or_else(|| {
            bad_request("One-click rust-analyzer download is not supported on this platform")
        })?;
        let bytes = self.download_verified(&url, sha256).await?;
        let bin_name = if cfg!(windows) {
            "rust-analyzer.exe"
        } else {
            "rust-analyzer"
        };
        let dest_dir = self.lsp_root.join("rust").join("bin");
        let target = dest_dir.join(bin_name);
        let tmp = dest_dir.join(format!("{bin_name}.download-{}", std::process::id()));
        let unpacked = tmp.clone();
        let result = blocking(move || {
            #[cfg(not(windows))]
            let program = gunzip_limited(&bytes, MAX_UNPACKED_BYTES)?;
            #[cfg(windows)]
            let program = unzip_file_limited(&bytes, bin_name, MAX_UNPACKED_BYTES)?;
            fs::create_dir_all(&dest_dir).map_err(internal)?;
            fs::write(&unpacked, program).map_err(internal)?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                fs::set_permissions(&unpacked, fs::Permissions::from_mode(0o755))
                    .map_err(internal)?;
            }
            Ok(())
        })
        .await;
        let result = match result {
            Ok(()) => self.stop_group("rust").await,
            Err(error) => Err(error),
        };
        blocking(move || {
            let result = result.and_then(|()| fs::rename(&tmp, &target).map_err(internal));
            if result.is_err() {
                let _ = fs::remove_file(&tmp);
            }
            result
        })
        .await
    }

    /// Stops the running servers of an install group and waits for them to let go of its files.
    async fn stop_group(&self, group: &str) -> Result<()> {
        let running: Vec<_> = self
            .sessions
            .lock()
            .unwrap()
            .iter()
            .filter(|(_, session)| session.managed_group.as_deref() == Some(group))
            .map(|(id, session)| (id.clone(), session.exited.clone()))
            .collect();
        for (id, mut exited) in running {
            self.close(&id);
            let stopped = async { while exited.changed().await.is_ok() {} };
            if tokio::time::timeout(Duration::from_secs(5), stopped)
                .await
                .is_err()
            {
                return Err(bad_request(
                    "The running language server did not stop, so its files were left as they are",
                ));
            }
        }
        Ok(())
    }

    fn augmented_child_path(&self, extra_first: Option<&Path>) -> OsString {
        let dirs = self.search_dirs();
        let mut ordered: Vec<PathBuf> = Vec::new();
        if let Some(first) = extra_first {
            push_dir_unique(&mut ordered, first.to_path_buf());
        }
        for d in dirs {
            push_dir_unique(&mut ordered, d);
        }
        join_paths_env(&ordered).unwrap_or_default()
    }

    pub(crate) fn start(
        &self,
        cwd: &Path,
        language: &str,
        events: broadcast::Sender<Arc<ServerEvent>>,
    ) -> Result<LspStartResult> {
        let (spec, bin) = self
            .pick_spec(language)
            .ok_or_else(|| bad_request(format!("No language server installed for '{language}'")))?;
        let _start_guard = {
            let guard = self.sessions.lock().unwrap();
            let mut starting = self.starting.lock().unwrap();
            if guard.len() + *starting >= MAX_LSP_SESSIONS {
                return Err(bad_request("Maximum number of active LSP sessions reached"));
            }
            *starting += 1;
            StartGuard(&self.starting)
        };

        // Held until the session is listed, so an install either refuses this start or stops it.
        let installing = self.installing.lock().unwrap();
        let managed_group = is_path_within(&self.lsp_root, &bin)
            .then(|| Self::group_key_for_language(language))
            .flatten()
            .filter(|_| !self.lsp_root.as_os_str().is_empty());
        if managed_group
            .as_ref()
            .is_some_and(|group| installing.contains(group))
        {
            return Err(bad_request(
                "This language server is being installed or removed",
            ));
        }

        let bin_dir = bin.parent().map(Path::to_path_buf);
        let mut cmd = Command::new(&bin);
        cmd.args(spec.args)
            .current_dir(cwd)
            .env("PATH", self.augmented_child_path(bin_dir.as_deref()))
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true);
        #[cfg(unix)]
        cmd.process_group(0);
        #[cfg(windows)]
        cmd.creation_flags(0x0800_0000);

        let mut child = cmd
            .spawn()
            .map_err(|e| internal(format!("Could not start {}: {e}", spec.command)))?;
        let pid = child.id();
        let mut stdin = child
            .stdin
            .take()
            .ok_or_else(|| internal("LSP stdin pipe missing"))?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| internal("LSP stdout pipe missing"))?;

        let id = format!("lsp-{}", self.next_id.fetch_add(1, Ordering::Relaxed) + 1);
        let (tx, mut rx) = mpsc::channel::<Vec<u8>>(512);
        let (kill_tx, mut kill_rx) = mpsc::channel::<()>(1);
        let (running, exited) = watch::channel(());

        self.sessions.lock().unwrap().insert(
            id.clone(),
            LspSession {
                tx,
                kill: kill_tx,
                pid,
                managed_group,
                exited,
            },
        );
        drop(installing);

        let sessions = self.sessions.clone();
        tokio::spawn(async move {
            while let Some(frame) = rx.recv().await {
                if stdin.write_all(&frame).await.is_err() || stdin.flush().await.is_err() {
                    break;
                }
            }
            drop(stdin);
        });

        let reader_id = id.clone();
        let reader_events = events.clone();
        tokio::spawn(async move {
            let mut reader = BufReader::new(stdout);
            while let Ok(Some(message)) = read_frame(&mut reader).await {
                let _ = reader_events.send(Arc::new(ServerEvent::LspMessage {
                    id: reader_id.clone(),
                    message,
                }));
            }
        });

        let exit_id = id.clone();
        tokio::spawn(async move {
            let code = tokio::select! {
                _ = kill_rx.recv() => {
                    kill_process_tree(pid);
                    let _ = child.kill().await;
                    None
                }
                status = child.wait() => {
                    status.ok().and_then(|s| s.code())
                }
            };
            drop(running);
            sessions.lock().unwrap().remove(&exit_id);
            let _ = events.send(Arc::new(ServerEvent::LspExit { id: exit_id, code }));
        });

        Ok(LspStartResult {
            id,
            language: spec.language.to_owned(),
            command: spec.command.to_owned(),
        })
    }

    pub(crate) fn send(&self, id: &str, message: &str) -> Result<()> {
        if message.len() > MAX_FRAME_BYTES {
            return Err(bad_request("LSP message exceeded maximum size"));
        }
        let tx = {
            let guard = self.sessions.lock().unwrap();
            guard
                .get(id)
                .map(|session| session.tx.clone())
                .ok_or_else(|| bad_request("Unknown or closed LSP session"))?
        };
        tx.try_send(encode_frame(message))
            .map_err(|_| internal("LSP input queue is full or closed"))
    }

    pub(crate) fn close(&self, id: &str) {
        if let Some(session) = self.sessions.lock().unwrap().remove(id) {
            kill_process_tree(session.pid);
            let _ = session.kill.try_send(());
        }
    }
}

impl Drop for LspManager {
    fn drop(&mut self) {
        let sessions = std::mem::take(&mut *self.sessions.lock().unwrap());
        for (_, session) in sessions {
            kill_process_tree(session.pid);
            let _ = session.kill.try_send(());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn canonical_language_normalizes_aliases() {
        assert_eq!(canonical_language("tsx"), "typescript");
        assert_eq!(canonical_language("typescriptreact"), "typescript");
        assert_eq!(canonical_language("rs"), "rust");
        assert_eq!(canonical_language("py"), "python");
        assert_eq!(canonical_language("jsonc"), "json");
        assert_eq!(canonical_language("scss"), "css");
    }

    #[tokio::test]
    async fn frame_roundtrip_handles_utf8_and_eof() {
        let body = r#"{"jsonrpc":"2.0","method":"textDocument/hover","params":{"text":"你好"}}"#;
        let mut framed = encode_frame(body);
        framed.extend_from_slice(&encode_frame("{}"));
        let mut reader = BufReader::new(framed.as_slice());

        assert_eq!(
            read_frame(&mut reader).await.unwrap().as_deref(),
            Some(body)
        );
        assert_eq!(
            read_frame(&mut reader).await.unwrap().as_deref(),
            Some("{}")
        );
        assert_eq!(read_frame(&mut reader).await.unwrap(), None);
    }

    #[test]
    fn go_kotlin_java_are_installable_and_validated() {
        assert!(language_installable("go"));
        assert!(language_installable("kotlin"));
        assert!(language_installable("java"));
        assert!(language_installable("vue"));
        assert!(!language_installable("swift"));
        assert_eq!(
            LspManager::group_key_for_language("go").as_deref(),
            Some("go")
        );
        assert_eq!(
            LspManager::group_key_for_language("kt").as_deref(),
            Some("kotlin")
        );
        assert_eq!(
            LspManager::group_key_for_language("java").as_deref(),
            Some("java")
        );
        assert_eq!(
            LspManager::group_key_for_language("vue").as_deref(),
            Some("vue")
        );
    }

    #[test]
    fn search_dirs_prioritizes_managed_and_dedups() {
        let tmp = tempfile::tempdir().unwrap();
        let home = tmp.path().join("user");
        let lsp_root = home.join(".lunee").join("lsp-servers");
        let bin1 = lsp_root.join("npm").join("node_modules").join(".bin");
        let local_bin = home.join(".local").join("bin");
        fs::create_dir_all(&bin1).unwrap();
        fs::create_dir_all(&local_bin).unwrap();

        let env_path = env::join_paths([&bin1, &local_bin, &bin1]).unwrap();
        let dirs = search_dirs_for(Some(&home), &lsp_root, Some(&env_path));

        assert_eq!(dirs.first(), Some(&bin1));
        let local_count = dirs.iter().filter(|d| *d == &local_bin).count();
        assert_eq!(local_count, 1);
    }

    #[cfg(unix)]
    #[test]
    fn ensure_bin_dir_executable_adds_owner_exec_inside_prefix() {
        use std::os::unix::{fs::symlink, fs::PermissionsExt};
        let tmp = tempfile::tempdir().unwrap();
        let prefix = tmp.path().join("npm");
        let pkg_bin = prefix.join("node_modules").join("pkg").join("bin");
        let dot_bin = prefix.join("node_modules").join(".bin");
        fs::create_dir_all(&pkg_bin).unwrap();
        fs::create_dir_all(&dot_bin).unwrap();
        let target = pkg_bin.join("srv");
        fs::write(&target, b"#!/usr/bin/env node\n").unwrap();
        fs::set_permissions(&target, fs::Permissions::from_mode(0o600)).unwrap();
        let link = dot_bin.join("srv");
        symlink(&target, &link).unwrap();
        assert!(!is_executable(&link));
        ensure_bin_dir_executable(&prefix);
        assert!(is_executable(&link));
        assert_eq!(
            fs::metadata(&target).unwrap().permissions().mode() & 0o777,
            0o700
        );
    }

    #[test]
    fn versioned_node_dirs_finds_and_limits_bins() {
        let tmp = tempfile::tempdir().unwrap();
        for ver in ["v9.11.2", "20.10.0", "v22.1.0", "22.0.9", "latest"] {
            let bin = tmp.path().join(ver).join("bin");
            fs::create_dir_all(&bin).unwrap();
        }
        let dirs = versioned_node_dirs(tmp.path(), &["bin"], 2);
        assert_eq!(dirs.len(), 2);
        assert_eq!(dirs[1], tmp.path().join("22.0.9").join("bin"));
        assert_eq!(dirs[0], tmp.path().join("v22.1.0").join("bin"));
    }

    #[test]
    fn replace_dir_swaps_and_keeps_the_previous_version_on_failure() {
        let tmp = tempfile::tempdir().unwrap();
        let target = tmp.path().join("java");
        let staging = tmp.path().join("java.new-1");
        let version = || fs::read_to_string(target.join("version")).unwrap();
        fs::create_dir_all(&staging).unwrap();
        fs::write(staging.join("version"), "1").unwrap();
        replace_dir(&staging, &target).unwrap();
        assert_eq!(version(), "1");

        assert!(replace_dir(&staging, &target).is_err());
        assert_eq!(version(), "1");

        fs::create_dir_all(&staging).unwrap();
        fs::write(staging.join("version"), "2").unwrap();
        replace_dir(&staging, &target).unwrap();
        assert_eq!(version(), "2");
        assert!(!target.with_extension("old").exists());
    }

    #[test]
    fn downloads_are_checked_and_unpacked_within_limits() {
        let empty = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
        assert!(verify_sha256(b"", empty).is_ok());
        assert!(verify_sha256(b"changed", empty).is_err());
        #[cfg(not(windows))]
        {
            use std::io::Write;
            let mut gz = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
            gz.write_all(b"program").unwrap();
            let gz = gz.finish().unwrap();
            assert_eq!(gunzip_limited(&gz, 7).unwrap(), b"program");
            assert!(gunzip_limited(&gz, 6).is_err());
        }
    }

    #[test]
    fn managed_paths_are_compared_by_component() {
        let root = Path::new("/home/me/.lunee/lsp-servers");
        assert!(is_path_within(root, &root.join("rust")));
        assert!(!is_path_within(root, root));
        assert!(!is_path_within(
            root,
            Path::new("/home/me/.lunee/lsp-servers-old/rust")
        ));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn changing_an_install_stops_its_servers_and_refuses_new_ones() {
        use std::os::unix::fs::PermissionsExt;
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("lsp-servers");
        let bin = root.join("rust").join("bin").join("rust-analyzer");
        fs::create_dir_all(bin.parent().unwrap()).unwrap();
        fs::write(&bin, "#!/bin/sh\nexec sleep 60\n").unwrap();
        fs::set_permissions(&bin, fs::Permissions::from_mode(0o755)).unwrap();
        let manager = LspManager::new(root.clone());
        let (events, _keep) = broadcast::channel(16);

        let session = manager.start(tmp.path(), "rust", events.clone()).unwrap();
        let pid = manager.sessions.lock().unwrap()[&session.id].pid.unwrap();
        {
            let _busy = manager.begin_group_busy("rust").unwrap();
            assert!(manager.start(tmp.path(), "rust", events).is_err());
        }
        manager.uninstall("rust").await.unwrap();
        assert!(manager.sessions.lock().unwrap().is_empty());
        assert_eq!(
            unsafe { libc::kill(i32::try_from(pid).unwrap(), 0) },
            -1,
            "the server must be gone before its files are"
        );
        assert!(!root.join("rust").exists());
    }

    #[test]
    fn installable_groups_and_package_names_are_bounded() {
        assert!(language_installable("typescriptreact"));
        assert!(language_installable("javascript"));
        assert!(language_installable("rust"));
        assert!(language_installable("yaml"));
        assert!(!language_installable("dart"));
        assert_eq!(
            package_name_only("typescript-language-server@6.1.0"),
            "typescript-language-server"
        );
        assert_eq!(package_name_only("@scope/pkg@1.0.0"), "@scope/pkg");
        assert_eq!(package_name_only("plain"), "plain");
        assert!(rust_analyzer_asset().is_some());
    }

    #[test]
    fn servers_reports_installable_and_managed_flags_for_fake_managed_bin() {
        let tmp = tempfile::tempdir().unwrap();
        let lsp_root = tmp.path().join("lsp-servers");
        let bin_dir = lsp_root.join("npm").join("node_modules").join(".bin");
        fs::create_dir_all(&bin_dir).unwrap();
        let fake_bin = bin_dir.join("typescript-language-server");
        fs::write(&fake_bin, b"#!/bin/sh\nexit 0\n").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&fake_bin, fs::Permissions::from_mode(0o755)).unwrap();
        }

        let manager = LspManager::new(lsp_root);
        let result = manager.servers();
        let ts = result
            .servers
            .iter()
            .find(|s| s.language == "typescript")
            .unwrap();
        assert!(ts.installable);
        assert!(ts.available);
        assert!(ts.managed);
        let rust_srv = result
            .servers
            .iter()
            .find(|s| s.language == "rust")
            .unwrap();
        assert!(rust_srv.installable);
    }

    #[tokio::test]
    #[ignore = "downloads release archives from the network and needs Go and a JDK; run explicitly"]
    async fn live_install_pinned_servers_in_isolated_dir() {
        let tmp = tempfile::tempdir().unwrap();
        let manager = LspManager::new(tmp.path().join("lsp-servers"));
        for language in ["rust", "go", "kotlin", "java"] {
            let result = manager.install(language).await.unwrap();
            assert!(result
                .servers
                .iter()
                .any(|server| server.language == language && server.managed));
        }
    }

    #[tokio::test]
    #[ignore = "downloads npm packages from the network; run explicitly"]
    async fn live_install_and_uninstall_typescript_in_isolated_dir() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("lsp-servers");
        let manager = LspManager::new(root.clone());
        let after_install = manager.install("typescript").await.unwrap();
        let ts = after_install
            .servers
            .iter()
            .find(|s| s.language == "typescript")
            .unwrap();
        assert!(
            ts.available,
            "typescript-language-server should be found after install"
        );
        assert!(ts.managed, "binary should come from managed prefix");
        let bin = root
            .join("npm")
            .join("node_modules")
            .join(".bin")
            .join("typescript-language-server");
        assert!(
            bin.exists(),
            "installed bin script missing at {}",
            bin.display()
        );

        let after_uninstall = manager.uninstall("typescript").await.unwrap();
        let ts_after = after_uninstall
            .servers
            .iter()
            .find(|s| s.language == "typescript")
            .unwrap();
        assert!(
            !ts_after.managed,
            "managed marker should clear after uninstall"
        );
    }
}
