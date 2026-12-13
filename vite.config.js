import { defineConfig } from 'vite';
import { copyPdfAssets } from './scripts/copy-pdfjs-assets.mjs';

export default defineConfig({
  plugins: [{ name: 'pdfjs-assets', apply: 'build', writeBundle: copyPdfAssets }]
});
