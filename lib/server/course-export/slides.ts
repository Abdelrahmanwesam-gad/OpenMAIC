/** The course as PowerPoint, and the resource pack: that file with the interactive pages. */
import { collectSpeechText, exportPptx } from '@openmaic/exporter/pptx';
import { toDataUri } from '@openmaic/exporter/html';
import { isSlideContent } from '@openmaic/dsl';
import sharp from 'sharp';

import { listInteractivePages, planPptxDeck } from '@/lib/export/pptx-scene-placeholders';
import { randomUUID } from 'node:crypto';
import { proxyFetch } from '@/lib/server/proxy-fetch';
import {
  getRenderServiceUrl,
  renderServiceOwnerHeaders,
  isRenderOwnerBoundResponse,
} from '@/lib/server/render-service';
import { createLogger } from '@/lib/logger';
import { IMPORT_PACKAGE_MAX_BYTES } from '@/runtime/contract/schema/imports';

import { nothing, tooLarge } from './errors';
import { courseFiles } from './files';
import { interactivePages } from './interactive';
import type { ExportContext, ExportFile } from './runner';
import { StoredZipWriter } from './stored-zip';
import { exportTexts } from './texts';

const log = createLogger('CourseExport');

/** The media on all slides together: the writer holds the whole file in memory, more than once. */
const MAX_MEDIA_BYTES = 400 * 1024 * 1024;

/** The longest side of the picture that stands in for an SVG: icons are often 24 pixels wide. */
const SVG_PREVIEW = { min: 600, max: 2048 };

/** Courses bring their own SVG: sharp loads nothing it refers to, and the drawing has a limit. */
async function drawSvg(svg: Uint8Array): Promise<Uint8Array> {
  const { width, height } = await sharp(svg).metadata();
  const side = Math.min(Math.max(width, height, SVG_PREVIEW.min), SVG_PREVIEW.max);
  return sharp(svg).resize(side, side, { fit: 'inside' }).timeout({ seconds: 10 }).png().toBuffer();
}

/** The slides as a PowerPoint file, or null when the deck has none. */
async function presentation(
  { source: { scenes }, options, signal, progress }: ExportContext,
  course: Awaited<ReturnType<typeof courseFiles>>,
  missing: Set<string>,
  { inPack }: { inPack: boolean },
): Promise<Blob | null> {
  const { t } = await exportTexts(options.language);
  const deck = planPptxDeck(scenes, t, {
    // The pages are next to the file only in the pack.
    linkInteractivePages: inPack,
    classroomUrl: options.classroomUrl,
    includePlaceholders: options.placeholders !== false,
  });
  if (deck.length === 0) return null;
  const slideScenes = scenes.filter(({ content }) => isSlideContent(content));
  const slides = slideScenes.flatMap(({ content }) =>
    isSlideContent(content) ? [content.canvas] : [],
  );
  const asked = slides.reduce((sum, { elements }) => sum + elements.length, 0);
  let done = 0;
  let bytes = 0;
  const load = async (ref: string) => {
    const file = await course.find(ref);
    if (!file) {
      missing.add(ref);
      return undefined;
    }
    bytes += file.bytes;
    if (bytes > MAX_MEDIA_BYTES) throw tooLarge('The slides have too much media');
    return file;
  };
  return exportPptx(slides, {
    deck,
    speakerNotes: slideScenes.map((scene) => collectSpeechText(scene)),
    async resolveMedia({ ref, kind }) {
      signal.throwIfAborted();
      await progress((0.9 * (done += 1)) / Math.max(asked, done));
      if (!ref || /^data:[^,]+;base64,/i.test(ref)) return ref;
      const file = await load(ref);
      if (!file) return undefined;
      const mime = file.mime || (kind === 'video' || kind === 'audio' ? '' : 'image/png');
      return toDataUri(await file.read(), mime);
    },
    rasterizeSvg: drawSvg,
    async captureVideoPoster(src) {
      const target = getRenderServiceUrl();
      if (!target || !/^data:video\/[^,]+;base64,/i.test(src)) return undefined;
      const id = randomUUID();
      const response = await proxyFetch(`${target}/owner-bound/poster`, {
        method: 'POST',
        redirect: 'error',
        headers: {
          ...renderServiceOwnerHeaders(id),
          'x-openmaic-client': id,
          'content-type': 'application/octet-stream',
        },
        body: Buffer.from(src.slice(src.indexOf(',') + 1), 'base64'),
        signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
      });
      if (
        !response.ok ||
        !isRenderOwnerBoundResponse(response) ||
        response.headers.get('content-type') !== 'image/png'
      ) {
        await response.body?.cancel();
        return undefined;
      }
      return toDataUri(new Uint8Array(await response.arrayBuffer()), 'image/png');
    },
    onWarning: (message, error) => log.warn(message, error),
  });
}

export async function* powerPoint(context: ExportContext): ExportFile {
  const course = await courseFiles(context);
  const missing = new Set<string>();
  try {
    const file = await presentation(context, course, missing, { inPack: false });
    if (!file) throw nothing('The course has no slides');
    yield new Uint8Array(await file.arrayBuffer());
    return { notices: { missingMedia: missing.size, unavailableHosts: [] } };
  } finally {
    course.close();
  }
}

export async function* resourcePack(context: ExportContext): ExportFile {
  const { source, name, signal } = context;
  const course = await courseFiles(context);
  const pages = interactivePages(signal);
  const missing = new Set<string>();
  const zip = new StoredZipWriter(IMPORT_PACKAGE_MAX_BYTES);
  try {
    const interactive = listInteractivePages(source.scenes);
    for (const { path, html } of interactive) {
      yield* zip.file(path, Buffer.from(await pages.inline(html)));
    }
    const file = await presentation(context, course, missing, { inPack: true });
    if (!file && interactive.length === 0) throw nothing('The course has no slides');
    if (file) {
      yield* zip.file(name.replace(/\.zip$/, '.pptx'), new Uint8Array(await file.arrayBuffer()));
    }
    yield* zip.end();
    return {
      notices: { missingMedia: missing.size, unavailableHosts: [...pages.unavailableHosts].sort() },
    };
  } finally {
    course.close();
    pages.close();
  }
}
