use std::{
    collections::VecDeque,
    sync::Mutex,
    time::{Duration, Instant},
};

#[cfg(unix)]
use std::collections::HashMap;

use lunee_proto::rpc::{DiskMountMetrics, SystemMetrics};

const HISTORY_LEN: usize = 48;
const MIN_SAMPLE_INTERVAL: Duration = Duration::from_millis(1200);

#[derive(Default)]
struct CpuTimes {
    busy: u64,
    total: u64,
}

#[derive(Default)]
struct NetTotals {
    rx_bytes: u64,
    tx_bytes: u64,
}

struct MetricsState {
    last_sample_at: Option<Instant>,
    prev_cpu: Option<CpuTimes>,
    prev_net: Option<(Instant, NetTotals)>,
    cpu_history: VecDeque<f32>,
    net_rx_history: VecDeque<f64>,
    net_tx_history: VecDeque<f64>,
    cached: Option<SystemMetrics>,
}

pub(crate) struct SystemMetricsCollector {
    state: Mutex<MetricsState>,
}

impl SystemMetricsCollector {
    pub(crate) fn new() -> Self {
        let now = Instant::now();
        let prev_cpu = read_cpu_times();
        let prev_net = read_net_totals().map(|n| (now, n));
        Self {
            state: Mutex::new(MetricsState {
                last_sample_at: None,
                prev_cpu,
                prev_net,
                cpu_history: VecDeque::with_capacity(HISTORY_LEN),
                net_rx_history: VecDeque::with_capacity(HISTORY_LEN),
                net_tx_history: VecDeque::with_capacity(HISTORY_LEN),
                cached: None,
            }),
        }
    }

    pub(crate) fn snapshot(&self) -> SystemMetrics {
        let mut state = self.state.lock().unwrap();
        let now = Instant::now();
        if let (Some(last), Some(cached)) = (state.last_sample_at, state.cached.as_ref()) {
            if now.duration_since(last) < MIN_SAMPLE_INTERVAL {
                return cached.clone();
            }
        }

        let hostname = read_hostname();
        let uptime_secs = read_uptime_secs();
        let load_avg = read_load_avg();
        let cpu_cores = std::thread::available_parallelism()
            .map(|n| n.get() as u32)
            .unwrap_or(1);

        let cur_cpu = read_cpu_times();
        let cpu_percent = match (&state.prev_cpu, &cur_cpu) {
            (Some(prev), Some(cur)) => {
                let d_total = cur.total.saturating_sub(prev.total);
                let d_busy = cur.busy.saturating_sub(prev.busy);
                if d_total > 0 {
                    ((d_busy as f64 / d_total as f64) * 100.0).clamp(0.0, 100.0) as f32
                } else {
                    0.0
                }
            }
            _ => 0.0,
        };
        if let Some(cur) = cur_cpu {
            state.prev_cpu = Some(cur);
        }

        let (mem_used_bytes, mem_total_bytes) = read_mem_info();
        let mem_percent = if mem_total_bytes > 0 {
            ((mem_used_bytes as f64 / mem_total_bytes as f64) * 100.0).clamp(0.0, 100.0) as f32
        } else {
            0.0
        };

        let cur_net = read_net_totals();
        let (net_rx_bytes_per_sec, net_tx_bytes_per_sec) = match (&state.prev_net, &cur_net) {
            (Some((prev_at, prev)), Some(cur)) => {
                let dt = now.duration_since(*prev_at).as_secs_f64();
                if dt > 0.05 {
                    let rx = cur.rx_bytes.saturating_sub(prev.rx_bytes) as f64 / dt;
                    let tx = cur.tx_bytes.saturating_sub(prev.tx_bytes) as f64 / dt;
                    (rx.max(0.0), tx.max(0.0))
                } else {
                    (0.0, 0.0)
                }
            }
            _ => (0.0, 0.0),
        };
        if let Some(cur) = cur_net {
            state.prev_net = Some((now, cur));
        }

        push_ring(&mut state.cpu_history, cpu_percent);
        push_ring(&mut state.net_rx_history, net_rx_bytes_per_sec);
        push_ring(&mut state.net_tx_history, net_tx_bytes_per_sec);

        let mounts = read_disk_mounts();
        let disk_used_bytes: u64 = mounts.iter().map(|m| m.used_bytes).sum();
        let disk_total_bytes: u64 = mounts.iter().map(|m| m.total_bytes).sum();
        let disk_percent = if disk_total_bytes > 0 {
            ((disk_used_bytes as f64 / disk_total_bytes as f64) * 100.0).clamp(0.0, 100.0) as f32
        } else {
            0.0
        };

        let metrics = SystemMetrics {
            hostname,
            uptime_secs,
            load_avg,
            cpu_cores,
            cpu_percent,
            cpu_history: state.cpu_history.iter().copied().collect(),
            mem_used_bytes,
            mem_total_bytes,
            mem_percent,
            net_rx_bytes_per_sec,
            net_tx_bytes_per_sec,
            net_rx_history: state.net_rx_history.iter().copied().collect(),
            net_tx_history: state.net_tx_history.iter().copied().collect(),
            disk_used_bytes,
            disk_total_bytes,
            disk_percent,
            mounts,
        };

        state.last_sample_at = Some(now);
        state.cached = Some(metrics.clone());
        metrics
    }
}

fn push_ring<T>(buf: &mut VecDeque<T>, value: T) {
    if buf.len() >= HISTORY_LEN {
        buf.pop_front();
    }
    buf.push_back(value);
}

fn read_hostname() -> String {
    if let Ok(name) = std::fs::read_to_string("/proc/sys/kernel/hostname") {
        let trimmed = name.trim();
        if !trimmed.is_empty() {
            return trimmed.to_owned();
        }
    }
    #[cfg(unix)]
    {
        let mut buf = [0u8; 256];
        let rc = unsafe { libc::gethostname(buf.as_mut_ptr() as *mut libc::c_char, buf.len()) };
        if rc == 0 {
            let len = buf.iter().position(|&b| b == 0).unwrap_or(buf.len());
            if let Ok(s) = std::str::from_utf8(&buf[..len]) {
                let trimmed = s.trim();
                if !trimmed.is_empty() {
                    return trimmed.to_owned();
                }
            }
        }
    }
    "localhost".to_owned()
}

#[cfg(not(target_os = "macos"))]
fn read_uptime_secs() -> u64 {
    std::fs::read_to_string("/proc/uptime")
        .ok()
        .and_then(|s| s.split_whitespace().next()?.parse::<f64>().ok())
        .map(|v| v.max(0.0) as u64)
        .unwrap_or(0)
}

#[cfg(target_os = "macos")]
fn read_uptime_secs() -> u64 {
    let Ok(name) = std::ffi::CString::new("kern.boottime") else {
        return 0;
    };
    let mut boottime: libc::timeval = unsafe { std::mem::zeroed() };
    let mut size = std::mem::size_of::<libc::timeval>();
    let rc = unsafe {
        libc::sysctlbyname(
            name.as_ptr(),
            (&mut boottime as *mut libc::timeval).cast(),
            &mut size,
            std::ptr::null_mut(),
            0,
        )
    };
    if rc != 0 || boottime.tv_sec <= 0 {
        return 0;
    }
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    now.saturating_sub(boottime.tv_sec as u64)
}

#[cfg(not(target_os = "macos"))]
fn read_load_avg() -> [f32; 3] {
    let Ok(text) = std::fs::read_to_string("/proc/loadavg") else {
        return [0.0, 0.0, 0.0];
    };
    let mut parts = text.split_whitespace();
    let a = parts
        .next()
        .and_then(|s| s.parse::<f32>().ok())
        .unwrap_or(0.0);
    let b = parts
        .next()
        .and_then(|s| s.parse::<f32>().ok())
        .unwrap_or(0.0);
    let c = parts
        .next()
        .and_then(|s| s.parse::<f32>().ok())
        .unwrap_or(0.0);
    [a, b, c]
}

#[cfg(target_os = "macos")]
fn read_load_avg() -> [f32; 3] {
    let mut loads = [0.0f64; 3];
    let n = unsafe { libc::getloadavg(loads.as_mut_ptr(), 3) };
    if n <= 0 {
        return [0.0, 0.0, 0.0];
    }
    [
        if n > 0 { loads[0] as f32 } else { 0.0 },
        if n > 1 { loads[1] as f32 } else { 0.0 },
        if n > 2 { loads[2] as f32 } else { 0.0 },
    ]
}

#[cfg(not(target_os = "macos"))]
fn read_cpu_times() -> Option<CpuTimes> {
    let text = std::fs::read_to_string("/proc/stat").ok()?;
    let line = text.lines().find(|l| l.starts_with("cpu "))?;
    let vals: Vec<u64> = line
        .split_whitespace()
        .skip(1)
        .filter_map(|v| v.parse::<u64>().ok())
        .collect();
    if vals.len() < 4 {
        return None;
    }
    let user = vals.first().copied().unwrap_or(0);
    let nice = vals.get(1).copied().unwrap_or(0);
    let system = vals.get(2).copied().unwrap_or(0);
    let idle = vals.get(3).copied().unwrap_or(0);
    let iowait = vals.get(4).copied().unwrap_or(0);
    let irq = vals.get(5).copied().unwrap_or(0);
    let softirq = vals.get(6).copied().unwrap_or(0);
    let steal = vals.get(7).copied().unwrap_or(0);
    let busy = user + nice + system + irq + softirq + steal;
    let total = busy + idle + iowait;
    Some(CpuTimes { busy, total })
}

#[cfg(target_os = "macos")]
fn read_cpu_times() -> Option<CpuTimes> {
    let mut info: libc::host_cpu_load_info = unsafe { std::mem::zeroed() };
    let mut count = libc::HOST_CPU_LOAD_INFO_COUNT;
    #[allow(deprecated)]
    let rc = unsafe {
        libc::host_statistics(
            libc::mach_host_self(),
            libc::HOST_CPU_LOAD_INFO,
            (&mut info as *mut libc::host_cpu_load_info).cast(),
            &mut count,
        )
    };
    if rc != libc::KERN_SUCCESS {
        return None;
    }
    let user = info.cpu_ticks[libc::CPU_STATE_USER as usize] as u64;
    let system = info.cpu_ticks[libc::CPU_STATE_SYSTEM as usize] as u64;
    let idle = info.cpu_ticks[libc::CPU_STATE_IDLE as usize] as u64;
    let nice = info.cpu_ticks[libc::CPU_STATE_NICE as usize] as u64;
    let busy = user + system + nice;
    let total = busy + idle;
    Some(CpuTimes { busy, total })
}

#[cfg(all(unix, not(target_os = "macos")))]
fn read_mem_info() -> (u64, u64) {
    let Ok(text) = std::fs::read_to_string("/proc/meminfo") else {
        return (0, 0);
    };
    let mut total_kib = 0u64;
    let mut avail_kib = None;
    let mut free_kib = 0u64;
    let mut buffers_kib = 0u64;
    let mut cached_kib = 0u64;
    for line in text.lines() {
        let mut parts = line.split_whitespace();
        let Some(key) = parts.next() else { continue };
        let Some(val) = parts.next().and_then(|v| v.parse::<u64>().ok()) else {
            continue;
        };
        match key {
            "MemTotal:" => total_kib = val,
            "MemAvailable:" => avail_kib = Some(val),
            "MemFree:" => free_kib = val,
            "Buffers:" => buffers_kib = val,
            "Cached:" => cached_kib = val,
            _ => {}
        }
    }
    let avail = avail_kib.unwrap_or_else(|| free_kib + buffers_kib + cached_kib);
    let used_kib = total_kib.saturating_sub(avail);
    (
        used_kib.saturating_mul(1024),
        total_kib.saturating_mul(1024),
    )
}

#[cfg(target_os = "macos")]
fn read_mem_info() -> (u64, u64) {
    let total_bytes = {
        let Ok(name) = std::ffi::CString::new("hw.memsize") else {
            return (0, 0);
        };
        let mut mem: u64 = 0;
        let mut size = std::mem::size_of::<u64>();
        let rc = unsafe {
            libc::sysctlbyname(
                name.as_ptr(),
                (&mut mem as *mut u64).cast(),
                &mut size,
                std::ptr::null_mut(),
                0,
            )
        };
        if rc != 0 {
            return (0, 0);
        }
        mem
    };
    if total_bytes == 0 {
        return (0, 0);
    }
    let mut vm: libc::vm_statistics64 = unsafe { std::mem::zeroed() };
    let mut count = libc::HOST_VM_INFO64_COUNT;
    #[allow(deprecated)]
    let rc = unsafe {
        libc::host_statistics64(
            libc::mach_host_self(),
            libc::HOST_VM_INFO64,
            (&mut vm as *mut libc::vm_statistics64).cast(),
            &mut count,
        )
    };
    if rc != libc::KERN_SUCCESS {
        return (0, total_bytes);
    }
    let page_size = unsafe { libc::vm_page_size } as u64;
    let used_pages = (vm.active_count as u64)
        .saturating_add(vm.wire_count as u64)
        .saturating_add(vm.compressor_page_count as u64);
    let used_bytes = used_pages.saturating_mul(page_size).min(total_bytes);
    (used_bytes, total_bytes)
}

#[cfg(not(target_os = "macos"))]
fn read_net_totals() -> Option<NetTotals> {
    let text = std::fs::read_to_string("/proc/net/dev").ok()?;
    let mut rx_bytes = 0u64;
    let mut tx_bytes = 0u64;
    for line in text.lines().skip(2) {
        let Some((iface_raw, rest)) = line.split_once(':') else {
            continue;
        };
        let iface = iface_raw.trim();
        if iface == "lo"
            || iface.starts_with("veth")
            || iface.starts_with("docker")
            || iface.starts_with("br-")
            || iface.starts_with("virbr")
        {
            continue;
        }
        let cols: Vec<&str> = rest.split_whitespace().collect();
        if cols.len() < 10 {
            continue;
        }
        if let Ok(rx) = cols[0].parse::<u64>() {
            rx_bytes = rx_bytes.saturating_add(rx);
        }
        if let Ok(tx) = cols[8].parse::<u64>() {
            tx_bytes = tx_bytes.saturating_add(tx);
        }
    }
    Some(NetTotals { rx_bytes, tx_bytes })
}

#[cfg(target_os = "macos")]
fn read_net_totals() -> Option<NetTotals> {
    let mut mib = [libc::CTL_NET, libc::PF_ROUTE, 0, 0, libc::NET_RT_IFLIST2, 0];
    let mut len: libc::size_t = 0;
    let rc = unsafe {
        libc::sysctl(
            mib.as_mut_ptr(),
            mib.len() as libc::c_uint,
            std::ptr::null_mut(),
            &mut len,
            std::ptr::null_mut(),
            0,
        )
    };
    if rc != 0 || len == 0 {
        return None;
    }
    let mut buf = vec![0u8; len];
    let rc = unsafe {
        libc::sysctl(
            mib.as_mut_ptr(),
            mib.len() as libc::c_uint,
            buf.as_mut_ptr().cast(),
            &mut len,
            std::ptr::null_mut(),
            0,
        )
    };
    if rc != 0 {
        return None;
    }
    buf.truncate(len);

    let mut rx_bytes = 0u64;
    let mut tx_bytes = 0u64;
    let mut offset = 0usize;
    let hdr_size = std::mem::size_of::<libc::if_msghdr2>();
    while offset + 4 <= buf.len() {
        let msg_len = u16::from_ne_bytes([buf[offset], buf[offset + 1]]) as usize;
        if msg_len == 0 || offset + msg_len > buf.len() {
            break;
        }
        let msg_type = buf[offset + 3] as libc::c_int;
        if msg_type == libc::RTM_IFINFO2 && msg_len >= hdr_size {
            let hdr: libc::if_msghdr2 =
                unsafe { std::ptr::read_unaligned(buf[offset..].as_ptr().cast()) };
            if hdr.ifm_flags & libc::IFF_LOOPBACK == 0 {
                rx_bytes = rx_bytes.saturating_add(hdr.ifm_data.ifi_ibytes);
                tx_bytes = tx_bytes.saturating_add(hdr.ifm_data.ifi_obytes);
            }
        }
        offset += msg_len;
    }
    Some(NetTotals { rx_bytes, tx_bytes })
}

#[cfg(all(unix, not(target_os = "macos")))]
fn read_disk_mounts() -> Vec<DiskMountMetrics> {
    let Ok(text) = std::fs::read_to_string("/proc/mounts") else {
        return Vec::new();
    };
    const SKIP_FS: &[&str] = &[
        "proc",
        "sysfs",
        "tmpfs",
        "devtmpfs",
        "devpts",
        "cgroup",
        "cgroup2",
        "pstore",
        "securityfs",
        "debugfs",
        "tracefs",
        "configfs",
        "fusectl",
        "hugetlbfs",
        "mqueue",
        "autofs",
        "overlay",
        "squashfs",
        "ramfs",
        "efivarfs",
        "bpf",
        "nsfs",
        "rpc_pipefs",
    ];

    // Deduplicate by backing device, keeping the shortest mount point (e.g. / over /home for btrfs subvols).
    let mut by_device: HashMap<String, (String, String)> = HashMap::new();
    for line in text.lines() {
        let mut parts = line.split_whitespace();
        let (Some(dev), Some(raw_mount), Some(fs_type)) =
            (parts.next(), parts.next(), parts.next())
        else {
            continue;
        };
        if !dev.starts_with("/dev/") || dev.starts_with("/dev/loop") {
            continue;
        }
        if SKIP_FS.contains(&fs_type) || fs_type.starts_with("fuse.") {
            continue;
        }
        let mount_point = unescape_mount_path(raw_mount);
        if mount_point.starts_with("/snap")
            || mount_point.starts_with("/run/")
            || mount_point.starts_with("/dev/")
            || mount_point.starts_with("/var/lib/docker")
        {
            continue;
        }
        match by_device.get(dev) {
            Some((existing_mount, _)) if existing_mount.len() <= mount_point.len() => {}
            _ => {
                by_device.insert(dev.to_owned(), (mount_point, fs_type.to_owned()));
            }
        }
    }

    let mut mounts: Vec<DiskMountMetrics> = Vec::new();
    for (mount_point, fs_type) in by_device.into_values() {
        let Ok(c_path) = std::ffi::CString::new(mount_point.as_str()) else {
            continue;
        };
        let mut stat: libc::statvfs = unsafe { std::mem::zeroed() };
        let rc = unsafe { libc::statvfs(c_path.as_ptr(), &mut stat) };
        if rc != 0 {
            continue;
        }
        let block_size = if stat.f_frsize > 0 {
            stat.f_frsize as u64
        } else {
            stat.f_bsize as u64
        };
        let total_bytes = (stat.f_blocks as u64).saturating_mul(block_size);
        if total_bytes == 0 {
            continue;
        }
        let free_bytes = (stat.f_bfree as u64).saturating_mul(block_size);
        let used_bytes = total_bytes.saturating_sub(free_bytes);
        let used_percent =
            ((used_bytes as f64 / total_bytes as f64) * 100.0).clamp(0.0, 100.0) as f32;
        mounts.push(DiskMountMetrics {
            mount_point,
            fs_type,
            used_bytes,
            total_bytes,
            used_percent,
        });
    }

    mounts.sort_by(|a, b| {
        if a.mount_point == "/" {
            std::cmp::Ordering::Less
        } else if b.mount_point == "/" {
            std::cmp::Ordering::Greater
        } else {
            a.mount_point.cmp(&b.mount_point)
        }
    });
    mounts
}

#[cfg(target_os = "macos")]
fn read_disk_mounts() -> Vec<DiskMountMetrics> {
    let count = unsafe { libc::getfsstat(std::ptr::null_mut(), 0, libc::MNT_NOWAIT) };
    if count <= 0 {
        return Vec::new();
    }
    let mut stats: Vec<libc::statfs> = vec![unsafe { std::mem::zeroed() }; count as usize];
    let buf_size = (stats.len() * std::mem::size_of::<libc::statfs>()) as libc::c_int;
    let actual = unsafe { libc::getfsstat(stats.as_mut_ptr(), buf_size, libc::MNT_NOWAIT) };
    if actual <= 0 {
        return Vec::new();
    }
    stats.truncate(actual as usize);

    // APFS shares container space across `/` and `/System/Volumes/Data` (plus VM/Preboot/etc.).
    let mut by_container: HashMap<String, DiskMountMetrics> = HashMap::new();
    for stat in stats {
        let flags = stat.f_flags as libc::c_int;
        if flags & libc::MNT_LOCAL == 0 {
            continue;
        }
        let dev = c_chars_to_string(&stat.f_mntfromname);
        if !dev.starts_with("/dev/disk") {
            continue;
        }
        let mount_point = c_chars_to_string(&stat.f_mntonname);
        if should_skip_macos_mount(&mount_point, flags & libc::MNT_RDONLY != 0) {
            continue;
        }
        let total_bytes = stat.f_blocks.saturating_mul(stat.f_bsize as u64);
        if total_bytes == 0 {
            continue;
        }
        let free_bytes = stat.f_bfree.saturating_mul(stat.f_bsize as u64);
        let used_bytes = total_bytes.saturating_sub(free_bytes);
        let used_percent =
            ((used_bytes as f64 / total_bytes as f64) * 100.0).clamp(0.0, 100.0) as f32;
        let fs_type = c_chars_to_string(&stat.f_fstypename);
        let container_key = apfs_container_key(&dev);
        let metric = DiskMountMetrics {
            mount_point: if mount_point == "/System/Volumes/Data" {
                "/".to_owned()
            } else {
                mount_point
            },
            fs_type,
            used_bytes,
            total_bytes,
            used_percent,
        };
        match by_container.get(&container_key) {
            Some(existing) if existing.mount_point == "/" && metric.mount_point != "/" => {}
            Some(existing) if existing.mount_point.len() <= metric.mount_point.len() => {}
            _ => {
                by_container.insert(container_key, metric);
            }
        }
    }

    let mut mounts: Vec<DiskMountMetrics> = by_container.into_values().collect();
    mounts.sort_by(|a, b| {
        if a.mount_point == "/" {
            std::cmp::Ordering::Less
        } else if b.mount_point == "/" {
            std::cmp::Ordering::Greater
        } else {
            a.mount_point.cmp(&b.mount_point)
        }
    });
    mounts
}

#[cfg(target_os = "macos")]
fn c_chars_to_string(buf: &[libc::c_char]) -> String {
    let bytes: Vec<u8> = buf
        .iter()
        .take_while(|&&c| c != 0)
        .map(|&c| c as u8)
        .collect();
    String::from_utf8_lossy(&bytes).into_owned()
}

/// Skips internal macOS mounts and read-only volumes under `/Volumes/` (such as mounted `.dmg` images).
#[cfg(any(target_os = "macos", test))]
fn should_skip_macos_mount(mount_point: &str, read_only: bool) -> bool {
    (mount_point.starts_with("/System/Volumes/") && mount_point != "/System/Volumes/Data")
        || mount_point.starts_with("/private/var/")
        || mount_point.starts_with("/dev/")
        || (mount_point.starts_with("/Volumes/") && read_only)
}

/// Maps `/dev/disk3s1s1` or `/dev/disk3s5` to `/dev/disk3` so APFS volumes in one container
/// are counted once.
#[cfg(any(target_os = "macos", test))]
fn apfs_container_key(dev: &str) -> String {
    if let Some(rest) = dev.strip_prefix("/dev/disk") {
        let digits: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
        if !digits.is_empty() {
            return format!("/dev/disk{digits}");
        }
    }
    dev.to_owned()
}

#[cfg(windows)]
fn read_mem_info() -> (u64, u64) {
    use windows_sys::Win32::System::SystemInformation::{GlobalMemoryStatusEx, MEMORYSTATUSEX};

    let mut status: MEMORYSTATUSEX = unsafe { std::mem::zeroed() };
    status.dwLength = std::mem::size_of::<MEMORYSTATUSEX>() as u32;
    if unsafe { GlobalMemoryStatusEx(&mut status) } == 0 {
        return (0, 0);
    }
    let total = status.ullTotalPhys;
    let used = total.saturating_sub(status.ullAvailPhys);
    (used, total)
}

#[cfg(not(any(unix, windows)))]
fn read_mem_info() -> (u64, u64) {
    (0, 0)
}

#[cfg(windows)]
fn read_disk_mounts() -> Vec<DiskMountMetrics> {
    use windows_sys::Win32::Storage::FileSystem::{
        GetDiskFreeSpaceExW, GetDriveTypeW, GetLogicalDriveStringsW,
    };

    const DRIVE_FIXED: u32 = 3;
    let mut buf = vec![0u16; 256];
    let len = unsafe { GetLogicalDriveStringsW(buf.len() as u32, buf.as_mut_ptr()) } as usize;
    if len == 0 {
        return Vec::new();
    }
    let slice = &buf[..len.min(buf.len())];
    let mut mounts = Vec::new();
    for entry in slice.split(|&ch| ch == 0) {
        if entry.is_empty() {
            continue;
        }
        let mut root = Vec::with_capacity(entry.len() + 1);
        root.extend_from_slice(entry);
        root.push(0);
        if unsafe { GetDriveTypeW(root.as_ptr()) } != DRIVE_FIXED {
            continue;
        }
        let mut free_avail = 0u64;
        let mut total_bytes = 0u64;
        let mut free_total = 0u64;
        if unsafe {
            GetDiskFreeSpaceExW(
                root.as_ptr(),
                &mut free_avail,
                &mut total_bytes,
                &mut free_total,
            )
        } == 0
            || total_bytes == 0
        {
            continue;
        }
        let used_bytes = total_bytes.saturating_sub(free_total);
        let used_percent =
            ((used_bytes as f64 / total_bytes as f64) * 100.0).clamp(0.0, 100.0) as f32;
        mounts.push(DiskMountMetrics {
            mount_point: String::from_utf16_lossy(entry),
            fs_type: "fixed".to_owned(),
            used_bytes,
            total_bytes,
            used_percent,
        });
    }
    mounts.sort_by_cached_key(|mount| mount.mount_point.clone());
    mounts
}

#[cfg(not(any(unix, windows)))]
fn read_disk_mounts() -> Vec<DiskMountMetrics> {
    Vec::new()
}

#[cfg(all(unix, not(target_os = "macos")))]
fn unescape_mount_path(raw: &str) -> String {
    raw.replace("\\040", " ")
        .replace("\\011", "\t")
        .replace("\\012", "\n")
        .replace("\\134", "\\")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn collects_live_system_metrics() {
        let collector = SystemMetricsCollector::new();
        let snap = collector.snapshot();
        assert!(!snap.hostname.is_empty());
        assert!(snap.cpu_cores >= 1);
        assert!(snap.mem_total_bytes > 0);
        assert!(!snap.mounts.is_empty());
        assert_eq!(snap.cpu_history.len(), 1);
    }

    #[test]
    fn groups_apfs_volumes_by_container_disk() {
        assert_eq!(apfs_container_key("/dev/disk3s1s1"), "/dev/disk3");
        assert_eq!(apfs_container_key("/dev/disk3s5"), "/dev/disk3");
        assert_eq!(apfs_container_key("/dev/disk12s2"), "/dev/disk12");
        assert_eq!(apfs_container_key("/dev/sda1"), "/dev/sda1");
    }

    #[test]
    fn skips_read_only_volumes_and_internal_macos_mounts() {
        assert!(should_skip_macos_mount("/Volumes/Lunee", true));
        assert!(should_skip_macos_mount("/Volumes/Lunee 3", true));
        assert!(!should_skip_macos_mount("/Volumes/ExternalSSD", false));
        assert!(!should_skip_macos_mount("/", true));
        assert!(!should_skip_macos_mount("/System/Volumes/Data", false));
        assert!(should_skip_macos_mount("/System/Volumes/VM", false));
        assert!(should_skip_macos_mount("/private/var/vm", false));
        assert!(should_skip_macos_mount("/dev/fd", true));
    }
}
