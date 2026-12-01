/**
 * 服务门面：把 config / db / repository / writer / retriever / control / lifecycle
 * 组装成一个可被 MCP 工具和 Harness 插件共同调用的对象。
 *
 * 这一层负责三件横切的事：
 *  1. scope 解析与校验（所有入口都必须落在单一 owner_scope）。
 *  2. 事务与错误隔离（记忆库坏了不能拖垮主对话；但删除失败必须如实上报）。
 *  3. 指标记录（只记数值，不记正文）。
 */

import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { loadConfig, validateConfig, resolveDatabasePath, resolveMemoryBudget } from './config.js';
import { openDatabase, migrate, health as dbHealth, transaction, probeFts5 } from './db.js';
import * as repo from './repository.js';
import * as writer from './writer.js';
import * as retriever from './retriever.js';
import * as control from './control.js';
import * as lifecycle from './lifecycle.js';
import { effectiveStrength } from './scoring.js';
import { fingerprint, RECALLABLE_STATES } from './models.js';
import * as models from './models.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const PLUGIN_ROOT = path.resolve(HERE, '..');

/** 缺省配置文件：<插件目录>/config.json（不存在时按内置默认值跑）。 */
export const DEFAULT_CONFIG_FILE = path.join(PLUGIN_ROOT, 'config.json');

const SCOPE_PATTERN = /^[A-Za-z0-9_:.\-]{1,128}$/;

/**
 * 创建（或复用）一个记忆服务实例。
 * @param {{ configFile?: string, config?: object, baseDir?: string, env?: object, migrateToLatest?: boolean }} [options]
 */
export function createMemoryService(options = {}) {
  const baseDir = options.baseDir ?? PLUGIN_ROOT;
  // 配置优先级：显式 config 对象 > ANCHOR_MEMORY_CONFIG（或显式 configFile）> <插件目录>/config.json > 内置默认。
  // 这里必须给出缺省路径：三个入口（Host 插件 / MCP server / 库调用方）都要读到同一份配置。
  const cfg = options.config
    ? validateConfig(options.config)
    : loadConfig({ filePath: options.configFile || path.join(baseDir, 'config.json'), env: options.env });
  const databasePath = resolveDatabasePath(cfg, baseDir);

  const handle = openDatabase(databasePath);
  if (options.migrateToLatest !== false) migrate(handle);
  const ftsAvailable = probeFts5(handle);

  // 安装级 HMAC 密钥：优先配置/环境变量，否则首次生成并存进本库。
  let installKey = cfg.hmacKey && cfg.hmacKey.length > 0 ? cfg.hmacKey : null;
  if (!installKey) {
    installKey = repo.getMeta(handle, 'install_hmac_key');
    if (!installKey) {
      installKey = crypto.randomBytes(32).toString('hex');
      repo.setMeta(handle, 'install_hmac_key', installKey);
    }
  }
  const hash = (value) => fingerprint(installKey, value);

  function resolveScope(scope) {
    const value = scope === undefined || scope === null || scope === '' ? cfg.defaultScope : String(scope);
    if (!SCOPE_PATTERN.test(value)) throw new Error(`owner_scope 非法：${JSON.stringify(value)}（只允许字母数字与 _ : . -，长度 1~128）`);
    return value;
  }

  function recordRecallMetrics(scope, result, nowIso) {
    try {
      repo.insertStat(handle, scope, 'recall_total', 1, nowIso);
      repo.insertStat(handle, scope, 'recall_latency_ms', result.metrics.latencyMs, nowIso);
      repo.insertStat(handle, scope, 'candidate_count', result.metrics.candidateCount, nowIso);
      repo.insertStat(handle, scope, 'selected_count', result.metrics.selectedCount, nowIso);
      repo.insertStat(handle, scope, 'used_tokens', result.metrics.usedTokens, nowIso);
      if (result.metrics.empty) repo.insertStat(handle, scope, 'recall_empty', 1, nowIso);
    } catch {
      // 指标失败绝不影响召回结果。
    }
  }

  /** 检索指标（PCE 契约 §3.3）：只记"检索"，不记"注入"。 */
  function recordRetrievalMetrics(scope, metrics, nowIso) {
    try {
      repo.insertStat(handle, scope, 'retrieval_calls', 1, nowIso);
      repo.insertStat(handle, scope, 'retrieval_latency_ms', metrics.latencyMs, nowIso);
      repo.insertStat(handle, scope, 'retrieval_candidates', metrics.candidates, nowIso);
      if (metrics.ftsDegraded) repo.insertStat(handle, scope, 'retrieval_degraded', 1, nowIso);
    } catch {
      // 指标失败绝不影响检索结果。
    }
  }

  const service = {
    cfg,
    handle,
    databasePath,
    ftsAvailable,

    /** 关闭数据库连接。 */
    close() {
      if (!handle.closed) {
        try {
          handle.db.close();
        } catch {
          /* close 失败不掩盖上层结果 */
        }
        handle.closed = true;
      }
    },

    health() {
      const base = dbHealth(handle);
      return {
        ...base,
        ftsAvailable,
        enabled: cfg.enabled,
        defaultScope: cfg.defaultScope,
        adapterAutoInject: cfg.adapter.autoInject,
        presets: cfg.adapter.presets,
        budget: resolveMemoryBudget(cfg),
        lastRuns: repo.lastRuns(handle, 5),
      };
    },

    /** 写入：从原始文本抽取并落库。 */
    write(text, opts = {}) {
      const scope = resolveScope(opts.scope);
      const now = opts.now ?? new Date();
      if (!cfg.enabled) return { ok: false, error: 'disabled' };
      let out;
      try {
        out = transaction(handle, () => writer.writeText(handle, cfg, scope, text, {
          now,
          sourceType: opts.sourceType ?? 'user_explicit',
          sourceRef: opts.sourceRef ?? null,
          sourceRefs: opts.sourceRefs ?? [],
          hash,
          allowSuppressed: opts.allowSuppressed === true,
        }));
      } catch (error) {
        return { ok: false, error: 'write_failed', message: String(error?.message ?? error) };
      }
      return {
        ok: out.written.some((item) => item.nodeId),
        owner_scope: scope,
        written: out.written.map((item) => ({
          node_id: item.nodeId,
          memory_type: item.memoryType,
          state: item.state,
          confidence: item.confidence,
          pending_confirm: item.pendingConfirm,
          deduplicated: Boolean(item.duplicateOf),
          superseded: item.superseded,
          anchors: item.anchors.map((anchor) => anchor.display_token),
        })),
        rejected: out.rejected,
        suppressed: out.suppressed,
      };
    },

    /**
     * 结构化写入（给其它插件用的**明确接口**，不走规则抽取）。
     *
     * 与 `write()` 的区别：`write()` 吃一段自然语言、靠规则抽取槽位；
     * 这里由调用方直接给出已经结构化的槽位与来源。适用场景：视频理解插件
     * 已经产出严格结构化的事件/摘要，再让规则去"猜"一遍纯属浪费且容易失真。
     *
     * 仍然强制：槽位结构校验、隐私闸门（凭据拒绝/敏感需授权）、置信度路由、
     * 敏感度判定、FTS 与锚点维护、审计。
     */
    writeStructured(input = {}, opts = {}) {
      const scope = resolveScope(opts.scope);
      const now = opts.now ?? new Date();
      if (!cfg.enabled) return { ok: false, error: 'disabled' };

      const allowedTypes = ['preference', 'fact', 'plan', 'commitment', 'task', 'correction', 'event'];
      const memoryType = String(input.memoryType ?? 'event');
      if (!allowedTypes.includes(memoryType)) {
        return { ok: false, error: 'invalid_memory_type', message: `memoryType 必须是 ${allowedTypes.join('/')}` };
      }
      const sourceType = String(input.sourceType ?? 'agent_generated');
      if (!['user_explicit', 'user_inferred', 'agent_generated', 'imported'].includes(sourceType)) {
        return { ok: false, error: 'invalid_source_type', message: 'sourceType 非法' };
      }
      const canonicalText = String(input.canonicalText ?? '').trim();
      if (canonicalText.length === 0) return { ok: false, error: 'empty_content', message: 'canonicalText 不能为空' };
      if (canonicalText.length > cfg.extract.maxCanonicalChars) {
        return { ok: false, error: 'content_too_long', message: `canonicalText 超过 ${cfg.extract.maxCanonicalChars} 字符` };
      }

      // 隐私闸门先判：凭据类直接拒、敏感类需显式授权（优先级高于结构校验，
      // 因为"这是密码"比"槽位没填全"更重要，报错也要先说这个）
      const sensitivityInfo = models.classifySensitivity(canonicalText);
      if (sensitivityInfo.forbidden) {
        return { ok: false, error: 'forbidden_content', message: '内容包含凭据类信息，拒绝写入长期记忆' };
      }
      if (sensitivityInfo.sensitivity === 'sensitive' && !cfg.privacy.storeSensitiveByDefault) {
        return { ok: false, error: 'sensitive_requires_opt_in', message: '敏感内容默认不长期保存' };
      }

      // 槽位结构校验（与规则抽取共用同一个校验器）；允许不提供槽位
      const rawPayload = input.payload && typeof input.payload === 'object' ? input.payload : {};
      let checkedPayload = {};
      if (Object.keys(rawPayload).length > 0) {
        const check = models.validateSlots(rawPayload, { maxPayloadBytes: cfg.extract.maxPayloadBytes });
        if (!check.ok) return { ok: false, error: 'invalid_payload', issues: check.errors };
        checkedPayload = check.payload;
      }

      const tier = ['core', 'normal', 'edge'].includes(String(input.tier)) ? String(input.tier) : 'normal';
      const confidence = Number.isFinite(input.confidence) ? Math.min(1, Math.max(0, Number(input.confidence))) : 0.9;
      const summary = String(input.summary ?? canonicalText).slice(0, cfg.extract.maxSummaryChars);

      // 状态由「调用方显式意图 + 来源 + 置信度」共同决定，不再一律 active：
      //  - state='active' 只有 user_explicit（用户直说）才被采纳，其它来源仍走阈值路由；
      //  - state='pending_confirm' 强制进待确认（哪怕置信度够高）；
      //  - 不传则由 writer 按 confidence / source_type 路由（agent_generated 永远只到 pending）。
      const requestedState = input.state === 'active' && sourceType === 'user_explicit'
        ? 'active'
        : input.state === 'pending_confirm'
          ? 'pending'
          : null;

      const candidate = {
        memoryType,
        tier,
        requestedState,
        confidence,
        sourceType,
        sourceRef: input.sourceRef ?? null,
        sourceRefs: Array.isArray(input.sourceRefs) ? input.sourceRefs : [],
        sensitivity: sensitivityInfo.sensitivity,
        canonicalText,
        summary,
        payload: checkedPayload,
        payloadErrors: [],
        validFrom: input.validFrom ?? null,
        validUntil: input.validUntil ?? null,
        status: checkedPayload?.status ?? 'unknown',
        when: checkedPayload?.when ?? null,
        explicit: sourceType === 'user_explicit',
        createdAt: now.toISOString(),
      };

      let result = null;
      try {
        result = transaction(handle, () => writer.writeCandidate(handle, cfg, scope, candidate, {
          now,
          sourceRef: candidate.sourceRef,
        }));
      } catch (error) {
        return { ok: false, error: 'write_failed', message: String(error?.message ?? error) };
      }
      if (!result?.nodeId) {
        return { ok: false, error: result?.reason ?? 'write_rejected', state: result?.state ?? null };
      }
      return {
        ok: true,
        node_id: result.nodeId,
        state: result.state,
        memory_type: memoryType,
        tier,
        deduplicated: Boolean(result.duplicateOf),
        pending_confirm: result.pendingConfirm,
        anchors: (result.anchors ?? []).map((anchor) => anchor.display_token ?? anchor),
        owner_scope: scope,
      };
    },

    /** 召回；同时记录指标并更新 last_recalled_at（只对真正注入的节点）。 */
    recall(query, opts = {}) {
      const scope = resolveScope(opts.scope);
      const now = opts.now ?? new Date();
      const nowIso = now.toISOString();
      if (!cfg.enabled) return { ok: false, error: 'disabled' };
      let result;
      try {
        result = retriever.recall(handle, cfg, scope, query, {
          now,
          budgetTokens: opts.budgetTokens,
          includeHistorical: opts.includeHistorical === true,
          includeSensitive: opts.includeSensitive === true,
        });
      } catch (error) {
        return { ok: false, error: 'recall_failed', message: String(error?.message ?? error) };
      }
      recordRecallMetrics(scope, result, nowIso);
      if (result.selectedIds.length > 0) {
        try {
          transaction(handle, () => {
            for (const nodeId of result.selectedIds) {
              const node = repo.getNode(handle, scope, nodeId);
              if (!node || node.state !== 'active') continue;
              const current = effectiveStrength(node, now, cfg.strength);
              const boosted = Math.min(1, current + cfg.strength.recallBoost);
              repo.updateNode(handle, scope, nodeId, {
                last_recalled_at: nowIso,
                strength_base: Number(boosted.toFixed(4)),
                strength_base_at: nowIso,
                updated_at: nowIso,
              });
              if (node.stage !== 'full') lifecycle.promoteStage(handle, scope, nodeId, { now });
            }
            repo.recordEvent(handle, {
              ownerScope: scope,
              op: 'recall_memory',
              targetId: null,
              result: 'ok',
              detail: { candidates: result.metrics.candidateCount, selected: result.metrics.selectedCount },
              now: nowIso,
            });
          });
        } catch {
          // 用量统计失败不影响本次注入。
        }
      }
      return { ok: true, owner_scope: scope, ...result };
    },

    /**
     * 纯读检索（PCE 契约 §3.2）。
     * 不写 strength / last_recalled_at、不做注入预算裁剪；只写"检索"统计。
     * @param {string} query
     * @param {{ scope?: string, now?: Date, limit?: number, includeHistorical?: boolean, includeSensitive?: boolean }} [opts]
     */
    search(query, opts = {}) {
      const scope = resolveScope(opts.scope);
      const now = opts.now ?? new Date();
      const nowIso = now.toISOString();
      if (!cfg.enabled) return { ok: false, error: 'disabled' };
      let result;
      try {
        result = retriever.searchCandidates(handle, cfg, scope, String(query ?? ''), {
          now,
          limit: opts.limit,
          includeHistorical: opts.includeHistorical === true,
          includeSensitive: opts.includeSensitive === true,
        });
      } catch (error) {
        return { ok: false, error: 'search_failed', message: String(error?.message ?? error) };
      }
      recordRetrievalMetrics(scope, result.metrics, nowIso);
      return { ok: true, owner_scope: scope, ...result };
    },

    /**
     * 提交一次"实际注入"（PCE 契约 §3.2 / §3.4）。
     * 幂等按 packageId；只有被注入的 active 节点会得到"注入标记"（strength + last_recalled_at + 阶段回升）。
     * @param {{ packageId: string, injectedIds?: string[], injectedTokens?: number, usedTokens?: number }} input
     */
    commitUsage(input = {}, opts = {}) {
      const scope = resolveScope(opts.scope);
      const now = opts.now ?? new Date();
      const nowIso = now.toISOString();
      const packageId = String(input.packageId ?? '').trim();
      if (packageId.length === 0) {
        return { ok: false, error: 'invalid_argument', message: 'packageId 必填' };
      }
      if (!cfg.enabled) return { ok: false, error: 'disabled' };
      const ids = Array.isArray(input.injectedIds)
        ? input.injectedIds.filter((nodeId) => typeof nodeId === 'string' && nodeId.length > 0)
        : [];
      const injectedTokens = Number.isFinite(input.injectedTokens) ? Math.max(0, Number(input.injectedTokens)) : 0;
      // 只有宿主明确反馈"确实被使用"时才记；注入 ≠ 使用（契约 §3.3）。
      const usedTokens = Number.isFinite(input.usedTokens) ? Math.max(0, Number(input.usedTokens)) : null;

      try {
        return transaction(handle, () => {
          if (!repo.claimPackage(handle, scope, packageId, nowIso, { injectedCount: ids.length, injectedTokens })) {
            // 同一 package 重复提交：不重复计数、不重复加 strength。
            return { ok: true, counted: false, owner_scope: scope };
          }
          let marked = 0;
          for (const nodeId of ids) {
            const node = repo.getNode(handle, scope, nodeId);
            if (!node || node.state !== 'active') continue;
            const current = effectiveStrength(node, now, cfg.strength);
            const boosted = Math.min(1, current + cfg.strength.recallBoost);
            repo.updateNode(handle, scope, nodeId, {
              last_recalled_at: nowIso,
              strength_base: Number(boosted.toFixed(4)),
              strength_base_at: nowIso,
              updated_at: nowIso,
            });
            if (node.stage !== 'full') lifecycle.promoteStage(handle, scope, nodeId, { now });
            marked += 1;
          }
          repo.insertStat(handle, scope, 'injection_count', 1, nowIso);
          repo.insertStat(handle, scope, 'injected_tokens', injectedTokens, nowIso);
          if (usedTokens !== null) repo.insertStat(handle, scope, 'used_tokens_feedback', usedTokens, nowIso);
          repo.recordEvent(handle, {
            ownerScope: scope,
            op: 'commit_usage',
            targetId: null,
            result: 'ok',
            detail: { package_id: packageId, injected: marked },
            now: nowIso,
          });
          return { ok: true, counted: true, owner_scope: scope, injected: marked };
        });
      } catch (error) {
        return { ok: false, error: 'commit_failed', message: String(error?.message ?? error) };
      }
    },

    /** 召回并渲染成可注入的文本片段（供回复前注入使用）。 */
    recallForInjection(query, opts = {}) {
      const result = service.recall(query, opts);
      if (!result.ok) return { ok: false, error: result.error, text: '', result: null };
      return {
        ok: true,
        text: retriever.renderInjection(result, cfg),
        result,
        budgetTokens: result.metrics.budgetTokens,
      };
    },

    remember(input, opts = {}) {
      const scope = resolveScope(opts.scope);
      const out = control.rememberMemory(handle, cfg, scope, {
        nodeId: input?.nodeId,
        text: input?.text,
        now: opts.now ?? new Date(),
        hash,
      });
      return { ...out, owner_scope: scope };
    },

    forget(input, opts = {}) {
      const scope = resolveScope(opts.scope);
      const now = opts.now ?? new Date();
      if (input?.nodeId) return { owner_scope: scope, ...control.forgetMemory(handle, cfg, scope, { nodeId: input.nodeId, now, hash }) };
      return { owner_scope: scope, ...control.forgetByQuery(handle, cfg, scope, { query: input?.query, now, hash }) };
    },

    correct(input, opts = {}) {
      const scope = resolveScope(opts.scope);
      const out = control.correctMemory(handle, cfg, scope, {
        nodeId: input?.nodeId,
        text: input?.text,
        now: opts.now ?? new Date(),
      });
      return { ...out, owner_scope: scope };
    },

    list(filter = {}, opts = {}) {
      const scope = resolveScope(opts.scope);
      const page = control.listMemories(handle, cfg, scope, filter);
      return { owner_scope: scope, ...page };
    },

    detail(nodeId, opts = {}) {
      const scope = resolveScope(opts.scope);
      const node = control.getMemoryDetail(handle, scope, nodeId);
      return node ? { ok: true, owner_scope: scope, memory: node } : { ok: false, error: 'not_found', nodeId };
    },

    /** scope 级版本号（单行查询；PCE 用它判断派生摘要是否失效）。 */
    scopeVersion(opts = {}) {
      const scope = resolveScope(opts.scope);
      return { owner_scope: scope, ...repo.readScopeVersion(handle, scope) };
    },

    /**
     * 同主题版本链（PCE 契约）。
     * nodeId / topicKey 二选一；时间正序；含 superseded/cancelled/expired；
     * deleted 只返回墓碑（正文已清空，故 canonical_preview 为 null）。
     */
    history(input = {}, opts = {}) {
      const scope = resolveScope(opts.scope);
      const nodeId = typeof input.nodeId === 'string' && input.nodeId.length > 0 ? input.nodeId : null;
      const topicKey = typeof input.topicKey === 'string' && input.topicKey.length > 0 ? input.topicKey : null;
      if (Boolean(nodeId) === Boolean(topicKey)) {
        return { ok: false, error: 'invalid_argument', message: 'history 需要 nodeId 或 topicKey 二选一' };
      }
      const limit = Math.min(Math.max(Number(input.limit) || 20, 1), 100);
      let nodes = [];
      let resolvedTopic = topicKey;
      if (nodeId) {
        const node = repo.getNode(handle, scope, nodeId);
        if (!node) return { ok: false, error: 'not_found', nodeId };
        resolvedTopic = node.topic_key ?? null;
        nodes = resolvedTopic
          ? repo.listByTopicKey(handle, scope, resolvedTopic, limit)
          : buildVersionChain(handle, scope, node);
      } else {
        nodes = repo.listByTopicKey(handle, scope, topicKey, limit);
      }
      return {
        ok: true,
        owner_scope: scope,
        topic_key: resolvedTopic,
        order: 'asc',
        versions: nodes.slice(0, limit).map((node) => ({
          node_id: node.node_id,
          state: node.state,
          created_at: node.created_at,
          supersedes: node.supersedes_node_id ?? null,
          canonical_preview: node.canonical_text ? String(node.canonical_text).slice(0, 80) : null,
        })),
      };
    },

    confirm(input, opts = {}) {
      const scope = resolveScope(opts.scope);
      const out = control.confirmMemory(handle, cfg, scope, {
        nodeId: input?.nodeId,
        confirmed: input?.confirmed,
        now: opts.now ?? new Date(),
      });
      return { ...out, owner_scope: scope };
    },

    daily(opts = {}) {
      const scope = resolveScope(opts.scope);
      return { owner_scope: scope, ...lifecycle.runDaily(handle, cfg, scope, { now: opts.now ?? new Date() }) };
    },

    weekly(opts = {}) {
      const scope = resolveScope(opts.scope);
      if (!cfg.lifecycle.weeklyMetricsEnabled) return { owner_scope: scope, ok: false, skipped: true, reason: 'disabled' };
      return { owner_scope: scope, ...lifecycle.weeklyMetrics(handle, scope, { now: opts.now ?? new Date(), days: opts.days }) };
    },

    integrity(opts = {}) {
      const scope = resolveScope(opts.scope);
      return { owner_scope: scope, ...lifecycle.checkIntegrity(handle, scope) };
    },

    rebuildIndex(opts = {}) {
      const scope = resolveScope(opts.scope);
      return { owner_scope: scope, ...lifecycle.rebuildIndex(handle, scope, { now: opts.now ?? new Date() }) };
    },

    cleanupCandidates(opts = {}) {
      const scope = resolveScope(opts.scope);
      return { owner_scope: scope, candidates: lifecycle.cleanupCandidates(handle, cfg, scope, { now: opts.now ?? new Date() }) };
    },

    /** 内部：可用注入预算（供适配器按真实上下文窗口收紧）。 */
    budget(contextWindowTokens) {
      return resolveMemoryBudget(cfg, contextWindowTokens);
    },

    resolveScope,
    hash,
  };

  return service;
}

/**
 * 构造某节点的版本链：沿 supersedes 向前追旧值，再向后追"被谁替代"。
 * 没有 topic_key 的旧数据靠这条路径也能拿到完整链。
 */
function buildVersionChain(handle, ownerScope, start, { maxForward = 50 } = {}) {
  const chain = [start];
  const seen = new Set([start.node_id]);
  let cursor = start;
  while (cursor.supersedes_node_id) {
    const previous = repo.getNode(handle, ownerScope, cursor.supersedes_node_id);
    if (!previous || seen.has(previous.node_id)) break;
    seen.add(previous.node_id);
    chain.unshift(previous);
    cursor = previous;
  }
  let forward = start;
  for (let index = 0; index < maxForward; index += 1) {
    const [next] = repo.listSupersedingNodes(handle, ownerScope, forward.node_id, 1);
    if (!next || seen.has(next.node_id)) break;
    seen.add(next.node_id);
    chain.push(next);
    forward = next;
  }
  return chain;
}

// ── 进程内单例：MCP 工具与 Harness 插件各自 import 时共用同一个连接 ────────────
const instances = new Map();

/**
 * 取（或创建）以数据库路径为键的单例服务。
 * 同一个进程里既跑 MCP server 又跑插件时，避免开出两个连接抢 WAL 锁。
 */
export function getMemoryService(options = {}) {
  const key = options.configFile ?? options.config?.databasePath ?? `${PLUGIN_ROOT}::default`;
  const existing = instances.get(key);
  if (existing) return existing;
  const created = createMemoryService(options);
  instances.set(key, created);
  return created;
}

export function closeAllMemoryServices() {
  for (const service of instances.values()) service.close();
  instances.clear();
}

export { RECALLABLE_STATES };
