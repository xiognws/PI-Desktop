//! The assertion guard for regeneration and heal patches.
//!
//! Playwright's test agents regenerate a failing spec by writing a new file; the
//! known failure mode is that the "fix" quietly drops the assertion or replaces
//! it with a skip, and the suite goes green for the wrong reason. The workbench
//! already refuses to overwrite an asserted script with a skeleton when
//! `overwrite` is not set — this module answers the other half: when overwrite
//! *is* requested, a replacement that takes an asserted script down to a
//! skeleton (or drops assertions) is refused unless `allow_weaken` was passed on
//! purpose.
//!
//! Pure on purpose: both texts in, a verdict out, so the rule is unit-testable
//! without a model or a filesystem.

use crate::script_state;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Weakening {
    /// The replacement keeps every assertion the old script had.
    None,
    /// An asserted script would lose assertions (or gain a placeholder skip).
    Dropped {
        before: usize,
        after: usize,
        skip_added: bool,
    },
}

/// Compare the script that would be replaced with the one that would land.
pub fn assess(old: &str, new: &str) -> Weakening {
    let before = script_state::classify(old);
    if before.state != "asserted" {
        // Nothing to protect: a skeleton being regenerated is the normal path.
        return Weakening::None;
    }
    let after = script_state::classify(new);
    let skip_added = after.has_skip && !before.has_skip;
    if after.state != "asserted" || after.asserts < before.asserts || skip_added {
        return Weakening::Dropped {
            before: before.asserts,
            after: after.asserts,
            skip_added,
        };
    }
    Weakening::None
}

/// The refusal a route turns into a step warning / preserved-script entry.
pub fn refusal(before: usize, after: usize, skip_added: bool) -> String {
    if skip_added {
        format!(
            "替换会把断言从 {before} 条降到 {after} 条并引入 pytest.skip（断言被削弱）；\
             如确实要重出请传 allow_weaken=true"
        )
    } else {
        format!(
            "替换会把断言从 {before} 条降到 {after} 条（断言被削弱）；\
             如确实要重出请传 allow_weaken=true"
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const ASSERTED: &str =
        "def test_a():\n    assert dut.read() == 1, \"x\"\n    assert dut.flag is True\n";
    const WEAKER: &str = "def test_a():\n    assert dut.read() == 1, \"x\"\n";
    const SKIPPED: &str = "import pytest\ndef test_a():\n    pytest.skip(\"待补断言\")\n";

    #[test]
    fn dropping_assertions_from_an_asserted_script_is_a_weakening() {
        assert_eq!(
            assess(ASSERTED, WEAKER),
            Weakening::Dropped {
                before: 2,
                after: 1,
                skip_added: false
            }
        );
        assert_eq!(
            assess(ASSERTED, SKIPPED),
            Weakening::Dropped {
                before: 2,
                after: 0,
                skip_added: true
            }
        );
    }

    #[test]
    fn an_equivalent_or_stronger_replacement_is_accepted() {
        // Same assertions, different formatting: the healer may tidy the file.
        let tidied = "def test_a():\n    assert dut.read() == 1, \"x\"\n    assert dut.flag is True\n    # cleaned\n";
        assert_eq!(assess(ASSERTED, tidied), Weakening::None);
        // More assertions is stronger, not weaker.
        let stronger = "def test_a():\n    assert dut.read() == 1, \"x\"\n    assert dut.flag is True\n    assert dut.extra() == 0\n";
        assert_eq!(assess(ASSERTED, stronger), Weakening::None);
    }

    #[test]
    fn regenerating_a_skeleton_is_not_protected() {
        // The normal path: the old script had no real assertion to lose.
        assert_eq!(assess(SKIPPED, WEAKER), Weakening::None);
        assert_eq!(assess("", SKIPPED), Weakening::None);
    }

    #[test]
    fn the_refusal_names_the_numbers() {
        let text = refusal(3, 1, false);
        assert!(text.contains("3") && text.contains("1"), "{text}");
        assert!(text.contains("allow_weaken"), "{text}");
        let with_skip = refusal(2, 0, true);
        assert!(with_skip.contains("pytest.skip"), "{with_skip}");
    }
}
