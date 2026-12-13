import { stripLatexCommentFromLine } from './latex.js';
import { state } from '../core/state.js';

export const liveMathEnvNames = new Set(['equation', 'align', 'gather', 'multline', 'eqnarray', 'flalign', 'alignat']);

export function extractMathAtCursor(doc, pos) {
  if (!doc || !state.activeFile?.endsWith('.tex')) return null;
  const curLine = doc.lineAt(pos);
  const curNum = curLine.number;

  // 1. Check enclosing math environments (\begin{equation/align/...} ... \end{...}) within ±25 lines
  const minLine = Math.max(1, curNum - 25);
  const maxLine = Math.min(doc.lines, curNum + 25);
  let openLine = -1;
  let openEnv = '';
  for (let ln = curNum; ln >= minLine; ln--) {
    const clean = doc.line(ln).text.replace(/(?<!\\)%.*/, '');
    if (ln < curNum && /\\end\{[A-Za-z]+\*?\}/.test(clean)) break;
    const m = clean.match(/\\begin\{([A-Za-z]+)(\*?)\}/);
    if (m && liveMathEnvNames.has(m[1])) {
      openLine = ln;
      openEnv = m[1] + (m[2] || '');
      break;
    }
  }
  if (openLine > 0) {
    const endRe = new RegExp(`\\\\end\\{${openEnv.replace('*', '\\*')}\\}`);
    let closeLine = -1;
    for (let ln = curNum; ln <= maxLine; ln++) {
      const clean = doc.line(ln).text.replace(/(?<!\\)%.*/, '');
      if (endRe.test(clean)) { closeLine = ln; break; }
    }
    if (closeLine >= openLine) {
      const lines = [];
      for (let ln = openLine; ln <= closeLine; ln++) lines.push(doc.line(ln).text);
      const full = lines.join('\n');
      const inner = full
        .replace(new RegExp(`^[\\s\\S]*?\\\\begin\\{${openEnv.replace('*', '\\*')}\\}`), '')
        .replace(new RegExp(`\\\\end\\{${openEnv.replace('*', '\\*')}\\}[\\s\\S]*$`), '')
        .trim();
      if (inner) return { tex: inner, displayMode: true, envName: openEnv, label: `∑ ${openEnv}` };
    }
  }

  // 2. Check enclosing $$ ... $$ or \[ ... \] within ±12 lines
  const winStart = doc.line(Math.max(1, curNum - 12)).from;
  const winEnd = doc.line(Math.min(doc.lines, curNum + 12)).to;
  const windowText = doc.sliceString(winStart, winEnd);
  const relPos = pos - winStart;

  // Check \[ ... \]
  const openBracket = windowText.lastIndexOf('\\[', relPos);
  if (openBracket >= 0) {
    const closeBefore = windowText.lastIndexOf('\\]', relPos);
    if (closeBefore < openBracket) {
      const closeBracket = windowText.indexOf('\\]', openBracket + 2);
      if (closeBracket >= relPos) {
        const tex = windowText.slice(openBracket + 2, closeBracket).trim();
        if (tex) return { tex, displayMode: true, envName: '', label: '∑ 行间公式' };
      }
    }
  }

  // Check $$ ... $$
  const ddMatches = [];
  for (let i = 0; i < windowText.length - 1; i++) {
    if (windowText[i] === '\\') { i++; continue; }
    if (windowText[i] === '$' && windowText[i + 1] === '$') { ddMatches.push(i); i++; }
  }
  for (let i = 0; i + 1 < ddMatches.length; i += 2) {
    if (relPos >= ddMatches[i] && relPos <= ddMatches[i + 1] + 2) {
      const tex = windowText.slice(ddMatches[i] + 2, ddMatches[i + 1]).trim();
      if (tex) return { tex, displayMode: true, envName: '', label: '∑ 行间公式' };
    }
  }

  // 3. Check inline $ ... $ or \( ... \) on current line (outside % comment)
  const rawLine = curLine.text;
  let commentAt = rawLine.length;
  for (let i = 0; i < rawLine.length; i++) {
    if (rawLine[i] === '\\') { i++; continue; }
    if (rawLine[i] === '%') { commentAt = i; break; }
  }
  const linePos = pos - curLine.from;
  if (linePos > commentAt) return null;
  const codeLine = rawLine.slice(0, commentAt);

  // Check \( ... \)
  const openParen = codeLine.lastIndexOf('\\(', linePos);
  if (openParen >= 0 && codeLine.lastIndexOf('\\)', linePos) < openParen) {
    const closeParen = codeLine.indexOf('\\)', openParen + 2);
    if (closeParen >= linePos) {
      const tex = codeLine.slice(openParen + 2, closeParen).trim();
      if (tex) return { tex, displayMode: false, envName: '', label: '∑ 行内公式' };
    }
  }

  // Check single $ ... $
  const singleDollars = [];
  for (let i = 0; i < codeLine.length; i++) {
    if (codeLine[i] === '\\') { i++; continue; }
    if (codeLine[i] === '$') {
      if (codeLine[i + 1] === '$') { i++; continue; }
      singleDollars.push(i);
    }
  }
  for (let i = 0; i + 1 < singleDollars.length; i += 2) {
    if (linePos >= singleDollars[i] && linePos <= singleDollars[i + 1] + 1) {
      const tex = codeLine.slice(singleDollars[i] + 1, singleDollars[i + 1]).trim();
      if (tex) return { tex, displayMode: false, envName: '', label: '∑ 行内公式' };
    }
  }
  return null;
}

export const INLINE_DISPLAY_ENVS = new Set([
  'equation', 'equation*', 'align', 'align*', 'gather', 'gather*',
  'multline', 'multline*', 'flalign', 'flalign*', 'eqnarray', 'eqnarray*'
]);

export const inlineMathBlocksCache = new WeakMap();

export function scanDisplayMathBlocks(doc) {
  if (!doc || !doc.lines || doc.lines > 3500) return [];
  const cached = inlineMathBlocksCache.get(doc);
  if (cached) return cached;
  const blocks = [];
  let inRaw = null;
  let n = 1;
  while (n <= doc.lines && blocks.length < 80) {
    const line = doc.line(n);
    const raw = line.text;
    if (inRaw) {
      if (raw.includes(`\\end{${inRaw}}`)) inRaw = null;
      n++;
      continue;
    }
    const code = stripLatexCommentFromLine(raw);
    const rawBegin = code.match(/\\begin\{(verbatim\*?|lstlisting|minted|Verbatim)\}/);
    if (rawBegin) { inRaw = rawBegin[1]; n++; continue; }

    // Case 1: \begin{equation/align/...} ... \end{...}
    const envMatch = code.match(/\\begin\{([a-zA-Z*]+)\}/);
    if (envMatch && INLINE_DISPLAY_ENVS.has(envMatch[1])) {
      const envName = envMatch[1];
      const startLine = n;
      const startFrom = line.from;
      const endTag = `\\end{${envName}}`;
      let endLineNum = n;
      while (endLineNum <= doc.lines && endLineNum - startLine < 45) {
        if (stripLatexCommentFromLine(doc.line(endLineNum).text).includes(endTag)) break;
        endLineNum++;
      }
      if (endLineNum <= doc.lines && stripLatexCommentFromLine(doc.line(endLineNum).text).includes(endTag)) {
        const endLine = doc.line(endLineNum);
        const fullText = doc.sliceString(startFrom, endLine.to);
        const inner = fullText
          .replace(new RegExp(`^.*?\\\\begin\\{${envName.replace('*', '\\*')}\\}`), '')
          .replace(new RegExp(`\\\\end\\{${envName.replace('*', '\\*')}\\}.*$`), '')
          .trim();
        if (inner && inner.length <= 2000) {
          const editPos = startLine < endLineNum ? doc.line(startLine + 1).from : startFrom + (envMatch.index || 0) + envMatch[0].length;
          blocks.push({ startFrom, endPos: endLine.to, lineEnd: endLine.to, inner, envName, editPos });
        }
        n = endLineNum + 1;
        continue;
      }
    }

    // Case 2: \[ ... \]
    const openIdx = code.indexOf('\\[');
    if (openIdx >= 0) {
      const startLine = n;
      const startFrom = line.from + openIdx;
      let endLineNum = n;
      let closeIdx = code.indexOf('\\]', openIdx + 2);
      while (closeIdx < 0 && endLineNum < doc.lines && endLineNum - startLine < 35) {
        endLineNum++;
        closeIdx = stripLatexCommentFromLine(doc.line(endLineNum).text).indexOf('\\]');
      }
      if (closeIdx >= 0) {
        const endLine = doc.line(endLineNum);
        const endPos = endLine.from + closeIdx + 2;
        const inner = doc.sliceString(startFrom + 2, endLine.from + closeIdx).trim();
        if (inner && inner.length <= 2000) {
          blocks.push({ startFrom, endPos, lineEnd: endLine.to, inner, envName: '\\[ \\]', editPos: startFrom + 2 });
        }
        n = endLineNum + 1;
        continue;
      }
    }
    n++;
  }
  inlineMathBlocksCache.set(doc, blocks);
  return blocks;
}

export function cleanTexForKatex(raw, envName = '') {
  let tex = String(raw || '')
    .replace(/(?<!\\)%.*/g, '')
    .replace(/\\label\{[^}]*\}/g, '')
    .replace(/\\(?:nonumber|notag)\b/g, '')
    .replace(/\\tag\*?\{[^}]*\}/g, '')
    .trim();
  if (!tex) return '';
  const baseEnv = envName.replace(/\*$/, '');
  if ((baseEnv === 'align' || baseEnv === 'flalign' || baseEnv === 'alignat' || baseEnv === 'eqnarray') && !/\\begin\{aligned\}/.test(tex)) {
    tex = `\\begin{aligned}\n${tex}\n\\end{aligned}`;
  } else if (baseEnv === 'gather' && !/\\begin\{gathered\}/.test(tex)) {
    tex = `\\begin{gathered}\n${tex}\n\\end{gathered}`;
  } else if (baseEnv === 'multline' && !/\\begin\{aligned\}/.test(tex)) {
    tex = `\\begin{gathered}\n${tex}\n\\end{gathered}`;
  }
  return tex;
}
