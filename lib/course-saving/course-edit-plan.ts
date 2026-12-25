/**
 * What separates the course in this tab from the course on the server, as one
 * edit of the Runtime (`POST /v1/courses/{id}/edit`).
 *
 * The tab keeps a copy of what it last knew the server to hold: each page with
 * its revision. An edit names only what differs from that copy, so a page the
 * tab has never held is neither written nor removed, and each page it writes or
 * removes carries the revision it started from.
 */
import type { SceneOutline } from '@/lib/types/generation';
import type { Scene, Stage } from '@/lib/types/stage';
import { isSamePage } from '@/lib/edit/scene-echo';
import { sameField } from '@/lib/edit/course-timeline';
import { pblSceneAsPersisted } from '@/lib/pbl/v2/runtime/persisted-scene';
import type { EditCourseBody } from '@/runtime/contract/generated/sdk';

export interface PageCopy {
  /** The page as the server holds it, in the form the tab saved or read. */
  readonly scene: Scene;
  readonly order: number;
  /** Null when the revision is not known: the page is read before it is written. */
  readonly seq: number | null;
}

export interface CourseOutlineState {
  readonly outlines: readonly SceneOutline[];
  readonly generationComplete?: boolean;
}

/** What this tab last knew the server to hold. */
export interface CourseCopy {
  readonly pages: Map<string, PageCopy>;
  /** Pages that were in the course before: written again, their revision goes on from there. */
  readonly gone: Set<string>;
  stage: Stage;
  outline: CourseOutlineState | undefined;
}

export interface CourseContent {
  readonly stage: Stage;
  readonly scenes: readonly Scene[];
  readonly outline?: CourseOutlineState;
}

/** What the user touched since the last save. */
export interface CourseChanges {
  readonly pages: ReadonlySet<string>;
  /** Pages were added, removed or put in another order. */
  readonly structure: boolean;
  readonly stage: boolean;
  readonly outline: boolean;
}

export interface CourseEditPlan {
  readonly body: EditCourseBody;
  /** The pages written, as the tab holds them. */
  readonly written: readonly Scene[];
  readonly stage?: Stage;
  readonly outline?: CourseOutlineState;
  /** The revision each moved page was at, as far as this tab knew. */
  readonly movedFrom: ReadonlyMap<string, number | null>;
  /** Pages to write or remove whose revision is not known yet. */
  readonly unknown: readonly string[];
}

/** Set by the server, or saved on their own (the name, `renameCourse`). */
const FIXED_STAGE_FIELDS = new Set(['id', 'name', 'createdAt', 'updatedAt']);

/** The fields that differ; one that is gone is null. */
function changedFields(
  from: object | undefined,
  to: object,
  fixed: ReadonlySet<string> = new Set(),
): Record<string, unknown> | undefined {
  const before = (from ?? {}) as Record<string, unknown>;
  const after = to as Record<string, unknown>;
  const names = [...new Set([...Object.keys(before), ...Object.keys(after)])];
  const changed = names.filter((name) => !fixed.has(name) && !sameField(before[name], after[name]));
  if (changed.length === 0) return undefined;
  return Object.fromEntries(changed.map((name) => [name, after[name] ?? null]));
}

/** The order of each page, no two alike: pages of an old course may share one. */
function distinctOrders(scenes: readonly Pick<Scene, 'id' | 'order'>[]): Map<string, number> {
  let last = -Infinity;
  const sorted = [...scenes].sort((a, b) => a.order - b.order);
  return new Map(
    sorted.map((scene) => {
      last = scene.order > last ? scene.order : last + 1;
      return [scene.id, last];
    }),
  );
}

/** The edit that brings the server to `content`, or null when nothing differs. */
export function planCourseEdit(
  copy: CourseCopy,
  content: CourseContent,
  changes: CourseChanges,
  /** Pages that wait for the user's choice between two versions. */
  conflicted: ReadonlySet<string> = new Set(),
): CourseEditPlan | null {
  const now = Date.now();
  // Pages sharing a place on the server are set apart when one is written, or the
  // server would put the others last. Only a tab that changed the order says more.
  const orders = distinctOrders(
    changes.structure
      ? content.scenes
      : content.scenes.map(({ id, order }) => ({ id, order: copy.pages.get(id)?.order ?? order })),
  );
  const scenes: NonNullable<EditCourseBody['scenes']> = [];
  const moved: NonNullable<EditCourseBody['moved']> = [];
  const removed: NonNullable<EditCourseBody['removed']> = [];
  const movedFrom = new Map<string, number | null>();
  const written: Scene[] = [];
  const unknown: string[] = [];

  for (const scene of content.scenes) {
    const known = copy.pages.get(scene.id);
    const touched = changes.pages.has(scene.id);
    const order = orders.get(scene.id)!;
    const blocked = conflicted.has(scene.id);
    if (blocked && !known) continue;
    const isWritable = !blocked && (touched || changes.structure);
    if (isWritable && !(known && isSamePage(known.scene, scene, { measured: touched }))) {
      const page = {
        // The learner's part of a project is stored apart from the course.
        ...pblSceneAsPersisted(scene),
        stageId: content.stage.id,
        order,
        createdAt: scene.createdAt || now,
        updatedAt: scene.updatedAt || now,
      };
      if (known && known.seq === null) unknown.push(scene.id);
      written.push(page);
      scenes.push({ id: scene.id, baseSeq: known?.seq ?? 0, content: page as never });
    } else if (known && known.order !== order) {
      moved.push({ id: scene.id, order });
      movedFrom.set(scene.id, known.seq);
    }
  }
  if (!changes.structure && scenes.length === 0) {
    moved.length = 0;
    movedFrom.clear();
  }
  if (changes.structure) {
    const present = new Set(content.scenes.map((scene) => scene.id));
    for (const [id, { seq }] of copy.pages) {
      if (present.has(id) || conflicted.has(id)) continue;
      if (seq === null) unknown.push(id);
      removed.push({ id, baseSeq: seq ?? 0 });
    }
  }
  const stage = changes.stage
    ? changedFields(copy.stage, content.stage, FIXED_STAGE_FIELDS)
    : undefined;
  const outline =
    changes.outline && content.outline
      ? changedFields(copy.outline, {
          outlines: content.outline.outlines,
          generationComplete: !!content.outline.generationComplete,
        })
      : undefined;
  if (scenes.length + moved.length + removed.length === 0 && !stage && !outline) return null;
  return {
    body: {
      ...(scenes.length > 0 ? { scenes } : {}),
      ...(moved.length > 0 ? { moved } : {}),
      ...(removed.length > 0 ? { removed } : {}),
      ...(stage ? { stage } : {}),
      ...(outline ? { outline } : {}),
    },
    written,
    ...(stage ? { stage: content.stage } : {}),
    ...(outline ? { outline: content.outline } : {}),
    movedFrom,
    unknown,
  };
}

/** The edit was applied: each page it named is one revision further. */
export function recordAppliedEdit(copy: CourseCopy, plan: CourseEditPlan): void {
  const { scenes = [], moved = [], removed = [] } = plan.body;
  // A copy read while the edit was on its way is the newer one.
  const isNewer = (id: string, seq: number) => (copy.pages.get(id)?.seq ?? -1) > seq;
  scenes.forEach(({ id, baseSeq }, index) => {
    if (isNewer(id, baseSeq + 1)) return;
    const seq = baseSeq === 0 && copy.gone.has(id) ? null : baseSeq + 1;
    const scene = plan.written[index]!;
    copy.pages.set(id, { scene, order: scene.order, seq });
  });
  for (const { id, order } of moved) {
    const known = copy.pages.get(id);
    if (!known || known.seq !== plan.movedFrom.get(id)) continue;
    copy.pages.set(id, { ...known, order, seq: known.seq === null ? null : known.seq + 1 });
  }
  for (const { id } of removed) forgetPage(copy, id);
  if (plan.stage) copy.stage = plan.stage;
  if (plan.outline) copy.outline = plan.outline;
}

export function forgetPage(copy: CourseCopy, id: string): void {
  if (copy.pages.delete(id)) copy.gone.add(id);
}
