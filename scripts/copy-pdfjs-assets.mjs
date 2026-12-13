import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const srcBase = path.join(root, 'node_modules', 'pdfjs-dist');
const dstBase = path.join(root, 'dist', 'pdfjs');

export function copyPdfAssets() {
  for (const dir of ['cmaps', 'standard_fonts', 'wasm']) {
    fs.cpSync(path.join(srcBase, dir), path.join(dstBase, dir), { recursive: true });
  }
}
