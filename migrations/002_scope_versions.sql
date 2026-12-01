-- 002：scope 级版本号（PCE 契约 DECISIONS.md §3.5）
--
-- 两个版本号语义不同，不能合并：
--   source_version：任何写入/修订/确认/过期 → +1，用于**惰性**重算派生摘要（L0）
--   deletion_epoch：删除/撤销/纠正（撤回旧值）→ +1，用于**立即**停用旧派生摘要
--
-- 按 scope 维护（不全局递增），PCE 每次注入前用主键单行查询即可，成本与记忆量无关。

CREATE TABLE IF NOT EXISTS scope_versions (
  owner_scope    TEXT PRIMARY KEY,
  source_version INTEGER NOT NULL DEFAULT 0,
  deletion_epoch INTEGER NOT NULL DEFAULT 0,
  updated_at     TEXT NOT NULL
);
