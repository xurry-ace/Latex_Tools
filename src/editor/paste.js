export function parseDelimitedTable(rawText) {
  if (!rawText || !rawText.trim()) return null;
  const rawLines = rawText.replace(/\r\n/g, '\n').split('\n').filter(line => line.trim().length > 0);
  if (!rawLines.length) return null;

  // Support Markdown tables, Excel/Numbers TSV, and CSV
  const isMarkdown = rawLines.every(line => line.includes('|'));
  let rows;
  if (isMarkdown) {
    rows = rawLines
      .filter(line => !/^\s*\|?(?:\s*:?-+:?\s*\|)+\s*:?-+:?\s*\|?\s*$/.test(line))
      .map(line => line.trim().replace(/^\||\|$/g, '').split('|').map(cell => cell.trim()));
  } else if (rawLines.some(line => line.includes('\t'))) {
    rows = rawLines.map(line => line.split('\t').map(cell => cell.trim()));
  } else if (rawLines.length > 1 || rawLines[0].includes(',')) {
    rows = rawLines.map(line => line.split(',').map(cell => cell.trim()));
  } else {
    return null;
  }
  if (!rows.length) return null;
  const maxCols = Math.max(...rows.map(r => r.length));
  if (rows.length === 1 && maxCols <= 1) return null;
  return {
    rows: rows.slice(0, 30).map(r => r.slice(0, 12)),
    rowCount: Math.min(30, rows.length),
    colCount: Math.min(12, Math.max(1, maxCols))
  };
}

export function looksLikeMarkdownPaste(text) {
  if (!text || text.length < 6 || text.length > 30_000) return false;
  // Already LaTeX? Do not nag user.
  if (/\\(?:section|subsection|begin|textbf|textit|cite|ref)\{/.test(text)) return false;
  const hasHeading = /(?:^|\n)#{1,4}\s+\S/.test(text);
  const hasBold = /\*\*[^*\n]{2,}\*\*/.test(text);
  const hasBullets = /(?:^|\n)\s*[-*]\s+\S[^\n]*(?:\n\s*[-*]\s+\S)/.test(text);
  const hasLink = /\[[^\]\n]+\]\(https?:\/\/[^)\s]+\)/.test(text);
  const hasCode = /`[^`\n]{2,}`/.test(text);
  return hasHeading || hasBullets || hasLink || (hasBold && (text.includes('\n') || hasCode));
}

export function markdownToLatex(md) {
  const lines = md.replace(/\r\n/g, '\n').split('\n');
  const out = [];
  let inList = null; // 'itemize' | 'enumerate'
  const closeList = () => {
    if (inList) { out.push(`\\end{${inList}}`); inList = null; }
  };
  const inlineConvert = s => s
    .replace(/\[([^\]\n]+)\]\((https?:\/\/[^)\s]+)\)/g, '\\href{$2}{$1}')
    .replace(/\*\*([^*\n]+)\*\*/g, '\\textbf{$1}')
    .replace(/(?<!\*)\*([^*\n]+)\*(?!\*)/g, '\\textit{$1}')
    .replace(/`([^`\n]+)`/g, '\\texttt{$1}');

  for (const raw of lines) {
    const h = raw.match(/^(#{1,4})\s+(.+)$/);
    if (h) {
      closeList();
      const cmd = h[1].length === 1 ? 'section' : h[1].length === 2 ? 'subsection' : h[1].length === 3 ? 'subsubsection' : 'paragraph';
      out.push(`\\${cmd}{${inlineConvert(h[2].trim())}}`);
      continue;
    }
    const ul = raw.match(/^\s*[-*]\s+(.+)$/);
    if (ul) {
      if (inList !== 'itemize') { closeList(); out.push('\\begin{itemize}'); inList = 'itemize'; }
      out.push(`  \\item ${inlineConvert(ul[1].trim())}`);
      continue;
    }
    const ol = raw.match(/^\s*\d+\.\s+(.+)$/);
    if (ol) {
      if (inList !== 'enumerate') { closeList(); out.push('\\begin{enumerate}'); inList = 'enumerate'; }
      out.push(`  \\item ${inlineConvert(ol[1].trim())}`);
      continue;
    }
    if (!raw.trim()) { closeList(); out.push(''); continue; }
    closeList();
    out.push(inlineConvert(raw));
  }
  closeList();
  return out.join('\n');
}

export function findLatexTableAroundCursor(doc, pos) {
  const curLine = doc.lineAt(pos).number;
  let tabStart = -1;
  let tabEnd = -1;
  for (let ln = curLine; ln >= Math.max(1, curLine - 80); ln--) {
    if (/\\begin\{tabular\*?\}/.test(doc.line(ln).text)) { tabStart = ln; break; }
    if (ln < curLine && /\\end\{tabular\*?\}/.test(doc.line(ln).text)) break;
  }
  if (tabStart < 0) return null;
  for (let ln = curLine; ln <= Math.min(doc.lines, curLine + 80); ln++) {
    if (/\\end\{tabular\*?\}/.test(doc.line(ln).text)) { tabEnd = ln; break; }
  }
  if (tabEnd < tabStart) return null;
  // Also check enclosing \begin{table}...\end{table}
  let outerStart = tabStart;
  let outerEnd = tabEnd;
  for (let ln = tabStart - 1; ln >= Math.max(1, tabStart - 12); ln--) {
    if (/\\begin\{table\*?\}/.test(doc.line(ln).text)) { outerStart = ln; break; }
    if (/\\end\{table\*?\}/.test(doc.line(ln).text)) break;
  }
  for (let ln = tabEnd + 1; ln <= Math.min(doc.lines, tabEnd + 12); ln++) {
    if (/\\end\{table\*?\}/.test(doc.line(ln).text)) { outerEnd = ln; break; }
    if (/\\begin\{table\*?\}/.test(doc.line(ln).text)) break;
  }
  return {
    tabStart,
    tabEnd,
    outerStart,
    outerEnd,
    from: doc.line(outerStart).from,
    to: doc.line(outerEnd).to,
    tabFrom: doc.line(tabStart).from,
    tabTo: doc.line(tabEnd).to
  };
}

export function splitLatexRowCells(rowStr) {
  const cells = [];
  let cur = '';
  let depth = 0;
  for (let i = 0; i < rowStr.length; i++) {
    const ch = rowStr[i];
    if (ch === '\\' && i + 1 < rowStr.length) {
      cur += ch + rowStr[i + 1];
      i++;
      continue;
    }
    if (ch === '{') depth++;
    else if (ch === '}' && depth > 0) depth--;
    else if (ch === '&' && depth === 0) {
      cells.push(cur.trim());
      cur = '';
      continue;
    }
    cur += ch;
  }
  cells.push(cur.trim());
  return cells;
}
