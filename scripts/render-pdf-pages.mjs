/**
 * Render each page of a PDF to PNG via Playwright + pdf.js (browser canvas).
 * Usage: node scripts/render-pdf-pages.mjs <pdf-path> <prefix>
 */
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join, dirname, resolve, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const pdfPath = resolve(process.argv[2] || '');
const prefix = process.argv[3] || 'pdf-page';
const outDir = '/opt/cursor/artifacts';

if (!pdfPath) {
  console.error('Usage: node scripts/render-pdf-pages.mjs <pdf-path> <prefix>');
  process.exit(1);
}

const mime = {
  '.mjs': 'text/javascript',
  '.js': 'text/javascript',
  '.pdf': 'application/pdf',
  '.html': 'text/html',
};

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    let filePath;
    if (url.pathname === '/doc.pdf') filePath = pdfPath;
    else if (url.pathname.startsWith('/nm/')) filePath = join(root, 'node_modules', url.pathname.slice(4));
    else if (url.pathname === '/' || url.pathname === '/index.html') {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(`<!DOCTYPE html>
<html><body style="margin:0;background:#fff">
<canvas id="c"></canvas>
<script type="module">
  import * as pdfjs from '/nm/pdfjs-dist/legacy/build/pdf.mjs';
  pdfjs.GlobalWorkerOptions.workerSrc = '/nm/pdfjs-dist/legacy/build/pdf.worker.mjs';
  const doc = await pdfjs.getDocument({ url: '/doc.pdf', verbosity: 0 }).promise;
  window.__pdfDoc = doc;
  window.__pdfReady = true;
  window.__pdfError = null;
</script>
</body></html>`);
      return;
    } else {
      res.writeHead(404);
      res.end('missing');
      return;
    }
    const data = await readFile(filePath);
    res.writeHead(200, { 'content-type': mime[extname(filePath)] || 'application/octet-stream' });
    res.end(data);
  } catch (error) {
    res.writeHead(500);
    res.end(String(error));
  }
});

await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
const { port } = server.address();
await mkdir(outDir, { recursive: true });

const browser = await chromium.launch({ headless: true });
const page = await browser.newPage({ viewport: { width: 900, height: 1200 } });
page.on('pageerror', (error) => console.error('pageerror', error));
page.on('console', (msg) => {
  if (msg.type() === 'error') console.error('console', msg.text());
});

await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: 'networkidle' });
await page.waitForFunction(() => window.__pdfReady === true || window.__pdfError, null, { timeout: 60000 });
const readyState = await page.evaluate(() => ({ ready: window.__pdfReady, error: window.__pdfError }));
if (!readyState.ready) throw new Error(`PDF failed to load: ${readyState.error}`);

const pageCount = await page.evaluate(async () => window.__pdfDoc.numPages);
const paths = [];

for (let pageNumber = 1; pageNumber <= pageCount; pageNumber += 1) {
  const dataUrl = await page.evaluate(async (num) => {
    const pdfPage = await window.__pdfDoc.getPage(num);
    const viewport = pdfPage.getViewport({ scale: 1.5 });
    const canvas = document.getElementById('c');
    canvas.width = Math.ceil(viewport.width);
    canvas.height = Math.ceil(viewport.height);
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    await pdfPage.render({ canvasContext: ctx, viewport }).promise;
    return canvas.toDataURL('image/png');
  }, pageNumber);

  const file = join(outDir, `${prefix}-page-${pageNumber}.png`);
  const base64 = dataUrl.replace(/^data:image\/png;base64,/, '');
  await writeFile(file, Buffer.from(base64, 'base64'));
  paths.push(file);
}

await browser.close();
server.close();
console.log(JSON.stringify({ pdfPath, pageCount, paths }, null, 2));
