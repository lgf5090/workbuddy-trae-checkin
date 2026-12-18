// 控制台页面 JS 是模板字符串，默认 ESLint 看不到；
// scripts/lint-page.mjs 会把 pageAssets().js 写到 .wrangler/page-lint.js 再用这份配置检查。
// 页面脚本依赖大量运行时全局（document/window/state/...），这里关掉 no-undef，
// 重点拦住历史上真正出过问题的重复声明、const 重赋值、重复键与不可达代码。
export default [
  {
    files: ['**/*.js'],
    languageOptions: {
      ecmaVersion: 2023,
      sourceType: 'script',
    },
    rules: {
      'no-undef': 'off',
      'no-redeclare': 'error',
      'no-const-assign': 'error',
      'no-dupe-keys': 'error',
      'no-dupe-args': 'error',
      'no-func-assign': 'error',
      'no-unreachable': 'error',
      'no-var': 'error',
      'prefer-const': 'error',
      'eqeqeq': ['error', 'always', { null: 'ignore' }],
      'no-unused-vars': 'off',
    },
  },
];
