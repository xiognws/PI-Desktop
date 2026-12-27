use super::*;

#[test]
fn ungrounded_cases_are_skipped_by_default() {
    let prd = json!({
        "function_points": [{ "name": "登录失败锁定", "priority": "中" }],
    });
    let evidence = std::collections::BTreeMap::new();
    let reasons = std::collections::BTreeMap::new();
    let result = design_cases(DesignInput {
        prd_result: &prd,
        types: &[],
        template: "standard",
        evidence: &evidence,
        reasons: &reasons,
        skip_ungrounded: true,
        exception_budget: 3,
    });
    assert_eq!(result["stats"]["total"], 0);
    assert_eq!(result["stats"]["skipped"], 2);
    assert_eq!(result["stats"]["reasons"]["no_clause"], 2);
}

#[test]
fn property_probes_are_review_only_and_never_generated_cases() {
    // Synthetic neutral evidence with a real threshold. The probes must be
    // reported for review, bounded, and never pushed into `cases`.
    let prd = json!({
        "function_points": [{ "name": "SomeCall", "priority": "中" }],
    });
    let mut evidence: std::collections::BTreeMap<String, Vec<Value>> =
        std::collections::BTreeMap::new();
    evidence.insert(
        "SomeCall".to_string(),
        vec![json!({
            "doc": "合成需求.md",
            "quote": "signal_a 取值范围 0～250，超出范围为非法输入。",
            "numbers": [
                {"value": 250.0, "unit": "", "text": "0～250", "kind": "range", "literal": true},
                {"value": 16.0, "unit": "", "text": "0x10", "kind": "code", "literal": true},
            ],
        })],
    );
    let reasons = std::collections::BTreeMap::new();
    let result = design_cases(DesignInput {
        prd_result: &prd,
        types: &["功能".to_string()],
        template: "standard",
        evidence: &evidence,
        reasons: &reasons,
        skip_ungrounded: true,
        exception_budget: 3,
    });
    let probes = &result["stats"]["property_probes"]["SomeCall"];
    let proposals = probes["proposals"].as_array().expect("proposals");
    assert!(
        !proposals.is_empty(),
        "a stated threshold yields probes: {result}"
    );
    for proposal in proposals {
        assert_eq!(proposal["review_only"], true);
        assert_eq!(proposal["grounding"], "weak");
        assert_eq!(proposal["source"], "threshold");
    }
    // No proposal value became a generated case.
    let cases_text = serde_json::to_string(&result["cases"]).unwrap_or_default();
    for proposal in proposals {
        let value = proposal["value"].as_str().unwrap_or("");
        if value != "250" && !value.is_empty() {
            assert!(
                !cases_text.contains(value),
                "probe leaked into a case: {value}"
            );
        }
    }
    // 0x10 (an expected code) is not explored as a threshold.
    for proposal in proposals {
        assert_ne!(
            proposal["anchor"], "16",
            "expected code must not be an anchor"
        );
    }
}

#[test]
fn parameters_from_a_later_chunk_still_ground_the_case() {
    // The top-ranked chunk for a point is often a bare requirement line; the
    // chunk that carries the parameter table sits second. Reading only the
    // first item threw the threshold away and produced a template case while
    // the knowledge base had the number.
    let prd = json!({
        "function_points": [{ "name": "SomeCall 读取 signal_a", "priority": "中" }],
    });
    let mut evidence: std::collections::BTreeMap<String, Vec<Value>> =
        std::collections::BTreeMap::new();
    evidence.insert(
        "SomeCall 读取 signal_a".to_string(),
        vec![
            json!({
                "doc": "oob4-requirement.md",
                "quote": "- SomeCall 读取 signal_a 并返回 uint8 状态码",
                "numbers": [],
            }),
            json!({
                "doc": "oob4-requirement-supplement.md",
                "quote": "signal_a 取值范围 0～250，超出范围为非法输入。",
                "numbers": [{ "value": 250.0, "unit": "", "text": "0～250", "literal": true }],
            }),
        ],
    );
    let reasons = std::collections::BTreeMap::new();
    let result = design_cases(DesignInput {
        prd_result: &prd,
        types: &["功能".to_string()],
        template: "standard",
        evidence: &evidence,
        reasons: &reasons,
        skip_ungrounded: true,
        exception_budget: 3,
    });
    assert_eq!(result["stats"]["grounding"]["strong"], 1);
    let case = &result["cases"][0];
    assert_eq!(case["grounding"], "strong");
    // The case must quote the chunk the numbers came from, not the first one.
    assert_eq!(case["evidence"]["doc"], "oob4-requirement-supplement.md");
    assert!(case["steps"].to_string().contains("0～250"));
}

#[test]
fn performance_clauses_become_judgeable_cases() {
    // A quantified non-functional clause is a real requirement: it must
    // reach a case with the clause's own threshold in steps and expected,
    // and pass the same consistency gate every other case passes.
    let prd = json!({
        "function_points": [{ "name": "SomeCall 读取 signal_a", "priority": "中" }],
        "non_functional": [
            { "category": "性能", "item": "冷启动响应时间不超过 2 秒" }
        ],
    });
    let evidence = std::collections::BTreeMap::new();
    let reasons = std::collections::BTreeMap::new();
    let result = design_cases(DesignInput {
        prd_result: &prd,
        types: &[],
        template: "standard",
        evidence: &evidence,
        reasons: &reasons,
        skip_ungrounded: true,
        exception_budget: 3,
    });
    let perf: Vec<&Value> = result["cases"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|case| case["case_type"] == "性能")
        .collect();
    assert_eq!(perf.len(), 1, "量化性能条款应生成一条性能用例");
    let case = perf[0];
    assert_eq!(case["grounding"], "strong");
    assert!(
        case["steps"].to_string().contains("2秒"),
        "步骤必须引用原文阈值: {case}"
    );
    assert!(
        case["expected"].to_string().contains("2秒"),
        "预期必须引用原文阈值: {case}"
    );
    assert_eq!(case["evidence"]["numbers"].as_array().unwrap().len(), 1);
    assert_eq!(result["stats"]["by_type"]["性能"], 1);
    let judgement = crate::workflow::consistency::check_cases(&[case.clone()]);
    assert!(
        judgement["ok"] == true,
        "性能用例必须通过一致性规则: {judgement}"
    );
}

#[test]
fn unquantified_performance_clauses_are_gaps_not_fake_cases() {
    // Without a number there is no judgment to write. The clause goes into
    // the gap list so the UI can ask for a measurable threshold, instead of
    // becoming a placeholder that looks like coverage.
    let prd = json!({
        "function_points": [],
        "non_functional": [
            { "category": "性能", "item": "系统应具备良好的响应性能" }
        ],
    });
    let evidence = std::collections::BTreeMap::new();
    let reasons = std::collections::BTreeMap::new();
    let result = design_cases(DesignInput {
        prd_result: &prd,
        types: &[],
        template: "standard",
        evidence: &evidence,
        reasons: &reasons,
        skip_ungrounded: true,
        exception_budget: 3,
    });
    assert_eq!(result["stats"]["total"], 0);
    let gaps = result["stats"]["performance_gaps"].as_object().unwrap();
    assert!(!gaps.is_empty(), "无量化的性能条款必须进缺口清单");
    assert!(gaps
        .values()
        .any(|value| value.as_str().unwrap_or("").contains("响应性能")));
}
