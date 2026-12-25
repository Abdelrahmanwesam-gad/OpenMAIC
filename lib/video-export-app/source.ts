import { isConcreteMediaAddress, type PPTVideoElement, type PlayVideoAction } from '@openmaic/dsl';
import type { MeasuredGeometry } from '@openmaic/renderer/snapshot';
import type { LegacySpeechAction } from '@/lib/types/action';
import { mapWithConcurrency } from '@/lib/utils/concurrency';
import type {
  AssetSource,
  TimingProbe,
  GeometryProbe,
  InteractiveHtmlSource,
} from '@/lib/video-export';
import type { Locale } from '@/lib/i18n/types';
import type { Scene, Stage } from '@/lib/types/stage';
import type { InteractiveHtmlMeta } from '@/lib/video-export/deps';
import type { VideoFps, VideoQuality, VideoResolution } from './export-options';

export interface VideoSource {
  version: number;
  stage: Stage;
  scenes: Scene[];
  language: Locale;
  format: 'video' | 'video-project' | 'subtitles-srt' | 'subtitles-vtt';
  resolution: VideoResolution;
  fps: VideoFps;
  quality: VideoQuality;
  burnInSubtitles: boolean;
  cta?: string;
  media: Record<string, { path: string; mime: string; kind: string }>;
  interactive: Record<string, InteractiveHtmlMeta>;
}

export interface VideoTimelineRecords {
  audio: Map<string, Blob>;
  media: Map<string, { id: string; blob: Blob; mime: string; kind: 'video' | 'image' }>;
  /** Planned clips by timeline asset id. A rejected clip must also disappear from its still. */
  videos: Map<string, Blob | null>;
  html: Map<string, string>;
}

// A concrete source supersedes any older reference still on the element.
export function videoRef(element: PPTVideoElement) {
  return isConcreteMediaAddress(element.src) ? element.src : element.mediaRef || element.src;
}

const PROBE_TIMEOUT_MS = 10_000;
const PROBE_CONCURRENCY = 6;

function probeDurationMs(
  blob: Blob,
  kind: 'video' | 'audio',
): Promise<number | null | 'unplayable'> {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(blob);
    const element = document.createElement(kind);
    element.preload = 'metadata';
    let settled = false;
    const done = (value: number | null | 'unplayable') => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      URL.revokeObjectURL(url);
      element.removeAttribute('src');
      resolve(value);
    };
    const timer = setTimeout(() => done(null), PROBE_TIMEOUT_MS);
    element.onloadedmetadata = () =>
      done(Number.isFinite(element.duration) ? Math.round(element.duration * 1000) : null);
    element.onerror = () => done(kind === 'video' ? 'unplayable' : null);
    element.src = url;
  });
}

export async function sourceDeps(
  source: VideoSource,
  load: (path: string, mime: string) => Promise<Blob>,
  {
    audioProbe,
    videoProbe,
    measureSlideElementGeometry,
  }: {
    audioProbe?: (blob: Blob) => Promise<number | null>;
    videoProbe?: (blob: Blob) => Promise<number | null | 'unplayable'>;
    measureSlideElementGeometry?: typeof import('@openmaic/renderer/snapshot').measureSlideElementGeometry;
  },
) {
  const { stage, scenes } = source;
  const audio = new Map<string, Blob>();
  const media: VideoTimelineRecords['media'] = new Map();
  for (const [ref, { path, mime, kind }] of Object.entries(source.media)) {
    const blob = await load(path, mime);
    if (kind === 'audio') {
      audio.set(ref, blob);
    } else {
      media.set(ref, {
        id: `${stage.id}:${ref}`,
        blob,
        mime,
        kind: kind === 'video' ? 'video' : 'image',
      });
    }
  }
  const html = new Map<string, string>();
  const interactive: InteractiveHtmlSource = {
    html: ({ id }) => (Object.hasOwn(source.interactive, id) ? source.interactive[id]! : null),
  };
  const audioMs = new Map<string, number>();
  await mapWithConcurrency([...audio], PROBE_CONCURRENCY, async ([ref, blob]) => {
    if (!blob.size) return;
    const ms = await (audioProbe?.(blob) ?? probeDurationMs(blob, 'audio'));
    if (typeof ms === 'number') audioMs.set(ref, ms);
  });

  // Element ids are slide-local. Timing gets only the action, so remember its
  // resolved reference while we still know which slide owns it.
  const refs = new Map<string, Map<string, string>>();
  const videoRefByAction = new Map<PlayVideoAction, string>();
  for (const { id, content, actions } of scenes) {
    if (content.type === 'interactive' && content.html) html.set(`interactive:${id}`, content.html);
    const byElement = new Map<string, string>();
    if (content.type === 'slide') {
      for (const element of content.canvas.elements) {
        if (element.type !== 'video') continue;
        const ref = videoRef(element);
        if (ref) byElement.set(element.id, ref);
      }
      refs.set(id, byElement);
    }
    for (const action of actions ?? []) {
      if (action.type === 'play_video')
        videoRefByAction.set(action, byElement.get(action.elementId) ?? action.elementId);
    }
  }
  const videos = new Map<string, Blob | null>();
  const videoMs = new Map<string, number>();
  await mapWithConcurrency(
    [...new Set(videoRefByAction.values())],
    PROBE_CONCURRENCY,
    async (ref) => {
      const record = media.get(ref);
      if (!record) return;
      const ms = await (videoProbe?.(record.blob) ?? probeDurationMs(record.blob, 'video'));
      videos.set(record.id, ms === 'unplayable' ? null : record.blob);
      if (typeof ms === 'number') videoMs.set(ref, ms);
    },
  );

  function audioKey({ audioId, audioUrl }: LegacySpeechAction) {
    if (audioId && audio.has(audioId)) return audioId;
    return audioUrl && audio.has(audioUrl) ? audioUrl : audioId;
  }
  const timing: TimingProbe = {
    audioDurationMs(action) {
      const key = audioKey(action);
      return key ? (audioMs.get(key) ?? null) : null;
    },
    videoDurationMs(action) {
      return videoMs.get(videoRefByAction.get(action) ?? action.elementId) ?? null;
    },
  };
  const assets: AssetSource = {
    audio(action) {
      const key = audioKey(action);
      if (!key) return null;
      const blob = audio.get(key);
      if (!blob) return { id: key, present: false };
      return {
        id: key,
        mimeType: blob.type || undefined,
        format: source.media[key].mime.split('/')[1] || 'mp3',
        durationMs: audioMs.get(key),
        present: blob.size > 0,
      };
    },
    media(elementId, scene) {
      const ref = refs.get(scene.id)?.get(elementId);
      const key = ref ?? elementId;
      const record = media.get(key);
      if (!record)
        return ref
          ? { id: ref, format: ref.match(/\.([a-zA-Z0-9]+)(?:[?#]|$)/)?.[1], present: false }
          : null;
      return {
        id: record.id,
        mimeType: record.mime,
        format: record.mime.split('/')[1] || undefined,
        durationMs: videoMs.get(key),
        present: !!videos.get(record.id),
      };
    },
  };

  // Only frame capture needs measured geometry. Subtitles use the same timing.
  const geometryBySceneElement = new Map<string, Map<string, MeasuredGeometry>>();
  if (measureSlideElementGeometry) {
    for (const { id, content, actions } of scenes) {
      if (content.type !== 'slide') continue;
      const targets = new Set<string>();
      for (const action of actions ?? []) {
        if (action.type === 'spotlight' || action.type === 'laser' || action.type === 'play_video')
          targets.add(action.elementId);
      }
      if (!targets.size) continue;
      try {
        geometryBySceneElement.set(
          id,
          await measureSlideElementGeometry(content.canvas, [...targets]),
        );
      } catch {
        // Fall back to the authored box.
      }
    }
  }
  const geometry: GeometryProbe = {
    contentGeometry(elementId, scene) {
      return geometryBySceneElement.get(scene.id)?.get(elementId) ?? null;
    },
  };
  return { timing, assets, geometry, interactive, records: { audio, media, videos, html } };
}
