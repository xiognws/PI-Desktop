//! The use counter for the skill-learning loop (ADR 0377, ported from the
//! PiWorkspace generation's `registry_ops.rs`).
//!
//! Only `record_use` lives here: this build already carries absorb and the
//! resource-write half (added with the review fork), so restating them
//! would be a second implementation of one behaviour.

use super::*;

impl UserSkillRegistry {
    /// Record that one skill's document was loaded, bumping its idle clock.
    ///
    /// The id alone is enough to mean "the document the model would load": the
    /// lookup is the same one `read` uses, so a project document is recorded
    /// against its own project. A built-in or plugin skill is not in this
    /// library and returns `None` — the caller records what it can, and a load
    /// the library cannot identify costs nothing.
    pub fn record_use(
        &mut self,
        id: &str,
        project_path: Option<&str>,
    ) -> Result<Option<(UserSkillRecord, SkillUsage)>> {
        let Some(record) = self.find(id, None, project_path)? else {
            return Ok(None);
        };
        let level = record
            .level
            .as_deref()
            .map(|value| CapabilityLevel::parse(Some(value)))
            .transpose()?
            .unwrap_or(CapabilityLevel::Global);
        let owner_project = record.project_path.as_deref().or(project_path);
        let usage = self.usage.record(level, &record.id, owner_project)?;
        Ok(Some((record, usage)))
    }
}
