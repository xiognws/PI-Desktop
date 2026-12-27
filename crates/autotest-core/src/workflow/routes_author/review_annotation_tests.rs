use super::*;

fn sample_script() -> &'static str {
    " \"\"\"自动生成：用例\n功能点：SomeCall\n生成方式：workflow author_script（确定性模板，未调用模型）\n\nimport os\nSTEPS = ['a']\nEXPECTED = ['b']\ndef test_case_a():\n    assert 1 == 1\n\"\"\"\n"
}

#[test]
fn annotation_lands_after_the_generation_header() {
    let out = insert_review_annotation(sample_script(), "# 机械门禁：通过（自检）");
    let header_pos = out.find("生成方式：").expect("header");
    let note_pos = out.find("# 机械门禁：").expect("annotation");
    assert!(
        note_pos > header_pos,
        "annotation must follow the header: {out}"
    );
    // The measured fields are byte-for-byte unchanged.
    assert!(out.contains("STEPS ="));
    assert!(out.contains("EXPECTED ="));
    assert!(out.contains("assert 1 == 1"));
}

#[test]
fn annotation_injection_is_idempotent() {
    let once = insert_review_annotation(sample_script(), "# 机械门禁：通过");
    let twice = insert_review_annotation(&once, "# 机械门禁：未过（header）");
    assert_eq!(once, twice, "re-injecting must not stack notes: {twice}");
    assert_eq!(twice.matches("# 机械门禁：").count(), 1);
}

#[test]
fn annotation_does_not_change_check_scripts_verdict() {
    // The exact guarantee that keeps the rule single-sourced: annotating a
    // script and re-running the checker yields the same judgement.
    let script_name = "case_a.py";
    let original = [json!({"name": script_name, "content": sample_script()})];
    let before = consistency::check_scripts(&original);
    let annotated = insert_review_annotation(sample_script(), "# 机械门禁：通过");
    let after = [json!({"name": script_name, "content": annotated})];
    let after = consistency::check_scripts(&after);
    assert_eq!(before["ok"], after["ok"], "{before} vs {after}");
    assert_eq!(before["by_field"], after["by_field"], "{before} vs {after}");
}
