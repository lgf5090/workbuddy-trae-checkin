import test from 'node:test';
import assert from 'node:assert/strict';
import { __test } from '../../src/index.js';

/** PKCS#8 DER → PEM（只用于测试导入缓存） */
function pkcs8Pem(der) {
  const b64 = Buffer.from(der).toString('base64').match(/.{1,64}/g).join('\n');
  return `-----BEGIN PRIVATE KEY-----\n${b64}\n-----END PRIVATE KEY-----`;
}

async function newP256Pem() {
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const der = await crypto.subtle.exportKey('pkcs8', pair.privateKey);
  return pkcs8Pem(new Uint8Array(der));
}

test('Trae 设备私钥导入结果按 PEM 缓存，同一私钥只 import 一次', async () => {
  const pem = await newP256Pem();
  const a = await __test.traeImportPrivateKey(pem, '');
  const b = await __test.traeImportPrivateKey(pem, '');
  assert.equal(a, b, '同一 PEM 应复用同一个 CryptoKey 对象');

  const other = await newP256Pem();
  const c = await __test.traeImportPrivateKey(other, '');
  assert.notEqual(a, c, '不同 PEM 不能复用');

  // 导入失败不能被永久缓存：再调用仍然拒绝，且错误信息可读
  await assert.rejects(() => __test.traeImportPrivateKey('not-a-pem', ''), /私钥不是 PKCS#8/);
  await assert.rejects(() => __test.traeImportPrivateKey('not-a-pem', ''), /私钥不是 PKCS#8/);
});

function countingKv() {
  const kv = {
    reads: 0,
    async get() {
      kv.reads++;
      return null;
    },
    async put() {},
    async delete() {},
    async list() {
      return { keys: [], list_complete: true, cursor: '' };
    },
  };
  return kv;
}

test('Qoder 机器身份按账号对象缓存，一次签到只读一次 KV', async () => {
  const kv = countingKv();
  const env = {
    QODER_KV: kv,
    QODER_MACHINE_TOKEN_CN: 'token-cn',
    QODER_MACHINE_TYPE_CN: 'type-cn',
    QODER_MACHINE_CODE_CN: 'code-cn',
    QODER_MACHINE_ID_CN: 'id-cn',
  };
  const acct = { id: 'q1', region: 'cn' };

  const first = await __test.qoderMachineIdentityFor(acct, env);
  assert.equal(first.token, 'token-cn');
  assert.equal(first.source, 'env');
  assert.equal(kv.reads, 1);

  // fetchCampaigns / claimCampaign / hasMachinePair 再取时应命中缓存
  const second = await __test.qoderMachineIdentityFor(acct, env);
  assert.equal(second, first);
  assert.equal(kv.reads, 1);

  // 不同账号对象互不串用（缓存生命周期跟随账号对象，生产里等于一次请求）
  await __test.qoderMachineIdentityFor({ id: 'q2', region: 'cn' }, env);
  assert.equal(kv.reads, 2);

  // 账号自带身份不需要读 KV
  const own = await __test.qoderMachineIdentityFor(
    { id: 'q3', region: 'cn', machine: { token: 'own-token', type: 'own-type' } },
    env
  );
  assert.equal(own.source, 'account');
  assert.equal(own.token, 'own-token');
  assert.equal(kv.reads, 2);
});

test('Qoder 机器身份缓存跟随账号地区，国内/国际互不影响', async () => {
  const kv = countingKv();
  const env = {
    QODER_KV: kv,
    QODER_MACHINE_TOKEN_CN: 'cn-token',
    QODER_MACHINE_TYPE_CN: 'cn-type',
    QODER_MACHINE_TOKEN_INTL: 'intl-token',
    QODER_MACHINE_TYPE_INTL: 'intl-type',
  };
  const cn = { id: 'q-cn', region: 'cn' };
  const intl = { id: 'q-intl', region: 'intl' };
  assert.equal((await __test.qoderMachineIdentityFor(cn, env)).token, 'cn-token');
  assert.equal((await __test.qoderMachineIdentityFor(intl, env)).token, 'intl-token');
  assert.equal(kv.reads, 2);
});
