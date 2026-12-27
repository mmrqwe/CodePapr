use super::*;
use std::net::TcpListener;

#[test]
fn netstat_uses_local_listeners_and_exact_ports_on_each_platform() {
    let linux = "tcp 0 0 127.0.0.1:8010 0.0.0.0:* LISTEN 20/node\n\
                 tcp6 0 0 :::8010 :::* LISTEN 21/node\n\
                 tcp6 0 0 ::1:8010 :::* LISTEN -\n\
                 tcp 0 0 127.0.0.1:18010 127.0.0.1:8010 ESTABLISHED 22/node";
    assert_eq!(parse_netstat_listen_pids(linux, 8010), [20, 21]);
    assert_eq!(
        parse_netstat_bind_hosts(linux, 8010),
        ["127.0.0.1", "*", "::1"]
    );

    let win = "TCP [fe80::2%17]:8010 [::]:0 LISTENING 31\n\
               TCP [::1]:8010 [::]:0 LISTENING 32\n\
               TCP 127.0.0.1:8010 0.0.0.0:0 LISTENING 33\n\
               TCP 127.0.0.1:80101 0.0.0.0:0 LISTENING 34";
    assert_eq!(parse_netstat_listen_pids(win, 8010), [31, 32, 33]);
    assert_eq!(
        parse_netstat_bind_hosts(win, 8010),
        ["fe80::2%17", "::1", "127.0.0.1"]
    );

    let mac = "tcp4 0 0 127.0.0.1.8010 *.* LISTEN 131072 131072 40 0 0x0100 0x00000100\n\
               tcp6 0 0 ::1.8010 *.* LISTEN 131072 131072 41 0 0x0100 0x00000100";
    assert_eq!(parse_netstat_listen_pids(mac, 8010), [40, 41]);
    assert_eq!(parse_netstat_bind_hosts(mac, 8010), ["127.0.0.1", "::1"]);
}

#[test]
fn unregister_forgets_backend_port_even_when_the_id_is_reused() {
    let id = "backend-port-cleanup-test";
    register_app_workspace(id.into(), "first".into(), None).unwrap();
    register_app_backend_port(id.into(), 7459);
    assert_eq!(registered_backend_port(id), Some(7459));
    unregister_app_workspace(id.into());
    assert_eq!(runtime_backend_port(id, Some(7462)), Some(7462));
}

#[test]
fn allocation_skips_ipv6_conflicts_and_can_be_bound() {
    let Ok(listener) = TcpListener::bind("[::1]:0") else {
        return;
    };
    let busy = listener.local_addr().unwrap().port();
    let port = allocate_app_port(busy).unwrap();
    assert_ne!(port, busy);
    let _v4 = TcpListener::bind(("127.0.0.1", port)).unwrap();
    let _v6 = TcpListener::bind(("::1", port)).unwrap();
}
