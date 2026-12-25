/**
 * Speech as the browser calls it: the `speech` operations of the Runtime
 * contract, which the web server forwards under `/api/v1`. The model settings
 * name the service, model and key on the server.
 */
import {
  createRuntimeClient,
  RuntimeApiError,
  type SynthesizedSpeech,
  type SynthesizeSpeechBody,
  type TranscribeBody,
} from '@/runtime/contract/generated/sdk';
import { MAX_RECORDING_BYTES } from '@/lib/audio/wav-validate';

/** No token: the web server resolves the owner from the page's own identity. */
export const speechRuntime = createRuntimeClient({
  baseUrl: '/api',
  fetch: (url, init) => fetch(url, { ...init, credentials: 'include', cache: 'no-store' }),
});

/** The code of a refusal; undefined for any other failure, such as a lost connection. */
export function speechErrorCode(error: unknown): string | undefined {
  return error instanceof RuntimeApiError ? error.code : undefined;
}

/** The fastest speech the contract takes; the browser's own speech goes further. */
const MAX_SPEED = 4;

/** Speak a text. A refusal has its code as `errorCode`, by which callers choose what follows. */
export async function synthesizeSpeech(
  body: SynthesizeSpeechBody,
  signal?: AbortSignal,
): Promise<SynthesizedSpeech> {
  const speed = body.speed && Math.min(body.speed, MAX_SPEED);
  try {
    return await speechRuntime.synthesizeSpeech({ body: { ...body, speed } }, { signal });
  } catch (error) {
    if (!(error instanceof RuntimeApiError)) throw error;
    throw Object.assign(error, { errorCode: error.code });
  }
}

export function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error || new Error('Failed to read the recording'));
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : '';
      resolve(result.slice(result.indexOf(',') + 1));
    };
    reader.readAsDataURL(blob);
  });
}

/** Write down what a recording says. One too large for any service is not sent. */
export async function transcribeRecording(
  recording: Blob,
  request: Pick<TranscribeBody, 'fileName' | 'language' | 'preview'>,
  signal?: AbortSignal,
): Promise<string> {
  if (recording.size > MAX_RECORDING_BYTES) {
    throw new RuntimeApiError(413, 'ASR_INPUT_TOO_LARGE', 'The recording is too large');
  }
  const { text } = await speechRuntime.transcribe(
    {
      body: {
        audio: await blobToBase64(recording),
        mimeType: recording.type || 'application/octet-stream',
        ...request,
      },
    },
    { signal },
  );
  return text;
}
