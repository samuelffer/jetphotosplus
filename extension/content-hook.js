/*
 * JetPhotos+ — Page-context network observer
 *
 * Injected into the page world by content.js to observe JetPhotos' own
 * fetch/XHR requests to PostHandler.php:
 *   - PostHandler.php?addFavorite=<ID>&doAjax=true
 *   - PostHandler.php?removeFavorite=<ID>&doAjax=true
 *
 * The endpoint responds with literal "true" or "false" text, so success is
 * determined from the response body rather than HTTP status alone. Requests
 * are never blocked or modified; confirmed results are dispatched to the
 * isolated content script via CustomEvent on window.
 */
(function () {
  'use strict';

  const EVENT_NAME = 'jpplus-like-net-result';

  function parseLikeAction(url) {
    const str = String(url || '');
    let match = str.match(/[?&]addFavorite=(\d+)/i);
    if (match) return { id: match[1], action: 'add' };
    match = str.match(/[?&]removeFavorite=(\d+)/i);
    if (match) return { id: match[1], action: 'remove' };
    return null;
  }

  function parseResponse(bodyText, httpOk) {
    if (!httpOk || typeof bodyText !== 'string') return { ok: false, alreadyLiked: false };
    const trimmed = bodyText.trim();
    if (!trimmed || trimmed.startsWith('<')) return { ok: false, alreadyLiked: false };

    const lower = trimmed.toLowerCase();
    if (lower === 'true') return { ok: true, alreadyLiked: false };
    if (lower === 'false') return { ok: false, alreadyLiked: false };

    try {
      const json = JSON.parse(trimmed);
      if (typeof json === 'boolean') return { ok: json, alreadyLiked: false };
      if (json && typeof json.status === 'string') {
        const st = json.status.trim().toLowerCase();
        if (st === 'success' || st === 'ok') return { ok: true, alreadyLiked: false };
        if (st === 'failed' || st === 'error' || st === 'fail') {
          const msg = String(json.message || '');
          const alreadyLiked = /already\s*(liked|favorited)/i.test(msg);
          return { ok: alreadyLiked, alreadyLiked };
        }
      }
      if (json && typeof json.success === 'boolean') return { ok: json.success, alreadyLiked: false };
      if (json && typeof json.ok === 'boolean') return { ok: json.ok, alreadyLiked: false };
    } catch (_) {
      return { ok: false, alreadyLiked: false };
    }
    return { ok: false, alreadyLiked: false };
  }

  function notify(url, result, method) {
    try {
      const parsed = parseLikeAction(url);
      if (!parsed) return;
      const ok = typeof result === 'object' ? Boolean(result?.ok) : Boolean(result);
      const alreadyLiked = typeof result === 'object' ? Boolean(result?.alreadyLiked) : false;
      window.dispatchEvent(new CustomEvent(EVENT_NAME, {
        detail: {
          url: String(url || ''),
          ok,
          alreadyLiked,
          method: String(method || ''),
          id: parsed.id,
          action: parsed.action
        }
      }));
    } catch (_) {
      // Never allow observer errors to affect page execution.
    }
  }

  const origFetch = window.fetch;
  if (typeof origFetch === 'function') {
    window.fetch = function (input, init) {
      const url = typeof input === 'string' ? input : (input && (input.url || input.href)) || '';
      const method = (init && init.method) || (input && input.method) || 'GET';
      const result = origFetch.apply(this, arguments);
      if (parseLikeAction(url)) {
        result.then(
          res => {
            const httpOk = !!(res && res.ok);
            // Clone before reading so the page can still consume the original response body.
            res.clone().text()
              .then(text => notify(url, parseResponse(text, httpOk), method))
              .catch(() => notify(url, { ok: httpOk, alreadyLiked: false }, method));
          },
          () => notify(url, { ok: false, alreadyLiked: false }, method)
        );
      }
      return result;
    };
  }

  const OrigOpen = XMLHttpRequest.prototype.open;
  const OrigSend = XMLHttpRequest.prototype.send;

  XMLHttpRequest.prototype.open = function (method, url) {
    this.__jpUrl = url;
    this.__jpMethod = method;
    return OrigOpen.apply(this, arguments);
  };

  XMLHttpRequest.prototype.send = function () {
    if (parseLikeAction(this.__jpUrl)) {
      this.addEventListener('loadend', () => {
        const httpOk = this.status >= 200 && this.status < 300;
        let bodyText = '';
        try {
          bodyText = this.responseText;
        } catch (_) {
          // responseType may not expose responseText; fall back to HTTP status.
        }
        notify(this.__jpUrl, parseResponse(bodyText, httpOk), this.__jpMethod);
      });
    }
    return OrigSend.apply(this, arguments);
  };
})();
