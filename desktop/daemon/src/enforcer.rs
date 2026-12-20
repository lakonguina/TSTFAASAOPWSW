//! Platform enforcement port (`PlatformEnforcer`) and Linux adapter (`LinuxEnforcer`).

use std::collections::BTreeSet;
use std::fs;
use std::io;
use std::path::PathBuf;
use tst_core::ReconcilePlan;

/// OS-specific adapter that pushes a declarative `ReconcilePlan` onto the host machine.
pub trait PlatformEnforcer: Send {
    fn apply(&mut self, plan: &ReconcilePlan) -> io::Result<EnforceReport>;
}

#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct EnforceReport {
    pub killed_pids: Vec<u32>,
    pub hosts_domains_written: usize,
    pub dry_run: bool,
}

/// Linux enforcement adapter:
/// - Scans `/proc` for blocked app executables and sends SIGTERM when not in dry-run mode.
/// - Optionally maintains a managed block section in `/etc/hosts` (when `hosts_path` is set and writable).
///   In Phase 3+, this is upgraded to a local DNS resolver + `nftables` rule that exempts the
///   embedded browser's Unix group so controlled domains remain reachable inside the app.
pub struct LinuxEnforcer {
    pub dry_run: bool,
    pub hosts_path: Option<PathBuf>,
}

const HOSTS_BEGIN: &str = "# BEGIN TSTFAASAOPWSW MANAGED BLOCK";
const HOSTS_END: &str = "# END TSTFAASAOPWSW MANAGED BLOCK";

impl LinuxEnforcer {
    pub fn new(dry_run: bool, hosts_path: Option<PathBuf>) -> Self {
        Self {
            dry_run,
            hosts_path,
        }
    }

    fn find_matching_pids(blocked_apps: &BTreeSet<String>) -> Vec<u32> {
        if blocked_apps.is_empty() {
            return Vec::new();
        }
        let needles: Vec<String> = blocked_apps
            .iter()
            .map(|s| s.trim().to_ascii_lowercase())
            .filter(|s| !s.is_empty())
            .collect();
        let mut pids = Vec::new();
        let Ok(entries) = fs::read_dir("/proc") else {
            return pids;
        };
        let self_pid = std::process::id();
        for entry in entries.flatten() {
            let Ok(name) = entry.file_name().into_string() else {
                continue;
            };
            let Ok(pid) = name.parse::<u32>() else {
                continue;
            };
            if pid == self_pid {
                continue;
            }
            let comm_path = entry.path().join("comm");
            if let Ok(comm) = fs::read_to_string(&comm_path) {
                let comm_lower = comm.trim().to_ascii_lowercase();
                if needles.contains(&comm_lower) {
                    pids.push(pid);
                }
            }
        }
        pids
    }

    fn update_hosts_file(path: &PathBuf, domains: &BTreeSet<String>) -> io::Result<usize> {
        let existing = if path.exists() {
            fs::read_to_string(path)?
        } else {
            String::new()
        };
        let mut kept = String::new();
        let mut inside = false;
        for line in existing.lines() {
            if line.trim() == HOSTS_BEGIN {
                inside = true;
                continue;
            }
            if line.trim() == HOSTS_END {
                inside = false;
                continue;
            }
            if !inside {
                kept.push_str(line);
                kept.push('\n');
            }
        }
        if !domains.is_empty() {
            kept.push_str(HOSTS_BEGIN);
            kept.push('\n');
            for domain in domains {
                kept.push_str("0.0.0.0 ");
                kept.push_str(domain);
                kept.push('\n');
                kept.push_str("0.0.0.0 www.");
                kept.push_str(domain);
                kept.push('\n');
            }
            kept.push_str(HOSTS_END);
            kept.push('\n');
        }
        fs::write(path, kept)?;
        Ok(domains.len())
    }
}

impl PlatformEnforcer for LinuxEnforcer {
    fn apply(&mut self, plan: &ReconcilePlan) -> io::Result<EnforceReport> {
        let matched = Self::find_matching_pids(&plan.blocked_apps);
        let mut killed = Vec::new();
        if !self.dry_run {
            for pid in &matched {
                // Safe SIGTERM via `/bin/kill` avoids needing unsafe libc FFI in the prototype.
                if let Ok(status) = std::process::Command::new("kill")
                    .args(["-TERM", &pid.to_string()])
                    .status()
                {
                    if status.success() {
                        killed.push(*pid);
                    }
                }
            }
        }

        let hosts_domains_written = match (&self.hosts_path, self.dry_run) {
            (Some(path), false) => Self::update_hosts_file(path, &plan.firewall_domains)?,
            _ => 0,
        };

        Ok(EnforceReport {
            killed_pids: killed,
            hosts_domains_written,
            dry_run: self.dry_run,
        })
    }
}
