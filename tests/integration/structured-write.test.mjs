import test from 'node:test';
import assert from 'node:assert/strict';

import { makeService } from '../helpers.mjs';

const T0 = new Date('2026-10-27T10:00:00.000Z');

test('结构化写入：给定槽位直接落库，不经过规则抽取', () => {
  const { service, cleanup } = makeService();
  try {
    const result = service.writeStructured({
      memoryType: 'event',
      tier: 'normal',
      sourceType: 'imported',
      sourceRef: 'https://www.bilibili.com/video/BV1xx?t=5',
      canonicalText: '看了视频《测试》第 5 秒出现一只橘猫',
      summary: '视频第 5 秒出现橘猫',
      payload: { subject: '主人', action: 'video_analyzed', object: '橘猫', when: '2026-10-27', status: 'completed' },
      confidence: 0.9,
    }, { now: T0 });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.match(result.node_id, /^M_/);
    assert.equal(result.state, 'active');
    const node = service.detail(result.node_id).memory;
    assert.equal(node.memory_type, 'event');
    assert.equal(node.source_type, 'imported');
    assert.equal(node.source_ref, 'https://www.bilibili.com/video/BV1xx?t=5');
    assert.equal(node.payload.object, '橘猫');
    assert.ok(node.anchors.some((a) => a.display_token === '橘猫'));
  } finally {
    cleanup();
  }
});

test('结构化写入后能被正常召回', () => {
  const { service, cleanup } = makeService();
  try {
    service.writeStructured({
      memoryType: 'event',
      canonicalText: '看了视频《成都vlog》里有春熙路的镜头',
      payload: { subject: '主人', action: 'video_analyzed', object: '成都', status: 'completed' },
      sourceType: 'imported',
    }, { now: T0 });
    const recalled = service.recall('成都 视频', { now: T0 });
    assert.ok(recalled.memories.length >= 1);
    assert.ok(recalled.memories.some((m) => m.payload.object === '成都'));
  } finally {
    cleanup();
  }
});

test('结构化写入仍受隐私闸门与结构校验约束', () => {
  const { service, cleanup } = makeService();
  try {
    const noText = service.writeStructured({ memoryType: 'event', canonicalText: '   ' }, { now: T0 });
    assert.equal(noText.ok, false);
    assert.equal(noText.error, 'empty_content');

    const badType = service.writeStructured({ memoryType: 'hack', canonicalText: 'x' }, { now: T0 });
    assert.equal(badType.ok, false);
    assert.equal(badType.error, 'invalid_memory_type');

    const badPayload = service.writeStructured({
      memoryType: 'event',
      canonicalText: '正常内容',
      payload: { status: '不是合法状态' },
    }, { now: T0 });
    assert.equal(badPayload.ok, false);
    assert.equal(badPayload.error, 'invalid_payload');

    const secret = service.writeStructured({
      memoryType: 'fact',
      canonicalText: '我的密码是 hunter2abc',
    }, { now: T0 });
    assert.equal(secret.ok, false);
    assert.equal(secret.error, 'forbidden_content');

    const sensitive = service.writeStructured({
      memoryType: 'fact',
      canonicalText: '我最近血压有点高',
    }, { now: T0 });
    assert.equal(sensitive.ok, false);
    assert.equal(sensitive.error, 'sensitive_requires_opt_in');
  } finally {
    cleanup();
  }
});

test('结构化写入同样有跨 scope 隔离', () => {
  const { service, cleanup } = makeService();
  try {
    service.writeStructured({ memoryType: 'event', canonicalText: 'A 的记忆' }, { now: T0, scope: 'qq:a' });
    assert.equal(service.list({}, { scope: 'qq:b' }).total, 0);
    assert.equal(service.list({}, { scope: 'qq:a' }).total, 1);
  } finally {
    cleanup();
  }
});

test('结构化写入不再无条件 active：置信度参与路由，agent_generated 最高只到 pending', () => {
  const { service, cleanup } = makeService();
  try {
    const low = service.writeStructured({ memoryType: 'event', canonicalText: '低置信度事件', sourceType: 'imported', confidence: 0.2 }, { now: T0 });
    assert.equal(low.ok, false);
    assert.equal(low.error, 'below_confidence_threshold');

    const mid = service.writeStructured({ memoryType: 'event', canonicalText: '中置信度事件', sourceType: 'imported', confidence: 0.6 }, { now: T0 });
    assert.equal(mid.ok, true);
    assert.equal(mid.state, 'pending_confirm');

    const fromAgent = service.writeStructured({ memoryType: 'event', canonicalText: 'Agent 自己的观察', sourceType: 'agent_generated', confidence: 1 }, { now: T0 });
    assert.equal(fromAgent.ok, true);
    assert.equal(fromAgent.state, 'pending_confirm', 'agent_generated 即使 confidence=1 也不能自动确认');

    const forcedPending = service.writeStructured({
      memoryType: 'event', canonicalText: '要求进待确认', sourceType: 'user_explicit', confidence: 0.99, state: 'pending_confirm',
    }, { now: T0 });
    assert.equal(forcedPending.state, 'pending_confirm', '显式 state=pending_confirm 必须被尊重');
  } finally {
    cleanup();
  }
});

test('敏感记忆默认不召回，显式 includeSensitive 才能取到', () => {
  const { service, cleanup } = makeService({ privacy: { storeSensitiveByDefault: true } });
  try {
    const written = service.writeStructured({
      memoryType: 'fact', canonicalText: '我最近在吃降压药', sourceType: 'user_explicit', confidence: 0.95,
    }, { now: T0 });
    assert.equal(written.ok, true, JSON.stringify(written));

    assert.equal(service.recall('降压药', { now: T0 }).memories.length, 0, '敏感记忆默认不进普通召回');
    const withSensitive = service.recall('降压药', { now: T0, includeSensitive: true });
    assert.equal(withSensitive.memories.length, 1, '显式要求时必须能取到');
  } finally {
    cleanup();
  }
});
