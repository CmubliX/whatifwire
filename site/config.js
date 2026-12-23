/*
 * WhatIfWire 前端运行时配置（纯静态文件，部署时可改，不用重新构建）。
 *
 * apiBase:
 *   ""                      → 同源：页面和接口由同一个 Node 后端托管（默认，适合单机 Docker / 本机 node server/src/index.js）
 *   "https://api.xxx.com"   → 前后端分离：前端静态页面托管在别处，接口与 WebSocket 指向这个后端地址（末尾不要加 /）
 *
 * 前后端分离时，后端必须设置：
 *   WW_PUBLIC_ORIGIN=https://你的前端域名     （允许跨域来源，逗号分隔）
 *   WW_COOKIE_SAMESITE=None                    （跨站 Cookie，需 HTTPS；后端会自动强制 Secure）
 * 可以用 `node deploy/configure.mjs --api https://api.xxx.com` 生成，也可以直接改这个文件。
 */
window.WW_CONFIG = {
  apiBase: "",
  /* 可选：WebSocket 地址单独指定（默认由 apiBase 推导，http→ws / https→wss） */
  wsBase: ""
};
