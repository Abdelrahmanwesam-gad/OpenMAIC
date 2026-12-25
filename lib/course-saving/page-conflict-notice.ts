'use client';

/**
 * A page changed here and elsewhere at the same time: the user says which
 * version stays. The question waits as long as it takes; everything else goes
 * on being saved meanwhile.
 */
import { toast } from 'sonner';

import i18n from '@/lib/i18n/config';

import type { PageConflict, PageConflictKind } from './course-saver';
import { saveAfterChoice } from './open-course';

const TEXT: Record<PageConflictKind, { title: string; mine: string; theirs: string }> = {
  changed: { title: 'changed', mine: 'useMine', theirs: 'useTheirs' },
  'removed-here': { title: 'removedHere', mine: 'remove', theirs: 'keep' },
  'removed-there': { title: 'removedThere', mine: 'keep', theirs: 'remove' },
};

export function askAboutPage(conflict: PageConflict): void {
  const { saver, sceneId, kind, position } = conflict;
  const id = `page-conflict:${saver.stageId}:${sceneId}`;
  const text = TEXT[kind];
  const t = (key: string) => i18n.t(`classroom.pageConflict.${key}`, { page: position });
  const choose = (keep: 'mine' | 'theirs') => async () => {
    try {
      await saver.settleConflict(conflict, keep);
      await saveAfterChoice(conflict);
    } catch {
      // The page could not be read just now: the question stays open.
      if (saver.conflicts.get(sceneId) === conflict) askAboutPage(conflict);
    }
  };
  toast.warning(t(text.title), {
    id,
    duration: Infinity,
    dismissible: false,
    action: { label: t(text.mine), onClick: choose('mine') },
    cancel: { label: t(text.theirs), onClick: choose('theirs') },
  });
}
