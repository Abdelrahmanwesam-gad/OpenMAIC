/**
 * The edit command of a course: pages written, moved and removed, fields of the
 * course and of its outline, applied together or not at all.
 *
 * A page is written or removed only while it is at the revision its author
 * started from, so an edit never replaces a change its author has not seen.
 * Pages are compared one by one: edits of different pages both land. The
 * comparison and the change are made under the course's ownership row, which
 * every writer of the course takes (`owner-bound-document-store.ts`).
 */
import { encodeJson } from '@openmaic/storage/pg-json';

import type { AppStage } from '@/lib/document-store/persistence-types';
import { validateAppScene } from '@/lib/document-store/validators';
import {
  isStorableText,
  type CourseEdit,
  type FieldPatch,
} from '@/lib/persistence/owner-bound-document-store';
import type { AcceptedCommand } from '@/lib/persistence/runtime-commands';
import { forgetOldCommandsIn } from '@/lib/persistence/runtime-commands';
import type { OwnerPrincipal } from '@/lib/server/identity/types';
import type { AppScene } from '@/lib/types/stage';
import type { EditCourseBody } from '@/runtime/contract';

import { applyCourseCommandOnce } from './keyed-commands';

/** The edit is not one a course can take, whatever is stored. */
export class InvalidCourseEditError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidCourseEditError';
  }
}

/** Set by the server, or by a command of their own. */
const FIXED_STAGE_FIELDS = ['id', 'name', 'createdAt', 'updatedAt'];
const FIXED_OUTLINE_FIELDS = ['createdAt', 'updatedAt'];

/** What PostgreSQL cannot hold in a text becomes U+FFFD: one such character must not block a save. */
const storable = <T>(value: T): T => JSON.parse(encodeJson(value, 'course edit')) as T;

function fields(
  name: string,
  patch: Record<string, unknown> | undefined,
  fixed: readonly string[],
): FieldPatch | undefined {
  if (!patch) return undefined;
  const refused = fixed.find((field) => Object.hasOwn(patch, field));
  if (refused) throw new InvalidCourseEditError(`${name}.${refused} cannot be set by an edit`);
  return Object.keys(patch).length > 0 ? storable(patch) : undefined;
}

/** The edit as the store takes it, or {@link InvalidCourseEditError}. Reads nothing. */
export function checkCourseEdit(courseId: string, body: EditCourseBody): CourseEdit<AppScene> {
  const { scenes = [], moved = [], removed = [] } = body;
  const named = new Set<string>();
  for (const { id } of [...scenes, ...moved, ...removed]) {
    if (!isStorableText(id)) throw new InvalidCourseEditError('a page id cannot be stored');
    if (named.has(id)) throw new InvalidCourseEditError('a page is named twice');
    named.add(id);
  }
  const orders = new Set<number>();
  const takeOrder = (order: number) => {
    if (orders.has(order)) throw new InvalidCourseEditError('two pages have the same order');
    orders.add(order);
  };
  for (const { order } of moved) takeOrder(order);
  const written = scenes.map(({ id, baseSeq, content }, index) => {
    const scene = storable(content) as unknown as AppScene;
    const check = validateAppScene(scene);
    if (!check.valid) {
      const { path, message } = check.errors[0]!;
      throw new InvalidCourseEditError(`scenes[${index}].content${path}: ${message}`);
    }
    if (scene.id !== id || scene.stageId !== courseId) {
      throw new InvalidCourseEditError(`scenes[${index}].content belongs to another page`);
    }
    takeOrder(scene.order);
    return { baseSeq, scene };
  });
  return {
    scenes: written,
    moved,
    removed,
    stage: fields('stage', body.stage, FIXED_STAGE_FIELDS) as FieldPatch<AppStage> | undefined,
    outline: fields('outline', body.outline, FIXED_OUTLINE_FIELDS),
  };
}

/**
 * How long the key of an edit of existing pages is kept. An editor saves after
 * every pause in typing, so these are most of an owner's commands. Their key
 * only spares a client that lost an answer a conflict with its own edit, and
 * clients resend within seconds or when a laptop wakes up; after that the page
 * revisions still refuse a second application.
 */
export const EDIT_KEY_KEPT_MS = 24 * 60 * 60 * 1000;

/**
 * Whether the revisions of its pages refuse the edit once it was applied. A page
 * it wrote is past its `baseSeq` for good; one it removed may come back.
 */
function isGuardedByRevisions({ scenes, moved, stage, outline }: CourseEdit<AppScene>): boolean {
  return (
    scenes.length > 0 &&
    scenes.every(({ baseSeq }) => baseSeq > 0) &&
    moved.length === 0 &&
    !stage &&
    !outline
  );
}

export async function editCourseOnce(
  principal: OwnerPrincipal,
  key: string,
  courseId: string,
  body: EditCourseBody,
): Promise<AcceptedCommand> {
  const edit = checkCourseEdit(courseId, body);
  // Only the keys of guarded edits are ever forgotten.
  const action = isGuardedByRevisions(edit) ? 'edit-pages' : 'edit';
  return applyCourseCommandOnce(
    principal,
    { type: 'course', action, target: courseId, key, request: body },
    async (documents, tx) => {
      await forgetOldCommandsIn(tx, {
        type: 'course',
        action: 'edit-pages',
        keepMs: EDIT_KEY_KEPT_MS,
      });
      await documents.editDocument(courseId, edit);
    },
  );
}
