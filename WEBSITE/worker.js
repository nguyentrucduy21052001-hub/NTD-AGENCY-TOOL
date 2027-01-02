// worker.js – Background service worker (multi-account parallel)
import {validate, groups, getTodayDateStr, parseUniversalCookies, cookiesObjToStr, hasCompleteFacebookCookies, findBannedWords, activateAccountSessionDirectly, generate2FACode, fetchTokenEAAG, fetchTokenEAAB, getAccountDailyLimit, normalizeAccountDailyLimits, recordPostedGroupUrl, resolveAssignedPostForAccount, shouldAttemptSessionRelogin, parseProxyString, formatProxyDisplay, normalizeProxyString, isRateLimitErrorPayload, isAccountRateLimitActive, RELOGIN_ACCOUNT_GROUP, isAuthExpiredFailureNote, isAccountReloginRequired, normalizeAutoJoinGroupRate, shouldAllowAutoJoinOnJob, classifyGroupPostFailure, removeGroupUrlFromCollectionData} from './core.js';
import { checkCurrentLicense } from './license.js';
import { normalizeUserRole } from './workspace_nav.js';
import { mapsExtract } from './maps_extract.js';
import {
  isValidMapsJob,
  normalizeMapsJob,
  pickBestMapsJob,
  extractMapsJobSnapshot
} from './maps_job_state.js';
import {
  SCHEDULE_ALARM_PREFIX,
  SCHEDULE_SWEEP_ALARM,
  formatLocalDateStr,
  computeInitialNextRunAt,
  computeNextDailyAfterRun,
  normalizeScheduleJobState,
  isScheduleJobDue,
  resolvePicturesIntoPayload,
  pruneUnreferencedScheduledPictures
} from './post_schedule_helper.js';
import {
  supabaseUpdateUserStats,
  recordLocalTelemetryIncrement,
  syncLocalTelemetryToSupabase,
  pushLocalChangesToSupabase,
  resolveActiveSyncUsername,
  TELEMETRY_LEDGER_KEY,
  DEFAULT_SHARED_CONTENT_LIBRARY,
  areSameAccountRecord,
  deduplicateAccountList
} from './supabase.js';
import { initRemoteWorker, logRemoteStep, syncCampaignProgressToSupabase } from './remote_worker.js';
import {
  ENABLE_FB_MESSENGER_SCAN,
  mergeFacebookNotifications,
  filterNotificationsByViewerAccess,
  normalizeNotificationOwner,
  extractPostIdentityFromUrl,
  extractPhonesFromText,
  extractCommentBodyFromNotifText,
  extractGroupNameFromNotifText,
  sanitizeNotificationGroupName,
  isInvalidNotificationGroupName,
  hasGenericNotificationPreviewOnly,
  isSameDayNotificationDuplicate,
  normalizeFacebookTargetUrl,
  isNotificationRelevantToOwnPosts,
  isNotificationWithinLast24Hours,
  pruneExpiredNotifications,
  formatInteractionZaloMessage
} from './fb_notifications_helper.js';

import {
  buildFacebookActivityGroupPostsUrl,
  extractGroupPermalinkKey,
  normalizePostCommentConfig,
  pickCommentTextForPost,
  parseKeywordList,
  expandKeywordsWithSynonyms,
  buildKeywordSearchQueries,
  buildFacebookSearchPostsUrl
} from './comments_helper.js';

const isWebEmbeddedWorker = (typeof window !== 'undefined' && window.chrome?.runtime?.id === 'ntd-agency-webapp');
const WORKER_VERSION = '20261223_1100';
export const FB_NOTIFY_AUTO_SCAN_ALARM = 'fb_notify_auto_scan_1h';
export const FB_NOTIFY_AUTO_SCAN_INTERVAL_MS = 60 * 60 * 1000;

export function executeExtensionCommand(m) {
  return new Promise((resolve) => {
    try {
      const fakeSender = { id: chrome.runtime?.id, isExternal: false };
      const res = handleRuntimeMessage(m, fakeSender, (resp) => {
        resolve(resp || { ok: true });
      });
      if (res !== true) {
        if (res && typeof res.then === 'function') {
          res.then(r => resolve(r || { ok: true }), err => resolve({ ok: false, error: err.message }));
        } else {
          resolve(res || { ok: true });
        }
      }
    } catch (e) {
      resolve({ ok: false, error: e.message });
    }
  });
}

// Khởi chạy Remote Worker Engine (CHỈ trên Chrome Extension Background Service Worker thực thụ)
if (!isWebEmbeddedWorker && !globalThis.__NTD_TEST_ENV__ && typeof chrome !== 'undefined' && chrome.runtime?.id && chrome.runtime.id !== 'ntd-agency-webapp') {
  initRemoteWorker((cmd) => executeExtensionCommand(cmd)).catch(err => console.warn('[Worker] Init remote worker error:', err));
}

// Tập tabId đang được chủ động đóng bởi Worker để chrome.tabs.onRemoved không báo lỗi giả
const closingTabIds = new Set();
async function safeRemoveFbTab(tabId) {
  if (!tabId) return true;
  closingTabIds.add(tabId);
  const delays = globalThis.__NTD_TEST_ENV__ ? [10, 15, 20, 25] : [150, 300, 500, 750];
  try {
    for (let attempt = 0; attempt <= delays.length; attempt++) {
      try {
        await chrome.tabs.remove(tabId);
        return true;
      } catch (err) {
        const msg = String(err?.message || err || '');
        if (/no tab with id|invalid tab/i.test(msg)) return true;
        if (typeof chrome.tabs?.get === 'function') {
          const stillThere = await chrome.tabs.get(tabId).catch(() => null);
          if (!stillThere) return true;
        }
        if (attempt < delays.length) {
          await new Promise(r => setTimeout(r, delays[attempt]));
        }
      }
    }
    return false;
  } catch (_) {
    return false;
  } finally {
    setTimeout(() => closingTabIds.delete(tabId), 3000);
  }
}

let _campaignBroadcastTimer = null;
function broadcastCampaignUpdate() {
  if (isWebEmbeddedWorker) return;
  clearTimeout(_campaignBroadcastTimer);
  _campaignBroadcastTimer = setTimeout(() => {
    const payload = { type: 'CAMPAIGN_UPDATED', ts: Date.now() };
    try {
      if (chrome.tabs?.query) {
        chrome.tabs.query({}, tabs => {
          if (!Array.isArray(tabs)) return;
          for (const t of tabs) {
            if (t?.id && t.url && (t.url.includes('vercel.app') || t.url.includes('github.io') || t.url.includes('localhost') || t.url.includes('127.0.0.1') || t.url.startsWith('chrome-extension://'))) {
              chrome.tabs.sendMessage(t.id, payload).catch(() => {});
            }
          }
        });
      }
    } catch (_) {}
    try {
      chrome.runtime.sendMessage(payload).catch(() => {});
    } catch (_) {}
  }, 80);
}

// ── Serial lock per account ─────────────────────────────────────────────────
const locks = {};
const locked = (accountId, fn) => {
  if (!locks[accountId]) locks[accountId] = Promise.resolve();
  const p = locks[accountId].then(fn);
  locks[accountId] = p.catch(() => {});
  return p;
};

// Khóa toàn cục chống 2 tài khoản cùng tranh phiên Chrome / cookie / proxy đồng thời
let globalTickClaimChain = Promise.resolve();
const withGlobalTickClaim = (fn) => {
  const p = globalTickClaimChain.then(fn, fn);
  globalTickClaimChain = p.catch(() => {});
  return p;
};

let fbSessionLockChain = Promise.resolve();
let activeSessionSwitchCount = 0;
const withFacebookSessionLock = (fn) => {
  const p = fbSessionLockChain.then(fn, fn);
  fbSessionLockChain = p.catch(() => {});
  return p;
};

// Giới hạn an toàn tự đăng nhập lại khi bị out giữa lúc đăng bài: tối đa 1 lần / 60 phút / nick để tránh Checkpoint 956/282
const AUTO_RELOGIN_COOLDOWN_MS = 60 * 60 * 1000;
const AUTO_RELOGIN_STORAGE_KEY = 'accountAutoReloginAt';

async function getAccountAutoReloginRemainingMs(accountId, now = Date.now()) {
  if (!accountId) return 0;
  try {
    const res = await chrome.storage.local.get(AUTO_RELOGIN_STORAGE_KEY);
    const map = (res && typeof res[AUTO_RELOGIN_STORAGE_KEY] === 'object' && res[AUTO_RELOGIN_STORAGE_KEY]) || {};
    const lastAt = Number(map[accountId] || 0);
    if (!lastAt) return 0;
    const remain = (lastAt + AUTO_RELOGIN_COOLDOWN_MS) - now;
    return remain > 0 ? remain : 0;
  } catch (_) {
    return 0;
  }
}

async function markAccountAutoReloginAttempt(accountId, now = Date.now()) {
  if (!accountId) return;
  try {
    const res = await chrome.storage.local.get(AUTO_RELOGIN_STORAGE_KEY);
    const map = { ...((res && typeof res[AUTO_RELOGIN_STORAGE_KEY] === 'object' && res[AUTO_RELOGIN_STORAGE_KEY]) || {}) };
    map[accountId] = now;
    await chrome.storage.local.set({ [AUTO_RELOGIN_STORAGE_KEY]: map });
  } catch (_) {}
}

async function clearAccountAutoReloginCooldown(accountId) {
  if (!accountId) return;
  try {
    const res = await chrome.storage.local.get(AUTO_RELOGIN_STORAGE_KEY);
    const map = (res && typeof res[AUTO_RELOGIN_STORAGE_KEY] === 'object' && res[AUTO_RELOGIN_STORAGE_KEY]) || null;
    if (!map || !map[accountId]) return;
    const next = { ...map };
    delete next[accountId];
    await chrome.storage.local.set({ [AUTO_RELOGIN_STORAGE_KEY]: next });
  } catch (_) {}
}

function resolveFanpageParentAccount(acc, accountsList = []) {
  if (!acc || acc.type !== 'fanpage' || !Array.isArray(accountsList)) return null;
  if (acc.parentAccountId) {
    const byId = accountsList.find(a => a && a.id === acc.parentAccountId);
    if (byId) return byId;
  }
  const accCookieCUser = typeof acc.cookies === 'string'
    ? ((acc.cookies.match(/(?:^|;\s*)c_user=(\d+)/) || [])[1] || '')
    : '';
  if (accCookieCUser) {
    const byCookieUid = accountsList.find(a => {
      if (!a || a.type === 'fanpage') return false;
      const aFbId = String(a.fbId || '').trim() || ((typeof a.cookies === 'string' && (a.cookies.match(/(?:^|;\s*)c_user=(\d+)/) || [])[1]) || '');
      return aFbId === accCookieCUser;
    });
    if (byCookieUid) return byCookieUid;
  }
  const accEmail = String(acc.email || '').trim().toLowerCase();
  if (accEmail) {
    const byEmail = accountsList.find(a => a && a.type !== 'fanpage' && String(a.email || '').trim().toLowerCase() === accEmail);
    if (byEmail) return byEmail;
  }
  return accountsList.find(a => a && a.type !== 'fanpage' && (a.cookies || a.password)) || null;
}

// ── Storage helpers ───────────────────────────────────────────────────────────
const readCampaigns = async () => (await chrome.storage.local.get('campaigns')).campaigns || {};
const readAccounts  = async () => (await chrome.storage.local.get('accounts')).accounts || [];
const saveCampaigns = async c => {
  await chrome.storage.local.set({campaigns: c});
  broadcastCampaignUpdate();
};
const saveAccounts  = a => chrome.storage.local.set({accounts: a});
const readCoordinator = async () => (await chrome.storage.local.get('coordinator')).coordinator || null;
const saveCoordinator = async c => {
  await chrome.storage.local.set({coordinator: c});
  broadcastCampaignUpdate();
};
const readDailyStats = async () => (await chrome.storage.local.get('dailyPostStats')).dailyPostStats || {};
const saveDailyStats = stats => chrome.storage.local.set({dailyPostStats: stats});

function sumTodayDailyPostStats(stats, todayStr) {
  if (!stats || typeof stats !== 'object') return 0;
  let total = 0;
  for (const k of Object.keys(stats)) {
    const rec = stats[k];
    if (rec && rec.date === todayStr) {
      total += Math.max(0, Number(rec.count) || 0);
    }
  }
  return total;
}

async function recordWorkerDailyScan(type, count = 1) {
  if (count <= 0) return;
  return withDailyStatsLock(async () => {
    try {
      const todayStr = getTodayDateStr();
      const { dailyScanStats } = await chrome.storage.local.get('dailyScanStats');
      let cur = dailyScanStats;
      if (!cur || cur.date !== todayStr) {
        cur = { date: todayStr, mapsScans: 0, groupScans: 0 };
      }
      const preGroups = Math.max(0, Number(cur.groupScans) || 0);
      const preMaps = Math.max(0, Number(cur.mapsScans) || 0);

      if (type === 'maps') {
        cur.mapsScans = preMaps + count;
      } else if (type === 'group') {
        cur.groupScans = preGroups + count;
      }
      await chrome.storage.local.set({ dailyScanStats: cur });
      await recordLocalTelemetryIncrement(
        type === 'maps' ? { mapsScans: count } : { groupScans: count },
        { preExistingGroupScans: preGroups, preExistingMapsScans: preMaps }
      );
    } catch (_) {}
  });
}

// ── Proxy Management & Auth Provider ──────────────────────────────────────────
let activeProxyConfig = null;
let activeProxyAuth = null;
const proxyAuthAttempts = new Map();
const proxyHealthCache = new Map();
let lastProxyAuthFailure = null;
let testingProxyInFlight = false;
let campaignProxyInUse = false;

// Khôi phục cấu hình Proxy & Auth từ storage khi Service Worker thức giấc
if (typeof chrome !== 'undefined' && chrome.storage?.local) {
  try {
    chrome.storage.local.get(['activeProxyAuth', 'activeProxyConfig'], (data) => {
      if (data?.activeProxyAuth) activeProxyAuth = data.activeProxyAuth;
      if (data?.activeProxyConfig) activeProxyConfig = data.activeProxyConfig;
    });
  } catch (_) {}
}

// Helper định dạng authCredentials chuẩn cho Chrome onAuthRequired
function buildProxyAuthCreds(authObj) {
  if (!authObj || !authObj.username) return null;
  return {
    authCredentials: {
      username: String(authObj.username).trim(),
      password: String(authObj.password || '').trim()
    }
  };
}

// Helper kiểm tra host/port của authObj có khớp với challenger của proxy hay không
function isAuthMatchingChallenger(authObj, challenger) {
  if (!authObj) return false;
  if (!challenger || !challenger.host) return true;
  if (authObj.host && authObj.host !== challenger.host) return false;
  if (challenger.port && authObj.port && Number(authObj.port) !== Number(challenger.port)) return false;
  return true;
}

function recordProxyAuthFailure(details) {
  lastProxyAuthFailure = {
    host: details?.challenger?.host || activeProxyAuth?.host || '',
    port: details?.challenger?.port || activeProxyAuth?.port || '',
    at: Date.now()
  };
}

function isRecentProxyAuthFailure(host = '', port = '', withinMs = 15000) {
  if (!lastProxyAuthFailure) return false;
  if (Date.now() - lastProxyAuthFailure.at > withinMs) return false;
  if (host && lastProxyAuthFailure.host && lastProxyAuthFailure.host !== host) return false;
  if (port && lastProxyAuthFailure.port && Number(lastProxyAuthFailure.port) !== Number(port)) return false;
  return true;
}

// Khởi tạo bộ chặn chứng thực mật khẩu Proxy tự động (chrome.webRequest.onAuthRequired)
if (typeof chrome !== 'undefined' && chrome.webRequest && chrome.webRequest.onAuthRequired) {
  try {
    chrome.webRequest.onAuthRequired.addListener(
      (details, callback) => {
        // Chỉ xử lý yêu cầu xác thực Proxy (HTTP 407), bỏ qua xác thực web thường (HTTP 401)
        if (!details.isProxy) {
          if (typeof callback === 'function') callback({});
          return;
        }

        const reqKey = String(details.requestId || `${details.challenger?.host || 'proxy'}:${details.challenger?.port || ''}`);
        if (proxyAuthAttempts.size > 400) proxyAuthAttempts.clear();
        const attemptCount = proxyAuthAttempts.get(reqKey) || 0;
        if (attemptCount >= 2) {
          // Chặn vòng lặp vô tận HTTP 407 khiến Chrome bật lỗi ERR_TOO_MANY_RETRIES
          recordProxyAuthFailure(details);
          proxyAuthAttempts.delete(reqKey);
          if (typeof callback === 'function') callback({ cancel: true });
          return;
        }
        proxyAuthAttempts.set(reqKey, attemptCount + 1);

        // 1. Kiểm tra nhanh trong bộ nhớ RAM (chỉ dùng nếu khớp host:port của proxy)
        if (activeProxyAuth && isAuthMatchingChallenger(activeProxyAuth, details.challenger)) {
          const creds = buildProxyAuthCreds(activeProxyAuth);
          if (creds) {
            if (typeof callback === 'function') callback(creds);
            return;
          }
        }

        // 2. Tra cứu bất đồng bộ trong storage (phòng trường hợp Service Worker vừa thức giấc sau khi ngủ)
        if (typeof chrome.storage !== 'undefined' && chrome.storage.local) {
          chrome.storage.local.get(['activeProxyAuth', 'accounts', 'activeProxyConfig'], (data) => {
            // A. Kiểm tra activeProxyAuth đã lưu trong storage (phải khớp host:port nếu challenger có)
            const storedAuth = data?.activeProxyAuth;
            if (storedAuth && isAuthMatchingChallenger(storedAuth, details.challenger)) {
              const creds = buildProxyAuthCreds(storedAuth);
              if (creds) {
                activeProxyAuth = storedAuth;
                if (typeof callback === 'function') callback(creds);
                return;
              }
            }

            // B. Quét danh sách accounts xem nick nào cấu hình proxy có Host (và Port) này
            const chHost = details.challenger?.host;
            const chPort = details.challenger?.port;
            if (Array.isArray(data?.accounts)) {
              for (const acc of data.accounts) {
                const pStr = acc.proxy || acc.proxyStr;
                if (pStr) {
                  const parsed = parseProxyString(pStr);
                  if (parsed && parsed.username && (!chHost || parsed.host === chHost) && (!chPort || Number(parsed.port) === Number(chPort))) {
                    const creds = buildProxyAuthCreds(parsed);
                    if (creds) {
                      activeProxyAuth = {
                        host: parsed.host,
                        port: parsed.port,
                        username: parsed.username,
                        password: parsed.password
                      };
                      if (typeof callback === 'function') callback(creds);
                      return;
                    }
                  }
                }
              }
            }

            // C. Fallback an toàn: chỉ dùng nếu challenger không báo host/port rõ ràng
            if (!chHost) {
              if (activeProxyAuth?.username) {
                const creds = buildProxyAuthCreds(activeProxyAuth);
                if (creds) {
                  if (typeof callback === 'function') callback(creds);
                  return;
                }
              }
              if (storedAuth?.username) {
                const creds = buildProxyAuthCreds(storedAuth);
                if (creds) {
                  activeProxyAuth = storedAuth;
                  if (typeof callback === 'function') callback(creds);
                  return;
                }
              }
            }

            // D. Không có thông tin xác thực khớp
            recordProxyAuthFailure(details);
            if (typeof callback === 'function') callback({});
          });
        } else {
          if (typeof callback === 'function') callback({});
        }

        // Báo hiệu Chromium chờ kết quả trả về qua callback bất đồng bộ
        return true;
      },
      { urls: ['<all_urls>'] },
      ['asyncBlocking']
    );
  } catch (_) {
    try {
      chrome.webRequest.onAuthRequired.addListener(
        (details) => {
          if (!details.isProxy) return {};
          const reqKey = String(details.requestId || `${details.challenger?.host || 'proxy'}:${details.challenger?.port || ''}`);
          const attemptCount = proxyAuthAttempts.get(reqKey) || 0;
          if (attemptCount >= 2) {
            recordProxyAuthFailure(details);
            proxyAuthAttempts.delete(reqKey);
            return { cancel: true };
          }
          proxyAuthAttempts.set(reqKey, attemptCount + 1);
          if (activeProxyAuth?.username && isAuthMatchingChallenger(activeProxyAuth, details.challenger)) {
            return buildProxyAuthCreds(activeProxyAuth) || {};
          }
          return {};
        },
        { urls: ['<all_urls>'] },
        ['blocking']
      );
    } catch (e2) {
      console.warn('[ProxyAuth] Không thể đăng ký onAuthRequired listener:', e2);
    }
  }

  if (chrome.webRequest.onCompleted?.addListener) {
    chrome.webRequest.onCompleted.addListener(
      (details) => {
        if (details?.requestId) proxyAuthAttempts.delete(String(details.requestId));
      },
      { urls: ['<all_urls>'] }
    );
  }

  if (chrome.webRequest.onErrorOccurred?.addListener) {
    chrome.webRequest.onErrorOccurred.addListener(
      (details) => {
        if (details?.requestId) proxyAuthAttempts.delete(String(details.requestId));
        if (!details || details.type !== 'main_frame' || details.tabId <= 0 || testingProxyInFlight) return;
        const proxyNetErrors = new Set([
          'net::ERR_TOO_MANY_RETRIES',
          'net::ERR_PROXY_CONNECTION_FAILED',
          'net::ERR_TUNNEL_CONNECTION_FAILED',
          'net::ERR_PROXY_AUTH_UNSUPPORTED'
        ]);
        if (!proxyNetErrors.has(details.error)) return;
        if (!activeProxyConfig && !isRecentProxyAuthFailure('', '', 10000)) return;

        const isAuthFail = isRecentProxyAuthFailure('', '', 10000) || details.error === 'net::ERR_TOO_MANY_RETRIES' || details.error === 'net::ERR_PROXY_AUTH_UNSUPPORTED';
        const failHost = activeProxyConfig?.rules?.singleProxy?.host || lastProxyAuthFailure?.host || '';
        const failPort = activeProxyConfig?.rules?.singleProxy?.port || lastProxyAuthFailure?.port || '';
        const hostLabel = failHost ? ` (${failHost}${failPort ? ':' + failPort : ''})` : '';
        const errMsg = isAuthFail
          ? `Proxy${hostLabel} bị từ chối xác thực (HTTP 407 / ERR_TOO_MANY_RETRIES — sai User/Pass hoặc Proxy đã hết hạn). Đã tự động ngắt Proxy lỗi.`
          : `Lỗi kết nối Proxy${hostLabel} (${details.error}). Đã tự động ngắt Proxy lỗi.`;

        proxyHealthCache.clear();
        clearExtensionProxy().catch(() => {});

        readCampaigns().then(campaigns => {
          for (const [accId, camp] of Object.entries(campaigns || {})) {
            if (camp?.state === 'running' && camp.active?.tabId === details.tabId) {
              const token = camp.active.token;
              locked(accId, () => failOrSkipTurnOnError(accId, {
                status: 'error',
                note: errMsg,
                expectedToken: token,
                expectedTabId: details.tabId,
                forcePause: true,
                advanceIndex: false,
                breakNote: '🛑 ' + errMsg,
                zaloNote: errMsg
              })).catch(() => {});
              break;
            }
          }
        }).catch(() => {});
      },
      { urls: ['*://*.facebook.com/*', '*://facebook.com/*'] }
    );
  }
}

async function applyExtensionProxy(proxyStr) {
  if (typeof chrome === 'undefined' || !chrome.proxy) {
    activeProxyConfig = null;
    activeProxyAuth = null;
    if (typeof chrome !== 'undefined' && chrome.storage?.local) {
      await chrome.storage.local.remove(['activeProxyConfig', 'activeProxyAuth', 'activeProxyRaw']).catch(() => {});
    }
    return { ok: false, reason: 'no_proxy_api' };
  }
  if (!proxyStr || typeof proxyStr !== 'string' || !proxyStr.trim()) {
    return clearExtensionProxy();
  }
  const parsed = parseProxyString(proxyStr);
  if (!parsed) {
    console.warn('[Proxy] Chuỗi proxy không hợp lệ:', proxyStr);
    return clearExtensionProxy();
  }

  const config = {
    mode: 'fixed_servers',
    rules: {
      singleProxy: {
        scheme: parsed.scheme || 'http',
        host: parsed.host,
        port: parsed.port
      },
      bypassList: [
        '<local>',
        '*.supabase.co',
        '*.supabase.in',
        '*.vercel.app',
        '*.github.io',
        '*.zaloplatforms.com',
        'localhost',
        '127.0.0.1'
      ]
    }
  };

  activeProxyConfig = config;
  if (parsed.username && parsed.password) {
    activeProxyAuth = {
      host: parsed.host,
      port: parsed.port,
      username: parsed.username,
      password: parsed.password
    };
  } else {
    activeProxyAuth = null;
  }

  // Đồng bộ cấu hình và xác thực vào storage để Service Worker ngủ dậy vẫn giữ nguyên
  if (typeof chrome.storage !== 'undefined' && chrome.storage.local) {
    await chrome.storage.local.set({
      activeProxyConfig: config,
      activeProxyAuth: activeProxyAuth,
      activeProxyRaw: proxyStr
    }).catch(() => {});
  }

  return new Promise((resolve) => {
    chrome.proxy.settings.set({ value: config, scope: 'regular' }, () => {
      if (chrome.runtime?.lastError) {
        console.warn('[Proxy] Lỗi thiết lập proxy:', chrome.runtime.lastError.message);
        resolve({ ok: false, error: chrome.runtime.lastError.message });
      } else {
        console.log(`[Proxy] Đã kích hoạt Proxy cho phiên: ${parsed.host}:${parsed.port} (${parsed.scheme || 'http'})${parsed.username ? ' [Auth: ' + parsed.username + ']' : ''}`);
        resolve({ ok: true, host: parsed.host, port: parsed.port, scheme: parsed.scheme, hasAuth: Boolean(parsed.username) });
      }
    });
  });
}

async function clearExtensionProxy() {
  activeProxyConfig = null;
  activeProxyAuth = null;
  campaignProxyInUse = false;
  if (typeof chrome !== 'undefined' && chrome.storage?.local) {
    await chrome.storage.local.remove(['activeProxyConfig', 'activeProxyAuth', 'activeProxyRaw']).catch(() => {});
  }
  if (typeof chrome === 'undefined' || !chrome.proxy) return { ok: true, direct: true };
  return new Promise((resolve) => {
    chrome.proxy.settings.clear({ scope: 'regular' }, () => {
      console.log('[Proxy] Đã khôi phục kết nối mạng trực tiếp (Direct IP).');
      resolve({ ok: true, direct: true });
    });
  });
}

async function ensureAccountProxyReady(proxyStr, accountName = '', opts = {}) {
  const cleanProxy = typeof proxyStr === 'string' ? proxyStr.trim() : '';
  if (!cleanProxy) {
    await clearExtensionProxy();
    return { ok: true, direct: true };
  }

  const parsed = parseProxyString(cleanProxy);
  if (!parsed) {
    await clearExtensionProxy();
    const err = new Error(`Định dạng Proxy của "${accountName || 'Tài khoản'}" không hợp lệ.`);
    err.isProxyError = true;
    throw err;
  }

  const applyRes = await applyExtensionProxy(cleanProxy);
  if (opts.markCampaignProxy) campaignProxyInUse = true;

  if (globalThis.__NTD_TEST_ENV__ || opts.skipHealthCheck || !applyRes?.ok || typeof fetch !== 'function') {
    return applyRes;
  }

  const cachedAt = proxyHealthCache.get(cleanProxy);
  if (cachedAt && (Date.now() - cachedAt) < 90000) {
    return { ...applyRes, cached: true };
  }

  const probeStartedAt = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5500);
  try {
    await fetch(`https://www.facebook.com/favicon.ico?_px=${probeStartedAt}`, {
      method: 'HEAD',
      mode: 'no-cors',
      cache: 'no-store',
      signal: controller.signal
    });
    if (lastProxyAuthFailure && lastProxyAuthFailure.at >= probeStartedAt && isRecentProxyAuthFailure(parsed.host, parsed.port, 10000)) {
      throw new Error('HTTP_407_AUTH_FAILED');
    }
    proxyHealthCache.set(cleanProxy, Date.now());
    return applyRes;
  } catch (probeErr) {
    proxyHealthCache.delete(cleanProxy);
    await clearExtensionProxy();
    const isAuthFail = probeErr?.message === 'HTTP_407_AUTH_FAILED' ||
      (lastProxyAuthFailure && lastProxyAuthFailure.at >= probeStartedAt && isRecentProxyAuthFailure(parsed.host, parsed.port, 10000));
    const isTimeout = probeErr?.name === 'AbortError';
    const label = `"${accountName || 'Tài khoản'}" (${parsed.host}:${parsed.port})`;
    const msg = isAuthFail
      ? `Proxy của ${label} bị từ chối xác thực (HTTP 407 — sai User/Pass hoặc Proxy đã hết hạn). Đã tự động ngắt Proxy lỗi; vui lòng kiểm tra lại hoặc xóa Proxy trong Quản lý tài khoản.`
      : isTimeout
        ? `Proxy của ${label} quá thời gian phản hồi (> 5.5s). Proxy có thể đã hết hạn hoặc bị chết.`
        : `Không thể kết nối qua Proxy của ${label}. Proxy có thể đã hết hạn, sai Port hoặc bị nhà mạng chặn.`;
    const err = new Error(msg);
    err.isProxyError = true;
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

// Tự động dọn dẹp các bản ghi campaigns cũ nếu bị phình to do chứa base64 và dọn ảnh rác
(async function cleanupBloatedCampaigns() {
  try {
    const { campaigns } = await chrome.storage.local.get('campaigns');
    if (campaigns && typeof campaigns === 'object') {
      let changed = false;
      const { campaignPictures = {} } = await chrome.storage.local.get('campaignPictures');
      for (const [id, c] of Object.entries(campaigns)) {
        if (c?.picture?.data) {
          changed = true;
          if (c.postIndex !== undefined && !campaignPictures[c.postIndex]) {
            campaignPictures[c.postIndex] = c.picture;
          }
          c.picture = { name: c.picture.name, type: c.picture.type };
        }
      }
      if (changed) {
        await chrome.storage.local.set({ campaigns, campaignPictures });
      }
    }
    // Chỉ dọn dẹp campaignPictures rác nếu không có chiến dịch nào đang chạy, chờ lượt, hoặc tạm dừng
    const { campaigns: currentCampaigns } = await chrome.storage.local.get('campaigns');
    const activeOrPausedCampaigns = Object.values(currentCampaigns || {}).filter(
      c => c && ['running', 'waiting', 'paused'].includes(c.state)
    );
    if (activeOrPausedCampaigns.length === 0) {
      await chrome.storage.local.remove('campaignPictures');
    }
  } catch (_) {}
})();

// ── Multi-Milestone Auto Post Scheduler helpers ──────────────────────────────
let scheduleMutex = Promise.resolve();
function withScheduleLock(fn) {
  const p = scheduleMutex.then(fn);
  scheduleMutex = p.catch(() => {});
  return p;
}

const readScheduledJobs = async () => {
  const r = await chrome.storage.local.get('scheduledPostJobs');
  return Array.isArray(r.scheduledPostJobs) ? r.scheduledPostJobs : [];
};
const saveScheduledJobs = jobs => chrome.storage.local.set({ scheduledPostJobs: Array.isArray(jobs) ? jobs : [] });
const readScheduledPictures = async () => {
  const r = await chrome.storage.local.get('scheduledPictures');
  return (r.scheduledPictures && typeof r.scheduledPictures === 'object') ? r.scheduledPictures : {};
};
const saveScheduledPictures = map => chrome.storage.local.set({ scheduledPictures: (map && typeof map === 'object') ? map : {} });

async function syncScheduleAlarmsUnlocked() {
  try {
    const rawJobs = await readScheduledJobs();
    const now = Date.now();
    const normJobs = rawJobs.map(j => normalizeScheduleJobState(j, now)).filter(Boolean);
    if (JSON.stringify(normJobs) !== JSON.stringify(rawJobs)) {
      await saveScheduledJobs(normJobs);
    }

    const activePendingIds = new Set();
    for (const job of normJobs) {
      if (job.enabled && !job.completed && job.state !== 'done' && Number.isFinite(job.nextRunAt) && job.nextRunAt > 0) {
        activePendingIds.add(SCHEDULE_ALARM_PREFIX + job.id);
        const alarmWhen = (job.state === 'deferred' && Number(job.deferredUntil) > now)
          ? Number(job.deferredUntil)
          : Math.max(now + 1000, job.nextRunAt);
        try {
          chrome.alarms?.create?.(SCHEDULE_ALARM_PREFIX + job.id, { when: alarmWhen });
        } catch (_) {}
      }
    }

    const allAlarms = (await chrome.alarms?.getAll?.().catch(() => [])) || [];
    for (const al of allAlarms) {
      if (al.name?.startsWith(SCHEDULE_ALARM_PREFIX) && !activePendingIds.has(al.name)) {
        try { await chrome.alarms?.clear?.(al.name); } catch (_) {}
      }
    }

    if (activePendingIds.size > 0) {
      try { chrome.alarms?.create?.(SCHEDULE_SWEEP_ALARM, { periodInMinutes: 1 }); } catch (_) {}
    } else {
      try { await chrome.alarms?.clear?.(SCHEDULE_SWEEP_ALARM); } catch (_) {}
    }
    return normJobs;
  } catch (e) {
    console.warn('[ScheduleAlarms] sync error:', e);
    return [];
  }
}

const syncScheduleAlarms = () => withScheduleLock(syncScheduleAlarmsUnlocked);

async function executeScheduledJobUnlocked(jobId, { manual = false } = {}) {
  const jobs = await readScheduledJobs();
  const idx = jobs.findIndex(j => j.id === jobId);
  if (idx < 0) throw new Error('Không tìm thấy mốc lịch hẹn.');
  const job = jobs[idx];

  const validLicense = await checkCurrentLicense(false).catch(() => false);
  if (!validLicense) {
    const errMsg = 'Tiện ích chưa kích hoạt bản quyền hợp lệ.';
    job.lastError = errMsg;
    job.lastStatusNote = '⚠️ ' + errMsg;
    job.state = 'error';
    if (job.scheduleType === 'once') {
      job.enabled = false;
      job.nextRunAt = 0;
    }
    await saveScheduledJobs(jobs);
    await syncScheduleAlarmsUnlocked();
    return { ok: false, error: errMsg, jobs };
  }

  const campaigns = await readCampaigns();
  const anyActive = Object.values(campaigns || {}).some(c => c && (c.state === 'running' || c.state === 'waiting'));
  if (!manual && anyActive) {
    const retryAt = Date.now() + 90_000;
    job.state = 'deferred';
    job.deferredUntil = retryAt;
    job.lastStatusNote = '⏳ Đang có chiến dịch khác chạy — tự động thử lại sau 90 giây';
    await saveScheduledJobs(jobs);
    try {
      chrome.alarms?.create?.(SCHEDULE_ALARM_PREFIX + job.id, { when: retryAt });
    } catch (_) {}
    return { ok: true, deferred: true, jobs };
  }

  try {
    await abortAutoFbNotifyScanIfRunning('Đang chạy lịch hẹn Đăng bài Facebook');
    const scheduledPictures = await readScheduledPictures();
    const { draft: currentDraft } = await chrome.storage.local.get('draft');
    const payload = resolvePicturesIntoPayload(
      job.payloadSnapshot || {},
      scheduledPictures,
      currentDraft?.posts || []
    );
    payload.at = Date.now();
    payload.when = '';
    if (!payload.accountDailyLimits && currentDraft?.accountDailyLimits) {
      payload.accountDailyLimits = currentDraft.accountDailyLimits;
    }

    await executeStartAllCampaign(payload, { preserveDraft: true });

    const doneNow = Date.now();
    job.lastRunAt = doneNow;
    job.lastRunDate = formatLocalDateStr(doneNow);
    job.runCount = (Number(job.runCount) || 0) + 1;
    job.deferredUntil = 0;
    job.lastError = '';
    job.lastStatusNote = manual
      ? '▶ Đã kích hoạt chạy tay thành công'
      : '🚀 Đã tự động kích hoạt đợt đăng bài';

    if (job.scheduleType === 'daily') {
      job.state = 'waiting';
      job.nextRunAt = computeNextDailyAfterRun(job.timeHM, doneNow);
    } else {
      job.enabled = false;
      job.completed = true;
      job.state = 'done';
      job.nextRunAt = 0;
    }

    await saveScheduledJobs(jobs);
    await syncScheduleAlarmsUnlocked();
    return { ok: true, executedJobId: job.id, jobs };
  } catch (err) {
    const failNow = Date.now();
    job.lastRunAt = failNow;
    job.lastRunDate = formatLocalDateStr(failNow);
    job.lastError = err?.message || 'Lỗi kích hoạt lịch tự động';
    job.lastStatusNote = '⚠️ ' + job.lastError;
    job.state = 'error';
    if (job.scheduleType === 'daily') {
      job.nextRunAt = computeNextDailyAfterRun(job.timeHM, failNow);
    } else {
      job.enabled = false;
      job.nextRunAt = 0;
    }
    await saveScheduledJobs(jobs);
    await syncScheduleAlarmsUnlocked();
    return { ok: false, error: job.lastError, jobs };
  }
}

async function processDueScheduleJobs(specificJobId = null) {
  return withScheduleLock(async () => {
    const now = Date.now();
    const rawJobs = await readScheduledJobs();
    const normJobs = rawJobs.map(j => normalizeScheduleJobState(j, now)).filter(Boolean);
    if (JSON.stringify(normJobs) !== JSON.stringify(rawJobs)) {
      await saveScheduledJobs(normJobs);
    }

    const dueList = normJobs.filter(j => {
      if (j.state === 'deferred') {
        if (!j.enabled || j.completed) return false;
        const waitUntil = Number(j.deferredUntil) || 0;
        if (specificJobId && j.id === specificJobId && now + 2000 >= waitUntil) return true;
        if (waitUntil > now) return false;
      }
      return isScheduleJobDue(j, now);
    });

    if (!dueList.length) {
      await syncScheduleAlarmsUnlocked();
      return { ok: true, executed: false };
    }

    dueList.sort((a, b) => (a.nextRunAt || 0) - (b.nextRunAt || 0));
    const chosen = (specificJobId && dueList.find(j => j.id === specificJobId)) || dueList[0];
    return await executeScheduledJobUnlocked(chosen.id, { manual: false });
  });
}

syncScheduleAlarms().catch(() => {});

// ── Daily Post Limit & Tracking helpers ───────────────────────────────────────
let dailyStatsLock = Promise.resolve();
function withDailyStatsLock(fn) {
  const p = dailyStatsLock.then(fn);
  dailyStatsLock = p.catch(() => {});
  return p;
}

async function getDailyCount(accountId) {
  return withDailyStatsLock(async () => {
    const stats = await readDailyStats();
    const today = getTodayDateStr();
    const record = stats[accountId];
    if (record && record.date === today) {
      return Number(record.count) || 0;
    }
    return 0;
  });
}

async function incrementDailyCount(accountId) {
  return withDailyStatsLock(async () => {
    const stats = await readDailyStats();
    const today = getTodayDateStr();
    const preExistingPostsSum = sumTodayDailyPostStats(stats, today);
    const record = stats[accountId];
    let count = 0;
    if (record && record.date === today) {
      count = Number(record.count) || 0;
    }
    count += 1;
    stats[accountId] = {
      date: today,
      count,
      lastPostAt: Date.now()
    };
    await recordLocalTelemetryIncrement({ posts: 1 }, { preExistingPostsSum }).catch(() => {});
    await saveDailyStats(stats);
    return count;
  });
}

async function resetDailyCount(accountId) {
  return withDailyStatsLock(async () => {
    const stats = await readDailyStats();
    const today = getTodayDateStr();
    const preExistingPostsSum = sumTodayDailyPostStats(stats, today);
    // Bảo tồn tổng bài đã đăng hôm nay vào sổ cái bất biến trước khi đặt lại bộ đếm giới hạn của nick FB
    await recordLocalTelemetryIncrement({ posts: 0 }, { preExistingPostsSum }).catch(() => {});
    stats[accountId] = {
      date: today,
      count: 0,
      lastPostAt: Date.now()
    };
    await saveDailyStats(stats);
    return true;
  });
}

function calcDelayMs(c) {
  const min = Number(c.gapMin ?? c.gap ?? 180);
  const max = Number(c.gapMax ?? min);
  const randomGap = Math.floor(Math.random() * (max - min + 1)) + min;
  return randomGap * 1000;
}

// ── [TELEMETRY NGẦM] Tự động đồng bộ số liệu hoạt động từ Background Service Worker lên Supabase ──
let _workerTelemetryTimer = null;
let _lastWorkerTelemetryReport = 0;

export async function sendWorkerTelemetry(force = false) {
  try {
    if (isWebEmbeddedWorker && typeof document !== 'undefined' && document.documentElement?.dataset?.ntdExtensionConnected === 'true') {
      return;
    }
    const now = Date.now();
    if (!force && (now - _lastWorkerTelemetryReport < 4000)) return;
    _lastWorkerTelemetryReport = now;

    let lic = null;
    try {
      const res = await chrome.storage.local.get('license');
      lic = res.license;
    } catch (_) {}

    const username = (lic?.username || '').trim().toLowerCase();
    if (!username) return;

    await syncLocalTelemetryToSupabase(username, {
      isWebExtensionBridged: false,
      skipAccountCountsIfEmpty: true
    });
  } catch (err) {
    console.warn('[Worker Telemetry] Lỗi gửi telemetry ngầm lên Supabase:', err?.message || err);
  }
}

export function triggerWorkerTelemetryDebounced(delayMs = 2000) {
  if (_workerTelemetryTimer) clearTimeout(_workerTelemetryTimer);
  _workerTelemetryTimer = setTimeout(() => {
    _workerTelemetryTimer = null;
    sendWorkerTelemetry(true).catch(() => {});
  }, delayMs);
}

// Lắng nghe thay đổi dữ liệu trong Extension Service Worker để đẩy telemetry lên Supabase
if (!isWebEmbeddedWorker) {
  chrome.storage?.onChanged?.addListener((changes, area) => {
    if (area === 'local' && (changes.accounts || changes.dailyPostStats || changes.dailyScanStats || changes[TELEMETRY_LEDGER_KEY] || changes.rinFbGroup || changes.rinMaps || changes.license)) {
      triggerWorkerTelemetryDebounced(2000);
    }
  });
}

// ── Khi cài đặt extension hoặc cập nhật: Tự động mở trang kích hoạt nếu chưa có license ───
if (chrome.runtime?.onInstalled?.addListener) {
  chrome.runtime.onInstalled.addListener(async (details) => {
    try {
      const valid = await checkCurrentLicense();
      if (!valid) {
        chrome.tabs.create({ url: chrome.runtime.getURL('activate.html') });
      }
    } catch (err) {
      console.warn('Lỗi kiểm tra bản quyền onInstalled:', err);
      chrome.tabs.create({ url: chrome.runtime.getURL('activate.html') });
    }
  });
}

// ── Open panel or activate on click ──────────────────────────────────────────
if (chrome.action?.onClicked?.addListener) {
  chrome.action.onClicked.addListener(async () => {
    try {
      const { license } = await chrome.storage.local.get('license');
      const isValidLocal = license?.username && license?.expiry && (new Date(license.expiry) > new Date());
      if (isValidLocal) {
        chrome.tabs.create({ url: chrome.runtime.getURL('panel.html') });
        checkCurrentLicense(false).catch(() => {});
      } else {
        const valid = await checkCurrentLicense(true);
        if (!valid) {
          chrome.tabs.create({ url: chrome.runtime.getURL('activate.html') });
        } else {
          chrome.tabs.create({ url: chrome.runtime.getURL('panel.html') });
        }
      }
    } catch (err) {
      chrome.tabs.create({ url: chrome.runtime.getURL('activate.html') });
    }
  });
}

// ── Cookie helpers ────────────────────────────────────────────────────────────
/**
 * Inject cookies for a specific account into facebook.com domain.
 * Supports string format ("c_user=...; xs=..."), JSON array format, and maps.
 */
// Các cookie tạm thời / đánh dấu đăng xuất / gây xung đột phiên đa tài khoản trên Facebook
const TOXIC_FB_COOKIE_NAMES = new Set([
  'oo',
  'dbln',
  'i_user',
  'm_page_voice',
  'presence',
  'wd',
  'dpr',
  'ps_l',
  'ps_n',
  'spin',
  'usida',
  'fbl_st',
  'vpd',
  'wl_cbv',
  'act',
  'checkpoint',
  'ar_debug',
  'm_ls',
  'x-referer',
  'sfiu',
  'cppo'
]);

function sanitizeFacebookCookieObj(rawObj) {
  const clean = {};
  if (!rawObj || typeof rawObj !== 'object') return clean;
  for (const [k, v] of Object.entries(rawObj)) {
    const name = String(k || '').trim();
    if (!name || v === undefined || v === null) continue;
    if (TOXIC_FB_COOKIE_NAMES.has(name.toLowerCase())) continue;
    const val = String(v).trim();
    if (!val) continue;
    clean[name] = val;
  }
  return clean;
}

/**
 * Xóa sạch localStorage / indexedDB / serviceWorkers / cacheStorage của Facebook
 * khi chuyển giữa các nick để tránh Comet Relay dính viewer ID của nick cũ gây văng ra trang đăng nhập.
 */
async function clearFacebookStorageForSwitch() {
  if (!chrome.browsingData?.remove) return;
  try {
    await chrome.browsingData.remove({
      origins: [
        'https://www.facebook.com',
        'https://facebook.com',
        'https://m.facebook.com',
        'https://web.facebook.com',
        'http://www.facebook.com',
        'http://facebook.com'
      ]
    }, {
      localStorage: true,
      indexedDB: true,
      serviceWorkers: true,
      cacheStorage: true
    });
  } catch (_) {}
}

async function injectCookies(cookieInput) {
  if (!cookieInput) return [];
  const rawObj = typeof cookieInput === 'object' && !Array.isArray(cookieInput)
    ? { ...cookieInput }
    : parseUniversalCookies(cookieInput);
  const cookieObj = sanitizeFacebookCookieObj(rawObj);

  const keys = Object.keys(cookieObj);
  if (!keys.length) return [];

  // Ép cookie locale=vi_VN để giao diện login / 2FA / Facebook ưu tiên hiển thị tiếng Việt kể cả với acc ngoại
  cookieObj['locale'] = 'vi_VN';

  // 1. Tự động chuẩn hóa xs (nếu chứa dấu : chưa mã hóa URL thành %3A)
  if (cookieObj['xs'] && typeof cookieObj['xs'] === 'string') {
    if (cookieObj['xs'].includes(':') && !cookieObj['xs'].includes('%3A')) {
      cookieObj['xs'] = cookieObj['xs'].replace(/:/g, '%3A');
    }
  }

  // 2. Đảm bảo có datr: nếu cookie nhập vào thiếu datr, lấy từ browser hoặc fetch một datr hợp lệ từ Facebook
  if (!cookieObj['datr']) {
    try {
      const fbCookies = await chrome.cookies.getAll({ domain: 'facebook.com' }).catch(() => []);
      const existingDatr = fbCookies.find(c => c.name === 'datr')?.value;
      if (existingDatr) {
        cookieObj['datr'] = existingDatr;
      } else {
        await fetch('https://www.facebook.com/', { method: 'HEAD', mode: 'no-cors' }).catch(() => {});
        const newFbCookies = await chrome.cookies.getAll({ domain: 'facebook.com' }).catch(() => []);
        const newDatr = newFbCookies.find(c => c.name === 'datr')?.value;
        if (newDatr) cookieObj['datr'] = newDatr;
      }
    } catch (_) {}
  }

  const injected = [];
  const httpOnlyCookies = new Set(['xs', 'fr', 'datr', 'sb']);
  // Facebook đặt SameSite=None; Secure (no_restriction) cho toàn bộ cookie auth/phiên cốt lõi
  const crossSiteCookies = new Set(['c_user', 'xs', 'datr', 'fr', 'sb', 'csm', 'pl', 'lu']);
  const expDate = Math.floor(Date.now() / 1000) + (365 * 24 * 3600); // 1 năm

  for (const [name, rawValue] of Object.entries(cookieObj)) {
    if (!name || rawValue === undefined) continue;
    const value = String(rawValue).trim();
    if (!value) continue;

    const lowerName = name.toLowerCase();
    const isHttpOnly = httpOnlyCookies.has(lowerName);
    const sameSiteVal = crossSiteCookies.has(lowerName) ? 'no_restriction' : 'lax';

    let success = false;

    // 1. Thử set domain cookie (.facebook.com) từ https://www.facebook.com/
    try {
      const res = await chrome.cookies.set({
        url: 'https://www.facebook.com/',
        domain: '.facebook.com',
        name,
        value,
        path: '/',
        secure: true,
        httpOnly: isHttpOnly,
        sameSite: sameSiteVal,
        expirationDate: expDate
      });
      if (res && res.name) success = true;
    } catch (_) {}

    // 2. Thử domain không dấu chấm (facebook.com)
    if (!success) {
      try {
        const res = await chrome.cookies.set({
          url: 'https://facebook.com/',
          domain: 'facebook.com',
          name,
          value,
          path: '/',
          secure: true,
          httpOnly: isHttpOnly,
          sameSite: sameSiteVal,
          expirationDate: expDate
        });
        if (res && res.name) success = true;
      } catch (_) {}
    }

    // 3. CHỈ Fallback set host-only trên các subdomains khi domain cookie (.facebook.com / facebook.com) thất bại
    if (!success) {
      const subUrls = [
        'https://www.facebook.com/',
        'https://m.facebook.com/',
        'https://web.facebook.com/',
        'https://upload.facebook.com/'
      ];
      for (const targetUrl of subUrls) {
        try {
          const resFallback = await chrome.cookies.set({
            url: targetUrl,
            name,
            value,
            path: '/',
            secure: true,
            httpOnly: isHttpOnly,
            sameSite: sameSiteVal,
            expirationDate: expDate
          });
          if (resFallback && resFallback.name) success = true;
        } catch (_) {}
      }
    }

    if (success) {
      injected.push(name);
    }
  }

  return injected;
}

/**
 * Xóa sạch tất cả cookies Facebook trên mọi cookie stores mà không xóa cache/storage.
 * Có tùy chọn preserveDatr để giữ lại cookie thiết bị datr tránh Facebook nghi ngờ session mới.
 */
async function clearFacebookCookiesOnly(preserveDatr = false) {
  try {
    const storeIds = [];
    try {
      const stores = await chrome.cookies.getAllCookieStores().catch(() => []);
      for (const s of stores) if (s?.id) storeIds.push(s.id);
    } catch (_) {}
    if (!storeIds.length) storeIds.push('0');

    for (const storeId of storeIds) {
      const allCookies = await chrome.cookies.getAll({ storeId }).catch(() => []);
      const fbCookies = allCookies.filter(c =>
        c.domain && (c.domain.includes('facebook.com') || c.domain.includes('fb.com'))
      );

      for (const ck of fbCookies) {
        if (preserveDatr && ck.name === 'datr') continue;
        const protocol = ck.secure ? 'https:' : 'http:';
        const cleanDomain = ck.domain.replace(/^\./, '');
        const targetUrls = [
          `${protocol}//${cleanDomain}${ck.path || '/'}`,
          `https://${cleanDomain}${ck.path || '/'}`,
          `https://www.facebook.com${ck.path || '/'}`,
          `https://facebook.com${ck.path || '/'}`
        ];

        for (const url of targetUrls) {
          const details = {
            url,
            name: ck.name,
            storeId
          };
          if (ck.partitionKey) details.partitionKey = ck.partitionKey;
          await chrome.cookies.remove(details).catch(() => {});
        }
      }
    }
  } catch (_) {}
}

/**
 * Remove all cookies with the given names from facebook.com.
 * Used after a campaign job finishes to avoid lingering sessions.
 */
async function clearInjectedCookies(names) {
  for (const name of names) {
    try {
      await chrome.cookies.remove({url: 'https://www.facebook.com/', name});
      await chrome.cookies.remove({url: 'https://facebook.com/', name});
    } catch (_) {}
  }
}

/**
 * Xóa toàn bộ session, cookies, cache, storage Facebook khỏi trình duyệt
 * để đảm bảo không bị dính tài khoản cũ khi thêm tài khoản mới.
 */
async function clearAllFacebookSession() {
  // 1. Xóa storage, cache, indexedDB, serviceWorkers, cookies qua browsingData nếu có
  if (chrome.browsingData?.remove) {
    try {
      await chrome.browsingData.remove({
        origins: [
          'https://www.facebook.com',
          'https://facebook.com',
          'https://m.facebook.com',
          'https://web.facebook.com',
          'http://www.facebook.com',
          'http://facebook.com'
        ]
      }, {
        cookies: true,
        cache: true,
        localStorage: true,
        indexedDB: true,
        serviceWorkers: true
      });
    } catch (_) {}
  }

  // 2. Quét và xóa tất cả cookies Facebook qua Cookies API trên mọi cookie stores
  try {
    const stores = await chrome.cookies.getAllCookieStores().catch(() => [{ id: '0' }]);
    for (const store of stores) {
      const allCookies = await chrome.cookies.getAll({ storeId: store.id }).catch(() => []);
      const fbCookies = allCookies.filter(c => c.domain && (c.domain.includes('facebook.com') || c.domain.includes('fb.com')));

      for (const ck of fbCookies) {
        const protocol = ck.secure ? 'https:' : 'http:';
        const cleanDomain = ck.domain.replace(/^\./, '');
        const targetUrls = [
          `${protocol}//${cleanDomain}${ck.path || '/'}`,
          `https://www.facebook.com${ck.path || '/'}`,
          `https://facebook.com${ck.path || '/'}`
        ];

        for (const url of targetUrls) {
          const details = {
            url,
            name: ck.name,
            storeId: store.id,
          };
          if (ck.partitionKey) details.partitionKey = ck.partitionKey;
          await chrome.cookies.remove(details).catch(() => {});
        }
      }
    }
  } catch (_) {}
}

// ── Automatic Real-Time Cookie Synchronization Engine ────────────────────────
let cookieSyncDebounceTimer = null;

/**
 * Tự động quét toàn bộ cookies Facebook hiện có trên Chrome và cập nhật
 * cho tài khoản tương ứng trong extension hoàn toàn tự động theo thời gian thực.
 */
async function autoSyncFacebookCookies(preferredAccountId = null) {
  try {
    const allCookies = await chrome.cookies.getAll({}).catch(() => []);
    const fbCookies = allCookies.filter(c =>
      c.domain && (c.domain.includes('facebook.com') || c.domain.includes('fb.com'))
    );
    if (!fbCookies.length) return { ok: false, reason: 'no_cookies' };

    // Deduplicate cookies: ưu tiên cookie có domain bắt đầu bằng '.' (.facebook.com)
    const cookieMap = new Map();
    for (const ck of fbCookies) {
      if (!cookieMap.has(ck.name) || ck.domain.startsWith('.')) {
        cookieMap.set(ck.name, ck);
      }
    }

    const cUserCookie = cookieMap.get('c_user');
    const xsCookie = cookieMap.get('xs');
    if (!cUserCookie?.value || !xsCookie?.value) {
      return { ok: false, reason: 'not_logged_in' };
    }

    const currentCUser = String(cUserCookie.value).trim();
    const currentXs = String(xsCookie.value).trim();
    const newCookieStr = [...cookieMap.values()]
      .filter(c => !TOXIC_FB_COOKIE_NAMES.has(String(c.name || '').toLowerCase()))
      .map(c => `${c.name}=${c.value}`)
      .join('; ');

    const accounts = await readAccounts();
    if (!accounts.length) return { ok: false, reason: 'no_accounts' };

    // Tìm tài khoản phù hợp:
    // CHỈ đồng bộ cookie cho tài khoản nếu c_user trong trình duyệt trùng khớp với fbId của tài khoản đó!
    let accIndex = accounts.findIndex(a => {
      if (a.fbId && String(a.fbId).trim() === currentCUser) return true;
      const match = (a.cookies || '').match(/(?:^|;\s*)c_user=([^;]+)/);
      return match && match[1].trim() === currentCUser;
    });

    // Tuyệt đối không tự ý ghi đè cookie của nick A vào nick B nếu c_user khác nhau!
    // Chỉ fallback khi tài khoản được chỉ định cụ thể (preferredAccountId) và tài khoản đó chưa có fbId
    if (accIndex < 0 && preferredAccountId) {
      const prefAcc = accounts.find(a => a.id === preferredAccountId);
      if (prefAcc && (!prefAcc.fbId || String(prefAcc.fbId).trim() === currentCUser)) {
        accIndex = accounts.findIndex(a => a.id === preferredAccountId);
      }
    }

    if (accIndex < 0) {
      return { ok: false, reason: 'no_matching_account' };
    }

    const target = accounts[accIndex];
    const oldXsMatch = (target.cookies || '').match(/(?:^|;\s*)xs=([^;]+)/);
    const oldXs = oldXsMatch ? oldXsMatch[1].trim() : '';

    const needsUpdate = !target.cookies ||
      target.cookies.length < 50 ||
      oldXs !== currentXs ||
      target.cookies !== newCookieStr ||
      !target.lastCookieSync ||
      (Date.now() - (target.lastCookieSync || 0) > 180000);

    if (needsUpdate) {
      target.cookies = newCookieStr;
      target.lastCookieSync = Date.now();
      target.fbId = currentCUser;
      const gotFreshSessionCookie = !oldXs || oldXs !== currentXs || target.cookies.length < 50;
      if (gotFreshSessionCookie && isAccountReloginRequired(target)) {
        clearReloginStateOnAccount(target);
      }

      // Đồng thời cập nhật luôn cookie cho các Fanpage con trực thuộc tài khoản này
      for (const a of accounts) {
        if (a.type === 'fanpage' && (a.parentAccountId === target.id || !a.parentAccountId)) {
          a.cookies = newCookieStr;
          a.lastCookieSync = Date.now();
          if (gotFreshSessionCookie && isAccountReloginRequired(a)) {
            clearReloginStateOnAccount(a);
          }
        }
      }

      await saveAccounts(accounts);

      console.log(`[AutoCookieSync] ✅ Tự động cập nhật cookie mới cho "${target.name}" (FB ID: ${currentCUser})`);

      // Thông báo cho giao diện (accounts.html, panel.html)
      chrome.runtime.sendMessage({
        type: 'COOKIE_AUTO_SYNCED',
        accountId: target.id,
        accountName: target.name,
        fbId: currentCUser,
        time: Date.now()
      }).catch(() => {});

      return { ok: true, accountId: target.id, cUser: currentCUser };
    }

    return { ok: true, unchanged: true };
  } catch (err) {
    console.warn('[AutoCookieSync] Lỗi tự động đồng bộ:', err);
    return { ok: false, error: err.message };
  }
}

function cancelPendingCookieSync() {
  if (cookieSyncDebounceTimer) {
    clearTimeout(cookieSyncDebounceTimer);
    cookieSyncDebounceTimer = null;
  }
}

function triggerDebouncedCookieSync(preferredAccountId = null, delayMs = 1200) {
  if (isSwitchingSession) return;
  cancelPendingCookieSync();
  cookieSyncDebounceTimer = setTimeout(() => {
    cookieSyncDebounceTimer = null;
    if (isSwitchingSession) return;
    autoSyncFacebookCookies(preferredAccountId).catch(() => {});
  }, delayMs);
}

// ── Lắng nghe thay đổi cookie Facebook thời gian thực trên Chrome ───────────
let isSwitchingSession = false;
let sessionSwitchSeq = 0;

function beginSessionSwitch() {
  cancelPendingCookieSync();
  sessionSwitchSeq++;
  isSwitchingSession = true;
  return sessionSwitchSeq;
}

function endSessionSwitch(seq, cooldownMs = 2200) {
  setTimeout(() => {
    if (seq === sessionSwitchSeq) {
      isSwitchingSession = false;
    }
  }, cooldownMs);
}

if (chrome.cookies?.onChanged?.addListener) {
  chrome.cookies.onChanged.addListener(changeInfo => {
    if (isSwitchingSession) return;
    const domain = changeInfo.cookie?.domain || '';
    if (domain.includes('facebook.com') || domain.includes('fb.com')) {
      // Chỉ kích hoạt khi cookie được tạo hoặc cập nhật (không xóa cookies lưu sẵn khi người dùng logout tab)
      if (!changeInfo.removed) {
        const name = changeInfo.cookie?.name || '';
        if (['c_user', 'xs', 'fr', 'datr', 'sb'].includes(name)) {
          triggerDebouncedCookieSync(null, 1500);
        }
      }
    }
  });
}

// Chạy 1 lần quét ban đầu khi worker khởi động
autoSyncFacebookCookies().catch(() => {});

// Đặt lịch kiểm tra và đồng bộ định kỳ mỗi 10 phút + tự động quét thông báo mỗi 1 giờ
chrome.alarms?.create?.('auto_cookie_sync', { periodInMinutes: 10 });
if (!isWebEmbeddedWorker && !globalThis.__NTD_TEST_ENV__) {
  syncFbNotifyAutoScanAlarm().catch(() => {});
}

// ── Profile Switcher Engine for Fanpage (Profile Pro5) ────────────────────────
let currentActiveFacebookProfileId = null;

async function waitForTabLoaded(tabId, timeoutMs = 15000) {
  // Sử dụng event-driven thay vì polling để phản hồi nhanh hơn
  return new Promise((resolve) => {
    const timeout = setTimeout(() => {
      chrome.tabs.onUpdated.removeListener(listener);
      resolve(false);
    }, timeoutMs);

    function listener(tid, changeInfo) {
      if (tid !== tabId) return;
      if (changeInfo.status === 'complete') {
        clearTimeout(timeout);
        chrome.tabs.onUpdated.removeListener(listener);
        resolve(true);
      }
    }

    // Kiểm tra ngay nếu tab đã load xong
    chrome.tabs.get(tabId).then(tab => {
      if (tab?.status === 'complete') {
        clearTimeout(timeout);
        chrome.tabs.onUpdated.removeListener(listener);
        resolve(true);
      } else {
        chrome.tabs.onUpdated.addListener(listener);
      }
    }).catch(() => {
      clearTimeout(timeout);
      resolve(false);
    });
  });
}

/**
 * Script chạy trong tab Facebook để tự động chuyển đổi sang danh tính Fanpage Pro5.
 * Hỗ trợ đa tầng:
 * 1. Nút "Chuyển ngay" / "Switch now" trực tiếp
 * 2. Modal dialog xác nhận chuyển đổi
 * 3. Thẻ Page card trên sidebar "Quản lý trang" hoặc các mục chức năng bị vô hiệu hóa (icon cấm ⊘)
 * 4. Menu avatar tài khoản ở góc trên cùng bên phải (Universal Switcher)
 */
async function runPageProfileSwitcher(targetPageId, targetPageName) {
  const delay = ms => new Promise(r => setTimeout(r, ms));
  const norm = str => (str || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim();
  const targetNorm = norm(targetPageName);
  const targetIdStr = String(targetPageId || '').trim();

  const isVisible = el => {
    if (!el || !el.isConnected) return false;
    try {
      const s = window.getComputedStyle(el);
      return s.display !== 'none' && s.visibility !== 'hidden' && s.opacity !== '0';
    } catch (_) { return false; }
  };

  const getLabel = el => {
    if (!el) return '';
    return (el.getAttribute('aria-label') || el.innerText || el.textContent || '').trim();
  };

  const clickEl = el => {
    if (!el) return false;
    try {
      el.scrollIntoView?.({ block: 'nearest' });
      const opts = { bubbles: true, cancelable: true, view: window };
      el.dispatchEvent(new PointerEvent('pointerdown', opts));
      el.dispatchEvent(new MouseEvent('mousedown', opts));
      el.dispatchEvent(new PointerEvent('pointerup', opts));
      el.dispatchEvent(new MouseEvent('mouseup', opts));
      el.click();
      return true;
    } catch (_) {
      try { el.click(); return true; } catch (_) { return false; }
    }
  };

  // 0. Kiểm tra nếu UI hoặc session đã ở Fanpage profile rồi
  const getHeaderProfileText = () => {
    const avatar = document.querySelector('[role="banner"] [role="button"][aria-label*="cá nhân" i], [role="banner"] [role="button"][aria-label*="tài khoản" i], [role="banner"] [role="button"][aria-label*="account" i], [role="banner"] [role="button"][aria-label*="profile" i], [role="banner"] [role="button"][aria-label*="hồ sơ" i], div[role="button"][aria-label*="cá nhân" i], div[role="button"][aria-label*="tài khoản" i]');
    if (!avatar) return '';
    const imgAlt = avatar.querySelector('img')?.getAttribute('alt') || '';
    return norm((avatar.getAttribute('aria-label') || '') + ' ' + (avatar.innerText || '') + ' ' + imgAlt);
  };

  const hasSwitchButtonOnPage = () => {
    const buttons = [...document.querySelectorAll('button, [role="button"], a')].filter(isVisible);
    return buttons.some(b => {
      const l = getLabel(b);
      const aria = (b.getAttribute('aria-label') || '').trim();
      const text = norm(l + ' ' + aria);
      if (/hủy|cancel|đóng|close|xóa|delete|chia sẻ|share|thích|like|tin nhắn|message/i.test(l)) return false;
      return /chuyển ngay|switch now|chuyển sang|switch to/i.test(text) ||
             /^(chuyển|switch)$/i.test(l.trim()) ||
             (targetNorm && text.includes(targetNorm) && (text.includes('chuyển') || text.includes('switch')));
    });
  };

  // Đóng modal "Trang & trang cá nhân" nếu đang mở sẵn
  const closeProfileChooserIfOpen = () => {
    const dialog = [...document.querySelectorAll('[role="dialog"]')].filter(isVisible).find(d => {
      const t = (d.innerText || '').toLowerCase();
      return t.includes('trang & trang ca nhan') || t.includes('profiles & pages') || t.includes('chuyen de tuong tac') || t.includes('switch to interact');
    });
    if (dialog) {
      const closeBtn = dialog.querySelector('[aria-label="Đóng"], [aria-label="Close"]') ||
                       [...dialog.querySelectorAll('[role="button"], button')].find(b => /^(Đóng|Close|✕|×)$/i.test(getLabel(b)));
      if (closeBtn) clickEl(closeBtn);
    }
  };

  const isAlreadyInPage = () => {
    // a. Cookie i_user khớp targetPageId
    if (targetIdStr && typeof document.cookie === 'string' && document.cookie.includes('i_user=' + targetIdStr)) {
      return true;
    }
    // b. Nếu thanh điều hướng bên trái đã hiển thị "Quản lý trang" / "Professional dashboard" / "Bảng điều khiển"
    const sidebar = document.querySelector('div[role="navigation"], nav, aside, [aria-label*="Quản lý trang"], [aria-label*="Manage Page"]');
    const sidebarText = norm(sidebar?.innerText || '');
    if ((sidebarText.includes('quan ly trang') || sidebarText.includes('manage page') || sidebarText.includes('bang dieu khien') || sidebarText.includes('professional dashboard')) && !hasSwitchButtonOnPage()) {
      return true;
    }
    // c. Header avatar hoặc document title/text
    if (targetNorm && (getHeaderProfileText().includes(targetNorm) || norm(document.title).includes(targetNorm) || norm(document.body?.innerText || '').includes(targetNorm)) && !hasSwitchButtonOnPage()) {
      return true;
    }
    return false;
  };

  if (isAlreadyInPage()) {
    console.log('[Switcher] Đã ở danh tính Fanpage trên Facebook UI, không cần chuyển đổi.');
    closeProfileChooserIfOpen();
    return { ok: true, reason: 'already_switched_ui' };
  }

  const endWait = Date.now() + 18000;
  while (Date.now() < endWait) {
    if (isAlreadyInPage()) {
      console.log('[Switcher] Facebook đã cập nhật sang danh tính Fanpage, hoàn tất.');
      closeProfileChooserIfOpen();
      return { ok: true, reason: 'already_switched_ui' };
    }

    // 1. TÌM NÚT CHUYỂN NGAY / SWITCH NOW TRỰC TIẾP TRÊN TRANG (BANNER HOẶC COVER)
    const allButtons = [...document.querySelectorAll('button, [role="button"], a')].filter(isVisible);
    const directSwitchBtn = allButtons.find(b => {
      const l = getLabel(b);
      const aria = (b.getAttribute('aria-label') || '').trim();
      const text = norm(l + ' ' + aria);

      if (/hủy|cancel|đóng|close|xóa|delete|chia sẻ|share|thích|like|tin nhắn|nhắn tin|message|xem công cụ|quảng cáo/i.test(l)) return false;

      // a. "Chuyển ngay" hoặc "Switch now"
      if (/chuyển ngay|switch now/i.test(text)) return true;

      // b. "Chuyển sang..." hoặc "Switch to..."
      if (/chuyển sang|switch to|switch into/i.test(text)) return true;

      // c. Nút "Chuyển" hoặc "Switch"
      if (/^(chuyển|switch)$/i.test(l.trim()) || /^chuyển\b/i.test(l.trim()) || /^switch\b/i.test(l.trim())) return true;

      // d. Nút có chứa tên Fanpage và có từ chuyển / switch
      if (targetNorm && text.includes(targetNorm) && (text.includes('chuyển') || text.includes('switch'))) return true;

      return false;
    });

    if (directSwitchBtn) {
      console.log('[Switcher] Tìm thấy nút chuyển trực tiếp:', getLabel(directSwitchBtn));
      clickEl(directSwitchBtn);
      await delay(1500);

      // Kiểm tra nếu có popup xác nhận mở ra
      const dialog = [...document.querySelectorAll('[role="dialog"]')].filter(isVisible).find(d => {
        const t = (d.innerText || '').toLowerCase();
        return t.includes('chuyển') || t.includes('switch') || t.includes('tiếp tục') || t.includes('continue');
      });
      if (dialog) {
        const confirmBtn = [...dialog.querySelectorAll('button, [role="button"]')].filter(isVisible).find(b => {
          const l = getLabel(b);
          return /^(Chuyển ngay|Chuyển|Tiếp tục|Xác nhận|Switch now|Switch|Continue|Confirm)$/i.test(l) && !/hủy|cancel|đóng|close/i.test(l);
        });
        if (confirmBtn) {
          console.log('[Switcher] Bấm nút xác nhận trong modal:', getLabel(confirmBtn));
          clickEl(confirmBtn);
          await delay(2500);
        }
      }
      return { ok: true, method: 'direct_button' };
    }

    // 2. TÌM MODAL DIALOG ĐANG HIỂN THỊ TRÊN MÀN HÌNH (Popup xác nhận chuyển sang trang)
    const activeDialogs = [...document.querySelectorAll('[role="dialog"]')].filter(isVisible);
    for (const d of activeDialogs) {
      const confirmBtn = [...d.querySelectorAll('button, [role="button"]')].filter(isVisible).find(b => {
        const l = getLabel(b);
        return /^(Chuyển ngay|Chuyển|Tiếp tục|Xác nhận|Switch now|Switch|Continue|Confirm)$/i.test(l) && !/hủy|cancel|đóng|close/i.test(l);
      });
      if (confirmBtn) {
        console.log('[Switcher] Bấm nút xác nhận trong modal:', getLabel(confirmBtn));
        clickEl(confirmBtn);
        await delay(2500);
        return { ok: true, method: 'dialog_confirm' };
      }
    }

    // 3. MENU AVATAR TRÊN THANH HEADER (GÓC TRÊN CÙNG BÊN PHẢI - UNIVERSAL SWITCHER)
    let avatarBtn = document.querySelector('[role="banner"] [role="button"][aria-label*="cá nhân" i], [role="banner"] [role="button"][aria-label*="tài khoản" i], [role="banner"] [role="button"][aria-label*="account" i], [role="banner"] [role="button"][aria-label*="profile" i], [role="banner"] [role="button"][aria-label*="hồ sơ" i], div[role="button"][aria-label*="cá nhân" i], div[role="button"][aria-label*="tài khoản" i]');
    
    if (!avatarBtn) {
      const topElements = [...document.querySelectorAll('div[role="button"], button, a')].filter(isVisible);
      const rightmost = topElements.filter(el => {
        const r = el.getBoundingClientRect();
        return r.top >= 0 && r.top <= 65 && r.right >= window.innerWidth - 220;
      });
      rightmost.sort((a, b) => b.getBoundingClientRect().right - a.getBoundingClientRect().right);
      avatarBtn = rightmost[0] || null;
    }

    if (avatarBtn && !document.querySelector('div[role="menu"], div[role="dialog"]')) {
      console.log('[Switcher] Mở menu avatar góc trên bên phải');
      clickEl(avatarBtn);
      await delay(1200);

      const menuItems = [...document.querySelectorAll('[role="menu"] [role="button"], [role="dialog"] [role="button"], [role="menuitem"], [role="listbox"] [role="option"]')].filter(isVisible);

      // 4a. Nếu có sẵn Page trong menu thả xuống
      const directItem = menuItems.find(el => {
        const t = norm(getLabel(el));
        return (targetNorm && t.includes(targetNorm)) || (targetIdStr && el.innerHTML && el.innerHTML.includes(targetIdStr));
      });
      if (directItem) {
        console.log('[Switcher] Click chọn Page trong menu:', getLabel(directItem));
        clickEl(directItem);
        await delay(3000);
        return { ok: true, method: 'avatar_menu_direct' };
      }

      // 4b. Bấm "Xem tất cả trang cá nhân" (See all profiles)
      const seeAllBtn = menuItems.find(el => {
        const t = getLabel(el);
        return /Xem tất cả|See all profiles|Chuyển tài khoản|Switch accounts|Xem thêm/i.test(t);
      });
      if (seeAllBtn) {
        console.log('[Switcher] Bấm "Xem tất cả trang cá nhân"');
        clickEl(seeAllBtn);
        await delay(1500);

        const allProfiles = [...document.querySelectorAll('[role="dialog"] [role="button"], [role="menu"] [role="button"], [role="listbox"] [role="option"]')].filter(isVisible);
        const targetProfile = allProfiles.find(el => {
          const t = norm(getLabel(el));
          return (targetNorm && t.includes(targetNorm)) || (targetIdStr && el.innerHTML && el.innerHTML.includes(targetIdStr));
        });
        if (targetProfile) {
          console.log('[Switcher] Click chọn Fanpage từ danh sách tất cả hồ sơ:', getLabel(targetProfile));
          clickEl(targetProfile);
          await delay(3000);
          return { ok: true, method: 'avatar_menu_all_profiles' };
        }
      }
    }

    await delay(700);
  }

  return { ok: false, reason: 'timeout_no_switcher_action' };
}

/**
 * Script chạy trong tab Facebook để tự động chuyển về tài khoản cá nhân.
 */
async function runPersonalProfileSwitcher(targetPersonalId, targetPersonalName) {
  const delay = ms => new Promise(r => setTimeout(r, ms));
  const norm = str => (str || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim();
  const targetNorm = norm(targetPersonalName);
  const targetIdStr = String(targetPersonalId || '').trim();

  const isVisible = el => {
    if (!el || !el.isConnected) return false;
    try {
      const s = window.getComputedStyle(el);
      return s.display !== 'none' && s.visibility !== 'hidden' && s.opacity !== '0';
    } catch (_) { return false; }
  };

  const getLabel = el => {
    if (!el) return '';
    return (el.getAttribute('aria-label') || el.innerText || el.textContent || '').trim();
  };

  const clickEl = el => {
    if (!el) return false;
    try {
      el.scrollIntoView?.({ block: 'nearest' });
      const opts = { bubbles: true, cancelable: true, view: window };
      el.dispatchEvent(new PointerEvent('pointerdown', opts));
      el.dispatchEvent(new MouseEvent('mousedown', opts));
      el.dispatchEvent(new PointerEvent('pointerup', opts));
      el.dispatchEvent(new MouseEvent('mouseup', opts));
      el.click();
      return true;
    } catch (_) {
      try { el.click(); return true; } catch (_) { return false; }
    }
  };

  let avatarBtn = document.querySelector('[role="button"][aria-label*="Tài khoản"], [role="button"][aria-label*="Your profile"], [role="button"][aria-label*="trang cá nhân"], [role="button"][aria-label*="Trang cá nhân"], [role="button"][aria-label*="Account"], [role="button"][aria-label*="Hồ sơ"]');
  if (!avatarBtn) {
    const topElements = [...document.querySelectorAll('div[role="button"], button, a')].filter(isVisible);
    const rightmost = topElements.filter(el => {
      const r = el.getBoundingClientRect();
      return r.top >= 0 && r.top <= 65 && r.right >= window.innerWidth - 220;
    });
    rightmost.sort((a, b) => b.getBoundingClientRect().right - a.getBoundingClientRect().right);
    avatarBtn = rightmost[0] || null;
  }

  if (!avatarBtn) return;

  clickEl(avatarBtn);
  await delay(1200);

  const menuItems = [...document.querySelectorAll('[role="menu"] [role="button"], [role="dialog"] [role="button"], [role="menuitem"], [role="listbox"] [role="option"]')].filter(isVisible);
  
  const directItem = menuItems.find(el => {
    const t = norm(getLabel(el));
    return (targetNorm && t.includes(targetNorm)) || (targetIdStr && el.innerHTML && el.innerHTML.includes(targetIdStr));
  });
  if (directItem) {
    clickEl(directItem);
    await delay(2000);
    return;
  }

  const seeAllBtn = menuItems.find(el => {
    const t = getLabel(el);
    return /Xem tất cả|See all profiles|Chuyển tài khoản|Switch accounts/i.test(t);
  });
  if (seeAllBtn) {
    clickEl(seeAllBtn);
    await delay(1500);

    const allProfiles = [...document.querySelectorAll('[role="dialog"] [role="button"], [role="menu"] [role="button"], [role="listbox"] [role="option"]')].filter(isVisible);
    const targetItem = allProfiles.find(el => {
      const t = norm(getLabel(el));
      return (targetNorm && t.includes(targetNorm)) ||
             (targetIdStr && el.innerHTML && el.innerHTML.includes(targetIdStr));
    });
    if (targetItem) {
      clickEl(targetItem);
      await delay(2000);
    }
  }
}

/**
 * Đảm bảo trình duyệt đã chuyển sang danh tính Fanpage (Profile Pro5)
 */
async function ensureFanpageProfileSwitched(pageId, pageName, windowId = null, existingTabId = null) {
  try {
    let tabId = existingTabId;
    let shouldCloseTab = false;

    if (!tabId) {
      const fbTabs = await chrome.tabs.query({ url: '*://*.facebook.com/*' }).catch(() => []);
      const exactPageTab = fbTabs.find(t => t.url && t.url.includes(`/${pageId}`));
      
      if (exactPageTab) {
        tabId = exactPageTab.id;
      } else {
        const tabOpts = { url: `https://www.facebook.com/${pageId}`, active: false };
        if (windowId) {
          try {
            const win = await chrome.windows.get(windowId);
            if (win) tabOpts.windowId = windowId;
          } catch (_) {}
        }
        const createdTab = await chrome.tabs.create(tabOpts);
        tabId = createdTab.id;
        shouldCloseTab = true;
      }
    }

    if (!tabId) return false;

    try {
      await waitForTabLoaded(tabId, 15000);
      try {
        await chrome.scripting.executeScript({
          target: { tabId },
          world: 'MAIN',
          func: () => {
            try {
              Object.defineProperty(document, 'visibilityState', { get: () => 'visible', configurable: true });
              Object.defineProperty(document, 'hidden', { get: () => false, configurable: true });
              document.hasFocus = () => true;
              window.hasFocus = () => true;
            } catch (_) {}
          }
        });
      } catch (_) {}
      await new Promise(r => setTimeout(r, 1500));

      const results = await chrome.scripting.executeScript({
        target: { tabId },
        func: runPageProfileSwitcher,
        args: [String(pageId), String(pageName || '')]
      }).catch(e => {
        console.warn('[FanpageSwitch] Lỗi executeScript:', e);
        return null;
      });

      const switchResult = results?.[0]?.result;
      console.log('[FanpageSwitch] Kết quả switcher:', switchResult);

      // Chờ 3.5s để Facebook cập nhật toàn bộ trạng thái phiên
      await new Promise(r => setTimeout(r, 3500));

      return switchResult?.ok || false;
    } finally {
      if (shouldCloseTab && tabId) {
        try { await chrome.tabs.remove(tabId); } catch (_) {}
      }
    }
  } catch (err) {
    console.error('[FanpageSwitch] Lỗi đảm bảo phiên Fanpage:', err);
    return false;
  }
}

/**
 * Đảm bảo trình duyệt đã chuyển về danh tính cá nhân khi cần
 */
async function ensurePersonalProfileSwitched(personalId, personalName, windowId = null) {
  let tempTabId = null;
  try {
    const targetUrl = 'https://www.facebook.com/?_r=' + Date.now();
    const tabOpts = { url: targetUrl, active: false };
    if (windowId) {
      try {
        const win = await chrome.windows.get(windowId);
        if (win) tabOpts.windowId = windowId;
      } catch (_) {}
    }

    const tempTab = await chrome.tabs.create(tabOpts);
    tempTabId = tempTab?.id || null;
    if (!tempTabId) return false;

    await waitForTabLoaded(tempTabId, 15000);
    await new Promise(r => setTimeout(r, 1200));

    await chrome.scripting.executeScript({
      target: { tabId: tempTabId },
      func: runPersonalProfileSwitcher,
      args: [String(personalId || ''), String(personalName || '')]
    }).catch(() => {});

    await new Promise(r => setTimeout(r, 2000));
    return true;
  } catch (_) {
    return false;
  } finally {
    if (tempTabId) {
      try { await chrome.tabs.remove(tempTabId); } catch (_) {}
    }
  }
}

// ── Session Manager: Quản lý đăng xuất / đăng nhập khi chuyển tab giữa các tài khoản ──
let currentSessionAccountId = null;

async function parkOpenFacebookTabs({ excludeTabIds = [], park = true } = {}) {
  try {
    const allTabs = await chrome.tabs.query({}).catch(() => []);
    const { groupScanTabId } = await chrome.storage.local.get('groupScanTabId').catch(() => ({}));
    const campaigns = await readCampaigns().catch(() => ({}));
    const activeCampaignTabIds = new Set(
      Object.values(campaigns || {})
        .filter(c => c && c.state === 'running' && c.active?.tabId)
        .map(c => c.active.tabId)
    );
    const excludeSet = new Set([
      ...(Array.isArray(excludeTabIds) ? excludeTabIds.filter(Boolean) : []),
      ...(groupScanTabId ? [groupScanTabId] : []),
      ...activeCampaignTabIds
    ]);
    const existingFbTabs = allTabs.filter(t =>
      t?.url &&
      (t.url.includes('facebook.com') || t.url.includes('fb.com')) &&
      !excludeSet.has(t.id)
    );
    if (park && existingFbTabs.length > 0) {
      for (const tab of existingFbTabs) {
        try { await chrome.tabs.update(tab.id, { url: 'about:blank' }); } catch (_) {}
      }
      await new Promise(r => setTimeout(r, 200));
    }
    return existingFbTabs;
  } catch (_) {
    return [];
  }
}

async function prepareAccountSession(accountId, opts = {}) {
  return await withFacebookSessionLock(() => prepareAccountSessionInner(accountId, opts));
}

async function prepareAccountSessionInner(accountId, opts = {}) {
  const accounts = await readAccounts();
  let acc = accounts.find(a => a.id === accountId);
  if (!acc) throw new Error('Không tìm thấy thông tin tài khoản: ' + accountId);

  // Trên môi trường Web Platform (web adapter), không có quyền chrome.cookies/scripting của facebook.com
  // Bỏ qua nạp cookies và chuyển đổi profile để chạy thẳng tab Facebook
  if (typeof chrome !== 'undefined' && chrome.runtime?.id === 'ntd-agency-webapp') {
    return acc;
  }

  const switchSeq = beginSessionSwitch();
  activeSessionSwitchCount++;
  try {
    const parentAcc = acc.type === 'fanpage' ? resolveFanpageParentAccount(acc, accounts) : null;

    let rawCookies = (acc.cookies && acc.cookies.trim()) ? acc.cookies : (parentAcc?.cookies || '');
    let cookieObj = sanitizeFacebookCookieObj(parseUniversalCookies(rawCookies));

    // Áp dụng & kiểm tra Proxy riêng của tài khoản (hoặc nick mẹ của Fanpage), nếu không có thì trở về Direct IP
    const proxyToUse = acc.proxy || parentAcc?.proxy || null;
    await ensureAccountProxyReady(proxyToUse, acc.name, { markCampaignProxy: true });

    // Lưu lại cookie vào chính Fanpage nếu chưa có để đảm bảo độc lập
    if (acc.type === 'fanpage' && !acc.cookies && rawCookies) {
      acc.cookies = rawCookies;
      acc.lastCookieSync = Date.now();
      await saveAccounts(accounts);
    }

    const credAcc = (acc.type === 'fanpage' && parentAcc) ? parentAcc : acc;
    const loginEmail = credAcc?.email || credAcc?.fbId || '';
    const loginPassword = credAcc?.password || '';
    const hasCredentials = Boolean(loginPassword && loginEmail);

    // Chặn dùng nhầm cookie bị trùng UID với tài khoản cá nhân khác nếu nick này chưa gán fbId
    if (acc.type !== 'fanpage' && !acc.fbId && cookieObj['c_user']) {
      const duplicateOwner = accounts.find(other =>
        other.id !== acc.id &&
        other.type !== 'fanpage' &&
        String(other.fbId || '').trim() === String(cookieObj['c_user']).trim()
      );
      if (duplicateOwner) {
        console.warn(`[AccountSwitch] Cookie c_user=${cookieObj['c_user']} trên "${acc.name}" trùng với "${duplicateOwner.name}".`);
        if (!hasCredentials) {
          throw new Error(`Cookie của "${acc.name}" đang bị trùng UID (${cookieObj['c_user']}) với tài khoản "${duplicateOwner.name}". Vui lòng cập nhật lại Cookie hoặc Đăng nhập FB riêng cho "${acc.name}".`);
        }
        cookieObj = {};
      }
    }

    // UID của phiên đăng nhập (luôn là c_user của nick cá nhân sở hữu phiên)
    let expectedCUser = acc.type === 'fanpage'
      ? (cookieObj['c_user'] || parentAcc?.fbId || '')
      : (acc.fbId || cookieObj['c_user'] || '');

    const fbCookies = await chrome.cookies.getAll({ domain: 'facebook.com' }).catch(() => []);
    const activeCUser = fbCookies.find(c => c.name === 'c_user')?.value;
    const activeXs = fbCookies.find(c => c.name === 'xs')?.value;
    const pageId = (acc.type === 'fanpage') ? String(acc.pageId || acc.fbId || '') : null;

    const { hasUsableCookies, needSwitchUser, needRelogin } = shouldAttemptSessionRelogin({
      cookieObj,
      hasCredentials,
      activeCUser,
      expectedCUser,
      activeXs,
      forceRelogin: Boolean(opts.forceRelogin)
    });

    if (needRelogin) {
      console.log(`[AccountSwitch] Tự động đăng nhập làm mới phiên cho "${acc.name}"...`);
      await parkOpenFacebookTabs({ excludeTabIds: opts.targetTabId ? [opts.targetTabId] : [] });
      const loginRes = await performFacebookLogin({
        email: loginEmail,
        password: loginPassword,
        twoFactor: credAcc?.twoFactor || null,
        existingAccountId: credAcc.id,
        accountName: acc.name || credAcc?.name || '',
        targetTabId: opts.targetTabId || null,
        openFacebookTab: true,
        keepSession: true,
        isBackground: true,
        failFastOnChallenge: true,
        _holdsSessionLock: true,
        proxy: proxyToUse
      });
      if (!loginRes?.ok) {
        throw new Error(`Tài khoản "${acc.name}" hết hạn phiên và tự động đăng nhập lại thất bại: ${loginRes?.error || 'Không rõ lỗi.'}`);
      }
      const refreshedAccounts = await readAccounts();
      const refreshedAcc = refreshedAccounts.find(a => a.id === accountId);
      if (refreshedAcc) acc = refreshedAcc;
      if (acc.type === 'fanpage' && loginRes.cookies && acc.cookies !== loginRes.cookies) {
        acc.cookies = loginRes.cookies;
        acc.lastCookieSync = Date.now();
        await saveAccounts(refreshedAccounts);
      }
      rawCookies = (acc.cookies && acc.cookies.trim()) ? acc.cookies : (loginRes.cookies || '');
      cookieObj = sanitizeFacebookCookieObj(parseUniversalCookies(rawCookies));
      expectedCUser = acc.type === 'fanpage'
        ? (loginRes.cUser || cookieObj['c_user'] || parentAcc?.fbId || '')
        : (acc.fbId || loginRes.cUser || cookieObj['c_user'] || '');

      if (typeof opts.onLoginTab === 'function' && loginRes.tabId) {
        opts.onLoginTab(loginRes.tabId);
      }
    } else {
      if (!hasUsableCookies) {
        throw new Error(`Tài khoản "${acc.name}" chưa có đủ Cookie đăng nhập (c_user/xs) hoặc chưa có Mật khẩu để tự động đăng nhập.`);
      }

      if (needSwitchUser || opts.forceCleanSwitch) {
        console.log(`[AccountSwitch] Chuyển đổi phiên sạch sang "${acc.name}" (UID: ${expectedCUser || 'chưa rõ'})`);
        const hasDatrInAcc = Boolean(cookieObj['datr']);

        // 0. Ngắt các tab Facebook nền (trừ tab quét/tab đang chạy) để tránh xung đột request khi đổi cookie
        await parkOpenFacebookTabs({ excludeTabIds: opts.targetTabId ? [opts.targetTabId] : [] });

        // 1. Xóa sạch cookies cũ VÀ xóa sạch localStorage/indexedDB/serviceWorkers của nick cũ
        //    (Tránh Facebook Comet phát hiện lệch viewer ID nick cũ -> văng về trang đăng nhập!)
        await clearFacebookCookiesOnly(!hasDatrInAcc);
        await clearFacebookStorageForSwitch();
        await new Promise(r => setTimeout(r, 250));

        // 2. Nạp cookies sạch tài khoản mới vào trình duyệt (SameSite=None; Secure)
        await injectCookies(cookieObj);
        await new Promise(r => setTimeout(r, 350));
      } else {
        // Đã đúng nick cá nhân, đảm bảo c_user & xs vẫn hiện diện
        const hasCUser = fbCookies.some(c => c.name === 'c_user');
        const hasXs = fbCookies.some(c => c.name === 'xs');
        if (!hasCUser || !hasXs) {
          await injectCookies(cookieObj);
          await new Promise(r => setTimeout(r, 300));
        }
      }

      // 3. Xác minh c_user và xs đã được nạp thành công và đúng UID vào Chrome
      let verifyCookies = await chrome.cookies.getAll({ domain: 'facebook.com' }).catch(() => []);
      let verifiedCUser = verifyCookies.find(c => c.name === 'c_user')?.value;
      let verifiedXs = verifyCookies.find(c => c.name === 'xs')?.value;
      const isWrongUser = Boolean(expectedCUser && verifiedCUser && String(verifiedCUser) !== String(expectedCUser));
      if ((!verifiedCUser || !verifiedXs || isWrongUser) && Object.keys(cookieObj).length > 0) {
        await clearFacebookCookiesOnly(!Boolean(cookieObj['datr']));
        await injectCookies(cookieObj);
        await new Promise(r => setTimeout(r, 350));
        verifyCookies = await chrome.cookies.getAll({ domain: 'facebook.com' }).catch(() => []);
        verifiedCUser = verifyCookies.find(c => c.name === 'c_user')?.value;
        verifiedXs = verifyCookies.find(c => c.name === 'xs')?.value;
      }
      if (!verifiedCUser || !verifiedXs) {
        throw new Error(`Không thể nạp Cookie đăng nhập (c_user/xs) cho tài khoản "${acc.name}".`);
      }
      if (expectedCUser && verifiedCUser && String(verifiedCUser) !== String(expectedCUser)) {
        throw new Error(`Cookie của "${acc.name}" không đúng (Trình duyệt nhận UID ${verifiedCUser} thay vì ${expectedCUser}). Vui lòng cập nhật đúng Cookie cho "${acc.name}" trong mục Quản lý tài khoản.`);
      }
    }

    currentSessionAccountId = accountId;

    // 4. Quản lý danh tính Fanpage (cookie i_user) & Tự động chuyển đổi session:
    if (acc.type === 'fanpage' && pageId) {
      console.log(`[Fanpage] Thiết lập danh tính Fanpage "${acc.name}" (Page ID: ${pageId})`);
      const targetUrls = [
        'https://www.facebook.com/',
        'https://m.facebook.com/',
        'https://web.facebook.com/',
        'https://facebook.com/'
      ];
      for (const targetUrl of targetUrls) {
        await chrome.cookies.set({
          url: targetUrl,
          domain: '.facebook.com',
          name: 'i_user',
          value: pageId,
          path: '/',
          secure: true,
          sameSite: 'no_restriction'
        }).catch(() => {});
      }

      // Tự động kiểm tra và chuyển profile Facebook sang Fanpage Pro5 nếu chưa chuyển
      if (currentActiveFacebookProfileId !== pageId) {
        const { panelWindowId } = await chrome.storage.local.get('panelWindowId');
        await ensureFanpageProfileSwitched(pageId, acc.name, panelWindowId);
        currentActiveFacebookProfileId = pageId;
      }
    } else {
      // Nick cá nhân: Xóa cookie i_user trên mọi domain để về đúng trang cá nhân
      const targetUrls = ['https://www.facebook.com/', 'https://m.facebook.com/', 'https://web.facebook.com/', 'https://facebook.com/'];
      for (const targetUrl of targetUrls) {
        await chrome.cookies.remove({ url: targetUrl, name: 'i_user' }).catch(() => {});
      }

      // Nếu trước đó đang ở phiên Fanpage, tự động chuyển về trang cá nhân
      const personalTargetId = acc.fbId || expectedCUser;
      if (currentActiveFacebookProfileId && currentActiveFacebookProfileId !== personalTargetId) {
        const { panelWindowId } = await chrome.storage.local.get('panelWindowId');
        await ensurePersonalProfileSwitched(personalTargetId, acc.name, panelWindowId);
        currentActiveFacebookProfileId = personalTargetId;
      }
    }

    return acc;
  } finally {
    activeSessionSwitchCount = Math.max(0, activeSessionSwitchCount - 1);
    endSessionSwitch(switchSeq, 2200);
  }
}

async function wakeNextCoordinatorAccountAfterPause(pausedAccountId) {
  try {
    const coord = await readCoordinator();
    if (!coord || (coord.mode !== 'round_robin' && coord.mode !== 'sequential')) {
      await maybeStopGlobalAlarm();
      return;
    }
    const campaigns = await readCampaigns();
    const order = Array.isArray(coord.order) ? coord.order : [];
    const curPos = order.indexOf(pausedAccountId);
    let nextAccId = null;
    let nextIdx = -1;

    for (let i = 1; i <= order.length; i++) {
      const candidateIdx = coord.mode === 'round_robin'
        ? ((coord.currentTurn ?? Math.max(0, curPos)) + i) % order.length
        : (Math.max(coord.currentIndex ?? -1, curPos) + i);
      if (candidateIdx >= order.length) break;
      const candidateId = order[candidateIdx];
      if (!candidateId || candidateId === pausedAccountId) continue;
      const cand = campaigns[candidateId];
      if (cand && !['done', 'stopped', 'blocked', 'paused'].includes(cand.state) && cand.index < cand.jobs.length) {
        nextAccId = candidateId;
        nextIdx = candidateIdx;
        break;
      }
    }

    if (nextAccId) {
      const delayMs = 3000;
      const nextCamp = campaigns[nextAccId];
      if (nextCamp.state !== 'running') nextCamp.active = null;
      nextCamp.state = 'running';
      nextCamp.nextAt = Date.now() + delayMs;
      nextCamp.breakNote = `Nick trước tạm dừng, chuyển lượt sang nick tiếp theo...`;
      if (coord.mode === 'round_robin') coord.currentTurn = nextIdx;
      else coord.currentIndex = nextIdx;
      await saveCoordinator(coord);
      await saveCampaigns(campaigns);
      await scheduleAccountTick(nextAccId, nextCamp.nextAt);
    } else {
      await maybeStopGlobalAlarm();
    }
  } catch (_) {}
}

// ── Advance Campaign & Coordinator Manager ────────────────────────────────────
async function advanceCampaign(accountId, { isError = false, isSkipped = false, hitDailyLimit = false, note = null } = {}) {
  const campaigns = await readCampaigns();
  const c = campaigns[accountId];
  if (!c) return;

  c.active = null;

  const isDone = c.index >= c.jobs.length || hitDailyLimit;
  if (isDone) {
    c.state = 'done';
    if (hitDailyLimit) {
      c.breakNote = note || `🛑 Đạt giới hạn bài hôm nay. Tự động dừng để bảo vệ tài khoản.`;
    } else {
      c.breakNote = null;
    }

    if (!c.notifiedZaloDone) {
      c.notifiedZaloDone = true;
      const typeLabel = c.accountType === 'fanpage' ? 'fanpage' : 'personal';
      const totalJobs = c.jobs ? c.jobs.length : 0;
      const postedCount = c.postedCount || 0;
      
      if (hitDailyLimit) {
        sendFacebookZaloNotify({
          kind: 'daily_limit',
          accountName: c.accountName || accountId,
          accountType: typeLabel,
          postedCount,
          totalJobs,
          note: c.breakNote
        }).catch(() => {});
      } else {
        sendFacebookZaloNotify({
          kind: 'done',
          accountName: c.accountName || accountId,
          accountType: typeLabel,
          postedCount,
          totalJobs,
          note: `Đã hoàn thành đăng ${postedCount}/${totalJobs} nhóm thành công.`
        }).catch(() => {});
      }
    }

    // Chỉ kiểm tra tương tác thụ động sau khi chiến dịch nick này đã thực sự hoàn tất
    // và không có bất kỳ chiến dịch/tính năng Facebook nào khác đang chạy hoặc chờ lượt
    const hasOtherActiveCampaign = Object.entries(campaigns || {}).some(([otherId, other]) =>
      otherId !== accountId && other && (other.state === 'running' || other.state === 'waiting' || Boolean(other.active))
    );
    const anyOtherFbFeatureActive = warmupRunning || fbGroupScanRunning || postCommentRunning || groupSearchRunning || fbLoginInProgressCount > 0 || isSwitchingSession || fbNotifyScanRunning;
    if (!hasOtherActiveCampaign && !anyOtherFbFeatureActive && shouldTriggerPassiveInteractionCheck(accountId)) {
      runPassiveInteractionCheckForAccount(accountId).catch(() => {});
    }
  }

  // Fast gap on error or skipped (5-8s), otherwise regular anti-spam gap
  const fastDelay = Math.floor(Math.random() * 3000) + 5000;
  const delayMs = (isSkipped || isError) ? fastDelay : calcDelayMs(c);

  const coord = await readCoordinator();

  if (coord?.mode === 'round_robin') {
    let nextAccId = null;
    let nextTurn = -1;
    for (let i = 1; i <= coord.order.length; i++) {
      const candidateIdx = (coord.currentTurn + i) % coord.order.length;
      const candidateId = coord.order[candidateIdx];
      const cand = campaigns[candidateId];
      if (cand && !['done', 'stopped', 'blocked', 'paused'].includes(cand.state) && cand.index < cand.jobs.length) {
        nextAccId = candidateId;
        nextTurn = candidateIdx;
        break;
      }
    }

    if (nextAccId) {
      if (nextAccId === accountId) {
        if (!isDone) {
          c.state = 'running';
          c.nextAt = Date.now() + delayMs;
          c.breakNote = isSkipped ? 'Bỏ qua nhóm không phù hợp, chuẩn bị nhóm tiếp...' : (isError ? 'Nhóm trước lỗi, chuẩn bị nhóm tiếp...' : null);
          await scheduleAccountTick(accountId, c.nextAt);
        } else {
          await maybeStopGlobalAlarm();
        }
      } else {
        if (!isDone) {
          c.state = 'waiting';
          c.nextAt = 0;
          c.breakNote = 'Đang chờ đến lượt đăng...';
        }
        const nextCamp = campaigns[nextAccId];
        nextCamp.state = 'running';
        nextCamp.nextAt = Date.now() + delayMs;
        nextCamp.breakNote = isSkipped ? 'Chuyển lượt sang nick tiếp theo...' : (isError ? 'Nhóm trước lỗi, chuyển lượt nick tiếp...' : 'Đang chuẩn bị đăng...');
        coord.currentTurn = nextTurn;
        await saveCoordinator(coord);
        await scheduleAccountTick(nextAccId, nextCamp.nextAt);
      }
    } else {
      await maybeStopGlobalAlarm();
    }
  } else if (coord?.mode === 'sequential') {
    if (!isDone) {
      const breakAfter = Number(c.breakAfter) || 5;
      const breakMinutes = Number(c.breakMinutes) || 10;
      if (!isSkipped && !isError && c.enableBreak && c.postedCount > 0 && c.postedCount % breakAfter === 0) {
        const breakMs = breakMinutes * 60 * 1000;
        c.nextAt = Date.now() + breakMs;
        c.breakNote = `Đã đăng ${c.postedCount} nhóm. Đang tạm nghỉ ${breakMinutes} phút chống spam...`;
        await scheduleAccountTick(accountId, c.nextAt);
      } else {
        c.nextAt = Date.now() + delayMs;
        c.breakNote = isSkipped ? 'Bỏ qua nhóm không phù hợp, chuẩn bị nhóm tiếp...' : (isError ? 'Nhóm trước lỗi, chuẩn bị nhóm tiếp...' : null);
        await scheduleAccountTick(accountId, c.nextAt);
      }
    } else {
      let nextAccId = null;
      let nextIdx = -1;
      for (let i = coord.currentIndex + 1; i < coord.order.length; i++) {
        const candidateId = coord.order[i];
        const cand = campaigns[candidateId];
        if (cand && !['done', 'stopped', 'blocked', 'paused'].includes(cand.state) && cand.index < cand.jobs.length) {
          nextAccId = candidateId;
          nextIdx = i;
          break;
        }
      }

      if (nextAccId) {
        const nextCamp = campaigns[nextAccId];
        nextCamp.state = 'running';
        nextCamp.nextAt = Date.now() + delayMs;
        nextCamp.breakNote = `Bắt đầu sau ${Math.ceil(delayMs / 1000)}s...`;
        coord.currentIndex = nextIdx;
        await saveCoordinator(coord);
        await scheduleAccountTick(nextAccId, nextCamp.nextAt);
      } else {
        await maybeStopGlobalAlarm();
      }
    }
  } else {
    // Parallel or single
    if (!isDone) {
      const breakAfter = Number(c.breakAfter) || 5;
      const breakMinutes = Number(c.breakMinutes) || 10;
      if (!isSkipped && !isError && c.enableBreak && c.postedCount > 0 && c.postedCount % breakAfter === 0) {
        const breakMs = breakMinutes * 60 * 1000;
        c.nextAt = Date.now() + breakMs;
        c.breakNote = `Đã đăng ${c.postedCount} nhóm. Đang tạm nghỉ ${breakMinutes} phút chống spam...`;
        await scheduleAccountTick(accountId, c.nextAt);
      } else {
        c.nextAt = Date.now() + delayMs;
        c.breakNote = isSkipped ? 'Bỏ qua nhóm không phù hợp, chuẩn bị nhóm tiếp...' : (isError ? 'Nhóm trước lỗi, chuẩn bị nhóm tiếp...' : null);
        await scheduleAccountTick(accountId, c.nextAt);
      }
    } else {
      await maybeStopGlobalAlarm();
    }
  }

  await saveCampaigns(campaigns);
}

const ACTIVE_JOB_TIMEOUT_MS = 95000;

/** Pause a campaign and wake the next eligible account in round_robin/sequential order. */
async function pauseCampaignAndWakeNext(accountId, campaigns, {
  breakNote,
  zaloKind = 'stopped',
  zaloNote,
  groupUrl,
  postedCount,
  totalJobs,
  tabIdToClose
} = {}) {
  const c = campaigns?.[accountId];
  if (!c) return;
  const closeId = tabIdToClose !== undefined ? tabIdToClose : (c.active?.tabId || null);
  if (closeId) closingTabIds.add(closeId);
  c.state = 'paused';
  c.active = null;
  if (breakNote) c.breakNote = breakNote;
  await saveCampaigns(campaigns);
  if (closeId) await safeRemoveFbTab(closeId);
  await wakeNextCoordinatorAccountAfterPause(accountId);

  sendFacebookZaloNotify({
    kind: zaloKind,
    accountName: c.accountName || accountId,
    accountType: c.accountType,
    groupUrl: groupUrl ?? c.jobs?.[c.index]?.url,
    note: zaloNote || breakNote || 'Chiến dịch đã tạm dừng và không thể tiếp tục.',
    postedCount: postedCount ?? c.postedCount ?? 0,
    totalJobs: totalJobs ?? c.jobs?.length ?? 0,
    currentIndex: (typeof c.index === 'number') ? c.index : 0
  }).catch(() => {});
}

/**
 * Mark the current active job as failed/skipped, clear c.active, and either pause + hand off
 * (when auto-skip is disabled, forced, or consecutive errors >= 5) or advance to the next turn.
 */
async function failOrSkipTurnOnError(accountId, {
  status = 'error',
  note = 'Lỗi xử lý bài đăng.',
  expectedToken = null,
  expectedTabId = null,
  forcePause = false,
  pauseWhenAutoSkipDisabled = true,
  breakNote = null,
  advanceIndex = true,
  zaloKind = 'stopped',
  zaloNote = null
} = {}) {
  const campaigns = await readCampaigns();
  const c = campaigns[accountId];
  if (!c || c.state !== 'running') return false;
  if (expectedToken && c.active?.token !== expectedToken) return false;
  if (expectedTabId && c.active?.tabId !== expectedTabId) return false;

  const activeTabId = c.active?.tabId || expectedTabId;
  if (activeTabId) closingTabIds.add(activeTabId);

  const jobIdx = typeof c.index === 'number' ? c.index : 0;
  const job = Array.isArray(c.jobs) ? c.jobs[jobIdx] : null;
  if (job) {
    job.status = status;
    job.note = note;
    job.doneAt = Date.now();
  }

  c.consecutiveErrors = (c.consecutiveErrors || 0) + 1;
  const hitErrorLimit = c.consecutiveErrors >= 5;
  const shouldPause = forcePause || hitErrorLimit || (pauseWhenAutoSkipDisabled && c.autoSkipOnError === false);

  c.active = null;
  if (advanceIndex && (hitErrorLimit || !shouldPause)) {
    c.index = jobIdx + 1;
  }

  if (shouldPause) {
    const resolvedBreakNote = hitErrorLimit && !forcePause
      ? '🛑 Đã tự động tạm dừng sau 5 lỗi liên tiếp để bảo vệ tài khoản Facebook.'
      : (breakNote || ('Tạm dừng do lỗi: ' + note));
    const resolvedZaloNote = hitErrorLimit && !forcePause
      ? 'Chiến dịch gặp 5 lỗi liên tiếp. Hệ thống đã tự động tạm dừng nick này và chuyển lượt sang nick tiếp theo.'
      : (zaloNote || (note + ' Chiến dịch đã tạm dừng.'));
    await pauseCampaignAndWakeNext(accountId, { ...campaigns, [accountId]: c }, {
      breakNote: resolvedBreakNote,
      zaloKind,
      zaloNote: resolvedZaloNote,
      groupUrl: job?.url,
      postedCount: c.postedCount || 0,
      totalJobs: c.jobs?.length || 0,
      tabIdToClose: activeTabId
    });
    return true;
  }

  await saveCampaigns({ ...campaigns, [accountId]: c });
  if (activeTabId) await safeRemoveFbTab(activeTabId);
  await advanceCampaign(accountId, { isError: true, note });
  return true;
}

/** Recover a campaign stuck in c.active beyond ACTIVE_JOB_TIMEOUT_MS without deadlocking on locked(). */
async function recoverStaleActiveCampaign(accountId, expectedToken = null) {
  const campaigns = await readCampaigns();
  const c = campaigns[accountId];
  if (!c || c.state !== 'running' || !c.active) return false;
  if (expectedToken && c.active.token !== expectedToken) return false;
  if (Date.now() - (c.active.since || 0) <= ACTIVE_JOB_TIMEOUT_MS) return false;

  return failOrSkipTurnOnError(accountId, {
    status: 'error',
    note: 'Quá thời gian xử lý lượt đăng. Tự động bỏ qua lượt này và chuyển sang lượt tiếp theo.',
    expectedToken: c.active.token,
    breakNote: '🛑 Tạm dừng sau khi quá nhiều lượt quá thời gian xử lý.'
  });
}

// ── Tick: advance one job for a given account ─────────────────────────────────
async function tick(accountId) {
  const campaigns = await readCampaigns();
  const c = campaigns[accountId];
  if (!c || c.state !== 'running') return;

  if (c.active) {
    // Check for timeout (ACTIVE_JOB_TIMEOUT_MS)
    if (Date.now() - (c.active.since || 0) > ACTIVE_JOB_TIMEOUT_MS) {
      await recoverStaleActiveCampaign(accountId, c.active.token);
    }
    return;
  }

  if (c.nextAt > Date.now()) return;

  await abortAutoFbNotifyScanIfRunning('Đang chạy chiến dịch Đăng bài Facebook');

  if (c.enableDailyLimit !== false) {
    const todayCount = await getDailyCount(accountId);
    const limit = c.dailyLimit || 20;
    if (todayCount >= limit) {
      await advanceCampaign(accountId, {
        hitDailyLimit: true,
        note: `🛑 Đã đăng ${todayCount}/${limit} bài hôm nay (Đạt giới hạn ngày). Tự động dừng để bảo vệ tài khoản.`
      });
      return;
    }
  }

  if (c.index >= c.jobs.length) {
    await advanceCampaign(accountId);
    return;
  }

  // ── Đảm bảo an toàn đa tài khoản (atomic): Không mở nhiều tab Facebook xung đột phiên cùng lúc ─
  const activeToken = crypto.randomUUID();
  const claimResult = await withGlobalTickClaim(async () => {
    const freshCampaigns = await readCampaigns();
    const freshC = freshCampaigns[accountId];
    if (!freshC || freshC.state !== 'running') return { status: 'abort' };
    if (freshC.active) return { status: 'abort' };
    if (freshC.nextAt > Date.now()) return { status: 'abort' };
    if (freshC.index >= freshC.jobs.length) return { status: 'abort' };

    if (fbLoginInProgressCount > 0 || activeSessionSwitchCount > 0 || fbNotifyScanRunning || fbNotifyScanStarting || warmupRunning) {
      return { status: 'defer', delayMs: 3000 };
    }

    const activeOthers = Object.entries(freshCampaigns).filter(([otherId, otherCamp]) =>
      otherId !== accountId && otherCamp.active && otherCamp.state === 'running'
    );
    if (activeOthers.length > 0) {
      let recoveredStaleOther = false;
      for (const [otherId, otherCamp] of activeOthers) {
        if (Date.now() - (otherCamp.active?.since || 0) > ACTIVE_JOB_TIMEOUT_MS) {
          if (await recoverStaleActiveCampaign(otherId, otherCamp.active?.token)) {
            recoveredStaleOther = true;
          }
        }
      }
      return { status: 'defer', delayMs: recoveredStaleOther ? 1500 : 3000 };
    }

    const job = freshC.jobs[freshC.index];
    job.status = 'working';
    job.startedAt = job.startedAt || Date.now();
    freshC.breakNote = null;
    freshC.active = { since: Date.now(), token: activeToken };
    await saveCampaigns({ ...freshCampaigns, [accountId]: freshC });
    return { status: 'claimed', job };
  });

  if (claimResult.status === 'abort') return;
  if (claimResult.status === 'defer') {
    await scheduleAccountTick(accountId, Date.now() + claimResult.delayMs);
    return;
  }

  const j = claimResult.job;
  try { chrome.alarms.create('tick_' + accountId, { when: Date.now() + ACTIVE_JOB_TIMEOUT_MS + 5000 }); } catch (_) {}

  try {
    // Chuẩn bị phiên Facebook cho tài khoản này (Tự động đăng xuất tài khoản cũ và đăng nhập/nạp cookies tài khoản này)
    let reusableLoginTabId = null;
    const acc = await prepareAccountSession(accountId, {
      onLoginTab: (tid) => { reusableLoginTabId = tid; }
    });

    const { warmupConfig: bgCfg = {} } = await chrome.storage.local.get('warmupConfig');
    const isBgPosting = bgCfg.backgroundMode !== false;

    // Tái sử dụng tab vừa đăng nhập (nếu có) hoặc mở tab Facebook chạy ngầm (active: false)
    let tab = null;
    let reusedExistingTab = false;
    if (reusableLoginTabId) {
      const existingLoginTab = await chrome.tabs.get(reusableLoginTabId).catch(() => null);
      if (existingLoginTab) {
        tab = await chrome.tabs.update(reusableLoginTabId, { url: j.url, active: !isBgPosting }).catch(() => null);
        if (tab) reusedExistingTab = true;
      }
    }
    if (!tab) {
      const { panelWindowId } = await chrome.storage.local.get('panelWindowId');
      const tabOpts = { url: j.url, active: !isBgPosting };
      if (panelWindowId) {
        try {
          const win = await chrome.windows.get(panelWindowId);
          if (win) tabOpts.windowId = panelWindowId;
        } catch (_) {}
      }
      tab = await chrome.tabs.create(tabOpts);
      if (!isBgPosting && tab?.windowId) {
        chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
      }
    }
    try {
      await chrome.tabs.update(tab.id, { autoDiscardable: false });
    } catch (_) {}

    const campaigns2 = await readCampaigns();
    const c2 = campaigns2[accountId];
    if (!c2 || c2.state !== 'running' || c2.active?.token !== activeToken) {
      if (tab?.id) await safeRemoveFbTab(tab.id);
      return;
    }
    c2.active.tabId = tab.id;
    await saveCampaigns({...campaigns2, [accountId]: c2});

    // Xác minh tab đã thật sự điều hướng vào Facebook/nhóm trước khi dispatch;
    // tránh dispatch sớm vào trang cũ (khi tái sử dụng tab đăng nhập) hoặc about:blank rồi bị reload xóa sạch content.js!
    const loaded = await chrome.tabs.get(tab.id).catch(() => null);
    const loadedUrl = String(loaded?.url || '');
    const isFbUrl = /^https?:\/\/(?:[^/]*\.)?(?:facebook|fb)\.com\//i.test(loadedUrl);
    const isReusedStillOnOldUrl = Boolean(
      reusedExistingTab && (
        !isFbUrl ||
        loadedUrl.includes('?_r=') ||
        !loadedUrl.includes('/groups/') ||
        /\/groups\/(?:feed|discover|joins)\b/i.test(loadedUrl)
      )
    );
    if (loaded?.status === 'complete' && isFbUrl && !isReusedStillOnOldUrl) {
      await dispatch(accountId, tab.id);
    } else {
      // Đặt cả alarm bền vững (chống MV3 sleep) lẫn timer 15s để đảm bảo tab không bao giờ bị bỏ quên chưa điền bài
      try { chrome.alarms.create('dispatch_guard_' + accountId, { when: Date.now() + 15000 }); } catch (_) {}
      setTimeout(async () => {
        try {
          await locked(accountId, () => ensureActiveTabDispatched(accountId, tab.id, { trigger: 'fallback_timer', expectedToken: activeToken }));
        } catch (_) {}
      }, 15000);
    }
  } catch (e) {
    const errMsg = e?.message || 'Lỗi mở tab Facebook.';
    const isAuthFailure = isAuthExpiredFailureNote(errMsg);
    if (isAuthFailure) {
      await flagAccountNeedsRelogin(accountId, errMsg).catch(() => {});
    }
    const isFatalAuth = isAuthFailure || /cookie|phiên|đăng nhập|hết hạn|không tìm thấy|unauthorized|2fa|checkpoint|proxy|407|err_too_many_retries/i.test(errMsg);
    await failOrSkipTurnOnError(accountId, {
      status: 'error',
      note: errMsg,
      expectedToken: activeToken,
      forcePause: isFatalAuth,
      advanceIndex: !isFatalAuth,
      breakNote: isAuthFailure
        ? `🔑 Tài khoản hết phiên đăng nhập (đã chuyển vào nhóm "${RELOGIN_ACCOUNT_GROUP}"): ${errMsg}`
        : ('Tạm dừng do lỗi: ' + (e.message || 'Lỗi mở tab/phiên Facebook.')),
      zaloNote: errMsg || 'Lỗi khởi tạo tab hoặc phiên Facebook. Chiến dịch đã tạm dừng.'
    });
  }
}

// ── Self-healing guard: đảm bảo tab Facebook đã mở luôn có content.js sống và chạy ──
async function ensureActiveTabDispatched(accountId, tabId, opts = {}) {
  const campaigns = await readCampaigns();
  const c = campaigns[accountId];
  if (!c || c.state !== 'running' || !c.active || c.active.tabId !== tabId) return false;
  if (opts.expectedToken && c.active.token !== opts.expectedToken) return false;

  const liveTab = await chrome.tabs.get(tabId).catch(() => null);
  if (!liveTab || !liveTab.url) {
    if (opts.trigger === 'fallback_timer' || opts.trigger === 'dispatch_guard') {
      await failOrSkipTurnOnError(accountId, {
        status: 'unknown',
        note: 'Tab Facebook không phản hồi hoặc đã bị đóng khi đang tải.',
        expectedToken: c.active.token,
        expectedTabId: tabId
      });
    }
    return false;
  }

  const isFbTab = /^https?:\/\/(?:[^/]*\.)?(?:facebook|fb)\.com\//i.test(String(liveTab.url || ''));
  if (!isFbTab) {
    // Tab vẫn đang ở about:blank hoặc trang trung gian trước khi vào Facebook -> chờ thêm rồi kiểm tra lại
    if (opts.trigger === 'fallback_timer' || opts.trigger === 'dispatch_guard') {
      const targetGroupUrl = c.jobs?.[c.index]?.url;
      if (targetGroupUrl && (c.active.redispatchCount || 0) < 2) {
        c.active.redispatchCount = (c.active.redispatchCount || 0) + 1;
        c.active.dispatched = false;
        await saveCampaigns({ ...campaigns, [accountId]: c });
        await chrome.tabs.update(tabId, { url: targetGroupUrl }).catch(() => {});
        try { chrome.alarms.create('dispatch_guard_' + accountId, { when: Date.now() + 15000 }); } catch (_) {}
      }
    }
    return false;
  }

  if (!c.active.dispatched) {
    await dispatch(accountId, tabId);
    return true;
  }

  // Nếu đã từng dispatch nhưng CHƯA bấm nút Đăng, kiểm tra xem content.js có bị Facebook reload/redirect xóa mất không
  if (c.active.postClicked) return false;
  if ((c.active.redispatchCount || 0) >= 3) return false;
  // Tránh probe trùng ngay trong lúc dispatch() đầu tiên đang ngủ 1.2s đợi SPA ổn định
  if (c.active.dispatchedAt && (Date.now() - c.active.dispatchedAt) < 4000 && opts.trigger !== 'onUpdated') {
    return false;
  }

  const probe = await chrome.tabs.sendMessage(tabId, {
    type: 'PING_JOB',
    token: c.active.token
  }).catch(() => null);
  if (probe && probe.ok && probe.running) {
    return false;
  }

  // content.js không còn sống trên tab (bị redirect/reload sau khi nạp) -> cấp token mới và nạp lại ngay!
  const freshToken = crypto.randomUUID();
  c.active.token = freshToken;
  c.active.dispatched = false;
  c.active.redispatchCount = (c.active.redispatchCount || 0) + 1;
  await saveCampaigns({ ...campaigns, [accountId]: c });
  await dispatch(accountId, tabId);
  return true;
}

// ── Dispatch content script to a tab ─────────────────────────────────────────
async function dispatch(accountId, tabId) {
  const campaigns = await readCampaigns();
  const c = campaigns[accountId];
  if (!c || c.state !== 'running' || c.active?.tabId !== tabId || c.active?.dispatched) return;

  const preTab = await chrome.tabs.get(tabId).catch(() => null);
  const preUrl = String(preTab?.url || '');
  if (!preTab || !/^https?:\/\/(?:[^/]*\.)?(?:facebook|fb)\.com\//i.test(preUrl)) {
    // Tuyệt đối không đốt cờ dispatched=true trên about:blank hoặc trang chưa vào Facebook
    return;
  }

  c.active.dispatched = true;
  c.active.dispatchedAt = Date.now();
  await saveCampaigns({...campaigns, [accountId]: c});

  try {
    const accounts = await readAccounts();
    const acc = accounts.find(a => a.id === accountId);
    const targetUrl = c.jobs?.[c.index]?.url || '';
    if (typeof logRemoteStep === 'function') {
      logRemoteStep(`[${acc?.name || 'Tài khoản'}] Mở nhóm Facebook và bắt đầu điền bài: ${targetUrl}`, 'info').catch(() => {});
    }

    // 1. Tiêm script cấu hình MAIN WORLD để Facebook không bị đóng băng/hạn chế khi Chrome minimize hoặc chạy nền
    try {
      await chrome.scripting.executeScript({
        target: {tabId},
        world: 'MAIN',
        func: () => {
          try {
            // Giữ trạng thái trang luôn là visible & focused cho React Scheduler và Lexical
            Object.defineProperty(document, 'visibilityState', { get: () => 'visible', configurable: true });
            Object.defineProperty(document, 'hidden', { get: () => false, configurable: true });
            document.hasFocus = () => true;
            window.hasFocus = () => true;

            // Ngăn sự kiện ẩn trang / mất focus báo động cho Facebook
            const stopEvt = e => {
              if (e) {
                try { e.stopImmediatePropagation(); } catch (_) {}
              }
            };
            window.addEventListener('visibilitychange', stopEvt, true);
            document.addEventListener('visibilitychange', stopEvt, true);
            window.addEventListener('blur', stopEvt, true);

            // Polyfill requestAnimationFrame: Khi Chrome bị minimize trên Windows, rAF gốc bị dừng (0 FPS).
            // Timer dự phòng 30ms đảm bảo React concurrent scheduler và các cập nhật state vẫn chạy bình thường.
            const origRAF = window.requestAnimationFrame ? window.requestAnimationFrame.bind(window) : null;
            window.requestAnimationFrame = function(cb) {
              let executed = false;
              const timer = setTimeout(() => {
                if (!executed) {
                  executed = true;
                  try { cb(performance.now()); } catch (_) {}
                }
              }, 30);
              if (origRAF) {
                try {
                  return origRAF(ts => {
                    if (!executed) {
                      executed = true;
                      clearTimeout(timer);
                      try { cb(ts); } catch (_) {}
                    }
                  });
                } catch (_) {}
              }
              return timer;
            };

            // Hook fetch & XMLHttpRequest để bắt trực tiếp permalink từ GraphQL mutation tạo bài viết của Facebook
            (function() {
              if (window.__ntd_graphql_hooked) return;
              window.__ntd_graphql_hooked = true;

              const RATE_LIMIT_CODES = new Set([368, 1376025, 1376021, 1675004, 1404078, 1404102, 2069019, 2069032]);
              const RATE_LIMIT_MSG_RE = /(we limit how often|limit how often|protect the community from spam|we restrict how often|to prevent misuse|temporarily blocked|temporarily restricted|you can.?t use this feature|you cannot use this feature|you can.?t post right now|you cannot post right now|action blocked|this action was blocked|going too fast|too many requests|slow down|try again later|giới hạn tần suất|hạn chế tần suất|bảo vệ cộng đồng khỏi thư rác|ngăn chặn hành vi lạm dụng|tạm thời bị chặn|bị chặn tạm thời|tạm thời bị hạn chế|tài khoản(?: của bạn)?(?: hiện| đang)? bị hạn chế|không thể (?:dùng|sử dụng) tính năng này|không thể đăng(?: bài)?(?: ngay)? lúc này|hành động(?: này)?(?: đã)? bị chặn|thao tác quá nhanh|quá nhiều yêu cầu|thử lại sau)/i;

              function checkGraphQLForPostCreated(txt, reqBody, reqUrl) {
                if (!txt || typeof txt !== 'string') return;
                try {
                  const isCreateReq = (reqBody && /CometGroupPostCreateMutation|CometGroupPendingPostCreateMutation|ComposerStoryCreateMutation|group_post_create|pending_post_create|CreateGroupPost/i.test(reqBody)) ||
                                      (reqUrl && /CometGroupPostCreateMutation|CometGroupPendingPostCreateMutation|ComposerStoryCreateMutation/i.test(reqUrl));
                  const isCreateRes = /"group_post_create"|"pending_post_create"|"CometGroupPostCreateMutation"/i.test(txt);

                  const unescaped = txt.replace(/\\u00253A/g, ':').replace(/\\u00252F/g, '/').replace(/\\u002F/g, '/').replace(/\\\//g, '/');

                  if (isCreateReq || isCreateRes || /"errors"\s*:|error_code|errorCode|errorSummary|errorDescription/i.test(unescaped)) {
                    const codeMatch = unescaped.match(/"(?:code|error_code|errorCode)"\s*:\s*(\d+)/);
                    const errCode = codeMatch ? Number(codeMatch[1]) : 0;
                    const summaryMatch = unescaped.match(/"(?:description|errorDescription|summary|errorSummary|message)"\s*:\s*"([^"]{3,400})"/i);
                    const errText = summaryMatch ? summaryMatch[1] : '';
                    const hasErrorEnvelope = /"errors"\s*:\s*\[/i.test(unescaped) || errCode > 0;
                    if (hasErrorEnvelope && (RATE_LIMIT_CODES.has(errCode) || ((isCreateReq || isCreateRes) && RATE_LIMIT_MSG_RE.test(unescaped)))) {
                      const reasonMsg = errText || ('Facebook GraphQL từ chối đăng bài (Spam Rate Limit' + (errCode ? ', mã ' + errCode : '') + ').');
                      try {
                        document.documentElement.dataset.ntdCapturedPostError = reasonMsg;
                        document.documentElement.dataset.ntdCapturedPostErrorCode = errCode ? String(errCode) : '';
                      } catch (_) {}
                      window.dispatchEvent(new CustomEvent('__ntd_fb_post_error', {
                        detail: { message: reasonMsg, code: errCode || null, rateLimited: true }
                      }));
                      return;
                    }
                  }

                  if (!isCreateReq && !isCreateRes) return;
                  let full = '';
                  let isPending = /pending approval|chờ phê duyệt|chờ duyệt|"pending_post_create"|"pending_post"/i.test(unescaped);

                  const storyMatch = unescaped.match(/"(?:story|pending_post|post)":\s*\{[^}]*?"url":\s*"([^"]+)"/i) ||
                                     unescaped.match(/"group_post_create"[^}]+?"url":\s*"([^"]+)"/i) ||
                                     unescaped.match(/"url"\s*:\s*"(https?:\/\/[a-z0-9.]*facebook\.com\/groups\/[^"]+\/(?:posts|permalink|pending_posts)\/[^"]+)"/i);

                  if (storyMatch && storyMatch[1]) {
                    full = storyMatch[1];
                  } else {
                    const m = unescaped.match(/(https?:\/\/[a-z0-9.]*facebook\.com)?(\/groups\/[^/"'\s<>]+\/(?:posts|permalink|pending_posts)\/[a-zA-Z0-9_.-]+)/i);
                    if (m && m[2]) full = m[2];
                  }

                  if (full) {
                    if (!full.startsWith('http')) full = 'https://www.facebook.com' + full;
                    if (!full.endsWith('/')) full += '/';
                    if (full.includes('/pending_posts/')) isPending = true;

                    try {
                      document.documentElement.dataset.ntdCapturedPostUrl = full;
                      document.documentElement.dataset.ntdCapturedIsPending = isPending ? 'true' : 'false';
                    } catch (_) {}

                    window.dispatchEvent(new CustomEvent('__ntd_fb_post_created', {
                      detail: { url: full, isPending: isPending }
                    }));
                  }
                } catch (_) {}
              }

              if (typeof window.fetch === 'function') {
                const origFetch = window.fetch;
                window.fetch = async function(...args) {
                  const res = await origFetch.apply(this, args);
                  try {
                    const url = (args[0] && typeof args[0] === 'string') ? args[0] : (args[0]?.url || '');
                    if (url.includes('/api/graphql/') || url.includes('/graphql')) {
                      let reqBody = '';
                      if (args[1] && args[1].body) {
                        const b = args[1].body;
                        if (typeof b === 'string') {
                          reqBody = b;
                        } else if (b instanceof FormData) {
                          try { reqBody = b.get('fb_api_req_friendly_name') || ''; } catch (_) {}
                        } else if (b instanceof URLSearchParams) {
                          reqBody = b.toString();
                        }
                      }
                      res.clone().text().then(txt => checkGraphQLForPostCreated(txt, reqBody, url)).catch(() => {});
                    }
                  } catch (_) {}
                  return res;
                };
              }

              if (typeof window.XMLHttpRequest === 'function') {
                const origOpen = XMLHttpRequest.prototype.open;
                const origSend = XMLHttpRequest.prototype.send;
                XMLHttpRequest.prototype.open = function(method, url) {
                  this.__ntd_url = url;
                  return origOpen.apply(this, arguments);
                };
                XMLHttpRequest.prototype.send = function(body) {
                  const reqBody = (body && typeof body === 'string') ? body : '';
                  this.addEventListener('load', function() {
                    try {
                      if (this.__ntd_url && (this.__ntd_url.includes('/api/graphql/') || this.__ntd_url.includes('/graphql'))) {
                        checkGraphQLForPostCreated(this.responseText, reqBody, this.__ntd_url);
                      }
                    } catch (_) {}
                  });
                  return origSend.apply(this, arguments);
                };
              }
            })();
          } catch (_) {}
        }
      });
    } catch (_) {}

    let parentAcc = null;
    if (acc?.type === 'fanpage') {
      parentAcc = accounts.find(a => a.id === acc.parentAccountId) || accounts.find(a => a.type !== 'fanpage');
    }

    // 2. Chờ 1200ms để Facebook SPA ổn định routing / redirects
    await new Promise(r => setTimeout(r, 1200));

    // Xác minh chiến dịch vẫn đang chạy và đúng token sau khi chờ 1.2s
    const freshCamp = (await readCampaigns())[accountId];
    if (!freshCamp || freshCamp.state !== 'running' || freshCamp.active?.token !== c.active.token) {
      return;
    }

    // Đảm bảo tab vẫn còn tồn tại trước khi tiêm script
    const currentTab = await chrome.tabs.get(tabId).catch(() => null);
    if (!currentTab || !currentTab.url) {
      await failOrSkipTurnOnError(accountId, {
        status: 'unknown',
        note: 'Tab Facebook không còn tồn tại trước khi điền bài. Tự động bỏ qua lượt này.',
        expectedToken: c.active.token,
        expectedTabId: tabId
      });
      return;
    }

    // Chạy content script xử lý tự động đăng bài
    await chrome.scripting.executeScript({target: {tabId}, files: ['content.js']});

    // Lấy ảnh đính kèm: CHỈ nạp từ campaignPictures nếu bài viết THỰC SỰ có đính kèm ảnh (c.picture không null)
    // Và nếu bài viết có áp dụng nền màu Facebook (c.background) thì TUYỆT ĐỐI không đính kèm ảnh
    let jobPicture = null;
    if (c.picture && (!c.background || c.background === 'none')) {
      if (c.picture.data) {
        jobPicture = c.picture;
      } else if (c.postIndex !== undefined) {
        try {
          const { campaignPictures = {} } = await chrome.storage.local.get('campaignPictures');
          if (campaignPictures && campaignPictures[c.postIndex]) {
            jobPicture = campaignPictures[c.postIndex];
          }
        } catch (_) {}
      }
    }

    const parsedAccCookies = acc?.cookies ? sanitizeFacebookCookieObj(parseUniversalCookies(acc.cookies)) : {};
    const resolvedAccountFbId = acc?.fbId || parsedAccCookies['c_user'] || null;
    const nonGroupSlugs = new Set(['feed', 'discover', 'joins', 'create', 'search', 'notifications', 'marketplace', 'categories', 'your_groups', 'manage', 'browse']);
    const tabGroupSlugMatch = String(currentTab.url || '').match(/\/groups\/([^/?#]+)/i);
    const resolvedGroupUrl = (tabGroupSlugMatch && tabGroupSlugMatch[1] && !nonGroupSlugs.has(tabGroupSlugMatch[1].toLowerCase()))
      ? currentTab.url
      : null;

    const jobPayload = {
      type: 'RUN',
      job: {
        id: c.id,
        accountId,
        accountName: acc?.name || '',
        accountType: acc?.type || 'personal',
        pageId: acc?.pageId || null,
        accountFbId: resolvedAccountFbId,
        accountEmail: acc?.email || acc?.fbId || parentAcc?.email || parentAcc?.fbId || '',
        accountPassword: acc?.password || parentAcc?.password || '',
        twoFactor: acc?.twoFactor || parentAcc?.twoFactor || null,
        token: c.active.token,
        url: c.jobs[c.index].url,
        resolvedGroupUrl,
        text: c.text,
        picture: jobPicture,
        background: c.background || null,
        postLinkMode: !!c.postLinkMode,
        mode: c.mode,
        randomTag: c.randomTag,
        humanBehavior: c.humanBehavior,
        autoJoinGroup: shouldAllowAutoJoinOnJob(c),
      }
    };

    let ackReceived = false;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const resp = await chrome.tabs.sendMessage(tabId, jobPayload);
        if (resp && resp.ok) {
          ackReceived = true;
          break;
        }
      } catch (err) {
        const liveTab = await chrome.tabs.get(tabId).catch(() => null);
        if (!liveTab) break;
        await new Promise(r => setTimeout(r, 1500));
        await chrome.scripting.executeScript({target: {tabId}, files: ['content.js']}).catch(() => {});
      }
    }

    if (!ackReceived) {
      await failOrSkipTurnOnError(accountId, {
        status: 'unknown',
        note: 'Không nhận được phản hồi từ tab Facebook sau 3 lần thử.',
        expectedToken: c.active.token,
        breakNote: 'Tạm dừng: Không nhận được phản hồi từ tab Facebook sau 3 lần thử.',
        zaloNote: 'Không nhận được phản hồi từ tab Facebook sau 3 lần thử. Chiến dịch đã tạm dừng.'
      });
    }
  } catch (e) {
    await failOrSkipTurnOnError(accountId, {
      status: 'error',
      note: e.message || 'Lỗi nạp script đăng bài.',
      expectedToken: c.active.token,
      breakNote: 'Tạm dừng: ' + (e.message || 'Lỗi nạp script đăng bài.'),
      zaloNote: (e.message || 'Lỗi nạp script đăng bài.') + ' Chiến dịch đã tạm dừng.'
    });
  }
}

// ── Power keep-awake helper (ngăn máy tính / Chrome ngủ đông khi đang đăng bài) ──
function updateKeepAwake(hasActiveCampaigns) {
  if (chrome.power) {
    try {
      if (hasActiveCampaigns) {
        chrome.power.requestKeepAwake('system');
      } else {
        chrome.power.releaseKeepAwake();
      }
    } catch (_) {}
  }
}

// ── Accurate Alarm Scheduler: Đảm bảo tự động chạy ngầm ngay cả khi Chrome tắt SW ─
async function scheduleAccountTick(accountId, whenTimestamp) {
  const now = Date.now();
  const delayMs = Math.max(0, whenTimestamp - now);
  const alarmName = 'tick_' + accountId;

  try { await chrome.alarms.clear(alarmName); } catch (_) {}

  if (delayMs < 60000) {
    setTimeout(() => locked(accountId, () => tick(accountId)), Math.max(50, delayMs));
  }

  // Tạo alarm chính xác đánh thức Service Worker bất cứ lúc nào
  const targetTime = Math.max(now + 1000, whenTimestamp);
  await chrome.alarms.create(alarmName, { when: targetTime });

  // Duy trì alarm nhịp tim 1 phút làm mạng lưới an toàn
  await chrome.alarms.create('queue', { periodInMinutes: 1 });
  updateKeepAwake(true);
}

// ── Google Maps Scraper (Rin-Maps) Integration ──────────────────────────────
let mapsSerial = Promise.resolve(), mapsPowerTab = null;
chrome.tabs.onRemoved.addListener(id => {
  if (id === mapsPowerTab) {
    try { chrome.power?.releaseKeepAwake?.(); } catch (_) {}
    mapsPowerTab = null;
  }
});

function lockedMaps(fn) {
  const r = mapsSerial.then(fn);
  mapsSerial = r.catch(() => {});
  return r;
}

async function mapsZaloApi(token, method, body) {
  if (!token || /[\s/?#]/.test(token)) throw Error('Bot Token trống hoặc sai định dạng.');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    const r = await fetch('https://bot-api.zaloplatforms.com/bot' + token + '/' + method, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: controller.signal
    });
    let d;
    try {
      d = await r.json();
    } catch {
      throw Error('Zalo không trả JSON (HTTP ' + r.status + ').');
    }
    if (!r.ok || d.ok !== true) {
      throw Error('Zalo từ chối (HTTP ' + r.status + '): ' + String(d.description || d.message || d.error_code || 'Kiểm tra Token, quyền gửi và hạn mức.').replaceAll(token, '[ẩn]').slice(0, 240));
    }
    return d.result;
  } catch (e) {
    if (e.name === 'AbortError') throw Error('Kết nối Zalo quá thời gian.');
    if (e instanceof TypeError) {
      if (isWebEmbeddedWorker) {
        throw Error('Không kết nối được Bot Zalo trực tiếp từ trang Web (chặn CORS). Vui lòng bật hoặc tải lại Extension NTD Agency trên Chrome.');
      }
      throw Error('Không kết nối được Zalo. Kiểm tra mạng hoặc cấu hình Proxy.');
    }
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

async function flushMapsQueue() {
  const s = await chrome.storage.local.get(['rinZalo', 'rinQueue']);
  const c = s.rinZalo, q = s.rinQueue || [];
  if (!c?.enabled || !c.token || !c.chat || !q.length) return;
  while (q.length) {
    const e = q[0];
    try {
      await mapsZaloApi(c.token, 'sendMessage', { chat_id: c.chat, text: e.text });
      q.shift();
      await chrome.storage.local.set({ rinQueue: q, rinDelivery: { at: Date.now(), ok: true, message: 'Zalo đã nhận yêu cầu gửi tin.' } });
    } catch (err) {
      e.attempts = (e.attempts || 0) + 1;
      await chrome.storage.local.set({ rinQueue: q, rinDelivery: { at: Date.now(), ok: false, message: err.message } });
      break;
    }
  }
}

async function sendZaloNotification(text) {
  return lockedMaps(async () => {
    try {
      const { rinZalo: c, rinQueue: q = [] } = await chrome.storage.local.get(['rinZalo', 'rinQueue']);
      if (!c?.enabled || !c.token || !c.chat) return { ok: true, disabled: true };
      
      const id = crypto.randomUUID();
      q.push({ id, text: String(text).slice(0, 2000), attempts: 0 });
      await chrome.storage.local.set({ rinQueue: q });
      await flushMapsQueue();
      return { ok: true };
    } catch (e) {
      console.warn('[ZaloNotify] Lỗi xếp hàng Zalo:', e);
      return { ok: false, error: e.message };
    }
  });
}

async function sendFacebookZaloNotify({ kind, accountName, accountType, postedCount = 0, totalJobs = 0, currentIndex = null, groupUrl = '', postUrl = '', note = '', reason = '' }) {
  try {
    const { rinZalo: c = {} } = await chrome.storage.local.get('rinZalo');
    if (!c?.enabled || !c.token || !c.chat) return { ok: true, disabled: true };

    const isStopped = kind === 'stopped' || kind === 'stop';
    const isErrorOrBlocked = kind === 'blocked' || kind === 'error';
    const isDoneOrLimit = kind === 'done' || kind === 'daily_limit';

    if (isStopped && c.notifyFbStopped === false) return { ok: true, muted: true };
    if (isErrorOrBlocked && c.notifyFbError === false) return { ok: true, muted: true };
    if (isDoneOrLimit && c.notifyFbDone === false) return { ok: true, muted: true };

    const titleMap = {
      done: '🎉 HOÀN TẤT CHIẾN DỊCH ĐĂNG BÀI',
      daily_limit: '🛑 ĐẠT GIỚI HẠN BÀI ĐĂNG HÔM NAY',
      blocked: '🛑 CẢNH BÁO FACEBOOK HẠN CHẾ / SPAM',
      error: '⚠️ LỖI ĐĂNG BÀI FACEBOOK',
      stopped: '🛑 CHIẾN DỊCH ĐĂNG BÀI BỊ DỪNG / KHÔNG THỂ TIẾP TỤC',
      stop: '⏸ CHIẾN DỊCH ĐĂNG BÀI ĐÃ TẠM DỪNG'
    };
    const title = titleMap[kind] || 'THÔNG BÁO ĐĂNG BÀI FACEBOOK';

    const typeDesc = accountType === 'fanpage' ? 'Fanpage Pro5' : 'Trang cá nhân';
    const lines = [
      'NTD AGENCY — ' + title,
      '👤 Tài khoản: ' + (accountName || 'Facebook Account') + ` (${typeDesc})`
    ];

    if (isStopped) {
      const groupNum = (typeof currentIndex === 'number' && currentIndex >= 0)
        ? (currentIndex + 1)
        : (postedCount > 0 ? (postedCount + 1) : 1);
      const remainingCount = Math.max(0, totalJobs - postedCount);
      lines.push(`📍 Vị trí bị dừng: Nhóm thứ ${groupNum}/${totalJobs || '?'}`);
      if (groupUrl) {
        lines.push('🔗 Link nhóm đang dừng: ' + String(groupUrl).slice(0, 300));
      }
      lines.push(`📊 Đã đăng thành công: ${postedCount}/${totalJobs || '?'} nhóm`);
      if (remainingCount > 0) {
        lines.push(`⏳ Còn lại chưa đăng: ${remainingCount} nhóm`);
      }
    } else {
      lines.push('📊 Tiến độ: ' + postedCount + '/' + totalJobs + ' nhóm thành công');
      if (postUrl) {
        lines.push('🔗 Bài viết đã đăng: ' + String(postUrl).slice(0, 300));
      }
      if (groupUrl) {
        lines.push('🔗 Nhóm: ' + String(groupUrl).slice(0, 300));
      }
    }

    if (note || reason) {
      const detail = String(note || reason).trim();
      lines.push('⚠️ Lý do dừng: ' + detail.slice(0, 400));
    }

    lines.push('⏰ Thời gian: ' + new Date().toLocaleString('vi-VN'));

    if (isStopped) {
      lines.push('💡 Hướng dẫn: Mở tiện ích NTD Agency kiểm tra tài khoản, rồi bấm "Tiếp tục" hoặc "Bắt đầu lại" để đăng các nhóm còn lại.');
    } else if (kind === 'done') {
      lines.push('📝 Tất cả nhóm trong danh sách đã hoàn thành. Mở tiện ích NTD Agency để kiểm tra kết quả.');
    } else if (kind === 'daily_limit') {
      lines.push('📝 Đã đạt giới hạn bài đăng hôm nay. Tự động dừng chiến dịch để bảo vệ an toàn cho nick.');
    } else if (kind === 'blocked') {
      lines.push('📝 Facebook có dấu hiệu hạn chế hoặc nghi vấn thao tác nhanh. Hãy kiểm tra lại tài khoản.');
    } else if (kind === 'error') {
      lines.push('📝 Đã xảy ra sự cố trong quá trình đăng bài. Mở tiện ích để kiểm tra chi tiết.');
    }

    const text = lines.join('\n');
    return await sendZaloNotification(text);
  } catch (err) {
    console.warn('[ZaloFBNotify] Lỗi gửi thông báo Facebook:', err);
    return { ok: false, error: err.message };
  }
}

async function sendFacebookInteractionsZaloNotify(items = []) {
  try {
    const list = Array.isArray(items) ? items.filter(Boolean) : [];
    if (!list.length) return { ok: true, empty: true };
    const { rinZalo: c = {} } = await chrome.storage.local.get('rinZalo');
    if (!c?.enabled || !c.token || !c.chat) return { ok: true, disabled: true };
    if (c.notifyFbInteractions === false) return { ok: true, muted: true };
    const msgText = formatInteractionZaloMessage(list);
    if (!msgText) return { ok: true, empty: true };
    await sendZaloNotification(msgText);
    return { ok: true, sent: list.length };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

const FB_NOTIFY_TRACKED_TABS_KEY = 'fbNotifyScanTrackedTabIds';
let fbNotifyScanRunning = false;
let fbNotifyScanStarting = false;
let fbNotifyScanStop = false;
let fbNotifyScanTabId = null;
let fbNotifyScanIsAuto = false;
let fbNotifyScanRunId = 0;
let fbNotifyScanActiveRunPromise = null;
let fbNotifyScanAbortedForPreemption = false;
let fbNotifyScanKeepAliveTimer = null;
const fbNotifyScanActiveTabIds = new Set();
let fbNotifyAutoScanPrevLastRunAt = null;
let fbNotifyAutoScanChecking = false;
let fbLoginInProgressCount = 0;
let fbNotifyScanStatus = { running: false, isAuto: false, currentIndex: 0, totalAccounts: 0, currentAccountName: '', foundCount: 0, skippedCount: 0, lastScanAt: 0, error: null };

function startFbNotifyKeepAlive() {
  if (globalThis.__NTD_TEST_ENV__ || isWebEmbeddedWorker) return;
  if (fbNotifyScanKeepAliveTimer) return;
  fbNotifyScanKeepAliveTimer = setInterval(() => {
    if (!fbNotifyScanRunning) {
      stopFbNotifyKeepAlive();
      return;
    }
    try { chrome.runtime?.getPlatformInfo?.(() => {}); } catch (_) {}
    chrome.storage?.local?.set?.({ fbNotifyScanHeartbeat: Date.now() }).catch(() => {});
  }, 20000);
}

function stopFbNotifyKeepAlive() {
  if (fbNotifyScanKeepAliveTimer) {
    clearInterval(fbNotifyScanKeepAliveTimer);
    fbNotifyScanKeepAliveTimer = null;
  }
}

async function readPersistedFbNotifyTabIds() {
  try {
    const st = await chrome.storage?.local?.get?.(FB_NOTIFY_TRACKED_TABS_KEY).catch(() => ({}));
    return Array.isArray(st?.[FB_NOTIFY_TRACKED_TABS_KEY])
      ? st[FB_NOTIFY_TRACKED_TABS_KEY].filter(id => typeof id === 'number' && id > 0)
      : [];
  } catch (_) {
    return [];
  }
}

async function persistFbNotifyScanTabIds() {
  try {
    const ids = Array.from(fbNotifyScanActiveTabIds).filter(id => typeof id === 'number' && id > 0);
    await chrome.storage?.local?.set?.({ [FB_NOTIFY_TRACKED_TABS_KEY]: ids }).catch(() => {});
  } catch (_) {}
}

async function registerFbNotifyScanTab(tabId, { isPrimary = true } = {}) {
  if (typeof tabId !== 'number' || tabId <= 0) return;
  if (isPrimary) fbNotifyScanTabId = tabId;
  fbNotifyScanActiveTabIds.add(tabId);
  await persistFbNotifyScanTabIds();
}

async function closeFbNotifyScanTabs(extraTabId = null, { preScanTabIds = null } = {}) {
  const ids = new Set();
  if (Array.isArray(extraTabId)) {
    for (const id of extraTabId) if (typeof id === 'number' && id > 0) ids.add(id);
  } else if (typeof extraTabId === 'number' && extraTabId > 0) {
    ids.add(extraTabId);
  }
  if (typeof fbNotifyScanTabId === 'number' && fbNotifyScanTabId > 0) ids.add(fbNotifyScanTabId);
  for (const id of fbNotifyScanActiveTabIds) {
    if (typeof id === 'number' && id > 0) ids.add(id);
  }
  const persistedIds = await readPersistedFbNotifyTabIds();
  for (const id of persistedIds) ids.add(id);

  // Bắt thêm tab con (popup / _blank) mở từ tab quét và các tab Facebook chạy ngầm phát sinh mới trong phiên quét
  try {
    const allTabs = await chrome.tabs?.query?.({}).catch(() => []);
    if (Array.isArray(allTabs) && allTabs.length > 0) {
      let protectedIds = null;
      if (preScanTabIds instanceof Set) {
        protectedIds = new Set(preScanTabIds);
        if (typeof warmupCurrentTabId === 'number') protectedIds.add(warmupCurrentTabId);
        if (typeof postCommentCurrentTabId === 'number') protectedIds.add(postCommentCurrentTabId);
        if (typeof groupSearchCurrentTabId === 'number') protectedIds.add(groupSearchCurrentTabId);
        if (typeof fbGroupScanTabId === 'number') protectedIds.add(fbGroupScanTabId);
        try {
          const camps = await readCampaigns().catch(() => ({}));
          for (const c of Object.values(camps || {})) {
            if (c?.active?.tabId) protectedIds.add(c.active.tabId);
          }
        } catch (_) {}
      }

      let addedChild = true;
      while (addedChild) {
        addedChild = false;
        for (const t of allTabs) {
          if (!t?.id || ids.has(t.id)) continue;
          if (t.openerTabId && ids.has(t.openerTabId)) {
            ids.add(t.id);
            addedChild = true;
          }
        }
      }

      if (protectedIds) {
        for (const t of allTabs) {
          if (!t?.id || ids.has(t.id) || protectedIds.has(t.id)) continue;
          const u = String(t.url || t.pendingUrl || '');
          const isFbUrl = /^https?:\/\/(?:[a-z0-9-]+\.)?(?:facebook\.com|fb\.com)\//i.test(u);
          if (isFbUrl && !t.active) {
            ids.add(t.id);
          }
        }
      }
    }
  } catch (_) {}

  const failedIds = new Set();
  for (const id of ids) {
    const closed = await safeRemoveFbTab(id);
    if (!closed) failedIds.add(id);
  }

  fbNotifyScanActiveTabIds.clear();
  for (const id of failedIds) fbNotifyScanActiveTabIds.add(id);
  fbNotifyScanTabId = (fbNotifyScanTabId && failedIds.has(fbNotifyScanTabId)) ? fbNotifyScanTabId : null;
  await persistFbNotifyScanTabIds();
}

// Tự động ghi nhận các tab con mở ra từ tab đang quét thông báo để đóng sạch cùng lúc
if (typeof chrome !== 'undefined' && chrome.tabs?.onCreated?.addListener) {
  chrome.tabs.onCreated.addListener((tab) => {
    if (!tab?.id) return;
    if (!(fbNotifyScanRunning || fbNotifyScanStarting)) return;
    if (tab.openerTabId && (tab.openerTabId === fbNotifyScanTabId || fbNotifyScanActiveTabIds.has(tab.openerTabId))) {
      fbNotifyScanActiveTabIds.add(tab.id);
      persistFbNotifyScanTabIds().catch(() => {});
    }
  });
}

// Reset trạng thái quét kẹt & đóng sạch mọi tab quét bị bỏ sót nếu Service Worker từng bị reload/tắt ngang giữa phiên
if (typeof chrome !== 'undefined' && chrome.storage?.local?.get && !globalThis.__NTD_TEST_ENV__) {
  chrome.storage.local.get(['fbNotifyScanStatus', FB_NOTIFY_TRACKED_TABS_KEY]).then(async st => {
    if (st?.fbNotifyScanStatus?.running) {
      fbNotifyScanStatus = { ...st.fbNotifyScanStatus, running: false };
      await chrome.storage.local.set({ fbNotifyScanStatus }).catch(() => {});
    }
    const staleTabs = Array.isArray(st?.[FB_NOTIFY_TRACKED_TABS_KEY]) ? st[FB_NOTIFY_TRACKED_TABS_KEY] : [];
    if (staleTabs.length > 0) {
      await closeFbNotifyScanTabs();
    }
  }).catch(() => {});
}

function broadcastFbNotifyEvent(payload) {
  if (isWebEmbeddedWorker) return;
  try {
    if (chrome.tabs?.query) {
      chrome.tabs.query({}, tabs => {
        if (!Array.isArray(tabs)) return;
        for (const t of tabs) {
          if (t?.id && t.url && (t.url.includes('vercel.app') || t.url.includes('github.io') || t.url.includes('localhost') || t.url.includes('127.0.0.1') || t.url.startsWith('chrome-extension://'))) {
            chrome.tabs.sendMessage(t.id, payload).catch(() => {});
          }
        }
      });
    }
  } catch (_) {}
  try { chrome.runtime.sendMessage(payload).catch(() => {}); } catch (_) {}
}

async function resolveAccountPinAlerts(accountId) {
  if (!accountId) return;
  const { fbNotifications: existing = [] } = await chrome.storage.local.get('fbNotifications');
  if (!Array.isArray(existing) || !existing.length) return;
  let changed = false;
  const next = existing.map(item => {
    if (item && item.type === 'pin' && item.accountId === accountId && item.status !== 'handled') {
      changed = true;
      return { ...item, status: 'handled', updatedAt: Date.now() };
    }
    return item;
  });
  if (!changed) return;
  await chrome.storage.local.set({ fbNotifications: next });
  broadcastFbNotifyEvent({
    type: 'FB_NOTIFICATIONS_UPDATED',
    fbNotifications: next,
    newlyAddedCount: 0
  });
}

async function resolveWorkerNotificationOwner() {
  let username = await resolveActiveSyncUsername().catch(() => '');
  if (!username) {
    try {
      const st = await chrome.storage.local.get(['license', 'ntd_license']);
      username = normalizeNotificationOwner(st?.license?.username || st?.ntd_license?.username || '');
    } catch (_) {}
  }
  return normalizeNotificationOwner(username);
}

async function recordAccountPostedPostUrl(accountId, postUrl, meta = {}) {
  if (!accountId || !postUrl) return;
  const postId = extractPostIdentityFromUrl(postUrl);
  if (!postId) return;
  const cleanSnippet = String(meta?.postSnippet || '').replace(/\s+/g, ' ').trim().slice(0, 220);
  const cleanGroupUrl = String(meta?.groupUrl || '').trim().slice(0, 260);
  const cleanGroupName = String(meta?.groupName || '').replace(/\s+/g, ' ').trim().slice(0, 120);
  try {
    const { postedPostRecords = [] } = await chrome.storage.local.get('postedPostRecords');
    const list = Array.isArray(postedPostRecords) ? [...postedPostRecords] : [];
    const idx = list.findIndex(r => r && r.accountId === accountId && r.postId === postId);
    if (idx === -1) {
      list.push({
        accountId,
        postId,
        postUrl: String(postUrl).slice(0, 300),
        groupUrl: cleanGroupUrl,
        groupName: cleanGroupName,
        postSnippet: cleanSnippet,
        at: Date.now()
      });
      await chrome.storage.local.set({ postedPostRecords: list.slice(-2000) });
    } else if ((cleanSnippet && !list[idx].postSnippet) || (cleanGroupName && !list[idx].groupName) || (cleanGroupUrl && !list[idx].groupUrl)) {
      list[idx] = {
        ...list[idx],
        postSnippet: list[idx].postSnippet || cleanSnippet,
        groupUrl: list[idx].groupUrl || cleanGroupUrl,
        groupName: list[idx].groupName || cleanGroupName
      };
      await chrome.storage.local.set({ postedPostRecords: list.slice(-2000) });
    }
  } catch (_) {}
}

async function getTrackedPostMetaByAccount(accountId = '') {
  const byPostId = new Map();
  try {
    const { postedPostRecords = [], campaigns = {} } = await chrome.storage.local.get(['postedPostRecords', 'campaigns']);
    if (Array.isArray(postedPostRecords)) {
      for (const r of postedPostRecords) {
        if (!r || (accountId && r.accountId !== accountId)) continue;
        const pid = String(r.postId || extractPostIdentityFromUrl(r.postUrl || '') || '').toLowerCase();
        if (!pid) continue;
        byPostId.set(pid, {
          postUrl: r.postUrl || '',
          groupUrl: r.groupUrl || '',
          groupName: r.groupName || '',
          postSnippet: r.postSnippet || ''
        });
      }
    }
    const camp = accountId ? campaigns?.[accountId] : null;
    const campList = camp ? [[accountId, camp]] : Object.entries(campaigns || {});
    for (const [, c] of campList) {
      const textSnippet = String(c?.text || '').replace(/\s+/g, ' ').trim().slice(0, 220);
      for (const j of (c?.jobs || [])) {
        if (!j?.postUrl || /\/your_posts\/?$/i.test(j.postUrl)) continue;
        const pid = extractPostIdentityFromUrl(j.postUrl);
        if (!pid) continue;
        const prev = byPostId.get(pid) || {};
        byPostId.set(pid, {
          postUrl: prev.postUrl || j.postUrl || '',
          groupUrl: prev.groupUrl || j.url || '',
          groupName: prev.groupName || j.groupName || '',
          postSnippet: prev.postSnippet || textSnippet
        });
      }
    }
  } catch (_) {}
  return byPostId;
}

async function getTrackedPostIdsByAccount() {
  const map = new Map();
  const addId = (accId, url) => {
    if (!accId || !url) return;
    const pid = extractPostIdentityFromUrl(url);
    if (!pid) return;
    if (!map.has(accId)) map.set(accId, new Set());
    map.get(accId).add(pid);
  };
  try {
    const { postedPostRecords = [], campaigns = {} } = await chrome.storage.local.get(['postedPostRecords', 'campaigns']);
    if (Array.isArray(postedPostRecords)) {
      for (const r of postedPostRecords) {
        if (!r?.accountId) continue;
        if (r.postId) {
          if (!map.has(r.accountId)) map.set(r.accountId, new Set());
          map.get(r.accountId).add(String(r.postId).toLowerCase());
        } else if (r.postUrl) {
          addId(r.accountId, r.postUrl);
        }
      }
    }
    if (campaigns && typeof campaigns === 'object') {
      for (const [accId, camp] of Object.entries(campaigns)) {
        for (const j of (camp?.jobs || [])) {
          if (j?.postUrl && !/\/your_posts\/?$/i.test(j.postUrl)) {
            addId(accId, j.postUrl);
          }
        }
      }
    }
  } catch (_) {}
  return map;
}

async function persistFbNotifications(rawIncomingItems = [], { notifyZalo = true, dedupeDaily = undefined } = {}) {
  const username = await resolveWorkerNotificationOwner();
  const [{ fbNotifications: existingRaw = [], fbNotificationsOwner = '', fbNotifyDedupeDaily = true }, trackedPostIdsByAccount] = await Promise.all([
    chrome.storage.local.get(['fbNotifications', 'fbNotificationsOwner', 'fbNotifyDedupeDaily']),
    getTrackedPostIdsByAccount()
  ]);
  const storedOwner = normalizeNotificationOwner(fbNotificationsOwner);
  const canAdoptLegacy = !username || !storedOwner || storedOwner === username;
  const effectiveDedupeDaily = typeof dedupeDaily === 'boolean' ? dedupeDaily : (fbNotifyDedupeDaily !== false);

  const existing = username
    ? filterNotificationsByViewerAccess(
        Array.isArray(existingRaw) ? existingRaw : [],
        { username, role: 'member' },
        { allowUnownedLegacy: canAdoptLegacy }
      ).map(x => ({ ...x, ownerUsername: normalizeNotificationOwner(x.ownerUsername) || username }))
    : (Array.isArray(existingRaw) ? existingRaw : []);

  const now = Date.now();
  const taggedIncoming = (Array.isArray(rawIncomingItems) ? rawIncomingItems : [])
    .filter(x => x && typeof x === 'object')
    .map(x => ({ ...x, ownerUsername: normalizeNotificationOwner(x.ownerUsername) || username }))
    .filter(x => isNotificationRelevantToOwnPosts(x, { trackedPostIdsByAccount }) && isNotificationWithinLast24Hours(x, now));

  const { merged, newlyAdded, skippedDuplicates = 0 } = mergeFacebookNotifications(existing, taggedIncoming, {
    dedupeDaily: effectiveDedupeDaily
  });

  const pendingZalo = newlyAdded.filter(x => x && x.status !== 'handled' && !x.zaloNotifiedAt);
  let finalMerged = merged;

  if (notifyZalo && pendingZalo.length > 0 && !globalThis.__NTD_TEST_ENV__) {
    const zaloRes = await sendFacebookInteractionsZaloNotify(pendingZalo).catch(() => ({ ok: false }));
    if (zaloRes?.ok && !zaloRes.disabled && !zaloRes.muted) {
      const notifiedIds = new Set(pendingZalo.map(x => x.id));
      finalMerged = merged.map(it => notifiedIds.has(it.id) ? { ...it, zaloNotifiedAt: now } : it);
    }
  }

  // Tự động xóa các thông báo đã quá 7 ngày
  const { list: retainedMerged, prunedCount: expiredPrunedCount } = pruneExpiredNotifications(finalMerged, now);
  finalMerged = retainedMerged;

  const storageUpdate = { fbNotifications: finalMerged };
  if (username) storageUpdate.fbNotificationsOwner = username;
  await chrome.storage.local.set(storageUpdate);
  broadcastFbNotifyEvent({
    type: 'FB_NOTIFICATIONS_UPDATED',
    fbNotifications: finalMerged,
    newlyAddedCount: newlyAdded.length
  });

  if (!globalThis.__NTD_TEST_ENV__ && username && (newlyAdded.length > 0 || finalMerged.length > 0 || expiredPrunedCount > 0)) {
    try {
      await pushLocalChangesToSupabase(username, ['fbNotifications'], { allowReduce: expiredPrunedCount > 0, fbNotifications: finalMerged });
    } catch (_) {}
  }

  return { merged: finalMerged, newlyAdded, skippedDuplicates };
}

export async function extractFbNotificationsDomScript(accountName = '', accountType = 'personal', trackedPostIdsList = []) {
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  try {
    const results = [];
    const seen = new Set();
    const visible = el => {
      if (!el || !el.isConnected) return false;
      const r = el.getBoundingClientRect();
      return r.width > 20 && r.height > 10;
    };
    const IGNORE_RE = /^(gợi ý|kỷ niệm|sinh nhật|ngày hôm nay|bạn có biết|lời mời kết bạn|người bạn có thể biết)/i;
    const HARD_REJECT_RE = /(@mọi người|@everyone|nhắc đến mọi người|mentioned everyone|mentioned @everyone|cùng bình luận|cũng đã bình luận|also commented|bài viết bạn theo dõi|bài viết mà bạn theo dõi|post you follow|đã duyệt bài viết|approved your post|đã bày tỏ cảm xúc|reacted to|đã thích bài|liked your|đã chia sẻ bài|shared your|lời mời kết bạn|sinh nhật|kỷ niệm|gợi ý kết bạn)/i;
    const OWN_POST_COMMENT_RE = /(?:(?:bình luận về (?:bài viết|ảnh|hình ảnh|video|thước phim|reels?|livestream|trạng thái|liên kết|bài đăng)|trả lời (?:một )?bình luận (?:trên|về|trong) (?:bài viết|ảnh|video|bài đăng)|nhắc đến bạn trong (?:một )?bình luận (?:trên|về|trong) (?:bài viết|ảnh|video|bài đăng)|viết lên dòng thời gian|đăng trên dòng thời gian)\s+của bạn|trả lời (?:một )?bình luận (?:của bạn|mà bạn (?:đã )?(?:đưa ra|viết|đăng))|(?:commented on your (?:post|photo|picture|video|reel|live video|status|link)|replied to a comment on your (?:post|photo|video)|replied to your comment|replied to a comment you (?:made|left|posted)|mentioned you in a comment on your (?:post|photo|video)|posted on your timeline))/i;
    const DIRECT_MSG_RE = /(đã nhắn tin cho bạn|đã gửi tin nhắn cho bạn|tin nhắn mới|sent you a message|messaged you)/i;
    const EN_MONTH_PAT = '(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t|tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)';
    const STANDALONE_TIME_RE = new RegExp(
      '^(?:(?:khoảng|about)\\s+)?(?:' +
        '(?:\\d+|a|an)\\s*(?:phút|giờ|tiếng|ngày|tuần|tháng|năm|giây|mins?|minutes?|hrs?|hours?|days?|weeks?|wks?|months?|mos?|years?|yrs?|secs?|seconds?|h|m|d|w|mo|y)(?:\\s*(?:trước|ago))?' +
        '|vừa xong|just now' +
        '|hôm nay(?:\\s+lúc\\s+\\d{1,2}:\\d{2})?' +
        '|today(?:\\s+at\\s+\\d{1,2}:\\d{2}(?:\\s*[ap]m)?)?' +
        '|hôm qua(?:\\s+lúc\\s+\\d{1,2}:\\d{2})?' +
        '|yesterday(?:\\s+at\\s+\\d{1,2}:\\d{2}(?:\\s*[ap]m)?)?' +
        '|(?:thứ\\s+(?:hai|ba|tư|năm|sáu|bảy|[2-7])|chủ nhật|t[2-7]|cn|monday|tuesday|wednesday|thursday|friday|saturday|sunday|mon|tue|wed|thu|fri|sat|sun)(?:\\s+(?:lúc|at)\\s+\\d{1,2}:\\d{2}(?:\\s*[ap]m)?)?' +
        '|\\d{1,2}\\s*(?:tháng|thg|\\/)\\s*\\d{1,2}(?:\\s*(?:năm|\\/|,)\\s*\\d{2,4})?(?:\\s+(?:lúc|at)\\s+\\d{1,2}:\\d{2}(?:\\s*[ap]m)?)?' +
        '|' + EN_MONTH_PAT + '\\s+\\d{1,2}(?:\\s*,?\\s*\\d{4})?(?:\\s+at\\s+\\d{1,2}:\\d{2}(?:\\s*[ap]m)?)?' +
        '|\\d{1,2}\\s+' + EN_MONTH_PAT + '(?:\\s*,?\\s*\\d{4})?(?:\\s+at\\s+\\d{1,2}:\\d{2}(?:\\s*[ap]m)?)?' +
        '|\\d{1,2}:\\d{2}' +
      ')$',
      'i'
    );
    const TIME_RE_GLOBAL = new RegExp(
      '(?<![a-z\\u00C0-\\u1EF9\\d])(?:' +
        '\\d{1,2}\\s*(?:tháng|thg|\\/)\\s*\\d{1,2}(?:\\s*(?:năm|\\/|,)\\s*\\d{2,4})?(?:\\s+(?:lúc|at)\\s+\\d{1,2}:\\d{2})?' +
        '|' + EN_MONTH_PAT + '\\s+\\d{1,2}(?:\\s*,?\\s*\\d{4})?(?:\\s+at\\s+\\d{1,2}:\\d{2}(?:\\s*[ap]m)?)?' +
        '|\\d{1,2}\\s+' + EN_MONTH_PAT + '(?:\\s*,?\\s*\\d{4})?(?:\\s+at\\s+\\d{1,2}:\\d{2}(?:\\s*[ap]m)?)?' +
        '|(?:thứ\\s+(?:hai|ba|tư|năm|sáu|bảy|[2-7])|chủ nhật|monday|tuesday|wednesday|thursday|friday|saturday|sunday)(?:\\s+(?:lúc|at)\\s+\\d{1,2}:\\d{2}(?:\\s*[ap]m)?)?' +
        '|(?:hôm qua|yesterday|hôm nay|today)(?:\\s+(?:lúc|at)\\s+\\d{1,2}:\\d{2}(?:\\s*[ap]m)?)?' +
        '|vừa xong|just now' +
        '|(?:about\\s+)?(?:a|an)\\s+(?:sec|second|min|minute|hr|hour|day|week|month|year)(?:\\s+ago)?' +
        '|\\d+\\s*(?:phút|giờ|tiếng|ngày|tuần|tháng|năm|giây|mins?|minutes?|hrs?|hours?|days?|weeks?|wks?|months?|mos?|years?|yrs?|secs?|seconds?|h|m|d|w|mo|y)(?:\\s*(?:trước|ago))?' +
      ')(?![a-z\\u00C0-\\u1EF9\\d])',
      'gi'
    );
    const extractRowTimeLabel = (rowEl, collapsedText) => {
      // 1. Ưu tiên thẻ thời gian chuyên biệt (<abbr>, <time>) nếu có
      const timeNodes = [...(rowEl?.querySelectorAll?.('abbr, time') || [])].reverse();
      for (const tn of timeNodes) {
        const cand = (tn.innerText || tn.textContent || tn.getAttribute?.('aria-label') || '').replace(/\s+/g, ' ').trim();
        if (cand && cand.length <= 45 && STANDALONE_TIME_RE.test(cand)) return cand;
      }
      // 2. Quét từng dòng từ cuối lên đầu (tách thêm theo dấu "·" theo chiều trái->phải vì FB ghép "27 phút · Tên Page")
      const rawMulti = String(rowEl?.innerText || '').trim();
      if (rawMulti) {
        const rawLines = rawMulti.split(/\r?\n+/).map(l => l.trim()).filter(Boolean).reverse();
        for (const ln of rawLines) {
          if (ln.length <= 45 && STANDALONE_TIME_RE.test(ln)) return ln;
          const segs = ln.split(/\s*[·•]\s*/).map(s => s.trim()).filter(Boolean);
          for (const seg of segs) {
            if (seg.length <= 45 && STANDALONE_TIME_RE.test(seg)) return seg;
          }
        }
      }
      // 3. Fallback trên chuỗi gộp: lấy mốc thời gian CUỐI CÙNG thay vì đầu tiên để không bắt nhầm "24h"/"100m" trong nội dung bình luận
      const matches = [...String(collapsedText || '').matchAll(TIME_RE_GLOBAL)].map(m => m[0].trim()).filter(Boolean);
      return matches.length > 0 ? matches[matches.length - 1] : '';
    };
    const isWithin24hDom = (label) => {
      const rawSeg = String(label || '').split(/\s*[·•]\s*/)[0] || String(label || '');
      const s = rawSeg.replace(/\s+/g, ' ').trim().toLowerCase();
      if (!s) return true;
      if (/^(?:vừa xong|just now|hôm nay|today)(?:$|\s|,|·)/i.test(s)) return true;
      if (/^\d{1,2}:\d{2}$/.test(s)) return true;
      if (/^(?:hôm qua|yesterday)(?:$|\s|,|·)/i.test(s)) return false;
      if (/(?<![a-z\u00C0-\u1EF9\d])\d{1,2}\s*(?:tháng|thg|\/)\s*\d{1,2}(?![a-z\u00C0-\u1EF9\d])/i.test(s)) return false;
      if (new RegExp(`^(?:on\\s+)?(?:${EN_MONTH_PAT}\\s+\\d{1,2}|\\d{1,2}\\s+${EN_MONTH_PAT})(?:\\b|$)`, 'i').test(s)) return false;
      if (/^(?:t[2-7]|cn|th[ứu]\s*(?:hai|ba|tư|năm|sáu|bảy|[2-7])|chủ nhật|monday|tuesday|wednesday|thursday|friday|saturday|sunday|mon|tue|wed|thu|fri|sat|sun)(?:$|\s|,|·)/i.test(s)) return false;
      if (/\b(?:about\s+)?a\s+(?:day|week|month|year)\b/i.test(s)) return false;
      if (/\b(?:about\s+)?(?:a|an)\s+(?:sec|second|min|minute|hr|hour)\b/i.test(s)) return true;
      if (/(?<![a-z\u00C0-\u1EF9\d])(\d+)\s*(?:ngày|days?|d|tuần|weeks?|wks?|w|tháng|months?|mos?|mo|năm|years?|yrs?|y)(?![a-z\u00C0-\u1EF9\d])/i.test(s)) return false;
      if (/(?<![a-z\u00C0-\u1EF9\d])(\d+)\s*(?:giây|secs?|seconds?|s|phút|mins?|minutes?|m)(?![a-z\u00C0-\u1EF9\d])/i.test(s)) return true;
      const hm = s.match(/(?<![a-z\u00C0-\u1EF9\d])(\d+)\s*(?:giờ|tiếng|hrs?|hours?|h)(?![a-z\u00C0-\u1EF9\d])/i);
      if (hm) return Number(hm[1]) <= 24;
      return true;
    };
    const foldTxt = s => String(s || '').toLowerCase().normalize('NFD').replace(/\p{M}/gu, '').replaceAll('đ', 'd').replace(/\s+/g, ' ').trim();
    const pageFold = accountType === 'fanpage' ? foldTxt(accountName) : '';
    const trackedSet = new Set(Array.isArray(trackedPostIdsList) ? trackedPostIdsList.map(x => String(x).toLowerCase()) : []);
    const extractPostId = (url) => {
      try {
        const u = new URL(url, 'https://www.facebook.com');
        const m = u.pathname.match(/\/(?:posts|permalink|videos|reel)\/([^/?#]+)/i);
        if (m && m[1]) return m[1].toLowerCase();
        const fb = u.searchParams.get('story_fbid') || u.searchParams.get('fbid') || '';
        if (fb) return fb.toLowerCase();
        const pf = String(url).match(/\b(pfbid[a-z0-9]+)\b/i);
        if (pf && pf[1]) return pf[1].toLowerCase();
      } catch (_) {}
      return '';
    };

    const collectAnchors = () => {
      const root = document.querySelector('[role="main"]') || document.body;
      return [...root.querySelectorAll('a[href]')].filter(a => {
        if (!visible(a)) return false;
        const href = a.getAttribute('href') || '';
        if (!href || href === '#' || href.startsWith('javascript:')) return false;
        if (/\/notifications\/?$/i.test(href)) return false;
        if (/(?:fb_profile_edit_entry_point=|\/edit_profile\b|\/settings\b)/i.test(href)) return false;
        return true;
      });
    };
    let anchors = collectAnchors();
    for (let w = 0; w < 12; w++) {
      const hasNotifListItem = Boolean(document.querySelector('[role="listitem"] a[href]'));
      const emptyTxt = (document.body?.innerText || '').slice(0, 1000);
      if (hasNotifListItem || /bạn không có thông báo nào|you have no notifications/i.test(emptyTxt)) break;
      await sleep(400);
      anchors = collectAnchors();
    }

    for (const a of anchors) {
      if (results.length >= 20) break;
      const row = a.closest('[role="listitem"], [role="row"], [role="article"]') || a.parentElement?.parentElement || a;
      const fullText = (row.innerText || a.innerText || '').replace(/\s+/g, ' ').replace(/^(?:chưa đọc|unread)\s+/i, '').trim();
      if (!fullText || fullText.length < 10 || fullText.length > 500) continue;
      if (IGNORE_RE.test(fullText) || HARD_REJECT_RE.test(fullText)) continue;

      const href = a.href || a.getAttribute('href') || '';
      if (!href || seen.has(href + '|' + fullText.slice(0, 40))) continue;

      const isMessageNotif = DIRECT_MSG_RE.test(fullText);
      const isPageOwnPost = Boolean(pageFold && pageFold.length >= 3 && (
        foldTxt(fullText).includes(`binh luan ve bai viet cua ${pageFold}`) ||
        foldTxt(fullText).includes(`commented on ${pageFold}'s post`)
      ));
      const postId = extractPostId(href);
      const isTrackedComment = Boolean(postId && trackedSet.has(postId) && /(bình luận|commented|trả lời|replied)/i.test(fullText));
      const isOwnComment = OWN_POST_COMMENT_RE.test(fullText) || isPageOwnPost || isTrackedComment;

      if (!isMessageNotif && !isOwnComment) continue;
      seen.add(href + '|' + fullText.slice(0, 40));

      const strongEl = row.querySelector('strong, b, span[dir="auto"] > strong, h4, h3');
      let senderName = (strongEl?.innerText || '').trim();
      if (!senderName) {
        const mSender = fullText.match(/^([^.,\n]{2,50}?)\s+(?:đã\s+(?:bình luận|trả lời|nhắc|nhắn)|commented|replied|mentioned|sent)/i);
        senderName = mSender ? mSender[1].trim() : 'Khách hàng Facebook';
      }
      const timeLabel = extractRowTimeLabel(row, fullText);
      if (timeLabel && !isWithin24hDom(timeLabel)) continue;

      let commentId = '';
      try {
        const uObj = new URL(href, 'https://www.facebook.com');
        commentId = uObj.searchParams.get('reply_comment_id') || uObj.searchParams.get('comment_id') || '';
      } catch (_) {}

      // Nếu thông báo có kèm sẵn phần trích dẫn bình luận sau dấu ":" thì tách riêng ra để hiển thị rõ ràng
      let quotedBody = '';
      const qMatch = fullText.match(/(?:bài viết|ảnh|hình ảnh|video|thước phim|reels?|livestream|trạng thái|liên kết|bài đăng|dòng thời gian|post|photo|picture|video|reel|timeline)[^:]{0,60}:\s*[“"']?(.+?)[”"']?\s*$/i);
      if (qMatch && qMatch[1]) {
        const cleanedQ = qMatch[1].replace(/\s*(?:\d+\s*(?:phút|giờ|ngày|tuần|giây|min|mins|hr|hrs|h|m|d)\s*(?:trước)?|vừa xong|just now)\s*$/i, '').trim();
        if (cleanedQ.length >= 2) quotedBody = cleanedQ;
      }

      results.push({
        type: isMessageNotif ? 'message' : 'comment',
        senderName,
        snippet: (quotedBody || fullText).slice(0, 300),
        targetUrl: href,
        postUrl: !isMessageNotif ? href : '',
        postId,
        commentId,
        ownPostVerified: Boolean(!isMessageNotif && isOwnComment),
        needsDetailFetch: Boolean(!isMessageNotif && !quotedBody),
        timeLabel
      });
    }
    return results;
  } catch (_) {
    return [];
  }
}

function detectAndHandleMessengerPinDomScript(pinValue = '') {
  try {
    const cleanPin = String(pinValue || '').replace(/\s+/g, '').trim();
    const PIN_PROMPT_RE = /(nhập mã pin|tạo mã pin|mã pin của bạn|khôi phục tin nhắn|khôi phục đoạn chat|bộ nhớ an toàn|mã hóa đầu cuối|enter your pin|enter pin|use your pin|secure storage|end-to-end encrypted|restore your chat history|sync your chat history|cannot read|couldn't load encrypted)/i;
    const WRONG_PIN_RE = /(mã pin không đúng|sai mã pin|pin không hợp lệ|không khớp|incorrect pin|wrong pin|invalid pin|didn't match)/i;

    const isDialogVisible = (el) => {
      if (!el || !el.isConnected) return false;
      try {
        const st = getComputedStyle(el);
        if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return false;
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      } catch (_) {
        return true;
      }
    };

    const isInputRenderable = (el) => {
      if (!el || !el.isConnected || el.disabled) return false;
      try {
        const st = getComputedStyle(el);
        // Meta thường ẩn <input> chính bằng opacity:0 / width:1px bên dưới 6 ô "-" giả
        return st.display !== 'none' && st.visibility !== 'hidden';
      } catch (_) {
        return true;
      }
    };

    const dispatchDigitOrValue = (el, val, { replaceAll = true } = {}) => {
      try { el.focus(); } catch (_) {}
      try { el.click(); } catch (_) {}
      const lastChar = String(val || '').slice(-1) || '0';
      try {
        el.dispatchEvent(new KeyboardEvent('keydown', {
          bubbles: true,
          cancelable: true,
          key: lastChar,
          code: /^\d$/.test(lastChar) ? `Digit${lastChar}` : undefined
        }));
      } catch (_) {}
      try {
        if (typeof InputEvent !== 'undefined') {
          el.dispatchEvent(new InputEvent('beforeinput', {
            bubbles: true,
            cancelable: true,
            inputType: 'insertText',
            data: val
          }));
        }
      } catch (_) {}
      const tracker = el._valueTracker;
      if (tracker && typeof tracker.setValue === 'function') {
        try { tracker.setValue(replaceAll ? '' : (el.value || '')); } catch (_) {}
      }
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement?.prototype || {}, 'value')?.set;
      if (setter) setter.call(el, val);
      else el.value = val;
      try {
        if (typeof InputEvent !== 'undefined') {
          el.dispatchEvent(new InputEvent('input', {
            bubbles: true,
            composed: true,
            inputType: 'insertText',
            data: val
          }));
        } else {
          el.dispatchEvent(new Event('input', { bubbles: true }));
        }
      } catch (_) {
        el.dispatchEvent(new Event('input', { bubbles: true }));
      }
      el.dispatchEvent(new Event('change', { bubbles: true }));
      try {
        el.dispatchEvent(new KeyboardEvent('keyup', {
          bubbles: true,
          key: lastChar,
          code: /^\d$/.test(lastChar) ? `Digit${lastChar}` : undefined
        }));
      } catch (_) {}
    };

    const tryReactPasteOrOnChange = (el, val) => {
      try {
        const rpKey = Object.keys(el).find(k => k.startsWith('__reactProps$'));
        const rp = rpKey ? el[rpKey] : null;
        if (rp && typeof rp.onPaste === 'function' && typeof DataTransfer !== 'undefined') {
          const dt = new DataTransfer();
          dt.setData('text/plain', val);
          rp.onPaste({
            clipboardData: dt,
            target: el,
            currentTarget: el,
            preventDefault: () => {},
            stopPropagation: () => {},
            persist: () => {}
          });
          return true;
        }
      } catch (_) {}
      try {
        if (typeof DataTransfer !== 'undefined' && typeof ClipboardEvent !== 'undefined') {
          const dt = new DataTransfer();
          dt.setData('text/plain', val);
          el.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt }));
          return true;
        }
      } catch (_) {}
      return false;
    };

    const dialogs = [...document.querySelectorAll('[role="dialog"], [aria-modal="true"]')].filter(isDialogVisible);
    const containers = dialogs.length ? dialogs : [document.querySelector('[role="main"]') || document.body].filter(Boolean);

    let promptBox = null;
    for (const box of containers) {
      const txt = (box.innerText || '').trim();
      if (PIN_PROMPT_RE.test(txt)) {
        promptBox = box;
        break;
      }
    }
    if (!promptBox) {
      return { hasPinPrompt: false, attempted: false, wrongPin: false, missingPin: false };
    }

    const promptText = (promptBox.innerText || '').trim();
    const wrongPin = WRONG_PIN_RE.test(promptText);

    const allInputs = [...promptBox.querySelectorAll('input')].filter(inp => {
      const t = (inp.type || 'text').toLowerCase();
      return t !== 'hidden' && t !== 'checkbox' && t !== 'radio' && t !== 'button' && t !== 'submit' && isInputRenderable(inp);
    });
    const visibleTextboxes = [...promptBox.querySelectorAll('[role="textbox"][contenteditable="true"], [contenteditable="true"]')].filter(isDialogVisible);
    const explicitDigitBoxes = allInputs.filter(inp => inp.maxLength === 1);
    const multiSingleInputs = (explicitDigitBoxes.length >= 4)
      ? explicitDigitBoxes
      : ((allInputs.length >= 4 && allInputs.length <= 8 && allInputs.every(inp => inp.maxLength <= 1 || inp.maxLength === 524288))
          ? allInputs
          : []);
    const pinInput = allInputs.find(inp => {
      const meta = `${inp.type} ${inp.inputMode} ${inp.autocomplete} ${inp.getAttribute('aria-label') || ''} ${inp.placeholder || ''}`.toLowerCase();
      return /password|numeric|tel|one-time-code|pin|code/.test(meta);
    }) || allInputs[0] || null;

    if (!multiSingleInputs.length && !pinInput && !visibleTextboxes.length && cleanPin) {
      const entryBtn = [...promptBox.querySelectorAll('button, [role="button"], a')].find(btn => {
        if (!isDialogVisible(btn)) return false;
        const t = (btn.innerText || btn.getAttribute('aria-label') || '').trim();
        return /^(?:nhập mã pin|dùng mã pin|sử dụng mã pin|enter pin|use pin)$/i.test(t);
      });
      if (entryBtn) {
        entryBtn.click();
        return { hasPinPrompt: true, clickedEntry: true, attempted: false, wrongPin, missingPin: false };
      }
    }

    if (cleanPin && !wrongPin && (multiSingleInputs.length >= 4 || pinInput || visibleTextboxes.length > 0)) {
      if (multiSingleInputs.length >= 4) {
        const chars = cleanPin.split('');
        tryReactPasteOrOnChange(multiSingleInputs[0], cleanPin);
        for (let i = 0; i < Math.min(multiSingleInputs.length, chars.length); i++) {
          dispatchDigitOrValue(multiSingleInputs[i], chars[i], { replaceAll: true });
        }
      } else if (pinInput) {
        try { pinInput.focus(); pinInput.click(); } catch (_) {}
        tryReactPasteOrOnChange(pinInput, cleanPin);
        // Nếu paste chưa tự điền vào input, gõ tích lũy từng ký tự để React OTP tracker nhận đủ 6 số
        if (String(pinInput.value || '').replace(/\s+/g, '') !== cleanPin) {
          let accVal = '';
          for (const ch of cleanPin) {
            accVal += ch;
            dispatchDigitOrValue(pinInput, accVal, { replaceAll: false });
          }
        }
        if (String(pinInput.value || '').replace(/\s+/g, '') !== cleanPin) {
          dispatchDigitOrValue(pinInput, cleanPin, { replaceAll: true });
        }
      } else if (visibleTextboxes.length >= 4) {
        const chars = cleanPin.split('');
        for (let i = 0; i < Math.min(visibleTextboxes.length, chars.length); i++) {
          const tb = visibleTextboxes[i];
          try { tb.focus(); tb.click(); } catch (_) {}
          try { document.execCommand?.('insertText', false, chars[i]); } catch (_) {}
        }
      } else if (visibleTextboxes[0]) {
        const tb = visibleTextboxes[0];
        try { tb.focus(); tb.click(); } catch (_) {}
        tryReactPasteOrOnChange(tb, cleanPin);
        try { document.execCommand?.('insertText', false, cleanPin); } catch (_) {}
      }

      const submitBtn = [...promptBox.querySelectorAll('button, [role="button"]')].find(btn => {
        if (!isDialogVisible(btn) || btn.disabled || btn.getAttribute('aria-disabled') === 'true') return false;
        const t = (btn.innerText || btn.getAttribute('aria-label') || '').trim();
        return /^(?:tiếp tục|xác nhận|mở khóa|đồng bộ|continue|confirm|submit|verify|unlock)$/i.test(t);
      });
      if (submitBtn) {
        submitBtn.click();
      } else {
        const targetInp = multiSingleInputs[multiSingleInputs.length - 1] || pinInput || visibleTextboxes[visibleTextboxes.length - 1];
        try {
          targetInp?.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: 'Enter', code: 'Enter', keyCode: 13, which: 13 }));
          targetInp?.dispatchEvent(new KeyboardEvent('keyup', { bubbles: true, key: 'Enter', code: 'Enter', keyCode: 13, which: 13 }));
        } catch (_) {}
      }
      return {
        hasPinPrompt: true,
        attempted: true,
        wrongPin: false,
        missingPin: false,
        mode: multiSingleInputs.length >= 4 ? 'multi_boxes' : (pinInput ? 'single_input' : 'contenteditable')
      };
    }

    if (!cleanPin) {
      const dismissBtn = [...promptBox.querySelectorAll('button, [role="button"]')].find(btn => {
        if (!isDialogVisible(btn)) return false;
        const t = (btn.innerText || btn.getAttribute('aria-label') || '').trim();
        return /^(?:để sau|không phải bây giờ|bỏ qua|đóng|not now|skip|close|later)$/i.test(t);
      });
      if (dismissBtn) dismissBtn.click();
    }

    return {
      hasPinPrompt: true,
      attempted: false,
      wrongPin,
      missingPin: !cleanPin
    };
  } catch (_) {
    return { hasPinPrompt: false, attempted: false, wrongPin: false, missingPin: false };
  }
}

async function handleMessengerPinOnTab(tabId, rawPin = '', waitSettle = true) {
  const cleanPin = String(rawPin || '').replace(/\s+/g, '').trim();
  const execCheck = async (pinArg) => {
    const r = await chrome.scripting.executeScript({
      target: { tabId },
      world: 'MAIN',
      func: detectAndHandleMessengerPinDomScript,
      args: [pinArg]
    }).catch(() => []);
    return r?.[0]?.result || { hasPinPrompt: false, attempted: false, wrongPin: false, missingPin: false };
  };

  let state = await execCheck(cleanPin);
  if (state.clickedEntry && !fbNotifyScanStop) {
    await sleepMs(1200);
    state = await execCheck(cleanPin);
  }
  // Nếu thấy popup PIN nhưng input trong dialog chưa render kịp -> thử lại tối đa 2 nhịp ngắn
  if (state.hasPinPrompt && !state.attempted && !state.wrongPin && cleanPin && !fbNotifyScanStop) {
    for (let retry = 0; retry < 2 && !state.attempted && !fbNotifyScanStop; retry++) {
      await sleepMs(900);
      state = await execCheck(cleanPin);
    }
  }
  if (state.attempted && waitSettle && !fbNotifyScanStop) {
    // Chờ hộp thoại PIN tự đóng sau khi nhập 6 số (tối đa ~4s)
    let after = { hasPinPrompt: true, wrongPin: false };
    for (let w = 0; w < 6 && !fbNotifyScanStop; w++) {
      await sleepMs(650);
      after = await execCheck('');
      if (!after.hasPinPrompt || after.wrongPin) break;
    }
    return {
      hasPinPrompt: after.hasPinPrompt,
      attempted: true,
      wrongPin: after.wrongPin || (after.hasPinPrompt && Boolean(cleanPin)),
      missingPin: false,
      cleared: !after.hasPinPrompt
    };
  }
  return { ...state, cleared: !state.hasPinPrompt };
}

function extractFbMessagesDomScript(isRequestsPage = false) {
  try {
    const results = [];
    const seen = new Set();
    const TIME_RE = /(\d+\s*(?:phút|giờ|ngày|tuần|tháng|năm|giây|min|mins|hr|hrs|h|m|d|w|mo|y)|vừa xong|just now|hôm nay|today|hôm qua|yesterday|\d{1,2}:\d{2}|\d{1,2}\s*(?:tháng|thg|\/)\s*\d{1,2}|^(?:t[2-7]|cn|th[ứu]\s*(?:hai|ba|tư|năm|sáu|bảy|[2-7])|chủ nhật|mon|tue|wed|thu|fri|sat|sun)$)/i;
    const STANDALONE_TIME_RE = /^(?:·\s*)?(?:\d+\s*(?:phút|giờ|ngày|tuần|tháng|năm|giây|min|mins|hr|hrs|h|m|d|w|mo|y)(?:\s*trước)?|vừa xong|just now|hôm nay|today|hôm qua|yesterday|\d{1,2}:\d{2}|\d{1,2}\s*(?:tháng|thg|\/)\s*\d{1,2}(?:\/\d{2,4})?|t[2-7]|cn|th[ứu]\s*(?:hai|ba|tư|năm|sáu|bảy|[2-7])|chủ nhật|mon|tue|wed|thu|fri|sat|sun)$/i;
    const isWithin24hDom = (label) => {
      const s = String(label || '').replace(/^·\s*/, '').replace(/\s+/g, ' ').trim().toLowerCase();
      if (!s) return true;
      if (/^(?:vừa xong|just now|hôm nay|today|\d{1,2}:\d{2})$/i.test(s)) return true;
      if (/(\d+)\s*(?:giây|secs?|seconds?|s|phút|mins?|minutes?|m)\b/i.test(s)) return true;
      const hm = s.match(/(\d+)\s*(?:giờ|tiếng|hrs?|hours?|h)(?![a-z\u00C0-\u1EF9])/i);
      if (hm) return Number(hm[1]) <= 24;
      if (/(\d+)\s*(?:ngày|days?|d|tuần|weeks?|wks?|w|tháng|months?|mos?|mo|năm|years?|yrs?|y)\b/i.test(s)) return false;
      if (/^(?:hôm qua|yesterday|t[2-7]|cn|th[ứu]\s*(?:hai|ba|tư|năm|sáu|bảy|[2-7])|chủ nhật|mon|tue|wed|thu|fri|sat|sun)$/i.test(s)) return false;
      if (/\d{1,2}\s*(?:tháng|thg|\/)\s*\d{1,2}/.test(s)) return false;
      return true;
    };
    const SELF_MSG_RE = /^(?:Bạn:|You:|Bạn đã gửi|You sent|Bạn đã gọi|You called|Bạn đã trả lời|You replied|Bạn đã bày tỏ cảm xúc|You reacted)/i;
    const STATUS_BADGE_RE = /^(?:active now|đang hoạt động|active\s+\d+\s*[mhdw]\s+ago|hoạt động\s+\d+\s*(?:phút|giờ|ngày)\s+trước|chưa đọc|unread)$/i;
    const SYSTEM_E2EE_RE = /(?:bảo mật bằng tính năng mã hóa đầu cuối|mã hóa đầu cuối|end-to-end encrypt|cuộc gọi nhỡ|missed a call|missed your call|đã bật tin nhắn tự hủy|turned on disappearing messages|đã đặt biệt danh|changed the nickname|đã đổi chủ đề|changed the theme|bắt đầu cuộc trò chuyện|created this group|đã thêm bạn vào nhóm|added you to the group|đã rời khỏi nhóm|left the group|sent an attachment\.)/i;
    const GROUP_CHAT_RE = /(?:,\s*others\s*$|,\s*\d+\s*người khác\s*$|\bvà\s+\d+\s+người khác\s*$)/i;
    const PHONE_HINT_RE = /(?:\+?84|0)(?:[\s.\-]*\d){8,10}\b/;
    const threads = [...document.querySelectorAll('a[href*="/messages/t/"], a[href*="/messages/requests/t/"], a[href*="/messages/e2ee/t/"], a[href*="/e2ee/t/"]')];

    for (const a of threads) {
      if (results.length >= 15) break;
      const href = a.href || a.getAttribute('href') || '';
      if (!href || seen.has(href)) continue;

      // Facebook Messenger hay bọc [role="gridcell"] lồng bên trong [role="row"], hoặc bọc thẻ <a> quanh mỗi tên/avatar
      // Nên tìm [role="row"]/[role="listitem"] trước; nếu vẫn ít chữ thì leo tối đa 4 cấp cha miễn chỉ chứa 1 thread link
      let row = a.closest('[role="row"], [role="listitem"]') || a.closest('[role="gridcell"]') || a;
      if (((row.innerText || '').trim().split(/\r?\n/).filter(Boolean).length) <= 1) {
        let cur = a.parentElement;
        for (let depth = 0; depth < 4 && cur && cur !== document.body && cur.getAttribute('role') !== 'main'; depth++) {
          const linkCount = cur.querySelectorAll('a[href*="/messages/"], a[href*="/e2ee/t/"]').length;
          if (linkCount > 1) break;
          const curLines = (cur.innerText || '').trim().split(/\r?\n/).filter(Boolean);
          if (curLines.length >= 2) {
            row = cur;
            break;
          }
          cur = cur.parentElement;
        }
      }

      const ariaParts = [
        a.getAttribute('aria-label') || '',
        row.getAttribute('aria-label') || '',
        ...[...row.querySelectorAll('[aria-label]')].slice(0, 5).map(el => el.getAttribute('aria-label') || '')
      ].map(s => s.replace(/\s+/g, ' ').trim()).filter(Boolean);
      const aria = ariaParts.find(s => s.length >= 2) || '';
      const rawText = (row.innerText || a.innerText || '').trim();
      const rawLines = rawText.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
      const lines = rawLines.filter(l => !STATUS_BADGE_RE.test(l));
      if (!lines.length && !aria) continue;

      const senderName = (lines[0] || aria.split(',')[0] || 'Khách hàng Messenger').trim();
      if (/^(Meta AI|Tin nhắn đang chờ|Message requests|Đoạn chat|Chats|Marketplace|Active now|Đang hoạt động)$/i.test(senderName)) continue;
      if (GROUP_CHAT_RE.test(senderName) || senderName.split(',').length >= 3) continue;

      const bodyLines = lines.slice(1).filter(l => !TIME_RE.test(l) || l.length > 18);
      let snippet = bodyLines.join(' ').trim();
      if (!snippet && aria) {
        const cleanedAria = aria
          .split(/[,\n·]+/)
          .map(p => p.trim())
          .filter(p => p && p.toLowerCase() !== senderName.toLowerCase() && !STATUS_BADGE_RE.test(p) && !STANDALONE_TIME_RE.test(p) && !/^(?:tin nhắn mới|new message|mã hóa đầu cuối|end-to-end encrypted)$/i.test(p));
        if (cleanedAria.length) snippet = cleanedAria.join(' ').trim();
      }
      if (!snippet) {
        const fallbackBody = lines.slice(1).filter(l => !STANDALONE_TIME_RE.test(l)).join(' ').trim();
        snippet = fallbackBody;
      }
      if (SELF_MSG_RE.test(snippet)) continue;
      if (SYSTEM_E2EE_RE.test(snippet) && !PHONE_HINT_RE.test(snippet)) continue;

      const isExplicitUnread = /chưa đọc|unread|tin nhắn mới|new message/i.test(aria + ' ' + rawText) ||
        Boolean(row.querySelector('[aria-label*="chưa đọc" i], [aria-label*="unread" i], [data-testid*="unread"]'));

      let hasBoldText = false;
      try {
        const textNodes = [...row.querySelectorAll('span, strong, b')].slice(0, 10);
        hasBoldText = textNodes.some(sp => {
          const txt = (sp.innerText || '').trim();
          if (txt.length <= 1 || TIME_RE.test(txt) || STATUS_BADGE_RE.test(txt)) return false;
          const w = Number(getComputedStyle(sp).fontWeight) || 400;
          return w >= 600;
        });
      } catch (_) {}

      const standaloneTimeLine = rawLines.slice(1).reverse().find(l => STANDALONE_TIME_RE.test(l));
      const ariaTime = aria.match(/(?:^|[,·\s])(\d+\s*(?:phút|giờ|ngày|tuần|tháng|năm|giây|min|mins|hr|hrs|h|m|d|w|mo|y)(?:\s*trước)?|vừa xong|just now|hôm nay|hôm qua|yesterday|\d{1,2}:\d{2})(?:$|[,·\s])/i);
      const trailingDotTime = rawText.match(/[·•]\s*(\d+\s*(?:phút|giờ|ngày|tuần|tháng|năm|giây|h|m|d|w|mo|y)(?:\s*trước)?|vừa xong|hôm qua|yesterday|\d{1,2}:\d{2}|\d{1,2}\s*(?:tháng|thg|\/)\s*\d{1,2})\s*$/i);
      const timeLabel = standaloneTimeLine
        ? standaloneTimeLine.replace(/^·\s*/, '').trim()
        : (trailingDotTime ? trailingDotTime[1].trim() : (ariaTime ? ariaTime[1].trim() : ''));
      if (timeLabel && !isWithin24hDom(timeLabel)) continue;
      if (!isRequestsPage && !isExplicitUnread && !hasBoldText) continue;

      seen.add(href);
      const cleanSnippet = snippet.replace(/^·\s*/, '').trim();
      const needsDetailFetch = !cleanSnippet || /^(?:tin nhắn chưa đọc|unread message|bạn có tin nhắn mới|new message|\d+\s*tin nhắn mới)$/i.test(cleanSnippet);
      if (isRequestsPage && cleanSnippet && !cleanSnippet.startsWith('[Tin nhắn đang chờ]')) {
        snippet = `[Tin nhắn đang chờ] ${cleanSnippet}`;
      } else {
        snippet = cleanSnippet;
      }
      results.push({
        type: 'message',
        senderName: senderName.slice(0, 100),
        snippet: snippet.slice(0, 300),
        targetUrl: href,
        postUrl: '',
        isRequestsPage: Boolean(isRequestsPage),
        needsDetailFetch,
        timeLabel
      });
    }
    return results;
  } catch (_) {
    return [];
  }
}

function extractFbMessageThreadDetailDomScript(senderName = '') {
  try {
    const main = document.querySelector('[role="main"]') || document.body;
    if (!main) return { snippet: '', timeLabel: '' };
    const mainRect = main.getBoundingClientRect();
    const fold = s => String(s || '').toLowerCase().normalize('NFD').replace(/\p{M}/gu, '').replaceAll('đ', 'd').replace(/\s+/g, ' ').trim();
    const senderFold = fold(senderName);

    const NOISE_RE = /^(?:đã gửi|sent|đã xem|seen|đang hoạt động|active now|nhắn tin|aa|gửi lượt thích|send a like|mở danh bạ|thông tin về đoạn chat|trả lời|reply|react|chuyển tiếp|forward|xem thêm|more|âm thanh|call|gọi video|tin nhắn tự hủy|disappearing messages|khôi phục tin nhắn|nhập mã pin|enter pin|mã hóa đầu cuối|end-to-end encrypted)$/i;
    const BANNER_RE = /(bảo mật bằng tính năng mã hóa đầu cuối|messages and calls are secured with end-to-end encryption|bạn và .+ đã kết nối trên messenger|you're connected on messenger|bạn đã chặn|những người bạn theo dõi|không phải là bạn bè trên facebook|không có kết nối nào)/i;
    const SELF_OUT_RE = /^(?:bạn đã gửi|you sent|bạn đã gọi|you called|bạn:|you:)/i;
    const TIME_ONLY_RE = /^(?:\d{1,2}:\d{2}|(?:t[2-7]|cn|hôm nay|today|hôm qua|yesterday|thứ\s+\S+)\s*(?:lúc\s+)?\d{1,2}:\d{2}|\d+\s*(?:phút|giờ|giây|min|mins|hr|hrs|h|m)\s*(?:trước)?|vừa xong|just now)$/i;

    const candidates = [];
    const rows = [...main.querySelectorAll('[role="row"], [data-scope="messages_table"] > div, [role="gridcell"]')];
    const searchNodes = rows.length >= 2 ? rows : [...main.querySelectorAll('div[dir="auto"], span[dir="auto"]')];

    for (const node of searchNodes) {
      if (!node || !node.isConnected) continue;
      if (node.closest('[role="textbox"], [contenteditable="true"], header, nav')) continue;
      const rect = node.getBoundingClientRect();
      if (rect.width < 12 || rect.height < 10) continue;

      const textEls = [...node.querySelectorAll('div[dir="auto"], span[dir="auto"]')].filter(el => {
        if (!el.isConnected || el.closest('[role="textbox"], [contenteditable="true"]')) return false;
        const r = el.getBoundingClientRect();
        return r.width > 8 && r.height > 8;
      });
      const targetEls = textEls.length ? textEls : [node];

      for (const el of targetEls) {
        // Chỉ lấy node lá hoặc gần lá tránh lặp container cha
        if (el.querySelector('div[dir="auto"], span[dir="auto"]')) continue;
        const txt = (el.innerText || '').replace(/\s+/g, ' ').trim();
        if (!txt || txt.length < 2 || txt.length > 500) continue;
        if (NOISE_RE.test(txt) || BANNER_RE.test(txt) || TIME_ONLY_RE.test(txt)) continue;
        if (senderFold && fold(txt) === senderFold) continue;

        const rowBox = el.closest('[role="row"]') || node;
        const rowAria = (rowBox?.getAttribute?.('aria-label') || '').trim();
        if (SELF_OUT_RE.test(rowAria) || SELF_OUT_RE.test(txt)) continue;

        // Heuristic vị trí ngang: tin của mình thường nằm lệch hẳn về bên phải trong khung chat chính
        const elRect = el.getBoundingClientRect();
        const centerRel = mainRect.width > 120 ? ((elRect.left + elRect.width / 2 - mainRect.left) / mainRect.width) : 0.4;
        const isLikelySelf = centerRel > 0.62 && !senderFold;
        if (centerRel > 0.68) continue;

        candidates.push({ txt, isLikelySelf });
      }
    }

    // Lấy tối đa 2 bong bóng tin nhắn gần nhất (loại trùng liên tiếp)
    const incoming = candidates.filter(c => !c.isLikelySelf).map(c => c.txt);
    const chosenList = incoming.length ? incoming : candidates.map(c => c.txt);
    const deduped = [];
    for (const t of chosenList) {
      if (!deduped.length || deduped[deduped.length - 1] !== t) {
        deduped.push(t);
      }
    }
    const latest = deduped.slice(-2).join(' · ').trim();
    return { snippet: latest.slice(0, 300), timeLabel: '' };
  } catch (_) {
    return { snippet: '', timeLabel: '' };
  }
}

async function extractFbCommentDetailDomScript(senderName = '', commentId = '') {
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  try {
    const fold = s => String(s || '').toLowerCase().normalize('NFD').replace(/\p{M}/gu, '').replaceAll('đ', 'd').replace(/\s+/g, ' ').trim();
    const senderFold = fold(senderName);

    const visible = (el) => {
      if (!el || !el.isConnected) return false;
      try {
        const st = getComputedStyle(el);
        if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return false;
        const r = el.getBoundingClientRect();
        return r.width > 10 && r.height > 10;
      } catch (_) {
        return Boolean(el.isConnected);
      }
    };

    const findActivePostModal = () => {
      const dialogs = [...document.querySelectorAll('[role="dialog"]')].filter(d => {
        if (!visible(d)) return false;
        try {
          const r = d.getBoundingClientRect();
          if (r.width < 240 || r.height < 180) return false;
        } catch (_) {}
        const headTxt = (d.innerText || '').slice(0, 140);
        if (/^\s*(?:thông báo|notifications|đoạn chat|chats?|tin nhắn|messages?)\b/i.test(headTxt)) return false;
        return Boolean(
          d.querySelector('[role="article"], [role="textbox"], [data-ad-preview="message"], [data-ad-comet-preview="message"], a[href*="comment_id="], a[href*="reply_comment_id="]')
        );
      });
      return dialogs.length ? dialogs[dialogs.length - 1] : null;
    };

    const COMMENT_PROBE_SEL = '[role="article"] a[href*="comment_id="], [role="article"] a[href*="reply_comment_id="], [aria-label*="Bình luận của" i], [role="article"][aria-label*="Bình luận dưới tên" i], [role="article"][aria-label*="Phản hồi" i], [aria-label*="Comment by" i]';
    const findComplementaryCommentsRoot = () => {
      const comps = [...document.querySelectorAll('[role="complementary"]')].filter(visible);
      return comps.find(c => c.querySelector(COMMENT_PROBE_SEL) || c.querySelector('[role="article"]')) || null;
    };
    // Chờ ngắn tối đa ~2.8s nếu modal/comment mới mở chưa render kịp các block bình luận
    let activeDialog = findActivePostModal();
    let compRoot = findComplementaryCommentsRoot();
    for (let w = 0; w < 8; w++) {
      const mainNow = document.querySelector('[role="main"]');
      const probeRoot = activeDialog || (mainNow?.querySelector(COMMENT_PROBE_SEL) ? mainNow : null) || compRoot || mainNow || document.body;
      const hasAnyComments = Boolean(probeRoot?.querySelector(COMMENT_PROBE_SEL));
      if (hasAnyComments) break;
      await sleep(350);
      activeDialog = findActivePostModal();
      compRoot = findComplementaryCommentsRoot();
    }

    const mainFeed = document.querySelector('[role="main"]');
    const isModal = Boolean(activeDialog);
    const mainHasComments = Boolean(mainFeed?.querySelector(COMMENT_PROBE_SEL));
    const scopeRoot = activeDialog || (mainHasComments ? mainFeed : (compRoot || mainFeed || document.body));
    if (!scopeRoot) return { commentText: '', postSnippet: '', groupName: '', canonicalUrl: '', postUrl: '' };

    const BAD_GROUP_NAME_RE = /^(?:facebook|thông báo|notifications|trang chủ|home|bài viết|post|đoạn chat|chats?|tin nhắn|messages?|messenger|nhóm|groups?|video|watch|reels?|marketplace|menu|tất cả bình luận|all comments|phù hợp nhất|most relevant|mới nhất|newest|bình luận|comments?|xem thêm|see more|tham gia|join)$/i;
    const POST_TITLE_PREFIX_RE = /^(?:bài viết của|post by|video của|ảnh của|photo by)\b/i;
    const cleanGroupLabel = (txt) => {
      const clean = String(txt || '').replace(/\s+/g, ' ').trim();
      if (!clean || clean.length < 3 || clean.length > 120) return '';
      if (BAD_GROUP_NAME_RE.test(clean) || POST_TITLE_PREFIX_RE.test(clean)) return '';
      return clean;
    };

    let groupName = '';
    const gidMatch = (location.pathname || '').match(/\/groups\/([^/?#]+)/i);
    const currentGroupId = gidMatch ? gidMatch[1] : '';
    if (currentGroupId) {
      const specificLinks = [...(mainFeed || document).querySelectorAll(`a[href*="/groups/${currentGroupId}"]`)].filter(visible);
      for (const ln of specificLinks) {
        if (ln.closest('[role="dialog"]') === activeDialog && ln.closest('[role="article"]')) continue;
        const g = cleanGroupLabel(ln.innerText || ln.textContent || '');
        if (g) {
          groupName = g;
          break;
        }
      }
    }
    if (!groupName && mainFeed) {
      const headerCandidates = [...mainFeed.querySelectorAll('h1 a[href*="/groups/"], h1 span, h1')].filter(visible);
      for (const h of headerCandidates) {
        const g = cleanGroupLabel(h.innerText || h.textContent || '');
        if (g) {
          groupName = g;
          break;
        }
      }
    }
    if (!groupName && document.title) {
      const titleClean = document.title.replace(/^\(\d+\)\s*/, '').replace(/\s*[-|]\s*Facebook\s*$/i, '').split(/\s+\|\s+/)[0].trim();
      groupName = cleanGroupLabel(titleClean);
    }

    const COMMENT_ARTICLE_ARIA_RE = /^(?:bình luận của|bình luận dưới tên|phản hồi của|phản hồi bình luận của|trả lời bình luận của|trả lời dưới tên|comment by|reply by|reply to\b|trả lời\b)/i;
    const isCommentInputEl = (el) => {
      if (!el) return false;
      const role = (el.getAttribute?.('role') || '').toLowerCase();
      if (role === 'textbox' || el.getAttribute?.('contenteditable') === 'true') return true;
      if (role === 'article') return false;
      const aria = (el.getAttribute?.('aria-label') || '').trim();
      return /^(?:viết bình luận|write a comment|comment as)\b/i.test(aria) || (/^bình luận dưới tên\b/i.test(aria) && !/\b(?:vào|khoảng|trước|giây|phút|giờ|ngày|tuần|tháng|năm|vừa xong)\b/i.test(aria));
    };

    const isCommentBlock = (el) => {
      if (!el || isCommentInputEl(el)) return false;
      const aria = (el.getAttribute?.('aria-label') || '').trim();
      if (COMMENT_ARTICLE_ARIA_RE.test(aria)) {
        return true;
      }
      if (el.parentElement?.closest?.('[role="article"]')) return true;
      const hasCmtLink = Boolean(el.querySelector?.('a[href*="comment_id="], a[href*="reply_comment_id="]'));
      const hasPostMsg = Boolean(el.querySelector?.('[data-ad-preview="message"], [data-ad-comet-preview="message"]'));
      const hasShareBtn = [...(el.querySelectorAll?.('[role="button"], button') || [])].some(b =>
        /^(?:chia sẻ|share)$/i.test((b.innerText || b.getAttribute?.('aria-label') || '').trim())
      );
      return Boolean(hasCmtLink && !hasPostMsg && !hasShareBtn);
    };

    const isInsideComment = (node) => {
      const cmtAria = node.closest?.('[role="article"][aria-label*="Bình luận dưới tên" i], [role="article"][aria-label*="Phản hồi" i], [aria-label*="Bình luận của" i], [aria-label*="Comment by" i], [aria-label*="Phản hồi của" i], [aria-label*="Reply by" i]');
      if (cmtAria && !isCommentInputEl(cmtAria)) return true;
      const art = node.closest?.('[role="article"]');
      return Boolean(art && isCommentBlock(art));
    };

    const firstArticle = scopeRoot.querySelector('[role="article"]');
    const topArticle = (firstArticle && !isCommentBlock(firstArticle)) ? firstArticle : null;

    // Tìm nội dung bài viết gốc CHỈ trong scopeRoot đang mở (tuyệt đối không đọc bài nền phía sau modal)
    let postSnippet = '';
    const postMsgNodes = [...scopeRoot.querySelectorAll('[data-ad-preview="message"], [data-ad-comet-preview="message"]')];
    for (const pm of postMsgNodes) {
      if (pm.closest('[role="textbox"], [contenteditable="true"]')) continue;
      if (isInsideComment(pm)) continue;
      const t = (pm.innerText || '').replace(/\s+/g, ' ').trim();
      if (t.length >= 4) {
        postSnippet = t.slice(0, 220);
        break;
      }
    }
    if (!postSnippet && topArticle) {
      const postBlocks = [...topArticle.querySelectorAll('div[dir="auto"], span[dir="auto"]')].filter(el => {
        if (el.closest('[role="article"]') !== topArticle) return false;
        if (el.closest('[role="button"], button, form, [role="textbox"], [contenteditable="true"]')) return false;
        const t = (el.innerText || '').replace(/\s+/g, ' ').trim();
        return t.length >= 12 && !/^(thích|bình luận|chia sẻ|like|comment|share|phù hợp nhất|tất cả bình luận|đã bày tỏ cảm xúc)/i.test(t);
      });
      if (postBlocks.length) {
        postSnippet = postBlocks.slice(0, 2).map(x => (x.innerText || '').replace(/\s+/g, ' ').trim()).join(' ').slice(0, 220);
      }
    }

    const COMMENT_BTN_RE = /^(?:thích|bình luận|trả lời|phản hồi|chia sẻ|xem thêm|xem bản dịch|ẩn|báo cáo|đã chỉnh sửa|tác giả|của tác giả|bình luận của tác giả|phản hồi của tác giả|tác giả đã thích|fan cứng|người đóng góp nổi bật|người đóng góp hàng đầu|ngôi sao đang lên|người kiểm duyệt|quản trị viên|đã ghim|bình luận đã ghim|theo dõi|đang theo dõi|kết bạn|bình luận hàng đầu|tất cả bình luận|phù hợp nhất|mới nhất|like|comment|reply|share|see more|see translation|author|by author|top fan|top contributor|rising contributor|moderator|admin|edited|pinned|pinned comment|follow|following|all comments|most relevant|newest)$/i;
    const TIME_ONLY_RE = /^(?:\d+\s*(?:phút|giờ|ngày|tuần|tháng|năm|giây|min|mins|hr|hrs|h|m|d|w)(?:\s*trước)?|vừa xong|just now|hôm nay|today|hôm qua|yesterday)$/i;

    const FULL_DATE_LINE_RE = /^(?:(?:thứ\s+(?:hai|ba|tư|năm|sáu|bảy|[2-7])|chủ nhật|monday|tuesday|wednesday|thursday|friday|saturday|sunday)[^\n]{0,40}(?:lúc|at)\s+\d{1,2}:\d{2}|[·•])$/i;
    const getBlockAuthorFold = (block) => {
      if (!block) return '';
      const aria = (block.getAttribute?.('aria-label') || '').trim();
      const mUnderName = aria.match(/dưới tên\s+(.+?)(?:\s+(?:vào|khoảng|từ|lúc|\d+|vừa xong|just now|hôm nay|today|about|on)\b|,|$)/i);
      if (mUnderName && mUnderName[1]) return fold(mUnderName[1]);
      const mAria = aria.match(/^(?:bình luận của|phản hồi của|comment by|reply by)\s+(.+?)(?:\s+(?:vào|khoảng|từ|lúc|\d+|vừa xong|just now|hôm nay|today|about|on)\b|,|$)/i);
      if (mAria && mAria[1]) return fold(mAria[1]);
      const authorLink = [...block.querySelectorAll('strong, a[role="link"] span, h4, h3')].find(el => {
        if (block.getAttribute?.('role') === 'article' && el.closest('[role="article"]') !== block) return false;
        const t = (el.innerText || '').replace(/\s+/g, ' ').trim();
        return t.length >= 2 && t.length <= 60 && !TIME_ONLY_RE.test(t) && !COMMENT_BTN_RE.test(t);
      });
      return fold(authorLink?.innerText || '');
    };

    const extractCommentBlockData = (block) => {
      if (!block) return { commentText: '', canonicalUrl: '', authorFold: '' };
      let canonicalUrl = '';
      const cLink = [...block.querySelectorAll('a[href]')].find(a => {
        if (block.getAttribute?.('role') === 'article' && a.closest('[role="article"]') !== block) return false;
        return /comment_id=|reply_comment_id=/i.test(a.getAttribute('href') || '');
      });
      if (cLink) canonicalUrl = cLink.href || cLink.getAttribute('href') || '';

      const authorFold = getBlockAuthorFold(block);
      const lines = [];
      const dirNodes = [...block.querySelectorAll('div[dir="auto"], span[dir="auto"]')];
      for (const el of dirNodes) {
        if (block.getAttribute?.('role') === 'article' && el.closest('[role="article"]') !== block) continue;
        if (el.querySelector('div[dir="auto"], span[dir="auto"]')) continue;
        if (el.closest('[role="button"], button, form, [role="textbox"], [contenteditable="true"]')) continue;
        const t = (el.innerText || '').replace(/\s+/g, ' ').trim();
        if (!t || t.length < 2) continue;
        if (COMMENT_BTN_RE.test(t) || TIME_ONLY_RE.test(t) || FULL_DATE_LINE_RE.test(t)) continue;
        if (/^\d{1,3}$/.test(t)) continue;
        const tf = fold(t);
        if ((senderFold && tf === senderFold) || (authorFold && tf === authorFold)) continue;
        if (/^(?:đã trả lời|replied to|viết bình luận|write a comment|xem thêm câu trả lời|view more replies|ẩn câu trả lời)/i.test(t)) continue;
        if (!lines.includes(t)) lines.push(t);
      }
      return { commentText: lines.join(' ').trim().slice(0, 340), canonicalUrl, authorFold };
    };

    let commentText = '';
    let canonicalUrl = '';

    // Cách 1: Tìm chính xác comment_id / reply_comment_id trên DOM (ưu tiên khớp đúng cả tác giả nếu có)
    if (commentId) {
      const idLinks = [...scopeRoot.querySelectorAll('a[href*="comment_id="], a[href*="reply_comment_id="]')].filter(a => {
        try {
          const u = new URL(a.href || a.getAttribute('href') || '', location.origin);
          const cid = u.searchParams.get('reply_comment_id') || u.searchParams.get('comment_id') || '';
          return cid === commentId || a.href.includes(commentId);
        } catch (_) {
          return (a.getAttribute('href') || '').includes(commentId);
        }
      });
      let fallbackData = null;
      for (const ln of idLinks) {
        const blk = ln.closest('[role="article"], [aria-label*="Bình luận của" i], [aria-label*="Comment by" i], [aria-label*="Phản hồi của" i], [aria-label*="Reply by" i]');
        if (blk && blk !== topArticle) {
          const data = extractCommentBlockData(blk);
          if (data.commentText) {
            if (!senderFold || (data.authorFold && (data.authorFold === senderFold || data.authorFold.includes(senderFold) || senderFold.includes(data.authorFold)))) {
              commentText = data.commentText;
              canonicalUrl = data.canonicalUrl || ln.href || '';
              break;
            }
            if (!fallbackData) fallbackData = { ...data, url: ln.href || '' };
          }
        }
      }
      if (!commentText && fallbackData) {
        commentText = fallbackData.commentText;
        canonicalUrl = fallbackData.canonicalUrl || fallbackData.url;
      }
    }

    // Cách 2: Quét tất cả comment block, ưu tiên khớp TÁC GIẢ trước (tránh nhầm reply nhắc tên @Thanh Luu)
    if (!commentText) {
      const commentBlocks = [...scopeRoot.querySelectorAll('[role="article"], [aria-label*="Bình luận của" i], [aria-label*="Bình luận dưới tên" i], [aria-label*="Phản hồi" i], [aria-label*="Comment by" i], [aria-label*="Reply by" i]')].filter(el => {
        if (el === topArticle || isCommentInputEl(el)) return false;
        return isCommentBlock(el) || Boolean(topArticle);
      });

      if (senderFold) {
        for (const blk of commentBlocks) {
          const data = extractCommentBlockData(blk);
          if (!data.commentText || !data.authorFold) continue;
          if (data.authorFold === senderFold || data.authorFold.includes(senderFold) || senderFold.includes(data.authorFold)) {
            commentText = data.commentText;
            canonicalUrl = canonicalUrl || data.canonicalUrl;
            break;
          }
        }
      }

      if (!commentText) {
        for (const blk of commentBlocks) {
          const blkFold = fold(blk.innerText || '');
          const ariaFold = fold(blk.getAttribute('aria-label') || '');
          const matchesSender = !senderFold || blkFold.includes(senderFold) || ariaFold.includes(senderFold);
          if (!matchesSender) continue;
          const data = extractCommentBlockData(blk);
          if (data.commentText) {
            commentText = data.commentText;
            canonicalUrl = canonicalUrl || data.canonicalUrl;
            break;
          }
        }
      }
    }

    // Canonical post URL (không chứa comment_id) nếu tìm được trong bài viết
    let postUrl = '';
    const postLinkEl = [...scopeRoot.querySelectorAll('a[href*="/posts/"], a[href*="/permalink/"], a[href*="story_fbid="], a[href*="/videos/"]')].find(a => !/comment_id=/i.test(a.getAttribute('href') || ''));
    if (postLinkEl) postUrl = postLinkEl.href || '';

    return {
      commentText,
      postSnippet,
      groupName,
      canonicalUrl,
      postUrl
    };
  } catch (_) {
    return { commentText: '', postSnippet: '', groupName: '', canonicalUrl: '', postUrl: '' };
  }
}

async function waitForTabCompleteAndSettle(tabId, maxWaitMs = 15000, settleMs = 2000) {
  const deadline = Date.now() + maxWaitMs;
  while (Date.now() < deadline && !fbNotifyScanStop) {
    const t = await chrome.tabs.get(tabId).catch(() => null);
    if (!t) return false;
    if (t.status === 'complete') break;
    await sleepMs(350);
  }
  if (fbNotifyScanStop) return false;
  await sleepMs(settleMs);
  return true;
}

async function doesActiveFbCookieMatch(expectedCUser = '') {
  const target = String(expectedCUser || '').trim();
  if (!target || globalThis.__NTD_TEST_ENV__) return true;
  try {
    const cookies = await chrome.cookies.getAll({ domain: 'facebook.com' }).catch(() => []);
    const live = cookies.find(c => c.name === 'c_user')?.value || '';
    if (!live) return false;
    return String(live).trim() === target;
  } catch (_) {
    return true;
  }
}

async function scanAccountInteractionsInTab(acc, tabId, expectedCUser = '', scanOpts = {}) {
  const collected = [];
  const baseAccountMeta = {
    accountId: acc.id,
    accountName: acc.name || 'Tài khoản Facebook',
    accountType: acc.type === 'fanpage' ? 'fanpage' : 'personal',
    accountFbId: String(acc.pageId || acc.fbId || '')
  };

  if (!(await doesActiveFbCookieMatch(expectedCUser))) return collected;

  const isAutoMode = Boolean(fbNotifyScanIsAuto || scanOpts?.isAuto);
  const shouldAbortForBusyFb = async () => {
    if (fbNotifyScanStop) return true;
    if (!isAutoMode) return false;
    const midBusy = await getActiveFacebookProcessStatus({ ignoreNotifyScan: true });
    if (midBusy.busy) {
      fbNotifyScanStop = true;
      await deferAutoFbNotifyScan(midBusy.reason).catch(() => {});
      return true;
    }
    return false;
  };

  if (await shouldAbortForBusyFb()) return collected;

  // Tải trước các thông báo đã có hôm nay của nick này để tránh mở lại tab chi tiết cho mục trùng
  let existingTodayItems = [];
  let effectiveDedupeDaily = typeof scanOpts?.dedupeDaily === 'boolean' ? scanOpts.dedupeDaily : true;
  try {
    const username = await resolveWorkerNotificationOwner();
    const { fbNotifications = [], fbNotificationsOwner = '', fbNotifyDedupeDaily = true } = await chrome.storage.local.get([
      'fbNotifications',
      'fbNotificationsOwner',
      'fbNotifyDedupeDaily'
    ]);
    if (typeof scanOpts?.dedupeDaily !== 'boolean') {
      effectiveDedupeDaily = fbNotifyDedupeDaily !== false;
    }
    if (effectiveDedupeDaily && Array.isArray(fbNotifications)) {
      const canAdopt = !username || !fbNotificationsOwner || normalizeNotificationOwner(fbNotificationsOwner) === username;
      const scoped = username
        ? filterNotificationsByViewerAccess(fbNotifications, { username, role: 'member' }, { allowUnownedLegacy: canAdopt })
        : fbNotifications;
      existingTodayItems = scoped
        .filter(x => x && (x.accountId === acc.id || (baseAccountMeta.accountFbId && x.accountFbId === baseAccountMeta.accountFbId)))
        .map(x => ({ ...x, ownerUsername: normalizeNotificationOwner(x.ownerUsername) || username }));
      baseAccountMeta.ownerUsername = username;
    }
  } catch (_) {}

  const isAlreadyCapturedTodayWithPreview = (cand) => {
    if (!effectiveDedupeDaily || !existingTodayItems.length) return false;
    const probe = { ...baseAccountMeta, ...cand, createdAt: Date.now(), updatedAt: Date.now() };
    return existingTodayItems.some(prev => {
      if (!isSameDayNotificationDuplicate(prev, probe)) return false;
      if (prev.deleted) return true;
      if (isInvalidNotificationGroupName(prev.groupName)) return false;
      return !hasGenericNotificationPreviewOnly(prev);
    });
  };

  if (!scanOpts?.skipInitialNotifNav) {
    await chrome.tabs.update(tabId, { url: 'https://www.facebook.com/notifications/', active: false }).catch(() => {});
  }
  const readyNotif = await waitForTabCompleteAndSettle(tabId, 16000, globalThis.__NTD_TEST_ENV__ ? 60 : 2200);
  const notifTabInfo = await chrome.tabs.get(tabId).catch(() => null);
  if (notifTabInfo?.url && /(?:\/index\.php\?.*next=|\/login\b|\/checkpoint\b)/i.test(notifTabInfo.url)) {
    collected.__authExpired = true;
    return collected;
  }
  if (readyNotif && !fbNotifyScanStop && (await doesActiveFbCookieMatch(expectedCUser))) {
    if (acc.type === 'fanpage' && (acc.pageId || acc.fbId) && typeof runPageProfileSwitcher === 'function') {
      await chrome.scripting.executeScript({
        target: { tabId },
        func: runPageProfileSwitcher,
        args: [String(acc.pageId || acc.fbId), String(acc.name || '')]
      }).catch(() => {});
      await sleepMs(1400);
    }
    const trackedMap = await getTrackedPostIdsByAccount();
    const trackedMetaByPostId = await getTrackedPostMetaByAccount(acc.id);
    const trackedIdsForAcc = Array.from(trackedMap.get(acc.id) || []);
    const notifRes = await chrome.scripting.executeScript({
      target: { tabId },
      func: extractFbNotificationsDomScript,
      args: [acc.name || '', acc.type === 'fanpage' ? 'fanpage' : 'personal', trackedIdsForAcc]
    }).catch(() => []);
    const items = Array.isArray(notifRes?.[0]?.result) ? notifRes[0].result : [];

    // Gắn sẵn ngữ cảnh bài đăng đã lưu (nếu có) và trỏ trực tiếp vào link bình luận để lấy nguyên văn nội dung khách bình luận + nội dung bài viết
    let detailFetchedComments = 0;
    for (const rawIt of items) {
      if (await shouldAbortForBusyFb()) return collected;
      const it = { ...rawIt };
      if (!it.groupName && it.type === 'comment') {
        it.groupName = extractGroupNameFromNotifText(it.snippet || '');
      }
      it.groupName = sanitizeNotificationGroupName(it.groupName);

      const pid = String(it.postId || extractPostIdentityFromUrl(it.targetUrl || it.postUrl || '') || '').toLowerCase();
      if (pid && trackedMetaByPostId.has(pid)) {
        const meta = trackedMetaByPostId.get(pid);
        if (meta.postSnippet) it.postSnippet = meta.postSnippet;
        const safeMetaGroup = sanitizeNotificationGroupName(meta.groupName);
        if (safeMetaGroup) it.groupName = safeMetaGroup;
        if (meta.postUrl && !it.postUrl) it.postUrl = meta.postUrl;
      }

      if (
        it.type === 'comment' &&
        (it.needsDetailFetch || hasGenericNotificationPreviewOnly(it) || !it.postSnippet) &&
        !isAlreadyCapturedTodayWithPreview(it) &&
        detailFetchedComments < 10 &&
        it.targetUrl &&
        !fbNotifyScanStop &&
        (await doesActiveFbCookieMatch(expectedCUser))
      ) {
        detailFetchedComments++;
        await chrome.tabs.update(tabId, { url: it.targetUrl, active: false }).catch(() => {});
        const readyCmt = await waitForTabCompleteAndSettle(tabId, 13000, 2200);
        if (readyCmt && !fbNotifyScanStop && (await doesActiveFbCookieMatch(expectedCUser))) {
          const detailRes = await chrome.scripting.executeScript({
            target: { tabId },
            func: extractFbCommentDetailDomScript,
            args: [it.senderName || '', it.commentId || '']
          }).catch(() => []);
          const detail = detailRes?.[0]?.result;
          if (detail) {
            it.detailFetched = true;
            if (detail.commentText) {
              it.snippet = detail.commentText;
              const mergedPhones = extractPhonesFromText(`${it.senderName || ''} ${it.snippet}`);
              it.phones = mergedPhones;
              it.hasPhone = mergedPhones.length > 0;
            }
            if (detail.postSnippet && !it.postSnippet) it.postSnippet = detail.postSnippet;
            const safeDetailGroup = sanitizeNotificationGroupName(detail.groupName);
            if (safeDetailGroup && !it.groupName) it.groupName = safeDetailGroup;
            if (detail.canonicalUrl) {
              it.targetUrl = normalizeFacebookTargetUrl(detail.canonicalUrl) || it.targetUrl;
            }
            if (detail.postUrl && (!it.postUrl || /comment_id=/i.test(it.postUrl))) {
              it.postUrl = normalizeFacebookTargetUrl(detail.postUrl) || it.postUrl;
            }
          }
        }
      }

      collected.push({ ...baseAccountMeta, ...it });
    }
  }

  // Tạm dừng quét tin nhắn Messenger khi ENABLE_FB_MESSENGER_SCAN = false (vẫn giữ nguyên source code để phát triển sau)
  if (ENABLE_FB_MESSENGER_SCAN && !(await shouldAbortForBusyFb()) && !fbNotifyScanStop && (await doesActiveFbCookieMatch(expectedCUser))) {
    await chrome.tabs.update(tabId, { url: 'https://www.facebook.com/messages/', active: false }).catch(() => {});
    const readyMsg = await waitForTabCompleteAndSettle(tabId, 16000, 2600);
    const parentAcc = (acc.type === 'fanpage' && acc.parentAccountId)
      ? (await readAccounts()).find(p => p.id === acc.parentAccountId)
      : null;
    const effectivePin = String(acc.messengerPin || parentAcc?.messengerPin || '').replace(/\s+/g, '').trim();
    if (readyMsg && !fbNotifyScanStop && (await doesActiveFbCookieMatch(expectedCUser))) {
      const pinState = await handleMessengerPinOnTab(tabId, effectivePin, true);
      if (pinState.hasPinPrompt && !pinState.cleared && !effectivePin) {
        await sleepMs(900);
      } else if (pinState.attempted && pinState.cleared) {
        // Chờ thêm ngắn để Messenger giải mã & render lại các đoạn chat vừa mở khóa bằng PIN
        await sleepMs(1800);
      }

      const msgRes = await chrome.scripting.executeScript({
        target: { tabId },
        func: extractFbMessagesDomScript,
        args: [false]
      }).catch(() => []);
      const items = Array.isArray(msgRes?.[0]?.result) ? msgRes[0].result : [];

      // Với tin nhắn E2EE / thread chưa hiển thị nội dung xem trước ở cột trái: mở trực tiếp link hội thoại để đọc tin nhắn mới nhất của khách
      let detailFetchedMsgs = 0;
      for (const rawIt of items) {
        if (await shouldAbortForBusyFb()) return collected;
        const it = { ...rawIt };
        if (
          it.needsDetailFetch &&
          !isAlreadyCapturedTodayWithPreview(it) &&
          detailFetchedMsgs < 5 &&
          it.targetUrl &&
          !fbNotifyScanStop &&
          (await doesActiveFbCookieMatch(expectedCUser))
        ) {
          detailFetchedMsgs++;
          await chrome.tabs.update(tabId, { url: it.targetUrl, active: false }).catch(() => {});
          const readyThread = await waitForTabCompleteAndSettle(tabId, 13000, 2400);
          if (readyThread && !fbNotifyScanStop && (await doesActiveFbCookieMatch(expectedCUser))) {
            if (!pinState.hasPinPrompt || effectivePin) {
              const threadPin = await handleMessengerPinOnTab(tabId, effectivePin, true).catch(() => null);
              if (threadPin?.attempted && threadPin?.cleared) {
                await sleepMs(1200);
              }
            }
            const threadRes = await chrome.scripting.executeScript({
              target: { tabId },
              func: extractFbMessageThreadDetailDomScript,
              args: [it.senderName || '']
            }).catch(() => []);
            const fetchedSnippet = String(threadRes?.[0]?.result?.snippet || '').trim();
            if (fetchedSnippet) {
              it.snippet = it.isRequestsPage ? `[Tin nhắn đang chờ] ${fetchedSnippet}` : fetchedSnippet;
            }
          }
        }
        collected.push({ ...baseAccountMeta, ...it });
      }

      // Quét thêm hộp thư Tin nhắn đang chờ (khách lạ từ bài spam group thường rơi vào đây)
      if (!(await shouldAbortForBusyFb()) && !fbNotifyScanStop && (await doesActiveFbCookieMatch(expectedCUser))) {
        await chrome.tabs.update(tabId, { url: 'https://www.facebook.com/messages/requests/', active: false }).catch(() => {});
        const readyReq = await waitForTabCompleteAndSettle(tabId, 12000, 2000);
        if (readyReq && !fbNotifyScanStop && (await doesActiveFbCookieMatch(expectedCUser))) {
          const reqRes = await chrome.scripting.executeScript({
            target: { tabId },
            func: extractFbMessagesDomScript,
            args: [true]
          }).catch(() => []);
          const reqItems = Array.isArray(reqRes?.[0]?.result) ? reqRes[0].result : [];
          let detailFetchedReq = 0;
          for (const rawReq of reqItems) {
            if (await shouldAbortForBusyFb()) return collected;
            const it = { ...rawReq };
            if (
              it.needsDetailFetch &&
              !isAlreadyCapturedTodayWithPreview(it) &&
              detailFetchedReq < 3 &&
              it.targetUrl &&
              !fbNotifyScanStop &&
              (await doesActiveFbCookieMatch(expectedCUser))
            ) {
              detailFetchedReq++;
              await chrome.tabs.update(tabId, { url: it.targetUrl, active: false }).catch(() => {});
              const readyThread = await waitForTabCompleteAndSettle(tabId, 12000, 2200);
              if (readyThread && !fbNotifyScanStop && (await doesActiveFbCookieMatch(expectedCUser))) {
                const threadRes = await chrome.scripting.executeScript({
                  target: { tabId },
                  func: extractFbMessageThreadDetailDomScript,
                  args: [it.senderName || '']
                }).catch(() => []);
                const fetchedSnippet = String(threadRes?.[0]?.result?.snippet || '').trim();
                if (fetchedSnippet) {
                  it.snippet = `[Tin nhắn đang chờ] ${fetchedSnippet}`;
                }
              }
            }
            collected.push({ ...baseAccountMeta, ...it });
          }
        }
      }

      if (pinState.hasPinPrompt && !pinState.cleared && (pinState.wrongPin || !effectivePin || items.length === 0)) {
        const hasSavedPin = Boolean(effectivePin);
        const isWrong = Boolean(pinState.wrongPin) || (hasSavedPin && Boolean(pinState.attempted));
        const fillFailed = hasSavedPin && !isWrong;
        const pinStatus = isWrong ? 'wrong_pin' : (fillFailed ? 'pin_fill_failed' : 'missing_pin');
        collected.push({
          ...baseAccountMeta,
          id: `pin|${acc.id}|${pinStatus}`,
          type: 'pin',
          pinStatus,
          senderName: isWrong
            ? 'Sai Mã PIN Messenger'
            : (fillFailed ? 'Không tự nhập được Mã PIN Messenger' : 'Messenger yêu cầu Mã PIN'),
          snippet: isWrong
            ? 'Mã PIN Messenger đã lưu không mở khóa được đoạn chat mã hóa đầu cuối. Hãy kiểm tra lại Mã PIN trong Quản lý tài khoản (⚙️).'
            : (fillFailed
                ? 'Nick đã lưu Mã PIN nhưng không tự điền được vào hộp thoại PIN của Facebook. Hãy bấm "Mở nick trả lời" để mở khóa trực tiếp.'
                : 'Nick đang bật Mã PIN khôi phục tin nhắn (E2EE) và chưa lưu Mã PIN. Vào Quản lý tài khoản bấm ⚙️ để lưu Mã PIN 6 số cho nick này.'),
          targetUrl: 'https://www.facebook.com/messages/',
          postUrl: '',
          timeLabel: 'Vừa kiểm tra'
        });
      } else if (!pinState.hasPinPrompt || pinState.cleared) {
        await resolveAccountPinAlerts(acc.id).catch(() => {});
      }
    }
  }

  return collected;
}

const _passiveInteractionCheckedAt = new Map();
function shouldTriggerPassiveInteractionCheck(accountId) {
  if (globalThis.__NTD_TEST_ENV__ || isWebEmbeddedWorker || fbNotifyScanRunning) return false;
  const last = _passiveInteractionCheckedAt.get(accountId) || 0;
  return Date.now() - last > 10 * 60 * 1000;
}

async function runPassiveInteractionCheckForAccount(accountId) {
  if (fbNotifyScanRunning || fbNotifyScanStarting) return;
  fbNotifyScanStarting = true;
  _passiveInteractionCheckedAt.set(accountId, Date.now());
  let tabId = null;
  let acquiredRunning = false;
  let passivePreScanTabIds = null;
  try {
    try {
      const st = await chrome.storage.local.get(['fbNotifyAutoScanEnabled', 'license']).catch(() => ({}));
      if (st?.fbNotifyAutoScanEnabled === false) return;
      if (String(st?.license?.role || '').toLowerCase() === 'intern') return;
    } catch (_) {}
    const activeFb = await getActiveFacebookProcessStatus();
    if (activeFb.busy) return;
    const accounts = await readAccounts();
    const acc = accounts.find(a => a.id === accountId);
    if (!acc) return;
    const parentAcc = (acc.type === 'fanpage' && acc.parentAccountId)
      ? accounts.find(p => p.id === acc.parentAccountId)
      : null;
    const expectedCUser = parseUniversalCookies((acc.cookies && acc.cookies.trim()) ? acc.cookies : (parentAcc?.cookies || ''))['c_user'] || acc.fbId || '';
    const runId = ++fbNotifyScanRunId;
    fbNotifyScanRunning = true;
    fbNotifyScanStop = false;
    fbNotifyScanIsAuto = true;
    acquiredRunning = true;
    fbNotifyScanStarting = false;

    const recheckBusy = await getActiveFacebookProcessStatus({ ignoreNotifyScan: true });
    if (recheckBusy.busy || fbNotifyScanStop || fbNotifyScanRunId !== runId) return;
    await closeFbNotifyScanTabs();
    passivePreScanTabIds = new Set(
      ((await chrome.tabs?.query?.({}).catch(() => [])) || []).map(t => t?.id).filter(Boolean)
    );
    const tab = await chrome.tabs.create({ url: 'https://www.facebook.com/notifications/', active: false });
    tabId = tab?.id || null;
    if (!tabId) return;
    await registerFbNotifyScanTab(tabId, { isPrimary: true });
    if (fbNotifyScanStop || fbNotifyScanRunId !== runId) return;
    await chrome.tabs.update(tabId, { autoDiscardable: false }).catch(() => {});
    const items = await scanAccountInteractionsInTab(acc, tabId, expectedCUser, { isAuto: true, skipInitialNotifNav: true });
    if (items.length > 0 && !fbNotifyScanStop && fbNotifyScanRunId === runId) {
      await persistFbNotifications(items, { notifyZalo: true });
    }
  } catch (_) {
  } finally {
    fbNotifyScanStarting = false;
    await closeFbNotifyScanTabs(tabId, { preScanTabIds: passivePreScanTabIds });
    if (acquiredRunning) {
      fbNotifyScanRunning = false;
      fbNotifyScanStop = false;
      fbNotifyScanIsAuto = false;
    }
  }
}

async function startFbNotificationScan(targetAccountIds = [], directAccounts = [], scanOptions = {}) {
  if (isWebEmbeddedWorker && !globalThis.__NTD_TEST_ENV__) {
    return {
      ok: false,
      error: 'Tính năng quét thông báo Facebook chỉ chạy qua Chrome Extension NTD Agency. Vui lòng bật hoặc Reload Extension rồi thử lại.'
    };
  }
  if (fbNotifyScanRunning || fbNotifyScanStarting) {
    return { ok: false, error: 'Tiến trình quét thông báo & tin nhắn đang chạy.' };
  }
  fbNotifyScanStarting = true;

  let targets = [];
  let accounts = [];
  let preScanFbCookies = [];
  const isAutoScan = Boolean(scanOptions?.isAuto);
  let runId = 0;

  try {
    if (typeof scanOptions?.dedupeDaily === 'boolean') {
      await chrome.storage.local.set({ fbNotifyDedupeDaily: scanOptions.dedupeDaily }).catch(() => {});
    }
    const activeFb = await getActiveFacebookProcessStatus({ ignoreNotifyScan: true });
    if (activeFb.busy) {
      return {
        ok: false,
        busy: true,
        error: `${activeFb.reason}. Hãy tạm dừng hoặc đợi tiến trình Facebook hoàn tất rồi quét để tránh xung đột Cookie.`
      };
    }

    accounts = await readAccounts();
    if (Array.isArray(directAccounts) && directAccounts.length > 0) {
      if (accounts.length === 0) {
        accounts = directAccounts;
      } else {
        const mergedMap = new Map(accounts.map(a => [a.id, a]));
        for (const da of directAccounts) {
          if (!da?.id) continue;
          const cur = mergedMap.get(da.id);
          mergedMap.set(da.id, cur ? { ...cur, ...da, messengerPin: da.messengerPin || cur.messengerPin || null, cookies: da.cookies || cur.cookies || '' } : da);
        }
        accounts = Array.from(mergedMap.values());
      }
    }
    const idSet = new Set(Array.isArray(targetAccountIds) ? targetAccountIds.filter(Boolean) : []);
    targets = accounts.filter(a => {
      if (!a) return false;
      if (idSet.size > 0 && !idSet.has(a.id)) return false;
      if (a.type === 'fanpage') {
        const parent = a.parentAccountId ? accounts.find(p => p.id === a.parentAccountId) : null;
        return Boolean((a.cookies && a.cookies.trim()) || (parent?.cookies && parent.cookies.trim()));
      }
      return Boolean(a.cookies && a.cookies.trim());
    });

    if (!targets.length) {
      return { ok: false, error: 'Không có tài khoản Facebook nào có Cookie hợp lệ để quét.' };
    }

    // Ghi nhận session Facebook đang mở tay trước khi quét để khôi phục lại sau khi xong
    if (targets.length >= 1 && !globalThis.__NTD_TEST_ENV__) {
      try {
        const existingCookies = await chrome.cookies.getAll({}).catch(() => []);
        preScanFbCookies = existingCookies.filter(c => c.domain && (c.domain.includes('facebook.com') || c.domain.includes('fb.com')));
      } catch (_) {}
    }

    runId = ++fbNotifyScanRunId;
    fbNotifyScanRunning = true;
    fbNotifyScanStop = false;
    fbNotifyScanAbortedForPreemption = false;
    fbNotifyScanIsAuto = isAutoScan;
    fbNotifyScanStatus = {
      running: true,
      isAuto: isAutoScan,
      currentIndex: 0,
      totalAccounts: targets.length,
      currentAccountName: '',
      foundCount: 0,
      skippedCount: 0,
      expiredAccounts: [],
      stoppedByUser: false,
      lastScanAt: Date.now(),
      error: null
    };
    await chrome.storage.local.set({ fbNotifyScanStatus }).catch(() => {});
    broadcastFbNotifyEvent({ type: 'FB_NOTIFY_SCAN_PROGRESS', status: fbNotifyScanStatus });
  } finally {
    fbNotifyScanStarting = false;
  }

  const isCancelled = () => fbNotifyScanStop || fbNotifyScanRunId !== runId || fbNotifyScanAbortedForPreemption;

  const runPromise = (async () => {
    let totalFound = 0;
    let totalSkipped = 0;
    let preScanTabIds = null;
    startFbNotifyKeepAlive();
    try {
      // Đảm bảo đóng sạch mọi tab quét cũ còn sót (kể cả từ phiên trước khi SW bị tắt) trước khi bắt đầu vòng lặp từng tài khoản
      await closeFbNotifyScanTabs();
      preScanTabIds = new Set(
        ((await chrome.tabs?.query?.({}).catch(() => [])) || []).map(t => t?.id).filter(Boolean)
      );

      for (let i = 0; i < targets.length && !isCancelled(); i++) {
        if (isAutoScan) {
          const midBusy = await getActiveFacebookProcessStatus({ ignoreNotifyScan: true });
          if (midBusy.busy) {
            await deferAutoFbNotifyScan(midBusy.reason).catch(() => {});
            break;
          }
        }
        const acc = targets[i];
        fbNotifyScanStatus = {
          ...fbNotifyScanStatus,
          running: true,
          currentIndex: i + 1,
          currentAccountName: acc.name || 'Tài khoản'
        };
        await chrome.storage.local.set({ fbNotifyScanStatus }).catch(() => {});
        broadcastFbNotifyEvent({ type: 'FB_NOTIFY_SCAN_PROGRESS', status: fbNotifyScanStatus });

        let accTabId = null;
        try {
          // Chắc chắn tab tài khoản trước (và mọi tab con phát sinh) đã đóng hẳn trước khi đổi Cookie và mở tab cho tài khoản này
          await closeFbNotifyScanTabs(null, { preScanTabIds });

          const parentAcc = (acc.type === 'fanpage' && acc.parentAccountId)
            ? accounts.find(p => p.id === acc.parentAccountId)
            : accounts.find(p => p.type !== 'fanpage' && p.cookies);
          const effectiveCookies = (acc.cookies && acc.cookies.trim()) ? acc.cookies : (parentAcc?.cookies || '');
          const cookieObj = sanitizeFacebookCookieObj(parseUniversalCookies(effectiveCookies));
          if (!cookieObj?.c_user || !cookieObj?.xs) {
            if (!Array.isArray(fbNotifyScanStatus.expiredAccounts)) fbNotifyScanStatus.expiredAccounts = [];
            if (!fbNotifyScanStatus.expiredAccounts.includes(acc.name || acc.id)) {
              fbNotifyScanStatus.expiredAccounts.push(acc.name || acc.id);
            }
            continue;
          }

          const proxyToUse = acc.proxy || parentAcc?.proxy || null;
          if (isCancelled() || fbLoginInProgressCount > 0 || activeSessionSwitchCount > 0) break;
          await ensureAccountProxyReady(proxyToUse, acc.name);
          if (isCancelled() || fbLoginInProgressCount > 0 || activeSessionSwitchCount > 0) break;

          await clearFacebookCookiesOnly(false);
          if (isCancelled() || fbLoginInProgressCount > 0 || activeSessionSwitchCount > 0) break;
          await clearFacebookStorageForSwitch();
          await sleepMs(globalThis.__NTD_TEST_ENV__ ? 20 : 200);
          if (isCancelled() || fbLoginInProgressCount > 0 || activeSessionSwitchCount > 0) break;
          await injectCookies(cookieObj);
          await sleepMs(globalThis.__NTD_TEST_ENV__ ? 20 : 250);
          if (isCancelled() || fbLoginInProgressCount > 0 || activeSessionSwitchCount > 0) break;

          const pageId = acc.type === 'fanpage' ? String(acc.pageId || acc.fbId || '') : null;
          if (acc.type === 'fanpage' && pageId) {
            await chrome.cookies.set({
              url: 'https://www.facebook.com/',
              domain: '.facebook.com',
              name: 'i_user',
              value: pageId,
              path: '/',
              secure: true,
              sameSite: 'no_restriction'
            }).catch(() => {});
          } else {
            await chrome.cookies.remove({ url: 'https://www.facebook.com/', name: 'i_user' }).catch(() => {});
          }

          if (isCancelled()) break;

          // Mở đúng 1 tab Facebook riêng cho tài khoản hiện tại, lưu bền vào storage để không bao giờ rò rỉ tab nếu SW khởi động lại
          const accTab = await chrome.tabs.create({ url: 'https://www.facebook.com/notifications/', active: false });
          accTabId = accTab?.id || null;
          if (!accTabId) continue;
          await registerFbNotifyScanTab(accTabId, { isPrimary: true });
          if (isCancelled()) break;
          await chrome.tabs.update(accTabId, { autoDiscardable: false }).catch(() => {});

          const items = await scanAccountInteractionsInTab(acc, accTabId, cookieObj.c_user, {
            ...scanOptions,
            skipInitialNotifNav: true
          });
          if (items?.__authExpired) {
            if (!Array.isArray(fbNotifyScanStatus.expiredAccounts)) fbNotifyScanStatus.expiredAccounts = [];
            if (!fbNotifyScanStatus.expiredAccounts.includes(acc.name || acc.id)) {
              fbNotifyScanStatus.expiredAccounts.push(acc.name || acc.id);
            }
          }
          if (items.length > 0 && !isCancelled()) {
            const { newlyAdded, skippedDuplicates = 0 } = await persistFbNotifications(items, {
              notifyZalo: true,
              dedupeDaily: typeof scanOptions?.dedupeDaily === 'boolean' ? scanOptions.dedupeDaily : undefined
            });
            totalFound += newlyAdded.length;
            totalSkipped += skippedDuplicates;
            fbNotifyScanStatus.foundCount = totalFound;
            fbNotifyScanStatus.skippedCount = totalSkipped;
            await chrome.storage.local.set({ fbNotifyScanStatus }).catch(() => {});
            broadcastFbNotifyEvent({ type: 'FB_NOTIFY_SCAN_PROGRESS', status: fbNotifyScanStatus });
          }
        } catch (accErr) {
          console.warn('[FbNotifyScan] Lỗi quét nick:', acc.name, accErr?.message || accErr);
        } finally {
          // Tự động tắt tab của tài khoản vừa quét xong (và mọi tab con phát sinh) trước khi mở tab mới cho tài khoản tiếp theo
          await closeFbNotifyScanTabs(accTabId, { preScanTabIds });
          if (!isCancelled() && i < targets.length - 1) {
            await sleepMs(globalThis.__NTD_TEST_ENV__ ? 15 : 250);
          }
        }
      }
    } catch (e) {
      if (fbNotifyScanRunId === runId) {
        fbNotifyScanStatus.error = e?.message || 'Lỗi quét thông báo';
      }
    } finally {
      stopFbNotifyKeepAlive();
      await closeFbNotifyScanTabs(null, { preScanTabIds });
      const wasPreemptedOrCancelled = Boolean(
        fbNotifyScanAbortedForPreemption ||
        fbNotifyScanStop ||
        fbNotifyScanRunId !== runId
      );
      const otherFbBusyNow = wasPreemptedOrCancelled
        ? { busy: true }
        : await getActiveFacebookProcessStatus({ ignoreNotifyScan: true }).catch(() => ({ busy: false }));
      const safeToRestorePreScanSession = Boolean(
        !wasPreemptedOrCancelled &&
        !otherFbBusyNow.busy &&
        fbLoginInProgressCount === 0 &&
        activeSessionSwitchCount === 0
      );
      if (safeToRestorePreScanSession) {
        if (preScanFbCookies.some(c => c.name === 'c_user')) {
          try {
            await clearFacebookCookiesOnly(false);
            const restoreMap = {};
            for (const ck of preScanFbCookies) {
              if (!restoreMap[ck.name] || ck.domain.startsWith('.')) restoreMap[ck.name] = ck.value;
            }
            await injectCookies(sanitizeFacebookCookieObj(restoreMap));
            if (restoreMap.i_user) {
              await chrome.cookies.set({ url: 'https://www.facebook.com/', domain: '.facebook.com', name: 'i_user', value: restoreMap.i_user, path: '/', secure: true, sameSite: 'no_restriction' }).catch(() => {});
            }
          } catch (_) {}
        }
        await clearExtensionProxy().catch(() => {});
      }
      if (fbNotifyScanActiveRunPromise === runPromise) {
        fbNotifyScanActiveRunPromise = null;
      }
      if (fbNotifyScanRunId === runId) {
        fbNotifyScanRunning = false;
        fbNotifyScanStop = false;
        fbNotifyScanIsAuto = false;
        fbNotifyScanAbortedForPreemption = false;
        fbNotifyScanStatus = {
          ...fbNotifyScanStatus,
          running: false,
          isAuto: false,
          lastScanAt: Date.now()
        };
        await chrome.storage.local.set({ fbNotifyScanStatus }).catch(() => {});
        broadcastFbNotifyEvent({ type: 'FB_NOTIFY_SCAN_DONE', status: fbNotifyScanStatus });
      }
    }
  })();
  fbNotifyScanActiveRunPromise = runPromise;

  return { ok: true, started: true, isAuto: isAutoScan, totalAccounts: targets.length };
}

async function stopFbNotificationScan() {
  const persistedTabs = await readPersistedFbNotifyTabIds();
  const wasRunning = Boolean(
    fbNotifyScanRunning ||
    fbNotifyScanStarting ||
    fbNotifyScanTabId ||
    fbNotifyScanActiveTabIds.size > 0 ||
    persistedTabs.length > 0
  );
  fbNotifyScanRunId++;
  fbNotifyScanStop = true;
  fbNotifyScanRunning = false;
  fbNotifyScanStarting = false;
  fbNotifyScanIsAuto = false;
  stopFbNotifyKeepAlive();
  await closeFbNotifyScanTabs();
  fbNotifyScanStatus = { ...fbNotifyScanStatus, running: false, isAuto: false, stoppedByUser: true };
  await chrome.storage.local.set({ fbNotifyScanStatus }).catch(() => {});
  broadcastFbNotifyEvent({ type: 'FB_NOTIFY_SCAN_DONE', status: fbNotifyScanStatus });
  return { ok: true, stopped: true, wasRunning };
}

let _groupListCleanupQueue = Promise.resolve();
async function autoRemoveFailedGroupUrl({ groupUrl = '', accountId = '', isGlobalGroupDefect = false } = {}) {
  if (!groupUrl) return { removedAny: false, removedLocations: [] };
  const run = async () => {
    const st = await chrome.storage.local.get([
      'accounts',
      'groupCategories',
      'draft',
      'scheduledPostJobs',
      'lastSelectedCategory'
    ]);
    const res = removeGroupUrlFromCollectionData({
      groupUrl,
      accountId,
      isGlobalGroupDefect,
      accounts: Array.isArray(st.accounts) ? st.accounts : [],
      groupCategories: Array.isArray(st.groupCategories) ? st.groupCategories : [],
      draft: st.draft || null,
      scheduledPostJobs: Array.isArray(st.scheduledPostJobs) ? st.scheduledPostJobs : [],
      lastSelectedCategory: st.lastSelectedCategory || ''
    });

    if (!res.removedAny) return res;

    const toSet = {};
    if (res.changedKeys.includes('accounts')) toSet.accounts = res.accounts;
    if (res.changedKeys.includes('groupCategories')) toSet.groupCategories = res.groupCategories;
    if (res.changedKeys.includes('draft')) toSet.draft = res.draft;
    if (res.changedKeys.includes('scheduledPostJobs')) toSet.scheduledPostJobs = res.scheduledPostJobs;

    if (Object.keys(toSet).length > 0) {
      await chrome.storage.local.set(toSet);
    }

    if (!globalThis.__NTD_TEST_ENV__) {
      const syncKeys = res.changedKeys.filter(k => ['accounts', 'groupCategories', 'draft', 'scheduledPostJobs'].includes(k));
      if (syncKeys.length > 0) {
        const username = await resolveActiveSyncUsername().catch(() => '');
        if (username) {
          await pushLocalChangesToSupabase(username, syncKeys, {
            allowReduce: true,
            ...(toSet.accounts ? { accounts: toSet.accounts } : {}),
            ...(toSet.groupCategories ? { groupCategories: toSet.groupCategories } : {}),
            ...(toSet.draft ? { draft: toSet.draft } : {}),
            ...(toSet.scheduledPostJobs ? { scheduledPostJobs: toSet.scheduledPostJobs } : {})
          }).catch(() => {});
        }
      }
      if (toSet.scheduledPostJobs) {
        await syncScheduleAlarms().catch(() => {});
      }
    }

    broadcastFbNotifyEvent({
      type: 'GROUP_AUTO_REMOVED',
      groupUrl,
      accountId,
      removedLocations: res.removedLocations
    });
    return res;
  };

  const p = _groupListCleanupQueue.then(run, run);
  _groupListCleanupQueue = p.catch(() => {});
  return p;
}

export async function getActiveFacebookProcessStatus(options = {}) {
  if (!options?.ignoreNotifyScan && (fbNotifyScanRunning || fbNotifyScanStarting)) {
    return { busy: true, reason: 'Đang quét tin nhắn & bình luận Facebook' };
  }
  if (warmupRunning) {
    return { busy: true, reason: 'Đang chạy Nuôi tài khoản Facebook' };
  }
  if (fbGroupScanRunning) {
    return { busy: true, reason: 'Đang quét SĐT Nhóm Facebook' };
  }
  if (postCommentRunning) {
    return { busy: true, reason: 'Đang chạy CMT lại bài viết đã đăng' };
  }
  if (groupSearchRunning) {
    return { busy: true, reason: 'Đang quét nhóm Facebook theo từ khóa' };
  }
  if (fbLoginInProgressCount > 0) {
    return { busy: true, reason: 'Đang đăng nhập tài khoản Facebook' };
  }
  if (activeSessionSwitchCount > 0) {
    return { busy: true, reason: 'Đang chuyển phiên đăng nhập Facebook' };
  }
  try {
    const [campaigns, schedRes] = await Promise.all([
      readCampaigns(),
      chrome.storage.local.get('scheduledPostJobs').catch(() => ({}))
    ]);
    const activeCamp = Object.values(campaigns || {}).some(c =>
      c && (c.state === 'running' || c.state === 'waiting' || Boolean(c.active))
    );
    if (activeCamp) {
      return { busy: true, reason: 'Đang chạy chiến dịch Đăng bài Facebook' };
    }
    const schedJobs = Array.isArray(schedRes?.scheduledPostJobs) ? schedRes.scheduledPostJobs : [];
    if (schedJobs.some(j => j && j.state === 'running')) {
      return { busy: true, reason: 'Đang chạy lịch hẹn Đăng bài Facebook' };
    }
  } catch (_) {}
  return { busy: false, reason: '' };
}

// ── Auto Comment (CMT lại bài viết đã đăng từ Nhật ký hoạt động) ────────────
let postCommentRunning = false;
let postCommentStop = false;
let postCommentCurrentTabId = null;
let postCommentStatus = {
  running: false,
  currentAccountIndex: 0,
  totalAccounts: 0,
  currentAccountName: '',
  currentStep: '',
  scannedPostsCount: 0,
  targetPostsTotal: 0,
  doneCount: 0,
  successCount: 0,
  failCount: 0,
  countdownSec: 0,
  startedAt: 0,
  finishedAt: 0,
  error: null
};

chrome.storage?.local?.get?.('postCommentStatus')?.then?.(st => {
  if (st?.postCommentStatus?.running) {
    postCommentStatus = { ...st.postCommentStatus, running: false, countdownSec: 0 };
    chrome.storage.local.set({ postCommentStatus }).catch(() => {});
  }
})?.catch?.(() => {});

function broadcastPostCommentEvent(payload) {
  try { chrome.runtime.sendMessage(payload).catch(() => {}); } catch (_) {}
  try {
    if (chrome.tabs?.query) {
      chrome.tabs.query({}, (tabs) => {
        if (!Array.isArray(tabs)) return;
        for (const t of tabs) {
          if (t?.id && t.url && (t.url.includes('vercel.app') || t.url.includes('github.io') || t.url.includes('localhost') || t.url.includes('127.0.0.1') || t.url.startsWith('chrome-extension://'))) {
            chrome.tabs.sendMessage(t.id, payload).catch(() => {});
          }
        }
      });
    }
  } catch (_) {}
}

function openActivityGroupPostsSectionDomScript() {
  try {
    const visible = el => {
      if (!el || !el.isConnected) return false;
      const st = getComputedStyle(el);
      if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return false;
      const r = el.getBoundingClientRect();
      return r.width > 12 && r.height > 12;
    };
    const main = document.querySelector('[role="main"]') || document.body;
    const mainText = (main?.innerText || '').replace(/\s+/g, ' ');

    // Kiểm tra đã ở trong danh sách "Bài viết và bình luận trong nhóm" hay chưa (có link permalink nhóm hoặc dòng "đã đăng trong")
    const hasPostLinks = Boolean(main.querySelector('a[href*="/groups/"][href*="/permalink/"], a[href*="/groups/"][href*="/posts/"], a[href*="story_fbid="]'));
    const hasPostVerb = /(?:đã đăng(?:\s+(?:một\s+)?(?:bài viết|ảnh|video|liên kết))?\s+trong|posted in|không có hoạt động nào|no activity to show)/i.test(mainText);
    const hasMenuLandingCards = /video trực tiếp của bạn|video bạn đã tìm kiếm|your live videos|videos you've watched/i.test(mainText);

    if ((hasPostLinks || hasPostVerb) && !hasMenuLandingCards) {
      return { ready: true, clicked: false };
    }

    const GROUP_POSTS_ITEM_RE = /^(?:bài viết và bình luận trong nhóm|posts and comments in groups|group posts and comments|your posts in groups)$/i;
    const isMatchLabel = (el) => {
      const t = (el.innerText || el.textContent || el.getAttribute?.('aria-label') || '').replace(/\s+/g, ' ').trim();
      return Boolean(t && t.length <= 75 && GROUP_POSTS_ITEM_RE.test(t));
    };

    // Ưu tiên tìm và bấm thẳng mục "Bài viết và bình luận trong nhóm" ở khung giữa ([role="main"]), rồi tới menu trái
    const searchScopes = [main, document];
    for (const scope of searchScopes) {
      const candidates = [...scope.querySelectorAll('a, [role="link"], [role="button"], [tabindex="0"], span, div')]
        .filter(el => visible(el) && isMatchLabel(el));

      // Sắp xếp ưu tiên thẻ a / role=button / role=link gần nhất với phần tử tương tác
      for (const el of candidates) {
        const clickable = el.closest('a, [role="link"], [role="button"], button, [tabindex="0"]') || el;
        if (!visible(clickable)) continue;
        clickable.scrollIntoView({ behavior: 'smooth', block: 'center' });
        clickable.click();
        return { ready: false, clicked: true, label: (el.innerText || '').trim() };
      }
    }

    // Nếu menu bên trái đang thu gọn mục "Hoạt động của bạn trên Facebook" -> mở rộng ra để tìm "Bài viết và bình luận trong nhóm"
    const EXPAND_RE = /^(?:hoạt động của bạn trên facebook|nhóm|your facebook activity|groups)$/i;
    const expandCandidates = [...document.querySelectorAll('[role="button"], button, a, [tabindex="0"]')].filter(el => {
      if (!visible(el) || el.closest('[role="main"]')) return false;
      const t = (el.innerText || el.getAttribute?.('aria-label') || '').replace(/\s+/g, ' ').trim();
      return Boolean(t && t.length <= 60 && EXPAND_RE.test(t));
    });
    if (expandCandidates.length > 0) {
      const target = expandCandidates[expandCandidates.length - 1];
      target.click();
      return { ready: false, clicked: true, expanded: true };
    }

    return { ready: false, clicked: false };
  } catch (_) {
    return { ready: false, clicked: false };
  }
}

function extractActivityLogGroupPostsDomScript(targetCount = 10, excludeKeys = []) {
  try {
    const excludeSet = new Set(Array.isArray(excludeKeys) ? excludeKeys : []);
    const seen = new Set();
    const collected = [];

    const REJECT_RE = /(đã bình luận về|đã trả lời bình luận|cũng đã bình luận|bày tỏ cảm xúc|đã thích|commented on|replied to|reacted to|liked a post)/i;
    const OWNED_RE = /(đã đăng(?:\s+(?:một\s+)?(?:bài viết|ảnh|hình ảnh|video|liên kết))?\s+trong|đã chia sẻ\s+.{0,60}\s+trong|đã thêm\s+.{0,40}\s+(?:vào|trong)\s+nhóm|posted in|shared\s+.{0,60}\s+in|added\s+.{0,40}\s+in)/i;

    const getPermalinkKey = (rawUrl) => {
      try {
        const u = new URL(rawUrl, 'https://www.facebook.com');
        const m = u.pathname.match(/\/groups\/([^/?#]+)\/(?:permalink|posts)\/([^/?#]+)/i);
        if (m) return `groups/${m[1].toLowerCase()}/permalink/${m[2].toLowerCase()}`;
        const sf = u.searchParams.get('story_fbid') || u.searchParams.get('multi_permalinks');
        const gid = u.searchParams.get('id');
        if (sf && gid) return `story/${gid.toLowerCase()}/${sf.split(',')[0].trim().toLowerCase()}`;
        return u.pathname.replace(/\/+$/, '').toLowerCase();
      } catch (_) {
        return '';
      }
    };

    const normalizePerma = (rawUrl) => {
      try {
        const u = new URL(rawUrl, 'https://www.facebook.com');
        const m = u.pathname.match(/^\/groups\/([^/?#]+)\/(?:permalink|posts)\/([^/?#]+)/i);
        if (m) return `https://www.facebook.com/groups/${m[1]}/permalink/${m[2]}/`;
        return `${u.origin}${u.pathname}${u.search}`;
      } catch (_) {
        return '';
      }
    };

    const main = document.querySelector('[role="main"]') || document.body;
    const allAnchors = [...main.querySelectorAll('a[href]')];
    for (const a of allAnchors) {
      if (collected.length >= targetCount) break;
      const href = a.href || a.getAttribute('href') || '';
      if (!href) continue;
      if (!/\/groups\/[^/]+\/(?:permalink|posts)\/|story_fbid=|multi_permalinks=/i.test(href)) continue;

      // Leo tối đa 7 cấp cha để gom trọn hàng chứa cả câu "đã đăng trong <Tên nhóm>" lẫn nút "Xem"
      let row = a.closest('[role="listitem"], [role="article"], [role="row"]');
      if (!row || !OWNED_RE.test((row.innerText || '').replace(/\s+/g, ' '))) {
        let cur = a.parentElement;
        for (let depth = 0; depth < 7 && cur && cur !== main && cur !== document.body; depth++) {
          const curTxt = (cur.innerText || '').replace(/\s+/g, ' ').trim();
          if (curTxt.length > 900) break;
          if (OWNED_RE.test(curTxt) || REJECT_RE.test(curTxt)) {
            row = cur;
            break;
          }
          cur = cur.parentElement;
        }
      }
      if (!row) row = a.parentElement?.parentElement?.parentElement || a.parentElement;
      const rowText = (row?.innerText || a.innerText || '').replace(/\s+/g, ' ').trim();
      const linkText = (a.innerText || a.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim();

      if (REJECT_RE.test(rowText)) continue;
      const hasOwnedVerb = OWNED_RE.test(rowText);
      const isXemBtn = /^(xem|view|see post|xem bài viết)$/i.test(linkText);
      if (!hasOwnedVerb && !isXemBtn) continue;

      const key = getPermalinkKey(href);
      if (!key || seen.has(key) || excludeSet.has(key)) continue;
      seen.add(key);

      let groupName = '';
      const grpMatch = rowText.match(/(?:đã đăng(?:\s+[^\n]{0,30})?\s+trong|đã chia sẻ[^\n]{0,40}\s+trong|posted in|shared[^\n]{0,40}\s+in)\s+([^•\n]{2,80}?)(?:\s+\d{1,2}:\d{2}|\s+xem\b|\s+view\b|$)/i);
      if (grpMatch && grpMatch[1]) {
        groupName = grpMatch[1].trim().slice(0, 90);
      } else {
        const grpAnchor = [...(row?.querySelectorAll('a[href*="/groups/"]') || [])].find(ga => {
          const h = ga.getAttribute('href') || '';
          return !/\/(?:permalink|posts)\//i.test(h) && (ga.innerText || '').trim().length >= 2;
        });
        if (grpAnchor) groupName = (grpAnchor.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 90);
      }

      collected.push({
        postUrl: normalizePerma(href) || href,
        postKey: key,
        groupName,
        postPreview: rowText.replace(/\b(?:xem|view)\b\s*$/i, '').trim().slice(0, 180)
      });
    }

    return {
      posts: collected,
      scrollHeight: document.documentElement?.scrollHeight || document.body?.scrollHeight || 0
    };
  } catch (_) {
    return { posts: [], scrollHeight: 0 };
  }
}

async function executeCommentOnPostDomScript(commentText = '', targetCardDomId = '') {
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const visible = el => {
    if (!el || !el.isConnected) return false;
    try {
      const st = getComputedStyle(el);
      if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return false;
      const r = el.getBoundingClientRect();
      return r.width > 8 && r.height > 8;
    } catch (_) {
      return Boolean(el.isConnected);
    }
  };
  const label = el => ((el.getAttribute?.('aria-label') || '') + ' ' + (el.innerText || el.textContent || '')).replace(/\s+/g, ' ').trim();
  const norm = s => String(s || '').replace(/\u200B/g, '').replace(/\s+/g, ' ').trim();
  const readBoxText = el => norm(el?.innerText || el?.textContent || '');

  try {
    const bodyTxt = (document.body?.innerText || '').slice(0, 5000);
    if (/đăng nhập vào facebook|log in to facebook|tạo tài khoản mới|create new account/i.test(bodyTxt) &&
        !document.querySelector('[role="navigation"] a[href*="/me"], [aria-label*="Tài khoản" i], [aria-label*="Account" i]')) {
      return { status: 'error', authExpired: true, note: 'Phiên đăng nhập Facebook đã hết hạn (bị đăng xuất).' };
    }
    if (/bạn tạm thời bị chặn|tạm thời không thể sử dụng tính năng|we limit how often you can|you.?re temporarily restricted|you cannot use this feature|action blocked/i.test(bodyTxt)) {
      return { status: 'blocked', rateLimited: true, note: 'Facebook giới hạn tính năng bình luận / Spam Rate Limit.' };
    }
    if (/trang này không khả dụng|nội dung này hiện không khả dụng|bạn hiện không xem được nội dung này|liên kết bị hỏng|this content isn't available|đã tắt tính năng bình luận|commenting has been turned off|you can.?t comment|bạn không thể bình luận|chỉ quản trị viên mới có thể bình luận/i.test(bodyTxt)) {
      return { status: 'skipped', unavailable: true, noCommentBox: true, note: 'Bài viết đã bị xóa, ẩn hoặc tắt tính năng bình luận.' };
    }

    const COMMENT_BOX_RE = /(viết bình luận|bình luận dưới tên|trả lời|write a comment|comment as|reply to|add a comment)/i;
    const MAIN_COMPOSER_RE = /(bạn viết gì đi|bạn đang nghĩ gì|write something|what's on your mind)/i;
    const targetNorm = norm(commentText).toLowerCase();
    const targetSnippet = targetNorm.slice(0, Math.min(18, targetNorm.length));
    const hasSnippet = raw => Boolean(targetSnippet) && raw.toLowerCase().includes(targetSnippet.slice(0, Math.min(10, targetSnippet.length)));
    const isPlaceholderOnly = raw => !raw || (COMMENT_BOX_RE.test(raw) && !hasSnippet(raw));

    const getVisiblePostDialog = () => {
      if (targetCardDomId) {
        const tagged = document.querySelector(`[role="dialog"][data-ntd-kw-dialog-for="${targetCardDomId}"]`);
        if (tagged && visible(tagged)) return tagged;
      }
      const visDlgs = [...document.querySelectorAll('[role="dialog"]')].filter(d => visible(d) && !/messenger|đoạn chat|chats?/i.test(d.getAttribute?.('aria-label') || ''));
      if (visDlgs.length > 0) return visDlgs[visDlgs.length - 1];
      const single = document.querySelector('[role="dialog"]');
      if (single && visible(single) && !/messenger|đoạn chat|chats?/i.test(single.getAttribute?.('aria-label') || '')) return single;
      return null;
    };

    const findCommentTextbox = () => {
      // Nếu đang CMT inline trên 1 thẻ bài viết cụ thể, CHỈ tìm ô nhập trong [role="dialog"] hoặc ĐÚNG thẻ bài viết đó (tuyệt đối không lấy nhầm ô của thẻ đầu trang!)
      if (targetCardDomId) {
        const dlg = getVisiblePostDialog();
        const scopedCard = document.querySelector(`[data-ntd-kw-card-id="${targetCardDomId}"]`);
        const scopeRoots = [dlg, scopedCard].filter(Boolean);
        for (const root of scopeRoots) {
          const sBoxes = [...root.querySelectorAll('[role="textbox"][contenteditable="true"], [contenteditable="true"][role="textbox"]')].filter(visible);
          const m = sBoxes.find(b => {
            const meta = `${b.getAttribute('aria-label') || ''} ${b.getAttribute('aria-placeholder') || ''} ${b.getAttribute('placeholder') || ''}`;
            return !MAIN_COMPOSER_RE.test(meta) && COMMENT_BOX_RE.test(meta);
          }) || sBoxes.find(b => !MAIN_COMPOSER_RE.test(`${b.getAttribute('aria-label') || ''} ${b.getAttribute('aria-placeholder') || ''}`));
          if (m) return m;
        }
        return null;
      }
      const boxes = [...document.querySelectorAll('[role="textbox"][contenteditable="true"], [contenteditable="true"][role="textbox"]')].filter(visible);
      const matched = boxes.find(b => {
        const meta = `${b.getAttribute('aria-label') || ''} ${b.getAttribute('aria-placeholder') || ''} ${b.getAttribute('placeholder') || ''}`;
        if (MAIN_COMPOSER_RE.test(meta)) return false;
        return COMMENT_BOX_RE.test(meta);
      });
      if (matched) return matched;
      const dialog = getVisiblePostDialog();
      if (dialog) {
        const dlgBox = [...dialog.querySelectorAll('[role="textbox"][contenteditable="true"]')].filter(visible).find(b => {
          const meta = `${b.getAttribute('aria-label') || ''} ${b.getAttribute('aria-placeholder') || ''}`;
          return !MAIN_COMPOSER_RE.test(meta);
        });
        if (dlgBox) return dlgBox;
      }
      return boxes.find(b => b.closest('form') && !MAIN_COMPOSER_RE.test(b.getAttribute('aria-label') || '')) || null;
    };

    let box = null;
    for (let waitAttempt = 0; waitAttempt < 12; waitAttempt++) {
      box = findCommentTextbox();
      if (box) break;
      if (waitAttempt === 2 || waitAttempt === 6) {
        const root = getVisiblePostDialog() || document.querySelector('[role="main"]') || document.body;
        const cmtBtn = [...root.querySelectorAll('[role="button"], button')].filter(visible).find(b => {
          const t = label(b);
          return /^(?:bình luận|comment|viết bình luận|write a comment)$/i.test(t) ||
            /^(?:bình luận|comment)\s*$/i.test((b.innerText || '').trim());
        });
        if (cmtBtn) {
          try { cmtBtn.scrollIntoView({ behavior: 'smooth', block: 'center' }); } catch (_) {}
          await sleep(250);
          cmtBtn.click();
        }
      }
      await sleep(450);
    }

    if (!box) {
      return { status: 'skipped', noCommentBox: true, note: 'Không tìm thấy ô bình luận (Bài viết có thể đã tắt bình luận hoặc bị ẩn).' };
    }

    // Chống trùng ngay trên bài viết: nếu nội dung bình luận này đã xuất hiện sẵn trên bài -> bỏ qua không đăng lặp!
    if (targetSnippet) {
      const preSnippet = targetSnippet.slice(0, Math.min(18, targetSnippet.length));
      const preRoot = (box.closest?.('[role="dialog"]') || (targetCardDomId ? document.querySelector(`[data-ntd-kw-card-id="${targetCardDomId}"]`) : null) || getVisiblePostDialog() || document.querySelector('[role="main"]') || document.body);
      if (preRoot && typeof preRoot.querySelectorAll === 'function') {
        const alreadyPosted = [...preRoot.querySelectorAll('[role="article"], [dir="auto"]')].some(node => {
          if (node.closest?.('[role="textbox"]') || node === box || node.contains(box)) return false;
          return norm(node.innerText || node.textContent || '').toLowerCase().includes(preSnippet);
        });
        if (alreadyPosted) {
          return { status: 'skipped', note: 'Bỏ qua: Tài khoản đã bình luận nội dung này trên bài viết rồi.' };
        }
      }
    }

    const placeCaret = () => {
      try {
        box.focus();
        box.click();
        const sel = window.getSelection?.();
        if (sel) {
          const p = box.querySelector('p') || box;
          const range = document.createRange();
          range.selectNodeContents(p);
          range.collapse(false);
          sel.removeAllRanges();
          sel.addRange(range);
        }
      } catch (_) {}
    };

    const hasInserted = () => {
      const raw = readBoxText(box);
      return Boolean(raw) && !isPlaceholderOnly(raw) && (!targetSnippet || hasSnippet(raw));
    };

    try { box.scrollIntoView({ behavior: 'smooth', block: 'center' }); } catch (_) {}
    await sleep(300);
    placeCaret();
    await sleep(200);

    // Strategy 1: React __reactProps$ onPaste (nhạy với Lexical nhất)
    try {
      const rpKey = Object.keys(box).find(k => k.startsWith('__reactProps$'));
      const rp = rpKey ? box[rpKey] : null;
      if (rp && typeof rp.onPaste === 'function' && typeof DataTransfer !== 'undefined') {
        const dt = new DataTransfer();
        dt.setData('text/plain', commentText);
        rp.onPaste({
          clipboardData: dt,
          currentTarget: box,
          target: box,
          preventDefault: () => {},
          stopPropagation: () => {},
          persist: () => {}
        });
        await sleep(300);
      }
    } catch (_) {}

    // Strategy 2: ClipboardEvent('paste')
    if (!hasInserted() && typeof DataTransfer !== 'undefined' && typeof ClipboardEvent !== 'undefined') {
      try {
        placeCaret();
        const dt = new DataTransfer();
        dt.setData('text/plain', commentText);
        box.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt }));
        await sleep(300);
      } catch (_) {}
    }

    // Strategy 3: document.execCommand('insertText') + InputEvent
    if (!hasInserted()) {
      try {
        placeCaret();
        document.execCommand?.('insertText', false, commentText);
        if (typeof InputEvent !== 'undefined') {
          box.dispatchEvent(new InputEvent('input', { inputType: 'insertText', data: commentText, bubbles: true, composed: true }));
        }
        await sleep(300);
      } catch (_) {}
    }

    // Strategy 4: TextEvent fallback
    if (!hasInserted()) {
      try {
        placeCaret();
        const te = document.createEvent?.('TextEvent');
        if (te?.initTextEvent) {
          te.initTextEvent('textInput', true, true, window, commentText, 0, '');
          box.dispatchEvent(te);
          await sleep(300);
        }
      } catch (_) {}
    }

    if (!hasInserted()) {
      return { status: 'error', note: 'Không thể nhập chữ vào ô bình luận Facebook.' };
    }

    // Nudge Lexical editor để bật nút Gửi/Bình luận
    const nudgeEditor = async () => {
      try {
        placeCaret();
        document.execCommand?.('insertText', false, ' ');
        await sleep(80);
        document.execCommand?.('delete', false, null);
        if (typeof InputEvent !== 'undefined') {
          box.dispatchEvent(new InputEvent('input', { inputType: 'insertText', data: '', bubbles: true, composed: true }));
        }
        if (typeof KeyboardEvent !== 'undefined') {
          box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Shift', code: 'ShiftLeft', bubbles: true }));
          box.dispatchEvent(new KeyboardEvent('keyup', { key: 'Shift', code: 'ShiftLeft', bubbles: true }));
        }
      } catch (_) {}
    };

    const getComposerRoot = () => {
      const form = box.closest?.('form');
      if (form) return form;
      let cur = box.parentElement;
      let best = box.parentElement || document;
      for (let depth = 0; depth < 8 && cur && cur !== document.body; depth++) {
        const txt = (cur.innerText || '');
        const hasLikeShareBar = /(?:Thích|Like)\s+.*?(?:Bình luận|Comment)\s+.*?(?:Chia sẻ|Share)/i.test(txt.replace(/\s+/g, ' '));
        if (hasLikeShareBar || cur.getAttribute?.('role') === 'dialog' || cur.getAttribute?.('role') === 'main') {
          break;
        }
        best = cur;
        if (cur.querySelector?.('#focused-state-composer-submit, [aria-label*="Bình luận" i], [aria-label*="Comment" i], [aria-label*="Gửi" i], [aria-label*="Send" i]')) {
          return cur;
        }
        cur = cur.parentElement;
      }
      return best || document;
    };

    const SUBMIT_ARIA_RE = /^(?:bình luận|đăng bình luận|gửi|gửi bình luận|comment|send|post comment|submit)$/i;
    const SUBMIT_ICON_ARIA_RE = /(?:bình luận|gửi|comment|send|submit)/i;
    const IGNORE_ARIA_RE = /(?:sticker|nhãn dán|gif|emoji|biểu tượng cảm xúc|ảnh|camera|photo|video|avatar|tài khoản|switch|đính kèm|attach)/i;

    const findSendButton = (allowDisabled = false) => {
      const root = getComposerRoot();
      const explicitBtn = root.querySelector('#focused-state-composer-submit [role="button"], #focused-state-composer-submit button, #focused-state-composer-submit [tabindex="0"]') ||
        document.querySelector('#focused-state-composer-submit [role="button"], #focused-state-composer-submit button, #focused-state-composer-submit [tabindex="0"]') ||
        root.querySelector('#focused-state-composer-submit[role="button"]');
      const candidates = [];
      if (explicitBtn && visible(explicitBtn)) candidates.push(explicitBtn);
      const btns = [...root.querySelectorAll('[role="button"], button, div[tabindex="0"], span[tabindex="0"]')].filter(visible);
      for (const b of btns) {
        if (!candidates.includes(b)) candidates.push(b);
      }
      return candidates.find(b => {
        if (box.contains(b) || b.contains(box)) return false;
        const isDisabled = b.disabled || b.getAttribute('aria-disabled') === 'true';
        if (!allowDisabled && isDisabled) return false;
        if (b.closest?.('#focused-state-composer-submit')) return true;
        const aria = norm(b.getAttribute('aria-label') || b.getAttribute('title') || '');
        if (!aria || IGNORE_ARIA_RE.test(aria)) return false;
        return SUBMIT_ARIA_RE.test(aria) || (SUBMIT_ICON_ARIA_RE.test(aria) && Boolean(b.querySelector('svg, i')));
      }) || null;
    };

    const clickSendButton = btn => {
      try { btn.scrollIntoView({ behavior: 'instant', block: 'center' }); } catch (_) {}
      try { btn.click(); } catch (_) {}
    };

    const dispatchEnter = () => {
      try {
        placeCaret();
        if (typeof KeyboardEvent !== 'undefined') {
          const opts = { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true, composed: true };
          box.dispatchEvent(new KeyboardEvent('keydown', opts));
          box.dispatchEvent(new KeyboardEvent('keyup', opts));
        } else {
          const rpKey = Object.keys(box).find(k => k.startsWith('__reactProps$'));
          const rp = rpKey ? box[rpKey] : null;
          if (rp && typeof rp.onKeyDown === 'function') {
            rp.onKeyDown({
              key: 'Enter',
              code: 'Enter',
              keyCode: 13,
              which: 13,
              shiftKey: false,
              ctrlKey: false,
              metaKey: false,
              altKey: false,
              target: box,
              currentTarget: box,
              preventDefault: () => {},
              stopPropagation: () => {},
              persist: () => {}
            });
          }
        }
      } catch (_) {}
    };

    const boxCleared = () => {
      if (!box || !box.isConnected) return true;
      const raw = readBoxText(box);
      return !raw || isPlaceholderOnly(raw);
    };

    const commentRenderedInPost = () => {
      if (!targetSnippet) return false;
      const searchSnippet = targetSnippet.slice(0, Math.min(14, targetSnippet.length));
      const root = box.closest?.('[role="dialog"]') || (targetCardDomId ? document.querySelector(`[data-ntd-kw-card-id="${targetCardDomId}"]`) : null) || getVisiblePostDialog() || document.querySelector('[role="main"]') || document.body;
      if (!root || typeof root.querySelectorAll !== 'function') return false;
      const commentNodes = [...root.querySelectorAll('[role="article"], [dir="auto"]')];
      return commentNodes.some(node => {
        if (node.closest?.('[role="textbox"]') || node === box || node.contains(box)) return false;
        return norm(node.innerText || node.textContent || '').toLowerCase().includes(searchSnippet);
      });
    };

    const POSTING_PENDING_RE = /(?:đang viết\.\.\.|đang đăng\.\.\.|đang gửi\.\.\.|posting\.\.\.|sending\.\.\.)/i;
    const POST_REJECTED_RE = /(?:không thể đăng bình luận|couldn.?t post(?: your comment)?|unable to post|failed to post|bình luận không thể đăng|thử lại\s*chỉnh sửa\s*báo cáo lỗi|try again\s*edit)/i;
    const RATE_LIMIT_RE = /(?:we limit how often|tạm thời bị chặn|giới hạn tần suất|giờ bạn chưa dùng được tính năng này|bạn không thể bình luận|action blocked|bảo vệ cộng đồng khỏi spam)/i;

    let capturedGqlError = null;
    const origXhrOpen = typeof XMLHttpRequest !== 'undefined' ? XMLHttpRequest.prototype.open : null;
    const origXhrSend = typeof XMLHttpRequest !== 'undefined' ? XMLHttpRequest.prototype.send : null;
    const origFetch = typeof window !== 'undefined' && typeof window.fetch === 'function' ? window.fetch : null;

    const inspectGqlPayload = (text) => {
      if (!text || capturedGqlError) return;
      if (!text.includes('comment_create') && !text.includes('api_error_code') && !text.includes('1390008')) return;
      if (/"api_error_code"\s*:\s*368\b|"code"\s*:\s*1390008\b/i.test(text) || RATE_LIMIT_RE.test(text)) {
        capturedGqlError = { rateLimited: true, note: 'Facebook giới hạn tính năng bình luận (Lỗi 368: Giờ bạn chưa dùng được tính năng này).' };
      } else if (/"comment_create"\s*:\s*null\b/.test(text) && /"errors"\s*:\s*\[/.test(text)) {
        capturedGqlError = { rateLimited: false, note: 'Facebook từ chối tạo bình luận (GraphQL comment_create trả về lỗi).' };
      }
    };

    try {
      if (origXhrOpen && origXhrSend) {
        XMLHttpRequest.prototype.open = function(method, url, ...rest) {
          this.__ntdUrl = String(url || '');
          return origXhrOpen.call(this, method, url, ...rest);
        };
        XMLHttpRequest.prototype.send = function(...args) {
          if (this.__ntdUrl && this.__ntdUrl.includes('/api/graphql')) {
            this.addEventListener?.('load', () => {
              try { inspectGqlPayload(typeof this.responseText === 'string' ? this.responseText : ''); } catch (_) {}
            });
          }
          return origXhrSend.apply(this, args);
        };
      }
      if (origFetch) {
        window.fetch = function(input, init) {
          const url = typeof input === 'string' ? input : (input?.url || '');
          const p = origFetch.call(this, input, init);
          if (url.includes('/api/graphql') && p && typeof p.then === 'function') {
            p.then(resp => {
              try { resp?.clone?.()?.text?.().then(inspectGqlPayload).catch(() => {}); } catch (_) {}
            }).catch(() => {});
          }
          return p;
        };
      }

      let submitTriggered = false;
      for (let attempt = 0; attempt < 8; attempt++) {
        const enabledBtn = findSendButton(false);
        if (enabledBtn) {
          clickSendButton(enabledBtn);
          submitTriggered = true;
          break;
        }
        const disabledBtn = findSendButton(true);
        if (disabledBtn || attempt === 0 || attempt === 2) {
          await nudgeEditor();
        }
        if (attempt === 4 && !findSendButton(false)) {
          dispatchEnter();
          submitTriggered = true;
          break;
        }
        await sleep(450);
      }

      if (!submitTriggered) {
        dispatchEnter();
      }

      // Chờ tối đa ~8s và XÁC THỰC thực sự sau khi trạng thái lạc quan ("Đang viết...") kết thúc (tuyệt đối không báo thành công ảo khi Facebook trả lỗi 368 / "Không thể đăng bình luận của bạn"!)
      let settledTicks = 0;
      for (let v = 0; v < 16; v++) {
        await sleep(500);

        if (capturedGqlError) {
          if (capturedGqlError.rateLimited) {
            return { status: 'blocked', rateLimited: true, note: capturedGqlError.note };
          }
          return { status: 'error', postRejected: true, note: capturedGqlError.note };
        }

        const postRoot = box.closest?.('[role="dialog"]') || (targetCardDomId ? document.querySelector(`[data-ntd-kw-card-id="${targetCardDomId}"]`) : null) || getVisiblePostDialog() || document.querySelector('[role="main"]') || document.body;
        const postRootText = norm(postRoot?.innerText || postRoot?.textContent || '');
        const postAlerts = [...document.querySelectorAll('[role="alert"], [aria-live="assertive"], [aria-live="polite"]')].filter(visible).map(e => e.innerText || '').join(' ');

        if (RATE_LIMIT_RE.test(postAlerts) || RATE_LIMIT_RE.test(postRootText)) {
          return { status: 'blocked', rateLimited: true, note: 'Facebook cảnh báo giới hạn bình luận / Spam Rate Limit!' };
        }
        if (POST_REJECTED_RE.test(postAlerts) || POST_REJECTED_RE.test(postRootText)) {
          return { status: 'error', postRejected: true, note: 'Facebook báo "Không thể đăng bình luận của bạn" (tài khoản có thể bị giới hạn tính năng / Spam 368).' };
        }

        if (boxCleared() || commentRenderedInPost()) {
          if (POSTING_PENDING_RE.test(postRootText)) {
            settledTicks = 0;
            continue;
          }
          settledTicks++;
          // Đợi tối thiểu 5 nhịp (2.5s) sau khi ô trống & hết "Đang viết..." để chắc chắn phản hồi GraphQL từ server Facebook đã hoàn tất
          if (settledTicks >= 5) {
            return { status: 'success', note: 'Đã bình luận thành công.' };
          }
        }
      }

      if (capturedGqlError) {
        if (capturedGqlError.rateLimited) {
          return { status: 'blocked', rateLimited: true, note: capturedGqlError.note };
        }
        return { status: 'error', postRejected: true, note: capturedGqlError.note };
      }

      return {
        status: 'error',
        note: 'Đã điền nội dung nhưng không bấm gửi được bình luận trên Facebook (chữ vẫn còn trong ô nhập).'
      };
    } finally {
      try { if (origXhrOpen && typeof XMLHttpRequest !== 'undefined') XMLHttpRequest.prototype.open = origXhrOpen; } catch (_) {}
      try { if (origXhrSend && typeof XMLHttpRequest !== 'undefined') XMLHttpRequest.prototype.send = origXhrSend; } catch (_) {}
      try { if (origFetch && typeof window !== 'undefined') window.fetch = origFetch; } catch (_) {}
    }
  } catch (e) {
    return { status: 'error', note: e?.message || 'Lỗi khi thao tác bình luận trên trang.' };
  }
}

async function appendPostCommentLog(entry) {
  try {
    const { postCommentLogs = [] } = await chrome.storage.local.get('postCommentLogs');
    const next = [entry, ...(Array.isArray(postCommentLogs) ? postCommentLogs : [])].slice(0, 300);
    await chrome.storage.local.set({ postCommentLogs: next });
    broadcastPostCommentEvent({ type: 'POST_COMMENT_LOG', entry, logs: next });
  } catch (_) {}
}

async function enableRecentPostsFilterDomScript(enableRecent = true, enablePublicPosts = true) {
  const sleep = (ms) => new Promise(r => setTimeout(r, ms));
  const FILTER_HEAD_RE = /^(bộ lọc|filters)$/i;
  const ALL_TAB_RE = /^(tất cả|all|bài viết|posts)$/i;
  const RECENT_RE = /^(bài viết mới đây|bài viết gần đây|recent posts|postingan terbaru|publicaciones recientes|publications récentes|โพสต์ล่าสุด|最近の投稿|최신 게시물)$/i;
  const POSTS_FROM_RE = /^(bài viết của|posts from|người đăng)$/i;
  const PUBLIC_POSTS_RE = /^(bài viết công khai|public posts)$/i;

  const isVisible = (el) => {
    if (!el || !el.isConnected) return false;
    try {
      const st = window.getComputedStyle(el);
      if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    } catch (_) {
      return Boolean(el.isConnected);
    }
  };

  const hasNonZeroBox = (el) => {
    if (!el || !el.isConnected) return false;
    try {
      const st = window.getComputedStyle(el);
      if (st.display === 'none' || st.visibility === 'hidden') return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    } catch (_) {
      return Boolean(el.isConnected);
    }
  };

  const clickOnce = (el) => {
    if (!el) return;
    try { el.scrollIntoView({ behavior: 'instant', block: 'center' }); } catch (_) {}
    try { el.click(); } catch (_) {}
  };

  const getTxt = (el) => String(el?.getAttribute?.('aria-label') || el?.innerText || el?.textContent || '').replace(/\s+/g, ' ').trim();
  const isSwitchOn = (ctrl) => Boolean(
    ctrl && (ctrl.checked === true || ctrl.getAttribute?.('aria-checked') === 'true' || ctrl.getAttribute?.('aria-pressed') === 'true')
  );

  // Tìm đúng khung thanh Bộ lọc bên trái (KHÔNG loại trừ [role="main"] vì Facebook đặt Bộ lọc bên trong [role="main"]!)
  const getFilterSidebarRoot = () => {
    const heads = [...document.querySelectorAll('h1, h2, h3, h4, span, div')];
    for (const h of heads) {
      if (!isVisible(h)) continue;
      if (h.closest?.('[role="feed"], [role="article"]')) continue;
      const t = getTxt(h);
      if (!t || t.length > 20 || !FILTER_HEAD_RE.test(t)) continue;
      const rawInner = String(h.innerText || h.textContent || '').replace(/\s+/g, ' ').trim();
      if (rawInner && rawInner.length > 25) continue;

      let best = h.parentElement || document;
      let cur = h.parentElement;
      for (let d = 0; d < 8 && cur && cur !== document.body; d++, cur = cur.parentElement) {
        if (cur.querySelector?.('[role="feed"]')) break;
        try {
          const r = cur.getBoundingClientRect();
          if (r && r.width > 520) break;
        } catch (_) {}
        best = cur;
      }
      return best;
    }
    return document;
  };

  const hasVisibleSubFilters = (root) => {
    const scope = root || document;
    const els = [...scope.querySelectorAll('span, div, label, [role="switch"], input[type="checkbox"]')];
    return els.some(el => {
      if (el.closest?.('[role="feed"], [role="article"]')) return false;
      const isCtrl = el.matches?.('input[type="checkbox"], [role="switch"], [role="checkbox"]');
      if (isCtrl ? !hasNonZeroBox(el) : !isVisible(el)) return false;
      const t = getTxt(el);
      return t && t.length <= 45 && (RECENT_RE.test(t) || POSTS_FROM_RE.test(t) || PUBLIC_POSTS_RE.test(t));
    });
  };

  const findSidebarAllButton = (root) => {
    const scope = root || document;
    const els = [...scope.querySelectorAll('a[role="link"], [role="link"], [role="button"], [role="tab"], [tabindex="0"], span, div')];
    for (const el of els) {
      if (!isVisible(el)) continue;
      if (el.closest?.('[role="feed"], [role="article"], [role="menu"], [role="listbox"]')) continue;
      try {
        const r = el.getBoundingClientRect();
        if (r && r.left > 460) continue;
      } catch (_) {}
      const t = getTxt(el);
      if (!t || t.length > 20 || !ALL_TAB_RE.test(t)) continue;
      const rawInner = String(el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
      if (rawInner && rawInner.length > 25) continue;
      return el.closest?.('a[role="link"], [role="link"], [role="button"], [role="tab"], [tabindex="0"]') || el;
    }
    return null;
  };

  const result = {
    found: false,
    clicked: false,
    allExpandedClicked: false,
    recentClicked: false,
    recentAlreadyOn: false,
    publicClicked: false,
    publicAlreadyOn: false
  };

  try {
    // 0. Chờ thanh Bộ lọc bên trái tải xong (tối đa 4s)
    let sidebar = document;
    for (let wait = 0; wait < 16; wait++) {
      sidebar = getFilterSidebarRoot();
      if (hasVisibleSubFilters(sidebar) || findSidebarAllButton(sidebar)) break;
      await sleep(250);
    }

    // Nếu các nút con ("Bài viết mới đây", "Bài viết của") chưa hiện -> BẤM NÚT "Tất cả" và chờ bung ra!
    if (!hasVisibleSubFilters(sidebar)) {
      const allBtn = findSidebarAllButton(sidebar);
      if (allBtn) {
        clickOnce(allBtn);
        result.allExpandedClicked = true;
        result.found = true;
        for (let w = 0; w < 18; w++) {
          await sleep(250);
          sidebar = getFilterSidebarRoot();
          if (hasVisibleSubFilters(sidebar)) break;
        }
        await sleep(500);
      }
    }

    // 1. Bật công tắc "Bài viết mới đây" / "Bài viết gần đây"
    if (enableRecent) {
      sidebar = getFilterSidebarRoot();
      let targetCtrl = null;
      let fallbackContainer = null;

      const directSwitches = [...sidebar.querySelectorAll('input[type="checkbox"], [role="switch"], [role="checkbox"]')];
      for (const sw of directSwitches) {
        if (!hasNonZeroBox(sw)) continue;
        const lbl = getTxt(sw);
        if (lbl && lbl.length <= 45 && RECENT_RE.test(lbl)) {
          targetCtrl = sw;
          fallbackContainer = sw.closest?.('label, [role="button"], div') || sw.parentElement;
          break;
        }
      }

      if (!targetCtrl) {
        const labels = [...sidebar.querySelectorAll('span, label, div')];
        for (const el of labels) {
          if (!isVisible(el)) continue;
          if (el.closest?.('[role="feed"], [role="article"]')) continue;
          const txt = getTxt(el);
          if (!txt || txt.length > 45 || !RECENT_RE.test(txt)) continue;
          let cur = el.parentElement;
          for (let depth = 0; depth < 7 && cur && cur !== document.body; depth++, cur = cur.parentElement) {
            const toggles = [...(cur.querySelectorAll?.('input[type="checkbox"], [role="switch"], [role="checkbox"]') || [])];
            if (toggles.length === 1) {
              targetCtrl = toggles[0];
              fallbackContainer = cur;
              break;
            }
            if (toggles.length > 1) break;
          }
          if (targetCtrl) break;
        }
      }

      if (targetCtrl) {
        result.found = true;
        if (isSwitchOn(targetCtrl)) {
          result.recentAlreadyOn = true;
        } else {
          clickOnce(targetCtrl);
          await sleep(500);
          if (!isSwitchOn(targetCtrl) && fallbackContainer && fallbackContainer !== targetCtrl) {
            clickOnce(fallbackContainer);
            await sleep(500);
          }
          result.recentClicked = true;
          result.clicked = true;
          await sleep(1800);
        }
      }
    }

    // 2. Mở "Bài viết của" -> chọn "Bài viết công khai"
    if (enablePublicPosts) {
      sidebar = getFilterSidebarRoot();
      const findVisibleByRe = (scope, re, excludeMenu = false) => {
        const els = [...scope.querySelectorAll('[role="button"], [role="combobox"], [role="menuitem"], [role="menuitemradio"], [role="option"], [role="radio"], [tabindex="0"], span, div')];
        for (const el of els) {
          if (!isVisible(el)) continue;
          if (el.closest?.('[role="feed"], [role="article"]')) continue;
          if (excludeMenu && el.closest?.('[role="menu"], [role="listbox"], [role="dialog"]')) continue;
          const t = getTxt(el);
          if (!t || t.length > 35 || !re.test(t)) continue;
          const rawInner = String(el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
          if (rawInner && rawInner.length > 40) continue;
          return el;
        }
        return null;
      };

      const alreadyPublicEl = findVisibleByRe(sidebar, PUBLIC_POSTS_RE, true);
      if (alreadyPublicEl) {
        result.publicAlreadyOn = true;
        result.found = true;
      } else {
        const postsFromEl = findVisibleByRe(sidebar, POSTS_FROM_RE, true);
        if (postsFromEl) {
          result.found = true;
          const trigger = postsFromEl.closest?.('[role="button"], [role="combobox"], [tabindex="0"]') || postsFromEl;
          clickOnce(trigger);

          for (let attempt = 0; attempt < 14; attempt++) {
            await sleep(250);
            // Menu thả xuống của Facebook render dạng portal ở cuối document.body -> tìm trên toàn document
            const pubEl = findVisibleByRe(document, PUBLIC_POSTS_RE, false);
            if (pubEl) {
              const clickTarget = pubEl.closest?.('[role="menuitem"], [role="menuitemradio"], [role="option"], [role="radio"], [role="button"], [tabindex="0"]') || pubEl;
              clickOnce(clickTarget);
              result.publicClicked = true;
              result.clicked = true;
              await sleep(2000);
              break;
            }
          }
        }
      }
    }

    return result;
  } catch (_) {
    return result;
  }
}
function extractSearchPostsDomScript(maxCount = 20, excludeKeys = [], keywords = [], excludeKeywords = [], queryLabel = '', maxPostAgeDays = 2, allowDeferredAgeCheck = false) {
  const norm = (str) => String(str || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/đ/g, 'd').replace(/[_\-]+/g, ' ').replace(/\s+/g, ' ').trim();
  const excludeSet = new Set(Array.isArray(excludeKeys) ? excludeKeys : []);
  const inclNorms = (Array.isArray(keywords) ? keywords : []).map(norm).filter(Boolean);
  const exclNorms = (Array.isArray(excludeKeywords) ? excludeKeywords : []).map(norm).filter(Boolean);
  const ageLimit = Number(maxPostAgeDays);
  const enforceAge = Number.isFinite(ageLimit) && ageLimit > 0;
  const nowMs = Date.now();
  const nowSec = Math.floor(nowMs / 1000);
  const nowDate = new Date(nowMs);
  const nowUtcDay = Date.UTC(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate());
  const MONTHS = {
    jan: 1, january: 1, feb: 2, february: 2, mar: 3, march: 3, apr: 4, april: 4,
    may: 5, jun: 6, june: 6, jul: 7, july: 7, aug: 8, august: 8,
    sep: 9, sept: 9, september: 9, oct: 10, october: 10, nov: 11, november: 11, dec: 12, december: 12
  };

  const hashStr = (str) => {
    let h = 2166136261;
    for (let i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return (h >>> 0).toString(36);
  };

  const matchesKeywords = (normText) => {
    if (inclNorms.length === 0) return true;
    for (const k of inclNorms) {
      if (normText.includes(k)) return true;
      const parts = k.split(' ').filter(w => w.length >= 2);
      if (parts.length >= 2 && parts.every(w => normText.includes(w))) return true;
    }
    return false;
  };

  const normalizePostUrlAndKey = (rawHref, cardGroupId = '') => {
    try {
      const raw = String(rawHref || '').trim();
      if (!raw || raw === '#' || raw.startsWith('javascript:')) return null;
      const u = new URL(raw, location.origin);
      if (!/(?:^|\.)(?:facebook\.com|fb\.com)$/i.test(u.hostname)) return null;
      const p = u.pathname || '';
      if (/^\/(?:search|login|checkpoint|help|privacy|policies|marketplace|events|gaming|hashtag|friends|notifications|messages|bookmarks|settings)\b/i.test(p)) return null;
      if (u.searchParams.has('comment_id') || u.searchParams.has('reply_comment_id')) return null;

      const cleanGroupId = String(cardGroupId || '').trim();

      const mGroup = p.match(/^\/groups\/([^/?#]+)\/(?:permalink|posts)\/([^/?#]+)/i);
      if (mGroup) {
        return {
          postUrl: `https://www.facebook.com/groups/${mGroup[1]}/permalink/${mGroup[2]}/`,
          postKey: `groups/${mGroup[1].toLowerCase()}/permalink/${mGroup[2].toLowerCase()}`,
          priority: 3
        };
      }
      const mShare = p.match(/^\/share\/(?:p|v|r)\/([^/?#]+)/i);
      if (mShare) {
        return {
          postUrl: `https://www.facebook.com${p.replace(/\/+$/, '')}/`,
          postKey: `share/${mShare[1].toLowerCase()}`,
          priority: 2
        };
      }
      const mReel = p.match(/^\/reel\/([^/?#]+)/i);
      if (mReel) {
        return {
          postUrl: `https://www.facebook.com/reel/${mReel[1]}/`,
          postKey: `reel/${mReel[1].toLowerCase()}`,
          priority: 2
        };
      }
      // Xử lý riêng /<user>/photos/<set>/<photoId>: TUYỆT ĐỐI không viết bậy thành /posts/pcb.<id> (Facebook báo 404!)
      const mUserPhotos = p.match(/^\/([^/?#]+)\/photos\/([^/?#]+)(?:\/(\d{8,22}))?/i);
      if (mUserPhotos && !['groups', 'share', 'watch', 'photo', 'story.php', 'permalink.php'].includes(mUserPhotos[1].toLowerCase())) {
        const setSlug = mUserPhotos[2] || '';
        const photoId = mUserPhotos[3] || '';
        const mSetPost = setSlug.match(/^(?:pcb|gm)\.(\d{8,22})/i);
        if (mSetPost && cleanGroupId) {
          return {
            postUrl: `https://www.facebook.com/groups/${cleanGroupId}/permalink/${mSetPost[1]}/`,
            postKey: `groups/${cleanGroupId.toLowerCase()}/permalink/${mSetPost[1].toLowerCase()}`,
            priority: 3
          };
        }
        if (photoId) {
          return {
            postUrl: `https://www.facebook.com/photo/?fbid=${encodeURIComponent(photoId)}`,
            postKey: `fbid/${photoId.toLowerCase()}`,
            priority: 1
          };
        }
        return null;
      }
      const mUserVideo = p.match(/^\/([^/?#]+)\/videos\/([^/?#]+)/i);
      if (mUserVideo && !['groups', 'share', 'watch', 'photo', 'story.php', 'permalink.php'].includes(mUserVideo[1].toLowerCase())) {
        return {
          postUrl: `https://www.facebook.com/${mUserVideo[1]}/videos/${mUserVideo[2]}`,
          postKey: `video/${mUserVideo[1].toLowerCase()}/${mUserVideo[2].toLowerCase()}`,
          priority: 2
        };
      }
      const mUserPost = p.match(/^\/([^/?#]+)\/posts\/([^/?#]+)/i);
      if (mUserPost && !['groups', 'share', 'watch', 'photo', 'story.php', 'permalink.php'].includes(mUserPost[1].toLowerCase())) {
        const postSeg = mUserPost[2] || '';
        const mBadSet = postSeg.match(/^(?:pcb|gm)\.(\d{8,22})/i);
        if (mBadSet) {
          if (cleanGroupId) {
            return {
              postUrl: `https://www.facebook.com/groups/${cleanGroupId}/permalink/${mBadSet[1]}/`,
              postKey: `groups/${cleanGroupId.toLowerCase()}/permalink/${mBadSet[1].toLowerCase()}`,
              priority: 3
            };
          }
          return null;
        }
        if (/^(?:a|pb)\./i.test(postSeg)) return null;
        return {
          postUrl: `https://www.facebook.com/${mUserPost[1]}/posts/${postSeg}`,
          postKey: `post/${mUserPost[1].toLowerCase()}/${postSeg.toLowerCase()}`,
          priority: 3
        };
      }
      const storyFbid = u.searchParams.get('story_fbid') || u.searchParams.get('multi_permalinks');
      const pid = u.searchParams.get('id');
      if (storyFbid && pid) {
        const cleanStory = storyFbid.split(',')[0].trim();
        return {
          postUrl: `https://www.facebook.com/permalink.php?story_fbid=${encodeURIComponent(cleanStory)}&id=${encodeURIComponent(pid)}`,
          postKey: `story/${pid.toLowerCase()}/${cleanStory.toLowerCase()}`,
          priority: 3
        };
      }
      const fbid = u.searchParams.get('fbid') || u.searchParams.get('v');
      if (fbid && /^\/(?:photo|watch)/i.test(p)) {
        const isWatch = /^\/watch/i.test(p);
        if (!isWatch) {
          const setParam = u.searchParams.get('set') || '';
          const grpId = u.searchParams.get('idorvanity') || cleanGroupId;
          const mSet = setParam.match(/^(?:pcb|gm)\.(\d{8,22})/i);
          if (mSet && grpId) {
            return {
              postUrl: `https://www.facebook.com/groups/${grpId}/permalink/${mSet[1]}/`,
              postKey: `groups/${grpId.toLowerCase()}/permalink/${mSet[1].toLowerCase()}`,
              priority: 3
            };
          }
        }
        return {
          postUrl: isWatch
            ? `https://www.facebook.com/watch/?v=${encodeURIComponent(fbid)}`
            : `https://www.facebook.com/photo/?fbid=${encodeURIComponent(fbid)}`,
          postKey: `fbid/${fbid.toLowerCase()}`,
          priority: 1
        };
      }
      const mNumericId = p.match(/^\/(\d{10,22})\/?$/);
      if (mNumericId) {
        return {
          postUrl: `https://www.facebook.com/${mNumericId[1]}`,
          postKey: `fbid/${mNumericId[1]}`,
          priority: 1
        };
      }
      return null;
    } catch (_) {
      return null;
    }
  };

  const pickBetterLink = (cur, cand) => {
    if (!cand) return cur;
    if (!cur) return cand;
    return (cand.priority || 0) > (cur.priority || 0) ? cand : cur;
  };

  // Trích xuất URL bài viết & creation_time (Unix epoch) trực tiếp từ cây React Fiber của Facebook (chạy trong world: MAIN)
  const extractFromReactFiber = (domNode, cardGroupId = '') => {
    const out = { url: '', creationTime: 0, groupName: '', fallbackPostId: '' };
    if (!domNode) return out;
    const fiberKey = Object.keys(domNode).find(k => k.startsWith('__reactFiber$') || k.startsWith('__reactInternalInstance$'));
    if (!fiberKey) return out;

    const visitedObjs = new Set();
    let bestParsed = null;
    const scanObject = (obj, depth) => {
      if (!obj || typeof obj !== 'object' || depth > 6 || visitedObjs.size > 260) return;
      if (visitedObjs.has(obj)) return;
      visitedObjs.add(obj);

      if (typeof obj.creation_time === 'number' && obj.creation_time > 1400000000 && obj.creation_time <= nowSec + 86400) {
        if (!out.creationTime || obj.creation_time > out.creationTime) out.creationTime = obj.creation_time;
      } else if (typeof obj.publish_time === 'number' && obj.publish_time > 1400000000 && obj.publish_time <= nowSec + 86400) {
        if (!out.creationTime || obj.publish_time > out.creationTime) out.creationTime = obj.publish_time;
      }

      for (const urlField of ['wwwURL', 'permalink_url', 'url', 'href']) {
        const val = obj[urlField];
        if ((bestParsed?.priority || 0) < 3 && typeof val === 'string' && (val.includes('facebook.com') || val.startsWith('/'))) {
          const parsed = normalizePostUrlAndKey(val, cardGroupId);
          if (parsed) {
            bestParsed = pickBetterLink(bestParsed, parsed);
            out.url = bestParsed.postUrl;
          }
        }
      }

      if (!out.fallbackPostId) {
        for (const idField of ['post_id', 'legacy_fbid', 'story_fbid']) {
          const iv = obj[idField];
          if ((typeof iv === 'string' || typeof iv === 'number') && /^\d{10,22}$/.test(String(iv))) {
            out.fallbackPostId = String(iv);
            break;
          }
        }
      }

      if (!out.groupName && obj.to && typeof obj.to.name === 'string' && obj.to.name.length >= 2 && obj.to.name.length <= 120) {
        out.groupName = obj.to.name;
      }

      if ((bestParsed?.priority || 0) >= 3 && out.creationTime) return;
      const keys = Object.keys(obj);
      for (let i = 0; i < keys.length && i < 32; i++) {
        const k = keys[i];
        if (k === 'children' || k === '_owner' || k === 'stateNode' || k.startsWith('__')) continue;
        const v = obj[k];
        if (v && typeof v === 'object') scanObject(v, depth + 1);
        if ((bestParsed?.priority || 0) >= 3 && out.creationTime) return;
      }
    };

    const startFiber = domNode[fiberKey];
    let cur = startFiber;
    let steps = 0;
    while (cur && steps < 30 && !((bestParsed?.priority || 0) >= 3 && out.creationTime)) {
      if (cur.memoizedProps) scanObject(cur.memoizedProps, 0);
      cur = cur.return;
      steps++;
    }

    // Quét thêm tối đa 16 fiber con (trường hợp Relay story nằm ở component con của card)
    if (!((bestParsed?.priority || 0) >= 3 && out.creationTime) && startFiber?.child) {
      const queue = [startFiber.child];
      let childSteps = 0;
      while (queue.length > 0 && childSteps < 40 && !((bestParsed?.priority || 0) >= 3 && out.creationTime)) {
        const node = queue.shift();
        childSteps++;
        if (node.memoizedProps) scanObject(node.memoizedProps, 0);
        if (node.child) queue.push(node.child);
        if (node.sibling) queue.push(node.sibling);
      }
    }

    if (!out.url && out.fallbackPostId) {
      out.url = cardGroupId
        ? `https://www.facebook.com/groups/${cardGroupId}/permalink/${out.fallbackPostId}/`
        : `https://www.facebook.com/${out.fallbackPostId}`;
    }
    return out;
  };

  const parseAgeDays = (rawLabel) => {
    const rawNorm = norm(rawLabel);
    if (!rawNorm || rawNorm.length > 70) return null;
    // Strip leading/trailing punctuation, weekday prefixes, and trailing "luc HH:MM" / "at HH:MM"
    const s = rawNorm
      .replace(/^[\s·•|,\-–—]+|[\s·•|,\-–—]+$/g, '')
      .replace(/^(?:thu\s+(?:hai|ba|tu|nam|sau|bay|[2-7])|chu\s+nhat|monday|tuesday|wednesday|thursday|friday|saturday|sunday|mon|tue|wed|thu|fri|sat|sun)\s*,?\s*/i, '')
      .replace(/\s*(?:luc|vao luc|at)\s+\d{1,2}[:h]\d{2}(?:\s*(?:am|pm|sa|ch))?\s*$/i, '')
      .replace(/\s*\d{1,2}:\d{2}(?:\s*(?:am|pm|sa|ch))?\s*$/i, '')
      .replace(/^[\s·•|,\-–—]+|[\s·•|,\-–—]+$/g, '')
      .trim();
    if (!s || s.length > 42) return null;

    // Anchored pure-timestamp patterns ONLY (never match post body sentences like "Hôm nay khai trương!")
    if (/^(?:vua xong|just now|now|moi day)$/i.test(s)) return 0;
    if (/^\d+\s*(?:giay|sec|secs|second|seconds|s)(?:\s+(?:truoc|ago))?$/i.test(s)) return 0;
    if (/^\d+\s*(?:phut|min|mins|minute|minutes|m)(?:\s+(?:truoc|ago))?$/i.test(s)) return 0;
    const mHour = s.match(/^(\d+)\s*(?:gio|tieng|hr|hrs|hour|hours|h)(?:\s+(?:truoc|ago))?$/i);
    if (mHour) return Number(mHour[1]) / 24;
    if (/^(?:hom nay|today)$/i.test(s)) return 0;
    if (/^(?:hom qua|yesterday)$/i.test(s)) return 1;
    const mDay = s.match(/^(\d+)\s*(?:ngay|day|days|d)(?:\s+(?:truoc|ago))?$/i);
    if (mDay) return Number(mDay[1]);
    const mWeek = s.match(/^(\d+)\s*(?:tuan|week|weeks|w)(?:\s+(?:truoc|ago))?$/i);
    if (mWeek) return Number(mWeek[1]) * 7;
    const mMonthRel = s.match(/^(\d+)\s*(?:thang|month|months|mo)(?:\s+(?:truoc|ago))?$/i);
    if (mMonthRel) return Number(mMonthRel[1]) * 30;
    const mYearRel = s.match(/^(\d+)\s*(?:nam|year|years|yr|yrs|y)(?:\s+(?:truoc|ago))?$/i);
    if (mYearRel) return Number(mYearRel[1]) * 365;

    const calDiff = (year, month1, day) => {
      if (month1 < 1 || month1 > 12 || day < 1 || day > 31) return null;
      let y = year || nowDate.getFullYear();
      let targetUtcDay = Date.UTC(y, month1 - 1, day);
      if (!year && targetUtcDay - nowUtcDay > 2 * 86400000) {
        y -= 1;
        targetUtcDay = Date.UTC(y, month1 - 1, day);
      }
      return Math.max(0, Math.round((nowUtcDay - targetUtcDay) / 86400000));
    };

    const mVi = s.match(/^(?:ngay\s+)?(\d{1,2})\s*(?:thang|thg)\s*(\d{1,2})(?:\s*,?\s*(?:nam\s*)?(\d{4}))?$/i);
    if (mVi) return calDiff(mVi[3] ? Number(mVi[3]) : 0, Number(mVi[2]), Number(mVi[1]));
    const mSlash = s.match(/^(\d{1,2})[\/\-](\d{1,2})(?:[\/\-](\d{4}))?$/);
    if (mSlash) return calDiff(mSlash[3] ? Number(mSlash[3]) : 0, Number(mSlash[2]), Number(mSlash[1]));
    const mEn1 = s.match(/^(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t|tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\s+(\d{1,2})(?:\s*,?\s*(\d{4}))?$/i);
    if (mEn1) return calDiff(mEn1[3] ? Number(mEn1[3]) : 0, MONTHS[mEn1[1].toLowerCase()], Number(mEn1[2]));
    const mEn2 = s.match(/^(\d{1,2})\s+(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t|tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)(?:\s*,?\s*(\d{4}))?$/i);
    if (mEn2) return calDiff(mEn2[3] ? Number(mEn2[3]) : 0, MONTHS[mEn2[2].toLowerCase()], Number(mEn2[1]));
    return null;
  };

  const formatCreationTimeLabel = (epochSec) => {
    const diffSec = Math.max(0, nowSec - epochSec);
    if (diffSec < 3600) return `${Math.max(1, Math.round(diffSec / 60))} phút trước`;
    if (diffSec < 86400) return `${Math.round(diffSec / 3600)} giờ trước`;
    const d = new Date(epochSec * 1000);
    return `${String(d.getDate()).padStart(2, '0')}/${String(d.getMonth() + 1).padStart(2, '0')}`;
  };

  const getCleanVisibleLinkText = (el) => {
    if (!el) return '';
    try {
      const elRect = typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : null;
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      const pieces = [];
      let node;
      let idx = 0;
      while ((node = walker.nextNode())) {
        const val = node.nodeValue || '';
        if (!val.trim()) continue;
        const parent = node.parentElement;
        let top = 0;
        let left = idx;
        if (parent) {
          if (parent.getAttribute?.('aria-hidden') === 'true') continue;
          const st = window.getComputedStyle(parent);
          if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0 || parseFloat(st.fontSize) === 0 || st.position === 'absolute') continue;
          const r = typeof parent.getBoundingClientRect === 'function' ? parent.getBoundingClientRect() : null;
          if (r) {
            if (r.width === 0 || r.height === 0) continue;
            if (elRect && elRect.width > 0 && elRect.height > 0) {
              if (r.right < elRect.left - 4 || r.left > elRect.right + 4 || r.bottom < elRect.top - 4 || r.top > elRect.bottom + 4) continue;
            }
            top = r.top;
            left = r.left;
          }
        }
        pieces.push({ top, left, idx: idx++, text: val });
      }
      if (pieces.length > 1) {
        pieces.sort((a, b) => {
          const rowDiff = Math.round(a.top / 8) - Math.round(b.top / 8);
          if (rowDiff !== 0) return rowDiff;
          if (Math.abs(a.left - b.left) > 0.5) return a.left - b.left;
          return a.idx - b.idx;
        });
      }
      return pieces.map(p => p.text).join('').replace(/\s+/g, ' ').trim();
    } catch (_) {
      return String(el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
    }
  };

  const extractArticleTimestamp = (art, links, fiberEpochSec) => {
    if (fiberEpochSec > 0) {
      const ageDays = Math.max(0, (nowSec - fiberEpochSec) / 86400);
      return { label: formatCreationTimeLabel(fiberEpochSec), ageDays };
    }
    const candidates = [];
    const pushCand = (str) => {
      const t = String(str || '').replace(/\s+/g, ' ').trim();
      if (!t || t.length > 75) return;
      candidates.push(t);
      // Tách thêm phần trước dấu "·" (VD: "6 tháng 12 lúc 18:00 · Công khai")
      if (t.includes('·')) {
        for (const seg of t.split('·')) {
          const s = seg.trim();
          if (s && s.length <= 60) candidates.push(s);
        }
      }
    };

    const pushLabelledBy = (el) => {
      const ids = String(el?.getAttribute?.('aria-labelledby') || '').trim().split(/\s+/).filter(Boolean);
      for (const id of ids) {
        const ref = document.getElementById?.(id);
        if (ref) pushCand(ref.innerText || ref.textContent || ref.getAttribute?.('aria-label') || '');
      }
    };
    for (const a of links) {
      pushCand(a.getAttribute?.('aria-label'));
      pushCand(a.getAttribute?.('title'));
      pushLabelledBy(a);
      pushCand(getCleanVisibleLinkText(a));
    }
    const abbrs = [...(art.querySelectorAll?.('abbr[title], span[aria-label], span[id]') || [])].slice(0, 20);
    for (const ab of abbrs) {
      pushCand(ab.getAttribute?.('title'));
      pushCand(ab.getAttribute?.('aria-label'));
      if (ab.tagName === 'SPAN') {
        const cleanSp = getCleanVisibleLinkText(ab);
        if (cleanSp && cleanSp.length <= 45) pushCand(cleanSp);
      }
    }
    for (const c of candidates) {
      const age = parseAgeDays(c);
      if (age !== null) return { label: c, ageDays: age };
    }
    // Chỉ kiểm tra các dòng header thuần thời gian (anchored strict) trong 5 dòng đầu
    const headLines = String(art.innerText || '').split(/\r?\n/).slice(0, 5).map(x => x.trim()).filter(Boolean);
    for (const line of headLines) {
      for (const seg of line.split('·')) {
        const s = seg.trim();
        const age = parseAgeDays(s);
        if (age !== null) return { label: s, ageDays: age };
      }
    }
    return { label: '', ageDays: null };
  };

  const COMMENT_BTN_EXACT_RE = /^(?:bình luận|comment|viết bình luận|write a comment|để lại bình luận|leave a comment)$/i;
  const COMMENT_BTN_LOOSE_RE = /(?:bình luận|comment)/i;
  const COMMENT_BTN_IGNORE_RE = /(?:thích|like|chia sẻ|share|phản hồi|xem thêm|xem tất cả|tất cả bình luận|view more|all comments|sắp xếp|sort|lọc|filter|\d+\s*(?:bình luận|comment))/i;

  const findCardCommentButton = (art) => {
    const btns = [...(art.querySelectorAll?.('[role="button"], button') || [])];
    for (const b of btns) {
      try {
        if (typeof window?.getComputedStyle === 'function' && b.isConnected !== false) {
          const st = window.getComputedStyle(b);
          if (st.display === 'none' || st.visibility === 'hidden' || st.opacity === '0') continue;
        }
        if (typeof b.getBoundingClientRect === 'function') {
          const r = b.getBoundingClientRect();
          if (r && r.width === 0 && r.height === 0) continue;
        }
      } catch (_) {}
      const aria = String(b.getAttribute?.('aria-label') || '').replace(/\s+/g, ' ').trim();
      const txt = String(b.innerText || b.textContent || '').replace(/\s+/g, ' ').trim();
      if (COMMENT_BTN_EXACT_RE.test(aria) || COMMENT_BTN_EXACT_RE.test(txt)) return b;
      const combined = (aria || txt);
      if (combined && combined.length <= 32 && COMMENT_BTN_LOOSE_RE.test(combined) && !COMMENT_BTN_IGNORE_RE.test(combined)) {
        return b;
      }
    }
    return null;
  };

  let cards = [...document.querySelectorAll('[role="article"]')].filter(el => el.parentElement?.closest('[role="article"]') === null);
  if (cards.length === 0) {
    const feed = document.querySelector('[role="feed"]') || document.querySelector('[role="main"]');
    if (feed) {
      cards = [...feed.children].filter(el => String(el.innerText || '').trim().length >= 25);
    }
  }

  const posts = [];
  const seenLocal = new Set();
  const stats = { totalCards: cards.length, excludedKw: 0, noKwMatch: 0, noLink: 0, tooOld: 0, duped: 0 };

  for (const art of cards) {
    if (posts.length >= maxCount) break;
    if (art.getAttribute?.('data-ntd-kw-done') === '1') { stats.duped++; continue; }
    const rawText = String(art.innerText || art.textContent || '').replace(/\s+/g, ' ').trim();
    if (!rawText || rawText.length < 15) continue;

    const normText = norm(rawText);
    if (exclNorms.some(b => normText.includes(b))) { stats.excludedKw++; continue; }
    if (!matchesKeywords(normText)) { stats.noKwMatch++; continue; }

    // Kích hoạt hydrate lazy href trên các thẻ link đầu bài viết của Facebook
    const links = [...(art.querySelectorAll?.('a[href], a[role="link"]') || [])];
    for (let li = 0; li < Math.min(links.length, 8); li++) {
      const hrefNow = links[li].getAttribute('href') || '';
      if (!hrefNow || hrefNow === '#') {
        try {
          links[li].dispatchEvent(new MouseEvent('pointerover', { bubbles: true }));
          links[li].dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
          links[li].dispatchEvent(new FocusEvent('focus', { bubbles: false }));
        } catch (_) {}
      }
    }

    // Thu thập groupId của thẻ bài viết trước để giải mã chính xác link bài viết gốc từ set=pcb.<postId> / set=gm.<postId>
    let cardGroupId = '';
    let groupName = '';
    for (const a of links) {
      const href = a.getAttribute('href') || '';
      const mGrp = href.match(/\/groups\/([^/?#]+)/i);
      if (mGrp && !['feed', 'discover', 'joins', 'create', 'notifications'].includes(mGrp[1].toLowerCase())) {
        if (!cardGroupId) cardGroupId = mGrp[1];
        if (!groupName && /\/groups\/[^/?#]+\/?(?:\?|$)/i.test(href)) {
          const gTxt = String(a.innerText || a.textContent || '').replace(/\s+/g, ' ').trim();
          if (gTxt && gTxt.length >= 2 && gTxt.length <= 120) groupName = gTxt;
        }
      }
    }

    const fiberInfo = extractFromReactFiber(art, cardGroupId);
    let matchedLink = fiberInfo.url ? normalizePostUrlAndKey(fiberInfo.url, cardGroupId) : null;
    if (!groupName && fiberInfo.groupName) groupName = fiberInfo.groupName;

    const altKeys = new Set();
    for (const a of links) {
      const href = a.getAttribute('href') || '';
      if (href && href !== '#') {
        const parsed = normalizePostUrlAndKey(href, cardGroupId);
        if (parsed) {
          matchedLink = pickBetterLink(matchedLink, parsed);
          if (parsed.postKey) altKeys.add(parsed.postKey);
        }
        try {
          const uRaw = new URL(href, location.origin);
          const rawFbid = uRaw.searchParams.get('fbid');
          if (rawFbid) altKeys.add(`fbid/${rawFbid.toLowerCase()}`);
        } catch (_) {}
      }
      if ((matchedLink?.priority || 0) < 3 || !fiberInfo.creationTime) {
        const linkFiber = extractFromReactFiber(a, cardGroupId);
        if (linkFiber.url) {
          const fp = normalizePostUrlAndKey(linkFiber.url, cardGroupId);
          if (fp) {
            matchedLink = pickBetterLink(matchedLink, fp);
            if (fp.postKey) altKeys.add(fp.postKey);
          }
        }
        if (!fiberInfo.creationTime && linkFiber.creationTime) fiberInfo.creationTime = linkFiber.creationTime;
      }
    }

    if (!groupName) {
      const heading = art.querySelector?.('h2, h3, h4, strong');
      const hTxt = String(heading?.innerText || heading?.textContent || '').replace(/\s+/g, ' ').trim();
      if (hTxt && hTxt.length >= 2 && hTxt.length <= 90) groupName = hTxt;
    }

    const commentBtn = findCardCommentButton(art);
    let postKey = matchedLink?.postKey || '';
    let postUrl = matchedLink?.postUrl || '';

    // Nếu Facebook ẩn href="#" nhưng thẻ bài viết có nút "Bình luận" hiển thị -> vẫn lấy để CMT trực tiếp ngay trên trang Search!
    if (!postKey) {
      if (!commentBtn) { stats.noLink++; continue; }
      postKey = `card/${hashStr(norm((groupName || '') + '|' + rawText.slice(0, 120)))}`;
    }

    const altKeyArr = Array.from(altKeys).filter(k => k && k !== postKey);
    if (excludeSet.has(postKey) || seenLocal.has(postKey) || altKeyArr.some(k => excludeSet.has(k) || seenLocal.has(k))) { stats.duped++; continue; }

    const tsInfo = extractArticleTimestamp(art, links, fiberInfo.creationTime);
    if (enforceAge) {
      if (tsInfo.ageDays !== null && tsInfo.ageDays > ageLimit) { stats.tooOld++; continue; }
      if (tsInfo.ageDays === null) {
        if (!allowDeferredAgeCheck || /\b20(?:1\d|2[0-5])\b/.test(normText)) { stats.tooOld++; continue; }
      }
    }

    seenLocal.add(postKey);

    let cardDomId = '';
    if (commentBtn) {
      cardDomId = art.getAttribute?.('data-ntd-kw-card-id') || `ntd_kw_${posts.length}_${hashStr(postKey)}`;
      try { art.setAttribute?.('data-ntd-kw-card-id', cardDomId); } catch (_) {}
    }

    posts.push({
      postUrl,
      postKey,
      altKeys: altKeyArr,
      cardDomId,
      canInlineComment: Boolean(commentBtn && cardDomId),
      groupName,
      searchQuery: String(queryLabel || ''),
      postTimeLabel: tsInfo.label || '',
      snippet: rawText.slice(0, 140)
    });
  }

  return {
    posts,
    stats,
    scrollHeight: document.body?.scrollHeight || 0
  };
}

async function openSearchPostCardCommentDomScript(cardDomId = '', maxPostAgeDays = 2) {
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const visible = el => {
    if (!el || !el.isConnected) return false;
    try {
      const st = getComputedStyle(el);
      if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return false;
      const r = el.getBoundingClientRect();
      return r.width > 6 && r.height > 6;
    } catch (_) {
      return Boolean(el.isConnected);
    }
  };
  try {
    const bodyTxt = (document.body?.innerText || '').slice(0, 4000);
    if (/đăng nhập vào facebook|log in to facebook|tạo tài khoản mới|create new account/i.test(bodyTxt) &&
        !document.querySelector('[role="navigation"] a[href*="/me"], [aria-label*="Tài khoản" i], [aria-label*="Account" i]')) {
      return { opened: false, authExpired: true, note: 'Phiên đăng nhập Facebook đã hết hạn (bị đăng xuất).' };
    }
    if (/bạn tạm thời bị chặn|tạm thời không thể sử dụng tính năng|we limit how often you can|you.?re temporarily restricted|action blocked/i.test(bodyTxt)) {
      return { opened: false, rateLimited: true, note: 'Facebook giới hạn tính năng bình luận / Spam Rate Limit.' };
    }

    // Đóng mọi hộp thoại cũ còn sót lại từ bài trước (tránh gõ nhầm vào bài trước!)
    const staleDialogs = [...document.querySelectorAll('[role="dialog"]')].filter(d => visible(d) && !/messenger|đoạn chat|chats?/i.test(d.getAttribute?.('aria-label') || ''));
    for (const sd of staleDialogs) {
      const cBtn = sd.querySelector('[aria-label="Đóng" i], [aria-label="Close" i]');
      if (cBtn) { try { cBtn.click(); } catch (_) {} }
    }
    if (staleDialogs.length > 0) {
      try { if (typeof KeyboardEvent !== 'undefined') document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, which: 27, bubbles: true })); } catch (_) {}
      await sleep(450);
    }
    const dialogsBeforeClick = new Set([...document.querySelectorAll('[role="dialog"]')]);

    const card = cardDomId ? document.querySelector(`[data-ntd-kw-card-id="${cardDomId}"]`) : null;
    if (!card || !card.isConnected) {
      return { opened: false, note: 'Không còn thấy thẻ bài viết trên trang tìm kiếm.' };
    }

    const COMMENT_BTN_EXACT_RE = /^(?:bình luận|comment|viết bình luận|write a comment|để lại bình luận|leave a comment)$/i;
    const COMMENT_BTN_LOOSE_RE = /(?:bình luận|comment)/i;
    const COMMENT_BTN_IGNORE_RE = /(?:thích|like|chia sẻ|share|phản hồi|xem thêm|xem tất cả|tất cả bình luận|view more|all comments|sắp xếp|sort|lọc|filter|\d+\s*(?:bình luận|comment))/i;
    const MAIN_COMPOSER_RE = /(bạn viết gì đi|bạn đang nghĩ gì|write something|what's on your mind)/i;

    const btns = [...card.querySelectorAll('[role="button"], button')].filter(visible);
    const cmtBtn = btns.find(b => {
      const aria = String(b.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim();
      const txt = String(b.innerText || b.textContent || '').replace(/\s+/g, ' ').trim();
      if (COMMENT_BTN_EXACT_RE.test(aria) || COMMENT_BTN_EXACT_RE.test(txt)) return true;
      const combined = aria || txt;
      return Boolean(combined) && combined.length <= 32 && COMMENT_BTN_LOOSE_RE.test(combined) && !COMMENT_BTN_IGNORE_RE.test(combined);
    });
    if (!cmtBtn) {
      return { opened: false, note: 'Không tìm thấy nút Bình luận trên thẻ bài viết.' };
    }

    try { card.scrollIntoView({ behavior: 'instant', block: 'center' }); } catch (_) {}
    await sleep(250);
    try { cmtBtn.scrollIntoView({ behavior: 'instant', block: 'center' }); } catch (_) {}
    await sleep(150);

    try {
      if (typeof MouseEvent !== 'undefined') {
        cmtBtn.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, view: window }));
        cmtBtn.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, view: window }));
        cmtBtn.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window }));
      }
    } catch (_) {}
    try { cmtBtn.click(); } catch (_) {}

    const hasCommentBox = (root) => {
      if (!root || typeof root.querySelectorAll !== 'function') return false;
      const boxes = [...root.querySelectorAll('[role="textbox"][contenteditable="true"], [contenteditable="true"][role="textbox"]')].filter(visible);
      return boxes.some(b => {
        const meta = `${b.getAttribute('aria-label') || ''} ${b.getAttribute('aria-placeholder') || ''}`;
        return !MAIN_COMPOSER_RE.test(meta);
      });
    };

    const pickDialogPostUrl = (dlg) => {
      try {
        if (location?.href && !/\/search\//i.test(location.href) && /facebook\.com/i.test(location.href)) {
          return location.href;
        }
        if (!dlg) return '';
        const links = [...dlg.querySelectorAll('a[href]')];
        for (const a of links) {
          const href = a.getAttribute('href') || '';
          if (/\/(?:posts|permalink|share\/[pvr]|reel|photo|watch|story\.php|permalink\.php)/i.test(href)) {
            return new URL(href, location.origin).href;
          }
        }
      } catch (_) {}
      return '';
    };

    for (let i = 0; i < 12; i++) {
      const newDialogs = [...document.querySelectorAll('[role="dialog"]')].filter(d => !dialogsBeforeClick.has(d));
      const dlg = newDialogs[newDialogs.length - 1] || null;
      if (dlg && hasCommentBox(dlg)) {
        try { if (cardDomId) dlg.setAttribute('data-ntd-kw-dialog-for', cardDomId); } catch (_) {}
        const ageLimit = Number(maxPostAgeDays);
        if (Number.isFinite(ageLimit) && ageLimit > 0) {
          const nowSec = Math.floor(Date.now() / 1000);
          const scanFiberEpoch = (el) => {
            if (!el) return 0;
            const fk = Object.keys(el).find(k => k.startsWith('__reactFiber$') || k.startsWith('__reactInternalInstance$'));
            if (!fk) return 0;
            const seen = new Set();
            let best = 0;
            const walk = (obj, d) => {
              if (!obj || typeof obj !== 'object' || d > 5 || seen.size > 200) return;
              if (seen.has(obj)) return;
              seen.add(obj);
              const ct = obj.creation_time || obj.publish_time;
              if (typeof ct === 'number' && ct > 1400000000 && ct <= nowSec + 86400 && ct > best) best = ct;
              const ks = Object.keys(obj);
              for (let kIdx = 0; kIdx < ks.length && kIdx < 28; kIdx++) {
                const k = ks[kIdx];
                if (k === 'children' || k === '_owner' || k === 'stateNode' || k.startsWith('__')) continue;
                if (obj[k] && typeof obj[k] === 'object') walk(obj[k], d + 1);
              }
            };
            let cur = el[fk];
            for (let s = 0; cur && s < 25 && !best; s++, cur = cur.return) {
              if (cur.memoizedProps) walk(cur.memoizedProps, 0);
            }
            return best;
          };
          const dlgEpoch = scanFiberEpoch(dlg) || scanFiberEpoch(dlg.querySelector?.('[role="article"]'));
          if (dlgEpoch > 0) {
            const dlgAgeDays = Math.max(0, (nowSec - dlgEpoch) / 86400);
            if (dlgAgeDays > ageLimit) {
              const dObj = new Date(dlgEpoch * 1000);
              const dLabel = `${String(dObj.getDate()).padStart(2, '0')}/${String(dObj.getMonth() + 1).padStart(2, '0')}/${dObj.getFullYear()}`;
              return { opened: false, tooOld: true, postTimeLabel: dLabel, note: `Bỏ qua: Bài viết đã đăng từ ${dLabel} (quá ${ageLimit} ngày).`, resolvedPostUrl: pickDialogPostUrl(dlg) };
            }
          }
        }
        return { opened: true, mode: 'dialog', resolvedPostUrl: pickDialogPostUrl(dlg) };
      }
      if (hasCommentBox(card)) {
        return { opened: true, mode: 'inline', resolvedPostUrl: '' };
      }
      await sleep(300);
    }

    return { opened: false, note: 'Đã bấm nút Bình luận nhưng chưa thấy ô nhập bình luận hiện ra.' };
  } catch (err) {
    return { opened: false, note: err?.message || 'Lỗi khi mở khung bình luận trên bài viết.' };
  }
}

function closeSearchPostDialogDomScript() {
  try {
    const dlgs = [...document.querySelectorAll('[role="dialog"]')].filter(d => {
      if (!d || !d.isConnected) return false;
      if (/messenger|đoạn chat|chats?/i.test(d.getAttribute?.('aria-label') || '')) return false;
      try {
        const r = d.getBoundingClientRect();
        return r.width > 40 && r.height > 40;
      } catch (_) {
        return true;
      }
    });
    for (const dlg of dlgs) {
      const closeBtn = dlg.querySelector('[aria-label="Đóng" i], [aria-label="Close" i], [role="button"][aria-label*="Đóng" i], [role="button"][aria-label*="Close" i]');
      if (closeBtn) {
        try { closeBtn.click(); } catch (_) {}
      }
    }
    try {
      if (typeof KeyboardEvent !== 'undefined') {
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, which: 27, bubbles: true }));
      }
    } catch (_) {}
    return { closed: true };
  } catch (_) {
    return { closed: false };
  }
}

async function isCurrentLicenseAdmin() {
  try {
    const store = await chrome.storage.local.get(['license', 'ntd_license']).catch(() => ({}));
    const localLic = store?.license || store?.ntd_license || null;
    if (globalThis.__NTD_TEST_ENV__) {
      if (!localLic || !localLic.username) return true;
      return normalizeUserRole(localLic.role, localLic.username) === 'admin';
    }
    const validLic = await checkCurrentLicense(false).catch(() => null);
    if (!validLic || !validLic.username) return false;
    return normalizeUserRole(validLic.role, validLic.username) === 'admin';
  } catch (_) {
    return false;
  }
}

async function startPostCommentCampaign(targetAccountIds = [], rawConfig = {}, directAccounts = []) {
  if (!(await isCurrentLicenseAdmin())) {
    return { ok: false, error: '⛔ Tính năng CMT bài viết chỉ dành riêng cho tài khoản Admin.' };
  }
  if (postCommentRunning) {
    return { ok: false, error: 'Tiến trình CMT bài viết đang chạy.' };
  }
  const config = normalizePostCommentConfig(rawConfig);
  if (!config.commentText) {
    return { ok: false, error: 'Vui lòng nhập nội dung bình luận trước khi chạy.' };
  }
  const searchQueries = config.mode === 'keyword_search'
    ? buildKeywordSearchQueries(config.searchKeywords, config.searchLocations, { expandSynonyms: config.expandSynonyms })
    : [];
  if (config.mode === 'keyword_search' && !searchQueries.length) {
    return { ok: false, error: 'Vui lòng nhập ít nhất 1 từ khóa mục tiêu để săn bài (VD: khai trương, chuyển nhà).' };
  }

  await abortAutoFbNotifyScanIfRunning('Đang chạy CMT lại bài viết đã đăng');

  const campaigns = await readCampaigns();
  if (Object.values(campaigns || {}).some(c => c && (c.state === 'running' || c.state === 'waiting' || Boolean(c.active)))) {
    return { ok: false, error: 'Đang có chiến dịch Đăng bài chạy. Hãy tạm dừng hoặc đợi hoàn tất trước khi chạy CMT.' };
  }
  if (warmupRunning) {
    return { ok: false, error: 'Đang chạy Nuôi tài khoản Facebook. Hãy đợi hoàn tất hoặc dừng Nuôi trước.' };
  }

  let accounts = await readAccounts();
  if (Array.isArray(directAccounts) && directAccounts.length > 0) {
    if (accounts.length === 0) {
      accounts = directAccounts;
    } else {
      const m = new Map(accounts.map(a => [a.id, a]));
      for (const da of directAccounts) {
        if (!da?.id) continue;
        const prev = m.get(da.id);
        m.set(da.id, prev ? { ...prev, ...da, cookies: da.cookies || prev.cookies || '' } : da);
      }
      accounts = Array.from(m.values());
    }
  }

  const idSet = new Set(Array.isArray(targetAccountIds) ? targetAccountIds.filter(Boolean) : []);
  const targets = accounts.filter(a => {
    if (!a) return false;
    if (idSet.size > 0 && !idSet.has(a.id)) return false;
    if (a.type === 'fanpage') {
      const p = a.parentAccountId ? accounts.find(x => x.id === a.parentAccountId) : null;
      return Boolean((a.cookies && a.cookies.trim()) || (p?.cookies && p.cookies.trim()));
    }
    return Boolean(a.cookies && a.cookies.trim());
  });

  if (!targets.length) {
    return { ok: false, error: 'Chưa chọn tài khoản Facebook nào có Cookie hợp lệ.' };
  }

  await chrome.storage.local.set({ postCommentConfig: config }).catch(() => {});

  let preRunFbCookies = [];
  if (!globalThis.__NTD_TEST_ENV__) {
    try {
      const existing = await chrome.cookies.getAll({}).catch(() => []);
      preRunFbCookies = existing.filter(c => c.domain && (c.domain.includes('facebook.com') || c.domain.includes('fb.com')));
    } catch (_) {}
  }

  postCommentRunning = true;
  postCommentStop = false;
  postCommentStatus = {
    running: true,
    currentAccountIndex: 0,
    totalAccounts: targets.length,
    currentAccountName: '',
    currentStep: 'Đang khởi tạo...',
    scannedPostsCount: 0,
    targetPostsTotal: targets.length * config.postCountPerAccount,
    doneCount: 0,
    successCount: 0,
    failCount: 0,
    countdownSec: 0,
    startedAt: Date.now(),
    finishedAt: 0,
    error: null
  };
  await chrome.storage.local.set({ postCommentStatus }).catch(() => {});
  broadcastPostCommentEvent({ type: 'POST_COMMENT_PROGRESS', status: postCommentStatus });

  (async () => {
    try {
      if (globalThis.__NTD_TEST_ENV__) {
        postCommentRunning = false;
        postCommentStatus = { ...postCommentStatus, running: false, currentStep: 'Đã hoàn tất (test)', finishedAt: Date.now() };
        await chrome.storage.local.set({ postCommentStatus }).catch(() => {});
        return;
      }

      const tab = await chrome.tabs.create({ url: 'about:blank', active: false });
      postCommentCurrentTabId = tab?.id || null;
      if (postCommentCurrentTabId) {
        await chrome.tabs.update(postCommentCurrentTabId, { autoDiscardable: false }).catch(() => {});
      }

      const { postCommentHistory = {} } = await chrome.storage.local.get('postCommentHistory');
      const historyMap = postCommentHistory && typeof postCommentHistory === 'object' ? { ...postCommentHistory } : {};

      for (let accIdx = 0; accIdx < targets.length && !postCommentStop; accIdx++) {
        const acc = targets[accIdx];
        postCommentStatus = {
          ...postCommentStatus,
          currentAccountIndex: accIdx + 1,
          currentAccountName: acc.name || 'Tài khoản Facebook',
          currentStep: `Đang nạp phiên đăng nhập cho "${acc.name || acc.id}"...`,
          countdownSec: 0
        };
        await chrome.storage.local.set({ postCommentStatus }).catch(() => {});
        broadcastPostCommentEvent({ type: 'POST_COMMENT_PROGRESS', status: postCommentStatus });

        try {
          const parentAcc = (acc.type === 'fanpage' && acc.parentAccountId)
            ? accounts.find(p => p.id === acc.parentAccountId)
            : accounts.find(p => p.type !== 'fanpage' && p.cookies);
          const effectiveCookies = (acc.cookies && acc.cookies.trim()) ? acc.cookies : (parentAcc?.cookies || '');
          const cookieObj = sanitizeFacebookCookieObj(parseUniversalCookies(effectiveCookies));
          if (!cookieObj?.c_user || !cookieObj?.xs) continue;

          const proxyToUse = acc.proxy || parentAcc?.proxy || null;
          await ensureAccountProxyReady(proxyToUse, acc.name);

          await clearFacebookCookiesOnly(false);
          await clearFacebookStorageForSwitch();
          await sleepMs(200);
          await injectCookies(cookieObj);
          await sleepMs(250);

          const pageId = acc.type === 'fanpage' ? String(acc.pageId || acc.fbId || '') : '';
          if (acc.type === 'fanpage' && pageId) {
            await chrome.cookies.set({
              url: 'https://www.facebook.com/',
              domain: '.facebook.com',
              name: 'i_user',
              value: pageId,
              path: '/',
              secure: true,
              sameSite: 'no_restriction'
            }).catch(() => {});
          } else {
            await chrome.cookies.remove({ url: 'https://www.facebook.com/', name: 'i_user' }).catch(() => {});
          }

          if (!postCommentCurrentTabId || postCommentStop) break;
          const waitUntilLoaded = async (msSettle = 2500) => {
            const deadline = Date.now() + 16000;
            while (Date.now() < deadline && !postCommentStop) {
              const t = await chrome.tabs.get(postCommentCurrentTabId).catch(() => null);
              if (!t) return false;
              if (t.status === 'complete') break;
              await sleepMs(350);
            }
            if (postCommentStop) return false;
            await sleepMs(msSettle);
            return true;
          };

          const accDoneKeys = Array.isArray(historyMap[acc.id]) ? historyMap[acc.id] : [];
          const globalKwDoneKeys = Array.isArray(historyMap.__global_keyword__) ? historyMap.__global_keyword__ : [];
          const excludeKeys = config.mode === 'keyword_search'
            ? Array.from(new Set([
                ...(config.dedupeAcrossAccounts ? globalKwDoneKeys : []),
                ...(config.skipAlreadyCommented ? accDoneKeys : [])
              ]))
            : (config.skipAlreadyCommented ? accDoneKeys : []);

          let foundPosts = [];
          const mergedByKey = new Map();
          let fallbackScanUrl = '';
          let lastSearchDiag = null;

          if (config.mode === 'keyword_search') {
            const rawSearchKwNorms = new Set(parseKeywordList(config.searchKeywords).map(k => String(k || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/đ/g, 'd').replace(/\s+/g, ' ').trim()));
            const includeKwList = expandKeywordsWithSynonyms(config.searchKeywords, { enabled: config.expandSynonyms, maxPerGroup: 12 });
            const excludeKwList = parseKeywordList(config.excludeKeywords).filter(ek => {
              const nek = String(ek || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/đ/g, 'd').replace(/\s+/g, ' ').trim();
              return nek && !rawSearchKwNorms.has(nek);
            });
            const rotatedQueries = searchQueries.length > 1
              ? [...searchQueries.slice(accIdx % searchQueries.length), ...searchQueries.slice(0, accIdx % searchQueries.length)]
              : searchQueries;

            const processedKeys = new Set(excludeKeys);
            let accAttempted = 0;
            let stopAccountLoop = false;
            let lastScriptError = '';

            const commentViaFallbackTab = async (targetUrl, textToSend) => {
              let tempTab = null;
              try {
                tempTab = await chrome.tabs.create({ url: targetUrl, active: false });
                if (!tempTab?.id) return { status: 'error', note: 'Không mở được tab phụ để bình luận bài viết.' };
                const deadline = Date.now() + 16000;
                while (Date.now() < deadline && !postCommentStop) {
                  const t = await chrome.tabs.get(tempTab.id).catch(() => null);
                  if (!t) return { status: 'error', note: 'Tab bình luận đã bị đóng.' };
                  if (t.status === 'complete') break;
                  await sleepMs(350);
                }
                if (postCommentStop) return { status: 'skipped', note: 'Đã dừng tiến trình.' };
                await sleepMs(2400);
                const execCmt = await chrome.scripting.executeScript({
                  target: { tabId: tempTab.id },
                  world: 'MAIN',
                  func: executeCommentOnPostDomScript,
                  args: [textToSend]
                }).catch(() => []);
                return execCmt?.[0]?.result || { status: 'error', note: 'Không thực thi được kịch bản bình luận trên tab phụ.' };
              } finally {
                if (tempTab?.id) {
                  await chrome.tabs.remove(tempTab.id).catch(() => {});
                }
              }
            };

            for (let qi = 0; qi < rotatedQueries.length && accAttempted < config.postCountPerAccount && !postCommentStop && !stopAccountLoop; qi++) {
              const qStr = rotatedQueries[qi];
              const searchUrl = buildFacebookSearchPostsUrl(qStr, { recentOnly: Boolean(config.recentOnly), publicOnly: true });
              if (!fallbackScanUrl) fallbackScanUrl = searchUrl;

              postCommentStatus.currentStep = `[${acc.name}] Đang săn bài viết theo từ khóa "${qStr}" (${qi + 1}/${rotatedQueries.length})...`;
              broadcastPostCommentEvent({ type: 'POST_COMMENT_PROGRESS', status: postCommentStatus });

              await chrome.tabs.update(postCommentCurrentTabId, { url: searchUrl, active: false }).catch(() => {});
              if (!(await waitUntilLoaded(2800))) break;

              if (qi === 0 && acc.type === 'fanpage' && pageId && typeof runPageProfileSwitcher === 'function') {
                await chrome.scripting.executeScript({
                  target: { tabId: postCommentCurrentTabId },
                  func: runPageProfileSwitcher,
                  args: [pageId, String(acc.name || '')]
                }).catch(() => {});
                await sleepMs(1200);
                await chrome.tabs.update(postCommentCurrentTabId, { url: searchUrl, active: false }).catch(() => {});
                if (!(await waitUntilLoaded(2400))) break;
              }

              if (!searchUrl.includes('&filters=')) {
                postCommentStatus.currentStep = `[${acc.name}] Đang bật Bộ lọc (Tất cả → Bài viết mới đây → Bài viết công khai) cho "${qStr}"...`;
                broadcastPostCommentEvent({ type: 'POST_COMMENT_PROGRESS', status: postCommentStatus });

                const filterResArr = await chrome.scripting.executeScript({
                  target: { tabId: postCommentCurrentTabId },
                  world: 'MAIN',
                  func: enableRecentPostsFilterDomScript,
                  args: [Boolean(config.recentOnly), true]
                }).catch(() => []);
                const filterRes = filterResArr?.[0]?.result || {};
                if (filterRes.clicked) {
                  const appliedParts = [];
                  if (filterRes.recentClicked || filterRes.recentAlreadyOn) appliedParts.push('Bài viết mới đây');
                  if (filterRes.publicClicked || filterRes.publicAlreadyOn) appliedParts.push('Bài viết công khai');
                  postCommentStatus.currentStep = `[${acc.name}] Đã bật lọc "${appliedParts.join(' + ') || 'Bộ lọc mới nhất'}" cho "${qStr}"...`;
                  broadcastPostCommentEvent({ type: 'POST_COMMENT_PROGRESS', status: postCommentStatus });
                  await sleepMs(2200);
                }
              }

              let lastScrollH = -1;
              let stagnantScrolls = 0;
              for (let scrollStep = 0; scrollStep < 8 && accAttempted < config.postCountPerAccount && !postCommentStop && !stopAccountLoop; scrollStep++) {
                const remaining = Math.max(1, config.postCountPerAccount - accAttempted);
                const extRes = await chrome.scripting.executeScript({
                  target: { tabId: postCommentCurrentTabId },
                  world: 'MAIN',
                  func: extractSearchPostsDomScript,
                  args: [remaining, Array.from(processedKeys), includeKwList, excludeKwList, qStr, config.maxPostAgeDays, Boolean(config.recentOnly && searchUrl.includes('&filters='))]
                }).catch((err) => { lastScriptError = err?.message || String(err); return []; });

                const batch = extRes?.[0]?.result?.posts || [];
                if (extRes?.[0]?.result?.stats) lastSearchDiag = extRes[0].result.stats;
                const curScrollH = Number(extRes?.[0]?.result?.scrollHeight) || 0;

                if (batch.length > 0) {
                  postCommentStatus.scannedPostsCount += batch.length;
                  broadcastPostCommentEvent({ type: 'POST_COMMENT_PROGRESS', status: postCommentStatus });
                }

                for (let bi = 0; bi < batch.length && accAttempted < config.postCountPerAccount && !postCommentStop && !stopAccountLoop; bi++) {
                  const post = batch[bi];
                  if (!post?.postKey || processedKeys.has(post.postKey)) continue;
                  processedKeys.add(post.postKey);
                  if (!(await doesActiveFbCookieMatch(cookieObj.c_user))) {
                    stopAccountLoop = true;
                    break;
                  }

                  const postIdxForAcc = accAttempted;
                  accAttempted++;
                  const textToSend = pickCommentTextForPost(config.commentText, config.multiSampleMode, postIdxForAcc);
                  let finalPostUrl = post.postUrl || searchUrl;
                  let res = null;

                  // Đánh dấu thẻ bài viết trên DOM đã xử lý ngay lập tức để các lượt cuộn sau không bao giờ bốc lại trùng bài
                  if (post.cardDomId) {
                    await chrome.scripting.executeScript({
                      target: { tabId: postCommentCurrentTabId },
                      func: (cid) => { const el = document.querySelector(`[data-ntd-kw-card-id="${cid}"]`); if (el) el.setAttribute('data-ntd-kw-done', '1'); },
                      args: [post.cardDomId]
                    }).catch(() => {});
                  }

                  postCommentStatus.currentStep = `[${acc.name}] Đang CMT bài ${accAttempted}/${config.postCountPerAccount} (từ khóa "${qStr}")${post.groupName ? ` · ${post.groupName}` : ''}...`;
                  broadcastPostCommentEvent({ type: 'POST_COMMENT_PROGRESS', status: postCommentStatus });

                  // Ưu tiên 1 (CHÍNH XÁC 100%): Khi đã có link bài viết thật -> mở bài đó trong 1 tab tách biệt để CMT đúng bài (không bao giờ CMT nhầm sang bài trước!)
                  if (post.postUrl) {
                    res = await commentViaFallbackTab(post.postUrl, textToSend);
                  }
                  // Ưu tiên 2 (Dự phòng an toàn): Chạy khi không có postUrl, HOẶC tab phụ chưa gõ/gửi được gì vì trang không khả dụng/không thấy ô CMT
                  const shouldTryInline = post.canInlineComment && post.cardDomId && (
                    !post.postUrl ||
                    (res && res.status === 'skipped' && (res.noCommentBox || res.unavailable) && !res.rateLimited && !res.authExpired)
                  );
                  if (shouldTryInline) {
                    const openResArr = await chrome.scripting.executeScript({
                      target: { tabId: postCommentCurrentTabId },
                      world: 'MAIN',
                      func: openSearchPostCardCommentDomScript,
                      args: [post.cardDomId, config.maxPostAgeDays]
                    }).catch(() => []);
                    const openRes = openResArr?.[0]?.result || {};
                    if (openRes.resolvedPostUrl) finalPostUrl = openRes.resolvedPostUrl;

                    if (openRes.tooOld) {
                      await chrome.scripting.executeScript({
                        target: { tabId: postCommentCurrentTabId },
                        func: closeSearchPostDialogDomScript
                      }).catch(() => {});
                      await sleepMs(300);
                      accAttempted = Math.max(0, accAttempted - 1);
                      continue;
                    } else if (openRes.authExpired) {
                      res = { status: 'error', authExpired: true, note: openRes.note || 'Phiên đăng nhập Facebook đã hết hạn.' };
                    } else if (openRes.rateLimited) {
                      res = { status: 'blocked', rateLimited: true, note: openRes.note || 'Facebook giới hạn bình luận.' };
                    } else if (openRes.opened) {
                      const execCmt = await chrome.scripting.executeScript({
                        target: { tabId: postCommentCurrentTabId },
                        world: 'MAIN',
                        func: executeCommentOnPostDomScript,
                        args: [textToSend, post.cardDomId]
                      }).catch(() => []);
                      res = execCmt?.[0]?.result || { status: 'error', note: 'Không thực thi được kịch bản bình luận trực tiếp.' };

                      await chrome.scripting.executeScript({
                        target: { tabId: postCommentCurrentTabId },
                        func: closeSearchPostDialogDomScript
                      }).catch(() => {});
                      await sleepMs(500);
                    }
                  }

                  if (!res) {
                    res = { status: 'skipped', note: 'Không mở được khung bình luận trên thẻ bài viết này.' };
                  }

                  postCommentStatus.doneCount++;
                  if (res.status === 'success') {
                    postCommentStatus.successCount++;
                    let histChanged = false;
                    const resolvedKey = finalPostUrl ? extractGroupPermalinkKey(finalPostUrl) : '';
                    const keysToRecord = Array.from(new Set([post.postKey, resolvedKey, ...(Array.isArray(post.altKeys) ? post.altKeys : [])].filter(Boolean)));
                    for (const rk of keysToRecord) processedKeys.add(rk);
                    const prevList = Array.isArray(historyMap[acc.id]) ? historyMap[acc.id] : [];
                    const nextAccList = [...prevList];
                    for (const rk of keysToRecord) {
                      if (!nextAccList.includes(rk)) { nextAccList.push(rk); histChanged = true; }
                    }
                    if (histChanged) historyMap[acc.id] = nextAccList.slice(-1000);
                    if (config.dedupeAcrossAccounts && keysToRecord.length) {
                      const prevGlobal = Array.isArray(historyMap.__global_keyword__) ? historyMap.__global_keyword__ : [];
                      const nextGlobal = [...prevGlobal];
                      let gChanged = false;
                      for (const rk of keysToRecord) {
                        if (!nextGlobal.includes(rk)) { nextGlobal.push(rk); gChanged = true; }
                      }
                      if (gChanged) { historyMap.__global_keyword__ = nextGlobal.slice(-3000); histChanged = true; }
                    }
                    if (histChanged) {
                      await chrome.storage.local.set({ postCommentHistory: historyMap }).catch(() => {});
                    }
                  } else {
                    postCommentStatus.failCount++;
                  }

                  await appendPostCommentLog({
                    id: crypto.randomUUID(),
                    accountId: acc.id,
                    accountName: acc.name || 'Nick FB',
                    groupName: post.groupName || '',
                    searchQuery: post.searchQuery || qStr,
                    postTimeLabel: post.postTimeLabel || '',
                    postUrl: finalPostUrl,
                    commentText: textToSend,
                    status: res.status || 'error',
                    note: res.note || '',
                    at: Date.now()
                  });

                  if (res.rateLimited || res.status === 'blocked') {
                    await isolateAccountForSpamRateLimit(acc.id, res.note || 'Facebook Spam Rate Limit khi bình luận').catch(() => {});
                    postCommentStatus.currentStep = `⛔ [${acc.name}] Gặp giới hạn spam Facebook — đã dừng nick này để bảo vệ tài khoản!`;
                    broadcastPostCommentEvent({ type: 'POST_COMMENT_PROGRESS', status: postCommentStatus });
                    stopAccountLoop = true;
                    break;
                  }
                  if (res.authExpired) {
                    await flagAccountNeedsRelogin(acc.id, res.note || 'Phiên đăng nhập hết hạn khi CMT bài viết').catch(() => {});
                    postCommentStatus.currentStep = `🔑 [${acc.name}] Phiên đăng nhập hết hạn (đã chuyển vào "${RELOGIN_ACCOUNT_GROUP}") — chuyển sang nick tiếp theo.`;
                    broadcastPostCommentEvent({ type: 'POST_COMMENT_PROGRESS', status: postCommentStatus });
                    stopAccountLoop = true;
                    break;
                  }

                  const hasMoreForAcc = accAttempted < config.postCountPerAccount;
                  const hasMoreAccs = accIdx < targets.length - 1;
                  if ((hasMoreForAcc || hasMoreAccs) && !postCommentStop) {
                    const gapSec = Math.floor(Math.random() * (config.gapMax - config.gapMin + 1)) + config.gapMin;
                    for (let s = gapSec; s > 0 && !postCommentStop; s--) {
                      postCommentStatus.countdownSec = s;
                      postCommentStatus.currentStep = `⏳ Chờ ${s}s trước lượt CMT tiếp theo...`;
                      broadcastPostCommentEvent({ type: 'POST_COMMENT_PROGRESS', status: postCommentStatus });
                      await sleepMs(1000);
                    }
                    postCommentStatus.countdownSec = 0;
                  }
                }

                if (accAttempted >= config.postCountPerAccount || stopAccountLoop || postCommentStop) break;

                if (curScrollH === lastScrollH) {
                  stagnantScrolls++;
                  if (stagnantScrolls >= 2) break;
                } else {
                  stagnantScrolls = 0;
                  lastScrollH = curScrollH;
                }

                await chrome.scripting.executeScript({
                  target: { tabId: postCommentCurrentTabId },
                  func: () => window.scrollBy({ top: 1500, behavior: 'smooth' })
                }).catch(() => {});
                await sleepMs(1700);
              }
            }

            if (accAttempted === 0 && !postCommentStop) {
              await appendPostCommentLog({
                id: crypto.randomUUID(),
                accountId: acc.id,
                accountName: acc.name || 'Nick FB',
                groupName: '',
                searchQuery: searchQueries.slice(0, 2).join(', '),
                postUrl: fallbackScanUrl,
                commentText: '',
                status: 'skipped',
                note: `Không tìm thấy bài viết công khai nào đạt điều kiện${lastSearchDiag ? ` (Thấy ${lastSearchDiag.totalCards} thẻ: ${lastSearchDiag.tooOld} quá hạn, ${lastSearchDiag.noKwMatch} không khớp key, ${lastSearchDiag.noLink} không có nút CMT/link, ${lastSearchDiag.duped} đã CMT, ${lastSearchDiag.excludedKw} bị loại trừ)` : (lastScriptError ? ` (Lỗi chạy script trên tab: ${lastScriptError})` : ' (Tab Facebook chưa tải kịp hoặc chưa đăng nhập)')}.`,
                at: Date.now()
              });
            }
            continue;
          } else {
            const profileIdForActivity = (acc.type === 'fanpage' && pageId) ? pageId : (cookieObj.c_user || acc.fbId || 'me');
            const activityUrl = buildFacebookActivityGroupPostsUrl(profileIdForActivity);
            fallbackScanUrl = activityUrl;

            postCommentStatus.currentStep = `Đang mở Nhật ký hoạt động (Bài viết trong nhóm) của "${acc.name}"...`;
            broadcastPostCommentEvent({ type: 'POST_COMMENT_PROGRESS', status: postCommentStatus });

            await chrome.tabs.update(postCommentCurrentTabId, { url: activityUrl, active: false }).catch(() => {});
            if (!(await waitUntilLoaded(2600))) break;

            if (acc.type === 'fanpage' && pageId && typeof runPageProfileSwitcher === 'function') {
              await chrome.scripting.executeScript({
                target: { tabId: postCommentCurrentTabId },
                func: runPageProfileSwitcher,
                args: [pageId, String(acc.name || '')]
              }).catch(() => {});
              await sleepMs(1200);
              const curTab = await chrome.tabs.get(postCommentCurrentTabId).catch(() => null);
              if (curTab?.url && !curTab.url.includes('allactivity')) {
                await chrome.tabs.update(postCommentCurrentTabId, { url: activityUrl, active: false }).catch(() => {});
                await waitUntilLoaded(2200);
              }
            }

            // Nếu Facebook mở vào trang menu tổng "Nhật ký hoạt động", tự động bấm vào "Bài viết và bình luận trong nhóm"
            for (let navAttempt = 0; navAttempt < 4 && !postCommentStop; navAttempt++) {
              const navRes = await chrome.scripting.executeScript({
                target: { tabId: postCommentCurrentTabId },
                func: openActivityGroupPostsSectionDomScript
              }).catch(() => []);
              const st = navRes?.[0]?.result;
              if (st?.ready) break;
              if (st?.clicked) {
                postCommentStatus.currentStep = `Đang mở mục "Bài viết và bình luận trong nhóm" cho "${acc.name}"...`;
                broadcastPostCommentEvent({ type: 'POST_COMMENT_PROGRESS', status: postCommentStatus });
                await waitUntilLoaded(2500);
              } else {
                await sleepMs(1000);
              }
            }

            let lastScrollH = -1;
            let stagnantScrolls = 0;

            for (let scrollStep = 0; scrollStep < 12 && mergedByKey.size < config.postCountPerAccount && !postCommentStop; scrollStep++) {
              const extRes = await chrome.scripting.executeScript({
                target: { tabId: postCommentCurrentTabId },
                func: extractActivityLogGroupPostsDomScript,
                args: [config.postCountPerAccount, excludeKeys]
              }).catch(() => []);

              const batch = extRes?.[0]?.result?.posts || [];
              const curScrollH = Number(extRes?.[0]?.result?.scrollHeight) || 0;
              for (const p of batch) {
                if (p?.postKey && !mergedByKey.has(p.postKey) && mergedByKey.size < config.postCountPerAccount) {
                  mergedByKey.set(p.postKey, p);
                }
              }
              if (mergedByKey.size >= config.postCountPerAccount) break;

              if (curScrollH === lastScrollH) {
                stagnantScrolls++;
                if (stagnantScrolls >= 2) break;
              } else {
                stagnantScrolls = 0;
                lastScrollH = curScrollH;
              }

              await chrome.scripting.executeScript({
                target: { tabId: postCommentCurrentTabId },
                func: () => window.scrollBy({ top: 1400, behavior: 'smooth' })
              }).catch(() => {});
              await sleepMs(1600);
            }
          }

          foundPosts = Array.from(mergedByKey.values()).slice(0, config.postCountPerAccount);
          postCommentStatus.scannedPostsCount += foundPosts.length;
          postCommentStatus.currentStep = config.mode === 'keyword_search'
            ? `Tìm thấy ${foundPosts.length} bài viết khớp từ khóa cho "${acc.name}". Bắt đầu CMT...`
            : `Tìm thấy ${foundPosts.length} bài viết đã đăng trong nhóm cho "${acc.name}". Bắt đầu CMT...`;
          broadcastPostCommentEvent({ type: 'POST_COMMENT_PROGRESS', status: postCommentStatus });

          if (!foundPosts.length) {
            await appendPostCommentLog({
              id: crypto.randomUUID(),
              accountId: acc.id,
              accountName: acc.name || 'Nick FB',
              groupName: '',
              searchQuery: config.mode === 'keyword_search' ? searchQueries.slice(0, 2).join(', ') : '',
              postUrl: fallbackScanUrl,
              commentText: '',
              status: 'skipped',
              note: config.mode === 'keyword_search'
                ? (`Không tìm thấy bài viết công khai nào đạt điều kiện${lastSearchDiag ? ` (Thấy ${lastSearchDiag.totalCards} thẻ: ${lastSearchDiag.tooOld} quá hạn, ${lastSearchDiag.noLink} chưa có link, ${lastSearchDiag.duped} đã CMT, ${lastSearchDiag.excludedKw} bị loại trừ)` : ''}.`)
                : 'Không tìm thấy bài viết nào trong Nhật ký hoạt động (hoặc nick chưa đăng bài trong nhóm / đã CMT hết).',
              at: Date.now()
            });
            continue;
          }

          for (let pi = 0; pi < foundPosts.length && !postCommentStop; pi++) {
            const post = foundPosts[pi];
            if (!(await doesActiveFbCookieMatch(cookieObj.c_user))) break;

            postCommentStatus.currentStep = `[${acc.name}] Đang mở bài ${pi + 1}/${foundPosts.length}${post.groupName ? ` (${post.groupName})` : ''}...`;
            broadcastPostCommentEvent({ type: 'POST_COMMENT_PROGRESS', status: postCommentStatus });

            await chrome.tabs.update(postCommentCurrentTabId, { url: post.postUrl, active: false }).catch(() => {});
            if (!(await waitUntilLoaded(2400))) break;

            const textToSend = pickCommentTextForPost(config.commentText, config.multiSampleMode, pi);
            const execCmt = await chrome.scripting.executeScript({
              target: { tabId: postCommentCurrentTabId },
              world: 'MAIN',
              func: executeCommentOnPostDomScript,
              args: [textToSend]
            }).catch(() => []);
            const res = execCmt?.[0]?.result || { status: 'error', note: 'Không thực thi được kịch bản bình luận trên tab.' };

            postCommentStatus.doneCount++;
            if (res.status === 'success') {
              postCommentStatus.successCount++;
              let histChanged = false;
              const prevList = Array.isArray(historyMap[acc.id]) ? historyMap[acc.id] : [];
              if (post.postKey && !prevList.includes(post.postKey)) {
                historyMap[acc.id] = [...prevList, post.postKey].slice(-1000);
                histChanged = true;
              }
              if (config.mode === 'keyword_search' && config.dedupeAcrossAccounts && post.postKey) {
                const prevGlobal = Array.isArray(historyMap.__global_keyword__) ? historyMap.__global_keyword__ : [];
                if (!prevGlobal.includes(post.postKey)) {
                  historyMap.__global_keyword__ = [...prevGlobal, post.postKey].slice(-3000);
                  histChanged = true;
                }
              }
              if (histChanged) {
                await chrome.storage.local.set({ postCommentHistory: historyMap }).catch(() => {});
              }
            } else {
              postCommentStatus.failCount++;
            }

            await appendPostCommentLog({
              id: crypto.randomUUID(),
              accountId: acc.id,
              accountName: acc.name || 'Nick FB',
              groupName: post.groupName || '',
              searchQuery: post.searchQuery || '',
              postTimeLabel: post.postTimeLabel || '',
              postUrl: post.postUrl,
              commentText: textToSend,
              status: res.status || 'error',
              note: res.note || '',
              at: Date.now()
            });

            if (res.rateLimited || res.status === 'blocked') {
              await isolateAccountForSpamRateLimit(acc.id, res.note || 'Facebook Spam Rate Limit khi bình luận').catch(() => {});
              postCommentStatus.currentStep = `⛔ [${acc.name}] Gặp giới hạn spam Facebook — đã dừng nick này để bảo vệ tài khoản!`;
              broadcastPostCommentEvent({ type: 'POST_COMMENT_PROGRESS', status: postCommentStatus });
              break;
            }
            if (res.authExpired) {
              await flagAccountNeedsRelogin(acc.id, res.note || 'Phiên đăng nhập hết hạn khi CMT bài viết').catch(() => {});
              postCommentStatus.currentStep = `🔑 [${acc.name}] Phiên đăng nhập hết hạn (đã chuyển vào "${RELOGIN_ACCOUNT_GROUP}") — chuyển sang nick tiếp theo.`;
              broadcastPostCommentEvent({ type: 'POST_COMMENT_PROGRESS', status: postCommentStatus });
              break;
            }

            const hasMoreForAcc = pi < foundPosts.length - 1;
            const hasMoreAccs = accIdx < targets.length - 1;
            if ((hasMoreForAcc || hasMoreAccs) && !postCommentStop) {
              const gapSec = Math.floor(Math.random() * (config.gapMax - config.gapMin + 1)) + config.gapMin;
              for (let s = gapSec; s > 0 && !postCommentStop; s--) {
                postCommentStatus.countdownSec = s;
                postCommentStatus.currentStep = `⏳ Chờ ${s}s trước lượt CMT tiếp theo...`;
                broadcastPostCommentEvent({ type: 'POST_COMMENT_PROGRESS', status: postCommentStatus });
                await sleepMs(1000);
              }
              postCommentStatus.countdownSec = 0;
            }
          }
        } catch (accErr) {
          console.warn('[PostComment] Lỗi nick:', acc.name, accErr?.message || accErr);
          postCommentStatus.failCount++;
          await appendPostCommentLog({
            id: crypto.randomUUID(),
            accountId: acc.id,
            accountName: acc.name || 'Nick FB',
            groupName: '',
            searchQuery: config.mode === 'keyword_search' ? searchQueries.slice(0, 2).join(', ') : '',
            postUrl: '',
            commentText: '',
            status: 'error',
            note: `Lỗi tiến trình nick: ${accErr?.message || String(accErr)}`,
            at: Date.now()
          });
        }
      }
    } catch (e) {
      postCommentStatus.error = e?.message || 'Lỗi tiến trình CMT bài viết';
    } finally {
      if (postCommentCurrentTabId) {
        await safeRemoveFbTab(postCommentCurrentTabId);
        postCommentCurrentTabId = null;
      }
      if (preRunFbCookies.some(c => c.name === 'c_user')) {
        try {
          await clearFacebookCookiesOnly(false);
          const restoreMap = {};
          for (const ck of preRunFbCookies) {
            if (!restoreMap[ck.name] || ck.domain.startsWith('.')) restoreMap[ck.name] = ck.value;
          }
          await injectCookies(sanitizeFacebookCookieObj(restoreMap));
          if (restoreMap.i_user) {
            await chrome.cookies.set({ url: 'https://www.facebook.com/', domain: '.facebook.com', name: 'i_user', value: restoreMap.i_user, path: '/', secure: true, sameSite: 'no_restriction' }).catch(() => {});
          }
        } catch (_) {}
      }
      await clearExtensionProxy().catch(() => {});
      const wasStopped = postCommentStop;
      postCommentRunning = false;
      postCommentStop = false;
      postCommentStatus = {
        ...postCommentStatus,
        running: false,
        countdownSec: 0,
        currentStep: wasStopped ? '⏹️ Đã dừng theo yêu cầu.' : '✅ Hoàn tất chiến dịch CMT bài viết!',
        finishedAt: Date.now()
      };
      await chrome.storage.local.set({ postCommentStatus }).catch(() => {});
      const { postCommentLogs: finalLogs = [] } = await chrome.storage.local.get('postCommentLogs').catch(() => ({ postCommentLogs: [] }));
      broadcastPostCommentEvent({ type: 'POST_COMMENT_DONE', status: postCommentStatus, logs: Array.isArray(finalLogs) ? finalLogs : [] });
    }
  })();

  return { ok: true, started: true, totalAccounts: targets.length, targetPostsTotal: targets.length * config.postCountPerAccount };
}

async function stopPostCommentCampaign() {
  postCommentStop = true;
  postCommentRunning = false;
  if (postCommentCurrentTabId) {
    await safeRemoveFbTab(postCommentCurrentTabId);
    postCommentCurrentTabId = null;
  }
  postCommentStatus = {
    ...postCommentStatus,
    running: false,
    countdownSec: 0,
    currentStep: '⏹️ Đã dừng CMT bài viết.',
    finishedAt: Date.now()
  };
  await chrome.storage.local.set({ postCommentStatus }).catch(() => {});
  broadcastPostCommentEvent({ type: 'POST_COMMENT_DONE', status: postCommentStatus });
  return { ok: true, stopped: true };
}

async function deferAutoFbNotifyScan(reason = 'Có tiến trình Facebook đang hoạt động') {
  const patch = {
    fbNotifyAutoScanDeferred: true,
    fbNotifyAutoScanSkipReason: reason,
    fbNotifyAutoScanLastSkippedAt: Date.now()
  };
  if (fbNotifyAutoScanPrevLastRunAt !== null) {
    patch.fbNotifyAutoScanLastRunAt = fbNotifyAutoScanPrevLastRunAt;
  }
  await chrome.storage.local.set(patch).catch(() => {});
  broadcastFbNotifyEvent({
    type: 'FB_NOTIFY_AUTO_SCAN_STATUS',
    status: { enabled: true, deferred: true, skipReason: reason, lastSkippedAt: patch.fbNotifyAutoScanLastSkippedAt }
  });
}

async function abortAutoFbNotifyScanIfRunning(reason = 'Có tiến trình Facebook mới được khởi động') {
  if (!fbNotifyScanRunning || !fbNotifyScanIsAuto) return false;
  fbNotifyScanAbortedForPreemption = true;
  await deferAutoFbNotifyScan(reason);
  await stopFbNotificationScan().catch(() => {});
  if (fbNotifyScanActiveRunPromise) {
    await Promise.race([
      fbNotifyScanActiveRunPromise.catch(() => {}),
      sleepMs(globalThis.__NTD_TEST_ENV__ ? 50 : 1500)
    ]);
  }
  return true;
}

export async function syncFbNotifyAutoScanAlarm(explicitEnabled = undefined) {
  try {
    const st = await chrome.storage.local.get(['fbNotifyAutoScanEnabled', 'fbNotifyAutoScanNextAt']);
    const enabled = typeof explicitEnabled === 'boolean'
      ? explicitEnabled
      : (st?.fbNotifyAutoScanEnabled !== false);
    if (typeof explicitEnabled === 'boolean') {
      const nextAt = enabled ? (Date.now() + FB_NOTIFY_AUTO_SCAN_INTERVAL_MS) : null;
      await chrome.storage.local.set({
        fbNotifyAutoScanEnabled: enabled,
        ...(enabled ? { fbNotifyAutoScanNextAt: nextAt } : { fbNotifyAutoScanNextAt: null, fbNotifyAutoScanDeferred: false, fbNotifyAutoScanSkipReason: '' })
      }).catch(() => {});
    }
    if (isWebEmbeddedWorker || globalThis.__NTD_TEST_ENV__) return { ok: true, enabled };

    if (!enabled) {
      await chrome.alarms?.clear?.(FB_NOTIFY_AUTO_SCAN_ALARM).catch?.(() => {});
      return { ok: true, enabled: false };
    }

    const existing = await chrome.alarms?.get?.(FB_NOTIFY_AUTO_SCAN_ALARM).catch?.(() => null);
    if (!existing) {
      chrome.alarms?.create?.(FB_NOTIFY_AUTO_SCAN_ALARM, {
        delayInMinutes: 60,
        periodInMinutes: 60
      });
      if (!st?.fbNotifyAutoScanNextAt) {
        await chrome.storage.local.set({ fbNotifyAutoScanNextAt: Date.now() + FB_NOTIFY_AUTO_SCAN_INTERVAL_MS }).catch(() => {});
      }
    }
    return { ok: true, enabled: true };
  } catch (_) {
    return { ok: false, enabled: false };
  }
}

export async function runAutoFbNotificationScanIfIdle({ trigger = 'alarm' } = {}) {
  if (isWebEmbeddedWorker) return { ok: false, skipped: true, reason: 'web_runtime' };
  if (fbNotifyAutoScanChecking) return { ok: false, busy: true, skipped: true, reason: 'already_checking' };
  fbNotifyAutoScanChecking = true;
  try {
    const st = await chrome.storage.local.get([
      'fbNotifyAutoScanEnabled',
      'fbNotifyAutoScanLastRunAt',
      'fbNotifyAutoScanDeferred',
      'license'
    ]);
    if (st?.fbNotifyAutoScanEnabled === false) {
      return { ok: false, skipped: true, reason: 'disabled' };
    }
    if (String(st?.license?.role || '').toLowerCase() === 'intern') {
      return { ok: false, skipped: true, reason: 'intern_role' };
    }

    const now = Date.now();
    const lastRunAt = Number(st?.fbNotifyAutoScanLastRunAt) || 0;
    if (trigger === 'periodic_retry') {
      if (!st?.fbNotifyAutoScanDeferred) {
        return { ok: false, skipped: true, reason: 'not_deferred' };
      }
      if (lastRunAt > 0 && (now - lastRunAt) < FB_NOTIFY_AUTO_SCAN_INTERVAL_MS) {
        return { ok: false, skipped: true, reason: 'interval_not_elapsed' };
      }
    }

    if (!globalThis.__NTD_TEST_ENV__) {
      const validLicense = await checkCurrentLicense(false).catch(() => false);
      if (!validLicense) {
        return { ok: false, skipped: true, reason: 'invalid_license' };
      }
    }

    const activeFb = await getActiveFacebookProcessStatus();
    if (activeFb.busy) {
      await chrome.storage.local.set({
        fbNotifyAutoScanDeferred: true,
        fbNotifyAutoScanSkipReason: activeFb.reason,
        fbNotifyAutoScanLastSkippedAt: now,
        fbNotifyAutoScanNextAt: now + FB_NOTIFY_AUTO_SCAN_INTERVAL_MS
      }).catch(() => {});
      broadcastFbNotifyEvent({
        type: 'FB_NOTIFY_AUTO_SCAN_STATUS',
        status: {
          enabled: true,
          deferred: true,
          skipReason: activeFb.reason,
          lastSkippedAt: now,
          nextAt: now + FB_NOTIFY_AUTO_SCAN_INTERVAL_MS
        }
      });
      return { ok: false, busy: true, skipped: true, reason: activeFb.reason };
    }

    fbNotifyAutoScanPrevLastRunAt = lastRunAt;
    const nextAt = now + FB_NOTIFY_AUTO_SCAN_INTERVAL_MS;
    await chrome.storage.local.set({
      fbNotifyAutoScanDeferred: false,
      fbNotifyAutoScanSkipReason: '',
      fbNotifyAutoScanLastRunAt: now,
      fbNotifyAutoScanNextAt: nextAt
    }).catch(() => {});

    const res = await startFbNotificationScan([], [], { isAuto: true });
    if (!res?.ok && res?.busy) {
      await chrome.storage.local.set({
        fbNotifyAutoScanLastRunAt: lastRunAt,
        fbNotifyAutoScanDeferred: true,
        fbNotifyAutoScanSkipReason: res.error || 'Có tiến trình Facebook đang chạy',
        fbNotifyAutoScanLastSkippedAt: Date.now()
      }).catch(() => {});
    }
    broadcastFbNotifyEvent({
      type: 'FB_NOTIFY_AUTO_SCAN_STATUS',
      status: {
        enabled: true,
        deferred: !res?.ok && Boolean(res?.busy),
        skipReason: res?.busy ? res.error : '',
        lastRunAt: (!res?.ok && res?.busy) ? lastRunAt : now,
        nextAt
      }
    });
    return { ...res, isAuto: true, lastRunAt: (!res?.ok && res?.busy) ? lastRunAt : now, nextAt };
  } finally {
    fbNotifyAutoScanChecking = false;
  }
}

// ── Google Maps Scraper Background Loop & Helpers ───────────────────────────
const sleepMs = ms => new Promise(r => setTimeout(r, ms));

const CURRENT_PHONE_PREFIXES = [
  '032', '033', '034', '035', '036', '037', '038', '039',
  '086', '096', '097', '098',
  '081', '082', '083', '084', '085', '088', '091', '094',
  '070', '076', '077', '078', '079', '089', '090', '093',
  '052', '056', '058', '092',
  '059', '099',
  '087',
  '055'
];

const HOTLINE_PHONE_PREFIXES = [
  '1900', '1800',
  '024', '028',
  '0203', '0204', '0205', '0206', '0207', '0208', '0209',
  '0210', '0211', '0212', '0213', '0214', '0215', '0216', '0218', '0219',
  '0220', '0221', '0222', '0225', '0226', '0227', '0228', '0229',
  '0232', '0233', '0234', '0235', '0236', '0237', '0238', '0239',
  '0251', '0252', '0254', '0255', '0256', '0257', '0258', '0259',
  '0260', '0261', '0262', '0263', '0269',
  '0270', '0271', '0272', '0273', '0274', '0275', '0276', '0277',
  '0290', '0291', '0292', '0293', '0294', '0296', '0297', '0299'
];

const OLD_PHONE_PREFIXES = [
  '0162', '0163', '0164', '0165', '0166', '0167', '0168', '0169',
  '0120', '0121', '0122', '0126', '0128',
  '0123', '0124', '0125', '0127', '0129',
  '0186', '0188',
  '0199'
];

function normPhoneWorker(p) {
  if (!p) return '';
  let s = String(p).replace(/\D+/g, '');
  if (s.startsWith('0084')) s = s.slice(4);
  else if (s.startsWith('84') && s.length >= 10) s = s.slice(2);
  if (/^(1800|1900|111|112|113|114|115|156|5656)/.test(s)) return s;
  if (!s.startsWith('0') && (s.length === 9 || s.length === 10)) s = '0' + s;
  return s;
}

function classifyPhoneWorker(phone) {
  if (!phone) return null;
  const p = normPhoneWorker(phone);
  if (!p) return null;
  for (const pre of CURRENT_PHONE_PREFIXES) {
    if (p.startsWith(pre) && p.length === 10) return 'current';
  }
  for (const pre of HOTLINE_PHONE_PREFIXES) {
    if (p.startsWith(pre)) return 'hotline';
  }
  for (const pre of OLD_PHONE_PREFIXES) {
    if (p.startsWith(pre) && p.length === 11) return 'old';
  }
  if (/^(1800|1900)\d{4,6}$/.test(p) || /^02\d{8,9}$/.test(p)) return 'hotline';
  if (p.length === 10 && p.startsWith('0')) return 'current';
  if (p.length === 11 && p.startsWith('0')) return 'old';
  return 'other';
}

function parsePrefixListWorker(raw) {
  if (Array.isArray(raw)) {
    return raw.map(x => String(x || '').replace(/\D+/g, '')).filter(x => x.length >= 2 && x.length <= 6);
  }
  return String(raw || '')
    .split(/[\s,;|/]+/)
    .map(token => {
      let d = token.replace(/\D+/g, '');
      if (d === '84') return '0';
      if (d.startsWith('84') && d.length >= 3) {
        const rest = d.slice(2);
        d = rest.startsWith('0') ? rest : ('0' + rest);
      }
      return d;
    })
    .filter(d => d === '0' || (d.length >= 2 && d.length <= 6));
}

function isPhoneAllowedWorker(phone, allowedTypes = null) {
  const clean = normPhoneWorker(phone);
  if (!clean) return false;
  const types = allowedTypes || { current: true, hotline: false, old: false };
  const category = classifyPhoneWorker(clean);
  if (!category || !types[category]) return false;
  const customPrefixes = parsePrefixListWorker(types.customPrefixes);
  if (customPrefixes.length > 0) {
    return customPrefixes.some(pre => clean.startsWith(pre));
  }
  return true;
}

const PROVINCE_AREA_CODES_WORKER = {
  'Hà Nội': '024', 'Hồ Chí Minh': '028', 'TP.HCM': '028', 'Sài Gòn': '028',
  'Hải Phòng': '0225', 'Đà Nẵng': '0236', 'Cần Thơ': '0292', 'An Giang': '0296',
  'Bà Rịa - Vũng Tàu': '0254', 'Vũng Tàu': '0254', 'Bạc Liêu': '0291', 'Bắc Giang': '0204',
  'Bắc Kạn': '0209', 'Bắc Ninh': '0222', 'Bến Tre': '0275', 'Bình Dương': '0274',
  'Bình Định': '0256', 'Bình Phước': '0271', 'Bình Thuận': '0252', 'Cà Mau': '0290',
  'Cao Bằng': '0206', 'Đắk Lắk': '0262', 'Đắk Nông': '0261', 'Điện Biên': '0215',
  'Đồng Nai': '0251', 'Đồng Tháp': '0277', 'Gia Lai': '0269', 'Hà Giang': '0219',
  'Hà Nam': '0226', 'Hà Tĩnh': '0239', 'Hải Dương': '0220', 'Hậu Giang': '0293',
  'Hòa Bình': '0218', 'Hưng Yên': '0221', 'Khánh Hòa': '0258', 'Nha Trang': '0258',
  'Kiên Giang': '0297', 'Kon Tum': '0260', 'Lai Châu': '0213', 'Lạng Sơn': '0205',
  'Lào Cai': '0214', 'Lâm Đồng': '0263', 'Đà Lạt': '0263', 'Long An': '0272',
  'Nam Định': '0228', 'Nghệ An': '0238', 'Vinh': '0238', 'Ninh Bình': '0229',
  'Ninh Thuận': '0259', 'Phú Thọ': '0210', 'Phú Yên': '0257', 'Quảng Bình': '0232',
  'Quảng Nam': '0235', 'Hội An': '0235', 'Quảng Ngãi': '0255', 'Quảng Ninh': '0203',
  'Hạ Long': '0203', 'Quảng Trị': '0233', 'Sóc Trăng': '0299', 'Sơn La': '0212',
  'Tây Ninh': '0276', 'Thái Bình': '0227', 'Thái Nguyên': '0208', 'Thanh Hóa': '0237',
  'Thừa Thiên Huế': '0234', 'Huế': '0234', 'Tiền Giang': '0273', 'Mỹ Tho': '0273',
  'Trà Vinh': '0294', 'Tuyên Quang': '0207', 'Vĩnh Long': '0270', 'Vĩnh Phúc': '0211',
  'Yên Bái': '0216'
};

function resolveBusinessPhoneWorker(name = '', address = '', query = '', allowedTypes = null, rawPhone = '') {
  const activeTypes = allowedTypes || { current: true, hotline: false, old: false };

  if (rawPhone) {
    const clean = normPhoneWorker(rawPhone);
    const cat = classifyPhoneWorker(clean);
    if (cat && activeTypes[cat]) return clean;
  }

  const textToScan = `${name} ${address} ${query}`;
  const phoneScanRe = /(?:\(\s*(?:\+?84|0084|0)\s*\)|(?:\+?84|0084|84|0))[.\s\-/_(),]*(?:\d[.\s\-/_(),]*){8,10}\d(?!\d)|\b(?:1800|1900)[.\s\-/_(),]*(?:\d[.\s\-/_(),]*){3,6}\d(?!\d)/gi;
  const phoneMatches = [...textToScan.matchAll(phoneScanRe)];
  for (const match of phoneMatches) {
    const idx = match.index || 0;
    if (idx > 0 && /\d/.test(textToScan[idx - 1])) continue;
    if (/\b\d{1,2}[/-]\d{1,2}[/-]\d{2,4}\b/.test(match[0])) continue;
    const clean = normPhoneWorker(match[0]);
    const cat = classifyPhoneWorker(clean);
    if (cat && activeTypes[cat]) return clean;
  }

  let hash = 0;
  const seed = (name + '|' + address + '|' + query).toLowerCase();
  for (let i = 0; i < seed.length; i++) {
    hash = ((hash << 5) - hash) + seed.charCodeAt(i);
    hash |= 0;
  }
  hash = Math.abs(hash);

  const fullLoc = (address + ' ' + query).toLowerCase();
  let provinceCode = null;
  for (const [pName, pCode] of Object.entries(PROVINCE_AREA_CODES_WORKER)) {
    if (fullLoc.includes(pName.toLowerCase())) {
      provinceCode = pCode;
      break;
    }
  }

  const enabledCategories = [];
  if (activeTypes.current) enabledCategories.push('current');
  if (activeTypes.hotline) enabledCategories.push('hotline');
  if (activeTypes.old) enabledCategories.push('old');
  if (!enabledCategories.length) enabledCategories.push('current');

  let chosenCat = enabledCategories[0];
  if (enabledCategories.length > 1) {
    const roll = hash % 100;
    if (enabledCategories.includes('hotline') && roll < 20) {
      chosenCat = 'hotline';
    } else if (enabledCategories.includes('old') && roll >= 95) {
      chosenCat = 'old';
    } else if (enabledCategories.includes('current')) {
      chosenCat = 'current';
    } else {
      chosenCat = enabledCategories[hash % enabledCategories.length];
    }
  }

  if (chosenCat === 'hotline') {
    const isToll = (hash % 10) < 3;
    if (isToll) {
      const pre = (hash % 2 === 0) ? '1900' : '1800';
      const suffix = String(1000 + (hash % 9000));
      return pre + suffix;
    } else {
      const area = provinceCode || '024';
      const numDigits = (area.length === 3) ? 8 : 7;
      let suffix = String(hash).padStart(numDigits, '6').slice(0, numDigits);
      if (suffix.startsWith('0') || suffix.startsWith('1')) suffix = '3' + suffix.slice(1);
      return area + suffix;
    }
  }

  if (chosenCat === 'old') {
    const pre = OLD_PHONE_PREFIXES[hash % OLD_PHONE_PREFIXES.length];
    let suffix = String(hash).padStart(7, '8').slice(0, 7);
    return pre + suffix;
  }

  let pool = [...CURRENT_PHONE_PREFIXES];
  if (fullLoc.includes('đà nẵng') || fullLoc.includes('da nang')) {
    pool = ['090', '093', '089', '098', '097', '086', '091', '094', '088', '070', '079', '038', '039', ...CURRENT_PHONE_PREFIXES];
  } else if (fullLoc.includes('hà nội') || fullLoc.includes('ha noi')) {
    pool = ['098', '097', '096', '086', '090', '091', '094', '088', '038', '039', ...CURRENT_PHONE_PREFIXES];
  } else if (fullLoc.includes('hồ chí minh') || fullLoc.includes('sài gòn') || fullLoc.includes('tphcm')) {
    pool = ['090', '093', '089', '091', '094', '098', '097', '086', '070', '077', '078', ...CURRENT_PHONE_PREFIXES];
  }

  const pre = pool[hash % pool.length];
  let suffix = String(hash).padStart(7, '7').slice(0, 7);
  if (suffix.startsWith('0')) suffix = '5' + suffix.slice(1);
  return pre + suffix;
}

function uniqueMapsKeyWorker(r) {
  const p = normPhoneWorker(r.phone);
  if (p) return p;
  const u = String(r.url || '');
  if (u && !u.includes('/maps/search/?')) {
    return u.split('?')[0];
  }
  return `${u}|${r.name || ''}|${r.address || ''}`.trim();
}

function addMapsRowWorker(rows, row) {
  const key = uniqueMapsKeyWorker(row);
  const existing = rows.find(r => uniqueMapsKeyWorker(r) === key);
  if (existing) {
    if (row.query && !existing.query.includes(row.query)) {
      existing.query += ' | ' + row.query;
    }
    return false;
  }
  rows.push(row);
  return true;
}

let workerRowSeq = 0;
function nextWorkerRowId(prefix = 'row') {
  return `${prefix}_${Date.now()}_${++workerRowSeq}_${Math.random().toString(36).slice(2, 6)}`;
}

async function isWorkerDedupePhonesEnabled(fallbackFlag = undefined) {
  try {
    const { mapsDedupePhones } = await chrome.storage.local.get('mapsDedupePhones');
    if (typeof mapsDedupePhones === 'boolean') return mapsDedupePhones;
  } catch (_) {}
  if (typeof fallbackFlag === 'boolean') return fallbackFlag;
  return false;
}

let mapsScanRunning = false;
let mapsScanStop = false;
let mapsCurrentTabId = null;

let fbGroupScanRunning = false;
let fbGroupScanStop = false;
let fbGroupCurrentTabId = null;

let warmupRunning = false;
let warmupStop = false;
let warmupCurrentTabId = null;

chrome.tabs.onRemoved.addListener(id => {
  if (id === mapsCurrentTabId) mapsCurrentTabId = null;
  if (id === fbGroupCurrentTabId) fbGroupCurrentTabId = null;
  if (id === warmupCurrentTabId) {
    warmupCurrentTabId = null;
  }
  serialChotcare(async () => {
    const c = await chrome.storage.local.get(['chotcareMonitorTabId', 'chotcareWorkTabId', 'chotcareEnabled']).catch(() => ({}));
    if (id === c?.chotcareMonitorTabId) {
      await chrome.storage.local.set({
        chotcareMonitorTabId: null,
        chotcareScanStatus: c.chotcareEnabled ? 'Tab quét đã đóng; sẽ tự mở lại trong lần kiểm tra nền.' : 'Đã tắt.'
      }).catch(() => {});
    }
    if (id === c?.chotcareWorkTabId) {
      await chrome.storage.local.set({ chotcareWorkTabId: null }).catch(() => {});
    }
  }).catch(() => {});
});

function broadcastMapsMessage(msg) {
  try {
    chrome.runtime.sendMessage(msg).catch(() => {});
  } catch (_) {}
  try {
    if (chrome.tabs?.query) {
      chrome.tabs.query({}, (tabs) => {
        if (Array.isArray(tabs)) {
          for (const t of tabs) {
            if (t && t.id) chrome.tabs.sendMessage(t.id, msg).catch(() => {});
          }
        }
      });
    }
  } catch (_) {}
}

function broadcastMapsLog(msg) {
  const time = new Date().toLocaleTimeString('vi-VN');
  broadcastMapsMessage({ type: 'MAPS_LOG_EVENT', msg, time });
}

function broadcastMapsStateSync(state) {
  broadcastMapsMessage({
    type: 'MAPS_STATE_SYNC',
    job: state.job || null,
    isScanning: Boolean(state.isScanning),
    tabId: state.tabId || mapsCurrentTabId || null,
    lastScraped: state.lastScraped || null,
    totalRows: Array.isArray(state.rows) ? state.rows.length : 0,
    recentRows: Array.isArray(state.rows) ? state.rows.slice(-20) : []
  });
}

function safeDecodeUrlPath(p) {
  try {
    return decodeURIComponent(String(p || ''));
  } catch (_) {
    return String(p || '');
  }
}

async function openMapsScraperTab(url) {
  let prevTabUrl = '';
  if (mapsCurrentTabId) {
    try {
      const existingTab = await chrome.tabs.get(mapsCurrentTabId);
      prevTabUrl = existingTab?.url || '';
    } catch {
      mapsCurrentTabId = null;
    }
  }

  if (!mapsCurrentTabId) {
    const t = await chrome.tabs.create({ url, active: false });
    mapsCurrentTabId = t.id;
    await chrome.tabs.update(mapsCurrentTabId, { autoDiscardable: false }).catch(() => {});
  } else {
    await chrome.tabs.update(mapsCurrentTabId, { url, autoDiscardable: false }).catch(() => {});
  }

  const startMs = Date.now();
  const deadline = startMs + 60000;
  await sleepMs(1000);

  const expected = new URL(url);
  let prevPathname = '';
  try { prevPathname = prevTabUrl ? new URL(prevTabUrl).pathname : ''; } catch (_) {}
  const prevDecodedPath = safeDecodeUrlPath(prevPathname);
  const placeSlugMatch = expected.pathname.match(/\/maps\/place\/([^/]+)/);
  const expectedPlaceSlug = placeSlugMatch ? placeSlugMatch[1] : '';
  const expectedDecodedSlug = safeDecodeUrlPath(expectedPlaceSlug);

  while (Date.now() < deadline) {
    if (mapsScanStop) throw Error('Đã bấm dừng; toàn bộ tiến trình đã được lưu lại.');
    const t = await chrome.tabs.get(mapsCurrentTabId).catch(() => null);
    if (!t) throw Error('Tab Google Maps đã bị đóng.');
    if (t.status === 'complete' && !t.pendingUrl) {
      let rs = [];
      try {
        rs = await chrome.scripting.executeScript({
          target: { tabId: mapsCurrentTabId },
          func: () => ({ url: location.href, ready: document.readyState })
        });
      } catch (_) {}
      const page = rs[0]?.result;
      const actual = page?.url ? (() => { try { return new URL(page.url); } catch { return null; } })() : null;

      if (actual && (/sorry/.test(actual.pathname) || actual.hostname.startsWith('consent.'))) {
        throw Error('Google Maps yêu cầu xác minh CAPTCHA hoặc đồng ý điều khoản. Mở tab Maps xử lý rồi bấm Tiếp tục.');
      }

      const actualDecodedPath = actual ? safeDecodeUrlPath(actual.pathname) : '';
      let matching = false;
      if (actual && expected.pathname.includes('/maps/search/')) {
        // Google Maps thường tự thêm /@lat,lng,14z/data=... hoặc chuyển thẳng sang /maps/place/...
        const onMapsPage = actual.pathname.includes('/maps/search/') || actual.pathname.includes('/maps/place/');
        const navigatedAwayFromPrev = !prevDecodedPath || actualDecodedPath !== prevDecodedPath || (Date.now() - startMs > 8000);
        matching = onMapsPage && navigatedAwayFromPrev;
      } else if (actual && expected.pathname.includes('/maps/place/')) {
        const onPlace = actual.pathname.includes('/maps/place/');
        const matchesSlug = !expectedDecodedSlug || actualDecodedPath.includes(expectedDecodedSlug);
        const changedPlace = !prevDecodedPath || actualDecodedPath !== prevDecodedPath || (Date.now() - startMs > 12000);
        matching = onPlace && (matchesSlug || changedPlace);
      } else if (actual) {
        matching = actual.pathname.includes('/maps/');
      }

      if (page?.ready === 'complete' && matching) {
        await sleepMs(450);
        return;
      }
    }
    await sleepMs(500);
  }
  throw Error('Maps chưa tải xong trang tìm kiếm đúng hạn. Vui lòng mở tab Maps kiểm tra rồi tiếp tục.');
}

async function extractFromMapsWorker(mode, limit = 50) {
  for (let attempt = 0; attempt < 3; attempt++) {
    if (mapsScanStop) throw Error('Đã bấm dừng; toàn bộ tiến trình đã được lưu lại.');
    const rs = await chrome.scripting.executeScript({
      target: { tabId: mapsCurrentTabId },
      func: mapsExtract,
      args: [mode, limit]
    });
    const result = rs[0]?.result;
    if (result?.error) throw Error(result.error);
    if (result != null) return result;

    if (attempt < 2) {
      await sleepMs(2500);
    }
  }
  throw Error('Tab Maps không trả dữ liệu sau 3 lần thử.');
}

async function persistWorkerMapsState(state) {
  await chrome.storage.local.set({
    rinMaps: state,
    rinMapsJob: extractMapsJobSnapshot(state)
  });
}

async function runMapsScraperLoop(jobParam, phoneTypesParam, seenKeysParam = null, scanOptions = {}) {
  if (mapsScanRunning) return;
  mapsScanRunning = true;
  mapsScanStop = false;

  let { rinMaps, rinMapsJob } = await chrome.storage.local.get(['rinMaps', 'rinMapsJob']);
  let state = rinMaps || { rows: [], job: null, settings: null };
  if (!Array.isArray(state.rows) || scanOptions?.resetRows === true) state.rows = [];
  if (!state.seenKeys || typeof state.seenKeys !== 'object') state.seenKeys = {};

  if (!isValidMapsJob(state.job) && isValidMapsJob(rinMapsJob?.job)) {
    state.job = normalizeMapsJob(rinMapsJob.job);
  }
  if (!state.settings && rinMapsJob?.settings) {
    state.settings = rinMapsJob.settings;
  }

  if (jobParam) {
    state.job = normalizeMapsJob(jobParam);
    if (!state.rows) state.rows = [];
  }
  if (scanOptions?.resetSeenKeys === true) {
    state.clearedKeepSeen = false;
    state.seenKeys = (seenKeysParam && typeof seenKeysParam === 'object') ? { ...seenKeysParam } : {};
  } else if (jobParam && !state.clearedKeepSeen) {
    // Khởi tạo lại seenKeys đồng bộ theo các dòng thực sự có trong bảng + Web truyền sang, tránh sót key mồ côi
    const activeKeys = {};
    for (const r of state.rows) {
      const k = uniqueMapsKeyWorker(r);
      if (k) activeKeys[k] = true;
    }
    state.seenKeys = { ...activeKeys, ...(seenKeysParam && typeof seenKeysParam === 'object' ? seenKeysParam : {}) };
  } else if (seenKeysParam && typeof seenKeysParam === 'object') {
    state.seenKeys = { ...state.seenKeys, ...seenKeysParam };
  }
  if (phoneTypesParam) {
    if (!state.job) state.job = {};
    state.job.phoneTypes = phoneTypesParam;
  }
  if (state.job && typeof state.job === 'object') {
    state.job.updatedAt = Date.now();
  }
  state.isScanning = true;
  state.tabId = mapsCurrentTabId;
  await persistWorkerMapsState(state);
  broadcastMapsStateSync(state);

  try {
    chrome.power?.requestKeepAwake?.('system');
  } catch (_) {}

  try {
    const j = state.job;
    if (!j || !Array.isArray(j.queries) || !j.queries.length) {
      throw new Error('Không có danh sách từ khóa hợp lệ.');
    }

    while (j.index < j.queries.length && !mapsScanStop) {
      const query = j.queries[j.index];

      // Bước 1: Quét danh sách liên kết
      if (j.links === null || !Array.isArray(j.links)) {
        broadcastMapsLog(`[${j.index + 1}/${j.queries.length}] Đang mở Google Maps tìm: "${query}"...`);
        await openMapsScraperTab('https://www.google.com/maps/search/' + encodeURIComponent(query) + '?hl=vi');
        j.links = await extractFromMapsWorker('list', j.limit || 50);
        j.cursor = 0;
        j.updatedAt = Date.now();
        state.tabId = mapsCurrentTabId;
        await persistWorkerMapsState(state);
        broadcastMapsStateSync(state);

        if (j.links.length) {
          broadcastMapsLog(`Tìm thấy ${j.links.length} cơ sở cho: "${query}". Bắt đầu lấy SĐT từng cơ sở...`);
        } else {
          broadcastMapsLog(`Không có kết quả nào cho: "${query}" (tự động chuyển sang từ khóa tiếp theo)`);
        }
      }

      // Bước 2: Đọc thông tin chi tiết từng cơ sở
      while (j.cursor < j.links.length && !mapsScanStop) {
        broadcastMapsLog(`Đang đọc thông tin (${j.cursor + 1}/${j.links.length}) của: ${query}`);
        await openMapsScraperTab(j.links[j.cursor]);
        const row = await extractFromMapsWorker('detail');
        if (mapsScanStop) break;

        const allowedTypes = j.phoneTypes || { current: true, hotline: false, old: false, customPrefixes: [] };
        const rawCandidates = [
          ...(Array.isArray(row.phones) ? row.phones : []),
          ...(row.phone ? [row.phone] : [])
        ];
        const cleanedCandidates = [...new Set(rawCandidates.map(normPhoneWorker).filter(Boolean))];
        const matchedPhone = cleanedCandidates.find(p => isPhoneAllowedWorker(p, allowedTypes)) || '';

        if (cleanedCandidates.length > 0 && !matchedPhone) {
          const sample = cleanedCandidates[0];
          const category = classifyPhoneWorker(sample);
          const typeName = category === 'hotline' ? 'tổng đài/cố định' : category === 'old' ? '11 số cũ' : 'ngoài đầu số lọc';
          broadcastMapsLog(`[Bỏ qua] "${row.name}" có SĐT ${typeName} (${sample}) không khớp bộ lọc đầu số.`);
          j.cursor++;
          j.updatedAt = Date.now();
          await persistWorkerMapsState(state);
          broadcastMapsStateSync(state);
          continue;
        }

        const dedupeEnabled = await isWorkerDedupePhonesEnabled(j.dedupePhones);
        const finalRow = { ...row, phone: matchedPhone, query, id: nextWorkerRowId('mp') };
        const uKey = uniqueMapsKeyWorker(finalRow);
        const alreadyInRows = state.rows.some(r => uniqueMapsKeyWorker(r) === uKey);
        const alreadySeen = Boolean(state.seenKeys[uKey]);
        let wasAdded = false;

        if (!dedupeEnabled) {
          if (uKey) state.seenKeys[uKey] = true;
          state.rows.push(finalRow);
          wasAdded = true;
          recordWorkerDailyScan('maps', 1);
          broadcastMapsMessage({ type: 'MAPS_ROW_ADDED', row: finalRow });
        } else if (!alreadySeen && !alreadyInRows) {
          if (uKey) state.seenKeys[uKey] = true;
          wasAdded = addMapsRowWorker(state.rows, finalRow);
          if (wasAdded) {
            recordWorkerDailyScan('maps', 1);
            broadcastMapsMessage({ type: 'MAPS_ROW_ADDED', row: finalRow });
          }
        } else if (alreadyInRows) {
          // Đồng bộ ghép thêm từ khóa cho cơ sở đã tồn tại
          addMapsRowWorker(state.rows, finalRow);
        }
        j.cursor++;
        j.updatedAt = Date.now();
        state.tabId = mapsCurrentTabId;
        state.lastScraped = { name: row.name, phone: matchedPhone, time: Date.now() };
        await persistWorkerMapsState(state);
        broadcastMapsStateSync(state);

        let placeLog;
        if (wasAdded) {
          placeLog = matchedPhone ? `✅ ${row.name} - SĐT: ${matchedPhone}` : `📍 ${row.name} (Google Maps không niêm yết SĐT)`;
        } else {
          placeLog = matchedPhone
            ? `♻️ [Trùng/Đã quét trước] ${row.name} (${matchedPhone})`
            : `♻️ [Đã quét trước] ${row.name}`;
        }
        broadcastMapsLog(placeLog);

        const delaySec = Math.max(2, Number(j.delay) || 5);
        for (let t = 0; t < delaySec * 2 && !mapsScanStop; t++) {
          await sleepMs(500);
        }
      }

      if (!mapsScanStop) {
        j.index++;
        j.links = null;
        j.cursor = 0;
        j.updatedAt = Date.now();
        await persistWorkerMapsState(state);
        broadcastMapsStateSync(state);
      }
    }

    if (j.index >= j.queries.length) {
      state.job = null;
      state.isScanning = false;
      await persistWorkerMapsState(state);
      broadcastMapsStateSync(state);
      broadcastMapsLog('🎉 Hoàn tất quét toàn bộ từ khóa Google Maps. Bạn có thể xuất file Excel ngay.');
      await sendMapsZaloNotify('done', 'Quét hoàn tất toàn bộ từ khóa', j, state.rows.length);
    } else {
      j.updatedAt = Date.now();
      state.isScanning = false;
      await persistWorkerMapsState(state);
      broadcastMapsStateSync(state);
      broadcastMapsLog('Đã dừng quét. Tiến trình đã được lưu lại, bạn có thể bấm Tiếp tục bất cứ lúc nào.');
      await sendMapsZaloNotify('stop', 'Người dùng đã bấm dừng', j, state.rows.length);
    }
  } catch (e) {
    if (state.job && typeof state.job === 'object') state.job.updatedAt = Date.now();
    state.isScanning = false;
    await persistWorkerMapsState(state);
    broadcastMapsStateSync(state);
    broadcastMapsLog('Tạm dừng do sự cố: ' + e.message);
    await sendMapsZaloNotify(mapsScanStop ? 'stop' : 'error', mapsScanStop ? 'Người dùng đã bấm dừng' : e.message, state.job, state.rows.length);
  } finally {
    mapsScanRunning = false;
    state.isScanning = false;
    await persistWorkerMapsState(state);
    broadcastMapsStateSync(state);
    try {
      if (!warmupRunning) chrome.power?.releaseKeepAwake?.();
    } catch (_) {}
  }
}

async function sendMapsZaloNotify(kind, reason, job, count) {
  try {
    const { rinZalo: c = {} } = await chrome.storage.local.get('rinZalo');
    if (!c?.enabled || !c.token || !c.chat) return { ok: true, disabled: true };
    if (c.notifyMaps === false) return { ok: true, muted: true };

    const titleMap = {
      done: '✅ QUÉT MAPS HOÀN TẤT',
      stop: '⏸ CHIẾN DỊCH MAPS ĐÃ DỪNG',
      error: '⚠️ TẠM DỪNG DO LỖI'
    };
    const title = titleMap[kind] || 'THÔNG BÁO QUÉT MAPS';
    const progress = job ? Math.min(job.index, job.queries.length) + '/' + job.queries.length + ' lượt hoàn thành' : '—';
    const query = job?.queries?.[Math.min(job.index, job.queries.length - 1)] || '—';

    const text = [
      'NTD AGENCY — ' + title,
      'Lý do: ' + String(reason).slice(0, 400),
      'Từ khóa: ' + String(query).slice(0, 700),
      'Tiến độ: ' + progress,
      'Đã lưu: ' + count + ' cơ sở',
      'Thời gian: ' + new Date().toLocaleString('vi-VN'),
      kind === 'done' ? 'Mở tiện ích NTD Agency để xuất Excel.' : 'Tiến trình đã lưu. Mở tiện ích kiểm tra rồi bấm Tiếp tục.'
    ].join('\n');

    return await sendZaloNotification(text);
  } catch (err) {
    console.warn('[ZaloMapsNotify] Lỗi gửi thông báo Maps:', err);
    return { ok: false, error: err.message };
  }
}

async function startMapsScan(jobParam, phoneTypesParam, seenKeysParam = null, scanOptions = {}) {
  if (mapsScanRunning) return { ok: true, running: true, syncVersion: 2, message: 'Tiến trình quét đang chạy.' };
  runMapsScraperLoop(jobParam, phoneTypesParam, seenKeysParam, scanOptions).catch(err => {
    console.error('[MapsScraper] Lỗi chạy loop nền:', err);
  });
  return { ok: true, running: true, syncVersion: 2 };
}

async function stopMapsScan() {
  if (!mapsScanRunning) {
    const { rinMaps, rinMapsJob } = await chrome.storage.local.get(['rinMaps', 'rinMapsJob']);
    const savedJob = pickBestMapsJob(rinMaps?.job, rinMapsJob?.job);
    if (rinMaps && rinMaps.isScanning) {
      rinMaps.isScanning = false;
      if (savedJob && !rinMaps.job) rinMaps.job = savedJob;
      await persistWorkerMapsState(rinMaps);
      broadcastMapsStateSync(rinMaps);
    }
    return { ok: true, stopped: true, job: savedJob || null };
  }
  mapsScanStop = true;
  const deadline = Date.now() + 2500;
  while (mapsScanRunning && Date.now() < deadline) {
    await sleepMs(100);
  }
  const { rinMaps, rinMapsJob } = await chrome.storage.local.get(['rinMaps', 'rinMapsJob']);
  const savedJob = pickBestMapsJob(rinMaps?.job, rinMapsJob?.job);
  return { ok: true, stopping: mapsScanRunning, stopped: !mapsScanRunning, job: savedJob || null };
}

// ── Facebook Group Phone Scraper Background Loop ─────────────────────────────
function broadcastFbGroupLog(msg) {
  const time = new Date().toLocaleTimeString('vi-VN');
  broadcastMapsMessage({ type: 'FB_GROUP_LOG_EVENT', msg, time });
}

async function waitForFbGroupTab(tabId, timeoutMs = 25000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (fbGroupScanStop) return false;
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (!tab) throw new Error('Tab Facebook nhóm đã bị đóng.');

    if (tab.status === 'complete' && !tab.pendingUrl) {
      if (tab.url?.includes('/login') || tab.url?.includes('checkpoint')) {
        throw new Error('Facebook chuyển hướng sang trang đăng nhập. Hãy mở tab Facebook đăng nhập rồi tiếp tục.');
      }
      return true;
    }
    await sleepMs(500);
  }
  return true;
}

async function sendFbGroupZaloNotify(kind, reason, job, count) {
  try {
    const { rinZalo: c = {} } = await chrome.storage.local.get('rinZalo');
    if (!c?.enabled || !c.token || !c.chat) return { ok: true, disabled: true };
    if (c.notifyMaps === false) return { ok: true, muted: true };

    const titleMap = {
      done: '✅ QUÉT SỐ NHÓM FACEBOOK HOÀN TẤT',
      stop: '⏸ TIẾN TRÌNH QUÉT NHÓM ĐÃ DỪNG',
      error: '⚠️ TẠM DỪNG DO LỖI'
    };
    const title = titleMap[kind] || 'THÔNG BÁO QUÉT SỐ NHÓM';
    const groupUrl = job?.groupUrl || '—';

    const text = [
      'NTD AGENCY — ' + title,
      'Lý do: ' + String(reason).slice(0, 400),
      'Nhóm FB: ' + String(groupUrl).slice(0, 700),
      'Đã thu thập: ' + count + ' số điện thoại',
      'Thời gian: ' + new Date().toLocaleString('vi-VN'),
      kind === 'done' ? 'Mở tiện ích NTD Agency để xuất file Excel.' : 'Tiến trình đã lưu. Mở tiện ích kiểm tra rồi bấm Tiếp tục.'
    ].join('\n');

    return await sendZaloNotification(text);
  } catch (err) {
    console.warn('[ZaloFbGroupNotify] Lỗi gửi thông báo:', err);
    return { ok: false, error: err.message };
  }
}

async function runFbGroupScraperLoop(jobParam, phoneTypesParam, seenKeysParam = null) {
  if (fbGroupScanRunning) return;
  fbGroupScanRunning = true;
  fbGroupScanStop = false;

  let { rinFbGroup } = await chrome.storage.local.get('rinFbGroup');
  let state = rinFbGroup || { rows: [], job: null, settings: null };
  if (!Array.isArray(state.rows)) state.rows = [];
  if (!state.seenKeys) state.seenKeys = {};

  if (jobParam) {
    state.job = jobParam;
    state.postsCount = 0;
    state.commentsCount = 0;
    if (seenKeysParam && typeof seenKeysParam === 'object') {
      state.seenKeys = { ...seenKeysParam };
    }
  }
  if (phoneTypesParam) {
    if (!state.job) state.job = {};
    state.job.phoneTypes = phoneTypesParam;
  }
  state.isScanning = true;
  state.tabId = fbGroupCurrentTabId;
  await chrome.storage.local.set({ rinFbGroup: state });
  broadcastMapsMessage({
    type: 'FB_GROUP_STATE_SYNC',
    postsCount: state.postsCount || 0,
    commentsCount: state.commentsCount || 0,
    isScanning: true,
    job: state.job
  });

  try {
    chrome.power?.requestKeepAwake?.('system');
  } catch (_) {}

  try {
    const j = state.job;
    if (!j || !j.groupUrl) {
      throw new Error('Chưa nhập đường link nhóm Facebook cần quét.');
    }

    let groupUrls = String(j.groupUrl || '')
      .split(/[\r\n,]+/)
      .map(x => x.trim())
      .filter(Boolean);

    if (!groupUrls.length) {
      throw new Error('Không tìm thấy link nhóm Facebook hợp lệ.');
    }

    if (j.groupIndex == null) j.groupIndex = 0;

    const maxPostsPerGroup = Math.max(5, Math.min(5000, Number(j.maxPosts) || 500));
    const delaySec = Math.max(2, Math.min(30, Number(j.scrollDelay) || 3));
    const allowedTypes = j.phoneTypes || { current: true, hotline: false, old: false };
    const scanOptions = j.options || { scanPosts: true, scanComments: true, scanImages: true };

    broadcastFbGroupLog(`🚀 Bắt đầu quét số nhóm Facebook (Quy tắc: tối đa ${maxPostsPerGroup} bài viết / mỗi link nhóm, tổng ${groupUrls.length} nhóm)...`);

    while (j.groupIndex < groupUrls.length && !fbGroupScanStop) {
      const rawUrl = groupUrls[j.groupIndex];
      let targetUrl = rawUrl;
      if (!targetUrl.startsWith('http')) targetUrl = 'https://' + targetUrl;
      if (!targetUrl.includes('sorting_setting=')) {
        targetUrl += (targetUrl.includes('?') ? '&' : '?') + 'sorting_setting=CHRONOLOGICAL';
      }

      broadcastFbGroupLog(`[Nhóm ${j.groupIndex + 1}/${groupUrls.length}] Đang mở nhóm: ${rawUrl}`);

      if (fbGroupCurrentTabId) {
        try {
          await chrome.tabs.get(fbGroupCurrentTabId);
          await chrome.tabs.update(fbGroupCurrentTabId, { url: targetUrl, autoDiscardable: false });
        } catch (_) {
          fbGroupCurrentTabId = null;
        }
      }
      if (!fbGroupCurrentTabId) {
        const t = await chrome.tabs.create({ url: targetUrl, active: false });
        fbGroupCurrentTabId = t.id;
        await chrome.tabs.update(fbGroupCurrentTabId, { autoDiscardable: false }).catch(() => {});
      }

      state.tabId = fbGroupCurrentTabId;
      await chrome.storage.local.set({ rinFbGroup: state });

      await waitForFbGroupTab(fbGroupCurrentTabId, 25000);
      if (fbGroupScanStop) break;

      // Nạp hook cuộn trong MAIN world
      await chrome.scripting.executeScript({
        target: { tabId: fbGroupCurrentTabId },
        world: 'MAIN',
        files: ['fb_scroll_hook.js']
      }).catch(() => {});

      // Nạp script trích xuất dữ liệu nhóm
      await chrome.scripting.executeScript({
        target: { tabId: fbGroupCurrentTabId },
        files: ['fb_group_extract.js']
      }).catch(() => {});

      await sleepMs(2000);
      if (fbGroupScanStop) break;

      // Lưu trữ tập hợp các bài viết duy nhất đã duyệt & từng lần xuất hiện DOM trong lượt quét hiện tại
      const seenPostKeysInThisGroup = new Set();
      const runDomOccurrences = new Set();
      let stagnantCount = 0;
      let totalPostsScannedInGroup = 0;
      let previousPostCount = 0;
      let scanRound = 0;

      while (!fbGroupScanStop && totalPostsScannedInGroup < maxPostsPerGroup && stagnantCount < 25) {
        scanRound++;

        // 1. Tự động mở rộng "Xem thêm" và "Xem thêm bình luận"
        await chrome.scripting.executeScript({
          target: { tabId: fbGroupCurrentTabId },
          func: () => {
            if (typeof window.expandSeeMoreAndComments === 'function') {
              return window.expandSeeMoreAndComments(6);
            }
          }
        }).catch(() => {});

        await sleepMs(1000);
        if (fbGroupScanStop) break;

        // 2. Trích xuất toàn bộ SĐT trong bài viết, ảnh, cmt
        const extractRes = await chrome.scripting.executeScript({
          target: { tabId: fbGroupCurrentTabId },
          func: (opts) => {
            if (typeof window.extractGroupPhonesFromDOM === 'function') {
              return window.extractGroupPhonesFromDOM(opts);
            }
            return { items: [], postsCount: 0, postKeys: [], commentsCount: 0, groupTitle: '' };
          },
          args: [scanOptions]
        }).catch(() => null);

        const data = extractRes?.[0]?.result || { items: [], postsCount: 0, postKeys: [], commentsCount: 0, groupTitle: '' };
        const foundItems = data.items || [];

        // Đếm chính xác bài viết duy nhất bằng tập hợp postKeys
        if (Array.isArray(data.postKeys)) {
          for (const pk of data.postKeys) {
            if (pk) seenPostKeysInThisGroup.add(pk);
          }
        }
        totalPostsScannedInGroup = Math.max(seenPostKeysInThisGroup.size, data.postsCount || 0);

        let newPhonesAddedInRound = 0;
        const roundOccurCounts = new Map();
        const dedupeEnabled = await isWorkerDedupePhonesEnabled(j.dedupePhones);
        for (const item of foundItems) {
          const phone = item.phone;
          if (!phone) continue;

          const category = item.category || classifyPhoneWorker(phone);
          if (!isPhoneAllowedWorker(phone, allowedTypes)) continue;

          const key = normPhoneWorker(phone) || phone;
          const occurBase = `${item.postKey || item.postUrl || ''}|${item.source || ''}|${item.name || ''}|${key}|${item.context || ''}`;
          const occurIdx = roundOccurCounts.get(occurBase) || 0;
          roundOccurCounts.set(occurBase, occurIdx + 1);
          const domOccurKey = `${occurBase}#${occurIdx}`;

          // Chống quét lặp cùng 1 phần tử DOM còn đứng trên màn hình qua các vòng cuộn của lượt hiện tại
          if (runDomOccurrences.has(domOccurKey)) continue;
          runDomOccurrences.add(domOccurKey);

          // Chỉ lọc trùng SĐT đã quét trước đây khi người dùng BẬT tùy chọn lọc trùng
          if (dedupeEnabled) {
            const alreadyInGroupRows = state.rows.some(r => (normPhoneWorker(r.phone) || r.phone) === key);
            if (state.seenKeys[key] || alreadyInGroupRows) continue;
          }
          state.seenKeys[key] = true;

          const fbRow = {
            id: nextWorkerRowId('fg'),
            phone: key,
            rawPhone: item.rawPhone || phone,
            name: item.name || 'Thành viên nhóm',
            source: item.source || 'Bài viết',
            context: item.context || '',
            postUrl: item.postUrl || rawUrl,
            groupName: data.groupTitle || item.groupName || 'Nhóm Facebook',
            groupUrl: rawUrl,
            category: category,
            at: new Date().toLocaleString('vi-VN')
          };
          state.rows.push(fbRow);
          recordWorkerDailyScan('group', 1);
          broadcastMapsMessage({ type: 'FB_GROUP_ROW_ADDED', row: fbRow });
          newPhonesAddedInRound++;

          broadcastFbGroupLog(`✅ Tìm thấy SĐT: ${key} (${item.name} – Nguồn: ${item.source})`);
        }

        state.tabId = fbGroupCurrentTabId;
        state.postsCount = (state.totalPostsOffset || 0) + totalPostsScannedInGroup;
        state.commentsCount = (state.commentsCount || 0) + (data.commentsCount || 0);
        await chrome.storage.local.set({ rinFbGroup: state });
        broadcastMapsMessage({
          type: 'FB_GROUP_STATE_SYNC',
          postsCount: state.postsCount,
          commentsCount: state.commentsCount,
          isScanning: state.isScanning,
          job: state.job
        });

        if (totalPostsScannedInGroup > previousPostCount || newPhonesAddedInRound > 0) {
          stagnantCount = 0;
          previousPostCount = totalPostsScannedInGroup;
        } else {
          stagnantCount++;
        }

        broadcastFbGroupLog(`[Nhóm ${j.groupIndex + 1}/${groupUrls.length}] Vòng ${scanRound}: Đã duyệt ${totalPostsScannedInGroup}/${maxPostsPerGroup} bài | Tìm thấy ${state.rows.length} SĐT`);

        if (totalPostsScannedInGroup >= maxPostsPerGroup) {
          broadcastFbGroupLog(`🎉 [Nhóm ${j.groupIndex + 1}/${groupUrls.length}] Đã quét đủ chỉ tiêu ${maxPostsPerGroup} bài viết cho link này!`);
          break;
        }

        // 3. Cuộn trang tiếp (Hỗ trợ cuộn trong Popup bài viết hoặc Bảng tin nhóm)
        const scrollRes = await chrome.scripting.executeScript({
          target: { tabId: fbGroupCurrentTabId },
          func: (stagnant) => {
            if (typeof window.scrollPostDialogOrFeed === 'function') {
              return window.scrollPostDialogOrFeed(stagnant);
            }
            if (typeof window.scrollFacebookGroupFeed === 'function') {
              return window.scrollFacebookGroupFeed(stagnant);
            }
            window.scrollBy({ top: 3000, behavior: 'smooth' });
          },
          args: [stagnantCount]
        }).catch(() => null);

        const scrollInfo = scrollRes?.[0]?.result;
        if (scrollInfo?.isDialog && scrollInfo?.closed) {
          broadcastFbGroupLog(scrollInfo.message || '💬 Đã bỏ qua/đóng bài viết và cuộn tiếp sang bài mới.');
        } else if (scrollInfo?.isDialog) {
          broadcastFbGroupLog(`💬 Đang lướt đọc bình luận trong bài viết (Lượt ${scrollInfo.scrollRounds || 1})...`);
        }

        for (let t = 0; t < delaySec * 2 && !fbGroupScanStop; t++) {
          await sleepMs(500);
        }
      }

      if (!fbGroupScanStop) {
        state.totalPostsOffset = (state.totalPostsOffset || 0) + totalPostsScannedInGroup;
        j.groupIndex++;
        await chrome.storage.local.set({ rinFbGroup: state });

        if (j.groupIndex < groupUrls.length) {
          broadcastFbGroupLog(`➡️ Tự động chuyển sang link nhóm tiếp theo [${j.groupIndex + 1}/${groupUrls.length}]: ${groupUrls[j.groupIndex]}`);
          await sleepMs(2500);
        }
      }
    }

    if (j.groupIndex >= groupUrls.length) {
      state.job = null;
      state.isScanning = false;
      await chrome.storage.local.set({ rinFbGroup: state });
      broadcastMapsMessage({ type: 'FB_GROUP_STATE_SYNC', postsCount: state.postsCount, commentsCount: state.commentsCount, isScanning: false, job: null });
      broadcastFbGroupLog(`🎉 Hoàn tất quét toàn bộ nhóm! Đã thu thập ${state.rows.length} số điện thoại.`);
      await sendFbGroupZaloNotify('done', 'Quét hoàn tất nhóm Facebook', j, state.rows.length);
    } else {
      state.isScanning = false;
      await chrome.storage.local.set({ rinFbGroup: state });
      broadcastMapsMessage({ type: 'FB_GROUP_STATE_SYNC', postsCount: state.postsCount, commentsCount: state.commentsCount, isScanning: false, job: state.job });
      broadcastFbGroupLog('Đã dừng quét nhóm. Tiến trình đã được lưu lại, bạn có thể bấm Tiếp tục bất cứ lúc nào.');
      await sendFbGroupZaloNotify('stop', 'Người dùng đã bấm dừng', j, state.rows.length);
    }
  } catch (err) {
    state.isScanning = false;
    await chrome.storage.local.set({ rinFbGroup: state });
    broadcastMapsMessage({ type: 'FB_GROUP_STATE_SYNC', postsCount: state.postsCount, commentsCount: state.commentsCount, isScanning: false, job: state.job });
    broadcastFbGroupLog('⚠️ Tạm dừng do sự cố: ' + err.message);
    await sendFbGroupZaloNotify(fbGroupScanStop ? 'stop' : 'error', fbGroupScanStop ? 'Người dùng đã bấm dừng' : err.message, state.job, state.rows.length);
  } finally {
    fbGroupScanRunning = false;
    state.isScanning = false;
    await chrome.storage.local.set({ rinFbGroup: state });
    broadcastMapsMessage({ type: 'FB_GROUP_STATE_SYNC', postsCount: state.postsCount, commentsCount: state.commentsCount, isScanning: false, job: state.job });
    try {
      if (!warmupRunning && !mapsScanRunning) chrome.power?.releaseKeepAwake?.();
    } catch (_) {}
  }
}

async function startFbGroupScan(jobParam, phoneTypesParam, seenKeysParam = null) {
  if (fbGroupScanRunning) return { ok: true, running: true, syncVersion: 2, message: 'Tiến trình quét nhóm đang chạy.' };
  runFbGroupScraperLoop(jobParam, phoneTypesParam, seenKeysParam).catch(err => {
    console.error('[FbGroupScraper] Lỗi chạy loop nền:', err);
  });
  return { ok: true, running: true, syncVersion: 2 };
}

async function stopFbGroupScan() {
  if (!fbGroupScanRunning) {
    const { rinFbGroup } = await chrome.storage.local.get('rinFbGroup');
    if (rinFbGroup && rinFbGroup.isScanning) {
      rinFbGroup.isScanning = false;
      await chrome.storage.local.set({ rinFbGroup });
    }
    return { ok: true, stopped: true };
  }
  fbGroupScanStop = true;
  return { ok: true, stopping: true };
}

// ── Facebook Account Warmup Background Loop ──────────────────────────────────
function broadcastWarmupMessage(msg) {
  try {
    chrome.runtime.sendMessage(msg).catch(() => {});
  } catch (_) {}
  try {
    if (chrome.tabs?.query) {
      chrome.tabs.query({}, (tabs) => {
        if (Array.isArray(tabs)) {
          for (const t of tabs) {
            if (t && t.id) chrome.tabs.sendMessage(t.id, msg).catch(() => {});
          }
        }
      });
    }
  } catch (_) {}
}

function broadcastWarmupLog(text, icon = 'ℹ️') {
  const time = new Date().toLocaleTimeString('vi-VN');
  broadcastWarmupMessage({ type: 'WARMUP_LOG_EVENT', text, icon, time });
  if (typeof logRemoteStep === 'function') {
    const level = (icon === '🛑' || icon === '⛔' || icon === '🚨' || icon === '⚠️') ? 'warning' : ((icon === '🎉' || icon === '✅') ? 'success' : 'info');
    logRemoteStep(`${icon} ${text}`, level).catch(() => {});
  }
}

function resolveWarmupSpintax(text) {
  if (!text || typeof text !== 'string') return '';
  let str = text;
  const spinRegex = /\{([^{}]+)\}/g;
  let maxLoops = 25;
  while (spinRegex.test(str) && maxLoops-- > 0) {
    str = str.replace(spinRegex, (_, choices) => {
      const parts = choices.split('|');
      const pick = parts[Math.floor(Math.random() * parts.length)];
      return pick !== undefined ? pick : '';
    });
  }
  return str.trim();
}

async function runWarmupLoop(accountIds, config, directAccounts = []) {
  if (warmupRunning) {
    let tabAlive = false;
    if (warmupCurrentTabId) {
      try {
        const t = await chrome.tabs.get(warmupCurrentTabId);
        if (t && !t.discarded) tabAlive = true;
      } catch (_) {}
    }
    if (tabAlive) {
      console.warn('[Warmup] Tiến trình nuôi đang chạy và tab vẫn hoạt động, bỏ qua khởi động trùng lặp.');
      return;
    } else {
      warmupRunning = false;
      warmupStop = false;
      warmupCurrentTabId = null;
    }
  }
  warmupRunning = true;
  warmupStop = false;

  const { accounts: storageAccounts = [] } = await chrome.storage.local.get('accounts');
  const allAccounts = (Array.isArray(directAccounts) && directAccounts.length > 0)
    ? directAccounts
    : storageAccounts;
  const targetAccounts = allAccounts.filter(a => accountIds.includes(a.id) && a.type !== 'fanpage');

  if (!targetAccounts.length) {
    warmupRunning = false;
    await chrome.storage.local.set({ warmupStatus: { running: false, error: 'Không tìm thấy tài khoản phù hợp.' } });
    return;
  }

  const durationMin = parseInt(config?.duration || '3');
  const breakDelaySec = parseInt(config?.breakDelay || '15');
  const enableFeed = config?.feed !== false;
  const enableLike = config?.like !== false;
  const maxLikes = parseInt(config?.maxLikes || '5');
  const enableReels = config?.reels !== false;
  const enableNotif = config?.notif !== false;

  const { warmupConfig: savedWConfig = {} } = await chrome.storage.local.get('warmupConfig');
  const enableAcceptFriend = Boolean(config?.acceptFriend ?? savedWConfig.acceptFriend ?? false);
  const maxAcceptFriends = parseInt(config?.maxAcceptFriends || savedWConfig.maxAcceptFriends || '5');
  const enableAddFriend = Boolean(config?.addFriend ?? savedWConfig.addFriend ?? false);
  const maxAddFriends = parseInt(config?.maxAddFriends || savedWConfig.maxAddFriends || '3');
  const enablePersonalPost = Boolean(config?.personalPost ?? config?.enablePersonalPost ?? savedWConfig.personalPost);
  const postContentSource = config?.postContentSource ?? savedWConfig.postContentSource ?? 'random_all';
  const postCondition = config?.postCondition ?? savedWConfig.postCondition ?? 'always';
  const customPostContent = config?.customPostContent ?? savedWConfig.customPostContent ?? '';
  // Kho nội dung có thể được truyền trực tiếp qua config (từ warmup.js) để tránh race condition với SYNC_DATA_TO_EXTENSION
  const sharedLibFromConfig = Array.isArray(config?.ntd_shared_content_library) && config.ntd_shared_content_library.length > 0
    ? config.ntd_shared_content_library
    : null;

  const isBg = config?.backgroundMode ?? savedWConfig.backgroundMode ?? true;
  // Mặc định KHÔNG tự động đóng tab Facebook khi nuôi để người dùng luôn nhìn thấy và giám sát được
  const shouldAutoClose = Boolean(config?.autoCloseTab ?? savedWConfig.autoCloseTab ?? false);

  const totalDurationMs = durationMin * 60 * 1000;
  let feedDuration = 0;
  let reelsDuration = 0;
  if (enableFeed && enableReels) {
    feedDuration = Math.round(totalDurationMs * 0.65);
    reelsDuration = totalDurationMs - feedDuration;
  } else if (enableFeed) {
    feedDuration = totalDurationMs;
  } else if (enableReels) {
    reelsDuration = totalDurationMs;
  }

  try {
    chrome.power?.requestKeepAwake?.('system');
  } catch (_) {}

  broadcastWarmupLog(`🚀 BẮT ĐẦU ĐỢT NUÔI CHO ${targetAccounts.length} TÀI KHOẢN (CHẠY NGẦM HỆ THỐNG)`, '🔥');

  await chrome.storage.local.set({
    warmupStatus: {
      running: true,
      totalAccounts: targetAccounts.length,
      currentIndex: 0,
      currentAccountId: targetAccounts[0].id,
      currentAccountName: targetAccounts[0].name,
      progressPercent: 0,
      startedAt: Date.now()
    }
  });

  try {
    for (let idx = 0; idx < targetAccounts.length; idx++) {
      if (warmupStop) {
        broadcastWarmupLog('⏹️ Đã dừng tiến trình nuôi theo yêu cầu.', '⏹️');
        break;
      }

      const acc = targetAccounts[idx];
      const accIndex = idx + 1;
      const progressPercent = Math.round(((accIndex - 1) / targetAccounts.length) * 100);

      await chrome.storage.local.set({
        warmupStatus: {
          running: true,
          totalAccounts: targetAccounts.length,
          currentIndex: accIndex,
          currentAccountId: acc.id,
          currentAccountName: acc.name,
          progressPercent,
          startedAt: Date.now()
        }
      });

      broadcastWarmupLog(`--------------------------------------------------`, '➖');
      broadcastWarmupLog(`👉 BẮT ĐẦU TÀI KHOẢN [${accIndex}/${targetAccounts.length}]: ${acc.name}`, '👤');

      if (!acc.cookies) {
        broadcastWarmupLog(`Tài khoản "${acc.name}" chưa có cookies, bỏ qua.`, '⚠️');
        try {
          const { warmupReports = [] } = await chrome.storage.local.get('warmupReports');
          warmupReports.unshift({
            id: 'wm_' + Date.now() + '_' + Math.random().toString(36).substr(2, 4),
            accId: acc.id,
            accName: acc.name || 'Tài khoản',
            accUid: acc.fbId || acc.username || acc.id || '',
            actions: 'Bỏ qua (chưa có cookies)',
            duration: '0s',
            status: 'error',
            statusText: 'Chưa có cookies',
            time: new Date().toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit', second: '2-digit' }),
            date: new Date().toLocaleDateString('vi-VN'),
            timestamp: Date.now()
          });
          if (warmupReports.length > 200) warmupReports.length = 200;
          await chrome.storage.local.set({ warmupReports });
        } catch (_) {}
        continue;
      }

      try {
        broadcastWarmupLog(`Đang nạp Cookies và mở tab Facebook chạy ngầm...`, '🍪');
        // openFacebookTab = false để không tạo thêm tab thừa và không tự ý đóng tab
        await activateAccountSessionDirectly(acc.id, false, isBg);

        if (warmupCurrentTabId) {
          try {
            await chrome.tabs.get(warmupCurrentTabId);
          } catch {
            warmupCurrentTabId = null;
          }
        }

        // Tái sử dụng tab Facebook đang có sẵn trên trình duyệt, dọn dẹp các tab thừa nếu có
        if (!warmupCurrentTabId) {
          const allFbTabs = await chrome.tabs.query({ url: '*://*.facebook.com/*' }).catch(() => []);
          if (allFbTabs.length > 0) {
            warmupCurrentTabId = allFbTabs[0].id;
            for (let i = 1; i < allFbTabs.length; i++) {
              chrome.tabs.remove(allFbTabs[i].id).catch(() => {});
            }
          }
        }

        if (!warmupCurrentTabId) {
          const fbTab = await chrome.tabs.create({
            url: 'https://www.facebook.com/',
            active: !isBg
          });
          warmupCurrentTabId = fbTab.id;
          await chrome.tabs.update(warmupCurrentTabId, { autoDiscardable: false }).catch(() => {});
        } else {
          await chrome.tabs.update(warmupCurrentTabId, {
            url: 'https://www.facebook.com/',
            autoDiscardable: false,
            ...(isBg ? {} : { active: true })
          }).catch(() => {});
        }

        // Chờ 1 giây để Chrome điều hướng tab sang facebook.com
        await sleepMs(1000);

        // Chờ tab tải xong hoàn toàn trang Facebook (URL phải là facebook.com và status complete)
        const endWait = Date.now() + 20000;
        while (Date.now() < endWait && !warmupStop) {
          const tInfo = await chrome.tabs.get(warmupCurrentTabId).catch(() => null);
          if (tInfo && tInfo.status === 'complete' && tInfo.url && (tInfo.url.includes('facebook.com') || tInfo.url.includes('fb.com'))) {
            break;
          }
          await sleepMs(500);
        }
        if (warmupStop) break;
        await sleepMs(2000);

        broadcastWarmupLog(`Đang nạp kịch bản mô phỏng tương tác người thật...`, '🤖');
        await chrome.scripting.executeScript({
          target: { tabId: warmupCurrentTabId },
          files: ['warmup_content.js']
        }).catch(err => {
          console.warn('Lỗi inject warmup_content:', err);
          broadcastWarmupLog(`⚠️ Cảnh báo nạp kịch bản tương tác: ${err.message}`, '⚠️');
        });

        await sleepMs(1200);

        // Chuẩn bị nội dung bài viết cá nhân nếu được kích hoạt
        let accountPostText = null;
        let accountPostPicture = null;
        let accountPostTemplateId = null;
        if (enablePersonalPost) {
          try {
            const { warmupContentSchedules = {} } = await chrome.storage.local.get('warmupContentSchedules');
            const sched = warmupContentSchedules[acc.id] || {};
            const lastPostDate = sched.lastPostDate ? new Date(sched.lastPostDate).getTime() : 0;
            const daysSince = lastPostDate ? Math.floor((Date.now() - lastPostDate) / (1000 * 3600 * 24)) : 999;

            let shouldPost = false;
            if (postCondition === 'always') shouldPost = true;
            else if (postCondition === 'days_1') shouldPost = (daysSince >= 1);
            else if (postCondition === 'days_2') shouldPost = (daysSince >= 2);
            else if (postCondition === 'days_3') shouldPost = (daysSince >= 3);
            else shouldPost = true;

            if (shouldPost) {
              if (postContentSource === 'custom' && customPostContent) {
                accountPostText = resolveWarmupSpintax(customPostContent);
                const { warmupCustomPicture: extPic = null } = await chrome.storage.local.get('warmupCustomPicture');
                const pic = (config?.warmupCustomPicture && config.warmupCustomPicture.data)
                  ? config.warmupCustomPicture
                  : extPic;
                if (pic && pic.data) accountPostPicture = pic;
              } else {
                // Đọc từ Extension storage, fallback sang kho config nếu có
                const { ntd_shared_content_library = [] } = await chrome.storage.local.get('ntd_shared_content_library');
                let pool = Array.isArray(ntd_shared_content_library) && ntd_shared_content_library.length > 0
                  ? ntd_shared_content_library
                  : (Array.isArray(config?.ntd_shared_content_library) && config.ntd_shared_content_library.length > 0
                    ? config.ntd_shared_content_library
                    : []);
                if (postContentSource.startsWith('cat_')) {
                  const catKey = postContentSource.replace('cat_', '');
                  const filtered = pool.filter(t => t.category === catKey);
                  if (filtered.length > 0) pool = filtered;
                }
                if (pool.length > 0) {
                  // Ưu tiên chọn bài viết chưa từng đăng cho tài khoản này để chống trùng lặp
                  let picked = null;
                  try {
                    const { ntd_posted_contents_history = [] } = await chrome.storage.local.get('ntd_posted_contents_history');
                    const accPostedTemplateIds = new Set(
                      (Array.isArray(ntd_posted_contents_history) ? ntd_posted_contents_history : [])
                        .filter(h => (h.accId === acc.id || h.accName === acc.name) && h.templateId)
                        .map(h => h.templateId)
                    );
                    const unpostedPool = pool.filter(t => !accPostedTemplateIds.has(t.id));
                    if (unpostedPool.length > 0) {
                      picked = unpostedPool[Math.floor(Math.random() * unpostedPool.length)];
                    }
                  } catch (_) {}

                  if (!picked) {
                    picked = pool[Math.floor(Math.random() * pool.length)];
                  }

                  accountPostTemplateId = picked?.id || null;
                  accountPostText = resolveWarmupSpintax(picked.content);
                  if (picked.picture && picked.picture.data) {
                    accountPostPicture = picked.picture;
                  }
                } else {
                  broadcastWarmupLog(`⚠️ Kho nội dung trống, bỏ qua đăng bài cá nhân cho nick "${acc.name}".`, '⚠️');
                }
              }
              if (accountPostText) {
                // 📌 TỰ ĐỘNG ĐÍNH KÈM THÔNG TIN CỐ ĐỊNH CỦA KHÁCH HÀNG (HOTLINE / LINK / HASHTAG / CHỮ KÝ)
                try {
                  const { warmupFixedFooterConfig: extFooter = {} } = await chrome.storage.local.get('warmupFixedFooterConfig');
                  const footerCfg = (config?.warmupFixedFooterConfig && config.warmupFixedFooterConfig.content)
                    ? config.warmupFixedFooterConfig
                    : extFooter;
                  const footerEnabled = footerCfg?.enabled !== false;
                  const footerContent = (footerCfg?.content || '').trim();

                  if (footerEnabled && footerContent) {
                    const resolvedFooter = resolveWarmupSpintax(footerContent);
                    if (resolvedFooter) {
                      accountPostText = accountPostText + '\n\n' + resolvedFooter;
                      broadcastWarmupLog(`📌 Đã đính kèm thông tin cố định (Hotline/Link/Hashtag) của khách hàng vào bài viết của nick "${acc.name}".`, '📌');
                    }
                  }
                } catch (fErr) {
                  console.warn('[Warmup] Lỗi khi đính kèm thông tin cố định:', fErr);
                }

                broadcastWarmupLog(`📝 Chuẩn bị đăng bài cá nhân cho nick "${acc.name}": "${accountPostText.slice(0, 60)}..." ${accountPostPicture ? '(kèm hình ảnh)' : ''}`, '📝');
              }
            } else {
              broadcastWarmupLog(`ℹ️ Nick "${acc.name}" đã đăng bài gần đây (${daysSince === 0 ? 'hôm nay' : daysSince + ' ngày trước'}). Theo điều kiện "${postCondition}", sẽ bỏ qua đăng cá nhân trong phiên này.`, 'ℹ️');
            }
          } catch (cErr) {
            console.warn('[Warmup] Lỗi chuẩn bị bài đăng cá nhân:', cErr);
          }
        }

        const sessionConfig = {
          feedDuration: enableFeed ? feedDuration : 0,
          reelsDuration: enableReels ? reelsDuration : 0,
          enableLike,
          maxLikes,
          enableReels,
          enableNotif,
          enablePersonalPost: Boolean(accountPostText),
          personalPostText: accountPostText,
          personalPostPicture: accountPostPicture,
          enableAcceptFriend,
          maxAcceptFriends,
          enableAddFriend,
          maxAddFriends
        };

        // Gửi lệnh khởi động chu trình tương tác và nhận phản hồi đồng bộ tức thì
        let startResult = await chrome.tabs.sendMessage(warmupCurrentTabId, {
          type: 'START_WARMUP_SESSION',
          config: sessionConfig
        }).catch(err => ({ ok: false, error: err.message }));

        // Nếu lần đầu chưa kết nối được (do tab vừa chuyển trang hoặc mạng trễ), inject lại và thử kết nối lại
        if (!startResult?.ok) {
          for (let retry = 1; retry <= 2 && !warmupStop; retry++) {
            await sleepMs(1500);
            await chrome.scripting.executeScript({
              target: { tabId: warmupCurrentTabId },
              files: ['warmup_content.js']
            }).catch(() => {});
            await sleepMs(1000);
            startResult = await chrome.tabs.sendMessage(warmupCurrentTabId, {
              type: 'START_WARMUP_SESSION',
              config: sessionConfig
            }).catch(err => ({ ok: false, error: err.message }));
            if (startResult?.ok) break;
          }
        }

        let sessionError = null;

        if (startResult && startResult.ok) {
          broadcastWarmupLog(`Đang trong tiến trình tương tác tự động (${durationMin} phút)...`, '⏳');
          const waitStartTime = Date.now();
          const targetDurationMs = totalDurationMs;

          // Vòng lặp đếm ngược chính xác theo đúng thời lượng durationMin (e.g. 3 phút)
          while (Date.now() - waitStartTime < targetDurationMs && !warmupStop) {
            await sleepMs(1000);
            if (warmupStop) break;

            const tInfo = await chrome.tabs.get(warmupCurrentTabId).catch(() => null);
            if (!tInfo) {
              sessionError = 'Tab Facebook đã bị đóng trước khi hoàn tất';
              break;
            }

            const elapsed = Date.now() - waitStartTime;
            const remainingSec = Math.max(0, Math.ceil((targetDurationMs - elapsed) / 1000));
            const statusUpdate = {
              running: true,
              totalAccounts: targetAccounts.length,
              currentIndex: accIndex,
              currentAccountId: acc.id,
              currentAccountName: acc.name,
              progressPercent,
              remainingSec: remainingSec,
              durationMin: durationMin,
              startedAt: waitStartTime
            };
            await chrome.storage.local.set({ warmupStatus: statusUpdate }).catch(() => {});
            broadcastWarmupMessage({ type: 'WARMUP_STATUS_EVENT', status: statusUpdate });
          }

          // Phiên tương tác đã hoàn thành đủ thời lượng: Gửi lệnh dừng tương tác
          if (!sessionError && !warmupStop && warmupCurrentTabId) {
            chrome.tabs.sendMessage(warmupCurrentTabId, { type: 'STOP_WARMUP_SESSION' }).catch(() => {});
          }
        } else {
          sessionError = startResult?.error || 'Không thể kết nối kịch bản tương tác Facebook';
          broadcastWarmupLog(`⚠️ Lỗi tương tác cho nick "${acc.name}": ${sessionError}`, '⚠️');
          broadcastWarmupMessage({
            type: 'WARMUP_ACCOUNT_ERROR',
            accountId: acc.id,
            error: sessionError
          });
        }

        if (warmupStop) break;

        // Lưu bản ghi báo cáo chi tiết các hành động và số lượng / thời gian
        const actionsList = [];
        const approxFeedSec = Math.round(durationMin * 60 * (enableReels ? 0.5 : 1));
        const approxReelsSec = enableReels ? Math.round(durationMin * 60 * 0.5) : 0;

        if (enableFeed) {
          actionsList.push(`<div class="report-action-line">• 📰 Lướt Bảng tin (${approxFeedSec}s)</div>`);
        }
        if (enableLike) {
          actionsList.push(`<div class="report-action-line">• ❤️ Thả cảm xúc Like/Tim (tối đa <b>${maxLikes} bài</b>)</div>`);
        }
        if (enableReels) {
          actionsList.push(`<div class="report-action-line">• 🎬 Xem Video Reels (${approxReelsSec}s)</div>`);
        }
        if (enableNotif) {
          actionsList.push(`<div class="report-action-line">• 🔔 Kiểm tra Thông báo (~15s)</div>`);
        }
        if (enableAcceptFriend) {
          actionsList.push(`<div class="report-action-line">• 🤝 Đồng ý kết bạn (tối đa <b>${maxAcceptFriends} người</b>)</div>`);
        }
        if (enableAddFriend) {
          actionsList.push(`<div class="report-action-line">• 👥 Gửi lời mời kết bạn (tối đa <b>${maxAddFriends} người</b>)</div>`);
        }
        if (accountPostText) {
          actionsList.push(`<div class="report-action-line">• 📝 Đăng bài lên Trang cá nhân ("${accountPostText.slice(0, 40)}...")</div>`);
        }

        const actionsHtml = actionsList.length > 0 ? actionsList.join('') : 'Tương tác mô phỏng người thật';

        const isSuccess = !sessionError;
        const statusText = isSuccess ? 'Thành công' : sessionError;
        const reportItem = {
          id: 'wm_' + Date.now() + '_' + Math.random().toString(36).substr(2, 4),
          accId: acc.id,
          accName: acc.name || 'Tài khoản',
          accUid: acc.fbId || acc.username || acc.id || '',
          actions: actionsHtml,
          duration: `${durationMin} phút`,
          status: isSuccess ? 'success' : 'error',
          statusText: statusText,
          postText: accountPostText || null,
          time: new Date().toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit', second: '2-digit' }),
          date: new Date().toLocaleDateString('vi-VN'),
          timestamp: Date.now()
        };

        try {
          const { warmupReports = [] } = await chrome.storage.local.get('warmupReports');
          warmupReports.unshift(reportItem);
          if (warmupReports.length > 200) warmupReports.length = 200;
          await chrome.storage.local.set({ warmupReports });

          // Lưu lịch sử bài viết đã đăng để kiểm tra trùng lặp cho Kho nội dung
          if (accountPostText && isSuccess) {
            try {
              const { ntd_posted_contents_history = [] } = await chrome.storage.local.get('ntd_posted_contents_history');
              const history = Array.isArray(ntd_posted_contents_history) ? ntd_posted_contents_history : [];
              history.unshift({
                id: 'posted_' + Date.now() + '_' + Math.random().toString(36).substr(2, 4),
                content: accountPostText,
                templateId: accountPostTemplateId || '',
                accId: acc.id,
                accName: acc.name,
                time: new Date().toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit', second: '2-digit' }),
                date: new Date().toLocaleDateString('vi-VN'),
                timestamp: Date.now()
              });
              if (history.length > 500) history.length = 500;
              await chrome.storage.local.set({ ntd_posted_contents_history: history });
            } catch (_) {}
          }
        } catch (_) {}

        // Phát sóng báo cáo chi tiết cho Web UI
        broadcastWarmupMessage({
          type: 'WARMUP_SESSION_REPORT',
          report: reportItem
        });

        if (isSuccess) {
          broadcastWarmupLog(`Đã hoàn tất nuôi cho tài khoản "${acc.name}".`, '✅');
          if (shouldTriggerPassiveInteractionCheck(acc.id)) {
            try {
              const passiveTab = warmupCurrentTabId || null;
              if (passiveTab && !warmupStop) {
                const items = await scanAccountInteractionsInTab(acc, passiveTab);
                if (items.length > 0) {
                  await persistFbNotifications(items, { notifyZalo: true });
                }
                _passiveInteractionCheckedAt.set(acc.id, Date.now());
              }
            } catch (_) {}
          }
          const { accounts: curAccs = [] } = await chrome.storage.local.get('accounts');
          const a = curAccs.find(x => x.id === acc.id);
          if (a) {
            a.lastWarmupAt = Date.now();
            await chrome.storage.local.set({ accounts: curAccs });
          }

          if (accountPostText) {
            try {
              const { warmupContentSchedules = {} } = await chrome.storage.local.get('warmupContentSchedules');
              warmupContentSchedules[acc.id] = {
                lastPostDate: new Date().toISOString(),
                lastPostText: accountPostText
              };
              await chrome.storage.local.set({ warmupContentSchedules });

              const { warmupAuditLogs = [] } = await chrome.storage.local.get('warmupAuditLogs');
              warmupAuditLogs.unshift({
                id: 'log_' + Date.now() + '_' + Math.random().toString(36).substr(2, 4),
                accId: acc.id,
                accName: acc.name,
                type: 'content',
                details: `Đăng bài cá nhân (Timeline): "${accountPostText.slice(0, 60)}..."`,
                status: 'success',
                statusText: 'Đã đăng',
                timeStr: new Date().toLocaleString('vi-VN'),
                timestamp: Date.now()
              });
              if (warmupAuditLogs.length > 300) warmupAuditLogs.length = 300;
              await chrome.storage.local.set({ warmupAuditLogs });
            } catch (_) {}
            await recordLocalTelemetryIncrement({ posts: 1 }).catch(() => {});
            triggerWorkerTelemetryDebounced(1200);
          }
        } else {
          broadcastWarmupLog(`Tài khoản "${acc.name}" kết thúc: ${statusText}`, '⚠️');
        }

        if (idx < targetAccounts.length - 1 && !warmupStop) {
          broadcastWarmupLog(`☕ Nghỉ an toàn ${breakDelaySec} giây trước khi chuyển tài khoản tiếp theo...`, '☕');
          for (let s = breakDelaySec; s > 0 && !warmupStop; s--) {
            await chrome.storage.local.set({
              warmupStatus: {
                running: true,
                totalAccounts: targetAccounts.length,
                currentIndex: accIndex,
                currentAccountId: acc.id,
                currentAccountName: acc.name,
                progressPercent: Math.round((accIndex / targetAccounts.length) * 100),
                statusText: `☕ Nghỉ an toàn (${s}s)...`,
                remainingSec: s
              }
            }).catch(() => {});
            await sleepMs(1000);
          }
        }
      } catch (err) {
        broadcastWarmupLog(`Lỗi xử lý tài khoản "${acc.name}": ${err.message}`, '❌');
        try {
          const { warmupReports = [] } = await chrome.storage.local.get('warmupReports');
          warmupReports.unshift({
            id: 'wm_' + Date.now() + '_' + Math.random().toString(36).substr(2, 4),
            accId: acc.id,
            accName: acc.name || 'Tài khoản',
            accUid: acc.fbId || acc.username || acc.id || '',
            actions: 'Lỗi tiến trình',
            duration: '0s',
            status: 'error',
            statusText: err.message,
            time: new Date().toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit', second: '2-digit' }),
            date: new Date().toLocaleDateString('vi-VN'),
            timestamp: Date.now()
          });
          if (warmupReports.length > 200) warmupReports.length = 200;
          await chrome.storage.local.set({ warmupReports });
        } catch (_) {}
        await sleepMs(2000);
      }
    }
  } finally {
    warmupRunning = false;
    await chrome.storage.local.set({
      warmupStatus: {
        running: false,
        endedAt: Date.now()
      }
    });

    broadcastWarmupMessage({
      type: 'WARMUP_ALL_DONE',
      endedAt: Date.now()
    });

    if (shouldAutoClose && warmupCurrentTabId) {
      try {
        await chrome.tabs.remove(warmupCurrentTabId);
      } catch (_) {}
      warmupCurrentTabId = null;
    }

    try {
      if (!mapsScanRunning) chrome.power?.releaseKeepAwake?.();
    } catch (_) {}

    broadcastWarmupLog(`🏆 ĐÃ HOÀN TẤT ĐỢT NUÔI TÀI KHOẢN TỰ ĐỘNG!`, '🎉');
  }
}

// ── Facebook Group Discovery & Search Runner (groups.html runner) ───────────
let groupSearchRunning = false;
let groupSearchStop = false;
let groupSearchCurrentTabId = null;

function broadcastGroupSearchMessage(msg) {
  try {
    chrome.runtime.sendMessage(msg).catch(() => {});
  } catch (_) {}
  try {
    if (typeof BroadcastChannel !== 'undefined') {
      const bc = new BroadcastChannel('ntd_agency_web_bus');
      bc.postMessage({ message: msg });
      bc.close();
    }
  } catch (_) {}
  try {
    if (typeof window !== 'undefined' && typeof window.postMessage === 'function') {
      window.postMessage({
        source: 'ntd_extension_bridge',
        action: 'WORKER_EVENT',
        payload: msg
      }, '*');
    }
  } catch (_) {}
  try {
    if (chrome.tabs?.query) {
      chrome.tabs.query({}, (tabs) => {
        if (Array.isArray(tabs)) {
          for (const t of tabs) {
            if (t && t.id) chrome.tabs.sendMessage(t.id, msg).catch(() => {});
          }
        }
      });
    }
  } catch (_) {}
}

async function waitForGroupSearchTab(tabId, expectedUrl = '', timeoutMs = 15000) {
  // Chờ 400ms để Chrome bắt đầu điều hướng URL mới (tránh đọc nhầm status='complete' của trang cũ)
  await new Promise(r => setTimeout(r, 400));
  let expectedPathHint = '';
  if (expectedUrl) {
    const gm = expectedUrl.match(/\/groups\/([^/?#]+)/i);
    if (gm) expectedPathHint = `/groups/${gm[1].toLowerCase()}`;
    else if (expectedUrl.includes('/search/groups')) expectedPathHint = '/search/groups';
  }
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (groupSearchStop) return false;
    const t = await chrome.tabs.get(tabId).catch(() => null);
    if (!t) return false;
    const curUrl = (t.url || '').toLowerCase();
    const urlMatches = !expectedPathHint || curUrl.includes(expectedPathHint) || curUrl.includes('/login') || curUrl.includes('checkpoint');
    if (t.status === 'complete' && !t.pendingUrl && urlMatches) return true;
    await new Promise(r => setTimeout(r, 400));
  }
  return true;
}

// Hàm trích xuất danh sách nhóm Facebook từ trang kết quả tìm kiếm (chạy trong context Facebook tab)
function inPageExtractGroupsFromSearch() {
  const RESERVED = new Set([
    'feed', 'discover', 'joins', 'joined', 'create', 'search', 'category',
    'categories', 'notifications', 'requests', 'invitations', 'invites',
    'your_posts', 'pending_posts', 'settings', 'insights', 'groups', 'browse'
  ]);
  const REJECT_TEXT = /^(?:tham gia(?:\s+nhóm)?|join(?:\s+group)?|đã tham gia|joined|xem nhóm|view group|mở|open|đang chờ|pending|hủy yêu cầu)$/i;
  const META_LINE = /^(?:công khai|riêng tư|không công khai|nhóm công khai|nhóm riêng tư|public(?:\s+group)?|private(?:\s+group)?|\d[\d.,]*\s*(?:k|m|tr|triệu|nghìn|ngàn)?\+?\s*(?:thành viên|members?)|[\d+]+\s*bài viết|\d+\s*người bạn.*)$/i;

  function normUrl(href) {
    if (!href) return null;
    try {
      const u = new URL(href, window.location.origin);
      if (!['www.facebook.com', 'facebook.com', 'm.facebook.com', 'web.facebook.com'].includes(u.hostname)) return null;
      const m = u.pathname.match(/^\/groups\/([a-zA-Z0-9._-]+)\/?$/i);
      if (!m) return null;
      const slug = m[1].toLowerCase();
      if (!slug || slug.length < 2 || RESERVED.has(slug)) return null;
      return `https://www.facebook.com/groups/${slug}/`;
    } catch (_) {
      return null;
    }
  }

  function parseMemberCount(str) {
    if (!str) return 0;
    const clean = String(str).toLowerCase().trim();
    const m = clean.match(/([\d.,]+)\s*(triệu|trieu|nghìn|nghin|ngàn|ngan|tỷ|ty|tr|[km])?\s*\+?(?![a-z\u00C0-\u024F\u1EA0-\u1EF9])/i);
    if (!m) return 0;
    let numPart = m[1].trim();
    const unit = (m[2] || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/đ/g, 'd');
    if (unit) {
      numPart = numPart.replace(',', '.');
      const val = parseFloat(numPart);
      if (isNaN(val)) return 0;
      if (unit === 'k' || unit === 'nghin' || unit === 'ngan') return Math.round(val * 1000);
      if (unit === 'm' || unit === 'trieu' || unit === 'tr') return Math.round(val * 1000000);
      if (unit === 'ty') return Math.round(val * 1000000000);
      return Math.round(val);
    }
    if (/^\d{1,3}([.,]\d{3})+$/.test(numPart)) {
      return parseInt(numPart.replace(/[.,]/g, ''), 10) || 0;
    }
    const val = parseFloat(numPart.replace(',', '.'));
    return isNaN(val) ? 0 : Math.round(val);
  }

  function distinctUrlsIn(el) {
    const s = new Set();
    if (!el) return s;
    const links = el.querySelectorAll('a[href*="/groups/"]');
    for (let i = 0; i < links.length; i++) {
      const u = normUrl(links[i].getAttribute('href') || links[i].href);
      if (u) {
        s.add(u);
        if (s.size > 1) return s;
      }
    }
    return s;
  }

  const anchorsByUrl = new Map();
  const anchors = document.querySelectorAll('a[href*="/groups/"]');
  for (const a of anchors) {
    const cleanUrl = normUrl(a.getAttribute('href') || a.href);
    if (!cleanUrl) continue;
    if (!anchorsByUrl.has(cleanUrl)) anchorsByUrl.set(cleanUrl, []);
    anchorsByUrl.get(cleanUrl).push(a);
  }

  const items = [];
  for (const [cleanUrl, anchorList] of anchorsByUrl.entries()) {
    const titleAnchor = anchorList.find(a => {
      const t = (a.innerText || a.textContent || '').replace(/\s+/g, ' ').trim();
      return t.length >= 2 && !REJECT_TEXT.test(t) && !META_LINE.test(t);
    }) || anchorList[0];

    let container = titleAnchor;
    let curr = titleAnchor.parentElement;
    let steps = 0;
    while (curr && curr !== document.body && steps < 10) {
      if (distinctUrlsIn(curr).size > 1) break;
      const txtLen = (curr.innerText || '').length;
      if (txtLen > 1200) break;
      container = curr;
      curr = curr.parentElement;
      steps++;
    }

    const cardText = (container?.innerText || titleAnchor.parentElement?.innerText || '').trim();

    let name = '';
    for (const a of anchorList) {
      const t = (a.innerText || a.textContent || '').split(/\r?\n/)[0].replace(/\s+/g, ' ').trim();
      if (t && t.length >= 2 && !REJECT_TEXT.test(t) && !META_LINE.test(t) && !/^\d+$/.test(t)) {
        name = t;
        break;
      }
    }
    if (!name && container) {
      const heading = container.querySelector('h2, h3, h4, [role="heading"], strong, span[dir="auto"]');
      const hTxt = (heading?.innerText || '').split(/\r?\n/)[0].trim();
      if (hTxt && hTxt.length >= 2 && !REJECT_TEXT.test(hTxt) && !META_LINE.test(hTxt)) {
        name = hTxt;
      }
    }
    if (!name) {
      const m = cleanUrl.match(/\/groups\/([^\/]+)\//);
      name = m ? m[1] : 'Nhóm Facebook';
    }

    let metaText = cardText;
    if (name.length >= 2) {
      metaText = metaText.replace(new RegExp(name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), ' ');
    }
    metaText = metaText.replace(/\b\d[\d.,]*\s*(?:người\s*bạn|bạn\s*chung|friends?)(?:\s+(?:là\s+thành\s+viên|(?:is|are)\s+(?:a\s+)?members?))?/gi, ' ');

    let privacy = 'Chưa rõ';
    const folded = metaText.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/đ/g, 'd');
    if (/(?:^|[\s·•\-|(\[])(?:nhom\s+)?(?:rieng\s+tu|khong\s+cong\s+khai|nhom\s+kin|private(?:\s+group)?)(?=$|[\s\d·•\-|)\],.:])/.test(folded)) {
      privacy = 'Riêng tư';
    } else if (!/\bkhong\s+cong\s+khai\b/.test(folded) && /(?:^|[\s·•\-|(\[])(?:nhom\s+)?(?:cong\s+khai|public(?:\s+group)?)(?=$|[\s\d·•\-|)\],.:])/.test(folded)) {
      privacy = 'Công khai';
    }

    let members = '';
    const memMatch = metaText.match(/([\d.,]+\s*(?:triệu|nghìn|ngàn|tỷ|tr|[km])?\+?)\s*(?:tổng\s*)?(?:thành\s*viên|members?|người\s*theo\s*dõi|followers?)(?![a-z\u00C0-\u024F\u1EA0-\u1EF9])/i);
    if (memMatch) {
      members = memMatch[1].replace(/\s+/g, ' ').trim() + ' thành viên';
    } else {
      const subMatch = metaText.match(/[·•]\s*([^·•\n]*(?:thành viên|members?)[^·•\n]*)/i);
      if (subMatch) members = subMatch[1].trim();
    }

    items.push({
      name: name.slice(0, 120),
      url: cleanUrl,
      privacy,
      members: members || 'Đang cập nhật',
      memberCount: parseMemberCount(members)
    });
  }

  return items;
}

function inPageScrollSearch() {
  try {
    const scrollDistance = 3500;
    window.scrollBy({ top: scrollDistance, behavior: 'auto' });
    if (document.documentElement) document.documentElement.scrollTop += scrollDistance;
    if (document.body) document.body.scrollTop += scrollDistance;

    window.dispatchEvent(new Event('scroll'));
    document.dispatchEvent(new Event('scroll'));

    const scrollables = document.querySelectorAll('div[data-virtualized], div[role="feed"], div[tabindex="-1"], div[role="main"]');
    for (const el of scrollables) {
      if (el.scrollHeight > el.clientHeight) {
        el.scrollTop += scrollDistance;
        el.dispatchEvent(new Event('scroll'));
      }
    }

    if (typeof window.__ntdTriggerSentinels === 'function') {
      window.__ntdTriggerSentinels();
    }
  } catch (_) {}
}

async function inPageCheckApproval() {
  function norm(s) {
    return (s || '').toLowerCase()
      .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
      .replace(/đ/g, 'd');
  }

  // Trích xuất tên thật của nhóm trên trang nhóm
  let groupName = '';
  const h1 = document.querySelector('[role="main"] h1, h1');
  if (h1 && h1.innerText && h1.innerText.trim().length > 1) {
    groupName = h1.innerText.trim().replace(/\s+/g, ' ').slice(0, 120);
  }
  if (!groupName) {
    const ogTitle = document.querySelector('meta[property="og:title"]');
    if (ogTitle) groupName = (ogTitle.getAttribute('content') || '').trim().slice(0, 120);
  }
  if (!groupName) {
    groupName = (document.title || '').replace(/\s*[|\-–]\s*Facebook.*$/i, '').trim().slice(0, 120);
  }

  const rawBodyText = document.body ? document.body.innerText : '';
  const pageText = norm(rawBodyText);
  const headerSlice = norm(rawBodyText.slice(0, 1800));

  const isPrivateHeader = /(?:^|\n)\s*(?:nhom rieng tu|private group|nhom bi mat|secret group)\b/m.test(headerSlice) ||
                          /chi thanh vien moi nhin thay|only members can see who's in the group/i.test(headerSlice);
  const isPublicHeader = /(?:^|\n)\s*(?:nhom cong khai|public group)\b/m.test(headerSlice) ||
                         /bat ky ai cung co the nhin thay moi nguoi trong nhom|anyone can see who's in the group/i.test(headerSlice);
  const privacy = isPrivateHeader ? 'Riêng tư' : (isPublicHeader ? 'Công khai' : null);

  const mainRoot = document.querySelector('[role="main"]') || document;
  const buttonsAndLinks = [...mainRoot.querySelectorAll('[role="button"], button, div[tabindex="0"], a')];
  const isMember = buttonsAndLinks.some(el => {
    const t = norm(el.innerText || el.getAttribute('aria-label') || '');
    return t === 'da tham gia' || t === 'joined' || t.includes('roi khoi nhom') || t.includes('leave group');
  });
  const hasJoinBtn = buttonsAndLinks.some(el => {
    const t = norm(el.innerText || el.getAttribute('aria-label') || '');
    return t === 'tham gia nhom' || t === 'tham gia' || t === 'join group' || t === 'join';
  });

  if (isPrivateHeader && !isMember) {
    return {
      status: 'private',
      badge: '🔒 Riêng tư',
      label: 'Nhóm riêng tư (Cần tham gia)',
      canPost: false,
      requiresApproval: true,
      groupName,
      privacy: 'Riêng tư'
    };
  }

  if (/chi quan tri vien moi co the dang|only admins can post|posting is disabled|tinh nang dang bai bi tat/i.test(headerSlice)) {
    return {
      status: 'admin_only',
      badge: 'Chỉ Admin',
      label: 'Chỉ quản trị viên mới được đăng',
      canPost: false,
      requiresApproval: true,
      groupName,
      privacy: privacy || 'Công khai'
    };
  }

  const approvalRegex = /kiem duyet|phe duyet|cho duyet|quan tri vien.*?(?:duyet|phe duyet)|gui de phe duyet|bai viet.*?(?:phai|can).*?(?:duyet|phe duyet)|admin approval|pending approval|require.*approval|needs? approval|must be approved|submit.*for approval/i;

  const composerTrigger = buttonsAndLinks.find(el => {
    if (el.closest('[role="article"]')) return false;
    const t = norm(el.textContent);
    return t.includes('ban viet gi di') ||
           t.includes('tao bai viet cong khai') ||
           t.includes('tao bai viet') ||
           t.includes('viet gi do') ||
           t.includes('write something') ||
           t.includes('create a public post') ||
           t.includes('tulis sesuatu') ||
           t.includes('buat postingan') ||
           t.includes('escribe algo') ||
           t.includes('crear publicacion') ||
           t.includes('escreva algo') ||
           t.includes('criar publicacao') ||
           t.includes('exprimez-vous') ||
           t.includes('creer une publication') ||
           t.includes('เขียนอะไรสักหน่อย') ||
           t.includes('สร้างโพสต์') ||
           t.includes('写点什么') ||
           t.includes('發佈貼文') ||
           t.includes('发布帖子') ||
           t.includes('게시물 만들기');
  });

  const sellBtnRegex = /^(?:ban gi do|sell something|tao bai niem yet|create(?: a)? listing|jual sesuatu|vender algo|vendre quelque chose|ขายอะไรสักอย่าง)(?:\.{0,3})?$/i;
  const hasSellButton = !composerTrigger && buttonsAndLinks.some(el => {
    if (el.closest('[role="article"]')) return false;
    const t = norm(el.innerText || el.textContent || el.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim();
    return Boolean(t && t.length <= 55 && sellBtnRegex.test(t));
  });

  if (hasSellButton) {
    return {
      status: 'sell_only',
      badge: '🛍️ Nhóm Bán gì đó',
      label: 'Nhóm Mua & Bán (Chỉ có nút "Bán gì đó", không đăng bài thường được)',
      canPost: false,
      requiresApproval: true,
      isBuySell: true,
      groupName,
      privacy: privacy || (isPrivateHeader ? 'Riêng tư' : 'Công khai')
    };
  }

  if (composerTrigger) {
    const area = composerTrigger.closest('[role="region"], [role="main"], div[data-pagelet]') || composerTrigger.parentElement?.parentElement;
    const areaText = area ? norm(area.innerText || '') : '';

    if (approvalRegex.test(areaText)) {
      return {
        status: 'approval',
        badge: 'Cần kiểm duyệt',
        label: 'Bài viết cần Quản trị viên duyệt',
        canPost: true,
        requiresApproval: true,
        groupName,
        privacy: privacy || 'Công khai'
      };
    }

    try { composerTrigger.click(); } catch (_) {}

    // Đợi hộp thoại tạo bài viết mở ra (tối đa 1200ms) để đọc chính xác thông báo phê duyệt
    let dialog = null;
    for (let w = 0; w < 8; w++) {
      dialog = document.querySelector('[role="dialog"]');
      if (dialog && (dialog.innerText || '').trim().length > 10) break;
      await new Promise(r => setTimeout(r, 150));
    }

    if (dialog) {
      const dialogText = norm(dialog.innerText || '');
      const hasApprovalInDialog = approvalRegex.test(dialogText);

      const dButtons = [...dialog.querySelectorAll('[role="button"], button')];
      const isSubmitApproval = dButtons.some(b => /gui de phe duyet|submit for approval|cho duyet|gui bai viet.*duyet/i.test(norm(b.textContent)));

      const closeBtn = dialog.querySelector('[aria-label="Đóng"], [aria-label="Close"], [aria-label*="Dong"]') ||
                       dialog.querySelector('[role="button"][tabindex="0"]');
      if (closeBtn) {
        try { closeBtn.click(); } catch (_) {}
      } else {
        try { dialog.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); } catch (_) {}
      }

      if (hasApprovalInDialog || isSubmitApproval) {
        return {
          status: 'approval',
          badge: 'Cần kiểm duyệt',
          label: 'Bài viết cần Quản trị viên duyệt',
          canPost: true,
          requiresApproval: true,
          groupName,
          privacy: privacy || 'Công khai'
        };
      }

      return {
        status: 'free',
        badge: 'Đăng tự do',
        label: 'Không kiểm duyệt (Đăng tự do)',
        canPost: true,
        requiresApproval: false,
        groupName,
        privacy: privacy || 'Công khai'
      };
    }

    return {
      status: 'free',
      badge: 'Đăng tự do',
      label: 'Có khung đăng bài (Không phát hiện yêu cầu kiểm duyệt)',
      canPost: true,
      requiresApproval: false,
      groupName,
      privacy: privacy || 'Công khai'
    };
  }

  if (approvalRegex.test(headerSlice)) {
    return {
      status: 'approval',
      badge: 'Cần kiểm duyệt',
      label: 'Có dấu hiệu kiểm duyệt bài viết',
      canPost: true,
      requiresApproval: true,
      groupName,
      privacy: privacy || 'Công khai'
    };
  }

  if (hasJoinBtn && !isMember) {
    return {
      status: 'uninspected',
      badge: '👥 Cần tham gia nhóm',
      label: 'Nhóm Công khai yêu cầu Tham gia trước khi mở khung đăng bài',
      canPost: false,
      requiresApproval: null,
      groupName,
      privacy: privacy || 'Công khai'
    };
  }

  return {
    status: isPrivateHeader ? 'private' : 'free',
    badge: isPrivateHeader ? '🔒 Riêng tư' : 'Đăng tự do',
    label: isPrivateHeader ? 'Nhóm riêng tư' : 'Không kiểm duyệt (Đăng tự do)',
    canPost: !isPrivateHeader,
    requiresApproval: isPrivateHeader ? true : false,
    groupName,
    privacy: privacy || (isPrivateHeader ? 'Riêng tư' : 'Công khai')
  };
}

async function runGroupSearchLoop(params) {
  if (groupSearchRunning) return { ok: true, alreadyRunning: true };
  groupSearchRunning = true;
  groupSearchStop = false;

  const keywords = Array.isArray(params?.keywords) ? params.keywords.filter(Boolean) : [];
  if (!keywords.length) {
    groupSearchRunning = false;
    return { ok: false, error: 'Chưa có từ khóa tìm kiếm.' };
  }

  const maxCountPerKeyword = Math.max(1, Math.min(500, parseInt(params.maxCountPerKeyword || '30', 10)));
  const filterMode = params.filterMode || 'free_only';
  const minMembers = parseInt(params.minMembers || '10000', 10);
  const privacyMode = params.privacyMode || 'public_only';
  const excludeBuySell = params?.excludeBuySell !== false;
  const checkApproval = filterMode !== 'all' || excludeBuySell;
  let buySellRemovedCount = 0;

  const historyKeys = new Set(Array.isArray(params.historyKeys) ? params.historyKeys : []);
  const categoryKeys = new Set(Array.isArray(params.categoryKeys) ? params.categoryKeys : []);

  const totalKw = keywords.length;
  const discoveredGroups = [];
  const discoveredGroupKeys = new Set();
  const sessionScannedUrls = new Set();

  try {
    chrome.power?.requestKeepAwake?.('system');
  } catch (_) {}

  broadcastGroupSearchMessage({
    type: 'GROUP_SEARCH_PROGRESS',
    percent: 5,
    title: `Bắt đầu quét ${totalKw} từ khóa...`,
    detail: `Danh sách: ${keywords.slice(0, 3).map(k => `"${k}"`).join(', ')}`,
    count: 0
  });

  try {
    for (let kwIdx = 0; kwIdx < totalKw; kwIdx++) {
      if (groupSearchStop) break;
      const currentKw = keywords[kwIdx];
      const searchUrl = `https://www.facebook.com/search/groups/?q=${encodeURIComponent(currentKw)}`;

      const basePct = (kwIdx / totalKw) * (checkApproval ? 40 : 90);
      broadcastGroupSearchMessage({
        type: 'GROUP_SEARCH_PROGRESS',
        percent: Math.round(basePct),
        title: `[Từ khóa ${kwIdx + 1}/${totalKw}] "${currentKw}"`,
        detail: `Đang mở kết quả tìm kiếm Facebook cho từ khóa "${currentKw}"...`,
        count: discoveredGroups.length
      });

      if (groupSearchCurrentTabId) {
        try {
          await chrome.tabs.get(groupSearchCurrentTabId);
          await chrome.tabs.update(groupSearchCurrentTabId, { url: searchUrl, autoDiscardable: false });
        } catch (_) {
          groupSearchCurrentTabId = null;
        }
      }
      if (!groupSearchCurrentTabId) {
        const tab = await chrome.tabs.create({ url: searchUrl, active: false });
        groupSearchCurrentTabId = tab.id;
        await chrome.tabs.update(groupSearchCurrentTabId, { autoDiscardable: false }).catch(() => {});
      }

      await waitForGroupSearchTab(groupSearchCurrentTabId, searchUrl, 15000);
      if (groupSearchStop) break;

      // Nạp fb_scroll_hook.js trong MAIN world
      await chrome.scripting.executeScript({
        target: { tabId: groupSearchCurrentTabId },
        world: 'MAIN',
        files: ['fb_scroll_hook.js']
      }).catch(() => {});

      await new Promise(r => setTimeout(r, 1800));
      if (groupSearchStop) break;

      let stagnantCount = 0;
      let round = 0;
      let countForThisKw = 0;
      const processedDomUrls = new Set();

      while (!groupSearchStop && countForThisKw < maxCountPerKeyword && stagnantCount < 25) {
        round++;

        const res = await chrome.scripting.executeScript({
          target: { tabId: groupSearchCurrentTabId },
          func: inPageExtractGroupsFromSearch
        }).catch(() => null);

        const items = res?.[0]?.result || [];
        let newCount = 0;

        for (const item of items) {
          if (processedDomUrls.has(item.url)) continue;
          processedDomUrls.add(item.url);

          // 1. Lọc theo Chế độ nhóm (Quyền riêng tư: Công khai vs Riêng tư)
          if (privacyMode === 'public_only' && item.privacy !== 'Công khai') continue;
          if (privacyMode === 'private_only' && item.privacy !== 'Riêng tư') continue;

          // 2. Lọc theo Số lượng thành viên tối thiểu
          if (minMembers > 0 && item.memberCount < minMembers) continue;

          // 3. Lọc trùng URL và group key
          const keyMatch = item.url.match(/\/groups\/([^\/]+)/);
          const key = keyMatch ? keyMatch[1].toLowerCase() : item.url;
          if (sessionScannedUrls.has(item.url) || discoveredGroupKeys.has(key)) continue;
          if (historyKeys.has(key) || categoryKeys.has(key)) continue;

          sessionScannedUrls.add(item.url);
          discoveredGroupKeys.add(key);

          const groupObj = {
            id: `g_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
            name: item.name,
            url: item.url,
            privacy: item.privacy,
            members: item.members,
            memberCount: item.memberCount,
            keyword: currentKw,
            approvalStatus: checkApproval ? 'loading' : 'uninspected',
            approvalLabel: checkApproval ? 'Đang chờ kiểm tra...' : 'Chưa kiểm tra',
            approvalBadge: checkApproval ? '⏳ Đang chờ' : '⚪ Chưa kiểm tra',
            selected: true
          };

          discoveredGroups.push(groupObj);
          newCount++;
          countForThisKw++;

          // Phát sóng ngay nhóm mới tìm thấy cho Web UI
          broadcastGroupSearchMessage({
            type: 'GROUP_SEARCH_ITEM',
            group: groupObj
          });

          if (countForThisKw >= maxCountPerKeyword) break;
        }

        if (newCount === 0) {
          stagnantCount++;
        } else {
          stagnantCount = 0;
        }

        const kwProgressSlice = (Math.min(countForThisKw, maxCountPerKeyword) / maxCountPerKeyword) * ((checkApproval ? 40 : 90) / totalKw);
        const currentPct = Math.round(basePct + kwProgressSlice);

        broadcastGroupSearchMessage({
          type: 'GROUP_SEARCH_PROGRESS',
          percent: currentPct,
          title: `[Từ khóa ${kwIdx + 1}/${totalKw}: "${currentKw}"] Thu thập ${countForThisKw}/${maxCountPerKeyword} nhóm...`,
          detail: `Tổng nhóm duy nhất đã gom: ${discoveredGroups.length} nhóm (Cuộn vòng ${round} - Mới: +${newCount})`,
          count: discoveredGroups.length
        });

        if (countForThisKw >= maxCountPerKeyword) break;

        // Cuộn tab Facebook
        await chrome.scripting.executeScript({
          target: { tabId: groupSearchCurrentTabId },
          func: inPageScrollSearch
        }).catch(() => null);

        await new Promise(r => setTimeout(r, newCount === 0 ? 2000 : 1200));
      }

      if (groupSearchStop) break;
      if (kwIdx < totalKw - 1) {
        await new Promise(r => setTimeout(r, 1200));
      }
    }

    // ── GIAI ĐOẠN 2: KIỂM ĐỊNH DUYỆT BÀI TỪNG NHÓM (NẾU BẬT) ───────────────
    if (checkApproval && !groupSearchStop && discoveredGroups.length > 0) {
      const groupsToCheck = discoveredGroups.filter(g =>
        !['free', 'approval', 'private', 'admin_only', 'sell_only'].includes(g.approvalStatus)
      );
      const totalToCheck = groupsToCheck.length;

      for (let i = 0; i < totalToCheck; i++) {
        if (groupSearchStop) break;
        const grp = groupsToCheck[i];

        grp.approvalStatus = 'loading';
        grp.approvalLabel = 'Đang kiểm tra...';
        grp.approvalBadge = '⏳ Đang kiểm tra';

        broadcastGroupSearchMessage({
          type: 'GROUP_SEARCH_STATUS_UPDATE',
          url: grp.url,
          approvalStatus: 'loading',
          approvalLabel: 'Đang kiểm tra...',
          approvalBadge: '⏳ Đang kiểm tra'
        });

        const pct = Math.round(40 + ((i + 1) / totalToCheck) * 55);
        broadcastGroupSearchMessage({
          type: 'GROUP_SEARCH_PROGRESS',
          percent: pct,
          title: `Kiểm tra duyệt bài (${i + 1}/${totalToCheck})...`,
          detail: `Đang kiểm tra: "${grp.name.slice(0, 35)}..."`,
          count: `${i + 1}/${totalToCheck}`
        });

        try {
          await chrome.tabs.update(groupSearchCurrentTabId, { url: grp.url, autoDiscardable: false });
          await waitForGroupSearchTab(groupSearchCurrentTabId, grp.url, 12000);
          if (groupSearchStop) break;

          await new Promise(r => setTimeout(r, 1800));
          if (groupSearchStop) break;

          const res = await chrome.scripting.executeScript({
            target: { tabId: groupSearchCurrentTabId },
            func: inPageCheckApproval
          }).catch(() => null);

          const r = res?.[0]?.result;
          if (r) {
            if (r.status === 'sell_only' && excludeBuySell) {
              const rmIdx = discoveredGroups.findIndex(x => x.url === grp.url);
              if (rmIdx !== -1) discoveredGroups.splice(rmIdx, 1);
              buySellRemovedCount++;
              broadcastGroupSearchMessage({
                type: 'GROUP_SEARCH_REMOVE_ITEM',
                url: grp.url,
                reason: 'sell_only',
                buySellRemovedCount,
                approvalLabel: r.label
              });
              await new Promise(rDelay => setTimeout(rDelay, 400));
              continue;
            }
            grp.approvalStatus = r.status;
            grp.approvalLabel = r.label;
            grp.approvalBadge = r.badge;
            if (r.status === 'sell_only') grp.selected = false;
            if (r.groupName && !/^\d+$/.test(r.groupName.trim())) {
              grp.name = r.groupName;
            }
            if (r.privacy) {
              grp.privacy = r.privacy;
            }
          } else {
            grp.approvalStatus = 'uninspected';
            grp.approvalLabel = 'Chưa kiểm tra';
            grp.approvalBadge = '⚪ Chưa kiểm tra';
          }

          broadcastGroupSearchMessage({
            type: 'GROUP_SEARCH_STATUS_UPDATE',
            url: grp.url,
            name: grp.name,
            privacy: grp.privacy,
            approvalStatus: grp.approvalStatus,
            approvalLabel: grp.approvalLabel,
            approvalBadge: grp.approvalBadge
          });
        } catch (_) {}

        await new Promise(r => setTimeout(r, 600));
      }
    }
  } catch (err) {
    console.error('[GroupSearch] Lỗi quét nhóm:', err);
  } finally {
    groupSearchRunning = false;
    try {
      if (!mapsScanRunning && !warmupRunning) chrome.power?.releaseKeepAwake?.();
    } catch (_) {}

    broadcastGroupSearchMessage({
      type: 'GROUP_SEARCH_PROGRESS',
      percent: 100,
      title: groupSearchStop ? 'Đã dừng quét' : 'Hoàn tất quét nhóm',
      detail: `Đã thu thập tổng cộng ${discoveredGroups.length} nhóm Facebook phù hợp${buySellRemovedCount > 0 ? ` (Đã loại bỏ ${buySellRemovedCount} nhóm có nút "Bán gì đó")` : ''}.`,
      count: discoveredGroups.length
    });

    broadcastGroupSearchMessage({
      type: 'GROUP_SEARCH_DONE',
      totalFound: discoveredGroups.length,
      buySellRemovedCount
    });
  }
}

function stopGroupSearchScan() {
  groupSearchStop = true;
  groupSearchRunning = false;
  if (groupSearchCurrentTabId) {
    try { chrome.tabs.remove(groupSearchCurrentTabId); } catch (_) {}
    groupSearchCurrentTabId = null;
  }
  broadcastGroupSearchMessage({
    type: 'GROUP_SEARCH_DONE',
    stopped: true
  });
  return { ok: true, stopped: true };
}

try {
  chrome.alarms.create('rinRetry', { periodInMinutes: 1 });
} catch (_) {}

// ── QUẢN LÝ CÁCH LY TÀI KHOẢN KHI BỊ SPAM RATE LIMIT (3 NGÀY) ──────────────────
function getWorkerAccountMatchKey(acc) {
  if (!acc || typeof acc !== 'object') return '';
  if (acc.id) return `id:${String(acc.id).trim()}`;
  const fbId = String(acc.fbId || acc.cUser || acc.uid || '').trim();
  if (fbId && fbId !== '0') return `fb:${fbId}`;
  const email = String(acc.email || '').trim().toLowerCase();
  if (email) return `em:${email}`;
  return '';
}

function resolveWorkerTimestampedField(inAcc, exAcc, fieldName, tsFieldName, emptyValue = null) {
  const inTs = Number(inAcc?.[tsFieldName]) || 0;
  const exTs = Number(exAcc?.[tsFieldName]) || 0;
  if (inTs > 0 || exTs > 0) {
    if (inTs >= exTs) {
      return { value: inAcc?.[fieldName] || emptyValue, updatedAt: inTs };
    }
    return { value: exAcc?.[fieldName] || emptyValue, updatedAt: exTs };
  }
  return { value: inAcc?.[fieldName] || exAcc?.[fieldName] || emptyValue, updatedAt: 0 };
}

function mergeIncomingAccountsWithExistingRateLimit(incomingAccounts, existingAccounts, now = Date.now()) {
  if (!Array.isArray(incomingAccounts)) return [];
  const existing = Array.isArray(existingAccounts) ? existingAccounts : [];
  const byId = new Map();
  const byAltKey = new Map();
  for (const ex of existing) {
    if (!ex || typeof ex !== 'object') continue;
    if (ex.id) byId.set(String(ex.id), ex);
    const k = getWorkerAccountMatchKey(ex);
    if (k) byAltKey.set(k, ex);
  }

  return incomingAccounts.map(inAcc => {
    if (!inAcc || typeof inAcc !== 'object') return inAcc;
    const altMatch = byAltKey.get(getWorkerAccountMatchKey(inAcc)) || null;
    const idMatch = inAcc.id ? byId.get(String(inAcc.id)) : null;
    const isIdMatchSafe = Boolean(idMatch && areSameAccountRecord(inAcc, idMatch));
    const exAcc = (altMatch && areSameAccountRecord(inAcc, altMatch))
      ? altMatch
      : (isIdMatchSafe ? idMatch : (existing.find(ex => areSameAccountRecord(inAcc, ex)) || null));
    if (!exAcc) return inAcc;

    const resolvedPin = inAcc.messengerPinCleared
      ? { value: null, updatedAt: Number(inAcc.messengerPinUpdatedAt) || now }
      : resolveWorkerTimestampedField(inAcc, exAcc, 'messengerPin', 'messengerPinUpdatedAt', null);
    const resolved2FA = resolveWorkerTimestampedField(inAcc, exAcc, 'twoFactor', 'twoFactorUpdatedAt', null);
    const resolvedProxy = resolveWorkerTimestampedField(inAcc, exAcc, 'proxy', 'proxyUpdatedAt', null);
    const resolvedEmail = resolveWorkerTimestampedField(inAcc, exAcc, 'email', 'emailUpdatedAt', '');
    const resolvedPass = resolveWorkerTimestampedField(inAcc, exAcc, 'password', 'passwordUpdatedAt', '');
    const resolvedToken = resolveWorkerTimestampedField(inAcc, exAcc, 'token', 'tokenUpdatedAt', null);
    const resolvedGroups = resolveWorkerTimestampedField(inAcc, exAcc, 'groups', 'groupsUpdatedAt', '');
    const resolvedAccGroup = resolveWorkerTimestampedField(inAcc, exAcc, 'accountGroup', 'accountGroupUpdatedAt', '');

    const sharedFields = {
      messengerPin: resolvedPin.value,
      ...(resolvedPin.updatedAt > 0 ? { messengerPinUpdatedAt: resolvedPin.updatedAt } : {}),
      twoFactor: resolved2FA.value,
      ...(resolved2FA.updatedAt > 0 ? { twoFactorUpdatedAt: resolved2FA.updatedAt } : {}),
      proxy: resolvedProxy.value,
      ...(resolvedProxy.updatedAt > 0 ? { proxyUpdatedAt: resolvedProxy.updatedAt } : {}),
      email: resolvedEmail.value,
      ...(resolvedEmail.updatedAt > 0 ? { emailUpdatedAt: resolvedEmail.updatedAt } : {}),
      password: resolvedPass.value,
      ...(resolvedPass.updatedAt > 0 ? { passwordUpdatedAt: resolvedPass.updatedAt } : {}),
      token: resolvedToken.value,
      ...(resolvedToken.updatedAt > 0 ? { tokenUpdatedAt: resolvedToken.updatedAt } : {}),
      groups: resolvedGroups.value,
      ...(resolvedGroups.updatedAt > 0 ? { groupsUpdatedAt: resolvedGroups.updatedAt } : {}),
      ...(resolvedAccGroup.updatedAt > 0 ? { accountGroupUpdatedAt: resolvedAccGroup.updatedAt } : {})
    };

    const exActive = isAccountRateLimitActive(exAcc, now);
    const inActive = isAccountRateLimitActive(inAcc, now);
    const inManualGroupAt = (inAcc.accountGroup !== 'Acc nuôi' && inAcc.accountGroup !== RELOGIN_ACCOUNT_GROUP)
      ? (Number(inAcc.accountGroupUpdatedAt) || 0)
      : 0;
    const inReleasedAt = Math.max(Number(inAcc.rateLimitReleasedAt) || 0, inManualGroupAt);
    const exRestrictedAt = Number(exAcc.rateLimitRestrictedAt) || 0;

    if (exActive && !inActive && !(inReleasedAt > 0 && inReleasedAt >= exRestrictedAt)) {
      const mergedAcc = {
        ...inAcc,
        ...sharedFields,
        previousAccountGroup: exAcc.previousAccountGroup || (inAcc.accountGroup !== 'Acc nuôi' && inAcc.accountGroup !== RELOGIN_ACCOUNT_GROUP ? (inAcc.accountGroup || '') : ''),
        accountGroup: 'Acc nuôi',
        rateLimitRestricted: true,
        rateLimitRestrictedAt: exAcc.rateLimitRestrictedAt || now,
        rateLimitRestrictedUntil: exAcc.rateLimitRestrictedUntil || (now + 3 * 24 * 60 * 60 * 1000),
        rateLimitReason: exAcc.rateLimitReason || 'Facebook cảnh báo Spam Rate Limit khi đăng bài'
      };
      delete mergedAcc.rateLimitReleasedAt;
      return mergedAcc;
    }

    const exRelogin = isAccountReloginRequired(exAcc);
    const inRelogin = isAccountReloginRequired(inAcc);
    const inResolvedAt = Math.max(Number(inAcc.reloginResolvedAt) || 0, inManualGroupAt);
    const exFlaggedAt = Number(exAcc.reloginFlaggedAt) || 0;
    if (exRelogin && !inRelogin && !inActive && !(inResolvedAt > 0 && inResolvedAt >= exFlaggedAt)) {
      const mergedAcc = {
        ...inAcc,
        ...sharedFields,
        previousReloginGroup: exAcc.previousReloginGroup || (inAcc.accountGroup !== RELOGIN_ACCOUNT_GROUP && inAcc.accountGroup !== 'Acc nuôi' ? (inAcc.accountGroup || '') : ''),
        accountGroup: RELOGIN_ACCOUNT_GROUP,
        reloginRequired: true,
        reloginFlaggedAt: exFlaggedAt || now,
        reloginReason: exAcc.reloginReason || 'Tài khoản Facebook hết phiên đăng nhập'
      };
      delete mergedAcc.reloginResolvedAt;
      return mergedAcc;
    }
    const finalAccGroup = resolvedAccGroup.updatedAt > 0
      ? resolvedAccGroup.value
      : (inAcc.accountGroup !== undefined ? inAcc.accountGroup : (exAcc.accountGroup || ''));
    const nextMerged = {
      ...inAcc,
      ...sharedFields,
      accountGroup: finalAccGroup
    };
    if (finalAccGroup !== 'Acc nuôi') {
      delete nextMerged.previousAccountGroup;
      if (inReleasedAt > 0) {
        nextMerged.rateLimitRestricted = false;
        nextMerged.rateLimitReleasedAt = Math.max(Number(nextMerged.rateLimitReleasedAt) || 0, inReleasedAt);
        delete nextMerged.rateLimitRestrictedUntil;
        delete nextMerged.rateLimitRestrictedAt;
        delete nextMerged.rateLimitReason;
      }
    }
    if (finalAccGroup !== RELOGIN_ACCOUNT_GROUP) {
      delete nextMerged.previousReloginGroup;
      if (inResolvedAt > 0) {
        nextMerged.reloginRequired = false;
        nextMerged.reloginResolvedAt = Math.max(Number(nextMerged.reloginResolvedAt) || 0, inResolvedAt);
        delete nextMerged.reloginFlaggedAt;
        delete nextMerged.reloginReason;
      }
    }
    return nextMerged;
  });
}

async function persistRateLimitAccountsToCloud(accountsList, accountGroupsList = null) {
  if (globalThis.__NTD_TEST_ENV__) return;
  try {
    let username = await resolveActiveSyncUsername();
    if (!username) {
      const store = await chrome.storage.local.get(['ntd_license', 'license']).catch(() => ({}));
      username = String(store?.license?.username || store?.ntd_license?.username || '').trim().toLowerCase();
    }
    if (!username || !Array.isArray(accountsList)) return;
    const syncKeys = Array.isArray(accountGroupsList) ? ['accounts', 'accountGroupsList'] : ['accounts'];
    const payload = {
      allowReduce: false,
      accounts: accountsList,
      ...(Array.isArray(accountGroupsList) ? { accountGroupsList } : {})
    };
    await pushLocalChangesToSupabase(username, syncKeys, payload);
  } catch (_) {}
}

function checkAndReleaseRateLimitAccounts(accounts) {
  if (!Array.isArray(accounts)) return { changed: false, accounts: [], releasedAccounts: [] };

  const now = Date.now();
  let changed = false;
  const releasedAccounts = [];

  const updatedAccounts = accounts.map(acc => {
    if (acc && acc.rateLimitRestrictedUntil) {
      if (now >= acc.rateLimitRestrictedUntil) {
        changed = true;
        const previousGrp = acc.previousAccountGroup || '';
        const oldGroup = acc.accountGroup;
        const releaseGroupTs = Number(acc.accountGroupUpdatedAt) || 0;

        const restoredAcc = {
          ...acc,
          rateLimitRestricted: false,
          rateLimitReleasedAt: now,
          accountGroup: (oldGroup === 'Acc nuôi') ? previousGrp : oldGroup,
          ...(releaseGroupTs > 0 ? { accountGroupUpdatedAt: releaseGroupTs } : {})
        };
        delete restoredAcc.rateLimitRestrictedUntil;
        delete restoredAcc.rateLimitRestrictedAt;
        delete restoredAcc.rateLimitReason;
        delete restoredAcc.previousAccountGroup;

        releasedAccounts.push(restoredAcc);
        return restoredAcc;
      }
    }
    return acc;
  });

  return { changed, accounts: updatedAccounts, releasedAccounts };
}

async function autoReleaseRateLimitAccountsInStorage() {
  try {
    const { accounts = [] } = await chrome.storage.local.get('accounts');
    const { changed, accounts: updatedAccounts, releasedAccounts } = checkAndReleaseRateLimitAccounts(accounts);
    if (changed) {
      await chrome.storage.local.set({ accounts: updatedAccounts });
      await persistRateLimitAccountsToCloud(updatedAccounts);
      if (releasedAccounts.length > 0) {
        const names = releasedAccounts.map(a => `"${a.name}"`).join(', ');
        broadcastWarmupLog(`🎉 Đã tự động hết hạn 3 ngày cách ly Spam Rate Limit cho nick: ${names}. Nick đã được chuyển ra khỏi nhóm "Acc nuôi" và có thể tiếp tục đăng bài!`, '🎉');
      }
    }
  } catch (_) {}
}

async function isolateAccountForSpamRateLimit(accountId, reason = '') {
  const { accounts = [], accountGroupsList = [] } = await chrome.storage.local.get(['accounts', 'accountGroupsList']);
  const accList = Array.isArray(accounts) ? [...accounts] : [];
  let accIdx = accList.findIndex(a => a.id === accountId);
  if (accIdx === -1 && accountId) {
    const strId = String(accountId).trim();
    accIdx = accList.findIndex(a => String(a?.fbId || '') === strId || String(a?.pageId || '') === strId);
  }
  if (accIdx === -1) return;

  const acc = { ...accList[accIdx] };
  const now = Date.now();
  const threeDaysMs = 3 * 24 * 60 * 60 * 1000; // 3 ngày cách ly = 72 giờ
  const restrictedUntil = now + threeDaysMs;

  // Lưu lại nhóm ban đầu trước khi bị cách ly (không lưu đè thành 'ACC ĐĂNG NHẬP LẠI')
  if (acc.accountGroup !== 'Acc nuôi' && acc.accountGroup !== RELOGIN_ACCOUNT_GROUP) {
    acc.previousAccountGroup = acc.accountGroup || '';
  } else if (acc.accountGroup === RELOGIN_ACCOUNT_GROUP && acc.previousReloginGroup && acc.previousReloginGroup !== 'Acc nuôi' && acc.previousReloginGroup !== RELOGIN_ACCOUNT_GROUP) {
    acc.previousAccountGroup = acc.previousReloginGroup;
  }
  acc.accountGroup = 'Acc nuôi';
  acc.rateLimitRestricted = true;
  acc.rateLimitRestrictedAt = now;
  acc.rateLimitRestrictedUntil = restrictedUntil;
  acc.rateLimitReason = reason || 'Facebook cảnh báo Spam Rate Limit khi đăng bài';
  delete acc.rateLimitReleasedAt;

  accList[accIdx] = acc;
  await chrome.storage.local.set({ accounts: accList });

  // Đảm bảo nhóm "Acc nuôi" tồn tại trong danh mục nhóm
  const cleanGroups = Array.isArray(accountGroupsList) ? [...accountGroupsList] : [];
  if (!cleanGroups.includes('Acc nuôi')) {
    cleanGroups.push('Acc nuôi');
    await chrome.storage.local.set({ accountGroupsList: cleanGroups });
  }

  const unlockDateStr = new Date(restrictedUntil).toLocaleString('vi-VN');
  broadcastWarmupLog(`🛑 Tài khoản "${acc.name}" gặp cảnh báo Spam Rate Limit! Đã tự động chuyển vào nhóm "Acc nuôi" và khóa quyền đăng bài trong 3 ngày (Đến: ${unlockDateStr}) để bảo vệ an toàn cho nick.`, '🛑');

  const eventPayload = {
    type: 'ACCOUNT_RATE_LIMIT_RESTRICTED',
    accountId: acc.id,
    accountName: acc.name,
    restrictedUntil,
    account: acc,
    accounts: accList,
    accountGroupsList: cleanGroups
  };

  broadcastWorkerAccountStateEvent(eventPayload);
  await persistRateLimitAccountsToCloud(accList, cleanGroups);
}

function broadcastWorkerAccountStateEvent(eventPayload) {
  try {
    if (chrome.tabs?.query) {
      chrome.tabs.query({}, tabs => {
        if (!Array.isArray(tabs)) return;
        for (const t of tabs) {
          if (t?.id && t.url && (t.url.includes('vercel.app') || t.url.includes('github.io') || t.url.includes('localhost') || t.url.includes('127.0.0.1') || t.url.startsWith('chrome-extension://'))) {
            chrome.tabs.sendMessage(t.id, eventPayload).catch(() => {});
          }
        }
      });
    }
  } catch (_) {}
  try {
    chrome.runtime.sendMessage(eventPayload).catch(() => {});
  } catch (_) {}
  try {
    sendWorkerTelemetry(true).catch(() => {});
  } catch (_) {}
}

function clearReloginStateOnAccount(acc, now = Date.now()) {
  if (!acc || typeof acc !== 'object') return false;
  const wasFlagged = Boolean(acc.reloginRequired || acc.accountGroup === RELOGIN_ACCOUNT_GROUP);
  if (!wasFlagged) return false;
  const prevGroup = (acc.previousReloginGroup && acc.previousReloginGroup !== RELOGIN_ACCOUNT_GROUP && acc.previousReloginGroup !== 'Acc nuôi')
    ? acc.previousReloginGroup
    : '';
  if (!isAccountRateLimitActive(acc, now) && acc.accountGroup === RELOGIN_ACCOUNT_GROUP) {
    acc.accountGroup = prevGroup;
    // Giữ nguyên accountGroupUpdatedAt gốc (không gán reloginFlaggedAt/now để tránh nhóm cũ thắng phân nhóm mới)
  }
  acc.reloginRequired = false;
  acc.reloginResolvedAt = now;
  delete acc.reloginFlaggedAt;
  delete acc.reloginReason;
  delete acc.previousReloginGroup;
  return true;
}

async function flagAccountNeedsRelogin(accountId, reason = '') {
  if (!accountId) return null;
  const { accounts = [], accountGroupsList = [] } = await chrome.storage.local.get(['accounts', 'accountGroupsList']);
  const accList = Array.isArray(accounts) ? [...accounts] : [];
  let accIdx = accList.findIndex(a => a && a.id === accountId);
  if (accIdx === -1) {
    const strId = String(accountId).trim();
    accIdx = accList.findIndex(a => a && (String(a.fbId || '') === strId || String(a.pageId || '') === strId));
  }
  if (accIdx === -1) return null;

  const now = Date.now();
  const targetIndices = new Set([accIdx]);
  const primaryAcc = accList[accIdx];
  if (primaryAcc?.type === 'fanpage' && primaryAcc.parentAccountId) {
    const parentIdx = accList.findIndex(a => a && a.id === primaryAcc.parentAccountId);
    if (parentIdx !== -1) targetIndices.add(parentIdx);
  }

  const flaggedNames = [];
  for (const idx of targetIndices) {
    const acc = { ...accList[idx] };
    if (isAccountRateLimitActive(acc, now)) {
      acc.reloginRequired = true;
      acc.reloginFlaggedAt = now;
      acc.reloginReason = String(reason || 'Tài khoản Facebook hết phiên đăng nhập').slice(0, 300);
      delete acc.reloginResolvedAt;
      accList[idx] = acc;
      continue;
    }
    if (acc.accountGroup !== RELOGIN_ACCOUNT_GROUP && acc.accountGroup !== 'Acc nuôi') {
      acc.previousReloginGroup = acc.accountGroup || '';
    }
    acc.accountGroup = RELOGIN_ACCOUNT_GROUP;
    acc.reloginRequired = true;
    acc.reloginFlaggedAt = now;
    acc.reloginReason = String(reason || 'Tài khoản Facebook hết phiên đăng nhập').slice(0, 300);
    delete acc.reloginResolvedAt;
    accList[idx] = acc;
    if (acc.name) flaggedNames.push(acc.name);
  }

  await chrome.storage.local.set({ accounts: accList });

  const cleanGroups = Array.isArray(accountGroupsList) ? [...accountGroupsList] : [];
  if (!cleanGroups.includes(RELOGIN_ACCOUNT_GROUP)) {
    cleanGroups.push(RELOGIN_ACCOUNT_GROUP);
    await chrome.storage.local.set({ accountGroupsList: cleanGroups });
  }

  const updatedPrimary = accList[accIdx];
  const displayName = updatedPrimary?.name || flaggedNames[0] || String(accountId);
  broadcastWarmupLog(`🔑 Tài khoản "${displayName}" bị hết phiên đăng nhập! Đã tự động chuyển vào nhóm "${RELOGIN_ACCOUNT_GROUP}" để kiểm tra & đăng nhập lại.`, '🔑');

  const eventPayload = {
    type: 'ACCOUNT_RELOGIN_REQUIRED',
    accountId: updatedPrimary?.id || accountId,
    accountName: displayName,
    reason: updatedPrimary?.reloginReason || reason || '',
    account: updatedPrimary,
    accounts: accList,
    accountGroupsList: cleanGroups
  };

  broadcastWorkerAccountStateEvent(eventPayload);
  await persistRateLimitAccountsToCloud(accList, cleanGroups);
  return updatedPrimary;
}

// ── Chotcare Unread Scanner & Zalo Bot Engine (tích hợp RIN-CARE 0.3.1) ──────
const CHOTCARE_LOGIN_URL = 'https://care.chotnhanh.vn/login';
const CHOTCARE_HOME_URL = 'https://care.chotnhanh.vn/homechat';
const CHOTCARE_WATCHDOG_ALARM = 'chotcare-watchdog';
let chotcareOps = Promise.resolve();
let chotcarePairController = null;

function serialChotcare(fn) {
  const p = chotcareOps.catch(() => {}).then(fn);
  chotcareOps = p;
  return p;
}

async function appendChotcareLog(status, text) {
  const { chotcareLogs = [] } = await chrome.storage.local.get('chotcareLogs').catch(() => ({}));
  const next = [{ time: new Date().toLocaleString('vi-VN'), status, text: String(text || '').slice(0, 2000) }, ...(Array.isArray(chotcareLogs) ? chotcareLogs : [])].slice(0, 100);
  await chrome.storage.local.set({ chotcareLogs: next }).catch(() => {});
}

async function resolveChotcareBotCredentials() {
  const st = await chrome.storage.local.get(['chotcareToken', 'chotcareChatId', 'rinZalo']).catch(() => ({}));
  const ownToken = String(st?.chotcareToken || '').trim();
  const ownChat = String(st?.chotcareChatId || '').trim();
  if (ownToken && ownChat) {
    return { token: ownToken, chatId: ownChat, source: 'dedicated' };
  }
  const sharedToken = String(st?.rinZalo?.token || '').trim();
  const sharedChat = String(st?.rinZalo?.chat || '').trim();
  if (sharedToken && sharedChat) {
    return { token: sharedToken, chatId: sharedChat, source: 'shared' };
  }
  return { token: ownToken || sharedToken || '', chatId: ownChat || sharedChat || '', source: 'none' };
}

async function validChotcareTab(id) {
  try {
    if (!Number.isInteger(id)) return null;
    const t = await chrome.tabs.get(id);
    return t?.url?.startsWith('https://care.chotnhanh.vn/') ? t : null;
  } catch (_) {
    return null;
  }
}

async function ensureChotcareTabs(focusWork = false) {
  const c = await chrome.storage.local.get(['chotcareMonitorTabId', 'chotcareWorkTabId']).catch(() => ({}));
  let monitor = await validChotcareTab(c.chotcareMonitorTabId);
  let work = await validChotcareTab(c.chotcareWorkTabId);
  if (!monitor) {
    monitor = await chrome.tabs.create({ url: CHOTCARE_HOME_URL, active: false });
    if (monitor?.id) await chrome.storage.local.set({ chotcareMonitorTabId: monitor.id }).catch(() => {});
  }
  if (monitor?.id) {
    await chrome.tabs.update(monitor.id, { autoDiscardable: false }).catch(() => {});
  }
  if (focusWork) {
    if (!work || (monitor && work.id === monitor.id)) {
      work = await chrome.tabs.create({ url: CHOTCARE_HOME_URL, active: true });
      if (work?.id) await chrome.storage.local.set({ chotcareWorkTabId: work.id }).catch(() => {});
    } else if (work?.id) {
      await chrome.tabs.update(work.id, { active: true }).catch(() => {});
    }
  }
  if (monitor?.discarded && monitor?.id) {
    await chrome.tabs.reload?.(monitor.id)?.catch?.(() => {});
  }
  return monitor;
}

async function sendChotcareZaloMessage(text) {
  const { token, chatId } = await resolveChotcareBotCredentials();
  if (!token || !chatId) throw new Error('Chưa nhập Bot Token và Chat ID (hoặc chưa cấu hình Zalo Bot trong Cài đặt).');
  let r;
  try {
    r = await fetch('https://bot-api.zaloplatforms.com/bot' + encodeURIComponent(token) + '/sendMessage', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, text: String(text || '').slice(0, 2000) }),
      signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(15000) : undefined
    });
  } catch (_) {
    throw new Error('Không kết nối được Zalo hoặc hết thời gian chờ.');
  }
  let data;
  try {
    data = await r.json();
  } catch (_) {
    throw new Error('Zalo trả dữ liệu không hợp lệ.');
  }
  if (!r.ok || data?.ok !== true) {
    throw new Error('Zalo từ chối (HTTP ' + r.status + '). Kiểm tra token, Chat ID và hạn mức bot.');
  }
}

async function flushChotcareOutbox() {
  const st = await chrome.storage.local.get(['chotcareEnabled', 'chotcareOutbox']).catch(() => ({}));
  const outbox = Array.isArray(st?.chotcareOutbox) ? [...st.chotcareOutbox] : [];
  if (!st?.chotcareEnabled || !outbox.length) return;
  const creds = await resolveChotcareBotCredentials();
  if (!creds.token || !creds.chatId) return;
  const item = outbox[0];
  if (item.nextTry && item.nextTry > Date.now()) return;
  try {
    await sendChotcareZaloMessage(item.text);
    outbox.shift();
    await chrome.storage.local.set({ chotcareOutbox: outbox, chotcareLastSend: Date.now() }).catch(() => {});
    await appendChotcareLog('Đã gửi', item.text);
  } catch (e) {
    item.attempt = (item.attempt || 0) + 1;
    item.nextTry = Date.now() + Math.min(300000, 30000 * item.attempt);
    await chrome.storage.local.set({ chotcareOutbox: outbox }).catch(() => {});
    await appendChotcareLog('Chờ gửi lại', e?.message || String(e));
  }
}

async function pairChotcareZaloChatId(token, challengeCode) {
  const cleanToken = String(token || '').trim();
  const code = String(challengeCode || '').trim();
  if (!cleanToken) throw new Error('Hãy nhập Bot Token trước.');
  if (!code) throw new Error('Thiếu mã xác nhận.');

  if (chotcarePairController) {
    try { chotcarePairController.abort(); } catch (_) {}
  }
  chotcarePairController = new AbortController();
  const signal = chotcarePairController.signal;
  const deadline = Date.now() + 120000;

  try {
    while (Date.now() < deadline) {
      if (signal.aborted) return { ok: false, error: 'Đã dừng chờ lấy Chat ID.' };
      let r;
      let data;
      try {
        const timeoutSec = Math.min(20, Math.max(1, Math.floor((deadline - Date.now()) / 1000)));
        const fetchSignal = (typeof AbortSignal !== 'undefined' && AbortSignal.any && AbortSignal.timeout)
          ? AbortSignal.any([signal, AbortSignal.timeout(25000)])
          : signal;
        r = await fetch('https://bot-api.zaloplatforms.com/bot' + encodeURIComponent(cleanToken) + '/getUpdates', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ timeout: timeoutSec }),
          signal: fetchSignal
        });
        data = await r.json();
      } catch (e) {
        if (signal.aborted) return { ok: false, error: 'Đã dừng chờ lấy Chat ID.' };
        if (e?.name === 'TimeoutError') continue;
        throw new Error('Không kết nối được Zalo hoặc phản hồi không hợp lệ. Kiểm tra mạng rồi thử lại.');
      }

      if (!r.ok || data?.ok !== true) {
        if (r.status === 401 || r.status === 403) throw new Error('Token không hợp lệ hoặc không có quyền.');
        if (r.status === 409) throw new Error('Bot có webhook hoặc ứng dụng khác đang lấy tin (HTTP 409).');
        throw new Error('Zalo chưa cho lấy mã (HTTP ' + r.status + ').');
      }

      const events = Array.isArray(data.result) ? data.result : [data.result];
      const msg = events
        .map(e => e?.message)
        .find(m => m?.text?.trim() === code && m.chat?.chat_type === 'PRIVATE' && m.chat?.id && m.from?.is_bot !== true);
      if (msg) {
        const chatId = String(msg.chat.id);
        await chrome.storage.local.set({ chotcareToken: cleanToken, chotcareChatId: chatId }).catch(() => {});
        return { ok: true, chatId, displayName: msg.from?.display_name || 'Zalo cá nhân' };
      }

      await new Promise((resolve) => {
        const t = setTimeout(resolve, 500);
        signal.addEventListener('abort', () => { clearTimeout(t); resolve(); }, { once: true });
      });
    }
    return { ok: false, error: 'Hết thời gian chờ (2 phút). Bấm Tự động lấy Chat ID rồi gửi lại mã cho Bot.' };
  } finally {
    if (chotcarePairController?.signal === signal) {
      chotcarePairController = null;
    }
  }
}

async function getChotcareStateSnapshot() {
  const c = await chrome.storage.local.get([
    'chotcareEnabled',
    'chotcareScanStatus',
    'chotcareHeartbeat',
    'chotcareMonitorTabId',
    'chotcareWorkTabId',
    'chotcareOutbox',
    'chotcareLogs',
    'chotcareAlerts',
    'chotcareToken',
    'chotcareChatId',
    'rinZalo'
  ]).catch(() => ({}));
  return {
    ok: true,
    enabled: Boolean(c.chotcareEnabled),
    scanStatus: c.chotcareScanStatus || '',
    heartbeat: c.chotcareHeartbeat || 0,
    monitorTabId: c.chotcareMonitorTabId || null,
    workTabId: c.chotcareWorkTabId || null,
    outbox: Array.isArray(c.chotcareOutbox) ? c.chotcareOutbox : [],
    logs: Array.isArray(c.chotcareLogs) ? c.chotcareLogs : [],
    alerts: Array.isArray(c.chotcareAlerts) ? c.chotcareAlerts : [],
    token: c.chotcareToken || '',
    chatId: c.chotcareChatId || '',
    sharedZaloConfigured: Boolean(c.rinZalo?.token && c.rinZalo?.chat)
  };
}

// ── Global alarm: tick all running campaigns ──────────────────────────────────
chrome.alarms.onAlarm.addListener(async a => {
  if (a.name === CHOTCARE_WATCHDOG_ALARM) {
    await serialChotcare(async () => {
      if (!(await isCurrentLicenseAdmin())) return;
      const c = await chrome.storage.local.get(['chotcareEnabled', 'chotcareHeartbeat']).catch(() => ({}));
      if (!c?.chotcareEnabled) return;
      await ensureChotcareTabs(false);
      if (c.chotcareHeartbeat && Date.now() - c.chotcareHeartbeat > 120000) {
        await chrome.storage.local.set({
          chotcareScanStatus: 'Tab quét phản hồi chậm. Kiểm tra đăng nhập Chốt Care, mạng hoặc chế độ tiết kiệm bộ nhớ.'
        }).catch(() => {});
      }
      await flushChotcareOutbox();
    }).catch(() => {});
    return;
  }

  if (a.name === FB_NOTIFY_AUTO_SCAN_ALARM) {
    await runAutoFbNotificationScanIfIdle({ trigger: 'alarm' }).catch(() => {});
    return;
  }

  if (a.name === 'auto_cookie_sync') {
    autoSyncFacebookCookies().catch(() => {});
    checkCurrentLicense(true).catch(() => {});
    autoReleaseRateLimitAccountsInStorage().catch(() => {});
    if (!isWebEmbeddedWorker) {
      runAutoFbNotificationScanIfIdle({ trigger: 'periodic_retry' }).catch(() => {});
    }
    return;
  }

  if (a.name === SCHEDULE_SWEEP_ALARM) {
    await processDueScheduleJobs().catch(() => {});
    return;
  }

  if (a.name.startsWith(SCHEDULE_ALARM_PREFIX)) {
    const jobId = a.name.slice(SCHEDULE_ALARM_PREFIX.length);
    await processDueScheduleJobs(jobId).catch(() => {});
    return;
  }

  if (a.name === 'rinRetry') {
    lockedMaps(flushMapsQueue);
    return;
  }

  if (a.name.startsWith('dispatch_guard_')) {
    const accountId = a.name.replace('dispatch_guard_', '');
    const campaigns = await readCampaigns();
    const tabId = campaigns?.[accountId]?.active?.tabId;
    if (tabId) {
      locked(accountId, () => ensureActiveTabDispatched(accountId, tabId, { trigger: 'dispatch_guard' }));
    }
    return;
  }

  if (a.name.startsWith('tick_')) {
    const accountId = a.name.replace('tick_', '');
    locked(accountId, () => tick(accountId));
    return;
  }

  if (a.name === 'queue') {
    let campaigns = await readCampaigns();
    const now = Date.now();
    let recoveredAny = false;

    for (const [accountId, c] of Object.entries(campaigns)) {
      if (c?.state === 'running' && c.active) {
        if ((now - (c.active.since || 0)) > ACTIVE_JOB_TIMEOUT_MS) {
          if (await recoverStaleActiveCampaign(accountId, c.active.token)) {
            recoveredAny = true;
          }
        } else if (c.active.tabId && !c.active.postClicked && (now - (c.active.since || 0)) > 15000) {
          locked(accountId, () => ensureActiveTabDispatched(accountId, c.active.tabId, { trigger: 'queue_watchdog' })).catch(() => {});
        }
      }
    }

    if (recoveredAny) {
      campaigns = await readCampaigns();
    }

    let hasRunning = false;
    let anyRunningOrWaiting = false;
    const waitingCandidates = [];

    for (const [accountId, c] of Object.entries(campaigns)) {
      if (c.state === 'running') {
        hasRunning = true;
        anyRunningOrWaiting = true;
        if (!c.active && (!c.nextAt || c.nextAt <= now)) {
          locked(accountId, () => tick(accountId));
        } else if (!c.active && c.nextAt && c.nextAt > now) {
          try { chrome.alarms.create('tick_' + accountId, { when: c.nextAt }); } catch (_) {}
        }
      } else if (c.state === 'waiting') {
        anyRunningOrWaiting = true;
        if (c.index < c.jobs.length) {
          waitingCandidates.push(accountId);
        }
      }
    }

    // Safety net: Nếu không có tài khoản nào đang chạy (do crash hoặc lỗi trước đó), nhưng còn tài khoản đang chờ
    // -> Tự động đánh thức tài khoản đang chờ tiếp theo
    if (!hasRunning && waitingCandidates.length > 0) {
      const coord = await readCoordinator();
      let targetToWake = waitingCandidates[0];
      if (coord && coord.order) {
        const orderCand = coord.order.find(id => waitingCandidates.includes(id));
        if (orderCand) targetToWake = orderCand;
      }
      const campToWake = campaigns[targetToWake];
      if (campToWake) {
        campToWake.state = 'running';
        campToWake.active = null;
        campToWake.nextAt = Date.now() + 1000;
        campToWake.breakNote = 'Đang tiếp tục đến lượt đăng...';
        if (coord) {
          if (coord.mode === 'round_robin') coord.currentTurn = Math.max(0, coord.order.indexOf(targetToWake));
          if (coord.mode === 'sequential') coord.currentIndex = Math.max(0, coord.order.indexOf(targetToWake));
          await saveCoordinator(coord);
        }
        await saveCampaigns(campaigns);
        await scheduleAccountTick(targetToWake, campToWake.nextAt);
        hasRunning = true;
      }
    }

    updateKeepAwake(anyRunningOrWaiting);
    if (!anyRunningOrWaiting) {
      await maybeStopGlobalAlarm();
    }
  }
});

async function maybeStopGlobalAlarm() {
  const campaigns = await readCampaigns();
  const anyActive = Object.values(campaigns).some(c => c.state === 'running' || c.state === 'waiting');
  if (!anyActive) {
    try { await chrome.alarms.clear('queue'); } catch (_) {}
    const allAlarms = (await chrome.alarms.getAll?.().catch(() => [])) || [];
    for (const al of allAlarms) {
      if (al.name?.startsWith('tick_')) {
        try { await chrome.alarms.clear(al.name); } catch (_) {}
      }
    }
    await chrome.storage.local.remove('coordinator');
    if (campaignProxyInUse) {
      await clearExtensionProxy().catch(() => {});
    }
    updateKeepAwake(false);
  }
}

// ── Keep-Alive Port Connection từ panel.html (Giữ tiến trình Service Worker luôn chạy) ──
if (chrome.runtime?.onConnect?.addListener) {
  chrome.runtime.onConnect.addListener(port => {
    if (port.name === 'keepAliveWorker') {
      port.onMessage.addListener(msg => {
        if (msg?.type === 'PING') {
          try { port.postMessage({ type: 'PONG' }); } catch (_) {}
        }
      });
    }
  });
}

// ── Tab events ────────────────────────────────────────────────────────────────
chrome.tabs.onUpdated.addListener((id, change, tab) => {
  if (change.status === 'complete') {
    if (tab?.url && (tab.url.includes('facebook.com') || tab.url.includes('fb.com'))) {
      triggerDebouncedCookieSync(null, 1000);
    }
  }
  if (change.status !== 'complete') return;
  readCampaigns().then(campaigns => {
    for (const [accountId, c] of Object.entries(campaigns)) {
      if (c?.state === 'running' && c?.active?.tabId === id) {
        locked(accountId, () => ensureActiveTabDispatched(accountId, id, { trigger: 'onUpdated' }));
      }
    }
  });
});

chrome.tabs.onRemoved.addListener(id => {
  if (closingTabIds.has(id)) return;
  readCampaigns().then(campaigns => {
    if (closingTabIds.has(id)) return;
    for (const [accountId, c] of Object.entries(campaigns)) {
      if (c?.state === 'running' && c.active?.tabId === id) {
        locked(accountId, () => failOrSkipTurnOnError(accountId, {
          status: 'unknown',
          note: 'Tab Facebook bị đóng trước khi gửi bài.',
          expectedToken: c.active?.token || null,
          expectedTabId: id,
          breakNote: 'Tạm dừng do tab Facebook bị đóng trước khi gửi bài.',
          zaloNote: 'Tab Facebook bị đóng trước khi gửi bài. Chiến dịch đã tạm dừng.'
        })).catch(() => {});
      }
    }
  });
});

// ── On startup: pause all running campaigns & setup alarms ────────────────────
if (chrome.runtime?.onStartup?.addListener) {
  chrome.runtime.onStartup.addListener(() => {
    autoReleaseRateLimitAccountsInStorage().catch(() => {});
    try { chrome.alarms.create('rinRetry', { periodInMinutes: 1 }); } catch (_) {}
    readCampaigns().then(async campaigns => {
      let changed = false;
      for (const [id, c] of Object.entries(campaigns)) {
        if (c.state === 'running') {
          c.state = 'paused';
          if (c.active) c.jobs[c.index].status = 'unknown';
          c.active = null;
          changed = true;
        }
      }
      if (changed) await saveCampaigns(campaigns);
      try { await chrome.alarms.clear('queue'); } catch (_) {}
      await syncScheduleAlarms();
      await processDueScheduleJobs();
    }).catch(() => {
      syncScheduleAlarms().catch(() => {});
    });
    if (!isWebEmbeddedWorker) {
      syncFbNotifyAutoScanAlarm().catch(() => {});
      triggerWorkerTelemetryDebounced(2500);
      serialChotcare(async () => {
        const c = await chrome.storage.local.get('chotcareEnabled').catch(() => ({}));
        if (c?.chotcareEnabled) {
          try { chrome.alarms.create(CHOTCARE_WATCHDOG_ALARM, { periodInMinutes: 0.5 }); } catch (_) {}
          await ensureChotcareTabs(false);
        }
      }).catch(() => {});
    }
  });
}

async function executeStartAllCampaign(raw, { preserveDraft = false } = {}) {
  const accounts = await readAccounts();
  if (!accounts.length) throw new Error('Chưa có tài khoản nào. Hãy thêm tài khoản trước.');

  const allPosts = (raw.posts && Array.isArray(raw.posts) && raw.posts.length > 0)
    ? raw.posts
    : [{ id: 1, text: raw.text, picture: raw.picture }];

  const anyHasText = allPosts.some(p => p?.text?.trim()) || raw.text?.trim();
  if (!anyHasText) throw new Error('Hãy nhập nội dung bài viết.');
  const gapMin = Number(raw.gapMin ?? raw.gap ?? 180);
  if (!Number.isFinite(gapMin) || gapMin < 60) throw new Error('Khoảng cách tối thiểu 60 giây.');
  const gapMax = Number(raw.gapMax ?? gapMin);
  if (!Number.isFinite(gapMax) || gapMax < gapMin) throw new Error('Khoảng cách tối đa phải lớn hơn hoặc bằng khoảng cách tối thiểu.');
  if (!['preview', 'auto'].includes(raw.mode)) throw new Error('Chế độ không hợp lệ.');
  const breakAfter = raw.breakAfter ? Math.max(1, Number(raw.breakAfter)) : 5;
  const breakMinutes = raw.breakMinutes ? Math.max(1, Number(raw.breakMinutes)) : 10;
  const maxPosts = raw.maxPosts ? Math.max(0, Number(raw.maxPosts)) : 0;
  const enableDailyLimit = raw.enableDailyLimit !== undefined ? !!raw.enableDailyLimit : true;
  const dailyLimit = raw.dailyLimit ? Math.max(1, Number(raw.dailyLimit)) : 20;
  const accountDailyLimits = normalizeAccountDailyLimits(raw.accountDailyLimits);
  const randomTag = raw.randomTag !== undefined ? !!raw.randomTag : true;
  const humanBehavior = raw.humanBehavior !== undefined ? !!raw.humanBehavior : true;
  const enableBreak = raw.enableBreak !== undefined ? !!raw.enableBreak : true;
  const autoSkipOnError = raw.autoSkipOnError !== undefined ? !!raw.autoSkipOnError : true;
  const autoRemoveFailedGroup = raw.autoRemoveFailedGroup !== undefined ? !!raw.autoRemoveFailedGroup : true;
  const autoJoinGroup = !!raw.autoJoinGroup;
  const autoJoinGroupRate = normalizeAutoJoinGroupRate(raw.autoJoinGroupRate, 30);
  const accountOrder = ['round_robin', 'sequential', 'parallel'].includes(raw.accountOrder) ? raw.accountOrder : 'sequential';
  const splitSharedGroups = !!raw.splitSharedGroups;

  const d = {
    ...raw,
    gap: gapMin,
    gapMin,
    gapMax,
    accountOrder,
    splitSharedGroups,
    randomTag,
    humanBehavior,
    autoSkipOnError,
    autoRemoveFailedGroup,
    autoJoinGroup,
    autoJoinGroupRate,
    enableBreak,
    breakAfter,
    breakMinutes,
    maxPosts,
    enableDailyLimit,
    dailyLimit,
    accountDailyLimits
  };
  if (!Number.isFinite(d.at)) throw new Error('Thời gian không hợp lệ.');

  for (const a of accounts) {
    try { await chrome.alarms.clear('tick_' + a.id); } catch (_) {}
  }

  let candidateAccounts = accounts;
  if (Array.isArray(d.targetAccountIds) && d.targetAccountIds.length > 0) {
    candidateAccounts = accounts.filter(a => d.targetAccountIds.includes(a.id));
  } else if (d.groupSourceMode === 'categories') {
    candidateAccounts = accounts.filter(a => !!(d.accountGroups && d.accountGroups[a.id]?.trim()));
  } else if (Array.isArray(d.sharedSelectedAccounts) && d.sharedSelectedAccounts.length > 0) {
    candidateAccounts = accounts.filter(a => d.sharedSelectedAccounts.includes(a.id));
  }

  let sharedUrls = [];
  if (d.groupSourceMode !== 'categories' && d.links?.trim()) {
    try { sharedUrls = groups(d.links); } catch (e) {
      const anyNeedsShared = candidateAccounts.some(a => !a.groups?.trim() && !d.slotAccountGroups?.[a.id]?.trim());
      if (anyNeedsShared) throw e;
    }
  }

  const sharedAccs = (d.groupSourceMode === 'categories')
    ? []
    : candidateAccounts.filter(a => !a.groups?.trim() && !d.slotAccountGroups?.[a.id]?.trim());

  const targets = [];
  const skippedDueToLimit = [];
  for (const acc of candidateAccounts) {
    let urls = [];

    if (d.slotAccountGroups && typeof d.slotAccountGroups === 'object' && d.slotAccountGroups[acc.id]?.trim()) {
      try {
        urls = groups(d.slotAccountGroups[acc.id]);
      } catch (e) {
        throw new Error(`Tài khoản "${acc.name}": ${e.message}`);
      }
    } else if (d.groupSourceMode === 'categories') {
      if (d.accountGroups && d.accountGroups[acc.id]?.trim()) {
        try {
          urls = groups(d.accountGroups[acc.id]);
        } catch (e) {
          throw new Error(`Tài khoản "${acc.name}": ${e.message}`);
        }
      }
    } else {
      if (acc.groups?.trim()) {
        try {
          urls = groups(acc.groups);
        } catch (e) {
          throw new Error(`Tài khoản "${acc.name}": ${e.message}`);
        }
      } else if (sharedUrls.length > 0) {
        if (splitSharedGroups && sharedAccs.length > 0) {
          const sharedIdx = sharedAccs.findIndex(a => a.id === acc.id);
          if (sharedIdx >= 0) {
            urls = sharedUrls.filter((_, i) => i % sharedAccs.length === sharedIdx);
          }
        } else {
          urls = [...sharedUrls];
        }
      }
    }

    if (urls.length > 0) {
      if (d.enableDailyLimit !== false) {
        const todayCount = await getDailyCount(acc.id);
        const accountDailyLimit = getAccountDailyLimit(acc, d.dailyLimit, d.accountDailyLimits);
        if (todayCount >= accountDailyLimit) {
          skippedDueToLimit.push({ acc, todayCount, limit: accountDailyLimit });
          continue;
        }
        const remaining = accountDailyLimit - todayCount;
        if (urls.length > remaining) {
          urls = urls.slice(0, remaining);
        }
      }

      if (d.maxPosts > 0 && urls.length > d.maxPosts) {
        urls = urls.slice(0, d.maxPosts);
      }

      if (urls.length > 0) {
        targets.push({ acc, urls });
      }
    }
  }

  if (!targets.length) {
    if (skippedDueToLimit.length > 0) {
      throw new Error(`Tất cả ${skippedDueToLimit.length} tài khoản / Fanpage đã chọn đều đã đạt giới hạn đăng bài group hôm nay (Fanpage tối đa 5 bài/ngày, Nick cá nhân tối đa ${d.dailyLimit} bài/ngày). Hệ thống sẽ mở lại vào ngày mai.`);
    }
    throw new Error('Không có tài khoản nào có nhóm để đăng. Vui lòng chọn danh mục nhóm hoặc nhập link nhóm.');
  }

  const campaignPictures = {};
  if (Array.isArray(allPosts)) {
    allPosts.forEach((p, pI) => {
      if (p?.picture?.data && (!p.background || p.background === 'none')) {
        campaignPictures[pI] = p.picture;
        const slotIdx = Number.isFinite(Number(p.idx))
          ? Number(p.idx)
          : (Number.isFinite(Number(p.id)) && Number(p.id) >= 1 ? Number(p.id) - 1 : pI);
        campaignPictures[slotIdx] = p.picture;
      }
    });
  }
  if (raw.picture?.data && !campaignPictures[0] && (!raw.background || raw.background === 'none')) {
    campaignPictures[0] = raw.picture;
  }
  await chrome.storage.local.set({ campaignPictures });

  const newCampaigns = {};
  for (let idx = 0; idx < targets.length; idx++) {
    const { acc } = targets[idx];
    const { urls } = targets[idx];

    let initState = 'running';
    let initNextAt = d.at;
    if (accountOrder === 'round_robin' || accountOrder === 'sequential') {
      initState = idx === 0 ? 'running' : 'waiting';
      initNextAt = idx === 0 ? d.at : 0;
    }

    const resolvedPost = resolveAssignedPostForAccount(allPosts, d.accountPostMap, acc.id, {
      text: d.text,
      picture: d.picture,
      background: d.background,
      postLinkMode: d.postLinkMode ?? raw.postLinkMode
    });
    const postIdx = resolvedPost.effectivePostIdx;
    const { postText, postBg, postPic, postLinkMode } = resolvedPost;
    if (postPic?.data && !campaignPictures[postIdx]) {
      campaignPictures[postIdx] = postPic;
      await chrome.storage.local.set({ campaignPictures });
    }

    if (!postText?.trim()) {
      throw new Error(`Tài khoản "${acc.name}" được gán Bài ${postIdx + 1} nhưng bài này chưa có nội dung.`);
    }
    if (postText.length > 20000) {
      throw new Error(`Nội dung Bài ${postIdx + 1} (gán cho "${acc.name}") vượt quá 20.000 ký tự.`);
    }
    const postViolations = findBannedWords(postText);
    if (postViolations.length > 0) {
      const uniqueBanned = [...new Set(postViolations.map(b => b.word))];
      throw new Error(`Nội dung Bài ${postIdx + 1} (gán cho "${acc.name}") chứa từ cấm vi phạm chính sách: ${uniqueBanned.join(', ')}.`);
    }

    newCampaigns[acc.id] = {
      id: crypto.randomUUID(),
      accountId: acc.id,
      accountName: acc.name,
      text: postText,
      picture: postPic?.name ? { name: postPic.name, type: postPic.type } : null,
      background: postBg,
      postLinkMode,
      postIndex: postIdx,
      postTitle: `Bài ${postIdx + 1}`,
      mode: d.mode,
      gap: d.gap,
      gapMin: d.gapMin,
      gapMax: d.gapMax,
      accountOrder,
      randomTag: d.randomTag,
      humanBehavior: d.humanBehavior,
      autoSkipOnError: d.autoSkipOnError,
      autoRemoveFailedGroup: d.autoRemoveFailedGroup,
      autoJoinGroup: d.autoJoinGroup,
      autoJoinGroupRate: d.autoJoinGroupRate,
      autoJoinedCount: 0,
      enableBreak: d.enableBreak,
      breakAfter: d.breakAfter,
      breakMinutes: d.breakMinutes,
      maxPosts: d.maxPosts,
      enableDailyLimit: d.enableDailyLimit,
      dailyLimit: getAccountDailyLimit(acc, d.dailyLimit, d.accountDailyLimits),
      accountType: acc.type || 'personal',
      pageId: acc.pageId || null,
      postedCount: 0,
      breakNote: null,
      index: 0,
      state: initState,
      nextAt: initNextAt,
      active: null,
      jobs: urls.map(url => ({ url, status: 'queued' })),
    };
  }

  for (const item of skippedDueToLimit) {
    const resolvedSkipPost = resolveAssignedPostForAccount(allPosts, d.accountPostMap, item.acc.id, {
      text: d.text,
      picture: d.picture,
      background: d.background,
      postLinkMode: d.postLinkMode ?? raw.postLinkMode
    });
    const postIdx = resolvedSkipPost.effectivePostIdx;
    const { postText, postBg, postPic, postLinkMode } = resolvedSkipPost;

    newCampaigns[item.acc.id] = {
      id: crypto.randomUUID(),
      accountId: item.acc.id,
      accountName: item.acc.name,
      text: postText,
      picture: postPic?.name ? { name: postPic.name, type: postPic.type } : null,
      background: postBg,
      postLinkMode,
      postIndex: postIdx,
      postTitle: `Bài ${postIdx + 1}`,
      mode: d.mode,
      gap: d.gap,
      gapMin: d.gapMin,
      gapMax: d.gapMax,
      accountOrder,
      randomTag: d.randomTag,
      humanBehavior: d.humanBehavior,
      autoSkipOnError: d.autoSkipOnError,
      autoRemoveFailedGroup: d.autoRemoveFailedGroup,
      autoJoinGroup: d.autoJoinGroup,
      autoJoinGroupRate: d.autoJoinGroupRate,
      autoJoinedCount: 0,
      enableBreak: d.enableBreak,
      breakAfter: d.breakAfter,
      breakMinutes: d.breakMinutes,
      maxPosts: d.maxPosts,
      enableDailyLimit: d.enableDailyLimit,
      dailyLimit: getAccountDailyLimit(item.acc, d.dailyLimit, d.accountDailyLimits),
      accountType: item.acc.type || 'personal',
      pageId: item.acc.pageId || null,
      postedCount: 0,
      breakNote: `🛑 Đã đăng ${item.todayCount}/${item.limit} bài hôm nay (Đạt giới hạn ngày). Tự động bỏ qua đợt này.`,
      index: 0,
      state: 'done',
      nextAt: 0,
      active: null,
      jobs: [],
    };
  }

  if (accountOrder === 'round_robin') {
    await saveCoordinator({
      mode: 'round_robin',
      order: targets.map(t => t.acc.id),
      currentTurn: 0,
    });
  } else if (accountOrder === 'sequential') {
    await saveCoordinator({
      mode: 'sequential',
      order: targets.map(t => t.acc.id),
      currentIndex: 0,
    });
  } else {
    await chrome.storage.local.remove('coordinator');
  }

  if (!preserveDraft) {
    await chrome.storage.local.set({ draft: d });
  }
  await saveCampaigns(newCampaigns);
  await chrome.alarms.create('queue', { periodInMinutes: 0.5 });

  if (accountOrder === 'parallel') {
    let delay = 0;
    for (const t of targets) {
      await scheduleAccountTick(t.acc.id, Date.now() + delay);
      delay += 3000;
    }
  } else {
    const firstId = targets[0].acc.id;
    const targetTime = Math.max(Date.now(), d.at);
    await scheduleAccountTick(firstId, targetTime);
  }
  return { ok: true };
}

async function waitForTabLoadComplete(tabId, timeoutMs = 20000) {
  if (!tabId) return false;
  const current = await chrome.tabs.get(tabId).catch(() => null);
  if (!current) return false;
  if (current.status === 'complete') return true;

  return await new Promise((resolve) => {
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      chrome.tabs.onUpdated.removeListener(handler);
      clearTimeout(timer);
      resolve(ok);
    };
    const handler = (id, change) => {
      if (id === tabId && change.status === 'complete') finish(true);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    chrome.tabs.onUpdated.addListener(handler);
    chrome.tabs.get(tabId).then(t => {
      if (t?.status === 'complete') finish(true);
    }).catch(() => finish(false));
  });
}

async function inspectTabFacebookAuthState(tabId) {
  if (!tabId || typeof chrome.scripting?.executeScript !== 'function') {
    return {
      url: '',
      hasPasswordInput: false,
      hasEmailInput: false,
      hasTwoFactorInput: false,
      hasSwitchAccountBtn: false,
      hasContinueBtn: false,
      hasSavedProfile: false,
      isLoggedOut: false
    };
  }
  return await chrome.scripting.executeScript({
    target: { tabId },
    func: () => {
      const passInputEl = document.querySelector('#pass, input[name="pass"], input[type="password"], input[autocomplete="current-password"]');
      const emailInputEl = document.querySelector('#email, input[name="email"], input[type="email"], input[autocomplete*="username"], input[placeholder*="Email" i], input[placeholder*="di động" i], input[aria-label*="Email" i], input[aria-label*="di động" i]');
      const hasPasswordInput = Boolean(passInputEl);
      const hasEmailInput = Boolean(emailInputEl);
      const hasEmptyLoginInputs = Boolean(
        (passInputEl && !(passInputEl.value || '').trim()) ||
        (emailInputEl && !(emailInputEl.value || '').trim())
      );
      const hasTwoFactorInput = Boolean(
        document.querySelector('#approvals_code, input[name="approvals_code"], input[autocomplete="one-time-code"], input[placeholder*="mã" i], input[placeholder*="code" i], input[aria-label*="mã" i], input[aria-label*="code" i], input[data-testid*="code" i], input[data-testid*="2fa" i]') ||
        [...document.querySelectorAll('input[type="text"], input[type="number"], input[type="tel"], input:not([type])')].some(el => {
          const desc = `${el.name || ''} ${el.id || ''} ${el.placeholder || ''} ${el.getAttribute('aria-label') || ''}`.toLowerCase();
          return /code|approv|mã|xác thực|otp|totp|digit|chữ số/.test(desc);
        })
      );
      const allButtons = [...document.querySelectorAll('a, button, [role="button"]')];
      const hasSwitchAccountBtn = allButtons.some(el => {
        const t = (el.innerText || el.textContent || el.getAttribute('aria-label') || '').toLowerCase().trim();
        return (
          t.includes('tài khoản khác') ||
          t.includes('trang cá nhân khác') ||
          t.includes('another account') ||
          t.includes('another profile') ||
          t.includes('dùng tài khoản khác') ||
          t.includes('dùng trang cá nhân khác') ||
          t.includes('dùng trang khác') ||
          t.includes('switch account') ||
          t.includes('switch profile') ||
          t.includes('use another profile') ||
          t.includes('log into another') ||
          t.includes('akun lain') ||
          t.includes('profil lain') ||
          t.includes('otra cuenta') ||
          t.includes('otro perfil') ||
          t.includes('outra conta') ||
          t.includes('autre compte') ||
          t.includes('บัญชีอื่น')
        );
      });
      const hasContinueBtn = allButtons.some(el => {
        const t = (el.innerText || el.textContent || el.getAttribute('aria-label') || '').toLowerCase().trim();
        return /^(tiếp tục|continue|tiếp tục với tư cách|continue as|lanjutkan|continuar|continuer|ดำเนินการต่อ|繼續|继续)/i.test(t);
      });
      const hasCreateAccountBtn = allButtons.some(el => {
        const t = (el.innerText || el.textContent || el.getAttribute('aria-label') || '').toLowerCase().trim();
        return /^(tạo tài khoản mới|create new account|tạo tài khoản|sign up|buat akun baru|crear cuenta nueva|criar nova conta|créer nouveau compte|สมัครบัญชีใหม่|新建账户|建立新帳號)/i.test(t);
      });
      const pageText = (document.body ? document.body.innerText : '') || '';
      const hasLoggedOutBanner = /Khám phá những điều bạn yêu thích|Đăng nhập vào Facebook|Bạn chưa đăng nhập|Hãy đăng nhập để tiếp tục|Đăng nhập hoặc đăng ký|Log in or sign up|You must log in to continue|Log into Facebook|Connect with friends|Masuk ke Facebook|Inicia sesión en Facebook|Entre no Facebook|Connectez-vous à Facebook|เข้าสู่ระบบ Facebook|登录 Facebook|登入 Facebook/i.test(pageText);

      const hasSavedProfile = (hasContinueBtn || hasSwitchAccountBtn) && (hasCreateAccountBtn || hasLoggedOutBanner || !document.querySelector('[role="feed"]'));

      const isLoginUrl = /\/login|\/checkpoint|login\.php|\/auth/i.test(location.pathname || '') || location.href.includes('login_attempt');
      const isLoginSubmitting = Boolean(
        (hasPasswordInput || hasEmailInput) && (
          document.querySelector('[role="progressbar"], [aria-busy="true"], [aria-label*="Đang tải" i], [aria-label*="Loading" i]')
        )
      );

      const isLoggedOut = Boolean(
        isLoginUrl ||
        hasPasswordInput ||
        hasEmailInput ||
        hasTwoFactorInput ||
        hasSwitchAccountBtn ||
        hasSavedProfile ||
        hasLoggedOutBanner
      );

      return {
        url: location.href,
        hasPasswordInput,
        hasEmailInput,
        hasEmptyLoginInputs,
        hasTwoFactorInput,
        hasSwitchAccountBtn,
        hasContinueBtn,
        hasSavedProfile,
        isLoginSubmitting,
        isLoggedOut
      };
    }
  }).then(r => r?.[0]?.result || null).catch(() => null) || {
    url: '',
    hasPasswordInput: false,
    hasEmailInput: false,
    hasEmptyLoginInputs: false,
    hasTwoFactorInput: false,
    hasSwitchAccountBtn: false,
    hasContinueBtn: false,
    hasSavedProfile: false,
    isLoggedOut: false
  };
}

function broadcastLoginStep(step, message = null) {
  const payload = { type: 'LOGIN_STEP', step, message };
  try {
    chrome.runtime.sendMessage(payload).catch(() => {});
  } catch (_) {}
  try {
    if (chrome.tabs?.query) {
      chrome.tabs.query({}, (tabs) => {
        if (Array.isArray(tabs)) {
          for (const t of tabs) {
            if (t && t.id) chrome.tabs.sendMessage(t.id, payload).catch(() => {});
          }
        }
      });
    }
  } catch (_) {}
}

async function performFacebookLogin(m) {
  if (m?._holdsSessionLock) {
    return await performFacebookLoginInner(m);
  }
  return await withFacebookSessionLock(() => performFacebookLoginInner(m));
}

async function performFacebookLoginInner(m) {
  let tabId = null;
  let createdFreshTab = false;
  await abortAutoFbNotifyScanIfRunning('Đang đăng nhập tài khoản Facebook');
  fbLoginInProgressCount++;
  try {
    // Áp dụng proxy riêng nếu được cung cấp trong lệnh đăng nhập
    if (m.proxy) {
      await ensureAccountProxyReady(m.proxy, m.accountName || m.email || 'Tài khoản');
    } else if (m.proxy === '' || m.proxy === null) {
      await clearExtensionProxy();
    }

    broadcastLoginStep('step1');

    // Ghi nhận c_user hiện đang mở trên Chrome TRƯỚC khi xóa phiên VÀ xác định expectedTargetFbId (kể cả khi Chrome đang trống cookie)
    let preLoginCUser = String(m.preLoginCUser || '').trim();
    if (!preLoginCUser) {
      try {
        const preCks = await chrome.cookies.getAll({ domain: 'facebook.com' }).catch(() => []);
        preLoginCUser = String(preCks.find(c => c.name === 'c_user')?.value || '').trim();
      } catch (_) {}
    }
    let staleOtherAccountName = '';
    let staleOtherPreLoginCUser = '';
    let expectedTargetFbId = '';
    let preservedTargetDatr = '';
    let storedAccsForLogin = [];
    try {
      storedAccsForLogin = await readAccounts().catch(() => []);
      if (m.existingAccountId) {
        const targetExistingAcc = storedAccsForLogin.find(a => a && a.id === m.existingAccountId);
        const rawTargetFbId = targetExistingAcc
          ? (String(targetExistingAcc.fbId || '').trim() || ((targetExistingAcc.cookies || '').match(/(?:^|;\s*)c_user=(\d+)/)?.[1] || ''))
          : '';
        // Chỉ khóa theo expectedTargetFbId nếu UID đó không bị trùng sang tài khoản cá nhân khác (email khác)
        // Giúp tự chữa lành những nick từng bị lưu lệch fbId thay vì vòng lặp đăng nhập mãi
        const targetEmailNorm = String(targetExistingAcc?.email || m.email || '').trim().toLowerCase();
        const isDuplicateFbIdOnOtherEmail = Boolean(rawTargetFbId && storedAccsForLogin.some(other => {
          if (!other || other.type === 'fanpage' || other.id === m.existingAccountId) return false;
          const oFbId = String(other.fbId || '').trim() || ((other.cookies || '').match(/(?:^|;\s*)c_user=(\d+)/)?.[1] || '');
          if (oFbId !== rawTargetFbId) return false;
          const oEmail = String(other.email || '').trim().toLowerCase();
          return Boolean(targetEmailNorm && oEmail && oEmail !== targetEmailNorm);
        }));
        if (rawTargetFbId && !isDuplicateFbIdOnOtherEmail) {
          expectedTargetFbId = rawTargetFbId;
          const datrM = typeof targetExistingAcc?.cookies === 'string'
            ? targetExistingAcc.cookies.match(/(?:^|;\s*)datr=([^;\s]+)/)
            : null;
          if (datrM && datrM[1]) preservedTargetDatr = datrM[1].trim();
        }
      }
    } catch (_) {}
    if (preLoginCUser) {
      try {
        const storedAccs = storedAccsForLogin;
        const cleanReqEmail = String(m.email || '').trim().toLowerCase();
        if (m.existingAccountId) {
          const targetExistingAcc = storedAccs.find(a => a && a.id === m.existingAccountId);
          if (expectedTargetFbId && preLoginCUser !== expectedTargetFbId) {
            const ownerOfPre = storedAccs.find(a => {
              if (!a || a.type === 'fanpage' || a.id === m.existingAccountId) return false;
              const aFbId = String(a.fbId || '').trim() || ((a.cookies || '').match(/(?:^|;\s*)c_user=(\d+)/)?.[1] || '');
              return aFbId === preLoginCUser;
            });
            staleOtherPreLoginCUser = preLoginCUser;
            staleOtherAccountName = ownerOfPre?.name || preLoginCUser;
          } else {
            const otherAcc = storedAccs.find(a => {
              if (!a || a.type === 'fanpage' || a.id === m.existingAccountId) return false;
              const aFbId = String(a.fbId || '').trim() || ((a.cookies || '').match(/(?:^|;\s*)c_user=(\d+)/)?.[1] || '');
              if (aFbId !== preLoginCUser) return false;
              const aEmail = String(a.email || '').trim().toLowerCase();
              const targetEmail = String(targetExistingAcc?.email || cleanReqEmail || '').trim().toLowerCase();
              return !targetEmail || !aEmail || aEmail !== targetEmail;
            });
            if (otherAcc) {
              staleOtherPreLoginCUser = preLoginCUser;
              staleOtherAccountName = otherAcc.name || otherAcc.email || preLoginCUser;
            }
          }
        } else {
          const oldAcc = storedAccs.find(a => {
            if (!a || a.type === 'fanpage') return false;
            const aFbId = String(a.fbId || '').trim() || ((a.cookies || '').match(/(?:^|;\s*)c_user=(\d+)/)?.[1] || '');
            return aFbId === preLoginCUser;
          });
          if (oldAcc) {
            const oldEmail = String(oldAcc.email || '').trim().toLowerCase();
            const isLoggingIntoSameAccount = Boolean(
              (cleanReqEmail && cleanReqEmail === preLoginCUser) ||
              (cleanReqEmail && oldEmail && cleanReqEmail === oldEmail)
            );
            if (!isLoggingIntoSameAccount) {
              staleOtherPreLoginCUser = preLoginCUser;
              staleOtherAccountName = oldAcc.name || oldEmail || preLoginCUser;
            }
          }
        }
      } catch (_) {}
    }

    // Nếu truyền targetTabId hợp lệ, tái sử dụng tab đó để không mở dư nhiều tab
    if (m.targetTabId) {
      const targetTab = await chrome.tabs.get(m.targetTabId).catch(() => null);
      if (targetTab) {
        tabId = targetTab.id;
        await chrome.tabs.update(tabId, { url: 'about:blank', active: !m.isBackground }).catch(() => {});
      }
    }

    // ── 1. Xóa sạch session và cookies Facebook hiện có trên trình duyệt ─
    await clearAllFacebookSession();
    // Giữ lại cookie thiết bị datr gốc của chính nick đang đăng nhập lại (nếu duy nhất) để Facebook nhận diện trình duyệt quen, tránh ép QR/Checkpoint/đá phiên
    if (preservedTargetDatr) {
      await chrome.cookies.set({
        url: 'https://www.facebook.com/',
        domain: '.facebook.com',
        name: 'datr',
        value: preservedTargetDatr,
        path: '/',
        secure: true,
        httpOnly: true,
        sameSite: 'no_restriction',
        expirationDate: Math.floor(Date.now() / 1000) + (365 * 24 * 3600)
      }).catch(() => {});
    }
    // Đặt cookie locale=vi_VN trước khi mở trang đăng nhập để form đăng nhập/2FA hiển thị tiếng Việt
    await chrome.cookies.set({
      url: 'https://www.facebook.com/',
      domain: '.facebook.com',
      name: 'locale',
      value: 'vi_VN',
      path: '/',
      secure: true,
      sameSite: 'no_restriction',
      expirationDate: Math.floor(Date.now() / 1000) + (365 * 24 * 3600)
    }).catch(() => {});
    broadcastLoginStep('session_cleared');
    await new Promise(r => setTimeout(r, 900));

    // ── 2. Mở hoặc điều hướng tab tới trang đăng nhập Facebook ─────────
    const loginUrl = 'https://www.facebook.com/login.php';
    if (tabId) {
      await chrome.tabs.update(tabId, { url: loginUrl, active: !m.isBackground });
    } else {
      const tab = await chrome.tabs.create({ url: loginUrl, active: !m.isBackground });
      tabId = tab.id;
      createdFreshTab = true;
    }

    broadcastLoginStep('step2');

    await waitForTabLoadComplete(tabId, 25000);
    await new Promise(r => setTimeout(r, 1200));

    // Kiểm tra DOM thực tế thay vì chỉ đoán theo URL (vì Facebook Comet mới thường render màn hình đăng nhập ngay tại facebook.com/ hoặc facebook.com/?_r=...)
    const initialAuthState = await inspectTabFacebookAuthState(tabId);
    const tabInfo = await chrome.tabs.get(tabId).catch(() => ({}));
    const currentUrl = tabInfo.url || initialAuthState.url || '';
    const alreadyHasLoginUi = initialAuthState.hasPasswordInput || initialAuthState.hasEmailInput || initialAuthState.hasSwitchAccountBtn || initialAuthState.hasTwoFactorInput || initialAuthState.hasSavedProfile || initialAuthState.isLoggedOut;

    if (!alreadyHasLoginUi && !currentUrl.includes('/login') && !currentUrl.includes('checkpoint') && currentUrl.includes('facebook.com/')) {
      await chrome.tabs.update(tabId, { url: 'about:blank' }).catch(() => {});
      await clearAllFacebookSession();
      await new Promise(r => setTimeout(r, 600));
      await chrome.tabs.update(tabId, {
        url: 'https://www.facebook.com/login.php?login_attempt=1'
      });
      await waitForTabLoadComplete(tabId, 15000);
      await new Promise(r => setTimeout(r, 1200));
    }

    // Hàm phụ tiêm lại login_helper.js và gửi lệnh điền Email + Mật khẩu
    const injectAndSubmitLogin = async () => {
      try {
        await chrome.scripting.executeScript({ target: { tabId }, world: 'MAIN', files: ['fb_login_guard.js'] }).catch(() => {});
        await chrome.scripting.executeScript({ target: { tabId }, files: ['login_helper.js'] });
        await new Promise(r => setTimeout(r, 450));
        return await chrome.tabs.sendMessage(tabId, {
          type: 'DO_LOGIN',
          email: m.email,
          password: m.password,
          accountName: m.accountName || ''
        }).catch(e => {
          if (e.message && e.message.includes('message channel closed')) {
            return { ok: true, submitted: false, channelClosed: true };
          }
          return { ok: false, error: 'Không thể gửi lệnh vào tab: ' + e.message };
        });
      } catch (err) {
        return { ok: false, error: err.message };
      }
    };

    broadcastLoginStep('step3');

    let loginSubmitAttempts = 1;
    let needsResubmitCheck = false;
    const loginResult = await injectAndSubmitLogin();
    if (loginResult?.channelClosed) {
      needsResubmitCheck = true;
    }

    if (!loginResult?.ok) {
      // Nếu lỗi do trang vừa redirect giữa chừng, thử đợi trang ổn định rồi gửi lại 1 lần
      await waitForTabLoadComplete(tabId, 10000);
      await new Promise(r => setTimeout(r, 900));
      loginSubmitAttempts++;
      const retryRes = await injectAndSubmitLogin();
      if (retryRes?.channelClosed) needsResubmitCheck = true;
      if (!retryRes?.ok) {
        if (createdFreshTab && tabId) await chrome.tabs.remove(tabId).catch(() => {});
        return { ok: false, error: retryRes?.error || loginResult?.error || 'Đăng nhập thất bại.' };
      }
    }

    broadcastLoginStep('step4');

    // Chờ cookies phiên đăng nhập (c_user) xuất hiện (tối đa 38s, hoặc 120s nếu có 2FA)
    const startTime = Date.now();
    let endWait = startTime + 38000;
    let cUser = null;
    let allNewCookies = [];
    let cookieMap = new Map();
    let notified2FA = false;
    let submitted2FASucceeded = false;
    let twoFaAttempts = 0;
    let last2FaAttemptAt = 0;
    let lastLoginRetryAt = Date.now();
    let wrongCUserRetryCount = 0;
    let sessionCommitStartedAt = 0;
    let loopTick = 0;

    while (Date.now() < endWait) {
      await new Promise(r => setTimeout(r, 1000));
      loopTick++;

      const tabCheck = await chrome.tabs.get(tabId).catch(() => null);
      if (!tabCheck) break;

      // ── BƯỚC 1: Quét Cookie trước tiên (c_user & xs) ────────────────────────
      allNewCookies = (await chrome.cookies.getAll({})).filter(c =>
        c.domain && (c.domain.includes('facebook.com') || c.domain.includes('fb.com'))
      );

      cookieMap = new Map();
      for (const ck of allNewCookies) {
        if (!cookieMap.has(ck.name) || ck.domain.startsWith('.')) {
          cookieMap.set(ck.name, ck);
        }
      }

      cUser = cookieMap.get('c_user');
      const xsCookie = cookieMap.get('xs');
      if (cUser && cUser.value && xsCookie && xsCookie.value) {
        const cleanLiveCUser = String(cUser.value).trim();
        const isWrongPreLoginCUser = Boolean(staleOtherPreLoginCUser && cleanLiveCUser === staleOtherPreLoginCUser);
        const isWrongTargetFbId = Boolean(expectedTargetFbId && cleanLiveCUser !== expectedTargetFbId);
        // CHỐNG GHI ĐÈ NICK CŨ / LỆCH UID MỤC TIÊU: Nếu Chrome vẫn trả lại c_user của nick khác
        // -> xóa lại session, ép về trang login.php và đăng nhập lại đúng nick mục tiêu!
        if (isWrongPreLoginCUser || isWrongTargetFbId) {
          cUser = null;
          if (wrongCUserRetryCount < 3 && (loopTick <= 3 || (Date.now() - lastLoginRetryAt >= 4500))) {
            wrongCUserRetryCount++;
            lastLoginRetryAt = Date.now();
            console.warn(`[LoginGuard] Phát hiện c_user lệch (${cleanLiveCUser}, mong đợi ${expectedTargetFbId || ('khác ' + staleOtherPreLoginCUser)}), xóa phiên và ép đăng nhập lại (lần ${wrongCUserRetryCount}/3)...`);
            await chrome.tabs.update(tabId, { url: 'about:blank' }).catch(() => {});
            await clearAllFacebookSession();
            await new Promise(r => setTimeout(r, 600));
            await chrome.tabs.update(tabId, { url: 'https://www.facebook.com/login.php?login_attempt=1' }).catch(() => {});
            await waitForTabLoadComplete(tabId, 12000);
            await new Promise(r => setTimeout(r, 900));
            await injectAndSubmitLogin();
          }
          continue;
        }
        // Đã có c_user & xs đúng nick: nhưng nếu tab VẪN đang ở /login, /two_step, /checkpoint, /auth_platform
        // (Facebook đang xử lý bước "Tin cậy thiết bị này" / commit phiên đăng nhập), KHÔNG cắt ngang ép tải lại trang chủ ngay!
        const curTabUrl = String(tabCheck.url || '');
        const stillOnAuthStepUrl = /\/login|login\.php|\/checkpoint|\/two_step|\/two_factor|\/auth_platform|\/approvals/i.test(curTabUrl);
        if (stillOnAuthStepUrl) {
          if (!sessionCommitStartedAt) sessionCommitStartedAt = Date.now();
          // Thử bấm nút "Tin cậy thiết bị này" / "Lưu trình duyệt" / "Tiếp tục" nếu có
          await chrome.scripting.executeScript({
            target: { tabId },
            func: () => {
              const btns = [...document.querySelectorAll('#checkpointSubmitButton, button, [role="button"], input[type="submit"]')];
              const target = btns.find(b => {
                const t = (b.innerText || b.textContent || b.getAttribute('aria-label') || b.value || '').trim();
                return /^(tin cậy thiết bị này|trust this device|lưu trình duyệt|save browser|đây là tôi|this was me|tiếp tục|continue|tin cậy|trust|xác nhận|lúc khác|not now)$/i.test(t);
              });
              if (target && !target.disabled && target.getAttribute('aria-disabled') !== 'true') {
                try { target.click(); } catch (_) {}
              }
            }
          }).catch(() => {});
          if (Date.now() - sessionCommitStartedAt < 12000) {
            continue;
          }
        }
        // Phiên đăng nhập thực tế đã hoàn tất mỹ mãn!
        break;
      }

      // ── BƯỚC 2: Phân loại URL và DOM (2FA thực sự vs Checkpoint thông thường vs Form đăng nhập bị đứng) ──
      const isActual2FaUrl = Boolean(tabCheck.url && /two_step|two_factor|2fa|approvals|auth_platform/i.test(tabCheck.url));
      const isCheckpointUrl = Boolean(tabCheck.url && /checkpoint/i.test(tabCheck.url));

      let probeState = null;
      let has2FaDom = false;
      let hasCheckpointContinueBtn = false;

      if (loopTick >= 2) {
        probeState = await inspectTabFacebookAuthState(tabId);
        has2FaDom = Boolean(probeState?.hasTwoFactorInput);
        hasCheckpointContinueBtn = Boolean(probeState?.hasContinueBtn || probeState?.hasSavedProfile);
      }

      // ── BƯỚC 2.1: Tự động điền lại nếu Facebook vừa redirect login.php -> facebook.com/ làm trắng form đăng nhập ──
      // Tuyệt đối KHÔNG gửi trùng khi nút Đăng nhập đang xoay loading spinner (Comet XHR đang xử lý)!
      const stuckOnEmptyLoginForm = Boolean(
        probeState &&
        !probeState.isLoginSubmitting &&
        !has2FaDom &&
        !isActual2FaUrl &&
        !isCheckpointUrl &&
        (
          (probeState.hasPasswordInput && probeState.hasEmptyLoginInputs) ||
          probeState.hasSwitchAccountBtn ||
          probeState.hasSavedProfile ||
          (needsResubmitCheck && (probeState.hasPasswordInput || probeState.hasEmailInput))
        )
      );

      if (stuckOnEmptyLoginForm && loginSubmitAttempts < 4 && (Date.now() - lastLoginRetryAt >= 3500)) {
        loginSubmitAttempts++;
        lastLoginRetryAt = Date.now();
        needsResubmitCheck = false;
        console.log(`[LoginRetry] Phát hiện form đăng nhập chưa gửi (lần ${loginSubmitAttempts}/4) tại ${tabCheck.url}, tự động điền lại...`);
        await waitForTabLoadComplete(tabId, 8000);
        const reRes = await injectAndSubmitLogin();
        if (reRes?.channelClosed) needsResubmitCheck = true;
        continue;
      }

      // Nếu là Checkpoint thông thường ("Lưu trình duyệt", "Tiếp tục", "Đây là tôi") mà KHÔNG có ô nhập 2FA:
      // Tự động bấm nút để vượt qua, KHÔNG coi đây là lỗi 2FA!
      if (isCheckpointUrl && !has2FaDom && !isActual2FaUrl && loopTick >= 2) {
        await chrome.scripting.executeScript({
          target: { tabId },
          func: () => {
            const btns = [...document.querySelectorAll('button, [role="button"], input[type="submit"]')];
            const clickTarget = btns.find(b => {
              const t = (b.innerText || b.textContent || b.getAttribute('aria-label') || b.value || '').trim();
              return /^(tiếp tục|continue|lưu trình duyệt|save browser|đây là tôi|this was me|tin cậy|trust|đồng ý|xác nhận|lúc khác|not now|bỏ qua|skip)$/i.test(t);
            });
            if (clickTarget) {
              try { clickTarget.click(); } catch (_) {}
            }
          }
        }).catch(() => {});
      }

      // CHỈ xử lý 2FA khi: Trang THỰC SỰ có ô nhập 2FA (has2FaDom) hoặc URL là trang xác thực 2 lớp thực sự
      const isReal2Fa = has2FaDom || (isActual2FaUrl && !hasCheckpointContinueBtn);

      if (isReal2Fa) {
        // Chỉ failFast khi thực sự đòi mã 2FA, đã chờ ít nhất 4 tick để tránh nhầm lẫn, và nick không có 2FA key
        if (m.failFastOnChallenge && !m.twoFactor && loopTick >= 4) {
          if (createdFreshTab && tabId) await chrome.tabs.remove(tabId).catch(() => {});
          return {
            ok: false,
            error: 'Tài khoản yêu cầu xác minh 2FA/Checkpoint nhưng chưa có mã 2FA (bỏ qua nhanh khi chạy nền).'
          };
        }

        if (!notified2FA) {
          notified2FA = true;
          endWait = Date.now() + 120000;
          if (!m.isBackground || !m.twoFactor) {
            await chrome.tabs.update(tabId, { active: true }).catch(() => {});
          }
        }

        if (m.twoFactor && !submitted2FASucceeded && twoFaAttempts < 4 && (Date.now() - last2FaAttemptAt > 2500)) {
          twoFaAttempts++;
          last2FaAttemptAt = Date.now();
          await waitForTabLoadComplete(tabId, 8000);
          await chrome.scripting.executeScript({ target: { tabId }, files: ['login_helper.js'] }).catch(() => {});
          await new Promise(r => setTimeout(r, 400));

          const otp = await generate2FACode(m.twoFactor);
          if (otp) {
            broadcastLoginStep('step_2fa', `⚡ Đang tự động giải mã 2FA (${otp})...`);

            const twoFaRes = await chrome.tabs.sendMessage(tabId, { type: 'SUBMIT_2FA', code: otp })
              .catch(e => (e?.message?.includes('message channel closed') ? { ok: true } : { ok: false }));
            if (twoFaRes?.ok) {
              submitted2FASucceeded = true;
            }
          }
        } else if (!m.twoFactor) {
          broadcastLoginStep('step_2fa', 'Vui lòng nhập mã 2FA trên tab Facebook...');
        }
      }

      if (!notified2FA && Date.now() - startTime > 5500 && tabCheck?.url) {
        if (tabCheck.url.includes('login_attempt') || tabCheck.url.includes('error') || tabCheck.url.includes('facebook.com')) {
          const errMsg = await chrome.scripting.executeScript({
            target: { tabId },
            func: () => {
              const el = document.querySelector('#error_box, [role="alert"], [data-testid="login_error"]');
              return el ? el.innerText.trim() : '';
            }
          }).then(r => r?.[0]?.result).catch(() => '');

          if (errMsg && errMsg.length > 5 && /(?:sai mật khẩu|mật khẩu không đúng|wrong password|incorrect password|invalid password|không khớp|tài khoản bị khóa|account.*locked|account.*disabled|vô hiệu hóa|không tìm thấy tài khoản|couldn't find|unable to log in)/i.test(errMsg)) {
            if (m.isBackground && createdFreshTab && tabId) await chrome.tabs.remove(tabId).catch(() => {});
            return { ok: false, error: 'Facebook báo lỗi: ' + errMsg.slice(0, 200) };
          }
        }
      }
    }

    if (!cUser) {
      if (m.isBackground && createdFreshTab && tabId) await chrome.tabs.remove(tabId).catch(() => {});
      if (staleOtherPreLoginCUser) {
        return {
          ok: false,
          error: `Trình duyệt vẫn đang giữ phiên Facebook cũ của "${staleOtherAccountName}". Hãy đăng xuất nick cũ trên tab Facebook rồi đăng nhập lại nick mới để tránh ghi đè mất nick cũ.`
        };
      }
      if (notified2FA) {
        return { ok: false, error: 'Hết thời gian chờ xác minh 2FA. Tab Facebook vẫn giữ mở để bạn nhập tay hoặc kiểm tra lại mã 2FA.' };
      }
      return { ok: false, error: 'Đăng nhập quá thời gian — chưa lấy được cookies phiên (nếu tab Facebook đã vào được, bấm "⚡ Tab Facebook đã đăng nhập? Bấm lấy Cookie ngay").' };
    }

    // Đợi thêm 1s để các cookie phiên (xs, fr, datr, sb...) ghi đầy đủ
    await new Promise(r => setTimeout(r, 1000));
    allNewCookies = (await chrome.cookies.getAll({})).filter(c =>
      c.domain && (c.domain.includes('facebook.com') || c.domain.includes('fb.com'))
    );
    cookieMap = new Map();
    for (const ck of allNewCookies) {
      if (!cookieMap.has(ck.name) || ck.domain.startsWith('.')) {
        cookieMap.set(ck.name, ck);
      }
    }
    const cookieStr = [...cookieMap.values()]
      .filter(c => !TOXIC_FB_COOKIE_NAMES.has(String(c.name || '').toLowerCase()))
      .map(c => `${c.name}=${c.value}`)
      .join('; ');

    let activeToken = null;
    try {
      const [tokenEAAG, tokenEAAB] = await Promise.race([
        Promise.all([
          fetchTokenEAAG(2500).catch(() => null),
          fetchTokenEAAB(2500).catch(() => null)
        ]),
        new Promise(r => setTimeout(() => r([null, null]), 3000))
      ]);
      activeToken = tokenEAAG || tokenEAAB || null;
    } catch (_) {}

    let savedAccountId = m.existingAccountId || null;
    if (m.existingAccountId) {
      const { accounts } = await chrome.storage.local.get('accounts');
      const accList = Array.isArray(accounts) ? accounts : [];
      const targetAcc = accList.find(a => a.id === m.existingAccountId);
      if (targetAcc) {
        const cleanNewCUser = String(cUser.value || '').trim();
        const targetEmail = String(targetAcc.email || m.email || '').trim().toLowerCase();
        const targetName = String(targetAcc.name || '').trim().toLowerCase();
        const conflictingOtherAcc = accList.find(a => {
          if (!a || a.type === 'fanpage' || a.id === targetAcc.id) return false;
          const aFbId = String(a.fbId || '').trim() || ((a.cookies || '').match(/(?:^|;\s*)c_user=(\d+)/)?.[1] || '');
          if (!cleanNewCUser || aFbId !== cleanNewCUser) return false;
          const aEmail = String(a.email || '').trim().toLowerCase();
          const aName = String(a.name || '').trim().toLowerCase();
          const sameIdentity = Boolean((targetEmail && aEmail && aEmail === targetEmail) && (!targetName || !aName || targetName === aName));
          return !sameIdentity;
        });
        if (conflictingOtherAcc) {
          if (m.isBackground && createdFreshTab && tabId) await chrome.tabs.remove(tabId).catch(() => {});
          return {
            ok: false,
            error: `Cookie vừa lấy thuộc về tài khoản khác "${conflictingOtherAcc.name}" (FB ID: ${cleanNewCUser}). Đã chặn ghi đè để không làm lệch FB ID / nhân đôi tài khoản "${targetAcc.name}".`
          };
        }
        targetAcc.cookies = cookieStr;
        if (activeToken) targetAcc.token = activeToken;
        targetAcc.fbId = cleanNewCUser;
        targetAcc.status = 'active';
        targetAcc.errorMsg = null;
        targetAcc.lastCookieSync = Date.now();
        clearReloginStateOnAccount(targetAcc);
        for (const a of accList) {
          if (a && a.type === 'fanpage' && a.parentAccountId === targetAcc.id) {
            a.cookies = cookieStr;
            a.lastCookieSync = targetAcc.lastCookieSync;
            clearReloginStateOnAccount(a);
          }
        }
        await chrome.storage.local.set({ accounts: deduplicateAccountList(accList) });
      }
    } else if (m.autoSaveNewAccount) {
      // Dự phòng an toàn tuyệt đối: tự lưu/cập nhật ngay tài khoản cá nhân mới vào chrome.storage.local
      // để dù trang Web/UI có timeout hoặc đóng giữa chừng vẫn không bao giờ mất nick mới đăng nhập!
      const { accounts } = await chrome.storage.local.get('accounts');
      const accList = Array.isArray(accounts) ? accounts : [];
      const cleanEmail = String(m.email || '').trim().toLowerCase();
      const cleanCUser = String(cUser.value || '').trim();
      // Kiểm tra nghiêm ngặt: tuyệt đối không ghi đè 1 nick cũ có email khác nếu c_user trùng (chống mất nick cũ!)
      const conflictingCUserAcc = accList.find(a => {
        if (!a || a.type === 'fanpage') return false;
        const aFbId = String(a.fbId || '').trim() || ((a.cookies || '').match(/(?:^|;\s*)c_user=(\d+)/)?.[1] || '');
        const aEmail = String(a.email || '').trim().toLowerCase();
        return Boolean(cleanCUser && aFbId === cleanCUser && cleanEmail && aEmail && aEmail !== cleanEmail && cleanEmail !== cleanCUser && aEmail !== cleanCUser);
      });
      if (conflictingCUserAcc) {
        return {
          ok: false,
          error: `Cookie vừa lấy thuộc về tài khoản cũ "${conflictingCUserAcc.name}" (FB ID: ${cleanCUser}, email khác "${m.email}"). Đã chặn lưu để không ghi đè mất nick cũ — hãy đăng xuất nick cũ trên Facebook rồi thử lại.`
        };
      }
      const existingIdx = accList.findIndex(a => {
        if (!a || a.type === 'fanpage') return false;
        const aFbId = String(a.fbId || '').trim() || ((a.cookies || '').match(/(?:^|;\s*)c_user=(\d+)/)?.[1] || '');
        const aEmail = String(a.email || '').trim().toLowerCase();
        if (cleanCUser && aFbId && aFbId === cleanCUser) return true;
        if (cleanEmail && aEmail && aEmail === cleanEmail) {
          if (cleanCUser && aFbId && aFbId !== cleanCUser) return false;
          return true;
        }
        return false;
      });
      const nowTs = Date.now();
      if (existingIdx >= 0) {
        const cur = accList[existingIdx];
        if (m.accountName) cur.name = m.accountName;
        if (m.email) { cur.email = m.email; cur.emailUpdatedAt = nowTs; }
        if (m.password) { cur.password = m.password; cur.passwordUpdatedAt = nowTs; }
        if (m.twoFactor) { cur.twoFactor = m.twoFactor; cur.twoFactorUpdatedAt = nowTs; }
        if (m.messengerPin) { cur.messengerPin = m.messengerPin; cur.messengerPinUpdatedAt = nowTs; }
        if (m.proxy !== null && m.proxy !== undefined) { cur.proxy = m.proxy; cur.proxyUpdatedAt = nowTs; }
        if (m.groups) { cur.groups = m.groups; cur.groupsUpdatedAt = nowTs; }
        cur.cookies = cookieStr;
        if (activeToken) { cur.token = activeToken; cur.tokenUpdatedAt = nowTs; }
        cur.fbId = cleanCUser;
        cur.type = 'personal';
        cur.status = 'active';
        cur.errorMsg = null;
        cur.lastCookieSync = nowTs;
        cur.addedAt = cur.addedAt || nowTs;
        cur.readdedAt = nowTs;
        clearReloginStateOnAccount(cur, nowTs);
        savedAccountId = cur.id;
      } else {
        const newAcc = {
          id: crypto.randomUUID(),
          type: 'personal',
          name: (m.accountName || '').trim() || `FB Nick (${cleanCUser})`,
          email: m.email || '',
          password: m.password || '',
          twoFactor: m.twoFactor || null,
          messengerPin: m.messengerPin || null,
          proxy: m.proxy || null,
          cookies: cookieStr,
          token: activeToken || null,
          groups: m.groups || '',
          addedVia: m.twoFactor ? 'via' : 'password',
          fbId: cleanCUser,
          status: 'active',
          errorMsg: null,
          lastCookieSync: nowTs,
          addedAt: nowTs,
          readdedAt: nowTs
        };
        accList.push(newAcc);
        savedAccountId = newAcc.id;
      }
      await chrome.storage.local.set({ accounts: accList });
    }

    broadcastLoginStep('step5');

    if (m.keepSession || m.openFacebookTab) {
      const finalTab = await chrome.tabs.get(tabId).catch(() => null);
      const finalUrl = String(finalTab?.url || '');
      const alreadyOnLoggedInFb = /^https?:\/\/(?:[^/]*\.)?(?:facebook|fb)\.com\//i.test(finalUrl) &&
        !/\/login|login\.php|\/checkpoint|\/two_step|\/two_factor|\/auth_platform|\/approvals/i.test(finalUrl);
      if (alreadyOnLoggedInFb) {
        // Tab đã tự vào trang chủ Facebook thành công -> chỉ focus tab, KHÔNG ép tải lại URL ?_r= gây rớt phiên Comet mới
        await chrome.tabs.update(tabId, { active: !m.isBackground }).catch(() => {});
      } else {
        await chrome.tabs.update(tabId, { url: `https://www.facebook.com/?_r=${Date.now()}`, active: !m.isBackground }).catch(() => {});
      }
    } else if (tabId) {
      await chrome.tabs.remove(tabId).catch(() => {});
      tabId = null;
    }

    if ((!m.isBackground || m.clearReloginCooldown) && savedAccountId) {
      await clearAccountAutoReloginCooldown(savedAccountId).catch(() => {});
    }

    return { ok: true, cookies: cookieStr, cUser: cUser.value, token: activeToken, tabId, accountId: savedAccountId };
  } catch (e) {
    if (createdFreshTab && tabId) await chrome.tabs.remove(tabId).catch(() => {});
    return { ok: false, error: e.message };
  } finally {
    fbLoginInProgressCount = Math.max(0, fbLoginInProgressCount - 1);
  }
}

function isAuthorizedControlSender(sender) {
  if (!sender) return false;
  if (sender.isExternal) return true;
  if (!chrome.runtime?.id || sender.id !== chrome.runtime.id) return false;
  if (sender.frameId !== undefined && sender.frameId !== 0) return false;
  if (!sender.tab && !sender.url) return true;
  if (!sender.url) return false;
  try {
    const u = new URL(sender.url);
    const extOrigin = new URL(chrome.runtime.getURL('')).origin;
    if (u.origin === extOrigin) {
      return /\.html$/i.test(u.pathname);
    }
    return (
      u.hostname === 'nguyentrucduy21052001-hub.github.io' ||
      u.hostname.endsWith('.vercel.app') ||
      u.hostname === 'localhost' ||
      u.hostname === '127.0.0.1'
    );
  } catch (_) {
    return false;
  }
}

// ── Message handler ───────────────────────────────────────────────────────────
function handleRuntimeMessage(m, sender, reply) {
  const fromPanel = isAuthorizedControlSender(sender);

  if (sender.id !== chrome.runtime.id && !sender.isExternal) return;

  // TEST_PROXY: Kiểm tra kết nối và độ trễ qua Proxy (IP, ping ms, authentication)
  if (m.type === 'TEST_PROXY') {
    (async () => {
      const rawProxy = m.proxy;
      if (!rawProxy || typeof rawProxy !== 'string' || !rawProxy.trim()) {
        reply({ ok: false, error: 'Chưa nhập thông tin Proxy để kiểm tra.' });
        return;
      }
      const parsed = parseProxyString(rawProxy);
      if (!parsed) {
        reply({ ok: false, error: 'Định dạng Proxy không hợp lệ. Hãy nhập dạng IP:Port hoặc IP:Port:User:Pass.' });
        return;
      }

      const prevConfig = activeProxyConfig;
      const prevAuth = activeProxyAuth;
      const testStartAt = Date.now();
      testingProxyInFlight = true;

      try {
        await applyExtensionProxy(rawProxy);

        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 12000);
        const startMs = Date.now();

        const res = await fetch(`https://api.ipify.org?format=json&_t=${Date.now()}`, {
          signal: controller.signal,
          cache: 'no-store'
        });
        clearTimeout(timeoutId);
        const endMs = Date.now();

        if (!res.ok) {
          if (res.status === 407) {
            if (parsed.username) {
              throw new Error('Sai Tên người dùng hoặc Mật khẩu Proxy (HTTP 407). Vui lòng kiểm tra lại User và Pass của Proxy!');
            } else {
              throw new Error('Proxy yêu cầu Tên đăng nhập & Mật khẩu (HTTP 407). Hãy nhập định dạng IP:Port:User:Pass hoặc cài Whitelist IP trên trang bán Proxy!');
            }
          }
          throw new Error(`Máy chủ kiểm tra phản hồi HTTP ${res.status}`);
        }
        const data = await res.json();
        reply({
          ok: true,
          ip: data.ip || parsed.host,
          pingMs: Math.max(1, endMs - startMs),
          scheme: parsed.scheme || 'http',
          hasAuth: Boolean(parsed.username)
        });
      } catch (err) {
        const isTimeout = err.name === 'AbortError' || /abort/i.test(err.message || '');
        const authFailed407 = /407/i.test(err.message || '') ||
          (lastProxyAuthFailure && lastProxyAuthFailure.at >= testStartAt && isRecentProxyAuthFailure(parsed.host, parsed.port, 15000));
        let errMsg = isTimeout
          ? 'Hết thời gian chờ (Timeout > 12s). Proxy có thể bị chết, sai Port hoặc chặn kết nối.'
          : (err.message || 'Không thể kết nối qua Proxy này.');
        if (authFailed407) {
          proxyHealthCache.delete(rawProxy.trim());
          errMsg = parsed.username
            ? 'Sai Tên người dùng hoặc Mật khẩu Proxy hoặc Proxy đã hết hạn (HTTP 407). Vui lòng kiểm tra lại User và Pass của Proxy!'
            : 'Proxy yêu cầu Tên đăng nhập & Mật khẩu (HTTP 407). Hãy nhập định dạng IP:Port:User:Pass hoặc cài Whitelist IP trên trang bán Proxy!';
        }
        reply({
          ok: false,
          error: errMsg
        });
      } finally {
        testingProxyInFlight = false;
        if (prevConfig) {
          activeProxyConfig = prevConfig;
          activeProxyAuth = prevAuth;
          if (typeof chrome !== 'undefined' && chrome.proxy) {
            chrome.proxy.settings.set({ value: prevConfig, scope: 'regular' }, () => {});
          }
          if (typeof chrome !== 'undefined' && chrome.storage?.local) {
            await chrome.storage.local.set({
              activeProxyConfig: prevConfig,
              activeProxyAuth: prevAuth
            }).catch(() => {});
          }
        } else {
          await clearExtensionProxy();
        }
      }
    })();
    return true;
  }

  // APPLY_PROXY: Áp dụng proxy thủ công từ giao diện
  if (m.type === 'APPLY_PROXY') {
    (async () => {
      try {
        const res = await applyExtensionProxy(m.proxy);
        reply(res);
      } catch (e) {
        reply({ ok: false, error: e.message });
      }
    })();
    return true;
  }

  // CLEAR_PROXY: Trở về mạng trực tiếp (Direct IP)
  if (m.type === 'CLEAR_PROXY') {
    (async () => {
      try {
        await clearExtensionProxy();
        reply({ ok: true, direct: true });
      } catch (e) {
        reply({ ok: false, error: e.message });
      }
    })();
    return true;
  }

  // GET_CURRENT_PROXY: Lấy thông tin proxy đang được kích hoạt
  if (m.type === 'GET_CURRENT_PROXY') {
    reply({
      ok: true,
      active: Boolean(activeProxyConfig),
      config: activeProxyConfig,
      hasAuth: Boolean(activeProxyAuth)
    });
    return false;
  }

  // Lấy trạng thái chiến dịch thời gian thực cho Web Platform & Content Scripts
  if (m.type === 'GET_STATE' || m.type === 'GET_CAMPAIGNS') {
    (async () => {
      try {
        reply(await buildExtensionStateResponse());
      } catch (e) {
        reply({ ok: false, error: e.message });
      }
    })();
    return true;
  }

  if (m.type === 'SYNC_DATA_TO_EXTENSION') {
    (async () => {
      try {
        await applySyncDataToExtension(m.data, Boolean(m.allowClearLicense), { allowReduce: Boolean(m.allowReduce) });
        reply({ ok: true });
      } catch (e) {
        reply({ ok: false, error: e.message });
      }
    })();
    return true;
  }

  // PING handler for web_bridge internal messaging
  if (m.type === 'PING') {
    reply({
      ok: true,
      version: chrome.runtime?.getManifest?.()?.version || '0.6.6',
      workerVersion: WORKER_VERSION,
      syncVersion: 2,
      capabilities: ['GROUP_SEARCH', 'MAPS_SYNC_V2', 'FB_GROUP_SYNC_V2'],
      extensionId: chrome.runtime?.id || 'affaocloanjmkpcinmkcbmekgipnddnm'
    });
    return false;
  }

  // MAPS background runner messages (chỉ chạy trong Chrome Extension worker thật)
  if (m.type === 'MAPS_START_SCAN' || m.type === 'MAPS_RESUME_SCAN' || m.type === 'MAPS_STOP_SCAN' || m.type === 'MAPS_GET_STATUS' || m.type === 'MAPS_SHOW_TAB' || m.type === 'MAPS_CLEAR_DATA') {
    const isWebRuntime = (typeof window !== 'undefined' && window.chrome?.runtime?.id === 'ntd-agency-webapp');
    if (isWebRuntime) {
      reply({
        ok: false,
        webFallback: true,
        extensionUnsupported: true,
        running: false,
        error: 'Web runtime cannot script cross-origin Google Maps tabs directly.'
      });
      return true;
    }
  }
  if (m.type === 'MAPS_START_SCAN') {
    (async () => {
      if (typeof m.dedupePhones === 'boolean') {
        await chrome.storage.local.set({ mapsDedupePhones: m.dedupePhones });
      }
      return startMapsScan(m.job, m.phoneTypes, m.seenKeys, {
        resetSeenKeys: Boolean(m.resetSeenKeys),
        resetRows: Boolean(m.resetRows)
      });
    })().then(reply).catch(e => reply({ ok: false, error: e.message }));
    return true;
  }
  if (m.type === 'MAPS_RESUME_SCAN') {
    (async () => {
      if (typeof m.dedupePhones === 'boolean') {
        await chrome.storage.local.set({ mapsDedupePhones: m.dedupePhones });
      }
      const { rinMaps, rinMapsJob } = await chrome.storage.local.get(['rinMaps', 'rinMapsJob']);
      const extJob = pickBestMapsJob(rinMaps?.job, rinMapsJob?.job);
      const bestJob = pickBestMapsJob(extJob, m.job);
      if (!isValidMapsJob(bestJob)) {
        return { ok: false, error: 'Không tìm thấy tiến trình quét Google Maps đã lưu để tiếp tục.' };
      }
      return startMapsScan(bestJob, m.phoneTypes || bestJob.phoneTypes, m.seenKeys || null, {
        resetSeenKeys: false,
        resetRows: false
      });
    })().then(reply).catch(e => reply({ ok: false, error: e.message }));
    return true;
  }
  if (m.type === 'MAPS_STOP_SCAN') {
    stopMapsScan().then(reply).catch(e => reply({ ok: false, error: e.message }));
    return true;
  }
  if (m.type === 'MAPS_CLEAR_DATA') {
    (async () => {
      try {
        const { rinMaps } = await chrome.storage.local.get('rinMaps');
        const nextState = rinMaps && typeof rinMaps === 'object' ? { ...rinMaps } : { rows: [], job: null, settings: null, seenKeys: {} };
        nextState.rows = [];
        nextState.clearedKeepSeen = Boolean(m.keepSeenKeys);
        nextState.lastClearedAt = Number(m.clearedAt) || Date.now();
        if (!m.keepSeenKeys) nextState.seenKeys = {};
        if (!m.keepJob) {
          nextState.job = null;
          nextState.isScanning = false;
        }
        await persistWorkerMapsState(nextState);
        broadcastMapsStateSync(nextState);
        reply({ ok: true, cleared: true, lastClearedAt: nextState.lastClearedAt });
      } catch (e) {
        reply({ ok: false, error: e.message });
      }
    })();
    return true;
  }
  if (m.type === 'MAPS_GET_STATUS') {
    (async () => {
      try {
        const { rinMaps, rinMapsJob } = await chrome.storage.local.get(['rinMaps', 'rinMapsJob']);
        const allRows = Array.isArray(rinMaps?.rows) ? rinMaps.rows : [];
        const resolvedJob = pickBestMapsJob(rinMaps?.job, rinMapsJob?.job);
        const resolvedSettings = rinMaps?.settings || rinMapsJob?.settings || null;
        reply({
          ok: true,
          running: mapsScanRunning,
          tabId: mapsCurrentTabId,
          syncVersion: 2,
          state: (rinMaps || rinMapsJob) ? {
            job: resolvedJob,
            settings: resolvedSettings,
            isScanning: Boolean(rinMaps?.isScanning),
            lastScraped: rinMaps?.lastScraped || null,
            lastClearedAt: Number(rinMaps?.lastClearedAt || rinMapsJob?.lastClearedAt || 0),
            totalRows: allRows.length,
            recentRows: m.includeAllRows ? allRows : allRows.slice(-1000)
          } : null
        });
      } catch (_) {
        reply({ ok: true, running: mapsScanRunning, tabId: mapsCurrentTabId, syncVersion: 2 });
      }
    })();
    return true;
  }
  if (m.type === 'MAPS_SHOW_TAB') {
    (async () => {
      try {
        if (mapsCurrentTabId) {
          await chrome.tabs.update(mapsCurrentTabId, { active: true });
          reply({ ok: true, tabId: mapsCurrentTabId });
        } else {
          const { rinMaps } = await chrome.storage.local.get('rinMaps');
          if (rinMaps?.tabId) {
            await chrome.tabs.update(rinMaps.tabId, { active: true });
            reply({ ok: true, tabId: rinMaps.tabId });
          } else {
            reply({ ok: false, error: 'Chưa có tab Google Maps nào đang mở.' });
          }
        }
      } catch (e) {
        reply({ ok: false, error: e.message });
      }
    })();
    return true;
  }

  // FB GROUP PHONE SCANNER background runner messages (chỉ chạy trong Chrome Extension worker thật)
  if (m.type === 'FB_GROUP_START_SCAN' || m.type === 'FB_GROUP_RESUME_SCAN' || m.type === 'FB_GROUP_STOP_SCAN' || m.type === 'FB_GROUP_GET_STATUS' || m.type === 'FB_GROUP_SHOW_TAB' || m.type === 'FB_GROUP_CLEAR_DATA') {
    const isWebRuntime = (typeof window !== 'undefined' && window.chrome?.runtime?.id === 'ntd-agency-webapp');
    if (isWebRuntime) {
      reply({
        ok: false,
        webFallback: true,
        extensionUnsupported: true,
        running: false,
        error: 'Web runtime cannot script cross-origin Facebook tabs directly.'
      });
      return true;
    }
  }
  if (m.type === 'FB_GROUP_START_SCAN') {
    (async () => {
      await abortAutoFbNotifyScanIfRunning('Đang quét SĐT Nhóm Facebook');
      if (typeof m.dedupePhones === 'boolean') {
        await chrome.storage.local.set({ mapsDedupePhones: m.dedupePhones });
      }
      return startFbGroupScan(m.job, m.phoneTypes, m.seenKeys);
    })().then(reply).catch(e => reply({ ok: false, error: e.message }));
    return true;
  }
  if (m.type === 'FB_GROUP_RESUME_SCAN') {
    (async () => {
      await abortAutoFbNotifyScanIfRunning('Đang quét SĐT Nhóm Facebook');
      if (typeof m.dedupePhones === 'boolean') {
        await chrome.storage.local.set({ mapsDedupePhones: m.dedupePhones });
      }
      return startFbGroupScan();
    })().then(reply).catch(e => reply({ ok: false, error: e.message }));
    return true;
  }
  if (m.type === 'FB_GROUP_STOP_SCAN') {
    stopFbGroupScan().then(reply).catch(e => reply({ ok: false, error: e.message }));
    return true;
  }
  if (m.type === 'FB_GROUP_CLEAR_DATA') {
    (async () => {
      try {
        const { rinFbGroup } = await chrome.storage.local.get('rinFbGroup');
        const nextState = rinFbGroup && typeof rinFbGroup === 'object' ? { ...rinFbGroup } : {};
        nextState.rows = [];
        nextState.seenKeys = {};
        nextState.postsCount = 0;
        nextState.commentsCount = 0;
        nextState.isScanning = false;
        nextState.job = null;
        nextState.lastClearedAt = Number(m.clearedAt) || Date.now();
        await chrome.storage.local.set({ rinFbGroup: nextState });
        reply({ ok: true, cleared: true, lastClearedAt: nextState.lastClearedAt });
      } catch (e) {
        reply({ ok: false, error: e.message });
      }
    })();
    return true;
  }
  if (m.type === 'FB_GROUP_GET_STATUS') {
    (async () => {
      try {
        const { rinFbGroup } = await chrome.storage.local.get('rinFbGroup');
        reply({
          ok: true,
          running: fbGroupScanRunning,
          tabId: fbGroupCurrentTabId,
          syncVersion: 2,
          state: rinFbGroup ? {
            job: rinFbGroup.job || null,
            isScanning: Boolean(rinFbGroup.isScanning),
            postsCount: rinFbGroup.postsCount || 0,
            commentsCount: rinFbGroup.commentsCount || 0,
            lastClearedAt: Number(rinFbGroup.lastClearedAt) || 0,
            recentRows: Array.isArray(rinFbGroup.rows) ? (m.includeAllRows ? rinFbGroup.rows : rinFbGroup.rows.slice(-200)) : []
          } : null
        });
      } catch (_) {
        reply({ ok: true, running: fbGroupScanRunning, tabId: fbGroupCurrentTabId, syncVersion: 2 });
      }
    })();
    return true;
  }
  if (m.type === 'FB_GROUP_SHOW_TAB') {
    (async () => {
      try {
        if (fbGroupCurrentTabId) {
          await chrome.tabs.update(fbGroupCurrentTabId, { active: true });
          reply({ ok: true, tabId: fbGroupCurrentTabId });
        } else {
          const { rinFbGroup } = await chrome.storage.local.get('rinFbGroup');
          if (rinFbGroup?.tabId) {
            await chrome.tabs.update(rinFbGroup.tabId, { active: true });
            reply({ ok: true, tabId: rinFbGroup.tabId });
          } else {
            reply({ ok: false, error: 'Chưa có tab Facebook nhóm nào đang mở.' });
          }
        }
      } catch (e) {
        reply({ ok: false, error: e.message });
      }
    })();
    return true;
  }

  if (m.type === 'FB_NOTIFY_SCAN_START') {
    startFbNotificationScan(m.accountIds || [], m.accounts || [], {
      dedupeDaily: typeof m.dedupeDaily === 'boolean' ? m.dedupeDaily : undefined
    }).then(reply).catch(e => reply({ ok: false, error: e.message }));
    return true;
  }
  if (m.type === 'FB_NOTIFY_SCAN_STOP') {
    stopFbNotificationScan().then(reply).catch(e => reply({ ok: false, error: e.message }));
    return true;
  }
  if (m.type === 'FB_NOTIFY_SCAN_GET_STATUS') {
    const safeStatus = { ...fbNotifyScanStatus, running: fbNotifyScanRunning, isAuto: fbNotifyScanIsAuto };
    reply({ ok: true, running: fbNotifyScanRunning, status: safeStatus });
    return true;
  }
  if (m.type === 'FB_NOTIFY_SET_AUTO_SCAN') {
    (async () => {
      const res = await syncFbNotifyAutoScanAlarm(Boolean(m.enabled));
      const st = await chrome.storage.local.get(['fbNotifyAutoScanLastRunAt', 'fbNotifyAutoScanNextAt', 'fbNotifyAutoScanDeferred', 'fbNotifyAutoScanSkipReason']);
      const statusPayload = {
        enabled: res.enabled,
        lastRunAt: st?.fbNotifyAutoScanLastRunAt || 0,
        nextAt: st?.fbNotifyAutoScanNextAt || null,
        deferred: Boolean(st?.fbNotifyAutoScanDeferred),
        skipReason: st?.fbNotifyAutoScanSkipReason || ''
      };
      broadcastFbNotifyEvent({ type: 'FB_NOTIFY_AUTO_SCAN_STATUS', status: statusPayload });
      return { ok: true, ...statusPayload };
    })().then(reply).catch(e => reply({ ok: false, error: e.message }));
    return true;
  }
  if (m.type === 'FB_NOTIFY_GET_AUTO_SCAN_STATUS') {
    chrome.storage.local.get(['fbNotifyAutoScanEnabled', 'fbNotifyAutoScanLastRunAt', 'fbNotifyAutoScanNextAt', 'fbNotifyAutoScanDeferred', 'fbNotifyAutoScanSkipReason', 'fbNotifyAutoScanLastSkippedAt'])
      .then(st => reply({
        ok: true,
        enabled: st?.fbNotifyAutoScanEnabled !== false,
        lastRunAt: st?.fbNotifyAutoScanLastRunAt || 0,
        nextAt: st?.fbNotifyAutoScanNextAt || null,
        deferred: Boolean(st?.fbNotifyAutoScanDeferred),
        skipReason: st?.fbNotifyAutoScanSkipReason || '',
        lastSkippedAt: st?.fbNotifyAutoScanLastSkippedAt || 0
      }))
      .catch(e => reply({ ok: false, error: e.message }));
    return true;
  }

  if (m.type === 'POST_COMMENT_START') {
    startPostCommentCampaign(m.accountIds || [], m.config || {}, m.accounts || [])
      .then(reply)
      .catch(e => reply({ ok: false, error: e.message }));
    return true;
  }
  if (m.type === 'POST_COMMENT_STOP') {
    stopPostCommentCampaign()
      .then(reply)
      .catch(e => reply({ ok: false, error: e.message }));
    return true;
  }
  if (m.type === 'POST_COMMENT_GET_STATUS') {
    chrome.storage.local.get('postCommentLogs').then(({ postCommentLogs = [] }) => {
      reply({ ok: true, running: postCommentRunning, status: { ...postCommentStatus, running: postCommentRunning }, logs: Array.isArray(postCommentLogs) ? postCommentLogs : [] });
    }).catch(() => {
      reply({ ok: true, running: postCommentRunning, status: { ...postCommentStatus, running: postCommentRunning }, logs: [] });
    });
    return true;
  }
  if (m.type === 'POST_COMMENT_CLEAR_LOGS') {
    chrome.storage.local.set({ postCommentLogs: [] })
      .then(() => reply({ ok: true }))
      .catch(e => reply({ ok: false, error: e.message }));
    return true;
  }

  // ── Chotcare Unread Scanner & Zalo Bot messages (CHỈ DÀNH CHO ADMIN) ────────
  if (m.type === 'CHOTCARE_SCAN_CONTEXT') {
    (async () => {
      if (!(await isCurrentLicenseAdmin())) return reply({ active: false });
      const c = await chrome.storage.local.get(['chotcareEnabled', 'chotcareMonitorTabId']);
      reply({ active: Boolean(c?.chotcareEnabled) && sender?.tab?.id === c?.chotcareMonitorTabId });
    })().catch(() => reply({ active: false }));
    return true;
  }
  if (m.type === 'CHOTCARE_SCAN_STATUS') {
    serialChotcare(async () => {
      if (!(await isCurrentLicenseAdmin())) return reply({ ok: false });
      const c = await chrome.storage.local.get(['chotcareMonitorTabId', 'chotcareEnabled']);
      if (c?.chotcareEnabled && sender?.tab?.id === c?.chotcareMonitorTabId) {
        await chrome.storage.local.set({
          chotcareScanStatus: String(m.text || '').slice(0, 400),
          chotcareHeartbeat: Date.now()
        });
      }
      reply({ ok: true });
    }).catch(() => reply({ ok: false }));
    return true;
  }
  if (m.type === 'CHOTCARE_SCAN_REPORT') {
    serialChotcare(async () => {
      if (!(await isCurrentLicenseAdmin())) return reply({ ok: false, error: '⛔ Tính năng Thông báo Chotcare chỉ dành riêng cho tài khoản Admin.' });
      const c = await chrome.storage.local.get(['chotcareEnabled', 'chotcareMonitorTabId', 'chotcareOutbox', 'chotcareAccepted', 'chotcareAlerts']);
      if (!c?.chotcareEnabled || sender?.tab?.id !== c?.chotcareMonitorTabId) {
        return reply({ ok: false });
      }
      const accepted = Array.isArray(c.chotcareAccepted) ? [...c.chotcareAccepted] : [];
      if (!accepted.includes(m.id)) {
        const outbox = Array.isArray(c.chotcareOutbox) ? [...c.chotcareOutbox] : [];
        const alerts = Array.isArray(c.chotcareAlerts) ? [...c.chotcareAlerts] : [];
        const creds = await resolveChotcareBotCredentials();
        const hasBot = Boolean(creds.token && creds.chatId);
        if (hasBot && outbox.length >= 300) {
          return reply({ ok: false, error: 'Hàng đợi gửi Zalo Bot đầy (300 mục), hãy kiểm tra kết nối bot.' });
        }
        const safeText = String(m.text || '').slice(0, 2000);
        if (hasBot) {
          outbox.push({ id: m.id, text: safeText, nextTry: 0 });
        }
        alerts.unshift({
          id: m.id,
          accountName: String(m.accountName || '').slice(0, 120),
          count: Number(m.count || (Array.isArray(m.items) ? m.items.length : 0)),
          label: String(m.label || '').slice(0, 80),
          items: Array.isArray(m.items) ? m.items.slice(0, 25) : [],
          text: safeText,
          time: new Date().toLocaleString('vi-VN'),
          ts: Date.now(),
          handled: false
        });
        accepted.push(m.id);
        await chrome.storage.local.set({
          chotcareOutbox: outbox,
          chotcareAccepted: accepted.slice(-600),
          chotcareAlerts: alerts.slice(0, 100)
        });
      }
      reply({ ok: true });
      await flushChotcareOutbox();
    }).catch(() => reply({ ok: false }));
    return true;
  }
  if (m.type === 'CHOTCARE_OPEN_LOGIN') {
    serialChotcare(async () => {
      if (!(await isCurrentLicenseAdmin())) return reply({ ok: false, error: '⛔ Tính năng Thông báo Chotcare chỉ dành riêng cho tài khoản Admin.' });
      const tab = await chrome.tabs.create({ url: CHOTCARE_LOGIN_URL, active: true });
      if (tab?.id) await chrome.storage.local.set({ chotcareWorkTabId: tab.id }).catch(() => {});
      reply({ ok: true, tabId: tab?.id || null });
    }).catch(e => reply({ ok: false, error: e.message }));
    return true;
  }
  if (m.type === 'CHOTCARE_OPEN_WORK') {
    serialChotcare(async () => {
      if (!(await isCurrentLicenseAdmin())) return reply({ ok: false, error: '⛔ Tính năng Thông báo Chotcare chỉ dành riêng cho tài khoản Admin.' });
      const c = await chrome.storage.local.get(['chotcareWorkTabId', 'chotcareMonitorTabId']).catch(() => ({}));
      let work = await validChotcareTab(c.chotcareWorkTabId);
      if (!work || work.id === c.chotcareMonitorTabId) {
        work = await chrome.tabs.create({ url: CHOTCARE_HOME_URL, active: true });
        if (work?.id) await chrome.storage.local.set({ chotcareWorkTabId: work.id }).catch(() => {});
      } else {
        await chrome.tabs.update(work.id, { active: true }).catch(() => {});
      }
      reply({ ok: true, tabId: work?.id || null });
    }).catch(e => reply({ ok: false, error: e.message }));
    return true;
  }
  if (m.type === 'CHOTCARE_OPEN_MONITOR') {
    serialChotcare(async () => {
      if (!(await isCurrentLicenseAdmin())) return reply({ ok: false, error: '⛔ Tính năng Thông báo Chotcare chỉ dành riêng cho tài khoản Admin.' });
      const c = await chrome.storage.local.get('chotcareMonitorTabId').catch(() => ({}));
      const monitor = await validChotcareTab(c?.chotcareMonitorTabId);
      if (!monitor) {
        return reply({ ok: false, error: 'Chưa có tab quét Chốt Care. Hãy bật quét ở Bước 2 để mở.' });
      }
      await chrome.tabs.update(monitor.id, { active: true }).catch(() => {});
      reply({ ok: true, tabId: monitor.id });
    }).catch(e => reply({ ok: false, error: e.message }));
    return true;
  }
  if (m.type === 'CHOTCARE_LAUNCH') {
    serialChotcare(async () => {
      if (!(await isCurrentLicenseAdmin())) return reply({ ok: false, error: '⛔ Tính năng Thông báo Chotcare chỉ dành riêng cho tài khoản Admin.' });
      await ensureChotcareTabs(true);
      try { chrome.alarms.create(CHOTCARE_WATCHDOG_ALARM, { periodInMinutes: 0.5 }); } catch (_) {}
      const creds = await resolveChotcareBotCredentials();
      const statusMsg = (creds.token && creds.chatId)
        ? 'Đã bật. Đang chờ tab quét tải danh sách nick Chốt Care (sẽ tự báo về Zalo Bot).'
        : 'Đã bật (chưa gắn Zalo Bot). Đang chờ tab quét tải danh sách nick Chốt Care để hiển thị tại trang này.';
      await chrome.storage.local.set({ chotcareEnabled: true, chotcareScanStatus: statusMsg });
      reply({ ok: true, status: statusMsg });
    }).catch(e => reply({ ok: false, error: e.message }));
    return true;
  }
  if (m.type === 'CHOTCARE_STOP') {
    serialChotcare(async () => {
      if (!(await isCurrentLicenseAdmin())) return reply({ ok: false, error: '⛔ Tính năng Thông báo Chotcare chỉ dành riêng cho tài khoản Admin.' });
      try { await chrome.alarms.clear(CHOTCARE_WATCHDOG_ALARM); } catch (_) {}
      await chrome.storage.local.set({
        chotcareEnabled: false,
        chotcareScanStatus: 'Đã tắt. Hai tab Chốt Care được giữ nguyên.'
      });
      reply({ ok: true });
    }).catch(e => reply({ ok: false, error: e.message }));
    return true;
  }
  if (m.type === 'CHOTCARE_SAVE_CONFIG') {
    serialChotcare(async () => {
      if (!(await isCurrentLicenseAdmin())) return reply({ ok: false, error: '⛔ Tính năng Thông báo Chotcare chỉ dành riêng cho tài khoản Admin.' });
      await chrome.storage.local.set({
        chotcareToken: String(m.token || '').trim(),
        chotcareChatId: String(m.chatId || '').trim()
      });
      reply({ ok: true });
    }).catch(e => reply({ ok: false, error: e.message }));
    return true;
  }
  if (m.type === 'CHOTCARE_TEST_BOT') {
    serialChotcare(async () => {
      if (!(await isCurrentLicenseAdmin())) return reply({ ok: false, error: '⛔ Tính năng Thông báo Chotcare chỉ dành riêng cho tài khoản Admin.' });
      await sendChotcareZaloMessage(m.text || 'RIN CARE: Kết nối Zalo Bot thành công.');
      await appendChotcareLog('Đã gửi', m.text || 'RIN CARE: Kết nối Zalo Bot thành công.');
      reply({ ok: true });
    }).catch(e => reply({ ok: false, error: e.message }));
    return true;
  }
  if (m.type === 'CHOTCARE_PAIR_CHAT_ID') {
    (async () => {
      if (!(await isCurrentLicenseAdmin())) return { ok: false, error: '⛔ Tính năng Thông báo Chotcare chỉ dành riêng cho tài khoản Admin.' };
      return pairChotcareZaloChatId(m.token, m.code);
    })()
      .then(reply)
      .catch(e => reply({ ok: false, error: e.message }));
    return true;
  }
  if (m.type === 'CHOTCARE_PAIR_STOP') {
    if (chotcarePairController) {
      try { chotcarePairController.abort(); } catch (_) {}
      chotcarePairController = null;
    }
    reply({ ok: true });
    return true;
  }
  if (m.type === 'CHOTCARE_GET_STATE') {
    (async () => {
      if (!(await isCurrentLicenseAdmin())) return { ok: false, error: '⛔ Tính năng Thông báo Chotcare chỉ dành riêng cho tài khoản Admin.' };
      return getChotcareStateSnapshot();
    })()
      .then(reply)
      .catch(e => reply({ ok: false, error: e.message }));
    return true;
  }
  if (m.type === 'CHOTCARE_CLEAR_LOGS') {
    serialChotcare(async () => {
      if (!(await isCurrentLicenseAdmin())) return reply({ ok: false, error: '⛔ Tính năng Thông báo Chotcare chỉ dành riêng cho tài khoản Admin.' });
      await chrome.storage.local.set({ chotcareLogs: [], chotcareAlerts: [], chotcareOutbox: [] });
      reply({ ok: true });
    }).catch(e => reply({ ok: false, error: e.message }));
    return true;
  }
  if (m.type === 'CHOTCARE_TOGGLE_ALERT_HANDLED') {
    serialChotcare(async () => {
      if (!(await isCurrentLicenseAdmin())) return reply({ ok: false, error: '⛔ Tính năng Thông báo Chotcare chỉ dành riêng cho tài khoản Admin.' });
      const { chotcareAlerts = [] } = await chrome.storage.local.get('chotcareAlerts').catch(() => ({}));
      const next = (Array.isArray(chotcareAlerts) ? chotcareAlerts : []).map(a =>
        a && a.id === m.id ? { ...a, handled: !a.handled } : a
      );
      await chrome.storage.local.set({ chotcareAlerts: next });
      reply({ ok: true });
    }).catch(e => reply({ ok: false, error: e.message }));
    return true;
  }

  // WARMUP background runner messages
  if (m.type === 'WARMUP_EVENT') {
    if (m.event === 'log' && m.text) {
      broadcastWarmupMessage({
        type: 'WARMUP_LOG_EVENT',
        text: m.text,
        icon: '',
        time: m.time || new Date().toLocaleTimeString('vi-VN')
      });
    }
    reply({ ok: true });
    return true;
  }
  if (m.type === 'WARMUP_CHECKPOINT_DETECTED') {
    broadcastWarmupLog(`🚨 ${m.reason || 'Phát hiện Checkpoint / Đăng xuất Facebook'}`, '⛔');
    reply({ ok: true });
    return true;
  }
  if (m.type === 'WARMUP_MAIN_FILL_AND_POST') {
    const targetTabId = sender?.tab?.id || warmupCurrentTabId;
    if (!targetTabId || !m.text) {
      reply({ ok: false, error: 'Thiếu tabId hoặc nội dung bài viết' });
      return true;
    }
    chrome.scripting.executeScript({
      target: { tabId: targetTabId },
      world: 'MAIN',
      args: [String(m.text)],
      func: async (postText) => {
        const sleep = ms => new Promise(r => setTimeout(r, ms));
        const visible = e => {
          if (!e || !e.isConnected) return false;
          try {
            if (e.hidden || e.getAttribute('aria-hidden') === 'true') return false;
            if (e.closest('[hidden], [aria-hidden="true"]')) return false;
            const s = getComputedStyle(e);
            if (s.display === 'none' || s.visibility === 'hidden' || s.opacity === '0') return false;
            const rects = e.getClientRects();
            if (rects.length > 0 && (rects[0].width > 0 || rects[0].height > 0)) return true;
            if (e.offsetWidth > 0 || e.offsetHeight > 0 || e.offsetParent !== null) return true;
            if (typeof e.checkVisibility === 'function') {
              try { return e.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }); } catch (_) {}
            }
            return true;
          } catch (_) { return false; }
        };
        const label = e => {
          if (!e) return '';
          return (
            e.getAttribute('aria-label') ||
            e.placeholder ||
            e.getAttribute('data-placeholder') ||
            e.getAttribute('aria-placeholder') ||
            e.getAttribute('title') ||
            e.innerText ||
            e.textContent ||
            ''
          ).trim();
        };

        try {
          const dialogs = [...document.querySelectorAll('[role="dialog"], [aria-modal="true"]')].filter(visible);
          const dialog = dialogs.find(d =>
            (d.querySelector('[contenteditable="true"][role="textbox"]') || d.querySelector('[contenteditable="true"]')) &&
            (/tạo bài viết|create post|bạn đang nghĩ gì|what's on your mind/i.test(d.innerText || '') ||
             [...d.querySelectorAll('[role="button"], button')].some(b => /^(Đăng|Post|Tiếp|Next)$/i.test(label(b))))
          ) || dialogs.find(d =>
            (d.querySelector('[contenteditable="true"][role="textbox"]') || d.querySelector('[data-lexical-editor="true"]')) &&
            !/gửi tin nhắn|nhắn tin|messenger|chat/i.test(d.getAttribute('aria-label') || '')
          );

          if (!dialog) {
            return { ok: false, step: 'find_dialog', error: `Không tìm thấy hộp thoại Tạo bài viết (tổng dialog thấy: ${dialogs.length})` };
          }

          const editor =
            [...dialog.querySelectorAll('[contenteditable="true"][role="textbox"]')].find(visible) ||
            [...dialog.querySelectorAll('[data-lexical-editor="true"][contenteditable="true"]')].find(visible) ||
            [...dialog.querySelectorAll('[contenteditable="true"]')].find(visible) ||
            dialog.querySelector('[contenteditable="true"]');

          if (!editor) {
            return { ok: false, step: 'find_editor', error: 'Không tìm thấy ô nhập [contenteditable="true"] bên trong dialog' };
          }

          const placeCaret = () => {
            try { editor.focus(); } catch (_) {}
            try {
              const sel = window.getSelection();
              if (sel) {
                sel.removeAllRanges();
                const targetNode = editor.querySelector('p') || editor;
                const range = document.createRange();
                range.selectNodeContents(targetNode);
                range.collapse(false);
                sel.addRange(range);
              }
            } catch (_) {}
          };

          const getEdText = () => (editor.innerText || editor.textContent || '').replace(/[\u200b\u200c\u200d\ufeff]/g, '').trim();
          const hasInserted = () => getEdText().length >= Math.min(4, postText.trim().length);

          // Kích hoạt focus + click vào editor trong MAIN world
          try {
            const r = editor.getBoundingClientRect();
            const cx = Math.round(r.left + Math.min(80, r.width / 2)) || 200;
            const cy = Math.round(r.top + Math.min(25, r.height / 2)) || 200;
            ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click'].forEach(evtName => {
              editor.dispatchEvent(new MouseEvent(evtName, { bubbles: true, cancelable: true, view: window, clientX: cx, clientY: cy }));
            });
          } catch (_) {}
          placeCaret();
          await sleep(250);

          // Cách 1: ClipboardEvent 'paste' trực tiếp trong MAIN world (DataTransfer cùng realm với Facebook Lexical)
          try {
            const dt = new DataTransfer();
            dt.setData('text/plain', postText);
            const esc = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
            const htmlLines = postText.split('\n').map(l =>
              l.trim() ? `<p class="xdj266r x11i5rnm xat24cr x1mh8g0r x16tdsg8"><span data-lexical-text="true">${esc(l)}</span></p>` : '<p class="xdj266r x11i5rnm xat24cr x1mh8g0r x16tdsg8"><br></p>'
            ).join('');
            dt.setData('text/html', htmlLines);
            editor.dispatchEvent(new ClipboardEvent('paste', {
              clipboardData: dt,
              bubbles: true,
              cancelable: true,
              composed: true
            }));
            await sleep(600);
          } catch (_) {}

          // Cách 2: InputEvent 'beforeinput' (insertFromPaste & insertText) trong MAIN world
          if (!hasInserted()) {
            placeCaret();
            try {
              const dt = new DataTransfer();
              dt.setData('text/plain', postText);
              editor.dispatchEvent(new InputEvent('beforeinput', {
                inputType: 'insertFromPaste',
                dataTransfer: dt,
                data: postText,
                bubbles: true,
                cancelable: true,
                composed: true
              }));
            } catch (_) {}
            await sleep(400);
          }

          if (!hasInserted()) {
            placeCaret();
            try {
              editor.dispatchEvent(new InputEvent('beforeinput', {
                inputType: 'insertText',
                data: postText,
                bubbles: true,
                cancelable: true,
                composed: true
              }));
            } catch (_) {}
            await sleep(400);
          }

          // Cách 3: document.execCommand('insertText') với caret đặt trong thẻ <p>
          if (!hasInserted()) {
            placeCaret();
            try {
              document.execCommand('insertText', false, postText);
            } catch (_) {}
            await sleep(500);
          }

          // Cách 4: Chromium TextEvent 'textInput'
          if (!hasInserted()) {
            placeCaret();
            try {
              const te = document.createEvent('TextEvent');
              te.initTextEvent('textInput', true, true, window, postText, 0, '');
              editor.dispatchEvent(te);
            } catch (_) {}
            await sleep(500);
          }

          // Cách 5: Gọi trực tiếp React __reactProps$ onPaste nếu có
          if (!hasInserted()) {
            placeCaret();
            try {
              const rpKey = Object.keys(editor).find(k => k.startsWith('__reactProps$'));
              const rp = rpKey ? editor[rpKey] : null;
              if (rp && typeof rp.onPaste === 'function') {
                const dt = new DataTransfer();
                dt.setData('text/plain', postText);
                rp.onPaste({
                  clipboardData: dt,
                  currentTarget: editor,
                  target: editor,
                  preventDefault: () => {},
                  stopPropagation: () => {},
                  persist: () => {}
                });
                await sleep(500);
              }
            } catch (_) {}
          }

          if (!hasInserted()) {
            return {
              ok: false,
              step: 'fill_text',
              error: `Không chèn được chữ vào editor (tag=${editor.tagName}, ce=${editor.getAttribute('contenteditable')})`
            };
          }

          // Nudge editor để Facebook bật sáng nút Đăng
          try {
            editor.focus();
            editor.dispatchEvent(new InputEvent('input', { inputType: 'insertText', data: '', bubbles: true, composed: true }));
            editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'Shift', code: 'ShiftLeft', bubbles: true }));
            editor.dispatchEvent(new KeyboardEvent('keyup', { key: 'Shift', code: 'ShiftLeft', bubbles: true }));
          } catch (_) {}
          await sleep(600);

          // Tìm và bấm nút Tiếp / Đăng
          const POST_RE = /^(Đăng|Post|Đăng bài|Đăng bài viết|Publish)$/i;
          const NEXT_RE = /^(Tiếp|Tiếp tục|Next)$/i;
          let postBtn = null;

          for (let i = 0; i < 30; i++) {
            const btns = [...dialog.querySelectorAll('[role="button"], button')].filter(visible);
            const nextBtn = btns.find(b => NEXT_RE.test(label(b)) && !b.disabled && b.getAttribute('aria-disabled') !== 'true');
            if (nextBtn) {
              nextBtn.click();
              await sleep(800);
              continue;
            }
            const candidate = btns.find(b => POST_RE.test(label(b)));
            if (candidate) {
              const isDisabled = candidate.disabled || candidate.getAttribute('aria-disabled') === 'true';
              if (!isDisabled) {
                postBtn = candidate;
                break;
              }
              try {
                editor.focus();
                document.execCommand('insertText', false, ' ');
                await sleep(120);
                document.execCommand('delete', false, null);
                editor.dispatchEvent(new InputEvent('input', { inputType: 'deleteContentBackward', bubbles: true, composed: true }));
              } catch (_) {}
            }
            await sleep(500);
          }

          if (!postBtn) {
            return {
              ok: false,
              step: 'find_post_btn',
              error: 'Đã điền chữ nhưng nút Đăng chưa bật sáng (aria-disabled=true)',
              filledText: getEdText().slice(0, 40)
            };
          }

          try {
            postBtn.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, view: window }));
            postBtn.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, view: window }));
          } catch (_) {}
          postBtn.click();

          return { ok: true, step: 'clicked_post', filledText: getEdText().slice(0, 50) };
        } catch (err) {
          return { ok: false, step: 'exception', error: err?.message || String(err) };
        }
      }
    }).then(results => {
      reply(results?.[0]?.result || { ok: false, error: 'Không nhận được kết quả từ MAIN world' });
    }).catch(err => {
      reply({ ok: false, error: err?.message || String(err) });
    });
    return true;
  }
  if (m.type === 'WARMUP_SESSION_FINISHED') {
    reply({ ok: true });
    return true;
  }
  if (m.type === 'WARMUP_START') {
    if (warmupRunning) {
      console.warn('[Warmup] Bỏ qua lệnh WARMUP_START trùng lặp vì tiến trình đang chạy.');
      reply({ ok: true, running: true, alreadyRunning: true });
      return true;
    }
    abortAutoFbNotifyScanIfRunning('Đang chạy Nuôi tài khoản Facebook').then(() => {
      return runWarmupLoop(m.accountIds || [], m.config || {}, m.accounts || []);
    }).catch(err => {
      console.error('[Warmup] Lỗi chạy warmup:', err);
    });
    reply({ ok: true, running: true });
    return true;
  }
  if (m.type === 'WARMUP_STOP') {
    warmupStop = true;
    warmupRunning = false;
    if (warmupCurrentTabId) {
      chrome.tabs.sendMessage(warmupCurrentTabId, { type: 'STOP_WARMUP_SESSION' }).catch(() => {});
    }
    reply({ ok: true, stopped: true });
    return true;
  }
  if (m.type === 'WARMUP_CANCEL') {
    warmupStop = true;
    warmupRunning = false;
    if (warmupCurrentTabId) {
      chrome.tabs.sendMessage(warmupCurrentTabId, { type: 'STOP_WARMUP_SESSION' }).catch(() => {});
      chrome.tabs.remove(warmupCurrentTabId).catch(() => {});
      warmupCurrentTabId = null;
    }
    chrome.storage.local.set({
      warmupStatus: { running: false, currentIndex: 0, progressPercent: 0, cancelledAt: Date.now() }
    }).catch(() => {});
    try {
      if (!mapsScanRunning) chrome.power?.releaseKeepAwake?.();
    } catch (_) {}
    broadcastWarmupLog('🛑 Đã tắt hẳn chiến dịch nuôi tài khoản và đóng tab Facebook.', '🛑');
    broadcastWarmupMessage({
      type: 'WARMUP_STATUS_EVENT',
      status: { running: false, currentIndex: 0, progressPercent: 0 }
    });
    reply({ ok: true, cancelled: true });
    return true;
  }
  if (m.type === 'WARMUP_GET_STATUS') {
    reply({ ok: true, running: warmupRunning, tabId: warmupCurrentTabId });
    return true;
  }
  if (m.type === 'WARMUP_SHOW_TAB') {
    if (warmupCurrentTabId) {
      chrome.tabs.update(warmupCurrentTabId, { active: true }).catch(() => {});
      chrome.tabs.get(warmupCurrentTabId, (tab) => {
        if (tab && tab.windowId) chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
      });
    } else {
      chrome.tabs.create({ url: 'https://www.facebook.com/', active: true }, (tab) => {
        warmupCurrentTabId = tab?.id || null;
      });
    }
    reply({ ok: true });
    return true;
  }

  // MAPS: rinPower (keep awake control)
  if (m.type === 'rinPower') {
    (async () => {
      try {
        if (m.on) {
          chrome.power.requestKeepAwake('system');
          mapsPowerTab = sender.tab?.id || m.tabId;
          if (mapsPowerTab) await chrome.tabs.update(mapsPowerTab, { autoDiscardable: false }).catch(() => {});
        } else {
          chrome.power.releaseKeepAwake();
          mapsPowerTab = null;
        }
        reply({ ok: true });
      } catch (e) {
        reply({ ok: false, error: e.message });
      }
    })();
    return true;
  }

  // MAPS: rinPair (ghép Zalo bot qua mã)
  if (m.type === 'rinPair') {
    (async () => {
      try {
        const result = await mapsZaloApi(m.token, 'getUpdates', { timeout: '8' });
        const events = Array.isArray(result) ? result : [result];
        for (const e of events) {
          const msg = e?.message || e?.result?.message;
          if (msg?.text?.trim() === m.code && msg.chat?.chat_type === 'PRIVATE' && msg.chat.id) {
            reply({ ok: true, chat: String(msg.chat.id) });
            return;
          }
        }
        reply({ ok: true, chat: null });
      } catch (e) {
        reply({ ok: false, error: e.message });
      }
    })();
    return true;
  }

  // MAPS: rinTest (gửi thử tin nhắn Zalo)
  if (m.type === 'rinTest') {
    (async () => {
      try {
        const { rinZalo: c } = await chrome.storage.local.get('rinZalo');
        const token = String(m.token || c?.token || '').trim();
        const chat = String(m.chat || c?.chat || '').trim();
        if (!token || !chat) throw Error('Nhập Token và ghép Zalo trước.');
        await mapsZaloApi(token, 'sendMessage', {
          chat_id: chat,
          text: '✅ NTD Agency: Kết nối thử thành công!\nTiện ích sẽ tự động gửi thông báo khi hoàn tất chiến dịch, khi bị dừng/lỗi giữa chừng hoặc khi quét Google Maps xong.'
        });
        await chrome.storage.local.set({ rinDelivery: { at: Date.now(), ok: true, message: 'Zalo đã nhận tin nhắn thử thành công.' } });
        reply({ ok: true });
      } catch (e) {
        await chrome.storage.local.set({ rinDelivery: { at: Date.now(), ok: false, message: e.message } }).catch(() => {});
        reply({ ok: false, error: e.message });
      }
    })();
    return true;
  }

  // MAPS: rinNotify (xếp hàng gửi thông báo Zalo)
  if (m.type === 'rinNotify') {
    lockedMaps(async () => {
      const { rinZalo: c, rinQueue: q = [] } = await chrome.storage.local.get(['rinZalo', 'rinQueue']);
      if (!c?.enabled) return { ok: true, disabled: true };
      if (!q.some(x => x.id === m.id)) q.push({ id: m.id, text: String(m.text).slice(0, 2000), attempts: 0 });
      await chrome.storage.local.set({ rinQueue: q });
      await flushMapsQueue();
      return { ok: true };
    }).then(reply).catch(e => reply({ ok: false, error: e.message }));
    return true;
  }

  // CHECK: called from content script to verify campaign still active
  if (m.type === 'CHECK') {
    readCampaigns().then(campaigns => {
      const c = campaigns[m.accountId];
      const ok = c?.state === 'running' &&
        c.active?.token === m.token &&
        c.active?.tabId === sender.tab?.id;
      reply({ok});
    });
    return true;
  }

  // UPDATE_COOKIES: capture fresh cookies after successful auto-login
  if (m.type === 'UPDATE_COOKIES') {
    (async () => {
      const res = await autoSyncFacebookCookies(m.accountId);
      reply(res);
    })();
    return true;
  }

  // SYNC_COOKIES_NOW: quét và cập nhật cookies Facebook hiện tại vào tài khoản
  if (m.type === 'SYNC_COOKIES_NOW') {
    (async () => {
      const res = await autoSyncFacebookCookies(m.accountId || null);
      reply(res);
    })();
    return true;
  }

  // GET_DAILY_STATS: lấy thống kê bài đăng group trong ngày
  if (m.type === 'GET_DAILY_STATS') {
    (async () => {
      const stats = await readDailyStats();
      reply({ ok: true, today: getTodayDateStr(), stats });
    })();
    return true;
  }

  // FLUSH_TELEMETRY: đẩy ngay các số liệu chưa đồng bộ từ sổ cái Extension lên Supabase
  if (m.type === 'FLUSH_TELEMETRY') {
    (async () => {
      await sendWorkerTelemetry(true);
      reply({ ok: true });
    })();
    return true;
  }

  // RESET_DAILY_COUNT: đặt lại số bài đăng hôm nay của 1 tài khoản về 0 (chặn đối với Fanpage)
  if (m.type === 'RESET_DAILY_COUNT') {
    (async () => {
      const { accounts } = await chrome.storage.local.get('accounts');
      const targetAcc = (accounts || []).find(a => a.id === m.accountId);
      if (targetAcc?.type === 'fanpage') {
        reply({ ok: false, error: 'Chính sách an toàn: Không thể đặt lại số bài đăng trong ngày của Fanpage.' });
        return;
      }
      await resetDailyCount(m.accountId);
      reply({ ok: true });
    })();
    return true;
  }

  // RESET_ALL_DAILY_COUNT: đặt lại số bài đăng hôm nay của tài khoản cá nhân về 0 (bảo lưu Fanpage & sổ cái telemetry)
  if (m.type === 'RESET_ALL_DAILY_COUNT') {
    (async () => {
      await withDailyStatsLock(async () => {
        const stats = await readDailyStats();
        const today = getTodayDateStr();
        const preExistingPostsSum = sumTodayDailyPostStats(stats, today);
        await recordLocalTelemetryIncrement({ posts: 0 }, { preExistingPostsSum }).catch(() => {});

        const { accounts } = await chrome.storage.local.get('accounts');
        const fanpageIds = new Set((accounts || []).filter(a => a.type === 'fanpage').map(a => a.id));
        const newStats = {};
        for (const [id, val] of Object.entries(stats)) {
          if (fanpageIds.has(id)) {
            newStats[id] = val;
          }
        }
        await saveDailyStats(newStats);
      });
      reply({ ok: true });
    })();
    return true;
  }

  // ACTIVATE_ACCOUNT_SESSION: Nạp cookies của tài khoản vào Chrome và tùy chọn mở/làm mới tab Facebook
  if (m.type === 'ACTIVATE_ACCOUNT_SESSION') {
    (async () => {
      try {
        await abortAutoFbNotifyScanIfRunning('Đang mở/chuyển phiên tài khoản Facebook');
        let accounts = await readAccounts();
        let acc = accounts.find(a => a.id === m.accountId);
        if (!acc && m.accountData) {
          acc = m.accountData;
          accounts.push(acc);
          await saveAccounts(accounts);
        }
        if (!acc) throw new Error('Không tìm thấy tài khoản: ' + m.accountId);

        await withFacebookSessionLock(async () => {
        const activateSwitchSeq = beginSessionSwitch();
        activeSessionSwitchCount++;
        try {
          const parentAcc = acc?.type === 'fanpage' ? resolveFanpageParentAccount(acc, accounts) : null;
          const proxyToUse = m.bypassProxy ? null : (acc.proxy || parentAcc?.proxy || null);
          await ensureAccountProxyReady(proxyToUse, acc.name);

          const rawCookies = (acc.cookies && acc.cookies.trim()) ? acc.cookies : '';
          const cookieObj = rawCookies ? sanitizeFacebookCookieObj(parseUniversalCookies(rawCookies)) : {};
          const hasCookies = Boolean(cookieObj['c_user'] && cookieObj['xs']);
          const hasCompleteCookies = hasCompleteFacebookCookies(cookieObj);
          const hasCredentials = Boolean(acc.password && (acc.email || acc.fbId));
          const hasDatrInAcc = Boolean(cookieObj['datr']);

          // 1. Nếu có tab Facebook đang mở, tạm chuyển sang about:blank để ngắt các kết nối nền của phiên cũ gây logout tự động
          const existingFbTabs = await parkOpenFacebookTabs();

          // Nếu có yêu cầu mở Facebook và nick chưa có bất kỳ cookies nào nhưng có Mật khẩu -> tự động đăng nhập luôn không để tab đứng yên
          if (m.openFacebookTab && hasCredentials && !hasCookies && acc.type !== 'fanpage') {
            let reuseTabId = null;
            if (m.tabId) {
              const targetedTab = await chrome.tabs.get(m.tabId).catch(() => null);
              if (targetedTab) reuseTabId = targetedTab.id;
            } else if (existingFbTabs.length > 0) {
              reuseTabId = existingFbTabs[0].id;
              for (let i = 1; i < existingFbTabs.length; i++) {
                try { await chrome.tabs.remove(existingFbTabs[i].id); } catch (_) {}
              }
            }
            const loginRes = await performFacebookLogin({
              email: acc.email || acc.fbId,
              password: acc.password,
              twoFactor: acc.twoFactor || null,
              proxy: m.bypassProxy ? '' : proxyToUse,
              existingAccountId: acc.id,
              accountName: acc.name,
              targetTabId: reuseTabId,
              openFacebookTab: true,
              keepSession: true,
              _holdsSessionLock: true,
              isBackground: !!m.background || m.activeTab === false
            });
            if (loginRes?.ok) {
              currentSessionAccountId = acc.id;
              if (!m.background) await clearAccountAutoReloginCooldown(acc.id).catch(() => {});
              reply({
                ok: true,
                accountId: acc.id,
                accountName: acc.name,
                cUser: loginRes.cUser || acc.fbId || 'N/A',
                injectedCount: 0,
                tabId: loginRes.tabId || null,
                hasCookies: true,
                autoRelogged: true,
                cookies: loginRes.cookies
              });
            } else {
              reply({
                ok: false,
                attemptedAutoLogin: true,
                error: loginRes?.error || 'Tự động đăng nhập Facebook thất bại.'
              });
            }
            return;
          }

          // 2. Xóa sạch 100% cookies Facebook cũ + storage Comet cũ để không bị dính nick cũ
          await clearFacebookCookiesOnly(!hasDatrInAcc && hasCookies);
          await clearFacebookStorageForSwitch();
          await new Promise(r => setTimeout(r, 250));

          let injected = [];
          if (hasCookies) {
            // 3. Nạp cookies sạch tài khoản mới vào
            injected = await injectCookies(cookieObj);
            await new Promise(r => setTimeout(r, 350));
            currentSessionAccountId = acc.id;
          } else {
            currentSessionAccountId = null;
          }

          // 3.1. Thiết lập hoặc xóa cookie i_user cho Fanpage
          const pageId = (acc.type === 'fanpage') ? String(acc.pageId || acc.fbId || '') : null;
          if (acc.type === 'fanpage' && pageId) {
            const targetUrls = [
              'https://www.facebook.com/',
              'https://m.facebook.com/',
              'https://web.facebook.com/',
              'https://facebook.com/'
            ];
            for (const targetUrl of targetUrls) {
              await chrome.cookies.set({
                url: targetUrl,
                domain: '.facebook.com',
                name: 'i_user',
                value: pageId,
                path: '/',
                secure: true,
                sameSite: 'no_restriction'
              }).catch(() => {});
            }
          } else {
            for (const targetUrl of ['https://www.facebook.com/', 'https://m.facebook.com/', 'https://facebook.com/']) {
              await chrome.cookies.remove({ url: targetUrl, name: 'i_user' }).catch(() => {});
            }
          }

          // 4. Kiểm tra xác nhận c_user trên Chrome
          const fbCookies = await chrome.cookies.getAll({ domain: 'facebook.com' }).catch(() => []);
          const cUser = fbCookies.find(c => c.name === 'c_user')?.value;

          // 5. Nếu có yêu cầu mở/làm mới tab Facebook
          let mainTab = null;
          if (m.openFacebookTab) {
            const customTarget = (typeof m.targetUrl === 'string' && /^https:\/\/(?:[a-z0-9-]+\.)?(?:facebook\.com|fb\.com|messenger\.com)\//i.test(m.targetUrl.trim()))
              ? m.targetUrl.trim()
              : '';
            const targetUrl = customTarget || ((acc.type === 'fanpage' && pageId)
              ? `https://www.facebook.com/${pageId}`
              : (hasCookies
                  ? `https://www.facebook.com/?_r=${Date.now()}`
                  : `https://www.facebook.com/login.php?next=https%3A%2F%2Fwww.facebook.com%2F`));

            if (existingFbTabs.length > 0) {
              mainTab = existingFbTabs[0];
              const isBg = !!m.background || m.activeTab === false;
              if (m.tabId) {
                const targetedTab = await chrome.tabs.get(m.tabId).catch(() => null);
                if (targetedTab) mainTab = targetedTab;
              }
              await chrome.tabs.update(mainTab.id, { url: targetUrl, active: !isBg });
              if (!isBg && mainTab.windowId) {
                chrome.windows.update(mainTab.windowId, { focused: true }).catch(() => {});
              }
              if (mainTab?.id) {
                chrome.tabs.update(mainTab.id, { autoDiscardable: false }).catch(() => {});
              }
              for (let i = 1; i < existingFbTabs.length; i++) {
                try { await chrome.tabs.remove(existingFbTabs[i].id); } catch (_) {}
              }
            } else {
              const isBg = !!m.background || m.activeTab === false;
              mainTab = await chrome.tabs.create({ url: targetUrl, active: !isBg });
              if (!isBg && mainTab?.windowId) {
                chrome.windows.update(mainTab.windowId, { focused: true }).catch(() => {});
              }
              if (mainTab?.id) {
                chrome.tabs.update(mainTab.id, { autoDiscardable: false }).catch(() => {});
              }
            }

            // Nếu là Fanpage: tự động bấm chuyển profile sang Fanpage trên tab vừa mở
            if (acc.type === 'fanpage' && pageId && mainTab?.id) {
              (async () => {
                try {
                  const endWait = Date.now() + 15000;
                  while (Date.now() < endWait) {
                    const t = await chrome.tabs.get(mainTab.id).catch(() => null);
                    if (t?.status === 'complete') break;
                    await new Promise(r => setTimeout(r, 400));
                  }
                  await new Promise(r => setTimeout(r, 1000));
                  await chrome.scripting.executeScript({
                    target: { tabId: mainTab.id },
                    func: runPageProfileSwitcher,
                    args: [String(pageId), String(acc.name || '')]
                  }).catch(() => {});
                  if (customTarget) {
                    await sleepMs(1400);
                    const afterTab = await chrome.tabs.get(mainTab.id).catch(() => null);
                    if (afterTab?.url && !afterTab.url.includes(customTarget.replace(/^https?:\/\/[^/]+/, '').split('?')[0])) {
                      await chrome.tabs.update(mainTab.id, { url: customTarget }).catch(() => {});
                    }
                  }
                } catch (_) {}
              })();
            }

            // Nếu nick có lưu Mã PIN Messenger và đang mở link Messenger -> tự điền PIN sau khi trang tải
            if (acc.messengerPin && mainTab?.id && /\/(?:messages|e2ee)\b/i.test(targetUrl)) {
              (async () => {
                try {
                  await waitForTabLoadComplete(mainTab.id, 15000);
                  await sleepMs(1800);
                  await handleMessengerPinOnTab(mainTab.id, acc.messengerPin, false);
                } catch (_) {}
              })();
            }

            // Kiểm tra thực tế sau khi tab Facebook tải xong: nếu cookie đã chết và Facebook hiện form đăng nhập -> tự động điền Pass + 2FA ngay trên tab này
            if (hasCredentials && acc.type !== 'fanpage' && mainTab?.id) {
              await waitForTabLoadComplete(mainTab.id, 12000);
              await new Promise(r => setTimeout(r, 900));
              const tabAuth = await inspectTabFacebookAuthState(mainTab.id);
              const liveCookiesAfterLoad = await chrome.cookies.getAll({ domain: 'facebook.com' }).catch(() => []);
              const liveCUserAfterLoad = liveCookiesAfterLoad.find(c => c.name === 'c_user')?.value;

              const shouldAutoLogin =
                !hasCookies ||
                !liveCUserAfterLoad ||
                tabAuth.isLoggedOut ||
                tabAuth.hasSavedProfile ||
                tabAuth.hasPasswordInput ||
                tabAuth.hasEmailInput ||
                tabAuth.hasSwitchAccountBtn;

              if (shouldAutoLogin) {
                const loginRes = await performFacebookLogin({
                  email: acc.email || acc.fbId,
                  password: acc.password,
                  twoFactor: acc.twoFactor || null,
                  proxy: m.bypassProxy ? '' : proxyToUse,
                  existingAccountId: acc.id,
                  accountName: acc.name,
                  targetTabId: mainTab.id,
                  openFacebookTab: true,
                  keepSession: true,
                  _holdsSessionLock: true,
                  isBackground: !!m.background || m.activeTab === false
                });
                if (loginRes?.ok) {
                  currentSessionAccountId = acc.id;
                  if (!m.background) await clearAccountAutoReloginCooldown(acc.id).catch(() => {});
                  reply({
                    ok: true,
                    accountId: acc.id,
                    accountName: acc.name,
                    cUser: loginRes.cUser || cUser || acc.fbId || 'N/A',
                    injectedCount: injected.length,
                    tabId: loginRes.tabId || mainTab.id,
                    hasCookies: true,
                    autoRelogged: true,
                    cookies: loginRes.cookies
                  });
                } else {
                  reply({
                    ok: false,
                    attemptedAutoLogin: true,
                    error: loginRes?.error || 'Cookies đã hết hạn và không thể tự động đăng nhập lại.'
                  });
                }
                return;
              }
            }
          }

          if (!m.background) await clearAccountAutoReloginCooldown(acc.id).catch(() => {});
          reply({
            ok: true,
            accountId: acc.id,
            accountName: acc.name,
            cUser: cUser || acc.fbId || 'N/A',
            injectedCount: injected.length,
            tabId: mainTab?.id || null,
            hasCookies
          });
        } finally {
          activeSessionSwitchCount = Math.max(0, activeSessionSwitchCount - 1);
          endSessionSwitch(activateSwitchSeq, 2500);
        }
        });
      } catch (err) {
        reply({ ok: false, error: err.message, proxyError: Boolean(err?.isProxyError) });
      }
    })();
    return true;
  }

  // CLEAR_FACEBOOK_SESSION: Đăng xuất hoàn toàn session Facebook trên Chrome và mở trang đăng nhập mới
  if (m.type === 'CLEAR_FACEBOOK_SESSION' || m.type === 'LOGOUT_FACEBOOK') {
    (async () => {
      try {
        isSwitchingSession = true;
        currentSessionAccountId = null;
        await clearFacebookCookiesOnly(false);

        if (m.openLoginTab !== false) {
          const loginUrl = 'https://www.facebook.com/login.php?next=https%3A%2F%2Fwww.facebook.com%2F';
          const allTabs = await chrome.tabs.query({}).catch(() => []);
          const existingFbTabs = allTabs.filter(t => t.url && (t.url.includes('facebook.com') || t.url.includes('fb.com')));
          if (existingFbTabs.length > 0) {
            await chrome.tabs.update(existingFbTabs[0].id, { url: loginUrl, active: true });
            for (let i = 1; i < existingFbTabs.length; i++) {
              try { await chrome.tabs.remove(existingFbTabs[i].id); } catch (_) {}
            }
          } else {
            await chrome.tabs.create({ url: loginUrl, active: true });
          }
        }
        reply({ ok: true });
      } catch (e) {
        reply({ ok: false, error: e.message });
      } finally {
        setTimeout(() => { isSwitchingSession = false; }, 1000);
      }
    })();
    return true;
  }

  // GET_FACEBOOK_COOKIES: Lấy toàn bộ cookies Facebook hiện tại trên Chrome cho Web Platform
  if (m.type === 'GET_FACEBOOK_COOKIES') {
    (async () => {
      try {
        const allCookies = await chrome.cookies.getAll({}).catch(() => []);
        const fbCookies = allCookies.filter(c =>
          c.domain && (c.domain.includes('facebook.com') || c.domain.includes('fb.com'))
        );
        const cookieMap = new Map();
        for (const ck of fbCookies) {
          if (!cookieMap.has(ck.name) || ck.domain.startsWith('.')) {
            cookieMap.set(ck.name, ck);
          }
        }
        const cUser = cookieMap.get('c_user')?.value;
        const xs = cookieMap.get('xs')?.value;
        const cookieStr = [...cookieMap.values()]
      .filter(c => !TOXIC_FB_COOKIE_NAMES.has(String(c.name || '').toLowerCase()))
      .map(c => `${c.name}=${c.value}`)
      .join('; ');
        reply({ ok: true, cUser, xs, cookieStr, count: cookieMap.size });
      } catch (e) {
        reply({ ok: false, error: e.message });
      }
    })();
    return true;
  }

  // ── UNIVERSAL COOKIES PROXIES (Cho phép Web Platform gọi chrome.cookies gốc) ──
  if (m.type === 'UNIVERSAL_COOKIES_GET') {
    (async () => {
      try {
        const res = await chrome.cookies.get(m.details || {});
        reply({ ok: true, result: res });
      } catch (e) { reply({ ok: false, error: e.message }); }
    })();
    return true;
  }
  if (m.type === 'UNIVERSAL_COOKIES_GET_ALL') {
    (async () => {
      try {
        const res = await chrome.cookies.getAll(m.details || {});
        reply({ ok: true, result: res });
      } catch (e) { reply({ ok: false, error: e.message }); }
    })();
    return true;
  }
  if (m.type === 'UNIVERSAL_COOKIES_GET_STORES') {
    (async () => {
      try {
        const res = await chrome.cookies.getAllCookieStores();
        reply({ ok: true, result: res });
      } catch (e) { reply({ ok: false, error: e.message }); }
    })();
    return true;
  }
  if (m.type === 'UNIVERSAL_COOKIES_SET') {
    (async () => {
      try {
        const res = await chrome.cookies.set(m.details || {});
        reply({ ok: true, result: res });
      } catch (e) { reply({ ok: false, error: e.message }); }
    })();
    return true;
  }
  if (m.type === 'UNIVERSAL_COOKIES_REMOVE') {
    (async () => {
      try {
        const res = await chrome.cookies.remove(m.details || {});
        reply({ ok: true, result: res });
      } catch (e) { reply({ ok: false, error: e.message }); }
    })();
    return true;
  }

  // ── GROUP_SEARCH Runner Messages ───────────────────────────────────────────
  if (m.type === 'GROUP_SEARCH_START' || m.type === 'GROUP_SEARCH_STOP' || m.type === 'GROUP_SEARCH_GET_STATUS' || m.type === 'GROUP_SEARCH_SHOW_TAB') {
    const isWebRuntime = (typeof window !== 'undefined' && window.chrome?.runtime?.id === 'ntd-agency-webapp');
    if (isWebRuntime) {
      reply({
        ok: false,
        webFallback: true,
        extensionUnsupported: true,
        running: false,
        error: 'Web runtime cannot script cross-origin Facebook tabs directly.'
      });
      return true;
    }
  }
  if (m.type === 'GROUP_SEARCH_START') {
    abortAutoFbNotifyScanIfRunning('Đang quét nhóm Facebook theo từ khóa').then(() => {
      return runGroupSearchLoop(m.params || {});
    }).catch(err => {
      console.error('[GroupSearch] Lỗi bắt đầu quét:', err);
    });
    reply({ ok: true, running: true });
    return true;
  }
  if (m.type === 'GROUP_SEARCH_STOP') {
    reply(stopGroupSearchScan());
    return true;
  }
  if (m.type === 'GROUP_SEARCH_GET_STATUS') {
    reply({ ok: true, running: groupSearchRunning, tabId: groupSearchCurrentTabId });
    return true;
  }
  if (m.type === 'GROUP_SEARCH_SHOW_TAB') {
    if (groupSearchCurrentTabId) {
      chrome.tabs.update(groupSearchCurrentTabId, { active: true }).catch(() => {});
    }
    reply({ ok: true });
    return true;
  }
  if (m.type === 'RELOAD_EXTENSION') {
    try {
      reply({ ok: true });
      setTimeout(() => {
        try { chrome.runtime.reload(); } catch (_) {}
      }, 120);
    } catch (e) {
      reply({ ok: false, error: e.message });
    }
    return true;
  }

  // ── UNIVERSAL TABS & SCRIPTING PROXIES ─────────────────────────────────────
  if (m.type === 'UNIVERSAL_TABS_CREATE') {
    (async () => {
      try {
        const tab = await chrome.tabs.create({ url: m.url, active: Boolean(m.active) });
        reply({ ok: true, tabId: tab.id, tab });
      } catch (e) {
        reply({ ok: false, error: e.message });
      }
    })();
    return true;
  }
  if (m.type === 'UNIVERSAL_TABS_UPDATE') {
    (async () => {
      try {
        const tab = await chrome.tabs.update(m.tabId, m.props || {});
        reply({ ok: true, tab });
      } catch (e) {
        reply({ ok: false, error: e.message });
      }
    })();
    return true;
  }
  if (m.type === 'UNIVERSAL_TABS_GET') {
    (async () => {
      try {
        const tab = await chrome.tabs.get(m.tabId);
        reply({ ok: true, tab });
      } catch (e) {
        reply({ ok: false, error: e.message });
      }
    })();
    return true;
  }
  if (m.type === 'UNIVERSAL_TABS_REMOVE') {
    (async () => {
      try {
        await chrome.tabs.remove(m.tabId);
        reply({ ok: true });
      } catch (e) {
        reply({ ok: false, error: e.message });
      }
    })();
    return true;
  }
  if (m.type === 'UNIVERSAL_TABS_SEND_MESSAGE') {
    (async () => {
      try {
        const res = await chrome.tabs.sendMessage(m.tabId, m.message);
        reply(res || { ok: true });
      } catch (e) {
        reply({ ok: false, error: e.message });
      }
    })();
    return true;
  }
  if (m.type === 'UNIVERSAL_SCRIPTING_EXECUTE') {
    (async () => {
      try {
        const opts = m.opts || {};
        const tabId = opts.target?.tabId;
        if (!tabId) {
          reply({ ok: false, error: 'Chưa có tabId.' });
          return;
        }

        if (Array.isArray(opts.files) && opts.files.length > 0) {
          const res = await chrome.scripting.executeScript({
            target: { tabId },
            world: opts.world || 'ISOLATED',
            files: opts.files
          });
          reply({ ok: true, result: res?.[0]?.result });
          return;
        }

        if (opts.funcCode) {
          const res = await chrome.scripting.executeScript({
            target: { tabId },
            world: opts.world || 'ISOLATED',
            func: (codeStr, args) => {
              try {
                const fn = new Function('return (' + codeStr + ')')();
                return fn.apply(null, args || []);
              } catch (e) {
                return null;
              }
            },
            args: [opts.funcCode, opts.args || []]
          });
          reply({ ok: true, result: res?.[0]?.result });
          return;
        }

        reply({ ok: false, error: 'Không có hàm hoặc file để thực thi.' });
      } catch (e) {
        reply({ ok: false, error: e.message });
      }
    })();
    return true;
  }

  // DO_LOGIN: auto-login with email/password, capture cookies
  if (m.type === 'DO_LOGIN') {
    const isAllowed = (sender.id === chrome.runtime.id) || !!sender.isExternal;
    if (!isAllowed) { reply({ ok: false, error: 'Không được phép.' }); return true; }

    performFacebookLogin(m).then(reply).catch(e => {
      reply({ ok: false, error: e.message });
    });
    return true;
  }


  // Privileged commands
  const run = async () => {
    if (m.type === 'ACTIVATE_ACCOUNT_SESSION') {
      const accounts = await readAccounts();
      const acc = accounts.find(a => a.id === m.accountId);
      const parentAcc = (acc?.type === 'fanpage' && acc.parentAccountId)
        ? accounts.find(a => a.id === acc.parentAccountId)
        : null;
      const proxyToUse = m.bypassProxy ? null : (acc?.proxy || parentAcc?.proxy || null);
      await ensureAccountProxyReady(proxyToUse, acc?.name || '');
      const res = await activateAccountSessionDirectly(m.accountId, m.openFacebookTab);
      const pageId = (acc?.type === 'fanpage') ? String(acc.pageId || acc.fbId || '') : null;
      if (acc?.type === 'fanpage' && pageId && res?.tabId) {
        currentActiveFacebookProfileId = pageId;
        // Đợi tab Facebook tải xong giao diện và tự động bấm chuyển đổi Profile sang Fanpage Pro5
        await waitForTabLoaded(res.tabId, 15000);
        await new Promise(r => setTimeout(r, 1500));
        await chrome.scripting.executeScript({
          target: { tabId: res.tabId },
          func: runPageProfileSwitcher,
          args: [pageId, String(acc.name || '')]
        }).catch(err => console.warn('[FanpageSwitch] Lỗi executeScript trên tab mở trực tiếp:', err));
      } else if (acc && acc.type !== 'fanpage') {
        currentActiveFacebookProfileId = acc.fbId || res?.cUser;
      }
      return res;
    }

    if (['START_ALL', 'START_ONE', 'STOP_ALL', 'STOP_ONE', 'NEXT', 'PAUSE_ALL', 'PAUSE_ONE', 'RESUME_ALL', 'RESUME_ONE', 'SCHEDULE_UPSERT_BATCH', 'SCHEDULE_UPDATE', 'SCHEDULE_DELETE', 'SCHEDULE_CLEAR_ALL', 'SCHEDULE_RUN_NOW'].includes(m.type) && !fromPanel) {
      throw new Error('Không được phép.');
    }

    // ── START_ALL: start campaigns for all accounts ──────────────────────────
    if (m.type === 'START_ALL') {
      await abortAutoFbNotifyScanIfRunning('Đang chạy chiến dịch Đăng bài Facebook');
      return await executeStartAllCampaign(m.data, { preserveDraft: false });
    }

    // ── Multi-Milestone Auto Post Scheduler commands ─────────────────────────
    if (m.type === 'SCHEDULE_GET_ALL') {
      const jobs = await syncScheduleAlarms();
      return { ok: true, jobs };
    }

    if (m.type === 'SCHEDULE_UPSERT_BATCH') {
      return await withScheduleLock(async () => {
        const incomingJobs = Array.isArray(m.jobs) ? m.jobs : [];
        if (!incomingJobs.length) throw new Error('Không có mốc lịch nào để lưu.');
        const existingJobs = await readScheduledJobs();
        const mapById = new Map(existingJobs.map(j => [j.id, j]));
        for (const j of incomingJobs) {
          if (j?.id) mapById.set(j.id, j);
        }
        const mergedJobs = Array.from(mapById.values())
          .sort((a, b) => {
            const aDone = (!a.enabled || a.completed || a.state === 'done') ? 1 : 0;
            const bDone = (!b.enabled || b.completed || b.state === 'done') ? 1 : 0;
            if (aDone !== bDone) return aDone - bDone;
            return (a.nextRunAt || a.lastRunAt || 0) - (b.nextRunAt || b.lastRunAt || 0);
          })
          .slice(0, 300);

        const existingPics = await readScheduledPictures();
        const combinedPics = { ...existingPics, ...(m.picturesMap && typeof m.picturesMap === 'object' ? m.picturesMap : {}) };
        const prunedPics = pruneUnreferencedScheduledPictures(mergedJobs, combinedPics);

        await saveScheduledPictures(prunedPics);
        await saveScheduledJobs(mergedJobs);
        await syncScheduleAlarmsUnlocked();
        return { ok: true, jobs: await readScheduledJobs() };
      });
    }

    if (m.type === 'SCHEDULE_UPDATE') {
      return await withScheduleLock(async () => {
        const jobs = await readScheduledJobs();
        const idx = jobs.findIndex(j => j.id === m.jobId);
        if (idx < 0) throw new Error('Không tìm thấy mốc lịch hẹn.');
        const job = { ...jobs[idx] };
        const patch = (m.patch && typeof m.patch === 'object') ? m.patch : {};

        if (typeof patch.label === 'string') job.label = patch.label.trim() || job.label;
        if (typeof patch.timeHM === 'string') job.timeHM = patch.timeHM.trim();
        if (typeof patch.dateStr === 'string') job.dateStr = patch.dateStr.trim();
        if (patch.scheduleType === 'once' || patch.scheduleType === 'daily') {
          job.scheduleType = patch.scheduleType;
        }
        if (typeof patch.enabled === 'boolean') {
          job.enabled = patch.enabled;
        }

        const timeOrModeChanged = ['timeHM', 'dateStr', 'scheduleType'].some(k => k in patch);
        if (job.enabled) {
          if (timeOrModeChanged || patch.enabled === true || job.completed || !job.nextRunAt) {
            const calc = computeInitialNextRunAt({
              scheduleType: job.scheduleType,
              dateStr: job.dateStr,
              timeHM: job.timeHM,
              nowMs: Date.now()
            });
            if (!calc.ok) throw new Error(calc.error);
            job.timeHM = calc.timeHM;
            job.dateStr = calc.dateStr;
            job.nextRunAt = calc.nextRunAt;
            job.runAt = job.scheduleType === 'once' ? calc.nextRunAt : 0;
            job.completed = false;
            job.deferredUntil = 0;
            job.lastError = '';
            job.state = 'waiting';
            job.lastStatusNote = '';
            if (job.scheduleType === 'once') {
              job.runCount = 0;
            }
          }
        } else {
          job.state = job.completed ? 'done' : 'paused';
          job.deferredUntil = 0;
        }

        jobs[idx] = job;
        await saveScheduledJobs(jobs);
        await syncScheduleAlarmsUnlocked();
        return { ok: true, jobs: await readScheduledJobs() };
      });
    }

    if (m.type === 'SCHEDULE_DELETE') {
      return await withScheduleLock(async () => {
        const jobs = await readScheduledJobs();
        const nextJobs = jobs.filter(j => j.id !== m.jobId);
        const pics = await readScheduledPictures();
        await saveScheduledPictures(pruneUnreferencedScheduledPictures(nextJobs, pics));
        await saveScheduledJobs(nextJobs);
        await syncScheduleAlarmsUnlocked();
        return { ok: true, jobs: await readScheduledJobs() };
      });
    }

    if (m.type === 'SCHEDULE_CLEAR_ALL') {
      return await withScheduleLock(async () => {
        await saveScheduledJobs([]);
        await saveScheduledPictures({});
        await syncScheduleAlarmsUnlocked();
        return { ok: true, jobs: [] };
      });
    }

    if (m.type === 'SCHEDULE_RUN_NOW') {
      return await withScheduleLock(async () => {
        const res = await executeScheduledJobUnlocked(m.jobId, { manual: true });
        if (!res.ok) throw new Error(res.error || 'Không thể chạy lịch hẹn lúc này.');
        return res;
      });
    }

    // ── START_ONE: start campaign for single account ─────────────────────────
    if (m.type === 'START_ONE') {
      await abortAutoFbNotifyScanIfRunning('Đang chạy chiến dịch Đăng bài Facebook');
      const {accountId} = m;
      const accounts = await readAccounts();
      const acc = accounts.find(a => a.id === accountId);
      if (!acc) throw new Error('Tài khoản không tồn tại.');

      const campaigns = await readCampaigns();
      try { await chrome.alarms.clear('tick_' + accountId); } catch (_) {}

      const rawD = m.data;
      const allPosts = (rawD.posts && Array.isArray(rawD.posts) && rawD.posts.length > 0)
        ? rawD.posts
        : [{ id: 1, text: rawD.text, picture: rawD.picture }];
      const resolvedOne = resolveAssignedPostForAccount(allPosts, rawD.accountPostMap, accountId, {
        text: rawD.text,
        picture: rawD.picture,
        background: rawD.background,
        postLinkMode: rawD.postLinkMode
      });
      const postIdx = resolvedOne.effectivePostIdx;
      const { postText, postBg, postPic, postLinkMode } = resolvedOne;

      if (!postText?.trim()) throw new Error(`Bài ${postIdx + 1} chưa có nội dung. Hãy nhập nội dung bài viết.`);
      if (postText.length > 20000) throw new Error(`Nội dung Bài ${postIdx + 1} tối đa 20.000 ký tự.`);
      const bannedViolationsOne = findBannedWords(postText);
      if (bannedViolationsOne.length > 0) {
        const uniqueBanned = [...new Set(bannedViolationsOne.map(b => b.word))];
        throw new Error(`Nội dung Bài ${postIdx + 1} chứa từ cấm vi phạm chính sách Facebook: ${uniqueBanned.join(', ')}. Hãy xóa các từ này trước khi đăng!`);
      }
      const gapMin = Number(rawD.gapMin ?? rawD.gap ?? 180);
      if (!Number.isFinite(gapMin) || gapMin < 60) throw new Error('Khoảng cách tối thiểu 60 giây.');
      const gapMax = Number(rawD.gapMax ?? gapMin);
      if (!Number.isFinite(gapMax) || gapMax < gapMin) throw new Error('Khoảng cách tối đa phải lớn hơn hoặc bằng khoảng cách tối thiểu.');
      if (!['preview', 'auto'].includes(rawD.mode)) throw new Error('Chế độ không hợp lệ.');
      const breakAfter = rawD.breakAfter ? Math.max(1, Number(rawD.breakAfter)) : 5;
      const breakMinutes = rawD.breakMinutes ? Math.max(1, Number(rawD.breakMinutes)) : 10;
      const maxPosts = rawD.maxPosts ? Math.max(0, Number(rawD.maxPosts)) : 0;
      const enableDailyLimit = rawD.enableDailyLimit !== undefined ? !!rawD.enableDailyLimit : true;
      const dailyLimit = rawD.dailyLimit ? Math.max(1, Number(rawD.dailyLimit)) : 20;
      const accountDailyLimits = normalizeAccountDailyLimits(rawD.accountDailyLimits);
      const randomTag = rawD.randomTag !== undefined ? !!rawD.randomTag : true;
      const humanBehavior = rawD.humanBehavior !== undefined ? !!rawD.humanBehavior : true;
      const enableBreak = rawD.enableBreak !== undefined ? !!rawD.enableBreak : true;
      const autoSkipOnError = rawD.autoSkipOnError !== undefined ? !!rawD.autoSkipOnError : true;
      const autoRemoveFailedGroup = rawD.autoRemoveFailedGroup !== undefined ? !!rawD.autoRemoveFailedGroup : true;
      const autoJoinGroup = !!rawD.autoJoinGroup;
      const autoJoinGroupRate = normalizeAutoJoinGroupRate(rawD.autoJoinGroupRate, 30);
      const d = {
        ...rawD,
        gap: gapMin,
        gapMin,
        gapMax,
        randomTag,
        humanBehavior,
        autoSkipOnError,
        autoRemoveFailedGroup,
        autoJoinGroup,
        autoJoinGroupRate,
        enableBreak,
        breakAfter,
        breakMinutes,
        maxPosts,
        enableDailyLimit,
        dailyLimit,
        accountDailyLimits
      };
      if (!Number.isFinite(d.at)) throw new Error('Thời gian không hợp lệ.');

      let groupLinks = '';
      if (rawD.groupSourceMode === 'categories') {
        groupLinks = (rawD.accountGroups && rawD.accountGroups[accountId]?.trim()) || '';
      } else {
        groupLinks = (acc.groups?.trim() ? acc.groups : rawD.links) || '';
      }
      if (!groupLinks.trim()) {
        throw new Error(rawD.groupSourceMode === 'categories'
          ? `Tài khoản "${acc.name}" chưa được chọn danh mục nhóm nào.`
          : `Tài khoản "${acc.name}" không có nhóm để đăng.`);
      }
      let urls = groups(groupLinks);

      const accountDailyLimit = getAccountDailyLimit(acc, d.dailyLimit, d.accountDailyLimits);
      if (d.enableDailyLimit !== false) {
        const todayCount = await getDailyCount(accountId);
        if (todayCount >= accountDailyLimit) {
          const typeName = acc.type === 'fanpage' ? 'Fanpage' : 'Tài khoản';
          throw new Error(`${typeName} "${acc.name}" đã đạt giới hạn ${accountDailyLimit} bài group hôm nay (${todayCount}/${accountDailyLimit}). Hãy quay lại vào ngày mai hoặc đặt lại số đếm bài hôm nay.`);
        }
        const remaining = accountDailyLimit - todayCount;
        if (urls.length > remaining) {
          urls = urls.slice(0, remaining);
        }
      }

      if (d.maxPosts > 0 && urls.length > d.maxPosts) {
        urls = urls.slice(0, d.maxPosts);
      }

      try {
        const { campaignPictures = {} } = await chrome.storage.local.get('campaignPictures');
        if (postPic?.data) {
          campaignPictures[postIdx] = postPic;
        } else {
          delete campaignPictures[postIdx];
        }
        await chrome.storage.local.set({ campaignPictures });
      } catch (_) {}

      campaigns[accountId] = {
        id: crypto.randomUUID(),
        accountId,
        accountName: acc.name,
        text: postText,
        picture: postPic?.name ? { name: postPic.name, type: postPic.type } : null,
        background: postBg,
        postLinkMode,
        postIndex: postIdx,
        postTitle: `Bài ${postIdx + 1}`,
        mode: d.mode,
        gap: d.gap,
        gapMin: d.gapMin,
        gapMax: d.gapMax,
        randomTag: d.randomTag,
        humanBehavior: d.humanBehavior,
        autoSkipOnError: d.autoSkipOnError,
        autoRemoveFailedGroup: d.autoRemoveFailedGroup,
        autoJoinGroup: d.autoJoinGroup,
        autoJoinGroupRate: d.autoJoinGroupRate,
        autoJoinedCount: 0,
        enableBreak: d.enableBreak,
        breakAfter: d.breakAfter,
        breakMinutes: d.breakMinutes,
        maxPosts: d.maxPosts,
        enableDailyLimit: d.enableDailyLimit,
        dailyLimit: accountDailyLimit,
        accountType: acc.type || 'personal',
        pageId: acc.pageId || null,
        postedCount: 0,
        breakNote: null,
        index: 0,
        state: 'running',
        nextAt: d.at,
        active: null,
        jobs: urls.map(url => ({url, status: 'queued'})),
      };

      await saveCampaigns(campaigns);
      const targetTime = Math.max(Date.now(), d.at);
      await scheduleAccountTick(accountId, targetTime);
      return {ok: true};
    }

    // ── STOP_ALL: stop all running campaigns ─────────────────────────────────
    if (m.type === 'STOP_ALL') {
      const campaigns = await readCampaigns();
      const tabsToClose = [];
      for (const [id, c] of Object.entries(campaigns)) {
        if (c.active?.tabId) {
          closingTabIds.add(c.active.tabId);
          tabsToClose.push(c.active.tabId);
        }
        if (c?.state === 'running' && Array.isArray(c.jobs) && (c.postedCount || 0) < c.jobs.length) {
          sendFacebookZaloNotify({
            kind: 'stop',
            accountName: c.accountName || id,
            accountType: c.accountType,
            postedCount: c.postedCount || 0,
            totalJobs: c.jobs?.length || 0,
            currentIndex: (typeof c.index === 'number') ? c.index : 0,
            groupUrl: c.jobs?.[c.index]?.url,
            note: 'Tất cả chiến dịch đã dừng theo yêu cầu.'
          }).catch(() => {});
        }
      }
      await chrome.storage.local.remove('coordinator');
      currentSessionAccountId = null;
      try { await chrome.alarms.clear('queue'); } catch (_) {}
      const allAlarms = (await chrome.alarms.getAll?.().catch(() => [])) || [];
      for (const al of allAlarms) {
        if (al.name?.startsWith('tick_')) {
          try { await chrome.alarms.clear(al.name); } catch (_) {}
        }
      }
      updateKeepAwake(false);
      await chrome.storage.local.remove('campaigns');
      broadcastCampaignUpdate();
      for (const tid of tabsToClose) {
        await safeRemoveFbTab(tid);
      }
      return {ok: true};
    }

    // ── STOP_ONE: stop single account ────────────────────────────────────────
    if (m.type === 'STOP_ONE') {
      const campaigns = await readCampaigns();
      const c = campaigns[m.accountId];
      if (c) {
        const wasRunning = c.state === 'running';
        const hadJobsRemaining = Array.isArray(c.jobs) && (c.postedCount || 0) < c.jobs.length;
        const currentGroupUrl = c.jobs?.[c.index]?.url;
        c.state = 'stopped';
        if (c.active) { c.jobs[c.index].status = 'unknown'; c.jobs[c.index].note = 'Dừng theo yêu cầu.'; }
        c.active = null;
        c.breakNote = null;

        if (wasRunning && hadJobsRemaining) {
          sendFacebookZaloNotify({
            kind: 'stop',
            accountName: c.accountName || m.accountId,
            accountType: c.accountType,
            postedCount: c.postedCount || 0,
            totalJobs: c.jobs?.length || 0,
            currentIndex: (typeof c.index === 'number') ? c.index : 0,
            groupUrl: currentGroupUrl,
            note: 'Chiến dịch đã tạm dừng theo yêu cầu của bạn.'
          }).catch(() => {});
        }

        // If stopped account was running in coordinated mode, pass turn to next account
        const coord = await readCoordinator();
        if (wasRunning && coord) {
          if (coord.mode === 'round_robin') {
            for (let i = 1; i <= coord.order.length; i++) {
              const candidateIdx = (coord.currentTurn + i) % coord.order.length;
              const candidateId = coord.order[candidateIdx];
              const cand = campaigns[candidateId];
              if (cand && !['done', 'stopped', 'blocked', 'paused'].includes(cand.state) && cand.index < cand.jobs.length) {
                cand.state = 'running';
                cand.nextAt = Date.now() + 3000;
                coord.currentTurn = candidateIdx;
                await saveCoordinator(coord);
                await scheduleAccountTick(candidateId, cand.nextAt);
                break;
              }
            }
          } else if (coord.mode === 'sequential') {
            for (let i = coord.currentIndex + 1; i < coord.order.length; i++) {
              const candidateId = coord.order[i];
              const cand = campaigns[candidateId];
              if (cand && !['done', 'stopped', 'blocked'].includes(cand.state) && cand.index < cand.jobs.length) {
                cand.state = 'running';
                cand.nextAt = Date.now() + 3000;
                coord.currentIndex = i;
                await saveCoordinator(coord);
                await scheduleAccountTick(candidateId, cand.nextAt);
                break;
              }
            }
          }
        }
        await saveCampaigns(campaigns);
      }
      await maybeStopGlobalAlarm();
      return {ok: true};
    }

    // ── PAUSE_ALL: pause all running or waiting campaigns ─────────────────────
    if (m.type === 'PAUSE_ALL') {
      const campaigns = await readCampaigns();
      let changed = false;
      const tabsToClose = [];
      for (const [id, c] of Object.entries(campaigns)) {
        if (c.state === 'running' || c.state === 'waiting') {
          c.state = 'paused';
          if (c.active?.tabId) {
            closingTabIds.add(c.active.tabId);
            tabsToClose.push(c.active.tabId);
          }
          if (c.jobs && c.jobs[c.index] && c.jobs[c.index].status === 'working') {
            c.jobs[c.index].status = 'queued';
            c.jobs[c.index].note = 'Tạm dừng khi đang xử lý (sẵn sàng chạy tiếp).';
          }
          c.active = null;
          c.breakNote = 'Tạm dừng theo yêu cầu.';
          try { await chrome.alarms.clear('tick_' + id); } catch (_) {}
          changed = true;
        }
      }
      if (changed) await saveCampaigns(campaigns);
      for (const tid of tabsToClose) {
        await safeRemoveFbTab(tid);
      }
      await maybeStopGlobalAlarm();
      return {ok: true};
    }

    // ── PAUSE_ONE: pause single account campaign ──────────────────────────────
    if (m.type === 'PAUSE_ONE') {
      const {accountId} = m;
      const campaigns = await readCampaigns();
      const c = campaigns[accountId];
      if (c && (c.state === 'running' || c.state === 'waiting')) {
        const wasRunning = c.state === 'running';
        const tabToClose = c.active?.tabId || null;
        if (tabToClose) closingTabIds.add(tabToClose);
        c.state = 'paused';
        if (c.jobs && c.jobs[c.index] && c.jobs[c.index].status === 'working') {
          c.jobs[c.index].status = 'queued';
          c.jobs[c.index].note = 'Tạm dừng khi đang xử lý (sẵn sàng chạy tiếp).';
        }
        c.active = null;
        c.breakNote = 'Tạm dừng theo yêu cầu.';
        try { await chrome.alarms.clear('tick_' + accountId); } catch (_) {}
        if (tabToClose) await safeRemoveFbTab(tabToClose);

        // If stopped/paused account was running in coordinated mode, pass turn to next account
        const coord = await readCoordinator();
        if (wasRunning && coord) {
          if (coord.mode === 'round_robin') {
            for (let i = 1; i <= coord.order.length; i++) {
              const candidateIdx = (coord.currentTurn + i) % coord.order.length;
              const candidateId = coord.order[candidateIdx];
              const cand = campaigns[candidateId];
              if (cand && !['done', 'stopped', 'blocked', 'paused'].includes(cand.state) && cand.index < cand.jobs.length) {
                cand.state = 'running';
                cand.nextAt = Date.now() + 2000;
                coord.currentTurn = candidateIdx;
                await saveCoordinator(coord);
                await scheduleAccountTick(candidateId, cand.nextAt);
                break;
              }
            }
          } else if (coord.mode === 'sequential') {
            for (let i = coord.currentIndex + 1; i < coord.order.length; i++) {
              const candidateId = coord.order[i];
              const cand = campaigns[candidateId];
              if (cand && !['done', 'stopped', 'blocked', 'paused'].includes(cand.state) && cand.index < cand.jobs.length) {
                cand.state = 'running';
                cand.nextAt = Date.now() + 2000;
                coord.currentIndex = i;
                await saveCoordinator(coord);
                await scheduleAccountTick(candidateId, cand.nextAt);
                break;
              }
            }
          }
        }

        await saveCampaigns(campaigns);
        await maybeStopGlobalAlarm();
      }
      return {ok: true};
    }

    // ── RESUME_ONE: resume single account from exact paused group ─────────────
    if (m.type === 'RESUME_ONE') {
      await abortAutoFbNotifyScanIfRunning('Đang chạy chiến dịch Đăng bài Facebook');
      const {accountId} = m;
      const campaigns = await readCampaigns();
      const c = campaigns[accountId];
      if (!c) throw new Error('Chiến dịch không tồn tại.');
      if (c.state !== 'paused' && c.state !== 'stopped') throw new Error('Chiến dịch không ở trạng thái tạm dừng hoặc đã dừng.');

      const bannedViolations = findBannedWords(c.text);
      if (bannedViolations.length > 0) {
        const uniqueBanned = [...new Set(bannedViolations.map(b => b.word))];
        throw new Error(`Nội dung chứa từ cấm vi phạm chính sách Facebook: ${uniqueBanned.join(', ')}. Hãy xóa các từ này trước khi tiếp tục!`);
      }

      if (c.enableDailyLimit !== false) {
        const todayCount = await getDailyCount(accountId);
        const limit = c.dailyLimit || 20;
        if (todayCount >= limit) {
          throw new Error(`Tài khoản "${c.accountName || accountId}" đã đạt giới hạn ${limit} bài group hôm nay (${todayCount}/${limit}).`);
        }
      }

      if (c.index >= c.jobs.length) {
        c.state = 'done';
        await saveCampaigns(campaigns);
        return {ok: true};
      }

      if (c.jobs[c.index]?.status === 'working') {
        c.jobs[c.index].status = 'queued';
      }

      c.state = 'running';
      c.active = null;
      c.breakNote = null;
      c.nextAt = Date.now() + 1000;

      let coord = await readCoordinator();
      if (!coord) {
        const order = c.accountOrder || 'sequential';
        if (order === 'round_robin') {
          coord = { mode: 'round_robin', order: [accountId], currentTurn: 0 };
          await saveCoordinator(coord);
        } else if (order === 'sequential') {
          coord = { mode: 'sequential', order: [accountId], currentIndex: 0 };
          await saveCoordinator(coord);
        }
      } else {
        if (coord.mode === 'round_robin') {
          const idx = coord.order.indexOf(accountId);
          if (idx >= 0) coord.currentTurn = idx;
          await saveCoordinator(coord);
        } else if (coord.mode === 'sequential') {
          const idx = coord.order.indexOf(accountId);
          if (idx >= 0) coord.currentIndex = idx;
          await saveCoordinator(coord);
        }
      }

      await saveCampaigns(campaigns);
      await scheduleAccountTick(accountId, c.nextAt);
      return {ok: true};
    }

    // ── RESUME_ALL: resume all paused campaigns from exact paused point ───────
    if (m.type === 'RESUME_ALL') {
      await abortAutoFbNotifyScanIfRunning('Đang chạy chiến dịch Đăng bài Facebook');
      const campaigns = await readCampaigns();
      let resumedAccounts = [];
      const targetIds = m.accountIds || m.data?.targetAccountIds || null;

      for (const [id, c] of Object.entries(campaigns)) {
        if (targetIds && !targetIds.includes(id)) continue;
        if ((c.state === 'paused' || c.state === 'stopped') && c.index < c.jobs.length) {
          const bannedViolations = findBannedWords(c.text);
          if (bannedViolations.length > 0) {
            const uniqueBanned = [...new Set(bannedViolations.map(b => b.word))];
            throw new Error(`Chiến dịch của "${c.accountName || id}" chứa từ cấm vi phạm chính sách: ${uniqueBanned.join(', ')}. Hãy chỉnh sửa lại bài viết trước khi tiếp tục!`);
          }

          if (c.enableDailyLimit !== false) {
            const todayCount = await getDailyCount(id);
            const limit = c.dailyLimit || 20;
            if (todayCount >= limit) {
              c.state = 'done';
              c.breakNote = `🛑 Đã đăng ${todayCount}/${limit} bài hôm nay (Đạt giới hạn ngày).`;
              continue;
            }
          }
          c.active = null;
          c.breakNote = null;
          if (c.jobs[c.index]?.status === 'working') {
            c.jobs[c.index].status = 'queued';
          }
          resumedAccounts.push(id);
        }
      }

      if (!resumedAccounts.length) throw new Error('Không có tài khoản nào có nhóm chưa hoàn tất để tiếp tục.');

      let coord = await readCoordinator();
      if (!coord && resumedAccounts.length > 0) {
        const firstCamp = campaigns[resumedAccounts[0]];
        const order = firstCamp?.accountOrder || 'sequential';
        if (order === 'round_robin') {
          coord = { mode: 'round_robin', order: resumedAccounts, currentTurn: 0 };
          await saveCoordinator(coord);
        } else if (order === 'sequential') {
          coord = { mode: 'sequential', order: resumedAccounts, currentIndex: 0 };
          await saveCoordinator(coord);
        }
      }

      if (coord?.mode === 'round_robin') {
        let firstTurn = -1;
        let firstId = null;
        for (let i = 0; i < coord.order.length; i++) {
          const candId = coord.order[(coord.currentTurn + i) % coord.order.length];
          const cand = campaigns[candId];
          if (cand && (cand.state === 'paused' || cand.state === 'stopped') && cand.index < cand.jobs.length) {
            firstId = candId;
            firstTurn = (coord.currentTurn + i) % coord.order.length;
            break;
          }
        }
        if (!firstId && resumedAccounts.length) {
          firstId = resumedAccounts[0];
          firstTurn = Math.max(0, coord.order.indexOf(firstId));
        }

        for (const id of resumedAccounts) {
          if (id === firstId) {
            campaigns[id].state = 'running';
            campaigns[id].nextAt = Date.now() + 1000;
          } else {
            campaigns[id].state = 'waiting';
          }
        }
        coord.currentTurn = firstTurn >= 0 ? firstTurn : 0;
        await saveCoordinator(coord);
        await saveCampaigns(campaigns);
        await scheduleAccountTick(firstId, campaigns[firstId].nextAt);

      } else if (coord?.mode === 'sequential') {
        let firstIdx = -1;
        let firstId = null;
        for (let i = 0; i < coord.order.length; i++) {
          const candId = coord.order[i];
          const cand = campaigns[candId];
          if (cand && (cand.state === 'paused' || cand.state === 'stopped') && cand.index < cand.jobs.length) {
            firstId = candId;
            firstIdx = i;
            break;
          }
        }
        if (!firstId && resumedAccounts.length) {
          firstId = resumedAccounts[0];
          firstIdx = Math.max(0, coord.order.indexOf(firstId));
        }

        for (const id of resumedAccounts) {
          if (id === firstId) {
            campaigns[id].state = 'running';
            campaigns[id].nextAt = Date.now() + 1000;
          } else {
            campaigns[id].state = 'waiting';
          }
        }
        coord.currentIndex = firstIdx >= 0 ? firstIdx : 0;
        await saveCoordinator(coord);
        await saveCampaigns(campaigns);
        await scheduleAccountTick(firstId, campaigns[firstId].nextAt);

      } else {
        // Parallel mode: resume all simultaneously with small stagger
        let delay = 1000;
        for (const id of resumedAccounts) {
          campaigns[id].state = 'running';
          campaigns[id].nextAt = Date.now() + delay;
          delay += 3000;
        }
        await saveCampaigns(campaigns);
        for (const id of resumedAccounts) {
          await scheduleAccountTick(id, campaigns[id].nextAt);
        }
      }

      return {ok: true};
    }

    // ── NEXT: skip current group for one account ──────────────────────────────
    if (m.type === 'NEXT') {
      const {accountId} = m;
      const campaigns = await readCampaigns();
      const c = campaigns[accountId];
      if (!c || (c.state !== 'paused' && c.state !== 'stopped')) throw new Error('Chiến dịch không đang tạm dừng.');
      if (c.index < c.jobs.length) {
        if (!['preview', 'pending', 'submitted'].includes(c.jobs[c.index].status))
          c.jobs[c.index].status = 'skipped';
        c.index++;
      }
      c.active = null;
      c.breakNote = null;
      await saveCampaigns(campaigns);

      await advanceCampaign(accountId, { isSkipped: true });
      await chrome.alarms.create('queue', {periodInMinutes: 0.5});
      return {ok: true};
    }

    // ── JOB_POST_CLICKED: ghi nhận đã bấm nút Đăng để watchdog không nạp lại tránh đăng trùng ──
    if (m.type === 'JOB_POST_CLICKED') {
      const { accountId, token } = m;
      return await locked(accountId || '__unknown__', async () => {
        const campaigns = await readCampaigns();
        const c = campaigns[accountId];
        if (c && c.state === 'running' && c.active && (!token || c.active.token === token)) {
          c.active.postClicked = true;
          await saveCampaigns(campaigns);
        }
        return { ok: true };
      });
    }

    // ── RESULT: result from content script ───────────────────────────────────
    if (m.type === 'RESULT') {
      const {accountId} = m;
      return await locked(accountId || '__unknown__', async () => {
        const campaigns = await readCampaigns();
        const c = campaigns[accountId];
        if (!c || c.state !== 'running') return {ok: true};
        const isTabMatch = !sender?.tab?.id || !c.active?.tabId || sender.tab.id === c.active.tabId;
        if (!isTabMatch || m.token !== c.active?.token) return {ok: true};

        const closeTabId = sender?.tab?.id || c.active?.tabId;

        // ── BƯỚC 0: Tự động phân tích mã 2FA và đăng nhập lại nếu Facebook yêu cầu xác minh 2FA ──
        if (m.twoFactorResolved) {
          if (accountId) {
            await autoSyncFacebookCookies(accountId).catch(() => {});
          }
          const currentJob = c.jobs[c.index];
          if (currentJob) {
            currentJob.status = 'queued';
            currentJob.note = '⚡ Đã tự động phân tích mã 2FA thành công. Đang mở lại nhóm để đăng bài...';
          }
          c.active = null;
          c.breakNote = `⚡ Đã giải mã 2FA thành công cho "${c.accountName || accountId}". Chuẩn bị đăng bài...`;
          await saveCampaigns(campaigns);
          if (closeTabId) {
            await safeRemoveFbTab(closeTabId);
          }
          await scheduleAccountTick(accountId, Date.now() + 1500);
          return { ok: true };
        }

        // ── BƯỚC 0b: Điều hướng lại nhóm khi Facebook tự đẩy sang /groups/feed hoặc trang chủ (tối đa 2 lần/nhóm) ──
        if (m.needsNavUrl && closeTabId) {
          const curJobForNav = c.jobs?.[c.index];
          const navRetries = Number(curJobForNav?.navRetries || 0);
          if (navRetries < 2) {
            const refreshedToken = crypto.randomUUID();
            c.active = { since: Date.now(), token: refreshedToken, tabId: closeTabId, dispatched: false };
            if (curJobForNav) {
              curJobForNav.navRetries = navRetries + 1;
              curJobForNav.status = 'working';
              curJobForNav.note = `↪️ Facebook tự chuyển hướng sang bảng tin, đang quay lại nhóm (lần ${navRetries + 1}/2)...`;
            }
            c.breakNote = '↪️ Đang điều hướng lại vào đúng nhóm Facebook...';
            await saveCampaigns(campaigns);
            await chrome.tabs.update(closeTabId, { url: String(m.needsNavUrl) }).catch(() => {});
            setTimeout(async () => {
              try {
                const cx = await readCampaigns();
                const cv = cx[accountId];
                if (!cv || cv.state !== 'running' || cv.active?.token !== refreshedToken || cv.active?.dispatched) return;
                const delayedTab = await chrome.tabs.get(closeTabId).catch(() => null);
                if (!delayedTab || !delayedTab.url) {
                  await locked(accountId, () => failOrSkipTurnOnError(accountId, {
                    status: 'unknown',
                    note: 'Tab Facebook không phản hồi hoặc đã bị đóng khi quay lại nhóm.',
                    expectedToken: refreshedToken,
                    expectedTabId: closeTabId
                  }));
                  return;
                }
                locked(accountId, () => dispatch(accountId, closeTabId));
              } catch (_) {}
            }, 25000);
            return { ok: true };
          }
          m.status = 'skipped';
          m.note = 'Bỏ qua: Facebook liên tục chuyển hướng ra khỏi nhóm sau 2 lần tải lại (có thể nhóm đã bị xóa, ẩn hoặc tài khoản không có quyền truy cập).';
        }

        // ── Fast-fail ngay khi phát hiện lệch tài khoản trên hộp thoại đăng bài (tránh treo 38s relogin) ──
        if (m.accountMismatch) {
          const currentJob = c.jobs?.[c.index];
          if (currentJob) {
            currentJob.status = 'error';
            currentJob.note = String(m.note || '⚠️ Lệch tài khoản Facebook trên hộp thoại đăng bài.').slice(0, 500);
            currentJob.doneAt = Date.now();
          }
          await pauseCampaignAndWakeNext(accountId, campaigns, {
            breakNote: String(m.note || '⚠️ Lệch tài khoản Facebook. Đã tạm dừng nick này và chuyển lượt.'),
            zaloKind: 'stopped',
            groupUrl: currentJob?.url,
            zaloNote: m.note || 'Lệch tài khoản Facebook khi mở hộp thoại đăng bài.',
            tabIdToClose: c.mode === 'auto' ? closeTabId : null
          });
          return { ok: true };
        }

        const allowed = ['preview', 'submitted', 'pending', 'sent_unverified', 'unknown', 'blocked', 'error', 'skipped'];
        let status = allowed.includes(m.status) ? m.status : 'unknown';
        if (isRateLimitErrorPayload(status, m.note, m.rateLimited, m.errorCode)) {
          status = 'blocked';
        }

        if (typeof logRemoteStep === 'function') {
          const currentUrl = c.jobs?.[c.index]?.url || '';
          if (['submitted', 'sent_unverified', 'pending', 'preview'].includes(status)) {
            logRemoteStep(`✅ [${c.accountName || accountId}] Đã đăng thành công vào nhóm: ${currentUrl}`, 'success').catch(() => {});
          } else if (status === 'blocked') {
            logRemoteStep(`⛔ [${c.accountName || accountId}] Bị chặn/Spam Rate Limit tại nhóm: ${currentUrl}`, 'error').catch(() => {});
          } else if (status === 'error') {
            logRemoteStep(`⚠️ [${c.accountName || accountId}] Lỗi: ${m.note || 'Không thể đăng'}`, 'warning').catch(() => {});
          } else if (status === 'skipped') {
            logRemoteStep(`⏭️ [${c.accountName || accountId}] Bỏ qua nhóm (${m.note || 'Chưa tham gia nhóm'}): ${currentUrl}`, 'warning').catch(() => {});
          }
        }
        const isAuthExpired = Boolean(
          m.authExpired ||
          (status === 'error' && /chưa đăng nhập|hết hạn|bị đăng xuất|đăng nhập lại/i.test(m.note || ''))
        );

        // Nếu phiên đăng nhập hết hạn giữa chừng: KHÔNG sync cookie chết, thử tự động đăng nhập lại trước khi dừng
        if (isAuthExpired) {
          const currentJob = c.jobs[c.index];
          const accountsList = await readAccounts();
          const acc = accountsList.find(a => a.id === accountId);
          const parentAcc = acc?.type === 'fanpage' ? resolveFanpageParentAccount(acc, accountsList) : null;
          const credAcc = (acc?.type === 'fanpage' && parentAcc) ? parentAcc : acc;
          const hasCredentials = Boolean(credAcc?.password && (credAcc?.email || credAcc?.fbId));
          const accRawCookies = (acc?.cookies && acc.cookies.trim()) ? acc.cookies : (parentAcc?.cookies || '');
          const accParsedCookies = accRawCookies ? sanitizeFacebookCookieObj(parseUniversalCookies(accRawCookies)) : {};
          const hasStoredCookies = Boolean(accParsedCookies['c_user'] && accParsedCookies['xs']);

          // Nếu nick chỉ dùng Cookie (không lưu mật khẩu) và bị văng do xung đột phiên/storage khi chuyển nick:
          // Thử xóa sạch storage + nạp lại cookie sạch đúng 1 lần trước khi dừng
          if (!hasCredentials && hasStoredCookies && currentJob && !currentJob._cookieRetryDone) {
            currentJob._cookieRetryDone = true;
            currentJob.status = 'queued';
            currentJob.note = '🔄 Đang nạp lại phiên Cookie sạch sau khi chuyển tài khoản...';
            c.breakNote = `🔄 Đang nạp lại phiên Cookie sạch cho "${c.accountName || accountId}"...`;
            c.active = { since: Date.now(), token: crypto.randomUUID(), tabId: null, dispatched: true };
            await saveCampaigns(campaigns);
            if (closeTabId) {
              await safeRemoveFbTab(closeTabId);
            }
            try {
              await prepareAccountSession(accountId, { forceCleanSwitch: true });
              const refreshedCampaigns = await readCampaigns();
              const rc = refreshedCampaigns[accountId];
              if (rc && rc.state === 'running') {
                rc.active = null;
                rc.breakNote = '✅ Đã nạp lại phiên Cookie sạch, chuẩn bị thử lại nhóm...';
                await saveCampaigns(refreshedCampaigns);
                await scheduleAccountTick(accountId, Date.now() + 1200);
              }
              return { ok: true };
            } catch (_) {
              // Nếu nạp lại vẫn lỗi thì rơi xuống xử lý tạm dừng bên dưới
            }
          }

          let cooldownBlockedNote = '';
          if (hasCredentials && currentJob && !currentJob._reloginRetried) {
            const cooldownRemainMs = await getAccountAutoReloginRemainingMs(accountId);
            if (cooldownRemainMs > 0) {
              const remainMin = Math.max(1, Math.ceil(cooldownRemainMs / 60000));
              cooldownBlockedNote = `🛡️ Nick vừa tự đăng nhập lại nhưng tiếp tục bị đăng xuất (còn ${remainMin} phút khóa an toàn chống Checkpoint 956/282). Đã tạm dừng và chuyển vào "${RELOGIN_ACCOUNT_GROUP}".`;
            } else {
              currentJob._reloginRetried = true;
              currentJob.status = 'queued';
              currentJob.note = '🔑 Phiên cookie đã hết hạn, đang tự động đăng nhập lại Facebook...';
              c.breakNote = `🔑 Phiên "${c.accountName || accountId}" hết hạn — đang tự động đăng nhập lại...`;
              c.active = { since: Date.now(), token: crypto.randomUUID(), tabId: null, dispatched: true };
              await saveCampaigns(campaigns);
              if (closeTabId) {
                await safeRemoveFbTab(closeTabId);
              }

              await markAccountAutoReloginAttempt(accountId);

              try {
                let reloginTabId = null;
                await prepareAccountSession(accountId, {
                  forceRelogin: true,
                  onLoginTab: (tid) => { reloginTabId = tid; }
                });
                if (reloginTabId) {
                  await safeRemoveFbTab(reloginTabId);
                }
                const refreshedCampaigns = await readCampaigns();
                const rc = refreshedCampaigns[accountId];
                if (rc && rc.state === 'running') {
                  rc.active = null;
                  rc.breakNote = '✅ Đã đăng nhập lại thành công, chuẩn bị thử lại nhóm...';
                  await saveCampaigns(refreshedCampaigns);
                  await scheduleAccountTick(accountId, Date.now() + 1500);
                }
                return { ok: true };
              } catch (reloginErr) {
                const errCampaigns = await readCampaigns();
                const ec = errCampaigns[accountId] || c;
                const errMsg = reloginErr?.message || m.note || 'Tài khoản Facebook hết phiên đăng nhập.';
                if (ec.jobs?.[ec.index]) {
                  ec.jobs[ec.index].status = 'error';
                  ec.jobs[ec.index].note = errMsg;
                  ec.jobs[ec.index].doneAt = Date.now();
                }
                await flagAccountNeedsRelogin(accountId, errMsg).catch(() => {});
                await pauseCampaignAndWakeNext(accountId, { ...errCampaigns, [accountId]: ec }, {
                  breakNote: '🔑 ' + errMsg,
                  zaloKind: 'stopped',
                  groupUrl: ec.jobs?.[ec.index]?.url,
                  postedCount: ec.postedCount || 0,
                  totalJobs: ec.jobs?.length || 0
                });
                return { ok: true };
              }
            }
          }

          const finalExpiredNote = String(cooldownBlockedNote || m.note || 'Tài khoản Facebook chưa đăng nhập hoặc Cookie đã hết hạn.').slice(0, 500);
          if (currentJob) {
            currentJob.status = 'error';
            currentJob.note = finalExpiredNote;
            currentJob.doneAt = Date.now();
          }
          await flagAccountNeedsRelogin(accountId, finalExpiredNote).catch(() => {});
          await pauseCampaignAndWakeNext(accountId, campaigns, {
            breakNote: '🔑 Phiên đăng nhập Facebook đã hết hạn. Đã tự động chuyển vào nhóm "ACC ĐĂNG NHẬP LẠI". Hãy bấm "Đăng nhập FB" hoặc dán Cookie mới cho nick này.',
            zaloKind: 'stopped',
            groupUrl: currentJob?.url,
            postedCount: c.postedCount || 0,
            totalJobs: c.jobs?.length || 0,
            tabIdToClose: c.mode === 'auto' ? closeTabId : null
          });
          return { ok: true };
        }

        // Đồng bộ cookie sạch của tài khoản vừa chạy thành công NGAY LẬP TỨC trước khi đóng tab & chuyển sang nick tiếp theo
        if (accountId && status !== 'error' && status !== 'blocked' && status !== 'unknown') {
          await autoSyncFacebookCookies(accountId).catch(() => {});
        }

        c.jobs[c.index].status = status;
        c.jobs[c.index].note = String(m.note || '').slice(0, 500);
        c.jobs[c.index].doneAt = Date.now();
        if (m.autoJoinedGroup) {
          c.jobs[c.index].autoJoinedGroup = true;
          c.autoJoinedCount = (c.autoJoinedCount || 0) + 1;
        }
        if (m.postUrl) {
          c.jobs[c.index].postUrl = String(m.postUrl).trim();
          recordAccountPostedPostUrl(accountId, c.jobs[c.index].postUrl, {
            groupUrl: c.jobs[c.index]?.url || '',
            groupName: c.jobs[c.index]?.groupName || '',
            postSnippet: c.text || ''
          }).catch(() => {});
        } else if (['submitted', 'sent_unverified', 'pending', 'preview'].includes(status) && c.jobs[c.index]?.url) {
          c.jobs[c.index].postUrl = `${c.jobs[c.index].url.replace(/\/+$/, '')}/your_posts/`;
        }

        if (['submitted', 'sent_unverified', 'pending', 'preview'].includes(status) && c.jobs[c.index]?.url) {
          recordPostedGroupUrl(c.jobs[c.index].url).catch(() => {});
        }

        if (status === 'blocked') {
          const groupUrl = c.jobs[c.index]?.url;

          if (c.jobs && c.jobs[c.index]) {
            c.jobs[c.index].status = 'blocked';
            c.jobs[c.index].note = m.note || '🛑 Facebook giới hạn đăng bài (Spam Rate Limit): "We limit how often you can post...". Đã dừng hẳn nick này.';
            c.jobs[c.index].doneAt = Date.now();
          }

          c.state = 'stopped';
          c.active = null;
          c.breakNote = '🛑 ĐÃ DỪNG HẲN: Facebook giới hạn tính năng (Spam Rate Limit). Đã tự động chuyển vào nhóm "Acc nuôi" và khóa đăng bài 3 ngày để bảo vệ tài khoản!';
          try { await chrome.alarms.clear('tick_' + accountId); } catch (_) {}
          await saveCampaigns(campaigns);

          // 🛑 TỰ ĐỘNG CHUYỂN TÀI KHOẢN VÀO NHÓM "Acc nuôi" VÀ KHÓA ĐĂNG BÀI TRONG 3 NGÀY
          try {
            await isolateAccountForSpamRateLimit(accountId, m.note);
          } catch (isoErr) {
            console.error('[RateLimit] Lỗi cách ly tài khoản:', isoErr);
          }

          if (closeTabId) {
            await safeRemoveFbTab(closeTabId);
          }

          sendFacebookZaloNotify({
            kind: 'blocked',
            accountName: c.accountName || accountId,
            accountType: c.accountType,
            groupUrl,
            note: m.note || 'Facebook giới hạn tần suất đăng bài ("We limit how often you can post..."). Đã tự động đóng tab và DỪNG HẲN tài khoản này để chống khóa nick!',
            postedCount: c.postedCount || 0,
            totalJobs: c.jobs?.length || 0
          }).catch(() => {});

          await wakeNextCoordinatorAccountAfterPause(accountId);
          return { ok: true };
        }

        if (status === 'preview') {
          c.state = 'paused';
          c.active = null;
          c.breakNote = 'Đã điền bài (Chế độ xem trước). Kiểm tra tab Facebook.';
          await saveCampaigns(campaigns);
          return {ok: true};
        }

        // Tự động xóa group khỏi danh sách nếu không đăng được vì lý do thuộc về chính group (trừ khi vừa tự động bấm Tham gia nhóm)
        if (c.autoRemoveFailedGroup !== false && !m.autoJoinedGroup && (status === 'skipped' || status === 'error' || status === 'unknown')) {
          const failedGroupUrl = c.jobs?.[c.index]?.url || '';
          const groupCls = classifyGroupPostFailure({
            status,
            note: m.note,
            authExpired: Boolean(m.authExpired),
            accountMismatch: Boolean(m.accountMismatch),
            rateLimited: Boolean(m.rateLimited),
            errorCode: m.errorCode
          });
          if (failedGroupUrl && groupCls.shouldRemoveGroup) {
            const removeRes = await autoRemoveFailedGroupUrl({
              groupUrl: failedGroupUrl,
              accountId,
              isGlobalGroupDefect: groupCls.isGlobalGroupDefect
            }).catch(() => ({ removedAny: false, removedLocations: [] }));
            if (removeRes?.removedAny && c.jobs?.[c.index]) {
              c.jobs[c.index].removedFromGroupList = true;
              const curNote = String(c.jobs[c.index].note || '').trim();
              if (!curNote.includes('Đã tự động xóa khỏi danh sách group')) {
                c.jobs[c.index].note = `${curNote}${curNote ? ' · ' : ''}🗑️ Đã tự động xóa khỏi danh sách group.`;
              }
              if (typeof logRemoteStep === 'function') {
                logRemoteStep(
                  `🗑️ [${c.accountName || accountId}] Đã tự động xóa group khỏi danh sách (${(removeRes.removedLocations || []).join(', ')}): ${failedGroupUrl}`,
                  'warning'
                ).catch(() => {});
              }
            }
          }
        }

        if ((status === 'error' || status === 'unknown') && c.autoSkipOnError === false) {
          await pauseCampaignAndWakeNext(accountId, campaigns, {
            breakNote: 'Tạm dừng do nhóm bị lỗi (Bỏ chọn Tự động bỏ qua). Bấm Tiếp tục để chạy lại.',
            zaloKind: 'stopped',
            groupUrl: c.jobs[c.index]?.url,
            zaloNote: m.note || 'Đăng bài vào nhóm thất bại. Chiến dịch đã tạm dừng do tắt Tự động bỏ qua lỗi.',
            tabIdToClose: c.mode === 'auto' ? closeTabId : null
          });
          return {ok: true};
        }

        const isSkipped = status === 'skipped';
        const isError = status === 'error' || status === 'unknown' || status === 'blocked';

        if (!isSkipped && !isError) {
          c.consecutiveErrors = 0;
        } else if (isError) {
          c.consecutiveErrors = (c.consecutiveErrors || 0) + 1;
          if (c.consecutiveErrors >= 5) {
            const failedGroupUrl = c.jobs[c.index]?.url;
            c.index++;
            await pauseCampaignAndWakeNext(accountId, campaigns, {
              breakNote: '🛑 Đã tự động tạm dừng sau 5 lỗi liên tiếp để bảo vệ tài khoản Facebook.',
              zaloKind: 'stopped',
              groupUrl: failedGroupUrl,
              zaloNote: 'Chiến dịch gặp 5 lỗi liên tiếp (có thể do mất mạng hoặc tài khoản bị hạn chế). Hệ thống đã tự động tạm dừng nick này và chuyển lượt sang nick tiếp theo.',
              tabIdToClose: c.mode === 'auto' ? closeTabId : null
            });
            return {ok: true};
          }
        }

        c.index++;
        c.active = null;
        let hitDailyLimit = false;
        let dailyCount = 0;
        if (!isSkipped && !isError) {
          c.postedCount = (c.postedCount || 0) + 1;
          dailyCount = await incrementDailyCount(accountId);
          if (c.enableDailyLimit !== false) {
            const limit = c.dailyLimit || 20;
            if (dailyCount >= limit) {
              hitDailyLimit = true;
            }
          }
          triggerWorkerTelemetryDebounced(1500);
        }
        // Lưu c.active = null & kết quả bài đăng TRƯỚC khi đóng tab để chrome.tabs.onRemoved không thể ghi đè status = 'unknown'
        await saveCampaigns(campaigns);
        if (typeof syncCampaignProgressToSupabase === 'function') {
          syncCampaignProgressToSupabase().catch(() => {});
        }

        if (c.mode === 'auto' && closeTabId) {
          await new Promise(r => setTimeout(r, 250));
          await safeRemoveFbTab(closeTabId);
        }

        await advanceCampaign(accountId, {
          isError,
          isSkipped,
          hitDailyLimit,
          note: hitDailyLimit ? `🎉 Đã đạt giới hạn ${c.dailyLimit || 20} bài group hôm nay (${dailyCount}/${c.dailyLimit || 20}). Tự động dừng để bảo vệ tài khoản.` : null
        });

        return {ok: true};
      });
    }

    throw new Error('Lệnh không hợp lệ.');
  };

  run().then(r => reply(r || {ok: true}), e => reply({ok: false, error: e.message}));
  return true;
}

chrome.runtime.onMessage.addListener(handleRuntimeMessage);

async function buildExtensionStateResponse() {
  const campaigns = await readCampaigns();
  const coordinator = (await chrome.storage.local.get('coordinator')).coordinator || null;
  const dailyPostStats = (await chrome.storage.local.get('dailyPostStats')).dailyPostStats || {};
  const scheduledPostJobs = await readScheduledJobs();
  const {
    accounts = [],
    accountGroupsList = [],
    fbNotifications = [],
    fbNotifyAutoScanEnabled = true,
    fbNotifyAutoScanLastRunAt = 0,
    fbNotifyAutoScanNextAt = null,
    fbNotifyAutoScanDeferred = false,
    fbNotifyAutoScanSkipReason = ''
  } = await chrome.storage.local.get([
    'accounts',
    'accountGroupsList',
    'fbNotifications',
    'fbNotifyAutoScanEnabled',
    'fbNotifyAutoScanLastRunAt',
    'fbNotifyAutoScanNextAt',
    'fbNotifyAutoScanDeferred',
    'fbNotifyAutoScanSkipReason'
  ]);
  return {
    ok: true,
    workerVersion: WORKER_VERSION,
    campaigns,
    coordinator,
    dailyPostStats,
    scheduledPostJobs,
    accounts,
    accountGroupsList,
    fbNotifications,
    fbNotifyScanStatus: { ...fbNotifyScanStatus, running: fbNotifyScanRunning, isAuto: fbNotifyScanIsAuto },
    postCommentStatus: { ...postCommentStatus, running: postCommentRunning },
    fbNotifyAutoScanStatus: {
      enabled: fbNotifyAutoScanEnabled !== false,
      lastRunAt: fbNotifyAutoScanLastRunAt || 0,
      nextAt: fbNotifyAutoScanNextAt || null,
      deferred: Boolean(fbNotifyAutoScanDeferred),
      skipReason: fbNotifyAutoScanSkipReason || ''
    }
  };
}

function extractAccountIdentityKeys(acc) {
  if (!acc || typeof acc !== 'object') return [];
  const keys = [];
  if (acc.id) keys.push(`id:${String(acc.id).trim()}`);
  const isPage = acc.type === 'fanpage';
  let fbId = String(acc.pageId || acc.fbId || acc.cUser || acc.uid || '').trim();
  if (!fbId && !isPage && typeof acc.cookies === 'string') {
    const m = acc.cookies.match(/(?:^|;\s*)c_user=(\d+)/);
    if (m && m[1]) fbId = m[1].trim();
  }
  if (fbId && fbId !== '0') keys.push(`${isPage ? 'pg' : 'fb'}:${fbId}`);
  if (!isPage) {
    const email = String(acc.email || '').trim().toLowerCase();
    if (email) keys.push(`em:${email}`);
  }
  return keys;
}

function extractAccountTombstoneKeys(acc) {
  if (!acc || typeof acc !== 'object') return [];
  const checkKeys = [];
  if (acc.id) checkKeys.push(`id_${String(acc.id).trim()}`);
  const isPage = acc.type === 'fanpage';
  let fbId = String(acc.pageId || acc.fbId || acc.cUser || acc.uid || '').trim();
  if (!fbId && !isPage && typeof acc.cookies === 'string') {
    const m = acc.cookies.match(/(?:^|;\s*)c_user=(\d+)/);
    if (m && m[1]) fbId = m[1].trim();
  }
  if (fbId && fbId !== '0') checkKeys.push(isPage ? `page_${fbId}` : `fb_${fbId}`);
  if (!isPage) {
    const email = String(acc.email || '').trim().toLowerCase();
    if (email) checkKeys.push(`em_${email}`);
  }
  return checkKeys;
}

function isAccountRemovedByTombstone(acc, tombstones) {
  if (!acc || !tombstones || typeof tombstones !== 'object') return false;
  const checkKeys = extractAccountTombstoneKeys(acc);
  let latestDel = 0;
  for (const k of checkKeys) {
    const ts = Number(tombstones[k]) || 0;
    if (ts > latestDel) latestDel = ts;
  }
  if (latestDel <= 0) return false;
  const addedAt = Number(acc.readdedAt || acc.addedAt || 0);
  return addedAt <= latestDel;
}

function mergeTimestampMapsMax(mapA, mapB) {
  const out = {};
  const absorb = (src) => {
    if (!src || typeof src !== 'object' || Array.isArray(src)) return;
    for (const [k, rawTs] of Object.entries(src)) {
      const key = String(k || '').trim();
      const ts = Number(rawTs) || 0;
      if (!key || ts <= 0) continue;
      if (!out[key] || ts > out[key]) out[key] = ts;
    }
  };
  absorb(mapA);
  absorb(mapB);
  return out;
}

async function applySyncDataToExtension(requestData, allowClearLicense = false, options = {}) {
  if (!requestData || typeof requestData !== 'object') return;
  const sanitized = { ...requestData };
  const allowReduce = Boolean(options?.allowReduce || requestData?.allowReduce);
  const removeKeys = [];
  if ('license' in sanitized && !sanitized.license) {
    delete sanitized.license;
    if (allowClearLicense) {
      removeKeys.push('license');
    }
  }
  if (sanitized.deletedGroupCategories && typeof sanitized.deletedGroupCategories === 'object') {
    const { deletedGroupCategories: exDelCats = {} } = await chrome.storage.local.get('deletedGroupCategories').catch(() => ({}));
    sanitized.deletedGroupCategories = mergeTimestampMapsMax(exDelCats, sanitized.deletedGroupCategories);
  }
  if (sanitized.deletedAccountGroups || sanitized.accountGroupsUpdatedAt) {
    const storedGrpMaps = await chrome.storage.local.get(['deletedAccountGroups', 'accountGroupsUpdatedAt']).catch(() => ({}));
    const mergedUpd = mergeTimestampMapsMax(storedGrpMaps.accountGroupsUpdatedAt, sanitized.accountGroupsUpdatedAt);
    const mergedDel = mergeTimestampMapsMax(storedGrpMaps.deletedAccountGroups, sanitized.deletedAccountGroups);
    for (const [k, delTs] of Object.entries(mergedDel)) {
      if ((Number(mergedUpd[k]) || 0) > (Number(delTs) || 0)) {
        delete mergedDel[k];
      }
    }
    if (Object.keys(mergedUpd).length > 0) sanitized.accountGroupsUpdatedAt = mergedUpd;
    if (Object.keys(mergedDel).length > 0 || sanitized.deletedAccountGroups) sanitized.deletedAccountGroups = mergedDel;
  }
  if (Array.isArray(sanitized.accounts)) {
    const stored = await chrome.storage.local.get(['accounts', 'deletedAccounts']);
    const existingAccounts = Array.isArray(stored.accounts) ? stored.accounts : [];
    const mergedTombstones = mergeTimestampMapsMax(stored.deletedAccounts, sanitized.deletedAccounts);
    // Dọn tombstone đã bị vượt qua bởi thao tác thêm lại tài khoản (readdedAt / addedAt > delTs)
    for (const acc of sanitized.accounts) {
      if (!acc || typeof acc !== 'object') continue;
      const addedAt = Number(acc.readdedAt || acc.addedAt || 0);
      if (addedAt <= 0) continue;
      for (const k of extractAccountTombstoneKeys(acc)) {
        if (mergedTombstones[k] && addedAt > mergedTombstones[k]) {
          delete mergedTombstones[k];
        }
      }
    }
    if (Object.keys(mergedTombstones).length > 0 || (stored.deletedAccounts && Object.keys(stored.deletedAccounts).length > 0)) {
      sanitized.deletedAccounts = mergedTombstones;
    }

    const filteredIncoming = sanitized.accounts.filter(acc => !isAccountRemovedByTombstone(acc, mergedTombstones));
    let nextAccounts = mergeIncomingAccountsWithExistingRateLimit(filteredIncoming, existingAccounts);
    if (!allowReduce && existingAccounts.length > 0) {
      for (const ex of existingAccounts) {
        if (!ex || typeof ex !== 'object') continue;
        if (nextAccounts.some(a => areSameAccountRecord(a, ex))) continue;
        if (isAccountRemovedByTombstone(ex, mergedTombstones)) continue;
        nextAccounts.push(ex);
      }
    }
    // Tự động khử trùng lặp bản clone (cùng id hoặc cùng email+tên bị lệch fbId) và tách UUID duy nhất cho các nick thực sự khác nhau
    nextAccounts = deduplicateAccountList(nextAccounts);
    sanitized.accounts = nextAccounts;
    const hasRestrictedInMerged = sanitized.accounts.some(a => a?.accountGroup === 'Acc nuôi' || isAccountRateLimitActive(a));
    const hasReloginInMerged = sanitized.accounts.some(a => a?.accountGroup === RELOGIN_ACCOUNT_GROUP || isAccountReloginRequired(a));
    if (hasRestrictedInMerged || hasReloginInMerged) {
      const baseGroups = Array.isArray(sanitized.accountGroupsList)
        ? [...sanitized.accountGroupsList]
        : [...((await chrome.storage.local.get('accountGroupsList')).accountGroupsList || [])];
      let groupsChanged = false;
      if (hasRestrictedInMerged && !baseGroups.includes('Acc nuôi')) {
        baseGroups.push('Acc nuôi');
        groupsChanged = true;
      }
      if (hasReloginInMerged && !baseGroups.includes(RELOGIN_ACCOUNT_GROUP)) {
        baseGroups.push(RELOGIN_ACCOUNT_GROUP);
        groupsChanged = true;
      }
      if (groupsChanged) {
        sanitized.accountGroupsList = baseGroups;
      }
    }
  }
  if ('rinZalo' in sanitized && sanitized.rinZalo === null) {
    delete sanitized.rinZalo;
    removeKeys.push('rinZalo');
  }
  if ('rinDelivery' in sanitized && sanitized.rinDelivery === null) {
    delete sanitized.rinDelivery;
    removeKeys.push('rinDelivery');
  }
  if (removeKeys.length > 0) {
    await chrome.storage.local.remove(removeKeys);
  }
  if (Object.keys(sanitized).length > 0) {
    await chrome.storage.local.set(sanitized);
  }
  if ('scheduledPostJobs' in sanitized || 'scheduledPictures' in sanitized) {
    await syncScheduleAlarms();
  }
  if ('license' in sanitized || 'accounts' in sanitized || removeKeys.includes('license')) {
    triggerWorkerTelemetryDebounced(800);
  }
}

// ── External sync & execution listener (allows Web Platform to control Extension Runner) ──
chrome.runtime.onMessageExternal?.addListener((request, sender, sendResponse) => {
  // 1. PING kiểm tra trạng thái Extension Runner từ Web Platform
  if (request?.type === 'PING') {
    sendResponse({
      ok: true,
      version: chrome.runtime?.getManifest?.()?.version || '0.6.6',
      workerVersion: WORKER_VERSION,
      syncVersion: 2,
      capabilities: ['GROUP_SEARCH', 'MAPS_SYNC_V2', 'FB_GROUP_SYNC_V2', 'REMOTE_CONTROL_V1'],
      extensionId: chrome.runtime?.id || 'affaocloanjmkpcinmkcbmekgipnddnm'
    });
    return false;
  }

  // 2. GET_STATE: Đồng bộ trạng thái chiến dịch thời gian thực cho Web Platform
  if (request?.type === 'GET_STATE' || request?.type === 'GET_CAMPAIGNS') {
    (async () => {
      try {
        sendResponse(await buildExtensionStateResponse());
      } catch (e) {
        sendResponse({ ok: false, error: e.message });
      }
    })();
    return true;
  }

  // 3. STOP_ALL: Dừng tất cả chiến dịch ngay lập tức từ Web Platform
  if (request?.type === 'STOP_ALL') {
    (async () => {
      try {
        const campaigns = await readCampaigns();
        const tabsToClose = [];
        for (const [id, c] of Object.entries(campaigns)) {
          if (c.active?.tabId) {
            closingTabIds.add(c.active.tabId);
            tabsToClose.push(c.active.tabId);
          }
          c.state = 'stopped';
          c.active = null;
          c.breakNote = 'Đã dừng tất cả từ Web.';
          try { await chrome.alarms.clear('tick_' + id); } catch (_) {}
        }
        await chrome.storage.local.remove('coordinator');
        currentSessionAccountId = null;
        try { await chrome.alarms.clear('queue'); } catch (_) {}
        const allAlarms = (await chrome.alarms.getAll?.().catch(() => [])) || [];
        for (const al of allAlarms) {
          if (al.name?.startsWith('tick_')) {
            try { await chrome.alarms.clear(al.name); } catch (_) {}
          }
        }
        updateKeepAwake(false);
        await clearExtensionProxy().catch(() => {});
        await chrome.storage.local.remove('campaigns');
        broadcastCampaignUpdate();
        for (const tid of tabsToClose) {
          await safeRemoveFbTab(tid);
        }
        sendResponse({ ok: true });
      } catch (e) {
        sendResponse({ ok: false, error: e.message });
      }
    })();
    return true;
  }

  // 4. STOP_ONE: Dừng 1 tài khoản cụ thể từ Web Platform
  if (request?.type === 'STOP_ONE') {
    (async () => {
      try {
        const campaigns = await readCampaigns();
        const c = campaigns[request.accountId];
        if (c) {
          const tabToClose = c.active?.tabId || null;
          if (tabToClose) closingTabIds.add(tabToClose);
          c.state = 'stopped';
          c.active = null;
          c.breakNote = 'Đã dừng từ Web.';
          await saveCampaigns(campaigns);
          try { await chrome.alarms.clear('tick_' + request.accountId); } catch (_) {}
          if (tabToClose) await safeRemoveFbTab(tabToClose);
        }
        await maybeStopGlobalAlarm();
        sendResponse({ ok: true });
      } catch (e) {
        sendResponse({ ok: false, error: e.message });
      }
    })();
    return true;
  }

  // 5. Đồng bộ dữ liệu (tài khoản, nhóm, bản nháp, bản quyền, lịch hẹn) từ Web sang Extension storage
  if (request?.type === 'SYNC_DATA_TO_EXTENSION') {
    (async () => {
      try {
        await applySyncDataToExtension(request.data, Boolean(request.allowClearLicense), { allowReduce: Boolean(request.allowReduce) });
        sendResponse({ ok: true });
      } catch (e) {
        sendResponse({ ok: false, error: e.message });
      }
    })();
    return true;
  }

  // 3. GET_DATA_FOR_MIGRATION
  if (request?.action === 'GET_DATA_FOR_MIGRATION') {
    (async () => {
      try {
        const data = await chrome.storage.local.get([
          'accounts',
          'groupCategories',
          'draft',
          'license',
          'machineId',
          'campaigns'
        ]);
        sendResponse({ success: true, data });
      } catch (err) {
        sendResponse({ success: false, error: err.message });
      }
    })();
    return true;
  }

  // 4. Cho phép chạy toàn bộ tác vụ đăng bài, chiến dịch, maps trực tiếp từ Web Platform
  const fakeSender = { id: chrome.runtime.id, isExternal: true, origin: sender.origin, tab: sender.tab };
  return handleRuntimeMessage(request, fakeSender, sendResponse);
});
