import { open, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer, { type Page } from 'puppeteer-core';
import { VIDEO_SOURCE_VERSION } from '../../lib/video-export/source-version.js';
import { config } from './config.js';
import { InvalidProjectError, unzipProject } from './unzip.js';
import type { RenderOptions } from './types.js';

export type OutputExtension = 'mp4' | 'zip' | 'srt' | 'vtt';
const formats = new Map<string, OutputExtension>([
  ['video', 'mp4'],
  ['video-project', 'zip'],
  ['subtitles-srt', 'srt'],
  ['subtitles-vtt', 'vtt'],
]);

export async function extractSource(
  bytes: Uint8Array,
  dir: string,
): Promise<{ options: RenderOptions; extension: OutputExtension }> {
  const source = join(dir, 'source');
  await unzipProject(bytes, source, 'source.json');
  const data = await readFile(join(source, 'source.json'), 'utf8');
  let input;
  try {
    input = JSON.parse(data);
  } catch {
    throw new InvalidProjectError('Invalid source.json');
  }
  if (input?.version !== VIDEO_SOURCE_VERSION)
    throw new InvalidProjectError('Unsupported source version');
  const { fps, quality, resolution, format, media } = input;
  const extension = formats.get(format);
  if (
    !extension ||
    ![24, 30, 60].includes(fps) ||
    !['draft', 'standard', 'high'].includes(quality) ||
    !['720p', '1080p', '4k'].includes(resolution) ||
    !media ||
    typeof media !== 'object' ||
    !Object.values(media).every(
      (value) =>
        value !== null &&
        typeof value === 'object' &&
        'path' in value &&
        typeof value.path === 'string' &&
        /^media\/\d+$/.test(value.path),
    )
  ) {
    throw new InvalidProjectError('Invalid source options');
  }
  return { extension, options: { fps, quality, format: 'mp4' } };
}

const origin = 'https://compile.invalid';
const bundle = fileURLToPath(new URL('../dist/compile/', import.meta.url));
export async function openCompilePage(page: Page, source: string) {
  await page.setRequestInterception(true);
  page.on('request', async (request) => {
    try {
      const url = new URL(request.url());
      if (url.origin !== origin || request.method() !== 'GET') return await request.abort();
      const path = url.pathname.slice(1);
      if (!path)
        return await request.respond({
          status: 200,
          contentType: 'text/html',
          headers: {
            // The renderer uses bundled WebAssembly for syntax highlighting.
            'content-security-policy':
              "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src data: blob:; media-src blob: data:; font-src 'self' data:; connect-src 'self' blob: data:; base-uri 'none'",
          },
          body: '<!doctype html><meta charset="utf-8"><body><script src="/bundle.js"></script>',
        });
      const asset =
        /^(?:bundle\.(?:js|css)|vendor\/gsap\.min\.js|vendor\/video-export\/fonts\/[\w.-]+\.woff2)$/.test(
          path,
        );
      if (!asset && !/^(?:source\.json|media\/\d+)$/.test(path)) return await request.abort();
      const contentType = path.endsWith('.js')
        ? 'text/javascript'
        : path.endsWith('.css')
          ? 'text/css'
          : path.endsWith('.woff2')
            ? 'font/woff2'
            : 'application/octet-stream';
      await request.respond({
        status: 200,
        contentType,
        headers: { 'x-content-type-options': 'nosniff' },
        body: await readFile(join(asset ? bundle : source, path)),
      });
    } catch {
      await request.abort().catch(() => {});
    }
  });
  await page.goto(origin);
}

type CompileWindow = Window & { compile: () => Promise<{ blob: Blob; skipped: number }> };
export async function compileSource(
  dir: string,
  output: string,
  extension: OutputExtension,
  cancel: AbortSignal,
) {
  const signal = AbortSignal.any([cancel, AbortSignal.timeout(300_000)]);
  signal.throwIfAborted();
  const browser = await puppeteer.launch({
    executablePath:
      process.env.PRODUCER_HEADLESS_SHELL_PATH || process.env.PUPPETEER_EXECUTABLE_PATH,
    headless: true,
    signal,
    protocolTimeout: 310_000,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  });
  const stop = () => browser.process()?.kill('SIGKILL');
  signal.addEventListener('abort', stop, { once: true });
  const source = join(dir, 'source');
  const file = extension === 'mp4' ? join(dir, 'project.zip') : output;
  try {
    signal.throwIfAborted();
    const page = await browser.newPage();
    await openCompilePage(page, source);
    const result = await page.evaluateHandle(() => (window as unknown as CompileWindow).compile());
    const { size, skipped } = await result.evaluate(({ blob, skipped }) => ({
      size: blob.size,
      skipped,
    }));
    if (size > config.maxExpandedBytes) throw new Error('Compile result too large');
    const handle = await open(file, 'wx');
    try {
      // Keep each DevTools message bounded, including the base64 expansion.
      for (let offset = 0; offset < size; offset += 1024 * 1024) {
        signal.throwIfAborted();
        const data = await result.evaluate(
          ({ blob }, start) =>
            new Promise<string>((resolve, reject) => {
              const reader = new FileReader();
              reader.onerror = () => reject(reader.error);
              reader.onload = () => resolve(String(reader.result).split(',')[1]);
              reader.readAsDataURL(blob.slice(start, start + 1024 * 1024));
            }),
          offset,
        );
        await handle.writeFile(Buffer.from(data, 'base64'));
      }
    } finally {
      await handle.close();
    }
    await rm(source, { recursive: true });
    if (extension === 'mp4') {
      await unzipProject(await readFile(file), dir);
      await rm(file);
    }
    signal.throwIfAborted();
    return skipped;
  } finally {
    signal.removeEventListener('abort', stop);
    await browser.close().catch(stop);
  }
}
