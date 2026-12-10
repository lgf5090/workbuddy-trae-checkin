import test from 'node:test';
import assert from 'node:assert/strict';
import { createHarness, cookieHeader, jsonResponse } from './helpers.mjs';

function notifyOutbound(request) {
  const u = new URL(request.url);
  if (u.hostname === 'api.telegram.org') return jsonResponse({ ok: true, result: {} });
  if (u.hostname === 'api.day.app') return jsonResponse({ code: 200, message: 'ok' });
  if (u.hostname === 'bots.qq.com') return jsonResponse({ access_token: 'qq-token', expires_in: 7200 });
  if (u.hostname === 'api.sgroup.qq.com') return jsonResponse({ id: 'msg' });
  return jsonResponse({ error: 'unmocked ' + u.hostname }, 502);
}

async function saveConfig(h, cookie, body) {
  return h.fetch('/api/notify', {
    method: 'POST',
    headers: { ...cookieHeader(cookie), 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

const FULL = {
  telegram: { enabled: true, token: '123:abc', chatId: '8888', onlyOnFailure: false },
  qq: { enabled: false, appId: 'app', secret: 'secret', openid: 'openid', sandbox: false, onlyOnFailure: true },
  bark: { enabled: true, server: 'https://api.day.app', key: 'bark-key', group: '签到', sound: '', onlyOnFailure: false },
  email: {
    enabled: false,
    accountId: 'acc',
    apiToken: 'email-token',
    from: 'a@example.com',
    fromName: '签到',
    to: 'b@example.com',
    onlyOnFailure: true,
  },
};

test('/api/notify GET 只回显掩码，不回传密钥', async (t) => {
  const h = await createHarness({ outbound: notifyOutbound });
  t.after(() => h.dispose());
  const { cookie } = await h.login();

  let res = await saveConfig(h, cookie, FULL);
  assert.equal(res.status, 200);

  res = await h.fetch('/api/notify', { headers: cookieHeader(cookie) });
  assert.equal(res.status, 200);
  const cfg = await res.json();
  assert.equal(cfg.telegram.token, '已配置');
  assert.equal(cfg.telegram.tokenSet, true);
  assert.equal(cfg.telegram.chatId, '8888');
  assert.equal(cfg.qq.secret, '已配置');
  assert.equal(cfg.qq.secretSet, true);
  assert.equal(cfg.bark.key, '已配置');
  assert.equal(cfg.bark.keySet, true);
  assert.equal(cfg.email.apiToken, '已配置');
  assert.equal(cfg.email.apiTokenSet, true);
  const raw = JSON.stringify(cfg);
  assert.equal(raw.includes('123:abc'), false);
  assert.equal(raw.includes('bark-key'), false);
  assert.equal(raw.includes('email-token'), false);
});

test('/api/notify 部分保存应保留未提交的非密钥字段', async (t) => {
  const h = await createHarness({ outbound: notifyOutbound });
  t.after(() => h.dispose());
  const { cookie } = await h.login();
  assert.equal((await saveConfig(h, cookie, FULL)).status, 200);

  const partial = await saveConfig(h, cookie, {
    telegram: { enabled: true, token: '', chatId: '', onlyOnFailure: false },
  });
  assert.equal(partial.status, 200);

  const cfg = await (await h.fetch('/api/notify', { headers: cookieHeader(cookie) })).json();
  assert.equal(cfg.telegram.chatId, '8888');
  assert.equal(cfg.telegram.tokenSet, true);
  assert.equal(cfg.bark.keySet, true);
  assert.equal(cfg.qq.secretSet, true);
});

test('/api/notify/test 会真实调用已配置渠道的 outbound fetch', async (t) => {
  const h = await createHarness({ outbound: notifyOutbound });
  t.after(() => h.dispose());
  const { cookie } = await h.login();
  assert.equal((await saveConfig(h, cookie, FULL)).status, 200);

  const res = await h.fetch('/api/notify/test', {
    method: 'POST',
    headers: cookieHeader(cookie),
  });
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(Array.isArray(data.channels), true);
  assert.equal(data.channels.includes('telegram'), true);
  assert.equal(data.channels.includes('bark'), true);
  assert.equal(data.errors, undefined);
});

test('/api/notify/test?channel=bark 只测试指定渠道', async (t) => {
  const h = await createHarness({ outbound: notifyOutbound });
  t.after(() => h.dispose());
  const { cookie } = await h.login();
  assert.equal((await saveConfig(h, cookie, FULL)).status, 200);

  const res = await h.fetch('/api/notify/test?channel=bark', {
    method: 'POST',
    headers: cookieHeader(cookie),
  });
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.deepEqual(data.channels, ['bark']);
});

test('/api/notify 拒绝内网 Bark 服务器', async (t) => {
  const h = await createHarness({ outbound: notifyOutbound });
  t.after(() => h.dispose());
  const { cookie } = await h.login();
  const res = await saveConfig(h, cookie, {
    bark: { enabled: true, server: 'http://127.0.0.1:8080', key: 'k', group: 'g', sound: '', onlyOnFailure: false },
  });
  assert.equal(res.status, 400);
});

test('/api/notify 拒绝非法发件/收件地址', async (t) => {
  const h = await createHarness({ outbound: notifyOutbound });
  t.after(() => h.dispose());
  const { cookie } = await h.login();
  assert.equal((await saveConfig(h, cookie, FULL)).status, 200);

  let res = await saveConfig(h, cookie, { email: { from: 'not-an-email' } });
  assert.equal(res.status, 400);

  res = await saveConfig(h, cookie, { email: { to: 'a@b.com, c@d.com' } });
  assert.equal(res.status, 400);
});
