import { cp, mkdir, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const source = resolve(process.argv[2] ?? join(root, 'node_modules', 'pdfjs-dist'));
const target = join(root, 'extension', 'vendor');
const project = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
const pdfjs = JSON.parse(await readFile(join(source, 'package.json'), 'utf8'));

if (pdfjs.name !== 'pdfjs-dist' || pdfjs.version !== project.dependencies['pdfjs-dist']) {
  throw new Error(`Ожидается pdfjs-dist ${project.dependencies['pdfjs-dist']}.`);
}

const assets = [
  ['build/pdf.min.mjs', 'build/pdf.mjs'],
  ['build/pdf.worker.min.mjs', 'build/pdf.worker.mjs'],
  ['web/pdf_viewer.css'],
  ['web/images'],
  ['cmaps'],
  ['iccs'],
  ['standard_fonts'],
  ['wasm'],
  ['LICENSE'],
];

await mkdir(join(target, 'build'), { recursive: true });
await mkdir(join(target, 'web'), { recursive: true });
await Promise.all(assets.map(([from, to = from]) =>
  cp(join(source, from), join(target, to), { recursive: true }),
));
console.log(`PDF.js ${pdfjs.version} упакован в extension/vendor.`);
