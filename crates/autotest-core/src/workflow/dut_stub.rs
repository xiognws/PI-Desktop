//! The generated fake device (`dut_stub.py`) and the assertions built from it.
//!
//! The author step has always written a *draft* of the documented call into the
//! script (`CONTRACT_CALLS = [lambda client: client.SomeCall(…)]`) and then skipped
//! the test, because there was no device to call: the pipeline reached "execute"
//! and verified nothing. This module is the missing driver.
//!
//! Three rules decide what it may say, and all three exist to keep it from
//! inventing data:
//!
//! 1. **Every answer comes from the entry's own cells.** A signal documented as
//!    `0|12.5` answers with a number taken from that range, an entry with a
//!    documented `default` answers with the default, one with an enumeration
//!    answers with its first member, one with only a type answers with that type's
//!    zero value, and a message frame answers `None`. Nothing else is produced.
//! 2. **A name the contract does not document raises.** `KeyError`, not a
//!    plausible-looking zero — a stub that answers everything turns "the script
//!    called something nobody specified" into a green test.
//! 3. **A property that cannot be judged is not asserted.** An entry with no
//!    range, no enumeration and no readable return type leaves its case a skeleton
//!    that still skips. It is never converted into a passing test.
//!
//! The consequence a reader has to hold on to: a script that passes against this
//! stub has proven that the contract row is internally consistent and that the
//! harness executes the documented call. It has *not* proven anything about the
//! DUT — there is no DUT. What the assertion can genuinely fail on is a contract
//! row that contradicts itself, and [`Stub::contradictions`] reports those before
//! the run as well.

use std::collections::BTreeMap;

use rusqlite::Connection;
use serde_json::{json, Value};

use crate::error::ApiResult;
use crate::knowledge::recipe::{self, ContractEntry, ContractFilter};
use crate::knowledge::recipe_citations;

use super::pyrepr;
use super::recipe_calls::Matched;

/// Accessor names the generated class owns. A documented callable with one of
/// these names cannot become a method, so it stays unanswered instead of silently
/// shadowing the harness API.
const RESERVED: [&str; 6] = [
    "call",
    "read_signal",
    "signals",
    "methods",
    "specs",
    "calls",
];

/// Where a stub value came from. Printed in the generated module and repeated in
/// the step payload, so a reviewer can trace every number back to a document cell.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Origin {
    /// The entry documents a default value.
    Default,
    /// The documented upper bound of a range (`0|12.5` → 12.5).
    RangeMax,
    /// The documented lower bound, used when the upper bound is not a number.
    RangeMin,
    /// The first member of a documented enumeration.
    Enum,
    /// The type's own zero value (`dict` → `{}`, `str` → `""`).
    TypeZero,
}

impl Origin {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Default => "default",
            Self::RangeMax => "range_max",
            Self::RangeMin => "range_min",
            Self::Enum => "enum",
            Self::TypeZero => "type_zero",
        }
    }
}

/// The Python type an assertion can check with `isinstance`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PyType {
    Int,
    Float,
    Str,
    Bool,
    Dict,
    Bytes,
}

impl PyType {
    pub fn name(self) -> &'static str {
        match self {
            Self::Int => "int",
            Self::Float => "float",
            Self::Str => "str",
            Self::Bool => "bool",
            Self::Dict => "dict",
            Self::Bytes => "bytes",
        }
    }

    fn zero(self) -> &'static str {
        match self {
            Self::Int => "0",
            Self::Float => "0.0",
            Self::Str => "''",
            Self::Bool => "False",
            Self::Dict => "{}",
            Self::Bytes => "b''",
        }
    }
}

/// What the fake device answers for one documented entry.
#[derive(Debug, Clone, PartialEq)]
pub struct Answer {
    pub name: String,
    pub kind: String,
    pub span: String,
    /// The Python literal the module stores for this name.
    pub literal: String,
    pub origin: Origin,
    /// A documented bound pair, when the entry has one.
    pub range: Option<(f64, f64)>,
    /// Documented enumeration members (`0 "OFF" 1 "ON"` → `[0, 1]`).
    pub enum_values: Vec<i64>,
    pub py_type: Option<PyType>,
    pub unit: String,
}

impl Answer {
    /// The assertion this answer can support, reading from `target`, or `None` when
    /// the entry documents nothing a test can judge.
    ///
    /// Ordered strongest first: an enumeration is more specific than a range, and a
    /// range is more specific than a type.
    pub fn assertion(&self, target: &str) -> Option<String> {
        if !self.enum_values.is_empty() {
            let members: Vec<String> = self
                .enum_values
                .iter()
                .map(|value| value.to_string())
                .collect();
            let message =
                self.message(target, &format!("不在文档枚举 ({}) 内", members.join(", ")));
            return Some(format!(
                "assert {target} in ({}), {message}",
                members.join(", ")
            ));
        }
        if let Some((low, high)) = self.range {
            let unit = if self.unit.is_empty() {
                String::new()
            } else {
                format!(" {}", self.unit)
            };
            let bound = format!("[{}, {}]{}", number(low), number(high), unit);
            let message = self.message(target, &format!("超出文档范围 {bound}"));
            return Some(format!(
                "assert {} <= {target} <= {}, {message}",
                number(low),
                number(high)
            ));
        }
        if let Some(py) = self.py_type {
            let message = self.message(target, &format!("不是文档声明的 {}", py.name()));
            return Some(format!(
                "assert isinstance({target}, {}), {message}",
                py.name()
            ));
        }
        None
    }

    /// `f'…实测 {value_1}'` — the failing value travels with the assertion instead of
    /// leaving a bare traceback.
    fn message(&self, target: &str, what: &str) -> String {
        let text = format!("{} {what}，实测 {{{target}}}", self.name);
        format!("f{}", pyrepr::repr_str(&text))
    }
}

/// Everything the fake device knows, and what it had to refuse.
#[derive(Debug, Clone, Default)]
pub struct Stub {
    /// Entry name → the answer, in contract order.
    pub answers: BTreeMap<String, Answer>,
    /// Entries a script can cite but that document nothing answerable, with why.
    pub unanswered: Vec<Value>,
    /// Contract rows that contradict themselves (a default outside its own range,
    /// an inverted range). Reported before the run; the contradiction that is still
    /// answerable also has to fail at run time.
    pub contradictions: Vec<Value>,
}

impl Stub {
    pub fn is_empty(&self) -> bool {
        self.answers.is_empty()
    }

    /// How many names carry a judgeable property.
    pub fn decidable(&self) -> usize {
        self.answers
            .values()
            .filter(|answer| answer.assertion("value").is_some())
            .count()
    }

    /// The generated module's text.
    pub fn source(&self) -> String {
        let mut out = String::new();
        out.push_str("\"\"\"自动生成的假设备客户端（dut_stub）——不连接任何真实设备。\n");
        out.push('\n');
        out.push_str("生成方式：workflow author 从项目契约条目确定性生成；每个项目独立生成，\n");
        out.push_str("重新生成会覆盖，请不要手写修改。\n");
        out.push('\n');
        out.push_str("返回值只来自条目自己的元数据：\n");
        out.push_str(
            "  文档写了默认值 → 默认值；只写了范围 → 范围上界；只写了枚举 → 第一个枚举值；\n",
        );
        out.push_str("  只写了类型 → 该类型的零值；文档只描述了帧/报文 → None。\n");
        out.push_str("契约里没有的名字会抛 KeyError，绝不返回编造的数字。\n");
        out.push_str("\"\"\"\n\n");

        out.push_str("SIGNALS = {\n");
        for answer in self.signals() {
            out.push_str(&format!(
                "    {}: {},\n",
                pyrepr::repr_str(&answer.name),
                answer.literal
            ));
        }
        out.push_str("}\n\n");

        out.push_str("METHODS = {\n");
        for answer in self.methods() {
            out.push_str(&format!(
                "    {}: {},\n",
                pyrepr::repr_str(&answer.name),
                answer.literal
            ));
        }
        out.push_str("}\n\n");

        out.push_str("SPECS = {\n");
        for answer in self.answers.values() {
            let range = match answer.range {
                Some((low, high)) => format!("[{}, {}]", number(low), number(high)),
                None => "None".to_string(),
            };
            let members: Vec<String> = answer
                .enum_values
                .iter()
                .map(|value| value.to_string())
                .collect();
            out.push_str(&format!(
                "    {}: {{'kind': {}, 'type': {}, 'range': {range}, 'enum': [{}], 'unit': {}, 'from': {}, 'span': {}}},\n",
                pyrepr::repr_str(&answer.name),
                pyrepr::repr_str(&answer.kind),
                match answer.py_type {
                    Some(py) => pyrepr::repr_str(py.name()),
                    None => "None".to_string(),
                },
                members.join(", "),
                pyrepr::repr_str(&answer.unit),
                pyrepr::repr_str(answer.origin.as_str()),
                pyrepr::repr_str(&answer.span)
            ));
        }
        out.push_str("}\n\n");

        out.push_str("class StubClient:\n");
        out.push_str("    \"\"\"契约条目的应答器：没有设备，只有文档里写下的值。\"\"\"\n\n");
        out.push_str("    def __init__(self, signals=None, methods=None, specs=None):\n");
        out.push_str("        self.signals = dict(SIGNALS if signals is None else signals)\n");
        out.push_str("        self.methods = dict(METHODS if methods is None else methods)\n");
        out.push_str("        self.specs = dict(SPECS if specs is None else specs)\n");
        out.push_str("        self.calls = []\n\n");
        out.push_str("    def read_signal(self, name):\n");
        out.push_str("        if name not in self.signals:\n");
        out.push_str("            raise KeyError('契约里没有信号 %r；假设备不猜值' % (name,))\n");
        out.push_str("        self.calls.append(('read_signal', name))\n");
        out.push_str("        return self.signals[name]\n\n");
        out.push_str("    def call(self, name, *args, **kwargs):\n");
        out.push_str("        if name not in self.methods:\n");
        out.push_str("            raise KeyError('契约里没有条目 %r；假设备不猜值' % (name,))\n");
        out.push_str("        self.calls.append((name, args, kwargs))\n");
        out.push_str("        return self.methods[name]\n");

        for entry in self.answers.values() {
            if entry.kind != recipe::ContractKind::Callable.as_str() {
                continue;
            }
            if recipe_citations::is_python_name(&entry.name) {
                out.push_str(&format!(
                    "\n    def {}(self, *args, **kwargs):\n        return self.call({}, *args, **kwargs)\n",
                    entry.name,
                    pyrepr::repr_str(&entry.name)
                ));
            }
        }
        out.push_str("\n\ndef client():\n    \"\"\"每个用例一个新客户端，用例之间不共享状态。\"\"\"\n    return StubClient()\n");
        out
    }

    fn signals(&self) -> impl Iterator<Item = &Answer> {
        self.answers
            .values()
            .filter(|answer| answer.kind == recipe::ContractKind::Param.as_str())
    }

    fn methods(&self) -> impl Iterator<Item = &Answer> {
        self.answers
            .values()
            .filter(|answer| answer.kind != recipe::ContractKind::Param.as_str())
    }
}

/// The executable body for one case's matched entries.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Body {
    pub lines: Vec<String>,
    /// How many documented properties became assertions.
    pub asserted: usize,
    /// Matched entries that contributed no assertion, with the reason.
    pub unanswered: Vec<Value>,
}

impl Body {
    /// Usable only when at least one property was actually asserted: a body of bare
    /// calls would make pytest record a pass with nothing checked, which is exactly
    /// the false pass this whole module exists to remove.
    pub fn is_runnable(&self) -> bool {
        self.asserted > 0 && !self.lines.is_empty()
    }
}

impl Stub {
    /// The test body for one case: every documented call executes, and each entry
    /// that documents a judgeable property gets a real assertion.
    pub fn body(&self, matched: &[Matched]) -> Body {
        let mut lines: Vec<String> = vec![
            "    import dut_stub".to_string(),
            String::new(),
            "    client = dut_stub.client()".to_string(),
        ];
        let mut asserted = 0usize;
        let mut unanswered: Vec<Value> = Vec::new();
        for (index, entry) in matched.iter().enumerate() {
            let Some(answer) = self.answers.get(entry.name.trim()) else {
                unanswered.push(json!({
                    "name": entry.name,
                    "reason": "stub_has_no_answer",
                }));
                continue;
            };
            let Some(call) = entry.call.as_ref() else {
                unanswered.push(json!({
                    "name": entry.name,
                    "reason": "no_call_shape",
                }));
                continue;
            };
            let target = format!("value_{index}");
            lines.push(format!("    {target} = {call}"));
            match answer.assertion(&target) {
                Some(assertion) => {
                    lines.push(format!("    {assertion}"));
                    asserted += 1;
                }
                None => unanswered.push(json!({
                    "name": entry.name,
                    "reason": "entry_documents_no_judgeable_property",
                })),
            }
        }
        Body {
            lines,
            asserted,
            unanswered,
        }
    }
}

/// Build the stub for a project's contract.
///
/// Every entry a script can cite is considered, not only the ones this batch
/// happened to match: a hand-written script may reference any of them, and a stub
/// that changes shape per batch would be a moving target.
pub fn plan(entries: &[ContractEntry]) -> Stub {
    let mut stub = Stub::default();
    for entry in entries {
        let name = entry.name.trim().to_string();
        if name.is_empty() || !recipe_citations::is_citable(entry) {
            continue;
        }
        let shape = recipe_citations::entry_cite_shape(entry);
        let callable = entry.kind == recipe::ContractKind::Callable;
        if callable && is_reserved(&name) {
            stub.unanswered.push(json!({
                "name": name,
                "kind": entry.kind.as_str(),
                "reason": "name_shadows_stub_api",
            }));
            continue;
        }
        if shape.is_none() {
            // Citable only through an identifier: no call exists to answer.
            continue;
        }
        let answer = answer_for(entry, &name);
        check_contradictions(entry, &answer, &mut stub.contradictions);
        if answer.assertion("value").is_none() {
            // Documented, citable, but nothing a test can judge: the case keeps its
            // skip and the reason travels to the step payload.
            stub.unanswered.push(json!({
                "name": name,
                "kind": entry.kind.as_str(),
                "reason": if entry.kind == recipe::ContractKind::Callable {
                    "return_value_not_documented"
                } else {
                    "no_range_enum_or_type"
                },
                "span": entry.span_label(),
            }));
        }
        stub.answers.insert(name, answer);
    }
    stub
}

/// Load the contract and build the stub, the way the author step does.
pub fn load(conn: &Connection, project_id: &str) -> ApiResult<Stub> {
    let entries = recipe::list_contract(conn, project_id, &ContractFilter::default())?;
    Ok(plan(&entries))
}

fn is_reserved(name: &str) -> bool {
    RESERVED.contains(&name)
}

fn answer_for(entry: &ContractEntry, name: &str) -> Answer {
    let mut answer = Answer {
        name: name.to_string(),
        kind: entry.kind.as_str().to_string(),
        span: entry.span_label(),
        literal: "None".to_string(),
        origin: Origin::TypeZero,
        range: None,
        enum_values: Vec::new(),
        py_type: None,
        unit: String::new(),
    };

    // Which cells describe the value that comes back. A callable documents it in
    // `returns`; every other kind documents it in `params[0]` — a signal row's own
    // type and bounds. Reading a callable's *argument* range as its return range
    // would assert the wrong thing, so the two never mix.
    let callable = entry.kind == recipe::ContractKind::Callable;
    let (declaration, range_text, description, default) = if callable {
        let text = entry
            .returns
            .first()
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        (text.clone(), text, String::new(), None)
    } else {
        let param = entry.params.first();
        (
            param
                .and_then(|value| value.get("type"))
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string(),
            param
                .and_then(|value| value.get("range"))
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string(),
            param
                .and_then(|value| value.get("description"))
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string(),
            param
                .and_then(|value| value.get("default"))
                .filter(|value| !value.is_null())
                .cloned(),
        )
    };

    answer.unit = parse_unit(&description)
        .or_else(|| parse_unit(&range_text))
        .unwrap_or_default();
    answer.enum_values = parse_enum(&range_text);
    answer.range = parse_range(&range_text);
    let (declared_type, declared_range) = parse_decl(&declaration);
    answer.py_type = declared_type;
    if answer.range.is_none() {
        answer.range = declared_range;
    }

    // A documented default wins over a derived value; it is the one number the
    // document states outright, and if it contradicts the documented range the
    // assertion built from that range fails — which is the finding.
    if let Some(default) = default {
        if let Some(literal) = default_literal(&default, &answer) {
            answer.literal = literal;
            answer.origin = Origin::Default;
            return answer;
        }
    }

    if !answer.enum_values.is_empty() {
        if let Some(first) = answer.enum_values.first() {
            answer.literal = first.to_string();
            answer.origin = Origin::Enum;
            return answer;
        }
    }
    if let Some((low, high)) = answer.range {
        if high.is_finite() && (high >= low) {
            answer.literal = number(high);
            answer.origin = Origin::RangeMax;
            return answer;
        }
        if low.is_finite() {
            answer.literal = number(low);
            answer.origin = Origin::RangeMin;
            return answer;
        }
    }
    if let Some(py) = answer.py_type {
        answer.literal = py.zero().to_string();
        answer.origin = Origin::TypeZero;
    }
    answer
}

/// Record the rows that cannot be true at the same time. These are the only
/// findings this module can produce that a real device would also have produced.
fn check_contradictions(entry: &ContractEntry, answer: &Answer, out: &mut Vec<Value>) {
    if let Some((low, high)) = answer.range {
        if low > high {
            out.push(json!({
                "name": answer.name,
                "problem": "inverted_range",
                "detail": format!("[{} , {}]", number(low), number(high)),
                "span": entry.span_label(),
            }));
        }
    }
    let documented = entry
        .params
        .first()
        .and_then(|value| value.get("default"))
        .filter(|value| !value.is_null())
        .and_then(|value| value.as_f64());
    if let (Some(default), Some((low, high))) = (documented, answer.range) {
        if default < low || default > high {
            out.push(json!({
                "name": answer.name,
                "problem": "default_outside_range",
                "detail": format!(
                    "默认值 {} 不在文档范围 [{}, {}]",
                    number(default),
                    number(low),
                    number(high)
                ),
                "span": entry.span_label(),
            }));
        }
    }
}

fn default_literal(value: &Value, answer: &Answer) -> Option<String> {
    match value {
        Value::Bool(flag) => Some(if *flag { "True" } else { "False" }.to_string()),
        Value::Number(_) => value.as_f64().map(number),
        Value::String(text) => {
            if !answer.enum_values.is_empty() {
                // A documented default that is one of the enumerated names, not a
                // number: the enum member it names is what the script asserts on.
                return answer.enum_values.first().map(|first| first.to_string());
            }
            Some(pyrepr::repr_str(text))
        }
        _ => None,
    }
}

/// A Python numeric literal: integral values without a trailing `.0`, so an
/// `isinstance(…, int)` assertion and the literal cannot disagree.
pub fn number(value: f64) -> String {
    if value.is_finite() && value.fract() == 0.0 && value.abs() < 9e15 {
        format!("{}", value as i64)
    } else if value.is_finite() {
        format!("{value}")
    } else {
        "0".to_string()
    }
}

fn parse_number(text: &str) -> Option<f64> {
    // Skip whatever the cell puts in front of the number (`uint8 (0`, `≈ 12.5`),
    // so a bound documented inside prose still reads as its number.
    let start = text
        .find(|ch: char| ch.is_ascii_digit() || ch == '-' || ch == '+')
        .unwrap_or(text.len());
    let trimmed = text[start..].trim();
    let trimmed = trimmed.trim_start_matches(['+', ' ']);
    if let Some(rest) = trimmed.strip_prefix("-") {
        return parse_number(rest).map(|value| -value);
    }
    let lowered = trimmed.to_ascii_lowercase();
    if let Some(hex) = lowered.strip_prefix("0x") {
        return i64::from_str_radix(hex.trim(), 16)
            .ok()
            .map(|value| value as f64);
    }
    let digits: String = trimmed
        .chars()
        .take_while(|ch| ch.is_ascii_digit() || *ch == '.')
        .collect();
    if digits.is_empty() {
        return None;
    }
    digits.trim_end_matches('.').parse::<f64>().ok()
}

/// `0|12.5`, `[0|12.5]`, `1~5000`, `-40 ~ 125`, `0x00~0xFF` → a bound pair.
///
/// The enumeration tail DBC appends (`0|1; 0 "OFF" 1 "ON"`) is split off first, so
/// a documented value list never turns into a bound.
pub fn parse_range(text: &str) -> Option<(f64, f64)> {
    let head = text.split(';').next().unwrap_or("").trim();
    let cleaned = head.replace(['[', ']', '(', ')'], " ");
    let pair = if let Some((left, right)) = cleaned.split_once('|') {
        Some((left, right))
    } else {
        cleaned.split_once('~').or_else(|| cleaned.split_once(".."))
    };
    let (left, right) = pair?;
    let low = parse_number(left)?;
    let high = parse_number(right)?;
    Some((low, high))
}

/// `0 "OFF" 1 "ON"` → `[0, 1]`: the members of a documented enumeration.
///
/// The DBC spelling is `value "name"`, so the number is the token *before* a quoted
/// name; a bare number with no name is not an enumeration member.
pub fn parse_enum(text: &str) -> Vec<i64> {
    let Some((_, tail)) = text.split_once(';') else {
        return Vec::new();
    };
    let mut members: Vec<i64> = Vec::new();
    let mut pending: Option<i64> = None;
    for token in tail.split_whitespace() {
        let name = token.starts_with('"') || token.starts_with('\'');
        if name {
            if let Some(value) = pending.take() {
                if !members.contains(&value) {
                    members.push(value);
                }
            }
            continue;
        }
        let cleaned = token.trim_matches(|ch: char| ch == ',' || ch == ';');
        pending = cleaned.parse::<i64>().ok();
    }
    members
}

/// The unit a cell documents: `"V"` in the range head, or `unit "V"` in the
/// description. A quoted *enumeration name* (`0 "OFF"`) is not a unit, which is why
/// only the head of the cell and the `unit` marker are read.
fn parse_unit(text: &str) -> Option<String> {
    let head = text.split(';').next().unwrap_or("").trim();
    let source = head
        .split_once("unit ")
        .map(|(_, rest)| rest)
        .unwrap_or(head);
    let start = source.find('"')?;
    let rest = &source[start + 1..];
    let end = rest.find('"')?;
    let unit = rest[..end].trim();
    if unit.is_empty() || unit.chars().count() > 6 || unit.contains(' ') {
        return None;
    }
    Some(unit.to_string())
}

/// `u16` / `i8` / `uint8` / `dict{code, value}` / `str` → the type (and, for a
/// fixed-width integer, the range its width implies).
pub fn parse_decl(text: &str) -> (Option<PyType>, Option<(f64, f64)>) {
    let lowered = text.trim().to_ascii_lowercase();
    if lowered.is_empty() {
        return (None, None);
    }
    if lowered.contains("dict") || lowered.contains('{') {
        return (Some(PyType::Dict), None);
    }
    if lowered.contains("bool") {
        return (Some(PyType::Bool), None);
    }
    if lowered.contains("float") || lowered.contains("double") {
        return (Some(PyType::Float), None);
    }
    if lowered.contains("byte") || lowered.contains("blob") {
        return (Some(PyType::Bytes), None);
    }
    if lowered.contains("str") || lowered.contains("ascii") || lowered.contains("char") {
        return (Some(PyType::Str), None);
    }
    let digits: String = lowered
        .chars()
        .skip_while(|ch| !ch.is_ascii_digit())
        .take_while(|ch| ch.is_ascii_digit())
        .collect();
    let signed =
        lowered.starts_with('i') || lowered.starts_with("int") && !lowered.starts_with("uint");
    if let Ok(bits) = digits.parse::<u32>() {
        if bits > 0 && bits <= 64 {
            let span = 2f64.powi(bits as i32);
            if signed {
                return (Some(PyType::Int), Some((-span / 2.0, span / 2.0 - 1.0)));
            }
            return (Some(PyType::Int), Some((0.0, span - 1.0)));
        }
    }
    if lowered.starts_with('u') || lowered.contains("int") {
        return (Some(PyType::Int), None);
    }
    (None, None)
}
