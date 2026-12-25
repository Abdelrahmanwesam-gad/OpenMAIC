import { enumerateAssetManifest } from '@openmaic/dsl';
import type { LegacySpeechAction } from '@/lib/types/action';
import { measureAudioDuration } from '@/lib/audio/audio-duration';
import { matchLocale } from '@/lib/i18n/resolve-locale';
import { readMp4VideoMetadata } from '@/lib/media/mp4-metadata';
import { compileVideoTimeline, toSrt, toVtt } from '@/lib/video-export';
import { VIDEO_SOURCE_VERSION } from '@/lib/video-export/source-version';
import { prepareInteractiveHtmlScenes } from '@/lib/video-export-app/prepare-interactive-html';
import { skippedVideos } from '@/lib/video-export-app/skipped-videos';
import { sourceDeps, type VideoSource } from '@/lib/video-export-app/source';
import { courseFiles, type CourseFile } from './files';
import { interactivePages } from './interactive';
import { nothing } from './errors';
import type { ExportContext, ExportFile } from './runner';
import { StoredZipWriter } from './stored-zip';

async function prepare(context: ExportContext, course: Awaited<ReturnType<typeof courseFiles>>) {
  const {
    source: { stage, scenes },
    options,
    signal,
  } = context;
  if (!scenes.length) throw nothing('No scenes to export');
  const { format } = options;
  if (
    format !== 'video' &&
    format !== 'video-project' &&
    format !== 'subtitles-srt' &&
    format !== 'subtitles-vtt'
  )
    throw new Error('Expected a video export');
  if (
    format.startsWith('subtitles-') &&
    !scenes.some(({ actions }) =>
      actions?.some((action) => action.type === 'speech' && action.text.trim()),
    )
  )
    throw nothing('The course has no narration');
  const source: VideoSource = {
    version: VIDEO_SOURCE_VERSION,
    stage,
    scenes,
    format,
    language: matchLocale(options.language) ?? 'en-US',
    resolution: options.resolution ?? '1080p',
    fps: options.fps ?? 30,
    quality: options.quality ?? 'standard',
    burnInSubtitles: options.burnInSubtitles ?? false,
    cta: process.env.NEXT_PUBLIC_VIDEO_EXPORT_CTA_DESTINATION,
    media: Object.create(null),
    interactive: Object.create(null),
  };
  const files = new Map<string, CourseFile>();
  const missing = new Set<string>();
  const refs = new Map<string, string>();
  for (const { ref, kind } of enumerateAssetManifest({ stage, scenes }).entries) {
    if (
      kind !== 'pbl-project' &&
      (!format.startsWith('subtitles-') || kind === 'audio' || kind === 'video')
    )
      refs.set(ref, kind);
  }
  async function add(ref: string, kind: string) {
    signal.throwIfAborted();
    if (source.media[ref]) return;
    const file = await course.find(ref);
    if (!file) {
      // A video is counted among the skipped ones, once its slide is known to play it.
      if (kind !== 'video') missing.add(ref);
      return;
    }
    const path = `media/${files.size}`;
    files.set(path, file);
    source.media[ref] = { path, mime: file.mime, kind };
  }
  for (const [ref, kind] of refs) await add(ref, kind);
  for (const scene of scenes) {
    for (const action of scene.actions ?? []) {
      if (action.type !== 'speech' || (action.audioId && source.media[action.audioId])) continue;
      const { audioUrl } = action as LegacySpeechAction;
      if (!audioUrl) continue;
      await add(audioUrl, 'audio');
      if (action.audioId && source.media[audioUrl]) missing.delete(action.audioId);
    }
  }
  return { source, files, missing };
}

export async function* videoPackage(context: ExportContext, openFiles = courseFiles): ExportFile {
  const course = await openFiles(context);
  const pages = interactivePages(context.signal, true);
  try {
    const { source, files, missing } = await prepare(context, course);
    const prepared = await prepareInteractiveHtmlScenes(source.scenes, pages.video);
    source.scenes = source.scenes.map((scene) => {
      if (scene.type !== 'interactive') return scene;
      const meta = prepared.html(scene);
      if (meta) source.interactive[scene.id] = meta;
      return {
        ...scene,
        content: { ...scene.content, html: (meta && prepared.content(meta.id)) || '' },
      };
    });
    context.signal.throwIfAborted();
    const zip = new StoredZipWriter(300 * 1024 * 1024 - 4096);
    yield* zip.file('source.json', Buffer.from(JSON.stringify(source)));
    for (const [path, file] of files) {
      context.signal.throwIfAborted();
      yield* zip.file(path, await file.read());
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

export async function* subtitles(context: ExportContext): ExportFile {
  const course = await courseFiles(context);
  try {
    const { source, files, missing } = await prepare(context, course);
    const deps = await sourceDeps(
      source,
      async (path, type) => {
        context.signal.throwIfAborted();
        return new Blob([await files.get(path)!.read()], { type });
      },
      {
        async audioProbe(blob) {
          const seconds = measureAudioDuration(await blob.arrayBuffer(), blob.type.split('/')[1]);
          return seconds ? Math.round(seconds * 1000) : null;
        },
        async videoProbe(blob) {
          const seconds = readMp4VideoMetadata(Buffer.from(await blob.arrayBuffer()))?.duration;
          return seconds ? Math.round(seconds * 1000) : null;
        },
      },
    );
    const ir = compileVideoTimeline(source, deps);
    const text = source.format === 'subtitles-srt' ? toSrt(ir.subtitles) : toVtt(ir.subtitles);
    yield Buffer.from(text);
    return {
      notices: {
        missingMedia: missing.size,
        skippedVideos: skippedVideos(ir),
        unavailableHosts: [],
      },
    };
  } finally {
    course.close();
  }
}
