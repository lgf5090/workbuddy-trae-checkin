import test from 'node:test';
import assert from 'node:assert/strict';
import { createHarness, cookieHeader, futureJwt, jsonResponse, CRON_SECRET } from './helpers.mjs';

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

/* 失败场景用的上游：claim 返回非鉴权业务错误（不进入冷却），方便重复触发 failure */
function failTraeOutbound(barkHits) {
  return async (request) => {
    const u = new URL(request.url);
    if (u.hostname === 'api.trae.cn') {
      if (u.pathname.endsWith('/checkin_credits/status')) {
        return jsonResponse({ code: 0, checked_in: false, credits: 150, extra_credits: 50 });
      }
      if (u.pathname.endsWith('/checkin_credits/claim')) {
        return jsonResponse({ code: 1234, message: 'mock upstream fail' });
      }
      if (u.pathname.endsWith('/pay/ide_user_ent_usage')) {
        return jsonResponse({ data: { usage_summary: { total_amount: 100, consumed_amount: 0 } } });
      }
    }
    if (u.hostname === 'api.day.app') {
      barkHits.push(JSON.parse(await request.text()));
      return jsonResponse({ code: 200, message: 'ok' });
    }
    return jsonResponse({ error: 'unmocked ' + u.hostname }, 502);
  };
}

test('手动单账号签到失败会触发 Bark，同一账号当天只推一次', async (t) => {
  const barkHits = [];
  const h = await createHarness({ outbound: failTraeOutbound(barkHits) });
  t.after(() => h.dispose());
  const { cookie } = await h.login();
  assert.equal((await saveConfig(h, cookie, {
    bark: { enabled: true, server: 'https://api.day.app', key: 'bark-key', group: '签到', sound: '', onlyOnFailure: true },
  })).status, 200);
  await h.seedAccount('trae', {
    id: 'trae-fail',
    label: 'Trae 失败号',
    deviceId: '123456789012345',
    accessToken: futureJwt({ sub: 'fail' }),
    refreshToken: 'rt',
    lastState: 'new',
  });

  const post = () => h.fetch('/trae/api/run-one', {
    method: 'POST',
    headers: { ...cookieHeader(cookie), 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'trae-fail' }),
  });
  const first = await (await post()).json();
  assert.equal(first.state, 'error');
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(barkHits.length, 1, '失败应触发一次 Bark');
  assert.match(barkHits[0].title, /签到完成/);
  assert.match(barkHits[0].body, /Trae 失败号/);
  assert.match(barkHits[0].body, /登录态|失败/);

  const second = await (await post()).json();
  assert.equal(second.state, 'error');
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(barkHits.length, 1, '同一账号同一天的重复失败不再刷屏');
});

test('平台「立即签到」失败也会触发 Bark', async (t) => {
  const barkHits = [];
  const h = await createHarness({ outbound: failTraeOutbound(barkHits) });
  t.after(() => h.dispose());
  const { cookie } = await h.login();
  assert.equal((await saveConfig(h, cookie, {
    bark: { enabled: true, server: 'https://api.day.app', key: 'bark-key', group: '签到', sound: '', onlyOnFailure: true },
  })).status, 200);
  await h.seedAccount('trae', {
    id: 'trae-run-fail',
    label: 'Trae 批量失败号',
    deviceId: '123456789012345',
    accessToken: futureJwt({ sub: 'fail2' }),
    refreshToken: 'rt',
    lastState: 'new',
  });

  const res = await h.fetch('/trae/api/run', { method: 'POST', headers: cookieHeader(cookie) });
  const data = await res.json();
  assert.equal(data.failed, 1);
  await new Promise((r) => setTimeout(r, 600));
  assert.equal(barkHits.length, 1);
  assert.match(barkHits[0].body, /Trae 批量失败号/);
});

test('QQ access_token 缓存命中：连续两次推送只换一次 token', async (t) => {
  let tokenHits = 0;
  let sendHits = 0;
  const outbound = async (request) => {
    const u = new URL(request.url);
    if (u.hostname === 'bots.qq.com') {
      tokenHits++;
      return jsonResponse({ access_token: 'qq-token', expires_in: 7200 });
    }
    if (u.hostname === 'api.sgroup.qq.com') {
      sendHits++;
      return jsonResponse({ id: 'msg' });
    }
    return jsonResponse({ error: 'unmocked ' + u.hostname }, 502);
  };
  const h = await createHarness({ outbound });
  t.after(() => h.dispose());
  const { cookie } = await h.login();
  assert.equal((await saveConfig(h, cookie, {
    qq: { enabled: true, appId: 'app', secret: 'secret', openid: 'openid', sandbox: false, onlyOnFailure: false },
  })).status, 200);

  for (let i = 0; i < 2; i++) {
    const res = await h.fetch('/api/notify/test?channel=qq', {
      method: 'POST',
      headers: cookieHeader(cookie),
    });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.errors, undefined, '两次推送都应成功');
  }

  assert.equal(sendHits, 2, '两次推送各发一条消息');
  assert.equal(tokenHits, 1, '第二次推送必须命中 KV 里的加密缓存，不能再换 token');
});

test('QQ 缓存里的明文 JSON 不再被当作 token 使用', async (t) => {
  let tokenHits = 0;
  const outbound = async (request) => {
    const u = new URL(request.url);
    if (u.hostname === 'bots.qq.com') {
      tokenHits++;
      return jsonResponse({ access_token: 'fresh-token', expires_in: 7200 });
    }
    if (u.hostname === 'api.sgroup.qq.com') return jsonResponse({ id: 'msg' });
    return jsonResponse({ error: 'unmocked ' + u.hostname }, 502);
  };
  const h = await createHarness({ outbound });
  t.after(() => h.dispose());
  const { cookie } = await h.login();
  assert.equal((await saveConfig(h, cookie, {
    qq: { enabled: true, appId: 'app', secret: 'secret', openid: 'openid', sandbox: false, onlyOnFailure: false },
  })).status, 200);

  // 模拟历史遗留的明文缓存：有人可以直接写 KV 注入任意 token
  await h.kv.put('notify:qq_token', JSON.stringify({ appId: 'app', token: 'injected', exp: Date.now() + 3600e3 }));

  const res = await h.fetch('/api/notify/test?channel=qq', {
    method: 'POST',
    headers: cookieHeader(cookie),
  });
  assert.equal(res.status, 200);
  assert.equal(tokenHits, 1, '明文缓存必须被忽略，重新换 token');
});

test('通知发送失败时不落去重标记，渠道恢复后当天仍会补推', async (t) => {
  const barkHits = [];
  let barkBroken = true;
  const outbound = async (request) => {
    const u = new URL(request.url);
    if (u.hostname === 'api.trae.cn') {
      if (u.pathname.endsWith('/checkin_credits/status')) {
        return jsonResponse({ code: 0, checked_in: false, credits: 150, extra_credits: 50 });
      }
      if (u.pathname.endsWith('/checkin_credits/claim')) {
        return jsonResponse({ code: 1234, message: 'mock upstream fail' });
      }
      if (u.pathname.endsWith('/pay/ide_user_ent_usage')) {
        return jsonResponse({ data: { usage_summary: { total_amount: 100, consumed_amount: 0 } } });
      }
    }
    if (u.hostname === 'api.day.app') {
      if (barkBroken) return jsonResponse({ code: 500, message: 'boom' }, 500);
      barkHits.push(JSON.parse(await request.text()));
      return jsonResponse({ code: 200, message: 'ok' });
    }
    return jsonResponse({ error: 'unmocked ' + u.hostname }, 502);
  };
  const h = await createHarness({ outbound });
  t.after(() => h.dispose());
  const { cookie } = await h.login();
  assert.equal((await saveConfig(h, cookie, {
    bark: { enabled: true, server: 'https://api.day.app', key: 'bark-key', group: '签到', sound: '', onlyOnFailure: true },
  })).status, 200);
  await h.seedAccount('trae', {
    id: 'trae-notify-retry',
    label: 'Trae 通知重试号',
    deviceId: '123456789012345',
    accessToken: futureJwt({ sub: 'retry' }),
    refreshToken: 'rt',
    lastState: 'new',
  });
  const post = () => h.fetch('/trae/api/run-one', {
    method: 'POST',
    headers: { ...cookieHeader(cookie), 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'trae-notify-retry' }),
  });

  assert.equal((await (await post()).json()).state, 'error');
  // Bark 返回 500 时会重试一次，两次都失败；此时不能写去重标记
  await new Promise((r) => setTimeout(r, 2500));
  assert.equal(barkHits.length, 0, '渠道故障期间没有送达');

  barkBroken = false;
  assert.equal((await (await post()).json()).state, 'error');
  await new Promise((r) => setTimeout(r, 800));
  assert.equal(barkHits.length, 1, '渠道恢复后当天仍应补推一次');
});

test('/cron 定时签到失败时按「只在失败时发」推送 Bark', async (t) => {
  const barkHits = [];
  const h = await createHarness({ outbound: failTraeOutbound(barkHits) });
  t.after(() => h.dispose());
  const { cookie } = await h.login();
  assert.equal((await saveConfig(h, cookie, {
    bark: { enabled: true, server: 'https://api.day.app', key: 'bark-key', group: '签到', sound: '', onlyOnFailure: true },
  })).status, 200);
  await h.seedAccount('trae', {
    id: 'trae-cron-fail',
    label: 'Trae 定时失败号',
    deviceId: '123456789012345',
    accessToken: futureJwt({ sub: 'fail3' }),
    refreshToken: 'rt',
    lastState: 'new',
  });

  const res = await h.fetch('/cron', {
    method: 'POST',
    headers: { 'x-cron-secret': CRON_SECRET },
  });
  assert.equal(res.status, 202, '外部触发立即返回，后台继续跑');
  await new Promise((r) => setTimeout(r, 1500));
  assert.equal(barkHits.length, 1);
  assert.match(barkHits[0].body, /Trae 定时失败号/);
});

test('四个渠道的「只在失败时发」默认值统一为 true', async (t) => {
  const h = await createHarness({
    bindings: {
      TG_BOT_TOKEN: '123:abc',
      TG_CHAT_ID: '8888',
      QQ_APP_ID: 'app',
      QQ_APP_SECRET: 'secret',
      QQ_OPENID: 'openid',
      BARK_KEY: 'bark-key',
    },
  });
  t.after(() => h.dispose());
  const { cookie } = await h.login();
  const cfg = await (await h.fetch('/api/notify', { headers: cookieHeader(cookie) })).json();
  for (const ch of ['telegram', 'qq', 'bark']) {
    assert.equal(cfg[ch].onlyOnFailure, true, ch + ' 默认应只在失败时发');
  }
});

test('保存配置时 onlyOnFailure 接受 1 / 0，不再静默当成 false', async (t) => {
  const h = await createHarness({ outbound: notifyOutbound });
  t.after(() => h.dispose());
  const { cookie } = await h.login();

  assert.equal((await saveConfig(h, cookie, {
    telegram: { enabled: true, token: '123:abc', chatId: '8888', onlyOnFailure: 1 },
  })).status, 200);
  let cfg = await (await h.fetch('/api/notify', { headers: cookieHeader(cookie) })).json();
  assert.equal(cfg.telegram.onlyOnFailure, true, '数字 1 应解析为 true');

  assert.equal((await saveConfig(h, cookie, {
    telegram: { enabled: true, token: '', chatId: '', onlyOnFailure: 0 },
  })).status, 200);
  cfg = await (await h.fetch('/api/notify', { headers: cookieHeader(cookie) })).json();
  assert.equal(cfg.telegram.onlyOnFailure, false, '数字 0 应解析为 false');
});
