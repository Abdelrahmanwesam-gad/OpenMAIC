/**
 * Speech, transcription and the voices of the speech service. Nothing is
 * stored, so none of these is a command: each is one call to the service, made
 * for the owner and ended with the request.
 */
import { json, refuse, type ErrorResult, type OperationHandler } from '@/runtime/server/handler';
import {
  synthesizeSpeech as synthesize,
  transcribe as transcribeAudio,
} from '@/lib/server/audio/speech';
import { SpeechRefusal } from '@/lib/server/audio/speech-call';
import {
  deleteVoice as removeVoice,
  listVoices as readVoices,
  registerVoice as enrollVoice,
} from '@/lib/server/audio/voices';

import { commonRefusal } from './owner-command';

/** The refusal `error` stands for; any other error is the transport's to answer. */
function refused(error: unknown): ErrorResult {
  const refusal =
    error instanceof SpeechRefusal
      ? refuse(error.status, error.code, error.message)
      : commonRefusal(error);
  if (!refusal) throw error;
  return refusal;
}

export const synthesizeSpeech: OperationHandler<'synthesizeSpeech'> = ({ caller, body, signal }) =>
  synthesize(caller.principal, body, signal).then((speech) => json(200, speech), refused);

export const transcribe: OperationHandler<'transcribe'> = ({ caller, body, signal }) =>
  transcribeAudio(caller.principal, body, signal).then((result) => json(200, result), refused);

export const listVoices: OperationHandler<'listVoices'> = ({ caller, query, signal }) =>
  readVoices(caller.principal, query, signal).then((list) => json(200, list), refused);

export const registerVoice: OperationHandler<'registerVoice'> = ({ caller, body, signal }) =>
  enrollVoice(caller.principal, body, signal).then((voice) => json(200, voice), refused);

export const deleteVoice: OperationHandler<'deleteVoice'> = ({ caller, params, body, signal }) =>
  removeVoice(caller.principal, params.id!, body, signal).then(
    (deleted) => json(200, deleted),
    refused,
  );
