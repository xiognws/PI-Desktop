//! Named permission profiles (ADR 0428).
//!
//! The product already had permission *modes* — `ask`, `accept-edits`, `auto` — and
//! the contract modes' tool allowlist above them. What it could not express is the
//! rule a team actually writes down: "never touch `infra/**`", "fetching from
//! `*.internal.example` is fine", "`git push` always asks, however auto the session
//! is". Those are not modes; they are rules with a scope.
//!
//! This module is the model and the matcher, and nothing else:
//!
//! * **A profile is named, may extend another, and holds ordered rules.** The
//!   child's rules are checked first — the specific defeats the general, which is
//!   what "extends" means to the person writing it.
//! * **A rule names a tool (`*` for any), and optionally a path or domain scope.**
//!   A rule with neither scope applies to the tool wherever it runs.
//! * **Only three outcomes:** `allow`, `ask`, `deny`. There is no fourth, because
//!   the decision this feeds has exactly three.
//! * **A profile can never widen a hard boundary.** The contract-mode allowlist runs
//!   above every profile in `evaluate_auto_*`; a profile that says `allow` for
//!   `Write` in Plan mode is still denied there.
//!
//! Matching is pure and takes the tool's `args`, so a path rule reads the path the
//! call actually names rather than the workspace it happens to be in.

use serde::{Deserialize, Serialize};
use serde_json::Value;

/// Longest `extends` chain followed; a longer one is a configuration mistake.
pub const MAX_INHERITANCE_DEPTH: usize = 8;

/// What a matching rule says the decision is.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum RuleDecision {
    Allow,
    Ask,
    Deny,
}

impl RuleDecision {
    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "allow" => Some(Self::Allow),
            "ask" => Some(Self::Ask),
            "deny" => Some(Self::Deny),
            _ => None,
        }
    }
}

/// One rule: a tool, an optional scope, and what to do.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProfileRule {
    /// Tool name, or `*` for every tool.
    pub tool: String,
    pub decision: RuleDecision,
    /// Glob patterns matched against the path the call names. Empty means "any path".
    #[serde(default)]
    pub paths: Vec<String>,
    /// Patterns matched against the host a URL names (`*.internal.example` matches
    /// `api.internal.example`). Empty means "any domain".
    #[serde(default)]
    pub domains: Vec<String>,
}

/// A named profile.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PermissionProfile {
    /// Filled from the settings key it lives under; a body that repeats it is
    /// ignored, because the key is what `extends` points at.
    #[serde(default)]
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub extends: Option<String>,
    /// Rules in the order the user wrote them; the first match decides.
    #[serde(default)]
    pub rules: Vec<ProfileRule>,
}

/// What the matcher concluded.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RuleMatch {
    /// Decision of the first rule that matched.
    pub decision: RuleDecision,
    /// Profile the rule came from, so a log or a card can name the reason.
    pub profile: String,
    /// Index of the rule inside that profile.
    pub rule: usize,
}

/// Resolve `id` and its ancestors, child first.
///
/// Returns `None` when the id is unknown or the chain is broken (a missing parent, a
/// cycle, or more than [`MAX_INHERITANCE_DEPTH`] links). A broken chain resolves to
/// nothing rather than to a partial profile: half a rule set that silently drops the
/// `deny` at the end is worse than no rule set at all.
pub fn resolve<'a>(
    profiles: &'a std::collections::BTreeMap<String, PermissionProfile>,
    id: &str,
) -> Option<Vec<&'a PermissionProfile>> {
    let mut chain: Vec<&PermissionProfile> = Vec::new();
    let mut current = id;
    let mut seen = std::collections::HashSet::new();
    loop {
        if chain.len() >= MAX_INHERITANCE_DEPTH {
            return None;
        }
        if !seen.insert(current) {
            // A cycle: the user wrote A extends B extends A.
            return None;
        }
        let profile = profiles.get(current)?;
        chain.push(profile);
        match profile.extends.as_deref() {
            Some(parent) if !parent.is_empty() => current = parent,
            _ => break,
        }
    }
    Some(chain)
}

/// Decide `tool` under `chain`, or `None` when no rule speaks to this call.
///
/// A rule matches on the tool first, then on its scope. A rule with both `paths` and
/// `domains` needs both to match — a rule that says "writes under `infra/` to
/// `*.example`" must not fire on one of the two alone.
pub fn decide(chain: &[&PermissionProfile], tool: &str, args: &Value) -> Option<RuleMatch> {
    let path = named_path(args);
    let domain = named_domain(args);
    for profile in chain {
        for (index, rule) in profile.rules.iter().enumerate() {
            if rule.tool != "*" && rule.tool != tool {
                continue;
            }
            if !rule.paths.is_empty() {
                let Some(path) = path.as_deref() else {
                    continue;
                };
                if !rule.paths.iter().any(|pattern| glob_matches(pattern, path)) {
                    continue;
                }
            }
            if !rule.domains.is_empty() {
                let Some(domain) = domain.as_deref() else {
                    continue;
                };
                if !rule
                    .domains
                    .iter()
                    .any(|pattern| domain_matches(pattern, domain))
                {
                    continue;
                }
            }
            return Some(RuleMatch {
                decision: rule.decision,
                profile: profile.id.clone(),
                rule: index,
            });
        }
    }
    None
}

/// The path a tool call names, if any — the first of the fields tools use for it.
fn named_path(args: &Value) -> Option<String> {
    for key in ["path", "filePath", "file", "notebookPath", "target"] {
        if let Some(value) = args.get(key).and_then(Value::as_str) {
            if !value.trim().is_empty() {
                return Some(value.to_string());
            }
        }
    }
    None
}

/// The host a tool call names, if any.
fn named_domain(args: &Value) -> Option<String> {
    let raw = ["url", "uri", "href"]
        .iter()
        .find_map(|key| args.get(*key).and_then(Value::as_str))?;
    let without_scheme = raw.split("://").nth(1).unwrap_or(raw);
    let host = without_scheme
        .split(['/', '?', '#'])
        .next()
        .unwrap_or(without_scheme);
    let host = host.split('@').next_back().unwrap_or(host);
    let host = host.split(':').next().unwrap_or(host);
    (!host.is_empty()).then(|| host.to_ascii_lowercase())
}

/// A workspace-relative glob; `**` crosses directories, `*` does not.
fn glob_matches(pattern: &str, path: &str) -> bool {
    let normalized = path.replace('\\', "/");
    let candidate = normalized.trim_start_matches("./");
    let pattern = pattern.replace('\\', "/");
    // `infra/**` should also match the directory itself, which a plain glob does not.
    if let Some(stem) = pattern.strip_suffix("/**") {
        if candidate == stem {
            return true;
        }
    }
    globset::GlobBuilder::new(&pattern)
        .literal_separator(true)
        .build()
        .map(|glob| glob.compile_matcher().is_match(candidate))
        .unwrap_or(false)
}

/// `*.internal.example` matches any subdomain and the bare domain itself.
fn domain_matches(pattern: &str, domain: &str) -> bool {
    let pattern = pattern.trim().to_ascii_lowercase();
    let domain = domain.trim().to_ascii_lowercase();
    if pattern == domain {
        return true;
    }
    if let Some(suffix) = pattern.strip_prefix("*.") {
        return domain == suffix || domain.ends_with(&format!(".{suffix}"));
    }
    globset::GlobBuilder::new(&pattern)
        .literal_separator(false)
        .build()
        .map(|glob| glob.compile_matcher().is_match(&domain))
        .unwrap_or(false)
}

/// Read the profiles and the active id out of the `app` settings object.
///
/// A malformed entry is skipped rather than fatal: settings are user-editable, and
/// one broken profile must not cost someone every other rule they wrote. The active
/// id is returned even when its profile is broken, so the caller can say so instead
/// of silently running with no rules.
pub fn load(
    settings: Option<&Value>,
) -> (std::collections::BTreeMap<String, PermissionProfile>, Option<String>) {
    let Some(settings) = settings else {
        return Default::default();
    };
    let active = settings
        .get("activePermissionProfile")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .map(str::to_string);
    let mut profiles = std::collections::BTreeMap::new();
    if let Some(map) = settings.get("permissionProfiles").and_then(Value::as_object) {
        for (id, raw) in map {
            // The key is the id; a body that names a different one is a copy/paste
            // mistake, and the key is what `extends` refers to.
            let Ok(mut profile) = serde_json::from_value::<PermissionProfile>(raw.clone()) else {
                continue;
            };
            profile.id = id.clone();
            profiles.insert(id.clone(), profile);
        }
    }
    (profiles, active)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::collections::BTreeMap;

    fn rule(tool: &str, decision: RuleDecision) -> ProfileRule {
        ProfileRule {
            tool: tool.into(),
            decision,
            paths: Vec::new(),
            domains: Vec::new(),
        }
    }

    fn profiles() -> BTreeMap<String, PermissionProfile> {
        let mut map = BTreeMap::new();
        map.insert(
            "base".into(),
            PermissionProfile {
                id: "base".into(),
                extends: None,
                rules: vec![
                    ProfileRule {
                        tool: "Write".into(),
                        decision: RuleDecision::Deny,
                        paths: vec!["infra/**".into()],
                        domains: Vec::new(),
                    },
                    rule("*", RuleDecision::Ask),
                ],
            },
        );
        map.insert(
            "team".into(),
            PermissionProfile {
                id: "team".into(),
                extends: Some("base".into()),
                rules: vec![
                    rule("Read", RuleDecision::Allow),
                    ProfileRule {
                        tool: "WebFetch".into(),
                        decision: RuleDecision::Allow,
                        paths: Vec::new(),
                        domains: vec!["*.internal.example".into()],
                    },
                ],
            },
        );
        map
    }

    #[test]
    fn a_child_rule_is_checked_before_its_parents() {
        let map = profiles();
        let chain = resolve(&map, "team").expect("chain");
        assert_eq!(
            chain.iter().map(|profile| profile.id.as_str()).collect::<Vec<_>>(),
            vec!["team", "base"]
        );
        let matched = decide(&chain, "Read", &json!({"path": "src/main.rs"})).expect("match");
        assert_eq!(matched.decision, RuleDecision::Allow);
        assert_eq!(matched.profile, "team");
    }

    #[test]
    fn an_inherited_path_rule_still_denies() {
        let map = profiles();
        let chain = resolve(&map, "team").expect("chain");
        let matched = decide(&chain, "Write", &json!({"path": "infra/terraform/main.tf"}))
            .expect("match");
        assert_eq!(matched.decision, RuleDecision::Deny);
        assert_eq!(matched.profile, "base");
        // A write outside that scope falls through to the inherited catch-all.
        let elsewhere = decide(&chain, "Write", &json!({"path": "src/app.rs"})).expect("match");
        assert_eq!(elsewhere.decision, RuleDecision::Ask);
    }

    #[test]
    fn the_scope_has_to_match_too() {
        let map = profiles();
        let chain = resolve(&map, "team").expect("chain");
        // Right tool, wrong domain: the rule does not fire, so the catch-all does.
        let other = decide(&chain, "WebFetch", &json!({"url": "https://example.com/x"}))
            .expect("match");
        assert_eq!((other.decision, other.profile.as_str()), (RuleDecision::Ask, "base"));
        // Right domain, including a subdomain and the bare host.
        for url in [
            "https://api.internal.example/v1",
            "https://internal.example",
        ] {
            let matched = decide(&chain, "WebFetch", &json!({ "url": url })).expect("match");
            assert_eq!(matched.decision, RuleDecision::Allow, "{url}");
        }
    }

    #[test]
    fn a_rule_without_scope_applies_wherever_the_tool_runs() {
        let map = profiles();
        let chain = resolve(&map, "base").expect("chain");
        let matched = decide(&chain, "Bash", &json!({ "command": "ls" })).expect("match");
        assert_eq!(matched.decision, RuleDecision::Ask);
    }

    #[test]
    fn a_broken_chain_resolves_to_nothing() {
        let mut map = profiles();
        map.insert(
            "orphan".into(),
            PermissionProfile {
                id: "orphan".into(),
                extends: Some("missing".into()),
                rules: vec![rule("*", RuleDecision::Allow)],
            },
        );
        assert!(resolve(&map, "orphan").is_none());
        assert!(resolve(&map, "nobody").is_none());

        // A cycle is a configuration mistake, not a set of rules.
        map.insert(
            "a".into(),
            PermissionProfile {
                id: "a".into(),
                extends: Some("b".into()),
                rules: Vec::new(),
            },
        );
        map.insert(
            "b".into(),
            PermissionProfile {
                id: "b".into(),
                extends: Some("a".into()),
                rules: Vec::new(),
            },
        );
        assert!(resolve(&map, "a").is_none());
    }

    #[test]
    fn nothing_matches_when_no_rule_names_the_call() {
        let mut map = BTreeMap::new();
        map.insert(
            "narrow".into(),
            PermissionProfile {
                id: "narrow".into(),
                extends: None,
                rules: vec![ProfileRule {
                    tool: "Write".into(),
                    decision: RuleDecision::Deny,
                    paths: vec!["secrets/**".into()],
                    domains: Vec::new(),
                }],
            },
        );
        let chain = resolve(&map, "narrow").expect("chain");
        assert!(decide(&chain, "Write", &json!({"path": "src/main.rs"})).is_none());
        // A call that names no path never matches a path rule.
        assert!(decide(&chain, "Write", &json!({})).is_none());
    }

    #[test]
    fn settings_load_the_profiles_and_the_active_id() {
        let settings = json!({
            "activePermissionProfile": "team",
            "permissionProfiles": {
                "base": { "rules": [{ "tool": "*", "decision": "ask" }] },
                "team": {
                    "extends": "base",
                    "rules": [{ "tool": "Read", "decision": "allow" }]
                },
                "broken": { "rules": "not a list" }
            }
        });
        let (profiles, active) = load(Some(&settings));
        assert_eq!(active.as_deref(), Some("team"));
        // The key wins over whatever the body thinks its id is.
        assert!(profiles["team"].id == "team");
        assert_eq!(profiles["team"].extends.as_deref(), Some("base"));
        // One malformed profile is skipped, not fatal.
        assert!(!profiles.contains_key("broken"));
        assert_eq!(profiles.len(), 2);

        let chain = resolve(&profiles, "team").expect("chain");
        assert_eq!(decide(&chain, "Read", &json!({})).expect("match").decision, RuleDecision::Allow);
    }

    #[test]
    fn no_settings_mean_no_profiles() {
        let (profiles, active) = load(None);
        assert!(profiles.is_empty());
        assert!(active.is_none());
        let (profiles, active) = load(Some(&json!({})));
        assert!(profiles.is_empty());
        assert!(active.is_none());
    }
}
