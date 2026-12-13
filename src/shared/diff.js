// --- Line-by-line diff (bounded Myers/LCS over trimmed unchanged prefix/suffix) ---
export function buildLineDiff(oldText, newText) {
  const a = String(oldText ?? '').replace(/\r\n/g, '\n').split('\n');
  const b = String(newText ?? '').replace(/\r\n/g, '\n').split('\n');
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length - 1;
  let endB = b.length - 1;
  while (endA >= start && endB >= start && a[endA] === b[endB]) { endA--; endB--; }

  const midA = a.slice(start, endA + 1);
  const midB = b.slice(start, endB + 1);
  const ops = [];
  for (let i = 0; i < start; i++) ops.push({ type: 'eq', oldLine: i + 1, newLine: i + 1, text: a[i] });

  if (midA.length * midB.length <= 260_000) {
    const n = midA.length;
    const m = midB.length;
    const dp = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        dp[i][j] = midA[i] === midB[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
      }
    }
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (midA[i] === midB[j]) {
        ops.push({ type: 'eq', oldLine: start + i + 1, newLine: start + j + 1, text: midA[i] });
        i++; j++;
      } else if (dp[i + 1][j] >= dp[i][j + 1]) {
        ops.push({ type: 'del', oldLine: start + i + 1, newLine: null, text: midA[i] });
        i++;
      } else {
        ops.push({ type: 'add', oldLine: null, newLine: start + j + 1, text: midB[j] });
        j++;
      }
    }
    while (i < n) { ops.push({ type: 'del', oldLine: start + i + 1, newLine: null, text: midA[i] }); i++; }
    while (j < m) { ops.push({ type: 'add', oldLine: null, newLine: start + j + 1, text: midB[j] }); j++; }
  } else {
    for (let i = 0; i < midA.length; i++) ops.push({ type: 'del', oldLine: start + i + 1, newLine: null, text: midA[i] });
    for (let j = 0; j < midB.length; j++) ops.push({ type: 'add', oldLine: null, newLine: start + j + 1, text: midB[j] });
  }

  for (let k = 0; k < a.length - 1 - endA; k++) {
    ops.push({ type: 'eq', oldLine: endA + 2 + k, newLine: endB + 2 + k, text: a[endA + 1 + k] });
  }
  return ops;
}
