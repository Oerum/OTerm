use portable_pty::{native_pty_system, Child, CommandBuilder, MasterPty, PtySize};
use std::io::{ErrorKind, Read, Write};
use std::sync::{Arc, Mutex, Weak};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

const MARKER: &str = "oterm-pty-command-executed";
const TIMEOUT: Duration = Duration::from_secs(10);
const CURSOR_QUERY: &[u8] = b"\x1b[6n";
const CURSOR_POSITION: &[u8] = b"\x1b[1;1R";

type Writer = Mutex<Box<dyn Write + Send>>;

struct PtyShell {
    child: Box<dyn Child + Send + Sync>,
    master: Option<Box<dyn MasterPty + Send>>,
    writer: Option<Arc<Writer>>,
    output: Arc<Mutex<Vec<u8>>>,
    pump: Option<JoinHandle<()>>,
    marker_command: &'static [u8],
}

impl PtyShell {
    fn open(program: &str, args: &[&str], marker_command: &'static [u8]) -> Option<Self> {
        let pair = native_pty_system()
            .openpty(PtySize {
                rows: 24,
                cols: 80,
                pixel_width: 0,
                pixel_height: 0,
            })
            .expect("openpty");
        let writer = Arc::new(Mutex::new(pair.master.take_writer().expect("writer")));
        let reader = pair.master.try_clone_reader().expect("reader");
        let mut cmd = CommandBuilder::new(program);
        cmd.args(args);
        cmd.env_remove("ENV");
        // Keep the marker out of the command so input echo cannot satisfy the assertion.
        cmd.env("OTERM_PTY_MARKER", MARKER);
        let child = pair.slave.spawn_command(cmd).ok()?;
        drop(pair.slave);

        let mut shell = Self {
            child,
            master: Some(pair.master),
            writer: Some(writer),
            output: Arc::default(),
            pump: None,
            marker_command,
        };
        let output = Arc::clone(&shell.output);
        let writer = Arc::downgrade(shell.writer.as_ref().unwrap());
        shell.pump = Some(
            thread::Builder::new()
                .spawn(move || pump_output(reader, writer, output))
                .expect("start PTY read pump"),
        );
        Some(shell)
    }

    fn send(&self, command: &[u8]) {
        let mut writer = self.writer.as_ref().unwrap().lock().unwrap();
        writer.write_all(command).expect("write PTY command");
        writer.flush().expect("flush PTY command");
    }
}

impl Drop for PtyShell {
    fn drop(&mut self) {
        if self.child.try_wait().ok().flatten().is_none() {
            let _ = self.child.kill();
        }
        let _ = self.child.wait();
        drop(self.writer.take());
        drop(self.master.take());
        if let Some(pump) = self.pump.take() {
            let _ = pump.join();
        }
    }
}

fn open_test_shell() -> PtyShell {
    PtyShell::open(
        "pwsh",
        &["-NoLogo", "-NoProfile"],
        b"Write-Output $env:OTERM_PTY_MARKER\r",
    )
    .or_else(|| {
        #[cfg(windows)]
        return PtyShell::open("cmd.exe", &["/D", "/Q", "/K"], b"echo %OTERM_PTY_MARKER%\r");
        #[cfg(unix)]
        return PtyShell::open(
            "/bin/sh",
            &["-i"],
            b"printf '%s\\n' \"$OTERM_PTY_MARKER\"\r",
        );
    })
    .expect("an interactive shell must be available for PTY integration tests")
}

fn cursor_queries(bytes: &[u8], matched: &mut usize) -> usize {
    let mut count = 0;
    for &byte in bytes {
        if byte == CURSOR_QUERY[*matched] {
            *matched += 1;
            if *matched == CURSOR_QUERY.len() {
                count += 1;
                *matched = 0;
            }
        } else {
            *matched = usize::from(byte == CURSOR_QUERY[0]);
        }
    }
    count
}

fn pump_output(mut reader: impl Read, writer: Weak<Writer>, output: Arc<Mutex<Vec<u8>>>) {
    let mut matched = 0;
    let mut buffer = [0; 4096];
    loop {
        let count = match reader.read(&mut buffer) {
            Ok(0) => break,
            Ok(count) => count,
            Err(error) if error.kind() == ErrorKind::Interrupted => continue,
            Err(_) => break,
        };
        let bytes = &buffer[..count];
        for _ in 0..cursor_queries(bytes, &mut matched) {
            if let Some(writer) = writer.upgrade() {
                if let Ok(mut writer) = writer.lock() {
                    // ConPTY waits for the terminal's answer before releasing shell output.
                    let _ = writer
                        .write_all(CURSOR_POSITION)
                        .and_then(|()| writer.flush());
                }
            }
        }
        output.lock().unwrap().extend_from_slice(bytes);
    }
}

#[test]
fn cursor_position_requests_can_span_reads() {
    let mut matched = 0;
    assert_eq!(cursor_queries(b"text\x1b", &mut matched), 0);
    assert_eq!(cursor_queries(b"[6", &mut matched), 0);
    assert_eq!(cursor_queries(b"n\x1b[5n\x1b[6n", &mut matched), 2);
}

#[test]
fn shell_exits_on_exit_command() {
    let mut shell = open_test_shell();
    shell.send(b"exit\r");
    let deadline = Instant::now() + TIMEOUT;
    while Instant::now() < deadline {
        if let Some(status) = shell.child.try_wait().expect("poll shell") {
            assert!(status.success(), "shell exit command failed: {status}");
            return;
        }
        thread::sleep(Duration::from_millis(50));
    }
    panic!("shell did not exit after exit command within timeout");
}

#[test]
fn pwsh_reads_and_writes_in_pty() {
    let shell = open_test_shell();
    shell.send(shell.marker_command);
    let deadline = Instant::now() + TIMEOUT;
    while Instant::now() < deadline {
        if shell
            .output
            .lock()
            .unwrap()
            .windows(MARKER.len())
            .any(|bytes| bytes == MARKER.as_bytes())
        {
            return;
        }
        thread::sleep(Duration::from_millis(50));
    }
    let collected = shell.output.lock().unwrap();
    panic!(
        "expected executed command output in PTY, got {} bytes: {:?}",
        collected.len(),
        String::from_utf8_lossy(&collected[..collected.len().min(400)])
    );
}
