/**
 * 上游客户端版本号
 */

/* ------------------------------------------------------------------ */
/* 上游客户端版本号                                                    */
/*                                                                     */
/* 这几个值都是从官方客户端抓包得到的，客户端一升级就可能失效：          */
/*   Trae   x-app-version / ClientVersion / IDEVersion / UA            */
/*   Qoder  cosy-version（活动是否下发按它门控）                        */
/*   豆包   pc_version / runtime_version                               */
/* 统一放在这里，改一处就够；Qoder 额外支持环境变量覆盖（见下）。        */
/* ------------------------------------------------------------------ */

const UPSTREAM_VERSIONS = {
  trae: { ide: '1.107.1', oauthApp: '3.3.100', oauthPlugin: '2.3.83560' },
  wb: { ua: 'workbuddy-signin-worker/1.0' },
  qoder: { client: '0.4.8', poll: '1.0.1', pollClientType: '5' },
  doubao: { client: '2.33.5', runtime: '3.42.2' },
};

/** Qoder 客户端自报版本：两个地区可能不同，环境变量优先（客户端升级后活动被门控时改这里） */
function clientVersionOf(env, region) {
  const sfx = region.key === 'intl' ? '_INTL' : '_CN';
  return String(
    (env && (env['QODER_CLIENT_VERSION' + sfx] || env.QODER_CLIENT_VERSION)) || UPSTREAM_VERSIONS.qoder.client
  ).trim();
}

/** 当前生效的上游版本：给 /api/version 用，方便和真实客户端比对 */
function effectiveVersions(env) {
  return {
    trae: {
      ide: UPSTREAM_VERSIONS.trae.ide,
      oauthApp: UPSTREAM_VERSIONS.trae.oauthApp,
      oauthPlugin: UPSTREAM_VERSIONS.trae.oauthPlugin,
    },
    wb: { ua: UPSTREAM_VERSIONS.wb.ua },
    qoder: {
      cn: clientVersionOf(env, { key: 'cn' }),
      intl: clientVersionOf(env, { key: 'intl' }),
      poll: UPSTREAM_VERSIONS.qoder.poll,
      pollClientType: UPSTREAM_VERSIONS.qoder.pollClientType,
    },
    doubao: {
      client: UPSTREAM_VERSIONS.doubao.client,
      runtime: UPSTREAM_VERSIONS.doubao.runtime,
      // 账号记录里的旧 clientVersion 已不再使用，请求统一用上面的全局值。
    },
  };
}

export { UPSTREAM_VERSIONS, clientVersionOf, effectiveVersions };
