// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { isVoiceUnavailableCode } from '@/lib/audio/provider-error';
import { speechErrorCode, synthesizeSpeech, transcribeRecording } from '@/lib/speech-client';

const request = vi.fn<typeof fetch>();
const sent = () => JSON.parse(String(request.mock.calls.at(-1)?.[1]?.body));

beforeEach(() => vi.stubGlobal('fetch', request));
afterEach(() => {
  request.mockReset();
  vi.unstubAllGlobals();
});

it("speaks as the page's own owner, no faster than the contract takes", async () => {
  request.mockImplementation(async () => Response.json({ audio: 'AQI=', format: 'mp3' }));
  const caller = new AbortController();
  const speech = await synthesizeSpeech({ text: 'Hello', speed: 1.5 }, caller.signal);
  expect(speech).toEqual({ audio: 'AQI=', format: 'mp3' });
  const [url, init] = request.mock.calls[0]!;
  expect(url).toBe('/api/v1/speech');
  expect(init).toMatchObject({ method: 'POST', credentials: 'include', cache: 'no-store' });
  expect(sent()).toEqual({ text: 'Hello', speed: 1.5 });

  await synthesizeSpeech({ text: 'Hello', speed: 10 });
  expect(sent()).toEqual({ text: 'Hello', speed: 4 });
});

it('gives a refusal the code by which a caller chooses another voice', async () => {
  request.mockResolvedValue(
    Response.json(
      { error: { code: 'TTS_VOICE_UNAVAILABLE', message: 'No such voice' } },
      { status: 404 },
    ),
  );
  const error = await synthesizeSpeech({ text: 'Hello' }).catch((caught: unknown) => caught);
  expect(error).toMatchObject({ status: 404, errorCode: 'TTS_VOICE_UNAVAILABLE' });
  expect(isVoiceUnavailableCode(speechErrorCode(error))).toBe(true);
});

it('leaves a lost connection and a cancelled call as they are', async () => {
  const lost = new TypeError('Failed to fetch');
  request.mockRejectedValue(lost);
  await expect(synthesizeSpeech({ text: 'Hello' })).rejects.toBe(lost);
  expect(speechErrorCode(lost)).toBeUndefined();
});

it('does not send a recording too large for any service', async () => {
  const recording = new Blob(['a'], { type: 'audio/webm' });
  Object.defineProperty(recording, 'size', { value: 25 * 1024 * 1024 + 1 });
  const error = await transcribeRecording(recording, {}).catch((caught: unknown) => caught);
  expect(speechErrorCode(error)).toBe('ASR_INPUT_TOO_LARGE');
  expect(request).not.toHaveBeenCalled();
});
