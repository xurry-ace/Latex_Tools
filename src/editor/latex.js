export const CJK_MATH_PUNCT_MAP = {
  '，': ', ',
  '。': '. ',
  '；': '; ',
  '：': ': ',
  '（': '(',
  '）': ')',
  '【': '[',
  '】': ']',
  '“': '"',
  '”': '"',
  '‘': "'",
  '’': "'"
};

export const MATH_ENV_SET = new Set([
  'equation', 'equation*', 'align', 'align*', 'aligned', 'gather', 'gather*',
  'multline', 'multline*', 'eqnarray', 'eqnarray*', 'flalign', 'flalign*', 'math', 'displaymath'
]);

export const RAW_ENV_SET = new Set(['verbatim', 'verbatim*', 'lstlisting', 'minted', 'Verbatim']);

export function stripLatexCommentFromLine(text) {
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\\') { i++; continue; }
    if (text[i] === '%') return text.slice(0, i);
  }
  return text;
}

export function findPreambleInsertPos(doc) {
  let docBeginPos = -1;
  let lastUsepkgEnd = -1;
  let docClassEnd = -1;
  for (let n = 1; n <= Math.min(doc.lines, 200); n++) {
    const line = doc.line(n);
    const code = stripLatexCommentFromLine(line.text);
    if (/\\documentclass\b/.test(code)) docClassEnd = line.to;
    if (/\\usepackage\b/.test(code)) lastUsepkgEnd = line.to;
    if (/\\begin\{document\}/.test(code)) { docBeginPos = line.from; break; }
  }
  if (lastUsepkgEnd >= 0) return lastUsepkgEnd;
  if (docClassEnd >= 0) return docClassEnd;
  return docBeginPos >= 0 ? docBeginPos : 0;
}

export const liveLintDocCache = new WeakMap();

export function analyzeLiveLatexIssues(doc, notify) {
  if (!doc || !doc.lines || doc.lines > 6000) return [];
  const cached = liveLintDocCache.get(doc);
  if (cached) return cached;
  const issues = [];
  const maxIssues = 25;
  const envStack = [];
  let inRawEnv = null;
  let inDisplayBracket = false;
  let braceDepth = 0;
  let firstUnclosedBraceLine = null;
  let hasDocClass = false;
  const loadedPkgs = new Set();
  const neededPkgs = new Map();

  for (let n = 1; n <= doc.lines && issues.length < maxIssues; n++) {
    const line = doc.line(n);
    const raw = line.text;

    if (inRawEnv) {
      if (new RegExp(`\\\\end\\{${inRawEnv.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\}`).test(raw)) {
        inRawEnv = null;
      }
      continue;
    }

    const code = stripLatexCommentFromLine(raw);

    // Track preamble packages when editing a main document
    if (/\\documentclass\b/.test(code)) hasDocClass = true;
    const pkgMatches = code.matchAll(/\\usepackage(?:\[[^\]]*\])?\{([^}]+)\}/g);
    for (const m of pkgMatches) {
      for (const p of m[1].split(',')) loadedPkgs.add(p.trim());
    }

    // Check beginner pitfall #1: number followed by unescaped % (e.g., "增长了 20% 并且...")
    const pctMatch = raw.match(/(\d+(?:\.\d+)?)%(?!\s*$)/);
    if (pctMatch && pctMatch.index != null) {
      const pctPos = pctMatch.index + pctMatch[1].length;
      const before = raw.slice(0, pctPos);
      // Only flag when % is not already escaped and not inside an existing comment
      if (!before.endsWith('\\') && stripLatexCommentFromLine(before).length === before.length) {
        const afterPct = raw.slice(pctPos + 1).trim();
        // Skip intentional comments like "20% % comment" or LaTeX length comments
        if (afterPct && !/^%/.test(afterPct) && /[\u4e00-\u9fa5A-Za-z]/.test(afterPct)) {
          issues.push({
            from: line.from + pctPos,
            to: line.from + pctPos + 1,
            line: n,
            severity: 'warning',
            message: `[实时体检] 「${pctMatch[1]}%」里的 % 没有转义，后面的文字会被当成注释隐藏！应写作 ${pctMatch[1]}\\%`,
            actions: [{
              name: '⚡ 改为 \\%',
              apply(view, from, to) { view.dispatch({ changes: { from, to, insert: '\\%' } }); }
            }]
          });
        }
      }
    }

    // Track \begin{...} and \end{...}
    const envRe = /\\(begin|end)\{([a-zA-Z0-9*_-]+)\}/g;
    let em;
    while ((em = envRe.exec(code)) !== null) {
      const kind = em[1];
      const name = em[2];
      if (kind === 'begin') {
        if (RAW_ENV_SET.has(name)) { inRawEnv = name; break; }
        envStack.push({ name, line: n, from: line.from + em.index, to: line.from + em.index + em[0].length });
      } else {
        const top = envStack[envStack.length - 1];
        if (!top) {
          issues.push({
            from: line.from + em.index,
            to: line.from + em.index + em[0].length,
            line: n,
            severity: 'error',
            message: `[实时体检] 多余的 \\end{${name}}，前面没有对应的 \\begin{${name}}`
          });
        } else if (top.name === name) {
          envStack.pop();
        } else {
          const expected = top.name;
          envStack.pop();
          issues.push({
            from: line.from + em.index,
            to: line.from + em.index + em[0].length,
            line: n,
            severity: 'error',
            message: `[实时体检] 环境不匹配：前面打开了 \\begin{${expected}}（第 ${top.line} 行），这里却写了 \\end{${name}}`,
            actions: [{
              name: `⚡ 改为 \\end{${expected}}`,
              apply(view, from, to) { view.dispatch({ changes: { from, to, insert: `\\end{${expected}}` } }); }
            }]
          });
        }
      }
    }
    if (inRawEnv) continue;

    // Track display math \[ ... \] and brace balance on this line
    let inInlineMath = false;
    const inMathEnv = envStack.some(e => MATH_ENV_SET.has(e.name));
    let dollarCount = 0;
    for (let i = 0; i < code.length; i++) {
      const ch = code[i];
      if (ch === '\\') {
        const next = code[i + 1];
        if (next === '[') inDisplayBracket = true;
        else if (next === ']') inDisplayBracket = false;
        i++;
        continue;
      }
      if (ch === '$') {
        if (code[i + 1] === '$') { i++; continue; }
        inInlineMath = !inInlineMath;
        dollarCount++;
        continue;
      }
      if (ch === '{') {
        if (braceDepth === 0) firstUnclosedBraceLine = n;
        braceDepth++;
      } else if (ch === '}') {
        braceDepth--;
        if (braceDepth < 0) {
          braceDepth = 0;
          issues.push({
            from: line.from + i,
            to: line.from + i + 1,
            line: n,
            severity: 'error',
            message: '[实时体检] 多余的右花括号 }，前面没有与之配对的 {'
          });
        }
      }
      // Beginner pitfall #3: Chinese full-width punctuation inside math mode
      if ((inInlineMath || inDisplayBracket || inMathEnv) && Object.hasOwn(CJK_MATH_PUNCT_MAP, ch)) {
        const replacement = CJK_MATH_PUNCT_MAP[ch];
        // Skip inside \text{...} or \mathrm{...}
        const beforeChunk = code.slice(Math.max(0, i - 30), i);
        if (!/\\(?:text|mbox|textrm|textbf)\{[^}]*$/.test(beforeChunk)) {
          issues.push({
            from: line.from + i,
            to: line.from + i + 1,
            line: n,
            severity: 'warning',
            message: `[实时体检] 公式里误打了中文标点「${ch}」，容易排版错乱或报错`,
            actions: [{
              name: `⚡ 改为英文「${replacement.trim()}」`,
              apply(view, from, to) { view.dispatch({ changes: { from, to, insert: replacement } }); }
            }]
          });
        }
      }
    }

    if (dollarCount % 2 === 1 && !inMathEnv) {
      const lastDollar = code.lastIndexOf('$');
      issues.push({
        from: line.from + Math.max(0, lastDollar),
        to: line.from + Math.max(0, lastDollar) + 1,
        line: n,
        severity: 'warning',
        message: '[实时体检] 这一行的行内公式 $ 可能没有成对闭合（共奇数个 $）'
      });
    }

    // Legacy TeX $$ ... $$ display math on a single line → suggest \[ ... \]
    const legacyDoubleDollar = code.match(/\$\$([^$]+)\$\$/);
    if (legacyDoubleDollar && legacyDoubleDollar.index != null && !inMathEnv) {
      const fromPos = line.from + legacyDoubleDollar.index;
      const toPos = fromPos + legacyDoubleDollar[0].length;
      const innerMath = legacyDoubleDollar[1].trim();
      issues.push({
        from: fromPos,
        to: toPos,
        line: n,
        severity: 'warning',
        message: '[实时体检] 检测到旧式 $$...$$ 行间公式，现代 LaTeX 推荐使用 \\[ ... \\] 以获得更标准的公式间距',
        actions: [{
          name: '⚡ 转为 \\[ ... \\]',
          apply(view, from, to) { view.dispatch({ changes: { from, to, insert: `\\[ ${innerMath} \\]` } }); }
        }]
      });
    }

    // Suggest \eqref{eq:...} when using \ref{eq:...} with amsmath
    if (!hasDocClass || loadedPkgs.has('amsmath')) {
      const refEq = code.match(/\\ref\{(eq:[^}]+)\}/);
      if (refEq && refEq.index != null) {
        const fromPos = line.from + refEq.index;
        const toPos = fromPos + refEq[0].length;
        issues.push({
          from: fromPos,
          to: toPos,
          line: n,
          severity: 'warning',
          message: `[实时体检] 引用公式标签「${refEq[1]}」建议用 \\eqref{${refEq[1]}}（自动带括号，如 (1)）`,
          actions: [{
            name: `⚡ 改为 \\eqref{${refEq[1]}}`,
            apply(view, from, to) { view.dispatch({ changes: { from, to, insert: `\\eqref{${refEq[1]}}` } }); }
          }]
        });
      }
    }

    // Detect unescaped underscore _ in prose (outside math and outside safe commands)
    if (!inMathEnv && !inDisplayBracket) {
      let inM = false;
      for (let i = 0; i < code.length; i++) {
        const ch = code[i];
        if (ch === '\\') {
          const rest = code.slice(i);
          const safeCmd = rest.match(/^\\(?:cite[a-z]*|ref|eqref|pageref|label|url|href|includegraphics|input|include|texttt|verb|path|begin|end|bibliography|bibliographystyle|usepackage)(?:\[[^\]]*\])?\{[^}]*\}/);
          if (safeCmd) { i += safeCmd[0].length - 1; continue; }
          i++;
          continue;
        }
        if (ch === '$') { inM = !inM; continue; }
        if (!inM && ch === '_') {
          issues.push({
            from: line.from + i,
            to: line.from + i + 1,
            line: n,
            severity: 'warning',
            message: '[实时体检] 正文中的下划线 _ 未转义，编译会报 Missing $ inserted（正文请写 \\_）',
            actions: [{
              name: '⚡ 改为 \\_',
              apply(view, from, to) { view.dispatch({ changes: { from, to, insert: '\\_' } }); }
            }]
          });
          break;
        }
      }
    }

    // Track commonly forgotten packages in main file
    if (hasDocClass) {
      const checkPkg = (regex, pkg, desc) => {
        if (!loadedPkgs.has(pkg) && !neededPkgs.has(pkg) && regex.test(code)) {
          neededPkgs.set(pkg, { line: n, from: line.from, to: line.to, desc });
        }
      };
      checkPkg(/\\(?:toprule|midrule|bottomrule)\b/, 'booktabs', '三线表命令 \\toprule / \\midrule');
      checkPkg(/\\includegraphics\b/, 'graphicx', '插图命令 \\includegraphics');
      checkPkg(/\\(?:begin\{align\*?\}|eqref\b|text\{)/, 'amsmath', '数学公式命令/环境');
      checkPkg(/\\mathbb\b/, 'amssymb', '空心字母命令 \\mathbb');
      checkPkg(/\\(?:href|url)\b/, 'hyperref', '超链接命令 \\href / \\url');
      checkPkg(/\\multirow\b/, 'multirow', '跨行合并单元格 \\multirow');
      checkPkg(/\\(?:textcolor|colorbox)\b/, 'xcolor', '文字颜色命令 \\textcolor');
    }
  }

  if (braceDepth > 0 && firstUnclosedBraceLine && issues.length < maxIssues) {
    const row = doc.line(firstUnclosedBraceLine);
    issues.push({
      from: row.from,
      to: row.to,
      line: firstUnclosedBraceLine,
      severity: 'error',
      message: `[实时体检] 文档存在 ${braceDepth} 个未闭合的花括号 {（最早从第 ${firstUnclosedBraceLine} 行附近开始）`
    });
  }

  for (const openEnv of envStack) {
    if (issues.length >= maxIssues) break;
    issues.push({
      from: openEnv.from,
      to: openEnv.to,
      line: openEnv.line,
      severity: 'error',
      message: `[实时体检] 环境 \\begin{${openEnv.name}} 尚未闭合，缺少对应的 \\end{${openEnv.name}}`,
      actions: [{
        name: `⚡ 补全 \\end{${openEnv.name}}`,
        apply(view) {
          const endPos = view.state.doc.length;
          view.dispatch({ changes: { from: endPos, to: endPos, insert: `\n\\end{${openEnv.name}}\n` } });
        }
      }]
    });
  }

  if (hasDocClass) {
    for (const [pkg, info] of neededPkgs.entries()) {
      if (issues.length >= maxIssues) break;
      issues.push({
        from: info.from,
        to: info.to,
        line: info.line,
        severity: 'warning',
        message: `[实时体检] 使用了${info.desc}，但导言区尚未加载 \\usepackage{${pkg}}`,
        actions: [{
          name: `⚡ 添加 \\usepackage{${pkg}}`,
          apply(view) {
            const pos = findPreambleInsertPos(view.state.doc);
            view.dispatch({ changes: { from: pos, to: pos, insert: `\n\\usepackage{${pkg}}` } });
            notify(`已在导言区添加 \\usepackage{${pkg}}`, 'success');
          }
        }]
      });
    }
  }

  liveLintDocCache.set(doc, issues);
  return issues;
}

export function detectEnclosingLatexBlock(doc, pos) {
  const curLine = doc.lineAt(pos).number;
  // Find \begin{document} so we never try to snippet-compile the preamble
  let bodyFloorLine = 1;
  for (let i = 1; i <= Math.min(doc.lines, 300); i++) {
    if (/\\begin\{document\}/.test(doc.line(i).text)) { bodyFloorLine = i + 1; break; }
  }
  if (curLine < bodyFloorLine) return { inPreamble: true };

  // 1. Check enclosing \begin{env}...\end{env} (outermost block environment within ±120 lines)
  const blockEnvs = new Set([
    'equation', 'equation*', 'align', 'align*', 'gather', 'gather*', 'multline', 'multline*',
    'flalign', 'flalign*', 'alignat', 'alignat*', 'eqnarray', 'eqnarray*',
    'table', 'table*', 'figure', 'figure*', 'tabular', 'tabularx', 'longtable',
    'itemize', 'enumerate', 'description', 'theorem', 'lemma', 'definition', 'corollary',
    'proposition', 'proof', 'remark', 'example', 'abstract', 'quote', 'algorithm', 'lstlisting'
  ]);
  const envStack = [];
  const scanStart = Math.max(bodyFloorLine, curLine - 120);
  const scanEnd = Math.min(doc.lines, curLine + 120);
  let bestEnv = null;
  for (let ln = scanStart; ln <= scanEnd; ln++) {
    const clean = doc.line(ln).text.replace(/(?<!\\)%.*/, '');
    for (const m of clean.matchAll(/\\(begin|end)\{([A-Za-z*]+)\}/g)) {
      const kind = m[1];
      const name = m[2];
      if (name === 'document') continue;
      if (kind === 'begin') {
        envStack.push({ name, line: ln });
      } else {
        for (let k = envStack.length - 1; k >= 0; k--) {
          if (envStack[k].name === name) {
            const startLn = envStack[k].line;
            envStack.splice(k, 1);
            if (startLn <= curLine && ln >= curLine && blockEnvs.has(name)) {
              if (!bestEnv || (startLn <= bestEnv.fromLine && ln >= bestEnv.toLine)) {
                bestEnv = { fromLine: startLn, toLine: ln, label: name };
              }
            }
            break;
          }
        }
      }
    }
  }
  if (bestEnv) {
    return {
      from: doc.line(bestEnv.fromLine).from,
      to: doc.line(bestEnv.toLine).to,
      fromLine: bestEnv.fromLine,
      toLine: bestEnv.toLine,
      label: `\\begin{${bestEnv.label}}`
    };
  }

  // 2. Check enclosing \[ ... \] or $$ ... $$ display math within ±40 lines
  let openMathLine = null;
  let mathStyle = null;
  for (let ln = curLine; ln >= Math.max(bodyFloorLine, curLine - 40); ln--) {
    const clean = doc.line(ln).text.replace(/(?<!\\)%.*/, '');
    if (ln < curLine && (/\\\]/.test(clean) || (mathStyle === '$$' && /\$\$/.test(clean)))) break;
    if (/\\\[/.test(clean)) { openMathLine = ln; mathStyle = '\\['; break; }
    if (/\$\$/.test(clean)) { openMathLine = ln; mathStyle = '$$'; break; }
  }
  if (openMathLine !== null) {
    const closeRe = mathStyle === '\\[' ? /\\\]/ : /\$\$/;
    for (let ln = curLine; ln <= Math.min(doc.lines, curLine + 40); ln++) {
      const clean = doc.line(ln).text.replace(/(?<!\\)%.*/, '');
      if (ln === openMathLine && mathStyle === '$$' && (clean.match(/\$\$/g) || []).length >= 2) {
        return { from: doc.line(ln).from, to: doc.line(ln).to, fromLine: ln, toLine: ln, label: '行间公式' };
      }
      if (ln > openMathLine || mathStyle === '\\[') {
        if (closeRe.test(clean)) {
          return { from: doc.line(openMathLine).from, to: doc.line(ln).to, fromLine: openMathLine, toLine: ln, label: '行间公式' };
        }
      }
    }
  }

  // 3. Fall back to current non-empty paragraph (up to 60 lines)
  const curText = doc.line(curLine).text.trim();
  if (!curText || /^\\end\{document\}/.test(curText)) return null;
  let fromLine = curLine;
  let toLine = curLine;
  while (fromLine > bodyFloorLine && curLine - fromLine < 30) {
    const prev = doc.line(fromLine - 1).text.trim();
    if (!prev || /^\\(?:chapter|section|subsection|subsubsection|end\{document\})/.test(prev)) break;
    fromLine--;
  }
  while (toLine < doc.lines && toLine - fromLine < 60) {
    const next = doc.line(toLine + 1).text.trim();
    if (!next || /^\\(?:chapter|section|subsection|subsubsection|end\{document\})/.test(next)) break;
    toLine++;
  }
  return {
    from: doc.line(fromLine).from,
    to: doc.line(toLine).to,
    fromLine,
    toLine,
    label: '当前段落'
  };
}

export function pickCommaTokenAtCol(argText, argStartCol, col) {
  let cursor = 0;
  for (const part of argText.split(',')) {
    const start = argStartCol + cursor;
    const end = start + part.length;
    if (col >= start && col <= end) return part.trim();
    cursor += part.length + 1;
  }
  return argText.split(',')[0]?.trim() || '';
}

export function resolveLatexCommandAtPos(doc, pos) {
  const line = doc.lineAt(pos);
  const col = pos - line.from;
  let commentCut = line.text.length;
  for (let i = 0; i < line.text.length; i++) {
    if (line.text[i] === '%' && (i === 0 || line.text[i - 1] !== '\\')) {
      commentCut = i;
      break;
    }
  }
  if (col >= commentCut) return null;
  const cleanLine = line.text.slice(0, commentCut);
  const cmdRegex = /\\([A-Za-z@*]+)(?:\s*\[[^\]]*\])*\{([^}]*)\}/g;
  for (const match of cleanLine.matchAll(cmdRegex)) {
    const startCol = match.index || 0;
    const endCol = startCol + match[0].length;
    if (col < startCol || col > endCol) continue;
    const cmd = match[1];
    const arg = match[2];
    const argStartCol = startCol + match[0].lastIndexOf('{') + 1;
    const from = line.from + startCol;
    const to = line.from + endCol;
    if (['input', 'include', 'subfile'].includes(cmd)) {
      return { kind: 'include', target: arg.trim(), from, to };
    }
    if (['bibliography', 'addbibresource'].includes(cmd)) {
      return { kind: 'bibfile', target: pickCommaTokenAtCol(arg, argStartCol, col), from, to };
    }
    if (cmd.startsWith('cite')) {
      return { kind: 'cite', target: pickCommaTokenAtCol(arg, argStartCol, col), from, to };
    }
    if (['ref', 'eqref', 'autoref', 'pageref', 'cref', 'Cref', 'nameref'].includes(cmd)) {
      return { kind: 'ref', target: pickCommaTokenAtCol(arg, argStartCol, col), from, to };
    }
    if (cmd === 'label') {
      return { kind: 'label', target: arg.trim(), from, to };
    }
    if (cmd === 'includegraphics') {
      return { kind: 'image', target: arg.trim(), from, to };
    }
  }
  return null;
}

export function stripLatexComments(content) {
  const parts = [];
  let cursor = 0;
  for (let i = 0; i < content.length; i++) {
    if (content.charCodeAt(i) !== 37) continue;
    if (i > 0 && content.charCodeAt(i - 1) === 92) continue;
    const eol = content.indexOf('\n', i);
    const stop = eol === -1 ? content.length : eol;
    parts.push(content.slice(cursor, i));
    parts.push(content.slice(stop, stop + 1));
    cursor = stop + 1;
    i = stop;
  }
  if (!parts.length) return content;
  parts.push(content.slice(cursor));
  return parts.join('');
}

export function hasUnclosedEnvironment(doc, envName) {
  const escaped = envName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const beginRe = new RegExp(`\\\\begin\\{${escaped}\\}`, 'g');
  const endRe = new RegExp(`\\\\end\\{${escaped}\\}`, 'g');
  const text = stripLatexComments(doc.toString());
  const begins = (text.match(beginRe) || []).length;
  const ends = (text.match(endRe) || []).length;
  return begins > ends;
}

export function formatCjkLatinInProseLine(rawLine, inDisplayMath = false) {
  const code = stripLatexCommentFromLine(rawLine);
  const comment = rawLine.slice(code.length);
  if (/^\s*\\(?:documentclass|usepackage|bibliography|bibliographystyle|input|include|includegraphics|url|href)\b/.test(code)) {
    return { line: rawLine, mathFixes: 0, spacingFixes: 0 };
  }
  let out = '';
  let inMath = inDisplayMath;
  let mathFixes = 0;
  let spacingFixes = 0;
  let i = 0;
  while (i < code.length) {
    const ch = code[i];
    if (ch === '\\') {
      const rest = code.slice(i);
      const refCmd = rest.match(/^\\(?:cite[a-z]*|ref|eqref|pageref|label|url|href|includegraphics|input|include|begin|end)(?:\[[^\]]*\])?\{[^}]*\}/);
      if (refCmd) {
        out += refCmd[0];
        i += refCmd[0].length;
        continue;
      }
      const cmdMatch = rest.match(/^\\(?:[a-zA-Z@]+|.)/);
      const token = cmdMatch ? cmdMatch[0] : ch;
      out += token;
      i += token.length;
      continue;
    }
    if (ch === '$') {
      if (code[i + 1] === '$') {
        out += '$$';
        i += 2;
        continue;
      }
      inMath = !inMath;
      out += '$';
      i++;
      continue;
    }
    if (inMath && Object.hasOwn(CJK_MATH_PUNCT_MAP, ch)) {
      const beforeChunk = code.slice(Math.max(0, i - 30), i);
      if (!/\\(?:text|mbox|textrm|textbf)\{[^}]*$/.test(beforeChunk)) {
        out += CJK_MATH_PUNCT_MAP[ch];
        mathFixes++;
        i++;
        continue;
      }
    }
    if (!inMath && i + 1 < code.length) {
      const next = code[i + 1];
      const isCjk = c => /[\u4e00-\u9fff]/.test(c);
      const isLatinNum = c => /[A-Za-z0-9]/.test(c);
      if ((isCjk(ch) && isLatinNum(next)) || (isLatinNum(ch) && isCjk(next))) {
        out += ch + ' ';
        spacingFixes++;
        i++;
        continue;
      }
    }
    out += ch;
    i++;
  }
  return { line: (out + comment).trimEnd(), mathFixes, spacingFixes };
}

export function alignAmpersandBlock(blockLines) {
  const rows = blockLines.map(line => {
    const code = stripLatexCommentFromLine(line);
    const comment = line.slice(code.length);
    if (!code.includes('&')) return { alignable: false, raw: line };
    const cells = [];
    let cur = '';
    for (let i = 0; i < code.length; i++) {
      if (code[i] === '\\' && i + 1 < code.length) {
        cur += code[i] + code[i + 1];
        i++;
      } else if (code[i] === '&') {
        cells.push(cur.trim());
        cur = '';
      } else {
        cur += code[i];
      }
    }
    cells.push(cur.trim());
    const indent = (line.match(/^(\s*)/) || ['', ''])[1];
    return { alignable: true, indent, cells, comment };
  });
  const alignableRows = rows.filter(r => r.alignable);
  if (alignableRows.length < 2) return { lines: blockLines, aligned: false };
  const maxCols = Math.max(...alignableRows.map(r => r.cells.length));
  const widths = new Array(maxCols).fill(0);
  for (const r of alignableRows) {
    for (let c = 0; c < r.cells.length - 1; c++) {
      widths[c] = Math.max(widths[c], r.cells[c].length);
    }
  }
  const out = rows.map(r => {
    if (!r.alignable) return r.raw;
    const joined = r.cells.map((cell, c) => (c < r.cells.length - 1 ? cell.padEnd(widths[c], ' ') : cell)).join(' & ');
    return `${r.indent}${joined}${r.comment ? ` ${r.comment.trim()}` : ''}`.trimEnd();
  });
  const changed = out.some((l, idx) => l !== blockLines[idx]);
  return { lines: out, aligned: changed };
}

export function findSectionBlockRange(doc, allFileItems, itemIdx) {
  const item = allFileItems[itemIdx];
  const startLine = Math.max(1, Math.min(item.line, doc.lines));
  let endLine = doc.lines;
  for (let i = itemIdx + 1; i < allFileItems.length; i++) {
    if (allFileItems[i].level <= item.level) {
      endLine = Math.max(startLine, allFileItems[i].line - 1);
      break;
    }
  }
  // Stop before \bibliographystyle, \bibliography, or \end{document}
  for (let ln = startLine + 1; ln <= endLine; ln++) {
    const code = stripLatexCommentFromLine(doc.line(ln).text);
    if (/^\s*\\(?:bibliographystyle|bibliography|end\{document\})\b/.test(code)) {
      endLine = ln - 1;
      break;
    }
  }
  // Trim trailing blank lines only minimally (keep at most 1 trailing blank line with the block)
  while (endLine > startLine && !doc.line(endLine).text.trim() && !doc.line(endLine - 1).text.trim()) {
    endLine--;
  }
  return { startLine, endLine };
}

export const outlineDocCache = new WeakMap();

export const clientHeadingRegex = /\\(part|chapter|section|subsection|subsubsection|paragraph)\*?\{([^{}]*(?:\{[^{}]*\}[^{}]*)*)\}/;

export const clientLevelMap = { part: 0, chapter: 0, section: 1, subsection: 2, subsubsection: 3, paragraph: 4 };

export function parseBufferOutline(textOrNull, filePath, docRef = null) {
  if (docRef && outlineDocCache.has(docRef)) return outlineDocCache.get(docRef);
  const text = textOrNull != null ? textOrNull : (docRef ? docRef.toString() : '');
  const items = [];
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    // Fast-path: skip lines without backslash before running regex
    if (!line.includes('\\')) continue;
    const clean = stripLatexCommentFromLine(line);
    const match = clean.match(clientHeadingRegex);
    if (match) {
      items.push({
        file: filePath,
        level: clientLevelMap[match[1]] ?? 1,
        kind: match[1],
        title: match[2].trim() || '(未命名章节)',
        line: i + 1
      });
    }
  }
  if (docRef) outlineDocCache.set(docRef, items);
  return items;
}
