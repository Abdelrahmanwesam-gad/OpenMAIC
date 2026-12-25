import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { strToU8, unzipSync, zipSync } from 'fflate';
import puppeteer from 'puppeteer-core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { VIDEO_SOURCE_VERSION } from '../../lib/video-export/source-version.js';
import { compileSource, extractSource, openCompilePage } from '../src/compile.js';

const executablePath =
  process.env.PRODUCER_HEADLESS_SHELL_PATH ||
  process.env.PUPPETEER_EXECUTABLE_PATH ||
  process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
let dir: string;
beforeEach(async () => {
  if (executablePath) vi.stubEnv('PUPPETEER_EXECUTABLE_PATH', executablePath);
  dir = await mkdtemp(join(tmpdir(), 'compile course '));
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(dir, { recursive: true, force: true });
});

function sample(version = VIDEO_SOURCE_VERSION, format = 'video-project') {
  const stage = { id: 'stage', name: 'Tides' };
  const slide = {
    id: 'canvas',
    viewportSize: 1000,
    viewportRatio: 0.5625,
    theme: {
      backgroundColor: '#fff',
      themeColors: ['#2563eb'],
      fontColor: '#111',
      fontName: 'sans-serif',
    },
    elements: [
      {
        id: 'v',
        type: 'video',
        left: 0,
        top: 0,
        width: 200,
        height: 150,
        rotate: 0,
        src: 'missing',
        autoplay: false,
      },
    ],
  };
  const scenes = [
    {
      id: 'first',
      stageId: stage.id,
      title: 'Moon',
      order: 0,
      type: 'slide',
      content: { type: 'slide', canvas: slide },
      actions: [
        { id: 'say', type: 'speech', text: 'High tide' },
        { id: 'play', type: 'play_video', elementId: 'v' },
      ],
    },
    {
      id: 'next',
      stageId: stage.id,
      title: 'Sea',
      order: 1,
      type: 'interactive',
      content: { type: 'interactive', html: '<script>document.title="ran"</script>' },
    },
  ];
  return zipSync({
    'source.json': strToU8(
      JSON.stringify({
        version,
        stage,
        scenes,
        language: 'en-US',
        resolution: '720p',
        format,
        fps: 30,
        quality: 'standard',
        burnInSubtitles: false,
        media: {},
        interactive: { next: { id: 'interactive:next', present: true } },
      }),
    ),
  });
}

it('rejects a different package version before admission completes', async () => {
  await expect(extractSource(sample(VIDEO_SOURCE_VERSION + 1), dir)).rejects.toThrow(
    'Unsupported source version',
  );
});

describe.skipIf(!executablePath)('compile page', () => {
  it('refuses requests outside the package and bundle', async () => {
    const browser = await puppeteer.launch({ executablePath, args: ['--no-sandbox'] });
    try {
      const page = await browser.newPage();
      await openCompilePage(page, dir);
      expect(
        await page.evaluate(async () =>
          Promise.all(
            ['/other-job/source.json', 'https://outside.invalid/'].map((url) =>
              fetch(url).then(
                () => true,
                () => false,
              ),
            ),
          ),
        ),
      ).toEqual([false, false]);
    } finally {
      await browser.close();
    }
  }, 30000);
  it('compiles slides and subtitles, reporting an unavailable video', async () => {
    const { extension } = await extractSource(sample(), dir);
    const output = join(dir, 'course.zip');
    expect(await compileSource(dir, output, extension, new AbortController().signal)).toBe(1);
    const archive = unzipSync(await readFile(output));
    expect(Object.keys(archive).some((name) => name.endsWith('.png'))).toBe(true);
    expect(new TextDecoder().decode(archive['subtitles.srt'])).toContain('High tide');
    expect(archive['index.html']).toBeDefined();
  }, 60000);
  it('extracts an MP4 job into the directory used by the producer', async () => {
    const { extension } = await extractSource(sample(VIDEO_SOURCE_VERSION, 'video'), dir);
    const output = join(dir, 'output.mp4');
    await compileSource(dir, output, extension, new AbortController().signal);
    expect(await readFile(join(dir, 'index.html'), 'utf8')).toContain('Tides');
    await expect(readFile(output)).rejects.toMatchObject({ code: 'ENOENT' });
  }, 60000);

  it('writes a subtitle download directly', async () => {
    const { extension } = await extractSource(sample(VIDEO_SOURCE_VERSION, 'subtitles-vtt'), dir);
    const output = join(dir, 'output.vtt');
    await compileSource(dir, output, extension, new AbortController().signal);
    expect(await readFile(output, 'utf8')).toMatch(/^WEBVTT[\s\S]*High tide/);
  }, 60000);
});
