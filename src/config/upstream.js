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
  // WorkBuddy 国际版 v5.12.5 起上线签到领积分，请求需要带上客户端版本号；
  // UA 与 X-Client-Version 共用同一版本，客户端升级时改这里即可。
  wb: {
    client: '5.12.5',
    cli: '2.181.0',
    ua: 'workbuddy-ai/5.12.5 workbuddy-ai/5.12.5 CLI/2.181.0',
  },
  qoder: { client: '0.4.8', poll: '1.0.1', pollClientType: '5' },
  // 豆包电脑版 2.36.10 抓包：pc_version / runtime_version / chromium_version / aid
  // 必须与官方客户端一致；签到活动按 aid=582478 + 完整桌面 query 下发 daily_signin。
  doubao: {
    client: '2.36.10',
    runtime: '3.46.3',
    chromium: '147.0.7727.149',
    aid: '582478',
    channel: 'win',
    versionCode: '20800',
  },
  // MiniMax Code：桌面端版本号参与签到请求签名，可用 MINIMAX_DESKTOP_VERSION 覆盖
  minimax: { desktop: '3.1.19' },
};

/** MiniMax Code 桌面端版本：环境变量优先 */
function minimaxDesktopVersion(env) {
  return String((env && env.MINIMAX_DESKTOP_VERSION) || UPSTREAM_VERSIONS.minimax.desktop).trim();
}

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
    wb: {
      ua: UPSTREAM_VERSIONS.wb.ua,
      client: UPSTREAM_VERSIONS.wb.client,
      cli: UPSTREAM_VERSIONS.wb.cli,
    },
    qoder: {
      cn: clientVersionOf(env, { key: 'cn' }),
      intl: clientVersionOf(env, { key: 'intl' }),
      poll: UPSTREAM_VERSIONS.qoder.poll,
      pollClientType: UPSTREAM_VERSIONS.qoder.pollClientType,
    },
    doubao: {
      client: UPSTREAM_VERSIONS.doubao.client,
      runtime: UPSTREAM_VERSIONS.doubao.runtime,
      chromium: UPSTREAM_VERSIONS.doubao.chromium,
      aid: UPSTREAM_VERSIONS.doubao.aid,
      // 账号记录里的旧 clientVersion 已不再使用，请求统一用上面的全局值。
    },
    minimax: {
      desktop: minimaxDesktopVersion(env),
    },
  };
}

export { UPSTREAM_VERSIONS, clientVersionOf, effectiveVersions, minimaxDesktopVersion };
