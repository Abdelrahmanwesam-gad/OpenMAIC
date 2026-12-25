/**
 * The saver of each course this tab opened. Opening a course again puts a new
 * one in its place; the one before keeps the changes it still has to send.
 */
import { isStageDeleted } from '@/lib/utils/deleted-stages';

import type { CourseSaver } from './course-saver';

const savers = new Map<string, CourseSaver>();
/** Those that asked the user something, also after their course was left. */
const asking = new Set<CourseSaver>();

export function courseSaver(stageId: string): CourseSaver | undefined {
  return savers.get(stageId);
}

export function setCourseSaver(saver: CourseSaver): void {
  savers.set(saver.stageId, saver);
}

export function recordQuestion(saver: CourseSaver): void {
  asking.add(saver);
}

/** Whether a page of any course still waits for the user to choose a version. */
export function awaitsChoice(): boolean {
  for (const saver of asking) {
    if (saver.conflicts.size === 0 || isStageDeleted(saver.stageId)) asking.delete(saver);
  }
  return asking.size > 0;
}

/** @internal Test-only: forget every opened course. */
export function resetCourseSaversForTests(): void {
  savers.clear();
  asking.clear();
}
