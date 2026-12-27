//! Observe requests with an in-process loopback fixture. No model or audio
//! device is needed.
use super::*;
use std::{
    io::{BufRead, BufReader, Write},
    net::{Ipv4Addr, TcpListener},
    thread,
    time::Duration,
};

fn fixture(status: &'static str) -> (SocketAddrV4, thread::JoinHandle<String>) {
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
    listener.set_nonblocking(true).unwrap();
    let address = SocketAddrV4::new(Ipv4Addr::LOCALHOST, listener.local_addr().unwrap().port());
    let worker = thread::spawn(move || {
        let start = std::time::Instant::now();
        let mut stream = loop {
            match listener.accept() {
                Ok((stream, _)) => break stream,
                Err(err)
                    if err.kind() == std::io::ErrorKind::WouldBlock
                        && start.elapsed() < Duration::from_secs(3) =>
                {
                    thread::sleep(Duration::from_millis(5))
                }
                Err(err) => panic!("Loopback fixture did not receive a request: {err}"),
            }
        };
        stream.set_nonblocking(false).unwrap();
        stream
            .set_read_timeout(Some(Duration::from_secs(2)))
            .unwrap();
        let mut headers = BufReader::new(&stream).lines().map_while(Result::ok);
        let request = headers.next().unwrap();
        for line in headers {
            if line.is_empty() {
                break;
            }
        }
        drop(listener);
        write!(
            stream,
            "HTTP/1.1 {status}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
        )
        .unwrap();
        request
    });
    (address, worker)
}

#[test]
fn http_synthesis_uses_the_bundled_api_speed_parameter() {
    let (address, request) = fixture("200 OK");
    request_audio(
        address,
        "example".into(),
        None,
        None,
        None,
        None,
        None,
        8,
        1.25,
        Sampling::default(),
    )
    .unwrap();
    let line = request.join().unwrap();
    assert!(line.contains("&speed=1.25"), "{line}");
    assert!(line.contains("&top_p=0.6&temperature=0.6"), "{line}");
}

#[test]
fn websocket_and_recovery_keep_the_same_voice_controls() {
    let batch = ws::Batch {
        texts: vec!["example".into()],
        sample_steps: 8,
        speed_factor: 1.25,
        sampling: Sampling {
            top_k: 12,
            top_p: 0.75,
            temperature: 0.5,
        },
        model_name: None,
        reference: ws::Reference {
            refer_wav_path: None,
            prompt_text: None,
            prompt_language: "all_zh".into(),
            text_language: "all_zh".into(),
        },
    };
    let body = serde_json::to_value(&batch).unwrap();
    assert_eq!(body["speed_factor"], 1.25);
    assert_eq!(body["top_k"], 12);
    assert_eq!(body["top_p"], 0.75);
    assert_eq!(body["temperature"], 0.5);
    let (address, request) = fixture("200 OK");
    ws::fetch_wav(address, &batch, 0, synthesis_generation()).unwrap();
    let line = request.join().unwrap();
    assert!(
        line.contains("&speed=1.25&top_k=12&top_p=0.75&temperature=0.5"),
        "{line}"
    );
}

#[test]
fn model_load_failure_must_not_synthesize_with_the_previous_voice() {
    let (address, request) = fixture("400 Bad Request");
    let err = request_audio(
        address,
        "example".into(),
        Some("fixture.pth".into()),
        None,
        None,
        None,
        None,
        8,
        1.0,
        Sampling::default(),
    )
    .unwrap_err();
    assert!(request.join().unwrap().starts_with("GET /set_model?"));
    assert!(err.contains("set_model"), "{err}");
}
