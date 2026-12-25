// @vitest-environment jsdom
import { act, createElement, useEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAudioRecorder } from '@/lib/hooks/use-audio-recorder';

vi.mock('@/lib/hooks/use-i18n', () => ({
  useI18n: () => ({
    locale: 'en-US',
    t: (key: string, options?: { defaultValue?: string }) => options?.defaultValue ?? key,
  }),
}));

const capabilities = vi.hoisted(() => vi.fn());
vi.mock('@/lib/model-settings/capabilities', () => ({ loadModelCapabilities: capabilities }));
vi.mock('@/lib/logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));
vi.mock('@/lib/store/settings', () => ({
  useSettingsStore: { getState: () => ({ asrLanguage: 'en' }) },
  resolveASRLanguage: () => 'en',
}));
vi.mock('@/lib/audio/wav-utils', () => ({
  normalizeASRUploadAudio: async (_provider: string, blob: Blob) => ({
    blob,
    fileName: 'recording.webm',
  }),
}));
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

class FakeRecorder {
  state: RecordingState = 'inactive';
  ondataavailable: ((event: { data: Blob }) => void) | null = null;
  onstop: (() => void) | null = null;
  constructor(public stream: MediaStream) {}
  start = vi.fn(() => {
    this.state = 'recording';
    this.ondataavailable?.({ data: new Blob(['voice'], { type: 'audio/webm' }) });
  });
  stop = vi.fn(() => {
    this.state = 'inactive';
    queueMicrotask(() => this.onstop?.());
  });
}

let root: Root | undefined;
let recorder: ReturnType<typeof useAudioRecorder>;
const onTranscription = vi.fn();
const onError = vi.fn();

function Probe() {
  const value = useAudioRecorder({ onTranscription, onError });
  useEffect(() => {
    recorder = value;
  }, [value]);
  return null;
}
async function render() {
  root ??= createRoot(document.createElement('div'));
  await act(async () => root!.render(createElement(Probe)));
}

beforeEach(() => {
  capabilities.mockResolvedValue({
    asr: { registryId: 'openai-whisper', modelId: 'compatible-asr' },
  });
  vi.stubGlobal('MediaRecorder', FakeRecorder);
  vi.stubGlobal('navigator', {
    mediaDevices: {
      getUserMedia: vi.fn().mockResolvedValue({ getTracks: () => [{ stop: vi.fn() }] }),
    },
  });
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => Response.json({ text: 'hello' })),
  );
  onTranscription.mockClear();
  onError.mockClear();
});
afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  vi.unstubAllGlobals();
});

describe('the transcription request', () => {
  it('sends the recording as base64 with its type, name and language', async () => {
    await render();
    await act(async () => recorder.startRecording());
    await act(async () => recorder.stopRecording());
    await vi.waitFor(() => expect(onTranscription).toHaveBeenCalledWith('hello'));
    const [url, init] = vi.mocked(fetch).mock.calls[0];
    expect(url).toBe('/api/v1/transcriptions');
    expect(JSON.parse(String(init?.body))).toEqual({
      audio: btoa('voice'),
      mimeType: 'audio/webm',
      fileName: 'recording.webm',
      language: 'en',
    });
    expect(init?.signal).toBeInstanceOf(AbortSignal);
  });
});

describe('a transcription that failed', () => {
  it.each([
    ['ASR_INPUT_TOO_LARGE', 'voice.error.tooLarge'],
    ['TRANSCRIPTION_FAILED', 'voice.error.failed'],
  ])('is told in the language of the user: %s', async (code, sentence) => {
    vi.mocked(fetch).mockResolvedValueOnce(
      Response.json({ error: { code, message: 'internal' } }, { status: 500 }),
    );
    await render();
    await act(async () => recorder.startRecording());
    await act(async () => recorder.stopRecording());
    await vi.waitFor(() => expect(onError).toHaveBeenCalledWith(sentence));
  });
});
