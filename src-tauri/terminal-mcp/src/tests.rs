use crate::*;

#[test]
fn keeps_previous_sha256_hook_key_wire_format() {
    assert_eq!(
        crate::provider::opaque_key(b"tag", &[b"one", b"two"]),
        "b7457c02f47fac6c531bfe1de5bbcfc596bc3719549ec10f90f6f645681fa436"
    );
}

#[test]
fn hook_schema_preserves_only_opaque_stable_correlation() {
    use crate::provider::{parse_hook, Provider, ProviderEventKind};
    let request = |provider, json: &str| {
        let request = parse_hook(provider, json.as_bytes()).unwrap();
        let bytes = serde_json::to_vec(&request).unwrap();
        assert_eq!(Request::parse(&bytes), Some(request.clone()));
        let wire = String::from_utf8(bytes).unwrap();
        for raw in ["raw-session", "raw-turn", "raw-tool", "private-marker"] {
            assert!(!wire.contains(raw));
        }
        let Request::AgentHook {
            event, identity, ..
        } = request
        else {
            panic!("expected hook");
        };
        (event, identity)
    };

    let (event, first) = request(
        Provider::Codex,
        r#"{"hook_event_name":"UserPromptSubmit","session_id":"raw-session","turn_id":"raw-turn","prompt":"private-marker"}"#,
    );
    let (_, duplicate) = request(
        Provider::Codex,
        r#"{"hook_event_name":"UserPromptSubmit","session_id":"raw-session","turn_id":"raw-turn","prompt":"another private-marker"}"#,
    );
    let (_, next_turn) = request(
        Provider::Codex,
        r#"{"hook_event_name":"UserPromptSubmit","session_id":"raw-session","turn_id":"next-raw-turn"}"#,
    );
    let (_, late_stop) = request(
        Provider::Codex,
        r#"{"hook_event_name":"Stop","session_id":"raw-session","turn_id":"raw-turn"}"#,
    );
    assert_eq!(event, ProviderEventKind::UserPromptSubmit);
    assert_eq!(first, duplicate);
    assert!(first.occurrence_key.is_some());
    assert_eq!(first.provider_session_key, next_turn.provider_session_key);
    assert_eq!(first.turn_key, late_stop.turn_key);
    assert_ne!(next_turn.turn_key, late_stop.turn_key);
    assert_ne!(first.occurrence_key, late_stop.occurrence_key);

    let (_, first_tool) = request(
        Provider::Claude,
        r#"{"hook_event_name":"PermissionRequest","session_id":"raw-session","prompt_id":"raw-turn","tool_use_id":"raw-tool-1","tool_input":{"ignored":"private-marker"}}"#,
    );
    let (_, next_tool) = request(
        Provider::Claude,
        r#"{"hook_event_name":"PermissionRequest","session_id":"raw-session","prompt_id":"raw-turn","tool_use_id":"raw-tool-2"}"#,
    );
    let (_, no_tool) = request(
        Provider::Claude,
        r#"{"hook_event_name":"PermissionRequest","session_id":"raw-session","prompt_id":"raw-turn"}"#,
    );
    let (_, no_turn) = request(
        Provider::Claude,
        r#"{"hook_event_name":"PermissionRequest","session_id":"raw-session","tool_use_id":"raw-tool-3"}"#,
    );
    assert_eq!(first_tool.turn_key, next_tool.turn_key);
    assert_ne!(first_tool.occurrence_key, next_tool.occurrence_key);
    assert!(no_tool.occurrence_key.is_none());
    assert!(no_turn.turn_key.is_none());
    assert!(no_turn.occurrence_key.is_some());

    for rejected in [
        br#"{"hook_event_name":"SubagentStop","session_id":"outer","turn_id":"inner"}"#.as_slice(),
        br#"{"hook_event_name":"UserPromptSubmit","session_id":"outer","turn_id":"inner","agent_id":"nested"}"#,
        br#"{"hook_event_name":"UserPromptSubmit","turn_id":"alone"}"#,
    ] {
        assert!(parse_hook(Provider::Codex, rejected).is_none());
    }
    assert!(Request::parse(br#"{"operation":"agent_hook","provider":"codex","event":"Stop","identity":{"provider_session_key":"invalid-raw-session","turn_key":null,"occurrence_key":null}}"#).is_none());

    let (agy_submit_event, agy_first) = request(
        Provider::Agy,
        r#"{"hookEventName":"PreInvocation","conversationId":"raw-session","invocationNum":0,"initialNumSteps":4,"lastUserInput":"private-marker"}"#,
    );
    let (_, agy_str_int) = request(
        Provider::Agy,
        r#"{"hookEventName":"PreInvocation","conversationId":"raw-session","invocationNum":"0","initialNumSteps":"4"}"#,
    );
    let (_, agy_proto_defaults) = request(
        Provider::Agy,
        r#"{"hookEventName":"PreInvocation","conversationId":"raw-session"}"#,
    );
    let (_, agy_next) = request(
        Provider::Agy,
        r#"{"hookEventName":"PreInvocation","conversationId":"raw-session","invocationNum":0,"initialNumSteps":9}"#,
    );
    let (agy_stop_event, agy_stop) = request(
        Provider::Agy,
        r#"{"hookEventName":"Stop","conversationId":"raw-session","executionNum":1,"terminationReason":"NO_TOOL_CALL","fullyIdle":true,"continuationActive":false}"#,
    );
    let (agy_cont_stop_event, agy_cont_stop) = request(
        Provider::Agy,
        r#"{"hookEventName":"Stop","conversationId":"raw-session","executionNum":2,"terminationReason":"NO_TOOL_CALL","fullyIdle":true,"continuationActive":true}"#,
    );
    assert_eq!(agy_submit_event, ProviderEventKind::UserPromptSubmit);
    assert_eq!(agy_first, agy_str_int);
    assert!(agy_proto_defaults.turn_key.is_some());
    assert!(agy_proto_defaults.occurrence_key.is_some());
    assert_ne!(agy_proto_defaults.turn_key, agy_first.turn_key);
    assert_eq!(agy_stop_event, ProviderEventKind::Stop);
    assert_eq!(agy_cont_stop_event, ProviderEventKind::Stop);
    assert_eq!(agy_stop, agy_cont_stop);
    assert_eq!(
        agy_first.provider_session_key,
        agy_next.provider_session_key
    );
    assert_eq!(
        agy_first.provider_session_key,
        agy_stop.provider_session_key
    );
    assert!(agy_first.turn_key.is_some());
    assert!(agy_first.occurrence_key.is_some());
    assert_ne!(agy_first.turn_key, agy_next.turn_key);
    assert!(agy_stop.turn_key.is_none());

    for rejected in [
        br#"{"hookEventName":"PreInvocation","conversationId":"raw-session","invocationNum":1,"initialNumSteps":4}"#.as_slice(),
        br#"{"hookEventName":"PreInvocation","conversationId":"raw-session","invocationNum":"1","initialNumSteps":"4"}"#.as_slice(),
        br#"{"hookEventName":"PreInvocation","conversationId":"   ","invocationNum":0,"initialNumSteps":4}"#,
        br#"{"hookEventName":"Stop","conversationId":"raw-session","terminationReason":"USER_CANCELED","fullyIdle":true}"#,
        br#"{"hookEventName":"Stop","conversationId":"raw-session","terminationReason":"NO_TOOL_CALL","fullyIdle":false}"#,
        br#"{"hookEventName":"PostToolUse","conversationId":"raw-session"}"#,
    ] {
        assert!(parse_hook(Provider::Agy, rejected).is_none());
    }
}

#[tokio::test]
async fn oversized_frame_is_refused_before_waiting_for_body() {
    let mut input = &((MAX_REQUEST + 1) as u32).to_be_bytes()[..];
    assert_eq!(
        read_frame(&mut input, MAX_REQUEST)
            .await
            .unwrap_err()
            .kind(),
        std::io::ErrorKind::InvalidData
    );
}

#[test]
fn caller_cannot_submit_session_group_or_revision() {
    let handle = Uuid::from_u128(1);
    for spoof in [
        r#"{"operation":"list_terminals","sessionId":"fake"}"#.to_owned(),
        r#"{"operation":"list_terminals","groupId":"fake"}"#.to_owned(),
        r#"{"operation":"list_terminals","revision":0}"#.to_owned(),
        r#"{"operation":"read_terminal","handle":"fake"}"#.to_owned(),
        r#"{"operation":"create_terminal","groupId":"fake"}"#.to_owned(),
        r#"{"operation":"create_terminal","sshEndpointId":"fake"}"#.to_owned(),
        r#"{"operation":"move_terminal","groupId":"fake","direction":"up"}"#.to_owned(),
        format!(
            r#"{{"operation":"write_terminal","handle":"{handle}","text":"hi","groupId":"fake"}}"#
        ),
    ] {
        assert!(Request::parse(spoof.as_bytes()).is_none(), "{spoof}");
    }
    assert_eq!(
        Request::parse(br#"{"operation":"read_terminal"}"#),
        Some(Request::ReadTerminal { handle: None })
    );
    let create =
        Request::parse(br#"{"operation":"create_terminal","title":"Work","focus":true}"#).unwrap();
    assert!(create.is_control());
    assert_eq!(create.deadline(), CREATE_DEADLINE);
    let mv = Request::parse(br#"{"operation":"move_terminal","direction":"top"}"#).unwrap();
    assert!(mv.is_control());
    assert_eq!(mv.deadline(), DEADLINE);
    let write = Request::parse(
        format!(r#"{{"operation":"write_terminal","handle":"{handle}","key":"ctrl+c"}}"#)
            .as_bytes(),
    )
    .unwrap();
    assert!(write.is_control());
    assert_eq!(write.deadline(), WRITE_DEADLINE);
    assert_eq!(write.handle(), Some(handle));
}

#[test]
fn process_ancestry_reads_the_live_child_and_parent_from_the_os() {
    use crate::process::ProcessTable;
    use std::process::{Command, Stdio};

    #[cfg(windows)]
    let shell = std::path::PathBuf::from(std::env::var_os("SystemRoot").unwrap())
        .join("System32")
        .join("cmd.exe");
    #[cfg(windows)]
    let mut command = {
        let mut command = Command::new(&shell);
        command.args(["/d", "/c", "set /p reply="]);
        command
    };
    #[cfg(not(windows))]
    let mut command = {
        let mut command = Command::new("/bin/sh");
        command.args(["-c", "read reply"]);
        command
    };
    let mut child = command
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    let pid = child.id();
    let app_pid = std::process::id();
    let live = ProcessTable::new()
        .unwrap()
        .ancestry(pid, |process| process.identity.pid == app_pid);
    #[cfg(windows)]
    let (fresh, retained_handle) = {
        use std::os::windows::io::AsHandle;

        let lookup = || {
            let table = ProcessTable::new()?;
            Some((table.lookup(pid)?, table.lookup(app_pid)?))
        };
        (
            [lookup(), lookup()],
            child.as_handle().try_clone_to_owned().unwrap(),
        )
    };
    child.wait().unwrap();
    let live = live.unwrap();
    assert_eq!(live.len(), 2);
    assert_eq!(live[0].identity.pid, pid);
    assert_eq!(live[0].parent, app_pid);
    assert_eq!(live[1].identity.pid, app_pid);
    assert!(ProcessTable::new().unwrap().lookup(pid).is_none());
    #[cfg(windows)]
    {
        use crate::process::same_executable;

        let shell = shell.canonicalize().unwrap();
        let app = std::env::current_exe().unwrap().canonicalize().unwrap();
        assert!(same_executable(&live[0].executable, &shell));
        assert!(same_executable(&live[1].executable, &app));
        for pair in fresh {
            let (child, parent) = pair.unwrap();
            assert_eq!(child, live[0]);
            assert_eq!(parent, live[1]);
        }
        drop(retained_handle);
    }
}
