import test from 'node:test';
import assert from 'node:assert/strict';

import { makeService, firstWritten } from '../helpers.mjs';

const T0 = new Date('2026-12-01T00:00:00.000Z');
const T1 = new Date('2026-12-01T00:10:00.000Z');

const statKinds = (service, scope = 'qq:test') => service.handle.db
  .prepare('SELECT kind, COUNT(*) AS c FROM recall_stats WHERE owner_scope = ? GROUP BY kind')
  .all(scope)
  .reduce((acc, row) => ({ ...acc, [row.kind]: row.c }), {});

test('search：返回打分候选，但不动 strength / last_recalled_at', () => {
  const { service, cleanup } = makeService();
  try {
    const nodeId = firstWritten(service.write('我讨厌香菜', { now: T0 }));
    const before = service.detail(nodeId).memory;
    const result = service.search('香菜', { now: T1, limit: 10 });
    assert.equal(result.ok, true);
    assert.ok(result.candidates.length >= 1);
    const candidate = result.candidates.find((item) => item.node_id === nodeId);
    assert.ok(candidate);
    assert.ok(candidate.relevance > 0);
    const after = service.detail(nodeId).memory;
    assert.equal(after.last_recalled_at, null, 'search 不得写 last_recalled_at');
    assert.equal(after.strength_base, before.strength_base, 'search 不得改 strength');
    assert.equal(after.stage, before.stage, 'search 不得阶段回升');
  } finally {
    cleanup();
  }
});

test('search：只写检索统计，不写注入统计', () => {
  const { service, cleanup } = makeService();
  try {
    service.write('我讨厌香菜', { now: T0 });
    service.search('香菜', { now: T1 });
    const kinds = statKinds(service);
    assert.equal(kinds.retrieval_calls, 1);
    assert.equal(kinds.retrieval_latency_ms, 1);
    assert.equal(kinds.retrieval_candidates, 1);
    assert.equal(kinds.injection_count, undefined, 'search 不得记注入');
    assert.equal(kinds.recall_total, undefined, 'search 不得走旧 recall 口径');
  } finally {
    cleanup();
  }
});

test('search：limit 生效，且支持 includeHistorical', () => {
  const { service, cleanup } = makeService();
  try {
    for (const text of ['我喜欢猫', '我喜欢狗', '我讨厌香菜']) service.write(text, { now: T0 });
    const limited = service.search('喜欢', { now: T1, limit: 1 });
    assert.equal(limited.candidates.length, 1);

    const nodeId = firstWritten(service.write('我打算下周三去成都', { now: T0 }));
    service.correct({ nodeId, text: '我不去成都了' }, { now: T1 });
    const activeOnly = service.search('成都', { now: T1 });
    const historical = service.search('成都', { now: T1, includeHistorical: true });
    assert.ok(historical.candidates.length >= activeOnly.candidates.length);
  } finally {
    cleanup();
  }
});

test('commitUsage：幂等 + 注入标记 + 注入统计', () => {
  const { service, cleanup } = makeService();
  try {
    const nodeId = firstWritten(service.write('我讨厌香菜', { now: T0 }));
    const first = service.commitUsage({ packageId: 'pkg-1', injectedIds: [nodeId], injectedTokens: 42 }, { now: T1 });
    assert.equal(first.ok, true);
    assert.equal(first.counted, true);
    assert.equal(first.injected, 1);

    const afterFirst = service.detail(nodeId).memory;
    assert.equal(afterFirst.last_recalled_at, T1.toISOString());
    assert.ok(afterFirst.strength_base > 1 || afterFirst.strength_base === 1, 'strength 被提升且封顶 1');

    const second = service.commitUsage({ packageId: 'pkg-1', injectedIds: [nodeId], injectedTokens: 42 }, { now: T1 });
    assert.equal(second.counted, false, '同一 packageId 不得重复计数');
    const kinds = statKinds(service);
    assert.equal(kinds.injection_count, 1);
    assert.equal(kinds.injected_tokens, 1);
  } finally {
    cleanup();
  }
});

test('commitUsage：不存在的 id 不报错，但不计入注入数', () => {
  const { service, cleanup } = makeService();
  try {
    const result = service.commitUsage({ packageId: 'pkg-x', injectedIds: ['M_missing'], injectedTokens: 10 }, { now: T1 });
    assert.equal(result.ok, true);
    assert.equal(result.counted, true);
    assert.equal(result.injected, 0);
  } finally {
    cleanup();
  }
});

test('commitUsage：缺 packageId 直接报错（不静默吞掉）', () => {
  const { service, cleanup } = makeService();
  try {
    const result = service.commitUsage({ injectedIds: [] }, { now: T1 });
    assert.equal(result.ok, false);
    assert.equal(result.error, 'invalid_argument');
  } finally {
    cleanup();
  }
});

test('commitUsage：只标记 active 节点（superseded 的旧值不得被当成用过）', () => {
  const { service, cleanup } = makeService();
  try {
    const oldNode = firstWritten(service.write('我讨厌香菜', { now: T0 }));
    service.correct({ nodeId: oldNode, text: '我现在不讨厌香菜了' }, { now: T1 });
    const result = service.commitUsage({ packageId: 'pkg-y', injectedIds: [oldNode], injectedTokens: 5 }, { now: T1 });
    assert.equal(result.injected, 0);
    assert.equal(service.detail(oldNode).memory.last_recalled_at, null);
  } finally {
    cleanup();
  }
});

test('weeklyMetrics：新旧口径并存（检索/注入分开）', () => {
  const { service, cleanup } = makeService();
  try {
    const nodeId = firstWritten(service.write('我讨厌香菜', { now: T0 }));
    service.search('香菜', { now: T1 });
    service.commitUsage({ packageId: 'pkg-z', injectedIds: [nodeId], injectedTokens: 30 }, { now: T1 });
    // 旧路径也跑一次，确认旧字段仍可用
    service.recall('香菜', { now: T1 });

    const weekly = service.weekly({ now: T1, days: 1 });
    assert.equal(weekly.retrieval.calls, 1);
    assert.ok(weekly.retrieval.avg_candidates >= 1);
    assert.equal(weekly.injection.count, 1);
    assert.equal(weekly.injection.total_injected_tokens, 30);
    assert.equal(weekly.injection.used_tokens, null, '没有宿主反馈时 used_tokens 必须是 null 而不是 0');
    assert.ok(weekly.recall_calls >= 1, '旧口径字段保留');
    assert.ok(weekly.p95_latency_ms !== null);
  } finally {
    cleanup();
  }
});
