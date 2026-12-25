import type { Scene } from '@/lib/types/stage';
import type { Locale } from '@/lib/i18n/types';
import { compileVideoTimeline, emitHyperframes, type VideoExportCta } from '@/lib/video-export';
import { getVideoExportCoverLabels } from './cover-config';
import { VIDEO_RESOLUTIONS, type VideoResolution } from './export-options';
import { createQuizLayoutProbe } from './quiz-layout';
import { packageVideoZip } from './package-zip';
import type { sourceDeps } from './source';
import { collectVideoAssets } from './asset-collector';

export async function compileStage(
  stage: { id: string; name: string },
  scenes: Scene[],
  input: ReturnType<typeof sourceDeps>,
  resolution: VideoResolution,
  locale: Locale,
) {
  const { width, height } = VIDEO_RESOLUTIONS[resolution];
  const labels = getVideoExportCoverLabels(locale);
  const [deps, quizLayout] = await Promise.all([
    input,
    createQuizLayoutProbe({ scenes, width, height, locale, labels }),
  ]);
  const { timing, assets, geometry, interactive, records } = deps;
  const ir = compileVideoTimeline(
    { stage, scenes },
    { timing, assets, geometry, interactive, quizLayout },
  );

  async function project(cta: VideoExportCta | null, burnInSubtitles = false) {
    const emitted = emitHyperframes(ir, { width, height, burnInSubtitles, labels, locale, cta });
    const { blobs, missing } = await collectVideoAssets(ir, scenes, records, { frameWidth: width });
    return { zipBlob: await packageVideoZip(emitted, blobs), missing };
  }
  return { ir, project };
}
