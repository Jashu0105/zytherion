#![forbid(unsafe_code)]

use std::sync::Arc;
use serde_json::json;
use zytherion_kernel::Context;
use zytherion_session::{
    build_fork_seed, derive_messages_from_events, interrupted_turn_closers, parse_and_migrate_jsonl,
    JsonlSessionPersistence, LlmMessage, MessageBlock, MessageRole, SessionError,
    SessionEventInput, SessionHeader, SessionId, SessionPersistence, SessionSeq, SessionStore,
    SurfaceOp, TOOL_NOT_STARTED, TOOL_OUTCOME_UNKNOWN,
};

#[tokio::test]
async fn test_session_append_derive_messages_and_compaction_replace() {
    let ctx = Context::root();
    let store = SessionStore::new(ctx);
    let session = store
        .create(SessionHeader::new("sess-1", 1000), Vec::new())
        .unwrap();

    // seq 0: system
    session
        .append(SessionEventInput {
            event_type: "system/message".into(),
            time: Some(1001),
            data: json!({ "message": { "role": "system", "content": [{ "type": "text", "text": "You are Zytherion." }] } }),
            surface_op: Some(SurfaceOp::append()),
            source_event_seqs: None,
            ignorable: None,
        })
        .unwrap();

    // seq 1: user 1
    session
        .append(SessionEventInput {
            event_type: "user/message".into(),
            time: Some(1002),
            data: json!({ "role": "user", "content": [{ "type": "text", "text": "First question" }] }),
            surface_op: Some(SurfaceOp::append()),
            source_event_seqs: None,
            ignorable: None,
        })
        .unwrap();

    // seq 2: assistant 1
    session
        .append(SessionEventInput {
            event_type: "assistant/message".into(),
            time: Some(1003),
            data: json!({
                "turn": 1, "step": 1,
                "message": { "role": "assistant", "content": [{ "type": "text", "text": "First answer" }] }
            }),
            surface_op: Some(SurfaceOp::append()),
            source_event_seqs: None,
            ignorable: None,
        })
        .unwrap();

    // seq 3: compaction replacement over seq 1..=2
    session
        .append(SessionEventInput {
            event_type: "user/message".into(),
            time: Some(1004),
            data: json!({ "role": "user", "content": [{ "type": "text", "text": "[Summary] Q1->A1" }] }),
            surface_op: Some(SurfaceOp::replace(SessionSeq(1), SessionSeq(2))),
            source_event_seqs: Some(vec![SessionSeq(1), SessionSeq(2)]),
            ignorable: None,
        })
        .unwrap();

    assert_eq!(session.seq(), 4);
    let msgs = session.derive_messages();
    assert_eq!(msgs.len(), 2);
    assert_eq!(msgs[0].role, MessageRole::System);
    match &msgs[1].content[0] {
        MessageBlock::Text { text } => assert_eq!(text, "[Summary] Q1->A1"),
        other => panic!("unexpected block: {other:?}"),
    }
}

#[tokio::test]
async fn test_fail_closed_unknown_event_unless_ignorable() {
    let ctx = Context::root();
    let store = SessionStore::new(ctx);
    let session = store
        .create(SessionHeader::new("sess-2", 1000), Vec::new())
        .unwrap();

    let err = session
        .append(SessionEventInput {
            event_type: "future/unrecognized".into(),
            time: Some(1001),
            data: json!({}),
            surface_op: None,
            source_event_seqs: None,
            ignorable: None,
        })
        .unwrap_err();
    assert!(matches!(err, SessionError::UnknownRequiredEventType(_)));

    // Ignorable unknown event is safely retained without failing
    session
        .append(SessionEventInput {
            event_type: "future/unrecognized".into(),
            time: Some(1002),
            data: json!({ "meta": 1 }),
            surface_op: None,
            source_event_seqs: None,
            ignorable: Some(true),
        })
        .unwrap();
    assert_eq!(session.seq(), 1);
}

#[tokio::test]
async fn test_interrupted_turn_closers_and_fork_seed() {
    let ctx = Context::root();
    let store = SessionStore::new(ctx);
    let session = store
        .create(SessionHeader::new("sess-recover", 1000), Vec::new())
        .unwrap();

    let assistant_msg = LlmMessage {
        id: Some("a1".into()),
        role: MessageRole::Assistant,
        content: vec![
            MessageBlock::ToolCall {
                id: "call_started".into(),
                name: "web_search".into(),
                arguments: json!({ "query": "rust" }),
            },
            MessageBlock::ToolCall {
                id: "call_unstarted".into(),
                name: "file_write".into(),
                arguments: json!({}),
            },
        ],
        tool_call_id: None,
        is_error: None,
        source: None,
    };

    session
        .append_batch(vec![
            SessionEventInput {
                event_type: "turn/start".into(),
                time: Some(2000),
                data: json!({ "turn": 1 }),
                surface_op: None,
                source_event_seqs: None,
                ignorable: None,
            },
            SessionEventInput {
                event_type: "step/start".into(),
                time: Some(2001),
                data: json!({ "turn": 1, "step": 1 }),
                surface_op: None,
                source_event_seqs: None,
                ignorable: None,
            },
            SessionEventInput {
                event_type: "assistant/message".into(),
                time: Some(2002),
                data: json!({ "turn": 1, "step": 1, "message": assistant_msg }),
                surface_op: Some(SurfaceOp::append()),
                source_event_seqs: None,
                ignorable: None,
            },
            SessionEventInput {
                event_type: "tool/call".into(),
                time: Some(2003),
                data: json!({ "callId": "call_started" }),
                surface_op: None,
                source_event_seqs: None,
                ignorable: None,
            },
        ])
        .unwrap();

    let evs = session.events();
    let closers = interrupted_turn_closers(&evs);
    // 2 synthetic tool/result + 1 step/end + 1 turn/end
    assert_eq!(closers.len(), 4);
    assert_eq!(closers[0].data["error"]["code"], json!(TOOL_OUTCOME_UNKNOWN));
    assert_eq!(closers[1].data["error"]["code"], json!(TOOL_NOT_STARTED));
    assert_eq!(closers[2].event_type, "step/end");
    assert_eq!(closers[3].event_type, "turn/end");
    assert_eq!(closers[3].data["reason"]["kind"], json!("interrupted"));

    let forked = build_fork_seed(&evs, SessionSeq(3));
    assert_eq!(forked[4].event_type, "session/end-seed");
    assert_eq!(forked.last().unwrap().data["reason"]["kind"], json!("forked"));
    // Verify derived wire history stays valid & balanced!
    let all_closed = [evs, closers].concat();
    let msgs = derive_messages_from_events(&all_closed).unwrap();
    assert_eq!(msgs.len(), 3); // assistant + 2 synthetic tool results
}

#[tokio::test]
async fn test_jsonl_persistence_and_v0_to_v4_migration() {
    let dir = std::env::temp_dir().join(format!("zytherion-sess-test-{}", std::process::id()));
    let persist = Arc::new(JsonlSessionPersistence::new(&dir));
    let id = SessionId("legacy-v0".into());

    let header = SessionHeader::new("legacy-v0", 5000);
    let ctx = Context::root();
    let s = zytherion_session::Session::new(ctx, header.clone(), Vec::new()).unwrap();
    s.append(SessionEventInput {
        event_type: "session/title".into(),
        time: Some(5001),
        data: json!({ "title": "Migrated Chat" }),
        surface_op: None,
        source_event_seqs: None,
        ignorable: None,
    })
    .unwrap();

    persist.save(&s.header(), &s.events()).await.unwrap();
    let loaded = persist.load(&id).await.unwrap();
    assert_eq!(loaded.header.version, 4);
    assert_eq!(loaded.events.len(), 1);
    let _ = tokio::fs::remove_dir_all(&dir).await;

    // Also verify v0->v4 raw log migration chain
    let legacy_jsonl = concat!(
        r#"{"id":"old-1","seedLength":99}"#,
        "\n",
        r#"{"type":"user/message","time":100,"data":{"role":"user","content":[{"type":"text","text":"hi"}]}}"#,
        "\n"
    );
    let migrated = parse_and_migrate_jsonl(legacy_jsonl, "old-1").unwrap();
    assert_eq!(migrated.header.version, 4);
    assert_eq!(migrated.migrated_from_version, Some(0));
    assert_eq!(migrated.events[0].surface_op, Some(SurfaceOp::append()));
}
