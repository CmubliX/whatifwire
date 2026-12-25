#!/usr/bin/env node
/**
 * 入口：node server/src/index.js
 * 环境变量：PORT / HOST / WW_DB / WW_SITE_DIR / WW_COOKIE_SECURE / WW_COOKIE_SAMESITE / WW_PUBLIC_ORIGIN /
 *           WW_AI_KEY / WW_AI_BASE / WW_AI_MODEL / WW_AI_VISION_MODEL / WW_AI_ASR_MODEL / WW_AI_DAILY_LIMIT
 */
import { createApp } from './app.js';

const app = createApp();
const { port, host } = await app.listen();
const shownHost = host === '0.0.0.0' || host === '::' ? 'localhost' : host;
console.log('');
console.log('  WhatIfWire 后端已启动（零第三方依赖）');
console.log('  ├─ 站点入口    http://' + shownHost + ':' + port + '/');
console.log('  ├─ 联机圆桌    http://' + shownHost + ':' + port + '/online/');
console.log('  ├─ 健康检查    http://' + shownHost + ':' + port + '/api/health');
console.log('  ├─ WebSocket   ws://' + shownHost + ':' + port + '/ws/rooms/:code');
console.log('  ├─ 跨域来源    ' + (app.config.publicOrigins.length ? app.config.publicOrigins.join(', ') : '未配置（仅同源）') + ' · Cookie SameSite=' + app.config.cookieSameSite + (app.config.cookieSecure ? '; Secure' : ''));
console.log('  ├─ 数据库      ' + app.config.dbPath);
console.log('  └─ AI 代理      ' + (app.config.ai.key ? '已配置 ' + app.config.ai.model : '未配置（设置 WW_AI_KEY 后启用）'));
console.log('');

let closing = false;
const shutdown = async (sig) => {
  if (closing) return;
  closing = true;
  console.log('\n[shutdown] 收到 ' + sig + '，正在关闭…');
  await app.close();
  try { app.db.raw.close(); } catch { /* ignore */ }
  process.exit(0);
};
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
