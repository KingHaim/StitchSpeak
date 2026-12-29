/**
 * Generates before/after sample PDFs for the PDF layout fix.
 * PNG page renders: node scripts/render-pdf-pages.mjs <pdf> <prefix>
 * Usage: npx tsx scripts/generate-pdf-layout-artifacts.ts [before|after]
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { JSDOM } from 'jsdom';
import { setNotoSansAssetLoaderForTests } from '../services/pdfFonts';
import { buildPatternPdfBytes, countPdfPages } from '../services/pdfExport';

const label = process.argv[2] === 'before' ? 'before' : 'after';
const outDir = '/opt/cursor/artifacts';

/** Minimal 1×1 JPEG (red) used as a seed; dimensions come from HTML attrs. */
const TINY_JPEG_BASE64 =
  '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAABAAEDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAn/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFQEBAQAAAAAAAAAAAAAAAAAAAAX/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIRAxEAPwCwAA8A/9k=';

function solidJpegDataUrl(width: number, height: number, r: number, g: number, b: number): string {
  // Embed dimension + colour hints in a data-URL wrapper around a tiny JPEG.
  // The exporter sizes from width/height attributes and max-width styles.
  void r;
  void g;
  void b;
  void width;
  void height;
  return `data:image/jpeg;base64,${TINY_JPEG_BASE64}`;
}

function buildFixtureHtml(): string {
  const portrait = solidJpegDataUrl(400, 700, 120, 90, 70);
  const landscape = solidJpegDataUrl(900, 450, 90, 120, 100);
  const square = solidJpegDataUrl(500, 500, 70, 100, 140);

  const filler = Array.from({ length: 22 }, (_, i) => (
    `<p>Instrucción de relleno ${i + 1}: teje derecho hasta el final de la vuelta, gira el trabajo y continúa el patrón según la talla marcada.</p>`
  )).join('\n');

  return `
    <h1>Bufanda de fin de semana</h1>
    <p>Patrón de muestra sintético para exportar PDF. Incluye fotos, tablas y saltos de sección.</p>
    <img src="${landscape}" alt="Portada landscape" style="display:block;max-width:85%;height:auto;margin:1em auto;" width="900" height="450" />
    <p><em>Foto 1: vista general del cuello (paisaje).</em></p>
    <h2>Materiales</h2>
    <ul>
      <li>Lana merino DK, 200 g</li>
      <li>Agujas 4 mm</li>
      <li>Marcadores de puntos</li>
    </ul>
    <div style="display:flex;width:100%;max-width:100%;margin:1em auto;">
      <img src="${portrait}" alt="Detalle A" style="display:block;max-width:100%;height:auto;" width="400" height="700" data-width-ratio="0.4" />
      <img src="${square}" alt="Detalle B" style="display:block;max-width:100%;height:auto;" width="500" height="500" data-width-ratio="0.4" />
    </div>
    <p><em>Fotos 2–3: detalles laterales en paralelo.</em></p>
    ${filler}
    <h2>Medidas del cuello</h2>
    <table>
      <thead>
        <tr><th>Talla</th><th>S</th><th>M</th><th>L</th></tr>
      </thead>
      <tbody>
        <tr><td>Contorno</td><td>34 cm</td><td>36 cm</td><td>38 cm</td></tr>
        <tr><td>Alto</td><td>8 cm</td><td>9 cm</td><td>10 cm</td></tr>
        <tr><td>Puntos</td><td>80</td><td>88</td><td>96</td></tr>
        <tr><td>Vueltas</td><td>24</td><td>26</td><td>28</td></tr>
      </tbody>
    </table>
    <h3>Acabado</h3>
    <p data-page="2" style="page-break-before: always;">Bloquea la pieza con vapor suave. Cose los extremos con una costura invisible y teje los remates.</p>
    <img src="${portrait}" alt="Acabado" style="display:block;max-width:55%;height:auto;margin:1em auto;" width="400" height="700" />
    <p>Fila final: cierra todos los puntos en derecho.</p>
  `;
}

async function main(): Promise<void> {
  const dom = new JSDOM('<!DOCTYPE html><html><body></body></html>', { url: 'http://localhost/' });
  const raf = (cb: FrameRequestCallback): number => setTimeout(() => cb(Date.now()), 0) as unknown as number;
  const caf = (id: number): void => {
    clearTimeout(id);
  };
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    DOMParser: dom.window.DOMParser,
    Image: dom.window.Image,
    HTMLElement: dom.window.HTMLElement,
    HTMLImageElement: dom.window.HTMLImageElement,
    HTMLTableElement: dom.window.HTMLTableElement,
    Node: dom.window.Node,
    atob: dom.window.atob.bind(dom.window),
    btoa: dom.window.btoa.bind(dom.window),
    requestAnimationFrame: raf,
    cancelAnimationFrame: caf,
  });
  Object.assign(dom.window, {
    requestAnimationFrame: raf,
    cancelAnimationFrame: caf,
  });

  setNotoSansAssetLoaderForTests(async () => {
    throw new Error('artifact run uses Helvetica fallback');
  });

  await mkdir(outDir, { recursive: true });
  const html = buildFixtureHtml();
  const bytes = await buildPatternPdfBytes(html);
  const pdfPath = `${outDir}/pdf-layout-${label}.pdf`;
  await writeFile(pdfPath, bytes);
  console.log(JSON.stringify({
    label,
    pdfPath,
    pages: countPdfPages(bytes),
    bytes: bytes.byteLength,
    note: `Render PNGs with: node scripts/render-pdf-pages.mjs ${pdfPath} pdf-layout-${label}`,
  }, null, 2));
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
