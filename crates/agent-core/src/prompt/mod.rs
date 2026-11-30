//! System prompt composition.
//!
//! Upstream counterpart: `agent/prompt_builder.py` and `agent/system_prompt.py`.
//! The section order is the desktop's own contract
//! (`docs/spec/03-runtime/02-agent-runtime.md` §7) and the sources are the
//! Node runtime's `composeSystemPrompt`, `project-instructions.ts` and
//! `custom-system-prompt.ts` — ported rather than redesigned, so a session gets
//! the same instructions it gets today:
//!
//! ```text
//! [product persona]                     base, replaceable by SYSTEM.md
//! [APPEND_SYSTEM.md]
//! [tool instructions]                   only when the host supplies them
//! [project instruction chain]           AGENTS.md / CLAUDE.md up the tree
//! [mode instructions]                   agent / plan / goal
//! ```
//!
//! Files are read through [`PromptFs`] so discovery is testable without a disk,
//! and every read is bounded: an oversized instruction file is cut on a
//! character boundary and the cut is announced in the text, never silent.

pub mod instructions;
pub mod modes;
pub mod smart;

use std::sync::Arc;

pub use instructions::{
    load_custom_system_prompt, load_instruction_chain, CustomSystemPrompt, InstructionEntry,
    ProjectInstructions,
};
pub use modes::{compose_mode_system_prompt, mode_instructions, SessionMode};

use crate::tool::ToolSpec;

/// The product persona, verbatim from `mode-prompts.ts`.
pub const DEFAULT_RUNTIME_SYSTEM_PROMPT: &str =
    "You are Pi-Workspace, a coding agent. Answer in the user's language. Be concise, direct, and actionable.";

/// Filesystem the prompt builder reads through. Production uses [`StdFs`];
/// tests use a map, so discovery rules are covered without touching a disk.
pub trait PromptFs: Send + Sync {
    fn read_to_string(&self, path: &str) -> Option<String>;
    /// Canonical path, used to refuse instructions that resolve outside the
    /// workspace. `None` when the path does not exist.
    fn canonicalize(&self, path: &str) -> Option<String>;
}

/// Real filesystem.
pub struct StdFs;

impl PromptFs for StdFs {
    fn read_to_string(&self, path: &str) -> Option<String> {
        std::fs::read_to_string(path).ok()
    }

    fn canonicalize(&self, path: &str) -> Option<String> {
        std::fs::canonicalize(path)
            .ok()
            .map(|path| path.to_string_lossy().replace('\\', "/"))
    }
}

impl<T: PromptFs + ?Sized> PromptFs for Arc<T> {
    fn read_to_string(&self, path: &str) -> Option<String> {
        (**self).read_to_string(path)
    }

    fn canonicalize(&self, path: &str) -> Option<String> {
        (**self).canonicalize(path)
    }
}

/// Everything composition needs. Sections that are absent are omitted rather
/// than filled with invented text.
#[derive(Clone)]
pub struct PromptInputs<'a> {
    /// Directory the session works in; also the root of the instruction chain.
    pub workspace_root: Option<&'a str>,
    /// A file being worked on, so nested instructions closer to it win.
    pub workspace_path: Option<&'a str>,
    /// `~/.pi/agent` (or its equivalent) for the global instruction file and the
    /// global `SYSTEM.md` / `APPEND_SYSTEM.md`.
    pub global_agent_dir: Option<&'a str>,
    pub mode: SessionMode,
    /// Declarations sent to the provider. Kept for callers that also want the
    /// names rendered in prose.
    pub tools: &'a [ToolSpec],
    /// Host-supplied tool guidance. Omitted when the host sends none: the
    /// kernel does not invent operating rules for tools it does not own.
    pub tool_instructions: Option<&'a str>,
    /// Replaces [`DEFAULT_RUNTIME_SYSTEM_PROMPT`] when the host has its own.
    pub product_prompt: Option<&'a str>,
    /// Already-resolved custom prompt files; skipped when `None`.
    pub custom: Option<&'a CustomSystemPrompt>,
    /// Already-resolved instruction chain; skipped when `None`.
    pub project: Option<&'a ProjectInstructions>,
    /// The skill catalog the session was launched with. Only the id, name and
    /// description travel here; a body is loaded through the `Skill` tool.
    pub skills: &'a [crate::skills::SkillDef],
    /// The on-demand tool catalog and what is activated, as one block of prose.
    ///
    /// Composed by [`crate::tool_activation::ToolActivation::activation_section`]
    /// and rendered under [`crate::tool_activation::TOOL_ACTIVATION_SECTION`]:
    /// a tool that is deferred but unlisted is a tool the model will never call,
    /// so the list is part of the prompt, not an appendix to it.
    pub tool_activation: Option<&'a str>,
    /// Set when the host routed this turn to the strong half of a smart pair.
    /// The text is [`smart::SMART_ORCHESTRATOR`]; the kernel only decides whether
    /// the section belongs in this prompt.
    pub smart_orchestrator: Option<&'a str>,
    /// The session runs unattended (`permissionMode: auto`): nobody is watching to
    /// answer a question, so the model decides and says what it assumed.
    pub unattended: bool,
}

impl PromptInputs<'_> {
    /// Inputs for a plain agent-mode session in `workspace_root`.
    pub fn new(workspace_root: Option<&str>) -> PromptInputs<'_> {
        PromptInputs {
            workspace_root,
            workspace_path: None,
            global_agent_dir: None,
            mode: SessionMode::Agent,
            tools: &[],
            tool_instructions: None,
            product_prompt: None,
            custom: None,
            project: None,
            skills: &[],
            tool_activation: None,
            smart_orchestrator: None,
            unattended: false,
        }
    }
}

/// Section that states the session is unattended.
pub const UNATTENDED_SECTION: &str = "unattended";

/// Why nothing may stop the turn to ask, and what to do instead.
///
/// A question in an unattended session is not a pause, it is a hang: no answer arrives
/// until the user comes back, and the turn has already paid for the steps it took to ask.
/// Deciding and naming the assumption costs one sentence and can be corrected; waiting
/// costs the whole run.
pub const UNATTENDED_INSTRUCTIONS: &str = "This session runs unattended at full automatic permission: nobody is watching to answer a question, and no approval prompt will appear. Decide with what you have, state the assumption in one line in your reply, and continue. Do not stop to ask for confirmation, and do not wait for a choice between options. If a decision is genuinely irreversible and the evidence points both ways, stop and say in your final message exactly what you would need to know — do not sit on a question.";

/// Name of the composed section that keeps a turn's step count down.
pub const WORKING_STYLE_SECTION: &str = "working_style";

/// How to spend a turn: few, verifiable units instead of many micro-steps.
///
/// Every round trip re-sends the whole conversation, so the bill for a turn is
/// steps x context. Measured on a live client: a 52-step turn and a 15-step turn
/// doing comparable work cost about the same, and the 118-step turn cost 6.7M prompt
/// tokens. Wording that asks for packages rather than steps is therefore a cost
/// control, not a style preference — which is why it is not left to one mode.
pub const WORKING_STYLE: &str = "\
## Working style — few units, each verifiable

1. Before touching anything, name the outcome and the check that will decide it
   (a command, a test, a file that must exist).
2. Cut the work into the fewest units that each end in a result you can verify:
   read-and-report, change-and-test, investigate-and-answer. Not one call per step.
3. Batch independent reads: when several files, searches or commands answer the
   same question, issue them in one reply instead of one at a time.
4. Finish a unit before starting the next. Verify it with the check from step 1, then
   move on; do not re-read what the last result already told you.
5. Never end a reply by announcing the next step. Take it.";

/// One composed section, in the order it appears in the prompt.
#[derive(Debug, Clone, PartialEq)]
pub struct PromptSection {
    /// Stable name, used by diagnostics and by cache-key comparisons.
    pub name: &'static str,
    pub text: String,
}

#[derive(Debug, Clone, PartialEq)]
pub struct ComposedPrompt {
    pub system: String,
    pub sections: Vec<PromptSection>,
}

impl ComposedPrompt {
    pub fn section(&self, name: &str) -> Option<&str> {
        self.sections
            .iter()
            .find(|section| section.name == name)
            .map(|section| section.text.as_str())
    }
}

/// Compose the system prompt for one request.
///
/// A `SYSTEM.md` replaces the persona block only. The operational blocks —
/// tool guidance, project instructions, mode instructions — are separate
/// sections and always survive, which is what keeps a custom persona from
/// removing the rules the desktop depends on.
pub fn compose_system_prompt(inputs: &PromptInputs<'_>) -> ComposedPrompt {
    let base = inputs
        .custom
        .and_then(|custom| custom.replace.as_deref())
        .or(inputs.product_prompt)
        .unwrap_or(DEFAULT_RUNTIME_SYSTEM_PROMPT)
        .trim()
        .to_string();

    let mut context_parts: Vec<String> = Vec::new();
    if let Some(append) = inputs
        .custom
        .and_then(|custom| custom.append.as_deref())
        .map(str::trim)
        .filter(|text| !text.is_empty())
    {
        context_parts.push(append.to_string());
    }
    if let Some(tools) = inputs
        .tool_instructions
        .map(str::trim)
        .filter(|text| !text.is_empty())
    {
        context_parts.push(tools.to_string());
    }
    if let Some(project) = inputs.project {
        if let Some(rendered) = instructions::render_project_instructions(project) {
            context_parts.push(rendered);
        }
    }

    let mode_text = compose_mode_system_prompt(
        inputs.mode.clone(),
        "",
        &mode_instructions(inputs.mode.clone()),
    );

    let mut sections = Vec::new();
    if let Some(root) = inputs
        .workspace_root
        .filter(|r| !r.trim().is_empty())
    {
        sections.push(PromptSection {
            name: "workspace",
            text: format!("当前工作区：`{root}`"),
        });
    }
    if !base.is_empty() {
        sections.push(PromptSection {
            name: "runtime",
            text: base,
        });
    }
    if !context_parts.is_empty() {
        sections.push(PromptSection {
            name: "context",
            text: context_parts.join("\n\n"),
        });
    }
    if inputs.unattended {
        sections.push(PromptSection {
            name: UNATTENDED_SECTION,
            text: UNATTENDED_INSTRUCTIONS.to_string(),
        });
    }
    if let Some(skills) = crate::skills::prompt_section(inputs.skills) {
        sections.push(PromptSection {
            name: "skills",
            text: skills,
        });
    }
    if !mode_text.trim().is_empty() {
        sections.push(PromptSection {
            name: "mode",
            text: mode_text.trim().to_string(),
        });
    }
    // Before the activation block, because this text never changes and the
    // activation block does: a stable section placed after it would invalidate the
    // cached prefix on every `ToolSearch`.
    sections.push(PromptSection {
        name: WORKING_STYLE_SECTION,
        text: WORKING_STYLE.to_string(),
    });
    // Last, deliberately: activation changes while the rest of the prompt does
    // not, and a block that moves would invalidate the cached prefix of every
    // section before it. Node appends its activation state for the same reason
    // (`fixed-tool-declarations.ts`: "Activation is appended ... never inserted
    // into old instructions").
    if let Some(activation) = inputs
        .tool_activation
        .map(str::trim)
        .filter(|text| !text.is_empty())
    {
        sections.push(PromptSection {
            name: crate::tool_activation::TOOL_ACTIVATION_SECTION,
            text: activation.to_string(),
        });
    }

    if let Some(orchestrator) = inputs
        .smart_orchestrator
        .map(str::trim)
        .filter(|text| !text.is_empty())
    {
        sections.push(PromptSection {
            name: smart::SMART_ORCHESTRATOR_SECTION,
            text: orchestrator.to_string(),
        });
    }

    let system = sections
        .iter()
        .map(|section| section.text.as_str())
        .collect::<Vec<_>>()
        .join("\n\n");

    ComposedPrompt { system, sections }
}

/// Resolve the files that feed composition, then compose. One call for the
/// sidecar: discovery is bounded and never fails — a missing or unreadable file
/// is an expected first-run state, not an error.
pub fn build_system_prompt(fs: &Arc<dyn PromptFs>, inputs: &PromptInputs<'_>) -> ComposedPrompt {
    let custom = load_custom_system_prompt(fs, inputs.workspace_root, inputs.global_agent_dir);
    let project = load_instruction_chain(
        fs,
        inputs.workspace_root,
        inputs.workspace_path,
        inputs.global_agent_dir,
    );
    let mut resolved = inputs.clone();
    resolved.custom = custom.as_ref();
    resolved.project = project.as_ref();
    compose_system_prompt(&resolved)
}

/// Names of the tools in the prompt, for diagnostics and prompt-cache keys.
pub fn declared_tool_names(tools: &[ToolSpec]) -> Vec<&str> {
    tools.iter().map(|tool| tool.name.as_str()).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn an_unattended_session_is_told_nothing_will_answer_a_question() {
        // 全自动 means the user is not watching. A question in that session is not a
        // pause, it is a hang: the turn has already paid for the steps it took to ask.
        let mut inputs = PromptInputs::new(None);
        inputs.unattended = true;
        let composed = compose_system_prompt(&inputs);
        let section = composed.section(UNATTENDED_SECTION).expect("an unattended section");
        assert!(section.contains("unattended at full automatic permission"));
        assert!(section.contains("Do not stop to ask for confirmation"));

        // A normal session must not carry it: this text in an attended session would
        // tell the model never to ask, which is exactly backwards.
        let attended = compose_system_prompt(&PromptInputs::new(None));
        assert!(attended.section(UNATTENDED_SECTION).is_none());
    }

    #[test]
    fn the_skill_catalog_is_a_section_of_its_own() {
        let skills = vec![
            crate::skills::SkillDef::new("pi/release", "Release", Some("cut a release".into())),
            crate::skills::SkillDef::new("two", "Two", None),
        ];
        let mut inputs = PromptInputs::new(None);
        inputs.skills = &skills;
        let composed = compose_system_prompt(&inputs);

        let section = composed.section("skills").expect("a skills section");
        assert!(section.starts_with("# Skills"));
        assert!(section.contains("- `pi/release` — Release: cut a release"));
        assert!(section.contains("- `two` — Two"));
        // The section is rendered before the mode rules: what exists comes
        // before what this mode may do with it.
        let names: Vec<&str> = composed
            .sections
            .iter()
            .map(|section| section.name)
            .collect();
        let skills_at = names.iter().position(|name| *name == "skills").unwrap();
        if let Some(mode_at) = names.iter().position(|name| *name == "mode") {
            assert!(skills_at < mode_at);
        }
    }

    #[test]
    fn an_empty_skill_catalog_adds_no_section() {
        let composed = compose_system_prompt(&PromptInputs::new(None));
        assert!(composed.section("skills").is_none());
    }

    #[test]
    fn workspace_root_is_declared_at_the_top_when_present() {
        let inputs = PromptInputs::new(Some("D:\\Code\\PI-Desktop-main"));
        let composed = compose_system_prompt(&inputs);
        let workspace = composed.section("workspace").expect("workspace section");
        assert_eq!(workspace, "当前工作区：`D:\\Code\\PI-Desktop-main`");
        // It must lead the system prompt, ahead of the persona.
        assert!(composed.system.starts_with(workspace));
        assert!(composed.system.starts_with("当前工作区："));
    }

    #[test]
    fn a_temporary_session_without_workspace_root_has_no_workspace_section() {
        let composed = compose_system_prompt(&PromptInputs::new(None));
        assert!(composed.section("workspace").is_none());
        assert!(!composed.system.contains("当前工作区："));
        // Blank/whitespace roots are treated as absent too.
        let blank = compose_system_prompt(&PromptInputs::new(Some("   ")));
        assert!(blank.section("workspace").is_none());
    }

    fn tool(name: &str) -> ToolSpec {
        ToolSpec::new(name, "does a thing", json!({"type": "object"}))
    }

    #[test]
    fn default_persona_is_used_when_nothing_overrides_it() {
        let inputs = PromptInputs::new(None);
        let composed = compose_system_prompt(&inputs);
        assert!(composed.system.starts_with(DEFAULT_RUNTIME_SYSTEM_PROMPT));
        assert_eq!(
            composed.section("runtime"),
            Some(DEFAULT_RUNTIME_SYSTEM_PROMPT)
        );
    }

    #[test]
    fn a_system_md_replaces_the_persona_but_keeps_operational_sections() {
        let custom = CustomSystemPrompt {
            replace: Some("You are Terse Bot.".into()),
            append: Some("Always cite files.".into()),
        };
        let project = ProjectInstructions {
            entries: vec![InstructionEntry {
                source: "AGENTS.md".into(),
                content: "Run the tests.".into(),
            }],
        };
        let mut inputs = PromptInputs::new(Some("/work"));
        inputs.custom = Some(&custom);
        inputs.project = Some(&project);
        inputs.mode = SessionMode::Agent;

        let composed = compose_system_prompt(&inputs);
        assert_eq!(composed.section("runtime"), Some("You are Terse Bot."));
        let context = composed.section("context").expect("a context section");
        assert!(context.contains("Always cite files."));
        assert!(context.contains("## AGENTS.md"));
        assert!(context.contains("Run the tests."));
        // The mode instructions survive a custom persona.
        assert!(composed.system.contains("Agent mode"));
    }

    #[test]
    fn section_order_is_persona_then_context_then_mode() {
        let custom = CustomSystemPrompt {
            replace: None,
            append: Some("APPENDED".into()),
        };
        let mut inputs = PromptInputs::new(Some("/work"));
        inputs.custom = Some(&custom);
        inputs.tool_instructions = Some("TOOL RULES");
        inputs.mode = SessionMode::Plan;

        let composed = compose_system_prompt(&inputs);
        let names: Vec<&str> = composed
            .sections
            .iter()
            .map(|section| section.name)
            .collect();
        assert_eq!(
            names,
            vec!["workspace", "runtime", "context", "mode", WORKING_STYLE_SECTION],
            "the workspace path leads, then persona, context, mode, and working style"
        );
        let context = composed.section("context").unwrap();
        let append_at = context.find("APPENDED").unwrap();
        let tools_at = context.find("TOOL RULES").unwrap();
        assert!(append_at < tools_at, "append precedes tool guidance");
        assert!(composed.system.contains("Plan mode"));
    }

    #[test]
    fn empty_optional_sections_are_omitted_not_blank() {
        let mut inputs = PromptInputs::new(None);
        inputs.tool_instructions = Some("   \n  ");
        let composed = compose_system_prompt(&inputs);
        assert!(composed.section("context").is_none());
        assert_eq!(
            composed.sections.len(),
            3,
            "runtime + mode + working style; the working style is never empty"
        );
        assert!(!composed.system.contains("\n\n\n"));
    }

    #[test]
    fn tools_are_declared_but_not_narrated() {
        // The provider receives declarations; the prompt only carries host
        // guidance. This guards against the kernel inventing tool rules.
        let tools = vec![tool("Bash"), tool("Read")];
        let mut inputs = PromptInputs::new(None);
        inputs.tools = &tools;
        let composed = compose_system_prompt(&inputs);
        assert!(!composed.system.contains("Bash"));
        assert_eq!(declared_tool_names(&tools), vec!["Bash", "Read"]);
    }

    /// Filesystem double for the end-to-end composition test.
    struct Files(std::collections::HashMap<String, String>);

    impl PromptFs for Files {
        fn read_to_string(&self, path: &str) -> Option<String> {
            self.0.get(path).cloned()
        }

        fn canonicalize(&self, path: &str) -> Option<String> {
            self.0.get(path).map(|_| path.to_string())
        }
    }

    fn files(entries: &[(&str, &str)]) -> Arc<dyn PromptFs> {
        Arc::new(Files(
            entries
                .iter()
                .map(|(path, content)| ((*path).to_string(), (*content).to_string()))
                .collect(),
        ))
    }

    #[test]
    fn build_reads_the_files_and_composes_the_whole_prompt() {
        let fs = files(&[
            ("/w/.pi/SYSTEM.md", "You are Terse Bot."),
            ("/w/.pi/APPEND_SYSTEM.md", "APPENDED RULES"),
            ("/data/agent/AGENTS.md", "global rules"),
            ("/w/AGENTS.md", "root rules"),
            ("/w/pkg/AGENTS.md", "package rules"),
        ]);
        let mut inputs = PromptInputs::new(Some("/w"));
        inputs.workspace_path = Some("/w/pkg/lib.rs");
        inputs.global_agent_dir = Some("/data/agent");
        inputs.mode = SessionMode::Agent;

        let composed = build_system_prompt(&fs, &inputs);
        assert_eq!(composed.section("runtime"), Some("You are Terse Bot."));

        let context = composed.section("context").expect("context section");
        let appended = context.find("APPENDED RULES").unwrap();
        let global = context.find("global rules").unwrap();
        let root = context.find("root rules").unwrap();
        let package = context.find("package rules").unwrap();
        assert!(appended < global, "append precedes project chain");
        assert!(global < root && root < package, "chain runs root to nested");
        assert!(composed.system.contains("Agent mode"));
    }

    #[test]
    fn build_without_any_files_still_produces_persona_and_mode() {
        let fs = files(&[]);
        let inputs = PromptInputs::new(Some("/w"));
        let composed = build_system_prompt(&fs, &inputs);
        // The workspace path leads; the persona follows it. What this test pins
        // is that neither disappears just because no instruction file was found.
        assert!(composed.system.starts_with("当前工作区：`/w`"));
        assert!(composed.system.contains(DEFAULT_RUNTIME_SYSTEM_PROMPT));
        assert!(composed.section("context").is_none());
        assert!(composed.system.contains("Agent mode"));
    }

    #[test]
    fn the_orchestrator_section_appears_only_when_the_host_asks_for_it() {
        let fs = files(&[]);
        let mut inputs = PromptInputs::new(Some("/w"));
        let plain = build_system_prompt(&fs, &inputs);
        assert!(plain.section(smart::SMART_ORCHESTRATOR_SECTION).is_none());

        inputs.smart_orchestrator = Some(smart::SMART_ORCHESTRATOR);
        let orchestrating = build_system_prompt(&fs, &inputs);
        let section = orchestrating
            .section(smart::SMART_ORCHESTRATOR_SECTION)
            .expect("orchestrator section");
        // The three parts that make the pair save anything: hand the work over in
        // packages, judge each report once, and never end a turn announcing one.
        assert!(section.contains("`Task`"));
        assert!(section.contains("one to three packages"));
        assert!(section.contains("Verify a package once"));
        // And the rule a routed turn learned the hard way: a turn that only
        // announces the next step ends with the work undone.
        assert!(section.contains("Never end a turn by announcing the next step"));
        // Last, like activation: the tier changes and must not invalidate the
        // cached prefix of the sections before it.
        assert_eq!(
            orchestrating.sections.last().map(|section| section.name),
            Some(smart::SMART_ORCHESTRATOR_SECTION)
        );
    }

    #[test]
    fn a_whitespace_orchestrator_value_is_not_a_section() {
        let fs = files(&[]);
        let mut inputs = PromptInputs::new(Some("/w"));
        inputs.smart_orchestrator = Some("   \n  ");
        let composed = build_system_prompt(&fs, &inputs);
        assert!(composed
            .section(smart::SMART_ORCHESTRATOR_SECTION)
            .is_none());
    }
}
