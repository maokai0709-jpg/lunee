use std::{
    collections::HashMap,
    io::{Read, Write},
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Mutex,
    },
};

use lunee_agent_api::Result;
use lunee_proto::rpc::{
    ServerEvent, TerminalCreateParams, TerminalCreateResult, TerminalListResult,
    TerminalProfilesResult,
};
use portable_pty::{native_pty_system, CommandBuilder, MasterPty, PtySize};
use tokio::sync::broadcast;

use crate::{bad_request, herdr, internal};

const MAX_ATTACHED: usize = 12;

struct PtyHandle {
    writer: Mutex<Box<dyn Write + Send>>,
    master: Mutex<Box<dyn MasterPty + Send>>,
    child: Mutex<Box<dyn portable_pty::Child + Send + Sync>>,
    herdr_bin: Option<PathBuf>,
}

#[derive(Default)]
pub(crate) struct TerminalManager {
    next_id: AtomicU64,
    sessions: Mutex<HashMap<String, Arc<PtyHandle>>>,
}

impl TerminalManager {
    pub(crate) fn profiles() -> TerminalProfilesResult {
        let mut shells = Vec::new();
        #[cfg(windows)]
        {
            for cand in ["pwsh.exe", "powershell.exe", "cmd.exe"] {
                shells.push(cand.to_owned());
            }
        }
        #[cfg(not(windows))]
        {
            if let Ok(env_shell) = std::env::var("SHELL") {
                if !env_shell.is_empty() && Path::new(&env_shell).exists() {
                    shells.push(env_shell);
                }
            }
            for cand in ["/bin/zsh", "/bin/bash", "/usr/bin/fish", "/bin/sh"] {
                if Path::new(cand).exists() && !shells.iter().any(|s| s == cand) {
                    shells.push(cand.to_owned());
                }
            }
        }
        TerminalProfilesResult {
            shells,
            herdr_available: herdr::find_binary().is_some(),
        }
    }

    pub(crate) fn list(&self) -> Result<TerminalListResult> {
        if let Some(bin) = herdr::find_binary() {
            return Ok(TerminalListResult {
                herdr_available: true,
                terminals: herdr::list(&bin)?,
            });
        }
        Ok(TerminalListResult {
            herdr_available: false,
            terminals: Vec::new(),
        })
    }

    pub(crate) fn create(
        self: &Arc<Self>,
        cwd: &Path,
        params: &TerminalCreateParams,
        events: broadcast::Sender<Arc<ServerEvent>>,
    ) -> Result<TerminalCreateResult> {
        let available = Self::profiles().shells;
        let shell = match params
            .shell
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            Some(requested) if available.iter().any(|s| s == requested) => requested.to_owned(),
            Some(_) => return Err(bad_request("Requested shell is not in available profiles")),
            None => available
                .into_iter()
                .next()
                .ok_or_else(|| bad_request("No shell found on this host"))?,
        };
        let cols = params.cols.clamp(20, 400);
        let rows = params.rows.clamp(5, 200);

        let herdr_bin = herdr::find_binary();
        let (id, backend, persistent, cmd) = if let Some(ref bin) = herdr_bin {
            let addr = match params.attach_id.as_deref().filter(|s| !s.is_empty()) {
                Some(existing) if herdr::is_live(bin, existing) => existing.to_owned(),
                _ => herdr::run(bin, cwd, &shell, params.name.as_deref())?,
            };
            // Drop any stale local attach viewer for the same address before reattaching.
            self.detach_viewer(&addr);
            let mut c = CommandBuilder::new(bin);
            c.args(["attach", "--history", "500", &addr]);
            c.env("TERM", "xterm-256color");
            c.env("COLORTERM", "truecolor");
            (addr, "herdr".to_owned(), true, c)
        } else {
            let id = format!("term-{}", self.next_id.fetch_add(1, Ordering::Relaxed) + 1);
            let mut c = CommandBuilder::new(&shell);
            #[cfg(not(windows))]
            c.arg("-l");
            c.cwd(cwd);
            c.env("TERM", "xterm-256color");
            c.env("COLORTERM", "truecolor");
            (id, "pty".to_owned(), false, c)
        };

        {
            let map = self.sessions.lock().unwrap();
            if map.len() >= MAX_ATTACHED && !map.contains_key(&id) {
                return Err(bad_request("Maximum number of attached terminals reached"));
            }
        }

        let pty_system = native_pty_system();
        let pair = pty_system
            .openpty(PtySize {
                rows,
                cols,
                pixel_width: 0,
                pixel_height: 0,
            })
            .map_err(|e| internal(format!("Could not open PTY: {e}")))?;

        let child = pair
            .slave
            .spawn_command(cmd)
            .map_err(|e| internal(format!("Could not start terminal: {e}")))?;
        drop(pair.slave);

        let mut reader = pair
            .master
            .try_clone_reader()
            .map_err(|e| internal(format!("Could not clone PTY reader: {e}")))?;
        let writer = pair
            .master
            .take_writer()
            .map_err(|e| internal(format!("Could not open PTY writer: {e}")))?;

        let handle = Arc::new(PtyHandle {
            writer: Mutex::new(writer),
            master: Mutex::new(pair.master),
            child: Mutex::new(child),
            herdr_bin,
        });
        self.sessions
            .lock()
            .unwrap()
            .insert(id.clone(), Arc::clone(&handle));

        let manager = Arc::clone(self);
        let out_id = id.clone();
        std::thread::Builder::new()
            .name(format!("lunee-pty-{out_id}"))
            .spawn(move || {
                let mut buf = [0u8; 4096];
                let mut pending = Vec::new();
                loop {
                    match reader.read(&mut buf) {
                        Ok(0) => break,
                        Ok(n) => {
                            pending.extend_from_slice(&buf[..n]);
                            let valid_len = match std::str::from_utf8(&pending) {
                                Ok(_) => pending.len(),
                                Err(e) => {
                                    if e.error_len().is_some() {
                                        pending.len()
                                    } else {
                                        e.valid_up_to()
                                    }
                                }
                            };
                            if valid_len > 0 {
                                let data =
                                    String::from_utf8_lossy(&pending[..valid_len]).into_owned();
                                pending.drain(..valid_len);
                                let _ = events.send(Arc::new(ServerEvent::TerminalOutput {
                                    id: out_id.clone(),
                                    data,
                                }));
                            }
                        }
                        Err(_) => break,
                    }
                }
                if !pending.is_empty() {
                    let data = String::from_utf8_lossy(&pending).into_owned();
                    let _ = events.send(Arc::new(ServerEvent::TerminalOutput {
                        id: out_id.clone(),
                        data,
                    }));
                }
                let code = handle
                    .child
                    .lock()
                    .ok()
                    .and_then(|mut c| c.wait().ok())
                    .map(|status| status.exit_code() as i32);
                // Only remove if this exact handle is still the active viewer for `out_id`.
                let mut map = manager.sessions.lock().unwrap();
                if map
                    .get(&out_id)
                    .is_some_and(|cur| Arc::ptr_eq(cur, &handle))
                {
                    map.remove(&out_id);
                    drop(map);
                    let _ = events.send(Arc::new(ServerEvent::TerminalExit { id: out_id, code }));
                }
            })
            .map_err(internal)?;

        Ok(TerminalCreateResult {
            id,
            shell,
            backend,
            persistent,
        })
    }

    pub(crate) fn write(&self, id: &str, data: &str) -> Result<()> {
        let handle = self
            .sessions
            .lock()
            .unwrap()
            .get(id)
            .cloned()
            .ok_or_else(|| bad_request("Terminal session not found"))?;
        let mut writer = handle.writer.lock().unwrap();
        writer
            .write_all(data.as_bytes())
            .and_then(|_| writer.flush())
            .map_err(|e| bad_request(format!("Terminal write failed: {e}")))
    }

    pub(crate) fn resize(&self, id: &str, cols: u16, rows: u16) -> Result<()> {
        let handle = self
            .sessions
            .lock()
            .unwrap()
            .get(id)
            .cloned()
            .ok_or_else(|| bad_request("Terminal session not found"))?;
        let master = handle.master.lock().unwrap();
        master
            .resize(PtySize {
                rows: rows.clamp(5, 200),
                cols: cols.clamp(20, 400),
                pixel_width: 0,
                pixel_height: 0,
            })
            .map_err(|e| bad_request(format!("Terminal resize failed: {e}")))
    }

    fn detach_viewer(&self, id: &str) -> Option<PathBuf> {
        let handle = self.sessions.lock().unwrap().remove(id)?;
        let bin = handle.herdr_bin.clone();
        if let Ok(mut child) = handle.child.lock() {
            let _ = child.kill();
        }
        bin
    }

    /// Closes a terminal view; when `kill` is true (or not backed by `herdr-core`), terminates the process.
    pub(crate) fn close(&self, id: &str, kill: bool) {
        let bin = self.detach_viewer(id);
        if kill {
            if let Some(bin) = bin.or_else(herdr::find_binary) {
                herdr::kill_and_rm(&bin, id);
            }
        }
    }

    /// Detaches all local viewer processes; persistent `herdr-core` terminals stay alive across restarts.
    pub(crate) fn detach_all(&self) {
        let all: Vec<Arc<PtyHandle>> = self
            .sessions
            .lock()
            .unwrap()
            .drain()
            .map(|(_, h)| h)
            .collect();
        for handle in all {
            if let Ok(mut child) = handle.child.lock() {
                let _ = child.kill();
            }
        }
    }
}

impl Drop for TerminalManager {
    fn drop(&mut self) {
        self.detach_all();
    }
}
