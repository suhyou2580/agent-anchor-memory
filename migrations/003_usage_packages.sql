-- 003：注入包幂等表（PCE 契约 DECISIONS.md §3.2 / §3.3）
--
-- 为什么需要它：commit_usage 由上层（PCE）按"上下文包"提交，
-- 同一 package_id 可能因重试被提交多次；没有幂等键就会重复计注入、重复加 strength。
-- 只存最小的元数据（不含正文），允许新增表、不允许新增数据库。

CREATE TABLE IF NOT EXISTS usage_packages (
  owner_scope    TEXT NOT NULL,
  package_id     TEXT NOT NULL,
  injected_count INTEGER NOT NULL DEFAULT 0,
  injected_tokens INTEGER NOT NULL DEFAULT 0,
  created_at     TEXT NOT NULL,
  PRIMARY KEY (owner_scope, package_id)
);
