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

  function parseSuccess(bodyText, httpOk) {
    if (!httpOk || typeof bodyText !== 'string') return false;
    const trimmed = bodyText.trim();
    if (!trimmed || trimmed.startsWith('<')) return false;

    const lower = trimmed.toLowerCase();
    if (lower === 'true') return true;
    if (lower === 'false') return false;

    try {
      const json = JSON.parse(trimmed);
      if (typeof json === 'boolean') return json;
      if (json && typeof json.status === 'string') {
        const st = json.status.trim().toLowerCase();
        if (st === 'success' || st === 'ok') return true;
        if (st === 'failed' || st === 'error' || st === 'fail') return false;
      }
      if (json && typeof json.success === 'boolean') return json.success;
      if (json && typeof json.ok === 'boolean') return json.ok;
    } catch (_) {
      return false;
    }
    return false;
  }

  function notify(url, ok, method) {
    try {
      const parsed = parseLikeAction(url);
      if (!parsed) return;
      window.dispatchEvent(new CustomEvent(EVENT_NAME, {
        detail: {
          url: String(url || ''),
          ok: !!ok,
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
              .then(text => notify(url, parseSuccess(text, httpOk), method))
              .catch(() => notify(url, httpOk, method));
          },
          () => notify(url, false, method)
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
        notify(this.__jpUrl, parseSuccess(bodyText, httpOk), this.__jpMethod);
      });
    }
    return OrigSend.apply(this, arguments);
  };
})();
