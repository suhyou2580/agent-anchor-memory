import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createMemoryService } from '../../src/service.js';

/**
 * 缺省配置文件：
 * 三个入口（Host 插件 / MCP server / 库调用方）都走 createMemoryService()，
 * 缺省必须读 <插件目录或 baseDir>/config.json —— 旧版没有这个回落，
 * 线上改 config.json 完全无效（health 里 budget.cap 仍是内置默认 2000）。
 */
test('<baseDir>/config.json 会被自动读取（不需要 ANCHOR_MEMORY_CONFIG）', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'am-cfg-'));
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({
    databasePath: 'data/t.db',
    defaultScope: 'qq:cfg',
    recall: { maxMemoryTokens: 900 },
    adapter: { contextWindowTokens: 64000 },
  }), 'utf8');

  const service = createMemoryService({ baseDir: dir });
  try {
    assert.equal(service.cfg.recall.maxMemoryTokens, 900, '配置文件的预算必须生效');
    assert.equal(service.cfg.defaultScope, 'qq:cfg');
    // 64000 * 0.12 = 7680 > 900 ⇒ 取 900
    assert.equal(service.budget().budgetTokens, 900);
    assert.match(service.databasePath, /data[\\/]t\.db$/);
  } finally {
    service.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('没有配置文件时按内置默认值跑（不报错）', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'am-cfg-empty-'));
  const service = createMemoryService({ baseDir: dir });
  try {
    assert.equal(service.cfg.recall.maxMemoryTokens, 2000);
    assert.equal(service.cfg.enabled, true);
  } finally {
    service.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
