import test from 'node:test';
import assert from 'node:assert/strict';

import { makeService, firstWritten } from '../helpers.mjs';
import * as repo from '../../src/repository.js';

const T0 = new Date('2026-12-01T00:00:00.000Z');
const T1 = new Date('2026-12-01T01:00:00.000Z');

test('结构化写入支持 sourceRefs 多值，详情里可追溯', () => {
  const { service, cleanup } = makeService();
  try {
    const result = service.writeStructured({
      memoryType: 'event',
      canonicalText: '看了《成都vlog》',
      sourceType: 'imported',
      sourceRefs: ['qq:msg:1', 'qq:session:2', 'bilibili:BV1xx'],
    }, { now: T0 });
    assert.equal(result.ok, true);
    const detail = service.detail(result.node_id).memory;
    assert.deepEqual(detail.sources.map((item) => item.source_id).sort(), ['bilibili:BV1xx', 'qq:msg:1', 'qq:session:2']);
  } finally {
    cleanup();
  }
});

test('旧的单值 sourceRef 仍被记录为一条来源（向后兼容）', () => {
  const { service, cleanup } = makeService();
  try {
    const nodeId = firstWritten(service.write('我讨厌香菜', { now: T0, sourceRef: 'qq:msg:legacy' }));
    const detail = service.detail(nodeId).memory;
    assert.deepEqual(detail.sources.map((item) => item.source_id), ['qq:msg:legacy']);
  } finally {
    cleanup();
  }
});

test('同一内容从不同来源再次写入：节点去重、来源累加', () => {
  const { service, cleanup } = makeService();
  try {
    const first = service.write('我讨厌香菜', { now: T0, sourceRefs: ['qq:msg:1'] });
    const second = service.write('我讨厌香菜', { now: T1, sourceRefs: ['qq:msg:2'] });
    assert.equal(firstWritten(second), firstWritten(first), '内容相同应去重为同一节点');
    assert.ok(second.written[0].deduplicated);
    const detail = service.detail(firstWritten(first)).memory;
    assert.equal(detail.sources.length, 2, '两个来源都要保留');
    assert.equal(service.list({}).total, 1);
  } finally {
    cleanup();
  }
});

test('来源去重：同一条来源重复写入不会多出一行', () => {
  const { service, cleanup } = makeService();
  try {
    const nodeId = firstWritten(service.write('我讨厌香菜', { now: T0, sourceRefs: ['qq:msg:1', 'qq:msg:1'] }));
    assert.equal(service.detail(nodeId).memory.sources.length, 1);
  } finally {
    cleanup();
  }
});

test('删除闭环会清掉来源引用（不只是清正文）', () => {
  const { service, cleanup } = makeService();
  try {
    const nodeId = firstWritten(service.write('我讨厌香菜', { now: T0, sourceRefs: ['qq:msg:1', 'qq:msg:2'] }));
    assert.equal(service.detail(nodeId).memory.sources.length, 2);
    const result = service.forget({ nodeId }, { now: T1 });
    assert.equal(result.ok, true);
    assert.ok(result.stages.includes('sources'), '清理阶段必须包含 sources');
    const count = service.handle.db
      .prepare('SELECT COUNT(*) AS c FROM node_sources WHERE node_id = ?')
      .get(nodeId).c;
    assert.equal(count, 0);
  } finally {
    cleanup();
  }
});

test('来源按 scope 隔离（不能跨 scope 读到别人的来源）', () => {
  const { service, cleanup } = makeService();
  try {
    const nodeId = firstWritten(service.write('我讨厌香菜', { now: T0, scope: 'qq:a', sourceRefs: ['qq:msg:1'] }));
    assert.equal(service.detail(nodeId, { scope: 'qq:b' }).ok, false);
    assert.equal(service.detail(nodeId, { scope: 'qq:a' }).memory.sources.length, 1);
  } finally {
    cleanup();
  }
});

test('按来源反查记忆（repository.nodesBySource）', () => {
  const { service, cleanup } = makeService();
  try {
    const nodeId = firstWritten(service.write('我讨厌香菜', { now: T0, sourceRefs: ['qq:msg:42'] }));
    const ids = repo.nodesBySource(service.handle, 'qq:test', 'qq:msg:42');
    assert.deepEqual(ids, [nodeId]);
  } finally {
    cleanup();
  }
});
