import { measureSlideElementGeometry } from '@openmaic/renderer/snapshot';
import { toSrt, toVtt } from '@/lib/video-export';
import { resolveVideoExportCta } from './cover-config';
import { compileStage } from './compile-project';
import { skippedVideos } from './skipped-videos';
import { sourceDeps, type VideoSource } from './source';

async function compile() {
  const source: VideoSource = await (await fetch('/source.json')).json();
  const { stage, scenes, language: locale, resolution, burnInSubtitles, format } = source;

  const subtitles = format.startsWith('subtitles-');
  await document.fonts.ready;
  const { ir, project } = await compileStage(
    { id: stage.id, name: stage.name || 'classroom' },
    scenes,
    sourceDeps(
      source,
      async (path, type) => {
        const response = await fetch('/' + path);
        if (!response.ok) throw new Error('Missing package file');
        return new Blob([await response.arrayBuffer()], { type });
      },
      { measureSlideElementGeometry: subtitles ? undefined : measureSlideElementGeometry },
    ),
    resolution,
    locale,
  );
  const skipped = skippedVideos(ir);
  if (subtitles)
    return {
      skipped,
      blob: new Blob([format === 'subtitles-srt' ? toSrt(ir.subtitles) : toVtt(ir.subtitles)]),
    };

  const { zipBlob, missing } = await project(resolveVideoExportCta(source.cta), burnInSubtitles);
  if (
    missing.some((path) =>
      ir.assets.entries.some((entry) => entry.kind === 'frame' && entry.path === path),
    )
  )
    throw new Error('Slide capture failed');
  return { skipped, blob: zipBlob };
}

Object.assign(window, { compile });
