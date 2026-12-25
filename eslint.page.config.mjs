// 控制台页面 JS 是模板字符串，默认 ESLint 看不到；
// scripts/lint-page.mjs 会把 pageAssets().js 写到 .wrangler/page-lint.js 再用这份配置检查。
// 页面脚本用到的运行时全局（document / window / navigator…）由 globals.browser 白名单提供，
// 所以 no-undef 可以放心打开：它拦的正是「引用了不存在的变量」这种只在点下去才暴露的运行时错误
// （F-01 被 \r 截断出的中文标识符、F-02 的 copyText(id) 都是靠它一次性找出来的）。
import globals from 'globals';

export default [
  {
    files: ['**/*.js'],
    languageOptions: {
      ecmaVersion: 2023,
      sourceType: 'script',
      globals: { ...globals.browser },
    },
    rules: {
      'no-undef': 'error',
      'no-redeclare': 'error',
      'no-const-assign': 'error',
      'no-dupe-keys': 'error',
      'no-dupe-args': 'error',
      'no-func-assign': 'error',
      'no-unreachable': 'error',
      'no-var': 'error',
      'prefer-const': 'error',
      'eqeqeq': ['error', 'always', { null: 'ignore' }],
      'no-unused-vars': ['error', { args: 'none', caughtErrors: 'none', varsIgnorePattern: '^_' }],
      // 页面脚本同样加结构软护栏：单函数过长或分支过深时给出 warning
      'complexity': ['warn', 80],
      'max-depth': ['warn', 6],
      'max-params': ['warn', 8],
      'max-nested-callbacks': ['warn', 5],
      'max-lines-per-function': ['warn', { max: 300, skipBlankLines: true, skipComments: true }],
    },
  },
];
