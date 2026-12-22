//! Platform enforcement port (`PlatformEnforcer`) and Linux adapter (`LinuxEnforcer`).

use std::collections::{BTreeSet, HashSet};
use std::fs;
use std::io::{self, Write};
use std::path::PathBuf;
use std::process::{Command, Stdio};

use tst_core::ReconcilePlan;

use crate::dns::DnsFilterHandle;
use crate::usage::collect_pid_names;

/// OS-specific adapter that pushes a declarative `ReconcilePlan` onto the host machine.
pub trait PlatformEnforcer: Send {
    fn apply(&mut self, plan: &ReconcilePlan) -> io::Result<EnforceReport>;
}

#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct EnforceReport {
    pub killed_pids: Vec<u32>,
    pub hosts_domains_written: usize,
    pub dns_domains_loaded: usize,
    pub nft_active: bool,
    pub dry_run: bool,
}

const HOSTS_BEGIN: &str = "# BEGIN TSTFAASAOPWSW MANAGED BLOCK";
const HOSTS_END: &str = "# END TSTFAASAOPWSW MANAGED BLOCK";
const NFT_TABLE: &str = "tstfaasaopwsw";

/// Linux enforcement adapter:
/// - Scans `/proc` (`comm` + `exe` basename) for blocked app executables and sends `SIGTERM`.
/// - Updates the local UDP DNS filter (`DnsFilterHandle`) with all controlled + imported domains.
/// - Manages an `nftables` redirect rule (`inet tstfaasaopwsw`) sending all non-root DNS traffic
///   (Chrome, Firefox, curl, etc.) to our filtering DNS while leaving root (`tst_daemon` + its
///   authenticated browser proxy) exempt.
/// - Optionally maintains a managed block section in `/etc/hosts` when `hosts_path` is set.
pub struct LinuxEnforcer {
    pub dry_run: bool,
    pub hosts_path: Option<PathBuf>,
    pub dns_handle: Option<DnsFilterHandle>,
    pub nft_enabled: bool,
    nft_installed: bool,
    nft_lockdown: bool,
}

impl LinuxEnforcer {
    pub fn new(dry_run: bool, hosts_path: Option<PathBuf>) -> Self {
        Self {
            dry_run,
            hosts_path,
            dns_handle: None,
            nft_enabled: false,
            nft_installed: false,
            nft_lockdown: false,
        }
    }

    pub fn with_dns(mut self, dns_handle: DnsFilterHandle, nft_enabled: bool) -> Self {
        self.dns_handle = Some(dns_handle);
        self.nft_enabled = nft_enabled;
        self
    }

    fn find_matching_pids(blocked_apps: &BTreeSet<String>) -> Vec<u32> {
        if blocked_apps.is_empty() {
            return Vec::new();
        }
        let needles: HashSet<String> = blocked_apps
            .iter()
            .map(|s| s.trim().to_ascii_lowercase())
            .filter(|s| {
                !matches!(
                    s.as_str(),
                    "" | "tst-desktop"
                        | "tst_daemon"
                        | "tstfaasaopwsw"
                        | "tstfaasaopwsw-desktop"
                        | "electron"
                )
            })
            .collect();
        let mut pids = Vec::new();
        let Ok(entries) = fs::read_dir("/proc") else {
            return pids;
        };
        let self_pid = std::process::id();
        let mut names = HashSet::new();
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
            names.clear();
            collect_pid_names(&entry.path(), &mut names);
            if names.iter().any(|n| needles.contains(n)) {
                pids.push(pid);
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

    fn apply_nft_redirect(dns_port: u16, lockdown: bool) -> bool {
        let dot_rules = if lockdown {
            "                 meta skuid != 0 tcp dport 853 reject\n\
                 meta skuid != 0 udp dport 853 reject\n"
        } else {
            ""
        };
        let script = format!(
            "table inet {NFT_TABLE}\n\
             delete table inet {NFT_TABLE}\n\
             table inet {NFT_TABLE} {{\n\
               chain output {{\n\
                 type nat hook output priority dstnat; policy accept;\n\
                 meta skuid != 0 udp dport 53 redirect to :{dns_port}\n\
                 meta skuid != 0 tcp dport 53 redirect to :{dns_port}\n\
{dot_rules}\
               }}\n\
             }}\n"
        );
        let Ok(mut child) = Command::new("nft")
            .args(["-f", "-"])
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
        else {
            return false;
        };
        if let Some(mut stdin) = child.stdin.take() {
            let _ = stdin.write_all(script.as_bytes());
        }
        child.wait().map(|s| s.success()).unwrap_or(false)
    }

    fn clear_nft_redirect() {
        let _ = Command::new("nft")
            .args(["delete", "table", "inet", NFT_TABLE])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
}

impl Drop for LinuxEnforcer {
    fn drop(&mut self) {
        if self.nft_installed {
            Self::clear_nft_redirect();
            self.nft_installed = false;
        }
    }
}

impl PlatformEnforcer for LinuxEnforcer {
    fn apply(&mut self, plan: &ReconcilePlan) -> io::Result<EnforceReport> {
        let matched = Self::find_matching_pids(&plan.blocked_apps);
        let mut killed = Vec::new();
        if !self.dry_run {
            for pid in &matched {
                if let Ok(status) = Command::new("kill")
                    .args(["-TERM", &pid.to_string()])
                    .status()
                {
                    if status.success() {
                        killed.push(*pid);
                    }
                }
            }
        }

        let mut dns_domains_loaded = 0;
        let mut nft_active = false;
        if let Some(ref dns) = self.dns_handle {
            dns.update_domains(&plan.firewall_domains);
            dns_domains_loaded = plan.firewall_domains.len();
            if self.nft_enabled && !self.dry_run {
                if !plan.firewall_domains.is_empty() {
                    if !self.nft_installed || self.nft_lockdown != plan.firewall_lockdown {
                        self.nft_installed = Self::apply_nft_redirect(
                            dns.listen_addr().port(),
                            plan.firewall_lockdown,
                        );
                        self.nft_lockdown = plan.firewall_lockdown;
                    }
                    nft_active = self.nft_installed;
                } else if self.nft_installed {
                    Self::clear_nft_redirect();
                    self.nft_installed = false;
                    self.nft_lockdown = false;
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
            dns_domains_loaded,
            nft_active,
            dry_run: self.dry_run,
        })
    }
}
