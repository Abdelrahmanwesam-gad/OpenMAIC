/**
 * A change this tab makes to a course on the server without having it on
 * screen, such as the address of a picture that was stored after the user left.
 */
import { getDocumentStore } from '@/lib/document-store/store';
import type { Scene } from '@/lib/types/stage';
import { isStageDeleted } from '@/lib/utils/deleted-stages';

import { CourseSaver } from './course-saver';
import type { CourseContent } from './course-edit-plan';

/** How often the course is read again when the same page changes meanwhile. */
const MAX_READS = 4;

/**
 * Read the course, let `change` make its change in place, and save what came
 * of it. `change` answers whether it changed anything. False when there was
 * nothing to change, or the course is gone.
 */
export async function changeStoredCourse(
  stageId: string,
  change: (content: { stage: CourseContent['stage']; scenes: Scene[] }) => boolean,
): Promise<boolean> {
  for (let read = 0; read < MAX_READS; read += 1) {
    const stored = await getDocumentStore().loadDocument(stageId);
    if (!stored) return false;
    let content = structuredClone({ stage: stored.stage, scenes: stored.scenes as Scene[] });
    if (!change(content)) return false;
    const saver = new CourseSaver(
      stageId,
      {
        pages: new Map(
          (stored.scenes as Scene[]).map((scene) => [
            scene.id,
            { scene, order: scene.order, seq: null },
          ]),
        ),
        gone: new Set(),
        stage: stored.stage,
        outline: undefined,
      },
      () => undefined,
    );
    const saved = await saver.save(
      {
        read: () => content,
        replacePages(pages) {
          content = {
            ...content,
            scenes: content.scenes.flatMap(
              (scene) => pages.get(scene.id) ?? (pages.has(scene.id) ? [] : scene),
            ),
          };
        },
      },
      {
        pages: new Set(content.scenes.map((scene) => scene.id)),
        structure: false,
        stage: true,
        outline: false,
      },
      () => isStageDeleted(stageId),
    );
    // Someone changed the very same part since the read: make the change again on theirs.
    if (saver.conflicts.size === 0) return saved;
  }
  throw new Error(`Course ${stageId} keeps changing on the server`);
}
