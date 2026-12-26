use altopelago_aeon::{BehaviorMode, CompileOptions, header_prose::Reader};

#[test]
fn external_mode_preserves_the_header_claim() {
    let mut reader = Reader::new(CompileOptions {
        mode: Some(BehaviorMode::Transport),
        ..Default::default()
    });
    reader.push(b":mode=|strict|\r\nsummary=>`  First\r");
    reader.push(b"\n    Second`");
    let doc = reader.finish_frame();
    assert!(doc.error.is_none());
    assert_eq!(doc.declared_mode, Some(BehaviorMode::Strict));
    assert_eq!(doc.claim, "failed");
    assert!(doc.aeos_gate().is_err());
    let body = doc.project_body().expect("valid under external transport");
    assert_eq!(body[0].kind, "ProseLiteral");
    assert_eq!(body[0].value.as_deref(), Some("First\n  Second"));
}
