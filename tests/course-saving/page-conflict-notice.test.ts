// @vitest-environment jsdom

/** The question about a page changed in two places, as the user sees and answers it. */
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { Toaster } from 'sonner';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/course-saving/open-course', () => ({ saveAfterChoice: vi.fn(async () => {}) }));

import type { PageConflict, PageConflictKind } from '@/lib/course-saving/course-saver';
import { saveAfterChoice } from '@/lib/course-saving/open-course';
import { askAboutPage } from '@/lib/course-saving/page-conflict-notice';
import i18n from '@/lib/i18n/config';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: ReturnType<typeof createRoot>;
let serial = 0;

function conflictOf(kind: PageConflictKind) {
  const settleConflict = vi.fn(async (conflict: PageConflict, _keep: 'mine' | 'theirs') => {
    conflict.saver.conflicts.delete(conflict.sceneId);
  });
  const saver = { stageId: `course-${(serial += 1)}`, conflicts: new Map(), settleConflict };
  const conflict = { saver, sceneId: 'a', kind, position: 3 } as unknown as PageConflict;
  saver.conflicts.set('a', conflict);
  return { conflict, settleConflict };
}

const button = (label: string) =>
  [...document.querySelectorAll('button')].find(({ textContent }) => textContent === label);
/** The toast comes and goes a moment after it was asked to. */
const eventually = (check: () => void) =>
  vi.waitFor(async () => {
    await act(async () => {});
    check();
  });
async function click(label: string) {
  await eventually(() => expect(button(label)).toBeDefined());
  await act(async () => button(label)!.click());
}

beforeEach(async () => {
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, addListener() {} }));
  await i18n.changeLanguage('en-US');
  root = createRoot(document.body.appendChild(document.createElement('div')));
  await act(async () => root.render(createElement(Toaster)));
});
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe('the question about a page', () => {
  it.each([
    ['changed', 'Page 3 was also changed elsewhere', 'Mine', 'The other'],
    ['removed-here', 'You deleted page 3', 'Delete', 'Keep'],
    ['removed-there', 'Page 3 was deleted elsewhere', 'Keep', 'Delete'],
  ] as const)('answers what each button says (%s)', async (kind, text, mine, theirs) => {
    for (const [label, keep] of [
      [mine, 'mine'],
      [theirs, 'theirs'],
    ] as const) {
      const { conflict, settleConflict } = conflictOf(kind);
      await act(async () => askAboutPage(conflict));
      await act(async () => vi.waitFor(() => expect(document.body.textContent).toContain(text)));
      await click(label);
      expect(settleConflict).toHaveBeenCalledExactlyOnceWith(conflict, keep);
      expect(saveAfterChoice).toHaveBeenLastCalledWith(conflict);
      await eventually(() => expect(button(label)).toBeUndefined());
    }
  });

  it('asks again when the page could not be read', async () => {
    const { conflict, settleConflict } = conflictOf('changed');
    settleConflict.mockRejectedValueOnce(new Error('offline'));
    await act(async () => askAboutPage(conflict));
    await click('The other');
    await act(async () => new Promise((resolve) => setTimeout(resolve, 900)));
    await click('The other');
    expect(settleConflict).toHaveBeenCalledTimes(2);
    expect(saveAfterChoice).toHaveBeenCalledOnce();
  });
});
