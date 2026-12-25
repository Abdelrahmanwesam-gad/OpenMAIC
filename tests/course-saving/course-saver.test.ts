import { beforeEach, describe, expect, it, vi } from 'vitest';

const { hydrate } = vi.hoisted(() => ({ hydrate: vi.fn() }));
vi.mock('@/lib/pbl/v2/runtime/hydration', () => ({ hydratePBLScenesFromRuntime: hydrate }));

import { CourseSaver, type PageConflict } from '@/lib/course-saving/course-saver';
import type { Scene, Stage } from '@/lib/types/stage';
import { FakeCourseRuntime } from '@/tests/helpers/fake-course-runtime';

const stage = { id: 'course', name: 'Course', createdAt: 1, updatedAt: 1 } as Stage;
const page = (title: string) =>
  ({
    id: 'a',
    stageId: 'course',
    type: 'quiz',
    title,
    order: 1,
    content: { type: 'quiz', questions: [] },
  }) as unknown as Scene;

beforeEach(() => {
  hydrate.mockReset().mockImplementation(async (_id: string, scenes: Scene[]) => scenes);
});

describe('the answer to a question about a page', () => {
  it('leaves the question open when the other version cannot be shown', async () => {
    const runtime = new FakeCourseRuntime();
    vi.stubGlobal('fetch', runtime.fetch);
    runtime.seed(stage, [page('Before')]);
    let scenes = [page('Mine')];
    const asked: PageConflict[] = [];
    const saver = new CourseSaver(
      'course',
      {
        pages: new Map([['a', { scene: page('Before'), order: 1, seq: 1 }]]),
        gone: new Set(),
        stage,
        outline: undefined,
      },
      (conflict) => asked.push(conflict),
    );
    const source = {
      read: () => ({ stage, scenes }),
      replacePages: (pages: ReadonlyMap<string, Scene | null>) => {
        scenes = scenes.flatMap((scene) => pages.get(scene.id) ?? []);
      },
    };
    const save = () =>
      saver.save(
        source,
        { pages: new Set(['a']), structure: false, stage: false, outline: false },
        () => false,
      );
    runtime.putScene('course', page('Theirs'));
    await save();
    expect(asked).toHaveLength(1);

    hydrate.mockRejectedValueOnce(new Error('unreachable'));
    await expect(saver.settleConflict(asked[0]!, 'theirs')).rejects.toThrow('unreachable');
    expect(saver.conflicts.get('a')).toBe(asked[0]);
    // Until it is answered nothing is written over the other version.
    scenes = [page('Mine, edited')];
    await save();
    expect(runtime.scene('course', 'a')?.title).toBe('Theirs');

    await saver.settleConflict(asked[0]!, 'theirs');
    expect(saver.conflicts.size).toBe(0);
    expect(scenes[0]!.title).toBe('Theirs');
    vi.unstubAllGlobals();
  });
});

describe('leaving the page', () => {
  it('asks when only the learner’s part of a project changed', () => {
    const project = {
      ...page('Project'),
      type: 'pbl',
      content: { type: 'pbl', projectConfig: {} },
    } as unknown as Scene;
    const saver = new CourseSaver(
      'course',
      {
        pages: new Map([['a', { scene: project, order: 1, seq: 1 }]]),
        gone: new Set(),
        stage,
        outline: undefined,
      },
      () => undefined,
    );
    const leave = (pages: string[]) =>
      saver.saveOnUnload(
        { stage, scenes: [project] },
        { pages: new Set(pages), structure: false, stage: false, outline: false },
      );
    // The course itself is as the server has it.
    expect(leave(['a'])).toEqual({ losesChanges: true, settled: null });
    expect(leave([])).toEqual({ losesChanges: false, settled: null });
  });
});
