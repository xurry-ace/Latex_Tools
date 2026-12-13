import { buildLineDiff } from '../shared/diff.js';

export function replacementPlan(file, pattern, replacement, regex) {
  const before = file.content;
  const after = before.replace(pattern, regex ? replacement : () => replacement);
  if (before === after) return null;
  let count = 0;
  for (const _ of before.matchAll(pattern)) count++;
  return { path: file.path, before, after, count, mtimeMs: file.mtimeMs };
}

export function previewChanges(plans) {
  const dialog = document.createElement('dialog');
  dialog.className = 'replace-preview';
  dialog.setAttribute('aria-labelledby', 'replace-title');
  dialog.innerHTML = `<form method="dialog">
    <header><h2 id="replace-title">预览跨文件替换</h2>
    <p>仅列出当前搜索结果中有改动的文件。确认后先保存当前编辑，再创建项目快照。</p></header>
    <section></section><footer><label><input type="checkbox" checked> 全选</label>
    <button class="button secondary" value="cancel" autofocus>取消</button>
    <button class="button primary" value="apply"></button></footer></form>`;
  const all = dialog.querySelector('footer input');
  const apply = dialog.querySelector('[value=apply]');
  const list = dialog.querySelector('section');
  const selected = new Set(plans);
  function update() {
    all.checked = selected.size === plans.length;
    all.indeterminate = !!selected.size && !all.checked;
    apply.disabled = !selected.size;
    const count = [...selected].reduce((n, p) => n + p.count, 0);
    apply.textContent = `替换 ${selected.size} 个文件 · ${count} 处`;
  }
  for (const plan of plans) {
    const row = document.createElement('article');
    row.innerHTML = '<input type="checkbox" checked><details><summary></summary><div></div></details>';
    const box = row.querySelector('input');
    box.setAttribute('aria-label', '选择 ' + plan.path);
    box.onchange = () => {
      if (box.checked) selected.add(plan);
      else selected.delete(plan);
      update();
    };
    row.querySelector('summary').textContent = plan.path + ' · ' + plan.count + ' 处';
    const details = row.querySelector('details');
    details.ontoggle = () => {
      const diff = details.querySelector('div');
      if (!details.open || diff.childElementCount) return;
      for (const op of buildLineDiff(plan.before, plan.after)) {
        if (op.type === 'eq') continue;
        const line = document.createElement('div');
        line.className = 'diff-line diff-' + op.type;
        line.textContent = (op.type === 'add' ? '+ ' : '− ') + (op.oldLine ?? op.newLine) + '   ' + op.text;
        diff.append(line);
      }
    };
    details.open = plan === plans[0];
    list.append(row);
  }
  all.onchange = () => {
    list.querySelectorAll('input').forEach(box => { box.checked = all.checked; });
    selected.clear();
    if (all.checked) plans.forEach(plan => selected.add(plan));
    update();
  };
  update();
  document.body.append(dialog);
  return new Promise(resolve => {
    dialog.onclose = () => {
      dialog.remove();
      resolve(dialog.returnValue === 'apply' ? plans.filter(p => selected.has(p)) : []);
    };
    dialog.showModal();
  });
}
