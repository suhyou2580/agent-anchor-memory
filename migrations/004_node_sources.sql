-- 004：来源引用多值（PCE 契约 DECISIONS.md §3.2 source_refs）
--
-- 为什么独立成表而不是往 memory_nodes 加一列：
--   - 一条记忆可能来自多条消息/多个会话（例如"我讨厌香菜"被重复确认多次）
--   - 需要能按来源反查（"这条消息写进了哪些记忆"）
--   - 旧的单值 source_ref 保留在 memory_nodes 上，向后兼容
--
-- 删除语义与 node_anchors 一致：forget 的清理阶段必须显式删除本表行
-- （memory_nodes 只留墓碑，不会触发 ON DELETE CASCADE）。

CREATE TABLE IF NOT EXISTS node_sources (
  node_id     TEXT NOT NULL REFERENCES memory_nodes (node_id) ON DELETE CASCADE,
  owner_scope TEXT NOT NULL,
  source_type TEXT NOT NULL DEFAULT 'unknown',
  source_id   TEXT NOT NULL,
  created_at  TEXT NOT NULL,
  PRIMARY KEY (node_id, source_id)
);

CREATE INDEX IF NOT EXISTS ix_node_sources_lookup ON node_sources (owner_scope, source_id);
