use codepapr_core::shell::process_tree::background_command;
use std::io::ErrorKind;
use std::net::TcpListener;

/// Windows can reserve a port without listening on it. A connection probe
/// alone cannot tell whether our backend can actually bind.
pub(super) fn bindable_port(candidate: u16) -> Option<u16> {
    let v4 = TcpListener::bind(("127.0.0.1", candidate)).ok()?;
    let port = v4.local_addr().ok()?.port();
    if port < 1024 {
        return None;
    }
    if let Err(err) = TcpListener::bind(("::1", port)) {
        // IPv6 may be disabled on an otherwise usable IPv4 host.
        if matches!(
            err.kind(),
            ErrorKind::AddrInUse | ErrorKind::PermissionDenied
        ) {
            return None;
        }
    }
    #[cfg(not(windows))]
    {
        // Some systems allow a second bind with SO_REUSEADDR. Keep the
        // listener check here, after dropping both of our own probes.
        drop(v4);
        if super::port_has_listener(("127.0.0.1", port)) || super::port_has_listener(("::1", port))
        {
            return None;
        }
    }
    Some(port)
}

pub(super) fn netstat_listeners() -> String {
    // Windows -p TCP omits TCPv6. Match both families when parsing -ano.
    let args: &[&str] = if cfg!(windows) {
        &["-ano"]
    } else if cfg!(target_os = "macos") {
        &["-anv", "-p", "tcp"]
    } else {
        &["-tlnp"]
    };
    background_command("netstat")
        .args(args)
        .output()
        .ok()
        .filter(|out| out.status.success())
        .map(|out| String::from_utf8_lossy(&out.stdout).into_owned())
        .unwrap_or_default()
}

fn listeners(stdout: &str, port: u16) -> impl Iterator<Item = (&str, Option<u32>)> {
    stdout.lines().filter_map(move |line| {
        let mut tokens = line.split_whitespace();
        let proto = tokens.next()?;
        if !proto.to_ascii_lowercase().starts_with("tcp") {
            return None;
        }
        // Windows: TCP local remote state pid
        // Linux/BSD: tcp recv-q send-q local remote state ...
        let first = tokens.next()?;
        let windows = first.contains(':');
        let local = if windows { first } else { tokens.nth(1)? };
        let state = tokens.nth(1)?;
        if !(state.eq_ignore_ascii_case("LISTENING") || state.eq_ignore_ascii_case("LISTEN")) {
            return None;
        }
        let (host, number) = local.rsplit_once([':', '.'])?;
        if number.parse::<u16>().ok()? != port {
            return None;
        }
        let host = host.trim_matches(['[', ']']);
        let owner = if local.ends_with(&format!(".{port}")) {
            tokens.nth(2) // macOS adds RX and TX buffer sizes before the PID.
        } else {
            tokens.next()
        };
        let pid = owner.and_then(|value| value.split('/').next()?.parse().ok());
        Some((host, pid))
    })
}

pub(super) fn parse_netstat_listen_pids(stdout: &str, port: u16) -> Vec<u32> {
    listeners(stdout, port).filter_map(|(_, pid)| pid).collect()
}

pub(super) fn parse_netstat_bind_hosts(stdout: &str, port: u16) -> Vec<String> {
    let mut hosts = Vec::new();
    for (host, _) in listeners(stdout, port) {
        let host = match host {
            "0.0.0.0" | "::" => "*",
            other => other,
        };
        if !hosts.iter().any(|value| value == host) {
            hosts.push(host.to_owned());
        }
    }
    hosts
}
