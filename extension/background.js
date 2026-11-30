// JetPhotos+ — Background service worker
//
// Monitors both:
// 1. JetPhotos queue "Total Screened" counter for daily review pace history.
// 2. GitHub Releases API (conditional ETag polling) for automatic update alerts.

const JP_WEBEXT = globalThis.browser || globalThis.chrome || null;

function callWebExtAsync(target, methodName, args, fallbackValue) {
  const fn = target?.[methodName];
  if (typeof fn !== 'function') return Promise.resolve(fallbackValue);

  return new Promise(resolve => {
    let settled = false;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };
    const timer = setTimeout(() => finish(fallbackValue), 1500);
    const done = (val) => {
      clearTimeout(timer);
      finish(val);
    };

    try {
      const maybePromise = fn.call(target, ...args, (result) => {
        try {
          if (JP_WEBEXT?.runtime?.lastError) { done(fallbackValue); return; }
        } catch (_) { done(fallbackValue); return; }
        done(result);
      });
      if (maybePromise && typeof maybePromise.then === 'function') {
        maybePromise.then(done, () => done(fallbackValue));
      }
    } catch (_) {
      try {
        const p = fn.call(target, ...args);
        if (p && typeof p.then === 'function') p.then(done, () => done(fallbackValue));
        else done(fallbackValue);
      } catch (_) {
        done(fallbackValue);
      }
    }
  });
}

function getStoredValue(keys) {
  const storage = JP_WEBEXT?.storage?.local;
  const list = Array.isArray(keys) ? keys : [keys];
  if (!storage?.get) return Promise.resolve({});
  return callWebExtAsync(storage, 'get', [list], {}).then(res => res || {});
}

function setStoredValue(items) {
  const storage = JP_WEBEXT?.storage?.local;
  if (!storage?.set) return Promise.resolve(false);
  return callWebExtAsync(storage, 'set', [items], undefined).then(res => res !== false);
}

const JP_QUEUE_URL = 'https://www.jetphotos.com/members/queue.php';
const JP_QUEUE_ALARM = 'jp-queue-daily-tracker';
const JP_QUEUE_POLL_MINUTES = 10;
const JP_QUEUE_DAILY_KEY = 'jpQueueDailyStats';
const JP_QUEUE_DAILY_MAX_DAYS = 60;
const JP_BADGE_COLOR = '#4299dc';

const JP_RELEASE_API_URL = 'https://api.github.com/repos/samuelffer/jetphotosplus/releases/latest';
const JP_RELEASE_CHECK_ALARM = 'jp-release-update-check';
// Conditional GET with If-None-Match (ETag) returns HTTP 304 without consuming
// GitHub API rate-limit quota, allowing fast 15-minute automatic update detection.
const JP_RELEASE_CHECK_INTERVAL_MINUTES = 15;
const JP_RELEASE_CHECK_INTERVAL_MS = JP_RELEASE_CHECK_INTERVAL_MINUTES * 60 * 1000;
const JP_RELEASE_INFO_KEY = 'jpLatestReleaseInfo';
const JP_RELEASE_CHECK_META_KEY = 'jpReleaseCheckMeta';

function extractReleaseHighlights(rawBody) {
  if (!rawBody || typeof rawBody !== 'string') return [];
  const lines = rawBody.replace(/\r\n/g, '\n').split('\n');
  const highlights = [];
  for (const raw of lines) {
    let line = raw.trim();
    if (!line || line.startsWith('#') || line.startsWith('---') || line.startsWith('>')) continue;
    line = line
      .replace(/^[-*•]\s+/, '')
      .replace(/^\d+\.\s+/, '')
      .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
      .replace(/[*_`~]/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (line.length < 4) continue;
    highlights.push(line.length > 140 ? `${line.slice(0, 137)}...` : line);
    if (highlights.length >= 5) break;
  }
  return highlights;
}

function parseSemver(value) {
  const match = String(value || '').trim().replace(/^v/i, '').match(/^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/);
  if (!match) return null;
  const suffix = match[4] || '';
  const revMatch = suffix.match(/^r(\d+)$/i);
  return {
    major: +match[1],
    minor: +match[2],
    patch: +match[3],
    postRevision: revMatch ? Number(revMatch[1]) : 0,
    prerelease: (!revMatch && suffix) ? suffix.split('.') : []
  };
}

function compareSemver(left, right) {
  const a = parseSemver(left);
  const b = parseSemver(right);
  if (!a || !b) return null;
  for (const part of ['major', 'minor', 'patch']) {
    if (a[part] !== b[part]) return a[part] > b[part] ? 1 : -1;
  }
  // Pre-releases (alpha/beta/rc) sort before normal releases; post-release revisions (-r1, -r2) sort after.
  if (a.prerelease.length && !b.prerelease.length) return -1;
  if (!a.prerelease.length && b.prerelease.length) return 1;
  if (a.prerelease.length && b.prerelease.length) {
    for (let i = 0; i < Math.max(a.prerelease.length, b.prerelease.length); i++) {
      if (a.prerelease[i] === undefined) return -1;
      if (b.prerelease[i] === undefined) return 1;
      if (a.prerelease[i] === b.prerelease[i]) continue;
      const an = /^\d+$/.test(a.prerelease[i]);
      const bn = /^\d+$/.test(b.prerelease[i]);
      if (an && bn) return Number(a.prerelease[i]) > Number(b.prerelease[i]) ? 1 : -1;
      if (an !== bn) return an ? -1 : 1;
      return a.prerelease[i] > b.prerelease[i] ? 1 : -1;
    }
  }
  if (a.postRevision !== b.postRevision) {
    return a.postRevision > b.postRevision ? 1 : -1;
  }
  return 0;
}

let releaseCheckInFlight = null;

async function checkForReleaseUpdate(force = false) {
  if (releaseCheckInFlight && !force) return releaseCheckInFlight;

  releaseCheckInFlight = (async () => {
    const manifest = JP_WEBEXT?.runtime?.getManifest?.();
    const installedVersion = manifest?.version;
    if (!installedVersion || !JP_WEBEXT?.storage?.local || typeof fetch !== 'function') {
      return { ok: false, error: 'Storage or fetch unavailable' };
    }

    const stored = await getStoredValue([JP_RELEASE_CHECK_META_KEY, JP_RELEASE_INFO_KEY]);
    const oldMeta = stored[JP_RELEASE_CHECK_META_KEY] || {};
    let cachedRelease = stored[JP_RELEASE_INFO_KEY] || null;

    // Automatically clear stale stored release info once the user installs the new version.
    if (cachedRelease) {
      const cachedTag = String(cachedRelease.tagName || cachedRelease.tag_name || '').trim();
      if (!parseSemver(cachedTag) || compareSemver(cachedTag, installedVersion) <= 0) {
        cachedRelease = null;
        await setStoredValue({ [JP_RELEASE_INFO_KEY]: null });
      }
    }

    const now = Date.now();
    if (!force && now - Number(oldMeta.lastAttemptAtMs || 0) < JP_RELEASE_CHECK_INTERVAL_MS) {
      return {
        ok: true,
        cached: true,
        installedVersion,
        release: cachedRelease,
        checkedAtMs: Number(oldMeta.lastSuccessfulCheckAtMs || oldMeta.lastAttemptAtMs || 0)
      };
    }

    const meta = { ...oldMeta, lastAttemptAtMs: now };
    await setStoredValue({ [JP_RELEASE_CHECK_META_KEY]: meta });

    try {
      const headers = { Accept: 'application/vnd.github+json' };
      if (!force && oldMeta.etag && oldMeta.lastSuccessfulCheckAtMs) {
        headers['If-None-Match'] = oldMeta.etag;
      }
      const response = await fetch(JP_RELEASE_API_URL, {
        method: 'GET',
        headers,
        cache: 'no-store',
        credentials: 'omit'
      });

      if (response.status === 304) {
        await setStoredValue({
          [JP_RELEASE_CHECK_META_KEY]: {
            ...meta,
            etag: oldMeta.etag || '',
            lastSuccessfulCheckAtMs: now
          }
        });
        return {
          ok: true,
          installedVersion,
          release: cachedRelease,
          checkedAtMs: now
        };
      }
      if (!response.ok) throw new Error(`GitHub API HTTP ${response.status}`);

      const release = await response.json();
      const tagName = String(release?.tag_name || '').trim();
      if (!parseSemver(tagName) || compareSemver(tagName, installedVersion) <= 0) {
        await setStoredValue({
          [JP_RELEASE_INFO_KEY]: null,
          [JP_RELEASE_CHECK_META_KEY]: {
            ...meta,
            etag: response.headers?.get?.('ETag') || '',
            lastSuccessfulCheckAtMs: now
          }
        });
        return { ok: true, installedVersion, release: null, checkedAtMs: now };
      }

      const zipAsset = Array.isArray(release.assets)
        ? release.assets.find(asset => String(asset?.name || '').toLowerCase().endsWith('.zip'))
        : null;
      const releaseInfo = {
        tagName,
        name: String(release.name || tagName),
        htmlUrl: String(release.html_url || 'https://github.com/samuelffer/jetphotosplus/releases/latest'),
        zipUrl: String(zipAsset?.browser_download_url || ''),
        zipName: String(zipAsset?.name || ''),
        zipSize: Number(zipAsset?.size || 0),
        publishedAt: String(release.published_at || ''),
        notes: extractReleaseHighlights(release.body || '')
      };
      await setStoredValue({
        [JP_RELEASE_INFO_KEY]: releaseInfo,
        [JP_RELEASE_CHECK_META_KEY]: {
          ...meta,
          etag: response.headers?.get?.('ETag') || '',
          lastSuccessfulCheckAtMs: now
        }
      });
      return { ok: true, installedVersion, release: releaseInfo, checkedAtMs: now };
    } catch (error) {
      console.warn('[JetPhotos+] Could not check for updates right now:', error?.message || error);
      return { ok: false, installedVersion, error: error?.message || String(error), checkedAtMs: now };
    }
  })();

  try {
    return await releaseCheckInFlight;
  } finally {
    releaseCheckInFlight = null;
  }
}

function ensureReleaseCheckAlarm() {
  try {
    const result = JP_WEBEXT?.alarms?.create?.(JP_RELEASE_CHECK_ALARM, {
      delayInMinutes: 1,
      periodInMinutes: JP_RELEASE_CHECK_INTERVAL_MINUTES
    });
    result?.catch?.(() => {});
  } catch (_) {}
}

let queueCollectionInFlight = null;

function numFromText(value) {
  const n = parseInt(String(value ?? '').replace(/,/g, ''), 10);
  return Number.isFinite(n) ? n : null;
}

function dateLabelToKey(label) {
  const months = {
    january: 1, february: 2, march: 3, april: 4, may: 5, june: 6,
    july: 7, august: 8, september: 9, october: 10, november: 11, december: 12
  };
  const m = String(label).trim().match(/^(\d{1,2})\s+([A-Za-z]+)\s+(\d{4})$/);
  if (!m) return null;
  const month = months[m[2].toLowerCase()];
  if (!month) return null;
  return `${m[3]}-${String(month).padStart(2, '0')}-${String(m[1]).padStart(2, '0')}`;
}

function stripHtml(html) {
  return String(html)
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

function parseQueuePage(html) {
  const text = stripHtml(html);
  const overallIdx = text.search(/OVERALL QUEUE STATUS/i);
  const overallText = overallIdx >= 0 ? text.slice(overallIdx) : text;

  const screenedMatch = overallText.match(/Total Screened:\s*([\d,]+)/i);
  const totalScreened = screenedMatch ? numFromText(screenedMatch[1]) : null;

  const queueMatch = overallText.match(/There are currently\s+([\d,]+)\s+total photos in the queue/i);
  const totalInQueue = queueMatch ? numFromText(queueMatch[1]) : null;

  const rowRegex = /(\d{1,2}\s+[A-Za-z]+\s+\d{4}):\s*([\d,]+)\s+total uploads\.\s*([\d,]+)\s+not yet screened\.\s*([\d,]+)\s+in screening\.\s*([\d,]+)\s+processed\./gi;
  const rows = [];
  let match;
  while ((match = rowRegex.exec(overallText)) !== null) {
    const key = dateLabelToKey(match[1]);
    if (!key) continue;
    rows.push({ key, totalUploads: numFromText(match[2]) });
  }

  const siteTodayKey = rows.reduce((latest, row) => {
    if (!latest || row.key > latest) return row.key;
    return latest;
  }, null);

  if (totalScreened == null || siteTodayKey == null) return null;
  return { totalScreened, totalInQueue, siteTodayKey };
}

function updateBadge(stats) {
  try {
    const keys = Object.keys(stats || {}).filter(key => key !== '__meta');
    const text = keys.length ? String(Math.min(keys.length, 99)) : '';
    const action = JP_WEBEXT?.action || JP_WEBEXT?.browserAction;
    action?.setBadgeText?.({ text });
    action?.setBadgeBackgroundColor?.({ color: JP_BADGE_COLOR });
    action?.setTitle?.({
      title: text
        ? `JetPhotos+ — ${text} tracked day${text === '1' ? '' : 's'}`
        : 'JetPhotos+'
    });
  } catch (_) {}
}

function loadDailyStats() {
  return getStoredValue(JP_QUEUE_DAILY_KEY).then(result => result[JP_QUEUE_DAILY_KEY] || {});
}

function saveDailyStats(stats) {
  const keys = Object.keys(stats)
    .filter(key => key !== '__meta')
    .sort();
  const trimmed = {};
  keys.slice(-JP_QUEUE_DAILY_MAX_DAYS).forEach(key => {
    trimmed[key] = stats[key];
  });
  if (stats.__meta) trimmed.__meta = stats.__meta;

  return setStoredValue({ [JP_QUEUE_DAILY_KEY]: trimmed }).then(() => {
    updateBadge(trimmed);
    return trimmed;
  });
}

async function collectQueueStats() {
  if (queueCollectionInFlight) return queueCollectionInFlight;

  queueCollectionInFlight = (async () => {
    try {
      const response = await fetch(JP_QUEUE_URL, {
        method: 'GET',
        credentials: 'include',
        cache: 'no-store'
      });

      if (!response.ok) {
        throw new Error(`queue.php responded with HTTP ${response.status}`);
      }

      const parsed = parseQueuePage(await response.text());
      if (!parsed) {
        throw new Error('Could not extract Total Screened / date from queue.php.');
      }

      const stats = await loadDailyStats();
      const now = Date.now();
      const currentKey = parsed.siteTodayKey;
      const previousKey = stats.__meta?.lastObservedDay || null;

      if (previousKey && currentKey > previousKey) {
        const previous = stats[previousKey];
        if (previous && previous.maxScreened != null) {
          previous.closed = true;
          previous.closedAtMs = now;
          previous.closeReason = 'site-day-changed';
        }
      }

      const current = stats[currentKey] || {
        maxScreened: 0,
        firstObservedAtMs: now,
        samples: 0,
        closed: false
      };

      current.maxScreened = Math.max(current.maxScreened || 0, parsed.totalScreened);
      current.lastObserved = parsed.totalScreened;
      current.lastObservedAtMs = now;
      current.samples = (current.samples || 0) + 1;
      current.totalInQueue = parsed.totalInQueue;
      current.closed = false;
      stats[currentKey] = current;

      stats.__meta = {
        lastObservedDay: currentKey,
        lastObservedAtMs: now,
        lastScreened: parsed.totalScreened,
        lastTotalInQueue: parsed.totalInQueue,
        collectorVersion: 1
      };

      const saved = await saveDailyStats(stats);
      return {
        ok: true,
        day: currentKey,
        totalScreened: parsed.totalScreened,
        maxScreened: current.maxScreened,
        totalInQueue: parsed.totalInQueue,
        stats: saved
      };
    } catch (error) {
      console.warn('[JetPhotos+] Queue stats collection failed:', error);
      return { ok: false, error: error?.message || String(error) };
    } finally {
      queueCollectionInFlight = null;
    }
  })();

  return queueCollectionInFlight;
}

function ensureQueueAlarm() {
  try {
    const result = JP_WEBEXT?.alarms?.create?.(JP_QUEUE_ALARM, {
      delayInMinutes: 1,
      periodInMinutes: JP_QUEUE_POLL_MINUTES
    });
    result?.catch?.(() => {});
  } catch (_) {}
}

JP_WEBEXT?.runtime?.onInstalled?.addListener(() => {
  ensureQueueAlarm();
  ensureReleaseCheckAlarm();
  loadDailyStats().then(updateBadge);
  collectQueueStats();
  checkForReleaseUpdate(true);
});

JP_WEBEXT?.runtime?.onStartup?.addListener(() => {
  ensureQueueAlarm();
  ensureReleaseCheckAlarm();
  loadDailyStats().then(updateBadge);
  checkForReleaseUpdate(false);
});

JP_WEBEXT?.alarms?.onAlarm?.addListener(alarm => {
  if (alarm.name === JP_QUEUE_ALARM) collectQueueStats();
  if (alarm.name === JP_RELEASE_CHECK_ALARM) checkForReleaseUpdate(false);
});

JP_WEBEXT?.runtime?.onMessage?.addListener((message, sender, sendResponse) => {
  if (message?.type === 'jp-collect-queue-now') {
    collectQueueStats().then(sendResponse);
    return true;
  }
  if (message?.type === 'jp-refresh-badge') {
    loadDailyStats().then(stats => {
      updateBadge(stats);
      sendResponse({ ok: true });
    });
    return true;
  }
  if (message?.type === 'jp-check-update-now') {
    checkForReleaseUpdate(true).then(sendResponse);
    return true;
  }
  if (message?.type === 'jp-ensure-update-check') {
    ensureReleaseCheckAlarm();
    checkForReleaseUpdate(false).then(sendResponse);
    return true;
  }
});

loadDailyStats().then(updateBadge);
