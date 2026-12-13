export const COMMON_LATEX_COMMANDS = [
  'documentclass', 'usepackage', 'begin', 'end', 'title', 'author', 'date', 'maketitle',
  'tableofcontents', 'section', 'subsection', 'subsubsection', 'paragraph', 'chapter', 'part',
  'textbf', 'textit', 'emph', 'texttt', 'underline', 'footnote', 'caption', 'centering',
  'label', 'ref', 'eqref', 'pageref', 'cite', 'citep', 'citet', 'parencite', 'textcite',
  'includegraphics', 'input', 'include', 'bibliography', 'bibliographystyle', 'href', 'url',
  'toprule', 'midrule', 'bottomrule', 'hline', 'cline', 'multicolumn', 'multirow', 'item',
  'frac', 'sqrt', 'sum', 'int', 'iint', 'lim', 'partial', 'nabla', 'infty', 'cdot', 'times',
  'pm', 'approx', 'neq', 'leq', 'geq', 'equiv', 'in', 'notin', 'subset', 'cup', 'cap',
  'forall', 'exists', 'rightarrow', 'Rightarrow', 'Leftrightarrow', 'left', 'right', 'text',
  'mathbb', 'mathcal', 'mathbf', 'mathrm', 'alpha', 'beta', 'gamma', 'delta', 'epsilon',
  'varepsilon', 'theta', 'lambda', 'mu', 'sigma', 'omega', 'pi', 'vspace', 'hspace', 'newpage'
];

export const commandPackageMap = new Map([
  ['toprule', 'booktabs'], ['midrule', 'booktabs'], ['bottomrule', 'booktabs'], ['cmidrule', 'booktabs'],
  ['mathbb', 'amssymb'], ['lesssim', 'amssymb'], ['gtrsim', 'amssymb'], ['triangleq', 'amssymb'], ['checkmark', 'amssymb'],
  ['text', 'amsmath'], ['eqref', 'amsmath'], ['align', 'amsmath'], ['aligned', 'amsmath'], ['gather', 'amsmath'], ['cases', 'amsmath'], ['bmatrix', 'amsmath'], ['pmatrix', 'amsmath'], ['binom', 'amsmath'], ['dfrac', 'amsmath'],
  ['includegraphics', 'graphicx'], ['resizebox', 'graphicx'], ['rotatebox', 'graphicx'],
  ['url', 'hyperref'], ['href', 'hyperref'], ['autoref', 'hyperref'],
  ['multirow', 'multirow'], ['textcolor', 'xcolor'], ['color', 'xcolor'], ['colorbox', 'xcolor'],
  ['FloatBarrier', 'placeins'], ['SI', 'siunitx'], ['num', 'siunitx'], ['sout', 'ulem'], ['uline', 'ulem'],
  ['subcaption', 'subcaption'], ['subfigure', 'subcaption'], ['lstlisting', 'listings'], ['tikzpicture', 'tikz'],
  ['setstretch', 'setspace'], ['onehalfspacing', 'setspace'], ['citet', 'natbib'], ['citep', 'natbib'],
  ['cref', 'cleveref'], ['Cref', 'cleveref'], ['bm', 'bm']
]);

export function levenshteinDistance(a, b) {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  const dp = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let prev = dp[0];
    dp[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = dp[j];
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      dp[j] = Math.min(dp[j] + 1, dp[j - 1] + 1, prev + cost);
      prev = tmp;
    }
  }
  return dp[b.length];
}

export function findClosestLatexCommand(wrongCmd) {
  if (!wrongCmd || wrongCmd.length < 3 || COMMON_LATEX_COMMANDS.includes(wrongCmd)) return null;
  let best = null;
  let bestDist = wrongCmd.length >= 6 ? 2 : 1;
  for (const candidate of COMMON_LATEX_COMMANDS) {
    if (Math.abs(candidate.length - wrongCmd.length) > bestDist) continue;
    const d = levenshteinDistance(wrongCmd, candidate);
    if (d > 0 && d <= bestDist) {
      bestDist = d;
      best = candidate;
    }
  }
  return best;
}
