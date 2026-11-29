/**
 * Google Analytics 4 (GA4) 共通ローダー ＆ イベント計測モジュール
 *
 * ルートの config.ini から測定IDを読み込み、gtag.js を動的ロードする。
 * 各ページの <head> で本ファイルを読み込み、GA4.init(options) を呼び出して使用する。
 */
(function (global) {
  'use strict';

  const PLACEHOLDER_ID = 'G-XXXXXXXXXX';
  const MAX_QUEUE_SIZE = 100;
  const SCRIPT_SRC = document.currentScript ? document.currentScript.src : '';

  global.dataLayer = global.dataLayer || [];
  if (typeof global.gtag !== 'function') {
    global.gtag = function gtag() {
      global.dataLayer.push(arguments);
    };
  }

  let initPromise = null;
  let isInitialized = false;
  let isConfigured = false;
  let currentMeasurementId = null;
  let defaultEventParams = {};
  const eventQueue = [];

  /**
   * 読み込む config.ini の候補パス一覧を構築する
   */
  function resolveConfigPaths(configPath) {
    const candidates = [];

    if (Array.isArray(configPath)) {
      candidates.push(...configPath);
    } else if (typeof configPath === 'string' && configPath.trim()) {
      candidates.push(configPath.trim());
    } else {
      if (SCRIPT_SRC) {
        try {
          candidates.push(new URL('./config.ini', SCRIPT_SRC).href);
        } catch (err) {
          // 相対パス解決に失敗した場合はフォールバック候補を使用
        }
      }
      candidates.push('../config.ini', './config.ini');
    }

    return Array.from(new Set(candidates));
  }

  /**
   * INI 形式テキストをパースしてセクション別オブジェクトに変換する
   */
  function parseIni(iniText) {
    const result = { _global: {} };
    let currentSection = '_global';

    for (const rawLine of String(iniText || '').split(/\r?\n/)) {
      const line = rawLine.replace(/^\uFEFF/, '').trim();
      if (!line || line.startsWith(';') || line.startsWith('#')) {
        continue;
      }

      const sectionMatch = line.match(/^\[([^\]]+)\]$/);
      if (sectionMatch) {
        currentSection = sectionMatch[1].trim().toLowerCase();
        if (!result[currentSection]) {
          result[currentSection] = {};
        }
        continue;
      }

      const eqIndex = line.indexOf('=');
      if (eqIndex === -1) continue;

      const key = line.slice(0, eqIndex).trim().toLowerCase();
      let val = line.slice(eqIndex + 1).trim();

      if (
        (val.startsWith('"') && val.indexOf('"', 1) !== -1) ||
        (val.startsWith("'") && val.indexOf("'", 1) !== -1)
      ) {
        const quote = val[0];
        val = val.slice(1, val.indexOf(quote, 1)).trim();
      } else {
        val = val.split(/[;#]/)[0].trim();
      }

      result[currentSection][key] = val;
    }

    return result;
  }

  /**
   * パース済み INI オブジェクトから GA4 測定IDを抽出する
   */
  function extractMeasurementId(parsedIni) {
    const candidateSections = ['analytics', 'ga4', 'google_analytics', '_global'];
    const candidateKeys = [
      'ga4_measurement_id',
      'measurement_id',
      'ga4_id',
      'ga_id',
      'tracking_id',
      'id'
    ];

    for (const section of candidateSections) {
      const entries = parsedIni[section];
      if (!entries) continue;
      for (const key of candidateKeys) {
        if (entries[key]) {
          return entries[key];
        }
      }
    }

    return '';
  }

  /**
   * 有効な GA4 測定IDかを判定する
   */
  function isValidMeasurementId(id) {
    if (!id) return false;
    const normalized = String(id).trim();
    if (normalized.toUpperCase() === PLACEHOLDER_ID) return false;
    return /^G-[A-Z0-9]{4,}$/i.test(normalized);
  }

  /**
   * 候補パスから config.ini を取得して測定IDを返す
   */
  async function fetchMeasurementId(paths) {
    for (const path of paths) {
      try {
        const res = await fetch(path, { cache: 'no-store' });
        if (!res.ok) continue;
        const text = await res.text();
        const parsed = parseIni(text);
        const extracted = extractMeasurementId(parsed);
        if (isValidMeasurementId(extracted)) {
          return extracted.trim();
        }
        return null;
      } catch (err) {
        // file:// 直開きや未配置パスでは次の候補を試行
      }
    }
    return null;
  }

  /**
   * gtag.js を一度だけ head に注入する
   */
  function injectGtagScript(measurementId) {
    const src = 'https://www.googletagmanager.com/gtag/js?id=' + encodeURIComponent(measurementId);
    const exists = document.querySelector('script[src="' + src + '"]');
    if (exists) return;

    const script = document.createElement('script');
    script.async = true;
    script.src = src;
    document.head.appendChild(script);
  }

  /**
   * 初期化完了前に溜まったイベントキューを送信する
   */
  function flushEventQueue() {
    while (eventQueue.length > 0) {
      const item = eventQueue.shift();
      dispatchEvent(item.eventName, item.params);
    }
  }

  /**
   * イベントを実際に送信（または未設定時は Dry-Run ログ出力）
   */
  function dispatchEvent(eventName, params) {
    try {
      if (isConfigured && typeof global.gtag === 'function') {
        global.gtag('event', eventName, params);
      } else {
        console.debug('[GA4 Dry-Run]', eventName, params);
      }
    } catch (err) {
      console.debug('[GA4 skipped]', eventName, err);
    }
  }

  /**
   * GA4 を初期化する（複数回呼ばれても1回のみ実行）
   * @param {Object} [options]
   * @param {string|string[]} [options.configPath] config.ini のパス（省略時は ga4.js と同階層の config.ini を参照）
   * @param {Object} [options.config] gtag('config', id, ...) に渡す追加パラメータ
   * @param {Object} [options.defaultParams] 全イベントに自動付与する共通パラメータ
   * @returns {Promise<string|null>} 有効な測定ID（未設定・失敗時は null）
   */
  function init(options) {
    if (initPromise) {
      return initPromise;
    }

    const opts = options || {};
    defaultEventParams = Object.assign({}, opts.defaultParams || {});
    const configParams = Object.assign({ anonymize_ip: true }, opts.config || {});
    const paths = resolveConfigPaths(opts.configPath);

    initPromise = (async function () {
      try {
        const id = await fetchMeasurementId(paths);
        if (id) {
          currentMeasurementId = id;
          isConfigured = true;
          injectGtagScript(id);
          global.gtag('js', new Date());
          global.gtag('config', id, configParams);
        }
      } catch (err) {
        // 通信エラー・ブロッカー環境でもアプリ動作を妨げない
        currentMeasurementId = null;
        isConfigured = false;
      } finally {
        isInitialized = true;
        flushEventQueue();
      }
      return currentMeasurementId;
    })();

    return initPromise;
  }

  /**
   * GA4 カスタムイベントを安全に送信する
   * @param {string} eventName イベント名
   * @param {Object} [params] イベントパラメータ
   */
  function trackEvent(eventName, params) {
    if (!eventName) return;
    try {
      const mergedParams = Object.assign({}, defaultEventParams, params || {});
      if (!isInitialized) {
        if (eventQueue.length < MAX_QUEUE_SIZE) {
          eventQueue.push({ eventName: eventName, params: mergedParams });
        }
        return;
      }
      dispatchEvent(eventName, mergedParams);
    } catch (err) {
      console.debug('[GA4 skipped]', eventName, err);
    }
  }

  // GA4.init() が明示的に呼ばれなかったページでも DOMContentLoaded で自動初期化
  document.addEventListener('DOMContentLoaded', function () {
    if (!initPromise) {
      init();
    }
  });

  global.GA4 = {
    init: init,
    trackEvent: trackEvent,
    getMeasurementId: function () {
      return currentMeasurementId;
    },
    isReady: function () {
      return isInitialized && isConfigured;
    }
  };
})(window);
