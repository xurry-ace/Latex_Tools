// Turns an engine report into jumpable rows. A port of `diagnosticList()` in server/index.mjs: both servers must
// show the same errors at the same places, and `test/api.test.mjs` checks that against each of them.
use crate::state::resolve_project_path;
use regex::{Regex, RegexBuilder};
use serde_json::{json, Value};
use std::{collections::HashMap, sync::OnceLock};

#[derive(Debug, Clone)]
pub struct Diagnostic {
    pub kind: String,
    pub message: String,
    pub hint: Option<String>,
    pub file: Option<String>,
    pub line: Option<u64>,
}

impl Diagnostic {
    pub fn to_json(&self) -> Value {
        let mut value = json!({ "kind": self.kind, "message": self.message, "file": self.file, "line": self.line });
        if let Some(hint) = &self.hint {
            value["hint"] = json!(hint);
        }
        value
    }
}

fn re(pattern: &str) -> Regex {
    RegexBuilder::new(pattern).case_insensitive(true).build().expect("valid diagnostic pattern")
}

pub fn clean_diagnostic(message: &str) -> String {
    static WS: OnceLock<Regex> = OnceLock::new();
    static EXPLANATION: OnceLock<Regex> = OnceLock::new();
    static DOTS: OnceLock<Regex> = OnceLock::new();
    let collapsed = WS.get_or_init(|| Regex::new(r"\s+").unwrap()).replace_all(message, " ");
    let trimmed = EXPLANATION.get_or_init(|| re(r"\s+for explanation\.?$")).replace(&collapsed, "");
    DOTS.get_or_init(|| Regex::new(r"[.。]+$").unwrap()).replace(&trimmed, "").trim().to_string()
}

pub fn diagnostic_hint(message: &str) -> Option<String> {
    static HINTS: OnceLock<Vec<(Regex, &'static str)>> = OnceLock::new();
    let hints = HINTS.get_or_init(|| {
        [
            (r"Undefined control sequence", "未定义的命令：请检查命令拼写（如 \\textbf），或确认导言区已添加对应 \\usepackage（如 amsmath、graphicx、booktabs）"),
            (r"Missing \$ inserted", "缺少数学符号 $：正文里的 _、^ 或数学符号需要放在 $...$ 内；普通下划线请写成 \\_"),
            (r"Misplaced alignment tab character &", "正文中直接出现了 &：普通“和”号请转义为 \\&；若是表格或公式对齐，请检查环境是否闭合"),
            (r"Missing \} inserted|Too many \}'s|Extra \}, or forgotten \$", "花括号 { } 或数学模式 $ 不配对，请检查附近是否有漏写或多写的括号"),
            (r"Runaway argument|File ended while scanning use of", "参数未正常结束：通常是前面某处漏掉了右花括号 } 或 \\end{...}"),
            (r"Environment .+ undefined", "环境未定义：请检查 \\begin{...} 名称拼写，或在导言区加载对应宏包"),
            (r"\\begin\{[^}]+\}.*ended by \\end\{[^}]+\}", "环境首尾不匹配：请让 \\begin{...} 与 \\end{...} 的名称保持一致"),
            (r"Unable to load picture|File `[^']*' not found|Unable to find file|Cannot find image file|找不到引入的文件", "找不到引入的文件或图片：请核对相对路径、扩展名及文件名大小写"),
            (r"Double subscript|Double superscript", "连续上下标：多字符上下标请用花括号括起来，例如 x_{i,j} 或 a^{b^c}"),
            (r"Extra alignment tab has been changed to \\cr", "表格或公式对齐的 & 数量超出了列定义：请核对 tabular 列数（如 {ccc}）或检查上一行是否漏写了换行符 \\\\"),
            (r"Something's wrong--perhaps a missing \\item", "列表环境缺少 \\item：请确认 itemize / enumerate 内至少有一条 \\item 条目"),
            (r"Too many unprocessed floats", "未排版的浮动图表过多：可在导言区加载 placeins 宏包并在章节末尾加 \\FloatBarrier 或 \\clearpage"),
            (r"Font .+ cannot be found|Package fontspec Error", "找不到指定字体：请确认 \\setCJKmainfont / \\setmainfont 中的字体名称已安装在本机"),
            (r"Missing \\begin\{document\}", "缺少 \\begin{document}，或导言区里误写了正文文字：请检查导言区是否有游离内容"),
            (r"Illegal parameter number", "正文中出现了未转义的 #：普通井号请写成 \\#"),
            (r"Option clash for package", "宏包选项冲突：同一个宏包被重复加载了两次且选项不同，请合并为一条 \\usepackage"),
            (r"Cannot determine size of graphic", "无法识别图片尺寸或格式：请确认图片未损坏，或改用 PNG / PDF / JPG 格式"),
        ]
        .into_iter()
        .map(|(pattern, hint)| (re(pattern), hint))
        .collect()
    });
    hints.iter().find(|(pattern, _)| pattern.is_match(message)).map(|(_, hint)| hint.to_string())
}

/// `Reference `eq:x' on page 1 undefined on input line 2.` → a pointer at the \ref that produced it.
fn warning_kind(text: &str) -> Option<String> {
    static REFERENCE: OnceLock<Regex> = OnceLock::new();
    static CITATION: OnceLock<Regex> = OnceLock::new();
    static DUPLICATE: OnceLock<Regex> = OnceLock::new();
    static MISSING: OnceLock<Regex> = OnceLock::new();
    if let Some(c) = REFERENCE.get_or_init(|| Regex::new(r"Reference `([^']*)' .*undefined").unwrap()).captures(text) {
        return Some(format!("引用 \\ref{{{}}} 没有对应的 \\label", &c[1]));
    }
    if let Some(c) = CITATION.get_or_init(|| Regex::new(r"Citation `([^']*)' .*undefined").unwrap()).captures(text) {
        return Some(format!("文献引用 \\cite{{{}}} 在 .bib 中不存在", &c[1]));
    }
    if let Some(c) = DUPLICATE.get_or_init(|| Regex::new(r"Label `([^']*)' multiply defined").unwrap()).captures(text) {
        return Some(format!("标签 {} 被定义了多次", &c[1]));
    }
    if MISSING.get_or_init(|| Regex::new(r"Can't find file|File `([^']*)' not found").unwrap()).is_match(text) {
        return Some("找不到引入的文件".into());
    }
    None
}

/// TeX prints `(` before it starts a file and `)` when the file ends; non-project names are pushed as
/// placeholders so their closing paren does not pop a real file.
struct FileStack<'a> {
    known: &'a [String],
    stack: Vec<Option<String>>,
    innermost: Option<String>,
}

impl<'a> FileStack<'a> {
    fn new(known: &'a [String]) -> Self {
        Self { known, stack: Vec::new(), innermost: None }
    }

    fn feed(&mut self, line: &str) -> Option<String> {
        let bytes = line.as_bytes();
        let mut i = 0;
        while i < bytes.len() {
            match bytes[i] {
                b')' => {
                    self.stack.pop();
                }
                b'(' => {
                    let rest = &line[i + 1..];
                    let end = rest.find(|c: char| c.is_whitespace() || c == '(' || c == ')').unwrap_or(rest.len());
                    let token = &rest[..end];
                    let resolved = resolve_project_path(token, self.known);
                    if resolved.is_some() {
                        i += token.len();
                    }
                    self.stack.push(resolved);
                }
                _ => {}
            }
            i += 1;
        }
        if let Some(found) = self.stack.iter().rev().flatten().next() {
            self.innermost = Some(found.clone());
        }
        self.innermost.clone()
    }
}

pub struct DiagnosticList {
    pub items: Vec<Diagnostic>,
    pub total: usize,
}

/// Returns at most 100 items plus how many there really were, so a cut list can say「另有 N 条未显示」.
pub fn diagnostic_list(output: &str, fallback_file: &str, log_output: &str, known: &[String]) -> DiagnosticList {
    static BIB: OnceLock<Regex> = OnceLock::new();
    static TEX_ERROR: OnceLock<Regex> = OnceLock::new();
    static LINE_REF: OnceLock<Regex> = OnceLock::new();
    static TECTONIC: OnceLock<Regex> = OnceLock::new();
    static ANNOTATION: OnceLock<Regex> = OnceLock::new();
    static ARROW: OnceLock<Regex> = OnceLock::new();
    static INPUT_LINE: OnceLock<Regex> = OnceLock::new();
    let bib = BIB.get_or_init(|| Regex::new(r"^(.*?)---line (\d+) of file ([^\s]+)$").unwrap());
    let tex_error = TEX_ERROR.get_or_init(|| Regex::new(r"^!\s*(.+)").unwrap());
    let line_ref = LINE_REF.get_or_init(|| Regex::new(r"^l\.(\d+)\s*(.*)").unwrap());
    let tectonic = TECTONIC.get_or_init(|| re(r"^\s*(error|warning):\s*(.+)"));
    let annotation = ANNOTATION.get_or_init(|| Regex::new(r"^(.+?):(\d+)(?::\d+)?\s*:?\s*(.*)$").unwrap());
    let arrow = ARROW.get_or_init(|| Regex::new(r"-->\s*([^:\s]+):(\d+)(?::\d+)?").unwrap());
    let input_line = INPUT_LINE.get_or_init(|| Regex::new(r"on input line (\d+)").unwrap());

    let lines: Vec<&str> = output.split('\n').map(|l| l.strip_suffix('\r').unwrap_or(l)).collect();
    let mut stack = FileStack::new(known);
    let mut found: Vec<Diagnostic> = Vec::new();
    let push = |found: &mut Vec<Diagnostic>, kind: &str, message: String, file: Option<String>, line: Option<u64>| {
        let hint = diagnostic_hint(&message);
        found.push(Diagnostic { kind: kind.into(), message, hint, file, line });
    };

    for i in 0..lines.len() {
        let line = lines[i];
        let current_file = stack.feed(line).or_else(|| Some(fallback_file.to_string()));
        if let Some(c) = bib.captures(line) {
            if let Some(bib_file) = resolve_project_path(&c[3], known) {
                let previous = if i > 0 { lines[i - 1].trim() } else { "" };
                let reason = c[1].trim();
                let raw = if !reason.is_empty() { reason } else if !previous.is_empty() { previous } else { "BibTeX 条目语法有误" };
                found.push(Diagnostic {
                    kind: "error".into(),
                    message: clean_diagnostic(raw),
                    hint: Some("请检查该行附近的逗号、花括号闭合或是否有重复的文献 key".into()),
                    file: Some(bib_file),
                    line: c[2].parse().ok(),
                });
                continue;
            }
        }
        if let Some(c) = tex_error.captures(line) {
            let mut line_number = None;
            let mut detail = String::new();
            for next in lines.iter().take((i + 9).min(lines.len())).skip(i + 1) {
                if let Some(m) = line_ref.captures(next) {
                    line_number = m[1].parse().ok();
                    detail = m.get(2).map(|d| d.as_str().trim().to_string()).unwrap_or_default();
                    break;
                }
            }
            let msg = clean_diagnostic(&c[1]);
            let full = if msg.to_lowercase().contains("undefined control sequence") && !detail.is_empty() {
                format!("{msg} ({})", detail.chars().take(40).collect::<String>())
            } else {
                msg
            };
            push(&mut found, "error", full, current_file, line_number);
            continue;
        }
        if let Some(c) = tectonic.captures(line) {
            let kind = c[1].to_lowercase();
            let message = c[2].to_string();
            if kind == "warning" && message.starts_with("accessing absolute path") {
                continue;
            }
            let own = annotation.captures(&message);
            let resolved = own.as_ref().and_then(|o| resolve_project_path(&o[1], known));
            if let (Some(o), Some(file)) = (&own, resolved) {
                let text = o.get(3).map(|m| m.as_str()).filter(|t| !t.is_empty()).unwrap_or(&message);
                push(&mut found, &kind, clean_diagnostic(text), Some(file), o[2].parse().ok());
                continue;
            }
            let following = lines.iter().skip(i + 1).take(4).copied().collect::<Vec<_>>().join(" ");
            let location = arrow.captures(&following);
            let location_file = location.as_ref().and_then(|l| resolve_project_path(&l[1], known));
            let text = own.as_ref().and_then(|o| o.get(3)).map(|m| m.as_str()).filter(|t| !t.is_empty()).unwrap_or(&message);
            let msg = clean_diagnostic(text);
            if location_file.is_some() || own.is_none() {
                let line_no = location.as_ref().and_then(|l| l[2].parse().ok());
                push(&mut found, &kind, msg, location_file.or(current_file), line_no);
            } else {
                // The annotation points inside a package or the engine, where the line number means nothing to the
                // author; keep the message and let the paired `!` error carry the position instead.
                push(&mut found, &kind, msg, current_file, None);
            }
        }
    }

    // Tectonic keeps LaTeX's own warnings in the .log file, where undefined cross-references live.
    if !log_output.is_empty() {
        let mut log_stack = FileStack::new(known);
        for line in log_output.split('\n').map(|l| l.strip_suffix('\r').unwrap_or(l)) {
            let file = log_stack.feed(line).unwrap_or_else(|| fallback_file.to_string());
            if !line.starts_with("LaTeX Warning:") {
                continue;
            }
            let Some(message) = warning_kind(line) else { continue };
            let line_number = input_line.captures(line).and_then(|c| c[1].parse().ok());
            push(&mut found, "warning", message, Some(file), line_number);
        }
    }

    // One mistake must not become two markers; equality ignores the `(token)` tail the parser appends.
    static TAIL: OnceLock<Regex> = OnceLock::new();
    let tail = TAIL.get_or_init(|| Regex::new(r" \([^()]*\)$").unwrap());
    let identity = |item: &Diagnostic, with_line: bool| {
        let line = if with_line { item.line.map(|l| l.to_string()).unwrap_or_else(|| "null".into()) } else { String::new() };
        format!(
            "{}:{}{}{}:{}",
            item.kind,
            item.file.as_deref().unwrap_or("null"),
            if with_line { ":" } else { "" },
            line,
            tail.replace(&item.message, "")
        )
    };
    let located: std::collections::HashSet<String> =
        found.iter().filter(|item| item.line.is_some()).map(|item| identity(item, false)).collect();
    let mut seen: HashMap<String, usize> = HashMap::new();
    let mut kept: Vec<Diagnostic> = Vec::new();
    for item in found {
        if item.message.contains("something bad happened inside XeTeX") || item.message.contains("engine had an unrecoverable error") {
            continue;
        }
        if item.line.is_none() && located.contains(&identity(&item, false)) {
            continue;
        }
        let key = identity(&item, true);
        if let Some(&idx) = seen.get(&key) {
            // Tectonic prints `error: file:4: Undefined control sequence` before `! Undefined control sequence.`:
            // the richer duplicate (with its `(token)` suffix or a hint) wins.
            let richer = item.message.chars().count() > kept[idx].message.chars().count();
            if richer || (item.hint.is_some() && kept[idx].hint.is_none()) {
                let hint = item.hint.clone().or_else(|| kept[idx].hint.clone());
                kept[idx] = Diagnostic { hint, ..item };
            }
            continue;
        }
        seen.insert(key, kept.len());
        kept.push(item);
    }
    let total = kept.len();
    kept.truncate(100);
    DiagnosticList { items: kept, total }
}

/// A snippet compiles in `.latex-tools/build/_snippet`, so its diagnostics are translated back onto the editor:
/// `body_line` is where the body starts in snippet.tex and `from_line` the editor line of that first body line.
pub fn map_snippet(items: Vec<Diagnostic>, editor_file: Option<&str>, from_line: u64, body_line: u64) -> Vec<Diagnostic> {
    let editor = editor_file.unwrap_or("snippet.tex").to_string();
    items
        .into_iter()
        .map(|item| {
            if item.file.as_deref() != Some("snippet.tex") {
                return item;
            }
            if let Some(line) = item.line {
                if line >= body_line {
                    return Diagnostic { file: Some(editor.clone()), line: Some(from_line + (line - body_line)), ..item };
                }
            }
            Diagnostic { file: Some(editor.clone()), line: None, ..item }
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn errors_land_in_the_file_tex_was_reading() {
        let known = vec!["main.tex".to_string(), "sections/a.tex".to_string()];
        let output = "(./main.tex (./sections/a.tex\n! Undefined control sequence.\nl.3 \\foo\n))";
        let list = diagnostic_list(output, "main.tex", "", &known);
        assert_eq!(list.items.len(), 1);
        assert_eq!(list.items[0].file.as_deref(), Some("sections/a.tex"));
        assert_eq!(list.items[0].line, Some(3));
        assert!(list.items[0].message.contains("(\\foo)"));
        assert!(list.items[0].hint.as_deref().unwrap().starts_with("未定义的命令"));
    }

    #[test]
    fn tectonic_warnings_stay_warnings() {
        let known = vec!["main.tex".to_string(), "sections/a.tex".to_string()];
        let output = "warning: sections/a.tex:12: Overfull \\hbox (10.0pt too wide) in paragraph at lines 12--13\nerror: main.tex:4: Undefined control sequence";
        let list = diagnostic_list(output, "main.tex", "", &known);
        assert_eq!(list.items[0].kind, "warning");
        assert_eq!(list.items[0].file.as_deref(), Some("sections/a.tex"));
        assert_eq!(list.items[1].kind, "error");
    }

    #[test]
    fn log_warnings_point_at_the_reference() {
        let known = vec!["main.tex".to_string()];
        let log = "(./main.tex\nLaTeX Warning: Reference `eq:x' on page 1 undefined on input line 2.\n)";
        let list = diagnostic_list("", "main.tex", log, &known);
        assert_eq!(list.items[0].message, "引用 \\ref{eq:x} 没有对应的 \\label");
        assert_eq!(list.items[0].line, Some(2));
    }
}
