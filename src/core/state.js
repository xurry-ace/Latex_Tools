export const state = {
  projectRoot: null,
  files: [],
  activeFile: null,
  rootFile: null,
  mtimeMs: null,
  dirty: false,
  compiling: false,
  pdfUrl: null,
  result: null,
  tab: 'preview',
  sidebarMode: 'files',
  sidebarCollapsed: false,
  outlineMode: (() => { try { return localStorage.getItem('yantai:outlineMode') === 'file' ? 'file' : 'project'; } catch { return 'project'; } })(),
  outline: [],
  projectOutline: [],
  wordCounts: {},
  references: [],
  labels: [],
  refQuery: '',
  logFilter: 'all',
  mathCat: 'common',
  treeFilter: '',
  collapsedFolders: new Set(),
  fullCompileBackup: null,
  editorFontSize: (() => {
    try {
      const saved = Number(localStorage.getItem('yantai:fontSize'));
      return saved >= 12 && saved <= 20 ? saved : 14;
    } catch { return 14; }
  })(),
  autoSave: (() => { try { return localStorage.getItem('yantai:autoSave') === '1'; } catch { return false; } })(),
  autoCompile: (() => { try { return localStorage.getItem('yantai:autoCompile') === '1'; } catch { return false; } })(),
  pdfScrollMode: (() => {
    try {
      const saved = localStorage.getItem('yantai:pdfMode');
      return ['continuous', 'single', 'spread'].includes(saved) ? saved : 'continuous';
    } catch { return 'continuous'; }
  })(),
  pdfFitMode: (() => { try { return localStorage.getItem('yantai:pdfFit') === 'page' ? 'page' : 'width'; } catch { return 'width'; } })(),
  theme: (() => {
    try {
      const saved = localStorage.getItem('yantai:theme');
      return ['light', 'sepia', 'dark', 'system'].includes(saved) ? saved : 'light';
    } catch { return 'light'; }
  })(),
  pdfPaperFilter: (() => { try { return localStorage.getItem('yantai:pdfPaperFilter') === '1'; } catch { return false; } })(),
  liveMathEnabled: (() => { try { return localStorage.getItem('yantai:liveMath') !== '0'; } catch { return true; } })(),
  inlineMathCards: (() => { try { return localStorage.getItem('yantai:inlineMathCards') !== '0'; } catch { return true; } })(),
  pdfDirtySinceCompile: false,
  compileHistory: [],
  autoSnapshotOnCompile: (() => { try { return localStorage.getItem('yantai:autoSnapshot') === '1'; } catch { return false; } })(),
  dailyWordGoal: (() => {
    try {
      const n = Number(localStorage.getItem('yantai:wordGoal'));
      return Number.isFinite(n) && n >= 0 ? Math.min(200000, Math.floor(n)) : 0;
    } catch { return 0; }
  })(),
  sessionBaselineWords: null,
  macros: {},
  searchCaseSensitive: false,
  searchRegex: false,
  searchAllFiles: false,
  searchQuery: '',
  focusMode: false,
  templatesExpanded: false,
  outlineFilter: '',
  refFilter: 'all',
  uncitedCount: 0,
  duplicateLabelCount: 0,
  health: { hasBib: false, undefinedCites: [], undefinedRefs: [], missingImages: [], missingInputs: [], todos: [], issueCount: 0 },
  openTabs: [],
  citeCommand: (() => {
    try {
      const saved = localStorage.getItem('yantai:citeCmd');
      return ['cite', 'citep', 'citet', 'parencite', 'textcite'].includes(saved) ? saved : 'cite';
    } catch { return 'cite'; }
  })(),
  autoSyncPdf: (() => { try { return localStorage.getItem('yantai:autoSyncPdf') === '1'; } catch { return false; } })(),
  tableAutoEscape: true,
  editingTableRange: null,
  pdfFingerprint: null,
  compileToken: null,
  pdfStale: false
};
