export const NON_PROSE_CMDS = new Set([
  'begin', 'end', 'label', 'ref', 'eqref', 'autoref', 'pageref', 'cite', 'citep', 'citet',
  'parencite', 'textcite', 'autocite', 'footcite', 'includegraphics', 'usepackage',
  'documentclass', 'bibliographystyle', 'bibliography', 'input', 'include', 'definecolor', 'geometry'
]);

export function computeTextStats(content) {
  const len = content.length;
  let cjk = 0;
  let words = 0;
  let inLatinWord = false;
  let i = 0;
  while (i < len) {
    const ch = content.charCodeAt(i);
    // % comment → skip until newline
    if (ch === 37) {
      inLatinWord = false;
      while (i < len && content.charCodeAt(i) !== 10) i++;
      i++;
      continue;
    }
    // \ command → read command name; skip optional [...] and {...} for non-prose commands
    if (ch === 92) {
      inLatinWord = false;
      i++;
      if (i >= len) break;
      const c1 = content.charCodeAt(i);
      if ((c1 >= 65 && c1 <= 90) || (c1 >= 97 && c1 <= 122) || c1 === 64) {
        const start = i;
        while (i < len) {
          const cc = content.charCodeAt(i);
          if ((cc >= 65 && cc <= 90) || (cc >= 97 && cc <= 122) || cc === 64) i++;
          else break;
        }
        const cmd = content.slice(start, i);
        if (NON_PROSE_CMDS.has(cmd)) {
          if (i < len && content.charCodeAt(i) === 42) i++; // optional *
          if (i < len && content.charCodeAt(i) === 91) { // optional [...]
            while (i < len && content.charCodeAt(i) !== 93 && content.charCodeAt(i) !== 10) i++;
            if (i < len && content.charCodeAt(i) === 93) i++;
          }
          if (i < len && content.charCodeAt(i) === 123) { // {...}
            let depth = 1;
            i++;
            while (i < len && depth > 0) {
              const b = content.charCodeAt(i);
              if (b === 123) depth++;
              else if (b === 125) depth--;
              i++;
            }
          }
        }
      } else {
        i++; // escaped single char like \%, \_, \\
      }
      continue;
    }
    if (ch >= 0x4e00 && ch <= 0x9fff) {
      cjk++;
      inLatinWord = false;
      i++;
      continue;
    }
    const isAlnum = (ch >= 48 && ch <= 57) || (ch >= 65 && ch <= 90) || (ch >= 97 && ch <= 122);
    if (isAlnum) {
      if (!inLatinWord) {
        words++;
        inLatinWord = true;
      }
    } else if (inLatinWord && (ch === 39 || ch === 45)) {
      // apostrophe or hyphen inside word: keep word active only if followed by alnum
      const nx = i + 1 < len ? content.charCodeAt(i + 1) : 0;
      const nextAlnum = (nx >= 48 && nx <= 57) || (nx >= 65 && nx <= 90) || (nx >= 97 && nx <= 122);
      if (!nextAlnum) inLatinWord = false;
    } else {
      inLatinWord = false;
    }
    i++;
  }
  return { cjk, words, total: cjk + words };
}
