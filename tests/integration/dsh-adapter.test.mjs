import test from 'node:test';
import assert from 'node:assert/strict';

import { extractUserQuery, buildInjectionMessage, isTargetAgent } from '../../src/dsh-plugin.js';

const textMessage = (text, sourceKind = 'user') => ({
  id: 'm1',
  role: 'user',
  content: [{ type: 'text', text }],
  source: { kind: sourceKind },
});

test('extractUserQuery 只取真正的用户输入，跳过我们自己注入的参考数据', () => {
  const messages = [
    textMessage('这是注入的记忆片段', 'anchor-memory'),
    textMessage('我下周去成都的事你还记得吗'),
  ];
  assert.equal(extractUserQuery(messages), '我下周去成都的事你还记得吗');
});

test('extractUserQuery 忽略非文本块与空消息', () => {
  assert.equal(extractUserQuery([]), '');
  assert.equal(extractUserQuery(null), '');
  assert.equal(extractUserQuery([{ id: 'x', role: 'user', content: [{ type: 'image' }], source: { kind: 'user' } }]), '');
  assert.equal(extractUserQuery([{ id: 'x', role: 'assistant', content: [{ type: 'text', text: 'hi' }], source: { kind: 'model' } }]), '');
});

test('extractUserQuery 拼接多段文本', () => {
  const messages = [textMessage('第一段'), textMessage('第二段')];
  assert.equal(extractUserQuery(messages), '第二段', '取最后一条用户消息');
  const multi = [{ id: 'm', role: 'user', content: [{ type: 'text', text: 'A' }, { type: 'text', text: 'B' }], source: { kind: 'user' } }];
  assert.equal(extractUserQuery(multi), 'A\nB');
});

test('extractUserQuery 跳过 DSH 每轮追加的运行时上下文块', () => {
  const runtime = 'Current runtime context. This snapshot supersedes earlier runtime-context snapshots.\n\n'
    + 'Current DSH file policy: workspace-write. Any available operation enforced by the DSH file sandbox may modify files.';
  const messages = [textMessage('我讨厌香菜'), textMessage(runtime)];
  assert.equal(extractUserQuery(messages), '我讨厌香菜', '运行时上下文不是用户意图，必须跳过');
  // 只有运行时上下文时宁可不注入
  assert.equal(extractUserQuery([textMessage(runtime)]), '');
});

/** 构造一条与线上形态一致的 QQ 桥接信封（角色卡 + 表情包策略 + 本次消息快照）。 */
function qqEnvelope({ messages = [], recent = [] } = {}) {
  return [
    '【当前时间】2026/11/9 22:35:46（Asia/Shanghai）',
    '',
    '【当前角色】小鲸鱼（完整角色卡请调用 qq_get_prompt 查看）',
    '【会话令牌】58191f0164ea63828fd664062c689780',
    '【表情包策略】合适时机就发一张，别刷屏。',
    '',
    '【本次消息快照】',
    JSON.stringify({ messages, recent, unreadCount: messages.length, readThroughSeq: 489, partial: false }),
    '以上消息已提供，无需重复查询。',
  ].join('\n');
}

test('extractUserQuery 从 QQ 桥接信封里抽真实消息，而不是拿 7,000 字样板文当查询', () => {
  const envelope = qqEnvelope({
    messages: [{ sender: '溯', text: '下周去成都的票买好了吗', isOwner: true }],
    recent: [{ sender: '溯', text: '更早的旧消息', isOwner: true }],
  });
  const messages = [textMessage('更早的历史用户消息'), textMessage(envelope)];
  const query = extractUserQuery(messages);
  assert.match(query, /下周去成都的票买好了吗/, `应抽出快照里的真实消息，实际：${query.slice(0, 120)}`);
  assert.ok(!query.includes('【当前时间】'), '不能把信封样板文当查询');
  assert.ok(!query.includes('小鲸鱼'), '不能把角色卡当查询');
  assert.ok(query.length < 200, '抽出来的查询必须短（否则 FTS/锚点候选会被撑爆）');
});

test('extractUserQuery 信封快照为空时跳过，不拿样板文召回', () => {
  const envelope = qqEnvelope({ messages: [], recent: [] });
  const messages = [textMessage('我讨厌香菜'), textMessage(envelope)];
  assert.equal(extractUserQuery(messages), '我讨厌香菜', '应继续往更早的消息找');
  assert.equal(extractUserQuery([textMessage(envelope)]), '', '没有真实消息时返回空（宁可不注入）');
});

test('extractUserQuery 对超长消息截断，避免把整段文本灌进检索', () => {
  const long = '成都'.repeat(1000);
  const query = extractUserQuery([textMessage(long)]);
  assert.ok(query.length <= 500, `查询应被截断到 500 字以内，实际 ${query.length}`);
});

test('注入消息必须带非 user 的 source 标签，避免被当成真人发言', () => {  const message = buildInjectionMessage('记忆内容', '记忆 2 条');
  assert.equal(message.role, 'user');
  assert.equal(message.source.kind, 'anchor-memory');
  assert.equal(message.source.form, 'notice');
  assert.equal(message.source.summary, '记忆 2 条');
  assert.match(message.id, /^[0-9a-f-]{36}$/);
  assert.equal(message.content[0].type, 'text');
});

test('注入消息的 summary 被截断到 120 字符以内', () => {
  const message = buildInjectionMessage('x', 'y'.repeat(300));
  assert.ok(message.source.summary.length <= 120);
});

test('isTargetAgent 依据 session.meta.agentPreset 判定', () => {
  const ctx = { get: () => undefined };
  const qqAgent = { ctx: {}, session: { meta: { agentPreset: 'qq-chat-v2' } } };
  const coderAgent = { ctx: {}, session: { meta: { agentPreset: 'default' } } };
  assert.equal(isTargetAgent(ctx, qqAgent, ['qq-chat', 'qq-chat-v2']), true);
  assert.equal(isTargetAgent(ctx, coderAgent, ['qq-chat', 'qq-chat-v2']), false);
  // 空 presets = 明确要求所有会话
  assert.equal(isTargetAgent(ctx, coderAgent, []), true);
});

test('isTargetAgent 在 registry 可用时也能判定（meta 缺失的兜底路径）', () => {
  const ctx = {
    get: (name) => (name === 'agentPresets'
      ? { composedPreset: (agentCtx) => agentCtx.preset }
      : undefined),
  };
  const agent = { ctx: { preset: 'qq-chat' }, session: { meta: {} } };
  assert.equal(isTargetAgent(ctx, agent, ['qq-chat']), true);
});

test('isTargetAgent 在完全无法判定时保守返回 false（不污染普通会话）', () => {
  const ctx = { get: () => undefined };
  const agent = { ctx: {}, session: { meta: {} } };
  assert.equal(isTargetAgent(ctx, agent, ['qq-chat-v2']), false);
});

test('插件模块导出形态符合 Cordis Host 插件契约', async () => {
  const module = await import('../../src/dsh-plugin.js');
  assert.equal(typeof module.apply, 'function');
  assert.equal(module.name, 'anchor-memory');
  assert.equal(typeof module.default.apply, 'function');
});

test('自动注入关闭时不注册任何监听（apply 直接返回）', async () => {
  // 用一份把 autoInject 关掉的配置运行 apply，确认不会抛错
  process.env.ANCHOR_MEMORY_CONFIG = '';
  const { apply } = await import('../../src/dsh-plugin.js');
  let listening = false;
  const ctx = {
    on: () => {
      listening = true;
      return () => {};
    },
    effect: () => () => {},
    get: () => undefined,
  };
  // 不传 config 时读默认配置（autoInject=true），这里只验证 apply 不会抛
  assert.doesNotThrow(() => {
    const dispose = apply(ctx, { adapter: { autoInject: false }, databasePath: ':memory:' });
    if (typeof dispose === 'function') dispose();
  });
  assert.equal(listening, false, 'autoInject=false 时不应注册 pre-step 监听');
});
