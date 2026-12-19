/**
 * MASTER_KEY 轮换迁移
 */
import { nvOpenDetailed, nvSeal } from '../core/notify.js';
import { PLATFORMS } from '../config/platforms.js';
import { _openRecordWithKeys, _sealRecord, masterKeyCandidates } from '../lib/crypto.js';
import { runPool, withKvLock } from '../lib/runtime.js';
import { kvFor } from './env.js';

/* ------------------------------------------------------------------ */
/* MASTER_KEY 轮换迁移                                                  */
/*                                                                     */
/* 用法：先把旧密钥写进 MASTER_KEY_OLD，部署新 MASTER_KEY，再调用        */
/* POST /api/maintenance/rekey（先 dryRun:true 看数量，再 dryRun:false）。*/
/* 迁移只重写账号密文与通知配置；metadata 留给列表的渐进迁移重建。       */
/* ------------------------------------------------------------------ */

const REKEY_PLATFORMS = PLATFORMS.map((p) => [p.key, p.prefix, p.info]);

async function migrateMasterKey(env, { dryRun = true } = {}) {
  const current = String((env && env.MASTER_KEY) || '').trim();
  if (!current) throw new Error('缺少 MASTER_KEY');
  const keys = masterKeyCandidates(env);
  if (keys.length < 2) throw new Error('未配置 MASTER_KEY_OLD，没有可迁移的旧密钥');
  if (!env.KV) throw new Error('未绑定 KV，无法迁移');

  const out = {
    dryRun,
    keyCount: keys.length,
    platforms: {},
    notify: { scanned: 0, migrated: 0, skipped: 0, failed: 0 },
    errors: [],
  };

  for (const [platform, prefix, info] of REKEY_PLATFORMS) {
    const kv = kvFor(env, prefix);
    const st = { scanned: 0, migrated: 0, skipped: 0, busy: 0, failed: 0 };
    const ids = [];
    let cursor;
    do {
      const page = await kv.list({ prefix: 'acct:', cursor });
      for (const k of page.keys) {
        const id = String(k.name || '').slice('acct:'.length);
        if (id) ids.push(id);
      }
      cursor = page.list_complete ? null : page.cursor;
    } while (cursor);
    // 并发 4 路（每条仍走账号锁）：账号多时缩短单次请求耗时
    await runPool(ids, 4, async (id) => {
      st.scanned++;
      try {
        if (dryRun) {
          const raw = await kv.get('acct:' + id);
          if (!raw) { st.skipped++; return; }
          const opened = await _openRecordWithKeys(keys, info, raw, 'acct:' + id);
          if (opened.key === current) st.skipped++;
          else st.migrated++;
          return;
        }
        // 写入路径：与签到共用账号锁，锁内重读后再判断，避免覆盖新令牌
        const locked = await withKvLock(kv, 'acct:' + id, async () => {
          const raw = await kv.get('acct:' + id);
          if (!raw) return 'skipped';
          const opened = await _openRecordWithKeys(keys, info, raw, 'acct:' + id);
          if (opened.key === current) return 'skipped';
          const sealed = await _sealRecord(current, info, opened.obj, 'acct:' + id);
          // rekey 直接 kv.put，不经过 putAccount：这里必须自己尊重删除 tombstone，
          // 否则并发删除会被迁移写回复活（审计第 23 条）。读失败按已删除处理。
          if (await kv.get('deleted:' + id).catch(() => '1')) return 'skipped';
          // 不写旧 metadata：下一次列表会在锁内重读并重建，避免用列表快照覆盖并发状态
          await kv.put('acct:' + id, sealed);
          return 'migrated';
        }, 60000);
        if (locked.busy) st.busy++;
        else if (locked.value === 'migrated') st.migrated++;
        else st.skipped++;
      } catch (e) {
        st.failed++;
        out.errors.push({ platform, id, error: String((e && e.message) || e).slice(0, 200) });
      }
    });
    out.platforms[platform] = st;
  }

  // Qoder 控制台保存的设备身份 machine:<region> 也用同一把主密钥封装，
  // 但不在 acct: 前缀下；不一起迁移的话，换 MASTER_KEY 后设备身份会解密失败并静默回退。
  {
    const kv = kvFor(env, 'qoder:');
    const info = 'qoder-signin/v1/account';
    const st = { scanned: 0, migrated: 0, skipped: 0, busy: 0, failed: 0 };
    const names = [];
    let cursor;
    do {
      const page = await kv.list({ prefix: 'machine:', cursor });
      for (const k of page.keys) {
        const name = String(k.name || '');
        if (name) names.push(name);
      }
      cursor = page.list_complete ? null : page.cursor;
    } while (cursor);
    await runPool(names, 4, async (name) => {
      st.scanned++;
      try {
        if (dryRun) {
          const raw = await kv.get(name);
          if (!raw) { st.skipped++; return; }
          const opened = await _openRecordWithKeys(keys, info, raw, name);
          if (opened.key === current) st.skipped++;
          else st.migrated++;
          return;
        }
        const locked = await withKvLock(kv, name, async () => {
          const raw = await kv.get(name);
          if (!raw) return 'skipped';
          const opened = await _openRecordWithKeys(keys, info, raw, name);
          if (opened.key === current) return 'skipped';
          await kv.put(name, await _sealRecord(current, info, opened.obj, name));
          return 'migrated';
        }, 60000);
        if (locked.busy) st.busy++;
        else if (locked.value === 'migrated') st.migrated++;
        else st.skipped++;
      } catch (e) {
        st.failed++;
        out.errors.push({ platform: 'qoder-machine', id: name, error: String((e && e.message) || e).slice(0, 200) });
      }
    });
    out.platforms['qoder-machine'] = st;
  }

  for (const [key, info] of [['config', 'notify/v1/config'], ['qq_token', 'notify/v1/qq-token']]) {
    const raw = await env.KV.get('notify:' + key).catch(() => null);
    if (!raw) continue;
    out.notify.scanned++;
    try {
      const opened = await nvOpenDetailed(env, raw, info);
      if (opened.key === current) { out.notify.skipped++; continue; }
      if (!dryRun) {
        const opts = key === 'qq_token' && opened.obj && Number(opened.obj.exp) > Date.now()
          ? { expirationTtl: Math.max(120, Math.floor((Number(opened.obj.exp) - Date.now()) / 1000) - 300) }
          : undefined;
        await env.KV.put('notify:' + key, await nvSeal(env, opened.obj, info), opts);
      }
      out.notify.migrated++;
    } catch (e) {
      out.notify.failed++;
      out.errors.push({ platform: 'notify', id: key, error: String((e && e.message) || e).slice(0, 200) });
    }
  }

  return out;
}

export { REKEY_PLATFORMS, migrateMasterKey };
