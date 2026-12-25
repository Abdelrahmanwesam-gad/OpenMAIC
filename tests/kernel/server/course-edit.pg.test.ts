/**
 * `POST /v1/courses/{id}/edit` over the Runtime's HTTP entry on PostgreSQL:
 * an edit is applied whole or not at all, never replaces a page its author has
 * not seen, never removes a page it does not name, and is applied once however
 * often it is sent.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { claimOwner } from '@/lib/persistence/owner-claims';
import { EDIT_KEY_KEPT_MS } from '@/lib/server/courses/edit';
import { getOwnerScopedDocumentStore } from '@/lib/server/agent-runtime/owner-scoped-documents';
import { createGenerationRun, generateRunId } from '@/lib/server/generation/run/store';
import {
  RuntimeApiError,
  type EditCourseBody,
  type RuntimeClient,
} from '@/runtime/contract/generated/sdk';

import { bootKernel, type Kernel } from './_kernel';

const CONFLICT = { status: 409, code: 'COURSE_CONFLICT' };
const INVALID = { status: 400, code: 'INVALID_REQUEST' };
const NOT_FOUND = { status: 404, code: 'NOT_FOUND' };

let serial = 0;
const newKey = () => `key-${(serial += 1)}`;

async function refusal(call: Promise<unknown>) {
  const error = await call.then(
    () => undefined,
    (caught: unknown) => caught,
  );
  expect(error).toBeInstanceOf(RuntimeApiError);
  const { status, code } = error as RuntimeApiError;
  return { status, code };
}

const page = (stageId: string, id: string, order: number, extra: object = {}) => ({
  id,
  stageId,
  type: 'quiz',
  title: `Page ${id}`,
  order,
  content: { type: 'quiz', questions: [] },
  ...extra,
});

describe.skipIf(!process.env.PG_CONTRACT_URL)('editing a course over the Runtime entry', () => {
  let kernel: Kernel;
  let ownerId: string;
  let client: RuntimeClient;
  let id: string;

  beforeAll(async () => {
    kernel = await bootKernel('openmaic_kernel_course_edit_test');
  });
  afterAll(() => kernel?.close());

  beforeEach(async () => {
    ownerId = `editor-${(serial += 1)}`;
    client = kernel.as(ownerId);
    id = `course-${serial}`;
    const store = await getOwnerScopedDocumentStore(ownerId);
    await store.saveDocument({
      stage: { id, name: 'Plants', createdAt: 1, updatedAt: 1, style: 'plain', whiteboard: [] },
      scenes: [page(id, 'a', 1), page(id, 'b', 2), page(id, 'c', 3)],
      outline: {
        outlines: [],
        producer: 'server-job',
        requirement: 'r',
        createdAt: 1,
        updatedAt: 1,
      },
    } as never);
  });

  const edit = (body: EditCourseBody, idempotencyKey = newKey(), as = client) =>
    as.editCourse({ id, idempotencyKey, body });
  const write = (sceneId: string, baseSeq: number, order: number, extra: object = {}) => ({
    id: sceneId,
    baseSeq,
    content: page(id, sceneId, order, extra),
  });
  /** The pages as `id@order:seq`, in order. */
  const pages = async () =>
    (await client.getCourseSnapshot({ id })).scenes.map(
      ({ id: sceneId, order, seq }) => `${sceneId}@${order}:${seq}`,
    );
  const document = async () =>
    (await (await getOwnerScopedDocumentStore(ownerId)).loadDocument(id))!;
  const titleOf = async (sceneId: string) =>
    (await document()).scenes.find((scene) => scene.id === sceneId)?.title;

  it('writes, moves, adds and removes pages at once, each to the next seq', async () => {
    const before = await client.getCourseSnapshot({ id });
    const receipt = await edit({
      scenes: [write('a', 1, 1, { title: 'Edited' }), write('new', 0, 2)],
      moved: [
        { id: 'c', order: 3 },
        { id: 'gone', order: 9 },
      ],
      removed: [
        { id: 'b', baseSeq: 1 },
        { id: 'gone-too', baseSeq: 4 },
      ],
    });
    expect(receipt).toMatchObject({ duplicate: false, resource: { type: 'course', id } });
    expect(await pages()).toEqual(['a@1:2', 'new@2:1', 'c@3:2']);
    const after = await client.getCourseSnapshot({ id });
    expect(after.seq).toBe(receipt.seq);
    expect(after.updatedAt).toBeGreaterThan(before.updatedAt);
    expect(after.name).toBe('Plants');
    expect(await titleOf('a')).toBe('Edited');
    expect((await document()).scenes.map(({ order }) => order)).toEqual([1, 2, 3]);
  });

  it('moves the modification time of the course when only a page changes', async () => {
    const before = await client.getCourseSnapshot({ id });
    const { seq } = await edit({ scenes: [write('a', 1, 1, { title: 'Edited' })] });
    const after = await client.getCourseSnapshot({ id });
    expect(after.updatedAt).toBeGreaterThan(before.updatedAt);
    expect(after.seq).toBe(seq);
  });

  it('refuses the whole edit when one of its pages has moved on', async () => {
    await edit({ scenes: [write('a', 1, 1, { title: 'First' })] });
    const before = await client.getCourseSnapshot({ id });
    for (const body of [
      { scenes: [write('a', 1, 1, { title: 'Late' }), write('b', 1, 2, { title: 'Late' })] },
      { scenes: [write('b', 1, 2)], removed: [{ id: 'a', baseSeq: 1 }] },
      { scenes: [write('b', 0, 2)], stage: { style: 'late' } },
      { scenes: [write('deleted', 3, 9)], outline: { requirement: 'late' } },
    ]) {
      expect(await refusal(edit(body))).toEqual(CONFLICT);
    }
    expect(await client.getCourseSnapshot({ id })).toEqual(before);
    expect((await document()).stage).toMatchObject({ style: 'plain' });
  });

  it('gives the key of a refused edit back', async () => {
    await edit({ scenes: [write('a', 1, 1)] });
    const key = newKey();
    expect(await refusal(edit({ scenes: [write('a', 1, 1)] }, key))).toEqual(CONFLICT);
    expect(await edit({ scenes: [write('a', 2, 1)] }, key)).toMatchObject({ duplicate: false });
  });

  it('takes edits of different pages made from the same state', async () => {
    await Promise.all([
      edit({ scenes: [write('a', 1, 1, { title: 'One' })] }),
      edit({ scenes: [write('b', 1, 2, { title: 'Two' })] }),
      edit({ scenes: [write('new-1', 0, 4)] }),
    ]);
    expect(await pages()).toEqual(['a@1:2', 'b@2:2', 'c@3:1', 'new-1@4:1']);
  });

  it('takes one of two edits of the same page sent together', async () => {
    const results = await Promise.allSettled(
      ['One', 'Two'].map((title) => edit({ scenes: [write('a', 1, 1, { title })] })),
    );
    expect(results.map(({ status }) => status).sort()).toEqual(['fulfilled', 'rejected']);
    const won = results.findIndex(({ status }) => status === 'fulfilled');
    expect(await titleOf('a')).toBe(['One', 'Two'][won]);
  });

  it('applies an edit once, whatever happened since, and names its pages once', async () => {
    const key = newKey();
    const body = { scenes: [write('new', 0, 4)] };
    const first = await edit(body, key);
    await edit({ removed: [{ id: 'new', baseSeq: 1 }] });
    expect(await edit(body, key)).toEqual({ ...first, duplicate: true });
    expect(await pages()).toEqual(['a@1:1', 'b@2:1', 'c@3:1']);
    expect(await refusal(edit({ scenes: [write('other', 0, 4)] }, key))).toEqual({
      status: 409,
      code: 'IDEMPOTENCY_KEY_REUSED',
    });
  });

  it('puts a removed page back, and its seq goes on', async () => {
    await edit({ removed: [{ id: 'b', baseSeq: 1 }] });
    expect(await refusal(edit({ scenes: [write('b', 2, 2)] }))).toEqual(CONFLICT);
    await edit({ scenes: [write('b', 0, 2)] });
    expect(await pages()).toEqual(['a@1:1', 'b@2:3', 'c@3:1']);
  });

  it('keeps a page the editor never saw, past the others when its position is taken', async () => {
    await edit({ scenes: [write('agent', 0, 4), write('agent-2', 0, 9)] });
    await edit({ scenes: [write('mine', 0, 4)], removed: [{ id: 'c', baseSeq: 1 }] });
    expect(await pages()).toEqual(['a@1:1', 'b@2:1', 'mine@4:1', 'agent-2@9:1', 'agent@10:2']);
    expect((await document()).scenes.at(-1)).toMatchObject({ id: 'agent', order: 10 });
  });

  it('moves a page without touching what another writer put in it', async () => {
    await edit({ scenes: [write('a', 1, 1, { title: 'Theirs' })] });
    await edit({
      moved: [
        { id: 'a', order: 5 },
        { id: 'b', order: 1 },
      ],
    });
    expect(await pages()).toEqual(['b@1:2', 'c@3:1', 'a@5:3']);
    expect(await titleOf('a')).toBe('Theirs');
  });

  it('writes a page that moves to where it is, so its seq can be told', async () => {
    await edit({ moved: [{ id: 'a', order: 1 }] });
    expect(await pages()).toEqual(['a@1:2', 'b@2:1', 'c@3:1']);
  });

  it('sets and drops fields of the course and its outline, and keeps the others', async () => {
    await edit({
      stage: { style: null, languageDirective: 'Use English.' },
      outline: { generationComplete: true },
    });
    const { stage, outline } = await document();
    expect(stage).toMatchObject({ name: 'Plants', languageDirective: 'Use English.' });
    expect(stage).not.toHaveProperty('style');
    expect(outline).toMatchObject({
      generationComplete: true,
      producer: 'server-job',
      requirement: 'r',
      createdAt: 1,
    });
    expect((await client.getCourseSnapshot({ id })).generationComplete).toBe(true);
    const meta = await kernel.pool.query(
      'SELECT generation_complete FROM stage_meta WHERE stage_id = $1',
      [id],
    );
    expect(meta.rows).toEqual([{ generation_complete: true }]);
  });

  it('refuses an edit no course can take', async () => {
    for (const body of [
      { stage: { name: 'New' } },
      { stage: { id: 'other' } },
      { outline: { createdAt: 5 } },
      { scenes: [{ id: 'a', baseSeq: 1, content: page(id, 'b', 1) }] },
      { scenes: [{ id: 'a', baseSeq: 1, content: page('other-course', 'a', 1) }] },
      { scenes: [{ id: 'a', baseSeq: 1, content: { id: 'a' } }] },
      { scenes: [write('a', 1, 1)], removed: [{ id: 'a', baseSeq: 1 }] },
      { scenes: [write('a', 1, 1), write('b', 1, 1)] },
      { scenes: [write('nul-\u0000', 0, 4)] },
      { scenes: [{ id: 'a', baseSeq: -1, content: page(id, 'a', 1) }] },
    ]) {
      expect(await refusal(edit(body as EditCourseBody))).toEqual(INVALID);
    }
    expect(await pages()).toEqual(['a@1:1', 'b@2:1', 'c@3:1']);
  });

  it('stores a character PostgreSQL has no text for as a replacement', async () => {
    await edit({ scenes: [write('a', 1, 1, { title: 'x\u0000y\ud800' })] });
    expect(await titleOf('a')).toBe('x\ufffdy\ufffd');
  });

  it('restricts the HTML of a slide, as every other write does', async () => {
    const text = (content: string) => ({
      type: 'slide',
      content: {
        type: 'slide',
        canvas: {
          id: 'canvas',
          viewportSize: 1000,
          viewportRatio: 0.5625,
          theme: {
            backgroundColor: '#fff',
            themeColors: ['#000'],
            fontColor: '#000',
            fontName: 'Inter',
          },
          elements: [
            {
              id: 't',
              type: 'text',
              left: 0,
              top: 0,
              width: 10,
              height: 10,
              rotate: 0,
              content,
              defaultFontName: 'Inter',
              defaultColor: '#000',
            },
          ],
        },
      },
    });
    await edit({ scenes: [write('a', 1, 1, text('<p onclick="x()">Hi</p><script>x</script>'))] });
    expect(JSON.stringify((await document()).scenes[0])).toContain('<p>Hi</p>');
    expect(JSON.stringify((await document()).scenes[0])).not.toMatch(/onclick|script/);
  });

  it('takes a page of 20 MB', async () => {
    await edit({ scenes: [write('a', 1, 1, { remark: 'x'.repeat(20_000_000) })] });
    expect(await pages()).toEqual(['a@1:2', 'b@2:1', 'c@3:1']);
  }, 60_000);

  it('brings a course of an older format up to date in the same write', async () => {
    await kernel.pool.query(`UPDATE document_stages SET data = data - 'dslVersion' WHERE id = $1`, [
      id,
    ]);
    expect(await refusal(edit({ scenes: [write('a', 7, 1)] }))).toEqual(CONFLICT);
    await edit({
      scenes: [write('a', 1, 1, { title: 'Edited' })],
      moved: [{ id: 'c', order: 2 }],
      removed: [{ id: 'b', baseSeq: 1 }],
      outline: { generationComplete: true },
    });
    expect(await pages()).toEqual(['a@1:2', 'c@2:2']);
    expect(await titleOf('a')).toBe('Edited');
    expect((await document()).outline).toMatchObject({
      generationComplete: true,
      producer: 'server-job',
    });
    // Current now: the next edit writes its page only.
    await edit({ scenes: [write('a', 2, 1)] });
    expect(await pages()).toEqual(['a@1:3', 'c@2:2']);
  });

  it('raises the revision of each page it names once, in a course of an older format too', async () => {
    const [a] = (await document()).scenes as unknown as Array<Record<string, unknown>>;
    const same = {
      scenes: [{ id: 'a', baseSeq: 1, content: a! }],
      moved: [{ id: 'b', order: 2 }],
    };
    await kernel.pool.query(`UPDATE document_stages SET data = data - 'dslVersion' WHERE id = $1`, [
      id,
    ]);
    await edit(same);
    expect(await pages()).toEqual(['a@1:2', 'b@2:2', 'c@3:1']);
    await edit({ ...same, scenes: [{ ...same.scenes[0]!, baseSeq: 2 }] });
    expect(await pages()).toEqual(['a@1:3', 'b@2:3', 'c@3:1']);
  });

  it('is refused for a course the owner may not change', async () => {
    const body = { scenes: [write('a', 1, 1)] };
    expect(await refusal(edit(body, newKey(), kernel.as('someone-else')))).toEqual(NOT_FOUND);
    await kernel.pool.query(
      `UPDATE document_stages SET data = data || '{"dslVersion":"99.0.0"}' WHERE id = $1`,
      [id],
    );
    expect(await refusal(edit(body))).toEqual({ status: 409, code: 'COURSE_VERSION_UNSUPPORTED' });
    await client.deleteCourse({ id, idempotencyKey: newKey() });
    expect(await refusal(edit(body))).toEqual(NOT_FOUND);
  });

  it('waits for the generation that writes the course', async () => {
    const run = await createGenerationRun(ownerId, { requirement: 'Teach' } as never, {
      id: generateRunId(),
      maxActiveRunsPerOwner: 5,
      maxWaitingRunsPerOwner: 5,
    });
    await kernel.pool.query(
      `UPDATE generation_runs SET stage_id = $2, state = 'generating' WHERE id = $1`,
      [run.id, id],
    );
    expect(await refusal(edit({ scenes: [write('a', 1, 1)] }))).toEqual({
      status: 409,
      code: 'COURSE_GENERATING',
    });
  });

  it('follows a visitor into the account, where a lost answer can be asked for again', async () => {
    const visitor = `anon:${crypto.randomUUID()}`;
    const store = await getOwnerScopedDocumentStore(visitor);
    id = `visited-${serial}`;
    await store.saveDocument({
      stage: { id, name: 'Mine', createdAt: 1, updatedAt: 1 },
      scenes: [page(id, 'a', 1)],
    } as never);
    const key = newKey();
    const body = { scenes: [write('a', 1, 1, { title: 'Before signing in' })] };
    const first = await edit(body, key, kernel.as(visitor));
    await claimOwner(visitor, ownerId, { toKind: 'user' });

    expect((await refusal(edit(body, newKey(), kernel.as(visitor)))).code).toBe('OWNER_RETIRED');
    expect(await edit(body, key)).toMatchObject({ duplicate: true, seq: first.seq });
    await edit({ scenes: [write('a', 2, 1, { title: 'After' })] });
    expect(await titleOf('a')).toBe('After');
  });

  it('forgets the keys of old edits of pages and of nothing else', async () => {
    const keys = async () =>
      (
        await kernel.pool.query(
          'SELECT idempotency_key AS key FROM runtime_commands WHERE owner_id = $1 ORDER BY key',
          [ownerId],
        )
      ).rows.map(({ key }) => key);
    await client.renameCourse({ id, idempotencyKey: 'old-rename', body: { name: 'New' } });
    // Nothing but their key tells that these were applied.
    const added = { scenes: [write('new', 0, 4)] };
    await edit(added, 'old-add');
    await edit({ removed: [{ id: 'new', baseSeq: 1 }] }, 'old-remove');
    await edit({ stage: { style: 'old' } }, 'old-stage');
    await edit({ stage: { style: 'new' } }, 'new-stage');
    await edit({ scenes: [write('a', 1, 1)] }, 'old-edit');
    await edit({ scenes: [write('a', 2, 1)] }, 'recent-edit');
    const age = (key: string, ms: number) =>
      kernel.pool.query(
        `UPDATE runtime_commands SET created_at = now() - $3 * interval '1 millisecond'
          WHERE owner_id = $1 AND idempotency_key = $2`,
        [ownerId, key, ms],
      );
    for (const key of ['old-rename', 'old-add', 'old-remove', 'old-stage', 'old-edit']) {
      await age(key, EDIT_KEY_KEPT_MS + 60_000);
    }
    await age('recent-edit', EDIT_KEY_KEPT_MS - 60_000);
    await edit({ scenes: [write('a', 3, 1)] }, 'z-edit');
    expect(await keys()).toEqual([
      'new-stage',
      'old-add',
      'old-remove',
      'old-rename',
      'old-stage',
      'recent-edit',
      'z-edit',
    ]);

    // Sent again, they are not applied again.
    expect((await edit(added, 'old-add')).duplicate).toBe(true);
    const removal = { removed: [{ id: 'new', baseSeq: 1 }] };
    expect((await edit(removal, 'old-remove')).duplicate).toBe(true);
    expect((await edit({ stage: { style: 'old' } }, 'old-stage')).duplicate).toBe(true);
    expect((await document()).stage).toMatchObject({ style: 'new' });

    // An edit sent again after its key is gone is refused, not applied twice.
    expect(await refusal(edit({ scenes: [write('a', 1, 1)] }, 'old-edit'))).toEqual(CONFLICT);
    expect(await pages()).toEqual(['a@1:4', 'b@2:1', 'c@3:1']);
  });

  it('loses no accepted change among writers that interleave at random', async () => {
    let seed = 20261225;
    const random = (limit: number) => {
      seed = (seed * 1103515245 + 12345) % 2 ** 31;
      return seed % limit;
    };
    /** What each accepted edit left a page as; null when it removed it. */
    const accepted: { sceneId: string; seq: number; title: string | null }[] = [];
    let conflicts = 0;
    const writer = async (name: string) => {
      for (let step = 0; step < 25; step += 1) {
        const { scenes } = await client.getCourseSnapshot({ id });
        await new Promise((resolve) => setTimeout(resolve, random(4)));
        const target = scenes[random(scenes.length || 1)];
        const title = `${name}-${step}`;
        const action = target ? random(6) : 0;
        const fresh = `${name}-page-${step}`;
        const body: EditCourseBody =
          action === 0
            ? { scenes: [write(fresh, 0, random(12) + 1, { title })] }
            : action === 1
              ? { removed: [{ id: target!.id, baseSeq: target!.seq }] }
              : action === 2
                ? { moved: [{ id: target!.id, order: random(12) + 1 }] }
                : { scenes: [write(target!.id, target!.seq, target!.order, { title })] };
        const key = newKey();
        try {
          const receipts = [await edit(body, key)];
          // Every third answer is taken as lost, and asked for again.
          if (step % 3 === 0) receipts.push(await edit(body, key));
          expect(new Set(receipts.map(({ seq }) => seq)).size).toBe(1);
          for (const scene of body.scenes ?? []) {
            accepted.push({ sceneId: scene.id, seq: scene.baseSeq + 1, title });
          }
          for (const gone of body.removed ?? []) {
            accepted.push({ sceneId: gone.id, seq: gone.baseSeq + 1, title: null });
          }
        } catch (error) {
          expect(error).toMatchObject({ code: 'COURSE_CONFLICT' });
          conflicts += 1;
        }
      }
    };
    await Promise.all(['w1', 'w2', 'w3', 'w4', 'w5'].map(writer));

    const { scenes } = await document();
    const latest = new Map<string, (typeof accepted)[number]>();
    for (const change of accepted) {
      const before = latest.get(change.sceneId);
      // Two accepted changes of a page never start from the same state of it.
      expect(before?.seq).not.toBe(change.seq);
      if (!before || before.seq < change.seq) latest.set(change.sceneId, change);
    }
    for (const { sceneId, title } of latest.values()) {
      expect(scenes.find((scene) => scene.id === sceneId)?.title ?? null).toBe(title);
    }
    const untouched = ['a', 'b', 'c'].filter((sceneId) => !latest.has(sceneId));
    const expected = [...latest.values()].filter(({ title }) => title !== null);
    expect(scenes).toHaveLength(expected.length + untouched.length);
    const orders = scenes.map(({ order }) => order);
    expect(new Set(orders).size).toBe(orders.length);
    expect(conflicts).toBeGreaterThan(0);
  }, 120_000);
});
