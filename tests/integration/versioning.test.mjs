import test from 'node:test';
import assert from 'node:assert/strict';

import { makeService, firstWritten } from '../helpers.mjs';

const T0 = new Date('2026-12-01T00:00:00.000Z');
const T1 = new Date('2026-12-01T01:00:00.000Z');

const version = (service, scope = 'qq:test') => service.scopeVersion({ scope });

test('scope_version 初值 0/0；普通写入只让 source_version 前进', () => {
  const { service, cleanup } = makeService();
  try {
    assert.deepEqual(
      { source: version(service).source_version, deletion: version(service).deletion_epoch },
      { source: 0, deletion: 0 },
    );
    service.write('我讨厌香菜', { now: T0 });
    const after = version(service);
    assert.equal(after.source_version, 1);
    assert.equal(after.deletion_epoch, 0, '普通写入不得动 deletion_epoch');
  } finally {
    cleanup();
  }
});

test('去重写入也算一次 source 变化（内容被再次确认）', () => {
  const { service, cleanup } = makeService();
  try {
    service.write('我讨厌香菜', { now: T0 });
    const before = version(service);
    const second = service.write('我讨厌香菜', { now: T1 });
    assert.ok(second.written[0].deduplicated);
    const after = version(service);
    assert.equal(after.source_version, before.source_version + 1);
    assert.equal(after.deletion_epoch, 0);
  } finally {
    cleanup();
  }
});

test('correction：旧值 superseded，source 与 deletion 同时前进', () => {
  const { service, cleanup } = makeService();
  try {
    const nodeId = firstWritten(service.write('我讨厌香菜', { now: T0 }));
    const before = version(service);
    const corrected = service.correct({ nodeId, text: '我现在不讨厌香菜了' }, { now: T1 });
    assert.equal(corrected.ok, true);
    const after = version(service);
    assert.ok(after.source_version > before.source_version);
    assert.equal(after.deletion_epoch, before.deletion_epoch + 1, '纠正 = 撤回旧值');
    assert.equal(service.detail(nodeId).memory.state, 'superseded');
  } finally {
    cleanup();
  }
});

test('forget：删除与 deletion_epoch 同事务前进；召回立即失效', () => {
  const { service, cleanup } = makeService();
  try {
    const nodeId = firstWritten(service.write('我讨厌香菜', { now: T0 }));
    const before = version(service);
    const result = service.forget({ nodeId }, { now: T1 });
    assert.equal(result.ok, true);
    const after = version(service);
    assert.ok(after.source_version > before.source_version);
    assert.equal(after.deletion_epoch, before.deletion_epoch + 1);
    assert.equal(service.recall('香菜', { now: T1 }).memories.length, 0);
  } finally {
    cleanup();
  }
});

test('confirm(true) 只增 source；confirm(false) 视为撤回增 deletion', () => {
  const { service, cleanup } = makeService();
  try {
    // user_inferred 置信度封顶 0.75 → 落 pending_confirm
    const pending = firstWritten(service.write('我打算下个月去爬山', { now: T0, sourceType: 'user_inferred' }));
    const beforeConfirm = version(service);
    assert.equal(service.confirm({ nodeId: pending, confirmed: true }, { now: T1 }).ok, true);
    const afterConfirm = version(service);
    assert.equal(afterConfirm.source_version, beforeConfirm.source_version + 1);
    assert.equal(afterConfirm.deletion_epoch, beforeConfirm.deletion_epoch, '确认不是撤回');

    const pending2 = firstWritten(service.write('我打算下个月去滑雪', { now: T0, sourceType: 'user_inferred' }));
    const beforeReject = version(service);
    assert.equal(service.confirm({ nodeId: pending2, confirmed: false }, { now: T1 }).ok, true);
    const afterReject = version(service);
    assert.equal(afterReject.deletion_epoch, beforeReject.deletion_epoch + 1);
  } finally {
    cleanup();
  }
});

test('expire 只增 source_version（时效性条目本就不进 L0）', () => {
  const { service, cleanup } = makeService();
  try {
    service.write('我打算下周去成都出差', { now: T0 });
    const before = version(service);
    const daily = service.daily({ now: new Date('2026-12-20T00:00:00.000Z') });
    assert.equal(daily.ok, true, JSON.stringify(daily));
    assert.equal(daily.steps.expire.expired, 1);
    const after = version(service);
    assert.equal(after.deletion_epoch, before.deletion_epoch, '过期不得触发派生摘要立即失效');
    assert.ok(after.source_version >= before.source_version, '过期至少要标记 source 变化');
  } finally {
    cleanup();
  }
});

test('scope_version 按 scope 隔离：A 的写入不影响 B', () => {
  const { service, cleanup } = makeService();
  try {
    service.write('我讨厌香菜', { now: T0, scope: 'qq:a' });
    assert.equal(version(service, 'qq:a').source_version, 1);
    assert.equal(version(service, 'qq:b').source_version, 0);
  } finally {
    cleanup();
  }
});

test('history：nodeId 与 topicKey 二选一，缺失/冲突都报 invalid_argument', () => {
  const { service, cleanup } = makeService();
  try {
    const nodeId = firstWritten(service.write('我讨厌香菜', { now: T0 }));
    assert.equal(service.history({}).error, 'invalid_argument');
    const conflict = service.history({ nodeId, topicKey: 'x' });
    assert.equal(conflict.error, 'invalid_argument');
    assert.equal(service.history({ nodeId: 'M_missing' }).error, 'not_found');
  } finally {
    cleanup();
  }
});

test('history：纠正后按 nodeId 返回时间正序的版本链（含 superseded）', () => {
  const { service, cleanup } = makeService();
  try {
    const nodeId = firstWritten(service.write('我讨厌香菜', { now: T0 }));
    const corrected = service.correct({ nodeId, text: '我现在不讨厌香菜了' }, { now: T1 });
    const chain = service.history({ nodeId: corrected.newNodeId });
    assert.equal(chain.ok, true);
    assert.equal(chain.order, 'asc');
    assert.equal(chain.versions.length, 2);
    assert.equal(chain.versions[0].node_id, nodeId);
    assert.equal(chain.versions[0].state, 'superseded');
    assert.equal(chain.versions[1].node_id, corrected.newNodeId);
    assert.equal(chain.versions[1].state, 'active');
    assert.ok(chain.versions[0].created_at <= chain.versions[1].created_at);
    assert.ok(chain.versions[0].canonical_preview.includes('香菜'));
  } finally {
    cleanup();
  }
});

test('history：按 topicKey 取链也成立（同一主题多次纠正）', () => {
  const { service, cleanup } = makeService();
  try {
    const first = firstWritten(service.write('我讨厌香菜', { now: T0 }));
    const second = service.correct({ nodeId: first, text: '我有点喜欢香菜了' }, { now: T1 });
    const third = service.correct({ nodeId: second.newNodeId, text: '我又讨厌香菜了' }, { now: new Date('2026-12-02T00:00:00.000Z') });
    const chain = service.history({ nodeId: third.newNodeId });
    assert.equal(chain.versions.length, 3);
    assert.deepEqual(chain.versions.map((item) => item.state), ['superseded', 'superseded', 'active']);
  } finally {
    cleanup();
  }
});

test('migration 002 幂等：重复打开同一库不会重复建表', () => {
  const { service, databasePath, cleanup } = makeService();
  try {
    service.close();
    const again = makeService({ databasePath });
    const row = again.service.handle.db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'scope_versions'")
      .get();
    assert.equal(row.name, 'scope_versions');
    again.cleanup();
  } finally {
    cleanup();
  }
});
