import { state } from './core/state.js';
import { commands, mathCategories, MATH_CHINESE_ALIASES, latexSnippetCompletions, ACADEMIC_PACKAGES, TEMPLATE_GALLERY_ITEMS } from './editor/catalog.js';
import { CJK_MATH_PUNCT_MAP, MATH_ENV_SET, RAW_ENV_SET, stripLatexCommentFromLine, findPreambleInsertPos, liveLintDocCache, analyzeLiveLatexIssues, detectEnclosingLatexBlock, pickCommaTokenAtCol, resolveLatexCommandAtPos, stripLatexComments, hasUnclosedEnvironment, formatCjkLatinInProseLine, alignAmpersandBlock, findSectionBlockRange, outlineDocCache, clientHeadingRegex, clientLevelMap, parseBufferOutline } from './editor/latex.js';
import { liveMathEnvNames, extractMathAtCursor, INLINE_DISPLAY_ENVS, inlineMathBlocksCache, scanDisplayMathBlocks, cleanTexForKatex } from './editor/math.js';
import { parseDelimitedTable, looksLikeMarkdownPaste, markdownToLatex, findLatexTableAroundCursor, splitLatexRowCells } from './editor/paste.js';
import { NON_PROSE_CMDS, computeTextStats } from './editor/statistics.js';
import { COMMON_LATEX_COMMANDS, commandPackageMap, levenshteinDistance, findClosestLatexCommand } from './compiler/diagnostics.js';
import shell from './ui/shell.html?raw';
import dialogs from './ui/dialogs.html?raw';
import { replacementPlan, previewChanges } from './search/replace.js';
import { buildLineDiff } from './shared/diff.js';
import './search/replace.css';
import { EditorState, Prec, StateField, StateEffect } from '@codemirror/state';
import { EditorView, keymap, hoverTooltip, Decoration, ViewPlugin, WidgetType } from '@codemirror/view';
import { basicSetup } from 'codemirror';
import { StreamLanguage, syntaxHighlighting, HighlightStyle, foldService } from '@codemirror/language';
import { autocompletion, completionStatus, startCompletion } from '@codemirror/autocomplete';
import { toggleComment } from '@codemirror/commands';
import { gotoLine } from '@codemirror/search';
import { linter, setDiagnostics, lintGutter } from '@codemirror/lint';
import { tags } from '@lezer/highlight';
import './style.css';
import './ui/workspace.css';

// 按需懒加载 pdfjs-dist，让编辑器首屏包体积减少约一半，同时在打开项目后空闲预热。
let pdfJsPromise = null;
function ensurePdfJs() {
  if (!pdfJsPromise) {
    pdfJsPromise = Promise.all([
      import('pdfjs-dist'),
      import('pdfjs-dist/build/pdf.worker.min.mjs?url')
    ]).then(([pdfjs, workerMod]) => {
      pdfjs.GlobalWorkerOptions.workerSrc = workerMod.default;
      return pdfjs;
    }).catch(error => {
      pdfJsPromise = null;
      throw error;
    });
  }
  return pdfJsPromise;
}

// 按需懒加载 KaTeX，让数学公式编辑、\ref 悬停预览与公式构建器都具备零延迟实时排版，且不增加首屏包体积。
let katexPromise = null;
function ensureKatex() {
  if (!katexPromise) {
    katexPromise = Promise.all([
      import('katex'),
      import('katex/dist/katex-swap.min.css')
    ]).then(([mod]) => mod.default || mod).catch(error => {
      katexPromise = null;
      throw error;
    });
  }
  return katexPromise;
}

const KATEX_CACHE_LIMIT = 250;
const katexHtmlCache = new Map();

function getMacrosCacheSignature() {
  const m = state.macros;
  if (!m) return '';
  const keys = Object.keys(m);
  if (!keys.length) return '';
  return keys.map(k => `${k}=${m[k]}`).join(';');
}

async function renderKatexInto(container, rawTex, { displayMode = true, envName = '' } = {}) {
  if (!container) return false;
  const cleaned = cleanTexForKatex(rawTex, envName);
  if (!cleaned) { container.replaceChildren(); return false; }
  const cacheKey = `${displayMode ? 'D' : 'I'}|${envName}|${getMacrosCacheSignature()}|${cleaned}`;
  const cached = katexHtmlCache.get(cacheKey);
  if (cached != null) {
    // O(1) LRU promotion
    katexHtmlCache.delete(cacheKey);
    katexHtmlCache.set(cacheKey, cached);
    container.innerHTML = cached;
    return true;
  }
  try {
    const katex = await ensureKatex();
    const macros = { ...(state.macros || {}) };
    const html = katex.renderToString(cleaned, {
      displayMode,
      throwOnError: false,
      strict: 'ignore',
      trust: false,
      maxExpand: 200,
      errorColor: '#c04436',
      macros
    });
    katexHtmlCache.set(cacheKey, html);
    if (katexHtmlCache.size > KATEX_CACHE_LIMIT) {
      katexHtmlCache.delete(katexHtmlCache.keys().next().value);
    }
    container.innerHTML = html;
    return true;
  } catch {
    return false;
  }
}

// 与服务端 server/index.mjs 同名常量保持一致（见 docs/round-2026-11-12-contract.md §7）。
// 服务端的编译超时按「多久没有输出」计算：首次编译下载字体时一直在输出进度，不会被中途杀掉；
// 单次编译最长 COMPILE_MAX_MS。前端多等 10s 余量，避免服务端还在收尾时前端先断开。
const COMPILE_MAX_MS = 900_000;
const REQUEST_TIMEOUT_MS = 15_000;
const UPLOAD_TIMEOUT_MS = 120_000;

// Last compile's messages per file, so markers survive switching between chapter files.
const fileDiagnostics = new Map();

const latexLanguage = StreamLanguage.define({
  startState: () => ({ math: false }),
  token(stream, mode) {
    if (stream.match(/^%.*$/)) return 'comment';
    if (stream.match(/^\\(?:[A-Za-z@]+|.)/)) return 'keyword';
    if (stream.match(/^[{}\[\]]/)) return 'bracket';
    if (stream.match(/^\${1,2}/)) { mode.math = !mode.math; return 'string'; }
    if (stream.match(/^[&_^]/)) return 'operator';
    if (stream.match(/^\d+(?:\.\d+)?/)) return 'number';
    stream.next();
    return mode.math ? 'string' : null;
  },
  languageData: {
    commentTokens: { line: '%' },
    closeBrackets: { brackets: ['(', '[', '{', '$'] }
  }
});

const chinesePhrases = EditorState.phrases.of({
  Find: '当前文件查找…',
  Replace: '替换为…',
  next: '下一个',
  previous: '上一个',
  all: '全选',
  'match case': '区分大小写',
  regexp: '正则',
  'by word': '整词',
  replace: '替换',
  'replace all': '全部替换',
  close: '关闭',
  'Go to line': '跳转到行号',
  go: '跳转'
});

const editorTheme = EditorView.theme({
  '&': { height: '100%', fontSize: 'var(--editor-font-size, 14px)', backgroundColor: 'var(--editor-bg, #ffffff)', color: 'var(--ink, #172126)' },
  '.cm-scroller': { fontFamily: '"SFMono-Regular", Consolas, "Liberation Mono", monospace', lineHeight: '1.75', overflow: 'auto' },
  '.cm-content': { padding: '22px 18px 64px', caretColor: 'var(--accent, #145b50)' },
  '.cm-gutters': { backgroundColor: 'var(--cm-gutter-bg, #fbfaf6)', borderRight: '1px solid var(--cm-gutter-border, #e7e4dc)', color: 'var(--cm-gutter-fg, #aaa9a1)' },
  '.cm-activeLine, .cm-activeLineGutter': { backgroundColor: 'var(--cm-active-line, #e7f3ee88)' },
  '.cm-cursor': { borderLeftColor: 'var(--accent, #145b50)' },
  '.cm-selectionBackground, &.cm-focused .cm-selectionBackground': { backgroundColor: 'var(--cm-selection, #c9e7db) !important' }
});

const latexColors = HighlightStyle.define([
  { tag: tags.keyword, color: 'var(--cm-keyword, #0f7564)', fontWeight: '600' },
  { tag: tags.comment, color: 'var(--cm-comment, #9c9a91)', fontStyle: 'italic' },
  { tag: tags.string, color: 'var(--cm-string, #a05c39)' },
  { tag: tags.bracket, color: 'var(--cm-bracket, #597e93)' },
  { tag: tags.operator, color: 'var(--cm-operator, #9060a2)' },
  { tag: tags.number, color: 'var(--cm-number, #a05c39)' }
]);

function populateFileDiagnostics(diagnostics = []) {
  fileDiagnostics.clear();
  for (const item of diagnostics) {
    if (!item.file || !item.line) continue;
    const list = fileDiagnostics.get(item.file) || [];
    list.push(item);
    fileDiagnostics.set(item.file, list);
  }
  refreshEditorDiagnostics();
  renderTree();
  renderOpenTabs();
}

let lastLiveLintIssues = [];

function updateLiveLintBadge(issues = []) {
  lastLiveLintIssues = issues;
  const badge = $('#liveLintBadge');
  if (!badge) return;
  if (!state.activeFile || !state.activeFile.endsWith('.tex')) {
    badge.hidden = true;
    return;
  }
  badge.hidden = false;
  const errCount = issues.filter(i => i.severity === 'error').length;
  const warnCount = issues.length - errCount;
  badge.classList.remove('is-ok', 'is-warn', 'is-err');
  if (!issues.length) {
    badge.classList.add('is-ok');
    badge.textContent = '✓ 语法正常';
    badge.title = '实时语法体检通过（0 处问题）';
  } else if (errCount > 0) {
    badge.classList.add('is-err');
    badge.textContent = `✕ ${errCount} 处语法错误${warnCount ? ` · ${warnCount} 建议` : ''}`;
    badge.title = '点击跳转到下一处语法错误（悬停红线可一键修复）';
  } else {
    badge.classList.add('is-warn');
    badge.textContent = `⚠ ${warnCount} 处语法建议`;
    badge.title = '点击跳转到下一处语法建议（悬停黄线可一键修复）';
  }
}

// 0ms client-side real-time LaTeX static checker for top beginner & structural pitfalls (memoized per immutable doc).

// Compile messages are kept per file; also merge unambiguous live pre-compile health warnings + 0ms client lint.
function currentFileDiagnostics() {
  if (!state.activeFile) {
    updateLiveLintBadge([]);
    return [];
  }
  const doc = editor.state.doc;
  if (!doc.lines) {
    updateLiveLintBadge([]);
    return [];
  }
  const out = [];
  const compileLines = new Set();
  const items = fileDiagnostics.get(state.activeFile) || [];
  for (const item of items) {
    const lineNum = Math.max(1, Math.min(item.line || 1, doc.lines));
    compileLines.add(lineNum);
    const row = doc.line(lineNum);
    const message = item.hint ? `${item.message}\n💡 ${item.hint}` : item.message;
    out.push({ from: row.from, to: row.to, severity: item.kind === 'error' ? 'error' : 'warning', message });
  }
  const liveIssues = state.activeFile.endsWith('.tex') ? analyzeLiveLatexIssues(doc, notify) : [];
  for (const li of liveIssues) {
    if (!compileLines.has(li.line)) out.push(li);
  }
  if (state.activeFile.endsWith('.tex') && state.health) {
    const pushHealth = (lineNum, message) => {
      if (!lineNum || lineNum < 1 || lineNum > doc.lines || compileLines.has(lineNum)) return;
      const row = doc.line(lineNum);
      out.push({ from: row.from, to: row.to, severity: 'warning', message: `[预检] ${message}` });
    };
    if (state.health.hasBib) {
      for (const item of state.health.undefinedCites || []) {
        if (item.file === state.activeFile) pushHealth(item.line, `文献 \\cite{${item.key}} 在 .bib 中不存在`);
      }
    }
    for (const item of state.health.undefinedRefs || []) {
      if (item.file === state.activeFile) pushHealth(item.line, `交叉引用 \\ref{${item.key}} 找不到对应的 \\label`);
    }
    for (const item of state.health.missingImages || []) {
      if (item.file === state.activeFile) pushHealth(item.line, `项目中找不到图片 ${item.target}`);
    }
    for (const item of state.health.missingInputs || []) {
      if (item.file === state.activeFile) pushHealth(item.line, `项目中找不到引入文件 ${item.target}`);
    }
    for (const item of state.labels || []) {
      if (item.duplicate && item.file === state.activeFile) pushHealth(item.line, `标签 \\label{${item.key}} 存在重复定义`);
    }
  }
  updateLiveLintBadge(liveIssues);
  return out;
}

function refreshEditorDiagnostics() {
  if (!editor) return;
  editor.dispatch(setDiagnostics(editor.state, currentFileDiagnostics()));
}

async function goToNextDiagnostic() {
  const localItems = (fileDiagnostics.get(state.activeFile) || []).filter(item => item.line).sort((a, b) => a.line - b.line);
  const allLocated = (state.result?.diagnostics || []).filter(item => item.file && item.line && state.files.some(f => f.path === item.file));
  if (!localItems.length && !allLocated.length) {
    notify('当前没有可跳转的编译错误或提示，可先按 ⌘↵ 编译', 'info');
    return;
  }
  if (localItems.length) {
    const cursorLine = editor.state.doc.lineAt(editor.state.selection.main.head).number;
    const nextInFile = localItems.find(item => item.line > cursorLine);
    if (nextInFile) {
      jumpToLine(nextInFile.line);
      notify(`${nextInFile.kind === 'error' ? '错误' : '提示'} · 第 ${nextInFile.line} 行 · ${nextInFile.message}`);
      return;
    }
    const otherFileItem = allLocated.find(item => item.file !== state.activeFile);
    if (otherFileItem) {
      await openFile(otherFileItem.file, otherFileItem.line);
      notify(`${otherFileItem.kind === 'error' ? '错误' : '提示'} · ${otherFileItem.file}:${otherFileItem.line} · ${otherFileItem.message}`);
      return;
    }
    jumpToLine(localItems[0].line);
    notify(`${localItems[0].kind === 'error' ? '错误' : '提示'} · 第 ${localItems[0].line} 行 · ${localItems[0].message}`);
    return;
  }
  const target = allLocated[0];
  await openFile(target.file, target.line);
  notify(`${target.kind === 'error' ? '错误' : '提示'} · ${target.file}:${target.line} · ${target.message}`);
}

async function buildSnippetPreamble(documentText) {
  const beginDocMatch = documentText.match(/\\begin\{document\}/);
  if (beginDocMatch) {
    return documentText.slice(0, beginDocMatch.index).replace(/\\includeonly\{[^}]*\}/g, '');
  }
  if (state.rootFile && state.rootFile !== state.activeFile) {
    try {
      const rootData = await request(`/api/file?path=${encodeURIComponent(state.rootFile)}`);
      const rootBegin = rootData.content.match(/\\begin\{document\}/);
      if (rootBegin) {
        return rootData.content.slice(0, rootBegin.index).replace(/\\includeonly\{[^}]*\}/g, '');
      }
    } catch {}
  }
  return '\\documentclass[UTF8,a4paper,12pt]{ctexart}\n\\usepackage{amsmath,amssymb,graphicx,booktabs}\n';
}

async function compileSelectedText() {
  if (!state.activeFile?.endsWith('.tex')) { notify('请先打开 .tex 文件', 'error'); return; }
  const doc = editor.state.doc;
  const range = editor.state.selection.main;
  let from = range.from;
  let to = range.to;
  let fromLine;
  let toLine;
  let autoLabel = null;
  if (range.empty) {
    const detected = detectEnclosingLatexBlock(doc, range.head);
    if (detected?.inPreamble) {
      notify('光标位于导言区，请移到公式、表格或正文段落内再按 ⌘L', 'info');
      return;
    }
    if (!detected) {
      notify('先将光标放在公式/表格/段落内，或选中片段再按 ⌘L 极速预览', 'info');
      return;
    }
    from = detected.from;
    to = detected.to;
    fromLine = detected.fromLine;
    toLine = detected.toLine;
    autoLabel = detected.label;
  } else {
    fromLine = doc.lineAt(from).number;
    toLine = doc.lineAt(to).number;
  }
  const documentText = doc.toString();
  const body = documentText.slice(from, to);
  if (!body.trim()) { notify('选中的内容为空', 'error'); return; }
  const preamble = (await buildSnippetPreamble(documentText)).trimEnd();
  const source = `${preamble}\n\\pagestyle{empty}\n\\begin{document}\n${body}\n\\end{document}\n`;
  const bodyStart = preamble.split('\n').length + 4;
  showTab('preview');
  if (autoLabel) notify(`⚡ 已自动识别 ${autoLabel}（第 ${fromLine}–${toLine} 行）进行极速预览`, 'info');
  compileSnippet({ source, editorFile: state.activeFile, fromLine, toLine, bodyStart });
}

function toggleCommentKeepingSelection() {
  const range = editor.state.selection.main;
  if (range.empty) {
    toggleComment({ state: editor.state, dispatch: transaction => editor.dispatch(transaction) });
    return;
  }
  // With text selected, comment only the lines that are fully inside the selection.
  const { doc } = editor.state;
  const first = doc.line(doc.lineAt(range.from).number + (range.from > doc.lineAt(range.from).from ? 1 : 0)).from;
  const to = doc.lineAt(range.to).from;
  if (to <= first) {
    toggleComment({ state: editor.state, dispatch: transaction => editor.dispatch(transaction) });
    return;
  }
  const block = doc.sliceString(first, to);
  const lines = block.split('\n');
  const commented = lines.every(line => /^\s*%/.test(line));
  const next = lines.map(line => {
    if (commented) return line.replace(/^(\s*)%/, '$1');
    return line.replace(/^(\s*)/, '$1%');
  }).join('\n');
  editor.dispatch({
    changes: { from: first, to, insert: next },
    selection: { anchor: first, head: first + next.length },
    scrollIntoView: true
  });
}

const chainCompletionCommands = new Set([
  '\\cite{}', '\\citet{}', '\\citep{}', '\\ref{}', '\\eqref{}', '\\autoref{}', '\\pageref{}',
  '\\input{}', '\\include{}', '\\includegraphics{}', '\\begin{}', '\\end{}'
]);

function applyCommandCompletion(view, completion, from, to) {
  if (completion.template) {
    const marker = '▯';
    const pos = completion.template.indexOf(marker);
    const text = completion.template.replace(marker, '');
    const cursor = pos >= 0 ? from + pos : from + text.length;
    view.dispatch({ changes: { from, to, insert: text }, selection: { anchor: cursor }, scrollIntoView: true });
    if (completion.label === '\\fig' || completion.label === '\\subfig') {
      requestAnimationFrame(() => startCompletion(view));
    }
    return;
  }
  const text = completion.applyText || completion.label;
  const bracePos = text.indexOf('{}');
  const cursor = bracePos >= 0 ? from + bracePos + 1 : from + text.length;
  view.dispatch({
    changes: { from, to, insert: text },
    selection: { anchor: cursor },
    scrollIntoView: true
  });
  if (chainCompletionCommands.has(text)) {
    requestAnimationFrame(() => startCompletion(view));
  }
}

function latexCompletions(context) {
  const argMatch = context.matchBefore(/\\(cite[a-zA-Z*]*|ref|eqref|autoref|pageref|cref|Cref|nameref|input|include|includegraphics(?:\[[^\]]*\])?)\{([^}]*)$/);
  if (argMatch) {
    const cmd = argMatch.text.match(/^\\([a-zA-Z]+)/)?.[1] || '';
    const openBraceOffset = argMatch.text.lastIndexOf('{') + 1;
    const contentStart = argMatch.from + openBraceOffset;
    const currentArg = argMatch.text.slice(openBraceOffset);
    const commaOffset = currentArg.lastIndexOf(',');
    const from = commaOffset >= 0 ? contentStart + commaOffset + 1 : contentStart;
    if (cmd.startsWith('cite')) {
      return {
        from,
        options: state.references.map(ref => ({
          label: ref.key,
          type: 'variable',
          detail: ref.title || ref.type,
          info: [
            ref.citeCount > 0 ? `被引 ${ref.citeCount} 次` : '',
            ref.author,
            ref.year,
            ref.file
          ].filter(Boolean).join(' · ')
        })),
        validFor: /^[^,}]*$/
      };
    }
    if (['ref', 'eqref', 'autoref', 'pageref', 'cref', 'Cref', 'nameref'].includes(cmd)) {
      return {
        from,
        options: state.labels.map(item => ({
          label: item.key,
          type: 'variable',
          detail: (item.duplicate ? '⚠️ 重复 · ' : '') + (item.context || item.file)
        })),
        validFor: /^[^,}]*$/
      };
    }
    if (cmd === 'input' || cmd === 'include') {
      const texFiles = state.files.filter(f => f.path.endsWith('.tex') && f.path !== state.activeFile);
      return {
        from,
        options: texFiles.map(f => ({
          label: f.path.replace(/\.tex$/, ''),
          type: 'text',
          detail: f.path
        })),
        validFor: /^[^}]*$/
      };
    }
    if (cmd === 'includegraphics') {
      const images = state.files.filter(f => f.type === 'image');
      return {
        from,
        options: images.map(f => ({
          label: f.path,
          type: 'text',
          detail: '图片'
        })),
        validFor: /^[^}]*$/
      };
    }
  }

  const envMatch = context.matchBefore(/\\(begin|end)\{([a-zA-Z*]*)$/);
  if (envMatch) {
    const isBegin = envMatch.text.startsWith('\\begin{');
    const from = envMatch.from + envMatch.text.indexOf('{') + 1;
    const envs = [
      'equation', 'equation*', 'align', 'align*', 'gather', 'gather*', 'split', 'cases',
      'pmatrix', 'bmatrix', 'vmatrix', 'itemize', 'enumerate', 'figure', 'figure*',
      'table', 'table*', 'tabular', 'abstract', 'theorem', 'lemma', 'definition',
      'corollary', 'proof', 'remark', 'quote', 'verbatim', 'minipage'
    ];
    return {
      from,
      options: envs.map(env => ({
        label: env,
        type: 'keyword',
        detail: isBegin ? '插入环境' : '闭合环境',
        apply: (view, _completion, start, end) => {
          const after = view.state.doc.sliceString(end, end + 1);
          const closeBrace = after === '}' ? '' : '}';
          const closeOffset = after === '}' ? 1 : 0;
          if (isBegin) {
            const isList = env === 'itemize' || env === 'enumerate';
            const inner = isList ? '  \\item ' : '  ';
            const snippet = `${env}${closeBrace}\n${inner}\n\\end{${env}}`;
            const cursor = start + env.length + closeBrace.length + 1 + inner.length;
            view.dispatch({ changes: { from: start, to: end + closeOffset, insert: snippet }, selection: { anchor: cursor }, scrollIntoView: true });
          } else {
            const snippet = `${env}${closeBrace}`;
            view.dispatch({ changes: { from: start, to: end + closeOffset, insert: snippet }, selection: { anchor: start + snippet.length }, scrollIntoView: true });
          }
        }
      })),
      validFor: /^[a-zA-Z*]*$/
    };
  }

  const word = context.matchBefore(/\\[A-Za-z]*/);
  if (!word || (word.from === word.to && !context.explicit)) return null;
  return {
    from: word.from,
    options: [
      ...latexSnippetCompletions.map(item => ({
        label: item.label,
        type: 'snippet',
        detail: `模板 · ${item.detail}`,
        template: item.template,
        boost: 1,
        apply: (view, completion, from, to) => applyCommandCompletion(view, completion, from, to)
      })),
      ...commands.map(command => ({
        label: command,
        type: 'keyword',
        apply: (view, completion, from, to) => applyCommandCompletion(view, completion, from, to)
      }))
    ],
    validFor: /^\\[A-Za-z]*$/
  };
}

function smartLatexEnter(view) {
  if (completionStatus(view.state) === 'active') return false;
  if (!state.activeFile?.endsWith('.tex')) return false;
  const { selection, doc } = view.state;
  if (selection.ranges.length !== 1 || !selection.main.empty) return false;
  const pos = selection.main.head;
  const line = doc.lineAt(pos);
  const col = pos - line.from;
  const before = line.text.slice(0, col);
  const after = line.text.slice(col);
  if (after.trim() !== '') return false;

  const beginMatch = before.match(/^(\s*)\\begin\{([A-Za-z*]+)\}(?:\[[^\]]*\]|\{[^{}]*\})*\s*$/);
  if (beginMatch && beginMatch[2] !== 'document' && hasUnclosedEnvironment(doc, beginMatch[2])) {
    const indent = beginMatch[1];
    const env = beginMatch[2];
    const isList = env === 'itemize' || env === 'enumerate' || env === 'description';
    const inner = isList ? `${indent}  \\item ` : `${indent}  `;
    const insert = `\n${inner}\n${indent}\\end{${env}}`;
    view.dispatch({
      changes: { from: pos, to: pos, insert },
      selection: { anchor: pos + 1 + inner.length },
      scrollIntoView: true
    });
    return true;
  }

  const emptyItemMatch = before.match(/^(\s*)\\item\s*$/);
  if (emptyItemMatch) {
    const indent = emptyItemMatch[1];
    view.dispatch({
      changes: { from: line.from, to: pos, insert: indent },
      selection: { anchor: line.from + indent.length },
      scrollIntoView: true
    });
    return true;
  }

  const itemMatch = before.match(/^(\s*)\\item\s+\S/);
  if (itemMatch && !before.includes('\\end{')) {
    const insert = `\n${itemMatch[1]}\\item `;
    view.dispatch({
      changes: { from: pos, to: pos, insert },
      selection: { anchor: pos + insert.length },
      scrollIntoView: true
    });
    return true;
  }

  return false;
}

function smartLatexTab(view) {
  if (completionStatus(view.state) === 'active') return false;
  if (!state.activeFile?.endsWith('.tex')) return false;
  const { selection, doc } = view.state;
  if (selection.ranges.length !== 1 || !selection.main.empty) return false;
  const pos = selection.main.head;
  const line = doc.lineAt(pos);
  const col = pos - line.from;
  if (col === 0 || /^\s+$/.test(line.text.slice(0, col))) return false;
  const rest = line.text.slice(col, col + 24);
  if (rest.startsWith('}{')) {
    view.dispatch({ selection: { anchor: pos + 2 }, scrollIntoView: true });
    return true;
  }
  if (rest.startsWith('}_{') || rest.startsWith('}^{')) {
    view.dispatch({ selection: { anchor: pos + 3 }, scrollIntoView: true });
    return true;
  }
  if (/^[}\]\)$]/.test(rest)) {
    view.dispatch({ selection: { anchor: pos + 1 }, scrollIntoView: true });
    return true;
  }
  return false;
}

function resolveProjectIncludeTarget(rawTarget) {
  const cleaned = (rawTarget || '').trim().replace(/\\/g, '/').replace(/^\.\//, '');
  if (!cleaned) return null;
  const candidates = [cleaned, `${cleaned}.tex`];
  if (state.activeFile?.includes('/')) {
    const baseDir = state.activeFile.split('/').slice(0, -1).join('/');
    candidates.push(`${baseDir}/${cleaned}`, `${baseDir}/${cleaned}.tex`);
  }
  for (const cand of candidates) {
    const found = state.files.find(f => f.path === cand && f.type === 'text');
    if (found) return found.path;
  }
  return null;
}

const foldHeadingLevels = { part: 0, chapter: 1, section: 2, subsection: 3, subsubsection: 4 };

const latexFoldService = foldService.of((editorState, lineStart) => {
  if (!state.activeFile?.endsWith('.tex')) return null;
  const doc = editorState.doc;
  const line = doc.lineAt(lineStart);
  const clean = line.text.replace(/(?<!\\)%.*/, '');

  const beginMatch = clean.match(/\\begin\{([A-Za-z*]+)\}/);
  if (beginMatch && beginMatch[1] !== 'document') {
    const envName = beginMatch[1];
    const esc = envName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const tokenRe = new RegExp(`\\\\(begin|end)\\{${esc}\\}`, 'g');
    let depth = 0;
    const limit = Math.min(doc.lines, line.number + 800);
    for (let ln = line.number; ln <= limit; ln++) {
      const text = doc.line(ln).text.replace(/(?<!\\)%.*/, '');
      for (const m of text.matchAll(tokenRe)) {
        depth += m[1] === 'begin' ? 1 : -1;
        if (depth === 0) {
          return ln > line.number ? { from: line.to, to: doc.line(ln).to } : null;
        }
      }
    }
    return null;
  }

  const headMatch = clean.match(/^\s*\\(part|chapter|section|subsection|subsubsection)\*?\{/);
  if (headMatch) {
    const level = foldHeadingLevels[headMatch[1]];
    let endLine = line.number;
    const limit = Math.min(doc.lines, line.number + 1500);
    for (let ln = line.number + 1; ln <= limit; ln++) {
      const text = doc.line(ln).text.replace(/(?<!\\)%.*/, '');
      if (/^\s*\\end\{document\}/.test(text)) break;
      const nextHead = text.match(/^\s*\\(part|chapter|section|subsection|subsubsection)\*?\{/);
      if (nextHead && foldHeadingLevels[nextHead[1]] <= level) break;
      endLine = ln;
    }
    while (endLine > line.number && !doc.line(endLine).text.trim()) endLine--;
    return endLine > line.number ? { from: line.to, to: doc.line(endLine).to } : null;
  }
  return null;
});

const matchingEnvMark = Decoration.mark({ class: 'cm-matching-env' });
const unmatchedEnvMark = Decoration.mark({ class: 'cm-unmatched-env' });

function computeMatchingEnvDecorations(view) {
  if (!state.activeFile?.endsWith('.tex')) return Decoration.none;
  const { doc, selection } = view.state;
  if (selection.ranges.length !== 1 || !selection.main.empty) return Decoration.none;
  const pos = selection.main.head;
  const line = doc.lineAt(pos);
  const col = pos - line.from;
  const clean = line.text.replace(/(?<!\\)%.*/, '');
  if (col > clean.length) return Decoration.none;
  let hit = null;
  for (const m of clean.matchAll(/\\(begin|end)\{([A-Za-z*]+)\}/g)) {
    const start = m.index || 0;
    const end = start + m[0].length;
    if (col >= start && col <= end) {
      hit = { kind: m[1], env: m[2], from: line.from + start, to: line.from + end };
      break;
    }
  }
  if (!hit || hit.env === 'document') return Decoration.none;

  const esc = hit.env.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const tokenRe = new RegExp(`\\\\(begin|end)\\{${esc}\\}`, 'g');
  let depth = 0;
  let partner = null;
  if (hit.kind === 'begin') {
    const limit = Math.min(doc.lines, line.number + 400);
    for (let ln = line.number; ln <= limit && !partner; ln++) {
      const l = doc.line(ln);
      const t = l.text.replace(/(?<!\\)%.*/, '');
      for (const m of t.matchAll(tokenRe)) {
        const s = l.from + (m.index || 0);
        if (ln === line.number && s < hit.from) continue;
        depth += m[1] === 'begin' ? 1 : -1;
        if (depth === 0) { partner = { from: s, to: s + m[0].length }; break; }
      }
    }
  } else {
    const limit = Math.max(1, line.number - 400);
    for (let ln = line.number; ln >= limit && !partner; ln--) {
      const l = doc.line(ln);
      const t = l.text.replace(/(?<!\\)%.*/, '');
      const matches = [...t.matchAll(tokenRe)];
      for (let i = matches.length - 1; i >= 0; i--) {
        const m = matches[i];
        const s = l.from + (m.index || 0);
        if (ln === line.number && s > hit.from) continue;
        depth += m[1] === 'end' ? 1 : -1;
        if (depth === 0) { partner = { from: s, to: s + m[0].length }; break; }
      }
    }
  }
  if (partner) {
    const ranges = [hit, partner].sort((a, b) => a.from - b.from).map(r => matchingEnvMark.range(r.from, r.to));
    return Decoration.set(ranges);
  }
  return Decoration.set([unmatchedEnvMark.range(hit.from, hit.to)]);
}

const matchingEnvPlugin = ViewPlugin.fromClass(class {
  constructor(view) { this.decorations = computeMatchingEnvDecorations(view); }
  update(update) {
    if (update.selectionSet || update.docChanged) {
      this.decorations = computeMatchingEnvDecorations(update.view);
    }
  }
}, { decorations: v => v.decorations });

function buildHoverCard({ badge, badgeClass = '', title, meta, snippet, mathTex = '', imageSrc, actions = [] }) {
  const dom = document.createElement('div');
  dom.className = 'yantai-hover-card';
  if (badge) {
    const top = document.createElement('div');
    top.className = 'hover-card-badge' + (badgeClass ? ` ${badgeClass}` : '');
    top.textContent = badge;
    dom.append(top);
  }
  if (title) {
    const heading = document.createElement('div');
    heading.className = 'hover-card-title';
    heading.textContent = title;
    dom.append(heading);
  }
  if (meta) {
    const metaEl = document.createElement('div');
    metaEl.className = 'hover-card-meta';
    metaEl.textContent = meta;
    dom.append(metaEl);
  }
  if (imageSrc) {
    const img = document.createElement('img');
    img.className = 'hover-card-img';
    img.src = imageSrc;
    img.alt = title || '图片预览';
    dom.append(img);
  }
  if (mathTex) {
    const mathBox = document.createElement('div');
    mathBox.className = 'hover-card-math';
    mathBox.textContent = mathTex;
    dom.append(mathBox);
    void renderKatexInto(mathBox, mathTex, { displayMode: true });
  } else if (snippet) {
    const pre = document.createElement('pre');
    pre.className = 'hover-card-snippet';
    pre.textContent = snippet;
    dom.append(pre);
  }
  if (actions.length) {
    const bar = document.createElement('div');
    bar.className = 'hover-card-actions';
    for (const act of actions) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'hover-card-btn';
      btn.textContent = act.label;
      btn.addEventListener('mousedown', e => e.preventDefault());
      btn.addEventListener('click', () => act.run());
      bar.append(btn);
    }
    dom.append(bar);
  }
  return dom;
}

const latexHoverTooltip = hoverTooltip((view, pos) => {
  if (!state.projectRoot || !state.activeFile?.endsWith('.tex')) return null;
  const resolved = resolveLatexCommandAtPos(view.state.doc, pos);
  if (!resolved || !resolved.target) return null;

  if (resolved.kind === 'cite') {
    const entry = state.references.find(ref => ref.key === resolved.target);
    return {
      pos: resolved.from,
      end: resolved.to,
      above: true,
      create() {
        if (entry) {
          return {
            dom: buildHoverCard({
              badge: `@${entry.type || 'bib'} · 被引 ${entry.citeCount || 0} 次`,
              title: entry.title || entry.key,
              meta: [entry.author, entry.venue, entry.year, entry.file ? `${entry.file}:${entry.line || 1}` : ''].filter(Boolean).join(' · '),
              actions: [
                ...(entry.file ? [{ label: '跳转定义 ↗', run: () => openFile(entry.file, entry.line || 1) }] : []),
                { label: '✎ 全篇重命名', run: () => openSymbolRenameModal('cite', entry.key) }
              ]
            })
          };
        }
        return {
          dom: buildHoverCard({
            badge: '未找到文献条目',
            badgeClass: 'warn',
            title: resolved.target,
            meta: '尚未在项目 .bib 文件中定义该文献 key',
            actions: [{ label: '＋ 立即添加此文献', run: () => openQuickBibImport(resolved.target) }]
          })
        };
      }
    };
  }

  if (resolved.kind === 'ref') {
    const entry = state.labels.find(item => item.key === resolved.target);
    const localLoc = !entry ? findLabelInBufferOrState(resolved.target) : null;
    return {
      pos: resolved.from,
      end: resolved.to,
      above: true,
      create() {
        if (entry) {
          return {
            dom: buildHoverCard({
              badge: (entry.duplicate ? '⚠️ 重复标签 · ' : '') + `交叉引用 · 被引 ${entry.refCount || 0} 次`,
              badgeClass: entry.duplicate ? 'warn' : '',
              title: `\\label{${entry.key}}`,
              meta: [entry.context, `${entry.file}:${entry.line || 1}`].filter(Boolean).join(' · '),
              mathTex: entry.mathTex || '',
              snippet: entry.snippet || '',
              actions: [
                { label: '跳转定义 ↗', run: () => openFile(entry.file, entry.line || 1) },
                { label: '✎ 全篇重命名', run: () => openSymbolRenameModal('label', entry.key) }
              ]
            })
          };
        }
        if (localLoc) {
          return {
            dom: buildHoverCard({
              badge: '当前文件标签',
              title: `\\label{${resolved.target}}`,
              meta: `${localLoc.file}:${localLoc.line}`,
              actions: [
                { label: '跳转定义 ↗', run: () => openFile(localLoc.file, localLoc.line) },
                { label: '✎ 全篇重命名', run: () => openSymbolRenameModal('label', resolved.target) }
              ]
            })
          };
        }
        return {
          dom: buildHoverCard({
            badge: '未定义标签',
            badgeClass: 'warn',
            title: `\\label{${resolved.target}}`,
            meta: '项目中尚未找到该 \\label 定义'
          })
        };
      }
    };
  }

  if (resolved.kind === 'label') {
    const entry = state.labels.find(item => item.key === resolved.target);
    const refs = entry?.refCount || 0;
    return {
      pos: resolved.from,
      end: resolved.to,
      above: true,
      create() {
        return {
          dom: buildHoverCard({
            badge: entry?.duplicate ? '⚠️ 重复定义标签' : (refs > 0 ? `已被引用 ${refs} 次` : '尚未被引用'),
            badgeClass: entry?.duplicate ? 'warn' : '',
            title: resolved.target,
            mathTex: entry?.mathTex || '',
            meta: '按住 ⌘ 单击反查全篇引用，或按 F2 全篇同步重命名',
            actions: [
              { label: '🔍 查找全篇引用', run: () => openSearchWithQuery(resolved.target) },
              { label: '✎ 全篇重命名 (F2)', run: () => openSymbolRenameModal('label', resolved.target) }
            ]
          })
        };
      }
    };
  }

  if (resolved.kind === 'image') {
    const exts = ['', '.png', '.jpg', '.jpeg', '.pdf', '.svg', '.eps'];
    const found = state.files.find(f => f.type === 'image' && exts.some(ext => f.path === `${resolved.target}${ext}`));
    return {
      pos: resolved.from,
      end: resolved.to,
      above: true,
      create() {
        if (found) {
          const canThumb = /\.(png|jpe?g|svg)$/i.test(found.path);
          return {
            dom: buildHoverCard({
              badge: '项目图片',
              title: found.path,
              imageSrc: canThumb ? `/api/asset?path=${encodeURIComponent(found.path)}` : '',
              meta: canThumb ? '' : '矢量/PDF 图片（编译后显示在右侧预览中）',
              actions: [{
                label: '在插入面板查看 ↗',
                run: () => {
                  if (state.focusMode) toggleFocusMode(false);
                  showTab('insert');
                  $('#imageSelect').value = found.path;
                  updateImageThumb();
                }
              }]
            })
          };
        }
        return {
          dom: buildHoverCard({
            badge: '找不到图片',
            badgeClass: 'warn',
            title: resolved.target,
            meta: '请确认图片已导入项目且路径拼写正确'
          })
        };
      }
    };
  }

  if (resolved.kind === 'include') {
    const targetPath = resolveProjectIncludeTarget(resolved.target);
    return {
      pos: resolved.from,
      end: resolved.to,
      above: true,
      create() {
        if (targetPath) {
          const words = state.wordCounts[targetPath]?.total;
          const headings = state.projectOutline.filter(h => h.file === targetPath).slice(0, 4).map(h => `§ ${h.title}`);
          return {
            dom: buildHoverCard({
              badge: `章节文件${words != null ? ` · ${words.toLocaleString()} 字` : ''}`,
              title: targetPath,
              snippet: headings.join('\n'),
              actions: [{ label: '打开章节 ↗', run: () => openFile(targetPath) }]
            })
          };
        }
        const suggested = resolved.target.endsWith('.tex') ? resolved.target : `${resolved.target}.tex`;
        return {
          dom: buildHoverCard({
            badge: '文件不存在',
            badgeClass: 'warn',
            title: suggested,
            meta: '项目中还没有这个章节文件',
            actions: [{
              label: '＋ 立即创建',
              run: async () => {
                try {
                  const created = await send('/api/file', 'POST', { path: suggested, content: '' });
                  state.files = (await request('/api/tree')).files;
                  renderTree(); renderRootPicker();
                  await openFile(created.path);
                  notify(`已创建并打开 ${created.path}`, 'success');
                } catch (error) { notify(error.message, 'error'); }
              }
            }]
          })
        };
      }
    };
  }

  return null;
}, { hoverTime: 260 });

const wrapPairs = { '$': '$', '{': '}', '(': ')', '[': ']' };
const smartSelectionWrap = EditorView.inputHandler.of((view, from, to, text) => {
  if (!state.activeFile?.endsWith('.tex') || view.composing) return false;
  if (from >= to || text.length !== 1 || !Object.hasOwn(wrapPairs, text)) return false;
  const close = wrapPairs[text];
  const selected = view.state.doc.sliceString(from, to);
  view.dispatch({
    changes: { from, to, insert: `${text}${selected}${close}` },
    selection: { anchor: from + 1, head: from + 1 + selected.length },
    scrollIntoView: true
  });
  return true;
});

function findLabelInBufferOrState(labelKey) {
  if (!labelKey) return null;
  if (state.activeFile?.endsWith('.tex')) {
    const lines = editor.state.doc.toString().split('\n');
    const escaped = labelKey.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`\\\\label\\{\\s*${escaped}\\s*\\}`);
    for (let i = 0; i < lines.length; i++) {
      const clean = lines[i].replace(/(?<!\\)%.*/, '');
      if (re.test(clean)) return { file: state.activeFile, line: i + 1 };
    }
  }
  const hit = state.labels.find(item => item.key === labelKey && item.file);
  return hit ? { file: hit.file, line: hit.line || 1 } : null;
}

async function handleCmdClickInEditor(event, view) {
  if (!(event.metaKey || event.ctrlKey) || event.shiftKey || event.altKey || event.button !== 0 || event.detail !== 1) {
    return false;
  }
  const pos = view.posAtCoords({ x: event.clientX, y: event.clientY });
  if (pos == null) return false;
  const resolved = resolveLatexCommandAtPos(view.state.doc, pos);
  if (!resolved || !resolved.target) return false;

  event.preventDefault();
  if (resolved.kind === 'include') {
    const targetPath = resolveProjectIncludeTarget(resolved.target);
    if (targetPath) {
      await openFile(targetPath);
      notify(`已跳转至 ${targetPath}`);
    } else if (state.projectRoot) {
      const suggested = resolved.target.endsWith('.tex') ? resolved.target : `${resolved.target}.tex`;
      showModal({
        title: '创建引入的章节文件',
        description: `项目中尚未找到 ${suggested}，是否立即创建该文件？`,
        value: suggested,
        placeholder: 'sections/intro.tex',
        submit: '创建并打开',
        action: async value => {
          try {
            const created = await send('/api/file', 'POST', { path: value.trim(), content: '' });
            state.files = (await request('/api/tree')).files;
            renderTree(); renderRootPicker();
            await openFile(created.path);
            notify(`已创建并打开 ${created.path}`, 'success');
          } catch (error) { notify(error.message, 'error'); }
        }
      });
    }
    return true;
  }

  if (resolved.kind === 'bibfile') {
    const cand = resolved.target.endsWith('.bib') ? resolved.target : `${resolved.target}.bib`;
    const found = state.files.find(f => f.path === cand || f.path.endsWith(`/${cand}`));
    if (found) {
      await openFile(found.path);
      notify(`已打开文献库 ${found.path}`);
    } else {
      notify(`未找到文献库文件 ${cand}`, 'info');
    }
    return true;
  }

  if (resolved.kind === 'cite') {
    const entry = state.references.find(ref => ref.key === resolved.target);
    if (entry?.file) {
      await openFile(entry.file, entry.line || 1);
      notify(`已定位文献 ${entry.key} (${entry.file}:${entry.line || 1})`);
    } else {
      if (state.focusMode) toggleFocusMode(false);
      showTab('references');
      $('#referenceSearch').value = resolved.target;
      state.refQuery = resolved.target;
      renderReferences();
      notify(`未在 .bib 中找到条目 ${resolved.target}，已打开引用面板`, 'info');
    }
    return true;
  }

  if (resolved.kind === 'ref') {
    const loc = findLabelInBufferOrState(resolved.target);
    if (loc) {
      await openFile(loc.file, loc.line);
      notify(`已定位 \\label{${resolved.target}} (${loc.file}:${loc.line})`);
    } else {
      notify(`未找到 \\label{${resolved.target}} 的定义位置`, 'info');
    }
    return true;
  }

  if (resolved.kind === 'label') {
    openSearchWithQuery(resolved.target);
    return true;
  }

  if (resolved.kind === 'image') {
    const exts = ['', '.png', '.jpg', '.jpeg', '.pdf', '.svg', '.eps'];
    const found = state.files.find(f => f.type === 'image' && exts.some(ext => f.path === `${resolved.target}${ext}`));
    if (found) {
      if (state.focusMode) toggleFocusMode(false);
      showTab('insert');
      $('#imageSelect').value = found.path;
      updateImageThumb();
      notify(`已预览图片 ${found.path}`);
    } else {
      notify(`未在项目中找到图片 ${resolved.target}`, 'info');
    }
    return true;
  }
  return false;
}

let outlineTimer = null;
let autoSaveTimer = null;
let lastOutlineCursorLine = -1;
let outlineHighlightFrame = 0;
let outlineRenderFrame = 0;

// 编辑后需要跑全量正则的活（大纲解析、全篇字数）统一走这个防抖；输入事件本身一律不跑正则。
// 每步单独兜底：任何一步抛异常都不能连锁吞掉后面的字数刷新、自动保存和自动编译。
function runDeferredEditorUpdates() {
  try { updateOutline(); } catch (error) { console.warn('[砚台] 大纲刷新失败', error); }
  try { renderWordCount(); } catch (error) { console.warn('[砚台] 字数统计刷新失败', error); }
}

function scheduleEditorUpdates() {
  clearTimeout(outlineTimer);
  outlineTimer = setTimeout(runDeferredEditorUpdates, 120);
  scheduleAutoSave();
}

function scheduleAutoSave() {
  clearTimeout(autoSaveTimer);
  if (!state.autoSave || !state.dirty || !state.activeFile) return;
  autoSaveTimer = setTimeout(async () => {
    // Compiling reads from disk. Resume the save when the compiler releases its slot.
    if (state.compiling || !state.autoSave || !state.dirty) return;
    const saved = await saveFile({ silent: true });
    if (saved && state.autoCompile) scheduleAutoBuild();
  }, 1500);
}

const refreshInlineMathEffect = StateEffect.define();

class InlineMathCardWidget extends WidgetType {
  constructor(tex, envName, editPos) {
    super();
    this.tex = tex;
    this.envName = envName;
    this.editPos = editPos;
  }
  eq(other) {
    return other.tex === this.tex && other.envName === this.envName && other.editPos === this.editPos;
  }
  toDOM(view) {
    const wrap = document.createElement('div');
    wrap.className = 'cm-inline-math-card';
    wrap.title = '点击进入公式源码编辑（光标离开后自动渲染）';
    const badge = document.createElement('span');
    badge.className = 'cm-inline-math-badge';
    badge.textContent = `∑ ${this.envName || '公式'}`;
    const body = document.createElement('div');
    body.className = 'cm-inline-math-body';
    const hint = document.createElement('span');
    hint.className = 'cm-inline-math-edit';
    hint.textContent = '✎ 编辑';
    wrap.append(badge, body, hint);
    renderKatexInto(body, this.tex, { displayMode: true, envName: this.envName }).catch(() => {});
    wrap.addEventListener('mousedown', event => {
      event.preventDefault();
      const pos = Math.min(this.editPos, view.state.doc.length);
      view.dispatch({ selection: { anchor: pos }, scrollIntoView: true });
      view.focus();
    });
    return wrap;
  }
  ignoreEvent() { return true; }
}

function buildInlineMathState(cmState, prev) {
  if (!state.inlineMathCards || !state.activeFile?.endsWith('.tex')) {
    if (prev && prev.activeKey === 'OFF') return prev;
    return { doc: cmState.doc, activeKey: 'OFF', decorations: Decoration.none };
  }
  const blocks = scanDisplayMathBlocks(cmState.doc);
  const sel = cmState.selection.main;
  let activeKey = '';
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i];
    if (sel.from <= b.endPos && sel.to >= b.startFrom) activeKey += `${i},`;
  }
  // Fast-path: if doc didn't change and cursor didn't enter/leave any math block, reuse exact DecorationSet (0 alloc, 0 DOM diff!)
  if (prev && prev.doc === cmState.doc && prev.activeKey === activeKey) {
    return prev;
  }
  const ranges = [];
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i];
    if (sel.from <= b.endPos && sel.to >= b.startFrom) continue;
    ranges.push(Decoration.widget({
      widget: new InlineMathCardWidget(b.inner, b.envName, b.editPos),
      block: true,
      side: 1
    }).range(b.lineEnd));
  }
  return { doc: cmState.doc, activeKey, decorations: Decoration.set(ranges, true) };
}

const inlineMathWidgetField = StateField.define({
  create(cmState) { return buildInlineMathState(cmState, null); },
  update(value, tr) {
    if (tr.effects.some(e => e.is(refreshInlineMathEffect))) {
      return buildInlineMathState(tr.state, null);
    }
    if (tr.docChanged || tr.selection) {
      return buildInlineMathState(tr.state, value);
    }
    return value;
  },
  provide: f => EditorView.decorations.from(f, v => v.decorations)
});

const extensions = [
  Prec.high(keymap.of([
    { key: 'Enter', run: smartLatexEnter },
    { key: 'Tab', run: smartLatexTab },
    {
      key: 'Mod-s',
      run: () => {
        saveFile().then(ok => {
          if (ok && state.autoCompile) scheduleAutoBuild();
        });
        return true;
      }
    },
    { key: 'Mod-Enter', run: () => { compile(); return true; } },
    { key: 'Mod-l', run: () => { compileSelectedText(); return true; } },
    { key: 'Mod-j', run: () => { syncCursorToPdf(); return true; } },
    { key: 'Mod-p', run: () => { openQuickSwitcher(); return true; } },
    { key: 'Mod-k', run: () => { openQuickSwitcher('>'); return true; } },
    { key: 'Mod-Alt-ArrowLeft', run: () => { cycleOpenTab(-1); return true; } },
    { key: 'Mod-Alt-ArrowRight', run: () => { cycleOpenTab(1); return true; } },
    { key: 'Mod-Shift-e', run: () => { goToNextDiagnostic(); return true; } },
    { key: 'Mod-Shift-i', run: () => { beautifyLatexDocument(); return true; } },
    { key: 'F2', run: () => { triggerRenameAtCursor(); return true; } },
    { key: 'Mod-\\', run: () => { toggleSidebar(); return true; } },
    { key: 'Mod-Shift-\\', run: () => { toggleFocusMode(); return true; } },
    { key: 'Mod-Shift-/', run: () => { toggleShortcutsModal(); return true; } },
    { key: 'Mod-b', run: () => { quickSnippet('bold'); return true; } },
    { key: 'Mod-i', run: () => { quickSnippet('italic'); return true; } },
    { key: 'Mod-m', run: () => { quickSnippet('inlineMath'); return true; } },
    { key: 'Mod-/', run: () => { toggleCommentKeepingSelection(); return true; } }
  ])),
  basicSetup,
  chinesePhrases,
  latexLanguage,
  syntaxHighlighting(latexColors),
  editorTheme,
  EditorView.lineWrapping,
  latexFoldService,
  matchingEnvPlugin,
  inlineMathWidgetField,
  latexHoverTooltip,
  smartSelectionWrap,
  autocompletion({ override: [latexCompletions] }),
  linter(() => currentFileDiagnostics(), { delay: 400 }),
  lintGutter(),
  EditorView.domEventHandlers({
    click(event, view) {
      if (!event.metaKey && !event.ctrlKey) return false;
      void handleCmdClickInEditor(event, view);
      return false;
    },
    dblclick(event, view) {
      // Plain double-click keeps CodeMirror's default word selection; ⌘ double-click compiles it.
      if (!event.metaKey && !event.ctrlKey) return false;
      const pos = view.posAtCoords({ x: event.clientX, y: event.clientY });
      if (pos == null) return false;
      if (resolveLatexCommandAtPos(view.state.doc, pos)) return false;
      const line = view.state.doc.lineAt(pos);
      view.dispatch({ selection: { anchor: line.from, head: line.to } });
      compileSelectedText();
      event.preventDefault();
      return true;
    },
    paste(event, view) {
      if (!state.projectRoot || !state.activeFile?.endsWith('.tex')) return false;
      const items = Array.from(event.clipboardData?.items || []);
      const imageItem = items.find(item => item.type.startsWith('image/'));
      if (imageItem) {
        const file = imageItem.getAsFile();
        if (!file) return false;
        event.preventDefault();
        const ext = file.type.split('/')[1]?.replace('jpeg', 'jpg') || 'png';
        const namedFile = new File([file], `paste-${Date.now()}.${ext}`, { type: file.type });
        importPastedImage(namedFile);
        return true;
      }
      const plain = event.clipboardData?.getData('text/plain') || '';
      const trimmed = plain.trim();
      const beforeFrom = view.state.selection.main.from;
      const fileAtPaste = state.activeFile;
      const schedulePasteAssist = callback => {
        requestAnimationFrame(() => {
          if (state.activeFile !== fileAtPaste) return;
          const afterTo = editor.state.selection.main.head;
          if (afterTo > beforeFrom) callback(beforeFrom, afterTo);
        });
      };
      if ((plain.includes('\t') && plain.includes('\n')) || (/^\s*\|.+\|\s*$/m.test(plain) && /^\s*\|?(?:\s*:?-+:?\s*\|)+\s*:?-+:?\s*\|?\s*$/m.test(plain))) {
        const parsed = parseDelimitedTable(plain);
        if (parsed && parsed.rowCount >= 2 && parsed.colCount >= 2) {
          schedulePasteAssist((from, to) => showPastedTableOffer(parsed, from, to));
          return false;
        }
      }
      if (/^@[a-zA-Z]+\s*\{[^,\s}]+\s*,/.test(trimmed) && trimmed.includes('}')) {
        schedulePasteAssist((from, to) => showSmartPasteOffer({ kind: 'bibtex', raw: trimmed, from, to }));
        return false;
      }
      if (trimmed.length <= 240 && !trimmed.includes('\n') && (
        /^(?:https?:\/\/(?:dx\.)?doi\.org\/|doi:\s*)?10\.\d{4,9}\/[-._;()/:A-Za-z0-9]+$/i.test(trimmed)
        || /^(?:https?:\/\/arxiv\.org\/(?:abs|pdf)\/|arxiv:\s*)(\d{4}\.\d{4,5}(?:v\d+)?)$/i.test(trimmed)
      )) {
        schedulePasteAssist((from, to) => showSmartPasteOffer({ kind: 'identifier', raw: trimmed, from, to }));
        return false;
      }
      if (looksLikeMarkdownPaste(plain)) {
        schedulePasteAssist((from, to) => showSmartPasteOffer({ kind: 'markdown', raw: plain, from, to }));
      }
      return false;
    },
    drop(event) {
      if (!state.projectRoot || !state.activeFile?.endsWith('.tex')) return false;
      const files = Array.from(event.dataTransfer?.files || []);
      if (!files.length) return false;
      const imageFile = files.find(file => /\.(png|jpe?g|pdf|eps|svg)$/i.test(file.name));
      // 拖进来的是别的文件（比如 .zip）：也要吃掉默认行为，否则浏览器会往光标处插一段文件路径文本
      event.preventDefault();
      if (!imageFile) {
        notify('只支持拖入 .png/.jpg/.jpeg/.pdf/.eps/.svg 图片，其他文件已忽略', 'info');
        return true;
      }
      importPastedImage(imageFile);
      return true;
    },
    scroll() {
      hideSelectionToolbar();
      return false;
    }
  }),
  EditorView.updateListener.of(update => {
    if (update.docChanged && state.activeFile) {
      editRevision++;
      state.dirty = true;
      if (!state.pdfDirtySinceCompile && state.pdfUrl) {
        state.pdfDirtySinceCompile = true;
        updatePdfStatusIndicators();
      }
      // 输入路径上只做 O(行数) 的行数/按钮刷新 + O(1) 缓存失效，全量正则交给 scheduleEditorUpdates
      renderFileStatus({ updateWordCount: false });
      scheduleEditorUpdates();
      scheduleLiveMathPreview();
      hideSelectionToolbar();
    }
    if (update.selectionSet) {
      renderCursorPosition();
      scheduleLiveMathPreview();
      scheduleSectionBreadcrumb();
      if (!update.docChanged) {
        highlightOutlineAtCursor();
        scheduleSelectionToolbar();
        if (statsCache.doc === update.state.doc && (!update.state.selection.main.empty || statsCache.selectionKey)) renderWordCount();
      }
    }
  })
];

document.querySelector('#app').innerHTML = shell + dialogs;

const $ = selector => document.querySelector(selector);
const editor = new EditorView({ state: EditorState.create({ doc: '', extensions }), parent: $('#editor') });
let modalAction = null;
let modalFolderAction = null;
let toastTimer = null;
let tableData = [];
let pdfDocument = null;
let pdfLoadedUrl = null;
// 当前已加载文档的「来源 + 内容指纹」，判断要不要真的重新取一份 PDF
let pdfLoadedToken = null;
// 区分同一篇文档重编译（保留页码和滚动位置）与切换主文件/项目/选段（回到第 1 页）
let pdfLoadedSource = null;
let pdfCanvasPages = new Set();
let pdfCanvasBytes = 0;
// 连续模式下的页距，滚动时用它 O(1) 反推当前页
let pdfFirstPageTop = 0;
let pdfPageStride = 0;
// 程序滚动的宽限期：平滑滚动动画里不要让 scroll 回调把页码改回去
let pdfProgrammaticScrollUntil = 0;
let pdfPage = 1;
let pdfZoom = 1;
let pdfPageObserver = null;
let pdfRenderTasks = new Map();
let pdfGeneration = 0;
let resizeFrame = null;
let openFileToken = 0;
let projectVersion = 0;
const fileSessions = new Map();
// 每个文件最多一个在途 PUT，重复的保存请求复用同一个 Promise
const saveInFlight = new Map();
// 最近导入过的图片内容指纹 → 项目内路径，防止连按 ⌘V 生成十几个 paste-…-2 副本
const recentPastedImages = new Map();
const RECENT_PASTE_TTL_MS = 120_000;

function applyEditorFontSize() {
  $('#editor').style.setProperty('--editor-font-size', `${state.editorFontSize}px`);
  $('#fontSmaller').disabled = state.editorFontSize <= 12;
  $('#fontLarger').disabled = state.editorFontSize >= 20;
}

const systemDark = matchMedia('(prefers-color-scheme: dark)');
systemDark.addEventListener('change', () => {
  if (state.theme === 'system') applyTheme();
});
function applyTheme(themeName = state.theme) {
  const next = ['light', 'sepia', 'dark', 'system'].includes(themeName) ? themeName : 'light';
  state.theme = next;
  document.documentElement.dataset.theme = next === 'system' ? (systemDark.matches ? 'dark' : 'light') : next;
  try { localStorage.setItem('yantai:theme', next); } catch {}
  document.querySelectorAll('#themePills [data-theme-choice]').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.themeChoice === next);
  });
}

function applyPdfPaperFilter(enabled = state.pdfPaperFilter) {
  state.pdfPaperFilter = Boolean(enabled);
  try { localStorage.setItem('yantai:pdfPaperFilter', state.pdfPaperFilter ? '1' : '0'); } catch {}
  const stage = $('#pdfStage');
  if (stage) stage.classList.toggle('paper-filter', state.pdfPaperFilter);
  const toggle = $('#pdfPaperFilterToggle');
  if (toggle) toggle.checked = state.pdfPaperFilter;
}

$('#autoSaveToggle').checked = state.autoSave;
$('#autoCompileToggle').checked = state.autoCompile;
$('#autoSyncToggle').checked = state.autoSyncPdf;
$('#liveMathToggle').checked = state.liveMathEnabled;
if ($('#inlineMathCardsToggle')) $('#inlineMathCardsToggle').checked = state.inlineMathCards;
$('#pdfPaperFilterToggle').checked = state.pdfPaperFilter;
$('#autoSnapshotToggle').checked = state.autoSnapshotOnCompile;
$('#citeCmdSelect').value = state.citeCommand;
$('#tableAutoEscape').checked = state.tableAutoEscape;
applyEditorFontSize();
applyTheme(state.theme);
applyPdfPaperFilter(state.pdfPaperFilter);

// =========================================================================
// Live KaTeX Math Preview Bar (zero-latency cursor math detection)
// =========================================================================

let liveMathTimer = null;
let liveMathLastSignature = '';
let liveMathDismissedAtLine = -1;

function updateLiveMathPreview() {
  const bar = $('#liveMathBar');
  if (!bar) return;
  if (!state.liveMathEnabled || !state.activeFile?.endsWith('.tex')) {
    bar.hidden = true;
    liveMathLastSignature = '';
    return;
  }
  const head = editor.state.selection.main.head;
  const curLine = editor.state.doc.lineAt(head).number;
  if (liveMathDismissedAtLine > 0 && liveMathDismissedAtLine !== curLine) {
    liveMathDismissedAtLine = -1;
  }
  if (liveMathDismissedAtLine === curLine) {
    bar.hidden = true;
    return;
  }
  const math = extractMathAtCursor(editor.state.doc, head);
  if (!math) {
    bar.hidden = true;
    liveMathLastSignature = '';
    return;
  }
  const sig = `${math.displayMode ? 'D' : 'I'}|${math.envName}|${math.tex}`;
  bar.hidden = false;
  $('#liveMathBadge').textContent = math.label;
  if (sig === liveMathLastSignature) return;
  liveMathLastSignature = sig;
  void renderKatexInto($('#liveMathRender'), math.tex, { displayMode: math.displayMode, envName: math.envName });
}

function scheduleLiveMathPreview() {
  clearTimeout(liveMathTimer);
  liveMathTimer = setTimeout(updateLiveMathPreview, 75);
}

// =========================================================================
// Floating Selection Mini-Toolbar (Typora/Notion style)
// =========================================================================
let selectionToolbarTimer = null;

function hideSelectionToolbar() {
  clearTimeout(selectionToolbarTimer);
  const bar = $('#selectionToolbar');
  if (bar) bar.hidden = true;
}

function updateSelectionToolbar() {
  const bar = $('#selectionToolbar');
  const wrap = document.querySelector('.editor-wrap');
  if (!bar || !wrap || !state.activeFile?.endsWith('.tex')) { hideSelectionToolbar(); return; }
  const range = editor.state.selection.main;
  if (range.empty || range.to - range.from > 4000) { hideSelectionToolbar(); return; }
  // Avoid popping up formatting toolbar when selecting inside a % comment line
  const selLine = editor.state.doc.lineAt(range.from);
  if (/^\s*%/.test(selLine.text)) { hideSelectionToolbar(); return; }
  const startCoords = editor.coordsAtPos(range.from);
  const endCoords = editor.coordsAtPos(range.to);
  if (!startCoords || !endCoords) { hideSelectionToolbar(); return; }
  const wrapRect = wrap.getBoundingClientRect();
  const midX = ((startCoords.left + endCoords.right) / 2) - wrapRect.left;
  const topY = Math.min(startCoords.top, endCoords.top) - wrapRect.top;
  bar.hidden = false;
  const barWidth = bar.offsetWidth || 220;
  const clampedLeft = Math.max(10, Math.min(wrapRect.width - barWidth - 10, midX - barWidth / 2));
  const clampedTop = topY >= 46 ? topY - 40 : Math.min(wrapRect.height - 46, Math.max(startCoords.bottom, endCoords.bottom) - wrapRect.top + 8);
  bar.style.left = `${Math.round(clampedLeft)}px`;
  bar.style.top = `${Math.round(clampedTop)}px`;
}

function scheduleSelectionToolbar() {
  clearTimeout(selectionToolbarTimer);
  const range = editor.state.selection.main;
  if (range.empty) { hideSelectionToolbar(); return; }
  selectionToolbarTimer = setTimeout(updateSelectionToolbar, 140);
}

// =========================================================================
// Live Section Breadcrumb (shows current section hierarchy at cursor)
// =========================================================================
let breadcrumbTimer = null;
let lastBreadcrumbSig = '';

function updateSectionBreadcrumb() {
  const bar = $('#sectionBreadcrumb');
  if (!bar) return;
  if (!state.activeFile?.endsWith('.tex')) {
    bar.hidden = true;
    lastBreadcrumbSig = '';
    return;
  }
  const curLine = editor.state.doc.lineAt(editor.state.selection.main.head).number;
  const headings = state.outline.length ? state.outline : [];
  if (!headings.length) {
    bar.hidden = true;
    lastBreadcrumbSig = '';
    return;
  }
  const chain = [];
  for (const h of headings) {
    if (h.line > curLine) break;
    while (chain.length && chain[chain.length - 1].level >= h.level) chain.pop();
    chain.push(h);
  }
  if (!chain.length) {
    bar.hidden = true;
    lastBreadcrumbSig = '';
    return;
  }
  const sig = `${state.activeFile}|${chain.map(c => `${c.line}:${c.title}`).join('>')}`;
  if (sig === lastBreadcrumbSig && !bar.hidden) return;
  lastBreadcrumbSig = sig;
  bar.hidden = false;
  bar.replaceChildren();
  const fileCrumb = document.createElement('button');
  fileCrumb.type = 'button';
  fileCrumb.className = 'breadcrumb-item file';
  fileCrumb.textContent = state.activeFile.split('/').pop();
  fileCrumb.title = `跳回 ${state.activeFile} 顶部`;
  fileCrumb.addEventListener('click', () => jumpToLine(1));
  bar.append(fileCrumb);
  for (const item of chain) {
    const sep = document.createElement('span');
    sep.className = 'breadcrumb-sep';
    sep.textContent = '›';
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'breadcrumb-item';
    btn.textContent = item.title;
    btn.title = `跳转到第 ${item.line} 行`;
    btn.addEventListener('click', () => jumpToLine(item.line));
    bar.append(sep, btn);
  }
}

function scheduleSectionBreadcrumb() {
  clearTimeout(breadcrumbTimer);
  breadcrumbTimer = setTimeout(updateSectionBreadcrumb, 90);
}

// 换文档时用 oldState 复用 history / 面板 / 扩展状态，撤销栈不至于整篇作废；
// 选区与滚动位置只在仍处于同一文件时按字符偏移近似恢复。
function setDoc(content, { keepView = false } = {}) {
  const previous = editor.state;
  const anchor = keepView ? Math.min(previous.selection.main.anchor, content.length) : null;
  const head = keepView ? Math.min(previous.selection.main.head, content.length) : null;
  const scrollTop = keepView ? editor.scrollDOM.scrollTop : 0;
  editor.setState(EditorState.create({
    doc: content,
    oldState: previous,
    extensions,
    selection: keepView ? { anchor, head } : undefined
  }));
  if (keepView && scrollTop) {
    requestAnimationFrame(() => { editor.scrollDOM.scrollTop = scrollTop; });
  }
  state.dirty = false;
  statsCache.doc = null;
  $('#conflictBar').hidden = true;
  updateOutline();
  refreshEditorDiagnostics();
  editor.dispatch({ effects: refreshInlineMathEffect.of(null) });
  renderCursorPosition();
  scheduleLiveMathPreview();
  scheduleSectionBreadcrumb();
  hideSelectionToolbar();
}

let pendingUndoAction = null;
let undoActionTimer = null;

function hideUndoActionBar() {
  pendingUndoAction = null;
  clearTimeout(undoActionTimer);
  const bar = $('#undoActionBar');
  if (bar) bar.hidden = true;
}

function showUndoActionBar(message, buttonLabel, onUndo) {
  const bar = $('#undoActionBar');
  const text = $('#undoActionText');
  const btn = $('#undoActionBtn');
  if (!bar || !text || !btn) return;
  pendingUndoAction = onUndo;
  text.textContent = message;
  btn.textContent = buttonLabel || '↩ 一键撤销';
  btn.disabled = false;
  bar.hidden = false;
  clearTimeout(undoActionTimer);
  undoActionTimer = setTimeout(() => hideUndoActionBar(), 20_000);
}

function getPdfSyncState() {
  if (state.compiling) return { kind: 'compiling', dot: '🔵', short: '编译中…', caption: '🔵 编译中…' };
  const result = state.result;
  if (!state.pdfUrl) {
    if (result && !result.ok) return { kind: 'failed', dot: '🔴', short: '编译失败', caption: '🔴 编译失败' };
    return { kind: 'empty', dot: '⚪', short: '尚未编译', caption: '尚未编译' };
  }
  const isSnippet = Boolean(result?.snippet);
  if (isSnippet) {
    const timeInfo = result?.cached ? ' · 复用上次结果' : result?.durationMs ? ` · ${(result.durationMs / 1000).toFixed(1)}s` : '';
    return { kind: 'snippet', dot: '🟣', short: '选段预览', caption: `🟣 选段${timeInfo}` };
  }
  const failedStale = Boolean(state.pdfStale || (result && !result.ok && result.pdfAvailable));
  if (failedStale) {
    return { kind: 'failed', dot: '🔴', short: '编译失败(旧版)', caption: '🔴 失败 · 显示旧版' };
  }
  if (state.dirty || state.pdfDirtySinceCompile) {
    return { kind: 'dirty', dot: '🟡', short: 'PDF 待更新', caption: '🟡 待更新' };
  }
  const timeInfo = result?.cached ? ' · 复用上次结果' : result?.durationMs ? ` · ${(result.durationMs / 1000).toFixed(1)}s` : '';
  const restoredTime = result?.restored && result?.mtimeMs
    ? new Date(result.mtimeMs).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })
    : '';
  return {
    kind: 'synced',
    dot: '🟢',
    short: 'PDF 已同步',
    caption: result?.restored ? `🟢 上次编译${restoredTime ? ` ${restoredTime}` : ''}` : `🟢 已同步${timeInfo}`
  };
}

function updatePdfStatusIndicators() {
  const status = getPdfSyncState();
  const cap = $('#previewCaption');
  if (cap) {
    cap.textContent = status.caption;
    cap.dataset.pdfState = status.kind;
  }
  const badge = $('#pdfSyncFooterBadge');
  if (badge) {
    if (!state.projectRoot || status.kind === 'empty') {
      badge.hidden = true;
    } else {
      badge.hidden = false;
      badge.dataset.pdfState = status.kind;
      badge.textContent = `${status.dot} ${status.short}`;
      badge.title = status.kind === 'dirty'
        ? '正文已修改，点击立即编译更新 PDF (⌘↵)'
        : status.kind === 'failed'
          ? '上次编译失败，点击查看编译日志与一键修复'
          : status.kind === 'snippet'
            ? '当前为选段预览，点击返回全文 PDF'
            : 'PDF 与当前正文同步';
    }
  }
}

function notify(message, kind = 'info') {
  const toast = $('#toast');
  toast.textContent = message;
  toast.dataset.kind = kind;
  toast.classList.add('visible');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList.remove('visible'), 3400);
}

// 兜底：任何冒泡到 window 的异常 / 悬空 Promise 都要让用户看见，不能只在控制台里静默失败。
let notifyLock = false;
function reportUnexpected(where, detail) {
  const message = detail?.message || detail?.reason?.message || String(detail || '');
  console.warn(`[砚台] ${where}`, detail);
  if (!notifyLock) {
    notifyLock = true;
    setTimeout(() => { notifyLock = false; }, 4000);
    notify(`界面出现异常（${where}）：${message || '详见浏览器控制台'}`, 'error');
  }
}
const windowErrorHandlers = {
  error: event => reportUnexpected('脚本错误', event.error || event.message),
  rejection: event => reportUnexpected('未处理的异步错误', event.reason)
};

function isTypingContext(target) {
  if (!target) return false;
  if (editor.dom.contains(target)) return false;
  if (target.closest?.('#searchModal')) return true;
  const tag = target.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
}

// 默认 15s 超时：本机服务卡住时，自动保存 / 自动编译 / 后台引用扫描不至于永久挂起。
// 传 options.label 时失败会直接提示出来（调用方自己接管提示的就不传，避免双条 toast）。
async function request(url, options = {}) {
  const { timeoutMs = REQUEST_TIMEOUT_MS, label = null, ...fetchOptions } = options;
  const ownSignal = fetchOptions.signal || null;
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  let response;
  try {
    response = await fetch(url, { ...fetchOptions, signal: ownSignal || timeoutSignal });
    const offlineBar = $('#serverOfflineBar');
    if (offlineBar && !offlineBar.hidden) offlineBar.hidden = true;
  } catch (error) {
    if (ownSignal?.aborted) throw error;
    const isTimeout = error?.name === 'TimeoutError' || error?.name === 'AbortError';
    const failed = isTimeout
      ? Object.assign(new Error(`本地服务 ${Math.round(timeoutMs / 1000)} 秒没有响应，请确认砚台还在运行`), { timedOut: true, status: 0 })
      : Object.assign(new Error('无法连接本地服务，请重新打开砚台.app'), { offline: true, status: 0 });
    if (!isTimeout) {
      const offlineBar = $('#serverOfflineBar');
      if (offlineBar) offlineBar.hidden = false;
    }
    if (label) notify(`${label}失败：${failed.message}`, 'error');
    throw failed;
  }
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const err = new Error(data.error || `请求失败 (${response.status})`);
    err.status = response.status;
    if (label) notify(`${label}失败：${err.message}`, 'error');
    throw err;
  }
  return data;
}

function send(url, method, data, options = {}) {
  return request(url, { ...options, method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) });
}

function toggleSidebar() {
  if (state.focusMode) {
    toggleFocusMode(false);
    state.sidebarCollapsed = false;
  } else {
    state.sidebarCollapsed = !state.sidebarCollapsed;
  }
  $('#workspace').classList.toggle('sidebar-collapsed', state.sidebarCollapsed);
  $('#toggleSidebar').setAttribute('aria-expanded', state.sidebarCollapsed ? 'false' : 'true');
  if (pdfDocument) {
    cancelAnimationFrame(resizeFrame);
    resizeFrame = requestAnimationFrame(() => renderPdfView(pdfGeneration, { preserveScroll: true }));
  }
}

function toggleFocusMode(force) {
  const next = force == null ? !state.focusMode : Boolean(force);
  state.focusMode = next;
  applyInspectorWidth(parseFloat($('#workspace').style.getPropertyValue('--inspector-width')) || 46);
  $('#workspace').classList.toggle('focus-writing', next);
  const btn = $('#focusModeBtn');
  if (btn) {
    btn.classList.toggle('active', next);
    btn.setAttribute('aria-pressed', next ? 'true' : 'false');
    btn.textContent = next ? '退出专注' : '专注';
  }
  if (!next && pdfDocument) {
    cancelAnimationFrame(resizeFrame);
    resizeFrame = requestAnimationFrame(() => renderPdfView(pdfGeneration, { preserveScroll: true }));
  }
}

function toggleShortcutsModal(force) {
  const modal = $('#shortcutsModal');
  if (!modal) return;
  const shouldOpen = force == null ? !modal.open : Boolean(force);
  if (shouldOpen) {
    if ($('#searchModal').open) $('#searchModal').close();
    if ($('#quickOpenModal').open) $('#quickOpenModal').close();
    if ($('#guideModal')?.open) $('#guideModal').close();
    modal.showModal();
  } else if (modal.open) {
    modal.close();
    editor.focus();
  }
}

function setGuideTab(tabName = 'quickstart') {
  document.querySelectorAll('[data-guide-tab]').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.guideTab === tabName);
  });
  document.querySelectorAll('[data-guide-pane]').forEach(pane => {
    pane.hidden = pane.dataset.guidePane !== tabName;
  });
}

function toggleGuideModal(force, tabName) {
  const modal = $('#guideModal');
  if (!modal) return;
  const shouldOpen = force == null ? !modal.open : Boolean(force);
  if (shouldOpen) {
    if ($('#searchModal').open) $('#searchModal').close();
    if ($('#quickOpenModal').open) $('#quickOpenModal').close();
    if ($('#shortcutsModal').open) $('#shortcutsModal').close();
    if (tabName) setGuideTab(tabName);
    modal.showModal();
  } else if (modal.open) {
    modal.close();
    editor.focus();
  }
}

async function startTutorialPaper() {
  if (state.compiling) { notify('请等当前编译结束后再创建练习论文。', 'info'); return; }
  toggleGuideModal(false);
  if (state.projectRoot) {
    await createTemplate('tutorial');
    return;
  }
  showModal({
    title: '选择练习论文的保存文件夹',
    description: '在 Finder 中新建或选择一个空文件夹，砚台会在里面生成带中文讲解注释、公式、三线表与参考文献的练习论文。',
    placeholder: '/Users/你的用户名/Documents/yantai-tutorial',
    submit: '在此创建练习论文',
    choose: true,
    pickFolder: async () => {
      await openProject(null, true);
      if (state.projectRoot) {
        $('#modal').close();
        await createTemplate('tutorial');
      }
    },
    action: async folder => {
      if (!folder) return;
      await openProject(folder, false);
      if (state.projectRoot) await createTemplate('tutorial');
    }
  });
  $('#modalRecentWrap').hidden = true;
  $('#chooseFolder').focus();
}

// Align & columns in a slice of lines inside tabular / align / cases / matrix environments

function beautifyBibtexDocument() {
  const original = editor.state.doc.toString();
  const lines = original.split('\n');
  const out = [];
  const seenKeys = new Map();
  const dupKeys = new Set();
  let inEntry = false;
  let entryFields = [];

  const flushEntryFields = () => {
    if (!entryFields.length) return;
    const maxKeyLen = Math.min(14, Math.max(...entryFields.map(f => f.key.length)));
    for (const f of entryFields) {
      out.push(`  ${f.key.padEnd(maxKeyLen, ' ')} = ${f.val}`);
    }
    entryFields = [];
  };

  for (const raw of lines) {
    const trimmed = raw.trim();
    if (!trimmed) {
      if (!inEntry && out[out.length - 1] !== '') out.push('');
      continue;
    }
    const header = trimmed.match(/^@([a-zA-Z]+)\s*\{\s*([^,\s]+)\s*,?\s*$/);
    if (header) {
      flushEntryFields();
      const type = header[1].toLowerCase();
      const key = header[2];
      if (seenKeys.has(key)) dupKeys.add(key);
      else seenKeys.set(key, true);
      if (out.length && out[out.length - 1] !== '') out.push('');
      out.push(`@${type}{${key},`);
      inEntry = true;
      continue;
    }
    if (inEntry && trimmed === '}') {
      flushEntryFields();
      out.push('}');
      inEntry = false;
      continue;
    }
    if (inEntry) {
      const fm = trimmed.match(/^([a-zA-Z0-9_-]+)\s*=\s*(.+)$/);
      if (fm) {
        entryFields.push({ key: fm[1].toLowerCase(), val: fm[2].trim() });
        continue;
      }
    }
    flushEntryFields();
    out.push(inEntry ? `  ${trimmed}` : trimmed);
  }
  flushEntryFields();
  const nextText = out.join('\n').trimEnd() + '\n';
  if (nextText === original) {
    notify(dupKeys.size ? `BibTeX 格式已整齐，但存在重复文献 Key：${[...dupKeys].join(', ')}` : '当前 .bib 文件已经非常整洁 ✨', dupKeys.size ? 'info' : 'success');
    return;
  }
  const cursorPos = Math.min(editor.state.selection.main.head, nextText.length);
  editor.dispatch({ changes: { from: 0, to: original.length, insert: nextText }, selection: { anchor: cursorPos } });
  const dupNote = dupKeys.size ? ` · 发现重复 Key：${[...dupKeys].join(', ')}` : '';
  notify(`✨ 已美化 BibTeX 文献库（共 ${seenKeys.size} 条${dupNote}，可用 ⌘Z 撤销）`, dupKeys.size ? 'info' : 'success');
}

function beautifyLatexDocument() {
  if (!state.activeFile) {
    notify('请先打开一个 .tex 或 .bib 文件再使用一键美化', 'info');
    return;
  }
  if (state.activeFile.endsWith('.bib')) {
    beautifyBibtexDocument();
    return;
  }
  if (!state.activeFile.endsWith('.tex')) {
    notify('目前支持一键美化 .tex 与 .bib 文件', 'info');
    return;
  }
  const original = editor.state.doc.toString();
  const rawLines = original.split('\n');
  const ALIGN_ENVS = new Set(['tabular', 'tabular*', 'tabularx', 'longtable', 'align', 'align*', 'aligned', 'cases', 'bmatrix', 'pmatrix', 'vmatrix', 'matrix']);
  const NO_INDENT_ENVS = new Set(['document']);

  let indentLevel = 0;
  let inRawEnv = null;
  let displayMathDepth = 0;
  let blankRun = 0;
  let mathFixes = 0;
  let spacingFixes = 0;
  let alignedBlocks = 0;
  const indented = [];

  for (let i = 0; i < rawLines.length; i++) {
    const raw = rawLines[i];
    if (inRawEnv) {
      indented.push(raw);
      if (new RegExp(`\\\\end\\{${inRawEnv.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\}`).test(raw)) {
        inRawEnv = null;
      }
      continue;
    }
    const trimmed = raw.trim();
    if (!trimmed) {
      blankRun++;
      if (blankRun <= 2) indented.push('');
      continue;
    }
    blankRun = 0;

    const code = stripLatexCommentFromLine(trimmed);
    const beginMatch = code.match(/^\\begin\{([a-zA-Z0-9*_-]+)\}/);
    const endMatch = code.match(/^\\end\{([a-zA-Z0-9*_-]+)\}/);

    if (endMatch && !NO_INDENT_ENVS.has(endMatch[1])) {
      indentLevel = Math.max(0, indentLevel - 1);
    }
    if (endMatch && MATH_ENV_SET.has(endMatch[1])) {
      displayMathDepth = Math.max(0, displayMathDepth - 1);
    }
    if (code.includes('\\]')) displayMathDepth = Math.max(0, displayMathDepth - 1);

    const formatted = formatCjkLatinInProseLine(trimmed, displayMathDepth > 0);
    mathFixes += formatted.mathFixes;
    spacingFixes += formatted.spacingFixes;

    const prefix = '  '.repeat(indentLevel);
    indented.push(prefix + formatted.line);

    if (code.includes('\\[') && !code.includes('\\]')) displayMathDepth++;
    if (beginMatch) {
      const envName = beginMatch[1];
      if (RAW_ENV_SET.has(envName)) {
        inRawEnv = envName;
      } else {
        if (!NO_INDENT_ENVS.has(envName) && !code.includes(`\\end{${envName}}`)) {
          indentLevel++;
        }
        if (MATH_ENV_SET.has(envName) && !code.includes(`\\end{${envName}}`)) {
          displayMathDepth++;
        }
      }
    }
  }

  const finalLines = [];
  let idx = 0;
  while (idx < indented.length) {
    const line = indented[idx];
    const m = stripLatexCommentFromLine(line).match(/\\begin\{([a-zA-Z0-9*_-]+)\}/);
    if (m && ALIGN_ENVS.has(m[1])) {
      const envName = m[1];
      finalLines.push(line);
      idx++;
      const block = [];
      const endRe = new RegExp(`\\\\end\\{${envName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\}`);
      while (idx < indented.length && !endRe.test(stripLatexCommentFromLine(indented[idx]))) {
        block.push(indented[idx]);
        idx++;
      }
      const res = alignAmpersandBlock(block);
      if (res.aligned) alignedBlocks++;
      finalLines.push(...res.lines);
      if (idx < indented.length) {
        finalLines.push(indented[idx]);
        idx++;
      }
      continue;
    }
    finalLines.push(line);
    idx++;
  }

  const nextText = finalLines.join('\n');
  if (nextText === original) {
    notify('当前源码已经非常整洁，无需修改 ✨', 'success');
    return;
  }
  const cursorPos = Math.min(editor.state.selection.main.head, nextText.length);
  editor.dispatch({
    changes: { from: 0, to: original.length, insert: nextText },
    selection: { anchor: cursorPos }
  });
  const parts = ['整理缩进'];
  if (alignedBlocks) parts.push(`对齐 ${alignedBlocks} 个表格/公式块`);
  if (mathFixes) parts.push(`修正 ${mathFixes} 处公式中文标点`);
  if (spacingFixes) parts.push(`优化 ${spacingFixes} 处中英文间距`);
  notify(`✨ 已美化源码：${parts.join('、')}（可用 ⌘Z 撤销）`, 'success');
}

// 窄窗口顶栏装不下时，把不常用入口收进「…」菜单（320px 宽也还点得到）
function toggleHeaderMenu(force) {
  const actions = $('.header-actions');
  const open = force == null ? !actions.classList.contains('menu-open') : force;
  actions.classList.toggle('menu-open', open);
  $('#topbarMore').setAttribute('aria-expanded', open ? 'true' : 'false');
}

// 最近项目：localStorage 在隐私模式 / 配额满时会抛异常，每次渲染只读一次缓存并 catch{return[]}
// 会把用户的列表静默清空。内存里始终留一份，读不到就沿用，写失败也只是这次不落盘。
let recentProjectsCache = [];

function normalizeRecentList(list) {
  const out = [];
  const seen = new Set();
  for (const item of Array.isArray(list) ? list : []) {
    if (typeof item !== 'string' || !item.trim() || seen.has(item)) continue;
    seen.add(item);
    out.push(item);
    if (out.length >= 6) break;
  }
  return out;
}

function readStoredRecentProjects() {
  try {
    const raw = JSON.parse(localStorage.getItem('yantai:recentProjects') || '[]');
    return Array.isArray(raw) ? normalizeRecentList(raw) : [];
  } catch {
    return null;
  }
}

function getRecentProjects() {
  const stored = readStoredRecentProjects();
  if (stored === null) return recentProjectsCache;
  let legacy = null;
  try { legacy = localStorage.getItem('yantai:lastProject'); } catch {}
  const merged = normalizeRecentList([...(legacy && !stored.includes(legacy) ? [legacy] : []), ...stored]);
  recentProjectsCache = merged;
  return merged;
}

function writeRecentProjects(list, lastProject) {
  const next = normalizeRecentList(list);
  recentProjectsCache = next;
  try {
    localStorage.setItem('yantai:recentProjects', JSON.stringify(next));
    if (lastProject !== undefined) localStorage.setItem('yantai:lastProject', lastProject);
  } catch {}
  renderRecentProjects();
}

function recordRecentProject(projectPath) {
  if (!projectPath) return;
  writeRecentProjects([projectPath, ...getRecentProjects().filter(p => p !== projectPath)], projectPath);
}

function removeRecentProject(projectPath) {
  const next = getRecentProjects().filter(p => p !== projectPath);
  let lastProject;
  try { if (localStorage.getItem('yantai:lastProject') === projectPath) lastProject = next[0] || ''; } catch {}
  writeRecentProjects(next, lastProject);
}

function renderRecentProjects() {
  const recent = getRecentProjects();
  const buildList = (container, inModal = false) => {
    if (!container) return;
    container.replaceChildren();
    const items = inModal ? recent : recent.filter(p => p !== state.projectRoot);
    if (!items.length) {
      container.hidden = true;
      return;
    }
    container.hidden = false;
    const heading = document.createElement('div');
    heading.className = 'recent-heading';
    heading.textContent = '最近打开的项目';
    container.append(heading);
    const list = document.createElement('div');
    list.className = 'recent-list';
    for (const fullPath of items) {
      const row = document.createElement('div');
      row.className = 'recent-item' + (fullPath === state.projectRoot ? ' current' : '');
      const openBtn = document.createElement('button');
      openBtn.type = 'button';
      openBtn.className = 'recent-open-btn';
      const name = document.createElement('strong');
      name.textContent = fullPath.split('/').filter(Boolean).pop() || fullPath;
      const sub = document.createElement('span');
      sub.textContent = fullPath;
      openBtn.append(name, sub);
      openBtn.addEventListener('click', () => {
        if ($('#modal').open) $('#modal').close('cancel');
        openProject(fullPath);
      });
      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'recent-remove-btn';
      delBtn.title = '从最近列表移除';
      delBtn.textContent = '×';
      delBtn.addEventListener('click', event => {
        event.stopPropagation();
        removeRecentProject(fullPath);
      });
      row.append(openBtn, delBtn);
      list.append(row);
    }
    container.append(list);
  };
  buildList($('#recentProjectsEmpty'), false);
  buildList($('#modalRecentWrap'), true);
}

function showModal({ title, description, value = '', placeholder = '', submit = '确定', choose = false, action, pickFolder = () => openProject(null, true) }) {
  $('#modalTitle').textContent = title;
  $('#modalDescription').textContent = description;
  $('#modalInput').value = value;
  $('#modalInput').placeholder = placeholder;
  $('#modalInput').setAttribute('aria-label', title);
  $('#modalSubmit').textContent = submit;
  $('#chooseFolder').hidden = !choose;
  if (choose) renderRecentProjects();
  else $('#modalRecentWrap').hidden = true;
  modalAction = action;
  modalFolderAction = pickFolder;
  $('#modal').showModal();
  $('#modalInput').focus();
}

function askProject() {
  showModal({
    title: '打开本机项目',
    description: '选择包含 .tex 文件的文件夹，或粘贴完整路径。文件会直接保存在该文件夹。',
    value: state.projectRoot || '',
    placeholder: '/Users/你的名字/Documents/论文',
    submit: '打开文件夹',
    choose: true,
    action: value => openProject(value)
  });
}

// Keep a project-local bookmark in this browser. The document itself stays on disk.
function rememberWritingPosition() {
  if (!state.projectRoot || !state.activeFile) return;
  const head = editor.state.selection.main.head;
  const line = editor.state.doc.lineAt(head);
  try {
    localStorage.setItem(`yantai:position:${state.projectRoot}`, JSON.stringify({
      file: state.activeFile, line: line.number, column: head - line.from
    }));
  } catch {}
}

function lastWritingPosition() {
  try {
    const mark = JSON.parse(localStorage.getItem(`yantai:position:${state.projectRoot}`));
    if (Number.isSafeInteger(mark?.line) && mark.line > 0 && Number.isSafeInteger(mark.column) && mark.column >= 0
      && state.files.some(item => item.type === 'text' && item.path === mark.file)) return mark;
  } catch {}
  return null;
}

function loadStoredTabs(root) {
  if (!root) return [];
  try {
    const raw = JSON.parse(localStorage.getItem(`yantai:tabs:${root}`) || '[]');
    if (!Array.isArray(raw)) return [];
    return raw.filter(p => typeof p === 'string' && state.files.some(f => f.path === p && f.type === 'text')).slice(0, 12);
  } catch { return []; }
}

function saveStoredTabs() {
  if (!state.projectRoot) return;
  try { localStorage.setItem(`yantai:tabs:${state.projectRoot}`, JSON.stringify(state.openTabs.slice(0, 12))); } catch {}
}

function addOpenTab(filePath) {
  if (!filePath || !state.files.some(f => f.path === filePath && f.type === 'text')) return;
  if (!state.openTabs.includes(filePath)) {
    state.openTabs.push(filePath);
    if (state.openTabs.length > 12) {
      const idx = state.openTabs.findIndex(p => p !== state.activeFile && p !== filePath);
      if (idx >= 0) state.openTabs.splice(idx, 1);
    }
    saveStoredTabs();
  }
  renderOpenTabs();
}

async function closeOpenTab(filePath) {
  const idx = state.openTabs.indexOf(filePath);
  if (idx < 0) return;
  if (filePath === state.activeFile && state.dirty && !(await saveFile())) return;
  state.openTabs.splice(idx, 1);
  saveStoredTabs();
  if (filePath === state.activeFile) {
    const fallback = state.openTabs[Math.min(idx, state.openTabs.length - 1)] || state.rootFile || state.files.find(f => f.type === 'text')?.path || null;
    if (fallback && fallback !== filePath) {
      await openFile(fallback);
    } else {
      state.activeFile = null;
      state.mtimeMs = null;
      setDoc('');
      renderTree(); renderFileStatus();
    }
  }
  renderOpenTabs();
}

function cycleOpenTab(delta) {
  if (state.openTabs.length < 2) return;
  const idx = state.openTabs.indexOf(state.activeFile);
  const next = state.openTabs[(idx + delta + state.openTabs.length) % state.openTabs.length];
  if (next && next !== state.activeFile) openFile(next);
}

function renderOpenTabs() {
  const bar = $('#openTabsBar');
  if (!bar) return;
  state.openTabs = state.openTabs.filter(p => state.files.some(f => f.path === p && f.type === 'text'));
  if (!state.projectRoot || state.openTabs.length < 2) {
    bar.hidden = true;
    bar.replaceChildren();
    return;
  }
  bar.hidden = false;
  bar.replaceChildren();
  // Count duplicate basenames so multiple report.tex tabs show parent folder disambiguation
  const baseCounts = new Map();
  for (const p of state.openTabs) {
    const base = p.split('/').pop();
    baseCounts.set(base, (baseCounts.get(base) || 0) + 1);
  }
  const fragment = document.createDocumentFragment();
  for (const filePath of state.openTabs) {
    const isActive = filePath === state.activeFile;
    const item = document.createElement('div');
    item.className = 'open-tab' + (isActive ? ' active' : '');
    item.dataset.tabPath = filePath;
    item.title = filePath;

    const openBtn = document.createElement('button');
    openBtn.type = 'button';
    openBtn.className = 'open-tab-btn';
    openBtn.setAttribute('role', 'tab');
    openBtn.setAttribute('aria-selected', isActive ? 'true' : 'false');
    const name = document.createElement('span');
    name.className = 'open-tab-name';
    const parts = filePath.split('/');
    const base = parts[parts.length - 1];
    name.textContent = (baseCounts.get(base) > 1 && parts.length > 1)
      ? `${parts[parts.length - 2]}/${base}`
      : base;
    openBtn.append(name);
    if (isActive && state.dirty) {
      const dirtyDot = document.createElement('span');
      dirtyDot.className = 'open-tab-dirty';
      dirtyDot.textContent = '●';
      openBtn.append(dirtyDot);
    }
    const diags = fileDiagnostics.get(filePath) || [];
    if (diags.length) {
      const diagDot = document.createElement('span');
      diagDot.className = 'tree-diag-dot ' + (diags.some(d => d.kind === 'error') ? 'error' : 'warning');
      openBtn.append(diagDot);
    }
    openBtn.addEventListener('click', () => openFile(filePath));
    openBtn.addEventListener('auxclick', e => { if (e.button === 1) { e.preventDefault(); closeOpenTab(filePath); } });

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'open-tab-close';
    closeBtn.title = `关闭 ${filePath}`;
    closeBtn.setAttribute('aria-label', `关闭 ${filePath}`);
    closeBtn.textContent = '×';
    closeBtn.addEventListener('click', e => { e.stopPropagation(); closeOpenTab(filePath); });

    item.append(openBtn, closeBtn);
    fragment.append(item);
  }
  bar.append(fragment);
  bar.querySelector('.open-tab.active')?.scrollIntoView({ inline: 'nearest', block: 'nearest' });
}

async function restoreExistingPdf(version, rootFile) {
  if (!rootFile || !state.projectRoot) return;
  try {
    const info = await request(`/api/pdf/info?rootFile=${encodeURIComponent(rootFile)}`);
    if (version !== projectVersion || rootFile !== state.rootFile || state.compiling || state.pdfUrl) return;
    if (!info?.available || !info.pdfUrl) return;
    state.pdfUrl = info.pdfUrl;
    state.pdfFingerprint = info.pdfFingerprint;
    state.pdfStale = false;
    state.result = {
      ok: true,
      restored: true,
      mtimeMs: info.mtimeMs,
      diagnostics: [],
      diagnosticsTotal: 0,
      diagnosticsTruncated: false,
      pdfAvailable: true,
      pdfFresh: true,
      pdfStale: false,
      synctexAvailable: Boolean(info.synctexAvailable),
      pdfFingerprint: info.pdfFingerprint,
      pdfUrl: info.pdfUrl,
      output: ''
    };
    renderResult({ keepPdf: false });
  } catch {
    // No previous build or unreadable; leave preview empty cleanly.
  }
}

function closeFileContextMenu() {
  const menu = $('#fileContextMenu');
  if (menu) { menu.hidden = true; menu.replaceChildren(); }
}

function insertFileReference(filePath) {
  if (!state.activeFile?.endsWith('.tex')) {
    notify('请先在编辑器中打开一个 .tex 文件', 'info');
    return;
  }
  const item = state.files.find(f => f.path === filePath);
  if (!item) return;
  if (item.type === 'image') {
    insertSnippet(figureSnippet(filePath));
    notify(`已插入图片框 ${filePath}`, 'success');
    return;
  }
  if (filePath.endsWith('.tex')) {
    const target = filePath.replace(/\.tex$/i, '');
    insertSnippet(`\\input{${target}}\n`);
    notify(`已插入 \\input{${target}}`, 'success');
    return;
  }
  if (filePath.endsWith('.bib')) {
    const target = filePath.replace(/\.bib$/i, '');
    insertSnippet(`\\bibliography{${target}}\n`);
    notify(`已插入 \\bibliography{${target}}`, 'success');
  }
}

async function renameProjectFile(fromPath) {
  if (!state.projectRoot || !fromPath) return;
  if (state.compiling) { notify('编译正在进行，请稍候再重命名文件', 'error'); return; }
  if (fromPath === state.activeFile && state.dirty && !(await saveFile())) return;
  showModal({
    title: '重命名 / 移动文件',
    description: `将 ${fromPath} 改为新路径（支持移动到子目录，例如 sections/new.tex）。`,
    value: fromPath,
    placeholder: fromPath,
    submit: '确认重命名',
    action: async rawTo => {
      const toPath = rawTo.trim();
      if (!toPath || toPath === fromPath) return;
      try {
        const res = await send('/api/file/rename', 'POST', { from: fromPath, to: toPath });
        state.files = res.files || (await request('/api/tree')).files;
        locateFileCache.clear();
        const session = fileSessions.get(fromPath);
        if (session) { fileSessions.delete(fromPath); fileSessions.set(res.to, session); }
        const diags = fileDiagnostics.get(fromPath);
        if (diags) { fileDiagnostics.delete(fromPath); fileDiagnostics.set(res.to, diags); }
        const tabIdx = state.openTabs.indexOf(fromPath);
        if (tabIdx >= 0) { state.openTabs[tabIdx] = res.to; saveStoredTabs(); }
        if (state.rootFile === fromPath) {
          state.rootFile = res.to;
          try { localStorage.setItem(`yantai:rootFile:${state.projectRoot}`, res.to); } catch {}
        }
        if (state.activeFile === fromPath) {
          state.activeFile = res.to;
          renderFileStatus();
        }
        treeRenderedSignature = '';
        renderTree(); renderOpenTabs(); renderRootPicker(); renderImagePicker();
        scheduleReferences(120);
        notify(`已重命名为 ${res.to}`, 'success');
      } catch (error) {
        notify(error.message, 'error');
      }
    }
  });
}

async function deleteProjectFile(targetPath) {
  if (!state.projectRoot || !targetPath) return;
  if (state.compiling) { notify('编译正在进行，请稍候再删除文件', 'error'); return; }
  const confirmed = window.confirm(`确定要将 "${targetPath}" 移入项目回收站吗？（移入后可一键撤销恢复）`);
  if (!confirmed) return;
  try {
    const res = await send(`/api/file?path=${encodeURIComponent(targetPath)}`, 'DELETE', { path: targetPath });
    state.files = res.files || (await request('/api/tree')).files;
    fileSessions.delete(targetPath);
    fileDiagnostics.delete(targetPath);
    locateFileCache.clear();
    const tabIdx = state.openTabs.indexOf(targetPath);
    if (tabIdx >= 0) { state.openTabs.splice(tabIdx, 1); saveStoredTabs(); }
    if (state.rootFile === targetPath) {
      state.rootFile = state.files.find(f => f.path === 'main.tex')?.path || state.files.find(f => f.path.endsWith('.tex'))?.path || null;
    }
    if (state.activeFile === targetPath) {
      state.activeFile = null;
      state.mtimeMs = null;
      state.dirty = false;
      setDoc('');
      const fallback = state.openTabs[0] || state.rootFile || state.files.find(f => f.type === 'text')?.path || null;
      if (fallback) await openFile(fallback);
    }
    treeRenderedSignature = '';
    renderTree(); renderOpenTabs(); renderRootPicker(); renderImagePicker(); renderFileStatus();
    scheduleReferences(120);
    if (res.trashId) {
      const trashId = res.trashId;
      showUndoActionBar(`🗑 已将 ${targetPath} 移入项目回收站`, '↩ 撤销删除', async () => {
        const restored = await send('/api/file/restore-trash', 'POST', { trashId });
        state.files = restored.files || (await request('/api/tree')).files;
        treeRenderedSignature = '';
        renderTree(); renderOpenTabs(); renderRootPicker(); renderImagePicker();
        if (restored.path && restored.path.endsWith('.tex')) await openFile(restored.path);
        scheduleReferences(120);
        notify(`已恢复文件：${restored.path}`, 'success');
      });
    } else {
      notify(`已删除 ${targetPath}`, 'success');
    }
  } catch (error) {
    notify(error.message, 'error');
  }
}

async function revealProjectFile(targetPath) {
  try {
    await send('/api/file/reveal', 'POST', { path: targetPath });
  } catch (error) {
    try {
      await navigator.clipboard.writeText(targetPath);
      notify(`已复制相对路径：${targetPath}`);
    } catch {
      notify(error.message, 'error');
    }
  }
}

function openFileContextMenu(filePath, clientX, clientY) {
  const menu = $('#fileContextMenu');
  if (!menu) return;
  const item = state.files.find(f => f.path === filePath);
  if (!item) return;
  menu.replaceChildren();
  const actions = [];
  if (item.type === 'text') {
    if (item.path !== state.activeFile) {
      actions.push({ label: '打开文件', run: () => openFile(item.path) });
    }
    if (item.path.endsWith('.tex') && state.activeFile?.endsWith('.tex') && item.path !== state.activeFile) {
      actions.push({ label: `插入 \\input{${item.path.replace(/\.tex$/i, '')}}`, run: () => insertFileReference(item.path) });
    }
    if (item.path.endsWith('.tex') && item.path !== state.rootFile) {
      actions.push({ label: '设为编译主文件', run: () => { setRootFile(item.path); notify(`已将 ${item.path} 设为主编译文件`, 'success'); } });
    }
  } else if (item.type === 'image') {
    actions.push({ label: '插入图片框 (figure)', run: () => insertFileReference(item.path) });
    actions.push({
      label: '在右侧预览图片',
      run: () => { showTab('insert'); $('#imageSelect').value = item.path; updateImageThumb(); }
    });
  }
  actions.push({ label: '复制相对路径', run: async () => { try { await navigator.clipboard.writeText(item.path); notify(`已复制 ${item.path}`); } catch { notify(item.path); } } });
  actions.push({ divider: true });
  actions.push({ label: '重命名 / 移动…', run: () => renameProjectFile(item.path) });
  actions.push({ label: '在 Finder 中显示', run: () => revealProjectFile(item.path) });
  actions.push({ divider: true });
  actions.push({ label: '删除文件…', danger: true, run: () => deleteProjectFile(item.path) });

  for (const act of actions) {
    if (act.divider) {
      const hr = document.createElement('div');
      hr.className = 'context-menu-divider';
      menu.append(hr);
      continue;
    }
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'context-menu-item' + (act.danger ? ' danger' : '');
    btn.setAttribute('role', 'menuitem');
    btn.textContent = act.label;
    btn.addEventListener('click', () => {
      closeFileContextMenu();
      act.run();
    });
    menu.append(btn);
  }
  menu.hidden = false;
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const mw = menu.offsetWidth || 190;
  const mh = menu.offsetHeight || 220;
  menu.style.left = `${Math.max(8, Math.min(clientX, vw - mw - 10))}px`;
  menu.style.top = `${Math.max(8, Math.min(clientY, vh - mh - 10))}px`;
}

async function openProject(folder, choose = false) {
  try {
    if (!choose && (!folder || !folder.trim())) return;
    if (state.dirty && !(await saveFile())) return;
    const data = choose
      ? await send('/api/project/choose', 'POST', {}, { timeoutMs: 60_000 })
      : await send('/api/project/open', 'POST', { path: folder.trim() }, { timeoutMs: 60_000 });
    if (!data?.projectRoot || !Array.isArray(data.files)) throw new Error('打开项目失败：服务端返回结果不完整');
    // 在途的 /api/file 响应必须作废，否则上一个项目的文件内容会落到新项目里
    rememberWritingPosition();
    projectVersion++;
    openFileToken++;
    locateFileCache.clear();
    saveInFlight.clear();
    state.projectRoot = data.projectRoot;
    recordRecentProject(state.projectRoot);
    fileSessions.clear();
    fileDiagnostics.clear();
    state.collapsedFolders.clear();
    state.compileHistory = [];
    state.pdfDirtySinceCompile = false;
    liveImgEditLine = -1;
    hideUndoActionBar();
    renderCompileHistory();
    updatePdfStatusIndicators();
    state.treeFilter = '';
    state.outlineFilter = '';
    state.refFilter = 'all';
    state.uncitedCount = 0;
    state.duplicateLabelCount = 0;
    if ($('#treeFilterInput')) $('#treeFilterInput').value = '';
    if ($('#outlineFilterInput')) $('#outlineFilterInput').value = '';
    state.files = data.files;
    state.openTabs = loadStoredTabs(state.projectRoot);
    state.templatesExpanded = !state.files.some(file => file.path.endsWith('.tex'));
    state.activeFile = null;
    state.mtimeMs = null;
    state.dirty = false;
    state.wordCounts = {};
    state.projectOutline = [];
    state.health = { hasBib: false, undefinedCites: [], undefinedRefs: [], missingImages: [], missingInputs: [], todos: [], issueCount: 0 };
    state.macros = {};
    state.sessionBaselineWords = null;
    state.fullCompileBackup = null;
    state.editingTableRange = null;
    updateTableEditBanner();
    hideSelectionToolbar();
    if ($('#liveMathBar')) $('#liveMathBar').hidden = true;
    if ($('#sectionBreadcrumb')) $('#sectionBreadcrumb').hidden = true;
    if ($('#statsPopover')) $('#statsPopover').hidden = true;
    // localStorage 里记的主文件属于上一个项目时必须忽略，否则新文件夹一打开就编译一个不存在的主文件
    const savedRoot = (() => { try { return localStorage.getItem(`yantai:rootFile:${state.projectRoot}`); } catch { return null; } })();
    state.rootFile = (savedRoot && state.files.some(file => file.path === savedRoot && file.path.endsWith('.tex')))
      ? savedRoot
      : (state.files.find(file => file.path === 'main.tex')?.path || state.files.find(file => file.path.endsWith('.tex'))?.path || null);
    state.pdfUrl = null;
    state.pdfFingerprint = null;
    state.pdfStale = false;
    state.result = null;
    setDoc('');
    renderAll();
    if (data.truncated) notify('项目文件过多，文件列表只显示前 800 个（可用 ⌘P / ⌘⇧F 精确查找）', 'info');
    const mark = lastWritingPosition();
    if (mark) {
      await openFile(mark.file);
      if (state.projectRoot !== data.projectRoot) return;
      if (state.activeFile === mark.file) {
        const line = editor.state.doc.line(Math.min(mark.line, editor.state.doc.lines));
        const anchor = Math.min(line.from + mark.column, line.to);
        editor.dispatch({ selection: { anchor }, effects: EditorView.scrollIntoView(anchor, { y: 'center' }) });
      }
    }
    if (!state.activeFile && state.rootFile && state.rootFile !== mark?.file) await openFile(state.rootFile);
    if (state.rootFile) void restoreExistingPdf(projectVersion, state.rootFile);
    scheduleReferences(80);
    setTimeout(() => { ensurePdfJs().catch(() => {}); }, 800);
    notify(`已打开 ${state.projectRoot.split('/').filter(Boolean).pop()}`);
    return data.projectRoot;
  } catch (error) { notify(error.message, 'error'); }
}

async function refreshTree() {
  if (!state.projectRoot) return;
  try {
    const data = await request('/api/tree');
    state.files = data.files;
    renderTree(); renderRootPicker(); renderImagePicker();
    scheduleReferences(100);
    notify(data.truncated ? '文件列表已刷新（文件过多，仅显示前 800 个）' : '文件列表已刷新');
  } catch (error) { notify(error.message, 'error'); }
}

async function revealInFinder() {
  if (!state.projectRoot) { notify('请先打开项目文件夹', 'error'); return; }
  try {
    await send('/api/project/reveal', 'POST', {});
  } catch {
    try {
      await navigator.clipboard.writeText(state.projectRoot);
      notify(`已复制路径：${state.projectRoot}`);
    } catch {
      notify(`项目路径：${state.projectRoot}`);
    }
  }
}

async function openFile(file, line = null) {
  if (!file || !state.files.some(item => item.path === file && item.type === 'text')) return;
  if (state.activeFile === file) {
    if (line) jumpToLine(line);
    editor.focus();
    return;
  }
  try {
    // 先把当前文件落盘并存好会话，再发请求：此后每个 await 只认下面的局部快照
    if (state.dirty && !(await saveFile())) return;
    liveImgEditLine = -1;
    const leavingFile = state.activeFile;
    if (leavingFile) {
      fileSessions.set(leavingFile, {
        editorState: editor.state,
        scrollTop: editor.scrollDOM.scrollTop,
        mtimeMs: state.mtimeMs
      });
    }
    const token = ++openFileToken;
    const data = await request(`/api/file?path=${encodeURIComponent(file)}`);
    // 快速连切两个文件时，先返回的那个必须作废，否则屏幕上显示 A、state.activeFile 是 B
    if (token !== openFileToken) return;
    state.activeFile = file;
    state.mtimeMs = data.mtimeMs;
    addOpenTab(file);
    const cached = fileSessions.get(file);
    const reusable = cached
      && Math.abs((cached.mtimeMs || 0) - data.mtimeMs) <= 1
      && cached.editorState.doc.length === data.content.length
      && cached.editorState.doc.toString() === data.content;
    if (reusable) {
      editor.setState(cached.editorState);
      state.dirty = false;
      $('#conflictBar').hidden = true;
      updateOutline();
      refreshEditorDiagnostics();
      renderCursorPosition();
      renderTree(); renderOpenTabs(); renderFileStatus();
      if (!line) {
        const restoreTop = cached.scrollTop || 0;
        requestAnimationFrame(() => { editor.scrollDOM.scrollTop = restoreTop; });
      }
    } else {
      fileSessions.delete(file);
      setDoc(data.content);
      renderTree(); renderOpenTabs(); renderFileStatus();
      if (!line) editor.dispatch({ selection: { anchor: 0 }, scrollIntoView: true });
    }
    if (line) jumpToLine(line);
    editor.focus();
  } catch (error) { notify(error.message, 'error'); }
}

async function saveFile({ silent = false, force = false } = {}) {
  if (!state.activeFile || (!state.dirty && !force)) return true;
  // 在途的 PUT 复用：同一文件绝不并发 PUT（同 mtimeMs 连发两次必被服务端判 409 假冲突）
  const pending = saveInFlight.get(state.activeFile);
  if (pending) return pending;
  clearTimeout(autoSaveTimer);
  // 请求发出前一次性取快照；await 之后全局状态只能在这份内容还是屏幕内容时才回写
  const file = state.activeFile;
  const content = editor.state.doc.toString();
  const mtimeMs = state.mtimeMs;
  const snapshotSession = { editorState: editor.state, scrollTop: editor.scrollDOM.scrollTop };
  const task = (async () => {
    try {
      const data = await send('/api/file', 'PUT', { path: file, content, mtimeMs, force });
      const stillActive = file === state.activeFile;
      if (stillActive) {
        state.mtimeMs = data.mtimeMs;
        // 期间用户可能又打了字：只有屏幕内容仍是刚存的那份才算已保存
        state.dirty = editor.state.doc.toString() !== content;
        $('#conflictBar').hidden = true;
      }
      const previous = fileSessions.get(file);
      fileSessions.set(file, {
        editorState: previous?.editorState || snapshotSession.editorState,
        scrollTop: previous?.scrollTop ?? snapshotSession.scrollTop,
        mtimeMs: data.mtimeMs
      });
      if (stillActive) {
        renderFileStatus();
        if (!silent) notify(force ? '已覆盖保存到磁盘' : '已保存', force ? 'success' : 'info');
      }
      scheduleReferences(250);
      return true;
    } catch (error) {
      if (error.status === 409 && file === state.activeFile) $('#conflictBar').hidden = false;
      if (file === state.activeFile) notify(error.message, 'error');
      return false;
    } finally {
      saveInFlight.delete(file);
    }
  })();
  saveInFlight.set(file, task);
  return task;
}

async function reloadActiveFileFromDisk() {
  if (!state.activeFile) return;
  const file = state.activeFile;
  try {
    const data = await request(`/api/file?path=${encodeURIComponent(file)}`);
    if (file !== state.activeFile) return;
    openFileToken++;
    state.mtimeMs = data.mtimeMs;
    fileSessions.delete(file);
    setDoc(data.content);
    renderFileStatus();
    scheduleReferences(200);
    notify('已重新加载磁盘最新内容', 'success');
  } catch (error) {
    notify(error.message, 'error');
  }
}

let externalCheckInFlight = false;
async function checkExternalChange({ quiet = true } = {}) {
  if (!state.activeFile || !state.projectRoot || state.compiling || externalCheckInFlight) return;
  if (saveInFlight.has(state.activeFile)) return;
  const file = state.activeFile;
  externalCheckInFlight = true;
  try {
    const data = await request(`/api/file?path=${encodeURIComponent(file)}`);
    // 切文件 / 又开着保存：这次结果已经不属于当前屏幕上的内容了
    if (file !== state.activeFile || saveInFlight.has(file)) return;
    if (Math.abs((state.mtimeMs || 0) - data.mtimeMs) <= 1) return;
    if (!state.dirty) {
      // iCloud / OneDrive 同步或 Tectonic 写同目录都会碰 mtime。内容没变就只刷新 mtime，
      // 绝不能重建文档，否则撤销栈整篇作废、光标跳回顶部，还误报「已自动载入」。
      if (data.content === editor.state.doc.toString()) {
        state.mtimeMs = data.mtimeMs;
        const session = fileSessions.get(file);
        if (session) session.mtimeMs = data.mtimeMs;
        return;
      }
      state.mtimeMs = data.mtimeMs;
      fileSessions.delete(file);
      setDoc(data.content, { keepView: true });
      editRevision++;
      state.pdfDirtySinceCompile = true;
      updatePdfStatusIndicators();
      renderFileStatus();
      scheduleReferences(200);
      notify(`检测到外部修改，已自动载入 ${file}`, 'success');
    } else if (data.content !== editor.state.doc.toString()) {
      // Keep the stale mtime so the server's conflict guard still protects later saves
      $('#conflictBar').hidden = false;
      if (!quiet) notify('文件已在外部被修改，请选择保留哪一份', 'error');
    } else {
      state.mtimeMs = data.mtimeMs;
    }
  } catch {
    // File may have been deleted or renamed externally; keep the editor as-is
  } finally {
    externalCheckInFlight = false;
  }
}

async function revealPdfInFinder() {
  if (!state.projectRoot || !state.rootFile) { notify('请先编译生成 PDF', 'error'); return; }
  try {
    await send('/api/pdf/reveal', 'POST', { rootFile: state.rootFile });
    notify('已在 Finder 中高亮选中生成的 PDF');
  } catch (error) {
    notify(error.message, 'error');
  }
}

async function cleanBuildArtifacts() {
  if (!state.projectRoot) { notify('请先打开项目文件夹', 'error'); return; }
  if (state.compiling) { notify('编译正在进行，请稍候再清理', 'error'); return; }
  try {
    await send('/api/build/clean', 'POST', {});
    state.pdfUrl = null;
    state.pdfFingerprint = null;
    state.pdfStale = false;
    state.result = null;
    state.fullCompileBackup = null;
    populateFileDiagnostics([]);
    renderResult();
    notify('已清空所有过程 PDF 与编译缓存', 'success');
  } catch (error) {
    notify(error.message, 'error');
  }
}

function jumpToLine(number) {
  const safeLine = Math.max(1, Math.min(number, editor.state.doc.lines));
  const line = editor.state.doc.line(safeLine);
  editor.dispatch({
    selection: { anchor: line.from },
    effects: EditorView.scrollIntoView(line.from, { y: 'center' })
  });
  editor.focus();
  requestAnimationFrame(() => {
    const domAt = editor.domAtPos(line.from);
    const lineEl = domAt?.node?.nodeType === 1 ? domAt.node.closest('.cm-line') : domAt?.node?.parentElement?.closest('.cm-line');
    if (lineEl) {
      lineEl.classList.remove('flash-target-line');
      void lineEl.offsetWidth;
      lineEl.classList.add('flash-target-line');
    }
  });
}

// 「编译中」期间编译按钮保持禁用，取消入口单独放旁边，避免把主按钮的文案改成两种语义
const compileButtonHtml = $('#compileButton').innerHTML;
const cancelCompileButtonHtml = $('#cancelCompileButton').innerHTML;

function makeCompileToken() {
  const uuid = globalThis.crypto?.randomUUID?.();
  if (typeof uuid === 'string' && /^[A-Za-z0-9._-]{1,64}$/.test(uuid)) return uuid;
  // 非安全上下文没有 randomUUID，退而拼一个仍满足契约字符集限制的 token
  const rand = () => Math.random().toString(36).slice(2, 10);
  return `c-${Date.now().toString(36)}-${rand()}${rand()}`.slice(0, 64);
}

let compileElapsedTimer = null;
let compileStartedAt = 0;

function setCompileBusy(busy, label) {
  state.compiling = busy;
  clearInterval(compileElapsedTimer);
  compileElapsedTimer = null;
  const compileButton = $('#compileButton');
  const cancelButton = $('#cancelCompileButton');
  compileButton.disabled = busy || !state.rootFile;
  compileButton.innerHTML = busy ? `<span class="spinner"></span> ${label}` : compileButtonHtml;
  cancelButton.hidden = !busy;
  cancelButton.disabled = false;
  cancelButton.innerHTML = cancelCompileButtonHtml;
  if (busy) {
    compileStartedAt = Date.now();
    const baseLabel = (label || '编译中').replace(/…$/, '');
    compileElapsedTimer = setInterval(() => {
      if (!state.compiling) {
        clearInterval(compileElapsedTimer);
        compileElapsedTimer = null;
        return;
      }
      const secs = ((Date.now() - compileStartedAt) / 1000).toFixed(1);
      const slowTip = (Date.now() - compileStartedAt) > 4500 ? ' · 首次下宏包请稍候' : '';
      compileButton.innerHTML = `<span class="spinner"></span> ${baseLabel} ${secs}s${slowTip}`;
    }, 200);
  } else {
    state.compileToken = null;
    scheduleAutoSave();
  }
  updatePdfStatusIndicators();
}

// POST /api/compile/cancel {token}；未命中（已结束的编译）按契约也是 200，忽略即可
function cancelCurrentCompile() {
  const token = state.compileToken;
  clearTimeout(autoBuildTimer);
  if (!token) return;
  $('#cancelCompileButton').disabled = true;
  $('#cancelCompileButton').textContent = '正在取消…';
  send('/api/compile/cancel', 'POST', { token }, { label: '取消编译' }).catch(() => {});
}

// 契约 §3/§7：pdfFresh 才允许切预览，pdfStale 保持不动，绝不把上一版 PDF 当新结果
function applyCompileFreshness(result) {
  if (result.pdfAvailable && result.pdfFresh) {
    state.pdfUrl = result.pdfUrl;
    state.pdfFingerprint = result.pdfFingerprint;
    state.pdfStale = false;
  } else if (result.pdfAvailable) {
    state.pdfStale = true;
  } else {
    state.pdfUrl = null;
    state.pdfFingerprint = null;
    state.pdfStale = false;
  }
}

function recordCompileHistory(result) {
  const errCount = (result?.diagnostics || []).filter(d => d.kind === 'error').length;
  const now = new Date();
  const time = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}:${String(now.getSeconds()).padStart(2, '0')}`;
  state.compileHistory.unshift({
    ok: Boolean(result?.ok),
    durationMs: result?.durationMs || 0,
    errCount,
    time
  });
  if (state.compileHistory.length > 5) state.compileHistory.length = 5;
  renderCompileHistory();
}

function renderCompileHistory() {
  const bar = $('#compileHistoryBar');
  if (!bar) return;
  if (!state.compileHistory.length) {
    bar.hidden = true;
    return;
  }
  bar.hidden = false;
  bar.replaceChildren();
  const label = document.createElement('span');
  label.className = 'compile-history-label';
  label.textContent = '最近编译';
  bar.append(label);
  for (const h of state.compileHistory) {
    const pill = document.createElement('span');
    pill.className = `compile-history-pill ${h.ok ? 'ok' : 'fail'}`;
    const sec = h.durationMs ? `${(h.durationMs / 1000).toFixed(1)}s` : '-';
    pill.textContent = `${h.ok ? '✓' : '✕'} ${sec}${!h.ok && h.errCount ? ` (${h.errCount}错)` : ''}`;
    pill.title = `${h.time} · ${h.ok ? '编译成功' : `编译失败（${h.errCount} 处错误）`} · 耗时 ${sec}`;
    bar.append(pill);
  }
}

let autoBuildTimer;
let editRevision = 0;
function scheduleAutoBuild() {
  clearTimeout(autoBuildTimer);
  const version = projectVersion;
  const root = state.rootFile;
  autoBuildTimer = setTimeout(function run() {
    if (version !== projectVersion || root !== state.rootFile || !state.autoCompile || state.dirty) return;
    if (state.compiling) {
      autoBuildTimer = setTimeout(run, 300);
      return;
    }
    compile({ silent: true, silentSuccess: true, allowReuse: true });
  }, 350);
}

async function compile({ silentSuccess = false, silent = false, allowReuse = false } = {}) {
  clearTimeout(autoBuildTimer);
  if (!state.projectRoot || state.compiling || !state.rootFile) return;
  const version = projectVersion;
  if (state.dirty && !(await saveFile({ silent: true }))) return;
  if (version !== projectVersion || !state.rootFile || state.compiling) return;
  // 保存期间用户可能换了主文件：之后都认这份快照，回来时主文件若已变就丢掉这次结果
  const rootAtStart = state.rootFile;
  const revision = editRevision;
  const token = makeCompileToken();
  state.fullCompileBackup = null;
  // 标志只包住真正在途的这一个请求；之前放在 await 之前会在 saveFile 返回 false 时永久泄漏
  state.compiling = true;
  state.compileToken = token;
  setCompileBusy(true, '编译中…');
  $('#previewCaption').textContent = '正在编译…';
  let result;
  try {
    result = await send('/api/compile', 'POST', { rootFile: rootAtStart, token, allowReuse }, { signal: AbortSignal.timeout(COMPILE_MAX_MS + 10_000) });
  } catch (error) {
    if (version !== projectVersion) return;
    if (error.status === 409) {
      // 服务端已有编译任务：自动编译静默跳过，手动点提示一句。
      // 409 走服务端统一 errorEnvelope（{ error: '…' }）：直接显示服务端给的原因，比写死文案准
      if (!silent) notify(error.message || '已有编译任务正在进行，请稍候', 'error');
    } else {
      notify(error.message, 'error');
      $('#previewCaption').textContent = '编译未完成';
    }
    return;
  } finally {
    setCompileBusy(false);
  }
  if (version !== projectVersion) return;
  if (result.cancelled) {
    // 取消：保留原有的 result / pdfUrl，只提示一句
    renderResult({ keepPdf: true });
    notify('已取消编译', 'info');
    return;
  }
  if (rootAtStart !== state.rootFile) {
    notify('已切换主文件，这次编译结果已忽略', 'info');
    return;
  }
  const wasSnippet = Boolean(state.result?.snippet);
  // 用服务端内容指纹判断，不再比 URL 字符串：同一毫秒编译两次也不会停在上一版
  const unchanged = !wasSnippet && result.pdfAvailable && Boolean(state.pdfUrl) && result.pdfFingerprint === state.pdfFingerprint;
  state.result = result;
  if (result.ok) state.pdfDirtySinceCompile = state.dirty || editRevision !== revision;
  recordCompileHistory(result);
  applyCompileFreshness(result);
  populateFileDiagnostics(result.diagnostics || []);
  renderResult({ keepPdf: unchanged });
  if (!result.ok) {
    if (state.focusMode) toggleFocusMode(false);
    showTab('logs');
  } else {
    if (state.tab === 'logs') showTab('preview');
    if (state.autoSyncPdf && result.synctexAvailable && state.activeFile?.endsWith('.tex')) {
      setTimeout(() => { if (version === projectVersion && !state.compiling) syncCursorToPdf({ quiet: true }); }, 160);
    }
    if (state.autoSnapshotOnCompile && !result.cached) {
      send('/api/snapshots', 'POST', { trigger: 'compile', label: `编译通过 · ${rootAtStart}` }).catch(() => {});
    }
  }
  if (!silentSuccess || !result.ok) {
    const timeTag = result.durationMs ? ` (${(result.durationMs / 1000).toFixed(1)}s)` : '';
    notify(result.ok ? `编译完成${timeTag}` : '编译失败，请查看日志（按 ⌘⇧E 跳转错误行）', result.ok ? 'success' : 'error');
  }
}

async function compileSnippet({ source, editorFile, fromLine, toLine, bodyStart }) {
  if (!state.projectRoot || state.compiling) return;
  const version = projectVersion;
  const rootAtStart = state.rootFile;
  const token = makeCompileToken();
  if (!state.result?.snippet && (state.pdfUrl || state.result)) {
    state.fullCompileBackup = {
      result: state.result,
      pdfUrl: state.pdfUrl,
      pdfFingerprint: state.pdfFingerprint
    };
  }
  state.compiling = true;
  state.compileToken = token;
  setCompileBusy(true, '选段编译中…');
  $('#previewCaption').textContent = `正在极速编译选段（第 ${fromLine}–${toLine} 行）…`;
  let result;
  try {
    result = await send('/api/compile/snippet', 'POST', {
      source,
      editorFile,
      fromLine,
      bodyStart,
      rootFile: rootAtStart,
      token
    }, { signal: AbortSignal.timeout(COMPILE_MAX_MS + 10_000) });
  } catch (error) {
    if (version !== projectVersion) return;
    // 409 的响应体是服务端统一 errorEnvelope，直接念服务端的原因
    if (error.status === 409) notify(error.message || '已有编译任务正在进行，请稍候', 'error');
    else notify(error.message, 'error');
    $('#previewCaption').textContent = '选段编译未完成';
    return;
  } finally {
    setCompileBusy(false);
  }
  if (version !== projectVersion) return;
  if (result.cancelled) {
    renderResult({ keepPdf: true });
    notify('已取消选段编译', 'info');
    return;
  }
  if (rootAtStart !== state.rootFile) {
    notify('已切换主文件，这次编译结果已忽略', 'info');
    return;
  }
  result.snippetMeta = { editorFile, fromLine, toLine };
  state.result = result;
  if (result.pdfAvailable && result.pdfFresh) {
    state.pdfUrl = result.pdfUrl;
    state.pdfFingerprint = result.pdfFingerprint;
    state.pdfStale = false;
  } else if (result.pdfAvailable) {
    state.pdfStale = true;
  } else if (!result.ok) {
    state.pdfUrl = null;
    state.pdfFingerprint = null;
    state.pdfStale = false;
  }
  if (!result.ok) populateFileDiagnostics(result.diagnostics || []);
  if (state.focusMode) toggleFocusMode(false);
  renderResult({ keepPdf: false });
  if (!result.ok) showTab('logs');
  else showTab('preview');
  const timeTag = result.durationMs ? ` (${(result.durationMs / 1000).toFixed(1)}s)` : '';
  notify(result.ok ? `选段预览完成${timeTag}` : '选段编译失败，请检查选中语法是否完整', result.ok ? 'success' : 'error');
}

function exitSnippetPreview() {
  if (state.fullCompileBackup) {
    state.result = state.fullCompileBackup.result;
    state.pdfUrl = state.fullCompileBackup.pdfUrl;
    state.pdfFingerprint = state.fullCompileBackup.pdfFingerprint;
    state.fullCompileBackup = null;
    populateFileDiagnostics(state.result?.diagnostics || []);
    renderResult({ keepPdf: false });
    notify('已返回全文 PDF 预览');
  } else {
    state.result = null;
    state.pdfUrl = null;
    renderResult({ keepPdf: false });
    if (state.rootFile) compile();
  }
}

function setSidebarMode(mode) {
  state.sidebarMode = mode;
  document.querySelectorAll('[data-side]').forEach(btn => btn.classList.toggle('active', btn.dataset.side === mode));
  $('#filesSidePane').hidden = mode !== 'files';
  $('#outlineSidePane').hidden = mode !== 'outline';
  if (mode !== 'outline') return;
  // 连点标签 / 与 ⌘\\ 折叠同时触发时只重建一次；rAF 里重建才不会卡住这次点击的绘制
  lastOutlineCursorLine = -1;
  if (outlineRenderFrame) cancelAnimationFrame(outlineRenderFrame);
  outlineRenderFrame = requestAnimationFrame(() => {
    outlineRenderFrame = 0;
    renderOutline();
  });
}

let outlineRenderDirty = false;
let referencesRenderDirty = false;

function getEffectiveOutline() {
  if (state.outlineMode === 'file' || !state.projectOutline.length) {
    return state.outline;
  }
  if (!state.activeFile?.endsWith('.tex')) return state.projectOutline;
  // Splice live unsaved headings of the active file into the project-wide outline at its first occurrence
  const hasActiveInProject = state.projectOutline.some(item => item.file === state.activeFile);
  if (!hasActiveInProject) {
    return [...state.projectOutline, ...state.outline];
  }
  const merged = [];
  let inserted = false;
  for (const item of state.projectOutline) {
    if (item.file === state.activeFile) {
      if (!inserted) {
        merged.push(...state.outline);
        inserted = true;
      }
    } else {
      merged.push(item);
    }
  }
  return merged;
}

function currentOutlineIndex(items) {
  if (!state.activeFile || !items.length) return -1;
  const cursorLine = editor.state.doc.lineAt(editor.state.selection.main.head).number;
  let current = -1;
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (item.file === state.activeFile && item.line <= cursorLine) current = i;
  }
  return current;
}

function updateOutline() {
  state.outline = (state.activeFile && state.activeFile.endsWith('.tex'))
    ? parseBufferOutline(null, state.activeFile, editor.state.doc)
    : [];
  const effective = getEffectiveOutline();
  $('#outlineCount').textContent = effective.length ? String(effective.length) : '';
  // 大纲面板没露出时不重建几百个节点；切过去时 setSidebarMode 负责重建
  if (state.sidebarMode === 'outline') renderOutline(effective);
  scheduleSectionBreadcrumb();
}

function moveOutlineSectionBlock(fromIdx, toIdx, placeAfter) {
  if (!state.activeFile?.endsWith('.tex')) return;
  const doc = editor.state.doc;
  const fileItems = parseBufferOutline(doc.toString(), state.activeFile);
  if (fromIdx < 0 || fromIdx >= fileItems.length || toIdx < 0 || toIdx >= fileItems.length || fromIdx === toIdx) return;
  const src = findSectionBlockRange(doc, fileItems, fromIdx);
  const dst = findSectionBlockRange(doc, fileItems, toIdx);
  // Prevent dropping a section inside itself
  if (dst.startLine >= src.startLine && dst.startLine <= src.endLine) {
    notify('不能把章节拖到它自己的子章节内部', 'info');
    return;
  }
  const lines = doc.toString().split('\n');
  const srcCount = src.endLine - src.startLine + 1;
  const block = lines.splice(src.startLine - 1, srcCount);
  let insertAt = placeAfter ? dst.endLine : (dst.startLine - 1);
  if (src.startLine - 1 < insertAt) insertAt -= srcCount;
  insertAt = Math.max(0, Math.min(lines.length, insertAt));
  lines.splice(insertAt, 0, ...block);
  const nextText = lines.join('\n');
  if (nextText === doc.toString()) return;
  editor.dispatch({ changes: { from: 0, to: doc.length, insert: nextText } });
  updateOutline();
  jumpToLine(insertAt + 1);
  notify(`已移动章节「${fileItems[fromIdx].title}」（可用 ⌘Z 撤销）`, 'success');
}

let draggedOutlineIndex = -1;

function renderOutline(precomputed) {
  const container = $('#outlineTree');
  if (!container) return;
  if (state.sidebarMode !== 'outline') {
    outlineRenderDirty = true;
    return;
  }
  outlineRenderDirty = false;
  document.querySelectorAll('[data-outline-scope]').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.outlineScope === state.outlineMode);
  });
  container.replaceChildren();
  const filterWrap = $('#outlineFilterWrap');
  if (!state.projectRoot) {
    if (filterWrap) filterWrap.hidden = true;
    const empty = document.createElement('div'); empty.className = 'tree-empty'; empty.textContent = '请先打开项目查看章节大纲。'; container.append(empty); return;
  }
  const allItems = precomputed || getEffectiveOutline();
  if (filterWrap) filterWrap.hidden = allItems.length < 6 && !state.outlineFilter;
  if (!allItems.length) {
    const empty = document.createElement('div');
    empty.className = 'tree-empty';
    empty.textContent = state.outlineMode === 'file' ? '当前文件还没有章节标题（可切换到“全篇大纲”查看各章结构）。' : '项目中还没有 \\chapter 或 \\section 标题。';
    container.append(empty);
    return;
  }
  const q = state.outlineFilter.trim().toLowerCase();
  const current = currentOutlineIndex(allItems);
  const entries = allItems
    .map((item, index) => ({ item, index }))
    .filter(({ item }) => !q || item.title.toLowerCase().includes(q) || (item.file || '').toLowerCase().includes(q));
  if (!entries.length) {
    const empty = document.createElement('div');
    empty.className = 'tree-empty';
    empty.textContent = '没有匹配的章节标题。';
    container.append(empty);
    return;
  }
  const multiFile = new Set(allItems.map(i => i.file)).size > 1;
  const canDragReorder = !q && state.activeFile?.endsWith('.tex') && (state.outlineMode === 'file' || !multiFile);
  lastOutlineCursorLine = state.activeFile ? editor.state.doc.lineAt(editor.state.selection.main.head).number : -1;
  const fragment = document.createDocumentFragment();
  for (const { index, item } of entries) {
    const button = document.createElement('button');
    button.className = `outline-item level-${item.level}` + (index === current ? ' current' : '');
    button.dataset.outlineIndex = String(index);
    button.title = canDragReorder ? `${item.title} (${item.file}:${item.line}) · 可拖拽调整章节顺序` : `${item.title} (${item.file}:${item.line})`;
    if (canDragReorder && item.file === state.activeFile) {
      button.draggable = true;
      const grip = document.createElement('span');
      grip.className = 'outline-grip';
      grip.setAttribute('aria-hidden', 'true');
      grip.textContent = '⋮⋮';
      button.append(grip);
      button.addEventListener('dragstart', e => {
        draggedOutlineIndex = index;
        button.classList.add('is-dragging');
        if (e.dataTransfer) { e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', String(index)); }
      });
      button.addEventListener('dragend', () => {
        draggedOutlineIndex = -1;
        button.classList.remove('is-dragging');
        container.querySelectorAll('.drop-before, .drop-after').forEach(el => el.classList.remove('drop-before', 'drop-after'));
      });
      button.addEventListener('dragover', e => {
        if (draggedOutlineIndex < 0 || draggedOutlineIndex === index) return;
        e.preventDefault();
        const rect = button.getBoundingClientRect();
        const after = (e.clientY - rect.top) > rect.height / 2;
        button.classList.toggle('drop-before', !after);
        button.classList.toggle('drop-after', after);
      });
      button.addEventListener('dragleave', () => {
        button.classList.remove('drop-before', 'drop-after');
      });
      button.addEventListener('drop', e => {
        e.preventDefault();
        const fromIdx = draggedOutlineIndex;
        const rect = button.getBoundingClientRect();
        const after = (e.clientY - rect.top) > rect.height / 2;
        button.classList.remove('drop-before', 'drop-after');
        draggedOutlineIndex = -1;
        if (fromIdx >= 0 && fromIdx !== index) moveOutlineSectionBlock(fromIdx, index, after);
      });
    }
    const title = document.createElement('span');
    title.className = 'outline-title';
    title.textContent = item.title;
    const metaWrap = document.createElement('span');
    metaWrap.className = 'outline-meta';
    if (multiFile && item.file) {
      const fileTag = document.createElement('span');
      fileTag.className = 'outline-file-tag';
      fileTag.textContent = item.file.split('/').pop().replace(/\.tex$/i, '');
      metaWrap.append(fileTag);
    }
    const lineTag = document.createElement('span');
    lineTag.className = 'outline-line';
    lineTag.textContent = `L${item.line}`;
    metaWrap.append(lineTag);
    button.append(title, metaWrap);
    button.addEventListener('click', () => {
      if (item.file && item.file !== state.activeFile) openFile(item.file, item.line);
      else jumpToLine(item.line);
    });
    fragment.append(button);
  }
  container.append(fragment);
}

// 只在光标进入新行时刷新大纲高亮：一次线性扫描 + 一次 class 切换，不再 O(n²) 重建
function highlightOutlineAtCursor() {
  if (state.sidebarMode !== 'outline' || !state.activeFile) return;
  const cursorLine = editor.state.doc.lineAt(editor.state.selection.main.head).number;
  if (cursorLine === lastOutlineCursorLine) return;
  lastOutlineCursorLine = cursorLine;
  const current = currentOutlineIndex(getEffectiveOutline());
  const container = $('#outlineTree');
  if (!container) return;
  if (outlineHighlightFrame) cancelAnimationFrame(outlineHighlightFrame);
  outlineHighlightFrame = requestAnimationFrame(() => {
    outlineHighlightFrame = 0;
    container.querySelectorAll('.outline-item').forEach(button => {
      button.classList.toggle('current', Number(button.dataset.outlineIndex) === current);
    });
  });
}

// 字数统计的三个正则本身线性，但 100 页中文正文连乘每次光标移动就是几十毫秒级卡顿。
// 结果按「文件 + doc 版本」缓存：doc 没变直接复用，光标移动只重算选区那一小段。
let wordCountsEpoch = 0;
const statsCache = {
  doc: null,
  cjk: 0,
  words: 0,
  total: 0,
  selectionKey: '',
  selectionTotal: 0,
  projectTag: ''
};

// 去掉未转义的 % 之后的行内注释。扫描实现，语义与服务端 computePlainWordStats 的
// (?<!\\)%.* 完全一致：只要前一个字符是反斜杠就不算注释（含 `\\%` 这种情况）。

// 三个替换正则都是线性量级；100 页正文单次约几毫秒，配合上面的版本缓存后只在防抖里跑

// Single-pass O(N) zero-allocation CJK + Latin word counter (20x faster than chained full-doc regex replaces on 200KB+ files)

function renderAll() {
  $('#emptyOpen').textContent = state.projectRoot ? '切换论文文件夹' : '打开已有论文';
  $('#projectName').textContent = state.projectRoot ? state.projectRoot.split('/').filter(Boolean).pop() : '尚未打开项目';
  $('#projectPath').textContent = state.projectRoot || '打开本机文件夹后，文件会显示在这里。';
  $('#newFile').disabled = !state.projectRoot;
  $('#compileButton').disabled = state.compiling || !state.rootFile;
  renderRecentProjects();
  renderTree(); renderOpenTabs(); renderOutline(); renderRootPicker(); renderImagePicker(); renderMathPalette(); renderFileStatus(); renderResult();
}

function syncTemplatesSection() {
  const section = $('#templatesSection');
  const body = $('#templatesBody');
  const btn = $('#toggleTemplatesBtn');
  const arrow = $('#templatesFoldArrow');
  if (!section || !body || !btn || !arrow) return;
  const open = !state.projectRoot || state.templatesExpanded;
  body.hidden = !open;
  section.classList.toggle('collapsed', !open);
  btn.setAttribute('aria-expanded', open ? 'true' : 'false');
  arrow.textContent = open ? '▾' : '▸';
}

let treeRenderedSignature = '';

function updateTreeRowDecoration(row, filePath) {
  const button = row.querySelector('.tree-file');
  if (!button) return;
  button.classList.toggle('active', state.activeFile === filePath);

  let dot = button.querySelector('.tree-diag-dot');
  const diags = fileDiagnostics.get(filePath) || [];
  if (diags.length) {
    const hasErr = diags.some(d => d.kind === 'error');
    if (!dot) {
      dot = document.createElement('span');
      const existingBadge = button.querySelector('.root-badge');
      if (existingBadge) button.insertBefore(dot, existingBadge);
      else button.append(dot);
    }
    dot.className = 'tree-diag-dot ' + (hasErr ? 'error' : 'warning');
    dot.title = `${diags.length} 条编译${hasErr ? '错误' : '提示'}`;
  } else if (dot) {
    dot.remove();
  }

  let badge = button.querySelector('.root-badge');
  const isRoot = filePath === state.rootFile;
  if (isRoot && !badge) {
    badge = document.createElement('span');
    badge.className = 'root-badge';
    badge.textContent = '主';
    button.append(badge);
  } else if (!isRoot && badge) {
    badge.remove();
  }

  let setRootBtn = row.querySelector('.set-root-btn');
  if (filePath.endsWith('.tex') && !isRoot) {
    if (!setRootBtn) {
      setRootBtn = document.createElement('button');
      setRootBtn.type = 'button';
      setRootBtn.className = 'set-root-btn';
      setRootBtn.dataset.setRoot = filePath;
      setRootBtn.title = `将 ${filePath} 设为编译主文件`;
      setRootBtn.textContent = '设为主';
      row.append(setRootBtn);
    }
  } else if (setRootBtn) {
    setRootBtn.remove();
  }

  let moreBtn = row.querySelector('.tree-more-btn');
  if (!moreBtn) {
    moreBtn = document.createElement('button');
    moreBtn.type = 'button';
    moreBtn.className = 'tree-more-btn';
    moreBtn.dataset.fileMenu = filePath;
    moreBtn.title = `更多操作（插引用 / 重命名 / 删除）`;
    moreBtn.setAttribute('aria-label', `${filePath} 更多操作`);
    moreBtn.textContent = '⋯';
    row.append(moreBtn);
  }
}

function renderTree() {
  syncTemplatesSection();
  const tree = $('#fileTree');
  const filterWrap = $('#treeFilterWrap');
  if (filterWrap) filterWrap.hidden = !state.projectRoot || state.files.length < 6;
  if (!state.projectRoot) {
    treeRenderedSignature = '';
    tree.replaceChildren();
    const empty = document.createElement('div'); empty.className = 'tree-empty'; empty.textContent = '还没有打开项目'; tree.append(empty); return;
  }
  if (!state.files.length) {
    treeRenderedSignature = '';
    tree.replaceChildren();
    const empty = document.createElement('div'); empty.className = 'tree-empty'; empty.textContent = '文件夹里还没有 LaTeX 文件，可以从下方模板开始。'; tree.append(empty); return;
  }
  const filter = state.treeFilter.trim().toLowerCase();
  const visibleFiles = filter ? state.files.filter(f => f.path.toLowerCase().includes(filter)) : state.files;
  if (!visibleFiles.length) {
    treeRenderedSignature = '';
    tree.replaceChildren();
    const empty = document.createElement('div'); empty.className = 'tree-empty'; empty.textContent = '没有匹配该名称的文件。'; tree.append(empty); return;
  }

  const nextSignature = `${state.projectRoot}|${filter}|${[...state.collapsedFolders].sort().join(',')}|${visibleFiles.map(f => `${f.path}:${f.type}`).join(',')}`;
  if (treeRenderedSignature === nextSignature && tree.querySelector('.tree-file-row')) {
    // 目录结构没变（只是切了文件、改了主文件或更新了报错点）：原地更新装饰节点，不再重建几百行 DOM
    tree.querySelectorAll('.tree-file-row').forEach(row => {
      if (row.dataset.path) updateTreeRowDecoration(row, row.dataset.path);
    });
    return;
  }
  treeRenderedSignature = nextSignature;
  tree.replaceChildren();

  const folderCounts = new Map();
  for (const file of visibleFiles) {
    const folder = file.path.split('/').slice(0, -1).join('/');
    if (folder) folderCounts.set(folder, (folderCounts.get(folder) || 0) + 1);
  }

  const fragment = document.createDocumentFragment();
  let previousFolder = '';
  for (const file of visibleFiles) {
    const pieces = file.path.split('/');
    const folder = pieces.slice(0, -1).join('/');
    const isCollapsed = folder && !filter && state.collapsedFolders.has(folder);
    if (folder && folder !== previousFolder) {
      const folderBtn = document.createElement('button');
      folderBtn.type = 'button';
      folderBtn.className = 'folder-row';
      folderBtn.dataset.folder = folder;
      const arrow = isCollapsed ? '▸' : '▾';
      const labelSpan = document.createElement('span');
      labelSpan.textContent = `${arrow}  ${folder}`;
      const countSpan = document.createElement('span');
      countSpan.className = 'folder-count';
      countSpan.textContent = String(folderCounts.get(folder) || 0);
      folderBtn.append(labelSpan, countSpan);
      fragment.append(folderBtn);
      previousFolder = folder;
    }
    if (isCollapsed) continue;

    const row = document.createElement('div');
    row.className = 'tree-file-row';
    row.dataset.path = file.path;
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'tree-file';
    button.dataset.path = file.path;
    button.title = file.type === 'image' ? `${file.path}（点击预览或插入图片）` : file.path;
    const icon = document.createElement('span');
    icon.className = 'tree-icon ' + (file.type === 'image' ? 'image' : file.path.endsWith('.bib') ? 'bib' : 'tex');
    icon.textContent = file.type === 'image' ? '▧' : file.path.endsWith('.bib') ? 'B' : 'T';
    const name = document.createElement('span');
    name.className = 'tree-filename';
    name.textContent = pieces.at(-1);
    button.append(icon, name);
    row.append(button);
    updateTreeRowDecoration(row, file.path);
    fragment.append(row);
  }
  tree.append(fragment);
}

function renderRootPicker() {
  const select = $('#rootFile');
  select.replaceChildren();
  const files = state.files.filter(file => file.path.endsWith('.tex'));
  if (!files.length) select.add(new Option('无 .tex 文件', ''));
  else for (const file of files) select.add(new Option(file.path, file.path));
  select.value = state.rootFile || '';
  select.disabled = !files.length;
}

function renderImagePicker() {
  const select = $('#imageSelect');
  const old = select.value;
  select.replaceChildren();
  const images = state.files.filter(file => file.type === 'image');
  if (!images.length) select.add(new Option('暂无图片，请先导入', ''));
  else for (const file of images) select.add(new Option(file.path, file.path));
  if (images.some(file => file.path === old)) select.value = old;
  updateImageThumb();
}

function updateImageThumb() {
  const file = $('#imageSelect').value;
  const wrap = $('#imageThumbWrap');
  const img = $('#imageThumb');
  const meta = $('#imageThumbMeta');
  if (!file || !/\.(png|jpe?g|svg)$/i.test(file)) {
    wrap.hidden = true;
    img.removeAttribute('src');
    return;
  }
  wrap.hidden = false;
  img.src = `/api/asset?path=${encodeURIComponent(file)}&t=${Date.now()}`;
  meta.textContent = file;
}

function renderCursorPosition() {
  const btn = $('#cursorPos');
  if (!btn) return;
  if (!state.activeFile) {
    btn.hidden = true;
    return;
  }
  btn.hidden = false;
  const head = editor.state.selection.main.head;
  const line = editor.state.doc.lineAt(head);
  const col = head - line.from + 1;
  btn.textContent = `行 ${line.number}, 列 ${col}`;
}

// 光标移动 / 状态刷新都会走这里：doc 版本没变时只重算选区，绝不重跑全篇正则
function renderWordCount() {
  const el = $('#wordCount');
  if (!el) return;
  if (!state.activeFile) {
    statsCache.doc = null;
    statsCache.projectTag = '';
    el.textContent = '';
    el.title = '';
    return;
  }
  const doc = editor.state.doc;
  if (statsCache.doc !== doc) {
    try {
      const stats = computeTextStats(doc.toString());
      statsCache.doc = doc;
      statsCache.selectionKey = '';
      statsCache.cjk = stats.cjk;
      statsCache.words = stats.words;
      statsCache.total = stats.total;
      statsCache.projectTag = '';
      statsCache.projectTagKey = '';
    } catch (error) {
      // 统计失败不能连锁影响编辑，状态栏显示上一次的结果
      console.warn('[砚台] 字数统计失败', error);
      el.textContent = '';
      return;
    }
  }
  const range = editor.state.selection.main;
  let selected = '';
  if (!range.empty) {
    const selectionKey = `${range.from}:${range.to}`;
    if (statsCache.selectionKey !== selectionKey) {
      try {
        statsCache.selectionTotal = computeTextStats(doc.sliceString(range.from, range.to)).total;
        statsCache.selectionKey = selectionKey;
      } catch (error) {
        console.warn('[砚台] 选区字数统计失败', error);
        statsCache.selectionTotal = 0;
        statsCache.selectionKey = selectionKey;
      }
    }
    selected = ` · 选中 ${statsCache.selectionTotal.toLocaleString()} 字`;
  } else {
    statsCache.selectionKey = '';
  }
  // 全篇字数来自服务端扫描（含未保存缓冲），只有结果换了一轮才拼一次
  const projectKey = `${state.activeFile}|${wordCountsEpoch}`;
  if (statsCache.projectTagKey !== projectKey) {
    let projectTag = '';
    if (state.activeFile.endsWith('.tex')) {
      let otherTotal = 0;
      let others = 0;
      for (const [path, entry] of Object.entries(state.wordCounts)) {
        if (path === state.activeFile) continue;
        others++;
        otherTotal += entry?.total || 0;
      }
      if (others > 0) projectTag = ` · 全篇 ${(statsCache.total + otherTotal).toLocaleString()} 字`;
    }
    statsCache.projectTag = projectTag;
    statsCache.projectTagKey = projectKey;
  }
  el.textContent = `本文件 ${statsCache.total.toLocaleString()} 字${statsCache.projectTag}${selected}`;
  el.title = `当前文件：中文 ${statsCache.cjk} 字 · 英文 ${statsCache.words} 词`;
}

function renderFileStatus({ updateWordCount = true } = {}) {
  const label = $('#fileTab');
  label.querySelector('span:last-child').textContent = state.activeFile || '未打开文件';
  label.title = state.activeFile || '';
  const iconEl = label.querySelector('.file-tab-icon');
  if (iconEl) iconEl.textContent = state.activeFile?.endsWith('.bib') ? 'B' : 'T';
  label.classList.toggle('dirty', state.dirty);
  const statusEl = $('#fileStatus');
  statusEl.textContent = state.activeFile
    ? `${state.dirty ? (state.autoSave ? '● 待自动保存' : '● 未保存') : '✓ 已保存'} · ${editor.state.doc.lines} 行`
    : '等待打开文件';
  statusEl.title = state.activeFile ? `当前文件：${state.activeFile}` : '';
  renderCursorPosition();
  if (updateWordCount) renderWordCount();
  const isTex = Boolean(state.activeFile?.endsWith('.tex'));
  $('#saveButton').disabled = !state.dirty;
  $('#saveButton').firstChild.textContent = state.activeFile && !state.dirty ? '✓ 已保存 ' : '保存 ';
  $('#syncToPdfBtn').disabled = !isTex || !state.rootFile;
  $('#snippetCompileBtn').disabled = !isTex;
  const beautifyBtn = $('#beautifySourceBtn');
  if (beautifyBtn) beautifyBtn.disabled = !(isTex || state.activeFile?.endsWith('.bib'));
  $('#emptyEditor').hidden = Boolean(state.activeFile);
  // 同步当前激活标签页的脏标记圆点（不重建整个标签栏）
  const activeTabEl = $('#openTabsBar')?.querySelector('.open-tab.active .open-tab-btn');
  if (activeTabEl) {
    let dirtyDot = activeTabEl.querySelector('.open-tab-dirty');
    if (state.dirty && !dirtyDot) {
      dirtyDot = document.createElement('span');
      dirtyDot.className = 'open-tab-dirty';
      dirtyDot.textContent = '●';
      const diagDot = activeTabEl.querySelector('.tree-diag-dot');
      if (diagDot) activeTabEl.insertBefore(dirtyDot, diagDot);
      else activeTabEl.append(dirtyDot);
    } else if (!state.dirty && dirtyDot) {
      dirtyDot.remove();
    }
  }
}

function showTab(tab) {
  state.tab = tab;
  for (const name of ['preview', 'insert', 'references', 'logs']) {
    $(`#${name === 'preview' ? 'previewPane' : name === 'insert' ? 'insertPane' : name === 'references' ? 'referencesPane' : 'logsPane'}`).hidden = name !== tab;
    document.querySelector(`[data-tab="${name}"]`).classList.toggle('active', name === tab);
  }
  if (tab === 'references') {
    if (referencesRenderDirty) renderReferences({ force: true });
    loadReferences({ silent: true });
  }
  if (tab === 'preview' && pdfDocument) {
    requestAnimationFrame(() => renderPdfView(pdfGeneration, { preserveScroll: true }));
  }
}

function extractUndefinedCommand(item) {
  const msg = item?.message || '';
  const paren = msg.match(/\(([^)]+)\)\s*$/)?.[1] || '';
  const cmds = [...paren.matchAll(/\\([A-Za-z@]+)/g)].map(m => m[1]);
  if (cmds.length) return cmds[cmds.length - 1];
  if (item?.file === state.activeFile && item?.line && editor?.state?.doc) {
    const safe = Math.max(1, Math.min(item.line, editor.state.doc.lines));
    const lineText = stripLatexCommentFromLine(editor.state.doc.line(safe).text);
    const lineCmds = [...lineText.matchAll(/\\([A-Za-z@]{3,})/g)].map(m => m[1]);
    for (const c of lineCmds) {
      if (findClosestLatexCommand(c)) return c;
    }
  }
  return '';
}

function resolveDiagnosticQuickFix(item) {
  const msg = item?.message || '';
  if (/Undefined control sequence/i.test(msg)) {
    const paren = msg.match(/\(([^)]+)\)\s*$/)?.[1] || '';
    const cmds = [...paren.matchAll(/\\([A-Za-z@]+)/g)].map(m => m[1]);
    for (let i = cmds.length - 1; i >= 0; i--) {
      const pkg = commandPackageMap.get(cmds[i]);
      if (pkg) return { kind: 'add-package', pkg, label: `⚡ 一键添加 \\usepackage{${pkg}}` };
    }
    const wrongCmd = extractUndefinedCommand(item);
    const rightCmd = findClosestLatexCommand(wrongCmd);
    if (wrongCmd && rightCmd && item.file && item.line) {
      return {
        kind: 'replace-command-typo',
        wrong: wrongCmd,
        right: rightCmd,
        file: item.file,
        line: item.line,
        label: `⚡ 一键改为 \\${rightCmd}`
      };
    }
  }
  const undefEnv = msg.match(/Environment\s+([A-Za-z*]+)\s+undefined/i);
  if (undefEnv) {
    const pkg = commandPackageMap.get(undefEnv[1].replace(/\*$/, ''));
    if (pkg) return { kind: 'add-package', pkg, label: `⚡ 一键添加 \\usepackage{${pkg}}` };
  }
  const envMismatch = msg.match(/\\begin\{([^}]+)\}.*ended by \\end\{([^}]+)\}/i);
  if (envMismatch && item.file && item.line) {
    return {
      kind: 'fix-end-env',
      expected: envMismatch[1],
      actual: envMismatch[2],
      file: item.file,
      line: item.line,
      label: `⚡ 一键将 \\end{${envMismatch[2]}} 改为 \\end{${envMismatch[1]}}`
    };
  }
  if (/Misplaced alignment tab character &/i.test(msg) && item.file && item.line) {
    return { kind: 'escape-char', char: '&', file: item.file, line: item.line, label: '⚡ 一键转义该行 & → \\&' };
  }
  if (/Missing \$ inserted/i.test(msg) && item.file && item.line) {
    return { kind: 'escape-underscore', file: item.file, line: item.line, label: '⚡ 一键转义该行正文下划线 _ → \\_' };
  }
  if (/Illegal parameter number/i.test(msg) && item.file && item.line) {
    return { kind: 'escape-char', char: '#', file: item.file, line: item.line, label: '⚡ 一键转义该行 # → \\#' };
  }
  const missingCite = msg.match(/文献引用 \\cite\{([^}]+)\} 在 \.bib 中不存在/);
  if (missingCite) {
    return { kind: 'add-bib', key: missingCite[1], label: `＋ 在 .bib 中新建 ${missingCite[1]}` };
  }
  return null;
}

async function addPackageToPreamble(pkg) {
  const targetFile = state.rootFile || state.activeFile;
  if (!targetFile?.endsWith('.tex')) return false;
  if (state.activeFile !== targetFile) await openFile(targetFile);
  if (state.activeFile !== targetFile) return false;
  const text = editor.state.doc.toString();
  const escPkg = pkg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (new RegExp(`\\\\usepackage(?:\\[[^\\]]*\\])?\\{[^}]*\\b${escPkg}\\b[^}]*\\}`).test(text)) {
    notify(`导言区已包含 \\usepackage{${pkg}}`, 'info');
    return true;
  }
  const docClassMatch = text.match(/\\documentclass(?:\[[^\]]*\])?\{[^}]+\}\r?\n?/);
  if (!docClassMatch) {
    notify(`未在 ${targetFile} 中找到 \\documentclass，请手动添加 \\usepackage{${pkg}}`, 'info');
    return false;
  }
  const insertPos = docClassMatch.index + docClassMatch[0].length;
  editor.dispatch({
    changes: { from: insertPos, to: insertPos, insert: `\\usepackage{${pkg}}\n` },
    selection: { anchor: insertPos },
    scrollIntoView: true
  });
  notify(`已在 ${targetFile} 导言区添加 \\usepackage{${pkg}}，按 ⌘↵ 重新编译`, 'success');
  return true;
}

function escapeUnescapedOutsideMath(lineText, char) {
  let inMath = false;
  let out = '';
  for (let i = 0; i < lineText.length; i++) {
    const ch = lineText[i];
    if (ch === '%' && (i === 0 || lineText[i - 1] !== '\\')) { out += lineText.slice(i); break; }
    if (ch === '$' && (i === 0 || lineText[i - 1] !== '\\')) { inMath = !inMath; out += ch; continue; }
    if (!inMath && ch === char && (i === 0 || lineText[i - 1] !== '\\')) {
      out += '\\' + char;
    } else {
      out += ch;
    }
  }
  return out;
}

async function applyDiagnosticQuickFix(fix) {
  if (!fix) return;
  if (fix.kind === 'add-package') {
    await addPackageToPreamble(fix.pkg);
    return;
  }
  if (fix.kind === 'add-bib') {
    openQuickBibImport(fix.key);
    return;
  }
  if (fix.file && state.files.some(f => f.path === fix.file)) {
    await openFile(fix.file, fix.line);
  }
  if (!state.activeFile || !fix.line) return;
  const doc = editor.state.doc;
  const safeLine = Math.max(1, Math.min(fix.line, doc.lines));
  const row = doc.line(safeLine);
  let nextText = row.text;
  if (fix.kind === 'fix-end-env') {
    nextText = row.text.replace(`\\end{${fix.actual}}`, `\\end{${fix.expected}}`);
  } else if (fix.kind === 'replace-command-typo') {
    nextText = row.text.replace(`\\${fix.wrong}`, `\\${fix.right}`);
  } else if (fix.kind === 'escape-char') {
    nextText = escapeUnescapedOutsideMath(row.text, fix.char);
  } else if (fix.kind === 'escape-underscore') {
    nextText = escapeUnescapedOutsideMath(row.text, '_');
  }
  if (nextText === row.text) {
    notify('该行未检测到需要自动修改的字符，请手动检查附近语法', 'info');
    return;
  }
  editor.dispatch({ changes: { from: row.from, to: row.to, insert: nextText }, selection: { anchor: row.from }, scrollIntoView: true });
  editor.focus();
  notify(`已自动修复第 ${safeLine} 行（可用 ⌘Z 撤销），按 ⌘↵ 重新编译`, 'success');
}

let lastFixableDiagnostics = [];

async function applyAllDiagnosticQuickFixes() {
  if (!lastFixableDiagnostics.length) return;
  const pkgs = new Set();
  const lineFixes = [];
  for (const fix of lastFixableDiagnostics) {
    if (fix.kind === 'add-package') pkgs.add(fix.pkg);
    else if (fix.kind !== 'add-bib') lineFixes.push(fix);
  }
  let applied = 0;
  for (const pkg of pkgs) {
    if (await addPackageToPreamble(pkg)) applied++;
  }
  // Apply line fixes from bottom to top per file so line numbers never shift
  lineFixes.sort((a, b) => (b.line || 0) - (a.line || 0));
  const seenLine = new Set();
  for (const fix of lineFixes) {
    const key = `${fix.file}:${fix.line}:${fix.kind}`;
    if (seenLine.has(key)) continue;
    seenLine.add(key);
    await applyDiagnosticQuickFix(fix);
    applied++;
  }
  if (applied > 0) notify(`已批量修复 ${applied} 处问题（可用 ⌘Z 撤销），按 ⌘↵ 重新编译`, 'success');
}

function explainCompileErrorPlainChinese(item) {
  if (item.hint) return item.hint;
  const msg = String(item.message || '');
  if (/Undefined control sequence/i.test(msg)) {
    const wrongCmd = extractUndefinedCommand(item);
    const rightCmd = findClosestLatexCommand(wrongCmd);
    if (wrongCmd && rightCmd) {
      return `命令拼写错误：你输入了 \\${wrongCmd}，可能想使用 \\${rightCmd}。`;
    }
    return '新手解读：某个反斜杠命令拼错了，或者导言区忘了加载对应的 \\usepackage 宏包。';
  }
  if (/Missing \$ inserted/i.test(msg)) return '新手解读：正文里可能直接打了下划线 _、上标 ^ 或数学符号，没有用 $...$ 包起来（正文下划线要写 \\_）。';
  if (/Extra alignment tab has been changed/i.test(msg)) return '新手解读：表格某一行的 & 数量超过了列定义（例如写了 3 列 {ccc} 却塞了 4 格数据）。';
  if (/File ended while scanning/i.test(msg)) return '新手解读：前面某处漏掉了闭合的右花括号 } 或 \\end{...}，导致引擎一直读到了文件末尾。';
  if (/Environment .* undefined/i.test(msg)) return '新手解读：这个环境名拼错了，或者需要先在导言区加载对应宏包（如 align 需 amsmath）。';
  if (/Runaway argument/i.test(msg)) return '新手解读：某个命令的花括号 { ... } 没有闭合，检查报错行往上的几行。';
  if (/Missing \} inserted/i.test(msg)) return '新手解读：这一行缺少一个右花括号 }。';
  if (/Missing \\begin\{document\}/i.test(msg)) return '新手解读：正文文字写在了 \\begin{document} 之前，或者导言区有非法字符。';
  if (/Overfull \\hbox/i.test(msg)) return '新手解读：这一行的公式、表格或长英文单词超出了页面右边界，可以适当换行或缩小表格宽度。';
  if (/Citation .* undefined/i.test(msg)) return '新手解读：正文引用的文献 Key 在 .bib 文件里找不到，检查拼写或去右侧「引用」面板导入。';
  if (/Reference .* undefined/i.test(msg)) return '新手解读：\\ref{...} 指向的 \\label 不存在，或需要再编译一次更新交叉引用编号。';
  if (/File .* not found/i.test(msg)) return '新手解读：找不到引用的图片或子文件，检查文件名大小写和相对路径（如 figures/xxx.png）。';
  return '';
}

function renderDiagnosticsList() {
  const result = state.result;
  const allItems = result?.diagnostics || [];
  const errCount = allItems.filter(i => i.kind === 'error').length;
  const warnCount = allItems.filter(i => i.kind !== 'error').length;
  const filterBar = $('#logFilterBar');
  if (filterBar) {
    filterBar.hidden = !(errCount > 0 && warnCount > 0);
    if (filterBar.hidden && state.logFilter !== 'all') state.logFilter = 'all';
    filterBar.querySelectorAll('[data-log-filter]').forEach(btn => {
      const f = btn.dataset.logFilter;
      btn.classList.toggle('active', f === state.logFilter);
      if (f === 'all') btn.textContent = `全部 (${allItems.length})`;
      else if (f === 'error') btn.textContent = `错误 (${errCount})`;
      else if (f === 'warning') btn.textContent = `提示 (${warnCount})`;
    });
  }

  const diagnostics = $('#diagnostics');
  diagnostics.replaceChildren();
  const shown = state.logFilter === 'all' ? allItems : allItems.filter(i => (state.logFilter === 'error' ? i.kind === 'error' : i.kind !== 'error'));
  const fixable = [];
  const seenFixKey = new Set();
  for (const item of shown) {
    const card = document.createElement('div');
    card.className = 'diagnostic ' + item.kind;
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'diagnostic-main';
    const top = document.createElement('span');
    top.className = 'diagnostic-top';
    top.textContent = `${item.kind === 'error' ? '错误' : '提示'}${item.file ? ` · ${item.file}` : ''}${item.line ? `:${item.line}` : ''}`;
    const message = document.createElement('strong');
    message.textContent = item.message;
    button.append(top, message);
    const plainHint = explainCompileErrorPlainChinese(item);
    if (plainHint) {
      const hint = document.createElement('span');
      hint.className = 'diagnostic-hint';
      hint.textContent = `💡 ${plainHint}`;
      button.append(hint);
    }
    button.addEventListener('click', async () => {
      if (item.file && state.files.some(file => file.path === item.file)) await openFile(item.file, item.line);
      else if (item.line && state.rootFile) await openFile(state.rootFile, item.line);
    });
    card.append(button);
    const fix = resolveDiagnosticQuickFix(item);
    if (fix) {
      const dedupKey = fix.kind === 'add-package' ? `pkg:${fix.pkg}` : `${fix.kind}:${fix.file}:${fix.line}`;
      if (fix.kind !== 'add-bib' && !seenFixKey.has(dedupKey)) {
        seenFixKey.add(dedupKey);
        fixable.push(fix);
      }
      const fixBtn = document.createElement('button');
      fixBtn.type = 'button';
      fixBtn.className = 'diag-fix-btn';
      fixBtn.textContent = fix.label;
      fixBtn.addEventListener('click', e => { e.stopPropagation(); applyDiagnosticQuickFix(fix); });
      card.append(fixBtn);
    }
    diagnostics.append(card);
  }
  lastFixableDiagnostics = fixable;
  const fixAllBar = $('#fixAllDiagsBar');
  const fixAllBtn = $('#fixAllDiagsBtn');
  if (fixAllBar && fixAllBtn) {
    fixAllBar.hidden = fixable.length < 2;
    if (fixable.length >= 2) fixAllBtn.textContent = `⚡ 一键修复全部 ${fixable.length} 处可自动修复项`;
  }
  if (result && !shown.length) {
    const empty = document.createElement('div');
    empty.className = 'diagnostic-empty';
    empty.textContent = result.ok ? '没有发现错误。' : '没有提取到具体行号，请查看下方原始输出。';
    diagnostics.append(empty);
  }
  // 服务端最多报 100 条：悄悄截断会让用户以为「就这些错」，按 ⌘⇧E 循环跳转时也会少跳
  const hiddenCount = (result?.diagnosticsTotal || 0) - allItems.length;
  if (result?.diagnosticsTruncated && hiddenCount > 0) {
    const more = document.createElement('div');
    more.className = 'log-hidden-hint';
    more.textContent = `另有 ${hiddenCount} 条未显示，请修复上面的错误后重新编译`;
    diagnostics.append(more);
  }
}

function renderResult({ keepPdf = false } = {}) {
  const result = state.result;
  const count = result?.diagnostics?.filter(item => item.kind === 'error').length || 0;
  const timeInfo = result?.cached ? ' · 复用上次结果' : result?.durationMs ? ` · ${(result.durationMs / 1000).toFixed(1)}s` : '';
  const isSnippet = Boolean(result?.snippet);
  $('#errorCount').textContent = count ? String(count) : '';
  $('#compileSummary').textContent = !result
    ? '编译后会在这里显示错误与完整输出。'
    : result.ok
      ? `${isSnippet ? '选段编译成功' : '编译成功'}${timeInfo}${result.diagnostics.length ? `，有 ${result.diagnostics.length} 条提示` : ''}。`
      : `${isSnippet ? '选段编译失败' : '编译失败'}${count ? `，发现 ${count} 条错误` : ''}。`;
  $('#rawLog').textContent = result?.output || '暂无编译记录。';
  renderDiagnosticsList();

  const snippetBanner = $('#snippetBanner');
  if (snippetBanner) {
    snippetBanner.hidden = !isSnippet;
    if (isSnippet && result?.snippetMeta) {
      $('#snippetBannerText').textContent = `⚡ 选段极速预览 · ${result.snippetMeta.editorFile} 第 ${result.snippetMeta.fromLine}–${result.snippetMeta.toLine} 行`;
    }
  }

  if (state.pdfUrl) {
    const baseName = isSnippet
      ? 'snippet-preview.pdf'
      : (state.rootFile || 'document.tex').split('/').pop().replace(/\.tex$/i, '') + '.pdf';
    // 同一份 PDF 的 full / snippet 是两个入口，用「来源 + 服务端内容指纹」当文档标记，
    // 切回来时一定会重新加载，同一毫秒编译两次也不会停在上一版
    const fingerprintTag = String(result?.pdfFingerprint || '');
    const pdfToken = fingerprintTag
      ? `${isSnippet ? 'snippet' : 'full'}|${fingerprintTag}`
      : `${isSnippet ? 'snippet' : 'full'}|url:${state.pdfUrl}`;
    const pdfSource = isSnippet ? 'snippet' : `full|${state.projectRoot || ''}|${state.rootFile || ''}`;
    const stale = !isSnippet && (state.pdfStale || (result && !result.ok && result.pdfAvailable));
    const restoredTime = result?.restored && result?.mtimeMs
      ? new Date(result.mtimeMs).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })
      : '';
    $('#openPdf').href = state.pdfUrl;
    $('#downloadPdf').href = `${state.pdfUrl}&download=1`;
    $('#downloadPdf').setAttribute('download', baseName);
    $('#revealPdf').hidden = isSnippet;
    $('#previewActions').hidden = false;
    $('#previewControls').hidden = false;
    $('#pdfStage').dataset.stale = stale ? '1' : '0';
    updatePdfStatusIndicators();
    // 编译失败但手里还是同一版 PDF（stale）时不必重拉：重新加载会让预览白屏一下
    loadPdf(state.pdfUrl, { keep: (keepPdf || stale) && Boolean(pdfDocument), token: pdfToken, source: pdfSource });
  } else {
    $('#previewActions').hidden = true;
    $('#previewControls').hidden = true;
    togglePdfSearch(false);
    $('#pdfStage').dataset.stale = '0';
    updatePdfStatusIndicators();
    unloadPdfDocument();
    $('#pdfStage').innerHTML = '<div class="preview-empty"><div class="preview-paper"><span></span><span></span><span></span><span></span></div><h2>预览你的论文</h2><p>选择主文件并点击“编译 PDF”（或选中片段按 ⌘L 极速预览）。</p></div>';
  }
}

// 换文档 / 编译失败清空预览时彻底回收：取消观察器与在途渲染、卸画布、destroy 文档与 worker
function unloadPdfDocument() {
  pdfGeneration++;
  cleanupPdfObserver();
  const stage = $('#pdfStage');
  if (stage) {
    for (const wrap of stage.querySelectorAll('.pdf-page-wrap')) releasePdfCanvas(wrap, { placeholder: false });
  }
  if (pdfDocument) void pdfDocument.loadingTask.destroy().catch(() => {});
  pdfDocument = null;
  pdfLoadedUrl = null;
  pdfLoadedToken = null;
  pdfLoadedSource = null;
  pdfCanvasPages = new Set();
  pdfCanvasBytes = 0;
  pdfFirstPageTop = 0;
  pdfPageStride = 0;
  pdfPage = 1;
  pdfTextCache.clear();
  pdfSearchMatches = [];
  pdfSearchIndex = -1;
}

// 在屏画布上限：A4 @ scale×2 单页 rgba 可达几十 MB，几百页连续滚动必须回收
const PDF_MAX_LIVE_CANVASES = 8;
// 同时最多 2 页在渲染：⌘⇧G 连点翻页时不至于把几十页排进 worker 队列
const PDF_RENDER_CONCURRENCY = 2;
// 无 SyncTeX 记录时的文本近似：懒加载下每页都要取分段，只在有限页内找
const PDF_TEXT_SCAN_LIMIT = 40;
let pdfRenderActive = 0;
const pdfRenderWaiters = [];

function acquirePdfRenderSlot() {
  if (pdfRenderActive < PDF_RENDER_CONCURRENCY) {
    pdfRenderActive++;
    return Promise.resolve();
  }
  return new Promise(resolve => pdfRenderWaiters.push(resolve));
}

function releasePdfRenderSlot() {
  const next = pdfRenderWaiters.shift();
  if (next) next();
  else pdfRenderActive--;
}

function cleanupPdfObserver() {
  if (pdfPageObserver) {
    pdfPageObserver.disconnect();
    pdfPageObserver = null;
  }
  for (const task of pdfRenderTasks.values()) {
    try { task.cancel(); } catch {}
  }
  pdfRenderTasks.clear();
}

// 离屏页回收：把画布摘下来并把尺寸置 0 释放位图内存，wrap 保留占位高度、复位 rendered，
// 滚回来 IntersectionObserver 会重新画（否则空页数组会一直挂着）
function releasePdfCanvas(wrap, { placeholder = true } = {}) {
  if (!wrap) return;
  const page = Number(wrap.dataset.page);
  if (page) pdfCanvasPages.delete(page);
  wrap.querySelectorAll('.pdf-search-highlight').forEach(el => el.remove());
  const canvas = wrap.querySelector('canvas.pdf-canvas');
  if (canvas) {
    pdfCanvasBytes = Math.max(0, pdfCanvasBytes - canvas.width * canvas.height * 4);
    wrap.removeChild(canvas);
    canvas.width = 0;
    canvas.height = 0;
  }
  if (wrap.dataset.rendered === '1') {
    delete wrap.dataset.rendered;
    if (placeholder && !wrap.querySelector('.pdf-page-placeholder')) {
      const ph = document.createElement('span');
      ph.className = 'pdf-page-placeholder';
      ph.textContent = `第 ${page} 页`;
      wrap.prepend(ph);
    }
  }
}

// 在屏画布超过上限时，按离当前页的远近回收最远的几页
function enforcePdfCanvasBudget(stage, activePage) {
  if (pdfCanvasPages.size <= PDF_MAX_LIVE_CANVASES) return;
  const rendered = Array.from(stage.querySelectorAll('.pdf-page-wrap[data-rendered="1"]'));
  if (rendered.length <= PDF_MAX_LIVE_CANVASES) return;
  const activeIndex = rendered.findIndex(wrap => Number(wrap.dataset.page) === activePage);
  const ordered = rendered
    .map((wrap, index) => ({ wrap, distance: activeIndex < 0 ? index : Math.abs(index - activeIndex) }))
    .sort((a, b) => a.distance - b.distance);
  for (const item of ordered.slice(PDF_MAX_LIVE_CANVASES)) {
    releasePdfCanvas(item.wrap);
    if (pdfCanvasPages.size <= PDF_MAX_LIVE_CANVASES) break;
  }
}

async function loadPdf(url, { keep = false, token = null, source = null } = {}) {
  if (!url) return;
  const generation = ++pdfGeneration;
  const stage = $('#pdfStage');
  if (keep && pdfDocument && token && token === pdfLoadedToken && pdfLoadedUrl === url) {
    // 服务端内容指纹一致：PDF 没变，只按当前宽度补一次布局，不重新取文件也不闪屏
    await renderPdfView(generation, { preserveScroll: true });
    return;
  }
  const sameDocumentRecompile = Boolean(pdfDocument && source && source === pdfLoadedSource);
  const prevPageBeforeReload = pdfPage;
  const isFirstLoad = !pdfDocument;
  if (isFirstLoad) stage.innerHTML = '<div class="pdf-loading">正在渲染 PDF…</div>';
  let nextDoc = null;
  try {
    const { getDocument } = await ensurePdfJs();
    if (generation !== pdfGeneration) return;
    // 服务端 sendFile 已支持 Range/ETag：disableAutoFetch 让 100+ 页论文只按需取用到的分段，
    // 不再每次编译都整份下载；附带 cMapUrl / standardFontDataUrl / wasmUrl 确保中文 CID 字体完整渲染；
    // macOS WKWebView (Tauri) / Safari 下开启 disableFontFace，用 PDF.js 矢量路径直绘 xdvipdfmx 嵌入的 Fandol/CJK 字体，彻底避免中文空白。
    const isWebKitOnly = /AppleWebKit/i.test(navigator.userAgent) && !/Chrome|Chromium|Edg/i.test(navigator.userAgent);
    nextDoc = await getDocument({
      url,
      disableAutoFetch: true,
      cMapUrl: '/pdfjs/cmaps/',
      cMapPacked: true,
      standardFontDataUrl: '/pdfjs/standard_fonts/',
      wasmUrl: '/pdfjs/wasm/',
      useSystemFonts: true,
      disableFontFace: isWebKitOnly
    }).promise;
  } catch (error) {
    if (generation !== pdfGeneration) {
      return;
    }
    // 取不到新 PDF：清掉旧文档并明确提示，不能把上一版继续挂在预览里
    unloadPdfDocument();
    stage.innerHTML = '<div class="pdf-loading">预览渲染失败，请点右上角“打开”查看 PDF。</div>';
    notify(`PDF 预览失败：${error.message}`, 'error');
    return;
  }
  if (generation !== pdfGeneration) {
    // 已经有更新的编译在路上了：这份刚取到的文档必须销毁，不能漏 worker 和位图内存
    void nextDoc.loadingTask.destroy().catch(() => {});
    return;
  }
  if (pdfDocument) {
    void pdfDocument.loadingTask.destroy().catch(() => {});
  }
  pdfDocument = nextDoc;
  pdfLoadedUrl = url;
  pdfLoadedToken = token || `url:${url}`;
  pdfLoadedSource = source || null;
  pdfCanvasPages = new Set();
  pdfCanvasBytes = 0;
  pdfTextCache.clear();
  // 同一主文件重编译时保留当前页码与阅读滚动位置；恢复上次编译时按项目+主文件恢复阅读页码（缩页时安全钳制）
  const restoredTargetPage = state.result?.restored ? readStoredPdfPage(state.rootFile) : 1;
  pdfPage = sameDocumentRecompile
    ? Math.max(1, Math.min(prevPageBeforeReload, nextDoc.numPages))
    : Math.max(1, Math.min(restoredTargetPage, nextDoc.numPages));
  updatePdfToolbarControls();
  try {
    await renderPdfView(generation, { preserveScroll: sameDocumentRecompile });
    if (generation === pdfGeneration && !$('#pdfSearchBar').hidden && $('#pdfSearchInput').value.trim()) {
      runPdfSearch({ jumpToFirst: false });
    }
  } catch (error) {
    if (generation !== pdfGeneration) return;
    stage.innerHTML = '<div class="pdf-loading">预览渲染失败，请点右上角“打开”查看 PDF。</div>';
    notify(`PDF 预览失败：${error.message}`, 'error');
  }
}

function saveStoredPdfPage() {
  if (!state.projectRoot || !state.rootFile || state.result?.snippet || !pdfDocument) return;
  try {
    localStorage.setItem(`yantai:pdfPage:${state.projectRoot}:${state.rootFile}`, String(pdfPage));
  } catch {}
}

function readStoredPdfPage(rootFile) {
  if (!state.projectRoot || !rootFile) return 1;
  try {
    const n = Number(localStorage.getItem(`yantai:pdfPage:${state.projectRoot}:${rootFile}`));
    return Number.isFinite(n) && n >= 1 ? Math.floor(n) : 1;
  } catch { return 1; }
}

function updatePdfToolbarControls() {
  if (!pdfDocument) return;
  saveStoredPdfPage();
  const input = $('#pageInput');
  if (document.activeElement !== input) input.value = String(pdfPage);
  input.max = String(pdfDocument.numPages);
  $('#pageTotal').textContent = String(pdfDocument.numPages);
  $('#previousPage').disabled = pdfPage <= 1;
  $('#nextPage').disabled = pdfPage >= pdfDocument.numPages;
  const zoomText = state.pdfFitMode === 'page' && pdfZoom === 1 ? '整页' : `${Math.round((Number(pdfZoom) || 1) * 100)}%`;
  $('#zoomReset').textContent = zoomText;
  $('#togglePdfMode').textContent = state.pdfScrollMode === 'continuous' ? '滚动' : state.pdfScrollMode === 'spread' ? '双页' : '单页';
  $('#togglePdfMode').title = `当前：${state.pdfScrollMode === 'continuous' ? '连续滚动' : state.pdfScrollMode === 'spread' ? '双页对照' : '单页'}（点击循环切换）`;
}

async function renderCanvasIntoWrap(wrap, pageNumber, generation) {
  if (!pdfDocument || generation !== pdfGeneration) return;
  if (wrap.dataset.rendering === '1') return;
  if (wrap.dataset.rendered === '1') return;
  wrap.dataset.rendering = '1';
  await acquirePdfRenderSlot();
  try {
    if (generation !== pdfGeneration) return;
    const page = await pdfDocument.getPage(pageNumber);
    if (generation !== pdfGeneration) return;
    const targetScale = Number(wrap.dataset.scale) || 1;
    const viewport = page.getViewport({ scale: targetScale });
    const baseViewport = page.getViewport({ scale: 1 });
    const canvas = document.createElement('canvas');
    canvas.className = 'pdf-canvas';
    canvas.setAttribute('aria-label', `PDF 第 ${pageNumber} 页`);
    const pixelRatio = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.floor(viewport.width * pixelRatio);
    canvas.height = Math.floor(viewport.height * pixelRatio);
    canvas.style.width = `${Math.floor(viewport.width)}px`;
    canvas.style.height = `${Math.floor(viewport.height)}px`;
    const context = canvas.getContext('2d');
    context.setTransform(pixelRatio, 0, 0, pixelRatio, 0, 0);

    const task = page.render({ canvasContext: context, viewport });
    pdfRenderTasks.set(pageNumber, task);
    try {
      await task.promise;
    } finally {
      pdfRenderTasks.delete(pageNumber);
    }
    if (generation !== pdfGeneration) return;

    // 换页内容时把旧画布也置 0 释放，不要只扔掉引用等 GC
    const previousCanvas = wrap.querySelector('canvas.pdf-canvas');
    if (previousCanvas && previousCanvas !== canvas) releasePdfCanvas(wrap, { placeholder: false });
    const existingHighlight = wrap.querySelector('.pdf-sync-highlight');
    const badge = document.createElement('span');
    badge.className = 'pdf-page-badge';
    badge.textContent = `第 ${pageNumber} / ${pdfDocument.numPages} 页`;
    wrap.replaceChildren(canvas, badge);
    if (existingHighlight) wrap.append(existingHighlight);
    wrap.dataset.rendered = '1';
    // 记住 1:1 的页尺寸，双向定位换算高亮框时按 viewport 比例而不是拍脑袋的 px
    wrap.dataset.bw = String(baseViewport.width);
    wrap.dataset.bh = String(baseViewport.height);
    applyPdfSearchHighlightsToWrap(wrap, pageNumber);
    pdfCanvasPages.add(pageNumber);
    pdfCanvasBytes += canvas.width * canvas.height * 4;
    enforcePdfCanvasBudget($('#pdfStage'), pdfPage);
  } catch (error) {
    // 渲染被取消（换文档 / 快速滚动）是正常路径，其它错误要让用户看到
    if (error?.name !== 'RenderingCancelledException') {
      console.warn(`[砚台] PDF 第 ${pageNumber} 页渲染失败`, error);
    }
  } finally {
    releasePdfRenderSlot();
    wrap.dataset.rendering = '0';
  }
}

// 每 bp（1/72 英寸）对应多少 CSS px：按当前 wrap 的实际尺寸算，缩放/适应整页都不会错位
function pdfUnitPerBp(wrap) {
  const baseWidth = Number(wrap.dataset.bw) || 0;
  const baseHeight = Number(wrap.dataset.bh) || 0;
  const width = wrap.clientWidth || Number(wrap.style.width.replace('px', '')) || 1;
  const height = wrap.clientHeight || Number(wrap.style.height.replace('px', '')) || 1;
  if (!baseWidth || !baseHeight) {
    const fallback = Number(wrap.dataset.scale) || 1;
    return { ux: fallback, uy: fallback };
  }
  return { ux: width / baseWidth, uy: height / baseHeight };
}

function showPdfSyncHighlight(wrap, boxBp) {
  if (!wrap || !boxBp) return;
  wrap.querySelectorAll('.pdf-sync-highlight').forEach(el => el.remove());
  const { ux, uy } = pdfUnitPerBp(wrap);
  const boxWidth = wrap.clientWidth || 1;
  const boxHeight = wrap.clientHeight || 1;
  // SyncTeX 的 y 是页顶往上的 bp，乘每 bp 的 CSS px 而不是直接当 px 用；再夹进页面框内
  const left = Math.min(Math.max(2, Math.floor((boxBp.x - 4) * ux)), Math.max(2, boxWidth - 40));
  const top = Math.min(Math.max(2, Math.floor((boxBp.y - 3) * uy)), Math.max(2, boxHeight - 16));
  const width = Math.min(Math.max(40, Math.ceil((boxBp.width + 8) * ux)), boxWidth - left - 2);
  const height = Math.min(Math.max(14, Math.ceil((boxBp.height + 6) * uy)), boxHeight - top - 2);
  const marker = document.createElement('div');
  marker.className = 'pdf-sync-highlight';
  marker.style.left = `${left}px`;
  marker.style.top = `${top}px`;
  marker.style.width = `${Math.max(10, width)}px`;
  marker.style.height = `${Math.max(8, height)}px`;
  wrap.append(marker);
  setTimeout(() => marker.remove(), 2200);
}

const PDF_SEARCH_PAGE_LIMIT = 120;
const pdfTextCache = new Map();
let pdfSearchMatches = [];
let pdfSearchIndex = -1;
let pdfSearchToken = 0;
let pdfSearchTimer = null;

function applyPdfSearchHighlightsToWrap(wrap, pageNumber) {
  if (!wrap) return;
  wrap.querySelectorAll('.pdf-search-highlight').forEach(el => el.remove());
  if (!pdfSearchMatches.length || wrap.dataset.rendered !== '1') return;
  const { ux, uy } = pdfUnitPerBp(wrap);
  pdfSearchMatches.forEach((match, idx) => {
    if (match.page !== pageNumber) return;
    const mark = document.createElement('div');
    mark.className = 'pdf-search-highlight' + (idx === pdfSearchIndex ? ' active' : '');
    mark.style.left = `${Math.max(0, Math.floor((match.x - 1.5) * ux))}px`;
    mark.style.top = `${Math.max(0, Math.floor((match.y - 1) * uy))}px`;
    mark.style.width = `${Math.max(8, Math.ceil((match.width + 3) * ux))}px`;
    mark.style.height = `${Math.max(12, Math.ceil((match.height + 2) * uy))}px`;
    wrap.append(mark);
  });
}

function refreshVisiblePdfSearchHighlights() {
  const stage = $('#pdfStage');
  if (!stage) return;
  for (const wrap of stage.querySelectorAll('.pdf-page-wrap')) {
    applyPdfSearchHighlightsToWrap(wrap, Number(wrap.dataset.page));
  }
}

async function extractPageTextLines(pageNumber) {
  const cached = pdfTextCache.get(pageNumber);
  if (cached) return cached;
  const page = await pdfDocument.getPage(pageNumber);
  const baseViewport = page.getViewport({ scale: 1 });
  const tc = await page.getTextContent();
  const lines = [];
  let current = null;
  const isCjk = ch => /[\u3400-\u9fff\uf900-\ufaff]/.test(ch || '');

  for (const item of tc.items) {
    const str = item.str || '';
    if (!str) continue;
    const x = Number(item.transform?.[4]) || 0;
    const ty = Number(item.transform?.[5]) || 0;
    const h = Math.max(8, Number(item.height) || Math.abs(Number(item.transform?.[3])) || 12);
    const totalW = Math.max(3, Number(item.width) || str.length * h * 0.55);
    const topBp = Math.max(0, baseViewport.height - ty - h * 0.86);
    if (!current || Math.abs(ty - current.ty) > Math.max(4, h * 0.45)) {
      current = { ty, right: x, text: '', chars: [] };
      lines.push(current);
    } else if (x - current.right > h * 0.32 && current.text && !current.text.endsWith(' ')) {
      const prevChar = current.text[current.text.length - 1];
      if (!isCjk(prevChar) && !isCjk(str[0])) {
        current.text += ' ';
        current.chars.push({ x: current.right, y: topBp, w: Math.max(2, x - current.right), h: h * 1.12 });
      }
    }
    const charW = totalW / Math.max(1, str.length);
    for (let i = 0; i < str.length; i++) {
      current.text += str[i];
      current.chars.push({ x: x + i * charW, y: topBp, w: charW, h: h * 1.12 });
    }
    current.right = Math.max(current.right, x + totalW);
  }
  try { page.cleanup(); } catch {}
  pdfTextCache.set(pageNumber, lines);
  return lines;
}

async function focusActivePdfSearchMatch() {
  const meta = $('#pdfSearchMeta');
  if (!pdfSearchMatches.length || pdfSearchIndex < 0) {
    refreshVisiblePdfSearchHighlights();
    return;
  }
  const match = pdfSearchMatches[pdfSearchIndex];
  if (meta) meta.textContent = `${pdfSearchIndex + 1} / ${pdfSearchMatches.length}`;
  if (!pdfDocument) return;
  if (state.pdfScrollMode === 'single' && pdfPage !== match.page) {
    pdfPage = match.page;
    updatePdfToolbarControls();
    await renderPdfView(pdfGeneration, { preserveScroll: false });
  } else {
    pdfPage = match.page;
    updatePdfToolbarControls();
    const stage = $('#pdfStage');
    const wrap = stage?.querySelector(`.pdf-page-wrap[data-page="${match.page}"]`);
    if (wrap) {
      await renderCanvasIntoWrap(wrap, match.page, pdfGeneration);
      const { uy } = pdfUnitPerBp(wrap);
      pdfProgrammaticScrollUntil = Date.now() + 700;
      stage.scrollTo({ top: Math.max(0, wrap.offsetTop + match.y * uy - stage.clientHeight * 0.36), behavior: 'smooth' });
    }
  }
  refreshVisiblePdfSearchHighlights();
}

async function runPdfSearch({ jumpToFirst = true } = {}) {
  const input = $('#pdfSearchInput');
  const meta = $('#pdfSearchMeta');
  const raw = (input?.value || '').trim();
  const token = ++pdfSearchToken;
  if (!raw || !pdfDocument) {
    pdfSearchMatches = [];
    pdfSearchIndex = -1;
    if (meta) meta.textContent = '';
    refreshVisiblePdfSearchHighlights();
    return;
  }
  const needle = Array.from(raw).map(ch => ch.toLowerCase()[0] || ch).join('');
  if (!needle) return;
  if (meta) meta.textContent = '查找中…';
  const matches = [];
  const maxPages = Math.min(pdfDocument.numPages, PDF_SEARCH_PAGE_LIMIT);
  for (let p = 1; p <= maxPages; p++) {
    try {
      const lines = await extractPageTextLines(p);
      if (token !== pdfSearchToken) return;
      for (const line of lines) {
        const hay = Array.from(line.text).map(ch => ch.toLowerCase()[0] || ch).join('');
        let from = 0;
        while (from <= hay.length - needle.length) {
          const hit = hay.indexOf(needle, from);
          if (hit < 0) break;
          const slice = line.chars.slice(hit, hit + needle.length);
          if (slice.length) {
            const minX = Math.min(...slice.map(c => c.x));
            const maxX = Math.max(...slice.map(c => c.x + c.w));
            const minY = Math.min(...slice.map(c => c.y));
            const maxY = Math.max(...slice.map(c => c.y + c.h));
            matches.push({
              page: p,
              x: minX,
              y: minY,
              width: Math.max(6, maxX - minX),
              height: Math.max(10, maxY - minY)
            });
          }
          from = hit + Math.max(1, needle.length);
          if (matches.length >= 400) break;
        }
        if (matches.length >= 400) break;
      }
    } catch (error) {
      console.warn(`[砚台] PDF 第 ${p} 页查找提取失败`, error);
    }
    if (matches.length >= 400) break;
  }
  if (token !== pdfSearchToken) return;
  pdfSearchMatches = matches;
  if (!matches.length) {
    pdfSearchIndex = -1;
    if (meta) meta.textContent = pdfDocument.numPages > maxPages ? `前 ${maxPages} 页无结果` : '无匹配';
    refreshVisiblePdfSearchHighlights();
    return;
  }
  if (jumpToFirst || pdfSearchIndex < 0 || pdfSearchIndex >= matches.length) {
    const nearIdx = matches.findIndex(m => m.page >= pdfPage);
    pdfSearchIndex = nearIdx >= 0 ? nearIdx : 0;
    await focusActivePdfSearchMatch();
  } else {
    if (meta) meta.textContent = `${pdfSearchIndex + 1} / ${matches.length}`;
    refreshVisiblePdfSearchHighlights();
  }
}

function stepPdfSearch(delta) {
  if (!pdfSearchMatches.length) {
    if ($('#pdfSearchInput')?.value.trim()) runPdfSearch({ jumpToFirst: true });
    return;
  }
  pdfSearchIndex = (pdfSearchIndex + delta + pdfSearchMatches.length) % pdfSearchMatches.length;
  focusActivePdfSearchMatch();
}

function togglePdfSearch(force) {
  const bar = $('#pdfSearchBar');
  const btn = $('#pdfSearchToggle');
  if (!bar) return;
  const open = force == null ? bar.hidden : Boolean(force);
  if (open && !pdfDocument) {
    notify('请先编译生成 PDF 后再查找', 'info');
    return;
  }
  bar.hidden = !open;
  if (btn) {
    btn.classList.toggle('active', open);
    btn.setAttribute('aria-expanded', open ? 'true' : 'false');
  }
  if (open) {
    const input = $('#pdfSearchInput');
    input.focus();
    input.select();
    if (input.value.trim()) runPdfSearch({ jumpToFirst: true });
  } else {
    pdfSearchToken++;
    clearTimeout(pdfSearchTimer);
    pdfSearchMatches = [];
    pdfSearchIndex = -1;
    if ($('#pdfSearchMeta')) $('#pdfSearchMeta').textContent = '';
    refreshVisiblePdfSearchHighlights();
  }
}

async function syncCursorToPdf({ quiet = false } = {}) {
  if (!state.activeFile?.endsWith('.tex')) {
    if (!quiet) notify('请先打开 .tex 文件再定位 PDF', 'info');
    return;
  }
  if (!state.rootFile) {
    if (!quiet) notify('请先选择主文件并编译 PDF', 'error');
    return;
  }
  if (!quiet) {
    if (state.focusMode) toggleFocusMode(false);
    showTab('preview');
  } else if (state.focusMode || state.tab !== 'preview') {
    return;
  }
  if (state.result?.snippet && state.fullCompileBackup?.pdfUrl) {
    state.result = state.fullCompileBackup.result;
    state.pdfUrl = state.fullCompileBackup.pdfUrl;
    state.pdfFingerprint = state.fullCompileBackup.pdfFingerprint;
    state.fullCompileBackup = null;
    // renderResult 里按「来源 + 指纹」决定是否重载，选段 → 全文一定会换文档
    renderResult({ keepPdf: true });
  } else if (!state.pdfUrl || state.result?.snippet) {
    if (quiet) return;
    await compile({ silentSuccess: true });
  }
  if (!pdfDocument) {
    if (!quiet) notify('PDF 还没准备好，先编译一次再定位', 'info');
    return;
  }

  const cursorLine = editor.state.doc.lineAt(editor.state.selection.main.head).number;
  try {
    const sync = await send('/api/synctex/forward', 'POST', {
      rootFile: state.rootFile,
      file: state.activeFile,
      line: cursorLine
    });
    if (sync?.found && sync.page >= 1 && sync.page <= pdfDocument.numPages) {
      pdfPage = sync.page;
      updatePdfToolbarControls();
      if (state.pdfScrollMode === 'single') {
        await renderPdfView(pdfGeneration, { preserveScroll: false });
      }
      const stage = $('#pdfStage');
      const wrap = stage.querySelector(`.pdf-page-wrap[data-page="${sync.page}"]`);
      if (wrap) {
        await renderCanvasIntoWrap(wrap, sync.page, pdfGeneration);
        if (state.pdfScrollMode === 'continuous') {
          const { uy } = pdfUnitPerBp(wrap);
          const targetTop = wrap.offsetTop + sync.y * uy - stage.clientHeight * 0.35;
          pdfProgrammaticScrollUntil = Date.now() + 700;
          stage.scrollTo({ top: Math.max(0, targetTop), behavior: 'smooth' });
        }
        showPdfSyncHighlight(wrap, sync);
        if (!quiet) notify(`已定位到 PDF 第 ${sync.page} 页`);
        return;
      }
    }
  } catch (error) {
    console.warn('[砚台] SyncTeX 正向定位失败，改用文本近似', error);
  }
  if (quiet) return;

  // Fallback: approximate text search across PDF pages if SyncTeX has no entry (e.g. blank/preamble line)
  const doc = editor.state.doc;
  let snippet = '';
  for (let delta = 0; delta <= 6 && !snippet; delta++) {
    for (const candidateLine of [cursorLine - delta, cursorLine + delta]) {
      if (candidateLine < 1 || candidateLine > doc.lines) continue;
      const cleaned = doc.line(candidateLine).text
        .replace(/(?<!\\)%.*/, '')
        .replace(/\\[a-zA-Z@*]+|\{|\}|\$/g, '')
        .replace(/\s+/g, '')
        .slice(0, 12);
      if (cleaned.length >= 3) { snippet = cleaned; break; }
    }
  }
  if (!snippet) {
    notify('该行属于导言区或尚未编译进正文，重新编译后再试', 'info');
    return;
  }
  // 按页取文本会触发分段下载：只在当前页附近有限页内近似，不整本翻完
  const order = [];
  for (let delta = 0; order.length < pdfDocument.numPages && order.length < PDF_TEXT_SCAN_LIMIT; delta++) {
    for (const candidatePage of [pdfPage - delta, pdfPage + delta]) {
      if (candidatePage >= 1 && candidatePage <= pdfDocument.numPages && !order.includes(candidatePage)) {
        order.push(candidatePage);
        if (order.length >= PDF_TEXT_SCAN_LIMIT) break;
      }
      if (pdfPage - delta < 1 && pdfPage + delta > pdfDocument.numPages) break;
    }
  }
  order.sort((a, b) => a - b);
  for (const p of order) {
    try {
      const page = await pdfDocument.getPage(p);
      const tc = await page.getTextContent();
      const joined = tc.items.map(i => i.str || '').join('').replace(/\s+/g, '');
      page.cleanup();
      if (joined.includes(snippet) || (snippet.length >= 6 && joined.includes(snippet.slice(0, 6)))) {
        goToPdfPage(p);
        notify(`已近似定位到 PDF 第 ${p} 页`);
        return;
      }
    } catch (error) {
      console.warn(`[砚台] PDF 第 ${p} 页文本提取失败`, error);
    }
  }
  notify(
    pdfDocument.numPages > PDF_TEXT_SCAN_LIMIT
      ? `该行没有 SyncTeX 记录，已在附近 ${PDF_TEXT_SCAN_LIMIT} 页内做过文本近似但未命中`
      : '该行属于导言区或尚未编译进正文，重新编译后再试',
    'info'
  );
}

// 双击 PDF 兜底定位要把章节文件全读一遍：内容按 30s 缓存复用、并发受限、总量封顶，
// 否则 100+ 页论文首次定位就是一串几百个串行请求
const LOCATE_CACHE_TTL_MS = 30_000;
const LOCATE_CONCURRENCY = 6;
const LOCATE_FILE_LIMIT = 80;
const LOCATE_CACHE_BUDGET = 24 * 1024 * 1024;
const locateFileCache = new Map();
let locateInProgress = false;

function locateCacheSize() {
  let total = 0;
  for (const entry of locateFileCache.values()) total += entry.size;
  return total;
}

async function readProjectTextForLocate(filePath) {
  if (filePath === state.activeFile) return editor.state.doc.toString();
  const hit = locateFileCache.get(filePath);
  if (hit && Date.now() - hit.at < LOCATE_CACHE_TTL_MS) return hit.content;
  const data = await request(`/api/file?path=${encodeURIComponent(filePath)}`);
  const content = typeof data.content === 'string' ? data.content : '';
  if (content.length > 4 * 1024 * 1024) throw new Error('文件超过 4MB，已跳过');
  if (locateCacheSize() + content.length > LOCATE_CACHE_BUDGET) locateFileCache.clear();
  locateFileCache.set(filePath, { at: Date.now(), size: content.length, content });
  return content;
}

function stripLineForLocate(line) {
  return line
    .replace(/(?<!\\)%.*/, '')
    .replace(/\\[a-zA-Z@*]+|\{|\}/g, '')
    .replace(/\s+/g, '');
}

async function locateSourceFromPdfClick(pageNumber, xRatio, yRatio) {
  if (!pdfDocument || !state.projectRoot) return;
  if (locateInProgress) return;
  locateInProgress = true;
  try {
    const page = await pdfDocument.getPage(pageNumber);
    const viewport = page.getViewport({ scale: 1 });
    const clampedX = Math.max(0, Math.min(1, xRatio));
    const clampedY = Math.max(0, Math.min(1, yRatio));

    if (!state.result?.snippet && state.rootFile) {
      try {
        const reverse = await send('/api/synctex/reverse', 'POST', {
          rootFile: state.rootFile,
          page: pageNumber,
          x: clampedX * viewport.width,
          y: clampedY * viewport.height
        });
        if (reverse?.found && reverse.file && state.files.some(f => f.path === reverse.file)) {
          await openFile(reverse.file, reverse.line);
          notify(`已精准定位到 ${reverse.file} 第 ${reverse.line} 行`);
          return;
        }
      } catch (error) {
        console.warn('[砚台] SyncTeX 反向定位失败，改用文本近似', error);
      }
    }

    const targetPdfY = (1 - clampedY) * viewport.height;
    const textContent = await page.getTextContent();
    const rows = new Map();
    for (const item of textContent.items) {
      const str = (item.str || '').trim();
      if (!str) continue;
      const y = Math.round((item.transform?.[5] || 0) / 6) * 6;
      rows.set(y, ((rows.get(y) || '') + ' ' + str).trim());
    }
    const candidates = Array.from(rows.entries())
      .map(([y, text]) => ({ y, text, dist: Math.abs(y - targetPdfY) }))
      .filter(row => row.text.length >= 2)
      .sort((a, b) => a.dist - b.dist)
      .map(row => ({
        ...row,
        key: row.text.replace(/^\d+(?:\.\d+)*\s*/, '').replace(/\s+/g, '').slice(0, 18)
      }))
      .filter(row => row.key.length >= 2)
      .slice(0, 4);

    if (!candidates.length) {
      notify('这一行没有 SyncTeX 记录，也没能从 PDF 里提取到可匹配的文本', 'info');
      return;
    }

    const searchFiles = Array.from(new Set([
      ...(state.activeFile?.endsWith('.tex') ? [state.activeFile] : []),
      ...state.files.filter(f => f.path.endsWith('.tex')).map(f => f.path)
    ])).slice(0, LOCATE_FILE_LIMIT);

    notify(`正在 ${searchFiles.length} 个 .tex 文件里近似定位…`, 'info');
    // 先并发（受限）把文件读齐，再按候选优先级做纯字符串匹配，语义与逐个串行一致
    const contents = new Map();
    let failures = 0;
    let nextIndex = 0;
    const worker = async () => {
      while (nextIndex < searchFiles.length) {
        const filePath = searchFiles[nextIndex++];
        try {
          contents.set(filePath, await readProjectTextForLocate(filePath));
        } catch (error) {
          failures++;
          console.warn(`[砚台] 定位时读取 ${filePath} 失败`, error);
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(LOCATE_CONCURRENCY, searchFiles.length) }, worker));

    for (const candidate of candidates) {
      const key = candidate.key;
      const shortKey = key.length >= 6 ? key.slice(0, 6) : '';
      for (const [filePath, content] of contents) {
        const lines = content.split('\n');
        for (let idx = 0; idx < lines.length; idx++) {
          const stripped = stripLineForLocate(lines[idx]);
          if (stripped && (stripped.includes(key) || (shortKey && stripped.includes(shortKey)))) {
            await openFile(filePath, idx + 1);
            notify(`已定位到 ${filePath} 第 ${idx + 1} 行${failures ? `（${failures} 个文件读取失败已跳过）` : ''}`);
            return;
          }
        }
      }
    }

    if (failures) notify(`有 ${failures} 个文件读取失败，可能漏掉了匹配位置（详见控制台）`, 'error');
    else notify('没有在源码里匹配到这段文本（可能是图表自动生成内容，或排版把一行拆开了）', 'info');
  } catch (error) {
    notify(`反向定位失败：${error.message}`, 'error');
  } finally {
    locateInProgress = false;
  }
}

async function renderPdfView(generation = ++pdfGeneration, { preserveScroll = true } = {}) {
  if (!pdfDocument) return;
  cleanupPdfObserver();

  const stage = $('#pdfStage');
  const prevScrollTop = stage.scrollTop;
  const prevScrollHeight = stage.scrollHeight;
  const prevClientHeight = stage.clientHeight;
  const stageWidth = Math.max(240, stage.clientWidth - 40);
  const stageHeight = Math.max(240, stage.clientHeight - 44);

  const isSpread = state.pdfScrollMode === 'spread';
  stage.classList.toggle('spread-mode', isSpread);
  const availWidth = isSpread ? Math.max(200, (stage.clientWidth - 58) / 2) : stageWidth;
  const firstPage = await pdfDocument.getPage(1);
  if (generation !== pdfGeneration) return;
  const baseViewport = firstPage.getViewport({ scale: 1 });
  const fitScale = state.pdfFitMode === 'page'
    ? Math.min(availWidth / baseViewport.width, stageHeight / baseViewport.height)
    : availWidth / baseViewport.width;
  const scale = fitScale * pdfZoom;
  const pageWidth = Math.floor(baseViewport.width * scale);
  const pageHeight = Math.floor(baseViewport.height * scale);

  updatePdfToolbarControls();

  const pagesToCreate = state.pdfScrollMode === 'single'
    ? [pdfPage]
    : Array.from({ length: pdfDocument.numPages }, (_, idx) => idx + 1);

  const fragment = document.createDocumentFragment();
  const wraps = [];

  for (const num of pagesToCreate) {
    const wrap = document.createElement('div');
    wrap.className = 'pdf-page-wrap';
    wrap.dataset.page = String(num);
    wrap.dataset.scale = String(scale);
    // 1:1 页尺寸留着做双向定位换算；wrap 宽高与 canvas 的 CSS 尺寸一致，不会留大片空白
    wrap.dataset.bw = String(baseViewport.width);
    wrap.dataset.bh = String(baseViewport.height);
    wrap.style.width = `${pageWidth}px`;
    wrap.style.height = `${pageHeight}px`;
    wrap.title = '双击页面任意位置可反向定位到 LaTeX 源码行';
    const placeholder = document.createElement('span');
    placeholder.className = 'pdf-page-placeholder';
    placeholder.textContent = `第 ${num} 页`;
    const badge = document.createElement('span');
    badge.className = 'pdf-page-badge';
    badge.textContent = `第 ${num} / ${pdfDocument.numPages} 页`;
    wrap.append(placeholder, badge);
    wrap.addEventListener('dblclick', event => {
      const rect = wrap.getBoundingClientRect();
      const xRatio = (event.clientX - rect.left) / Math.max(1, rect.width);
      const yRatio = (event.clientY - rect.top) / Math.max(1, rect.height);
      locateSourceFromPdfClick(num, xRatio, yRatio);
    });
    fragment.append(wrap);
    wraps.push({ num, wrap });
  }

  // 重建前先释放旧的一屏画布（换缩放 / 换模式 / 侧栏折叠都会走到这里）
  for (const old of stage.querySelectorAll('.pdf-page-wrap')) releasePdfCanvas(old, { placeholder: false });
  pdfCanvasPages = new Set();
  pdfCanvasBytes = 0;

  // Eagerly render the active page (and adjacent page) BEFORE swapping DOM to prevent any white flash
  const eagerPages = new Set([pdfPage, Math.max(1, pdfPage - 1), Math.min(pdfDocument.numPages, pdfPage + 1)]);
  await Promise.all(
    wraps
      .filter(item => eagerPages.has(item.num))
      .map(item => renderCanvasIntoWrap(item.wrap, item.num, generation))
  );
  if (generation !== pdfGeneration) return;

  stage.replaceChildren(fragment);

  // 连续模式下页高等距：记下步长，滚动时 O(1) 反推当前页，不再每帧遍历几百个 wrap
  if (state.pdfScrollMode === 'continuous' && wraps.length) {
    pdfFirstPageTop = wraps[0].wrap.offsetTop;
    pdfPageStride = wraps.length > 1 ? wraps[1].wrap.offsetTop - wraps[0].wrap.offsetTop : pageHeight + 18;
  } else {
    pdfFirstPageTop = 0;
    pdfPageStride = 0;
  }

  if (preserveScroll && state.pdfScrollMode !== 'single' && prevScrollHeight > 0) {
    if (Math.abs(stage.scrollHeight - prevScrollHeight) <= 6) {
      stage.scrollTop = prevScrollTop;
    } else {
      const centerRatio = (prevScrollTop + prevClientHeight * 0.38) / prevScrollHeight;
      stage.scrollTop = Math.max(0, Math.round(centerRatio * stage.scrollHeight - stage.clientHeight * 0.38));
    }
  }

  if (state.pdfScrollMode !== 'single' && 'IntersectionObserver' in window) {
    pdfPageObserver = new IntersectionObserver(entries => {
      for (const entry of entries) {
        const wrap = entry.target;
        const num = Number(wrap.dataset.page);
        if (!num) continue;
        if (entry.isIntersecting) {
          renderCanvasIntoWrap(wrap, num, generation);
        } else if (pdfCanvasPages.size > PDF_MAX_LIVE_CANVASES) {
          // 离屏超过 700px 缓冲的页直接回收位图，滚回来会重新画；几百页连续滚动不再只增不减
          releasePdfCanvas(wrap);
        }
      }
    }, { root: stage, rootMargin: '700px 0px' });

    for (const item of wraps) {
      pdfPageObserver.observe(item.wrap);
    }
  } else {
    for (const item of wraps) {
      renderCanvasIntoWrap(item.wrap, item.num, generation);
    }
  }
}

function goToPdfPage(targetPage) {
  if (!pdfDocument) return;
  pdfPage = Math.max(1, Math.min(pdfDocument.numPages, Number(targetPage) || 1));
  updatePdfToolbarControls();
  if (state.pdfScrollMode !== 'single') {
    const stage = $('#pdfStage');
    const pageEl = stage.querySelector(`.pdf-page-wrap[data-page="${pdfPage}"]`);
    if (pageEl) {
      renderCanvasIntoWrap(pageEl, pdfPage, pdfGeneration);
      // 平滑滚动期间别让 scroll 回调反写页码：动画落点会被算成上一页
      pdfProgrammaticScrollUntil = Date.now() + 700;
      stage.scrollTo({ top: Math.max(0, pageEl.offsetTop - 16), behavior: 'smooth' });
    }
  } else {
    renderPdfView(pdfGeneration, { preserveScroll: false });
  }
}

function insertSnippet(template) {
  if (!state.activeFile?.endsWith('.tex')) { notify('请先打开 .tex 文件', 'error'); return; }
  const marker = '▯';
  const position = template.indexOf(marker);
  const text = template.replace(marker, '');
  const range = editor.state.selection.main;
  const cursor = range.from + (position >= 0 ? position : text.length);
  editor.dispatch({ changes: { from: range.from, to: range.to, insert: text }, selection: { anchor: cursor }, scrollIntoView: true });
  editor.focus();
}

function selectionText() { const range = editor.state.selection.main; return editor.state.doc.sliceString(range.from, range.to); }

function quickSnippet(name) {
  const selected = selectionText();
  const citeCmd = state.citeCommand || 'cite';
  if (name === 'tableQuick') {
    ensureBooktabsPackage();
    insertSnippet(`\n\\begin{table}[htbp]\n  \\centering\n  \\caption{▯}\n  \\label{tab:sample}\n  \\begin{tabular}{lcc}\n    \\toprule\n    方法 & 指标 A & 指标 B \\\\\n    \\midrule\n    基线模型 & 85.2 & 84.1 \\\\\n    本文方法 & \\textbf{91.4} & \\textbf{90.8} \\\\\n    \\bottomrule\n  \\end{tabular}\n\\end{table}\n`);
    return;
  }
  const snippets = {
    section: `\n\\section{${selected || '▯'}}\n`,
    subsection: `\n\\subsection{${selected || '▯'}}\n`,
    bold: `\\textbf{${selected || '▯'}}`,
    italic: `\\textit{${selected || '▯'}}`,
    underline: `\\underline{${selected || '▯'}}`,
    code: `\\texttt{${selected || '▯'}}`,
    red: `\\textcolor{red}{${selected || '▯'}}`,
    inlineMath: `$${selected || '▯'}$`,
    math: `\n\\begin{equation}\n  ${selected || '▯'}\n\\end{equation}\n`,
    itemize: `\n\\begin{itemize}\n  \\item ${selected || '▯'}\n\\end{itemize}\n`,
    enumerate: `\n\\begin{enumerate}\n  \\item ${selected || '▯'}\n\\end{enumerate}\n`,
    figure: `\n\\begin{figure}[htbp]\n  \\centering\n  \\includegraphics[width=0.8\\linewidth]{▯}\n  \\caption{图片标题}\n  \\label{fig:sample}\n\\end{figure}\n`,
    cite: `\\${citeCmd}{▯}`,
    ref: '\\ref{▯}',
    footnote: `\\footnote{${selected || '▯'}}`
  };
  const template = snippets[name];
  if (template == null) return;
  // Wrapping a selection keeps it selected, so ⌘B then ⌘I nests instead of dropping the text.
  const marker = template.indexOf('▯');
  if (selected && marker >= 0 && template.includes(selected)) {
    const text = template.replace(marker, '');
    const from = editor.state.selection.main.from;
    editor.dispatch({
      changes: { from, to: editor.state.selection.main.to, insert: text },
      selection: { anchor: from + marker, head: from + marker + selected.length },
      scrollIntoView: true
    });
    editor.focus();
    return;
  }
  insertSnippet(template);
  if (name === 'cite' || name === 'ref' || name === 'figure') {
    requestAnimationFrame(() => startCompletion(editor));
  }
}

function renderMathPalette() {
  const palette = $('#mathPalette');
  if (!palette) return;
  const query = ($('#mathSearchInput')?.value || '').trim().toLowerCase();
  document.querySelectorAll('[data-math-cat]').forEach(btn => {
    btn.classList.toggle('active', !query && btn.dataset.mathCat === state.mathCat);
  });
  palette.replaceChildren();
  let list = [];
  if (query) {
    const seen = new Set();
    for (const catItems of Object.values(mathCategories)) {
      for (const item of catItems) {
        const key = `${item.label}|${item.tex}`;
        if (seen.has(key)) continue;
        let alias = '';
        for (const [k, v] of Object.entries(MATH_CHINESE_ALIASES)) {
          if (item.tex.includes(k)) alias += ' ' + v;
        }
        const hay = `${item.title} ${item.label} ${item.tex} ${alias}`.toLowerCase();
        if (hay.includes(query)) {
          seen.add(key);
          list.push(item);
        }
      }
    }
  } else {
    list = mathCategories[state.mathCat] || mathCategories.common;
  }
  if (!list.length) {
    const empty = document.createElement('div');
    empty.className = 'math-search-empty';
    empty.textContent = `未找到与「${query}」匹配的符号，可试试：积分、求和、分数、矩阵、偏导、希腊`;
    palette.append(empty);
    return;
  }
  for (const item of list) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.dataset.tex = item.tex;
    btn.title = `${item.title} (${item.tex.replace(/\s+/g, ' ')})`;
    btn.setAttribute('aria-label', `插入${item.title} ${item.tex.replace(/\s+/g, ' ')}`);
    const glyph = document.createElement('span');
    glyph.setAttribute('aria-hidden', 'true');
    glyph.textContent = item.label;
    btn.append(glyph);
    palette.append(btn);
  }
}

function applyParsedTable(parsed) {
  if (!parsed) {
    notify('未识别到多列或多行表格数据（支持从 Excel、Numbers、CSV 或 Markdown 表格复制）', 'info');
    return false;
  }
  tableData = parsed.rows.map(row => Array.from({ length: parsed.colCount }, (_, c) => row[c] || ''));
  $('#tableRows').value = String(parsed.rowCount);
  $('#tableCols').value = String(parsed.colCount);
  drawTableGrid();
  notify(`已填充 ${parsed.rowCount} 行 × ${parsed.colCount} 列数据`, 'success');
  return true;
}

function drawTableGrid() {
  const rows = Math.max(1, Math.min(30, Number($('#tableRows').value) || 1));
  const cols = Math.max(1, Math.min(12, Number($('#tableCols').value) || 1));
  $('#tableRows').value = rows; $('#tableCols').value = cols;
  const grid = $('#tableGrid'); grid.replaceChildren(); grid.style.gridTemplateColumns = `repeat(${cols}, minmax(68px, 1fr))`;
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const input = document.createElement('input');
      input.placeholder = r === 0 ? `表头 ${c + 1}` : `${r + 1},${c + 1}`;
      input.value = tableData[r]?.[c] || '';
      input.addEventListener('input', () => { tableData[r] ||= []; tableData[r][c] = input.value; });
      input.addEventListener('paste', event => {
        const text = event.clipboardData?.getData('text/plain') || '';
        if (text.includes('\t') || text.includes('\n') || text.includes('|')) {
          const parsed = parseDelimitedTable(text);
          if (parsed) {
            event.preventDefault();
            applyParsedTable(parsed);
          }
        }
      });
      grid.append(input);
    }
  }
}

function insertEquation() {
  const content = $('#equationInput').value.trim() || selectionText() || '▯';
  const label = $('#equationLabel').value.trim();
  const mode = $('#equationMode').value;
  if (mode === 'inline') insertSnippet(`$${content}$`);
  else if (mode === 'display') insertSnippet(`\n\\[\n  ${content}\n\\]\n`);
  else if (mode === 'align') insertSnippet(`\n\\begin{align}\n  ${content}${label ? ` \\label{${label}}` : ''}\n\\end{align}\n`);
  else insertSnippet(`\n\\begin{equation}\n  ${content}${label ? `\n  \\label{${label}}` : ''}\n\\end{equation}\n`);
}

function insertMathContentDirect() {
  const content = $('#equationInput').value.trim();
  if (!content) { notify('请先在上方公式框输入或点选符号', 'info'); return; }
  insertSnippet(content);
}

async function previewMathEquation() {
  if (!state.projectRoot) { askProject(); return; }
  const content = $('#equationInput').value.trim() || selectionText().trim();
  if (!content) { notify('请先在公式框中输入公式内容再预览', 'info'); return; }
  const mode = $('#equationMode').value;
  let body;
  if (mode === 'inline') body = `$${content}$`;
  else if (mode === 'display') body = `\\[\n  ${content}\n\\]`;
  else if (mode === 'align') body = `\\begin{align}\n  ${content}\n\\end{align}`;
  else body = `\\begin{equation}\n  ${content}\n\\end{equation}`;
  const docText = state.activeFile?.endsWith('.tex') ? editor.state.doc.toString() : '';
  const preamble = (await buildSnippetPreamble(docText)).trimEnd();
  const source = `${preamble}\n\\pagestyle{empty}\n\\begin{document}\n${body}\n\\end{document}\n`;
  const bodyStart = preamble.split('\n').length + 4;
  const curLine = state.activeFile?.endsWith('.tex') ? editor.state.doc.lineAt(editor.state.selection.main.head).number : 1;
  showTab('preview');
  compileSnippet({ source, editorFile: state.activeFile || state.rootFile || 'main.tex', fromLine: curLine, toLine: curLine, bodyStart });
}

function escapeLatexTableCell(value) {
  const raw = String(value ?? '');
  if (!state.tableAutoEscape || !raw) return raw;
  let inMath = false;
  let out = '';
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === '$' && (i === 0 || raw[i - 1] !== '\\')) { inMath = !inMath; out += ch; continue; }
    if (!inMath && (ch === '%' || ch === '_' || ch === '&' || ch === '#') && (i === 0 || raw[i - 1] !== '\\')) {
      out += '\\' + ch;
    } else {
      out += ch;
    }
  }
  return out;
}

function buildLatexTableCode({ rows, cols, data, style = 'booktabs', alignChar = 'c', caption = '', label = '' }) {
  const cell = (r, c, fallback = ' ') => {
    const val = (data[r]?.[c] ?? '').trim();
    return val ? escapeLatexTableCell(val) : fallback;
  };
  if (style === 'booktabs') {
    const headerRow = Array.from({ length: cols }, (_, c) => cell(0, c, `指标 ${c + 1}`)).join(' & ') + ' \\\\';
    const dataRows = Array.from({ length: Math.max(1, rows - 1) }, (_, idx) => {
      const r = idx + 1;
      return '    ' + Array.from({ length: cols }, (_, c) => cell(r, c, ' ')).join(' & ') + ' \\\\';
    }).join('\n');
    return `\n\\begin{table}[htbp]\n  \\centering\n${caption ? `  \\caption{${caption}}\n` : ''}${label ? `  \\label{${label}}\n` : ''}  \\begin{tabular}{${alignChar.repeat(cols)}}\n    \\toprule\n    ${headerRow}\n    \\midrule\n${dataRows}\n    \\bottomrule\n  \\end{tabular}\n\\end{table}\n`;
  }
  const body = Array.from({ length: rows }, (_, r) => Array.from({ length: cols }, (_, c) => cell(r, c, ' ')).join(' & ') + ' \\\\ \\hline').join('\n');
  return `\n\\begin{table}[htbp]\n  \\centering\n${caption ? `  \\caption{${caption}}\n` : ''}${label ? `  \\label{${label}}\n` : ''}  \\begin{tabular}{|${`${alignChar}|`.repeat(cols)}}\n    \\hline\n${body.split('\n').map(line => '    ' + line).join('\n')}\n  \\end{tabular}\n\\end{table}\n`;
}

let formulaPreviewTimer = null;
function updateFormulaLivePreview() {
  const wrap = $('#formulaLivePreviewWrap');
  const box = $('#formulaLivePreview');
  const input = $('#equationInput');
  if (!wrap || !box || !input) return;
  const raw = input.value.trim();
  if (!raw) {
    wrap.hidden = true;
    box.replaceChildren();
    return;
  }
  wrap.hidden = false;
  const mode = $('#equationMode')?.value || 'equation';
  void renderKatexInto(box, raw, { displayMode: mode !== 'inline', envName: mode === 'align' ? 'align' : '' });
}

function scheduleFormulaLivePreview() {
  clearTimeout(formulaPreviewTimer);
  formulaPreviewTimer = setTimeout(updateFormulaLivePreview, 80);
}

let pendingPastedTable = null;
let pasteTableOfferTimer = null;

function hidePastedTableOffer() {
  clearTimeout(pasteTableOfferTimer);
  pendingPastedTable = null;
  const bar = $('#pasteTableBar');
  if (bar) bar.hidden = true;
}

function showPastedTableOffer(parsed, from, to) {
  pendingPastedTable = { kind: 'table', parsed, from, to, file: state.activeFile };
  const bar = $('#pasteTableBar');
  const summary = $('#pasteTableSummary');
  if (!bar || !summary) return;
  summary.textContent = `📋 检测到粘贴的 ${parsed.rowCount} 行 × ${parsed.colCount} 列数据，是否一键转为学术三线表？`;
  $('#convertPastedTableBtn').textContent = '一键转为三线表';
  $('#openPastedTableDesignerBtn').hidden = false;
  bar.hidden = false;
  clearTimeout(pasteTableOfferTimer);
  pasteTableOfferTimer = setTimeout(hidePastedTableOffer, 15_000);
}

function showSmartPasteOffer({ kind, raw, from, to }) {
  pendingPastedTable = { kind, raw, from, to, file: state.activeFile };
  const bar = $('#pasteTableBar');
  const summary = $('#pasteTableSummary');
  if (!bar || !summary) return;
  if (kind === 'bibtex') {
    const keys = extractBibKeys(raw);
    summary.textContent = `📚 检测到粘贴的 BibTeX 文献${keys.length ? `（${keys.slice(0, 2).join(', ')}）` : ''}，是否自动移入 .bib 并替换为引用？`;
    $('#convertPastedTableBtn').textContent = `存入 .bib 并插入 \\${state.citeCommand || 'cite'}`;
  } else if (kind === 'identifier') {
    summary.textContent = `🌐 检测到 DOI / arXiv 链接，是否自动抓取 BibTeX 存入文献库并插入引用？`;
    $('#convertPastedTableBtn').textContent = '🌐 抓取文献并插入引用';
  } else if (kind === 'markdown') {
    summary.textContent = '✨ 检测到粘贴的 Markdown 格式（标题/加粗/列表/链接），是否一键转为 LaTeX？';
    $('#convertPastedTableBtn').textContent = '一键转为 LaTeX';
  }
  $('#openPastedTableDesignerBtn').hidden = true;
  bar.hidden = false;
  clearTimeout(pasteTableOfferTimer);
  pasteTableOfferTimer = setTimeout(hidePastedTableOffer, 16_000);
}

async function convertPendingPastedTable() {
  const offer = pendingPastedTable;
  hidePastedTableOffer();
  if (!offer || offer.file !== state.activeFile) return;
  const doc = editor.state.doc;
  if (offer.to > doc.length || offer.from < 0) return;

  if (offer.kind === 'markdown') {
    const converted = markdownToLatex(offer.raw);
    editor.dispatch({ changes: { from: offer.from, to: offer.to, insert: converted }, selection: { anchor: offer.from + converted.length }, scrollIntoView: true });
    editor.focus();
    notify('已将粘贴的 Markdown 转为 LaTeX（可按 ⌘Z 撤销）', 'success');
    return;
  }

  if (offer.kind === 'bibtex' || offer.kind === 'identifier') {
    try {
      let rawBib = offer.raw;
      if (offer.kind === 'identifier') {
        notify('正在从 DOI / arXiv 拉取文献信息…', 'info');
        const fetched = await send('/api/bib/fetch', 'POST', { query: offer.raw }, { timeoutMs: 12_000 });
        rawBib = fetched.bibtex;
      }
      const blocks = splitBibEntriesRaw(rawBib);
      if (!blocks.length) { notify('未能识别有效的 BibTeX 条目', 'error'); return; }
      const existingKeys = new Set(state.references.map(r => r.key));
      const fresh = blocks.filter(b => !existingKeys.has(b.key));
      const bibPath = fresh.length ? await appendEntriesToBibFile(fresh) : 'references.bib';
      const cmd = state.citeCommand || 'cite';
      const citeText = `\\${cmd}{${blocks.map(b => b.key).join(',')}}`;
      if (state.activeFile === offer.file && offer.to <= editor.state.doc.length) {
        editor.dispatch({ changes: { from: offer.from, to: offer.to, insert: citeText }, selection: { anchor: offer.from + citeText.length }, scrollIntoView: true });
      }
      await loadReferences({ silent: true });
      editor.focus();
      notify(`已存入 ${bibPath} 并替换为 ${citeText}`, 'success');
    } catch (error) {
      notify(error.message || '文献转换失败', 'error');
    }
    return;
  }

  const code = buildLatexTableCode({
    rows: offer.parsed.rowCount,
    cols: offer.parsed.colCount,
    data: offer.parsed.rows,
    style: 'booktabs',
    alignChar: 'c'
  });
  editor.dispatch({
    changes: { from: offer.from, to: offer.to, insert: code.trim() },
    selection: { anchor: offer.from },
    scrollIntoView: true
  });
  ensureBooktabsPackage();
  editor.focus();
  notify(`已转换为 ${offer.parsed.rowCount}×${offer.parsed.colCount} 学术三线表（可按 ⌘Z 撤销）`, 'success');
}

function updateTableEditBanner() {
  const banner = $('#tableEditBanner');
  const btn = $('#insertTable');
  if (!banner || !btn) return;
  const active = Boolean(state.editingTableRange && state.editingTableRange.file === state.activeFile);
  banner.hidden = !active;
  btn.textContent = active ? '更新原表格' : '插入表格';
}

function loadTableFromCursor() {
  if (!state.activeFile?.endsWith('.tex')) { notify('请先打开 .tex 文件并将光标放在表格内', 'info'); return; }
  const doc = editor.state.doc;
  const hit = findLatexTableAroundCursor(doc, editor.state.selection.main.head);
  if (!hit) {
    notify('未在光标附近找到 \\begin{tabular}...\\end{tabular} 表格', 'info');
    return;
  }
  const outerText = doc.sliceString(hit.from, hit.to);
  const tabText = doc.sliceString(hit.tabFrom, hit.tabTo);
  const caption = outerText.match(/\\caption\{([^{}]*(?:\{[^{}]*\}[^{}]*)*)\}/)?.[1]?.trim() || '';
  const label = outerText.match(/\\label\{([^}]+)\}/)?.[1]?.trim() || '';
  const style = /\\(?:toprule|midrule|bottomrule)/.test(tabText) ? 'booktabs' : 'grid';
  const alignMatch = tabText.match(/\\begin\{tabular\*?\}(?:\{[^}]*\})?\{([^}]+)\}/);
  const firstAlign = alignMatch?.[1]?.match(/[lcr]/)?.[0] || 'c';

  const inner = tabText
    .replace(/^[\s\S]*?\\begin\{tabular\*?\}(?:\[[^\]]*\])?(?:\{[^}]*\})?\{[^}]*\}/, '')
    .replace(/\\end\{tabular\*?\}[\s\S]*$/, '');
  const cleanLines = inner.split('\n').map(l => l.replace(/(?<!\\)%.*/, '').trim()).filter(Boolean);
  const joined = cleanLines
    .filter(l => !/^\\(?:toprule|midrule|bottomrule|hline|cline\{[^}]*\}|cmidrule(?:\([^)]*\))?\{[^}]*\})$/.test(l))
    .join('\n');
  const rawRows = joined.split(/\\\\(?:\s*\[[^\]]*\])?/)
    .map(r => r.replace(/\\(?:toprule|midrule|bottomrule|hline|cline\{[^}]*\}|cmidrule(?:\([^)]*\))?\{[^}]*\})/g, '').trim())
    .filter(Boolean);
  if (!rawRows.length) {
    notify('该表格暂无可解析的数据行', 'info');
    return;
  }
  const parsedRows = rawRows.slice(0, 30).map(r => splitLatexRowCells(r).slice(0, 12));
  const maxCols = Math.max(1, ...parsedRows.map(r => r.length));
  tableData = parsedRows.map(r => Array.from({ length: maxCols }, (_, c) => r[c] || ''));
  $('#tableRows').value = String(parsedRows.length);
  $('#tableCols').value = String(maxCols);
  $('#tableStyle').value = style;
  $('#tableAlign').value = firstAlign;
  $('#tableCaption').value = caption;
  $('#tableLabel').value = label;
  state.editingTableRange = { file: state.activeFile, from: hit.from, to: hit.to, originalText: outerText };
  drawTableGrid();
  updateTableEditBanner();
  if (state.focusMode) toggleFocusMode(false);
  showTab('insert');
  notify(`已读取 ${parsedRows.length} 行 × ${maxCols} 列到表格设计器，修改后点「更新原表格」写回`, 'success');
}

function formatLatexTableAtCursor() {
  if (!state.activeFile?.endsWith('.tex')) { notify('请先打开 .tex 文件', 'info'); return; }
  const doc = editor.state.doc;
  const hit = findLatexTableAroundCursor(doc, editor.state.selection.main.head);
  if (!hit) { notify('请先将光标放在 \\begin{tabular}...\\end{tabular} 表格内部', 'info'); return; }
  const lines = [];
  for (let ln = hit.tabStart; ln <= hit.tabEnd; ln++) lines.push(doc.line(ln).text);
  const rowIndices = [];
  const parsedMap = new Map();
  const colWidths = [];
  lines.forEach((raw, idx) => {
    if (idx === 0 || idx === lines.length - 1) return;
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith('%') || /^\\(?:toprule|midrule|bottomrule|hline|cline|cmidrule)/.test(trimmed)) return;
    if (!trimmed.includes('&')) return;
    const indent = raw.match(/^(\s*)/)?.[1] || '    ';
    const tailMatch = raw.match(/(\\\\.*)$/);
    const tail = tailMatch ? tailMatch[1].trim() : '';
    const body = tailMatch ? raw.slice(0, raw.length - tailMatch[1].length).trim() : trimmed;
    const cells = splitLatexRowCells(body);
    rowIndices.push(idx);
    parsedMap.set(idx, { indent, cells, tail });
    cells.forEach((c, ci) => {
      colWidths[ci] = Math.max(colWidths[ci] || 0, c.length);
    });
  });
  if (!rowIndices.length) { notify('该表格内没有需要对齐的 & 数据行', 'info'); return; }
  const formatted = lines.map((raw, idx) => {
    const info = parsedMap.get(idx);
    if (!info) return raw;
    const padded = info.cells.map((c, ci) => ci < info.cells.length - 1 ? c.padEnd(colWidths[ci], ' ') : c).join(' & ');
    return `${info.indent}${padded}${info.tail ? ' ' + info.tail : ''}`;
  }).join('\n');
  editor.dispatch({ changes: { from: hit.tabFrom, to: hit.tabTo, insert: formatted }, scrollIntoView: true });
  editor.focus();
  notify(`已对齐表格中的 ${rowIndices.length} 行数据列`, 'success');
}

function ensureBooktabsPackage() {
  if (!state.activeFile?.endsWith('.tex')) return;
  const text = editor.state.doc.toString();
  if (/\\usepackage(?:\[[^\]]*\])?\{[^}]*\bbooktabs\b[^}]*\}/.test(text)) return;
  const docClassMatch = text.match(/\\documentclass(?:\[[^\]]*\])?\{[^}]+\}\r?\n?/);
  if (docClassMatch) {
    const insertPos = docClassMatch.index + docClassMatch[0].length;
    editor.dispatch({ changes: { from: insertPos, to: insertPos, insert: '\\usepackage{booktabs}\n' } });
  }
}

function insertTable() {
  if (!state.activeFile?.endsWith('.tex')) { notify('请先打开 .tex 文件', 'error'); return; }
  const rows = Number($('#tableRows').value), cols = Number($('#tableCols').value);
  const style = $('#tableStyle').value;
  const alignChar = $('#tableAlign').value || 'c';
  const caption = $('#tableCaption').value.trim();
  const label = $('#tableLabel').value.trim();
  const code = buildLatexTableCode({ rows, cols, data: tableData, style, alignChar, caption, label });
  const editTarget = state.editingTableRange;
  if (editTarget && editTarget.file === state.activeFile) {
    const docText = editor.state.doc.toString();
    const stillMatches = docText.slice(editTarget.from, editTarget.to) === editTarget.originalText;
    const replacePos = stillMatches ? editTarget : (() => {
      const idx = docText.indexOf(editTarget.originalText);
      return idx >= 0 ? { from: idx, to: idx + editTarget.originalText.length } : null;
    })();
    state.editingTableRange = null;
    updateTableEditBanner();
    if (replacePos) {
      editor.dispatch({
        changes: { from: replacePos.from, to: replacePos.to, insert: code.trim() },
        selection: { anchor: replacePos.from },
        scrollIntoView: true
      });
      if (style === 'booktabs') ensureBooktabsPackage();
      editor.focus();
      notify('已更新编辑器中的原表格（可按 ⌘Z 撤销）', 'success');
      return;
    }
  }
  if (style === 'booktabs') ensureBooktabsPackage();
  insertSnippet(code);
}

function insertImage() {
  const file = $('#imageSelect').value;
  if (!file) { notify('请先选择或导入图片', 'error'); return; }
  const caption = $('#imageCaption').value.trim();
  const label = $('#imageLabel').value.trim();
  const width = $('#imageWidth').value;
  insertSnippet(`\n\\begin{figure}[htbp]\n  \\centering\n  \\includegraphics[width=${width}\\linewidth]{${file}}\n${caption ? `  \\caption{${caption}}\n` : ''}${label ? `  \\label{${label}}\n` : ''}\\end{figure}\n`);
}

function figureSnippet(path) {
  const stem = path.split('/').pop().replace(/\.[^.]+$/, '');
  return `\n\\begin{figure}[htbp]\n  \\centering\n  \\includegraphics[width=0.8\\linewidth]{${path}}\n  \\caption{${stem || '▯'}}\n  \\label{fig:${stem || 'image'}}\n\\end{figure}\n`;
}

// 内容指纹（FNV-1a 取样首尾）：连按 ⌘V 粘贴同一张图时不再堆 paste-…-2 副本
function imageContentFingerprint(buffer, size) {
  const bytes = new Uint8Array(buffer);
  const head = bytes.subarray(0, 65536);
  const tail = bytes.subarray(Math.max(0, bytes.length - 8192));
  let h1 = 0x811c9dc5;
  let h2 = 0x811c9dc5;
  for (let i = 0; i < head.length; i++) { h1 ^= head[i]; h1 = Math.imul(h1, 0x01000193) >>> 0; }
  for (let i = 0; i < tail.length; i++) { h2 ^= tail[i]; h2 = Math.imul(h2, 0x01000193) >>> 0; }
  return `${size}:${h1.toString(36)}:${h2.toString(36)}`;
}

function pruneRecentPastes() {
  const now = Date.now();
  for (const [key, entry] of recentPastedImages) {
    if (entry.at < now - RECENT_PASTE_TTL_MS) recentPastedImages.delete(key);
  }
}

// 粘贴 / 拖拽进入编辑器的图片：同一张图两分钟内重复出现就直接复用已导入的那份
async function importPastedImage(file) {
  if (!state.projectRoot) { notify('请先打开项目', 'error'); return; }
  let buffer;
  try {
    buffer = await file.arrayBuffer();
  } catch (error) {
    notify(`读取图片失败：${error.message}`, 'error');
    return;
  }
  const fingerprint = imageContentFingerprint(buffer, file.size);
  pruneRecentPastes();
  const known = recentPastedImages.get(fingerprint)?.path;
  if (known && state.files.some(item => item.path === known)) {
    if (state.activeFile?.endsWith('.tex')) insertSnippet(figureSnippet(known));
    notify(`这张图刚刚导入过，已复用 ${known}（没有重复存盘）`, 'info');
    return;
  }
  await uploadImage(file, { autoInsert: true, buffer, fingerprint });
}

async function uploadImage(file, { autoInsert = false, buffer = null, fingerprint = null } = {}) {
  if (!state.projectRoot) { notify('请先打开项目', 'error'); return; }
  try {
    const response = await fetch(`/api/upload?filename=${encodeURIComponent(file.name)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: buffer ?? await file.arrayBuffer(),
      signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS)
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || '导入失败');
    state.files = (await request('/api/tree')).files;
    renderTree(); renderImagePicker();
    $('#imageSelect').value = data.path;
    updateImageThumb();
    if (fingerprint) recentPastedImages.set(fingerprint, { at: Date.now(), path: data.path });
    if (autoInsert && state.activeFile?.endsWith('.tex')) {
      insertSnippet(figureSnippet(data.path));
      notify(`已导入并插入 ${data.path}`, 'success');
    } else {
      notify(`已导入 ${data.path}`, 'success');
    }
  } catch (error) { notify(error.message, 'error'); }
}

const bibSkeletons = {
  article: key => `@article{${key},\n  title   = {论文标题},\n  author  = {作者姓名},\n  journal = {期刊名称},\n  year    = {2026},\n  volume  = {1},\n  number  = {1},\n  pages   = {1--10}\n}\n`,
  inproceedings: key => `@inproceedings{${key},\n  title     = {会议论文标题},\n  author    = {作者姓名},\n  booktitle = {会议名称 (Proceedings of ...)},\n  year      = {2026},\n  pages     = {1--8}\n}\n`,
  book: key => `@book{${key},\n  title     = {书名},\n  author    = {作者姓名},\n  publisher = {出版社},\n  year      = {2026}\n}\n`,
  phdthesis: key => `@phdthesis{${key},\n  title  = {学位论文题目},\n  author = {作者姓名},\n  school = {培养院校},\n  year   = {2026}\n}\n`,
  misc: key => `@misc{${key},\n  title        = {标题或预印本名称},\n  author       = {作者姓名},\n  year         = {2026},\n  howpublished = {\\url{https://arxiv.org/abs/...}}\n}\n`
};

async function addBibEntryTemplate(kind) {
  if (!state.projectRoot) { askProject(); return; }
  const makeSkeleton = bibSkeletons[kind] || bibSkeletons.article;
  let bibPath = state.activeFile?.endsWith('.bib')
    ? state.activeFile
    : (state.files.find(f => f.path === 'references.bib')?.path || state.files.find(f => f.path.endsWith('.bib'))?.path || null);
  try {
    if (!bibPath) {
      const created = await send('/api/file', 'POST', { path: 'references.bib', content: '% BibTeX 参考文献条目\n' });
      bibPath = created.path;
      state.files = (await request('/api/tree')).files;
      renderTree();
    }
    await openFile(bibPath);
    const placeholderKey = `ref${new Date().getFullYear()}_${state.references.length + 1}`;
    const entry = makeSkeleton(placeholderKey);
    const docLen = editor.state.doc.length;
    const prefix = docLen > 0 && !editor.state.doc.sliceString(Math.max(0, docLen - 1), docLen).endsWith('\n') ? '\n\n' : '\n';
    const insertText = prefix + entry;
    const keyOffset = insertText.indexOf(placeholderKey);
    editor.dispatch({
      changes: { from: docLen, to: docLen, insert: insertText },
      selection: { anchor: docLen + keyOffset, head: docLen + keyOffset + placeholderKey.length },
      effects: EditorView.scrollIntoView(docLen + keyOffset, { y: 'center' })
    });
    editor.focus();
    scheduleReferences(300);
    notify(`已在 ${bibPath} 末尾插入文献模板，修改后按 ⌘S 保存`, 'info');
  } catch (error) {
    notify(error.message, 'error');
  }
}

let referencesTimer = null;
// 上一次渲染引用面板时的数据指纹：内容没变就不必重建整个面板
let referencesRenderedSignature = '';

function scheduleReferences(delay = 700) {
  clearTimeout(referencesTimer);
  referencesTimer = setTimeout(() => loadReferences({ silent: true }), delay);
}

// 把所有还没保存的缓冲一起交给服务端（契约 §5：active 支持数组），
// 引用、全篇大纲、全篇字数才不会漏掉正在改的章节
function collectDirtyBuffers() {
  const buffers = [];
  const seen = new Set();
  const push = (path, content) => {
    if (!path || seen.has(path) || (!path.endsWith('.tex') && !path.endsWith('.bib'))) return;
    if (typeof content !== 'string') return;
    seen.add(path);
    buffers.push({ path, content });
  };
  if (state.activeFile) push(state.activeFile, editor.state.doc.toString());
  for (const [path, session] of fileSessions) {
    if (session?.editorState) push(path, session.editorState.doc.toString());
  }
  return buffers;
}

let bibImportTab = 'paste';

function setBibImportTab(tab) {
  bibImportTab = tab === 'form' ? 'form' : tab === 'fetch' ? 'fetch' : 'paste';
  document.querySelectorAll('[data-bib-import-tab]').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.bibImportTab === bibImportTab);
  });
  $('#bibImportPastePane').hidden = bibImportTab !== 'paste';
  $('#bibImportFetchPane').hidden = bibImportTab !== 'fetch';
  $('#bibImportFormPane').hidden = bibImportTab !== 'form';
}

async function fetchBibtexFromInput() {
  const input = $('#bibFetchInput');
  const btn = $('#bibFetchBtn');
  const query = input?.value.trim() || '';
  if (!query) { notify('请先输入 DOI（如 10.1145/...）或 arXiv 编号', 'info'); input?.focus(); return; }
  if (btn) { btn.disabled = true; btn.textContent = '获取中…'; }
  try {
    const res = await send('/api/bib/fetch', 'POST', { query }, { timeoutMs: 12_000 });
    $('#bibImportRaw').value = res.bibtex;
    setBibImportTab('paste');
    notify(`已从 ${res.source === 'arxiv' ? 'arXiv' : 'DOI'} 获取 BibTeX，核对后点“保存并插入引用”即可`, 'success');
  } catch (error) {
    notify(error.message || '抓取 BibTeX 失败', 'error');
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = '获取'; }
  }
}

function openQuickBibImport(prefillKey = '') {
  if (!state.projectRoot) { askProject(); return; }
  if (state.focusMode) toggleFocusMode(false);
  showTab('references');
  const box = $('#bibImportBox');
  if (box) box.hidden = false;
  if (prefillKey) {
    setBibImportTab('form');
    $('#bibFormKey').value = prefillKey;
    $('#bibFormTitle').focus();
  } else {
    setBibImportTab('paste');
    $('#bibImportRaw').focus();
  }
}

function extractBibKeys(rawBib) {
  const keys = [];
  for (const m of rawBib.matchAll(/@([A-Za-z]+)\s*[{(]\s*([^,\s}]+)\s*,/g)) {
    const type = m[1].toLowerCase();
    if (type === 'comment' || type === 'preamble' || type === 'string') continue;
    keys.push(m[2].trim());
  }
  return keys;
}

function splitBibEntriesRaw(rawBib) {
  const blocks = [];
  const starts = [...rawBib.matchAll(/(?:^|\n)\s*@[A-Za-z]+\s*[{(]/g)];
  for (let i = 0; i < starts.length; i++) {
    const from = starts[i].index;
    const to = i + 1 < starts.length ? starts[i + 1].index : rawBib.length;
    const block = rawBib.slice(from, to).trim();
    const key = block.match(/^@([A-Za-z]+)\s*[{(]\s*([^,\s}]+)\s*,/)?.[2]?.trim();
    if (key) blocks.push({ key, block });
  }
  return blocks;
}

function suggestBibKey(author, year, title) {
  const firstAuthor = (author || '').split(/\band\b|[,，、]/i)[0]?.trim() || '';
  const asciiAuthor = firstAuthor.replace(/[^A-Za-z]/g, '').toLowerCase().slice(0, 12);
  const yr = (year || String(new Date().getFullYear())).replace(/[^0-9]/g, '').slice(0, 4) || String(new Date().getFullYear());
  const asciiTitle = (title || '').replace(/[^A-Za-z0-9\s]/g, '').trim().split(/\s+/)[0]?.toLowerCase().slice(0, 10) || '';
  const base = (asciiAuthor || 'ref') + yr + (asciiTitle ? asciiTitle : '');
  const existing = new Set(state.references.map(r => r.key));
  if (!existing.has(base)) return base;
  for (let i = 2; i < 100; i++) {
    if (!existing.has(`${base}_${i}`)) return `${base}_${i}`;
  }
  return `ref${yr}_${state.references.length + 1}`;
}

async function appendEntriesToBibFile(blocks) {
  let bibPath = state.files.find(f => f.path === 'references.bib')?.path
    || state.files.find(f => f.path.endsWith('.bib'))?.path
    || null;
  if (!bibPath) {
    const created = await send('/api/file', 'POST', { path: 'references.bib', content: '% BibTeX 参考文献条目\n' });
    bibPath = created.path;
    state.files = (await request('/api/tree')).files;
    renderTree();
  }
  const chunk = blocks.map(b => b.block.trim()).join('\n\n') + '\n';
  if (state.activeFile === bibPath) {
    const docLen = editor.state.doc.length;
    const prefix = docLen > 0 && !editor.state.doc.sliceString(Math.max(0, docLen - 1), docLen).endsWith('\n') ? '\n\n' : '\n';
    editor.dispatch({ changes: { from: docLen, to: docLen, insert: prefix + chunk } });
    await saveFile({ silent: true });
    return bibPath;
  }
  const existing = await request(`/api/file?path=${encodeURIComponent(bibPath)}`);
  const oldText = existing.content || '';
  const sep = oldText.length === 0 ? '' : oldText.endsWith('\n\n') ? '' : oldText.endsWith('\n') ? '\n' : '\n\n';
  const nextText = oldText + sep + chunk;
  const saved = await send('/api/file', 'PUT', { path: bibPath, content: nextText, mtimeMs: existing.mtimeMs });
  fileSessions.delete(bibPath);
  return saved.path || bibPath;
}

async function submitBibImport({ alsoInsert = false } = {}) {
  if (!state.projectRoot) { askProject(); return; }
  let blocks = [];
  if (bibImportTab === 'paste') {
    const raw = $('#bibImportRaw').value.trim();
    if (!raw) { notify('请先粘贴 BibTeX 条目（以 @article{...} 开头）', 'info'); $('#bibImportRaw').focus(); return; }
    blocks = splitBibEntriesRaw(raw);
    if (!blocks.length) {
      notify('未识别到有效的 BibTeX 条目（需包含 @类型{key, ...}）', 'error');
      return;
    }
  } else {
    const type = $('#bibFormType').value || 'article';
    const title = $('#bibFormTitle').value.trim();
    const author = $('#bibFormAuthor').value.trim();
    const year = $('#bibFormYear').value.trim() || String(new Date().getFullYear());
    const venue = $('#bibFormVenue').value.trim();
    const rawKey = $('#bibFormKey').value.trim().replace(/\s+/g, '_');
    if (!title) { notify('请填写文献标题', 'info'); $('#bibFormTitle').focus(); return; }
    const key = rawKey || suggestBibKey(author, year, title);
    const venueField = type === 'inproceedings' ? 'booktitle' : type === 'book' ? 'publisher' : type === 'phdthesis' ? 'school' : type === 'misc' ? 'howpublished' : 'journal';
    const lines = [
      `@${type}{${key},`,
      `  title   = {${title}},`,
      ...(author ? [`  author  = {${author}},`] : []),
      ...(venue ? [`  ${venueField} = {${venue}},`] : []),
      `  year    = {${year}}`,
      `}`
    ];
    blocks = [{ key, block: lines.join('\n') }];
  }

  const existingKeys = new Set(state.references.map(r => r.key));
  const fresh = [];
  const skipped = [];
  for (const item of blocks) {
    if (existingKeys.has(item.key)) skipped.push(item.key);
    else { existingKeys.add(item.key); fresh.push(item); }
  }
  const keysToInsert = blocks.map(b => b.key);

  try {
    let bibPath = 'references.bib';
    if (fresh.length) {
      bibPath = await appendEntriesToBibFile(fresh);
    }
    $('#bibImportRaw').value = '';
    $('#bibFormKey').value = '';
    $('#bibFormTitle').value = '';
    $('#bibFormAuthor').value = '';
    $('#bibFormVenue').value = '';
    $('#bibImportBox').hidden = true;
    await loadReferences({ silent: true });
    if (alsoInsert && state.activeFile?.endsWith('.tex') && keysToInsert.length) {
      const cmd = state.citeCommand || 'cite';
      insertSnippet(`\\${cmd}{${keysToInsert.join(',')}}`);
    }
    const skipNote = skipped.length ? `（跳过已存在的 ${skipped.length} 条）` : '';
    notify(
      fresh.length
        ? `已将 ${fresh.length} 条文献存入 ${bibPath}${skipNote}${alsoInsert && state.activeFile?.endsWith('.tex') ? ' 并插入引用' : ''}`
        : `文献 ${skipped.join(', ')} 已存在${alsoInsert && state.activeFile?.endsWith('.tex') ? '，已直接插入引用' : ''}`,
      'success'
    );
  } catch (error) {
    notify(`导入文献失败：${error.message}`, 'error');
  }
}

async function loadReferences({ silent = false } = {}) {
  if (!state.projectRoot) return;
  clearTimeout(referencesTimer);
  try {
    // 这个接口要扫全项目，前端超时留足余量，别被默认 15s 误杀
    const data = await send('/api/references', 'POST', { active: collectDirtyBuffers(), rootFile: state.rootFile }, { timeoutMs: 30_000 });
    state.references = data.bib || [];
    state.labels = data.labels || [];
    state.wordCounts = data.wordCounts || {};
    state.projectOutline = data.projectOutline || [];
    state.uncitedCount = Number(data.uncitedCount) || 0;
    state.duplicateLabelCount = Number(data.duplicateLabelCount) || 0;
    state.health = data.health || { hasBib: false, undefinedCites: [], undefinedRefs: [], missingImages: [], missingInputs: [], todos: [], issueCount: 0 };
    state.macros = data.macros || {};
    wordCountsEpoch++;
    const total = state.references.length + state.labels.length;
    $('#refTotalCount').textContent = total ? String(total) : '';
    let wordsTotal = 0;
    for (const entry of Object.values(state.wordCounts)) wordsTotal += entry?.total || 0;
    if (state.sessionBaselineWords === null && wordsTotal > 0) state.sessionBaselineWords = wordsTotal;
    const signature = [
      state.references.map(item => `${item.key}:${item.citeCount || 0}`).join(','),
      state.labels.map(item => `${item.key}:${item.refCount || 0}:${item.duplicate ? 1 : 0}`).join(','),
      state.projectOutline.length,
      state.health.issueCount || 0,
      state.health.todos?.length || 0,
      wordsTotal
    ].join('|');
    // 静默轮询（切标签 / 每次保存后）只在数据真的变了时重建面板，省下整段 DOM 重建
    if (!silent || signature !== referencesRenderedSignature) renderReferences();
    refreshEditorDiagnostics();
    updateOutline();
    renderWordCount();
  } catch (error) { if (!silent) notify(error.message, 'error'); }
}

function buildHealthEntries() {
  const h = state.health || {};
  const entries = [];
  if (h.hasBib) {
    for (const item of h.undefinedCites || []) {
      entries.push({ kind: 'error', tag: '缺失文献', title: `\\cite{${item.key}} 未在 .bib 中定义`, file: item.file, line: item.line, addBibKey: item.key });
    }
  }
  for (const item of h.undefinedRefs || []) {
    entries.push({ kind: 'error', tag: '断链引用', title: `\\ref{${item.key}} 找不到对应 \\label`, file: item.file, line: item.line });
  }
  for (const item of h.missingImages || []) {
    entries.push({ kind: 'error', tag: '缺失图片', title: `找不到图片 ${item.target}`, file: item.file, line: item.line });
  }
  for (const item of h.missingInputs || []) {
    entries.push({ kind: 'error', tag: '缺失章节', title: `找不到引入文件 ${item.target}`, file: item.file, line: item.line });
  }
  for (const item of state.labels || []) {
    if (item.duplicate) {
      entries.push({ kind: 'warn', tag: '重复标签', title: `\\label{${item.key}} 被重复定义`, file: item.file, line: item.line });
    }
  }
  return entries;
}

function renderReferences({ force = false } = {}) {
  if (!force && state.tab !== 'references') {
    referencesRenderDirty = true;
    return;
  }
  referencesRenderDirty = false;
  const healthEntries = buildHealthEntries();
  const todos = state.health?.todos || [];
  const filterBar = $('#refFilterBar');
  if (filterBar) {
    const hasFilterable = healthEntries.length > 0 || todos.length > 0 || state.uncitedCount > 0 || state.duplicateLabelCount > 0;
    filterBar.hidden = !hasFilterable;
    if (!hasFilterable && state.refFilter !== 'all') state.refFilter = 'all';
    filterBar.querySelectorAll('[data-ref-filter]').forEach(btn => {
      const f = btn.dataset.refFilter;
      btn.classList.toggle('active', f === state.refFilter);
      if (f === 'all') btn.textContent = '全部';
      else if (f === 'health') {
        btn.textContent = `🩺 体检 (${healthEntries.length})`;
        btn.hidden = healthEntries.length === 0 && state.refFilter !== 'health';
      } else if (f === 'todos') {
        btn.textContent = `📝 待办 (${todos.length})`;
        btn.hidden = todos.length === 0 && state.refFilter !== 'todos';
      } else if (f === 'uncited') {
        btn.textContent = `未引用 (${state.uncitedCount})`;
        btn.hidden = state.uncitedCount === 0 && state.refFilter !== 'uncited';
      } else if (f === 'duplicate') {
        btn.textContent = `⚠️ 重复标签 (${state.duplicateLabelCount})`;
        btn.hidden = state.duplicateLabelCount === 0 && state.refFilter !== 'duplicate';
      }
    });
  }

  const query = state.refQuery.trim().toLowerCase();
  const healthSection = $('#healthSection');
  const healthList = $('#healthList');
  const showHealth = state.refFilter === 'health' || state.refFilter === 'todos';
  if (healthSection && healthList) {
    healthSection.hidden = !showHealth;
    if (showHealth) {
      const listData = state.refFilter === 'todos'
        ? todos.map(t => ({ kind: 'todo', tag: '待办', title: t.text, file: t.file, line: t.line }))
        : healthEntries;
      const filteredHealth = listData.filter(it => !query || `${it.tag} ${it.title} ${it.file}`.toLowerCase().includes(query));
      $('#healthCount').textContent = String(filteredHealth.length);
      healthList.replaceChildren();
      if (!filteredHealth.length) {
        const empty = document.createElement('p');
        empty.className = 'reference-empty';
        empty.textContent = state.refFilter === 'todos' ? '当前论文没有未完成的 TODO / 待补充 标记。' : '🎉 论文预检全部通过，没有断链引用或缺失资源！';
        healthList.append(empty);
      } else {
        for (const item of filteredHealth) {
          const card = document.createElement('div'); card.className = 'reference-card';
          const button = document.createElement('button'); button.type = 'button'; button.className = 'reference-item health-item';
          const top = document.createElement('div'); top.className = 'reference-key-row';
          const tag = document.createElement('span');
          tag.className = 'ref-badge ' + (item.kind === 'error' ? 'duplicate' : item.kind === 'warn' ? 'warn' : 'cited');
          tag.textContent = item.tag;
          const loc = document.createElement('span');
          loc.className = 'health-loc';
          loc.textContent = `${item.file}:${item.line}`;
          top.append(tag, loc);
          const title = document.createElement('div'); title.className = 'reference-title'; title.textContent = item.title;
          button.append(top, title);
          button.addEventListener('click', () => openFile(item.file, item.line));
          card.append(button);
          if (item.addBibKey) {
            const addBtn = document.createElement('button');
            addBtn.type = 'button';
            addBtn.className = 'reference-jump-btn';
            addBtn.title = `在 .bib 中新建 ${item.addBibKey}`;
            addBtn.textContent = '＋';
            addBtn.addEventListener('click', () => openQuickBibImport(item.addBibKey));
            card.append(addBtn);
          }
          healthList.append(card);
        }
      }
    }
  }

  const hideNormalLists = showHealth;
  if ($('#bibSection')) $('#bibSection').hidden = hideNormalLists;
  if ($('#labelSection')) $('#labelSection').hidden = hideNormalLists;

  const citeCmd = state.citeCommand || 'cite';
  const filteredBib = (state.refFilter === 'duplicate' || hideNormalLists)
    ? []
    : state.references.filter(item => {
      if (state.refFilter === 'uncited' && (item.citeCount || 0) > 0) return false;
      return !query || [item.key, item.title, item.author, item.venue, item.year, item.file].some(val => val?.toLowerCase().includes(query));
    });
  const filteredLabels = (state.refFilter === 'uncited' || hideNormalLists)
    ? []
    : state.labels.filter(item => {
      if (state.refFilter === 'duplicate' && !item.duplicate) return false;
      return !query || [item.key, item.context, item.snippet, item.file].some(val => val?.toLowerCase().includes(query));
    });

  $('#bibCount').textContent = `${filteredBib.length}`;
  $('#labelCount').textContent = `${filteredLabels.length}`;

  const bibList = $('#bibList'); bibList.replaceChildren();
  if (!filteredBib.length) {
    const empty = document.createElement('p');
    empty.className = 'reference-empty';
    empty.textContent = state.refFilter === 'duplicate'
      ? '当前仅筛选重复定义的 \\label 标签。'
      : (query ? '没有匹配的文献条目。' : '尚未找到 .bib 条目，可点上方「粘贴 / 导入 BibTeX」快速添加。');
    bibList.append(empty);
  } else {
    for (const item of filteredBib) {
      const card = document.createElement('div'); card.className = 'reference-card';
      const button = document.createElement('button'); button.type = 'button'; button.className = 'reference-item';
      button.title = `点击插入 \\${citeCmd}{${item.key}}`;
      const keyRow = document.createElement('div'); keyRow.className = 'reference-key-row';
      const key = document.createElement('strong'); key.textContent = item.key;
      const badge = document.createElement('span');
      const cites = Number(item.citeCount) || 0;
      badge.className = 'ref-badge ' + (cites > 0 ? 'cited' : 'uncited');
      badge.textContent = cites > 0 ? `被引 ${cites}` : '未引用';
      keyRow.append(key, badge);
      if (item.title) {
        const title = document.createElement('div'); title.className = 'reference-title'; title.textContent = item.title;
        button.append(keyRow, title);
      } else {
        button.append(keyRow);
      }
      const meta = document.createElement('span');
      meta.textContent = [item.author, item.venue, item.year, `${item.file}${item.line ? `:${item.line}` : ''}`].filter(Boolean).join(' · ');
      const plus = document.createElement('span'); plus.className = 'reference-plus'; plus.textContent = '＋';
      button.append(meta, plus);
      button.addEventListener('click', () => insertSnippet(`\\${citeCmd}{${item.key}}`));
      card.append(button);
      const renameBtn = document.createElement('button');
      renameBtn.type = 'button';
      renameBtn.className = 'reference-jump-btn';
      renameBtn.title = `全篇重命名文献键 ${item.key}`;
      renameBtn.textContent = '✎';
      renameBtn.addEventListener('click', () => openSymbolRenameModal('cite', item.key));
      card.append(renameBtn);
      if (item.file) {
        const jumpBtn = document.createElement('button');
        jumpBtn.type = 'button';
        jumpBtn.className = 'reference-jump-btn';
        jumpBtn.title = `跳转到 ${item.file}${item.line ? ` 第 ${item.line} 行` : ''}`;
        jumpBtn.textContent = '↗';
        jumpBtn.addEventListener('click', () => openFile(item.file, item.line || 1));
        card.append(jumpBtn);
      }
      bibList.append(card);
    }
  }

  const labelList = $('#labelList'); labelList.replaceChildren();
  if (!filteredLabels.length) {
    const empty = document.createElement('p');
    empty.className = 'reference-empty';
    empty.textContent = state.refFilter === 'uncited'
      ? '当前仅筛选未引用文献条目。'
      : (query ? '没有匹配的 \\label 标签。' : '尚未找到 \\label。');
    labelList.append(empty);
  } else {
    for (const item of filteredLabels) {
      const card = document.createElement('div'); card.className = 'reference-card';
      const button = document.createElement('button'); button.type = 'button'; button.className = 'reference-item';
      const cmd = item.key.startsWith('eq:') ? 'eqref' : 'ref';
      button.title = `点击插入 \\${cmd}{${item.key}}`;
      const keyRow = document.createElement('div'); keyRow.className = 'reference-key-row';
      const key = document.createElement('strong'); key.textContent = item.key;
      keyRow.append(key);
      if (item.duplicate) {
        const dupBadge = document.createElement('span');
        dupBadge.className = 'ref-badge duplicate';
        dupBadge.textContent = '⚠️ 重复';
        keyRow.append(dupBadge);
      }
      const refs = Number(item.refCount) || 0;
      const refBadge = document.createElement('span');
      refBadge.className = 'ref-badge ' + (refs > 0 ? 'cited' : 'uncited');
      refBadge.textContent = refs > 0 ? `引用 ${refs}` : '未引用';
      keyRow.append(refBadge);
      const meta = document.createElement('span');
      meta.textContent = [`\\${cmd}`, item.context, `${item.file}${item.line ? `:${item.line}` : ''}`].filter(Boolean).join(' · ');
      const plus = document.createElement('span'); plus.className = 'reference-plus'; plus.textContent = '＋';
      button.append(keyRow, meta, plus);
      button.addEventListener('click', () => insertSnippet(`\\${cmd}{${item.key}}`));
      card.append(button);
      const renameLabelBtn = document.createElement('button');
      renameLabelBtn.type = 'button';
      renameLabelBtn.className = 'reference-jump-btn';
      renameLabelBtn.title = `全篇重命名标签 ${item.key}`;
      renameLabelBtn.textContent = '✎';
      renameLabelBtn.addEventListener('click', () => openSymbolRenameModal('label', item.key));
      card.append(renameLabelBtn);
      if (item.file) {
        const jumpBtn = document.createElement('button');
        jumpBtn.type = 'button';
        jumpBtn.className = 'reference-jump-btn';
        jumpBtn.title = `跳转到 ${item.file}${item.line ? ` 第 ${item.line} 行` : ''}`;
        jumpBtn.textContent = '↗';
        jumpBtn.addEventListener('click', () => openFile(item.file, item.line || 1));
        card.append(jumpBtn);
      }
      labelList.append(card);
    }
  }
  // 记住这次渲染对应的数据指纹，供 loadReferences 的静默轮询判断要不要再来一遍
  let wordsTotal = 0;
  for (const entry of Object.values(state.wordCounts)) wordsTotal += entry?.total || 0;
  referencesRenderedSignature = [
    state.references.map(item => `${item.key}:${item.citeCount || 0}`).join(','),
    state.labels.map(item => `${item.key}:${item.refCount || 0}:${item.duplicate ? 1 : 0}`).join(','),
    state.projectOutline.length,
    state.health?.issueCount || 0,
    state.health?.todos?.length || 0,
    wordsTotal
  ].join('|');
}

let searchTimer = null;
let searchMatches = [];
let searchActive = -1;
function openSearch() {
  if (!state.projectRoot) { askProject(); return; }
  if ($('#quickOpenModal').open) $('#quickOpenModal').close();
  if ($('#shortcutsModal')?.open) $('#shortcutsModal').close();
  const modal = $('#searchModal');
  modal.showModal();
  const input = $('#searchInput');
  input.focus();
  input.select();
  if (state.searchQuery) runSearch(); else { renderSearchResults(); $('#searchMeta').textContent = '输入关键词开始搜索，回车或点击结果可跳转到对应行。'; }
}

function openSearchWithQuery(query) {
  if (!state.projectRoot) { askProject(); return; }
  state.searchRegex = false;
  $('#searchRegex')?.classList.remove('active');
  state.searchQuery = query;
  $('#searchInput').value = query;
  openSearch();
}

function closeSearch() {
  $('#searchModal').close();
  editor.focus();
}

function escapeHtml(text) {
  return text.replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
}

function searchSnippet(item) {
  const text = item.text;
  if (!item.length || item.start == null || item.start < 0) return escapeHtml(text.slice(0, 200));
  const start = Math.max(0, item.start - 28);
  const pre = (start > 0 ? '…' : '') + text.slice(start, item.start);
  const hit = text.slice(item.start, item.start + item.length);
  const post = text.slice(item.start + item.length, item.start + item.length + 140);
  return `${escapeHtml(pre)}<mark>${escapeHtml(hit)}</mark>${escapeHtml(post)}${post.length >= 140 ? '…' : ''}`;
}

let searchGeneration = 0;
async function runSearch() {
  const generation = ++searchGeneration;
  searchMatches = [];
  const query = $('#searchInput').value;
  state.searchQuery = query;
  clearTimeout(searchTimer);
  const expandBtn = $('#searchExpandAllBtn');
  if (!query) {
    searchMatches = [];
    searchActive = -1;
    renderSearchResults();
    $('#searchMeta').textContent = '输入关键词开始搜索，回车或点击结果可跳转到对应行。';
    $('#searchTruncated').textContent = '';
    if (expandBtn) expandBtn.hidden = true;
    return;
  }
  $('#searchMeta').textContent = '正在搜索…';
  searchTimer = setTimeout(async () => {
    try {
      const data = await send('/api/search', 'POST', {
        query,
        caseSensitive: state.searchCaseSensitive,
        regex: state.searchRegex,
        allFiles: state.searchAllFiles,
        ...(state.searchAllFiles ? { maxFiles: 2000 } : {}),
        active: collectDirtyBuffers()
      }, { timeoutMs: 30_000 });
      // Ignore stale responses if the query changed while waiting
      if (generation !== searchGeneration || $('#searchInput').value !== query) return;
      searchMatches = data.matches;
      searchActive = searchMatches.length ? 0 : -1;
      const fileCount = new Set(searchMatches.map(item => item.file)).size;
      if (expandBtn) expandBtn.hidden = !(data.truncated && !state.searchAllFiles && !data.timedOut);
      // 「没扫完」不等于「没有」：超时或只扫了前 N 个文件时说成「没有找到匹配内容」，
      // 用户会以为那个词真的不存在——把没扫完谎报成没有，比慢更糟。三档文案分开写。
      if (searchMatches.length) {
        $('#searchMeta').textContent = `${searchMatches.length} 处匹配 · 分布在 ${fileCount} 个文件`;
        $('#searchTruncated').textContent = data.truncated ? '（结果过多，已截断，请缩小搜索范围）' : '';
      } else if (data.timedOut) {
        $('#searchMeta').textContent = '搜索超时，没有扫完，还不清楚有没有匹配。';
        $('#searchTruncated').textContent = '（换个更长或更独特的关键词再试）';
      } else if (data.truncated) {
        $('#searchMeta').textContent = data.filesSearched
          ? `只扫完前 ${data.filesSearched} 个文件，其中没有匹配。`
          : '项目太大，没有扫完，其中没有匹配。';
        $('#searchTruncated').textContent = '（换个更长或更独特的关键词再试）';
      } else {
        $('#searchMeta').textContent = '没有找到匹配内容。';
        $('#searchTruncated').textContent = '';
      }
      renderSearchResults();
    } catch (error) {
      $('#searchMeta').textContent = error.message;
      if (expandBtn) expandBtn.hidden = true;
      searchMatches = []; searchActive = -1;
      renderSearchResults();
    }
  }, 180);
}

function renderSearchResults() {
  const box = $('#searchResults');
  box.replaceChildren();
  if (!searchMatches.length) return;
  let currentFile = null;
  searchMatches.forEach((item, index) => {
    if (item.file !== currentFile) {
      currentFile = item.file;
      const header = document.createElement('div');
      header.className = 'search-file-header';
      header.textContent = currentFile;
      box.append(header);
    }
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'search-item' + (index === searchActive ? ' active' : '');
    button.dataset.index = String(index);
    const lineNumber = document.createElement('span');
    lineNumber.className = 'search-line';
    lineNumber.textContent = String(item.line);
    const snippet = document.createElement('span');
    snippet.className = 'search-snippet';
    snippet.innerHTML = searchSnippet(item);
    button.append(lineNumber, snippet);
    button.addEventListener('click', () => chooseSearchMatch(index));
    box.append(button);
  });
}

function moveSearchActive(delta) {
  if (!searchMatches.length) return;
  searchActive = (searchActive + delta + searchMatches.length) % searchMatches.length;
  renderSearchResults();
  const active = $('#searchResults').querySelector('.search-item.active');
  active?.scrollIntoView({ block: 'nearest' });
}

async function chooseSearchMatch(index) {
  const item = searchMatches[index];
  if (!item) return;
  closeSearch();
  if (item.file === state.activeFile) {
    jumpToLine(item.line);
  } else {
    await openFile(item.file, item.line);
  }
}

let replacing = false;

async function writeChanges(root, plans, undo = false) {
  const written = [];
  const failed = [];
  for (const plan of plans) {
    const { path, before, after, mtimeMs } = plan;
    const content = undo ? before : after;
    try {
      if (root !== state.projectRoot) throw new Error('项目已切换');
      if (path === state.activeFile && state.dirty) throw new Error('存在未保存的编辑');
      const saved = await send('/api/file', 'PUT', {
        path, content, mtimeMs, expectedRoot: root, expectedContent: undo ? after : before
      });
      written.push({ ...plan, mtimeMs: saved.mtimeMs });
      if (root !== state.projectRoot) continue;
      fileSessions.delete(path);
      if (path === state.activeFile && !state.dirty) {
        state.mtimeMs = saved.mtimeMs;
        setDoc(content, { keepView: true });
        renderFileStatus();
      }
    } catch (error) {
      failed.push(path + ' · ' + error.message);
    }
  }
  if (root === state.projectRoot && written.length) {
    editRevision++;
    state.pdfDirtySinceCompile = true;
    updatePdfStatusIndicators();
    locateFileCache.clear();
    scheduleReferences(120);
    runSearch();
  }
  if (failed.length) window.alert(`有 ${failed.length} 个文件未完成` + '\n' + failed.join('\n'));
  return written;
}

async function replaceAcrossFiles() {
  if (replacing) return;
  const query = $('#searchInput').value;
  const replacement = $('#searchReplaceInput').value;
  const root = state.projectRoot;
  const regex = state.searchRegex;
  const button = $('#searchReplaceAllBtn');
  if (!query || !searchMatches.length) {
    $('#searchMeta').textContent = '请等待搜索完成，并确认有匹配的文件。';
    return;
  }
  replacing = button.disabled = true;
  const generation = searchGeneration;
  try {
    const source = regex ? query : query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const pattern = new RegExp(source, state.searchCaseSensitive ? 'g' : 'gi');
    const plans = [];
    for (const path of new Set(searchMatches.map(m => m.file))) {
      const file = await request('/api/file?path=' + encodeURIComponent(path));
      if (generation !== searchGeneration || root !== state.projectRoot || !$('#searchModal').open) return;
      if (path === state.activeFile && state.dirty) file.content = editor.state.doc.toString();
      const plan = replacementPlan(file, pattern, replacement, regex);
      if (plan) plans.push(plan);
    }
    if (!plans.length) {
      $('#searchMeta').textContent = '替换后内容没有变化。';
      return;
    }
    const selected = await previewChanges(plans);
    if (!selected.length) return;
    if (root !== state.projectRoot || generation !== searchGeneration) throw new Error('搜索已变化，请重新预览');
    if (!await saveFile({ silent: true }) || state.dirty) throw new Error('当前编辑尚未保存，已中止替换');
    const snapshot = await send('/api/snapshots', 'POST', {
      label: '跨文件替换前备份（' + query.slice(0, 20) + '）', auto: true
    });
    if (!snapshot?.snapshot?.id) throw new Error('无法确认备份，已中止替换');
    const active = selected.find(p => p.path === state.activeFile);
    if (active) active.mtimeMs = state.mtimeMs;
    const written = await writeChanges(root, selected);
    if (!written.length || root !== state.projectRoot) return;
    closeSearch();
    const count = written.reduce((sum, p) => sum + p.count, 0);
    showUndoActionBar(`已修改 ${written.length} 个文件，共 ${count} 处`, '撤销本次替换', async () => {
      if (root !== state.projectRoot) throw new Error('请返回原项目再撤销');
      const restored = await writeChanges(root, written, true);
      notify(`已撤销 ${restored.length} / ${written.length} 个文件`, 'info');
    });
  } catch (error) {
    $('#searchMeta').textContent = error.message;
    notify(error.message, 'error');
  } finally {
    replacing = button.disabled = false;
  }
}

// =========================================================================
// Studio Tools Menu, Snapshot Time Machine & Diff, F2 Symbol Rename,
// Visual Preamble Manager, Submission Export & Writing Stats Popover
// =========================================================================
function closeStudioMenu() {
  const menu = $('#studioMenu');
  const btn = $('#studioMenuBtn');
  if (menu) menu.hidden = true;
  if (btn) btn.setAttribute('aria-expanded', 'false');
}

function toggleStudioMenu(force) {
  const menu = $('#studioMenu');
  const btn = $('#studioMenuBtn');
  if (!menu || !btn) return;
  const open = force == null ? menu.hidden : Boolean(force);
  menu.hidden = !open;
  btn.setAttribute('aria-expanded', open ? 'true' : 'false');
  if (open) {
    const rect = btn.getBoundingClientRect();
    const mw = menu.offsetWidth || 260;
    const mh = menu.offsetHeight || 310;
    const left = Math.max(10, Math.min(window.innerWidth - mw - 10, rect.right - mw));
    const top = Math.max(10, Math.min(window.innerHeight - mh - 10, rect.bottom + 6));
    menu.style.left = `${Math.round(left)}px`;
    menu.style.top = `${Math.round(top)}px`;
  }
}

// --- Local Snapshot Time Machine ---
let snapshotItems = [];
let selectedSnapshotId = null;
let selectedSnapshotFile = null;

function formatSnapTime(ts) {
  try {
    return new Date(ts).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
  } catch { return ''; }
}

async function openSnapshotModal() {
  closeStudioMenu();
  if (!state.projectRoot) { askProject(); return; }
  if (state.dirty) await saveFile({ silent: true });
  const modal = $('#snapshotModal');
  if (!modal) return;
  if (!modal.open) modal.showModal();
  await refreshSnapshotsList();
  $('#snapshotLabelInput')?.focus();
}

async function refreshSnapshotsList({ keepSelection = true } = {}) {
  try {
    const data = await request('/api/snapshots');
    snapshotItems = data.snapshots || [];
    $('#snapshotCount').textContent = String(snapshotItems.length);
    const list = $('#snapshotList');
    list.replaceChildren();
    if (!snapshotItems.length) {
      const empty = document.createElement('div');
      empty.className = 'tree-empty';
      empty.textContent = '还没有历史快照。在上方输入说明点「＋ 保存快照」，即可随时留档与逐行对比。';
      list.append(empty);
      selectedSnapshotId = null;
      selectedSnapshotFile = null;
      $('#snapshotFilesPills').replaceChildren();
      $('#snapshotDiffActions').hidden = true;
      $('#snapshotDiffView').innerHTML = '<div class="tree-empty">创建第一个快照后，这里将展示逐行差异对比。</div>';
      return;
    }
    for (const snap of snapshotItems) {
      const card = document.createElement('div');
      card.className = 'snapshot-item' + (snap.id === selectedSnapshotId ? ' active' : '');
      const mainBtn = document.createElement('button');
      mainBtn.type = 'button';
      mainBtn.className = 'snapshot-item-btn';
      const title = document.createElement('strong');
      title.textContent = snap.label || '手动快照';
      const meta = document.createElement('span');
      const kindTag = snap.trigger === 'compile' ? '编译' : snap.trigger === 'auto' ? '自动备份' : '里程碑';
      meta.textContent = `${kindTag} · ${formatSnapTime(snap.createdAt)} · ${snap.fileCount} 文件`;
      mainBtn.append(title, meta);
      mainBtn.addEventListener('click', () => selectSnapshot(snap.id));
      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'snapshot-del-btn';
      delBtn.title = '删除该快照';
      delBtn.textContent = '×';
      delBtn.addEventListener('click', e => { e.stopPropagation(); removeSnapshot(snap.id); });
      card.append(mainBtn, delBtn);
      list.append(card);
    }
    const targetId = (keepSelection && snapshotItems.some(s => s.id === selectedSnapshotId)) ? selectedSnapshotId : snapshotItems[0].id;
    await selectSnapshot(targetId);
  } catch (error) {
    notify(error.message || '读取快照列表失败', 'error');
  }
}

async function createManualSnapshot() {
  if (!state.projectRoot) return;
  if (state.dirty && !(await saveFile({ silent: true }))) return;
  const input = $('#snapshotLabelInput');
  const label = input?.value.trim() || `里程碑 ${new Date().toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}`;
  try {
    const res = await send('/api/snapshots', 'POST', { label, trigger: 'manual' });
    if (input) input.value = '';
    selectedSnapshotId = res.snapshot?.id || null;
    await refreshSnapshotsList({ keepSelection: true });
    notify(`已保存本地快照「${label}」`, 'success');
  } catch (error) {
    notify(error.message || '创建快照失败', 'error');
  }
}

async function selectSnapshot(id) {
  selectedSnapshotId = id;
  document.querySelectorAll('#snapshotList .snapshot-item').forEach((el, idx) => {
    el.classList.toggle('active', snapshotItems[idx]?.id === id);
  });
  try {
    const detail = await request(`/api/snapshots/detail?id=${encodeURIComponent(id)}`);
    const pills = $('#snapshotFilesPills');
    pills.replaceChildren();
    const files = detail.files || [];
    const sorted = [...files].sort((a, b) => {
      const rank = s => s === 'modified' ? 0 : s === 'deleted-now' ? 1 : s === 'added-now' ? 2 : 3;
      return rank(a.status) - rank(b.status) || a.path.localeCompare(b.path, 'zh-CN');
    });
    const statusMap = { modified: '已修改', 'deleted-now': '当前已删', 'added-now': '新增文件', same: '无变化' };
    for (const f of sorted) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `snap-file-pill status-${f.status}`;
      btn.dataset.snapFile = f.path;
      btn.textContent = `${f.path} (${statusMap[f.status] || f.status})`;
      btn.addEventListener('click', () => loadSnapshotFileDiff(id, f.path, f.inSnapshot));
      pills.append(btn);
    }
    $('#snapshotDiffActions').hidden = false;
    const initial = sorted.find(f => f.status === 'modified') || sorted.find(f => f.path === state.activeFile) || sorted[0];
    if (initial) await loadSnapshotFileDiff(id, initial.path, initial.inSnapshot);
    else $('#snapshotDiffView').innerHTML = '<div class="tree-empty">该快照内没有文本文件。</div>';
  } catch (error) {
    notify(error.message || '加载快照详情失败', 'error');
  }
}

async function loadSnapshotFileDiff(id, filePath, inSnapshot = true) {
  selectedSnapshotFile = filePath;
  document.querySelectorAll('#snapshotFilesPills .snap-file-pill').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.snapFile === filePath);
  });
  $('#restoreSingleFileBtn').disabled = !inSnapshot;
  try {
    const data = await request(`/api/snapshots/file?id=${encodeURIComponent(id)}&path=${encodeURIComponent(filePath)}`);
    const view = $('#snapshotDiffView');
    view.replaceChildren();
    if (data.snapshotContent === data.currentContent && data.existsInSnapshot && data.existsOnDisk) {
      const same = document.createElement('div');
      same.className = 'diff-same-banner';
      same.textContent = `✓ ${filePath} 当前内容与该快照完全一致（共 ${data.currentContent.split('\n').length} 行）。`;
      view.append(same);
      return;
    }
    const ops = buildLineDiff(data.snapshotContent, data.currentContent);
    const added = ops.filter(o => o.type === 'add').length;
    const removed = ops.filter(o => o.type === 'del').length;
    const summary = document.createElement('div');
    summary.className = 'diff-summary-bar';
    summary.innerHTML = `<span><strong>${escapeHtml(filePath)}</strong>：快照 → 当前工作区</span><span class="diff-counts"><em class="diff-c-del">-${removed}</em> <em class="diff-c-add">+${added}</em></span>`;
    view.append(summary);

    // Show changed lines with ±3 lines of surrounding context
    const changedIdx = new Set();
    ops.forEach((op, idx) => {
      if (op.type !== 'eq') {
        for (let k = Math.max(0, idx - 3); k <= Math.min(ops.length - 1, idx + 3); k++) changedIdx.add(k);
      }
    });
    const table = document.createElement('div');
    table.className = 'diff-lines';
    let lastShown = -1;
    let rendered = 0;
    for (let idx = 0; idx < ops.length; idx++) {
      if (!changedIdx.has(idx)) continue;
      if (rendered > 450) {
        const more = document.createElement('div');
        more.className = 'diff-hunk-sep';
        more.textContent = '… 差异行数较多，已截断显示前 450 行 …';
        table.append(more);
        break;
      }
      if (lastShown >= 0 && idx > lastShown + 1) {
        const sep = document.createElement('div');
        sep.className = 'diff-hunk-sep';
        sep.textContent = `··· 跳过 ${idx - lastShown - 1} 行未改动内容 ···`;
        table.append(sep);
      }
      lastShown = idx;
      rendered++;
      const op = ops[idx];
      const row = document.createElement('div');
      row.className = `diff-line diff-${op.type}`;
      const lnOld = document.createElement('span');
      lnOld.className = 'diff-ln';
      lnOld.textContent = op.oldLine ? String(op.oldLine) : '';
      const lnNew = document.createElement('span');
      lnNew.className = 'diff-ln';
      lnNew.textContent = op.newLine ? String(op.newLine) : '';
      const sign = document.createElement('span');
      sign.className = 'diff-sign';
      sign.textContent = op.type === 'add' ? '+' : op.type === 'del' ? '−' : ' ';
      const code = document.createElement('span');
      code.className = 'diff-code';
      code.textContent = op.text;
      row.append(lnOld, lnNew, sign, code);
      table.append(row);
    }
    view.append(table);
  } catch (error) {
    notify(error.message || '加载文件对比失败', 'error');
  }
}

async function restoreFromSnapshot({ singleFile = false } = {}) {
  if (!selectedSnapshotId) return;
  if (state.compiling) { notify('编译正在进行，请稍候再恢复快照', 'error'); return; }
  const target = singleFile ? selectedSnapshotFile : null;
  const label = snapshotItems.find(s => s.id === selectedSnapshotId)?.label || selectedSnapshotId;
  const msg = target
    ? `确定将「${target}」恢复到快照「${label}」的版本？系统会自动先为当前内容创建一份安全备份。`
    : `确定将全项目恢复到快照「${label}」的状态？系统会自动先为当前内容创建一份安全备份。`;
  if (!window.confirm(msg)) return;
  try {
    const res = await send('/api/snapshots/restore', 'POST', { id: selectedSnapshotId, ...(target ? { path: target } : {}) });
    fileSessions.clear();
    const tree = await request('/api/tree');
    state.files = tree.files;
    renderTree(); renderOpenTabs(); renderRootPicker();
    if (state.activeFile && state.files.some(f => f.path === state.activeFile)) {
      await reloadActiveFileFromDisk();
    }
    await loadReferences({ silent: true });
    await refreshSnapshotsList({ keepSelection: false });
    notify(`已恢复 ${res.restoredFiles?.length || 1} 个文件（并自动创建了恢复前安全备份）`, 'success');
  } catch (error) {
    notify(error.message || '恢复快照失败', 'error');
  }
}

async function removeSnapshot(id) {
  if (!window.confirm('确定删除这条本地快照？删除后不可找回。')) return;
  try {
    await request(`/api/snapshots?id=${encodeURIComponent(id)}`, { method: 'DELETE' });
    await refreshSnapshotsList({ keepSelection: true });
    notify('已删除快照');
  } catch (error) {
    notify(error.message || '删除快照失败', 'error');
  }
}

// --- Cross-File Atomic Symbol Rename (F2) ---
let renamePreviewTimer = null;

function triggerRenameAtCursor() {
  if (!state.projectRoot) { askProject(); return; }
  if (state.activeFile?.endsWith('.tex')) {
    const pos = editor.state.selection.main.head;
    const resolved = resolveLatexCommandAtPos(editor.state.doc, pos);
    if (resolved && (resolved.kind === 'label' || resolved.kind === 'ref')) {
      openSymbolRenameModal('label', resolved.target);
      return;
    }
    if (resolved && resolved.kind === 'cite') {
      openSymbolRenameModal('cite', resolved.target);
      return;
    }
  }
  openSymbolRenameModal('label', '');
}

function openSymbolRenameModal(kind = 'label', fromKey = '') {
  closeStudioMenu();
  if (!state.projectRoot) { askProject(); return; }
  const modal = $('#renameSymbolModal');
  if (!modal) return;
  $('#renameSymbolKind').value = kind === 'cite' ? 'cite' : 'label';
  $('#renameSymbolFrom').value = fromKey || '';
  $('#renameSymbolTo').value = fromKey || '';
  $('#renameSymbolWarning').hidden = true;
  $('#renameSymbolApply').disabled = true;
  $('#renameSymbolPreview').textContent = '修改「新名称」后将自动扫描全项目并预览所有受影响的文件与行号。';
  if (!modal.open) modal.showModal();
  const focusEl = fromKey ? $('#renameSymbolTo') : $('#renameSymbolFrom');
  focusEl.focus();
  focusEl.select();
}

async function previewSymbolRename() {
  const kind = $('#renameSymbolKind').value;
  const fromKey = $('#renameSymbolFrom').value.trim();
  const toKey = $('#renameSymbolTo').value.trim();
  const box = $('#renameSymbolPreview');
  const warn = $('#renameSymbolWarning');
  const applyBtn = $('#renameSymbolApply');
  warn.hidden = true;
  applyBtn.disabled = true;
  if (!fromKey || !toKey || fromKey === toKey) {
    box.textContent = '请输入不同的原名称与新名称以预览全篇改动。';
    return;
  }
  if (state.dirty) await saveFile({ silent: true });
  box.textContent = '正在扫描全项目引用…';
  try {
    const res = await send('/api/refactor/rename', 'POST', { kind, fromKey, toKey, dryRun: true });
    if (res.conflictWarning) {
      warn.textContent = `⚠️ ${res.conflictWarning}`;
      warn.hidden = false;
    }
    box.replaceChildren();
    if (!res.totalReplacements) {
      box.textContent = `未在项目中找到任何匹配的 ${kind === 'cite' ? '文献键' : '标签'}「${fromKey}」。`;
      return;
    }
    const header = document.createElement('div');
    header.className = 'rename-preview-head';
    header.textContent = `将同步更新 ${res.filesAffected.length} 个文件中的 ${res.totalReplacements} 处引用：`;
    box.append(header);
    for (const file of res.filesAffected) {
      const group = document.createElement('div');
      group.className = 'rename-preview-file';
      const fTitle = document.createElement('strong');
      fTitle.textContent = `${file.path}（${file.count} 处）`;
      group.append(fTitle);
      for (const ln of file.previewLines || []) {
        const lineEl = document.createElement('div');
        lineEl.className = 'rename-preview-line';
        lineEl.textContent = `L${ln.line}: ${ln.after}`;
        group.append(lineEl);
      }
      box.append(group);
    }
    applyBtn.disabled = false;
    applyBtn.textContent = `确认同步重命名（${res.totalReplacements} 处）`;
  } catch (error) {
    box.textContent = error.message || '预览失败';
  }
}

async function applySymbolRename() {
  const kind = $('#renameSymbolKind').value;
  const fromKey = $('#renameSymbolFrom').value.trim();
  const toKey = $('#renameSymbolTo').value.trim();
  if (!fromKey || !toKey || fromKey === toKey) return;
  if (state.dirty && !(await saveFile({ silent: true }))) return;
  try {
    const res = await send('/api/refactor/rename', 'POST', { kind, fromKey, toKey, dryRun: false });
    $('#renameSymbolModal').close();
    fileSessions.clear();
    if (state.activeFile && (res.modifiedFiles || []).includes(state.activeFile)) {
      await reloadActiveFileFromDisk();
    }
    await loadReferences({ silent: true });
    notify(`已完成全篇重命名：${fromKey} → ${toKey}（更新 ${res.modifiedFiles.length} 个文件共 ${res.totalReplacements} 处）`, 'success');
  } catch (error) {
    notify(error.message || '全篇重命名失败', 'error');
  }
}

// --- Visual Preamble & Academic Package Manager ---

async function openPreambleModal() {
  closeStudioMenu();
  if (!state.projectRoot) { askProject(); return; }
  const targetFile = state.rootFile || state.activeFile;
  if (!targetFile?.endsWith('.tex')) { notify('请先打开或指定一个 .tex 编译主文件', 'info'); return; }
  if (state.activeFile !== targetFile) await openFile(targetFile);
  if (state.activeFile !== targetFile) return;
  const modal = $('#preambleModal');
  if (!modal) return;
  $('#preambleModalSub').innerHTML = `管理主文件 <code>${escapeHtml(targetFile)}</code> 导言区已加载的 <code>\\usepackage</code> 宏包，一键启用或移除（可用 ⌘Z 撤销）。`;
  renderPreamblePackagesGrid();
  if (!modal.open) modal.showModal();
}

function getLoadedPreamblePackages(texText) {
  const docStart = texText.indexOf('\\begin{document}');
  const preamble = docStart >= 0 ? texText.slice(0, docStart) : texText;
  const loaded = new Set();
  for (const line of preamble.split('\n')) {
    const clean = line.replace(/(?<!\\)%.*/, '');
    for (const m of clean.matchAll(/\\usepackage(?:\[[^\]]*\])?\{([^}]+)\}/g)) {
      for (const name of m[1].split(',')) {
        const trimmed = name.trim();
        if (trimmed) loaded.add(trimmed);
      }
    }
  }
  return loaded;
}

function renderPreamblePackagesGrid() {
  const grid = $('#preamblePackagesGrid');
  if (!grid) return;
  const text = editor.state.doc.toString();
  const loaded = getLoadedPreamblePackages(text);
  grid.replaceChildren();
  for (const item of ACADEMIC_PACKAGES) {
    const isLoaded = loaded.has(item.pkg);
    const card = document.createElement('button');
    card.type = 'button';
    card.className = 'preamble-pkg-card' + (isLoaded ? ' loaded' : '');
    card.dataset.pkg = item.pkg;
    card.innerHTML = `<div class="preamble-pkg-top"><strong>${item.pkg}</strong><span class="preamble-pkg-badge">${isLoaded ? '✓ 已加载' : '＋ 添加'}</span></div><small>${item.desc}</small>`;
    card.addEventListener('click', () => togglePreamblePackage(item.pkg));
    grid.append(card);
  }
}

async function togglePreamblePackage(pkg) {
  const text = editor.state.doc.toString();
  const loaded = getLoadedPreamblePackages(text);
  if (!loaded.has(pkg)) {
    await addPackageToPreamble(pkg);
    renderPreamblePackagesGrid();
    return;
  }
  // Remove standalone \usepackage[...]{pkg} line safely inside preamble
  const docStart = text.indexOf('\\begin{document}');
  const searchEnd = docStart >= 0 ? docStart : text.length;
  const preamble = text.slice(0, searchEnd);
  const esc = pkg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const lineRe = new RegExp(`^[^%\\n]*\\\\usepackage(?:\\[[^\\]]*\\])?\\{\\s*${esc}\\s*\\}[ \\t]*(?:%[^\\n]*)?\\r?\\n?`, 'm');
  const m = preamble.match(lineRe);
  if (!m) {
    notify(`${pkg} 与其他宏包写在同一行 \\usepackage{...,${pkg}} 中，请在编辑器里手动调整`, 'info');
    return;
  }
  editor.dispatch({ changes: { from: m.index, to: m.index + m[0].length, insert: '' } });
  renderPreamblePackagesGrid();
  notify(`已从导言区移除 \\usepackage{${pkg}}（可用 ⌘Z 撤销）`, 'info');
}

// --- Academic Submission Export Studio ---
let lastFlattenedTex = '';

async function openExportModal() {
  closeStudioMenu();
  if (!state.projectRoot) { askProject(); return; }
  if (state.dirty) await saveFile({ silent: true });
  const modal = $('#exportModal');
  if (!modal) return;
  lastFlattenedTex = '';
  $('#flattenPreview').hidden = true;
  $('#flattenMeta').hidden = true;
  $('#copyFlattenedBtn').disabled = true;
  $('#downloadFlattenedBtn').disabled = true;
  if (!modal.open) modal.showModal();
}

function downloadZipBundle() {
  if (!state.projectRoot) return;
  const includePdf = $('#exportIncludePdf')?.checked ? '1' : '0';
  const root = state.rootFile || '';
  const url = `/api/export/bundle?rootFile=${encodeURIComponent(root)}&includePdf=${includePdf}`;
  const link = document.createElement('a');
  link.href = url;
  link.download = '';
  document.body.append(link);
  link.click();
  link.remove();
  notify('正在下载干净的投稿源码压缩包 (.zip)…', 'success');
}

async function runFlattenPreview() {
  if (!state.projectRoot || !state.rootFile) { notify('请先指定一个 .tex 编译主文件', 'error'); return; }
  if (state.dirty && !(await saveFile({ silent: true }))) return;
  const stripComments = Boolean($('#exportStripComments')?.checked);
  const btn = $('#generateFlattenBtn');
  if (btn) { btn.disabled = true; btn.textContent = '合并中…'; }
  try {
    const res = await send('/api/export/flatten', 'POST', { rootFile: state.rootFile, stripComments }, { timeoutMs: 30_000 });
    lastFlattenedTex = res.content || '';
    const preview = $('#flattenPreview');
    const meta = $('#flattenMeta');
    preview.value = lastFlattenedTex;
    preview.hidden = false;
    meta.hidden = false;
    meta.textContent = `✓ 已递归合并 ${res.filesMerged.length} 个文件（${res.filesMerged.join(' + ')}），共 ${res.lineCount.toLocaleString()} 行 · ${(res.bytes / 1024).toFixed(1)} KB`;
    $('#copyFlattenedBtn').disabled = false;
    $('#downloadFlattenedBtn').disabled = false;
    notify(`已合并 ${res.filesMerged.length} 个 .tex 文件`, 'success');
  } catch (error) {
    notify(error.message || '合并单文件失败', 'error');
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = '生成合并预览'; }
  }
}

// --- Interactive Writing Stats & Session Goal Popover ---
function computeTotalProjectWords() {
  const activeWords = statsCache.total || 0;
  let total = activeWords;
  for (const [p, entry] of Object.entries(state.wordCounts || {})) {
    if (p === state.activeFile) continue;
    total += entry?.total || 0;
  }
  return total;
}

function toggleStatsPopover(force) {
  const pop = $('#statsPopover');
  if (!pop) return;
  const open = force == null ? pop.hidden : Boolean(force);
  if (!open || !state.activeFile) { pop.hidden = true; return; }
  renderStatsPopover();
  pop.hidden = false;
}

function renderStatsPopover() {
  const pop = $('#statsPopover');
  if (!pop) return;
  const totalWords = computeTotalProjectWords();
  const base = state.sessionBaselineWords ?? totalWords;
  const delta = totalWords - base;
  const deltaText = delta > 0 ? `+${delta.toLocaleString()} 字` : delta < 0 ? `${delta.toLocaleString()} 字` : '0 字';
  const estPages = Math.max(1, Math.round(totalWords / 650));
  const estMinutes = Math.max(1, Math.round(totalWords / 450));

  const perFile = [];
  for (const [p, entry] of Object.entries(state.wordCounts || {})) {
    if (p === state.activeFile) continue;
    perFile.push({ path: p, total: entry?.total || 0 });
  }
  if (state.activeFile?.endsWith('.tex')) {
    perFile.push({ path: state.activeFile, total: statsCache.total || 0 });
  }
  perFile.sort((a, b) => b.total - a.total);
  const maxFileWords = Math.max(1, perFile[0]?.total || 1);

  pop.replaceChildren();
  const head = document.createElement('div');
  head.className = 'stats-pop-head';
  head.innerHTML = `<strong>📊 论文写作统计</strong><button type="button" class="stats-pop-close" aria-label="关闭统计">×</button>`;
  head.querySelector('.stats-pop-close').addEventListener('click', () => toggleStatsPopover(false));

  const metrics = document.createElement('div');
  metrics.className = 'stats-pop-metrics';
  metrics.innerHTML = `
    <div><span>全篇总字数</span><strong>${totalWords.toLocaleString()}</strong></div>
    <div><span>本次净增</span><strong class="${delta > 0 ? 'pos' : ''}">${deltaText}</strong></div>
    <div><span>估算篇幅</span><strong>~${estPages} 页 · ${estMinutes} 分钟读完</strong></div>
  `;

  const goalRow = document.createElement('div');
  goalRow.className = 'stats-goal-row';
  const goalPct = state.dailyWordGoal > 0 ? Math.min(100, Math.round((totalWords / state.dailyWordGoal) * 100)) : 0;
  goalRow.innerHTML = `
    <div class="stats-goal-top">
      <label>目标字数 <input id="statsGoalInput" type="number" min="0" max="200000" step="500" value="${state.dailyWordGoal || ''}" placeholder="如 8000" /></label>
      <span>${state.dailyWordGoal > 0 ? `${goalPct}%` : '未设目标'}</span>
    </div>
    ${state.dailyWordGoal > 0 ? `<div class="stats-goal-track"><div class="stats-goal-fill" style="width:${goalPct}%"></div></div>` : ''}
  `;
  goalRow.querySelector('#statsGoalInput').addEventListener('change', event => {
    const val = Math.max(0, Math.min(200000, Math.floor(Number(event.target.value) || 0)));
    state.dailyWordGoal = val;
    try { localStorage.setItem('yantai:wordGoal', String(val)); } catch {}
    renderStatsPopover();
  });

  const breakdown = document.createElement('div');
  breakdown.className = 'stats-breakdown';
  for (const item of perFile.slice(0, 8)) {
    const row = document.createElement('button');
    row.type = 'button';
    row.className = 'stats-file-row';
    const pct = Math.max(4, Math.round((item.total / maxFileWords) * 100));
    row.innerHTML = `<span class="stats-file-name">${escapeHtml(item.path)}</span><span class="stats-file-bar"><i style="width:${pct}%"></i></span><span class="stats-file-num">${item.total.toLocaleString()}</span>`;
    row.addEventListener('click', () => { toggleStatsPopover(false); openFile(item.path); });
    breakdown.append(row);
  }

  pop.append(head, metrics, goalRow, breakdown);
}

// Super Command & Navigation Palette (⌘P / ⌘K):
//   > commands · @ insert citation · # insert/jump label · : line number · plain files + headings + commands
let quickOpenItems = [];
let quickOpenActive = 0;

function getCommandPaletteEntries() {
  return [
    { id: 'compile', title: '编译全文 PDF', subtitle: '⌘↵ · 运行 Tectonic 编译主文件', run: () => compile() },
    { id: 'beautify', title: '✨ 一键美化 LaTeX 源码', subtitle: '⌘⇧I · 整理缩进、对齐表格 & 列、优化中英间距', run: () => beautifyLatexDocument() },
    { id: 'guide', title: '📖 打开零基础新手教程与界面导览', subtitle: '3 分钟上手 · 高频场景直达 · 避坑指南', run: () => toggleGuideModal(true) },
    { id: 'tutorialPaper', title: '🎓 创建交互式新手练习论文', subtitle: '自带公式、三线表、引用与中文注释讲解', run: () => startTutorialPaper() },
    { id: 'snippet', title: '选段极速预览（自动识别公式/表格）', subtitle: '⌘L · 单独编译当前块或选区', run: () => compileSelectedText() },
    { id: 'sync', title: '正向定位 PDF 到光标行', subtitle: '⌘J · SyncTeX 滚动并高亮', run: () => syncCursorToPdf() },
    { id: 'snapshots', title: '打开版本快照与逐行对比 (Time Machine)', subtitle: '纯本地快照 · 红绿 Diff · 一键回滚', run: () => openSnapshotModal() },
    { id: 'quickSnapshot', title: '立即保存当前版本快照', subtitle: '写入 .latex-tools/snapshots/', run: () => createManualSnapshot() },
    { id: 'export', title: '打包投稿源码 (.zip) / 合并单文件 (.tex)', subtitle: '自动排除临时文件，直投 arXiv / 期刊', run: () => openExportModal() },
    { id: 'checklist', title: '📋 投稿前自动检查清单（引用/缺图/占位符/编译状态）', subtitle: '提交论文或打包前的一键体检', run: () => openSubmissionChecklist() },
    { id: 'templateGallery', title: '🎨 打开模板中心与成品预览', subtitle: '毕业论文多章节 · Beamer 幻灯片 · 新手练习', run: () => openTemplateGallery() },
    { id: 'trash', title: '🗑 打开项目回收站（恢复已删除文件）', subtitle: '查看与原位恢复 .latex-tools/trash 中的文件', run: () => openTrashModal() },
    { id: 'preamble', title: '导言区与常用学术宏包管理', subtitle: '一键启停 booktabs / amsmath / hyperref 等', run: () => openPreambleModal() },
    { id: 'renameSymbol', title: '全篇同步重命名 \\label 或文献键', subtitle: 'F2 · 跨文件原子替换并自动备份', run: () => triggerRenameAtCursor() },
    { id: 'themeLight', title: '切换主题：宣纸亮白', subtitle: '清爽高对比纸面', run: () => applyTheme('light') },
    { id: 'themeSepia', title: '切换主题：羊皮护眼', subtitle: '温和暖黄护眼色调', run: () => applyTheme('sepia') },
    { id: 'themeDark', title: '切换主题：深夜墨韵暗色', subtitle: '夜间低眩光写作主题', run: () => applyTheme('dark') },
    { id: 'pdfFilter', title: state.pdfPaperFilter ? '关闭 PDF 深夜/护眼反色底纸' : '开启 PDF 深夜/护眼反色底纸', subtitle: '夜间阅读 PDF 不刺眼', run: () => applyPdfPaperFilter(!state.pdfPaperFilter) },
    { id: 'pdfSpread', title: '切换 PDF 双页对照 / 连续 / 单页模式', subtitle: '论文定稿排版通览', run: () => $('#togglePdfMode').click() },
    { id: 'liveMath', title: state.liveMathEnabled ? '关闭实时 KaTeX 公式预览' : '开启实时 KaTeX 公式预览', subtitle: '光标进入公式零延迟渲染', run: () => { $('#liveMathToggle').click(); } },
    { id: 'inlineMathCards', title: state.inlineMathCards ? '关闭编辑器内嵌公式卡片' : '开启编辑器内嵌公式卡片', subtitle: '在源码下方直接渲染所见即所得公式卡片', run: () => { $('#inlineMathCardsToggle')?.click(); } },
    { id: 'layoutWrite', title: '分栏布局：写作优先（编辑区 68%）', subtitle: '宽敞写字空间', run: () => applyLayoutPreset(32) },
    { id: 'layoutBalanced', title: '分栏布局：双栏均衡（默认比例）', subtitle: '编辑与 PDF 预览平衡', run: () => applyLayoutPreset(46) },
    { id: 'layoutReview', title: '分栏布局：审阅优先（PDF 区 60%）', subtitle: '放大右侧 PDF 通览排版', run: () => applyLayoutPreset(60) },
    { id: 'thesisTpl', title: '创建模板：毕业论文多章节结构', subtitle: '自动创建 sections/ 模块化目录与 main.tex', run: () => createTemplate('thesis') },
    { id: 'beamerTpl', title: '创建模板：组会 / 答辩中文 Beamer 幻灯片', subtitle: '16:9 演示文稿，开箱即编', run: () => createTemplate('beamer') },
    { id: 'stats', title: '查看论文各章节字数与写作进度', subtitle: '目标进度条 · 估算页数', run: () => toggleStatsPopover(true) },
    { id: 'focus', title: state.focusMode ? '退出专注写作模式' : '进入专注写作模式', subtitle: '⌘⇧\\ · 隐藏左右栏居中纸面', run: () => toggleFocusMode() },
    { id: 'health', title: '论文体检（断链引用/缺失图片/重复标签）', subtitle: `当前检出 ${state.health?.issueCount || 0} 个问题`, run: () => { if (state.focusMode) toggleFocusMode(false); showTab('references'); state.refFilter = 'health'; renderReferences(); } },
    { id: 'bib', title: '粘贴 / 抓取 DOI·arXiv / 导入 BibTeX 文献', subtitle: '不离开正文直接写入 .bib 并插入引用', run: () => openQuickBibImport('') },
    { id: 'editTable', title: '可视化编辑光标处的 LaTeX 表格', subtitle: '读入表格设计器并原地更新', run: () => loadTableFromCursor() },
    { id: 'alignTable', title: '格式化对齐当前 LaTeX 表格列', subtitle: '自动对齐 & 与换行符', run: () => formatLatexTableAtCursor() },
    { id: 'search', title: '跨文件搜索与批量替换', subtitle: '⌘⇧F · 支持正则与全量扫描', run: () => openSearch() },
    { id: 'newFile', title: '新建 .tex / .bib 章节文件', subtitle: '自动创建子目录', run: () => createFile() },
    { id: 'renameFile', title: '重命名 / 移动当前文件', subtitle: state.activeFile || '需先打开文件', run: () => state.activeFile ? renameProjectFile(state.activeFile) : notify('请先打开文件', 'info') },
    { id: 'nextErr', title: '跳转到下一处编译报错', subtitle: '⌘⇧E', run: () => goToNextDiagnostic() },
    { id: 'autoSave', title: state.autoSave ? '关闭自动保存' : '开启自动保存', subtitle: '停顿 1.5s 自动写入磁盘', run: () => { $('#autoSaveToggle').click(); } },
    { id: 'autoCompile', title: state.autoCompile ? '关闭保存即编译' : '开启保存即编译', subtitle: '保存后自动在后台更新 PDF', run: () => { $('#autoCompileToggle').click(); } },
    { id: 'autoSync', title: state.autoSyncPdf ? '关闭编译后跟随光标' : '开启编译后跟随光标', subtitle: '编译完成自动定位右侧 PDF', run: () => { $('#autoSyncToggle').click(); } },
    { id: 'clean', title: '清理编译缓存 (.latex-tools/build)', subtitle: '不影响源码文件', run: () => cleanBuildArtifacts() },
    { id: 'finder', title: '在 Finder 中打开项目文件夹', subtitle: state.projectRoot || '', run: () => revealInFinder() },
    { id: 'shortcuts', title: '查看全部快捷键速查表', subtitle: '⌘?', run: () => toggleShortcutsModal(true) }
  ];
}

function buildQuickOpenItems(query) {
  const raw = query.trim();
  const items = [];

  // :123 → jump to line number in active file
  if (raw.startsWith(':')) {
    const num = Number(raw.slice(1).trim());
    if (state.activeFile) {
      const maxLine = editor.state.doc.lines;
      const target = Number.isFinite(num) && num >= 1 ? Math.min(num, maxLine) : 1;
      items.push({
        kind: 'command',
        title: `跳转到第 ${target} 行`,
        subtitle: `${state.activeFile}（共 ${maxLine} 行）`,
        run: () => jumpToLine(target)
      });
    }
    return items;
  }

  // > command mode
  if (raw.startsWith('>')) {
    const q = raw.slice(1).trim().toLowerCase();
    for (const cmd of getCommandPaletteEntries()) {
      if (!q || `${cmd.title} ${cmd.subtitle} ${cmd.id}`.toLowerCase().includes(q)) {
        items.push({ kind: 'command', title: cmd.title, subtitle: cmd.subtitle, run: cmd.run, score: 0 });
      }
    }
    return items.slice(0, 60);
  }

  // @ insert citation mode
  if (raw.startsWith('@')) {
    const q = raw.slice(1).trim().toLowerCase();
    const citeCmd = state.citeCommand || 'cite';
    for (const ref of state.references) {
      const hay = `${ref.key} ${ref.title || ''} ${ref.author || ''} ${ref.year || ''}`.toLowerCase();
      if (!q || hay.includes(q)) {
        items.push({
          kind: 'cite',
          title: `\\${citeCmd}{${ref.key}}`,
          subtitle: [ref.title, ref.author, ref.year].filter(Boolean).join(' · ') || ref.file,
          file: ref.file,
          line: ref.line || 1,
          run: shift => shift && ref.file ? openFile(ref.file, ref.line || 1) : insertSnippet(`\\${citeCmd}{${ref.key}}`),
          score: ref.key.toLowerCase().startsWith(q) ? 0 : 1
        });
      }
    }
    return items.sort((a, b) => a.score - b.score).slice(0, 60);
  }

  // # insert / jump label mode
  if (raw.startsWith('#')) {
    const q = raw.slice(1).trim().toLowerCase();
    for (const lb of state.labels) {
      const hay = `${lb.key} ${lb.context || ''} ${lb.file || ''}`.toLowerCase();
      if (!q || hay.includes(q)) {
        const cmd = lb.key.startsWith('eq:') ? 'eqref' : 'ref';
        items.push({
          kind: 'label',
          title: `\\${cmd}{${lb.key}}`,
          subtitle: [lb.context, `${lb.file}:${lb.line || 1}`].filter(Boolean).join(' · '),
          file: lb.file,
          line: lb.line || 1,
          run: shift => shift && lb.file ? openFile(lb.file, lb.line || 1) : insertSnippet(`\\${cmd}{${lb.key}}`),
          score: lb.key.toLowerCase().startsWith(q) ? 0 : 1
        });
      }
    }
    return items.sort((a, b) => a.score - b.score).slice(0, 60);
  }

  const q = raw.toLowerCase();
  for (const file of state.files) {
    const label = file.path.split('/').pop();
    if (!q || file.path.toLowerCase().includes(q)) {
      items.push({
        kind: file.type === 'image' ? 'image' : 'file',
        title: label,
        subtitle: file.path + (file.path === state.rootFile ? ' · 主文件' : ''),
        file: file.path,
        line: null,
        score: file.path === state.activeFile ? 1 : (label.toLowerCase().startsWith(q) ? 0 : 2)
      });
    }
  }
  const headings = getEffectiveOutline();
  for (const h of headings) {
    const hay = `${h.title} ${h.file || ''}`.toLowerCase();
    if (!q || hay.includes(q)) {
      items.push({
        kind: 'heading',
        title: `§ ${h.title}`,
        subtitle: `${h.file || state.activeFile} : 第 ${h.line} 行`,
        file: h.file || state.activeFile,
        line: h.line,
        score: q ? (h.title.toLowerCase().startsWith(q) ? 1 : 3) : 4
      });
    }
  }
  if (q) {
    for (const cmd of getCommandPaletteEntries()) {
      if (`${cmd.title} ${cmd.subtitle}`.toLowerCase().includes(q)) {
        items.push({ kind: 'command', title: cmd.title, subtitle: cmd.subtitle, run: cmd.run, score: 5 });
      }
    }
  }
  return items.sort((a, b) => a.score - b.score).slice(0, 60);
}

function openQuickSwitcher(initialPrefix = '') {
  if (!state.projectRoot) { askProject(); return; }
  if ($('#searchModal').open) $('#searchModal').close();
  if ($('#shortcutsModal')?.open) $('#shortcutsModal').close();
  const modal = $('#quickOpenModal');
  const input = $('#quickOpenInput');
  input.value = typeof initialPrefix === 'string' ? initialPrefix : '';
  quickOpenItems = buildQuickOpenItems(input.value);
  quickOpenActive = 0;
  renderQuickOpenResults();
  modal.showModal();
  input.focus();
  input.setSelectionRange(input.value.length, input.value.length);
}

function closeQuickSwitcher() {
  $('#quickOpenModal').close();
  editor.focus();
}

function renderQuickOpenResults() {
  const box = $('#quickOpenResults');
  box.replaceChildren();
  if (!quickOpenItems.length) {
    const empty = document.createElement('div');
    empty.className = 'tree-empty';
    empty.textContent = '没有匹配项（试试输入 >命令、@文献、#标签 或 :行号）。';
    box.append(empty);
    return;
  }
  const badgeText = { heading: '节', image: '图', file: '文', command: '⌘', cite: '@', label: '#' };
  quickOpenItems.forEach((item, index) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'search-item quick-open-item' + (index === quickOpenActive ? ' active' : '');
    const badge = document.createElement('span');
    badge.className = 'quick-kind-badge ' + item.kind;
    badge.textContent = badgeText[item.kind] || '文';
    const main = document.createElement('span');
    main.className = 'quick-open-title';
    main.textContent = item.title;
    const sub = document.createElement('span');
    sub.className = 'quick-open-sub';
    sub.textContent = item.subtitle;
    btn.append(badge, main, sub);
    btn.addEventListener('click', event => chooseQuickOpenItem(index, event.shiftKey));
    box.append(btn);
  });
}

async function chooseQuickOpenItem(index, shiftKey = false) {
  const item = quickOpenItems[index];
  if (!item) return;
  closeQuickSwitcher();
  if (typeof item.run === 'function') {
    await item.run(shiftKey);
    return;
  }
  if (item.kind === 'image') {
    showTab('insert');
    $('#imageSelect').value = item.file;
    updateImageThumb();
    notify(`已选中图片 ${item.file}`);
    return;
  }
  await openFile(item.file, item.line);
}

async function createFile() {
  if (!state.projectRoot) return;
  showModal({ title: '新建文件', description: '请输入相对于项目目录的文件名（如 sections/intro.tex），子文件夹会自动创建。', placeholder: 'sections/introduction.tex', submit: '创建文件', action: async value => {
    try {
      const data = await send('/api/file', 'POST', { path: value.trim(), content: '' });
      state.files = (await request('/api/tree')).files;
      if (!state.rootFile && data.path.endsWith('.tex')) state.rootFile = data.path;
      renderTree(); renderRootPicker(); await openFile(data.path);
      notify('文件已创建', 'success');
    } catch (error) { notify(error.message, 'error'); }
  } });
}

function showFirstPaperForm() {
  const occupied = state.files.some(file => file.path === 'main.tex');
  $('#paperFolder').textContent = state.projectRoot.split('/').filter(Boolean).pop() || state.projectRoot;
  $('#paperFolder').title = state.projectRoot;
  $('#paperError').hidden = !occupied;
  $('#paperError').textContent = occupied ? '这里已有 main.tex。请更换文件夹，为新论文单独保存一份。' : '';
  $('#generateFirstPaper').disabled = occupied;
  if (!$('#firstPaperDialog').open) $('#firstPaperDialog').showModal();
  (occupied ? $('#changePaperFolder') : $('#paperTitle')).focus();
}

function chooseFirstPaperFolder() {
  const select = async (folder, native = false) => {
    const form = $('#firstPaperForm');
    form.inert = true;
    let opened;
    try { opened = await openProject(folder, native); }
    finally { form.inert = false; }
    if (opened && opened === state.projectRoot) showFirstPaperForm();
  };
  showModal({
    title: '选择论文的保存位置',
    description: '用系统窗口选择一个文件夹，也可以在窗口中新建文件夹。',
    placeholder: '或粘贴文件夹的完整路径', submit: '使用此文件夹', choose: true,
    action: folder => select(folder), pickFolder: () => select(null, true)
  });
  $('#modalRecentWrap').hidden = true;
  $('#chooseFolder').focus();
}

function startFirstPaper() {
  if (state.compiling) { notify('请等当前编译结束后再新建论文。', 'info'); return; }
  if (state.projectRoot && !state.rootFile) showFirstPaperForm();
  else chooseFirstPaperFolder();
}

async function generateFirstPaper(event) {
  event.preventDefault();
  const button = $('#generateFirstPaper');
  if (button.disabled) return;
  const projectRoot = state.projectRoot;
  const title = $('#paperTitle').value.trim();
  const paragraph = $('#paperBody').value.trim();
  if (!title || !paragraph) {
    $('#paperError').textContent = !title ? '请填写论文题目。' : '请写下第一段正文。';
    $('#paperError').hidden = false;
    (!title ? $('#paperTitle') : $('#paperBody')).focus();
    return;
  }
  const dialog = $('#firstPaperDialog');
  dialog.setAttribute('aria-busy', 'true');
  for (const field of dialog.querySelectorAll('input, textarea')) field.readOnly = true;
  button.disabled = true;
  button.textContent = '正在创建论文…';
  $('#cancelFirstPaper').disabled = $('#changePaperFolder').disabled = true;
  $('#paperError').hidden = true;
  try {
    const result = await send('/api/template', 'POST', {
      kind: 'first-paper', projectRoot, title, author: $('#paperAuthor').value, paragraph
    });
    dialog.close();
    $('#firstPaperForm').reset();
    if (state.projectRoot !== projectRoot) return;
    state.files = result.files;
    state.rootFile = result.main;
    state.templatesExpanded = false;
    renderAll();
    await openFile(result.main);
    if (state.projectRoot !== projectRoot || state.activeFile !== result.main) return;
    const doc = editor.state.doc;
    const bodyEnd = doc.toString().lastIndexOf('\n\\end{document}');
    if (bodyEnd >= 0) editor.dispatch({ selection: { anchor: bodyEnd }, scrollIntoView: true });
    editor.focus();
    scheduleReferences(100);
    showTab('preview');
    await compile();
  } catch (error) {
    if (!dialog.open) { notify(error.message, 'error'); return; }
    $('#paperError').textContent = error.message;
    $('#paperError').hidden = false;
  } finally {
    dialog.removeAttribute('aria-busy');
    for (const field of dialog.querySelectorAll('input, textarea')) field.readOnly = false;
    button.disabled = false;
    button.textContent = '生成论文并预览';
    $('#cancelFirstPaper').disabled = $('#changePaperFolder').disabled = false;
  }
}

async function createTemplate(kind) {
  if (!state.projectRoot) { askProject(); return; }
  try {
    const result = await send('/api/template', 'POST', { kind });
    state.files = result.files; state.rootFile = result.main;
    renderAll(); await openFile(result.main);
    scheduleReferences(100);
    notify('模板已创建，可以开始写作', 'success');
  } catch (error) { notify(error.message, 'error'); }
}

function setRootFile(newRoot) {
  if (state.compiling) {
    // 编译进行中换主文件会让 A 的 PDF / SyncTeX 被当成新主文件 B 的结果来渲染与反查
    notify('编译正在进行，先取消或等它结束再切换主文件', 'error');
    renderRootPicker();
    return;
  }
  state.rootFile = newRoot || null;
  if (state.projectRoot && state.rootFile) {
    try { localStorage.setItem(`yantai:rootFile:${state.projectRoot}`, state.rootFile); } catch {}
  }
  state.pdfUrl = null;
  state.pdfFingerprint = null;
  state.pdfStale = false;
  state.result = null;
  state.fullCompileBackup = null;
  populateFileDiagnostics([]);
  renderRootPicker();
  renderTree();
  renderFileStatus();
  renderResult();
  if (state.rootFile) void restoreExistingPdf(projectVersion, state.rootFile);
  scheduleReferences(100);
  $('#compileButton').disabled = state.compiling || !state.rootFile;
}

$('#modal').addEventListener('close', () => { if ($('#modal').returnValue === 'submit' && modalAction) modalAction($('#modalInput').value); });
$('#modalInput').addEventListener('keydown', event => {
  if (event.key === 'Enter' && !event.isComposing) {
    event.preventDefault();
    $('#modal').close('submit');
  }
});
$('#chooseFolder').addEventListener('click', () => { $('#modal').close('cancel'); modalFolderAction?.(); });
$('#toggleSidebar').addEventListener('click', toggleSidebar);
$('#openProjectTop').addEventListener('click', askProject);
$('#headerProjectTrigger').addEventListener('click', askProject);
$('#startFirstPaper').addEventListener('click', startFirstPaper);
$('#sidebarFirstPaper').addEventListener('click', startFirstPaper);
$('#firstPaperForm').addEventListener('submit', generateFirstPaper);
$('#firstPaperDialog').addEventListener('cancel', event => {
  if ($('#firstPaperDialog').hasAttribute('aria-busy') || $('#firstPaperForm').inert) event.preventDefault();
});
$('#cancelFirstPaper').addEventListener('click', () => $('#firstPaperDialog').close());
$('#changePaperFolder').addEventListener('click', chooseFirstPaperFolder);
$('#emptyOpen').addEventListener('click', askProject);
$('#topbarMore').addEventListener('click', event => { event.stopPropagation(); toggleHeaderMenu(); });
// 菜单里点按钮就收起（复选框是连续操作，点完保持展开）
$('#topbarOverflow').addEventListener('click', event => { if (event.target.closest('button')) toggleHeaderMenu(false); });
document.addEventListener('pointerdown', event => {
  const actions = $('.header-actions');
  if (actions?.classList.contains('menu-open') && !event.target.closest('.header-actions')) {
    toggleHeaderMenu(false);
  }
  const ctx = $('#fileContextMenu');
  if (ctx && !ctx.hidden && !event.target.closest('#fileContextMenu') && !event.target.closest('[data-file-menu]')) {
    closeFileContextMenu();
  }
});
window.addEventListener('keydown', event => { if (event.key === 'Escape') { toggleHeaderMenu(false); closeFileContextMenu(); closeStudioMenu(); toggleStatsPopover(false); hideSelectionToolbar(); } });
$('#convertPastedTableBtn').addEventListener('click', convertPendingPastedTable);
$('#openPastedTableDesignerBtn').addEventListener('click', () => {
  const offer = pendingPastedTable;
  hidePastedTableOffer();
  if (!offer) return;
  applyParsedTable(offer.parsed);
  if (state.focusMode) toggleFocusMode(false);
  showTab('insert');
});
$('#dismissPastedTableBtn').addEventListener('click', hidePastedTableOffer);
$('#commandPaletteBtn').addEventListener('click', () => openQuickSwitcher('>'));
$('#saveButton').addEventListener('click', async () => {
  const ok = await saveFile();
  if (ok && state.autoCompile) scheduleAutoBuild();
});
$('#reloadConflictFile').addEventListener('click', reloadActiveFileFromDisk);
$('#keepEditingConflict').addEventListener('click', () => { $('#conflictBar').hidden = true; notify('保留当前编辑内容，保存时将写入当前内容'); editor.focus(); });
$('#forceSaveConflictFile').addEventListener('click', async () => {
  const ok = await saveFile({ force: true });
  if (ok && state.autoCompile) scheduleAutoBuild();
});
$('#compileButton').addEventListener('click', () => compile());
$('#cancelCompileButton').addEventListener('click', cancelCurrentCompile);
$('#syncToPdfBtn').addEventListener('click', () => syncCursorToPdf());
$('#snippetCompileBtn').addEventListener('click', () => compileSelectedText());
$('#beautifySourceBtn')?.addEventListener('click', () => beautifyLatexDocument());
$('#focusModeBtn').addEventListener('click', () => toggleFocusMode());
$('#startTutorialPaper')?.addEventListener('click', startTutorialPaper);
$('#guideHelpBtn')?.addEventListener('click', () => toggleGuideModal(true));
$('#footerGuideBtn')?.addEventListener('click', () => toggleGuideModal(true));
$('#emptyGuideBtn')?.addEventListener('click', () => toggleGuideModal(true, 'quickstart'));
$('#guideClose')?.addEventListener('click', () => toggleGuideModal(false));
$('#guideModal')?.addEventListener('click', event => { if (event.target === $('#guideModal')) toggleGuideModal(false); });
$('#guideModal')?.addEventListener('cancel', event => { event.preventDefault(); toggleGuideModal(false); });
document.querySelectorAll('[data-guide-tab]').forEach(btn => {
  btn.addEventListener('click', () => setGuideTab(btn.dataset.guideTab));
});
$('#guideBody')?.addEventListener('click', event => {
  const actBtn = event.target.closest('[data-guide-action]');
  if (!actBtn) return;
  const act = actBtn.dataset.guideAction;
  toggleGuideModal(false);
  if (act === 'tutorial') startTutorialPaper();
  else if (act === 'firstPaper') startFirstPaper();
  else if (act === 'openProject') askProject();
  else if (act === 'mathSearch') {
    if (state.focusMode) toggleFocusMode(false);
    showTab('insert');
    requestAnimationFrame(() => $('#mathSearchInput')?.focus());
  } else if (act === 'tableDesigner') {
    if (state.focusMode) toggleFocusMode(false);
    showTab('insert');
    requestAnimationFrame(() => $('#tableGrid')?.scrollIntoView({ behavior: 'smooth', block: 'center' }));
  } else if (act === 'bibImport') {
    openQuickBibImport('');
  } else if (act === 'beautify') {
    beautifyLatexDocument();
  } else if (act === 'snapshots') {
    openSnapshotModal();
  } else if (act === 'preamble') {
    openPreambleModal();
  } else if (act === 'export') {
    openExportModal();
  } else if (act === 'shortcuts') {
    toggleShortcutsModal(true);
  }
});
function applyLayoutPreset(inspectorPercent) {
  if (state.focusMode) toggleFocusMode(false);
  const v = applyInspectorWidth(inspectorPercent);
  try { localStorage.setItem(INSPECTOR_WIDTH_KEY, String(v)); } catch {}

  if (pdfDocument) {
    cancelAnimationFrame(resizeFrame);
    resizeFrame = requestAnimationFrame(() => renderPdfView(pdfGeneration, { preserveScroll: true }));
  }
  notify(`已切换分栏比例（右侧预览 ${Math.round(v)}%）`, 'info');
}

function toggleLiveLintPopover(force) {
  const pop = $('#liveLintPopover');
  if (!pop) return;
  const shouldOpen = force == null ? pop.hidden : Boolean(force);
  if (!shouldOpen) { pop.hidden = true; return; }
  pop.replaceChildren();
  const issues = lastLiveLintIssues || [];
  const head = document.createElement('div');
  head.className = 'live-lint-pop-head';
  const title = document.createElement('strong');
  title.textContent = issues.length ? `实时语法体检（${issues.length} 处）` : '实时语法体检';
  head.append(title);
  const fixable = issues.filter(i => i.actions?.length);
  if (fixable.length >= 1) {
    const fixAllBtn = document.createElement('button');
    fixAllBtn.type = 'button';
    fixAllBtn.className = 'mini-action-btn live-lint-fixall';
    fixAllBtn.textContent = `⚡ 一键修复全部 (${fixable.length})`;
    fixAllBtn.addEventListener('click', () => {
      // Apply from bottom of document upwards so character offsets stay valid
      const ordered = [...fixable].sort((a, b) => (b.from || 0) - (a.from || 0));
      let count = 0;
      for (const item of ordered) {
        try {
          item.actions[0].apply(editor, item.from, item.to);
          count++;
        } catch {}
      }
      pop.hidden = true;
      refreshEditorDiagnostics();
      if (count > 0) notify(`⚡ 已一键修复本页 ${count} 处语法问题（可用 ⌘Z 撤销）`, 'success');
    });
    head.append(fixAllBtn);
  }
  pop.append(head);

  if (!issues.length) {
    const ok = document.createElement('div');
    ok.className = 'live-lint-pop-empty';
    ok.textContent = '✓ 当前文件未发现未转义字符、公式中文标点、括号不匹配或缺失宏包等问题。';
    pop.append(ok);
  } else {
    const list = document.createElement('div');
    list.className = 'live-lint-pop-list';
    for (const item of issues) {
      const row = document.createElement('div');
      row.className = `live-lint-pop-item ${item.severity === 'error' ? 'err' : 'warn'}`;
      const jump = document.createElement('button');
      jump.type = 'button';
      jump.className = 'live-lint-pop-jump';
      jump.innerHTML = `<span class="lint-line-tag">第 ${item.line || 1} 行</span><span>${escapeHtml(item.message.replace(/^\[实时体检\]\s*/, ''))}</span>`;
      jump.addEventListener('click', () => {
        pop.hidden = true;
        if (item.line) jumpToLine(item.line);
      });
      row.append(jump);
      if (item.actions?.length) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'mini-action-btn';
        btn.textContent = item.actions[0].name;
        btn.addEventListener('click', e => {
          e.stopPropagation();
          item.actions[0].apply(editor, item.from, item.to);
          pop.hidden = true;
          refreshEditorDiagnostics();
          notify('已修复（可用 ⌘Z 撤销）', 'success');
        });
        row.append(btn);
      }
      list.append(row);
    }
    pop.append(list);
  }
  pop.hidden = false;
}

$('#liveLintBadge')?.addEventListener('click', event => {
  event.stopPropagation();
  toggleLiveLintPopover();
});
document.addEventListener('click', event => {
  const pop = $('#liveLintPopover');
  if (pop && !pop.hidden && !pop.contains(event.target) && event.target !== $('#liveLintBadge')) {
    pop.hidden = true;
  }
});
$('#shortcutsHelpBtn').addEventListener('click', () => toggleShortcutsModal());
$('#shortcutsClose').addEventListener('click', () => toggleShortcutsModal(false));
$('#shortcutsModal').addEventListener('click', event => { if (event.target === $('#shortcutsModal')) toggleShortcutsModal(false); });
$('#shortcutsModal').addEventListener('cancel', event => { event.preventDefault(); toggleShortcutsModal(false); });
$('#toggleTemplatesBtn').addEventListener('click', () => {
  state.templatesExpanded = !state.templatesExpanded;
  syncTemplatesSection();
});
$('#outlineFilterInput').addEventListener('input', event => {
  state.outlineFilter = event.target.value;
  renderOutline();
});
$('#snippetBackToLine').addEventListener('click', () => {
  const meta = state.result?.snippetMeta;
  if (meta?.editorFile) openFile(meta.editorFile, meta.fromLine || 1);
});
$('#exitSnippetPreview').addEventListener('click', exitSnippetPreview);
$('#fontSmaller').addEventListener('click', () => {
  state.editorFontSize = Math.max(12, state.editorFontSize - 1);
  try { localStorage.setItem('yantai:fontSize', String(state.editorFontSize)); } catch {}
  applyEditorFontSize();
});
$('#fontLarger').addEventListener('click', () => {
  state.editorFontSize = Math.min(20, state.editorFontSize + 1);
  try { localStorage.setItem('yantai:fontSize', String(state.editorFontSize)); } catch {}
  applyEditorFontSize();
});
$('#cursorPos').addEventListener('click', () => {
  if (!state.activeFile) return;
  editor.focus();
  gotoLine(editor);
});
$('#revealPdf').addEventListener('click', revealPdfInFinder);
$('#cleanBuildTop').addEventListener('click', cleanBuildArtifacts);
$('#cleanBuildLogs').addEventListener('click', cleanBuildArtifacts);
$('#copyRawLog').addEventListener('click', async () => {
  const text = $('#rawLog').textContent || '';
  try {
    await navigator.clipboard.writeText(text);
    notify('编译日志已复制到剪贴板', 'success');
  } catch {
    notify('复制失败，请手动选中复制', 'error');
  }
});
document.querySelectorAll('[data-log-filter]').forEach(btn => {
  btn.addEventListener('click', () => {
    state.logFilter = btn.dataset.logFilter || 'all';
    renderDiagnosticsList();
  });
});
$('#refreshTree').addEventListener('click', refreshTree);
$('#revealFinder').addEventListener('click', revealInFinder);
$('#newFile').addEventListener('click', createFile);
$('#treeFilterInput').addEventListener('input', event => {
  state.treeFilter = event.target.value;
  renderTree();
});
$('#quickOpenBtn').addEventListener('click', openQuickSwitcher);
$('#quickOpenClose').addEventListener('click', closeQuickSwitcher);
$('#quickOpenModal').addEventListener('click', event => { if (event.target === $('#quickOpenModal')) closeQuickSwitcher(); });
$('#quickOpenModal').addEventListener('cancel', event => { event.preventDefault(); closeQuickSwitcher(); });
$('#quickOpenInput').addEventListener('input', event => {
  quickOpenItems = buildQuickOpenItems(event.target.value);
  quickOpenActive = 0;
  renderQuickOpenResults();
});
$('#quickOpenInput').addEventListener('keydown', event => {
  if (event.key === 'ArrowDown') {
    event.preventDefault();
    if (quickOpenItems.length) {
      quickOpenActive = (quickOpenActive + 1) % quickOpenItems.length;
      renderQuickOpenResults();
      $('#quickOpenResults').querySelector('.active')?.scrollIntoView({ block: 'nearest' });
    }
  } else if (event.key === 'ArrowUp') {
    event.preventDefault();
    if (quickOpenItems.length) {
      quickOpenActive = (quickOpenActive - 1 + quickOpenItems.length) % quickOpenItems.length;
      renderQuickOpenResults();
      $('#quickOpenResults').querySelector('.active')?.scrollIntoView({ block: 'nearest' });
    }
  } else if (event.key === 'Enter') {
    event.preventDefault();
    if (quickOpenItems.length) chooseQuickOpenItem(quickOpenActive, event.shiftKey);
  }
});
$('#searchProjectBtn').addEventListener('click', openSearch);
$('#searchClose').addEventListener('click', closeSearch);
$('#searchInput').addEventListener('input', runSearch);
$('#searchInput').addEventListener('keydown', event => {
  if (event.key === 'ArrowDown') { event.preventDefault(); moveSearchActive(1); }
  else if (event.key === 'ArrowUp') { event.preventDefault(); moveSearchActive(-1); }
  else if (event.key === 'Enter') {
    event.preventDefault();
    if (searchActive >= 0) chooseSearchMatch(searchActive);
    else if (searchMatches.length) chooseSearchMatch(0);
  }
});
$('#searchModal').addEventListener('click', event => { if (event.target === $('#searchModal')) closeSearch(); });
$('#searchModal').addEventListener('cancel', event => { event.preventDefault(); closeSearch(); });
const toggleSearchFlag = (id, key) => $(id).addEventListener('click', () => {
  state[key] = !state[key];
  $(id).classList.toggle('active', state[key]);
  runSearch();
});
toggleSearchFlag('#searchCase', 'searchCaseSensitive');
toggleSearchFlag('#searchRegex', 'searchRegex');
toggleSearchFlag('#searchAllFiles', 'searchAllFiles');
$('#searchReplaceToggle').addEventListener('click', () => {
  const row = $('#searchReplaceRow');
  const open = row.hidden;
  row.hidden = !open;
  $('#searchReplaceToggle').classList.toggle('active', open);
  if (open) $('#searchReplaceInput').focus();
});
$('#quickbarMoreBtn')?.addEventListener('click', event => {
  event.stopPropagation();
  const menu = $('#quickbarMoreMenu');
  if (!menu) return;
  const open = menu.hidden;
  menu.hidden = !open;
  $('#quickbarMoreBtn').setAttribute('aria-expanded', open ? 'true' : 'false');
});
$('#quickbarMoreMenu')?.addEventListener('click', () => {
  $('#quickbarMoreMenu').hidden = true;
  $('#quickbarMoreBtn')?.setAttribute('aria-expanded', 'false');
});
document.addEventListener('click', event => {
  const menu = $('#quickbarMoreMenu');
  if (menu && !menu.hidden && !menu.contains(event.target) && event.target !== $('#quickbarMoreBtn')) {
    menu.hidden = true;
    $('#quickbarMoreBtn')?.setAttribute('aria-expanded', 'false');
  }
});

$('#undoActionBtn')?.addEventListener('click', async () => {
  const fn = pendingUndoAction;
  if (!fn) return;
  const btn = $('#undoActionBtn');
  btn.disabled = true;
  btn.textContent = '正在恢复…';
  try {
    await fn();
    hideUndoActionBar();
  } catch (error) {
    btn.disabled = false;
    btn.textContent = '↩ 一键撤销';
    notify(error.message || '撤销失败', 'error');
  }
});
$('#undoActionDismiss')?.addEventListener('click', hideUndoActionBar);

$('#pdfSyncFooterBadge')?.addEventListener('click', () => {
  const status = getPdfSyncState();
  if (status.kind === 'dirty') compile();
  else if (status.kind === 'failed') { if (state.focusMode) toggleFocusMode(false); showTab('logs'); }
  else if (status.kind === 'snippet') exitSnippetPreview();
  else notify('当前 PDF 已与正文同步 ✓', 'success');
});

function triggerDirectPdfDownload() {
  const link = $('#downloadPdf');
  if (!link || !link.href) return;
  const a = document.createElement('a');
  a.href = link.href;
  a.download = link.getAttribute('download') || 'document.pdf';
  document.body.append(a);
  a.click();
  a.remove();
}

$('#downloadPdf')?.addEventListener('click', event => {
  const status = getPdfSyncState();
  if (status.kind === 'synced') return; // Fresh PDF, allow native download directly
  event.preventDefault();
  const modal = $('#staleExportModal');
  const reason = $('#staleExportReason');
  if (!modal || !reason) { triggerDirectPdfDownload(); return; }
  if (status.kind === 'failed') {
    reason.textContent = '上次编译失败，当前预览的是更早一次成功的旧版 PDF。建议先修复错误或重新编译后再导出。';
  } else if (status.kind === 'snippet') {
    reason.textContent = '当前处于选段预览模式，直接导出只会下载局部片段。点击「编译并导出最新版」将编译整篇论文并下载。';
  } else {
    reason.textContent = '你在上次编译之后修改了正文，直接导出会下载旧版 PDF。';
  }
  modal.showModal();
});
$('#staleExportClose')?.addEventListener('click', () => $('#staleExportModal')?.close());
$('#staleExportCancelBtn')?.addEventListener('click', () => $('#staleExportModal')?.close());
$('#staleExportOldBtn')?.addEventListener('click', () => {
  $('#staleExportModal')?.close();
  triggerDirectPdfDownload();
});
$('#staleExportCompileBtn')?.addEventListener('click', async () => {
  $('#staleExportModal')?.close();
  await compile();
  if (state.result?.ok && state.pdfUrl && !state.result?.snippet) {
    triggerDirectPdfDownload();
    notify('已编译并开始导出最新版 PDF ✓', 'success');
  }
});

$('#searchReplaceAllBtn').addEventListener('click', replaceAcrossFiles);
$('#searchReplaceInput').addEventListener('keydown', event => {
  if (event.key === 'Enter' && !event.isComposing) {
    event.preventDefault();
    replaceAcrossFiles();
  }
});
$('#searchExpandAllBtn').addEventListener('click', () => {
  state.searchAllFiles = true;
  $('#searchAllFiles').classList.add('active');
  runSearch();
});

// Global shortcuts so ⌘S never triggers browser "Save Page As" and ⌘↵ / ⌘P / ⌘K / ⌘J / ⌘\ work from any panel
window.addEventListener('keydown', event => {
  if (event.key === 'Meta' || event.key === 'Control') $('#editor')?.classList.add('cmd-hover');
  const mod = event.metaKey || event.ctrlKey;
  if (!mod || $('#firstPaperDialog').open) return;
  if (event.shiftKey && !event.altKey && event.code === 'Slash') {
    event.preventDefault();
    toggleShortcutsModal();
    return;
  }
  if (event.shiftKey && event.code === 'KeyF') {
    event.preventDefault();
    if ($('#searchModal').open) closeSearch(); else openSearch();
    return;
  }
  if (!event.shiftKey && !event.altKey && event.code === 'KeyF' && event.target?.closest?.('#previewPane')) {
    event.preventDefault();
    togglePdfSearch(true);
    return;
  }
  if (!event.shiftKey && !event.altKey && event.code === 'KeyP') {
    event.preventDefault();
    if ($('#quickOpenModal').open) closeQuickSwitcher(); else openQuickSwitcher('');
    return;
  }
  if (!event.shiftKey && !event.altKey && event.code === 'KeyK') {
    event.preventDefault();
    if ($('#quickOpenModal').open) closeQuickSwitcher(); else openQuickSwitcher('>');
    return;
  }
  if (!event.shiftKey && event.altKey && event.code === 'ArrowLeft') {
    event.preventDefault();
    cycleOpenTab(-1);
    return;
  }
  if (!event.shiftKey && event.altKey && event.code === 'ArrowRight') {
    event.preventDefault();
    cycleOpenTab(1);
    return;
  }
  if (!event.shiftKey && !event.altKey && event.code === 'KeyS') {
    event.preventDefault();
    saveFile().then(ok => {
      if (ok && state.autoCompile) scheduleAutoBuild();
    });
    return;
  }
  if ($('#modal').open || $('#searchModal').open || $('#quickOpenModal').open || $('#shortcutsModal')?.open) return;
  if (!event.shiftKey && event.key === 'Enter') {
    if (event.target === $('#equationInput')) {
      event.preventDefault();
      insertEquation();
      return;
    }
    if (!isTypingContext(event.target)) {
      event.preventDefault();
      compile();
      return;
    }
  }
  if (event.shiftKey && !event.altKey && event.code === 'Backslash') {
    event.preventDefault();
    toggleFocusMode();
  } else if (!event.shiftKey && !event.altKey && event.code === 'Backslash') {
    event.preventDefault();
    toggleSidebar();
  } else if (!event.shiftKey && !event.altKey && event.code === 'KeyJ' && !isTypingContext(event.target)) {
    event.preventDefault();
    syncCursorToPdf();
  } else if (event.shiftKey && event.code === 'KeyE' && !isTypingContext(event.target)) {
    event.preventDefault();
    goToNextDiagnostic();
  }
});
window.addEventListener('keyup', event => {
  if (!event.metaKey && !event.ctrlKey) $('#editor')?.classList.remove('cmd-hover');
});
window.addEventListener('blur', () => { $('#editor')?.classList.remove('cmd-hover'); });

$('#autoSaveToggle').addEventListener('change', event => {
  state.autoSave = event.target.checked;
  clearTimeout(autoSaveTimer);
  try { localStorage.setItem('yantai:autoSave', state.autoSave ? '1' : '0'); } catch {}
  renderFileStatus();
  if (state.autoSave && state.dirty && !state.compiling) saveFile({ silent: true });
  notify(state.autoSave ? '已开启自动保存' : '已关闭自动保存');
});
$('#autoCompileToggle').addEventListener('change', event => {
  state.autoCompile = event.target.checked;
  try { localStorage.setItem('yantai:autoCompile', state.autoCompile ? '1' : '0'); } catch {}
  notify(state.autoCompile ? '已开启保存即编译' : '已关闭保存即编译');
});
$('#autoSyncToggle').addEventListener('change', event => {
  state.autoSyncPdf = event.target.checked;
  try { localStorage.setItem('yantai:autoSyncPdf', state.autoSyncPdf ? '1' : '0'); } catch {}
  notify(state.autoSyncPdf ? '已开启编译后自动跟随光标定位 PDF' : '已关闭编译后自动跟随');
});
$('#citeCmdSelect').addEventListener('change', event => {
  state.citeCommand = event.target.value || 'cite';
  try { localStorage.setItem('yantai:citeCmd', state.citeCommand); } catch {}
  renderReferences();
  notify(`默认引用命令已设为 \\${state.citeCommand}{...}`);
});
$('#tableAutoEscape').addEventListener('change', event => {
  state.tableAutoEscape = event.target.checked;
});
document.querySelectorAll('[data-side]').forEach(btn => btn.addEventListener('click', () => setSidebarMode(btn.dataset.side)));
document.querySelectorAll('[data-outline-scope]').forEach(btn => {
  btn.addEventListener('click', () => {
    state.outlineMode = btn.dataset.outlineScope === 'file' ? 'file' : 'project';
    try { localStorage.setItem('yantai:outlineMode', state.outlineMode); } catch {}
    updateOutline();
  });
});
$('#fileTree').addEventListener('click', event => {
  const menuBtn = event.target.closest('[data-file-menu]');
  if (menuBtn) {
    event.stopPropagation();
    const rect = menuBtn.getBoundingClientRect();
    openFileContextMenu(menuBtn.dataset.fileMenu, rect.right + 4, rect.bottom + 2);
    return;
  }
  const folderBtn = event.target.closest('[data-folder]');
  if (folderBtn) {
    const folder = folderBtn.dataset.folder;
    if (state.collapsedFolders.has(folder)) state.collapsedFolders.delete(folder);
    else state.collapsedFolders.add(folder);
    renderTree();
    return;
  }
  const setRootBtn = event.target.closest('[data-set-root]');
  if (setRootBtn) {
    event.stopPropagation();
    const target = setRootBtn.dataset.setRoot;
    setRootFile(target);
    notify(`已将 ${target} 设为主编译文件`, 'success');
    return;
  }
  const button = event.target.closest('[data-path]');
  if (!button) return;
  const item = state.files.find(file => file.path === button.dataset.path);
  if (!item) return;
  if (item.type === 'text') {
    openFile(item.path);
  } else if (item.type === 'image') {
    showTab('insert');
    $('#imageSelect').value = item.path;
    updateImageThumb();
    notify(`已选中图片 ${item.path}`);
  }
});
$('#fileTree').addEventListener('contextmenu', event => {
  const row = event.target.closest('.tree-file-row');
  if (!row?.dataset.path) return;
  event.preventDefault();
  openFileContextMenu(row.dataset.path, event.clientX, event.clientY);
});
$('#fileTree').addEventListener('scroll', closeFileContextMenu, { passive: true });
$('#rootFile').addEventListener('change', event => {
  setRootFile(event.target.value || null);
});
document.querySelectorAll('[data-template]').forEach(button => button.addEventListener('click', () => createTemplate(button.dataset.template)));
document.querySelectorAll('[data-tab]').forEach(button => button.addEventListener('click', () => showTab(button.dataset.tab)));
document.querySelectorAll('[data-snippet]').forEach(button => button.addEventListener('click', () => quickSnippet(button.dataset.snippet)));
$('#mathSearchInput')?.addEventListener('input', () => renderMathPalette());
$('#mathCatTabs').addEventListener('click', event => {
  const btn = event.target.closest('[data-math-cat]');
  if (!btn) return;
  if ($('#mathSearchInput')) $('#mathSearchInput').value = '';
  state.mathCat = btn.dataset.mathCat;
  renderMathPalette();
});
$('#mathPalette').addEventListener('click', event => {
  const btn = event.target.closest('[data-tex]');
  if (!btn) return;
  const input = $('#equationInput');
  const start = input.selectionStart ?? input.value.length;
  const end = input.selectionEnd ?? input.value.length;
  const tex = btn.dataset.tex;
  input.value = input.value.slice(0, start) + tex + input.value.slice(end);
  input.focus();
  const brace = tex.indexOf('{');
  const cursor = start + (brace >= 0 ? brace + 1 : tex.length);
  input.setSelectionRange(cursor, cursor);
  scheduleFormulaLivePreview();
});
$('#equationInput').addEventListener('input', scheduleFormulaLivePreview);
$('#equationMode').addEventListener('change', scheduleFormulaLivePreview);
$('#insertEquation').addEventListener('click', insertEquation);
$('#insertMathDirect').addEventListener('click', insertMathContentDirect);
$('#previewMathBtn').addEventListener('click', previewMathEquation);
$('#fixAllDiagsBtn').addEventListener('click', applyAllDiagnosticQuickFixes);
$('#liveMathSnippetBtn').addEventListener('click', () => compileSelectedText());
$('#liveMathCloseBtn').addEventListener('click', () => {
  liveMathDismissedAtLine = editor.state.doc.lineAt(editor.state.selection.main.head).number;
  $('#liveMathBar').hidden = true;
});
$('#selectionToolbar').addEventListener('mousedown', e => e.preventDefault());
$('#selectionToolbar').addEventListener('click', event => {
  const btn = event.target.closest('[data-sel-act]');
  if (!btn) return;
  const act = btn.dataset.selAct;
  hideSelectionToolbar();
  if (act === 'bold' || act === 'italic' || act === 'underline' || act === 'code' || act === 'red' || act === 'inlineMath') quickSnippet(act);
  else if (act === 'comment') toggleCommentKeepingSelection();
  else if (act === 'snippet') compileSelectedText();
});
$('#wordCount').addEventListener('click', event => {
  event.stopPropagation();
  toggleStatsPopover();
});
$('#studioMenuBtn').addEventListener('click', event => {
  event.stopPropagation();
  toggleStudioMenu();
});
$('#menuSnapshots').addEventListener('click', openSnapshotModal);
$('#menuExport').addEventListener('click', openExportModal);
$('#menuPreamble').addEventListener('click', openPreambleModal);
$('#menuRenameSymbol').addEventListener('click', triggerRenameAtCursor);
$('#themePills').addEventListener('click', event => {
  const btn = event.target.closest('[data-theme-choice]');
  if (!btn) return;
  applyTheme(btn.dataset.themeChoice);
});
$('#liveMathToggle').addEventListener('change', event => {
  state.liveMathEnabled = event.target.checked;
  try { localStorage.setItem('yantai:liveMath', state.liveMathEnabled ? '1' : '0'); } catch {}
  liveMathDismissedAtLine = -1;
  liveMathLastSignature = '';
  updateLiveMathPreview();
});
$('#inlineMathCardsToggle')?.addEventListener('change', event => {
  state.inlineMathCards = event.target.checked;
  try { localStorage.setItem('yantai:inlineMathCards', state.inlineMathCards ? '1' : '0'); } catch {}
  editor.dispatch({ effects: refreshInlineMathEffect.of(null) });
});
$('#layoutPresets')?.addEventListener('click', event => {
  const btn = event.target.closest('[data-layout-width]');
  if (!btn) return;
  applyLayoutPreset(Number(btn.dataset.layoutWidth));
});
$('#pdfPaperFilterToggle').addEventListener('change', event => {
  applyPdfPaperFilter(event.target.checked);
});
$('#autoSnapshotToggle').addEventListener('change', event => {
  state.autoSnapshotOnCompile = event.target.checked;
  try { localStorage.setItem('yantai:autoSnapshot', state.autoSnapshotOnCompile ? '1' : '0'); } catch {}
});
// Snapshot Modal wiring
$('#snapshotClose').addEventListener('click', () => $('#snapshotModal').close());
$('#snapshotModal').addEventListener('click', event => { if (event.target === $('#snapshotModal')) $('#snapshotModal').close(); });
$('#createSnapshotBtn').addEventListener('click', createManualSnapshot);
$('#snapshotLabelInput').addEventListener('keydown', event => {
  if (event.key === 'Enter' && !event.isComposing) { event.preventDefault(); createManualSnapshot(); }
});
$('#restoreSingleFileBtn').addEventListener('click', () => restoreFromSnapshot({ singleFile: true }));
$('#restoreWholeSnapBtn').addEventListener('click', () => restoreFromSnapshot({ singleFile: false }));
// Rename Symbol Modal wiring
$('#renameSymbolClose').addEventListener('click', () => $('#renameSymbolModal').close());
$('#renameSymbolCancel').addEventListener('click', () => $('#renameSymbolModal').close());
$('#renameSymbolModal').addEventListener('click', event => { if (event.target === $('#renameSymbolModal')) $('#renameSymbolModal').close(); });
const scheduleRenamePreview = () => { clearTimeout(renamePreviewTimer); renamePreviewTimer = setTimeout(previewSymbolRename, 180); };
$('#renameSymbolKind').addEventListener('change', scheduleRenamePreview);
$('#renameSymbolFrom').addEventListener('input', scheduleRenamePreview);
$('#renameSymbolTo').addEventListener('input', scheduleRenamePreview);
$('#renameSymbolTo').addEventListener('keydown', event => {
  if (event.key === 'Enter' && !event.isComposing && !$('#renameSymbolApply').disabled) {
    event.preventDefault();
    applySymbolRename();
  }
});
$('#renameSymbolApply').addEventListener('click', applySymbolRename);
// Preamble Modal wiring
$('#preambleClose').addEventListener('click', () => $('#preambleModal').close());
$('#preambleModal').addEventListener('click', event => { if (event.target === $('#preambleModal')) $('#preambleModal').close(); });
// Export Modal wiring
$('#exportClose').addEventListener('click', () => $('#exportModal').close());
$('#exportModal').addEventListener('click', event => { if (event.target === $('#exportModal')) $('#exportModal').close(); });
$('#downloadZipBundleBtn').addEventListener('click', downloadZipBundle);
$('#generateFlattenBtn').addEventListener('click', runFlattenPreview);
$('#copyFlattenedBtn').addEventListener('click', async () => {
  if (!lastFlattenedTex) return;
  try { await navigator.clipboard.writeText(lastFlattenedTex); notify('已复制合并后的单文件 LaTeX', 'success'); }
  catch { notify('复制失败，请手动全选下方文本框复制', 'error'); }
});
$('#downloadFlattenedBtn').addEventListener('click', () => {
  if (!lastFlattenedTex) return;
  const base = (state.rootFile || 'main.tex').split('/').pop().replace(/\.tex$/i, '');
  // A data: URL rather than a blob: one — the macOS desktop window (WKWebView) cannot download blob URLs on
  // older systems, while data: URLs work everywhere.
  const a = document.createElement('a');
  a.href = 'data:application/x-tex;charset=utf-8,' + encodeURIComponent(lastFlattenedTex);
  a.download = `${base}-flattened.tex`;
  document.body.append(a);
  a.click();
  a.remove();
  notify(`已下载 ${base}-flattened.tex`, 'success');
});
// DOI / arXiv BibTeX fetch button
$('#bibFetchBtn').addEventListener('click', fetchBibtexFromInput);
$('#bibFetchInput').addEventListener('keydown', event => {
  if (event.key === 'Enter' && !event.isComposing) { event.preventDefault(); fetchBibtexFromInput(); }
});
// Close popovers/menus on outside click
document.addEventListener('click', event => {
  if (!event.target.closest?.('.studio-menu-anchor')) closeStudioMenu();
  if (!event.target.closest?.('#statsPopover') && !event.target.closest?.('#wordCount')) toggleStatsPopover(false);
});
$('#loadCursorTableBtn').addEventListener('click', loadTableFromCursor);
$('#formatTableBtn').addEventListener('click', formatLatexTableAtCursor);
$('#cancelTableEditBtn').addEventListener('click', () => {
  state.editingTableRange = null;
  updateTableEditBanner();
  notify('已退出原表格编辑模式');
});
$('#toggleBibImportBtn').addEventListener('click', () => {
  const box = $('#bibImportBox');
  box.hidden = !box.hidden;
  if (!box.hidden) {
    if (bibImportTab === 'paste') $('#bibImportRaw').focus();
    else if (bibImportTab === 'fetch') $('#bibFetchInput').focus();
    else $('#bibFormTitle').focus();
  }
});
document.querySelectorAll('[data-bib-import-tab]').forEach(btn => {
  btn.addEventListener('click', () => setBibImportTab(btn.dataset.bibImportTab));
});
$('#bibImportSaveInsertBtn').addEventListener('click', () => submitBibImport({ alsoInsert: true }));
$('#bibImportSaveOnlyBtn').addEventListener('click', () => submitBibImport({ alsoInsert: false }));
$('#bibImportCancelBtn').addEventListener('click', () => { $('#bibImportBox').hidden = true; });
$('#pasteTableBtn').addEventListener('click', async () => {
  try {
    const text = await navigator.clipboard.readText();
    applyParsedTable(parseDelimitedTable(text));
  } catch {
    notify('请在下方任意单元格内直接按 ⌘V 粘贴表格内容', 'info');
  }
});
$('#clearTableBtn').addEventListener('click', () => {
  tableData = [];
  drawTableGrid();
  notify('表格数据已清空');
});
$('#insertTable').addEventListener('click', insertTable);
$('#insertImage').addEventListener('click', insertImage);
$('#imageSelect').addEventListener('change', updateImageThumb);
$('#imageUpload').addEventListener('change', event => { const file = event.target.files?.[0]; if (file) uploadImage(file); event.target.value = ''; });
let liveImgEditLine = -1;

function updateImageWidthReadout() {
  const slider = $('#imageWidth');
  const label = $('#imageWidthVal');
  if (!slider || !label) return;
  const val = Number(slider.value || 0.8);
  const pct = Math.round(val * 100);
  label.textContent = `${pct}% (${val.toFixed(2)}\\linewidth)`;
  document.querySelectorAll('[data-img-w]').forEach(btn => {
    btn.classList.toggle('active', Math.abs(Number(btn.dataset.imgW) - val) < 0.01);
  });
}

function findImageWidthLineNearCursor() {
  if (!state.activeFile?.endsWith('.tex')) return -1;
  const doc = editor.state.doc;
  const curLine = doc.lineAt(editor.state.selection.main.head).number;
  for (let delta = 0; delta <= 4; delta++) {
    for (const ln of delta === 0 ? [curLine] : [curLine - delta, curLine + delta]) {
      if (ln < 1 || ln > doc.lines) continue;
      if (/\\includegraphics(?:\[[^\]]*\])?\{[^}]+\}/.test(doc.line(ln).text)) return ln;
    }
  }
  return -1;
}

function applyLiveImageWidthToEditor(valStr) {
  if (liveImgEditLine < 1 || !state.activeFile?.endsWith('.tex')) return;
  const doc = editor.state.doc;
  if (liveImgEditLine > doc.lines) { liveImgEditLine = -1; return; }
  const row = doc.line(liveImgEditLine);
  let nextText = row.text;
  if (/\\includegraphics\[[^\]]*width\s*=[^,\]]+/.test(nextText)) {
    nextText = nextText.replace(/(\\includegraphics\[[^\]]*width\s*=\s*)[^,\]]+/, `$1${valStr}\\linewidth`);
  } else if (/\\includegraphics\[[^\]]*\]/.test(nextText)) {
    nextText = nextText.replace(/(\\includegraphics\[)/, `$1width=${valStr}\\linewidth,`);
  } else if (/\\includegraphics\{/.test(nextText)) {
    nextText = nextText.replace(/\\includegraphics\{/, `\\includegraphics[width=${valStr}\\linewidth]{`);
  }
  if (nextText !== row.text) {
    editor.dispatch({ changes: { from: row.from, to: row.to, insert: nextText } });
  }
}

function computeSimpleLineDiff(oldText, newText) {
  const a = oldText.split('\n');
  const b = newText.split('\n');
  // Fast common prefix/suffix trim + Myers-lite LCS cap for responsive UI
  let pre = 0;
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++;
  let suf = 0;
  while (suf < a.length - pre && suf < b.length - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++;
  const midA = a.slice(pre, a.length - suf);
  const midB = b.slice(pre, b.length - suf);
  const out = [];
  if (pre > 0) out.push({ kind: 'ctx', text: `… 前 ${pre} 行完全一致 …` });
  if (midA.length * midB.length <= 250000) {
    const m = midA.length, n = midB.length;
    const dp = Array.from({ length: m + 1 }, () => new Uint16Array(n + 1));
    for (let i = m - 1; i >= 0; i--) {
      for (let j = n - 1; j >= 0; j--) {
        dp[i][j] = midA[i] === midB[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
      }
    }
    let i = 0, j = 0;
    while (i < m && j < n) {
      if (midA[i] === midB[j]) { out.push({ kind: 'eq', text: midA[i] }); i++; j++; }
      else if (dp[i + 1][j] >= dp[i][j + 1]) { out.push({ kind: 'del', text: midA[i] }); i++; }
      else { out.push({ kind: 'add', text: midB[j] }); j++; }
    }
    while (i < m) out.push({ kind: 'del', text: midA[i++] });
    while (j < n) out.push({ kind: 'add', text: midB[j++] });
  } else {
    for (const l of midA) out.push({ kind: 'del', text: l });
    for (const l of midB) out.push({ kind: 'add', text: l });
  }
  if (suf > 0) out.push({ kind: 'ctx', text: `… 后 ${suf} 行完全一致 …` });
  return out;
}

async function openConflictDiffModal() {
  if (!state.activeFile) return;
  const modal = $('#conflictDiffModal');
  const view = $('#conflictDiffView');
  if (!modal || !view) return;
  try {
    const disk = await request(`/api/file?path=${encodeURIComponent(state.activeFile)}`);
    const mine = editor.state.doc.toString();
    const diff = computeSimpleLineDiff(disk.content || '', mine);
    view.replaceChildren();
    let adds = 0, dels = 0;
    for (const row of diff) {
      const div = document.createElement('div');
      if (row.kind === 'del') { dels++; div.className = 'diff-line diff-del'; div.textContent = `- ${row.text}`; }
      else if (row.kind === 'add') { adds++; div.className = 'diff-line diff-add'; div.textContent = `+ ${row.text}`; }
      else if (row.kind === 'ctx') { div.className = 'diff-hunk-sep'; div.textContent = row.text; }
      else { div.className = 'diff-line'; div.textContent = `  ${row.text}`; }
      view.append(div);
    }
    $('#conflictDiffSub').textContent = `${state.activeFile} · 磁盘删除/差异 -${dels} 行，当前编辑器 +${adds} 行`;
    modal.showModal();
  } catch (error) {
    notify(error.message || '无法读取磁盘差异', 'error');
  }
}

async function openSubmissionChecklist() {
  if (!state.projectRoot) { notify('请先打开论文项目', 'info'); return; }
  closeStudioMenu();
  const modal = $('#checklistModal');
  const list = $('#checklistItems');
  const summary = $('#checklistSummary');
  if (!modal || !list) return;
  summary.textContent = '正在扫描全项目引用、图片、占位符与编译状态…';
  list.replaceChildren();
  modal.showModal();
  await refreshReferences();

  const pdfState = getPdfSyncState();
  const h = state.health || {};
  const liveIssues = state.activeFile?.endsWith('.tex') ? analyzeLiveLatexIssues(editor.state.doc, notify) : [];
  const docText = state.activeFile?.endsWith('.tex') ? editor.state.doc.toString() : '';
  const placeholderHits = (docText.match(/TODO|FIXME|XXX|待补充|在这里撰写|在这里开始写作|请填写/g) || []).length + (h.todos?.length || 0);

  const checks = [
    {
      title: '1. PDF 编译与同步状态',
      status: pdfState.kind === 'synced' ? 'ok' : (pdfState.kind === 'failed' ? 'err' : 'warn'),
      detail: pdfState.kind === 'synced' ? '当前终版 PDF 与源码完全同步且 0 编译错误。' : `当前状态：${pdfState.caption}，建议投稿前重新编译一次。`,
      actionLabel: pdfState.kind === 'synced' ? '' : '▶ 立即编译',
      action: () => { modal.close(); compile(); }
    },
    {
      title: '2. 交叉引用与参考文献完整性',
      status: ((h.undefinedRefs?.length || 0) + (h.undefinedCites?.length || 0)) === 0 ? 'ok' : 'err',
      detail: ((h.undefinedRefs?.length || 0) + (h.undefinedCites?.length || 0)) === 0
        ? '未发现断链的 \\ref / \\eqref 或缺失的 \\cite 文献。'
        : `发现 ${h.undefinedRefs?.length || 0} 处未定义标签引用、${h.undefinedCites?.length || 0} 处缺失文献引用。`,
      actionLabel: ((h.undefinedRefs?.length || 0) + (h.undefinedCites?.length || 0)) ? '查看详情' : '',
      action: () => { modal.close(); showTab('references'); state.refFilter = 'health'; renderReferences(); }
    },
    {
      title: '3. 图片与子文件资源检查',
      status: ((h.missingImages?.length || 0) + (h.missingInputs?.length || 0)) === 0 ? 'ok' : 'err',
      detail: ((h.missingImages?.length || 0) + (h.missingInputs?.length || 0)) === 0
        ? '所有 \\includegraphics 图片与 \\input 子文件均存在。'
        : `缺失 ${h.missingImages?.length || 0} 张图片、${h.missingInputs?.length || 0} 个子文件。`,
      actionLabel: ((h.missingImages?.length || 0) + (h.missingInputs?.length || 0)) ? '定位缺失' : '',
      action: () => { modal.close(); showTab('references'); state.refFilter = 'health'; renderReferences(); }
    },
    {
      title: '4. 重复 \\label 标签检查',
      status: (state.duplicateLabelCount || 0) === 0 ? 'ok' : 'warn',
      detail: (state.duplicateLabelCount || 0) === 0 ? '所有标签名称唯一，无重复定义。' : `发现 ${state.duplicateLabelCount} 处重复 \\label，可能导致编号跳转错乱。`,
      actionLabel: state.duplicateLabelCount ? '查看重复标签' : '',
      action: () => { modal.close(); showTab('references'); state.refFilter = 'duplicate'; renderReferences(); }
    },
    {
      title: '5. 草稿占位符与 TODO 残留',
      status: placeholderHits === 0 ? 'ok' : 'warn',
      detail: placeholderHits === 0 ? '未检测到 TODO / FIXME / 待补充 等草稿占位符。' : `检测到约 ${placeholderHits} 处 TODO 或模板占位符，投稿前请核对删除。`,
      actionLabel: placeholderHits ? '查看待办' : '',
      action: () => { modal.close(); showTab('references'); state.refFilter = 'todos'; renderReferences(); }
    },
    {
      title: '6. 当前文件实时语法体检',
      status: liveIssues.some(i => i.severity === 'error') ? 'err' : (liveIssues.length ? 'warn' : 'ok'),
      detail: liveIssues.length === 0 ? '当前文件未发现未转义字符、公式中文标点或括号不匹配。' : `当前文件检出 ${liveIssues.length} 处语法建议，可一键修复。`,
      actionLabel: liveIssues.length ? '打开一键修复' : '',
      action: () => { modal.close(); toggleLiveLintPopover(true); }
    },
    {
      title: '7. 未引用冗余文献提醒',
      status: (state.uncitedCount || 0) === 0 ? 'ok' : 'warn',
      detail: (state.uncitedCount || 0) === 0 ? '.bib 中所有文献均已在正文引用。' : `.bib 中有 ${state.uncitedCount} 条文献从未在正文引用（不影响编译，可按需清理）。`,
      actionLabel: state.uncitedCount ? '查看未引用' : '',
      action: () => { modal.close(); showTab('references'); state.refFilter = 'uncited'; renderReferences(); }
    }
  ];

  const errNum = checks.filter(c => c.status === 'err').length;
  const warnNum = checks.filter(c => c.status === 'warn').length;
  summary.textContent = errNum === 0 && warnNum === 0
    ? '🟢 全部 7 项投稿前检查通过，论文状态健康，可以放心打包投稿！'
    : `检出 ${errNum} 项必改错误、${warnNum} 项建议优化，处理完毕后再打包更稳妥。`;

  list.replaceChildren();
  for (const c of checks) {
    const row = document.createElement('div');
    row.className = `checklist-row status-${c.status}`;
    const icon = c.status === 'ok' ? '🟢' : (c.status === 'err' ? '🔴' : '🟡');
    const body = document.createElement('div');
    body.className = 'checklist-row-body';
    body.innerHTML = `<strong>${icon} ${escapeHtml(c.title)}</strong><span>${escapeHtml(c.detail)}</span>`;
    row.append(body);
    if (c.actionLabel && c.action) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'mini-action-btn';
      btn.textContent = c.actionLabel;
      btn.addEventListener('click', c.action);
      row.append(btn);
    }
    list.append(row);
  }
}

async function createTemplateWithFolder(kind) {
  if (state.compiling) { notify('请等当前编译结束后再创建模板', 'info'); return; }
  if (state.projectRoot) {
    await createTemplate(kind);
    return;
  }
  showModal({
    title: '选择模板保存文件夹',
    description: '在 Finder 中新建或选择一个空文件夹，砚台会在里面创建模板文件（绝不覆盖已有同名文件）。',
    placeholder: '/Users/你的用户名/Documents/my-paper',
    submit: '在此创建模板',
    choose: true,
    pickFolder: async () => {
      await openProject(null, true);
      if (state.projectRoot) {
        $('#modal').close();
        await createTemplate(kind);
      }
    },
    action: async folder => {
      if (!folder) return;
      await openProject(folder, false);
      if (state.projectRoot) await createTemplate(kind);
    }
  });
  $('#modalRecentWrap').hidden = true;
  $('#chooseFolder').focus();
}

function openTemplateGallery() {
  closeStudioMenu();
  const modal = $('#templateGalleryModal');
  const grid = $('#templateGalleryGrid');
  if (!modal || !grid) return;
  grid.replaceChildren();
  for (const tpl of TEMPLATE_GALLERY_ITEMS) {
    const card = document.createElement('div');
    card.className = 'tpl-card';
    card.innerHTML = `
      <div class="tpl-preview tpl-preview-${tpl.previewKind}">
        <div class="tpl-preview-title">${escapeHtml(tpl.previewTitle)}</div>
        ${tpl.previewLines.map(l => `<div class="tpl-preview-line">${escapeHtml(l)}</div>`).join('')}
      </div>
      <div class="tpl-card-head">
        <strong>${escapeHtml(tpl.title)}</strong>
        <span class="tpl-badge">${escapeHtml(tpl.badge)}</span>
      </div>
      <p class="tpl-desc">${escapeHtml(tpl.desc)}</p>
      <div class="tpl-files">生成文件：${tpl.files.map(f => `<code>${escapeHtml(f)}</code>`).join(' ')}</div>
      <button type="button" class="button secondary full tpl-use-btn" data-use-tpl="${tpl.kind}">使用此模板创建</button>
    `;
    grid.append(card);
  }
  modal.showModal();
}

async function openTrashModal() {
  if (!state.projectRoot) { notify('请先打开论文项目', 'info'); return; }
  closeStudioMenu();
  const modal = $('#trashModal');
  const list = $('#trashList');
  if (!modal || !list) return;
  list.innerHTML = '<div class="tree-empty">正在读取项目回收站…</div>';
  modal.showModal();
  try {
    const data = await request('/api/trash');
    const items = data.items || [];
    list.replaceChildren();
    if (!items.length) {
      list.innerHTML = '<div class="tree-empty">项目回收站是空的 ✓</div>';
      $('#trashEmptyBtn').disabled = true;
      return;
    }
    $('#trashEmptyBtn').disabled = false;
    for (const item of items) {
      const row = document.createElement('div');
      row.className = 'checklist-row';
      const when = item.deletedAt ? new Date(item.deletedAt).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }) : '';
      const kb = item.size >= 1024 ? `${(item.size / 1024).toFixed(1)} KB` : `${item.size} B`;
      const body = document.createElement('div');
      body.className = 'checklist-row-body';
      body.innerHTML = `<strong>${escapeHtml(item.path)}</strong><span>删除于 ${escapeHtml(when)} · ${escapeHtml(kb)}</span>`;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'mini-action-btn';
      btn.textContent = '↩ 恢复';
      btn.addEventListener('click', async () => {
        try {
          const restored = await send('/api/file/restore-trash', 'POST', { trashId: item.trashId });
          state.files = restored.files || (await request('/api/tree')).files;
          treeRenderedSignature = '';
          renderTree(); renderOpenTabs(); renderRootPicker(); renderImagePicker();
          scheduleReferences(120);
          notify(`已恢复：${restored.path}`, 'success');
          openTrashModal();
        } catch (err) {
          notify(err.message || '恢复失败', 'error');
        }
      });
      row.append(body, btn);
      list.append(row);
    }
  } catch (error) {
    list.innerHTML = `<div class="tree-empty">${escapeHtml(error.message || '读取回收站失败')}</div>`;
  }
}

$('#menuTemplates')?.addEventListener('click', openTemplateGallery);
$('#emptyTemplatesBtn')?.addEventListener('click', openTemplateGallery);
$('#templateGalleryClose')?.addEventListener('click', () => $('#templateGalleryModal')?.close());
$('#templateGalleryGrid')?.addEventListener('click', event => {
  const btn = event.target.closest('[data-use-tpl]');
  if (!btn) return;
  $('#templateGalleryModal')?.close();
  createTemplateWithFolder(btn.dataset.useTpl);
});
$('#menuTrash')?.addEventListener('click', openTrashModal);
$('#trashClose')?.addEventListener('click', () => $('#trashModal')?.close());
$('#trashRefreshBtn')?.addEventListener('click', openTrashModal);
$('#trashEmptyBtn')?.addEventListener('click', async () => {
  if (!window.confirm('确定要永久清空项目回收站中的所有文件吗？')) return;
  try {
    await send('/api/trash', 'DELETE', {});
    notify('项目回收站已清空', 'info');
    openTrashModal();
  } catch (error) {
    notify(error.message || '清空失败', 'error');
  }
});
$('#reconnectServerBtn')?.addEventListener('click', async () => {
  const btn = $('#reconnectServerBtn');
  btn.disabled = true;
  btn.textContent = '重连中…';
  try {
    await request('/api/health', { timeoutMs: 4000 });
    $('#serverOfflineBar').hidden = true;
    notify('已重新连接到本地砚台服务 ✓', 'success');
    if (state.projectRoot) {
      await refreshTree();
      if (state.activeFile) await checkExternalChange({ quiet: false });
    }
  } catch {
    notify('仍无法连接本地服务，请重新打开砚台.app', 'error');
  } finally {
    btn.disabled = false;
    btn.textContent = '↻ 重新连接';
  }
});

for (const id of ['#staleExportModal', '#checklistModal', '#conflictDiffModal', '#templateGalleryModal', '#trashModal']) {
  const dlg = $(id);
  dlg?.addEventListener('click', event => { if (event.target === dlg) dlg.close(); });
}

$('#menuChecklist')?.addEventListener('click', openSubmissionChecklist);
$('#checklistClose')?.addEventListener('click', () => $('#checklistModal')?.close());
$('#checklistRefreshBtn')?.addEventListener('click', openSubmissionChecklist);
$('#checklistGoExportBtn')?.addEventListener('click', () => { $('#checklistModal')?.close(); openExportModal(); });
$('#compareConflictDiffBtn')?.addEventListener('click', openConflictDiffModal);
$('#conflictDiffClose')?.addEventListener('click', () => $('#conflictDiffModal')?.close());
$('#conflictUseDiskBtn')?.addEventListener('click', () => { $('#conflictDiffModal')?.close(); reloadActiveFileFromDisk(); });
$('#conflictUseMineBtn')?.addEventListener('click', async () => {
  $('#conflictDiffModal')?.close();
  const ok = await saveFile({ force: true });
  if (ok && state.autoCompile) scheduleAutoBuild();
});

$('#tableRowMinus')?.addEventListener('click', () => {
  const el = $('#tableRows'); el.value = String(Math.max(1, (Number(el.value) || 1) - 1)); drawTableGrid();
});
$('#tableRowPlus')?.addEventListener('click', () => {
  const el = $('#tableRows'); el.value = String(Math.min(30, (Number(el.value) || 1) + 1)); drawTableGrid();
});
$('#tableColMinus')?.addEventListener('click', () => {
  const el = $('#tableCols'); el.value = String(Math.max(1, (Number(el.value) || 1) - 1)); drawTableGrid();
});
$('#tableColPlus')?.addEventListener('click', () => {
  const el = $('#tableCols'); el.value = String(Math.min(12, (Number(el.value) || 1) + 1)); drawTableGrid();
});

$('#imageWidth')?.addEventListener('input', () => {
  updateImageWidthReadout();
  if (liveImgEditLine > 0) applyLiveImageWidthToEditor(Number($('#imageWidth').value).toFixed(2));
});
$('#imageWidthPresets')?.addEventListener('click', event => {
  const btn = event.target.closest('[data-img-w]');
  if (!btn || !$('#imageWidth')) return;
  $('#imageWidth').value = btn.dataset.imgW;
  updateImageWidthReadout();
  if (liveImgEditLine > 0) applyLiveImageWidthToEditor(Number(btn.dataset.imgW).toFixed(2));
});
$('#liveImgWidthBtn')?.addEventListener('click', () => {
  const ln = findImageWidthLineNearCursor();
  if (ln < 0) {
    liveImgEditLine = -1;
    notify('请先将编辑器光标放在包含 \\includegraphics 的图片代码附近', 'info');
    return;
  }
  liveImgEditLine = ln;
  const lineText = editor.state.doc.line(ln).text;
  const wm = lineText.match(/width\s*=\s*([0-9.]+)\s*\\(?:linewidth|textwidth|columnwidth)/);
  if (wm && $('#imageWidth')) {
    const v = Math.max(0.2, Math.min(1, Number(wm[1]) || 0.8));
    $('#imageWidth').value = String(v);
    updateImageWidthReadout();
  }
  notify(`已锁定第 ${ln} 行图片，拖动宽度滑块即可实时修改源码宽度`, 'success');
});
updateImageWidthReadout();

$('#tableRows').addEventListener('change', drawTableGrid);
$('#tableCols').addEventListener('change', drawTableGrid);
document.querySelectorAll('[data-bib-kind]').forEach(btn => {
  btn.addEventListener('click', () => addBibEntryTemplate(btn.dataset.bibKind));
});
$('#refreshReferences').addEventListener('click', () => loadReferences());
$('#referenceSearch').addEventListener('input', event => {
  state.refQuery = event.target.value;
  renderReferences();
});
document.querySelectorAll('[data-ref-filter]').forEach(btn => {
  btn.addEventListener('click', () => {
    state.refFilter = btn.dataset.refFilter || 'all';
    renderReferences();
  });
});
$('#pdfSearchToggle').addEventListener('click', () => togglePdfSearch());
$('#pdfSearchClose').addEventListener('click', () => togglePdfSearch(false));
$('#pdfSearchPrev').addEventListener('click', () => stepPdfSearch(-1));
$('#pdfSearchNext').addEventListener('click', () => stepPdfSearch(1));
$('#pdfSearchInput').addEventListener('input', () => {
  clearTimeout(pdfSearchTimer);
  pdfSearchTimer = setTimeout(() => runPdfSearch({ jumpToFirst: true }), 140);
});
$('#pdfSearchInput').addEventListener('keydown', event => {
  if (event.key === 'Enter') {
    event.preventDefault();
    stepPdfSearch(event.shiftKey ? -1 : 1);
  } else if (event.key === 'Escape') {
    event.preventDefault();
    event.stopPropagation();
    togglePdfSearch(false);
  }
});
$('#previousPage').addEventListener('click', () => goToPdfPage(pdfPage - 1));
$('#nextPage').addEventListener('click', () => goToPdfPage(pdfPage + 1));
$('#pageInput').addEventListener('change', event => goToPdfPage(Number(event.target.value)));
$('#pageInput').addEventListener('keydown', event => {
  if (event.key === 'Enter') {
    event.preventDefault();
    goToPdfPage(Number(event.target.value));
  }
});
$('#zoomOut').addEventListener('click', () => {
  pdfZoom = Math.max(0.5, Number((pdfZoom - 0.15).toFixed(2)));
  renderPdfView(pdfGeneration, { preserveScroll: true });
});
$('#zoomReset').addEventListener('click', () => {
  if (pdfZoom !== 1) {
    pdfZoom = 1;
  } else {
    state.pdfFitMode = state.pdfFitMode === 'width' ? 'page' : 'width';
    try { localStorage.setItem('yantai:pdfFit', state.pdfFitMode); } catch {}
  }
  renderPdfView(pdfGeneration, { preserveScroll: true });
});
$('#zoomIn').addEventListener('click', () => {
  pdfZoom = Math.min(2.5, Number((pdfZoom + 0.15).toFixed(2)));
  renderPdfView(pdfGeneration, { preserveScroll: true });
});
$('#togglePdfMode').addEventListener('click', () => {
  state.pdfScrollMode = state.pdfScrollMode === 'continuous'
    ? 'spread'
    : state.pdfScrollMode === 'spread'
      ? 'single'
      : 'continuous';
  try { localStorage.setItem('yantai:pdfMode', state.pdfScrollMode); } catch {}
  renderPdfView(pdfGeneration, { preserveScroll: false });
});

// 连续模式页高等距，用步长反推当前页：几百页时不再每个滚动事件遍历所有 wrap
$('#pdfStage').addEventListener('scroll', () => {
  if (!pdfDocument || state.pdfScrollMode !== 'continuous' || !pdfPageStride) return;
  if (Date.now() < pdfProgrammaticScrollUntil) return;
  const stage = $('#pdfStage');
  // 用视口中线反推页码：goToPdfPage 停在页头顶边 16px 处，按页顶算会把第 2 页读成第 1 页
  const page = Math.min(pdfDocument.numPages, Math.max(1, Math.floor((stage.scrollTop + stage.clientHeight / 2 - pdfFirstPageTop) / pdfPageStride) + 1));
  if (page !== pdfPage) {
    pdfPage = page;
    updatePdfToolbarControls();
  }
}, { passive: true });

// 用户一开始滚就放弃程序滚动：pointerdown/wheel 会让 Chrome 取消 smooth 动画，
// 宽限期再继续吃住页码，就变成「手在动、页码不动」
$('#pdfStage').addEventListener('wheel', () => { pdfProgrammaticScrollUntil = 0; }, { passive: true });
$('#pdfStage').addEventListener('pointerdown', () => { pdfProgrammaticScrollUntil = 0; }, { passive: true });
$('#pdfStage').addEventListener('touchstart', () => { pdfProgrammaticScrollUntil = 0; }, { passive: true });

// Trackpad pinch-to-zoom (Ctrl/Cmd + wheel) inside PDF preview.
// passive: true —— 不在滚轮事件里阻塞默认行为（页面横向滚动由 CSS overscroll/touch-action 兜住）
let wheelZoomTimer = null;
$('#pdfStage').addEventListener('wheel', event => {
  if (!pdfDocument || !(event.ctrlKey || event.metaKey)) return;
  const delta = event.deltaY < 0 ? 0.08 : -0.08;
  pdfZoom = Math.max(0.5, Math.min(2.5, Number((pdfZoom + delta).toFixed(2))));
  updatePdfToolbarControls();
  clearTimeout(wheelZoomTimer);
  wheelZoomTimer = setTimeout(() => {
    renderPdfView(pdfGeneration, { preserveScroll: true });
  }, 60);
}, { passive: true });

const resizer = $('#panelResizer');
const INSPECTOR_WIDTH_KEY = 'yantai:inspectorWidth';

function applyInspectorWidth(percent) {
  const value = Math.min(72, Math.max(22, Number(percent) || 46));
  $('#workspace').style.setProperty('--inspector-width', `${value}%`);
  document.querySelectorAll('[data-layout-width]').forEach(btn => {
    const selected = !state.focusMode && Math.abs(Number(btn.dataset.layoutWidth) - value) <= 4;
    btn.classList.toggle('active', selected);
    btn.setAttribute('aria-pressed', String(selected));
  });
  return value;
}

$('.view-modes').addEventListener('click', event => {
  const btn = event.target.closest('[data-layout-width]');
  if (btn) applyLayoutPreset(Number(btn.dataset.layoutWidth));
});
applyInspectorWidth(46);
try {
  const savedWidth = Number(localStorage.getItem(INSPECTOR_WIDTH_KEY));
  if (savedWidth >= 22 && savedWidth <= 72) applyInspectorWidth(savedWidth);
} catch {}

resizer.addEventListener('pointerdown', event => {
  if (window.innerWidth <= 900) return;
  // pointerdown 上就吃掉默认行为，拖动过程不会顺手选中海报里的文字；只作用于分隔条本身
  event.preventDefault();
  // 捕获失败（例如指针已经抬起）也不能让整个处理器中断，否则拖动样式会卡在页面上
  // 指针可能已经抬起（触屏快速松手），这时 setPointerCapture 会抛 NotFoundError；
  // 捕获不到也要继续拖：move/up 挂在 window 上，一样能跟住指针
  try { resizer.setPointerCapture(event.pointerId); } catch {}
  resizer.classList.add('dragging');
  document.body.classList.add('resizing-panels');
  const workspace = $('#workspace');
  let latestPercent = null;
  const onMove = moveEvent => {
    const rect = workspace.getBoundingClientRect();
    const minLeft = state.sidebarCollapsed ? 310 : 540;
    const rightWidth = Math.max(300, Math.min(rect.width - minLeft, rect.right - moveEvent.clientX));
    latestPercent = applyInspectorWidth((rightWidth / rect.width) * 100);
  };
  const onUp = () => {
    resizer.classList.remove('dragging');
    document.body.classList.remove('resizing-panels');
    window.removeEventListener('pointermove', onMove);
    window.removeEventListener('pointerup', onUp);
    window.removeEventListener('pointercancel', onUp);
    // 记住这次拖到的宽度，重开浏览器还是这个比例
    if (latestPercent != null) {
      try { localStorage.setItem(INSPECTOR_WIDTH_KEY, String(latestPercent)); } catch {}
    }
    if (pdfDocument) {
      cancelAnimationFrame(resizeFrame);
      resizeFrame = requestAnimationFrame(() => renderPdfView(pdfGeneration, { preserveScroll: true }));
    }
  };
  // 挂在 window 上：指针捕获失败或鼠标划出分隔条时拖动依然连续
  window.addEventListener('pointermove', onMove);
  window.addEventListener('pointerup', onUp);
  window.addEventListener('pointercancel', onUp);
});
// 双击分隔条恢复默认分栏
resizer.addEventListener('dblclick', () => {
  applyInspectorWidth(46);
  try { localStorage.removeItem(INSPECTOR_WIDTH_KEY); } catch {}
  if (pdfDocument) {
    cancelAnimationFrame(resizeFrame);
    resizeFrame = requestAnimationFrame(() => renderPdfView(pdfGeneration, { preserveScroll: true }));
  }
});

window.addEventListener('resize', () => {
  if (!pdfDocument) return;
  cancelAnimationFrame(resizeFrame);
  resizeFrame = requestAnimationFrame(() => renderPdfView(pdfGeneration, { preserveScroll: true }));
});

// Re-check the disk file when returning to this tab (e.g. after editing in VS Code / Finder)
window.addEventListener('focus', () => { checkExternalChange(); });
window.addEventListener('pagehide', rememberWritingPosition);
document.addEventListener('visibilitychange', () => {
  if (document.hidden) rememberWritingPosition();
  else checkExternalChange();
});

// 任何冒泡到 window 的异常都不该静默：至少提示一句
window.addEventListener('error', windowErrorHandlers.error);
window.addEventListener('unhandledrejection', windowErrorHandlers.rejection);

window.addEventListener('beforeunload', event => { if (state.dirty) { event.preventDefault(); event.returnValue = ''; } });

drawTableGrid(); renderMathPalette(); renderAll();
request('/api/status').then(data => {
  const previous = (() => { try { return localStorage.getItem('yantai:lastProject'); } catch { return null; } })();
  if (data.projectRoot || previous) openProject(data.projectRoot || previous);
}).catch(() => notify('无法连接本地服务，请重新打开砚台.app', 'error'));
