use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    process::Stdio,
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Mutex,
    },
};

use lunee_agent_api::Result;
use lunee_proto::rpc::{LspServerInfo, LspServersResult, LspStartResult, ServerEvent};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    process::Command,
    sync::{broadcast, mpsc},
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
        language: "yaml",
        command: "yaml-language-server",
        args: &["--stdio"],
    },
];

fn is_executable(path: &Path) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        path.is_file()
            && path
                .metadata()
                .is_ok_and(|meta| meta.permissions().mode() & 0o111 != 0)
    }
    #[cfg(not(unix))]
    {
        path.is_file()
    }
}

fn find_on_path(command: &str) -> Option<PathBuf> {
    let path_var = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&path_var) {
        let candidate = dir.join(command);
        if is_executable(&candidate) {
            return Some(candidate);
        }
        #[cfg(windows)]
        for ext in ["exe", "cmd", "bat"] {
            let win = dir.join(format!("{command}.{ext}"));
            if win.is_file() {
                return Some(win);
            }
        }
    }
    None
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

fn pick_spec(language: &str) -> Option<(&'static ServerSpec, PathBuf)> {
    let lang = canonical_language(language);
    for spec in KNOWN_SERVERS {
        if spec.language == lang {
            if let Some(bin) = find_on_path(spec.command) {
                return Some((spec, bin));
            }
        }
    }
    None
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

#[derive(Default)]
pub(crate) struct LspManager {
    next_id: AtomicU64,
    sessions: Arc<Mutex<HashMap<String, LspSession>>>,
    starting: Mutex<usize>,
}

struct StartGuard<'a>(&'a Mutex<usize>);

impl Drop for StartGuard<'_> {
    fn drop(&mut self) {
        let mut starting = self.0.lock().unwrap();
        *starting = starting.saturating_sub(1);
    }
}

impl LspManager {
    pub(crate) fn servers() -> LspServersResult {
        let mut seen = Vec::new();
        let mut out = Vec::new();
        for spec in KNOWN_SERVERS {
            if seen.contains(&spec.language) {
                continue;
            }
            if find_on_path(spec.command).is_some() {
                seen.push(spec.language);
                out.push(LspServerInfo {
                    language: spec.language.to_owned(),
                    command: spec.command.to_owned(),
                    available: true,
                });
            }
        }
        for spec in KNOWN_SERVERS {
            if seen.contains(&spec.language) {
                continue;
            }
            seen.push(spec.language);
            out.push(LspServerInfo {
                language: spec.language.to_owned(),
                command: spec.command.to_owned(),
                available: false,
            });
        }
        LspServersResult { servers: out }
    }

    pub(crate) fn start(
        &self,
        cwd: &Path,
        language: &str,
        events: broadcast::Sender<Arc<ServerEvent>>,
    ) -> Result<LspStartResult> {
        let (spec, bin) = pick_spec(language)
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

        let mut cmd = Command::new(&bin);
        cmd.args(spec.args)
            .current_dir(cwd)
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
        let (tx, mut rx) = mpsc::channel::<Vec<u8>>(64);
        let (kill_tx, mut kill_rx) = mpsc::channel::<()>(1);

        self.sessions.lock().unwrap().insert(
            id.clone(),
            LspSession {
                tx,
                kill: kill_tx,
                pid,
            },
        );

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
}
