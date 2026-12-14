import test from 'node:test';
import assert from 'node:assert/strict';
import { __test } from '../../src/index.js';

test('未绑定 METRICS 时指标写入自动 no-op', () => {
  assert.doesNotThrow(() => __test.recordMetric({}, 'signin', ['trae', 'checked'], [1, 2]));
  assert.doesNotThrow(() => __test.recordMetric(null, 'run', ['all', 'ok'], [1]));
});

test('指标数据点按 Analytics Engine 结构写入', () => {
  const points = [];
  const env = { METRICS: { writeDataPoint(p) { points.push(p); } } };

  __test.recordMetric(env, 'signin', ['trae', 'checked'], [123, 10]);
  assert.equal(points.length, 1);
  assert.deepEqual(points[0].indexes, ['signin']);
  assert.deepEqual(points[0].blobs, ['signin', 'trae', 'checked']);
  assert.deepEqual(points[0].doubles, [123, 10]);

  __test.recordMetric(env, 'cron', ['10 0 * * *', 'ok'], [5000, 0]);
  assert.deepEqual(points[1].blobs, ['cron', '10 0 * * *', 'ok']);
  assert.deepEqual(points[1].doubles, [5000, 0]);
});

test('指标写入异常或非法数字不影响业务', () => {
  const env = {
    METRICS: {
      writeDataPoint() {
        throw new Error('AE down');
      },
    },
  };
  assert.doesNotThrow(() => __test.recordMetric(env, 'signin', ['trae', 'error'], [1]));

  const points = [];
  const ok = { METRICS: { writeDataPoint(p) { points.push(p); } } };
  __test.recordMetric(ok, 'run', ['all', 'ok'], [Number.NaN, Infinity, 3, undefined]);
  assert.deepEqual(points[0].doubles, [0, 0, 3, 0]);
});
