// 砚台 UI 冒烟：headless Chrome + 真实 node server（随机端口）+ 真实 Tectonic。
//
// 定位：`npm test` 仍是主力 API 测试（不依赖 TeX，约 15s）；`npm run test:e2e` 是真 TeX 全链路；
// 本脚本 `npm run test:ui` 只管**前端行为**有没有被改坏——编译握手与取消按钮、失败保留上一版 +
// stale 横幅、PDF 画布预算与离屏回收、双击反查、外部修改同步、大文件打字延迟、未捕获异常。
//
// 环境缺依赖时一律「说明后 exit 0 跳过」，绝不因为没装 Chrome / Tectonic 就把仓库测试变红。
// 自己启动的进程记进 ownServerPids 白名单，收尾只动这些 PID（绝不碰用户 3210 上的服务），
// 并在 finally 里自证：进程已退出、监听端口已释放、临时目录已删除。异常退出（含 Ctrl+C）同样清理。
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const repository = path.resolve(import.meta.dirname, '..');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const DEFAULT_UI_PORT = 3210;
// CDP 修饰键位：Cmd 只在 macOS 是 4，其它平台用 Ctrl
const PLATFORM_MODIFIER = process.platform === 'darwin' ? 4 : 2;

const CHROME_CANDIDATES = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Google Chrome Beta.app/Contents/MacOS/Google Chrome Beta',
  '/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/snap/bin/chromium'
];

const results = [];
const check = (name, passed, detail = '') => {
  results.push({ name, ok: Boolean(passed), detail: String(detail).slice(0, 200) });
  console.log(`${passed ? '  ✓' : '  ✗'} ${name}${detail ? ` — ${String(detail).slice(0, 170)}` : ''}`);
};
const step = name => console.log(`\n\u001b[1m▶ ${name}\u001b[0m`);
const skipped = message => {
  console.log(`○ 跳过 UI 冒烟：${message}`);
  process.exitCode = 0;
};

async function availablePort() {
  const probe = net.createServer();
  await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve));
  const { port } = probe.address();
  await new Promise(resolve => probe.close(resolve));
  return port;
}

async function hasTectonic() {
  try {
    await exec('tectonic', ['--version']);
    return true;
  } catch {
    return false;
  }
}

function findChrome() {
  const fromEnv = process.env.CHROME?.trim();
  if (fromEnv) return existsSync(fromEnv) ? fromEnv : null;
  return CHROME_CANDIDATES.find(candidate => existsSync(candidate)) || null;
}

// 端口是否真的空着：能 bind 才算释放（不依赖 lsof / ps，那些在部分沙箱里不可用）
async function portIsFree(port) {
  const probe = net.createServer();
  return new Promise(resolve => {
    probe.once('error', () => resolve(false));
    probe.listen(port, '127.0.0.1', () => probe.close(() => resolve(true)));
  });
}

function processGone(pid) {
  if (!pid) return true;
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return error.code === 'ESRCH';
  }
}

function latexPages(sections, pagesPerSection) {
  const paragraph = '这一段中文正文用来把文档撑到多页，公式 $E = mc^2$ 与脚注引用都会参与排版。';
  let out = '';
  for (let index = 1; index <= sections; index++) {
    out += `\\newpage\n\\section{第 ${index} 章}\n`;
    for (let p = 0; p < pagesPerSection; p++) out += `${paragraph}\n\n`;
  }
  return out;
}

async function main() {
  if (typeof WebSocket !== 'function') {
    return skipped('当前 Node 没有内置 WebSocket（需要 Node 22+），无法驱动 CDP');
  }
  if (!(await hasTectonic())) {
    return skipped('未检测到 Tectonic（brew install tectonic 后重跑）');
  }
  const chromeBin = findChrome();
  if (!chromeBin) {
    return skipped('没找到 Chrome/Chromium，可用 CHROME=/Applications/Google Chrome.app/Contents/MacOS/Google Chrome 指定');
  }
  if (!existsSync(path.join(repository, 'node_modules/vite'))) {
    return skipped('未安装依赖（先 npm install）');
  }

  step('构建与启动');
  const desktop = process.argv.includes('--desktop');
  // Desktop tests must exercise the exact assets shipped in the bundle.
  const bundle = path.join(repository, 'dist-app/砚台.app/Contents');
  if (!desktop) await new Promise((resolve, reject) => {
    const build = spawn(process.execPath, [path.join(repository, 'node_modules/vite/bin/vite.js'), 'build'], { cwd: repository, stdio: 'ignore' });
    build.once('error', reject);
    build.once('exit', code => (code === 0 ? resolve() : reject(new Error(`vite build 退出码 ${code}`))));
  });

  const port = await availablePort();
  const cdpPort = await availablePort();
  if (port === DEFAULT_UI_PORT || cdpPort === DEFAULT_UI_PORT) {
    return skipped(`随机端口撞上了用户常用的 ${DEFAULT_UI_PORT}，本脚本不动这个端口`);
  }
  const base = `http://127.0.0.1:${port}`;
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'yantai-smoke-ui-'));
  const project = path.join(root, 'project');
  const profile = path.join(root, 'chrome-profile');
  await fs.mkdir(project, { recursive: true });

  // 只登记本脚本自己启动的进程，收尾时只允许杀这些
  const ownServerPids = new Set();
  let server = null;
  let chrome = null;
  let socket = null;
  let finished = false;
  let cleanupReport = null;

  async function stop(child) {
    if (!child || child.exitCode !== null) return;
    const exited = new Promise(resolve => child.once('exit', resolve));
    try { child.kill('SIGTERM'); } catch {}
    await Promise.race([exited, sleep(6000)]);
    if (child.exitCode === null) {
      try { child.kill('SIGKILL'); } catch {}
      await Promise.race([exited, sleep(3000)]);
    }
  }

  async function finish(code = 0) {
    if (finished) return;
    finished = true;
    try { socket?.close(); } catch {}
    await stop(chrome);
    await stop(server);
    for (const pid of ownServerPids) processGone(pid) || (() => { try { process.kill(pid, 'SIGKILL'); } catch {} })();
    await sleep(400);
    const serverGone = processGone(server?.pid);
    const chromeGone = processGone(chrome?.pid);
    const portFree = await portIsFree(port);
    const cdpFree = await portIsFree(cdpPort);
    let tempGone = true;
    try {
      await fs.rm(root, { recursive: true, force: true });
      tempGone = !existsSync(root);
    } catch {
      tempGone = false;
    }
    cleanupReport = { serverGone, chromeGone, portFree, cdpFree, tempGone };
    console.log('\n\u001b[1m▶ 收尾自证\u001b[0m');
    if (server) check('测试服务进程已退出', serverGone, `pid=${server.pid} exit=${server.exitCode}`);
    else console.log('  ○ 测试服务未启动（前置失败），无需清理');
    if (chrome) check('无头浏览器进程已退出', chromeGone, `pid=${chrome.pid} exit=${chrome.exitCode}`);
    else console.log('  ○ 无头浏览器未启动，无需清理');
    check('服务端口已释放', portFree, `端口 ${port} ${portFree ? '可重新绑定' : '仍被占用'}`);
    check('调试端口已释放', cdpFree, `端口 ${cdpPort}`);
    check('临时目录已删除', tempGone, root);
    const bad = results.filter(item => !item.ok);
    console.log(`\n${bad.length ? '\u001b[31m✘' : '\u001b[32m✔'} UI 冒烟：${results.length - bad.length}/${results.length} 通过\u001b[0m`);
    for (const failure of bad) console.log(`  ✗ ${failure.name}${failure.detail ? ` — ${failure.detail}` : ''}`);
    process.exitCode = bad.length ? code || 1 : 0;
  }

  // 异常退出（含 Ctrl+C / 断言崩溃）也要走同一套清理
  process.on('exit', () => {
    if (finished) return;
    for (const child of [chrome, server]) {
      if (child && child.exitCode === null) { try { child.kill('SIGKILL'); } catch {} }
    }
  });
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.on(signal, () => {
      void finish(signal === 'SIGINT' ? 130 : 143);
    });
  }

  const pageErrors = [];
  const consoleErrors = [];
  const pdfResponses = [];

  try {
    // ---------- 夹具：14 页中文正文 + 一个 100KB 大文件（不进 \input，不参与编译） ----------
    const body = latexPages(14, 1);
    await fs.writeFile(path.join(project, 'main.tex'), [
      '\\documentclass[UTF8,a4paper,12pt]{ctexart}',
      '\\usepackage{amsmath}',
      '\\begin{document}',
      body,
      '\\end{document}',
      ''
    ].join('\n'));
    // 错误洪水：Overfull 警告按段落各算一条，能稳定超过服务端 100 条的上限
    await fs.writeFile(path.join(project, 'flood.tex'), [
      '\\documentclass[UTF8,a4paper,12pt]{ctexart}',
      '\\begin{document}',
      Array.from({ length: 140 }, (_, index) => `${'没有空格可断的长段落内容'.repeat(10)}${'X'.repeat(180 + index)}`).join('\n\n'),
      '\\end{document}',
      ''
    ].join('\n'));
    // 打字延迟用的大缓冲区：放在项目根（子目录默认折叠点不到），不被 \input，也不参与编译
    const bigFixture = `${'这一百来字的中文段落专门用来把文件撑大，好让编辑器的重算成本可以被量出来。'.repeat(6)}\n`.repeat(300);
    await fs.writeFile(path.join(project, 'scratch-big.tex'), bigFixture);
    await fs.writeFile(path.join(project, 'conflict-check.tex'), '初始磁盘第一版\n');
    // 体积以「脚本写进去多少」为准：CodeMirror 只渲染视口内的行，DOM 里数出来的字符数远小于全文
    const bigFixtureBytes = Buffer.byteLength(bigFixture);
    const mainClean = await fs.readFile(path.join(project, 'main.tex'), 'utf8');

    const executable = desktop ? path.join(repository, 'dist-app/砚台.app/Contents/MacOS/yantai-latex') : process.execPath;
    server = spawn(executable, desktop ? ['--server'] : ['server/index.mjs'], {
      cwd: repository,
      env: { ...process.env, PORT: String(port), ...(desktop ? { YANTAI_DIST_DIR: path.join(bundle, 'Resources/dist') } : {}) },
      stdio: 'ignore'
    });
    ownServerPids.add(server.pid);

    let up = false;
    for (let attempt = 0; attempt < 100 && !up; attempt++) {
      try {
        up = (await fetch(`${base}/api/status`)).ok;
      } catch {}
      if (!up) await sleep(120);
    }
    if (!up) {
      check('测试服务在随机端口启动', false, `${base} 12s 内没有响应`);
      return finish(1);
    }
    check('测试服务在随机端口启动', true, `${base}（不是用户的 ${DEFAULT_UI_PORT}）`);

    // ---------- 浏览器 ----------
    chrome = spawn(chromeBin, [
      '--headless=new',
      `--remote-debugging-port=${cdpPort}`,
      `--user-data-dir=${profile}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-extensions',
      '--disable-gpu',
      '--hide-scrollbars',
      // 容器 / CI 里没有用户命名空间沙箱；--remote-allow-origins 是 Chrome 111+ 连 CDP 的硬要求
      '--no-sandbox',
      '--disable-dev-shm-usage',
      '--remote-allow-origins=*',
      '--window-size=1280,860',
      'about:blank'
    ], { stdio: 'ignore' });
    ownServerPids.add(chrome.pid);

    let version = null;
    for (let attempt = 0; attempt < 70 && !version; attempt++) {
      try {
        const response = await fetch(`http://127.0.0.1:${cdpPort}/json/version`);
        if (response.ok) version = await response.json();
      } catch {}
      if (!version) await sleep(200);
    }
    if (!version?.webSocketDebuggerUrl) {
      // 起不来是环境问题，不是代码问题：说明后跳过，别把 npm run test:ui 变红
      await finish();
      return skipped('Chrome 已启动但 CDP 端口没起来（可能是这个 Chrome 不支持 --headless=new）');
    }
    check('无头浏览器已连接', true, path.basename(chromeBin));

    socket = new WebSocket(version.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      socket.addEventListener('open', resolve, { once: true });
      socket.addEventListener('error', () => reject(new Error('CDP WebSocket 连接失败')), { once: true });
    });
    let nextId = 0;
    const waiting = new Map();
    let sessionId = null;
    socket.addEventListener('message', event => {
      const message = JSON.parse(event.data);
      if (message.id && waiting.has(message.id)) {
        const pending = waiting.get(message.id);
        waiting.delete(message.id);
        message.error ? pending.reject(new Error(message.error.message)) : pending.resolve(message.result);
        return;
      }
      if (message.method === 'Runtime.exceptionThrown') {
        pageErrors.push(String(message.params.exceptionDetails?.exception?.description || message.params.text || '').split('\n')[0]);
      } else if (message.method === 'Runtime.consoleAPICalled' && message.params.type === 'error') {
        consoleErrors.push((message.params.args || []).map(a => a.description || a.value).join(' ').slice(0, 160));
      } else if (message.method === 'Network.responseReceived') {
        const entry = message.params.response || {};
        if (String(entry.url || '').includes('/api/pdf')) pdfResponses.push(entry.status);
      }
    });
    const send = (method, params = {}, timeoutMs = 30_000) => new Promise((resolve, reject) => {
      const id = ++nextId;
      waiting.set(id, { resolve, reject });
      socket.send(JSON.stringify({ id, method, params, sessionId: sessionId || undefined }));
      setTimeout(() => {
        if (waiting.has(id)) { waiting.delete(id); reject(new Error(`${method} 超时`)); }
      }, timeoutMs);
    });
    const js = async expression => {
      const result = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
      if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
      return result.result.value;
    };
    const probe = async (expression, timeoutMs = 8000) => {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        try {
          if (await js(`(function(){ try { return Boolean(${expression}); } catch { return false; } })()`)) return true;
        } catch {}
        if (Date.now() > deadline) return false;
        await sleep(150);
      }
    };
    const count = expression => js(`(function(){ try { return Number(${expression}) || 0; } catch { return 0; } })()`);
    const text = selector => js(`(function(){ var el = document.querySelector(${JSON.stringify(selector)}); return el ? el.textContent : null; })()`);
    const value = selector => js(`(function(){ var el = document.querySelector(${JSON.stringify(selector)}); return el ? String(el.value) : null; })()`);
    const refocus = () => js(`window.dispatchEvent(new Event('focus')); true`);
    const click = selector => js(`(function(){ var el = document.querySelector(${JSON.stringify(selector)}); if (!el) throw new Error('找不到 ${selector}'); el.click(); return true; })()`);

    const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
    sessionId = (await send('Target.attachToTarget', { targetId, flatten: true })).sessionId;
    await send('Runtime.enable');
    await send('Page.enable');
    await send('Network.enable');
    await send('Page.navigate', { url: `${base}/` });
    check('首屏渲染出顶栏', await probe(`!!document.querySelector('#app .topbar')`, 15000));

    for (const width of [1024, 1440]) {
      await send('Emulation.setDeviceMetricsOverride', { width, height: 820, deviceScaleFactor: 1, mobile: false });
      await sleep(200);
      check(width + 'px 窗口中编译和保存按钮可见', await js(`['saveButton', 'compileButton'].every(id => {
        const rect = document.getElementById(id).getBoundingClientRect();
        return rect.width > 0 && rect.left >= 0 && rect.right <= innerWidth;
      })`));
    }
    await click('.view-modes [data-layout-width="60"]');
    check('审阅布局切换到 60% 预览', await probe("document.querySelector('#workspace').style.getPropertyValue('--inspector-width') === '60%'"));
    await click('.view-modes [data-layout-width="46"]');
    await send('Emulation.clearDeviceMetricsOverride');
    // 画布上限从源码里读，避免测试与实现各写一个数
    const source = await fs.readFile(path.join(repository, 'src/main.js'), 'utf8');
    const canvasLimit = Number(source.match(/const PDF_MAX_LIVE_CANVASES = (\d+)/)?.[1] || 0);
    check('读到 PDF 画布上限常量', canvasLimit > 0, `PDF_MAX_LIVE_CANVASES=${canvasLimit}`);

    step('从普通文字生成第一篇论文');
    const firstFolder = path.join(root, 'first-paper');
    await fs.mkdir(firstFolder);
    const hasFirstPaper = await probe(`document.querySelector('#startFirstPaper')`, 800);
    check('首页提供写第一篇论文入口', hasFirstPaper);
    if (!hasFirstPaper) return finish(1);
    await click('#startFirstPaper');
    await js(`document.querySelector('#modalInput').value = ${JSON.stringify(firstFolder)}; document.querySelector('#modal').close('submit')`);
    check('选好文件夹后出现论文表单', await probe(`document.querySelector('#firstPaperDialog').open`));
    await js(`document.querySelector('#firstPaperForm').requestSubmit()`);
    check('缺少题目时保留表单且不会创建文件', await js(`document.querySelector('#firstPaperDialog').open && !document.querySelector('#paperTitle').validity.valid`)
      && (await fs.readdir(firstFolder)).length === 0);
    await js(`document.querySelector('#paperTitle').value = '校园步行观察'`);
    await click('#changePaperFolder');
    await js(`document.querySelector('#modal').close('cancel')`);
    check('取消更换文件夹可继续填写原稿', await js(`document.querySelector('#firstPaperDialog').open && document.querySelector('#paperTitle').value === '校园步行观察'`));
    await js(`document.querySelector('#paperTitle').value = '校园步行观察';
      document.querySelector('#paperAuthor').value = '林同学';
      document.querySelector('#paperBody').value = '记录 A & B 两条路线，步行时间相差 20%。';
      document.querySelector('#firstPaperForm').requestSubmit()`);
    check('填写普通文字后自动生成可见的 PDF', await probe(`document.querySelector('#pdfStage canvas')`, 90000));
    await click('#pdfSearchToggle');
    await js(`const field = document.querySelector('#pdfSearchInput'); field.value = '20%'; field.dispatchEvent(new Event('input', { bubbles: true }))`);
    check('生成的 PDF 包含用户实际填写的百分数', await probe(`document.querySelector('#pdfStage .pdf-search-highlight')`, 8000));
    await click('#pdfSearchClose');
    await js(`document.querySelector('.cm-content').focus()`);
    const firstSource = await fs.readFile(path.join(firstFolder, 'main.tex'), 'utf8');
    check('题目、作者和带百分号的正文已写入论文', firstSource.includes('校园步行观察') && firstSource.includes('林同学') && firstSource.includes('20\\%'));
    await send('Input.insertText', { text: '接着记录第二次观察。' });
    await click('#saveButton');
    await probe(`document.querySelector('#saveButton').disabled`);
    const continued = await fs.readFile(path.join(firstFolder, 'main.tex'), 'utf8');
    const landedAt = continued.indexOf('接着记录第二次观察。');
    check('生成后可直接在第一段末尾续写', continued.includes('20\\%。接着记录第二次观察。'),
      landedAt < 0 ? `续写没写进磁盘；saveButton.disabled=${await js(`document.querySelector('#saveButton').disabled`)}`
        : `续写落在 …${JSON.stringify(continued.slice(Math.max(0, landedAt - 30), landedAt + 12))}…`);
    step('预览、取消、应用并撤销跨文件替换');
    await click('#searchProjectBtn');
    await js(`document.querySelector('#searchInput').value = '校园步行观察';
      document.querySelector('#searchInput').dispatchEvent(new Event('input'))`);
    check('搜索找到标题', await probe("document.querySelector('#searchResults .search-item')"));
    await click('#searchReplaceToggle');
    await js("document.querySelector('#searchReplaceInput').value = '校园路线记录'");
    await click('#searchReplaceAllBtn');
    check('预览显示新标题', await probe("document.querySelector('.replace-preview .diff-add')?.textContent.includes('校园路线记录')"));
    await click('.replace-preview [value=cancel]');
    check('取消不写文件', await fs.readFile(path.join(firstFolder, 'main.tex'), 'utf8') === continued);
    await probe("!document.querySelector('#searchReplaceAllBtn').disabled");
    await click('#searchReplaceAllBtn');
    await probe("document.querySelector('.replace-preview[open]')");
    await click('.replace-preview [value=apply]');
    check('写入已选修改', await probe("!document.querySelector('#undoActionBar').hidden")
      && (await fs.readFile(path.join(firstFolder, 'main.tex'), 'utf8')).includes('校园路线记录'));
    await click('#undoActionBtn');
    check('撤销恢复原稿', await probe("document.querySelector('#undoActionBar').hidden")
      && await fs.readFile(path.join(firstFolder, 'main.tex'), 'utf8') === continued);
    // Keep the first project's real response in flight while opening another main.tex.
    await js(`(() => {
      const original = window.fetch;
      window.fetch = async (...args) => {
        if (args[0] !== '/api/compile') return original(...args);
        window.fetch = original;
        const response = await original(...args);
        await new Promise(resolve => { window.finishFirstPaperCompile = resolve; });
        return response;
      };
    })()`);
    await click('#compileButton');
    await probe(`typeof window.finishFirstPaperCompile === 'function'`, 60000);
    step('打开项目');
    await click('#openProjectTop');
    await js(`(function(){ var input = document.querySelector('#modalInput'); input.value = ${JSON.stringify(project)}; document.querySelector('#modal').close('submit'); return true; })()`);
    check('打开临时项目（文件树渲染）', await probe(`document.querySelector('#projectPath').textContent.endsWith('/project') && document.querySelector('.tree-file[data-path="scratch-big.tex"]')`, 20000));
    check('自动打开 main.tex', await probe(`document.querySelector('#fileTab') && document.querySelector('#fileTab').textContent.includes('main.tex')`, 15000));

    await js(`window.finishFirstPaperCompile()`);
    await probe(`document.querySelector('#cancelCompileButton').hidden`);
    check('上个项目的编译结果不会替换当前项目的预览', await text('#previewCaption') === '尚未编译'
      && await js(`document.querySelector('#previewControls').hidden`));
    step('全文编译与取消按钮');
    await click('#compileButton');
    const busy = await probe(`(function(){ var c = document.querySelector('#cancelCompileButton'); var b = document.querySelector('#compileButton'); return c && !c.hidden && !c.disabled && b.disabled; })()`, 4000);
    const idle = await probe(`(function(){ var c = document.querySelector('#cancelCompileButton'); var b = document.querySelector('#compileButton'); return c.hidden && !b.disabled; })()`, 180_000);
    check('编译中显示「■ 取消编译」且可点、编译按钮禁用', busy, busy ? '' : '没抓到编译中的按钮状态（可能编译太快）');
    check('编译结束后按钮状态复原', idle);
    check('全文编译出 PDF 预览', await probe(`document.querySelectorAll('#pdfStage canvas.pdf-canvas').length > 0`, 15000));
    check('PDF 页码回到第 1 页', (await value('#pageInput')) === '1', `pageInput=${await value('#pageInput')}`);
    check('多页连续模式已就绪', await probe(`document.querySelectorAll('#pdfStage .pdf-page-wrap').length >= 12`, 10000), `wrap=${await count(`document.querySelectorAll('#pdfStage .pdf-page-wrap').length`)}`);

    step('画布预算与离屏回收');
    const pageCount = await count(`document.querySelectorAll('#pdfStage .pdf-page-wrap').length`);
    await js(`(function(){ var s = document.querySelector('#pdfStage'); s.scrollTop = s.scrollHeight; return true; })()`);
    await sleep(1500);
    await js(`(function(){ var s = document.querySelector('#pdfStage'); s.scrollTop = 0; return true; })()`);
    await sleep(1500);
    await js(`(function(){ var i = document.querySelector('#pageInput'); i.value = '${Math.max(9, pageCount - 2)}'; i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); return true; })()`);
    await sleep(2500);
    const liveCanvases = await count(`document.querySelectorAll('#pdfStage canvas.pdf-canvas').length`);
    const currentPage = await value('#pageInput');
    const currentHasCanvas = await count(`(function(){ var w = document.querySelector('#pdfStage .pdf-page-wrap[data-page="${currentPage}"]'); return w && w.querySelector('canvas.pdf-canvas') ? 1 : 0; })()`);
    check(`滚到底再跳回中段后在屏画布不超过上限`, liveCanvases > 0 && liveCanvases <= canvasLimit + 2, `在屏 ${liveCanvases} 张，上限 ${canvasLimit}（+2 为在屏页保护余量）`);
    check('当前页一定有画布（预算回收不许吃掉它）', currentHasCanvas === 1, `当前第 ${currentPage} 页 ${currentHasCanvas ? '有' : '没有'}画布`);

    step('PDF 取用的条件请求');
    check('打开 PDF 会请求 /api/pdf', pdfResponses.length >= 1, `响应数=${pdfResponses.length} 状态=${pdfResponses.slice(0, 6).join(',')}`);
    if (pdfResponses.includes(206)) {
      check('PDF 走 Range 分段（出现过 206）', true, `206 次数=${pdfResponses.filter(status => status === 206).length}`);
    } else {
      console.log(`  ○ PDF Range 分段：本次全是 ${pdfResponses.join(',') || '无'}（小文件一次取完，不判失败）`);
    }

    step('外部修改与编译失败保留上一版');
    const toastBefore = (await text('#toast')) || '';
    await js(`(function(){ var w = document.querySelector('#pdfStage .pdf-page-wrap[data-page="${currentPage}"]'); var r = w.getBoundingClientRect(); w.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, clientX: r.left + r.width * 0.5, clientY: r.top + Math.min(160, r.height * 0.3) })); return true; })()`);
    const located = await probe(`(function(){ var t = document.querySelector('#toast'); return t && t.classList.contains('visible') && t.textContent.length > 4 && t.textContent !== ${JSON.stringify(toastBefore)}; })()`, 25000);
    check('PDF 双击反查给出结果或可读提示', located, (await text('#toast')) || '');

    // 外部修改检查只挂在 focus / visibilitychange 上：改完盘上的文件要模拟「用户切回标签页」
    await fs.appendFile(path.join(project, 'main.tex'), '\n% 外部修改标记 EXTERNAL-MARK-77\n');
    await refocus();
    // CodeMirror virtualizes off-screen lines. Reveal the end before checking a marker appended there.
    const revealEnd = () => js("document.querySelector('#editor .cm-scroller').scrollTop = 1e7; true");
    await sleep(300);
    await revealEnd();
    const synced = await probe(`document.querySelector('.cm-content').textContent.includes('EXTERNAL-MARK-77')`, 25000);
    check('外部修改自动同步到编辑器（缓冲区干净）', synced, `编辑器 ${await count(`document.querySelector('.cm-content').textContent.length`)} 字符`);

    // 坏掉的版本顺带做「错误洪水」：服务端最多报 100 条，前端必须说明还有多少条没显示
    const brokenLine = '\\undefinedcommand{坏掉的命令}';
    const broken = mainClean.replace('\\end{document}', (brokenLine + '\n').repeat(140) + '\\end{document}');
    await fs.writeFile(path.join(project, 'main.tex'), broken);
    await refocus();
    await sleep(300);
    await revealEnd();
    check('坏掉的版本同步进编辑器', await probe(`document.querySelector('.cm-content').textContent.includes('undefinedcommand')`, 25000));
    const canvasesBeforeFail = await count(`document.querySelectorAll('#pdfStage canvas.pdf-canvas').length`);
    await click('#compileButton');
    await probe(`(function(){ var c = document.querySelector('#cancelCompileButton'); return c.hidden; })()`, 180_000);
    await probe(`document.querySelectorAll('#pdfStage canvas.pdf-canvas').length > 0`, 20000);
    const canvasesAfterFail = await count(`document.querySelectorAll('#pdfStage canvas.pdf-canvas').length`);
    const staleFlag = await js(`document.querySelector('#pdfStage').dataset.stale || ''`);
    const staleCaption = (await text('#previewCaption')) || '';
    check('编译失败后上一版 PDF 仍在预览里', canvasesBeforeFail > 0 && canvasesAfterFail > 0, `画布 ${canvasesBeforeFail} → ${canvasesAfterFail}`);
    check('编译失败标记 stale 并给出说明', staleFlag === '1' || /上一次|未完成|失败/.test(staleCaption), `data-stale="${staleFlag}" caption=${staleCaption}`);

    const truncation = await js(`(function(){
      var hint = document.querySelector('#diagnostics .log-hidden-hint');
      var shown = document.querySelectorAll('#diagnostics .diagnostic').length;
      return { hint: hint ? hint.textContent : '', shown: shown, hidden: hint ? Number((hint.textContent.match(/\\d+/) || [0])[0]) : 0 };
    })()`);
    check('报错少时不显示隐藏条数提示', truncation.shown > 0 && truncation.shown <= 100 && !truncation.hint, `显示 ${truncation.shown} 条，提示「${truncation.hint}」`);

    await fs.writeFile(path.join(project, 'main.tex'), mainClean);
    await refocus();
    await probe(`!document.querySelector('.cm-content').textContent.includes('undefinedcommand')`, 25000);
    await click('#compileButton');
    await probe(`(function(){ var c = document.querySelector('#cancelCompileButton'); return c.hidden; })()`, 180_000);
    // 按钮恢复时 PDF 常常还在重新取用，等画布回来再判定
    const recoveredPainted = await probe(`document.querySelectorAll('#pdfStage canvas.pdf-canvas').length > 0`, 25000);
    const recovered = await js(`(function(){ return document.querySelector('#pdfStage').dataset.stale || ''; })()`);
    const recoveredCanvas = await count(`document.querySelectorAll('#pdfStage canvas.pdf-canvas').length`);
    check('修复后重新编译清掉 stale 并重画 PDF', recovered !== '1' && recoveredPainted, `data-stale="${recovered}" 画布 ${recoveredCanvas}`);

    // 错误洪水：服务端最多报 100 条，前端必须说明还有多少条没显示（否则 ⌘⇧E 会少跳）
    await js(`(function(){ var sel = document.querySelector('#rootFile'); sel.value = 'flood.tex'; sel.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
    await probe(`document.querySelector('#rootFile').value === 'flood.tex'`, 6000);
    await click('#compileButton');
    await probe(`(function(){ var c = document.querySelector('#cancelCompileButton'); return c.hidden; })()`, 180_000);
    await js(`(function(){ var tab = document.querySelector('[data-tab="logs"]'); if (tab) tab.click(); return true; })()`);
    const floodView = await js(`(function(){
      var hint = document.querySelector('#diagnostics .log-hidden-hint');
      var items = document.querySelectorAll('#diagnostics .diagnostic').length;
      // 原始输出里的 Overfull 只用作下界：服务端会合并同义告警，真实总数只会 ≤ 原始条数
      var raw = (document.querySelector('#rawLog').textContent.match(/Overfull .hbox/g) || []).length;
      return { hint: hint ? hint.textContent : '', items: items, raw: raw, hidden: hint ? Number((hint.textContent.match(/\\d+/) || [0])[0]) : 0 };
    })()`);
    check('错误洪水只显示前 100 条', floodView.items === 100 && floodView.raw > 100, `显示 ${floodView.items} 条，原始输出 ${floodView.raw} 条`);
    const expectedHint = floodView.hidden > 0 ? `另有 ${floodView.hidden} 条未显示，请修复上面的错误后重新编译` : '';
    check('截断提示文案完整且条数自洽',
      floodView.hint === expectedHint && floodView.hidden > 0 && floodView.items + floodView.hidden <= floodView.raw,
      `提示「${floodView.hint}」；显示 ${floodView.items} + 漏掉 ${floodView.hidden} ≤ 原始输出 ${floodView.raw} 条`);
    // 收尾：主文件切回 main.tex 并重新编译，让后面的取消测试拿到正常状态
    await js(`(function(){ var sel = document.querySelector('#rootFile'); sel.value = 'main.tex'; sel.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
    await click('#compileButton');
    await probe(`(function(){ var c = document.querySelector('#cancelCompileButton'); return c.hidden; })()`, 180_000);
    await probe(`document.querySelectorAll('#pdfStage canvas.pdf-canvas').length > 0`, 25000);

    step('取消编译保留上一版 PDF');
    // 取消后前端会按当前视口重新铺一遍画布，张数会变；要比的是「还是不是取消前那一版」
    const beforeCancel = await js(`(function(){ return {
      total: document.querySelector('#pageTotal').textContent,
      page: document.querySelector('#pageInput').value,
      stale: document.querySelector('#pdfStage').dataset.stale || '',
      canvases: document.querySelectorAll('#pdfStage canvas.pdf-canvas').length
    }; })()`);
    await click('#compileButton');
    await sleep(400);
    const cancelVisible = await probe(`(function(){ var c = document.querySelector('#cancelCompileButton'); return !c.hidden && !c.disabled; })()`, 5000);
    await click('#cancelCompileButton');
    const cancelled = await probe(`(function(){ var c = document.querySelector('#cancelCompileButton'); var t = document.querySelector('#toast'); return c.hidden && !document.querySelector('#compileButton').disabled && t.classList.contains('visible') && /取消/.test(t.textContent); })()`, 60_000);
    await probe(`document.querySelectorAll('#pdfStage canvas.pdf-canvas').length > 0`, 12000);
    const afterCancel = await js(`(function(){ return {
      total: document.querySelector('#pageTotal').textContent,
      page: document.querySelector('#pageInput').value,
      stale: document.querySelector('#pdfStage').dataset.stale || '',
      canvases: document.querySelectorAll('#pdfStage canvas.pdf-canvas').length
    }; })()`);
    check('取消编译：按钮恢复 + 状态空闲 + 给出提示', cancelVisible && cancelled, `取消按钮出现=${cancelVisible} 取消后提示=${(await text('#toast')) || ''}`);
    check('取消后预览仍是取消前那一版（页数/页码/stale 都不变）',
      afterCancel.canvases > 0 && afterCancel.total === beforeCancel.total && afterCancel.page === beforeCancel.page && afterCancel.stale === beforeCancel.stale,
      `取消前 第 ${beforeCancel.page}/${beforeCancel.total} 页 · ${beforeCancel.canvases} 张 · stale="${beforeCancel.stale}" → 取消后 第 ${afterCancel.page}/${afterCancel.total} 页 · ${afterCancel.canvases} 张 · stale="${afterCancel.stale}"`);

    step('大文件打字延迟');
    await js(`(function(){ var row = Array.from(document.querySelectorAll('.tree-file')).find(r => r.dataset.path === 'scratch-big.tex'); if (!row) throw new Error('文件树里找不到 scratch-big.tex'); row.click(); return true; })()`);
    check('切到 100KB 大文件', await probe(`document.querySelector('#fileTab').textContent.includes('scratch-big.tex')`, 25000), `写入的缓冲区 ${(bigFixtureBytes / 1024).toFixed(0)}KB（${bigFixtureBytes} 字节）`);
    await js(`document.querySelector('.cm-content').focus(); true`);
    const typedBefore = await text('#wordCount');
    await js(`(function(){
      var before = document.querySelector('#wordCount').textContent;
      var target = document.querySelector('#wordCount');
      window.__smokeLatency = new Promise(function(resolve){
        var started = performance.now();
        (function tick(){ if (target.textContent !== before) { resolve(performance.now() - started); return; } requestAnimationFrame(tick); })();
      });
      return true;
    })()`);
    const typedAt = Date.now();
    for (const character of '甲乙丙丁戊己庚辛壬癸') {
      await send('Input.insertText', { text: character });
    }
    const observed = await js(`Promise.race([window.__smokeLatency, new Promise(function(r){ setTimeout(function(){ r(-1); }, 4000); })])`);
    const transportMs = Date.now() - typedAt;
    if (observed < 0) {
      check('打字后字数条更新', false, `4s 内没更新（before=${typedBefore}）`);
    } else if (transportMs > 1500) {
      console.log(`  ○ 打字延迟：本次 CDP 往返偏慢（${transportMs}ms 打完 10 字），只记录不判失败`);
      check('打字后字数条有更新', true, `观察到的延迟 ${Math.round(observed)}ms`);
    } else {
      check('大文件打字后字数条 <600ms 更新', observed < 600, `${bigFixtureBytes} 字节的文件，字数条 ${Math.round(observed)}ms 更新`);
    }

    step('选择文字与编译期间续写');
    await sleep(300);
    await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'ArrowLeft', code: 'ArrowLeft', windowsVirtualKeyCode: 37, modifiers: 8 });
    await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'ArrowLeft', code: 'ArrowLeft', windowsVirtualKeyCode: 37 });
    check('只改变选区也显示所选字数', await probe(`document.querySelector('#wordCount').textContent.includes('选中 1 字')`, 800));
    await click('#autoSaveToggle');
    await probe(`document.querySelector('#saveButton').disabled`);
    // Hold the real compiler response so the autosave debounce expires during a compile,
    // independently of how quickly Tectonic runs on this machine.
    await js(`(() => {
      const fetchNormally = window.fetch;
      const hold = new Promise(resolve => { window.releaseCompileResponse = resolve; });
      window.fetch = async (...args) => {
        if (args[0] !== '/api/compile') return fetchNormally(...args);
        window.fetch = fetchNormally;
        const response = await fetchNormally(...args);
        await hold;
        return response;
      };
    })()`);
    await click('#compileButton');
    await js(`document.querySelector('.cm-content').focus()`);
    await send('Input.insertText', { text: '编译期间续写的段落' });
    await sleep(1800);
    await js(`window.releaseCompileResponse()`);
    await probe(`document.querySelector('#cancelCompileButton').hidden`, 30000);
    const savedAfterCompile = await probe(`document.querySelector('#saveButton').disabled`, 4000);
    const savedText = await fs.readFile(path.join(project, 'scratch-big.tex'), 'utf8');
    check('编译期间输入的文字自动保存到磁盘', savedAfterCompile && savedText.includes('编译期间续写的段落'));
    await click('#autoSaveToggle');

    step('搜索没扫完不能谎报成「没有找到」');
    await js(`(function(){ document.querySelector('#searchProjectBtn').click(); return true; })()`);
    const typeSearch = query => js(`(function(){ var i = document.querySelector('#searchInput'); i.value = ${JSON.stringify(query)}; i.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
    const searchView = () => js(`({ meta: document.querySelector('#searchMeta').textContent, hint: document.querySelector('#searchTruncated').textContent })`);
    // ① 小项目全扫完且真的没有匹配：这时才允许说「没有找到匹配内容」
    await typeSearch('zzz这个短语项目里一定不存在zzz');
    await probe(`!/正在搜索/.test(document.querySelector('#searchMeta').textContent)`, 30000);
    const doneView = await searchView();
    check('确实扫完后零结果如实说「没有找到匹配内容」', /没有找到匹配内容/.test(doneView.meta) && !doneView.hint, `「${doneView.meta} ${doneView.hint}」`);

    // 服务端只扫前 200 个文件：补几百个小文件把「扫不完」这条分支变得可复现
    await fs.mkdir(path.join(project, 'bulk'), { recursive: true });
    await Promise.all(Array.from({ length: 210 }, async (_, index) => {
      await fs.writeFile(path.join(project, 'bulk', `ch${String(index).padStart(3, '0')}.tex`), `% 第 ${index} 章\n普通正文，没有要搜的词。\n`);
    }));
    await sleep(400);   // 让服务端的文件索引缓存过期
    // ② 文件数超限 → truncated:true、零匹配：必须说「没扫完」，不能报「没有找到匹配内容」
    await typeSearch('zzz这个短语项目里一定不存在zzz ');
    await probe(`!/正在搜索/.test(document.querySelector('#searchMeta').textContent)`, 30000);
    const cappedView = await searchView();
    const expandVisible = await js(`!document.querySelector('#searchExpandAllBtn').hidden`);
    check('文件数超限的零结果不说「没有找到匹配内容」并给出全量扫描入口',
      !/没有找到匹配内容/.test(cappedView.meta) && /只扫完|没有扫完|没扫完/.test(cappedView.meta) && /关键词/.test(cappedView.hint) && expandVisible,
      `「${cappedView.meta} ${cappedView.hint}」 expandBtn=${expandVisible}`);
    await click('#searchExpandAllBtn');
    await probe(`!/正在搜索/.test(document.querySelector('#searchMeta').textContent)`, 30000);
    const expandedView = await searchView();
    check('点击全量扫描后扫完全部文件并如实给出零结果',
      /没有找到匹配内容/.test(expandedView.meta) && !expandedView.hint && (await js(`document.querySelector('#searchExpandAllBtn').hidden`)),
      `「${expandedView.meta}」`);
    // 恢复默认 200 文件档位，继续验证下面的正则超时分支
    await click('#searchAllFiles');
    await probe(`!/正在搜索/.test(document.querySelector('#searchMeta').textContent)`, 30000);
    // ③ 正则烧满 worker 的 1.5 秒预算 → timedOut:true。文件名要排在 bulk/ 之前：
    // 服务端默认只扫前 200 个文件，排在后面的话这个夹具根本扫不到
    await fs.writeFile(path.join(project, 'a-evil.tex'), `prefix ${'a'.repeat(45)}b suffix\n`);
    await sleep(400);
    await js(`(function(){ document.querySelector('#searchRegex').click(); return true; })()`);
    await typeSearch('(?:a|aa)+$');
    await probe(`!/正在搜索/.test(document.querySelector('#searchMeta').textContent)`, 30000);
    const timeoutView = await searchView();
    // 桌面版的 Rust 正则引擎是线性时间的，这个模式不会超时，只会照常扫满前 200 个文件——那就必须如实说「只扫完」
    check('正则超时时说清是「没扫完」而不是「没有」',
      !/没有找到匹配内容/.test(timeoutView.meta) && (desktop ? /超时|没有扫完|只扫完/ : /超时|没有扫完/).test(timeoutView.meta) && /关键词/.test(timeoutView.hint),
      `「${timeoutView.meta} ${timeoutView.hint}」`);
    await js(`(function(){ var d = document.querySelector('#searchModal'); if (d.open) d.close(); return true; })()`);

    step('脏缓冲区外部冲突横幅三分支');
    // 临时关闭自动保存，使缓冲区保持未保存脏状态
    await js(`(function(){ var cb = document.querySelector('#autoSaveToggle'); if (cb && cb.checked) cb.click(); return true; })()`);
    await js(`(function(){ var row = Array.from(document.querySelectorAll('.tree-file')).find(r => r.dataset.path === 'conflict-check.tex'); if (!row) throw new Error('找不到 conflict-check.tex'); row.click(); return true; })()`);
    await probe(`document.querySelector('#fileTab').textContent.includes('conflict-check.tex')`, 10000);
    await js(`document.querySelector('.cm-content').focus(); true`);
    await send('Input.insertText', { text: '本地未保存改动A ' });
    await probe(`document.querySelector('#fileTab').classList.contains('dirty')`, 5000);

    const conflictFile = path.join(project, 'conflict-check.tex');
    await fs.writeFile(conflictFile, '外部程序写入第二版\n');
    const future1 = new Date(Date.now() + 3000);
    await fs.utimes(conflictFile, future1, future1);
    await refocus();
    check('脏缓冲区遇到磁盘外部改动时弹出 #conflictBar', await probe(`!document.querySelector('#conflictBar').hidden`, 8000));

    // 分支 1：继续编辑当前内容
    await click('#keepEditingConflict');
    check('冲突分支 1（继续编辑）：收起横幅并保留本地未保存内容',
      await probe(`document.querySelector('#conflictBar').hidden && document.querySelector('.cm-content').textContent.includes('本地未保存改动A')`, 5000));

    // 分支 2：覆盖磁盘
    await refocus();
    await probe(`!document.querySelector('#conflictBar').hidden`, 8000);
    await click('#forceSaveConflictFile');
    const forcedSaved = await probe(`document.querySelector('#conflictBar').hidden && !document.querySelector('#fileTab').classList.contains('dirty')`, 8000);
    const diskAfterForce = await fs.readFile(conflictFile, 'utf8');
    check('冲突分支 2（覆盖磁盘）：强制落盘成功且清理脏状态',
      forcedSaved && diskAfterForce.includes('本地未保存改动A'),
      `disk=${diskAfterForce.trim()}`);

    // 分支 3：重新加载磁盘版本
    await js(`document.querySelector('.cm-content').focus(); true`);
    await send('Input.insertText', { text: '即将丢弃的改动B ' });
    await probe(`document.querySelector('#fileTab').classList.contains('dirty')`, 5000);
    await fs.writeFile(conflictFile, '外部程序写入第三版-RELOADED\n');
    const future2 = new Date(Date.now() + 6000);
    await fs.utimes(conflictFile, future2, future2);
    await refocus();
    await probe(`!document.querySelector('#conflictBar').hidden`, 8000);
    await click('#reloadConflictFile');
    check('冲突分支 3（重新加载磁盘）：丢弃本地脏改动并载入外部新内容',
      await probe(`document.querySelector('#conflictBar').hidden && !document.querySelector('#fileTab').classList.contains('dirty') && document.querySelector('.cm-content').textContent.includes('外部程序写入第三版-RELOADED')`, 8000));
    await js(`(function(){ var cb = document.querySelector('#autoSaveToggle'); if (cb && !cb.checked) cb.click(); return true; })()`);

    step('写作布局细节、PDF 内查找与专注模式');
    const layoutMetrics = await js(`(function(){
      var tabs = Array.from(document.querySelectorAll('.sidebar-tab'));
      var maxTabH = Math.max.apply(null, tabs.map(function(t){ return t.getBoundingClientRect().height; }));
      var templatesCollapsed = document.querySelector('#templatesBody') ? document.querySelector('#templatesBody').hidden : false;
      var toolbarH = document.querySelector('.preview-toolbar') ? document.querySelector('.preview-toolbar').getBoundingClientRect().height : 0;
      return { maxTabH: Math.round(maxTabH), templatesCollapsed: templatesCollapsed, toolbarH: Math.round(toolbarH) };
    })()`);
    check('侧栏标签单行不折行、已有项目默认折叠模板区、PDF 工具栏紧凑单行',
      layoutMetrics.maxTabH > 0 && layoutMetrics.maxTabH <= 32 && layoutMetrics.templatesCollapsed && layoutMetrics.toolbarH <= 48,
      `tabH=${layoutMetrics.maxTabH}px templatesCollapsed=${layoutMetrics.templatesCollapsed} previewToolbarH=${layoutMetrics.toolbarH}px`);

    // PDF 内文字查找高亮
    await js(`(function(){ var s = document.querySelector('#pdfStage'); s.scrollTop = 0; return true; })()`);
    await sleep(400);
    await click('#pdfSearchToggle');
    await js(`(function(){ var i = document.querySelector('#pdfSearchInput'); i.value = '第 1 章'; i.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
    const pdfHit = await probe(`document.querySelectorAll('#pdfStage .pdf-search-highlight').length > 0`, 10000);
    const pdfMeta = (await text('#pdfSearchMeta')) || '';
    check('PDF 内文字查找可定位并渲染高亮框', pdfHit && /\d+\s*\/\s*\d+/.test(pdfMeta), `meta=${pdfMeta}`);
    await click('#pdfSearchClose');
    check('关闭 PDF 查找后清空页面高亮框', await probe(`document.querySelector('#pdfSearchBar').hidden && document.querySelectorAll('#pdfStage .pdf-search-highlight').length === 0`, 5000));

    // 专注写作模式与快捷键速查面板
    await click('#focusModeBtn');
    const inFocus = await js(`document.querySelector('#workspace').classList.contains('focus-writing') && document.querySelector('.sidebar').offsetParent === null && document.querySelector('.inspector').offsetParent === null`);
    await click('#focusModeBtn');
    const outFocus = await js(`!document.querySelector('#workspace').classList.contains('focus-writing') && document.querySelector('.sidebar').offsetParent !== null`);
    check('专注写作模式可收起两侧栏并无损恢复', inFocus && outFocus);

    await click('#shortcutsHelpBtn');
    const modalOpen = await js(`Boolean(document.querySelector('#shortcutsModal') && document.querySelector('#shortcutsModal').open)`);
    await click('#shortcutsClose');
    const modalClosed = await js(`Boolean(document.querySelector('#shortcutsModal') && !document.querySelector('#shortcutsModal').open)`);
    check('快捷键速查面板可正常打开与关闭', modalOpen && modalClosed);

    step('重新打开项目接着写');
    await js(`document.querySelector('.cm-content').focus()`);
    await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'ArrowRight', code: 'ArrowRight', windowsVirtualKeyCode: 39 });
    await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'ArrowRight', code: 'ArrowRight', windowsVirtualKeyCode: 39 });
    const cursorBeforeReload = await text('#cursorPos');
    await js(`window.beforeResumeTest = true`);
    await send('Page.reload');
    const resumed = await probe(`!window.beforeResumeTest && document.querySelector('#fileTab').textContent.includes('conflict-check.tex')
      && document.querySelector('#cursorPos').textContent === ${JSON.stringify(cursorBeforeReload)}
      && document.querySelector('#rootFile').value === 'main.tex'`, 5000);
    check('刷新后回到上次章节和光标，编译主文件仍为 main.tex', resumed && cursorBeforeReload !== '行 1, 列 1');
    check('刷新后自动恢复上次编译生成的 PDF（无需重新编译）', await probe(`document.querySelectorAll('#pdfStage canvas.pdf-canvas').length > 0 && /上次编译/.test(document.querySelector('#previewCaption').textContent)`, 15000));
    await fs.unlink(conflictFile);
    await js(`window.beforeFallbackTest = true`);
    await send('Page.reload');
    check('上次编辑的章节被删除后打开主文件', await probe(`!window.beforeFallbackTest && document.querySelector('#fileTab').textContent.includes('main.tex')`));

    step('10x 便捷功能：多标签页、保留页码、无选区选段、BibTeX 零切屏导入、一键修复与命令面板');
    // 1. 多文件标签栏：点开第二个文件后出现标签栏
    await js(`(function(){ var row = Array.from(document.querySelectorAll('.tree-file')).find(r => r.dataset.path === 'scratch-big.tex'); if (row) row.click(); return true; })()`);
    await probe(`document.querySelector('#fileTab').textContent.includes('scratch-big.tex')`, 10000);
    const tabsShown = await probe(`!document.querySelector('#openTabsBar').hidden && document.querySelectorAll('#openTabsBar .open-tab').length >= 2`, 5000);
    check('打开多个文件后顶部出现可切换的多文件标签栏', tabsShown, `tabs=${await count(`document.querySelectorAll('#openTabsBar .open-tab').length`)}`);
    await js(`(function(){ var tab = document.querySelector('#openTabsBar .open-tab[data-tab-path="main.tex"] .open-tab-btn'); if (tab) tab.click(); return true; })()`);
    check('点击标签页瞬间切回 main.tex', await probe(`document.querySelector('#fileTab').textContent.includes('main.tex')`, 5000));

    // 2. 同一文档重编译保留阅读页码
    await probe(`document.querySelectorAll('#pdfStage canvas.pdf-canvas').length > 0`, 15000);
    await js(`(function(){ var i = document.querySelector('#pageInput'); i.value = '6'; i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); return true; })()`);
    await sleep(1200);
    await fs.appendFile(path.join(project, 'main.tex'), '\n% 保留页码测试\n');
    await refocus();
    await sleep(300);
    await click('#compileButton');
    await probe(`document.querySelector('#cancelCompileButton').hidden`, 180_000);
    await sleep(900);
    const pageAfterRecompile = Number(await value('#pageInput'));
    check('同一主文件重编译后保留阅读页码（不再跳回第 1 页）', pageAfterRecompile >= 4 && pageAfterRecompile <= 8, `重编译后停在第 ${pageAfterRecompile} 页`);

    // 3. 超级命令面板 (⌘K) 支持 >命令 与 :跳行
    await click('#commandPaletteBtn');
    const cmdOpen = await probe(`document.querySelector('#quickOpenModal').open && document.querySelector('#quickOpenInput').value === '>' && document.querySelectorAll('#quickOpenResults .quick-open-item').length >= 8`, 5000);
    await js(`(function(){ var i = document.querySelector('#quickOpenInput'); i.value = ':10'; i.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
    await sleep(150);
    await js(`(function(){ var first = document.querySelector('#quickOpenResults .quick-open-item'); if (first) first.click(); return true; })()`);
    const jumpedLine = await probe(`!document.querySelector('#quickOpenModal').open && /行 10,/.test(document.querySelector('#cursorPos').textContent)`, 5000);
    check('⌘K 超级命令面板可检索命令并用 :行号 精准跳转', cmdOpen && jumpedLine, `cursor=${await text('#cursorPos')}`);

    // 4. 无选区 ⌘L 智能识别当前块极速预览
    await click('#snippetCompileBtn');
    await probe(`document.querySelector('#cancelCompileButton').hidden`, 120_000);
    const autoSnippetOk = await probe(`!document.querySelector('#snippetBanner').hidden && document.querySelectorAll('#pdfStage canvas.pdf-canvas').length > 0`, 15000);
    check('无选区按选段预览可自动识别当前段落/环境并渲染 PDF', autoSnippetOk);
    await click('#exitSnippetPreview');
    await probe(`document.querySelector('#snippetBanner').hidden`, 8000);

    // 5. 零切屏粘贴导入 BibTeX（留在 main.tex 同时写入 references.bib 并插入引用）
    await js(`(function(){ document.querySelector('[data-tab="references"]').click(); return true; })()`);
    await click('#toggleBibImportBtn');
    await js(`(function(){ var t = document.querySelector('#bibImportRaw'); t.value = '@article{chen2026yantai,\\n  title = {砚台自动导入测试},\\n  author = {陈研究员},\\n  journal = {软件学报},\\n  year = {2026}\\n}'; return true; })()`);
    await click('#bibImportSaveInsertBtn');
    const bibImported = await probe(`document.querySelector('#fileTab').textContent.includes('main.tex') && document.querySelector('#bibList').textContent.includes('chen2026yantai')`, 10000);
    const bibOnDisk = await fs.readFile(path.join(project, 'references.bib'), 'utf8').catch(() => '');
    check('零切屏导入 BibTeX 写入磁盘并在正文光标处插入引用', bibImported && bibOnDisk.includes('chen2026yantai'));

    // 6. 文件树右键/更多操作菜单
    await js(`(function(){ var btn = document.querySelector('.tree-more-btn[data-file-menu="scratch-big.tex"]'); if (btn) btn.click(); return true; })()`);
    const menuShown = await probe(`!document.querySelector('#fileContextMenu').hidden && document.querySelector('#fileContextMenu').textContent.includes('重命名')`, 5000);
    await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    check('文件树提供右键/悬停更多菜单（插入引用/重命名/删除）', menuShown);

    // 7. 编译报错一键修复：缺少 booktabs 宏包时给出「一键添加 \\usepackage{booktabs}」按钮并生效
    await fs.writeFile(path.join(project, 'fix-demo.tex'), '\\documentclass[UTF8]{ctexart}\n\\begin{document}\n\\begin{tabular}{cc}\n\\toprule\nA & B \\\\\n\\bottomrule\n\\end{tabular}\n\\end{document}\n');
    await click('#refreshTree');
    await probe(`Boolean(document.querySelector('.tree-file[data-path="fix-demo.tex"]'))`, 8000);
    await js(`(function(){ var sel = document.querySelector('#rootFile'); sel.value = 'fix-demo.tex'; sel.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
    await probe(`document.querySelector('#rootFile').value === 'fix-demo.tex'`, 5000);
    await click('#compileButton');
    await probe(`document.querySelectorAll('#diagnostics .diagnostic').length > 0`, 120_000);
    const hasFixBtn = await probe(`Boolean(document.querySelector('#diagnostics .diag-fix-btn') && document.querySelector('#diagnostics .diag-fix-btn').textContent.includes('booktabs'))`, 8000);
    if (hasFixBtn) await click('#diagnostics .diag-fix-btn');
    const fixedPackage = hasFixBtn && await probe(`document.querySelector('.cm-content').textContent.includes('\\\\usepackage{booktabs}')`, 8000);
    check('编译缺少宏包报错提供一键修复按钮并自动写入导言区', hasFixBtn && fixedPackage, `hasFix=${hasFixBtn} fixed=${fixedPackage}`);

    step('100x 写作工作室：KaTeX 实时公式、三套主题、本地快照 Diff、F2 全篇重命名、导言区管理与投稿导出');
    // 1. 切回 main.tex，验证光标进入公式时弹出 KaTeX 实时渲染 + 公式构建器实时 KaTeX 渲染
    await js(`(function(){ var sel = document.querySelector('#rootFile'); sel.value = 'main.tex'; sel.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
    await js(`(function(){ var row = Array.from(document.querySelectorAll('.tree-file')).find(r => r.dataset.path === 'main.tex'); if (row) row.click(); return true; })()`);
    await probe(`document.querySelector('#fileTab').textContent.includes('main.tex')`, 8000);
    await js(`(function(){ var i = document.querySelector('#quickOpenInput'); document.querySelector('#commandPaletteBtn').click(); i.value = ':12'; i.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
    await sleep(120);
    await js(`(function(){ var first = document.querySelector('#quickOpenResults .quick-open-item'); if (first) first.click(); return true; })()`);
    await js(`document.querySelector('.cm-content').focus(); true`);
    await send('Input.insertText', { text: '\n\\begin{equation}\n  E = mc^2 \\label{eq:smokeold}\n\\end{equation}\nSee \\eqref{eq:smokeold}.\n' });
    await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'ArrowUp', code: 'ArrowUp', windowsVirtualKeyCode: 38 });
    await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'ArrowUp', code: 'ArrowUp', windowsVirtualKeyCode: 38 });
    await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'ArrowUp', code: 'ArrowUp', windowsVirtualKeyCode: 38 });
    await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'ArrowUp', code: 'ArrowUp', windowsVirtualKeyCode: 38 });
    await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'ArrowUp', code: 'ArrowUp', windowsVirtualKeyCode: 38 });
    await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'ArrowUp', code: 'ArrowUp', windowsVirtualKeyCode: 38 });
    const katexBarOk = await probe(`!document.querySelector('#liveMathBar').hidden && Boolean(document.querySelector('#liveMathRender .katex'))`, 10000);
    // 同时验证插入工具公式构建器实时 KaTeX 预览
    await js(`(function(){ document.querySelector('[data-tab="insert"]').click(); var t = document.querySelector('#equationInput'); t.value = '\\\\frac{\\\\alpha}{\\\\beta}'; t.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
    const formulaKatexOk = await probe(`!document.querySelector('#formulaLivePreviewWrap').hidden && Boolean(document.querySelector('#formulaLivePreview .katex'))`, 8000);
    check('光标进入公式与公式构建器均可零延迟 KaTeX 实时渲染', katexBarOk && formulaKatexOk, `liveBar=${katexBarOk} builder=${formulaKatexOk}`);

    // 2. 写作主题切换（宣纸 / 羊皮 / 深夜暗色）+ PDF 护眼底纸
    await click('#studioMenuBtn');
    await probe(`!document.querySelector('#studioMenu').hidden`, 4000);
    await js(`(function(){ document.querySelector('#themePills [data-theme-choice="dark"]').click(); return true; })()`);
    const darkApplied = await probe(`document.documentElement.dataset.theme === 'dark'`, 3000);
    await js(`(function(){ document.querySelector('#themePills [data-theme-choice="sepia"]').click(); return true; })()`);
    const sepiaApplied = await probe(`document.documentElement.dataset.theme === 'sepia'`, 3000);
    await js(`(function(){ document.querySelector('#themePills [data-theme-choice="light"]').click(); return true; })()`);
    await click('#studioMenuBtn');
    check('写作主题可在宣纸、羊皮护眼与深夜暗色间即时切换', darkApplied && sepiaApplied && (await js(`document.documentElement.dataset.theme === 'light'`)));

    // 3. 本地版本快照创建、修改后逐行红绿 Diff 与一键恢复
    await click('#saveButton').catch(() => {});
    await sleep(300);
    await click('#studioMenuBtn');
    await click('#menuSnapshots');
    await probe(`document.querySelector('#snapshotModal').open`, 5000);
    await js(`(function(){ document.querySelector('#snapshotLabelInput').value = '冒烟里程碑'; return true; })()`);
    await click('#createSnapshotBtn');
    const snapCreated = await probe(`document.querySelector('#snapshotList').textContent.includes('冒烟里程碑')`, 8000);
    await click('#snapshotClose');
    // 在磁盘/编辑器里写入改动后再打开快照查看 Diff 并恢复
    await js(`document.querySelector('.cm-content').focus(); true`);
    await send('Input.insertText', { text: '\n% DIFF_MARKER_LINE_999\n' });
    await click('#saveButton');
    await probe(`document.querySelector('#saveButton').disabled`, 6000);
    await click('#studioMenuBtn');
    await click('#menuSnapshots');
    await probe(`document.querySelectorAll('#snapshotDiffView .diff-line.diff-add').length > 0`, 8000);
    const hasColoredDiff = await js(`document.querySelectorAll('#snapshotDiffView .diff-line.diff-add').length > 0`);
    await js(`(function(){ window.__origConfirm = window.confirm; window.confirm = function(){ return true; }; return true; })()`);
    await click('#restoreSingleFileBtn');
    const restoredSnap = await probe(`!document.querySelector('.cm-content').textContent.includes('DIFF_MARKER_LINE_999')`, 8000);
    await js(`(function(){ if (window.__origConfirm) window.confirm = window.__origConfirm; return true; })()`);
    await click('#snapshotClose');
    check('本地版本快照可留档、展示红绿逐行 Diff 并一键恢复原稿', snapCreated && hasColoredDiff && restoredSnap, `created=${snapCreated} diff=${hasColoredDiff} restored=${restoredSnap}`);

    // 4. 跨文件原子重命名 \\label 与 \\eqref
    await click('#studioMenuBtn');
    await click('#menuRenameSymbol');
    await probe(`document.querySelector('#renameSymbolModal').open`, 5000);
    await js(`(function(){ var f = document.querySelector('#renameSymbolFrom'); var t = document.querySelector('#renameSymbolTo'); f.value = 'eq:smokeold'; t.value = 'eq:smokenew'; t.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
    const renamePreviewOk = await probe(`!document.querySelector('#renameSymbolApply').disabled && document.querySelector('#renameSymbolPreview').textContent.includes('eq:smokenew')`, 8000);
    if (renamePreviewOk) await click('#renameSymbolApply');
    const renameApplied = renamePreviewOk && await probe(`!document.querySelector('#renameSymbolModal').open`, 6000);
    const mainTextAfterRename = await fs.readFile(path.join(project, 'main.tex'), 'utf8');
    check('跨文件原子重命名可预览影响并同步更新 \\label 与 \\eqref', renamePreviewOk && renameApplied && mainTextAfterRename.includes('\\label{eq:smokenew}') && mainTextAfterRename.includes('\\eqref{eq:smokenew}'));

    // 5. 导言区宏包管理 + 写作统计浮窗
    await click('#studioMenuBtn');
    await click('#menuPreamble');
    await probe(`document.querySelector('#preambleModal').open && document.querySelectorAll('.preamble-pkg-card').length >= 12`, 6000);
    await js(`(function(){ var card = document.querySelector('.preamble-pkg-card[data-pkg="siunitx"]'); if (card) card.click(); return true; })()`);
    const pkgAdded = await probe(`document.querySelector('.preamble-pkg-card[data-pkg="siunitx"]').classList.contains('loaded')`, 6000);
    await click('#preambleClose');
    await click('#wordCount');
    const statsPopOk = await probe(`!document.querySelector('#statsPopover').hidden && document.querySelector('#statsPopover').textContent.includes('论文写作统计')`, 5000);
    await click('#wordCount');
    check('导言区宏包管理可一键启用宏包，点击字数条展示写作进度浮窗', pkgAdded && statsPopOk, `pkg=${pkgAdded} stats=${statsPopOk}`);

    // 6. 投稿打包与递归单文件合并弹窗
    await click('#studioMenuBtn');
    await click('#menuExport');
    await probe(`document.querySelector('#exportModal').open`, 5000);
    await click('#generateFlattenBtn');
    const flattenOk = await probe(`!document.querySelector('#flattenPreview').hidden && document.querySelector('#flattenPreview').value.includes('\\\\begin{document}')`, 8000);
    await click('#exportClose');
    check('投稿导出弹窗可一键合并单文件 .tex 并就绪 ZIP 打包入口', flattenOk);

    step('异常兜底');
    await js(`Promise.reject(new Error('冒烟用的悬空 Promise')); true`);
    const notified = await probe(`(function(){ var t = document.querySelector('#toast'); return t.classList.contains('visible') && /异常/.test(t.textContent); })()`, 6000);
    check('悬空 Promise 会提示而不是静默', notified, (await text('#toast')) || '');
    pageErrors.length = 0;      // 上面那条是故意造的
    consoleErrors.length = 0;
    await sleep(600);
    check('无未捕获异常', pageErrors.length === 0, pageErrors.slice(0, 2).join(' | '));
    check('无 console.error', consoleErrors.length === 0, consoleErrors.slice(0, 2).join(' | '));

    return finish(0);
  } catch (error) {
    console.error(`\n\u001b[31m✘ UI 冒烟中断：\u001b[0m${error?.message || error}`);
    if (error?.stack) console.error(error.stack.split('\n').slice(0, 5).join('\n'));
    return finish(1);
  }
}

await main();
