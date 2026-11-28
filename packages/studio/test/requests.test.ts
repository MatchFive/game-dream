import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createRequest,
  findRequestForScene,
  linkBatch,
  linkExport,
  linkScene,
  listRequests,
  loadRequest,
  requestSlug,
  setRequestStatus,
  updateRequest,
} from '../src/requests.js';

function workspace(): string {
  return mkdtempSync(join(tmpdir(), 'gamedream-requests-'));
}

describe('request records', () => {
  it('creates, lists and reloads a request', () => {
    const root = workspace();
    const created = createRequest(root, { prompt: '河边一个带城墙的镇子' });
    expect(created.id).toBe('request');
    expect(created.status).toBe('open');
    expect(loadRequest(root, created.id)?.prompt).toBe('河边一个带城墙的镇子');
    expect(listRequests(root)).toHaveLength(1);
  });

  it('keeps slugs unique instead of overwriting', () => {
    const root = workspace();
    const first = createRequest(root, { title: 'harbor town', prompt: 'a harbor town with docks' });
    const second = createRequest(root, { title: 'harbor town', prompt: 'a second harbor town' });
    expect(first.id).toBe('harbor-town');
    expect(second.id).not.toBe(first.id);
    expect(listRequests(root)).toHaveLength(2);
    expect(requestSlug('中文标题')).toBe('request');
  });

  it('links the artifacts a request produces', () => {
    const root = workspace();
    const created = createRequest(root, { prompt: 'a walled town' });

    linkScene(root, created.id, { id: 'riverbend', pass: true, buildings: 44 });
    linkScene(root, created.id, { id: 'riverbend', pass: true, buildings: 44 });
    linkBatch(root, created.id, 'batch-1');
    linkExport(root, created.id, { dir: 'game/scenes/riverbend', files: 12 });

    const record = loadRequest(root, created.id);
    expect(record?.scenes).toHaveLength(1);
    expect(record?.scenes[0]).toMatchObject({ sceneId: 'riverbend', pass: true, buildings: 44 });
    expect(record?.batches).toHaveLength(1);
    expect(record?.exports[0]?.files).toBe(12);
    // 有批次之后自动从 open 变成 running，人不用手点
    expect(record?.status).toBe('running');
    expect(findRequestForScene(root, 'riverbend')?.id).toBe(created.id);
    expect(findRequestForScene(root, 'nope')).toBeUndefined();
  });

  it('marks a request done without clobbering its links', () => {
    const root = workspace();
    const created = createRequest(root, { prompt: 'a fishing village' });
    linkScene(root, created.id, { id: 'village' });
    const done = setRequestStatus(root, created.id, 'done');
    expect(done.status).toBe('done');
    expect(done.scenes).toHaveLength(1);
    expect(() => setRequestStatus(root, 'missing', 'done')).toThrow(/unknown request/);
  });

  it('edits the human-authored fields and trims blank lines', () => {
    const root = workspace();
    const created = createRequest(root, { prompt: 'a market street' });
    const updated = updateRequest(root, created.id, {
      title: '市场街',
      prompt: 'a narrow market street with stalls',
      acceptance: ['闸门通过', '  ', '截图不空白'],
      constraints: ['不许改 CLI'],
    });
    expect(updated.title).toBe('市场街');
    expect(updated.prompt).toBe('a narrow market street with stalls');
    expect(updated.acceptance).toEqual(['闸门通过', '截图不空白']);
    expect(updated.constraints).toEqual(['不许改 CLI']);
    // 只改一栏，其余保持
    const partial = updateRequest(root, created.id, { notes: '先这样' });
    expect(partial.acceptance).toEqual(['闸门通过', '截图不空白']);
    expect(partial.notes).toBe('先这样');
    expect(() => updateRequest(root, created.id, { prompt: 'x' })).toThrow(/至少写一句话/);
  });
});
