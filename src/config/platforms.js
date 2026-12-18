/**
 * 平台注册表：后端路由 / 统计 / 导出 / 通知与前端列表共用同一份清单
 */
const PLATFORMS = [
  { key: 'trae', label: 'Trae', prefix: 'trae:', info: 'trae-signin/v1/account' },
  { key: 'wb', label: 'WorkBuddy', prefix: 'wb:', info: 'wb-signin/v1/account' },
  { key: 'qoder', label: 'Qoder', prefix: 'qoder:', info: 'qoder-signin/v1/account' },
  { key: 'doubao', label: '豆包', prefix: 'doubao:', info: 'doubao-signin/v1/account' },
  { key: 'mm', label: 'MiniMax Code', prefix: 'mm:', info: 'minimax-signin/v1/account' },
];
const PLATFORM_KEYS = PLATFORMS.map((p) => p.key);
const PLATFORM_LABEL = Object.fromEntries(PLATFORMS.map((p) => [p.key, p.label]));

export { PLATFORMS, PLATFORM_KEYS, PLATFORM_LABEL };
