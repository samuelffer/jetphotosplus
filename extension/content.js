/*
 * JetPhotos+
 * -----------------------------------
 * Author: Samuel Ferreira
 *
 * Open-source browser extension for JetPhotos.com providing:
 *   - One-click "Like missing photos" batch action on listings
 *   - Like state synchronization via page-context network observer
 *   - Zero-flash site Dark Mode + One UI Clean settings modal
 *   - Multi-page photo loader with session cache & rate-limit protection
 *   - Quick Photo Preview lightbox, Back to Top button, and queue ETA estimator
 */

(function () {
  'use strict';

  // Cross-browser WebExtensions bridge supporting Chromium (callbacks),
  // Firefox (Promises), and Orion (where browser === chrome and some WebKit
  // methods return Promises or reject callback arguments).
  const JP_WEBEXT = globalThis.browser || globalThis.chrome || null;
  const JP_LOCAL_FALLBACK_PREFIX = 'jpplus-webext-fallback:';

  function readLocalFallback(keys) {
    const result = {};
    const list = Array.isArray(keys) ? keys : [keys];
    try {
      for (const key of list) {
        const raw = localStorage.getItem(`${JP_LOCAL_FALLBACK_PREFIX}${key}`);
        if (raw !== null) result[key] = JSON.parse(raw);
      }
    } catch (_) {}
    return result;
  }

  function writeLocalFallback(items) {
    try {
      for (const [key, value] of Object.entries(items || {})) {
        localStorage.setItem(`${JP_LOCAL_FALLBACK_PREFIX}${key}`, JSON.stringify(value));
      }
      return true;
    } catch (_) {
      return false;
    }
  }

  function callWebExtWithFallback(target, methodName, args, fallbackFn) {
    const fn = target?.[methodName];
    if (typeof fn !== 'function') return Promise.resolve(fallbackFn());

    return new Promise(resolve => {
      let settled = false;
      const finish = (val) => {
        if (settled) return;
        settled = true;
        resolve(val);
      };
      const timer = setTimeout(() => finish(fallbackFn()), 1200);
      const done = (val) => {
        clearTimeout(timer);
        finish(val);
      };

      try {
        const maybePromise = fn.call(target, ...args, (result) => {
          try {
            if (JP_WEBEXT?.runtime?.lastError) { done(fallbackFn()); return; }
          } catch (_) { done(fallbackFn()); return; }
          done(result);
        });
        if (maybePromise && typeof maybePromise.then === 'function') {
          maybePromise.then(done, () => done(fallbackFn()));
        }
      } catch (_) {
        try {
          const p = fn.call(target, ...args);
          if (p && typeof p.then === 'function') p.then(done, () => done(fallbackFn()));
          else done(fallbackFn());
        } catch (_) {
          done(fallbackFn());
        }
      }
    });
  }

  function getExtensionStorage(keys) {
    const storage = JP_WEBEXT?.storage?.local;
    return callWebExtWithFallback(storage, 'get', [keys], () => readLocalFallback(keys))
      .then(result => result || readLocalFallback(keys));
  }

  function setExtensionStorage(items) {
    const storage = JP_WEBEXT?.storage?.local;
    return callWebExtWithFallback(storage, 'set', [items], () => { writeLocalFallback(items); return null; })
      .then(() => undefined);
  }

  function sendExtensionMessage(message) {
    const runtime = JP_WEBEXT?.runtime;
    return callWebExtWithFallback(runtime, 'sendMessage', [message], () => null)
      .then(response => response || null);
  }

  function getExtensionURL(path) {
    try { return JP_WEBEXT?.runtime?.getURL?.(path) || ''; }
    catch (_) { return ''; }
  }

  // Fallback class/attribute hints for already-liked state across JetPhotos layouts.
  const LIKED_HINTS = ['liked', 'is-liked', 'thumbs-up-blue', 'thumbs-up-filled', 'unlike'];

  // Inject content-hook.js into the page world via <script src> rather than
  // manifest "world": "MAIN" to preserve compatibility with older Firefox versions.
  function injectNetworkHook() {
    try {
      const script = document.createElement('script');
      script.src = getExtensionURL('content-hook.js');
      if (!script.src) return;
      script.onload = () => script.remove();
      (document.head || document.documentElement).appendChild(script);
    } catch (error) {
      console.error('[JetPhotos+] Falha ao injetar o hook de rede (a sincronia de likes fica limitada ao que o próprio site mostrar no DOM):', error);
    }
  }
  injectNetworkHook();

  // Chaves usadas no chrome.storage.local para lembrar as preferências
  // do usuário entre sessões/páginas.
  const STORAGE_KEY_SITE_DARK_MODE = 'jpSiteDarkMode'; // boolean, padrão true
  const STORAGE_KEY_QUEUE_ESTIMATOR_ENABLED = 'jpQueueEstimatorEnabled'; // boolean, padrão true
  const STORAGE_KEY_MULTI_PAGE_ENABLED = 'jpMultiPageLoaderEnabled'; // boolean, padrão false
  const STORAGE_KEY_PHOTOS_PER_PAGE = 'jpPhotosPerPage'; // number: 104 | 156
  const STORAGE_KEY_QUICK_PREVIEW_ENABLED = 'jpQuickPreviewEnabled'; // boolean, padrão true
  const STORAGE_KEY_HIDE_EMAIL_HEADER = 'jpHideEmailHeader'; // boolean, padrão true
  const STORAGE_KEY_LANGUAGE = 'jpLanguage'; // 'en' | 'pt', padrão 'en'
  const SYNC_DARK_MODE_KEY = 'jpplus_sync_dark_mode'; // espelho síncrono em localStorage para 0ms anti-flash
  const SYNC_MULTI_PAGE_KEY = 'jpplus_sync_multi_page';
  const SYNC_PHOTOS_PER_PAGE_KEY = 'jpplus_sync_photos_per_page';
  const SYNC_HIDE_EMAIL_KEY = 'jpplus_sync_hide_email';
  const SYNC_LANGUAGE_KEY = 'jpplus_sync_lang';
  const PROFILE_NAME_CACHE_KEY = 'jpplus_profile_name_map_v1';

  // ---------------------------------------------------------------------
  // Preload anti-FOUC síncrono (0ms): aplica o fundo escuro e a classe
  // jp-site-dark-active IMEDIATAMENTE em document_start antes do navegador
  // pintar qualquer pixel do <body>, eliminando 100% a piscada clara ao
  // navegar entre páginas do JetPhotos.
  // ---------------------------------------------------------------------
  const PRELOAD_HIDE_CLASS = 'jp-dark-preload-hide';
  const PRELOAD_HIDE_STYLE_ID = 'jp-dark-preload-style';
  let preloadHideRemoved = false;

  function injectPreloadDarkStyle() {
    if (document.getElementById(PRELOAD_HIDE_STYLE_ID)) return;
    const style = document.createElement('style');
    style.id = PRELOAD_HIDE_STYLE_ID;
    style.textContent = `
      html.jp-site-dark-active,
      html.jp-site-dark-active body,
      html.jp-site-dark-active .page,
      html.jp-site-dark-active .main,
      html.jp-site-dark-active .main__section {
        background-color: #202124 !important;
        color: #e8e8e8 !important;
      }
    `;
    (document.head || document.documentElement).appendChild(style);
  }

  function removePreloadHide() {
    if (preloadHideRemoved) return;
    preloadHideRemoved = true;
    document.documentElement.classList.remove(PRELOAD_HIDE_CLASS);
    const style = document.getElementById(PRELOAD_HIDE_STYLE_ID);
    if (style) style.remove();
  }

  function readSyncDarkMode() {
    try {
      const val = localStorage.getItem(SYNC_DARK_MODE_KEY);
      if (val === '1') return true;
      if (val === '0') return false;
    } catch (_) {}
    return null;
  }

  function writeSyncDarkMode(isOn) {
    try {
      localStorage.setItem(SYNC_DARK_MODE_KEY, isOn ? '1' : '0');
    } catch (_) {}
  }

  (function preloadDarkModeCheck() {
    const syncVal = readSyncDarkMode();
    if (syncVal !== false) {
      document.documentElement.classList.add('jp-site-dark-active');
      injectPreloadDarkStyle();
    }
    try {
      getExtensionStorage([STORAGE_KEY_SITE_DARK_MODE]).then(result => {
        const isOn = result[STORAGE_KEY_SITE_DARK_MODE] !== false;
        writeSyncDarkMode(isOn);
        if (isOn) {
          document.documentElement.classList.add('jp-site-dark-active');
          injectPreloadDarkStyle();
        } else {
          document.documentElement.classList.remove('jp-site-dark-active');
          removePreloadHide();
        }
      });
    } catch (err) {
      if (!isContextInvalidatedError(err)) throw err;
    }
  })();

  const DONATE_URL = 'https://samuelffer.github.io/jetphotosplus/doar.html';
  const TEXTS_BY_LANG = {
    en: {
      settings: 'Settings',
      close: 'Close',
      viewReleases: "See what's new",
      reportIssue: 'Report an issue',
      aboutJetPhotosPlus: 'About JetPhotos+',
      donate: 'Donate',
      analyzing: 'Analyzing page...',
      likeMissing: 'Like missing photos',
      missing: 'missing',
      allLiked: 'All liked!',
      allLikedToast: 'All photos on this page are already liked',
      experimental: 'Experimental',
      languageSection: 'Language',
      languageLabel: 'Extension language',
      languageHelp: 'Choose the display language for the JetPhotos+ interface.',
      languageOptionEn: 'English',
      languageOptionPt: 'Português (Brasil)',
      multiPageSection: 'Photo Listings',
      multiPageLoader: 'Extended photos per page',
      multiPageLoaderHelp: 'Automatically loads additional pages into the current grid so you can view and like more photos at once. Disable on slower devices.',
      photosPerPage: 'Photos per page',
      photosPerPageHelp: 'Based on 52 photos per JetPhotos page.',
      photosPerPageOption: (count, pages) => `${count} photos (${pages} pages)`,
      showingPagesRange: (startPage, endPage) => `Showing pages ${startPage}\u2013${endPage}`,
      quickPreview: 'Quick photo preview',
      quickPreviewHelp: 'Adds a discreet expand button on listing thumbnails to preview full-size photos and like them without leaving the page.',
      quickPreviewBtn: 'Quick preview',
      quickPreviewPrev: 'Previous',
      quickPreviewNext: 'Next',
      quickPreviewBy: (name) => `By ${name}`,
      openPhotoPage: 'Open photo',
      likePhoto: 'Like',
      likedPhoto: 'Liked',
      backToTop: 'Back to top',
      rateLimitPaused: 'JetPhotos rate limit reached — paused loading extra pages.',
      appearanceSection: 'Appearance & Tools',
      diagnosticsSection: 'Diagnostics',
      loadingMorePages: (loaded, target, pageNum) => `Loading page ${pageNum} (${loaded} / ${target} photos)...`,
      loadedPagesSummary: (totalPhotos, startPage, endPage) => startPage === endPage
        ? `Showing ${totalPhotos} photos (Page ${startPage})`
        : `Showing ${totalPhotos} photos (Pages ${startPage}\u2013${endPage})`,
      loadNextPageBtn: (nextPageNum) => `Load 52 more photos (Page ${nextPageNum})`,
      pageDividerLabel: (pageNum, count) => `Page ${pageNum} · ${count} photos`,
      releaseUpdateAvailable: () => 'Update available',
      releaseUpdateBodyDirect: 'A newer version of JetPhotos+ is ready to download from GitHub.',
      releaseUpdateBodyPage: 'A newer version of JetPhotos+ is published on GitHub Releases.',
      downloadUpdate: 'Download update',
      viewReleasePage: 'Release notes',
      updateRemindLater: 'Later',
      updateSkipVersion: 'Skip',
      updateWhatsNew: "What's new",
      updateHowToInstall: 'How to install',
      updateHowToSteps: [
        'Download and extract the ZIP file to your extension folder.',
        'Open chrome://extensions (Developer mode enabled).',
        'Click Reload on JetPhotos+ or Load unpacked.'
      ],
      updatesSection: 'Updates',
      updateCheckNow: 'Check now',
      updateChecking: 'Checking...',
      updateUpToDate: 'Up to date',
      updateAvailableShort: (ver) => `${ver} available`,
      updateCheckFailed: 'Could not reach GitHub right now.',
      updateViewDetails: 'View update',
      updateLastChecked: (when) => `Last checked ${when}`,
      updateTimeJustNow: 'just now',
      updateTimeMinsAgo: (m) => `${m}m ago`,
      updateTimeHoursAgo: (h) => `${h}h ago`,
      updateTimeDaysAgo: (d) => `${d}d ago`,
      updateNeverChecked: 'Checks GitHub automatically in the background.',
      siteDarkMode: 'Site dark mode (beta)',
      siteDarkModeHelp: 'Darkens JetPhotos and the extension interface. Photos and brand colors are not changed.',
      hideEmailHeader: 'Show display name in header',
      hideEmailHeaderHelp: 'Displays your JetPhotos profile name instead of your email in the top bar. Open or hover the account menu to see your email.',
      accountTooltip: (email) => `Account: ${email}`,
      queueEstimator: 'Queue days estimator (beta)',
      queueEstimatorHelp: 'Estimates how long your photo may take to be reviewed on queue.php.',
      queueEstimate: 'JetPhotos+ Queue Estimate',
      likeWidgetLabel: 'JETPHOTOS+ · Likes',
      screenedToday: 'Screened Today:',
      dailyAverage: 'Daily Rate:',
      dailyRatePerDay: (n) => `~${Math.round(n).toLocaleString('en-US')}/day`,
      estimatedQueueTime: 'Wait Time:',
      lastCollection: 'Last Update:',
      collectingHistory: 'Collecting...',
      noHistoryNote: 'The average will be calculated after the first completed day.',
      avgClosed: (n) => `Average of the last ${n} completed day${n === 1 ? '' : 's'}`,
      collectNow: 'Collect now',
      collecting: 'Collecting...',
      noPhotosQueue: 'You have no photos in the queue right now.',
      photosAhead: (n, eta) => `${n.toLocaleString('en-US')} photos ahead — ${eta}`,
      noRate: 'no queue rate data yet',
      queueReadError: 'Could not read the queue data on this page.',
      buildingHistory: "Building automatic queue-rate history. Using today's highest Total Screened for now; after a few days, the average of completed days will be used.",
      rateToday: 'highest Total Screened observed today',
      rateClosed: (n) => `average of the last ${n} completed day${n === 1 ? '' : 's'}`,
      ratePeriod: "today's Total Screened (history still calibrating)",
      rateSnapshot: (n) => `${n} tracked queue day${n === 1 ? '' : 's'}`,
      rateFallback: 'provisional estimate while calibrating',
      currentRate: (n, basis) => `Current rate: <b>~${Math.round(n).toLocaleString('en-US')} photos/day</b>${basis ? ` (${basis})` : ''}`,
      generalEta: (eta) => `General waiting estimate: <b>${eta}</b>`,
      queueTotal: (n) => `Total site queue: ${n.toLocaleString('en-US')} photos.`,
      timezoneAhead: (n) => ` Site time is ${Math.abs(n)} day(s) ahead of your computer.`,
      timezoneBehind: (n) => ` Site time is ${Math.abs(n)} day(s) behind your computer.`,
      aroundDate: 'around',
      dayUnit: (n) => `day${n === 1 ? '' : 's'}`,
      estimatedSuffix: (duration, dateStr) => `≈ ${duration} estimated (${dateStr})`,
      trackedDays: (n) => `${n} tracked day${n === 1 ? '' : 's'}`,
      historyData: 'Queue History',
      historyDataHelp: 'Backup of queue pace (photos reviewed per day). Import merges with existing data without deleting it.',
      exportHistory: 'Export history',
      importHistory: 'Import history',
      historyExported: 'History exported.',
      historyImported: (n) => `History imported: ${n} day${n === 1 ? '' : 's'}.`,
      historyImportFail: 'Could not import that file.',
      estimatedReview: 'Estimated Review:',
      selectPlaceholder: 'Select...',
      clearLabel: 'Clear',
      noResultsFound: 'No results found',
      showingFilteredCount: (shown, total) => `Showing ${shown} of ${total} — type to filter`,
    },
    pt: {
      settings: 'Configurações',
      close: 'Fechar',
      viewReleases: 'Ver novidades',
      reportIssue: 'Relatar problema',
      aboutJetPhotosPlus: 'Sobre o JetPhotos+',
      donate: 'Doar',
      analyzing: 'Analisando página...',
      likeMissing: 'Curtir fotos faltantes',
      missing: 'faltando',
      allLiked: 'Tudo curtido!',
      allLikedToast: 'Todas as fotos desta página já estão curtidas',
      experimental: 'Experimental',
      languageSection: 'Idioma',
      languageLabel: 'Idioma da extensão',
      languageHelp: 'Escolha o idioma de exibição da interface do JetPhotos+.',
      languageOptionEn: 'English',
      languageOptionPt: 'Português (Brasil)',
      multiPageSection: 'Listagens de fotos',
      multiPageLoader: 'Mais fotos por página',
      multiPageLoaderHelp: 'Carrega páginas extras automaticamente na grade atual para visualizar e curtir mais fotos de uma vez. Desative em dispositivos mais lentos.',
      photosPerPage: 'Fotos por página',
      photosPerPageHelp: 'Baseado em 52 fotos por página do JetPhotos.',
      photosPerPageOption: (count, pages) => `${count} fotos (${pages} páginas)`,
      showingPagesRange: (startPage, endPage) => `Mostrando páginas ${startPage}\u2013${endPage}`,
      quickPreview: 'Pré-visualização rápida',
      quickPreviewHelp: 'Adiciona um botão discreto nas miniaturas para ampliar a foto em tamanho real e curtir sem sair da página.',
      quickPreviewBtn: 'Pré-visualização rápida',
      quickPreviewPrev: 'Anterior',
      quickPreviewNext: 'Próxima',
      quickPreviewBy: (name) => `Por ${name}`,
      openPhotoPage: 'Abrir foto',
      likePhoto: 'Curtir',
      likedPhoto: 'Curtida',
      backToTop: 'Voltar ao topo',
      rateLimitPaused: 'Limite de requisições do JetPhotos atingido — carregamento extra pausado.',
      appearanceSection: 'Aparência e ferramentas',
      diagnosticsSection: 'Diagnóstico',
      loadingMorePages: (loaded, target, pageNum) => `Carregando página ${pageNum} (${loaded} / ${target} fotos)...`,
      loadedPagesSummary: (totalPhotos, startPage, endPage) => startPage === endPage
        ? `Mostrando ${totalPhotos} fotos (Página ${startPage})`
        : `Mostrando ${totalPhotos} fotos (Páginas ${startPage}\u2013${endPage})`,
      loadNextPageBtn: (nextPageNum) => `Carregar mais 52 fotos (Página ${nextPageNum})`,
      pageDividerLabel: (pageNum, count) => `Página ${pageNum} · ${count} fotos`,
      releaseUpdateAvailable: () => 'Atualização disponível',
      releaseUpdateBodyDirect: 'Uma nova versão do JetPhotos+ está pronta para baixar no GitHub.',
      releaseUpdateBodyPage: 'Uma nova versão do JetPhotos+ foi publicada no GitHub Releases.',
      downloadUpdate: 'Baixar atualização',
      viewReleasePage: 'Notas da versão',
      updateRemindLater: 'Depois',
      updateSkipVersion: 'Ignorar',
      updateWhatsNew: 'Novidades',
      updateHowToInstall: 'Como instalar',
      updateHowToSteps: [
        'Baixe e extraia o arquivo ZIP na pasta da extensão.',
        'Abra chrome://extensions (com o Modo de desenvolvedor ativado).',
        'Clique em Recarregar no JetPhotos+ ou Carregar sem compactação.'
      ],
      updatesSection: 'Atualizações',
      updateCheckNow: 'Verificar agora',
      updateChecking: 'Verificando...',
      updateUpToDate: 'Atualizado',
      updateAvailableShort: (ver) => `${ver} disponível`,
      updateCheckFailed: 'Não foi possível conectar ao GitHub agora.',
      updateViewDetails: 'Ver atualização',
      updateLastChecked: (when) => `Última verificação ${when}`,
      updateTimeJustNow: 'agora mesmo',
      updateTimeMinsAgo: (m) => `há ${m} min`,
      updateTimeHoursAgo: (h) => `há ${h} h`,
      updateTimeDaysAgo: (d) => `há ${d} d`,
      updateNeverChecked: 'Verifica o GitHub automaticamente em segundo plano.',
      siteDarkMode: 'Modo escuro do site (beta)',
      siteDarkModeHelp: 'Escurece o JetPhotos e a interface da extensão. As fotos e cores da marca não são alteradas.',
      hideEmailHeader: 'Mostrar nome de exibição no topo',
      hideEmailHeaderHelp: 'Exibe o nome do seu perfil no JetPhotos em vez do e-mail na barra superior. Passe o mouse ou abra o menu da conta para ver o e-mail.',
      accountTooltip: (email) => `Conta: ${email}`,
      queueEstimator: 'Estimador de dias na fila (beta)',
      queueEstimatorHelp: 'Estima quanto tempo sua foto pode levar para ser avaliada em queue.php.',
      queueEstimate: 'Estimativa de fila JetPhotos+',
      likeWidgetLabel: 'JETPHOTOS+ · Curtidas',
      screenedToday: 'Avaliadas hoje:',
      dailyAverage: 'Média diária:',
      dailyRatePerDay: (n) => `~${Math.round(n).toLocaleString('pt-BR')}/dia`,
      estimatedQueueTime: 'Tempo de espera:',
      lastCollection: 'Última coleta:',
      collectingHistory: 'Coletando...',
      noHistoryNote: 'A média será calculada após o primeiro dia completo.',
      avgClosed: (n) => `Média ${n === 1 ? 'do último dia completo' : `dos últimos ${n} dias completos`}`,
      collectNow: 'Coletar agora',
      collecting: 'Coletando...',
      noPhotosQueue: 'Você não tem fotos na fila no momento.',
      photosAhead: (n, eta) => `${n.toLocaleString('pt-BR')} fotos na frente — ${eta}`,
      noRate: 'sem dados de ritmo da fila ainda',
      queueReadError: 'Não foi possível ler os dados da fila nesta página.',
      buildingHistory: 'Construindo histórico automático do ritmo da fila. Usando o maior Total Screened de hoje por enquanto; após alguns dias, será usada a média dos dias completos.',
      rateToday: 'maior Total Screened observado hoje',
      rateClosed: (n) => `média ${n === 1 ? 'do último dia completo' : `dos últimos ${n} dias completos`}`,
      ratePeriod: 'Total Screened de hoje (histórico ainda calibrando)',
      rateSnapshot: (n) => `${n} dia${n === 1 ? '' : 's'} monitorado${n === 1 ? '' : 's'}`,
      rateFallback: 'estimativa provisória durante a calibração',
      currentRate: (n, basis) => `Ritmo atual: <b>~${Math.round(n).toLocaleString('pt-BR')} fotos/dia</b>${basis ? ` (${basis})` : ''}`,
      generalEta: (eta) => `Estimativa geral de espera: <b>${eta}</b>`,
      queueTotal: (n) => `Fila total do site: ${n.toLocaleString('pt-BR')} fotos.`,
      timezoneAhead: (n) => ` O horário do site está ${Math.abs(n)} dia(s) à frente do seu computador.`,
      timezoneBehind: (n) => ` O horário do site está ${Math.abs(n)} dia(s) atrás do seu computador.`,
      aroundDate: 'por volta de',
      dayUnit: (n) => `dia${n === 1 ? '' : 's'}`,
      estimatedSuffix: (duration, dateStr) => `≈ ${duration} estimados (${dateStr})`,
      trackedDays: (n) => `${n} dia${n === 1 ? '' : 's'} monitorado${n === 1 ? '' : 's'}`,
      historyData: 'Histórico da fila',
      historyDataHelp: 'Backup do ritmo da fila (fotos avaliadas por dia). A importação mescla com os dados existentes sem apagar.',
      exportHistory: 'Exportar histórico',
      importHistory: 'Importar histórico',
      historyExported: 'Histórico exportado.',
      historyImported: (n) => `Histórico importado: ${n} dia${n === 1 ? '' : 's'}.`,
      historyImportFail: 'Não foi possível importar este arquivo.',
      estimatedReview: 'Previsão de análise:',
      selectPlaceholder: 'Selecionar...',
      clearLabel: 'Limpar',
      noResultsFound: 'Nenhum resultado encontrado',
      showingFilteredCount: (shown, total) => `Mostrando ${shown} de ${total} — digite para filtrar`,
    }
  };

  function getActiveLang() {
    return currentSettings?.language === 'pt' ? 'pt' : 'en';
  }

  function t(key, ...args) {
    const lang = getActiveLang();
    const dict = TEXTS_BY_LANG[lang] || TEXTS_BY_LANG.en;
    const value = dict[key] ?? TEXTS_BY_LANG.en[key] ?? key;
    return typeof value === 'function' ? value(...args) : value;
  }

  const STORAGE_KEY_QUEUE_DAILY_STATS = 'jpQueueDailyStats';
  const QUEUE_RATE_SAMPLE_DAYS = 6;


  // A página pode manter um content script antigo vivo depois que a extensão
  // é recarregada durante o desenvolvimento. Nesse estado, qualquer acesso à
  // API da extensão pode lançar "Extension context invalidated".
  function isExtensionContextAlive() {
    try { return Boolean(JP_WEBEXT?.runtime && JP_WEBEXT.runtime.id); }
    catch (_) { return false; }
  }

  function isContextInvalidatedError(error) {
    return /Extension context invalidated/i.test(String(error?.message || error || ''));
  }

  function isAlreadyLiked(likeAnchor, card) {
    if (!likeAnchor) return false;

    const photoId = getPhotoId(likeAnchor, card);

    // JetPhotos represents liked state via .social__link--active on the anchor.
    // Record any DOM-confirmed likes into local cache so they survive cached listings.
    if (likeAnchor.classList?.contains('social__link--active')) {
      if (photoId) markPhotoLikedInCache(photoId);
      return true;
    }

    const ariaPressed = likeAnchor.getAttribute('aria-pressed');
    if (ariaPressed === 'true') {
      if (photoId) markPhotoLikedInCache(photoId);
      return true;
    }
    const dataLiked = likeAnchor.getAttribute('data-liked');
    if (dataLiked === 'true' || dataLiked === '1') {
      if (photoId) markPhotoLikedInCache(photoId);
      return true;
    }

    const html = likeAnchor.outerHTML.toLowerCase();
    if (LIKED_HINTS.some(hint => html.includes(hint))) {
      if (photoId) markPhotoLikedInCache(photoId);
      return true;
    }

    // On single-photo pages (/photo/<id>), JetPhotos always renders the real,
    // uncached server state. Trust the site's own DOM exclusively and reconcile
    // the local cache if the photo is not liked on the server.
    if (isSinglePhotoPage()) {
      if (photoId && isPhotoLikedInCache(photoId)) {
        unmarkPhotoLikedInCache(photoId);
      }
      return false;
    }

    // On listing pages (where JetPhotos may serve cached HTML without per-user
    // active classes), fall back to the server-confirmed local cache.
    if (photoId && isPhotoLikedInCache(photoId)) {
      forceLikedVisual(likeAnchor);
      return true;
    }

    return false;
  }

  // =======================================================================
  // LIKE STATE SYNCHRONIZATION
  // Keeps local cache and DOM visuals (.social__link--active) in sync with
  // confirmed PostHandler.php responses from content-hook.js.
  // =======================================================================

  const LIKE_CACHE_KEY = 'jpPlusLikedPhotoIds_v1';
  const LIKE_CACHE_MAX = 20000; // teto de segurança pra não crescer sem fim em contas com muitos likes
  let likeCache = null; // carregada 1x sob demanda e mantida em memória

  function loadLikeCache() {
    try {
      const raw = localStorage.getItem(LIKE_CACHE_KEY);
      const parsed = raw ? JSON.parse(raw) : {};
      return (parsed && typeof parsed === 'object') ? parsed : {};
    } catch (_) {
      return {}; // localStorage corrompido/bloqueado (ex: modo privado) — segue sem cache, sem quebrar nada
    }
  }

  function getLikeCache() {
    if (!likeCache) likeCache = loadLikeCache();
    return likeCache;
  }

  let likeCacheSaveTimer = null;
  function flushLikeCache() {
    if (likeCacheSaveTimer) {
      clearTimeout(likeCacheSaveTimer);
      likeCacheSaveTimer = null;
    }
    try {
      const cache = getLikeCache();
      const keys = Object.keys(cache);
      if (keys.length > LIKE_CACHE_MAX) {
        // Poda as entradas mais antigas (menor timestamp), preservando as
        // curtidas mais recentes. São só IDs numéricos (chave) + timestamp
        // (valor), então mesmo 20 mil entradas ocupam poucos KB — não pesa
        // no navegador mesmo curtindo centenas/milhares de fotos.
        keys.sort((a, b) => cache[a] - cache[b]);
        keys.slice(0, keys.length - LIKE_CACHE_MAX).forEach(k => delete cache[k]);
      }
      localStorage.setItem(LIKE_CACHE_KEY, JSON.stringify(cache));
    } catch (_) { /* quota cheia ou storage bloqueado: falha silenciosa, não é crítico */ }
  }

  function saveLikeCache() {
    if (likeCacheSaveTimer) clearTimeout(likeCacheSaveTimer);
    likeCacheSaveTimer = setTimeout(flushLikeCache, 250);
  }

  if (typeof window !== 'undefined') {
    window.addEventListener('pagehide', () => { if (likeCacheSaveTimer) flushLikeCache(); });
    window.addEventListener('pageshow', (event) => {
      if (event.persisted) {
        likeCache = loadLikeCache();
        if (!isLiking) refresh();
      }
    });
    window.addEventListener('storage', (event) => {
      if (event.key === LIKE_CACHE_KEY) {
        likeCache = loadLikeCache();
        if (!isLiking) refresh();
      }
    });
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') {
        if (likeCacheSaveTimer) flushLikeCache();
      } else if (document.visibilityState === 'visible') {
        likeCache = loadLikeCache();
        if (!isLiking) refresh();
        void syncLikedPhotosFromAccount();
      }
    });
  }

  function isPhotoLikedInCache(photoId) {
    return Boolean(photoId) && Boolean(getLikeCache()[photoId]);
  }

  function markPhotoLikedInCache(photoId) {
    if (!photoId) return;
    const cache = getLikeCache();
    if (cache[photoId]) return; // já registrada, evita parse/write à toa
    cache[photoId] = Date.now();
    saveLikeCache();
  }

  function unmarkPhotoLikedInCache(photoId) {
    if (!photoId || !(photoId in getLikeCache())) return;
    delete likeCache[photoId];
    saveLikeCache();
  }

  const LIKE_SYNC_META_KEY = 'jpPlusLikedSyncMeta_v1';
  const LIKE_SYNC_COOLDOWN_MS = 5 * 60 * 1000;
  const LIKE_SYNC_FAST_PAGE_SIZE = 20;
  const LIKE_SYNC_BULK_PAGE_SIZE = 100;
  const LIKE_SYNC_BOOTSTRAP_TARGET = 320; // 20 (instant) + 3 x 100 (resumable bulk)
  const LIKE_SYNC_INCREMENTAL_PAGES = 3;
  const LIKE_SYNC_PAGE_DELAY_MS = 120;
  let likedAccountSyncInFlight = null;

  function getLoggedInPhotographerId() {
    const profileLink = document.querySelector('#nav-logged-in a[href*="/photographer/"], #header-logged-in a[href*="/photographer/"]');
    const match = profileLink?.getAttribute('href')?.match(/\/photographer\/(\d+)/);
    return match ? match[1] : null;
  }

  function readLikeSyncMeta() {
    try {
      const raw = localStorage.getItem(LIKE_SYNC_META_KEY);
      const parsed = raw ? JSON.parse(raw) : {};
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch (_) {
      return {};
    }
  }

  function writeLikeSyncMeta(meta) {
    try {
      localStorage.setItem(LIKE_SYNC_META_KEY, JSON.stringify(meta));
    } catch (_) {}
  }

  // Syncs recently liked photo IDs from the user's own JetPhotos account API
  // (/api/json/photos_internal.php?limit=N&offset=M&liked=<photographerId>).
  // Hybrid strategy:
  //   1. First chunk uses limit=20&offset=0 (~80ms CDN-cached response) for instant visual feedback.
  //   2. Remaining bootstrap chunks use limit=100 (up to 520 photos) and persist nextOffset
  //      after every chunk so navigating away resumes seamlessly instead of stopping early.
  async function syncLikedPhotosFromAccount(force = false) {
    if (isSinglePhotoPage() || likedAccountSyncInFlight) return likedAccountSyncInFlight || { ok: true, skipped: true };

    const photographerId = getLoggedInPhotographerId();
    if (!photographerId) return { ok: false, reason: 'not-logged-in' };

    const meta = readLikeSyncMeta();
    const cache = getLikeCache();
    const cacheSize = Object.keys(cache).length;
    const isSameAccount = String(meta.photographerId || '') === String(photographerId);
    const savedOffset = isSameAccount ? Math.max(0, Number(meta.nextOffset || 0)) : 0;
    const needsBootstrap = !isSameAccount || !meta.bootstrapped || cacheSize < LIKE_SYNC_FAST_PAGE_SIZE;
    const now = Date.now();

    if (!force && !needsBootstrap && (now - Number(meta.lastSyncAtMs || 0)) < LIKE_SYNC_COOLDOWN_MS) {
      return { ok: true, skipped: true };
    }

    likedAccountSyncInFlight = (async () => {
      let totalAdded = 0;
      let pagesFetched = 0;
      let reachedEnd = false;
      let offset = needsBootstrap ? savedOffset : 0;
      let incrementalPages = 0;

      try {
        while (true) {
          if (needsBootstrap && offset >= LIKE_SYNC_BOOTSTRAP_TARGET) break;
          if (!needsBootstrap && incrementalPages >= LIKE_SYNC_INCREMENTAL_PAGES) break;

          if (pagesFetched > 0) {
            await new Promise(resolve => setTimeout(resolve, LIKE_SYNC_PAGE_DELAY_MS));
          }

          const limit = (offset === 0)
            ? LIKE_SYNC_FAST_PAGE_SIZE
            : (needsBootstrap ? LIKE_SYNC_BULK_PAGE_SIZE : LIKE_SYNC_FAST_PAGE_SIZE);

          const url = `${location.origin}/api/json/photos_internal.php?limit=${limit}&offset=${offset}&liked=${encodeURIComponent(photographerId)}`;
          const response = await fetch(url, { method: 'GET', credentials: 'include' });
          if (!response.ok) break;

          const items = await response.json();
          if (!Array.isArray(items) || !items.length) {
            reachedEnd = true;
            break;
          }

          pagesFetched++;
          if (!needsBootstrap) incrementalPages++;

          const liveCache = getLikeCache();
          const newlyAddedIds = [];
          for (const item of items) {
            const rawId = item?.id ?? item?.photoId;
            if (rawId == null) continue;
            const idStr = String(rawId).trim();
            if (!idStr) continue;
            if (!liveCache[idStr]) {
              liveCache[idStr] = Date.now();
              newlyAddedIds.push(idStr);
            }
          }

          if (newlyAddedIds.length > 0) {
            totalAdded += newlyAddedIds.length;
            saveLikeCache();
            newlyAddedIds.forEach(id => syncPhotoVisualById(id, true));
            if (!isLiking) refresh();
          }

          offset += items.length;
          if (items.length < limit) {
            reachedEnd = true;
          }

          if (needsBootstrap) {
            const done = reachedEnd || offset >= LIKE_SYNC_BOOTSTRAP_TARGET;
            writeLikeSyncMeta({
              photographerId: String(photographerId),
              lastSyncAtMs: Date.now(),
              bootstrapped: done,
              nextOffset: done ? LIKE_SYNC_BOOTSTRAP_TARGET : offset
            });
            if (done) break;
          } else {
            if (reachedEnd || newlyAddedIds.length === 0) break;
          }
        }

        if (totalAdded > 0) flushLikeCache();
        if (!needsBootstrap && (pagesFetched > 0 || reachedEnd)) {
          writeLikeSyncMeta({
            photographerId: String(photographerId),
            lastSyncAtMs: Date.now(),
            bootstrapped: true,
            nextOffset: LIKE_SYNC_BOOTSTRAP_TARGET
          });
        }
        return { ok: true, pagesFetched, totalAdded, needsBootstrap, offset };
      } catch (_) {
        return { ok: false, pagesFetched, totalAdded, offset };
      } finally {
        likedAccountSyncInFlight = null;
      }
    })();

    return likedAccountSyncInFlight;
  }

  // Extract the photo ID from JetPhotos' own card/social containers first;
  // avoid generic [data-id] selectors that could match unrelated widgets.
  function getPhotoId(anchor, card) {
    const withData = (card || anchor)?.closest?.('.result[data-photo], .social[data-id]');
    const fromData = withData?.dataset?.photo || withData?.dataset?.id;
    if (fromData) return String(fromData);

    const scope = card || anchor;
    const photoLink = scope?.querySelector?.('a[href*="/photo/"]');
    const fromHref = photoLink?.getAttribute('href')?.match(/\/photo\/(\d+)/);
    if (fromHref) return fromHref[1];

    const fromPath = location.pathname.match(/^\/photo\/(\d+)/);
    if (fromPath) return fromPath[1];

    return null;
  }

  // Apply inline SVG green filter on the icon element so mobile and desktop
  // states match the label color across both light and dark themes.
  function greenFilterUrl() {
    return document.documentElement.classList.contains(SITE_DARK_HTML_CLASS) ? 'url(#jp-green-dark)' : 'url(#jp-green-light)';
  }

  function paintLikeIconGreen(scope, liked) {
    if (!scope) return;
    const icon = scope.querySelector('img, svg, i');
    if (!icon) return;
    if (liked) {
      icon.style.setProperty('filter', greenFilterUrl(), 'important');
      icon.style.setProperty('opacity', '1', 'important');
    } else {
      icon.style.removeProperty('filter');
      icon.style.removeProperty('opacity');
    }
  }

  function repaintLikeIcons() {
    document.querySelectorAll('a.social__link--like').forEach(anchor => paintLikeIconGreen(anchor, anchor.classList.contains('social__link--active')));
    document.querySelectorAll('.' + MOBILE_LIKE_BTN_CLASS).forEach(btn => paintLikeIconGreen(btn, btn.classList.contains(MOBILE_LIKE_BTN_LIKED_CLASS)));
  }

  function forceLikedVisual(anchor) {
    if (!anchor) return;
    if (!anchor.classList.contains('social__link--active')) {
      anchor.classList.add('social__link--active');
      anchor.setAttribute('aria-pressed', 'true');
    }
    paintLikeIconGreen(anchor, true);
  }

  function revokeLikedVisual(anchor) {
    if (!anchor) return;
    anchor.classList.remove('social__link--active');
    anchor.removeAttribute('aria-pressed');
    paintLikeIconGreen(anchor, false);
  }

  // Update only elements matching the confirmed photoId to avoid full-DOM scans during batches.
  function syncPhotoVisualById(photoId, liked) {
    if (!photoId) return;
    const id = CSS.escape(String(photoId));
    document.querySelectorAll(`.result[data-photo="${id}"], .social[data-id="${id}"]`).forEach(scope => {
      const img = scope.querySelector('img[alt="Like"], img[title="Like"]');
      const anchor = img?.closest('a');
      // O closest() pode subir pra fora do scope se o img não estiver num
      // link — nesse caso a âncora não é o Like desta foto, então pula.
      if (anchor && scope.contains(anchor)) {
        if (liked) forceLikedVisual(anchor); else revokeLikedVisual(anchor);
      }
      scope.querySelectorAll('.' + MOBILE_LIKE_BTN_CLASS).forEach(btn => applyMobileButtonState(btn, liked));
    });
  }

  function handleLikeNetResult(event) {
    const { id, action, ok, alreadyLiked } = event.detail || {};
    if (!id || !action) return; // sem ID/ação reconhecidos: não dá pra casar com nenhuma foto

    if (ok || (action === 'add' && alreadyLiked)) {
      if (action === 'add') {
        markPhotoLikedInCache(id);
        syncPhotoVisualById(id, true);
      } else if (action === 'remove') {
        unmarkPhotoLikedInCache(id);
        syncPhotoVisualById(id, false);
      }
    } else {
      // O servidor recusou (ou a rede falhou): desfaz a UI otimista que o
      // toque aplicou na hora — sem isso o joinha ficaria "curtido" pra
      // sempre numa foto que na verdade não foi curtida.
      if (action === 'add') {
        unmarkPhotoLikedInCache(id);
        syncPhotoVisualById(id, false);
      } else if (action === 'remove') {
        markPhotoLikedInCache(id);
        syncPhotoVisualById(id, true);
      }
    }

    // Num clique avulso, atualiza contador e ícones na hora, sem esperar o
    // debounce. Durante a leva em massa o refresh() se auto-pula e roda uma
    // única vez no final; varrer o DOM a cada foto travava o celular.
    refresh();
    syncQuickPreviewLikeButton();
  }

  let likeSyncWired = false;
  function wireLikeSync() {
    if (likeSyncWired) return;
    likeSyncWired = true;
    window.addEventListener('jpplus-like-net-result', handleLikeNetResult);
    // Anima o joinha também nos cliques manuais do desktop (.social__link--like)
    document.addEventListener('click', (event) => {
      const target = event.target instanceof Element ? event.target.closest('a.social__link--like') : null;
      if (!target) return;
      if (!target.classList.contains('social__link--active')) {
        popLikeElement(target);
      }
    }, true);
  }

  function isSinglePhotoPage() {
    return /^\/photo\/\d+/.test(location.pathname);
  }

  function getPageContextLabel() {
    const path = location.pathname;
    if (path.startsWith('/members/queue.php')) return 'Queue status';
    if (path.startsWith('/photographer')) return 'Photographer profile';
    if (path.startsWith('/new')) return 'Recent photos';
    if (path.startsWith('/showphotos.php')) return 'Search results';
    if (path.startsWith('/top')) return 'Most popular today';
    if (isSinglePhotoPage()) return null;
    if (path === '/photo' || path.startsWith('/photo?')) return 'New registrations';
    if (/^\/group\/\d+\/photos/.test(path)) return 'Group photos';
    return null;
  }

  function findPhotoCards() {
    // Cada foto no listing tem um bloco com a imagem + os links Album/Like/Share.
    // Usamos o ícone "Like" como âncora e subimos até o container do card.
    // O Set evita contar duas vezes a mesma âncora caso o JetPhotos tenha
    // mais de um elemento visual apontando para o mesmo Like.
    const likeImgs = document.querySelectorAll('img[alt="Like"], img[title="Like"]');
    const cards = [];
    const seenAnchors = new Set();
    const seenPhotoIds = new Set();
    likeImgs.forEach(img => {
      const anchor = img.closest('a');
      if (!anchor || seenAnchors.has(anchor)) return;
      seenAnchors.add(anchor);

      // JetPhotos keeps both desktop and mobile markup in the DOM via
      // .desktop-only / .mobile-only; hidden responsive links remain clickable.
      const insideResponsiveToggle = !!anchor.closest('.desktop-only, .mobile-only');
      if (!insideResponsiveToggle) {
        const rect = anchor.getBoundingClientRect();
        const style = getComputedStyle(anchor);
        if (rect.width === 0 && rect.height === 0) return;
        if (style.display === 'none' || style.visibility === 'hidden') return;
      }

      const card = anchor.closest('div, li') || anchor.parentElement;
      cards.push({ anchor, card });
      const photoId = getPhotoId(anchor, card);
      if (photoId) seenPhotoIds.add(photoId);
    });

    // Include mobile like buttons that are not already covered by a native anchor.
    document.querySelectorAll('.' + MOBILE_LIKE_BTN_CLASS).forEach(btn => {
      if (seenAnchors.has(btn)) return;
      const card = btn.closest('.result[data-photo]') || btn.parentElement;
      const photoId = getPhotoId(btn, card);
      if (photoId && seenPhotoIds.has(photoId)) return; // já coberto pelo link nativo
      seenAnchors.add(btn);
      cards.push({ anchor: btn, card });
    });

    return cards;
  }

  // =======================================================================
  // MOBILE LIKE BUTTON
  // On narrow viewports JetPhotos hides the native Like link inside
  // .desktop-only. Inject a compact button into .result__stats that forwards
  // clicks to the hidden native anchor (falling back to direct fetch if absent).
  // =======================================================================

  const MOBILE_LIKE_STAT_CLASS = 'jp-mobile-like-stat';
  const MOBILE_LIKE_BTN_CLASS = 'jp-mobile-like-btn';
  const MOBILE_LIKE_BTN_LIKED_CLASS = 'jp-mobile-like-btn--liked';
  const MOBILE_LIKE_ICON_URL = 'https://www.jetphotos.com/assets/img/thumbs-up-black.svg';

  // Confirm success strictly from the response payload ({"status":"success"} or "true"),
  // rejecting {"status":"failed"} or HTML error/rate-limit pages even on HTTP 200.
  function parseLikeSuccessText(bodyText, httpOk) {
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
        if (st === 'failed' || st === 'error' || st === 'fail') {
          return /already\s*(liked|favorited)/i.test(String(json.message || ''));
        }
      }
      if (json && typeof json.success === 'boolean') return json.success;
      if (json && typeof json.ok === 'boolean') return json.ok;
    } catch (_) {
      return false;
    }
    return false;
  }

  // Fallback: só roda se o card não tiver NENHUM link nativo de Like (nem
  // escondido). Dispara a mesma requisição que o site faria.
  async function performLikeRequest(photoId, action) {
    const param = action === 'remove' ? 'removeFavorite' : 'addFavorite';
    const url = `${location.origin}/PostHandler.php?${param}=${encodeURIComponent(photoId)}&doAjax=true`;
    try {
      const res = await fetch(url, { method: 'GET', credentials: 'same-origin' });
      const text = await res.text().catch(() => '');
      return parseLikeSuccessText(text, res.ok);
    } catch (_) {
      return false; // falha de rede: não conta como curtida, igual ao fluxo desktop
    }
  }

  function applyMobileButtonState(button, liked) {
    button.classList.toggle(MOBILE_LIKE_BTN_LIKED_CLASS, liked);
    button.setAttribute('aria-pressed', liked ? 'true' : 'false');
    paintLikeIconGreen(button, liked);
  }

  const MOBILE_LIKE_BTN_POP_CLASS = 'jp-mobile-like-btn--pop';
  const LIKE_POP_CLASS = 'jp-like-pop-active';

  // Dispara o pop elástico do joinha tanto no botão mobile quanto no link
  // nativo do desktop. Remove e readiciona a classe com reflow forçado para
  // reiniciar a animação mesmo em cliques rápidos seguidos.
  function popLikeElement(scope) {
    if (!scope) return;
    scope.classList.remove(MOBILE_LIKE_BTN_POP_CLASS, LIKE_POP_CLASS);
    void scope.offsetWidth;
    scope.classList.add(LIKE_POP_CLASS);
    if (scope.classList.contains(MOBILE_LIKE_BTN_CLASS)) {
      scope.classList.add(MOBILE_LIKE_BTN_POP_CLASS);
    }
    setTimeout(() => {
      scope.classList.remove(MOBILE_LIKE_BTN_POP_CLASS, LIKE_POP_CLASS);
    }, 420);
  }

  function popMobileButton(button) {
    popLikeElement(button);
  }

  async function handleMobileLikeClick(button, photoId, nativeAnchor) {
    if (button.disabled) return; // evita duplo-toque disparar duas requisições
    button.disabled = true;
    button.classList.add('jp-mobile-like-btn--pending');

    // UI otimista: o joinha acende NA HORA do toque, sem esperar a resposta
    // do servidor (no celular essa confirmação demora e o botão parecia
    // "morto"). Se o servidor recusar, o evento de rede (!ok) desfaz tudo
    // em handleLikeNetResult — ver comentário lá.
    const willLike = !button.classList.contains(MOBILE_LIKE_BTN_LIKED_CLASS);
    applyMobileButtonState(button, willLike);
    if (willLike) popMobileButton(button);

    if (nativeAnchor) {
      // Aciona o link nativo do JetPhotos (existe no DOM, só escondido pelo
      // layout mobile). O content-hook.js confirma via rede e
      // handleLikeNetResult cuida do cache, dos ícones e do contador — aqui só
      // reabilitamos o botão depois de uma janela curta anti-duplo-toque.
      nativeAnchor.click();
      setTimeout(() => {
        button.disabled = false;
        button.classList.remove('jp-mobile-like-btn--pending');
      }, 300);
      return;
    }

    // Sem link nativo disponível nesse card (não deveria acontecer no
    // layout atual do site, mas evita deixar o botão sem função caso o
    // JetPhotos mude a estrutura): usa o mesmo endpoint diretamente.
    const action = willLike ? 'add' : 'remove';
    const ok = await performLikeRequest(photoId, action);
    button.disabled = false;
    button.classList.remove('jp-mobile-like-btn--pending');
    if (!ok) {
      applyMobileButtonState(button, !willLike); // desfaz o otimismo
      return;
    }
    if (action === 'add') markPhotoLikedInCache(photoId); else unmarkPhotoLikedInCache(photoId);
    if (!isLiking) refresh(); // durante a leva em massa o refresh final cobre tudo
  }

  // Varre os cards e injeta o botão como último ".result__stat" só onde o
  // layout atual não mostra nenhum controle de Like visível. Idempotente:
  // já sai se o botão já existir ali, então pode rodar a cada refresh().
  function injectMobileLikeButtons() {
    document.querySelectorAll('.result[data-photo]').forEach(card => {
      if (card.classList.contains('result--adv')) return; // pula anúncios

      const nativeImg = card.querySelector('img[alt="Like"], img[title="Like"]');
      const nativeAnchor = nativeImg?.closest('a') || null;
      const nativeVisible = !!nativeAnchor && (() => {
        const rect = nativeAnchor.getBoundingClientRect();
        return !(rect.width === 0 && rect.height === 0) && getComputedStyle(nativeAnchor).display !== 'none';
      })();

      const existingStat = card.querySelector('.' + MOBILE_LIKE_STAT_CLASS);
      if (nativeVisible) {
        // A janela pode ter voltado pro layout desktop em tempo real
        // (redimensionamento) — se sobrou um botão nosso injetado antes,
        // remove, já que o like nativo visível cobre a foto sozinho agora.
        if (existingStat) existingStat.remove();
        return;
      }
      if (existingStat) {
        const existingBtn = existingStat.querySelector('.' + MOBILE_LIKE_BTN_CLASS);
        const cardPhotoId = card.dataset.photo;
        if (existingBtn && !existingBtn.classList.contains('jp-mobile-like-btn--pending')) {
          applyMobileButtonState(existingBtn, nativeAnchor ? isAlreadyLiked(nativeAnchor, card) : isPhotoLikedInCache(cardPhotoId));
        }
        return; // já injetado e ainda necessário nesse layout
      }

      const statsRow = card.querySelector('.result__stats');
      if (!statsRow) return; // estrutura diferente do esperado: não sabemos onde encaixar, não injeta

      const photoId = card.dataset.photo;
      if (!photoId) return;

      const stat = document.createElement('div');
      stat.className = 'result__stat ' + MOBILE_LIKE_STAT_CLASS;

      const button = document.createElement('button');
      button.type = 'button';
      button.className = MOBILE_LIKE_BTN_CLASS;
      button.setAttribute('aria-label', t('likeWidgetLabel'));

      const icon = document.createElement('img');
      icon.src = MOBILE_LIKE_ICON_URL;
      icon.alt = 'Like';
      icon.className = 'mobile-only icon';
      button.appendChild(icon);
      stat.appendChild(button);
      statsRow.appendChild(stat);

      applyMobileButtonState(button, nativeAnchor ? isAlreadyLiked(nativeAnchor, card) : isPhotoLikedInCache(photoId));

      button.addEventListener('click', event => {
        event.preventDefault();
        event.stopPropagation();
        handleMobileLikeClick(button, photoId, nativeAnchor);
      });
      button.addEventListener('animationend', event => {
        if (event.animationName === 'jpLikePop') button.classList.remove(MOBILE_LIKE_BTN_POP_CLASS);
      });
    });
  }


  // ---------------------------------------------------------------------
  // Animações e estilos globais da extensão (Padrão One UI Clean)
  // ---------------------------------------------------------------------
  const STYLE_ID = 'jp-plus-styles';
  // Filtros SVG de cor exata (like curtido = mesmo tom do rótulo).
  // feColorMatrix constante: todo pixel opaco vira o verde alvo (o alfa
  // é preservado, então anti-serrilhado continua suave). Referência
  // same-document (url(#id)): sem fetch, sem problema de CSP/encoding.
  const LIKE_GREEN_SVG_ID = 'jp-like-green-filters';
  function ensureLikeGreenFilters() {
    if (document.getElementById(LIKE_GREEN_SVG_ID)) return;
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('id', LIKE_GREEN_SVG_ID);
    svg.setAttribute('width', '0');
    svg.setAttribute('height', '0');
    svg.setAttribute('aria-hidden', 'true');
    svg.style.position = 'absolute';
    svg.innerHTML = `
      <filter id="jp-green-dark" color-interpolation-filters="sRGB"><feColorMatrix type="matrix" values="0 0 0 0 0.2392 0 0 0 0 0.8627 0 0 0 0 0.5176 0 0 0 1 0"/></filter>
      <filter id="jp-green-light" color-interpolation-filters="sRGB"><feColorMatrix type="matrix" values="0 0 0 0 0.0941 0 0 0 0 0.5020 0 0 0 0 0.2196 0 0 0 1 0"/></filter>`;
    (document.head || document.documentElement).appendChild(svg);
  }

  function injectStyles() {
    if (document.getElementById(STYLE_ID)) return;
    const style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = `
      /* JetPhotos site dark-mode overrides. These target only site elements
         whose original light-theme colors become unreadable on dark backgrounds.
         They are scoped to the extension's dark-mode class so normal JetPhotos
         colors remain completely untouched when dark mode is off. */
      /* Liked label color in dark mode (#3ddc84); icon filter is applied below. */
      html.jp-site-dark-active a.social__link.social__link--like.social__link--active,
      html.jp-site-dark-active a.social__link.social__link--like.social__link--active .social__text {
        color: #3ddc84 !important;
        -webkit-text-fill-color: #3ddc84 !important;
      }

      /* Account submenu: JetPhotos keeps these native account links at
         #282828 in the normal state and only turns them white on hover.
         With the extension site dark mode enabled, the submenu background is
         dark, so force all account submenu links to the same light text color
         in their normal state as well. The rule is scoped to dark mode and
         covers every item (Profile, Photos, Change password, Log out). */
      html.jp-site-dark-active .nav-desktop__list--username .nav-desktop__list--submenu .nav-desktop__link {
        color: #ffffff !important;
        -webkit-text-fill-color: #ffffff !important;
      }

      /* Photographer carousel arrows: JetPhotos has a more specific
         .slick-prev rule with a light #ececec gradient. Override both
         arrows only while extension dark mode is active, keeping the
         normal site appearance untouched outside dark mode. */
      html.jp-site-dark-active .slick-next {
        background: linear-gradient(86deg, hsl(0deg 0% 14.32% / 10%), #1c1b1b) !important;
      }

      html.jp-site-dark-active .slick-prev {
        background: linear-gradient(274deg, hsl(0deg 0% 14.32% / 10%), #1c1b1b) !important;
      }

      /* Hover branco (rótulos) só com mouse de verdade, pelo mesmo
         motivo acima (hover grudado no touch). */
      @media (hover:hover) and (pointer:fine) {
      /* Hover state: JetPhotos' original CSS changes .social__link to a
         dark color on hover. In dark mode that becomes unreadable, so keep
         every social action link light while hovered. This is intentionally
         separate from the active-state rule above. */
      html.jp-site-dark-active a.social__link:hover,
      html.jp-site-dark-active a.social__link:hover .social__text {
        color: #ffffff !important;
        -webkit-text-fill-color: #ffffff !important;
      }
      }

      /* Curtido + hover: continua verde (curtida = verde, sempre). */
      html.jp-site-dark-active a.social__link.social__link--like.social__link--active:hover,
      html.jp-site-dark-active a.social__link.social__link--like.social__link--active:hover .social__text {
        color: #3ddc84 !important;
        -webkit-text-fill-color: #3ddc84 !important;
      }

      /* Queue estimator: DOM próprio da extensão, com as cores dark-mode
         aqui mesmo (o tema manual do site não toca em nada com id jp-*). */
      html.jp-site-dark-active #jp-site-queue-tracker,
      html.jp-site-dark-active #jp-site-queue-tracker .jp-plus-queue-table,
      html.jp-site-dark-active #jp-site-queue-tracker .jp-plus-queue-table tbody {
        background: transparent !important;
        background-color: transparent !important;
      }

      /* O Period Totals original usa zebra striping: a segunda fileira
         recebe fundo elevado e a primeira permanece integrada ao fundo da página.
         O estimador replica exatamente esse comportamento no dark mode. */
      html.jp-site-dark-active #jp-site-queue-tracker .jp-plus-queue-table tbody tr:nth-child(even),
      html.jp-site-dark-active #jp-site-queue-tracker .jp-plus-queue-table tbody tr:nth-child(even) td {
        background: #2d2e31 !important;
        background-color: #2d2e31 !important;
        color: #e8eaed !important;
        border-color: #3c4043 !important;
      }

      html.jp-site-dark-active #jp-site-queue-tracker .jp-plus-queue-table tbody tr:nth-child(odd),
      html.jp-site-dark-active #jp-site-queue-tracker .jp-plus-queue-table tbody tr:nth-child(odd) td {
        background: transparent !important;
        background-color: transparent !important;
        color: #e8eaed !important;
        border-color: transparent !important;
      }

      html.jp-site-dark-active #jp-site-queue-tracker .jp-plus-queue-table td,
      html.jp-site-dark-active #jp-site-queue-tracker .jp-plus-metric {
        background: transparent !important;
        background-color: transparent !important;
        color: #e8eaed !important;
        border-color: #3c4043 !important;
      }

      /* Tabelas nativas do site marcadas via JS (Period Totals, fila):
         preserva o zebra striping com tons escuros. A segunda fileira fica
         levemente elevada; a primeira integra ao fundo da página. */
      html.jp-site-dark-active .jp-plus-dark-native-table tbody > tr:nth-child(even),
      html.jp-site-dark-active .jp-plus-dark-native-table tbody > tr:nth-child(even) td {
        background: #2d2e31 !important;
        background-color: #2d2e31 !important;
        color: #e8eaed !important;
        border-color: #3c4043 !important;
      }

      html.jp-site-dark-active .jp-plus-dark-native-table tbody > tr:nth-child(odd),
      html.jp-site-dark-active .jp-plus-dark-native-table tbody > tr:nth-child(odd) td {
        background: transparent !important;
        background-color: transparent !important;
        color: #e8eaed !important;
        border-color: transparent !important;
      }

      html.jp-site-dark-active #jp-site-queue-tracker .jp-plus-queue-table caption,
      html.jp-site-dark-active #jp-site-queue-tracker .jp-plus-metric strong {
        color: #e8eaed !important;
      }

      html.jp-site-dark-active #jp-site-queue-tracker .jp-plus-metric span {
        color: rgb(224 224 224) !important;
      }

      html.jp-site-dark-active #jp-site-queue-tracker .jp-plus-queue-note {
        color: #9aa0a6 !important;
      }

      html.jp-site-dark-active #jp-site-queue-tracker .jp-plus-experimental {
        color: #9aa0a6 !important;
      }

      html.jp-site-dark-active #jp-site-queue-tracker button {
        color: #9aa0a6 !important;
        background: transparent !important;
      }

      /* JetPhotos+ UI: intentionally follows the visual language of JetPhotos
         instead of looking like a separate Material-style application. */
      #jp-plus-launcher-host {
        position: relative;
        display: inline-flex;
        align-items: stretch;
        vertical-align: middle;
        z-index: 1000000;
        flex: 0 0 auto;
        list-style: none;
        margin: 0 0 0 18px !important;
        padding: 0;
      }
      #jp-plus-launcher {
        position:relative;
        appearance: none;
        -webkit-appearance: none;
        box-sizing: border-box;
        min-width: 0;
        width: 42px;
        margin: 0;
        border: 0;
        background: transparent;
        color: inherit;
        font: inherit;
        line-height: inherit;
        letter-spacing: inherit;
        text-align: center;
        white-space: nowrap;
        cursor: pointer;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        padding-left: 8px;
        padding-right: 8px;
      }
      .jp-plus-update-indicator {
        position:absolute; top:-12px; right:-12px; z-index:4;
        width:40px; height:40px; min-width:40px; min-height:40px;
        display:flex; align-items:center; justify-content:center;
        padding:0; border:0; border-radius:50%; background:transparent;
        cursor:pointer; touch-action:manipulation; -webkit-tap-highlight-color:transparent;
      }
      .jp-plus-update-indicator[hidden] { display:none !important; }
      .jp-plus-update-dot {
        display:block; width:11px; height:11px; box-sizing:border-box; border-radius:50%;
        background:#e5ad4b; border:1px solid rgba(255,255,255,.95);
        box-shadow:0 2px 5px rgba(0,0,0,.34);
      }
      .jp-plus-update-indicator:focus-visible { outline:2px solid #e5ad4b; outline-offset:-4px; }
      @media (hover:hover) and (pointer:fine) {
        .jp-plus-update-indicator:hover .jp-plus-update-dot { transform:scale(1.12); }
      }
      html.jp-site-dark-active .jp-plus-update-dot { border-color:#202124; box-shadow:0 2px 6px rgba(0,0,0,.7); }
      #jp-plus-launcher-host > .jp-plus-update-indicator { top:-12px; right:-12px; }
      #jp-plus-launcher .jp-launcher-logo {
        display: block;
        width: 27px;
        height: 29px;
        object-fit: contain;
        flex: 0 0 auto;
        filter: brightness(0) invert(1);
        transition: filter .18s ease, transform .18s ease;
      }
      /* O PNG original é preto/transparente. No header ele fica branco e,
         ao passar o mouse ou receber foco, muda suavemente para o azul da
         identidade da extensão. */
      #jp-plus-launcher-host:hover > #jp-plus-launcher .jp-launcher-logo,
      #jp-plus-launcher-host:focus-within > #jp-plus-launcher .jp-launcher-logo {
        filter: brightness(0) saturate(100%) invert(51%) sepia(98%) saturate(2437%) hue-rotate(190deg) brightness(101%) contrast(102%);
        transform: scale(1.04);
      }
      /* Submenu próprio da extensão: mesma linguagem dos dropdowns nativos.
         Alinhado à direita do launcher para nunca vazar da borda direita da tela. */
      #jp-plus-submenu {
        position: absolute !important;
        top: 100% !important;
        left: auto !important;
        right: 0 !important;
        transform: none !important;
        min-width: 190px !important;
        width: max-content !important;
        max-width: calc(100vw - 16px) !important;
        box-sizing: border-box;
        display: none;
        margin: 0 !important;
        padding: 0 !important;
        background: #ffffff;
        color: #222222;
        border: 0;
        border-radius: 0 !important;
        box-shadow: 0 2px 7px rgba(0,0,0,.22);
        overflow: hidden;
        z-index: 1000001;
        font-family: inherit !important;
      }
      @keyframes jpDropdownIn {
        from { opacity: 0; transform: translateY(-6px) scale(.97); }
        to { opacity: 1; transform: translateY(0) scale(1); }
      }
      #jp-plus-launcher-host:hover > #jp-plus-submenu,
      #jp-plus-launcher-host:focus-within > #jp-plus-submenu {
        display: block !important;
        transform-origin: top right;
        animation: jpDropdownIn .16s cubic-bezier(.16, 1, .3, 1);
      }
      #jp-plus-submenu a {
        display: block;
        box-sizing: border-box;
        width: 100%;
        padding: 10px 13px;
        color: #222222;
        border: 0 !important;
        outline: none !important;
        box-shadow: none;
        background: #ffffff;
        text-decoration: none;
        font: inherit;
        font-size: 14px;
        line-height: 1.3;
        white-space: nowrap;
        transition: background .14s ease, color .14s ease, padding-left .14s ease;
      }
      #jp-plus-submenu a:hover,
      #jp-plus-submenu a:focus-visible {
        background: #4299dc;
        color: #ffffff;
        padding-left: 16px;
        outline: none !important;
        border: 0 !important;
        box-shadow: none;
      }
      #jp-plus-submenu a:active {
        background: #2c84c7;
      }
      #jp-plus-submenu.jp-dark {
        background: #292929;
        color: #eeeeee;
      }
      #jp-plus-submenu.jp-dark a {
        background: #292929;
        color: #eeeeee;
      }
      #jp-plus-submenu.jp-dark a:hover,
      #jp-plus-submenu.jp-dark a:focus-visible {
        background: #3d91d1;
        color: #ffffff;
        padding-left: 16px;
        border: 0 !important;
        outline: none !important;
      }

      /* Host mobile (FAB): visível só quando o launcher do header não
         está renderizado (layout mobile). Disco branco com a logo preta,
         no canto oposto ao da bolha de likes. Respeita safe-area-inset-bottom. */
      #jp-plus-mobile-host { position:fixed; left:max(16px, env(safe-area-inset-left, 0px)); bottom:calc(16px + env(safe-area-inset-bottom, 0px)); z-index:999999; }
      #jp-plus-mobile-fab {
        display:flex; align-items:center; justify-content:center;
        width:52px; height:52px; border-radius:50%;
        background:#ffffff; border:1px solid rgba(0,0,0,.12);
        box-shadow:0 5px 20px rgba(0,0,0,.30);
        cursor:pointer; padding:0;
        -webkit-tap-highlight-color:transparent;
        transition:transform .2s cubic-bezier(.34, 1.56, .64, 1), background .15s ease, box-shadow .18s ease;
      }
      #jp-plus-mobile-fab img { display:block; width:30px; height:32px; object-fit:contain; transition:transform .22s cubic-bezier(.34, 1.56, .64, 1); }
      @media (hover:hover) {
        #jp-plus-mobile-fab:hover { background:#f0f0f0; transform:translateY(-2px); box-shadow:0 8px 24px rgba(0,0,0,.34); }
      }
      #jp-plus-mobile-fab:active { transform:scale(.90); }
      #jp-plus-mobile-host.jp-mobile-menu-open #jp-plus-mobile-fab img,
      #jp-plus-mobile-host.jp-settings-open #jp-plus-mobile-fab img { transform:scale(1.08); }
      #jp-plus-mobile-fab:focus-visible { outline:2px solid #2c94e8; outline-offset:2px; }
      #jp-plus-mobile-host.jp-dark #jp-plus-mobile-fab { background:#1c1c1c; border-color:#464646; }
      #jp-plus-mobile-host.jp-dark #jp-plus-mobile-fab img { filter:brightness(0) invert(1); }
      /* Docagem do FAB: parado, meio escondido na lateral esquerda + translúcido. A classe
         jp-fab-docked vai no host, mas o efeito vai no invólucro — o submenu e
         o painel moram no mesmo host e não podem ser arrastados juntos. */
      #jp-plus-mobile-fab-wrap { position:relative; display:block; width:52px; height:52px; transition:transform .24s cubic-bezier(.16, 1, .3, 1), opacity .24s ease; }
      #jp-plus-mobile-fab-wrap > .jp-plus-update-indicator { top:-12px; right:-12px; }
      #jp-plus-mobile-fab-wrap .jp-plus-update-dot { width:11px; height:11px; }
      #jp-plus-mobile-host.jp-fab-docked #jp-plus-mobile-fab-wrap { transform:translateX(calc(-50% - 16px)); opacity:.5; }
      @media (prefers-reduced-motion: reduce) {
        #jp-plus-mobile-fab-wrap { transition:none; }
      }
      /* Submenu mobile: os mesmos itens do PC, em folha acima do FAB. */
      #jp-plus-mobile-host > #jp-plus-mobile-submenu {
        display:none;
        position:absolute; left:0; bottom:62px;
        width:230px; box-sizing:border-box;
        background:#ffffff; color:#222222;
        border:1px solid rgba(0,0,0,.12); border-radius:12px;
        box-shadow:0 8px 28px rgba(0,0,0,.32);
        overflow:hidden; padding:6px;
        font-family:inherit;
        transform-origin:bottom left;
      }
      #jp-plus-mobile-host.jp-mobile-menu-open > #jp-plus-mobile-submenu { display:block; animation:jpMobileMenuIn .2s cubic-bezier(.16, 1, .3, 1); }
      @keyframes jpMobileMenuIn {
        from { opacity:0; transform:translateY(10px) scale(.94); }
        to { opacity:1; transform:translateY(0) scale(1); }
      }
      @media (prefers-reduced-motion: reduce) {
        #jp-plus-mobile-host.jp-mobile-menu-open > #jp-plus-mobile-submenu { animation:none; }
      }
      #jp-plus-mobile-host.jp-settings-open > #jp-plus-mobile-submenu { display:none !important; }
      #jp-plus-mobile-submenu a {
        display:block; padding:11px 12px; border-radius:8px;
        color:#222222; background:transparent; text-decoration:none;
        font-size:15px; line-height:1.3;
        transition:background .14s ease, transform .12s ease, color .14s ease;
      }
      @media (hover:hover) {
        #jp-plus-mobile-submenu a:hover { background:#f0f4f8; color:#2c94e8; }
        #jp-plus-mobile-submenu.jp-dark a:hover { background:#353535; color:#6fb1f0; }
      }
      #jp-plus-mobile-submenu a:active { background:#e4ebf2; transform:scale(.98); }
      #jp-plus-mobile-host > #jp-plus-mobile-submenu.jp-dark { background:#292929; color:#eeeeee; }
      #jp-plus-mobile-submenu.jp-dark a { color:#eeeeee; }
      #jp-plus-mobile-submenu.jp-dark a:active { background:#3d3d3d; transform:scale(.98); }
      /* Alternância automática de ícones PNG Light / Dark */
      .jp-icon-light { display: block !important; object-fit: contain; pointer-events: none; }
      .jp-icon-dark { display: none !important; object-fit: contain; pointer-events: none; }
      html.jp-site-dark-active .jp-icon-light,
      .jp-dark .jp-icon-light { display: none !important; }
      html.jp-site-dark-active .jp-icon-dark,
      .jp-dark .jp-icon-dark { display: block !important; }
      .jp-donate-heart {
        width: 15px;
        height: 15px;
        object-fit: contain;
        vertical-align: -2px;
        margin-right: 6px;
        pointer-events: none;
      }
      #jp-plus-submenu a.jp-submenu-update-item,
      #jp-plus-mobile-submenu a.jp-submenu-update-item {
        color: #0381FE !important;
        font-weight: 700 !important;
        background: rgba(3, 129, 254, .08);
      }
      #jp-plus-submenu a.jp-submenu-update-item[hidden],
      #jp-plus-mobile-submenu a.jp-submenu-update-item[hidden] {
        display: none !important;
      }
      #jp-plus-submenu.jp-dark a.jp-submenu-update-item,
      #jp-plus-mobile-submenu.jp-dark a.jp-submenu-update-item {
        color: #5EB0FF !important;
        background: rgba(3, 129, 254, .16);
      }
      #jp-plus-submenu a.jp-submenu-update-item:hover,
      #jp-plus-submenu.jp-dark a.jp-submenu-update-item:hover {
        background: #0381FE !important;
        color: #FFFFFF !important;
      }

      /* Quick Photo Preview (Padrão One UI Clean — Light & Dark) */
      .result__section--photo-wrapper a.result__photoLink {
        position: relative !important;
        z-index: 0 !important;
        display: inline-block !important;
        align-self: flex-start !important;
        height: auto !important;
        line-height: 0 !important;
        max-width: 100%;
      }
      .result__section--photo-wrapper a.result__photoLink img.result__photo {
        display: block !important;
      }
      .jp-quick-preview-trigger {
        position: absolute;
        right: 7px;
        bottom: 7px;
        z-index: 1;
        width: 28px;
        height: 28px;
        border-radius: 999px;
        border: 0;
        background: rgba(20, 20, 22, .72);
        color: #FFFFFF;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        padding: 0;
        line-height: 0;
        cursor: pointer;
        opacity: .9;
        box-shadow: 0 2px 8px rgba(0, 0, 0, .28);
        transition: opacity .15s ease, background-color .15s ease;
        -webkit-tap-highlight-color: transparent;
      }
      .jp-quick-preview-trigger img {
        width: 14px;
        height: 14px;
        display: block;
        object-fit: contain;
        pointer-events: none;
      }
      @media (max-width: 700px) {
        .jp-quick-preview-trigger {
          width: 24px;
          height: 24px;
          right: 5px;
          bottom: 5px;
        }
        .jp-quick-preview-trigger img {
          width: 12px;
          height: 12px;
        }
      }
      @media (hover: hover) {
        .jp-quick-preview-trigger {
          opacity: 0;
        }
        .result__section--photo-wrapper a.result__photoLink:hover .jp-quick-preview-trigger,
        .jp-quick-preview-trigger:focus-visible {
          opacity: 1;
        }
        .jp-quick-preview-trigger:hover {
          background: #0381FE;
        }
      }
      .jp-quick-preview-trigger:focus-visible { outline: 2px solid #0381FE; outline-offset: 2px; }

      #jp-quick-preview-overlay {
        --jp-qp-stage: #FFFFFF;
        --jp-qp-bar: #F2F2F4;
        --jp-qp-text: #141416;
        --jp-qp-sub: #6E6E75;
        --jp-qp-pill: #E6E7EC;
        --jp-qp-pill-hover: #DADCE3;
        --jp-qp-close-bg: #E4E4E8;
        --jp-qp-close-hover: #D8D8DE;
        --jp-qp-close-fg: #525258;
        position: fixed;
        inset: 0;
        z-index: 1000005;
        display: flex;
        align-items: center;
        justify-content: center;
        padding: 20px;
        box-sizing: border-box;
        background: rgba(15, 23, 42, .52);
        backdrop-filter: blur(8px);
        -webkit-backdrop-filter: blur(8px);
        opacity: 0;
        visibility: hidden;
        pointer-events: none;
        transition: opacity .2s ease, visibility 0s linear .2s;
        font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      }
      html.jp-site-dark-active #jp-quick-preview-overlay {
        --jp-qp-stage: #1C1C1F;
        --jp-qp-bar: #141416;
        --jp-qp-text: #F5F5F7;
        --jp-qp-sub: #9A9AA2;
        --jp-qp-pill: #2A2A2E;
        --jp-qp-pill-hover: #35353B;
        --jp-qp-close-bg: #242428;
        --jp-qp-close-hover: #323238;
        --jp-qp-close-fg: #C8C8D0;
        background: rgba(8, 9, 12, .80);
      }
      #jp-quick-preview-overlay.jp-qp-open {
        opacity: 1;
        visibility: visible;
        pointer-events: auto;
        transition: opacity .2s ease, visibility 0s;
      }
      #jp-quick-preview-stage {
        position: relative;
        display: flex;
        flex-direction: column;
        align-items: center;
        max-width: min(94vw, 1320px);
        max-height: 92vh;
        background: var(--jp-qp-stage);
        border: 0;
        border-radius: 26px;
        overflow: hidden;
        box-shadow: 0 32px 72px rgba(15, 23, 42, .32), 0 8px 24px rgba(15, 23, 42, .14);
        transform: scale(.97);
        transition: transform .22s cubic-bezier(.16, 1, .3, 1);
      }
      #jp-quick-preview-overlay.jp-qp-open #jp-quick-preview-stage {
        transform: scale(1);
      }
      #jp-quick-preview-media {
        position: relative;
        display: flex;
        align-items: center;
        justify-content: center;
        background: #0E0E10;
        min-width: min(320px, 86vw);
        min-height: 220px;
        max-width: min(94vw, 1320px);
        max-height: calc(92vh - 68px);
        overflow: hidden;
      }
      #jp-quick-preview-img {
        display: block;
        max-width: min(94vw, 1320px);
        max-height: calc(92vh - 68px);
        width: auto;
        height: auto;
        object-fit: contain;
        transition: opacity .16s ease;
      }
      #jp-quick-preview-img.jp-qp-loading {
        opacity: .55;
      }
      #jp-quick-preview-close {
        position: fixed;
        top: 18px;
        right: 20px;
        z-index: 4;
        width: 36px;
        height: 36px;
        border-radius: 50%;
        border: 0;
        background: var(--jp-qp-close-bg);
        color: var(--jp-qp-close-fg);
        display: flex;
        align-items: center;
        justify-content: center;
        cursor: pointer;
        padding: 0;
        line-height: 0;
        font-size: 0;
        box-shadow: 0 6px 18px rgba(0, 0, 0, .24);
        transition: background-color .15s ease;
      }
      #jp-quick-preview-close img { width: 14px; height: 14px; }
      #jp-quick-preview-close:hover { background: var(--jp-qp-close-hover); }
      #jp-quick-preview-close:focus-visible { outline: 2px solid #0381FE; outline-offset: 2px; }
      .jp-qp-nav {
        width: 36px;
        height: 36px;
        min-height: 36px;
        margin: 0 !important;
        border-radius: 999px;
        border: 0;
        background: var(--jp-qp-pill);
        color: var(--jp-qp-text);
        display: inline-flex;
        align-items: center;
        justify-content: center;
        cursor: pointer;
        padding: 0 !important;
        line-height: 0 !important;
        box-sizing: border-box;
        transition: background-color .15s ease, opacity .15s ease;
      }
      .jp-qp-nav img { width: 16px; height: 16px; }
      .jp-qp-nav:hover:not(:disabled) { background: var(--jp-qp-pill-hover); }
      .jp-qp-nav:disabled { opacity: .28; cursor: default; }
      .jp-qp-nav:focus-visible { outline: 2px solid #0381FE; outline-offset: 2px; }
      #jp-quick-preview-bar {
        width: 100%;
        box-sizing: border-box;
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 16px;
        padding: 14px 20px;
        background: var(--jp-qp-bar);
        border: 0;
        color: var(--jp-qp-text);
        font-family: inherit;
      }
      #jp-quick-preview-meta {
        min-width: 0;
        flex: 1 1 auto;
      }
      #jp-quick-preview-title {
        font-size: 14.5px;
        font-weight: 600;
        color: var(--jp-qp-text);
        line-height: 1.3;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      #jp-quick-preview-sub {
        font-size: 12.5px;
        color: var(--jp-qp-sub);
        margin-top: 2px;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      #jp-quick-preview-actions {
        display: flex;
        align-items: center;
        gap: 8px;
        flex: 0 0 auto;
      }
      #jp-quick-preview-like {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        gap: 7px;
        height: 36px;
        min-height: 36px;
        margin: 0 !important;
        padding: 0 16px !important;
        border-radius: 999px;
        border: 0;
        background: var(--jp-qp-pill);
        color: var(--jp-qp-text);
        font-family: inherit;
        font-size: 13px;
        font-weight: 600;
        line-height: 1 !important;
        box-sizing: border-box;
        cursor: pointer;
        transition: background-color .15s ease, color .15s ease;
      }
      #jp-quick-preview-like span {
        display: inline-block;
        line-height: 1 !important;
      }
      #jp-quick-preview-like img {
        width: 15px;
        height: 15px;
        flex: 0 0 auto;
        display: block;
        opacity: .85;
        transition: transform .2s cubic-bezier(.34, 1.56, .64, 1);
      }
      html.jp-site-dark-active #jp-quick-preview-like img {
        filter: invert(1);
        opacity: 1;
      }
      #jp-quick-preview-like:hover { background: var(--jp-qp-pill-hover); }
      #jp-quick-preview-like:focus-visible { outline: 2px solid #0381FE; outline-offset: 2px; }
      #jp-quick-preview-like.jp-qp-liked {
        background: rgba(34, 197, 94, .16);
        color: #16a34a;
      }
      html.jp-site-dark-active #jp-quick-preview-like.jp-qp-liked {
        background: rgba(61, 220, 132, .16);
        color: #3ddc84;
      }
      #jp-quick-preview-like.jp-qp-liked img,
      html.jp-site-dark-active #jp-quick-preview-like.jp-qp-liked img {
        filter: url(#jp-green-dark) !important;
        opacity: 1;
      }
      #jp-quick-preview-open {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        height: 36px;
        min-height: 36px;
        margin: 0 !important;
        padding: 0 18px !important;
        border: 0;
        border-radius: 999px;
        background: #0381FE;
        color: #FFFFFF !important;
        -webkit-text-fill-color: #FFFFFF !important;
        font-family: inherit;
        font-size: 13px;
        font-weight: 600;
        line-height: 1 !important;
        box-sizing: border-box;
        text-decoration: none !important;
        transition: background-color .15s ease;
      }
      #jp-quick-preview-open:hover { background: #0270DE; }
      #jp-quick-preview-open:focus-visible { outline: 2px solid #0381FE; outline-offset: 2px; }
      @media (max-width: 600px) {
        #jp-quick-preview-overlay { padding: 12px; }
        #jp-quick-preview-stage { border-radius: 22px; }
        #jp-quick-preview-bar { flex-direction: column; align-items: stretch; gap: 10px; padding: 12px 14px; }
        #jp-quick-preview-actions { justify-content: flex-end; }
        .jp-qp-nav { width: 34px; height: 34px; }
      }
      @media (prefers-reduced-motion: reduce) {
        #jp-quick-preview-overlay, #jp-quick-preview-stage, .jp-quick-preview-trigger { transition: none !important; }
      }

      /* Botão Voltar ao Topo (Padrão One UI Clean — Light & Dark) */
      #jp-back-to-top-btn {
        position: fixed;
        right: max(22px, env(safe-area-inset-right, 0px));
        bottom: calc(20px + env(safe-area-inset-bottom, 0px));
        z-index: 999998;
        width: 46px;
        height: 46px;
        border-radius: 50%;
        border: 0;
        padding: 0;
        line-height: 0;
        font-size: 0;
        background: #FFFFFF;
        color: #141416;
        box-shadow: 0 10px 28px rgba(15, 23, 42, .14), 0 2px 8px rgba(15, 23, 42, .06);
        display: flex;
        align-items: center;
        justify-content: center;
        cursor: pointer;
        opacity: 0;
        visibility: hidden;
        pointer-events: none;
        transform: translateY(10px) scale(.92);
        transition: opacity .2s ease, transform .22s cubic-bezier(.16, 1, .3, 1), background-color .15s ease, color .15s ease, visibility 0s linear .2s;
        -webkit-tap-highlight-color: transparent;
      }
      #jp-back-to-top-btn.jp-btt-with-bubble {
        right: max(22px, env(safe-area-inset-right, 0px));
        bottom: calc(86px + env(safe-area-inset-bottom, 0px));
      }
      @media (min-width: 700px) {
        #jp-back-to-top-btn { width: 48px; height: 48px; }
        #jp-back-to-top-btn.jp-btt-with-bubble {
          right: max(23px, env(safe-area-inset-right, 0px));
          bottom: calc(90px + env(safe-area-inset-bottom, 0px));
        }
      }
      @media (min-width: 1100px) {
        #jp-back-to-top-btn.jp-btt-with-bubble {
          right: max(25px, env(safe-area-inset-right, 0px));
          bottom: calc(94px + env(safe-area-inset-bottom, 0px));
        }
      }
      @media (max-width: 520px) {
        #jp-back-to-top-btn {
          width: 44px;
          height: 44px;
          right: max(17px, env(safe-area-inset-right, 0px));
        }
        #jp-back-to-top-btn.jp-btt-with-bubble {
          right: max(17px, env(safe-area-inset-right, 0px));
          bottom: calc(78px + env(safe-area-inset-bottom, 0px));
        }
      }
      #jp-back-to-top-btn.jp-btt-visible {
        opacity: 1;
        visibility: visible;
        pointer-events: auto;
        transform: translateY(0) scale(1);
        transition: opacity .2s ease, transform .22s cubic-bezier(.16, 1, .3, 1), background-color .15s ease, color .15s ease, visibility 0s;
      }
      #jp-back-to-top-btn img { width: 18px; height: 18px; }
      @media (hover: hover) {
        #jp-back-to-top-btn:hover { background: #F0F1F4; color: #0381FE; transform: translateY(-2px); }
      }
      #jp-back-to-top-btn:active { transform: scale(.94); }
      #jp-back-to-top-btn:focus-visible { outline: 2px solid #0381FE; outline-offset: 2px; }
      html.jp-site-dark-active #jp-back-to-top-btn {
        background: #1C1C1F;
        color: #F5F5F7;
        box-shadow: 0 12px 30px rgba(0, 0, 0, .55), 0 2px 8px rgba(0, 0, 0, .35);
      }
      @media (hover: hover) {
        html.jp-site-dark-active #jp-back-to-top-btn:hover { background: #2A2A2E; color: #5EB0FF; }
      }
      @media (prefers-reduced-motion: reduce) {
        #jp-back-to-top-btn { transition: none !important; }
      }

      /* Animações sutis e minimalistas nos menus nativos do header (Photos, About, Social e Conta) */
      @keyframes jpNativeNavMenuIn {
        from { opacity: 0; transform: translateY(-4px); }
        to { opacity: 1; transform: translateY(0); }
      }
      .header .nav-desktop__link {
        transition: color .15s ease, opacity .15s ease, background-color .15s ease !important;
      }
      .header .nav-desktop__item--menu > .nav-desktop__link .icon-arrow-down3 {
        display: inline-block;
        transition: transform .2s cubic-bezier(.16, 1, .3, 1);
      }
      .header .nav-desktop__item--menu:hover > .nav-desktop__link .icon-arrow-down3,
      .header .nav-desktop__item--menu:focus-within > .nav-desktop__link .icon-arrow-down3 {
        transform: rotate(180deg);
      }
      .header .nav-desktop__item--menu:hover > .nav-desktop__list--submenu,
      .header .nav-desktop__item--menu:focus-within > .nav-desktop__list--submenu {
        animation: jpNativeNavMenuIn .16s cubic-bezier(.16, 1, .3, 1);
      }
      .header .nav-desktop__list--submenu .nav-desktop__link {
        transition: background-color .14s ease, color .14s ease !important;
      }
      @media (prefers-reduced-motion: reduce) {
        .header .nav-desktop__item--menu:hover > .nav-desktop__list--submenu,
        .header .nav-desktop__item--menu:focus-within > .nav-desktop__list--submenu { animation: none !important; }
        .header .nav-desktop__link,
        .header .nav-desktop__item--menu > .nav-desktop__link .icon-arrow-down3 { transition: none !important; }
      }
      /* E-mail discreto exibido apenas dentro do dropdown da conta ao passar o mouse */
      #header-logged-in .jp-account-email-hint {
        padding: 7px 14px 6px !important;
        font-size: 11.5px !important;
        line-height: 1.3 !important;
        color: #8a8f98 !important;
        border-bottom: 1px solid rgba(128, 128, 128, .22) !important;
        pointer-events: none !important;
        user-select: text !important;
        white-space: nowrap !important;
        cursor: default !important;
      }
      html.jp-site-dark-active #header-logged-in .jp-account-email-hint {
        color: #9ea3ad !important;
        border-bottom-color: rgba(255, 255, 255, .10) !important;
      }

      /* Modal de configurações centralizado (One UI Clean — Light & Dark) */
      #jp-settings-backdrop {
        position:fixed; inset:0; z-index:1000001;
        background:rgba(15, 23, 42, .28);
        backdrop-filter:blur(6px); -webkit-backdrop-filter:blur(6px);
        opacity:0; pointer-events:none;
        transition:opacity .22s ease;
      }
      #jp-settings-backdrop.jp-settings-open {
        opacity:1; pointer-events:auto;
      }
      /* Backdrop invisível do menu mobile FAB: garante o fechar-ao-clicar-fora. */
      #jp-plus-backdrop {
        display:none;
        position:fixed; inset:0; z-index:999998;
        background:rgba(0,0,0,0); border:0; padding:0; margin:0;
      }
      #jp-plus-backdrop.jp-backdrop-show { display:block; }

      /* Bolha de curtidas: o único UI de likes — aparece somente em páginas
         que realmente possuem links/ícones de Like. Não é launcher.
         Sempre visível; joinha + faltantes. O anel só anima durante a leva. */
      #jp-like-widget-bubble {
        position:fixed; right:max(18px, env(safe-area-inset-right, 0px)); bottom:calc(18px + env(safe-area-inset-bottom, 0px)); z-index:999999;
        display:flex; align-items:center; justify-content:center; gap:9px;
        min-height:54px; padding:11px 18px 11px 15px; box-sizing:border-box;
        background:#1c1c1c; color:#eeeeee;
        border:0; border-radius:999px;
        box-shadow:0 5px 20px rgba(0,0,0,.34);
        font-family:'Fira Sans', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif; font-size:15px; font-weight:700; line-height:1;
        cursor:pointer;
        -webkit-tap-highlight-color:transparent;
        transition:background .18s ease, border-color .18s ease, transform .18s cubic-bezier(.34, 1.56, .64, 1), box-shadow .18s ease, opacity .16s ease;
        animation:jpBubbleIn .22s cubic-bezier(.16, 1, .3, 1);
      }
      #jp-like-widget-bubble.jp-bubble-hidden { display:none !important; }
      @media (hover:hover) {
        #jp-like-widget-bubble:hover { background:#272727; border-color:#6e6e6e; transform:translateY(-2px); box-shadow:0 8px 24px rgba(0,0,0,.38); }
      }
      #jp-like-widget-bubble:active { transform:scale(.93); }
      #jp-like-widget-bubble:focus-visible { outline:2px solid #2c94e8; outline-offset:2px; }
      /* O anel só aparece enquanto a leva está ativa; o wrap mantém o ícone
         e o spinner perfeitamente centralizados em qualquer viewport. */
      #jp-like-widget-bubble .jp-bubble-ring-wrap { position:relative; width:30px; height:30px; flex:0 0 auto; display:flex; align-items:center; justify-content:center; }
      #jp-like-widget-bubble .jp-bubble-ring { position:absolute; inset:0; width:100%; height:100%; transform:rotate(-90deg); transform-origin:50% 50%; opacity:0; visibility:hidden; transition:opacity .16s ease, visibility 0s linear .16s; animation:jpBubbleSpinner .85s linear infinite; animation-play-state:paused; }
      #jp-like-widget-bubble .jp-bubble-ring-track { fill:none; stroke:rgba(255,255,255,.16); stroke-width:2.5; }
      #jp-like-widget-bubble .jp-bubble-ring-fill { fill:none; stroke:#3ddc84; stroke-width:2.5; stroke-linecap:round; stroke-dasharray:75.4; stroke-dashoffset:75.4; }
      /* O asset oficial fica branco quando faltam likes e verde ao concluir. */
      #jp-like-widget-bubble .jp-bubble-thumb { position:relative; z-index:1; display:block; width:19px; height:19px; object-fit:contain; filter:invert(1); transition:opacity .16s ease, transform .22s cubic-bezier(.34, 1.56, .64, 1); }
      @media (hover:hover) {
        #jp-like-widget-bubble:hover .jp-bubble-thumb { transform:scale(1.1) rotate(-5deg); }
      }
      @keyframes jpCountPop {
        0% { transform:scale(1); }
        45% { transform:scale(1.22); }
        100% { transform:scale(1); }
      }
      #jp-like-widget-bubble-count.jp-count-pop { display:inline-block; animation:jpCountPop .2s cubic-bezier(.34, 1.56, .64, 1); }
      @keyframes jpBubbleSpinner { from { transform:rotate(-90deg); } to { transform:rotate(270deg); } }
      @keyframes jpBubbleDonePop {
        0% { transform:scale(.88); }
        55% { transform:scale(1.12); }
        100% { transform:scale(1); }
      }
      /* Rótulo só no desktop largo (ex: "10 missing"): deixa a bolha mais
         larga e autoexplicativa onde há espaço; some no mobile. */
      #jp-like-widget-bubble .jp-bubble-label { display:none; font-weight:600; opacity:.78; }
      /* A bolha cresce com a tela: compacta no celular, com presença no PC. */
      @media (min-width:700px) {
        #jp-like-widget-bubble { min-height:58px; padding:12px 20px 12px 16px; font-size:16px; }
        #jp-like-widget-bubble .jp-bubble-ring-wrap { width:32px; height:32px; }
        #jp-like-widget-bubble .jp-bubble-thumb { width:21px; height:21px; }
      }
      @media (min-width:1100px) {
        #jp-like-widget-bubble { min-height:62px; padding:13px 22px 13px 18px; font-size:16px; gap:9px; }
        #jp-like-widget-bubble .jp-bubble-ring-wrap { width:34px; height:34px; }
        #jp-like-widget-bubble .jp-bubble-thumb { width:21px; height:21px; }
        #jp-like-widget-bubble .jp-bubble-label { display:inline; }
      }
      /* Estados circulares (.jp-bubble-done e .jp-bubble-liking) ficam DEPOIS
         das media queries para nunca perderem para o padding/gap largo do desktop,
         garantindo um círculo perfeito e ícone centralizado em qualquer tela. */
      #jp-like-widget-bubble.jp-bubble-done,
      #jp-like-widget-bubble.jp-bubble-liking {
        width:54px !important; height:54px !important; min-height:54px !important;
        padding:0 !important; gap:0 !important;
        justify-content:center !important; align-items:center !important;
      }
      @media (min-width:700px) {
        #jp-like-widget-bubble.jp-bubble-done,
        #jp-like-widget-bubble.jp-bubble-liking {
          width:58px !important; height:58px !important; min-height:58px !important;
        }
      }
      @media (min-width:1100px) {
        #jp-like-widget-bubble.jp-bubble-done,
        #jp-like-widget-bubble.jp-bubble-liking {
          width:62px !important; height:62px !important; min-height:62px !important;
        }
      }
      #jp-like-widget-bubble.jp-bubble-done { border-color:rgba(61,220,132,.45); }
      #jp-like-widget-bubble.jp-bubble-done.jp-bubble-just-done { animation:jpBubbleDonePop .34s cubic-bezier(.34, 1.56, .64, 1); }
      #jp-like-widget-bubble.jp-bubble-done #jp-like-widget-bubble-count,
      #jp-like-widget-bubble.jp-bubble-done .jp-bubble-label { display:none !important; }
      #jp-like-widget-bubble.jp-bubble-done .jp-bubble-thumb { width:22px; height:22px; filter:url(#jp-green-dark); }
      #jp-like-widget-bubble.jp-bubble-liking { border-color:#3ddc84; }
      #jp-like-widget-bubble.jp-bubble-liking .jp-bubble-ring { opacity:1; visibility:visible; transition:opacity .16s ease, visibility 0s; animation-play-state:running; }
      #jp-like-widget-bubble.jp-bubble-liking .jp-bubble-ring-track { stroke:rgba(255,255,255,.2); }
      #jp-like-widget-bubble.jp-bubble-liking .jp-bubble-ring-fill { stroke-dasharray:18 57.4; stroke-dashoffset:0; }
      #jp-like-widget-bubble.jp-bubble-liking .jp-bubble-thumb { opacity:0; }
      #jp-like-widget-bubble.jp-bubble-liking #jp-like-widget-bubble-count,
      #jp-like-widget-bubble.jp-bubble-liking .jp-bubble-label { display:none !important; }
      @media (prefers-reduced-motion: reduce) {
        #jp-like-widget-bubble { animation:none; transition:none; }
        #jp-like-widget-bubble .jp-bubble-ring,
        #jp-like-widget-bubble .jp-bubble-thumb { transition:none; }
        #jp-like-widget-bubble.jp-bubble-liking .jp-bubble-ring { animation:none; }
        #jp-like-toast { transition:none; }
      }
      @keyframes jpBubbleIn {
        from { opacity:0; transform:translateY(10px) scale(.92); }
        to { opacity:1; transform:translateY(0) scale(1); }
      }
      /* Toast (Padrão One UI Clean — Light & Dark) */
      #jp-like-toast {
        position:fixed; left:50%; bottom:28px; transform:translate(-50%, 10px) scale(.96); z-index:1000000;
        max-width:min(420px, calc(100vw - 32px)); box-sizing:border-box;
        background:#FFFFFF; color:#141416;
        border:0; border-radius:999px;
        padding:11px 20px;
        font-family:system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
        font-size:13.5px; font-weight:600; line-height:1.35; text-align:center;
        box-shadow:0 12px 32px rgba(15, 23, 42, .16), 0 2px 8px rgba(15, 23, 42, .06); pointer-events:none;
        opacity:0; transition:opacity .2s ease, transform .22s cubic-bezier(.16, 1, .3, 1);
      }
      html.jp-site-dark-active #jp-like-toast {
        background:#1C1C1F; color:#F5F5F7;
        box-shadow:0 14px 36px rgba(0, 0, 0, .58);
      }
      #jp-like-toast.jp-toast-show { opacity:1; transform:translate(-50%, 0) scale(1); }

      @keyframes jpUpdateNoticeIn {
        from { opacity:0; transform:translate(-50%, -10px) scale(.97); }
        to { opacity:1; transform:translate(-50%, 0) scale(1); }
      }
      /* Cartão de atualização (Padrão One UI Clean — Light & Dark) */
      #jp-update-notice {
        --jp-un-bg: #FFFFFF;
        --jp-un-surface: #F2F2F4;
        --jp-un-text: #141416;
        --jp-un-sub: #6E6E75;
        --jp-un-pill: #F0F1F4;
        --jp-un-pill-hover: #E5E6EB;
        --jp-un-close-bg: #E4E4E8;
        --jp-un-close-hover: #D8D8DE;
        --jp-un-close-fg: #525258;
        --jp-un-badge-bg: #E6F2FF;
        --jp-un-badge-fg: #0374E8;
        position:fixed; top:max(18px, env(safe-area-inset-top)); left:50%; z-index:1000012;
        width:min(460px, calc(100vw - 28px)); box-sizing:border-box;
        padding:22px 22px 18px; border:0; border-radius:26px;
        background:var(--jp-un-bg); color:var(--jp-un-text);
        box-shadow:0 28px 68px rgba(15, 23, 42, .22), 0 6px 20px rgba(15, 23, 42, .08);
        transform:translate(-50%, -10px) scale(.97); opacity:0;
        animation:jpUpdateNoticeIn .24s cubic-bezier(.16, 1, .3, 1) forwards;
        font-family:system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      }
      html.jp-site-dark-active #jp-update-notice {
        --jp-un-bg: #1C1C1F;
        --jp-un-surface: #141416;
        --jp-un-text: #F5F5F7;
        --jp-un-sub: #9A9AA2;
        --jp-un-pill: #2A2A2E;
        --jp-un-pill-hover: #35353B;
        --jp-un-close-bg: #242428;
        --jp-un-close-hover: #323238;
        --jp-un-close-fg: #C8C8D0;
        --jp-un-badge-bg: rgba(3, 129, 254, .18);
        --jp-un-badge-fg: #5EB0FF;
        box-shadow:0 30px 72px rgba(0, 0, 0, .68), 0 8px 24px rgba(0, 0, 0, .42);
      }
      #jp-update-notice.jp-update-notice--closing {
        opacity:0; transform:translate(-50%, -8px) scale(.98);
        transition:opacity .17s ease, transform .17s ease; pointer-events:none;
      }
      #jp-update-notice .jp-update-notice-header {
        display:flex; align-items:flex-start; justify-content:space-between; gap:12px;
      }
      #jp-update-notice .jp-update-notice-heading {
        display:flex; flex-direction:column; gap:6px; min-width:0;
      }
      #jp-update-notice .jp-update-notice-title-row {
        display:flex; align-items:center; flex-wrap:wrap; gap:8px;
      }
      #jp-update-notice .jp-update-notice-title {
        font-size:18px; font-weight:700; letter-spacing:-0.02em; line-height:1.2; color:var(--jp-un-text);
      }
      #jp-update-notice .jp-update-version-pill {
        display:inline-flex; align-items:center; gap:5px;
        font-size:11.5px; font-weight:700; line-height:1;
        padding:4px 10px; border-radius:999px;
        background:var(--jp-un-badge-bg); color:var(--jp-un-badge-fg);
      }
      #jp-update-notice .jp-update-version-pill .jp-ver-arrow {
        width:11px; height:11px; flex:0 0 auto;
      }
      #jp-update-notice .jp-update-notice-meta {
        font-size:12.5px; color:var(--jp-un-sub); line-height:1.35;
      }
      #jp-update-notice .jp-update-notice-close {
        flex:0 0 auto; width:32px; height:32px; border:0; border-radius:50%;
        background:var(--jp-un-close-bg); color:var(--jp-un-close-fg); cursor:pointer;
        display:flex; align-items:center; justify-content:center; padding:0; line-height:0; font-size:0;
        transition:background .15s ease;
      }
      #jp-update-notice .jp-update-notice-close img { width:13px; height:13px; }
      #jp-update-notice .jp-update-notice-close:hover { background:var(--jp-un-close-hover); }
      #jp-update-notice .jp-update-notes-box {
        margin-top:14px; padding:12px 14px; border-radius:16px; background:var(--jp-un-surface);
      }
      #jp-update-notice .jp-update-notes-label {
        font-size:11.5px; font-weight:600; color:var(--jp-un-sub); margin-bottom:6px;
      }
      #jp-update-notice .jp-update-notes-list {
        margin:0; padding-left:16px; font-size:13px; line-height:1.45; color:var(--jp-un-text);
        display:flex; flex-direction:column; gap:4px;
      }
      #jp-update-notice .jp-update-install-help {
        margin-top:10px; font-size:12.5px; color:var(--jp-un-sub);
      }
      #jp-update-notice .jp-update-install-help summary {
        cursor:pointer; font-weight:600; color:var(--jp-un-sub); list-style:none;
        display:inline-flex; align-items:center; gap:5px; user-select:none;
      }
      #jp-update-notice .jp-update-install-help summary::-webkit-details-marker { display:none; }
      #jp-update-notice .jp-update-install-help summary:hover { color:var(--jp-un-text); }
      #jp-update-notice .jp-update-install-help .jp-install-chevron {
        width:12px; height:12px; display:block; object-fit:contain;
        transition:transform .2s cubic-bezier(.16, 1, .3, 1);
      }
      #jp-update-notice .jp-update-install-help[open] .jp-install-chevron {
        transform:rotate(180deg);
      }
      #jp-update-notice .jp-update-install-steps {
        margin:8px 0 0; padding-left:18px; display:flex; flex-direction:column; gap:3px; line-height:1.4;
      }
      #jp-update-notice .jp-update-notice-actions {
        display:flex; align-items:center; justify-content:space-between; gap:8px; flex-wrap:wrap; margin-top:16px;
      }
      #jp-update-notice .jp-update-actions-left,
      #jp-update-notice .jp-update-actions-right {
        display:flex; align-items:center; gap:8px; flex-wrap:wrap;
      }
      #jp-update-notice .jp-update-btn-ghost {
        height:36px !important; min-height:36px !important; margin:0 !important;
        display:inline-flex !important; align-items:center !important; justify-content:center !important;
        padding:0 12px 2px !important; border:0 !important; border-radius:999px !important; background:transparent;
        color:var(--jp-un-sub); font-family:inherit; font-size:13px; font-weight:600; line-height:1 !important;
        vertical-align:middle !important; box-sizing:border-box !important;
        cursor:pointer; transition:background .14s ease, color .14s ease;
      }
      #jp-update-notice .jp-update-btn-ghost:hover { background:var(--jp-un-pill); color:var(--jp-un-text); }
      #jp-update-notice .jp-update-btn-secondary {
        height:36px !important; min-height:36px !important; margin:0 !important;
        display:inline-flex !important; align-items:center !important; justify-content:center !important;
        padding:0 15px 2px !important; border:0 !important; border-radius:999px !important; background:var(--jp-un-pill);
        color:var(--jp-un-text) !important; -webkit-text-fill-color:var(--jp-un-text) !important;
        font-family:inherit; font-size:13px; font-weight:600; line-height:1 !important; text-decoration:none !important;
        vertical-align:middle !important; box-sizing:border-box !important;
        cursor:pointer; transition:background .14s ease;
      }
      #jp-update-notice .jp-update-btn-secondary:hover { background:var(--jp-un-pill-hover); }
      #jp-update-notice .jp-update-notice-download {
        height:36px !important; min-height:36px !important; margin:0 !important;
        display:inline-flex !important; align-items:center !important; justify-content:center !important; box-sizing:border-box !important;
        padding:0 18px 2px !important; border:0 !important; border-radius:999px !important; background:#0381FE;
        color:#FFFFFF !important; -webkit-text-fill-color:#FFFFFF !important;
        font-family:inherit; font-size:13px; font-weight:600; line-height:1 !important; text-decoration:none !important;
        vertical-align:middle !important;
        appearance:none; -webkit-appearance:none; cursor:pointer; touch-action:manipulation;
        transition:background .14s ease;
      }
      #jp-update-notice .jp-update-notice-download:hover { background:#0270DE; }
      #jp-update-notice button:focus-visible, #jp-update-notice a:focus-visible { outline:2px solid #0381FE; outline-offset:2px; }
      #jp-plus-settings-panel .jp-status-pill {
        display:inline-flex; align-items:center; font-size:11px; font-weight:700;
        padding:2px 8px; border-radius:999px; line-height:1.25;
      }
      #jp-plus-settings-panel .jp-status-pill--ok {
        background:rgba(34, 197, 94, .14); color:#16a34a;
      }
      #jp-plus-settings-panel.jp-dark .jp-status-pill--ok {
        background:rgba(61, 220, 132, .16); color:#4ade80;
      }
      #jp-plus-settings-panel .jp-status-pill--new {
        background:var(--jp-badge-bg); color:var(--jp-badge-fg);
      }
      @media (max-width:520px) {
        #jp-update-notice { top:max(10px, env(safe-area-inset-top)); width:calc(100vw - 20px); padding:18px 16px 16px; border-radius:22px; }
        #jp-update-notice .jp-update-notice-title { font-size:16.5px; }
      }
      @media (prefers-reduced-motion: reduce) {
        .jp-plus-update-dot, #jp-update-notice, #jp-update-notice .jp-update-notice-download { transition:none !important; animation:none !important; }
        #jp-update-notice { opacity:1; transform:translateX(-50%); }
      }

      #jp-plus-settings-panel {
        --jp-canvas: #F2F2F4;
        --jp-card: #FFFFFF;
        --jp-bg: #FFFFFF;
        --jp-title: #111113;
        --jp-subtitle: #787880;
        --jp-section: #6E6E73;
        --jp-text: #141416;
        --jp-subtext: #6E6E75;
        --jp-divider: #EFEFF3;
        --jp-toggle-off: #D1D1D6;
        --jp-accent: #0381FE;
        --jp-row-hover: rgba(17, 17, 19, .03);
        --jp-close-bg: #E4E4E8;
        --jp-close-hover: #D8D8DE;
        --jp-close-fg: #525258;
        --jp-select-bg: #F0F1F4;
        --jp-select-hover: #E5E6EB;
        --jp-badge-bg: #E6F2FF;
        --jp-badge-fg: #0374E8;
        --jp-card-shadow: 0 1px 3px rgba(0, 0, 0, .03);
        --jp-modal-shadow: 0 32px 72px rgba(15, 23, 42, .14), 0 8px 24px rgba(15, 23, 42, .06);
        --jp-select-arrow: url("${getExtensionURL('icons/chevron-select-dark.png')}");
        position: fixed !important;
        top: 50% !important;
        left: 50% !important;
        right: auto !important;
        bottom: auto !important;
        width: min(540px, calc(100vw - 32px)) !important;
        max-height: min(86vh, 720px) !important;
        box-sizing: border-box;
        display: flex !important;
        flex-direction: column;
        background: var(--jp-canvas);
        color: var(--jp-text);
        border: 0;
        border-radius: 32px;
        overflow: hidden;
        box-shadow: var(--jp-modal-shadow);
        z-index: 1000002;
        opacity: 0;
        visibility: hidden;
        pointer-events: none;
        transform: translate(-50%, -48%) scale(.96);
        transition: opacity .2s ease, transform .24s cubic-bezier(.16, 1, .3, 1), visibility 0s linear .2s;
        font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif !important;
      }
      #jp-plus-settings-panel.jp-settings-open {
        opacity: 1;
        visibility: visible;
        pointer-events: auto;
        transform: translate(-50%, -50%) scale(1);
        transition: opacity .2s ease, transform .24s cubic-bezier(.16, 1, .3, 1), visibility 0s;
      }
      #jp-plus-settings-panel, #jp-plus-settings-panel * {
        white-space: normal !important;
      }
      #jp-plus-settings-panel.jp-dark {
        --jp-canvas: #0E0E10;
        --jp-card: #1C1C1F;
        --jp-bg: #1C1C1F;
        --jp-title: #F5F5F7;
        --jp-subtitle: #8E8E96;
        --jp-section: #8E8E96;
        --jp-text: #F5F5F7;
        --jp-subtext: #9A9AA2;
        --jp-divider: #2C2C30;
        --jp-toggle-off: #3A3A3F;
        --jp-accent: #0381FE;
        --jp-row-hover: rgba(255, 255, 255, .04);
        --jp-close-bg: #242428;
        --jp-close-hover: #323238;
        --jp-close-fg: #C8C8D0;
        --jp-select-bg: #2A2A2E;
        --jp-select-hover: #35353B;
        --jp-badge-bg: rgba(3, 129, 254, .18);
        --jp-badge-fg: #5EB0FF;
        --jp-card-shadow: 0 1px 3px rgba(0, 0, 0, .24);
        --jp-modal-shadow: 0 32px 72px rgba(0, 0, 0, .65), 0 8px 24px rgba(0, 0, 0, .40);
        --jp-select-arrow: url("${getExtensionURL('icons/chevron-select-light.png')}");
        background: var(--jp-canvas);
        color: var(--jp-text);
        border: 0;
        box-shadow: var(--jp-modal-shadow);
      }
      #jp-plus-settings-panel .jp-settings-title {
        display:flex; align-items:flex-start; justify-content:space-between; gap:14px;
        padding:24px 20px 14px;
        background:transparent;
        border:0;
        flex:0 0 auto;
      }
      #jp-plus-settings-panel .jp-settings-title-left {
        display:flex; flex-direction:column; align-items:flex-start; gap:2px; min-width:0;
        padding-left:6px;
      }
      #jp-plus-settings-panel .jp-settings-title-brand {
        font-size:25px; font-weight:700; letter-spacing:-0.025em; line-height:1.15;
        color:var(--jp-title);
      }
      #jp-plus-settings-panel .jp-settings-title-sub {
        font-size:14px; font-weight:500; line-height:1.3;
        color:var(--jp-subtitle); margin:0;
      }
      #jp-plus-settings-panel .jp-settings-body {
        flex:1 1 auto;
        overflow-y: auto;
        overflow-x: hidden;
        padding: 4px 20px 24px;
        box-sizing: border-box;
        -webkit-overflow-scrolling: touch;
        scrollbar-width: thin;
        scrollbar-color: rgba(130, 136, 148, .35) transparent;
      }
      #jp-plus-settings-panel .jp-settings-body::-webkit-scrollbar { width: 6px; }
      #jp-plus-settings-panel .jp-settings-body::-webkit-scrollbar-track { background: transparent; }
      #jp-plus-settings-panel .jp-settings-body::-webkit-scrollbar-thumb {
        background: rgba(130, 136, 148, .35);
        border-radius: 999px;
      }
      #jp-plus-settings-panel .jp-settings-body::-webkit-scrollbar-thumb:hover {
        background: rgba(130, 136, 148, .55);
      }
      #jp-plus-settings-panel .jp-settings-section-label {
        margin: 0 0 8px 0;
        padding-left: 16px;
        font-family: inherit;
        font-size: 13px;
        font-weight: 600;
        letter-spacing: 0;
        text-transform: none;
        color: var(--jp-section);
      }
      #jp-plus-settings-panel .jp-settings-card {
        background: var(--jp-card);
        border: 0;
        border-radius: 26px;
        overflow: hidden;
        box-shadow: var(--jp-card-shadow);
      }
      #jp-plus-settings-panel .jp-settings-row,
      #jp-plus-settings-panel .jp-settings-item {
        position:relative;
        display:flex; align-items:center; justify-content:space-between; gap:16px;
        min-width:0; width:100%; box-sizing:border-box;
        padding:16px 20px; margin:0;
        transition:background .15s ease, opacity .18s ease;
      }
      #jp-plus-settings-panel .jp-settings-card > .jp-settings-row + .jp-settings-row::before,
      #jp-plus-settings-panel .jp-settings-card > .jp-settings-item + .jp-settings-item::before,
      #jp-plus-settings-panel .jp-settings-card > .jp-settings-row + .jp-settings-item::before,
      #jp-plus-settings-panel .jp-settings-card > .jp-settings-item + .jp-settings-row::before {
        content:'';
        position:absolute; top:0; left:20px; right:20px; height:1px;
        background:var(--jp-divider);
        pointer-events:none;
      }
      #jp-plus-settings-panel .jp-settings-row {
        cursor:pointer;
        -webkit-tap-highlight-color:transparent;
      }
      @media (hover:hover) {
        #jp-plus-settings-panel .jp-settings-row:hover { background:var(--jp-row-hover); }
      }
      #jp-plus-settings-panel .jp-settings-row:active { background:var(--jp-row-hover); }
      #jp-plus-settings-panel .jp-settings-item-col {
        display:flex; flex-direction:column; gap:12px;
        padding:16px 20px; box-sizing:border-box;
      }
      #jp-plus-settings-panel .jp-settings-row-title {
        display:inline-flex; align-items:center; flex-wrap:wrap; gap:8px;
        font-size:15px; font-weight:600; color:var(--jp-text); line-height:1.3;
      }
      #jp-plus-settings-panel .jp-beta-badge {
        display:inline-flex; align-items:center; justify-content:center;
        font-size:10px; font-weight:700; letter-spacing:.06em; line-height:1.2;
        padding:2px 7px; border-radius:999px;
        background:var(--jp-badge-bg); color:var(--jp-badge-fg);
        text-transform:uppercase;
      }
      #jp-plus-settings-panel .jp-settings-row-desc {
        display:block; margin-top:3px; font-size:12.5px; font-weight:400; color:var(--jp-subtext); line-height:1.38;
      }
      #jp-plus-settings-panel .jp-toggle-switch {
        position:relative; width:44px; height:24px; border-radius:999px;
        border:none; cursor:pointer; padding:0; flex-shrink:0;
        background:var(--jp-toggle-off);
        transition:background .2s ease;
      }
      #jp-plus-settings-panel .jp-toggle-switch[aria-checked="true"] {
        background:var(--jp-accent);
      }
      #jp-plus-settings-panel .jp-toggle-thumb {
        position:absolute; top:1px; left:1px;
        width:22px; height:22px; border-radius:50%; background:#FFFFFF;
        box-shadow:0 1px 4px rgba(0, 0, 0, .22);
        transition:transform .2s ease;
      }
      #jp-plus-settings-panel .jp-toggle-switch[aria-checked="true"] .jp-toggle-thumb {
        transform:translateX(20px);
      }
      #jp-plus-settings-panel #jp-like-settings-menu {
        display:block !important;
        opacity:1 !important;
        transform:none !important;
        position:static !important;
        width:100% !important;
        max-width:100% !important;
        margin:0 !important;
        padding:0 !important;
        background:transparent !important;
        border:0 !important;
        box-shadow:none !important;
      }
      #jp-plus-settings-panel .jp-settings-close {
        flex:0 0 auto;
        width:34px; height:34px; border-radius:50%;
        border:0; background:var(--jp-close-bg); color:var(--jp-close-fg); cursor:pointer;
        display:flex; align-items:center; justify-content:center;
        padding:0; line-height:0; font-size:0;
        transition:background .15s ease, color .15s ease;
      }
      #jp-plus-settings-panel .jp-settings-close img {
        width:14px; height:14px;
      }
      #jp-plus-settings-panel .jp-settings-close:hover { background:var(--jp-close-hover); }
      #jp-plus-settings-panel .jp-settings-close:active { opacity:.85; }
      #jp-plus-settings-panel .jp-settings-close:focus-visible,
      #jp-plus-settings-panel button:focus-visible,
      #jp-plus-settings-panel select:focus-visible { outline:2px solid var(--jp-accent); outline-offset:2px; }
      #jp-plus-settings-panel .jp-settings-btn {
        font-family:inherit; font-size:13px; font-weight:600; cursor:pointer;
        color:var(--jp-text); background:var(--jp-select-bg); border:0;
        border-radius:999px; padding:8px 16px; min-height:36px; box-sizing:border-box;
        transition:background .15s ease, color .15s ease;
      }
      @media (hover:hover) {
        #jp-plus-settings-panel .jp-settings-btn:hover { background:var(--jp-select-hover); }
      }
      #jp-plus-settings-panel .jp-settings-btn:active { opacity:.86; }
      #jp-plus-settings-panel select {
        font-family:inherit; font-size:13px; font-weight:600;
        color:var(--jp-text) !important; background-color:var(--jp-select-bg) !important;
        background-image:var(--jp-select-arrow) !important;
        background-repeat:no-repeat !important;
        background-position:right 12px center !important;
        background-size:12px 12px !important;
        appearance:none !important; -webkit-appearance:none !important;
        border:0 !important; border-radius:999px !important;
        padding:8px 32px 8px 14px !important; cursor:pointer; flex:0 0 auto;
        min-height:36px; box-sizing:border-box;
        transition:background-color .15s ease;
      }
      #jp-plus-settings-panel select:hover:not(:disabled) { background-color:var(--jp-select-hover) !important; }

      @media (max-width: 520px) {
        #jp-plus-launcher { width: 38px !important; padding-left: 6px !important; padding-right: 6px !important; }
        #jp-plus-launcher .jp-launcher-logo { width: 25px; height: 27px; }
        #jp-plus-submenu { width: 170px !important; }
        #jp-plus-settings-panel { width: calc(100vw - 24px) !important; max-height: 86vh !important; border-radius: 28px; }
        #jp-plus-settings-panel .jp-settings-title { padding: 20px 16px 12px; }
        #jp-plus-settings-panel .jp-settings-body { padding: 4px 16px 20px; }
        #jp-plus-settings-panel .jp-settings-row,
        #jp-plus-settings-panel .jp-settings-item { padding: 14px 16px; }
        #jp-like-widget-bubble { right:max(12px, env(safe-area-inset-right, 0px)); bottom:calc(12px + env(safe-area-inset-bottom, 0px)); }
      }

      @media (prefers-reduced-motion: reduce) {
        #jp-like-widget-bubble { animation-duration:.001ms !important; transition-duration:.001ms !important; }
        #jp-plus-settings-panel, #jp-settings-backdrop { transition-duration:.001ms !important; }
        #jp-plus-launcher .jp-launcher-logo {
          transition-duration: .001ms !important;
        }
      }

      /* Mobile .result__stat like button injected when native desktop control is hidden.
         Asymmetric vertical margin (-11px top, -3px bottom) centers the 30px hit target
         without increasing the 16px row height. */
      .${MOBILE_LIKE_STAT_CLASS} { cursor:pointer; display:inline-flex; align-items:center; vertical-align:middle; }
      .${MOBILE_LIKE_BTN_CLASS} {
        display:inline-flex; align-items:center; justify-content:center;
        width:30px; height:30px; margin:-11px -4px -3px; padding:0;
        border:0; background:transparent; border-radius:50%;
        cursor:pointer; transition:background .15s ease, opacity .15s ease, transform .1s ease;
      }
      .${MOBILE_LIKE_BTN_CLASS} img { width:20px; height:20px; display:block; opacity:.4; pointer-events:none; }
      .${MOBILE_LIKE_BTN_CLASS}.${MOBILE_LIKE_BTN_LIKED_CLASS} img { opacity:1; }
      .${MOBILE_LIKE_BTN_CLASS}:active { transform:scale(.9); }
      .${MOBILE_LIKE_BTN_CLASS}:hover { background:rgba(0,0,0,.06); }
      /* Sem dim no pending: o clique já aplica o estado na hora (UI otimista)
         e o pop abaixo é o feedback — escurecer o botão brigaria com isso. */
      .${MOBILE_LIKE_BTN_CLASS}.jp-mobile-like-btn--pending { pointer-events:none; }
      /* Pop elástico do joinha ao curtir (mobile e desktop): resposta
         instantânea com inclinação + mola suave. */
      @keyframes jpLikePop {
        0% { transform:scale(1) rotate(0deg); }
        25% { transform:scale(.82) rotate(-12deg); }
        55% { transform:scale(1.38) rotate(8deg); }
        78% { transform:scale(.95) rotate(-3deg); }
        100% { transform:scale(1) rotate(0deg); }
      }
      .${MOBILE_LIKE_BTN_CLASS}.jp-mobile-like-btn--pop img,
      a.social__link--like.${LIKE_POP_CLASS} img,
      a.social__link--like.${LIKE_POP_CLASS} svg,
      a.social__link--like.${LIKE_POP_CLASS} i {
        animation:jpLikePop .38s cubic-bezier(.22, 1, .36, 1);
        transform-origin:50% 65%;
      }
      a.social__link--like img,
      a.social__link--like svg,
      a.social__link--like i {
        transition:transform .16s ease;
      }
      @media (hover:hover) {
        a.social__link--like:hover img,
        a.social__link--like:hover svg,
        a.social__link--like:hover i {
          transform:scale(1.12) rotate(-4deg);
        }
      }
      @media (prefers-reduced-motion: reduce) {
        .${MOBILE_LIKE_BTN_CLASS}.jp-mobile-like-btn--pop img,
        a.social__link--like.${LIKE_POP_CLASS} img,
        a.social__link--like.${LIKE_POP_CLASS} svg,
        a.social__link--like.${LIKE_POP_CLASS} i { animation:none; }
      }
      /* Liked state color in light mode; overridden by the dark mode block above. */
      a.social__link.social__link--like.social__link--active,
      a.social__link.social__link--like.social__link--active .social__text { color:#188038 !important; -webkit-text-fill-color:#188038 !important; }
      a.social__link.social__link--like.social__link--active :not(.social__text):not(:has(.social__text)),
      a.social__link.social__link--like.social__link--active::before,
      a.social__link.social__link--like.social__link--active::after,
      a.social__link.social__link--like.social__link--active .social__text::before,
      a.social__link.social__link--like.social__link--active .social__text::after { filter:url(#jp-green-light) !important; opacity:1 !important; }
      .jp-mobile-like-btn.jp-mobile-like-btn--liked img { filter:url(#jp-green-light) !important; }
    `;
    (document.head || document.documentElement).appendChild(style);
    ensureLikeGreenFilters();
  }

  // Inject extension styles and SVG green filters at document_start so liked
  // icons render green on first paint without flashing black.
  injectStyles();

  // ---------------------------------------------------------------------
  // Preferências (chrome.storage.local)
  // ---------------------------------------------------------------------
  const VALID_PHOTOS_PER_PAGE = [104, 156];
  const VALID_LANGUAGES = ['en', 'pt'];

  function normalizePhotosPerPage(val) {
    const n = Number(val);
    if (n > 156) return 156;
    return VALID_PHOTOS_PER_PAGE.includes(n) ? n : 104;
  }

  function normalizeLanguage(val) {
    const raw = String(val || '').trim().toLowerCase();
    if (raw === 'pt' || raw === 'pt-br' || raw === 'pt_br') return 'pt';
    return 'en';
  }

  function readSyncLanguage() {
    try {
      const val = localStorage.getItem(SYNC_LANGUAGE_KEY);
      if (val) return normalizeLanguage(val);
    } catch (_) {}
    return 'en';
  }

  function writeSyncLanguage(lang) {
    try {
      localStorage.setItem(SYNC_LANGUAGE_KEY, normalizeLanguage(lang));
    } catch (_) {}
  }

  function readSyncMultiPageSettings() {
    let multiPageEnabled = false;
    let photosPerPage = 104;
    try {
      const mp = localStorage.getItem(SYNC_MULTI_PAGE_KEY);
      if (mp === '1') multiPageEnabled = true;
      else if (mp === '0') multiPageEnabled = false;
      const ppp = localStorage.getItem(SYNC_PHOTOS_PER_PAGE_KEY);
      if (ppp) photosPerPage = normalizePhotosPerPage(ppp);
    } catch (_) {}
    return { multiPageEnabled, photosPerPage };
  }

  function writeSyncMultiPageSettings(enabled, count) {
    try {
      if (enabled !== undefined) localStorage.setItem(SYNC_MULTI_PAGE_KEY, enabled ? '1' : '0');
      if (count !== undefined) localStorage.setItem(SYNC_PHOTOS_PER_PAGE_KEY, String(normalizePhotosPerPage(count)));
    } catch (_) {}
  }

  function readSyncHideEmail() {
    try { return localStorage.getItem(SYNC_HIDE_EMAIL_KEY) !== '0'; }
    catch (_) { return true; }
  }

  function writeSyncHideEmail(enabled) {
    try { localStorage.setItem(SYNC_HIDE_EMAIL_KEY, enabled ? '1' : '0'); }
    catch (_) {}
  }

  function getSettings() {
    return new Promise(resolve => {
      getExtensionStorage([
        STORAGE_KEY_SITE_DARK_MODE,
        STORAGE_KEY_QUEUE_ESTIMATOR_ENABLED,
        STORAGE_KEY_MULTI_PAGE_ENABLED,
        STORAGE_KEY_PHOTOS_PER_PAGE,
        STORAGE_KEY_QUICK_PREVIEW_ENABLED,
        STORAGE_KEY_HIDE_EMAIL_HEADER,
        STORAGE_KEY_LANGUAGE
      ]).then(result => {
        const siteDarkMode = result[STORAGE_KEY_SITE_DARK_MODE] !== false;
        const multiPageEnabled = result[STORAGE_KEY_MULTI_PAGE_ENABLED] === true;
        const photosPerPage = normalizePhotosPerPage(result[STORAGE_KEY_PHOTOS_PER_PAGE]);
        const quickPreviewEnabled = result[STORAGE_KEY_QUICK_PREVIEW_ENABLED] !== false;
        const hideEmailHeader = result[STORAGE_KEY_HIDE_EMAIL_HEADER] !== false;
        const language = normalizeLanguage(result[STORAGE_KEY_LANGUAGE]);
        writeSyncDarkMode(siteDarkMode);
        writeSyncMultiPageSettings(multiPageEnabled, photosPerPage);
        writeSyncHideEmail(hideEmailHeader);
        writeSyncLanguage(language);
        resolve({
          siteDarkMode,
          queueEstimatorEnabled: result[STORAGE_KEY_QUEUE_ESTIMATOR_ENABLED] !== false,
          multiPageEnabled,
          photosPerPage,
          quickPreviewEnabled,
          hideEmailHeader,
          language
        });
      });
    });
  }

  function setLanguage(value) {
    const norm = normalizeLanguage(value);
    writeSyncLanguage(norm);
    return setExtensionStorage({ [STORAGE_KEY_LANGUAGE]: norm });
  }

  function setSiteDarkMode(value) {
    writeSyncDarkMode(Boolean(value));
    return setExtensionStorage({ [STORAGE_KEY_SITE_DARK_MODE]: Boolean(value) });
  }

  function setQueueEstimatorEnabled(value) {
    return setExtensionStorage({ [STORAGE_KEY_QUEUE_ESTIMATOR_ENABLED]: Boolean(value) });
  }

  function setMultiPageEnabled(value) {
    writeSyncMultiPageSettings(Boolean(value), undefined);
    return setExtensionStorage({ [STORAGE_KEY_MULTI_PAGE_ENABLED]: Boolean(value) });
  }

  function setPhotosPerPage(value) {
    const norm = normalizePhotosPerPage(value);
    writeSyncMultiPageSettings(undefined, norm);
    return setExtensionStorage({ [STORAGE_KEY_PHOTOS_PER_PAGE]: norm });
  }

  function setQuickPreviewEnabled(value) {
    return setExtensionStorage({ [STORAGE_KEY_QUICK_PREVIEW_ENABLED]: Boolean(value) });
  }

  function setHideEmailHeader(value) {
    writeSyncHideEmail(Boolean(value));
    return setExtensionStorage({ [STORAGE_KEY_HIDE_EMAIL_HEADER]: Boolean(value) });
  }

  // =======================================================================
  // QUICK PHOTO PREVIEW (Lightbox rápido nas listagens sem sair da página)
  // =======================================================================
  const quickPreviewState = {
    open: false,
    cards: [],
    index: -1
  };

  function getFullSizePhotoUrl(thumbUrl) {
    if (!thumbUrl) return '';
    return thumbUrl.replace(/\/(?:200|400|600)\//, '/full/');
  }

  function extractCardPreviewMeta(card) {
    const img = card.querySelector('img.result__photo, img');
    const link = card.querySelector('a.result__photoLink, a[href*="/photo/"]');
    const likeAnchor = card.querySelector('a.social__link--like') || card.querySelector(`.${MOBILE_LIKE_BTN_CLASS}`);
    const thumbSrc = img?.src || '';
    const fullSrc = getFullSizePhotoUrl(thumbSrc);
    const href = link?.getAttribute('href') || '#';
    const alt = (img?.getAttribute('alt') || '').trim();
    const byLink = card.querySelector('a[href*="/photographer/"]');
    const photographer = byLink ? byLink.textContent.trim() : '';
    return { card, likeAnchor, thumbSrc, fullSrc, href, alt, photographer };
  }

  function ensureQuickPreviewModal() {
    let overlay = document.getElementById('jp-quick-preview-overlay');
    if (overlay) return overlay;

    overlay = document.createElement('div');
    overlay.id = 'jp-quick-preview-overlay';
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-hidden', 'true');
    overlay.innerHTML = `
      <button type="button" id="jp-quick-preview-close" aria-label="${t('close')}"><img class="jp-icon-light" src="${getExtensionURL('icons/close-dark.png')}" alt=""><img class="jp-icon-dark" src="${getExtensionURL('icons/close-light.png')}" alt=""></button>
      <div id="jp-quick-preview-stage">
        <div id="jp-quick-preview-media">
          <img id="jp-quick-preview-img" alt="">
        </div>
        <div id="jp-quick-preview-bar">
          <div id="jp-quick-preview-meta">
            <div id="jp-quick-preview-title"></div>
            <div id="jp-quick-preview-sub"></div>
          </div>
          <div id="jp-quick-preview-actions">
            <button type="button" id="jp-quick-preview-prev" class="jp-qp-nav" aria-label="${t('quickPreviewPrev')}" title="${t('quickPreviewPrev')}"><img class="jp-icon-light" src="${getExtensionURL('icons/chevron-left-dark.png')}" alt=""><img class="jp-icon-dark" src="${getExtensionURL('icons/chevron-left-light.png')}" alt=""></button>
            <button type="button" id="jp-quick-preview-next" class="jp-qp-nav" aria-label="${t('quickPreviewNext')}" title="${t('quickPreviewNext')}"><img class="jp-icon-light" src="${getExtensionURL('icons/chevron-right-dark.png')}" alt=""><img class="jp-icon-dark" src="${getExtensionURL('icons/chevron-right-light.png')}" alt=""></button>
            <button type="button" id="jp-quick-preview-like">
              <img src="${MOBILE_LIKE_ICON_URL}" alt="" aria-hidden="true">
              <span>${t('likePhoto')}</span>
            </button>
            <a id="jp-quick-preview-open" href="#">${t('openPhotoPage')}</a>
          </div>
        </div>
      </div>
    `;

    overlay.addEventListener('click', (e) => {
      if (e.target === overlay) closeQuickPreview();
    });
    overlay.querySelector('#jp-quick-preview-close').addEventListener('click', closeQuickPreview);
    overlay.querySelector('#jp-quick-preview-prev').addEventListener('click', () => stepQuickPreview(-1));
    overlay.querySelector('#jp-quick-preview-next').addEventListener('click', () => stepQuickPreview(1));
    overlay.querySelector('#jp-quick-preview-like').addEventListener('click', () => {
      const card = quickPreviewState.cards[quickPreviewState.index];
      const likeBtn = overlay.querySelector('#jp-quick-preview-like');
      if (!card || !likeBtn) return;
      const meta = extractCardPreviewMeta(card);
      if (!meta.likeAnchor) return;
      // Atualização otimista imediata (0ms) — depois handleLikeNetResult() confirma ou reverte
      const nextLiked = !likeBtn.classList.contains('jp-qp-liked');
      likeBtn.classList.toggle('jp-qp-liked', nextLiked);
      const span = likeBtn.querySelector('span');
      if (span) span.textContent = nextLiked ? t('likedPhoto') : t('likePhoto');
      if (nextLiked) popLikeElement(likeBtn);
      meta.likeAnchor.click();
    });

    document.addEventListener('keydown', (e) => {
      if (!quickPreviewState.open) return;
      if (e.key === 'Escape') { e.preventDefault(); closeQuickPreview(); }
      else if (e.key === 'ArrowLeft') { e.preventDefault(); stepQuickPreview(-1); }
      else if (e.key === 'ArrowRight') { e.preventDefault(); stepQuickPreview(1); }
      else if (e.key.toLowerCase() === 'l' && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        overlay.querySelector('#jp-quick-preview-like')?.click();
      }
    });

    document.body.appendChild(overlay);
    return overlay;
  }

  function syncQuickPreviewLikeButton() {
    if (!quickPreviewState.open) return;
    const card = quickPreviewState.cards[quickPreviewState.index];
    const likeBtn = document.getElementById('jp-quick-preview-like');
    if (!card || !likeBtn) return;
    const meta = extractCardPreviewMeta(card);
    if (!meta.likeAnchor) {
      likeBtn.style.display = 'none';
      return;
    }
    likeBtn.style.display = '';
    const liked = isAlreadyLiked(meta.likeAnchor, card);
    likeBtn.classList.toggle('jp-qp-liked', liked);
    const span = likeBtn.querySelector('span');
    if (span) span.textContent = liked ? t('likedPhoto') : t('likePhoto');
  }

  function renderQuickPreviewAt(index) {
    if (index < 0 || index >= quickPreviewState.cards.length) return;
    quickPreviewState.index = index;
    const overlay = ensureQuickPreviewModal();
    const card = quickPreviewState.cards[index];
    const meta = extractCardPreviewMeta(card);

    const imgEl = overlay.querySelector('#jp-quick-preview-img');
    const titleEl = overlay.querySelector('#jp-quick-preview-title');
    const subEl = overlay.querySelector('#jp-quick-preview-sub');
    const openEl = overlay.querySelector('#jp-quick-preview-open');
    const prevBtn = overlay.querySelector('#jp-quick-preview-prev');
    const nextBtn = overlay.querySelector('#jp-quick-preview-next');

    titleEl.textContent = meta.alt || 'JetPhotos';
    const parts = [];
    if (meta.photographer) parts.push(t('quickPreviewBy', meta.photographer));
    parts.push(`${index + 1} / ${quickPreviewState.cards.length}`);
    subEl.textContent = parts.join('  ·  ');
    openEl.setAttribute('href', meta.href);
    prevBtn.disabled = index <= 0;
    nextBtn.disabled = index >= quickPreviewState.cards.length - 1;

    imgEl.alt = meta.alt;
    imgEl.classList.add('jp-qp-loading');
    imgEl.src = meta.thumbSrc;
    if (meta.fullSrc && meta.fullSrc !== meta.thumbSrc) {
      const loader = new Image();
      const targetIndex = index;
      loader.onload = () => {
        if (quickPreviewState.open && quickPreviewState.index === targetIndex) {
          imgEl.src = meta.fullSrc;
          imgEl.classList.remove('jp-qp-loading');
        }
      };
      loader.onerror = () => {
        if (quickPreviewState.open && quickPreviewState.index === targetIndex) {
          imgEl.classList.remove('jp-qp-loading');
        }
      };
      loader.src = meta.fullSrc;
    } else {
      imgEl.classList.remove('jp-qp-loading');
    }

    syncQuickPreviewLikeButton();
  }

  function openQuickPreviewForCard(card) {
    const allCards = Array.from(document.querySelectorAll('.result[data-photo]:not(.result--adv)'));
    const idx = allCards.indexOf(card);
    if (idx === -1) return;
    quickPreviewState.cards = allCards;
    quickPreviewState.open = true;
    const overlay = ensureQuickPreviewModal();
    renderQuickPreviewAt(idx);
    overlay.classList.add('jp-qp-open');
    overlay.setAttribute('aria-hidden', 'false');
  }

  function stepQuickPreview(delta) {
    if (!quickPreviewState.open) return;
    const nextIdx = quickPreviewState.index + delta;
    if (nextIdx >= 0 && nextIdx < quickPreviewState.cards.length) {
      renderQuickPreviewAt(nextIdx);
    }
  }

  function closeQuickPreview() {
    quickPreviewState.open = false;
    const overlay = document.getElementById('jp-quick-preview-overlay');
    if (overlay) {
      overlay.classList.remove('jp-qp-open');
      overlay.setAttribute('aria-hidden', 'true');
    }
  }

  function syncQuickPreviewButtons() {
    if (isQueuePage() || isSinglePhotoPage()) return;
    if (!currentSettings.quickPreviewEnabled) {
      document.querySelectorAll('.jp-quick-preview-trigger').forEach(el => el.remove());
      closeQuickPreview();
      return;
    }

    document.querySelectorAll('.result[data-photo]:not(.result--adv)').forEach(card => {
      const photoWrap = card.querySelector('.result__section--photo-wrapper');
      if (!photoWrap) return;

      const photoLink = photoWrap.querySelector('a.result__photoLink');
      if (photoLink && !photoLink.dataset.jpQpShiftWired) {
        photoLink.dataset.jpQpShiftWired = '1';
        photoLink.addEventListener('click', (e) => {
          if (e.shiftKey && currentSettings.quickPreviewEnabled) {
            e.preventDefault();
            e.stopPropagation();
            openQuickPreviewForCard(card);
          }
        });
      }

      const hostEl = photoLink || photoWrap;
      if (hostEl.querySelector('.jp-quick-preview-trigger')) return;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'jp-quick-preview-trigger';
      btn.title = `${t('quickPreviewBtn')} (Shift+Click)`;
      btn.setAttribute('aria-label', t('quickPreviewBtn'));
      const expandIcon = document.createElement('img');
      expandIcon.src = getExtensionURL('icons/expand-white.png');
      expandIcon.alt = '';
      btn.appendChild(expandIcon);
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        openQuickPreviewForCard(card);
      });
      hostEl.appendChild(btn);
    });
  }

  // =======================================================================
  // NOME DO PERFIL NO HEADER (substitui o e-mail por privacidade e clareza)
  // =======================================================================
  function readProfileNameMap() {
    try {
      const raw = localStorage.getItem(PROFILE_NAME_CACHE_KEY);
      const parsed = raw ? JSON.parse(raw) : {};
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch (_) {
      return {};
    }
  }

  function saveProfileNameToCache(profilePath, email, displayName) {
    if (!displayName) return;
    try {
      const map = readProfileNameMap();
      if (profilePath) map[profilePath] = displayName;
      if (email) map[email.toLowerCase()] = displayName;
      localStorage.setItem(PROFILE_NAME_CACHE_KEY, JSON.stringify(map));
    } catch (_) {}
  }

  function extractDisplayNameFromDoc(doc) {
    if (!doc) return null;
    const h1 = doc.querySelector('.hero__profile-name, .profile-header h1, main h1, h1');
    const txt = (h1?.textContent || '').replace(/\s+/g, ' ').trim();
    if (txt && txt.length >= 2 && txt.length <= 80 && !/@/.test(txt) && !/jetphotos|not found|error/i.test(txt)) {
      return txt;
    }
    const title = (doc.title || '').trim();
    const m = title.match(/^(.+?)\s*[-|·]\s*JetPhotos/i);
    if (m && m[1] && !/@/.test(m[1])) return m[1].trim();
    return null;
  }

  let profileNameFetchInFlight = null;
  async function resolveProfileDisplayName(profilePath, email) {
    const map = readProfileNameMap();
    const cached = (profilePath && map[profilePath]) || (email && map[email.toLowerCase()]);
    if (cached) return cached;

    // Se já estamos na página do próprio perfil ou em /members/index.php, lê direto do DOM!
    if (
      (profilePath && location.pathname.startsWith(profilePath)) ||
      /^\/members\/index\.php/i.test(location.pathname)
    ) {
      const localName = extractDisplayNameFromDoc(document);
      if (localName) {
        saveProfileNameToCache(profilePath, email, localName);
        return localName;
      }
    }

    if (!profilePath) return null;
    if (profileNameFetchInFlight) return profileNameFetchInFlight;

    profileNameFetchInFlight = (async () => {
      try {
        const res = await fetch(new URL(profilePath, location.origin).href, { credentials: 'include' });
        if (res.ok) {
          const html = await res.text();
          const doc = new DOMParser().parseFromString(html, 'text/html');
          const name = extractDisplayNameFromDoc(doc);
          if (name) {
            saveProfileNameToCache(profilePath, email, name);
            return name;
          }
        }
      } catch (_) {}

      // Fallback via iframe oculto caso o Cloudflare bloqueie fetch()
      try {
        const name = await new Promise((resolve) => {
          const iframe = document.createElement('iframe');
          iframe.setAttribute('sandbox', 'allow-same-origin');
          iframe.setAttribute('aria-hidden', 'true');
          iframe.style.cssText = 'position:fixed;width:0;height:0;border:0;opacity:0;pointer-events:none;left:-9999px;top:-9999px;';
          let done = false;
          const finish = (val) => {
            if (done) return;
            done = true;
            clearTimeout(tId);
            clearInterval(pId);
            try { iframe.contentWindow?.stop?.(); } catch (_) {}
            try { iframe.remove(); } catch (_) {}
            resolve(val);
          };
          const check = () => {
            try {
              const idoc = iframe.contentDocument;
              if (!idoc || !idoc.location?.href || idoc.location.href === 'about:blank') return;
              const found = extractDisplayNameFromDoc(idoc);
              if (found) finish(found);
              else if (idoc.readyState === 'complete') finish(null);
            } catch (_) {}
          };
          const tId = setTimeout(() => finish(null), 6000);
          const pId = setInterval(check, 50);
          iframe.addEventListener('load', check);
          iframe.addEventListener('error', () => finish(null));
          iframe.src = new URL(profilePath, location.origin).href;
          (document.body || document.documentElement).appendChild(iframe);
        });
        if (name) {
          saveProfileNameToCache(profilePath, email, name);
          return name;
        }
      } catch (_) {}
      return null;
    })();

    const resolved = await profileNameFetchInFlight;
    profileNameFetchInFlight = null;
    return resolved;
  }

  function setUsernameNodeText(usernameSpan, text) {
    for (const node of Array.from(usernameSpan.childNodes)) {
      if (node.nodeType === Node.TEXT_NODE && node.textContent.trim()) {
        node.textContent = `${text} `;
        return;
      }
    }
    usernameSpan.insertBefore(document.createTextNode(`${text} `), usernameSpan.firstChild);
  }

  function syncHeaderDisplayName() {
    const nav = document.querySelector('#header-logged-in, #nav-logged-in');
    if (!nav) return;
    const usernameSpan = nav.querySelector('.nav-desktop-username');
    const menuAnchor = nav.querySelector('#nav-desktop-menu') || usernameSpan?.closest('a');
    const submenu = nav.querySelector('.nav-desktop__list--submenu');
    if (!usernameSpan) return;

    if (!usernameSpan.dataset.jpOriginalEmail) {
      let rawText = '';
      for (const node of Array.from(usernameSpan.childNodes)) {
        if (node.nodeType === Node.TEXT_NODE && node.textContent.trim()) {
          rawText = node.textContent.trim();
          break;
        }
      }
      if (rawText) usernameSpan.dataset.jpOriginalEmail = rawText;
    }

    const originalEmail = usernameSpan.dataset.jpOriginalEmail || '';
    const profileLink = nav.querySelector('a[href*="/photographer/"]');
    const profilePath = profileLink ? profileLink.getAttribute('href').split('#')[0] : null;

    if (!currentSettings.hideEmailHeader) {
      if (originalEmail) setUsernameNodeText(usernameSpan, originalEmail);
      if (menuAnchor) menuAnchor.removeAttribute('title');
      submenu?.querySelectorAll('.jp-account-email-hint').forEach(el => el.remove());
      return;
    }

    const applyName = (displayName) => {
      if (!displayName || !currentSettings.hideEmailHeader) return;
      setUsernameNodeText(usernameSpan, displayName);
      if (menuAnchor && originalEmail) {
        menuAnchor.setAttribute('title', t('accountTooltip', originalEmail));
      }
      if (submenu && originalEmail && !submenu.querySelector('.jp-account-email-hint')) {
        const hintLi = document.createElement('li');
        hintLi.className = 'nav-desktop__item jp-account-email-hint';
        hintLi.setAttribute('aria-hidden', 'true');
        hintLi.textContent = originalEmail;
        submenu.insertBefore(hintLi, submenu.firstChild);
      }
    };

    const map = readProfileNameMap();
    const cached = (profilePath && map[profilePath]) || (originalEmail && map[originalEmail.toLowerCase()]);
    if (cached) {
      applyName(cached);
    } else {
      void resolveProfileDisplayName(profilePath, originalEmail).then(name => {
        if (name) applyName(name);
      });
    }
  }

  // =======================================================================
  // -----------------------------------------------------------------------
  // Modo escuro do SITE (não só do painel). TEMA MANUAL: folha de estilo
  // escrita à mão para os seletores reais do JetPhotos (paleta + classes
  // BEM extraídas do site via DevTools).
  // -----------------------------------------------------------------------
  const SITE_DARK_HTML_CLASS = 'jp-site-dark-active';
  const SITE_THEME_TRANSITION_CLASS = 'jp-theme-transitioning';
  const SITE_DARK_STYLE_ID = 'jp-site-dark-theme';
  let themeTransitionTimer = null;

  const SITE_DARK_THEME_CSS = `
    html.jp-site-dark-active { color-scheme:dark; background-color:#202124 !important; }
    /* Transição suave APENAS durante o clique no toggle de tema (evita fade
       no carregamento inicial de página). */
    html.jp-theme-transitioning,
    html.jp-theme-transitioning body,
    html.jp-theme-transitioning .page,
    html.jp-theme-transitioning div[class*="page--"],
    html.jp-theme-transitioning .main,
    html.jp-theme-transitioning .main__section,
    html.jp-theme-transitioning .box,
    html.jp-theme-transitioning div[class*="box--"],
    html.jp-theme-transitioning .result,
    html.jp-theme-transitioning .show-photos-header,
    html.jp-theme-transitioning .tabnav__content,
    html.jp-theme-transitioning .tabnav__btn,
    html.jp-theme-transitioning .index-col,
    html.jp-theme-transitioning .slick-profile__layout,
    html.jp-theme-transitioning .badge-overview__frame,
    html.jp-theme-transitioning .input-wrapper,
    html.jp-theme-transitioning #header__searchBoxInputWrapper,
    html.jp-theme-transitioning input,
    html.jp-theme-transitioning select,
    html.jp-theme-transitioning textarea,
    html.jp-theme-transitioning table,
    html.jp-theme-transitioning tr,
    html.jp-theme-transitioning td,
    html.jp-theme-transitioning .btn,
    html.jp-theme-transitioning .paging__pager,
    html.jp-theme-transitioning footer,
    html.jp-theme-transitioning #jp-plus-settings-panel,
    html.jp-theme-transitioning #jp-multi-page-bar,
    html.jp-theme-transitioning .jp-extra-page-divider {
      transition: background-color .3s cubic-bezier(.22, 1, .36, 1), color .25s ease, border-color .25s ease, box-shadow .25s ease !important;
    }
    /* Página: fundo + texto base (o #202124 casa com o preload anti-flash). */
    html.jp-site-dark-active body,
    html.jp-site-dark-active .page,
    html.jp-site-dark-active div[class*="page--"],
    html.jp-site-dark-active .main,
    html.jp-site-dark-active .main__section { background-color:#202124 !important; color:#e8e8e8 !important; }
    /* Cards brancos (.box): cinza elevado. As fileiras de fotos (.result)
       permanecem no MESMO tom do fundo do site (#202124 / transparente),
       igual ao design nativo do JetPhotos. */
    html.jp-site-dark-active .box,
    html.jp-site-dark-active div[class*="box--"] { background-color:#2b2d31 !important; color:#e8e8e8 !important; border-color:#3a3d43 !important; }
    html.jp-site-dark-active .result,
    html.jp-site-dark-active .result__section { background-color:transparent !important; color:#e8e8e8 !important; border-color:#3a3d43 !important; }
    /* Títulos. */
    html.jp-site-dark-active h1,
    html.jp-site-dark-active h2,
    html.jp-site-dark-active h3,
    html.jp-site-dark-active h4,
    html.jp-site-dark-active h5,
    html.jp-site-dark-active h6,
    html.jp-site-dark-active .head { color:#f2f2f2 !important; }
    /* Links: usa :where() para manter especificidade zero nas exclusões,
       assim regras específicas (paginação, abas, perfil, social) nunca perdem. */
    html.jp-site-dark-active a:where(:not(.btn):not(.header__logo):not(.gallery-photo__frame):not(.paging__pager):not(.tabnav__btn):not(.social__link):not(.hero__profile-name-link):not(.nav-desktop__link):not(.nav__link)) { color:#6fb1f0 !important; }
    /* Guarda: o tema nunca toca nos links dos submenus da extensão. */
    html.jp-site-dark-active #jp-plus-submenu a,
    html.jp-site-dark-active #jp-plus-mobile-submenu a { color:inherit !important; }
    /* Links sobre fundos que já eram escuros (header, popups, dropdowns):
       herdam o branco do contexto em vez de forçar o azul. */
    html.jp-site-dark-active .header a:where(:not(.btn):not(.header__logo):not(.gallery-photo__frame)),
    html.jp-site-dark-active .gallery-photo__popup a:where(:not(.btn):not(.header__logo):not(.gallery-photo__frame)),
    html.jp-site-dark-active #quicksearch-dropdown a:where(:not(.btn):not(.header__logo):not(.gallery-photo__frame)),
    html.jp-site-dark-active #overlay a:where(:not(.btn):not(.header__logo):not(.gallery-photo__frame)),
    html.jp-site-dark-active .loader__mobile a:where(:not(.btn):not(.header__logo):not(.gallery-photo__frame)) { color:inherit !important; }
    /* Submenu desktop + Quicksearch autocomplete. */
    html.jp-site-dark-active ul.nav-desktop__list--submenu,
    html.jp-site-dark-active #quicksearch-dropdown,
    html.jp-site-dark-active .quicksearch-dropdown,
    html.jp-site-dark-active .ui-autocomplete,
    html.jp-site-dark-active .ui-menu { background-color:#2b2d31 !important; color:#e8e8e8 !important; border-color:#3a3d43 !important; }
    html.jp-site-dark-active .ui-menu-item,
    html.jp-site-dark-active .ui-menu-item-wrapper { color:#e8e8e8 !important; }
    html.jp-site-dark-active .ui-menu-item-wrapper.ui-state-active { background-color:#2c94e8 !important; color:#ffffff !important; border-color:#2c94e8 !important; }
    /* Textos da galeria + rótulos de formulário. */
    html.jp-site-dark-active .gallery-photo__info,
    html.jp-site-dark-active .gallery-photo__text { color:#e8e8e8 !important; }
    html.jp-site-dark-active label.form__label { color:#b0b0b0 !important; }
    /* Campos: wrappers brancos + os inputs. */
    html.jp-site-dark-active .input-wrapper,
    html.jp-site-dark-active #header__searchBoxInputWrapper { background-color:#2b2d31 !important; border-color:#4b4e55 !important; }
    html.jp-site-dark-active input[type="text"],
    html.jp-site-dark-active input[type="search"],
    html.jp-site-dark-active input[type="email"],
    html.jp-site-dark-active input[type="password"],
    html.jp-site-dark-active input[type="url"],
    html.jp-site-dark-active input[type="number"],
    html.jp-site-dark-active input[type="tel"],
    html.jp-site-dark-active .input-wrapper__field,
    html.jp-site-dark-active .header__searchBoxInput,
    html.jp-site-dark-active textarea { background-color:#2b2d31 !important; color:#e8e8e8 !important; border-color:#4b4e55 !important; }
    html.jp-site-dark-active input::placeholder,
    html.jp-site-dark-active textarea::placeholder { color:#8e8e8e !important; opacity:1 !important; }
    /* Selects (busca avançada etc.) + as opções. */
    html.jp-site-dark-active select,
    html.jp-site-dark-active .select__control { background-color:#2b2d31 !important; color:#e8e8e8 !important; border-color:#4b4e55 !important; }
    html.jp-site-dark-active option,
    html.jp-site-dark-active optgroup { background-color:#2b2d31 !important; color:#e8e8e8 !important; }
    /* Botões genéricos claros viram escuros; botões desabilitados (.btn--silver)
       ganham cinza escuro discreto; o azul picton ativo e o transparente ficam intactos. */
    html.jp-site-dark-active .btn:not(.btn--picton-blue):not(.btn--transparent),
    html.jp-site-dark-active button.text-button { background-color:#3a3d43 !important; color:#e8e8e8 !important; border-color:#4b4e55 !important; }
    html.jp-site-dark-active .btn.btn--silver,
    html.jp-site-dark-active button.btn--silver { background-color:#35383f !important; color:#9aa0a6 !important; border-color:#4b4e55 !important; }
    /* Shares mantêm a cor de marca; só garante o texto branco. */
    html.jp-site-dark-active .resp-sharing-button a { color:#ffffff !important; }
    /* Setas do carrossel: gradiente claro -> escuro (mesma direção). */
    html.jp-site-dark-active .slick-prev { background-image:linear-gradient(90deg, #202124 0px, rgba(32,33,36,0)) !important; }
    html.jp-site-dark-active .slick-next { background-image:linear-gradient(90deg, rgba(32,33,36,0), #202124) !important; }
    /* Alertas: info azul + erro de login. */
    html.jp-site-dark-active #alert-email-verification { background-color:#16324a !important; color:#a8d4f5 !important; border-color:#1e659f !important; }
    html.jp-site-dark-active .alert__content { color:#a8d4f5 !important; }
    html.jp-site-dark-active #login-form__failed-login { background-color:#3d2223 !important; color:#f2b8b5 !important; }
    /* Modais (login, EXIF, álbum, correção). */
    html.jp-site-dark-active .modal,
    html.jp-site-dark-active .modal__content,
    html.jp-site-dark-active .modal__header,
    html.jp-site-dark-active .modal__body,
    html.jp-site-dark-active .modal__footer { background-color:#2b2d31 !important; color:#e8e8e8 !important; border-color:#3a3d43 !important; }
    /* Rodapé. */
    html.jp-site-dark-active footer { background-color:#17181c !important; color:#cfcfcf !important; }
    html.jp-site-dark-active .footer__seperator { background-color:#3a3d43 !important; }
    /* Aba ativa do seletor + painéis de busca avançada. */
    html.jp-site-dark-active .bigbox-selector__tab--active { background-color:#2b2d31 !important; color:#e8e8e8 !important; }
    html.jp-site-dark-active .form--searchAdvanced,
    html.jp-site-dark-active .form--searchAdvancedMulti { background-color:#26272b !important; color:#e8e8e8 !important; }
    /* Tabelas genéricas: só a borda (fundo transparente mostra a página). */
    html.jp-site-dark-active table,
    html.jp-site-dark-active th,
    html.jp-site-dark-active td { border-color:#3a3d43 !important; }
    html.jp-site-dark-active th { color:#f2f2f2 !important; }
    html.jp-site-dark-active hr { border-color:#3a3d43 !important; background-color:#3a3d43 !important; }
    /* Home: coluna lateral + cards do carrossel de perfis. */
    html.jp-site-dark-active .index-col { background-color:#26272b !important; color:#e8e8e8 !important; border-color:#3a3d43 !important; }
    html.jp-site-dark-active .slick-profile__layout { background-color:#2b2d31 !important; color:#e8e8e8 !important; }
    html.jp-site-dark-active .slick-profile__layout span { color:#e8e8e8 !important; }
    /* Perfil: nome sobre a foto de capa fica branco. */
    html.jp-site-dark-active a.hero__profile-name-link { color:#ffffff !important; -webkit-text-fill-color:#ffffff !important; }
    /* Área de membros: painel das abas + botões das abas. */
    html.jp-site-dark-active .tabnav__content { background-color:#2b2d31 !important; color:#e8e8e8 !important; border-color:#3a3d43 !important; }
    html.jp-site-dark-active .tabnav__btn { background-color:#2b2d31 !important; border-color:#3a3d43 !important; }
    html.jp-site-dark-active a.tabnav__btn { color:#e8e8e8 !important; -webkit-text-fill-color:#e8e8e8 !important; }
    html.jp-site-dark-active .tabnav__btn--active { background-color:#3a3d43 !important; }
    html.jp-site-dark-active a.tabnav__btn--active { color:#ffffff !important; -webkit-text-fill-color:#ffffff !important; }
    /* Upload: dropzone + dropdowns Chosen + pílulas de checkbox/radio. */
    html.jp-site-dark-active #fileDrop,
    html.jp-site-dark-active .file-drop { background-color:#26282c !important; border-color:#4b4e55 !important; color:#d0d5dd !important; }
    html.jp-site-dark-active .chosen-drop { background-color:#2b2d31 !important; border-color:#4b4e55 !important; border-width:1px !important; border-style:solid !important; }
    html.jp-site-dark-active .chosen-results { background-color:#2b2d31 !important; }
    html.jp-site-dark-active .chosen-results li { color:#e8e8e8 !important; }
    html.jp-site-dark-active .chosen-results li.highlighted { background-color:#1e659f !important; color:#ffffff !important; }
    html.jp-site-dark-active .chosen-results li.group-result { color:#ffffff !important; background-color:#1a1b1e !important; font-weight:700 !important; text-transform:uppercase !important; font-size:11px !important; letter-spacing:.5px !important; padding:8px 10px !important; }
    html.jp-site-dark-active .chosen-results li.group-option { padding-left:18px !important; }
    html.jp-site-dark-active .chosen-single { background:#2b2d31 !important; color:#e8e8e8 !important; border-color:#4b4e55 !important; }
    html.jp-site-dark-active .chosen-single span { color:#e8e8e8 !important; }
    html.jp-site-dark-active .chosen-search input { background-color:#2b2d31 !important; color:#e8e8e8 !important; border-color:#4b4e55 !important; }
    html.jp-site-dark-active .checkbox,
    html.jp-site-dark-active .radio__pill { background-color:#2b2d31 !important; color:#e8e8e8 !important; border-color:#4b4e55 !important; }
    html.jp-site-dark-active .radio__pill--active { border-color:#2c94e8 !important; }
    html.jp-site-dark-active .checkbox span,
    html.jp-site-dark-active .checkbox label,
    html.jp-site-dark-active .radio__pill span,
    html.jp-site-dark-active .radio__pill label { color:#e8e8e8 !important; }
    /* Números de status inline em vermelho/verde escuro (queue.php e addphotos):
       clareia para manter contraste legível no fundo escuro. */
    html.jp-site-dark-active [style*="180, 0, 0"],
    html.jp-site-dark-active [style*="180,0,0"],
    html.jp-site-dark-active [style*="#b40000" i],
    html.jp-site-dark-active [style*="255, 0, 0"],
    html.jp-site-dark-active [style*="color: red" i],
    html.jp-site-dark-active [style*="color:red" i] { color:#ff6b6b !important; }
    html.jp-site-dark-active [style*="0, 128, 0"],
    html.jp-site-dark-active [style*="color: green" i],
    html.jp-site-dark-active [style*="color:green" i] { color:#4ade80 !important; }
    /* Paginação (álbum, /new, resultados...): caixas brancas viram escuras com
       texto branco nítido; página ativa fica em azul Picton (#2c94e8) com texto branco. */
    html.jp-site-dark-active a.paging__pager { background-color:#2b2d31 !important; border-color:#3a3d43 !important; color:#ffffff !important; -webkit-text-fill-color:#ffffff !important; }
    html.jp-site-dark-active a.paging__pager:hover { background-color:#383b42 !important; border-color:#4b4e55 !important; }
    html.jp-site-dark-active a.paging__pager.paging__pager--active,
    html.jp-site-dark-active a.paging__pager.jp-pager-loaded,
    html.jp-site-dark-active a.paging__pager[aria-current],
    html.jp-site-dark-active span.paging__pager { background-color:#2c94e8 !important; border-color:#2c94e8 !important; color:#ffffff !important; -webkit-text-fill-color:#ffffff !important; }
    /* Gráficos Highcharts (perfil, stats...): inclui <text> e <tspan> + linhas de grade e tooltips. */
    html.jp-site-dark-active .highcharts-background { fill:transparent !important; }
    html.jp-site-dark-active .highcharts-grid-line,
    html.jp-site-dark-active .highcharts-axis-line,
    html.jp-site-dark-active .highcharts-tick { stroke:#3a3d43 !important; }
    html.jp-site-dark-active .highcharts-container text,
    html.jp-site-dark-active .highcharts-container tspan { fill:#d0d5dd !important; color:#d0d5dd !important; }
    html.jp-site-dark-active .highcharts-title,
    html.jp-site-dark-active .highcharts-title tspan,
    html.jp-site-dark-active .highcharts-subtitle,
    html.jp-site-dark-active .highcharts-subtitle tspan { fill:#f2f2f2 !important; color:#f2f2f2 !important; }
    html.jp-site-dark-active .highcharts-tooltip-box { fill:#1e2024 !important; stroke:#4b4e55 !important; }
    html.jp-site-dark-active .highcharts-tooltip text,
    html.jp-site-dark-active .highcharts-tooltip tspan { fill:#f2f2f2 !important; color:#f2f2f2 !important; }
    html.jp-site-dark-active .highcharts-data-label text,
    html.jp-site-dark-active .highcharts-data-label tspan { fill:#000000 !important; stroke:#ffffff !important; paint-order:stroke !important; }
    /* Barra de filtros dos resultados (contagem, Modify search, Sort by). */
    html.jp-site-dark-active .show-photos-header { background-color:#26272b !important; color:#e8e8e8 !important; border-color:#3a3d43 !important; }
    html.jp-site-dark-active .show-photos-header span { color:#e8e8e8 !important; }
    /* Cards de badges + nomes (as imagens dos badges ficam intactas). */
    html.jp-site-dark-active .badge-overview__frame { background-color:#2b2d31 !important; color:#e8e8e8 !important; border-color:#3a3d43 !important; }
    html.jp-site-dark-active .badge-overview__frame span { color:#e8e8e8 !important; }
    /* Títulos avulsos com cor escura explícita (ex: upload guidelines). */
    html.jp-site-dark-active .title { color:#f2f2f2 !important; }
    /* Album/Like/Share (resultados + foto): cinza claro nos rótulos e
       ícones; branco no hover; VERDE no Like curtido. */
    html.jp-site-dark-active a.social__link,
    html.jp-site-dark-active a.social__link .social__text { color:#c3c9d2 !important; -webkit-text-fill-color:#c3c9d2 !important; }
    html.jp-site-dark-active a.social__link :not(.social__text):not(:has(.social__text)):not(i):not(svg),
    html.jp-site-dark-active a.social__link::before,
    html.jp-site-dark-active a.social__link::after,
    html.jp-site-dark-active a.social__link .social__text::before,
    html.jp-site-dark-active a.social__link .social__text::after { filter:brightness(0) invert(0.78) !important; opacity:1 !important; }
    html.jp-site-dark-active a.social__link > i,
    html.jp-site-dark-active a.social__link > svg,
    html.jp-site-dark-active a.social__link .social__text > i,
    html.jp-site-dark-active a.social__link .social__text > svg { color:#c3c9d2 !important; fill:#c3c9d2 !important; }
    /* Hover branco (ícones) só com mouse de verdade. */
    @media (hover:hover) and (pointer:fine) {
    html.jp-site-dark-active a.social__link:hover :not(.social__text):not(:has(.social__text)):not(i):not(svg),
    html.jp-site-dark-active a.social__link:hover::before,
    html.jp-site-dark-active a.social__link:hover::after,
    html.jp-site-dark-active a.social__link:hover .social__text::before,
    html.jp-site-dark-active a.social__link:hover .social__text::after { filter:brightness(0) invert(1) !important; opacity:1 !important; }
    html.jp-site-dark-active a.social__link:hover > i,
    html.jp-site-dark-active a.social__link:hover > svg,
    html.jp-site-dark-active a.social__link:hover .social__text > i,
    html.jp-site-dark-active a.social__link:hover .social__text > svg { color:#ffffff !important; fill:#ffffff !important; }
    }
    /* Verde EXATO do curtido = mesmo tom do rótulo (#3ddc84). */
    html.jp-site-dark-active a.social__link.social__link--like.social__link--active :not(.social__text):not(:has(.social__text)),
    html.jp-site-dark-active a.social__link.social__link--like.social__link--active::before,
    html.jp-site-dark-active a.social__link.social__link--like.social__link--active::after,
    html.jp-site-dark-active a.social__link.social__link--like.social__link--active .social__text::before,
    html.jp-site-dark-active a.social__link.social__link--like.social__link--active .social__text::after { filter:url(#jp-green-dark) !important; opacity:1 !important; }
    /* Joinha injetado pela extensão nos cards do layout mobile. */
    html.jp-site-dark-active .jp-mobile-like-btn img { filter:invert(1) !important; }
    html.jp-site-dark-active .jp-mobile-like-btn.jp-mobile-like-btn--liked img { filter:url(#jp-green-dark) !important; }
    /* Ícones de câmera do perfil (trocar avatar/capa): brancos no escuro. */
    html.jp-site-dark-active.jp-on-profile i[class*=camera i],
    html.jp-site-dark-active.jp-on-profile svg[class*=camera i],
    html.jp-site-dark-active.jp-on-profile span[class*=camera i] { color:#ffffff !important; fill:#ffffff !important; }
    html.jp-site-dark-active.jp-on-profile img[src*=camera i] { filter:brightness(0) invert(1) !important; }
    /* Menu lateral mobile (hambúrguer): fundo escuro + links claros. */
    html.jp-site-dark-active .header__extended-section--navigation { background-color:#26272b !important; }
    html.jp-site-dark-active .header__extended-section--navigation span { color:#e8e8e8 !important; }
    html.jp-site-dark-active a.nav__link { color:#2c94e8 !important; -webkit-text-fill-color:#2c94e8 !important; }
    /* Multi-Page Loader (divisor e barra de carregamento) no modo escuro. */
    html.jp-site-dark-active .jp-extra-page-divider span { background-color:#2b2d31 !important; color:#c3c9d2 !important; border-color:#3a3d43 !important; }
    html.jp-site-dark-active .jp-extra-page-divider::before,
    html.jp-site-dark-active .jp-extra-page-divider::after { background-color:#3a3d43 !important; }
    html.jp-site-dark-active #jp-multi-page-bar { background-color:#2b2d31 !important; color:#e8e8e8 !important; border-color:#3a3d43 !important; }
    html.jp-site-dark-active #jp-multi-page-bar .jp-mp-load-btn { background-color:#2c94e8 !important; color:#ffffff !important; }
    html.jp-site-dark-active #jp-multi-page-bar .jp-mp-load-btn:hover { background-color:#4299dc !important; }
  `;

  function ensureSiteDarkThemeStyle() {
    if (document.getElementById(SITE_DARK_STYLE_ID)) return;
    const style = document.createElement('style');
    style.id = SITE_DARK_STYLE_ID;
    style.textContent = SITE_DARK_THEME_CSS;
    (document.head || document.documentElement).appendChild(style);
  }

  // Se o espelho síncrono já indicou modo escuro em document_start (ou é a
  // primeira visita com padrão ligado), injeta a folha de estilo completa
  // imediatamente (antes mesmo do DOMContentLoaded).
  if (readSyncDarkMode() !== false) {
    ensureSiteDarkThemeStyle();
    document.documentElement.classList.add(SITE_DARK_HTML_CLASS);
  }

  function tagNativeTablesForDark() {
    document.querySelectorAll('table:not(.jp-plus-queue-table)').forEach(table => {
      table.classList.add('jp-plus-dark-native-table');
    });
  }

  function applySiteDarkMode(isOn, animate = false) {
    ensureSiteDarkThemeStyle();
    if (animate) {
      if (themeTransitionTimer) clearTimeout(themeTransitionTimer);
      document.documentElement.classList.add(SITE_THEME_TRANSITION_CLASS);
      void document.documentElement.offsetWidth;
      themeTransitionTimer = setTimeout(() => {
        document.documentElement.classList.remove(SITE_THEME_TRANSITION_CLASS);
        themeTransitionTimer = null;
      }, 360);
    }
    if (isOn) {
      tagNativeTablesForDark();
    }
    document.documentElement.classList.toggle(SITE_DARK_HTML_CLASS, isOn);
    document.documentElement.classList.toggle('jp-on-profile', location.pathname.startsWith('/photographer'));
    repaintLikeIcons();
  }
  // =======================================================================
  // Painel principal
  // ---------------------------------------------------------------------
  let panelEl = null;
  let settingsMenuEl = null;
  let settingsPanelEl = null;
  let launcherHostEl = null;
  let mobileHostEl = null;
  let fabModeActive = false;
  let currentSettings = {
    siteDarkMode: true,
    queueEstimatorEnabled: true,
    multiPageEnabled: false,
    photosPerPage: 104,
    quickPreviewEnabled: true,
    hideEmailHeader: true,
    language: readSyncLanguage()
  };
  const JP_RELEASE_INFO_KEY = 'jpLatestReleaseInfo';
  const JP_RELEASE_NOTICE_KEY = 'jpReleaseNoticeShownVersion';
  const JP_RELEASE_SNOOZE_KEY = 'jpReleaseSnoozeUntilMs';
  const JP_RELEASE_CHECK_META_KEY = 'jpReleaseCheckMeta';
  const JP_RELEASE_SNOOZE_MS = 24 * 60 * 60 * 1000;
  let currentUpdateRelease = null;
  let currentUpdateNoticeShownVersion = '';
  let currentUpdateSnoozeUntilMs = 0;
  let currentUpdateLastCheckedMs = 0;
  let updateNoticeTimer = null;
  let syncSettingsUpdateStatus = null;

  function parseUpdateVersion(value) {
    const match = String(value || '').trim().replace(/^v/i, '').match(/^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/);
    if (!match) return null;
    const suffix = match[4] || '';
    const revMatch = suffix.match(/^r(\d+)$/i);
    return {
      parts: [+match[1], +match[2], +match[3]],
      postRevision: revMatch ? Number(revMatch[1]) : 0,
      prerelease: (!revMatch && suffix) ? suffix.split('.') : []
    };
  }

  function compareUpdateVersions(left, right) {
    const a = parseUpdateVersion(left);
    const b = parseUpdateVersion(right);
    if (!a || !b) return null;
    for (let i = 0; i < 3; i++) if (a.parts[i] !== b.parts[i]) return a.parts[i] > b.parts[i] ? 1 : -1;
    if (a.prerelease.length && !b.prerelease.length) return -1;
    if (!a.prerelease.length && b.prerelease.length) return 1;
    if (a.prerelease.length && b.prerelease.length) {
      for (let i = 0; i < Math.max(a.prerelease.length, b.prerelease.length); i++) {
        if (a.prerelease[i] === undefined) return -1;
        if (b.prerelease[i] === undefined) return 1;
        if (a.prerelease[i] === b.prerelease[i]) continue;
        const aNumeric = /^\d+$/.test(a.prerelease[i]);
        const bNumeric = /^\d+$/.test(b.prerelease[i]);
        if (aNumeric && bNumeric) return Number(a.prerelease[i]) > Number(b.prerelease[i]) ? 1 : -1;
        if (aNumeric !== bNumeric) return aNumeric ? -1 : 1;
        return a.prerelease[i] > b.prerelease[i] ? 1 : -1;
      }
    }
    if (a.postRevision !== b.postRevision) return a.postRevision > b.postRevision ? 1 : -1;
    return 0;
  }

  function getInstalledExtensionVersion() {
    try { return JP_WEBEXT?.runtime?.getManifest?.().version || ''; }
    catch (_) { return ''; }
  }

  function isUpdateAvailable(release) {
    const tag = release?.tagName || release?.tag_name || '';
    const installed = getInstalledExtensionVersion();
    return Boolean(tag && installed && compareUpdateVersions(tag, installed) > 0);
  }

  function safeReleaseUrl(release) {
    const fallback = 'https://github.com/samuelffer/jetphotosplus/releases/latest';
    try {
      const candidate = new URL(release?.zipUrl || release?.htmlUrl || fallback);
      return candidate.protocol === 'https:' && candidate.hostname === 'github.com' ? candidate.href : fallback;
    } catch (_) { return fallback; }
  }

  function closeUpdateNotice() {
    if (updateNoticeTimer) { clearTimeout(updateNoticeTimer); updateNoticeTimer = null; }
    const notice = document.getElementById('jp-update-notice');
    if (notice) {
      notice.classList.add('jp-update-notice--closing');
      setTimeout(() => notice.remove(), 190);
    }
  }

  function formatBytesShort(bytes) {
    const n = Number(bytes || 0);
    if (!Number.isFinite(n) || n <= 0) return '';
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
    return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  }

  function formatRelativeCheckTime(ms) {
    const ts = Number(ms || 0);
    if (!ts) return t('updateNeverChecked');
    const diffMin = Math.max(0, Math.round((Date.now() - ts) / 60000));
    if (diffMin < 1) return t('updateLastChecked', t('updateTimeJustNow'));
    if (diffMin < 60) return t('updateLastChecked', t('updateTimeMinsAgo', diffMin));
    const diffHr = Math.round(diffMin / 60);
    if (diffHr < 24) return t('updateLastChecked', t('updateTimeHoursAgo', diffHr));
    return t('updateLastChecked', t('updateTimeDaysAgo', Math.round(diffHr / 24)));
  }

  function snoozeUpdateNotice() {
    currentUpdateSnoozeUntilMs = Date.now() + JP_RELEASE_SNOOZE_MS;
    void setExtensionStorage({ [JP_RELEASE_SNOOZE_KEY]: currentUpdateSnoozeUntilMs });
    closeUpdateNotice();
  }

  function skipUpdateVersion(version) {
    if (version) {
      currentUpdateNoticeShownVersion = version;
      void setExtensionStorage({ [JP_RELEASE_NOTICE_KEY]: version });
    }
    closeUpdateNotice();
  }

  function showUpdateNotice(release) {
    if (!document.body) return;
    document.getElementById('jp-update-notice')?.remove();
    if (updateNoticeTimer) { clearTimeout(updateNoticeTimer); updateNoticeTimer = null; }

    const rawTag = String(release?.tagName || release?.tag_name || '').trim();
    const nextTag = rawTag ? (rawTag.startsWith('v') ? rawTag : `v${rawTag}`) : 'new';
    const installed = getInstalledExtensionVersion();
    const hasZipAsset = Boolean(release?.zipUrl);
    const notes = Array.isArray(release?.notes) ? release.notes.filter(Boolean) : [];
    const sizeText = formatBytesShort(release?.zipSize);

    const notice = document.createElement('section');
    notice.id = 'jp-update-notice';
    notice.setAttribute('role', 'dialog');
    notice.setAttribute('aria-label', t('releaseUpdateAvailable', nextTag));

    const header = document.createElement('div');
    header.className = 'jp-update-notice-header';

    const heading = document.createElement('div');
    heading.className = 'jp-update-notice-heading';

    const titleRow = document.createElement('div');
    titleRow.className = 'jp-update-notice-title-row';
    const titleEl = document.createElement('strong');
    titleEl.className = 'jp-update-notice-title';
    titleEl.textContent = t('releaseUpdateAvailable', nextTag);
    const versionPill = document.createElement('span');
    versionPill.className = 'jp-update-version-pill';
    if (installed) {
      const fromSpan = document.createElement('span');
      fromSpan.textContent = `v${installed}`;
      const arrowLight = document.createElement('img');
      arrowLight.className = 'jp-ver-arrow jp-icon-light';
      arrowLight.src = getExtensionURL('icons/arrow-right-blue.png');
      arrowLight.alt = '';
      const arrowDark = document.createElement('img');
      arrowDark.className = 'jp-ver-arrow jp-icon-dark';
      arrowDark.src = getExtensionURL('icons/arrow-right-light.png');
      arrowDark.alt = '';
      const toSpan = document.createElement('span');
      toSpan.textContent = nextTag;
      versionPill.append(fromSpan, arrowLight, arrowDark, toSpan);
    } else {
      versionPill.textContent = nextTag;
    }
    titleRow.append(titleEl, versionPill);

    const metaEl = document.createElement('div');
    metaEl.className = 'jp-update-notice-meta';
    const metaParts = [hasZipAsset ? t('releaseUpdateBodyDirect') : t('releaseUpdateBodyPage')];
    if (hasZipAsset && sizeText) metaParts.push(`ZIP · ${sizeText}`);
    metaEl.textContent = metaParts.join(' ');

    heading.append(titleRow, metaEl);

    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'jp-update-notice-close';
    close.setAttribute('aria-label', t('close'));
    close.innerHTML = `<img class="jp-icon-light" src="${getExtensionURL('icons/close-dark.png')}" alt=""><img class="jp-icon-dark" src="${getExtensionURL('icons/close-light.png')}" alt="">`;
    close.addEventListener('click', () => snoozeUpdateNotice());

    header.append(heading, close);
    notice.appendChild(header);

    if (notes.length > 0) {
      const notesBox = document.createElement('div');
      notesBox.className = 'jp-update-notes-box';
      const notesLabel = document.createElement('div');
      notesLabel.className = 'jp-update-notes-label';
      notesLabel.textContent = t('updateWhatsNew');
      const ul = document.createElement('ul');
      ul.className = 'jp-update-notes-list';
      notes.slice(0, 4).forEach(line => {
        const li = document.createElement('li');
        li.textContent = line;
        ul.appendChild(li);
      });
      notesBox.append(notesLabel, ul);
      notice.appendChild(notesBox);
    }

    if (hasZipAsset) {
      const details = document.createElement('details');
      details.className = 'jp-update-install-help';
      const summary = document.createElement('summary');
      const summaryLabel = document.createElement('span');
      summaryLabel.textContent = t('updateHowToInstall');
      const summaryChevron = document.createElement('img');
      summaryChevron.className = 'jp-install-chevron';
      summaryChevron.src = getExtensionURL('icons/chevron-down.png');
      summaryChevron.alt = '';
      summary.append(summaryLabel, summaryChevron);
      const ol = document.createElement('ol');
      ol.className = 'jp-update-install-steps';
      const steps = t('updateHowToSteps');
      (Array.isArray(steps) ? steps : []).forEach(step => {
        const li = document.createElement('li');
        li.textContent = step;
        ol.appendChild(li);
      });
      details.append(summary, ol);
      notice.appendChild(details);
    }

    const actions = document.createElement('div');
    actions.className = 'jp-update-notice-actions';

    const leftActions = document.createElement('div');
    leftActions.className = 'jp-update-actions-left';

    const laterBtn = document.createElement('button');
    laterBtn.type = 'button';
    laterBtn.className = 'jp-update-btn-ghost';
    laterBtn.textContent = t('updateRemindLater');
    laterBtn.addEventListener('click', () => snoozeUpdateNotice());

    const skipBtn = document.createElement('button');
    skipBtn.type = 'button';
    skipBtn.className = 'jp-update-btn-ghost';
    skipBtn.textContent = t('updateSkipVersion');
    skipBtn.addEventListener('click', () => skipUpdateVersion(rawTag));

    leftActions.append(laterBtn, skipBtn);

    const rightActions = document.createElement('div');
    rightActions.className = 'jp-update-actions-right';

    if (hasZipAsset && release?.htmlUrl) {
      const notesLink = document.createElement('a');
      notesLink.className = 'jp-update-btn-secondary';
      notesLink.href = safeReleaseUrl({ htmlUrl: release.htmlUrl });
      notesLink.target = '_blank';
      notesLink.rel = 'noopener noreferrer';
      notesLink.textContent = t('viewReleasePage');
      rightActions.appendChild(notesLink);
    }
    const download = document.createElement('a');
    download.className = 'jp-update-notice-download';
    download.href = safeReleaseUrl(release);
    download.target = '_blank';
    download.rel = 'noopener noreferrer';
    download.textContent = hasZipAsset ? t('downloadUpdate') : t('viewReleasePage');
    download.addEventListener('click', () => setTimeout(() => snoozeUpdateNotice(), 500));
    rightActions.appendChild(download);

    actions.append(leftActions, rightActions);
    notice.appendChild(actions);
    document.body.appendChild(notice);
  }

  function createUpdateIndicator() {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'jp-plus-update-indicator';
    button.hidden = true;
    button.innerHTML = '<span class="jp-plus-update-dot" aria-hidden="true"></span>';
    button.addEventListener('click', event => {
      event.preventDefault();
      event.stopPropagation();
      if (currentUpdateRelease) showUpdateNotice(currentUpdateRelease);
    });
    return button;
  }

  function renderUpdateIndicator() {
    const show = isUpdateAvailable(currentUpdateRelease);
    const rawVersion = currentUpdateRelease?.tagName || currentUpdateRelease?.tag_name || '';
    const cleanVer = rawVersion ? (rawVersion.startsWith('v') ? rawVersion : `v${rawVersion}`) : '';
    document.querySelectorAll('.jp-plus-update-indicator').forEach(button => {
      button.hidden = !show;
      const label = cleanVer ? `${t('releaseUpdateAvailable', cleanVer)} (${cleanVer})` : t('releaseUpdateAvailable', '');
      button.setAttribute('aria-label', label);
      button.title = label;
    });
    document.querySelectorAll('.jp-submenu-update-item').forEach(item => {
      item.hidden = !show;
      item.textContent = cleanVer ? `${t('releaseUpdateAvailable', cleanVer)} · ${cleanVer}` : t('releaseUpdateAvailable', '');
    });
    if (typeof syncSettingsUpdateStatus === 'function') syncSettingsUpdateStatus();
  }

  function refreshReleaseUpdateUI(announce = true) {
    renderUpdateIndicator();
    if (!announce || !launcherHostEl || !isUpdateAvailable(currentUpdateRelease)) return;
    const version = currentUpdateRelease.tagName || currentUpdateRelease.tag_name;
    if (!version || currentUpdateNoticeShownVersion === version) return;
    if (Date.now() < Number(currentUpdateSnoozeUntilMs || 0)) return;
    showUpdateNotice(currentUpdateRelease);
  }

  function handleReleaseStorageChange(changes, areaName) {
    if (areaName !== 'local') return;
    if (Object.prototype.hasOwnProperty.call(changes || {}, JP_RELEASE_NOTICE_KEY)) {
      currentUpdateNoticeShownVersion = String(changes[JP_RELEASE_NOTICE_KEY].newValue || '');
    }
    if (Object.prototype.hasOwnProperty.call(changes || {}, JP_RELEASE_SNOOZE_KEY)) {
      currentUpdateSnoozeUntilMs = Number(changes[JP_RELEASE_SNOOZE_KEY].newValue || 0);
    }
    if (Object.prototype.hasOwnProperty.call(changes || {}, JP_RELEASE_CHECK_META_KEY)) {
      const m = changes[JP_RELEASE_CHECK_META_KEY].newValue || {};
      currentUpdateLastCheckedMs = Number(m.lastSuccessfulCheckAtMs || m.lastAttemptAtMs || 0);
      if (typeof syncSettingsUpdateStatus === 'function') syncSettingsUpdateStatus();
    }
    if (Object.prototype.hasOwnProperty.call(changes || {}, JP_RELEASE_INFO_KEY)) {
      currentUpdateRelease = changes[JP_RELEASE_INFO_KEY].newValue || null;
      refreshReleaseUpdateUI(true);
    }
  }
  try { JP_WEBEXT?.storage?.onChanged?.addListener?.(handleReleaseStorageChange); } catch (_) {}

  function buildToggleSwitch(initialOn, onChange) {
    const wrapper = document.createElement('button');
    wrapper.type = 'button';
    wrapper.className = 'jp-toggle-switch';
    wrapper.setAttribute('role', 'switch');
    wrapper.setAttribute('aria-checked', String(initialOn));

    const thumb = document.createElement('span');
    thumb.className = 'jp-toggle-thumb';
    wrapper.appendChild(thumb);

    let isOn = initialOn;
    wrapper.addEventListener('click', (event) => {
      event.stopPropagation();
      isOn = !isOn;
      wrapper.setAttribute('aria-checked', String(isOn));
      onChange(isOn);
    });

    return wrapper;
  }

  function applyLanguageToLiveUI() {
    if (settingsPanelEl) {
      settingsPanelEl.setAttribute('aria-label', t('settings'));
      const sub = settingsPanelEl.querySelector('.jp-settings-title-sub');
      if (sub) sub.textContent = t('settings');
      const closeBtn = settingsPanelEl.querySelector('.jp-settings-close');
      if (closeBtn) closeBtn.setAttribute('aria-label', t('close'));
      const body = settingsPanelEl.querySelector('.jp-settings-body');
      if (body) {
        const scrollTop = body.scrollTop;
        body.innerHTML = '';
        body.appendChild(buildSettingsMenu());
        settingsMenuEl = body.firstElementChild;
        body.scrollTop = scrollTop;
      }
    }

    const submenuLinks = [
      ['#jp-plus-releases-link', 'viewReleases'],
      ['#jp-plus-mobile-releases-link', 'viewReleases'],
      ['#jp-plus-issues-link', 'reportIssue'],
      ['#jp-plus-mobile-issues-link', 'reportIssue'],
      ['#jp-plus-about-link', 'aboutJetPhotosPlus'],
      ['#jp-plus-mobile-about-link', 'aboutJetPhotosPlus'],
      ['#jp-plus-settings-link', 'settings'],
      ['#jp-plus-mobile-settings-link', 'settings']
    ];
    submenuLinks.forEach(([selector, key]) => {
      const el = document.querySelector(selector);
      if (el) el.textContent = t(key);
    });
    ['#jp-plus-donate-link', '#jp-plus-mobile-donate-link'].forEach(selector => {
      const el = document.querySelector(selector);
      if (!el) return;
      const img = el.querySelector('img');
      el.textContent = '';
      if (img) el.appendChild(img);
      el.appendChild(document.createTextNode(t('donate')));
    });
    const mobileFab = document.getElementById('jp-plus-mobile-fab');
    if (mobileFab) mobileFab.setAttribute('aria-label', t('settings'));

    renderUpdateIndicator();
    if (typeof syncSettingsUpdateStatus === 'function') syncSettingsUpdateStatus();
    if (document.getElementById('jp-like-widget-bubble')) {
      updateBubble(lastBubbleMissing);
    }

    const btt = document.getElementById('jp-back-to-top-btn');
    if (btt) {
      btt.title = t('backToTop');
      btt.setAttribute('aria-label', t('backToTop'));
    }

    const qpOverlay = document.getElementById('jp-quick-preview-overlay');
    if (qpOverlay) {
      qpOverlay.querySelector('#jp-quick-preview-close')?.setAttribute('aria-label', t('close'));
      const prevBtn = qpOverlay.querySelector('#jp-quick-preview-prev');
      if (prevBtn) { prevBtn.setAttribute('aria-label', t('quickPreviewPrev')); prevBtn.title = t('quickPreviewPrev'); }
      const nextBtn = qpOverlay.querySelector('#jp-quick-preview-next');
      if (nextBtn) { nextBtn.setAttribute('aria-label', t('quickPreviewNext')); nextBtn.title = t('quickPreviewNext'); }
      const openLink = qpOverlay.querySelector('#jp-quick-preview-open');
      if (openLink) openLink.textContent = t('openPhotoPage');
      syncQuickPreviewLikeButton();
    }
    document.querySelectorAll('.jp-quick-preview-trigger').forEach(btn => {
      btn.title = `${t('quickPreviewBtn')} (Shift+Click)`;
      btn.setAttribute('aria-label', t('quickPreviewBtn'));
    });

    syncHeaderDisplayName();
    updatePagingHighlights();
    if (isQueuePage() && currentSettings.queueEstimatorEnabled) {
      scheduleQueueRefresh();
    }
  }

  function buildSettingsMenu() {
    const menu = document.createElement('div');
    menu.id = 'jp-like-settings-menu';

    const inner = document.createElement('div');
    inner.style.cssText = 'display:flex; flex-direction:column; gap:18px;';

    const makeSection = (titleText) => {
      const wrap = document.createElement('div');
      const label = document.createElement('div');
      label.className = 'jp-settings-section-label';
      label.textContent = titleText;
      const card = document.createElement('div');
      card.className = 'jp-settings-card';
      wrap.append(label, card);
      inner.appendChild(wrap);
      return card;
    };

    const makeLabelBlock = (titleText, descText) => {
      const el = document.createElement('div');
      el.style.cssText = 'min-width:0; flex:1 1 auto; overflow-wrap:anywhere; word-break:normal;';
      const hasBeta = /\(beta\)/i.test(titleText);
      const cleanTitle = titleText.replace(/\s*\(beta\)\s*/gi, '').trim();
      const badgeHtml = hasBeta ? '<span class="jp-beta-badge">BETA</span>' : '';
      el.innerHTML = `<span class="jp-settings-row-title"><span>${cleanTitle}</span>${badgeHtml}</span><span class="jp-settings-row-desc">${descText}</span>`;
      return el;
    };

    const mkBtn = (label) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'jp-settings-btn';
      b.textContent = label;
      return b;
    };

    // --- Section 0: Language (first option) ---
    const languageCard = makeSection(t('languageSection'));
    const languageRow = document.createElement('div');
    languageRow.className = 'jp-settings-item';
    const languageLabel = makeLabelBlock(t('languageLabel'), t('languageHelp'));
    const languageSelect = document.createElement('select');
    languageSelect.id = 'jp-language-select';
    [
      ['en', t('languageOptionEn')],
      ['pt', t('languageOptionPt')]
    ].forEach(([code, labelText]) => {
      const opt = document.createElement('option');
      opt.value = code;
      opt.textContent = labelText;
      languageSelect.appendChild(opt);
    });
    languageSelect.value = normalizeLanguage(currentSettings.language);
    languageSelect.addEventListener('change', () => {
      const nextLang = normalizeLanguage(languageSelect.value);
      currentSettings.language = nextLang;
      setLanguage(nextLang);
      applyLanguageToLiveUI();
    });
    languageRow.append(languageLabel, languageSelect);
    languageCard.append(languageRow);

    // --- Section 1: Photo Listings (Multi-Page Loader) ---
    const listingsCard = makeSection(t('multiPageSection'));

    const multiPageRow = document.createElement('div');
    multiPageRow.className = 'jp-settings-row';
    const multiPageLabel = makeLabelBlock(t('multiPageLoader'), t('multiPageLoaderHelp'));

    const perPageRow = document.createElement('div');
    perPageRow.className = 'jp-settings-item';
    const perPageLabel = makeLabelBlock(t('photosPerPage'), t('photosPerPageHelp'));

    const perPageSelect = document.createElement('select');
    perPageSelect.id = 'jp-photos-per-page-select';
    VALID_PHOTOS_PER_PAGE.forEach(count => {
      const opt = document.createElement('option');
      opt.value = String(count);
      opt.textContent = t('photosPerPageOption', count, Math.round(count / 52));
      perPageSelect.appendChild(opt);
    });
    perPageSelect.value = String(normalizePhotosPerPage(currentSettings.photosPerPage));

    const syncPerPageRowState = (enabled) => {
      perPageRow.style.opacity = enabled ? '1' : '.48';
      perPageSelect.disabled = !enabled;
    };
    syncPerPageRowState(currentSettings.multiPageEnabled);

    const multiPageToggle = buildToggleSwitch(currentSettings.multiPageEnabled, (isOn) => {
      currentSettings.multiPageEnabled = isOn;
      setMultiPageEnabled(isOn);
      syncPerPageRowState(isOn);
      syncMultiPageLoader();
    });
    multiPageRow.addEventListener('click', () => multiPageToggle.click());

    perPageSelect.addEventListener('change', () => {
      const nextCount = normalizePhotosPerPage(perPageSelect.value);
      currentSettings.photosPerPage = nextCount;
      setPhotosPerPage(nextCount);
      syncMultiPageLoader();
    });

    const quickPreviewRow = document.createElement('div');
    quickPreviewRow.className = 'jp-settings-row';
    const quickPreviewLabel = makeLabelBlock(t('quickPreview'), t('quickPreviewHelp'));
    const quickPreviewToggle = buildToggleSwitch(currentSettings.quickPreviewEnabled, (isOn) => {
      currentSettings.quickPreviewEnabled = isOn;
      setQuickPreviewEnabled(isOn);
      syncQuickPreviewButtons();
    });
    quickPreviewRow.addEventListener('click', () => quickPreviewToggle.click());
    quickPreviewRow.append(quickPreviewLabel, quickPreviewToggle);

    multiPageRow.append(multiPageLabel, multiPageToggle);
    perPageRow.append(perPageLabel, perPageSelect);
    listingsCard.append(multiPageRow, perPageRow, quickPreviewRow);

    // --- Section 2: Appearance & Tools ---
    const appearanceCard = makeSection(t('appearanceSection'));

    const siteDarkRow = document.createElement('div');
    siteDarkRow.className = 'jp-settings-row';
    const siteDarkLabel = makeLabelBlock(t('siteDarkMode'), t('siteDarkModeHelp'));
    const siteDarkToggle = buildToggleSwitch(currentSettings.siteDarkMode, (isOn) => {
      currentSettings.siteDarkMode = isOn;
      setSiteDarkMode(isOn);
      applySiteDarkMode(isOn, true);
      if (panelEl) panelEl.classList.toggle('jp-dark', isOn);
      if (settingsPanelEl) settingsPanelEl.classList.toggle('jp-dark', isOn);
      document.getElementById('jp-plus-mobile-submenu')?.classList.toggle('jp-dark', isOn);
      if (mobileHostEl) mobileHostEl.classList.toggle('jp-dark', isOn);
    });
    siteDarkRow.addEventListener('click', () => siteDarkToggle.click());
    siteDarkRow.append(siteDarkLabel, siteDarkToggle);

    const hideEmailRow = document.createElement('div');
    hideEmailRow.className = 'jp-settings-row';
    const hideEmailLabel = makeLabelBlock(t('hideEmailHeader'), t('hideEmailHeaderHelp'));
    const hideEmailToggle = buildToggleSwitch(currentSettings.hideEmailHeader, (isOn) => {
      currentSettings.hideEmailHeader = isOn;
      setHideEmailHeader(isOn);
      syncHeaderDisplayName();
    });
    hideEmailRow.addEventListener('click', () => hideEmailToggle.click());
    hideEmailRow.append(hideEmailLabel, hideEmailToggle);

    const queueEstRow = document.createElement('div');
    queueEstRow.className = 'jp-settings-row';
    const queueEstLabel = makeLabelBlock(t('queueEstimator'), t('queueEstimatorHelp'));
    const queueEstToggle = buildToggleSwitch(currentSettings.queueEstimatorEnabled, (isOn) => {
      currentSettings.queueEstimatorEnabled = isOn;
      setQueueEstimatorEnabled(isOn);
      if (isQueuePage()) {
        if (isOn) {
          initQueueEstimator();
        } else {
          if (queueObserver) { queueObserver.disconnect(); queueObserver = null; }
          document.getElementById('jp-site-queue-tracker')?.remove();
          document.querySelectorAll('.jp-queue-eta-badge').forEach(el => el.remove());
        }
      }
    });
    queueEstRow.addEventListener('click', () => queueEstToggle.click());
    queueEstRow.append(queueEstLabel, queueEstToggle);

    appearanceCard.append(siteDarkRow, hideEmailRow, queueEstRow);

    // --- Section 3: Queue History ---
    const historyCard = makeSection(t('historyData'));
    const historyCol = document.createElement('div');
    historyCol.className = 'jp-settings-item-col';

    const historyHelp = document.createElement('div');
    historyHelp.className = 'jp-settings-row-desc';
    historyHelp.style.marginTop = '0';
    historyHelp.textContent = t('historyDataHelp');

    const historyActions = document.createElement('div');
    historyActions.style.cssText = 'display:flex; flex-wrap:wrap; gap:8px; align-items:center;';

    const exportBtn = mkBtn(t('exportHistory'));
    const importBtn = mkBtn(t('importHistory'));
    const importInput = document.createElement('input');
    importInput.type = 'file';
    importInput.accept = 'application/json,.json';
    importInput.hidden = true;
    const historyMsg = document.createElement('div');
    historyMsg.style.cssText = 'font-family:inherit; font-size:12px; color:#2c94e8; min-height:1em; display:none;';

    exportBtn.addEventListener('click', async () => {
      const stats = await loadQueueDailyStats();
      const blob = new Blob([JSON.stringify({
        format: 'JetPhotos+', type: 'queue-history', version: 2,
        exportedAt: new Date().toISOString(), history: stats
      }, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `jetphotos-plus-history-${new Date().toISOString().slice(0, 10)}.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 500);
      historyMsg.style.display = 'block';
      historyMsg.textContent = t('historyExported');
    });

    importBtn.addEventListener('click', () => importInput.click());
    importInput.addEventListener('change', async (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      try {
        const payload = JSON.parse(await file.text());
        const imported = payload?.history;
        if (!imported || typeof imported !== 'object') throw new Error('invalid');
        const current = await loadQueueDailyStats();
        const merged = { ...current };
        const keys = Object.keys(imported).filter(k => k !== '__meta' && /^\d{4}-\d{2}-\d{2}$/.test(k));
        for (const key of keys) merged[key] = imported[key];
        if (imported.__meta) {
          const currentAt = Number(current.__meta?.lastObservedAtMs || 0);
          const importedAt = Number(imported.__meta?.lastObservedAtMs || 0);
          merged.__meta = importedAt > currentAt
            ? { ...(current.__meta || {}), ...imported.__meta }
            : (current.__meta || imported.__meta);
        }
        const trimmedKeys = Object.keys(merged).filter(k => k !== '__meta' && /^\d{4}-\d{2}-\d{2}$/.test(k)).sort();
        for (const oldKey of trimmedKeys.slice(0, Math.max(0, trimmedKeys.length - 60))) delete merged[oldKey];
        await setExtensionStorage({ [STORAGE_KEY_QUEUE_DAILY_STATS]: merged });
        void sendExtensionMessage({ type: 'jp-refresh-badge' });
        if (isQueuePage() && currentSettings.queueEstimatorEnabled) scheduleQueueRefresh();
        historyMsg.style.display = 'block';
        historyMsg.textContent = t('historyImported', keys.length);
      } catch (_) {
        historyMsg.style.display = 'block';
        historyMsg.textContent = t('historyImportFail');
      }
      e.target.value = '';
    });

    historyActions.append(exportBtn, importBtn, importInput);
    historyCol.append(historyHelp, historyActions, historyMsg);
    historyCard.appendChild(historyCol);

    // --- Section 4: Updates ---
    const updatesCard = makeSection(t('updatesSection'));

    const updateStatusRow = document.createElement('div');
    updateStatusRow.className = 'jp-settings-item';
    updateStatusRow.style.flexWrap = 'wrap';

    const updateStatusText = document.createElement('div');
    updateStatusText.style.cssText = 'min-width:0; flex:1 1 180px;';
    const updateVersionTitle = document.createElement('span');
    updateVersionTitle.className = 'jp-settings-row-title';
    const installedVer = getInstalledExtensionVersion() || '2.1.1';
    const versionLabelSpan = document.createElement('span');
    versionLabelSpan.textContent = `JetPhotos+ v${installedVer}`;
    const statusPill = document.createElement('span');
    statusPill.id = 'jp-settings-update-pill';
    statusPill.className = 'jp-status-pill jp-status-pill--ok';
    updateVersionTitle.append(versionLabelSpan, statusPill);

    const updateMetaDesc = document.createElement('span');
    updateMetaDesc.id = 'jp-settings-update-meta';
    updateMetaDesc.className = 'jp-settings-row-desc';
    updateStatusText.append(updateVersionTitle, updateMetaDesc);

    const updateBtnsWrap = document.createElement('div');
    updateBtnsWrap.style.cssText = 'display:flex; align-items:center; gap:8px; flex-wrap:wrap;';

    const viewUpdateBtn = mkBtn(t('updateViewDetails'));
    viewUpdateBtn.id = 'jp-settings-view-update-btn';
    viewUpdateBtn.style.display = 'none';
    viewUpdateBtn.style.background = '#0381FE';
    viewUpdateBtn.style.color = '#FFFFFF';
    viewUpdateBtn.addEventListener('click', () => {
      if (currentUpdateRelease) {
        setSettingsOpen(false);
        showUpdateNotice(currentUpdateRelease);
      }
    });

    const checkNowBtn = mkBtn(t('updateCheckNow'));
    checkNowBtn.addEventListener('click', async () => {
      checkNowBtn.disabled = true;
      checkNowBtn.textContent = t('updateChecking');
      const res = await sendExtensionMessage({ type: 'jp-check-update-now' });
      checkNowBtn.disabled = false;
      checkNowBtn.textContent = t('updateCheckNow');
      if (!res || !res.ok) {
        updateMetaDesc.textContent = t('updateCheckFailed');
        return;
      }
      currentUpdateRelease = res.release || null;
      currentUpdateLastCheckedMs = Number(res.checkedAtMs || Date.now());
      renderUpdateIndicator();
      if (isUpdateAvailable(currentUpdateRelease)) {
        setSettingsOpen(false);
        showUpdateNotice(currentUpdateRelease);
      }
    });

    updateBtnsWrap.append(viewUpdateBtn, checkNowBtn);
    updateStatusRow.append(updateStatusText, updateBtnsWrap);

    syncSettingsUpdateStatus = () => {
      const avail = isUpdateAvailable(currentUpdateRelease);
      const pill = document.getElementById('jp-settings-update-pill');
      const meta = document.getElementById('jp-settings-update-meta');
      const viewBtn = document.getElementById('jp-settings-view-update-btn');
      if (pill) {
        if (avail) {
          const tag = currentUpdateRelease.tagName || currentUpdateRelease.tag_name || '';
          pill.className = 'jp-status-pill jp-status-pill--new';
          pill.textContent = t('updateAvailableShort', tag.startsWith('v') ? tag : `v${tag}`);
        } else {
          pill.className = 'jp-status-pill jp-status-pill--ok';
          pill.textContent = t('updateUpToDate');
        }
      }
      if (meta) meta.textContent = formatRelativeCheckTime(currentUpdateLastCheckedMs);
      if (viewBtn) viewBtn.style.display = avail ? '' : 'none';
    };

    updatesCard.append(updateStatusRow);
    setTimeout(() => { if (typeof syncSettingsUpdateStatus === 'function') syncSettingsUpdateStatus(); }, 0);

    menu.appendChild(inner);
    return menu;
  }

  function findHeaderIntegrationTarget() {
    // O JetPhotos mantém a área da conta em uma navegação separada.
    // Inserimos o JetPhotos+ na MESMA lista do usuário, imediatamente após
    // o item do e-mail/nome. Assim ele herda a geometria do header e o
    // submenu pode se comportar como os dropdowns nativos do site.
    const accountNav = document.querySelector(
      '#nav-logged-in, nav[id*="logged-in"], [id*="nav-logged-in"]'
    );
    if (!accountNav) return null;

    const usernameList = accountNav.querySelector(
      'ul.nav-desktop__list--username, ul[class*="list--username"], ul'
    );
    if (usernameList) {
      const accountItem = usernameList.querySelector(
        'li.nav-desktop__item--menu, li[class*="item--menu"], li'
      );
      if (accountItem) {
        const reference = accountItem.querySelector('a, span') || accountItem;
        return {
          container: usernameList,
          after: accountItem,
          reference,
          mode: 'account-list'
        };
      }
    }

    const parent = accountNav.parentElement;
    if (parent) {
      return {
        container: parent,
        after: accountNav,
        reference: accountNav.querySelector('a, span, li') || accountNav,
        mode: 'after-account-nav'
      };
    }

    return null;
  }

  function styleLauncherFromReference(launcher, host, reference, container) {
    const ref = reference && reference.nodeType === 1 ? reference : container;
    const rs = getComputedStyle(ref);
    const cs = getComputedStyle(container);

    launcher.style.fontFamily = rs.fontFamily || cs.fontFamily;
    launcher.style.fontSize = rs.fontSize || cs.fontSize;
    launcher.style.fontWeight = rs.fontWeight || cs.fontWeight;
    launcher.style.letterSpacing = rs.letterSpacing || cs.letterSpacing;
    launcher.style.lineHeight = rs.lineHeight || 'normal';
    launcher.style.color = rs.color || cs.color;
    launcher.style.height = rs.height && rs.height !== 'auto'
      ? rs.height
      : (cs.height !== 'auto' ? cs.height : '60px');
    launcher.style.paddingTop = rs.paddingTop;
    launcher.style.paddingBottom = rs.paddingBottom;
    launcher.style.paddingLeft = '10px';
    launcher.style.paddingRight = '10px';
    launcher.style.backgroundColor = 'transparent';
    launcher.style.border = '0';
    launcher.style.margin = '0';
    host.style.height = launcher.style.height;
    host.style.lineHeight = launcher.style.lineHeight;
  }

  // Constrói o menu de configs uma vez só, onde quer que o painel esteja.
  function ensureSettingsMenu() {
    if (!settingsMenuEl && settingsPanelEl) {
      const body = settingsPanelEl.querySelector('.jp-settings-body');
      if (body) {
        body.appendChild(buildSettingsMenu());
        settingsMenuEl = body.firstElementChild;
      }
    }
  }

  function updateBackdrop() {
    const backdrop = document.getElementById('jp-plus-backdrop');
    if (!backdrop) return;
    const settingsOpen = settingsPanelEl?.classList.contains('jp-settings-open');
    const menuOpen = mobileHostEl?.classList.contains('jp-mobile-menu-open');
    const open = !settingsOpen && menuOpen;
    backdrop.classList.toggle('jp-backdrop-show', !!open);
  }

  function setSettingsOpen(open) {
    const modalBackdrop = document.getElementById('jp-settings-backdrop');
    if (settingsPanelEl) {
      settingsPanelEl.classList.toggle('jp-settings-open', !!open);
      settingsPanelEl.setAttribute('aria-hidden', String(!open));
    }
    if (modalBackdrop) {
      modalBackdrop.classList.toggle('jp-settings-open', !!open);
    }
    if (open && mobileHostEl) {
      mobileHostEl.classList.remove('jp-mobile-menu-open');
    }
    updateBackdrop();
  }

  // Docagem do FAB: ao fechar o menu, o botão fica visível por um instante
  // e depois volta sozinho pra lateral (meio escondido + translúcido).
  let fabDockTimer = null;
  function scheduleFabDock() {
    if (!mobileHostEl || typeof window === 'undefined') return;
    if (fabDockTimer) window.clearTimeout(fabDockTimer);
    fabDockTimer = window.setTimeout(() => {
      fabDockTimer = null;
      if (
        mobileHostEl &&
        !mobileHostEl.classList.contains('jp-mobile-menu-open') &&
        !settingsPanelEl?.classList.contains('jp-settings-open')
      ) {
        mobileHostEl.classList.add('jp-fab-docked');
      }
    }, 1400);
  }
  function undockFab() {
    if (fabDockTimer && typeof window !== 'undefined') { window.clearTimeout(fabDockTimer); fabDockTimer = null; }
    if (mobileHostEl) mobileHostEl.classList.remove('jp-fab-docked');
  }
  function setMobileMenuOpen(open) {
    if (!mobileHostEl) return;
    if (open) setSettingsOpen(false);
    mobileHostEl.classList.toggle('jp-mobile-menu-open', open);
    if (open) undockFab();
    else scheduleFabDock();
    updateBackdrop();
  }

  function closeAllPlus() {
    setSettingsOpen(false);
    if (mobileHostEl) {
      mobileHostEl.classList.remove('jp-mobile-menu-open');
    }
    scheduleFabDock();
    updateBackdrop();
  }

  // Modo FAB: o launcher do header não está visível (layout mobile). Reavaliado no resize.
  function applyFabMode() {
    if (!launcherHostEl || !mobileHostEl) return;
    const fab = launcherHostEl.offsetParent === null;
    fabModeActive = fab;
    mobileHostEl.style.display = fab ? '' : 'none';
    if (!fab) mobileHostEl.classList.remove('jp-mobile-menu-open');
    updateBackdrop();
  }

  let fabResizeTimer = null;
  function installFabModeWatcher() {
    if (document.documentElement.dataset.jpFabWatcher === '1') return;
    document.documentElement.dataset.jpFabWatcher = '1';
    window.addEventListener('resize', () => {
      clearTimeout(fabResizeTimer);
      fabResizeTimer = setTimeout(applyFabMode, 200);
    });
    document.addEventListener('keydown', event => {
      if (event.key === 'Escape') closeAllPlus();
    });
  }

  // Host mobile: FAB redondo com a logo + submenu igual ao do PC. O painel
  // de configs (único) muda pra cá quando o modo FAB está ativo.
  function buildMobileHost() {
    document.querySelectorAll('#jp-plus-mobile-host').forEach(el => el.remove());
    let backdrop = document.getElementById('jp-plus-backdrop');
    if (!backdrop) {
      backdrop = document.createElement('button');
      backdrop.type = 'button';
      backdrop.id = 'jp-plus-backdrop';
      backdrop.setAttribute('tabindex', '-1');
      backdrop.setAttribute('aria-hidden', 'true');
      document.body.appendChild(backdrop);
      backdrop.addEventListener('click', () => closeAllPlus());
    }
    const mhost = document.createElement('div');
    mhost.id = 'jp-plus-mobile-host';
    mhost.style.display = 'none';
    const fab = document.createElement('button');
    fab.type = 'button';
    fab.id = 'jp-plus-mobile-fab';
    fab.setAttribute('aria-label', t('settings'));
    fab.title = 'JetPhotos+';
    const logo = document.createElement('img');
    logo.src = getExtensionURL('icons/logo.png');
    logo.alt = '';
    logo.setAttribute('aria-hidden', 'true');
    fab.appendChild(logo);
    fab.addEventListener('click', event => {
      event.stopPropagation();
      const anyOpen = mhost.classList.contains('jp-mobile-menu-open') || settingsPanelEl?.classList.contains('jp-settings-open');
      if (anyOpen) closeAllPlus();
      else setMobileMenuOpen(true);
    });
    const submenu = document.createElement('div');
    submenu.id = 'jp-plus-mobile-submenu';
    submenu.setAttribute('role', 'menu');
    submenu.innerHTML = `
      <a href="#" class="jp-submenu-update-item" role="menuitem" hidden></a>
      <a href="https://github.com/samuelffer/jetphotosplus/releases" id="jp-plus-mobile-releases-link" role="menuitem" target="_blank" rel="noopener noreferrer">${t('viewReleases')}</a>
      <a href="https://github.com/samuelffer/jetphotosplus/issues" id="jp-plus-mobile-issues-link" role="menuitem" target="_blank" rel="noopener noreferrer">${t('reportIssue')}</a>
      <a href="https://samuelffer.github.io/jetphotosplus/" id="jp-plus-mobile-about-link" role="menuitem" target="_blank" rel="noopener noreferrer">${t('aboutJetPhotosPlus')}</a>
      <a href="${DONATE_URL}" id="jp-plus-mobile-donate-link" role="menuitem" target="_blank" rel="noopener noreferrer"><img class="jp-donate-heart" src="${getExtensionURL('icons/heart-red.png')}" alt="">${t('donate')}</a>
      <a href="#" id="jp-plus-mobile-settings-link" role="menuitem">${t('settings')}</a>
    `;
    submenu.querySelector('.jp-submenu-update-item').addEventListener('click', event => {
      event.preventDefault();
      event.stopPropagation();
      setMobileMenuOpen(false);
      if (currentUpdateRelease) showUpdateNotice(currentUpdateRelease);
    });
    if (currentSettings.siteDarkMode) submenu.classList.add('jp-dark');
    if (currentSettings.siteDarkMode) mhost.classList.add('jp-dark');
    submenu.querySelector('#jp-plus-mobile-settings-link').addEventListener('click', event => {
      event.preventDefault();
      event.stopPropagation();
      ensureSettingsMenu();
      setMobileMenuOpen(false);
      setSettingsOpen(true);
    });
    const fabWrap = document.createElement('span');
    fabWrap.id = 'jp-plus-mobile-fab-wrap';
    fabWrap.appendChild(fab);
    fabWrap.appendChild(createUpdateIndicator());
    mhost.appendChild(fabWrap);
    mhost.appendChild(submenu);
    mhost.classList.add('jp-fab-docked');
    document.body.appendChild(mhost);
    mobileHostEl = mhost;
    installFabModeWatcher();
  }

  function buildPanel(isPhotoContext, isQueueMode) {
    injectStyles();

    const headerTarget = findHeaderIntegrationTarget();
    if (!headerTarget) {
      console.warn('[JetPhotos+] Header de conta não encontrado; launcher adiado.');
      return false;
    }

    document.querySelectorAll('#jp-plus-launcher-host').forEach(el => el.remove());
    document.querySelectorAll('#jp-like-widget-bubble').forEach(el => el.remove());
    document.querySelectorAll('#jp-plus-settings-panel').forEach(el => el.remove());
    document.querySelectorAll('#jp-settings-backdrop').forEach(el => el.remove());
    document.querySelectorAll('#jp-plus-mobile-host').forEach(el => el.remove());
    mobileHostEl = null;

    const host = document.createElement(headerTarget.mode === 'account-list' ? 'li' : 'span');
    host.id = 'jp-plus-launcher-host';
    launcherHostEl = host;
    if (headerTarget.mode === 'account-list') host.className = 'nav-desktop__item';
    // Impede que eventos de mouse propaguem para o header do JetPhotos,
    // que pode ter listeners globais fechando menus dropdown (especialmente
    // no desktop, onde o launcher é um <li> na nav principal).
    ['mousedown', 'pointerdown'].forEach(eventType => {
      host.addEventListener(eventType, event => event.stopPropagation());
    });

    const launcher = document.createElement('span');
    launcher.id = 'jp-plus-launcher';
    launcher.setAttribute('role', 'menuitem');
    launcher.setAttribute('tabindex', '0');
    launcher.setAttribute('aria-label', 'JetPhotos+');
    launcher.setAttribute('title', 'JetPhotos+');
    const launcherLogo = document.createElement('img');
    launcherLogo.className = 'jp-launcher-logo';
    launcherLogo.src = getExtensionURL('icons/logo.png');
    launcherLogo.alt = '';
    launcherLogo.setAttribute('aria-hidden', 'true');
    launcher.appendChild(launcherLogo);
    host.appendChild(launcher);
    host.appendChild(createUpdateIndicator());

    // O launcher não tem ação de clique: o comportamento é exclusivamente
    // hover/foco, igual aos menus nativos do JetPhotos.
    const submenu = document.createElement('div');
    submenu.id = 'jp-plus-submenu';
    submenu.setAttribute('role', 'menu');
    submenu.innerHTML = `
      <a href="#" class="jp-submenu-update-item" role="menuitem" hidden></a>
      <a href="https://github.com/samuelffer/jetphotosplus/releases" id="jp-plus-releases-link" role="menuitem" target="_blank" rel="noopener noreferrer">${t('viewReleases')}</a>
      <a href="https://github.com/samuelffer/jetphotosplus/issues" id="jp-plus-issues-link" role="menuitem" target="_blank" rel="noopener noreferrer">${t('reportIssue')}</a>
      <a href="https://samuelffer.github.io/jetphotosplus/" id="jp-plus-about-link" role="menuitem" target="_blank" rel="noopener noreferrer">${t('aboutJetPhotosPlus')}</a>
      <a href="${DONATE_URL}" id="jp-plus-donate-link" role="menuitem" target="_blank" rel="noopener noreferrer"><img class="jp-donate-heart" src="${getExtensionURL('icons/heart-red.png')}" alt="">${t('donate')}</a>
      <a href="#" id="jp-plus-settings-link" role="menuitem">${t('settings')}</a>
    `;
    submenu.querySelector('.jp-submenu-update-item').addEventListener('click', event => {
      event.preventDefault();
      event.stopPropagation();
      if (currentUpdateRelease) showUpdateNotice(currentUpdateRelease);
    });
    if (currentSettings.siteDarkMode) submenu.classList.add('jp-dark');
    host.appendChild(submenu);

    const settingsBackdrop = document.createElement('div');
    settingsBackdrop.id = 'jp-settings-backdrop';
    settingsBackdrop.setAttribute('aria-hidden', 'true');
    settingsBackdrop.addEventListener('click', () => closeAllPlus());
    document.body.appendChild(settingsBackdrop);

    const settingsPanel = document.createElement('div');
    settingsPanel.id = 'jp-plus-settings-panel';
    settingsPanel.setAttribute('role', 'dialog');
    settingsPanel.setAttribute('aria-modal', 'true');
    settingsPanel.setAttribute('aria-hidden', 'true');
    settingsPanel.setAttribute('aria-label', t('settings'));
    if (currentSettings.siteDarkMode) settingsPanel.classList.add('jp-dark');
    ['click', 'mousedown', 'pointerdown'].forEach(eventType => {
      settingsPanel.addEventListener(eventType, event => event.stopPropagation());
    });
    const settingsTitle = document.createElement('div');
    settingsTitle.className = 'jp-settings-title';
    settingsTitle.innerHTML = `<div class="jp-settings-title-left"><span class="jp-settings-title-brand">JetPhotos+</span><span class="jp-settings-title-sub">${t('settings')}</span></div><button type="button" class="jp-settings-close" aria-label="${t('close')}"><img class="jp-icon-light" src="${getExtensionURL('icons/close-dark.png')}" alt=""><img class="jp-icon-dark" src="${getExtensionURL('icons/close-light.png')}" alt=""></button>`;
    const settingsBody = document.createElement('div');
    settingsBody.className = 'jp-settings-body';
    settingsPanel.appendChild(settingsTitle);
    settingsPanel.appendChild(settingsBody);
    document.body.appendChild(settingsPanel);
    settingsPanelEl = settingsPanel;

    const settingsLink = submenu.querySelector('#jp-plus-settings-link');
    settingsLink.addEventListener('click', event => {
      event.preventDefault();
      event.stopPropagation();
      ensureSettingsMenu();
      setSettingsOpen(true);
    });

    settingsTitle.querySelector('.jp-settings-close').addEventListener('click', event => {
      event.preventDefault();
      event.stopPropagation();
      setSettingsOpen(false);
    });

    if (headerTarget.after && headerTarget.after.parentElement === headerTarget.container) {
      headerTarget.container.insertBefore(host, headerTarget.after.nextElementSibling);
    } else {
      headerTarget.container.appendChild(host);
    }
    styleLauncherFromReference(launcher, host, headerTarget.reference, headerTarget.container);
    buildMobileHost();
    applyFabMode();
    refreshReleaseUpdateUI(true);

    panelEl = submenu;

    // A ferramenta de curtidas é a bolha no canto inferior direito — o único
    // UI de likes, em qualquer tela. Ela só existe nas páginas de listagem que
    // realmente contêm cards de fotos (nunca na visualização de foto única /photo/<id>).
    if (isPhotoContext && !isQueueMode && !isSinglePhotoPage()) {
      // Criada aqui pra já existir antes do primeiro refresh() tentar
      // atualizar o contador.
      const bubble = document.createElement('button');
      bubble.type = 'button';
      bubble.id = 'jp-like-widget-bubble';
      bubble.title = t('likeMissing');
      bubble.setAttribute('aria-label', t('analyzing'));
      bubble.innerHTML = `
        <span class="jp-bubble-ring-wrap" aria-hidden="true">
          <svg class="jp-bubble-ring" viewBox="0 0 28 28"><circle class="jp-bubble-ring-track" cx="14" cy="14" r="12"></circle><circle class="jp-bubble-ring-fill" cx="14" cy="14" r="12"></circle></svg>
          <img class="jp-bubble-thumb" src="${MOBILE_LIKE_ICON_URL}" alt="" aria-hidden="true">
        </span>
        <span id="jp-like-widget-bubble-count">\u2026</span>
        <span id="jp-like-widget-bubble-label" class="jp-bubble-label"></span>`;
      bubble.addEventListener('click', () => {
        // O toque curte tudo direto. Com leva em andamento, ignora; com a
        // bolha verde (tudo curtido), avisa num toast em vez de calar.
        if (isLiking) return;
        if ((lastBubbleMissing ?? 0) <= 0) {
          if (lastBubbleMissing !== null) showLikeToast(t('allLikedToast'));
          return;
        }
        runLikeAllBatch();
      });
      document.body.appendChild(bubble);
    }

    settingsMenuEl = null;
    return true;
  }

  // Última contagem vista pela bolha (null = ainda analisando). É o que o
  // toque na bolha consulta pra decidir se há o que curtir.
  let lastBubbleMissing = null;

  // Atualiza o contador da bolha. null = ainda analisando (mostra …).
  // Toast de aviso da bolha (ex: tudo já curtido). Um de cada vez: se já
  // houver um visível, só troca o texto e reinicia o temporizador.
  let likeToastTimer = null;
  function showLikeToast(message) {
    let toast = document.getElementById('jp-like-toast');
    if (!toast) {
      toast = document.createElement('div');
      toast.id = 'jp-like-toast';
      toast.setAttribute('role', 'status');
      document.body.appendChild(toast);
    }
    toast.textContent = message;
    // Recomeça a transição mesmo quando o toast já estava visível.
    toast.classList.remove('jp-toast-show');
    void toast.offsetWidth;
    toast.classList.add('jp-toast-show');
    clearTimeout(likeToastTimer);
    likeToastTimer = setTimeout(() => toast.classList.remove('jp-toast-show'), 2500);
  }

  function updateBubble(missingOrNull) {
    const bubble = document.getElementById('jp-like-widget-bubble');
    const count = document.getElementById('jp-like-widget-bubble-count');
    const label = document.getElementById('jp-like-widget-bubble-label');
    if (!bubble || !count) return;
    if (missingOrNull == null) {
      lastBubbleMissing = null;
      count.textContent = '\u2026';
      bubble.classList.remove('jp-bubble-done', 'jp-bubble-just-done');
      bubble.classList.add('jp-bubble-hidden');
      bubble.setAttribute('aria-label', t('analyzing'));
      if (label) { label.textContent = ''; label.style.display = 'none'; }
      return;
    }
    bubble.classList.remove('jp-bubble-hidden');
    const prevMissing = lastBubbleMissing;
    lastBubbleMissing = missingOrNull;
    const done = missingOrNull <= 0;
    const nextText = done ? '0' : String(missingOrNull);
    if (count.textContent !== nextText && !done) {
      count.textContent = nextText;
      if (prevMissing !== null) {
        count.classList.remove('jp-count-pop');
        void count.offsetWidth;
        count.classList.add('jp-count-pop');
      }
    } else {
      count.textContent = nextText;
    }
    if (!isLiking) {
      bubble.classList.toggle('jp-bubble-done', done);
    }
    bubble.setAttribute('aria-label', done ? t('allLiked') : `${missingOrNull} ${t('missing')}`);
    if (!isLiking) {
      bubble.title = done ? t('allLiked') : t('likeMissing');
    }
    if (label) {
      label.textContent = done ? '' : t('missing');
      label.style.display = done ? 'none' : '';
    }
  }

  // Placar das curtidas: a bolha é o único mostrador, então é só alimentá-la.
  function updateStatus(cards, missing) {
    // Durante a leva, o clickNext já atualiza o estado a cada clique — não
    // deixe esses refreshes interromperem o spinner nem o rótulo acessível.
    if (isLiking) return;
    updateBubble(cards.length ? missing : null);
  }

  let isRefreshing = false;

  function refresh() {
    if (isRefreshing) return; // evita reentrância
    // Durante a leva em massa, pula: cada confirmação de rede + cada mutação
    // do site pediria uma varredura completa (getBoundingClientRect/
    // getComputedStyle por card = reflow forçado), e no celular isso somava
    // dezenas de reflows seguidos e travava a página. Cada joinha já se
    // atualiza sozinho via syncPhotoVisualById (mirado, barato), e o fim da
    // leva roda refresh() uma vez pra acertar contador e ícones do site.
    if (isLiking) return null;
    isRefreshing = true;

    // Desliga o observer enquanto mexemos no DOM/estilo, e religa depois.
    // O finally abaixo garante que essas duas operações nunca fiquem
    // esquecidas caso findPhotoCards/isAlreadyLiked lance uma exceção.
    if (observerRef) observerRef.disconnect();

    try {
      injectMobileLikeButtons();
      syncQuickPreviewButtons();
      const cards = findPhotoCards();
      let missing = 0;
      cards.forEach(({ anchor, card }) => {
        const liked = isAlreadyLiked(anchor, card);
        // O botão injetado no layout mobile também é um "anchor" normal
        // (ver findPhotoCards); sincronize seu ícone em cada scan caso uma
        // confirmação de rede anterior não o tenha atualizado.
        if (anchor?.classList?.contains(MOBILE_LIKE_BTN_CLASS)) {
          applyMobileButtonState(anchor, liked);
        } else if (anchor) {
          if (liked) forceLikedVisual(anchor); else revokeLikedVisual(anchor);
          card?.querySelectorAll?.('.' + MOBILE_LIKE_BTN_CLASS).forEach(btn => {
            if (!btn.classList.contains('jp-mobile-like-btn--pending')) {
              applyMobileButtonState(btn, liked);
            }
          });
        }
        if (!liked) missing++;
      });

      repaintLikeIcons();
      updateStatus(cards, missing);
      return { cards, missing };
    } catch (error) {
      console.error('[JetPhotos+] Erro durante refresh():', error);
      return null;
    } finally {
      if (observerRef && observeTarget) {
        observerRef.observe(observeTarget, { childList: true, subtree: true });
      }
      isRefreshing = false;
    }
  }

  // Debounce: só executa o refresh depois que o DOM ficar "quieto" por
  // DEBOUNCE_MS. Evita rodar o scan dezenas/centenas de vezes por segundo
  // enquanto a página ainda está carregando imagens/spinners.
  const DEBOUNCE_MS = 400;
  let debounceTimer = null;
  function scheduleRefresh() {
    clearTimeout(debounceTimer);
    debounceTimer = setTimeout(refresh, DEBOUNCE_MS);
  }

  // Pausa curta entre cliques: mantém a leva responsiva e sem engasgos mesmo
  // em páginas estendidas (104–260 fotos), evitando reflows forçados no loop.
  const LIKE_CLICK_DELAY_MS = 6;
  const LIKE_CLICK_JITTER_MS = 4; // intervalo de 6 a 10 ms
  const LIKE_SPINNER_MIN_MS = 220; // dá tempo para a transição aparecer em levas curtas
  let isLiking = false;
  let likeSpinnerStartedAt = 0;

  // O callback roda ao fim; a função retorna de imediato o número de alvos.
  function likeAllMissing(onDone) {
    if (isLiking) return 0; // já tem uma leva rodando, ignora clique duplo
    const cards = findPhotoCards();
    const targets = cards
      .filter(({ anchor, card }) => !isAlreadyLiked(anchor, card));

    if (!targets.length) {
      if (onDone) onDone();
      return 0;
    }

    isLiking = true;
    let i = 0;
    function clickNext() {
      if (i >= targets.length) {
        const finishBatch = () => {
          isLiking = false;
          likeSpinnerStartedAt = 0;
          flushLikeCache();
          setTimeout(refresh, 500); // dá um tempo pro site atualizar o último clique
          if (onDone) onDone();
        };
        const spinnerWait = LIKE_SPINNER_MIN_MS - (performance.now() - likeSpinnerStartedAt);
        if (spinnerWait > 0) setTimeout(finishBatch, spinnerWait);
        else finishBatch();
        return;
      }
      // Um .click() que lance (handler do próprio site) não pode quebrar a
      // corrente da leva — essa foto fica pra próxima e o resto continua.
      // Re-checa isAlreadyLiked() antes do clique caso o sync em segundo plano
      // tenha marcado a foto como curtida durante a leva (evita enviar removeFavorite).
      // Nota: durante a leva em massa não chamamos popLikeElement() nem
      // updateBubble() por card porque ambos forçam layout reflow (offsetWidth)
      // 100+ vezes enquanto o spinner oculta o contador.
      const { anchor, card } = targets[i];
      const photoId = getPhotoId(anchor, card);
      try {
        if (isAlreadyLiked(anchor, card)) {
          if (photoId) syncPhotoVisualById(photoId, true);
        } else {
          anchor.click();
          // Optimistically light up the mobile button only (never pre-add
          // .social__link--active before anchor.click(), or JetPhotos' jQuery
          // handler would see it as already active and send removeFavorite).
          card?.querySelectorAll?.('.' + MOBILE_LIKE_BTN_CLASS).forEach(btn => applyMobileButtonState(btn, true));
        }
      } catch (clickError) {
        console.error('[JetPhotos+] Clique ignorado (handler do site lançou):', clickError);
      }
      i++;
      lastBubbleMissing = targets.length - i;
      const delay = LIKE_CLICK_DELAY_MS + Math.random() * LIKE_CLICK_JITTER_MS;
      setTimeout(clickNext, delay);
    }
    clickNext();

    return targets.length;
  }

  // Dispara a leva de "curtir faltantes" a partir da bolha. Durante o
  // processamento, a bolha mostra só o spinner; ao terminar, o joinha verde.
  function runLikeAllBatch() {
    if (isLiking) return;
    const bubble = document.getElementById('jp-like-widget-bubble');
    likeSpinnerStartedAt = performance.now();
    let total = 0;
    try {
      total = likeAllMissing(() => {
        const b = document.getElementById('jp-like-widget-bubble');
        b?.classList.remove('jp-bubble-liking');
        updateBubble(0); // o refresh final confirma o estado do servidor
        if (b) {
          b.classList.remove('jp-bubble-just-done');
          void b.offsetWidth;
          b.classList.add('jp-bubble-just-done');
        }
      });
    } catch (error) {
      console.error('[JetPhotos+] Falha ao iniciar a leva de curtidas:', error);
      likeSpinnerStartedAt = 0;
      bubble?.classList.remove('jp-bubble-liking');
      return;
    }
    bubble?.classList.toggle('jp-bubble-liking', total > 0);
    if (total > 0 && bubble) {
      bubble.title = '';
    } else {
      likeSpinnerStartedAt = 0;
    }
  }

  // =======================================================================
  // QUEUE ESTIMATOR (queue.php)
  // Computes daily screening throughput from closed-day history in
  // jpQueueDailyStats (falling back to today's Total Screened while
  // calibrating) and renders per-photo and overall queue ETA estimates.
  // =======================================================================

  const MONTHS_EN = ['January', 'February', 'March', 'April', 'May', 'June',
    'July', 'August', 'September', 'October', 'November', 'December'];

  function isQueuePage() {
    return location.pathname.startsWith('/members/queue.php');
  }

  // Converte "15 August 2026" -> "2026-08-15" (chave ordenável e estável
  // pra usar como índice do histórico). Retorna null se o texto não bater
  // com o formato esperado.
  function dateLabelToKey(label) {
    const m = label.match(/^(\d{1,2})\s+([A-Za-z]+)\s+(\d{4})$/);
    if (!m) return null;
    const day = parseInt(m[1], 10);
    const monthIdx = MONTHS_EN.findIndex(mo => mo.toLowerCase() === m[2].toLowerCase());
    if (monthIdx === -1) return null;
    const year = m[3];
    return `${year}-${String(monthIdx + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  }

  // Data de "hoje" pelo RELÓGIO DO USUÁRIO (fuso local do computador), não
  // o do servidor do JetPhotos. Usada só pra exibição/comparação — o
  // cálculo da taxa usa a data do próprio site (getSiteTodayKey), pra não
  // misturar os dois fusos na mesma conta.
  function localTodayKey() {
    const now = new Date();
    return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  }

  function addDaysToDate(baseDate, days) {
    const d = new Date(baseDate);
    d.setDate(d.getDate() + Math.round(days));
    return d;
  }

  function formatDateShort(d) {
    if (getActiveLang() === 'pt') {
      return `${String(d.getDate()).padStart(2, '0')}/${String(d.getMonth() + 1).padStart(2, '0')}`;
    }
    return `${String(d.getMonth() + 1).padStart(2, '0')}/${String(d.getDate()).padStart(2, '0')}`;
  }

  // Diferença em dias corridos entre duas chaves "YYYY-MM-DD".
  function daysBetweenKeys(keyA, keyB) {
    const a = new Date(keyA + 'T00:00:00');
    const b = new Date(keyB + 'T00:00:00');
    return Math.round((b - a) / 86400000);
  }

  const numFromMatch = (s) => parseInt(s.replace(/,/g, ''), 10);

  // Lê o bloco "Period Totals" como fallback imediato. O valor de
  // "Total Screened" é usado diretamente como ritmo provisório quando ainda
  // não há histórico diário suficiente no coletor em background.
  function parsePeriodTotals(fullText) {
    const screenedMatch = fullText.match(/Total Screened:\s*([\d,]+)/i);
    if (!screenedMatch) return null;
    const totalScreened = numFromMatch(screenedMatch[1]);
    if (!Number.isFinite(totalScreened) || totalScreened <= 0) return null;
    return { totalScreened, rate: totalScreened };
  }

  // Lê o bloco "Overall Queue Status" a partir do texto visível da página
  // (em vez de depender de classes/ids específicos, que não temos como
  // confirmar sem o HTML real). Retorna { totalInQueue, rows, periodTotals }
  // ou null se não achar nada reconhecível (ex: layout mudou, ou não é essa
  // página).
  function parseOverallQueueSection() {
    const fullText = document.body.innerText.replace(/\s+/g, ' ');

    const totalMatch = fullText.match(/There are currently\s+([\d,]+)\s+total photos in the queue/i);
    const totalInQueue = totalMatch ? numFromMatch(totalMatch[1]) : null;

    const rowRegex = /(\d{1,2}\s+[A-Za-z]+\s+\d{4}):\s*([\d,]+)\s+total uploads\.\s*([\d,]+)\s+not yet screened\.\s*([\d,]+)\s+in screening\.\s*([\d,]+)\s+processed\./gi;

    const rows = [];
    let m;
    while ((m = rowRegex.exec(fullText)) !== null) {
      const key = dateLabelToKey(m[1].trim());
      if (!key) continue; // não deveria acontecer, mas não quebra o resto se acontecer
      rows.push({
        key,
        label: m[1].trim(),
        totalUploads: numFromMatch(m[2]),
        notYetScreened: numFromMatch(m[3]),
        inScreening: numFromMatch(m[4]),
        processed: numFromMatch(m[5])
      });
    }

    if (!rows.length && totalInQueue === null) return null;

    const periodTotals = parsePeriodTotals(fullText);
    return { totalInQueue, rows, periodTotals };
  }

  // A "data de hoje" pro cálculo é a mais recente que aparece na própria
  // tabela do site (não a do relógio do usuário) — garante que o dia
  // excluído da média (por estar parcial) seja realmente o dia parcial do
  // site, mesmo que o fuso horário dele esteja defasado em relação ao do
  // usuário.
  function getSiteTodayKey(rows) {
    if (!rows.length) return null;
    return rows.reduce((max, r) => (r.key > max ? r.key : max), rows[0].key);
  }

  // Daily queue pace comes from jpQueueDailyStats collected by background.js,
  // falling back to today's "Total Screened" when closed-day history is not yet available.

  // Localiza as fotos do usuário na fila ("YOUR QUEUE STATUS") e extrai,
  // de cada uma, o número de fotos à frente (campo "Position") e uma
  // referência ao <li> do "Time in Queue" — é logo abaixo dele que a
  // estimativa individual será injetada.
  //
  // Estrutura real observada no site (cada foto tem duas cópias no DOM,
  // uma pra desktop e outra pra mobile; ambas ganham o badge pra não
  // depender de qual está visível):
  //
  //   <li class="list__item">
  //     <span>Position:</span>
  //     <span><strong>6,379</strong><sup>1</sup></span>
  //   </li>
  //   <li class="list__item">
  //     <span>Date Uploaded:</span>
  //     <span><strong>Sep 4, 2026</strong></span>
  //   </li>
  //   <li class="list__item">
  //     <span>Time in Queue:</span>
  //     <span><strong>20 days 12 hours</strong></span>
  //   </li>
  function findQueueInfoRows() {
    const matches = [];
    const positionItems = document.querySelectorAll('li.list__item');

    positionItems.forEach(li => {
      const spans = li.querySelectorAll(':scope > span');
      if (spans.length < 2) return;
      const label = (spans[0].textContent || '').trim();
      if (!/^Position:/i.test(label)) return;

      // Extrai o número de <strong> dentro do segundo <span>; ignora o
      // <sup> da nota de rodapé ("¹").
      const valueEl = spans[1].querySelector('strong');
      if (!valueEl) return;
      const m = (valueEl.textContent || '').match(/(\d[\d,]*)/);
      if (!m) return;
      const ahead = numFromMatch(m[1]);
      if (!Number.isFinite(ahead)) return;

      // Localiza o <li> do "Time in Queue" no mesmo <ul> pai (é onde
      // vamos injetar a estimativa individual logo abaixo).
      const parentUl = li.parentElement;
      if (!parentUl) return;
      const siblings = parentUl.querySelectorAll(':scope > li.list__item');
      let timeLi = null;
      for (const sib of siblings) {
        const sibLabel = sib.querySelector(':scope > span');
        if (sibLabel && /^Time in Queue:/i.test((sibLabel.textContent || '').trim())) {
          timeLi = sib;
          break;
        }
      }
      if (!timeLi) return; // sem "Time in Queue" ao lado — layout mudou, não injeta

      matches.push({ rowEl: li, timeLi, ahead });
    });

    return matches;
  }

  // Formato curto para o monitor da fila. Mantém a estimativa em uma única
  // linha dentro da coluna estreita de Period Totals (ex.: "≈ 29d 16h"),
  // sem quebrar em duas linhas nem cortar o rótulo com reticências.
  function formatEtaDurationText(days) {
    if (days == null || !Number.isFinite(days)) return null;
    const totalHours = Math.max(0, Math.round(days * 24));
    const wholeDays = Math.floor(totalHours / 24);
    const hours = totalHours % 24;

    if (wholeDays > 0 && hours > 0) {
      return `≈ ${wholeDays}d ${hours}h`;
    }
    if (wholeDays > 0) {
      return `≈ ${wholeDays} ${t('dayUnit', wholeDays)}`;
    }
    return `≈ ${hours}h`;
  }

  function formatEtaText(days) {
    if (days == null || !Number.isFinite(days)) return null;
    const totalHours = Math.max(0, Math.round(days * 24));
    const wholeDays = Math.floor(totalHours / 24);
    const hours = totalHours % 24;
    const target = addDaysToDate(new Date(), totalHours / 24);
    let duration;
    if (wholeDays > 0 && hours > 0) {
      duration = `${wholeDays} ${t('dayUnit', wholeDays)} ${hours}h`;
    } else if (wholeDays > 0) {
      duration = `${wholeDays} ${t('dayUnit', wholeDays)}`;
    } else {
      duration = `${hours}h`;
    }
    return `≈ ${duration} (${t('aroundDate')} ${formatDateShort(target)})`;
  }

  function formatPhotoEtaText(days) {
    if (days == null || !Number.isFinite(days)) return null;
    const totalHours = Math.max(0, Math.round(days * 24));
    const wholeDays = Math.floor(totalHours / 24);
    const hours = totalHours % 24;
    const target = addDaysToDate(new Date(), totalHours / 24);

    const day = String(target.getDate()).padStart(2, '0');
    const month = String(target.getMonth() + 1).padStart(2, '0');
    const year = target.getFullYear();
    const dateStr = getActiveLang() === 'pt'
      ? `${day}/${month}/${year}`
      : `${month}/${day}/${year}`;

    let duration;
    if (wholeDays > 0 && hours > 0) {
      duration = `${wholeDays} ${t('dayUnit', wholeDays)} ${hours}h`;
    } else if (wholeDays > 0) {
      duration = `${wholeDays} ${t('dayUnit', wholeDays)}`;
    } else {
      duration = `${hours}h`;
    }

    return t('estimatedSuffix', duration, dateStr);
  }

  // Injeta (ou atualiza, se já existir) um <li> de estimativa logo após o
  // <li class="list__item"> do "Time in Queue". Usa a mesma estrutura
  // visual dos outros itens da coluna "Queue Info" (label + valor em
  // <strong>) pra ficar visualmente integrado ao site. Marca o <li>
  // injetado com uma classe própria pra não duplicar em reprocessamentos
  // (ex: troca de período no dropdown da página).
  function injectInlineEstimate(timeLi, days) {
    const text = formatPhotoEtaText(days);
    // O badge é irmão do <li> de "Time in Queue" — fica logo abaixo dele
    // no mesmo <ul>. Se já existir um nosso, reutiliza; senão cria.
    let badge = timeLi.nextElementSibling;
    if (badge && !badge.classList.contains('jp-queue-eta-badge')) badge = null;

    if (!text) {
      if (badge) badge.remove();
      return;
    }

    if (!badge) {
      badge = document.createElement('li');
      badge.className = 'list__item jp-queue-eta-badge';
      badge.innerHTML = '<span></span><span><strong></strong></span>';
      // Insere imediatamente após o <li> do "Time in Queue", mantendo a
      // ordem visual dos campos da coluna.
      timeLi.insertAdjacentElement('afterend', badge);
    }

    const spans = badge.querySelectorAll(':scope > span');
    if (spans[0]) spans[0].textContent = t('estimatedReview');
    const strong = badge.querySelector('strong');
    if (strong) strong.textContent = text;
  }

  // Background Total Screened history reader (closed days for average, current day as provisional fallback).
  function loadQueueDailyStats() {
    const key = STORAGE_KEY_QUEUE_DAILY_STATS;
    return getExtensionStorage([key]).then(result => result?.[key] || {});
  }

  // Se o host não mantiver o service worker ativo (restrição comum em
  // navegadores móveis), usa a leitura já disponível em queue.php para
  // guardar o mesmo Total Screened que o coletor em background guardaria.
  // Assim, o histórico continua evoluindo quando a página da fila é aberta.
  async function recordQueueStatsFromPage(parsed, siteTodayKey) {
    const totalScreened = parsed?.periodTotals?.totalScreened;
    if (!Number.isFinite(totalScreened) || !siteTodayKey) return null;

    const stats = await loadQueueDailyStats();
    const now = Date.now();
    const previousKey = stats.__meta?.lastObservedDay || null;
    if (previousKey && siteTodayKey > previousKey) {
      const previous = stats[previousKey];
      if (previous && previous.maxScreened != null) {
        previous.closed = true;
        previous.closedAtMs = now;
        previous.closeReason = 'site-day-changed';
      }
    }

    const current = stats[siteTodayKey] || {
      maxScreened: 0,
      firstObservedAtMs: now,
      samples: 0,
      closed: false
    };
    current.maxScreened = Math.max(current.maxScreened || 0, totalScreened);
    current.lastObserved = totalScreened;
    current.lastObservedAtMs = now;
    current.samples = (current.samples || 0) + 1;
    current.totalInQueue = parsed.totalInQueue;
    current.closed = false;
    stats[siteTodayKey] = current;
    stats.__meta = {
      lastObservedDay: siteTodayKey,
      lastObservedAtMs: now,
      lastScreened: totalScreened,
      lastTotalInQueue: parsed.totalInQueue,
      collectorVersion: 1
    };

    const sortedKeys = getHistoryDays(stats);
    for (const oldKey of sortedKeys.slice(0, Math.max(0, sortedKeys.length - 60))) {
      delete stats[oldKey];
    }

    await setExtensionStorage({ [STORAGE_KEY_QUEUE_DAILY_STATS]: stats });
    return { ok: true, day: siteTodayKey, totalScreened, maxScreened: current.maxScreened, totalInQueue: parsed.totalInQueue, stats };
  }

  function getDailyAnalyzedValue(stats, key) {
    const item = stats?.[key];
    if (!item) return null;
    // Total Screened é a métrica canônica do estimador.
    // O histórico diário representa o maior valor observado naquele dia.
    return Number.isFinite(item.maxScreened) ? item.maxScreened : null;
  }

  function getHistoryDays(stats) {
    return Object.keys(stats || {})
      .filter(key => key !== '__meta' && /^\d{4}-\d{2}-\d{2}$/.test(key))
      .sort();
  }

  function getClosedDailyRates(stats, excludeKey) {
    const keys = getHistoryDays(stats);
    const values = [];
    for (let i = keys.length - 1; i >= 0 && values.length < QUEUE_RATE_SAMPLE_DAYS; i--) {
      const key = keys[i];
      if (key === excludeKey) continue;
      const item = stats[key];
      if (!item?.closed) continue;
      const value = getDailyAnalyzedValue(stats, key);
      if (Number.isFinite(value) && value > 0) values.push(value);
    }
    return values;
  }

  function computeDailyTrackerRate(stats, siteTodayKey) {
    const values = getClosedDailyRates(stats, siteTodayKey);
    if (!values.length) return null;
    return {
      rate: values.reduce((sum, value) => sum + value, 0) / values.length,
      sampleSize: values.length
    };
  }

  let lastQueueRate = null; // guardado pra reaproveitar no cálculo por linha (fotos à frente / ritmo)


  // Mostra o estado do coletor automático diretamente na página do JetPhotos.
  // Isso é apenas uma interface de diagnóstico/experimental: a fonte dos
  // dados continua sendo o background.js + chrome.storage.local.
  function renderQueueTrackerSiteCard(dailyStats, siteTodayKey, parsed, collectorResult) {
    if (!isQueuePage()) return;

    const h2 = Array.from(document.querySelectorAll('h2')).find(el =>
      /Overall Queue Status/i.test(el.textContent || '')
    );
    if (!h2) return;

    const section = h2.closest('.main__section, section') || h2.parentElement;
    if (!section) return;

    // Em vez de criar um "card" com aparência de outra aplicação, o
    // monitor usa a própria coluna de Period Totals do JetPhotos.
    // Isso deixa o recurso visualmente integrado à página original.
    const grid = h2.nextElementSibling;
    const columns = grid ? Array.from(grid.children) : [];
    const totalsColumn = columns.find(col => {
      const caption = col.querySelector('table caption');
      return caption && /Period Totals/i.test(caption.textContent || '');
    }) || null;

    let card = document.getElementById('jp-site-queue-tracker');
    if (!card) {
      card = document.createElement('div');
      card.id = 'jp-site-queue-tracker';

      if (totalsColumn) {
        const totalsTable = Array.from(totalsColumn.querySelectorAll('table')).find(table => {
          const caption = table.querySelector('caption');
          return caption && /^Period Totals$/i.test((caption.textContent || '').trim());
        });
        if (totalsTable) totalsTable.classList.add('jp-plus-dark-native-table');

        if (totalsTable) {
          totalsTable.insertAdjacentElement('afterend', card);
        } else {
          totalsColumn.appendChild(card);
        }
      } else {
        // Fallback para mudanças futuras no HTML do JetPhotos.
        // Continua abaixo do bloco Overall Queue Status, sem quebrar a página.
        const firstGridChild = grid && grid.parentElement === section ? grid : null;
        if (firstGridChild) firstGridChild.insertAdjacentElement('afterend', card);
        else section.appendChild(card);
      }
    }

    const today = dailyStats[siteTodayKey] || {};
    const closedValues = getClosedDailyRates(dailyStats, siteTodayKey);
    const average = closedValues.length
      ? closedValues.reduce((sum, value) => sum + value, 0) / closedValues.length
      : null;

    // "Screened today" e "maximum observed" são o mesmo valor que nos
    // interessa no dia atual: o maior Total Screened que o coletor conseguiu
    // observar. Não mostramos os dois para evitar informação duplicada.
    const todayScreened = collectorResult?.ok
      ? collectorResult.maxScreened
      : (today.maxScreened ?? parsed?.periodTotals?.totalScreened ?? null);

    const lastObservedAt = collectorResult?.ok
      ? collectorResult.stats?.__meta?.lastObservedAtMs
      : dailyStats.__meta?.lastObservedAtMs;

    const numLocale = getActiveLang() === 'pt' ? 'pt-BR' : 'en-US';
    const timeText = lastObservedAt
      ? new Date(lastObservedAt).toLocaleTimeString(numLocale, {
          hour: '2-digit',
          minute: '2-digit',
          hour12: false
        })
      : '—';

    const todayText = todayScreened != null
      ? todayScreened.toLocaleString(numLocale)
      : '—';

    const averageText = average != null
      ? t('dailyRatePerDay', average)
      : t('collectingHistory');

    let etaText = '—';
    const rateForEta = average || todayScreened;
    if (rateForEta && parsed?.totalInQueue != null) {
      etaText = formatEtaDurationText(parsed.totalInQueue / rateForEta) || '—';
    }

    const basisText = average != null ? t('avgClosed', closedValues.length) : t('noHistoryNote');

    // O monitor fica dentro da mesma coluna/tabela do Period Totals e herda
    // diretamente a tipografia do JetPhotos. Não forçamos Roboto, Arial ou
    // outro tamanho: a ideia é que os textos tenham exatamente a mesma
    // presença visual das células nativas do site.
    card.style.cssText = `
      box-sizing:border-box;
      width:100%;
      margin-top:18px;
      color:inherit;
      font-family:inherit;
      font-size:inherit;
    `;

    card.innerHTML = `
      <table class="table table--statistics jp-plus-queue-table" style="width:100%;margin:0;table-layout:fixed;">
        <caption style="text-align:left;">${t('queueEstimate')} <span class="jp-plus-experimental">${t('experimental')}</span></caption>
        <tbody>
          <tr class="table__row jp-plus-queue-row">
            <td class="table__cell jp-plus-metric">
              <div class="jp-plus-metric-inner"><span>${t('screenedToday')}</span><strong>${todayText}</strong></div>
            </td>
            <td class="table__cell jp-plus-metric">
              <div class="jp-plus-metric-inner"><span>${t('dailyAverage')}</span><strong>${averageText}</strong></div>
            </td>
          </tr>
          <tr class="table__row">
            <td class="table__cell jp-plus-metric">
              <div class="jp-plus-metric-inner"><span>${t('estimatedQueueTime')}</span><strong>${etaText}</strong></div>
            </td>
            <td class="table__cell jp-plus-metric">
              <div class="jp-plus-metric-inner"><span>${t('lastCollection')}</span><strong>${timeText}</strong></div>
            </td>
          </tr>
        </tbody>
      </table>
      <div class="jp-plus-queue-note">
        <span>${basisText}</span>
        <button id="jp-site-queue-tracker-refresh" type="button">${t('collectNow')}</button>
      </div>
    `;


    const styleId = 'jp-plus-queue-native-style';
    if (!document.getElementById(styleId)) {
      const style = document.createElement('style');
      style.id = styleId;
      style.textContent = `
        /* Estimativa individual por foto — fica dentro do <ul> do "Queue Info"
           de cada foto, logo abaixo do "Time in Queue". Usa exatamente a
           mesma tipografia e cores dos outros campos nativos do site
           (label e valor herdam do <li class="list__item">). */

        #jp-site-queue-tracker {
          font-family: inherit;
        }

        #jp-site-queue-tracker .jp-plus-queue-table {
          font-family: inherit;
          border-collapse: collapse;
        }

        #jp-site-queue-tracker .jp-plus-queue-table caption {
          font-family: inherit;
          font-weight: 600;
          font-size: inherit;
          line-height: normal;
          padding: 0 0 6px 0;
          text-align: left;
        }

        #jp-site-queue-tracker .jp-plus-experimental {
          font-size: 9px;
          font-weight: normal;
          opacity: .65;
          vertical-align: middle;
          margin-left: 3px;
        }

        #jp-site-queue-tracker .jp-plus-queue-table td,
        #jp-site-queue-tracker .jp-plus-metric,
        #jp-site-queue-tracker .jp-plus-metric span,
        #jp-site-queue-tracker .jp-plus-metric strong {
          font-family: inherit;
          font-size: inherit;
          line-height: normal;
        }

        #jp-site-queue-tracker .jp-plus-metric {
          width: 50%;
          vertical-align: middle;
          box-sizing: border-box;
          padding: 7px 8px;
        }

        #jp-site-queue-tracker .jp-plus-metric-inner {
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 5px;
          min-width: 0;
          white-space: nowrap;
        }

        #jp-site-queue-tracker .jp-plus-metric span {
          min-width: 0;
          overflow: hidden;
          text-overflow: ellipsis;
          white-space: nowrap;
        }

        #jp-site-queue-tracker .jp-plus-metric strong {
          flex: 0 0 auto;
          white-space: nowrap;
          text-align: right;
          font-weight: 700;
        }

        #jp-site-queue-tracker .jp-plus-queue-note {
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 8px;
          margin-top: 7px;
          font-size: 10px;
          line-height: 1.35;
          color: inherit;
          opacity: .72;
        }

        #jp-site-queue-tracker .jp-plus-queue-note > span {
          min-width: 0;
        }

        #jp-site-queue-tracker button {
          appearance: none;
          border: 0;
          background: transparent;
          color: inherit;
          font: inherit;
          font-size: 10px;
          text-decoration: underline;
          cursor: pointer;
          padding: 0;
          white-space: nowrap;
          transition: opacity .14s ease;
        }

        #jp-site-queue-tracker button:hover {
          opacity: .7;
        }

        @media (max-width: 700px) {
          #jp-site-queue-tracker .jp-plus-queue-note {
            align-items: flex-start;
            flex-direction: column;
          }
        }
      `;
      document.head.appendChild(style);
    }

    const refresh = card.querySelector('#jp-site-queue-tracker-refresh');
    if (refresh && !refresh.dataset.bound) {
      refresh.dataset.bound = '1';
      refresh.addEventListener('click', async () => {
        refresh.disabled = true;
        refresh.textContent = t('collecting');

        try {
          let result = await sendExtensionMessage({ type: 'jp-collect-queue-now' });
          if (!result?.ok) result = await recordQueueStatsFromPage(parsed, siteTodayKey);

          const fresh = await loadQueueDailyStats();
          renderQueueTrackerSiteCard(fresh, siteTodayKey, parsed, result);
        } finally {
          // O botão pode ter sido recriado durante a renderização.
          refresh.disabled = false;
          refresh.textContent = t('collectNow');
        }
      });
    }
  }

  // Overall queue wait estimate: totalInQueue / rate (using closed-day average,
  // or today's max Total Screened while history is still calibrating).
  function computeGeneralEtaDays(totalInQueue, rate) {
    if (totalInQueue == null || rate == null || rate <= 0) return null;
    return totalInQueue / rate;
  }

  function renderQueueRate(rate, totalInQueue, errorMsg, meta) {
    lastQueueRate = rate;
    const rateEl = document.getElementById('jp-queue-rate-text');
    const generalEl = document.getElementById('jp-queue-general-eta');
    const noteEl = document.getElementById('jp-queue-note');
    if (!rateEl) return;

    if (errorMsg) {
      rateEl.textContent = errorMsg;
      if (generalEl) generalEl.textContent = '';
      if (noteEl) noteEl.textContent = '';
      return;
    }

    if (rate == null) {
      rateEl.textContent = t('buildingHistory');
      if (generalEl) generalEl.textContent = '';
      if (noteEl) noteEl.textContent = '';
      return;
    }

    let basisLabel;
    if (meta && meta.basis === 'daily_tracker') {
      basisLabel = t('rateClosed', meta.sampleSize);
    } else if (meta && meta.basis === 'daily_tracker_today') {
      basisLabel = t('rateToday');
    } else if (meta && meta.basis === 'period_totals_today') {
      basisLabel = t('ratePeriod');
    } else if (meta && meta.basis === 'snapshot') {
      basisLabel = t('rateSnapshot', meta.sampleSize);
    } else if (meta && meta.isFallback) {
      basisLabel = t('rateFallback');
    } else {
      basisLabel = '';
    }

    rateEl.innerHTML = t('currentRate', rate, basisLabel);

    if (generalEl) {
      const generalDays = computeGeneralEtaDays(totalInQueue, rate);
      const eta = formatEtaText(generalDays);
      generalEl.innerHTML = eta ? t('generalEta', eta) : '';
    }

    if (noteEl) {
      let noteText = totalInQueue != null
        ? t('queueTotal', totalInQueue)
        : '';
      if (meta && meta.timezoneDiffDays) {
        noteText += meta.timezoneDiffDays > 0 ? t('timezoneAhead', meta.timezoneDiffDays) : t('timezoneBehind', meta.timezoneDiffDays);
      }
      noteEl.textContent = noteText;
    }
  }

  // Acima desse número de fotos detectadas na fila do usuário, a lista
  // ganha rolagem própria (altura máxima fixa) em vez de esticar o painel
  // verticalmente sem limite — o JetPhotos permite até 20 fotos em fila ao
  // mesmo tempo, então no pior caso a lista inteira ainda cabe rolando.
  const QUEUE_LIST_SCROLL_THRESHOLD = 5;
  const QUEUE_LIST_MAX_HEIGHT_PX = 180;

  function renderQueuePhotoEstimates(rows) {
    // Injeta os badges de estimativa individual em cada foto — isso NÃO
    // depende do painel da extensão, vai direto no DOM do site (nos <li>
    // do "Time in Queue"). Faz primeiro porque o restante desta função
    // (a lista resumida) depende de um elemento do painel que pode não
    // existir mais.
    rows.forEach(({ timeLi, ahead }) => {
      injectInlineEstimate(timeLi, lastQueueRate != null ? ahead / lastQueueRate : null);
    });

    const listEl = document.getElementById('jp-queue-list');
    const labelEl = document.getElementById('jp-queue-list-label');
    if (!listEl) return;

    if (!rows.length) {
      if (labelEl) labelEl.style.display = 'none';
      listEl.style.cssText = 'margin-bottom:14px;';
      listEl.innerHTML = `
        <div style="font-size:12.5px; color:var(--jp-subtext); line-height:1.5;">
          ${t('noPhotosQueue')}
        </div>`;
      return;
    }

    if (labelEl) labelEl.style.display = 'block';

    // Com poucas fotos, a lista fica "solta" no painel (comportamento
    // anterior). Com muitas, vira uma caixinha com scroll — assim o
    // painel inteiro não estica pra fora da tela em fotógrafos com fila
    // cheia.
    if (rows.length > QUEUE_LIST_SCROLL_THRESHOLD) {
      listEl.style.cssText = `
        margin-bottom:14px; max-height:${QUEUE_LIST_MAX_HEIGHT_PX}px;
        overflow-y:auto; border:1px solid var(--jp-border); border-radius:12px; padding:2px 10px;
      `;
    } else {
      listEl.style.cssText = 'margin-bottom:14px;';
    }

    listEl.innerHTML = rows.map(({ ahead }) => {
      const days = lastQueueRate != null ? ahead / lastQueueRate : null;
      const eta = formatEtaText(days) || t('noRate');
      return `<div style="font-size:13px; color:var(--jp-text); padding:4px 0;">${t('photosAhead', ahead, eta)}</div>`;
    }).join('');
  }

  async function runQueueScan() {
    const parsed = parseOverallQueueSection();
    if (!parsed) {
      renderQueueRate(null, null, t('queueReadError'));
      return;
    }

    const siteTodayKey = getSiteTodayKey(parsed.rows) || localTodayKey();
    const timezoneDiffDays = daysBetweenKeys(siteTodayKey, localTodayKey());

    // Pede uma coleta imediata ao background. Assim, ao abrir queue.php,
    // o usuário não precisa esperar o próximo alarme de 10 minutos.
    let collectorResult = null;
    if (isExtensionContextAlive()) {
      try {
        collectorResult = await sendExtensionMessage({ type: 'jp-collect-queue-now' });
      } catch (_) {
        collectorResult = null;
      }
    }

    if (!collectorResult?.ok) {
      collectorResult = await recordQueueStatsFromPage(parsed, siteTodayKey);
    }

    const dailyStats = await loadQueueDailyStats();
    const trackedToday = dailyStats[siteTodayKey];
    const closedRate = computeDailyTrackerRate(dailyStats, siteTodayKey);

    const meta = { timezoneDiffDays };
    let rate;

    if (closedRate) {
      rate = closedRate.rate;
      meta.basis = 'daily_tracker';
      meta.sampleSize = closedRate.sampleSize;
      meta.isFallback = false;
    } else if (trackedToday && Number(trackedToday.maxScreened || 0) > 0) {
      rate = trackedToday.maxScreened;
      meta.basis = 'daily_tracker_today';
      meta.sampleSize = 1;
      meta.isFallback = true;
    } else if (parsed.periodTotals) {
      // Fallback imediato: se o background ainda não conseguiu salvar o
      // contador, usamos o valor que já está no DOM desta própria página.
      rate = parsed.periodTotals.rate;
      meta.basis = 'period_totals_today';
      meta.sampleSize = 1;
      meta.isFallback = true;
    } else {
      rate = null;
      meta.basis = 'unavailable';
      meta.isFallback = true;
    }

    if (collectorResult?.ok) {
      meta.lastObserved = collectorResult.totalScreened;
      meta.trackedMaxToday = collectorResult.maxScreened;
    }

    renderQueueRate(rate, parsed.totalInQueue, null, meta);

    // Mostra o monitor também dentro da própria página do JetPhotos.
    // O dado continua vindo do background; este card é apenas visual.
    const latestDailyStats = collectorResult?.stats || dailyStats;
    renderQueueTrackerSiteCard(latestDailyStats, siteTodayKey, parsed, collectorResult);

    const userRows = findQueueInfoRows();
    renderQueuePhotoEstimates(userRows);
  }

  const QUEUE_DEBOUNCE_MS = 500;
  let queueDebounceTimer = null;
  let queueScanInFlight = false;
  let queueObserver = null;

  const JP_EXTENSION_NODE_SELECTOR = '#jp-site-queue-tracker, #jp-like-widget-bubble, #jp-plus-launcher-host, #jp-plus-mobile-host, #jp-plus-backdrop, #jp-like-toast, #jp-update-notice, #jp-multi-page-bar, .jp-extra-page-divider, .jp-queue-eta-badge';

  function isJetPhotosPlusNode(node) {
    if (!(node instanceof Element)) return false;
    return node.matches(JP_EXTENSION_NODE_SELECTOR) ||
      !!node.closest(JP_EXTENSION_NODE_SELECTOR);
  }

  function mutationComesOnlyFromExtension(mutation) {
    const changedNodes = [
      ...Array.from(mutation.addedNodes),
      ...Array.from(mutation.removedNodes)
    ];
    if (!changedNodes.length) return isJetPhotosPlusNode(mutation.target);
    return changedNodes.every(isJetPhotosPlusNode);
  }

  async function runQueueScanSafely() {
    if (!isExtensionContextAlive() || queueScanInFlight) return;
    queueScanInFlight = true;
    try {
      await runQueueScan();
    } catch (error) {
      // Não deixe callbacks de timer/MutationObserver gerarem "Uncaught (in promise)".
      if (!isContextInvalidatedError(error)) {
        console.error('[JetPhotos+] Falha ao atualizar os dados da fila:', error);
      }
    } finally {
      queueScanInFlight = false;
    }
  }

  function scheduleQueueRefresh() {
    clearTimeout(queueDebounceTimer);
    queueDebounceTimer = setTimeout(() => { void runQueueScanSafely(); }, QUEUE_DEBOUNCE_MS);
  }

  function initQueueEstimator() {
    void runQueueScanSafely();

    // O dropdown "Show status for" pode recarregar o bloco via AJAX sem
    // navegar de página — reobservamos o DOM (com debounce) pra reagir
    // a isso, no mesmo padrão usado pro scan de curtidas.
    const target = document.querySelector('main') || document.body;
    queueObserver = new MutationObserver(mutations => {
      const hasRelevantMutation = mutations.some(mutation => !mutationComesOnlyFromExtension(mutation));
      if (hasRelevantMutation) scheduleQueueRefresh();
    });
    queueObserver.observe(target, { childList: true, subtree: true });

    const refreshBtn = document.getElementById('jp-queue-refresh-btn');
    if (refreshBtn) {
      refreshBtn.addEventListener('click', () => {
        const icon = refreshBtn.querySelector('svg');
        if (icon) {
          icon.classList.remove('jp-refresh-spin');
          void icon.getBoundingClientRect();
          icon.classList.add('jp-refresh-spin');
        }
        void runQueueScanSafely();
      });
    }
  }
  // >>> FIM DO BLOCO EXPERIMENTAL: ESTIMADOR DE FILA <<<
  // =======================================================================

  let observerRef = null;
  let observeTarget = null;

  // =======================================================================
  // MULTI-PAGE PHOTO LOADER (52 / 104 / 156 PHOTOS PER PAGE)
  // Loads extra pages sequentially via hidden sandboxed iframes (bypassing
  // Cloudflare fetch restrictions), stopping image downloads immediately via
  // contentWindow.stop() once #results is parsed, with a sessionStorage
  // cache (TTL 10 min, max 12 pages) and polite 350ms delay between network
  // requests to avoid triggering JetPhotos rate limits.
  // =======================================================================
  const MULTI_PAGE_STYLE_ID = 'jp-multi-page-style';
  let multiPageState = {
    initialized: false,
    basePageNum: 1,
    loadedExtraPages: [],
    loading: false,
    generation: 0
  };

  const MULTI_PAGE_CACHE_PREFIX = 'jpplus_page_cache_v1:';
  const MULTI_PAGE_CACHE_TTL_MS = 10 * 60 * 1000;
  const MULTI_PAGE_CACHE_MAX_ENTRIES = 12;
  const EXTRA_PAGE_NET_DELAY_MS = 350;

  function normalizeCacheUrl(pageUrl) {
    try {
      const u = new URL(pageUrl, location.origin);
      u.hash = '';
      return u.href;
    } catch (_) {
      return String(pageUrl || '');
    }
  }

  function getCachedPageHtml(pageUrl) {
    try {
      const key = MULTI_PAGE_CACHE_PREFIX + normalizeCacheUrl(pageUrl);
      const raw = sessionStorage.getItem(key);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed.html !== 'string' || !Number.isFinite(parsed.ts)) {
        sessionStorage.removeItem(key);
        return null;
      }
      if (Date.now() - parsed.ts > MULTI_PAGE_CACHE_TTL_MS) {
        sessionStorage.removeItem(key);
        return null;
      }
      return parsed.html;
    } catch (_) {
      return null;
    }
  }

  function prunePageCache(maxKeep) {
    try {
      const entries = [];
      for (let i = 0; i < sessionStorage.length; i++) {
        const k = sessionStorage.key(i);
        if (!k || !k.startsWith(MULTI_PAGE_CACHE_PREFIX)) continue;
        let ts = 0;
        try { ts = Number(JSON.parse(sessionStorage.getItem(k) || '{}').ts || 0); } catch (_) {}
        entries.push({ k, ts });
      }
      if (entries.length <= maxKeep) return;
      entries.sort((a, b) => a.ts - b.ts);
      const toRemove = entries.slice(0, entries.length - maxKeep);
      toRemove.forEach(item => {
        try { sessionStorage.removeItem(item.k); } catch (_) {}
      });
    } catch (_) {}
  }

  function setCachedPageHtml(pageUrl, html) {
    if (!html || typeof html !== 'string') return;
    const key = MULTI_PAGE_CACHE_PREFIX + normalizeCacheUrl(pageUrl);
    const payload = JSON.stringify({ ts: Date.now(), html });
    try {
      prunePageCache(MULTI_PAGE_CACHE_MAX_ENTRIES - 1);
      sessionStorage.setItem(key, payload);
    } catch (_) {
      try {
        prunePageCache(Math.floor(MULTI_PAGE_CACHE_MAX_ENTRIES / 2));
        sessionStorage.setItem(key, payload);
      } catch (_) {}
    }
  }

  function injectMultiPageStyles() {
    if (document.getElementById(MULTI_PAGE_STYLE_ID)) return;
    const style = document.createElement('style');
    style.id = MULTI_PAGE_STYLE_ID;
    style.textContent = `
      a.paging__pager.jp-pager-loaded {
        background-color: #2c94e8 !important;
        border-color: #2c94e8 !important;
        color: #ffffff !important;
        -webkit-text-fill-color: #ffffff !important;
        opacity: .85;
      }
      .paging .paging__pager.jp-pager-range {
        width: auto !important;
        min-width: 34px !important;
        padding-left: 11px !important;
        padding-right: 11px !important;
        white-space: nowrap !important;
      }
    `;
    (document.head || document.documentElement).appendChild(style);
  }

  function getResultsContainer(doc = document) {
    return doc.querySelector('#results, .results');
  }

  function detectCurrentPageNumber(doc = document, fallbackUrl = location.href) {
    const activePager = doc.querySelector('.paging a.paging__pager--active, .paging span.paging__pager--active, .paging span.paging__pager');
    if (activePager) {
      const n = parseInt((activePager.textContent || '').trim(), 10);
      if (Number.isFinite(n) && n > 0) return n;
    }
    try {
      const u = new URL(fallbackUrl, location.origin);
      const fromParam = parseInt(u.searchParams.get('page') || '', 10);
      if (Number.isFinite(fromParam) && fromParam > 0) return fromParam;
      const fromPath = u.pathname.match(/\/(?:page|photos)\/(\d+)\/?$/i);
      if (fromPath) return parseInt(fromPath[1], 10);
    } catch (_) {}
    return 1;
  }

  function buildPageUrlFromHref(href, targetPageNum, baseUrl = location.href) {
    if (!href || href === '#' || href.startsWith('javascript:')) return null;
    const targetStr = String(targetPageNum);
    try {
      const u = new URL(href, baseUrl);
      if (u.searchParams.has('page')) {
        u.searchParams.set('page', targetStr);
        return u.href;
      }
      if (/\/(?:page|photos)\/\d+\/?$/i.test(u.pathname)) {
        u.pathname = u.pathname.replace(/\/(\d+)(\/?)$/, `/${targetStr}$2`);
        return u.href;
      }
    } catch (_) {}
    return null;
  }

  function parsePageNumFromHref(href, baseUrl = location.href) {
    if (!href || href === '#' || href.startsWith('javascript:')) return null;
    try {
      const u = new URL(href, baseUrl);
      const p = parseInt(u.searchParams.get('page') || '', 10);
      if (Number.isFinite(p) && p > 0) return p;
      const m = u.pathname.match(/\/(?:page|photos)\/(\d+)\/?$/i);
      if (m) return parseInt(m[1], 10);
    } catch (_) {}
    return null;
  }

  function findPageUrlInDocument(doc, targetPageNum, baseUrl = location.href) {
    const targetStr = String(targetPageNum);
    const links = Array.from(doc.querySelectorAll('.paging a.paging__pager'));
    for (const a of links) {
      const txt = (a.textContent || '').trim();
      const href = a.getAttribute('href');
      if (txt === targetStr && href && href !== '#' && !href.startsWith('javascript:')) {
        try { return new URL(href, baseUrl).href; }
        catch (_) {}
      }
    }
    for (const a of links) {
      const built = buildPageUrlFromHref(a.getAttribute('href'), targetPageNum, baseUrl);
      if (built) return built;
    }
    return null;
  }

  function updatePagingHighlights() {
    const basePage = multiPageState.basePageNum;
    const extras = multiPageState.loadedExtraPages;
    const hasExtras = currentSettings.multiPageEnabled && extras.length > 0;
    const endPage = hasExtras ? Math.max(basePage, ...extras) : basePage;

    document.querySelectorAll('.paging').forEach(pagingEl => {
      if (!pagingEl.dataset.jpOrigHtml) {
        pagingEl.dataset.jpOrigHtml = pagingEl.innerHTML;
      }

      if (!hasExtras) {
        if (pagingEl.dataset.jpModified === '1') {
          pagingEl.innerHTML = pagingEl.dataset.jpOrigHtml;
          delete pagingEl.dataset.jpModified;
        }
        return;
      }

      // Sempre parte do HTML original da barra para garantir idempotência ao trocar
      // a quantidade de páginas (ex: 2 -> 5 -> 3 páginas).
      pagingEl.innerHTML = pagingEl.dataset.jpOrigHtml;
      pagingEl.dataset.jpModified = '1';

      const pagers = Array.from(pagingEl.querySelectorAll('a.paging__pager, span.paging__pager'));
      if (!pagers.length) return;

      let templateHref = null;
      let maxPageNum = Infinity;
      let lastJumpEl = null;

      pagers.forEach(el => {
        const txt = (el.textContent || '').trim();
        const href = el.getAttribute('href');
        if (!templateHref && href && buildPageUrlFromHref(href, 2, location.href)) {
          templateHref = href;
        }
        if (txt === '>>' || txt === '»' || txt.toLowerCase() === 'last') {
          lastJumpEl = el;
          const parsedMax = parsePageNumFromHref(href, location.href);
          if (parsedMax) maxPageNum = parsedMax;
        }
      });

      const activeEl = pagingEl.querySelector('a.paging__pager--active, span.paging__pager--active');
      if (activeEl) {
        activeEl.textContent = `${basePage}\u2013${endPage}`;
        activeEl.classList.add('jp-pager-range');
        activeEl.setAttribute('title', t('showingPagesRange', basePage, endPage));
      }

      // Remove os botões das páginas extras que já estão abertas nesta tela
      // e conta quantos slots à frente foram liberados.
      let removedSlots = 0;
      let highestRemainingForward = endPage;
      let sampleLinkEl = null;
      let sampleParent = null;

      pagers.forEach(el => {
        if (el === activeEl || el === lastJumpEl) return;
        const txt = (el.textContent || '').trim();
        if (!/^\d+$/.test(txt)) return;
        const num = parseInt(txt, 10);
        if (!sampleLinkEl && el.tagName === 'A') {
          sampleLinkEl = el;
          sampleParent = el.parentElement;
        }
        if (num > basePage && num <= endPage) {
          removedSlots++;
          const directChild = el.parentElement === pagingEl ? el : el.closest('.paging > *');
          // Se o link é o único pager dentro de um wrapper (ex: <li><a>26</a></li>),
          // remove o wrapper inteiro; se vários links compartilham o mesmo container
          // (ex: <div class="paging__inner"><a>26</a><a>27</a></div>), remove só o <a>.
          if (directChild && directChild !== pagingEl && directChild.querySelectorAll('a.paging__pager, span.paging__pager').length === 1) {
            directChild.remove();
          } else {
            el.remove();
          }
        } else if (num > endPage) {
          if (num > highestRemainingForward) highestRemainingForward = num;
        }
      });

      if (removedSlots > 0 && templateHref) {
        let nextNum = highestRemainingForward + 1;
        const jumpWrapper = lastJumpEl && lastJumpEl.parentElement !== pagingEl && lastJumpEl.closest('.paging > *')?.querySelectorAll('a.paging__pager, span.paging__pager').length === 1
          ? lastJumpEl.closest('.paging > *')
          : lastJumpEl;
        const targetContainer = (jumpWrapper && jumpWrapper.parentElement) || sampleParent || pagingEl;
        const sampleWrapper = sampleLinkEl && sampleLinkEl.parentElement !== targetContainer && sampleLinkEl.parentElement !== pagingEl
          ? sampleLinkEl.parentElement
          : null;

        for (let i = 0; i < removedSlots; i++) {
          if (nextNum > maxPageNum) break;
          const nextHref = buildPageUrlFromHref(templateHref, nextNum, location.href);
          if (!nextHref) break;
          const link = sampleLinkEl ? sampleLinkEl.cloneNode(false) : document.createElement('a');
          link.className = 'paging__pager';
          link.removeAttribute('title');
          link.setAttribute('href', nextHref);
          link.textContent = String(nextNum);

          let nodeToInsert = link;
          if (sampleWrapper) {
            const w = sampleWrapper.cloneNode(false);
            w.appendChild(link);
            nodeToInsert = w;
          }

          if (jumpWrapper && jumpWrapper.parentElement === targetContainer) {
            targetContainer.insertBefore(nodeToInsert, jumpWrapper);
          } else {
            targetContainer.appendChild(nodeToInsert);
          }
          nextNum++;
        }
      }

      if (lastJumpEl && Number.isFinite(maxPageNum) && endPage >= maxPageNum) {
        lastJumpEl.style.display = 'none';
      }
    });
  }

  function loadPageDocumentFast(pageUrl) {
    const cachedHtml = getCachedPageHtml(pageUrl);
    if (cachedHtml) {
      const parsedDoc = new DOMParser().parseFromString(cachedHtml, 'text/html');
      return Promise.resolve({ doc: parsedDoc, fromCache: true });
    }

    return new Promise((resolve, reject) => {
      const iframe = document.createElement('iframe');
      iframe.setAttribute('sandbox', 'allow-same-origin');
      iframe.setAttribute('aria-hidden', 'true');
      iframe.tabIndex = -1;
      iframe.style.cssText = 'position:fixed;width:0;height:0;border:0;opacity:0;pointer-events:none;left:-9999px;top:-9999px;';

      let settled = false;
      let pollId = null;

      const cleanup = () => {
        if (pollId) { clearInterval(pollId); pollId = null; }
        try { iframe.contentWindow?.stop?.(); } catch (_) {}
        try { iframe.src = 'about:blank'; } catch (_) {}
        try { iframe.remove(); } catch (_) {}
      };

      const tryExtract = (isFinalLoad = false) => {
        if (settled) return;
        try {
          const idoc = iframe.contentDocument;
          if (!idoc) return;
          const href = idoc.location?.href || '';
          // Ignora o documento about:blank inicial antes da navegação começar
          if (!href || href === 'about:blank') return;

          const container = getResultsContainer(idoc);
          if (!container && idoc.body) {
            const bodyText = (idoc.body.textContent || '').trim();
            if (/rate\s*limit\s*exceeded/i.test(bodyText)) {
              settled = true;
              clearTimeout(timer);
              cleanup();
              const rlErr = new Error('Rate limit exceeded');
              rlErr.code = 'RATE_LIMIT';
              reject(rlErr);
              return;
            }
          }

          const pagings = idoc.querySelectorAll('.paging');
          // Assim que o segundo .paging aparece (ou o DOM chega em interactive/complete),
          // todo o bloco #results já foi parseado no HTML — não esperamos as imagens!
          const resultsFullyParsed = Boolean(
            container && (pagings.length >= 2 || idoc.readyState === 'interactive' || idoc.readyState === 'complete' || isFinalLoad)
          );

          if (resultsFullyParsed) {
            settled = true;
            clearTimeout(timer);
            const html = container.outerHTML;
            cleanup();
            setCachedPageHtml(pageUrl, html);
            const parsedDoc = new DOMParser().parseFromString(html, 'text/html');
            resolve({ doc: parsedDoc, fromCache: false });
          } else if (isFinalLoad && idoc.readyState === 'complete') {
            settled = true;
            clearTimeout(timer);
            cleanup();
            reject(new Error('No results container in loaded page'));
          }
        } catch (_) {}
      };

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new Error('Timeout loading page'));
      }, 10000);

      pollId = setInterval(() => tryExtract(false), 20);
      iframe.addEventListener('load', () => tryExtract(true));
      iframe.addEventListener('error', () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        cleanup();
        reject(new Error('Iframe load error'));
      });

      iframe.src = pageUrl;
      (document.body || document.documentElement).appendChild(iframe);
    });
  }

  function appendCardsFromDoc(pageNum, doc) {
    const results = getResultsContainer();
    const fetchedResults = getResultsContainer(doc) || doc.body;
    if (!results || !fetchedResults) return 0;

    const existingIds = new Set(
      Array.from(results.querySelectorAll('.result[data-photo]'))
        .map(el => el.getAttribute('data-photo'))
        .filter(Boolean)
    );

    const newCards = [];
    fetchedResults.querySelectorAll('.result[data-photo]').forEach(card => {
      if (card.classList.contains('result--adv')) return;
      const photoId = card.getAttribute('data-photo');
      if (photoId && existingIds.has(photoId)) return;
      if (photoId) existingIds.add(photoId);
      const imported = document.importNode(card, true);
      imported.dataset.jpExtraPage = String(pageNum);
      newCards.push(imported);
    });

    if (newCards.length > 0) {
      if (observerRef) observerRef.disconnect();
      try {
        const fragment = document.createDocumentFragment();
        newCards.forEach(c => fragment.appendChild(c));
        results.appendChild(fragment);
      } finally {
        if (observerRef && observeTarget) {
          observerRef.observe(observeTarget, { childList: true, subtree: true });
        }
      }
    }
    return newCards.length;
  }

  function waitForMainResultsParsed() {
    if (document.readyState !== 'loading' || document.querySelectorAll('.paging').length >= 2) {
      return Promise.resolve();
    }
    return new Promise(resolve => {
      const done = () => {
        clearInterval(iv);
        document.removeEventListener('DOMContentLoaded', done);
        resolve();
      };
      const iv = setInterval(() => {
        if (document.readyState !== 'loading' || document.querySelectorAll('.paging').length >= 2) {
          done();
        }
      }, 15);
      document.addEventListener('DOMContentLoaded', done, { once: true });
    });
  }

  async function ensureExtraPagesLoaded(desiredExtraPages) {
    if (multiPageState.loading || desiredExtraPages <= multiPageState.loadedExtraPages.length) return;
    multiPageState.loading = true;
    const gen = multiPageState.generation;

    try {
      const pagesToLoad = [];
      for (let offset = 1; offset <= desiredExtraPages; offset++) {
        const pageNum = multiPageState.basePageNum + offset;
        if (multiPageState.loadedExtraPages.includes(pageNum)) continue;
        const pageUrl = findPageUrlInDocument(document, pageNum, location.href);
        if (pageUrl) pagesToLoad.push({ pageNum, pageUrl });
      }

      if (!pagesToLoad.length) return;

      // Aguarda o fechamento do bloco #results da página atual antes de anexar,
      // garantindo que os cards extras entrem na ordem correta após o 52º card.
      await waitForMainResultsParsed();

      let fetchedNetworkCount = 0;

      for (const { pageNum, pageUrl } of pagesToLoad) {
        if (gen !== multiPageState.generation || !currentSettings.multiPageEnabled) break;

        // Se a página não está em cache e já fizemos uma requisição de rede nesta leva,
        // aguarda um pequeno intervalo educado para não disparar o rate limit do JetPhotos.
        const isCached = Boolean(getCachedPageHtml(pageUrl));
        if (!isCached && fetchedNetworkCount > 0) {
          await new Promise(r => setTimeout(r, EXTRA_PAGE_NET_DELAY_MS));
          if (gen !== multiPageState.generation || !currentSettings.multiPageEnabled) break;
        }

        let result;
        try {
          result = await loadPageDocumentFast(pageUrl);
        } catch (err) {
          if (err && err.code === 'RATE_LIMIT') {
            showLikeToast(t('rateLimitPaused'));
          }
          break;
        }

        if (!result || gen !== multiPageState.generation || !currentSettings.multiPageEnabled) break;
        if (!result.fromCache) fetchedNetworkCount++;

        const added = appendCardsFromDoc(pageNum, result.doc);
        if (added > 0 && !multiPageState.loadedExtraPages.includes(pageNum)) {
          multiPageState.loadedExtraPages.push(pageNum);
          multiPageState.loadedExtraPages.sort((a, b) => a - b);
          updatePagingHighlights();
          refresh();
        }
      }
    } finally {
      if (gen === multiPageState.generation) {
        multiPageState.loading = false;
        updatePagingHighlights();
        refresh();
      }
    }
  }

  function removeExtraPagesAbove(maxExtraPagesCount) {
    const pagesToKeep = new Set(multiPageState.loadedExtraPages.slice(0, maxExtraPagesCount).map(String));
    const removedAny = multiPageState.loadedExtraPages.length > maxExtraPagesCount;
    document.querySelectorAll('[data-jp-extra-page]').forEach(el => {
      if (!pagesToKeep.has(el.dataset.jpExtraPage)) {
        el.remove();
      }
    });
    multiPageState.loadedExtraPages = multiPageState.loadedExtraPages.slice(0, maxExtraPagesCount);
    updatePagingHighlights();
    if (removedAny) refresh();
  }

  function syncMultiPageLoader() {
    if (isQueuePage() || isSinglePhotoPage()) return;
    const hasPaging = Boolean(document.querySelector('.paging a.paging__pager'));
    if (!hasPaging) return;

    injectMultiPageStyles();
    document.getElementById('jp-multi-page-bar')?.remove();
    document.querySelectorAll('.jp-extra-page-divider').forEach(el => el.remove());

    if (!multiPageState.initialized) {
      multiPageState.initialized = true;
      multiPageState.basePageNum = detectCurrentPageNumber(document, location.href);
    }

    if (!currentSettings.multiPageEnabled) {
      multiPageState.generation++;
      multiPageState.loading = false;
      removeExtraPagesAbove(0);
      return;
    }

    const desiredTotalPages = Math.max(1, Math.round(normalizePhotosPerPage(currentSettings.photosPerPage) / 52));
    const desiredExtraPages = desiredTotalPages - 1;
    const currentExtraPages = multiPageState.loadedExtraPages.length;

    if (currentExtraPages > desiredExtraPages) {
      multiPageState.generation++;
      multiPageState.loading = false;
      removeExtraPagesAbove(desiredExtraPages);
    } else if (currentExtraPages < desiredExtraPages) {
      void ensureExtraPagesLoaded(desiredExtraPages);
    } else {
      updatePagingHighlights();
    }
  }

  // Pré-busca antecipada: como o primeiro .paging fica no TOPO da página
  // (antes mesmo dos 52 cards e dos scripts pesados do rodapé), começamos a
  // buscar a Página 2 em paralelo assim que o .paging do topo aparece no DOM!
  (function startEarlyMultiPagePrefetch() {
    if (isQueuePage() || isSinglePhotoPage()) return;
    const syncMp = readSyncMultiPageSettings();
    currentSettings.multiPageEnabled = syncMp.multiPageEnabled;
    currentSettings.photosPerPage = syncMp.photosPerPage;
    if (!syncMp.multiPageEnabled) return;

    const tryEarlyStart = () => {
      if (multiPageState.initialized) return true;
      if (document.body && document.querySelector('.paging a.paging__pager')) {
        syncMultiPageLoader();
        return true;
      }
      return false;
    };

    if (tryEarlyStart()) return;
    const earlyPoll = setInterval(() => {
      if (tryEarlyStart() || document.readyState !== 'loading') {
        clearInterval(earlyPoll);
      }
    }, 20);
  })();

  // =======================================================================
  // MOBILE SELECT ENHANCER
  // -----------------------------------------------------------------------
  // Na página de upload (/addphotos/), o site usa Chosen.js que no PC cria
  // um dropdown com busca, mas no mobile desabilita e usa o <select> nativo.
  // Com 1210 fabricantes ou 307 países, rolar manualmente é inviável.
  // Este enhancer substitui esses selects por um input com autocomplete
  // otimizado pra toque: campo grande, opções com altura de 44px, filtro
  // em tempo real, e dispara change no <select> original pra manter os
  // selects dependentes funcionando (aeroporto depende de país, modelo
  // depende de fabricante, etc).
  // =======================================================================

  function isAddPhotosPage() {
    return location.pathname.startsWith('/addphotos/');
  }

  function isMobileDevice() {
    if (navigator.userAgentData && typeof navigator.userAgentData.mobile === 'boolean') {
      if (navigator.userAgentData.mobile) return true;
    }
    const ua = navigator.userAgent || '';
    if (/Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini|Mobile|Tablet/i.test(ua)) {
      return true;
    }
    // iPadOS requesting desktop site reports MacIntel with multi-touch and coarse primary pointer.
    if (/Macintosh|MacIntel/i.test(ua) && navigator.maxTouchPoints > 1) {
      return Boolean(window.matchMedia?.('(pointer: coarse) and (hover: none)')?.matches);
    }
    return false;
  }

  // IDs dos selects que o enhancer vai melhorar. Incluídos tanto os que
  // têm centenas de opções quanto os dinâmicos que podem crescer.
  const ENHANCER_TARGET_IDS = [
    'modal-correct-info-location-country',
    'modal-correct-info-location-airport',
    'modal-correct-info-aircraft-manu',
    'modal-correct-info-aircraft-type',
    'modal-correct-info-aircraft-model',
    'modal-correct-info-airline-category',
    'modal-correct-info-airline-airline',
    'modal-correct-info-camera',
    'modal-correct-info-lens',
    'modal-hot-photo-select',
  ];

  function injectMobileEnhancerStyles() {
    if (document.getElementById('jp-mobile-enhancer-style')) return;
    const style = document.createElement('style');
    style.id = 'jp-mobile-enhancer-style';
    style.textContent = `
      .jp-enhancer-wrapper {
        position: relative;
        width: 100%;
      }
      .jp-enhancer-input {
        width: 100%;
        box-sizing: border-box;
        padding: 9px 36px 9px 10px;
        font-family: inherit;
        font-size: 16px;
        border: 1px solid #c8c8c8;
        border-radius: 6px;
        background: #fff;
        color: #222;
        outline: none;
        -webkit-appearance: none;
        appearance: none;
      }
      .jp-enhancer-clear {
        position: absolute;
        right: 4px;
        top: 50%;
        transform: translateY(-50%);
        width: 30px;
        height: 30px;
        border: 0;
        border-radius: 50%;
        background: transparent;
        color: #777;
        font-size: 18px;
        line-height: 1;
        display: none;
        align-items: center;
        justify-content: center;
        cursor: pointer;
        padding: 0;
      }
      .jp-enhancer-clear.jp-enhancer-clear-show {
        display: flex;
      }
      .jp-enhancer-clear:hover {
        background: rgba(0,0,0,.07);
        color: #222;
      }
      html.jp-site-dark-active .jp-enhancer-clear { color: #aaa; }
      html.jp-site-dark-active .jp-enhancer-clear:hover { background: rgba(255,255,255,.1); color: #fff; }
      .jp-enhancer-input:focus {
        border-color: #2c94e8;
        box-shadow: 0 0 0 2px rgba(44,148,232,.2);
      }
      .jp-enhancer-input::placeholder {
        color: #999;
      }
      .jp-enhancer-dropdown {
        display: none;
        position: absolute;
        top: 100%;
        left: 0;
        right: 0;
        max-height: 260px;
        overflow-y: auto;
        -webkit-overflow-scrolling: touch;
        background: #fff;
        border: 1px solid #c8c8c8;
        border-top: none;
        border-radius: 0 0 8px 8px;
        box-shadow: 0 6px 18px rgba(0,0,0,.18);
        z-index: 1000010;
      }
      .jp-enhancer-dropdown.jp-enhancer-open {
        display: block;
      }
      .jp-enhancer-option {
        padding: 12px 14px;
        font-size: 15px;
        color: #222;
        cursor: pointer;
        border-bottom: 1px solid #f0f0f0;
        min-height: 44px;
        box-sizing: border-box;
        display: flex;
        align-items: center;
      }
      .jp-enhancer-option:last-child {
        border-bottom: none;
      }
      .jp-enhancer-option:active,
      .jp-enhancer-option.jp-enhancer-active {
        background: #e8f4fd;
      }
      .jp-enhancer-option.jp-enhancer-selected {
        background: #d4edfc;
        font-weight: 600;
      }
      .jp-enhancer-no-results {
        padding: 14px;
        font-size: 14px;
        color: #999;
        text-align: center;
      }
      .jp-enhancer-spinner {
        display: inline-block;
        width: 20px;
        height: 20px;
        border: 2px solid #e0e0e0;
        border-top-color: #666;
        border-radius: 50%;
        animation: jp-enhancer-spin 0.6s linear infinite;
      }
      @keyframes jp-enhancer-spin {
        to { transform: rotate(360deg); }
      }
      .jp-enhancer-counter {
        padding: 8px 12px;
        font-size: 11px;
        color: #888;
        text-align: center;
        background: #f7f7f7;
        border-bottom: 1px solid #eee;
        position: sticky;
        top: 0;
        z-index: 2;
      }
      .jp-enhancer-group-label {
        padding: 8px 14px 4px;
        font-size: 11px;
        font-weight: 700;
        color: #666;
        text-transform: uppercase;
        letter-spacing: .5px;
        background: #f7f7f7;
        position: sticky;
        top: 0;
      }
      /* Modo escuro do site */
      html.jp-site-dark-active .jp-enhancer-input {
        background: #292929;
        color: #eee;
        border-color: #505050;
      }
      html.jp-site-dark-active .jp-enhancer-input::placeholder { color: #888; }
      html.jp-site-dark-active .jp-enhancer-input:focus { border-color: #4299dc; }
      html.jp-site-dark-active .jp-enhancer-dropdown {
        background: #292929;
        border-color: #505050;
      }
      html.jp-site-dark-active .jp-enhancer-option {
        color: #eee;
        border-bottom-color: #3a3a3a;
      }
      html.jp-site-dark-active .jp-enhancer-option:active,
      html.jp-site-dark-active .jp-enhancer-option.jp-enhancer-active { background: #1a4a6e; }
      html.jp-site-dark-active .jp-enhancer-option.jp-enhancer-selected { background: #1a5a8e; }
      html.jp-site-dark-active .jp-enhancer-group-label { background: #333; color: #aaa; }
      html.jp-site-dark-active .jp-enhancer-no-results { color: #777; }
      html.jp-site-dark-active .jp-enhancer-counter { background: #333; color: #888; border-bottom-color: #444; }
      html.jp-site-dark-active .jp-enhancer-spinner {
        border-color: #444;
        border-top-color: #aaa;
      }
      /* Esconde o select nativo e o Chosen container no mobile */
      .jp-enhancer-hidden-native {
        display: none !important;
      }
    `;
    document.head.appendChild(style);
  }

  // Lê todas as opções de um <select> (incluindo <optgroup>) e retorna
  // um array de { value, text, group }.
  function getSelectOptions(select) {
    const options = [];
    Array.from(select.children).forEach(child => {
      if (child.tagName === 'OPTGROUP') {
        const groupName = child.label || '';
        Array.from(child.children).forEach(opt => {
          if (opt.tagName === 'OPTION') {
            options.push({ value: opt.value, text: opt.textContent.trim(), group: groupName });
          }
        });
      } else if (child.tagName === 'OPTION') {
        options.push({ value: child.value, text: child.textContent.trim(), group: '' });
      }
    });
    return options;
  }

  // Cria o autocomplete pro select. O select original fica escondido;
  // o Chosen container (se existir) também. Nosso wrapper fica no lugar.
  function enhanceSelect(select) {
    if (select.dataset.jpEnhanced === '1') return;

    select.dataset.jpEnhanced = '1';

    const placeholder = select.dataset.placeholder
      || select.querySelector('option')?.textContent?.trim()
      || t('selectPlaceholder');

    select.style.display = 'none';

    const chosenContainer = select.parentElement?.querySelector('.chosen-container');
    if (chosenContainer) chosenContainer.style.display = 'none';

    const wrapper = document.createElement('div');
    wrapper.className = 'jp-enhancer-wrapper';

    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'jp-enhancer-input';
    input.placeholder = placeholder;
    input.autocomplete = 'off';
    input.setAttribute('autocapitalize', 'off');
    input.setAttribute('autocorrect', 'off');

    const selectedOption = select.querySelector(`option[value="${CSS.escape(select.value)}"]`);
    if (selectedOption && selectedOption.value && selectedOption.value !== '-1') {
      input.value = selectedOption.textContent.trim();
    }

    const clearBtn = document.createElement('button');
    clearBtn.type = 'button';
    clearBtn.className = 'jp-enhancer-clear';
    clearBtn.setAttribute('aria-label', t('clearLabel'));
    clearBtn.innerHTML = `<img class="jp-icon-light" src="${getExtensionURL('icons/close-dark.png')}" style="width:12px;height:12px;" alt=""><img class="jp-icon-dark" src="${getExtensionURL('icons/close-light.png')}" style="width:12px;height:12px;" alt="">`;

    function updateClearVisibility() {
      clearBtn.classList.toggle('jp-enhancer-clear-show', Boolean(input.value && !input.disabled));
    }

    const dropdown = document.createElement('div');
    dropdown.className = 'jp-enhancer-dropdown';

    wrapper.appendChild(input);
    wrapper.appendChild(clearBtn);
    wrapper.appendChild(dropdown);
    updateClearVisibility();

    select.parentElement.appendChild(wrapper);

    let allOptions = getSelectOptions(select);
    let isOpen = false;
    const MAX_RENDERED = 50;
    let renderTimer = null;

    function renderDropdown(filter) {
      if (renderTimer) { clearTimeout(renderTimer); renderTimer = null; }

      const query = (filter || '').toLowerCase().trim();

      dropdown.innerHTML = `<div class="jp-enhancer-no-results"><div class="jp-enhancer-spinner"></div></div>`;

      // Yield briefly so the spinner paints before filtering large option lists.
      renderTimer = setTimeout(() => {
        renderTimer = null;
        dropdown.innerHTML = '';

        const filtered = allOptions.filter(opt => {
          if (!opt.value && !opt.text) return false;
          if (query && (opt.value === '-1' || opt.value === '')) return false;
          if (!query) return true;
          return opt.text.toLowerCase().includes(query);
        });

        if (!filtered.length) {
          const noResults = document.createElement('div');
          noResults.className = 'jp-enhancer-no-results';
          noResults.textContent = t('noResultsFound');
          dropdown.appendChild(noResults);
          return;
        }

        const toRender = filtered.slice(0, MAX_RENDERED);
        const hasMore = filtered.length > MAX_RENDERED;

        const fragment = document.createDocumentFragment();

        if (hasMore) {
          const counter = document.createElement('div');
          counter.className = 'jp-enhancer-counter';
          counter.textContent = t('showingFilteredCount', MAX_RENDERED, filtered.length);
          fragment.appendChild(counter);
        }

        let currentGroup = null;
        toRender.forEach(opt => {
          if (opt.group && opt.group !== currentGroup) {
            currentGroup = opt.group;
            const groupLabel = document.createElement('div');
            groupLabel.className = 'jp-enhancer-group-label';
            groupLabel.textContent = opt.group;
            fragment.appendChild(groupLabel);
          }

          const optionEl = document.createElement('div');
          optionEl.className = 'jp-enhancer-option';
          if (opt.value === select.value) optionEl.classList.add('jp-enhancer-selected');
          optionEl.textContent = opt.text;
          optionEl.dataset.value = opt.value;
          optionEl.dataset.text = opt.text;
          fragment.appendChild(optionEl);
        });

        dropdown.appendChild(fragment);
      }, 10);
    }

    // Event delegation: um único listener no dropdown em vez de um por opção
    dropdown.addEventListener('click', (e) => {
      const optionEl = e.target.closest('.jp-enhancer-option');
      if (!optionEl) return;
      const opt = { value: optionEl.dataset.value, text: optionEl.dataset.text };
      selectOption(opt);
    });
    dropdown.addEventListener('touchstart', (e) => {
      const optionEl = e.target.closest('.jp-enhancer-option');
      if (optionEl) optionEl.classList.add('jp-enhancer-active');
    }, { passive: true });
    dropdown.addEventListener('touchend', (e) => {
      const optionEl = e.target.closest('.jp-enhancer-option');
      if (optionEl) optionEl.classList.remove('jp-enhancer-active');
    }, { passive: true });

    function selectOption(opt) {
      // Atualiza o select original
      select.value = opt.value;
      input.value = opt.text;
      updateClearVisibility();
      closeDropdown();
      // Dispara change pro site atualizar selects dependentes
      // (aeroporto depende de país, modelo depende de fabricante, etc)
      select.dispatchEvent(new Event('change', { bubbles: true }));
    }

    function openDropdown(initialFilter) {
      if (select.disabled) return;
      isOpen = true;
      renderDropdown(initialFilter !== undefined ? initialFilter : input.value);
      dropdown.classList.add('jp-enhancer-open');
    }

    function closeDropdown() {
      isOpen = false;
      dropdown.classList.remove('jp-enhancer-open');
      // Restaura o texto da opção selecionada
      const selected = allOptions.find(o => o.value === select.value);
      if (selected && selected.value && selected.value !== '-1') input.value = selected.text;
      else if (!select.value || select.value === '-1') input.value = '';
      updateClearVisibility();
    }

    clearBtn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      input.value = '';
      updateClearVisibility();
      input.focus();
      openDropdown('');
    });

    // Eventos do input: se o campo já mostra o item selecionado, abre mostrando
    // todas as opções em vez de filtrar só pelo item atual.
    input.addEventListener('focus', () => {
      const selected = allOptions.find(o => o.value === select.value);
      const isShowingSelected = Boolean(selected && input.value.trim() === selected.text);
      openDropdown(isShowingSelected ? '' : input.value);
    });

    // Debounce no filtro: espera 150ms antes de renderizar, pra não
    // travar o celular filtrando a cada tecla pressionada.
    let filterTimer = null;
    input.addEventListener('input', () => {
      updateClearVisibility();
      if (filterTimer) clearTimeout(filterTimer);
      filterTimer = setTimeout(() => {
        renderDropdown(input.value);
        if (!isOpen) openDropdown(input.value);
      }, 150);
    });

    // Fecha ao clicar fora (removido automaticamente se o select sair do DOM)
    const onOutsideClick = (e) => {
      if (!wrapper.contains(e.target)) {
        closeDropdown();
      }
    };
    document.addEventListener('click', onOutsideClick);

    // Re-renderiza quando o select é desabilitado/habilitado (muda estado
    // de selects dependentes após seleção do pai)
    const selectObserver = new MutationObserver(() => {
      if (select.disabled) {
        input.disabled = true;
        input.placeholder = placeholder;
        input.value = '';
        closeDropdown();
      } else {
        input.disabled = false;
      }
      // Recarrega as opções (podem ter sido adicionadas via AJAX)
      allOptions = getSelectOptions(select);
      if (isOpen) renderDropdown(input.value);
      // Atualiza o texto do input com a opção selecionada
      const selected = allOptions.find(o => o.value === select.value);
      if (selected && selected.value && selected.value !== '-1') {
        input.value = selected.text;
      }
      updateClearVisibility();
    });
    selectObserver.observe(select, { childList: true, attributes: true, subtree: true });

    // Mantém o input sincronizado quando o select é atualizado externamente
    // (autofill do site, outro script, etc). O autofill nem sempre dispara
    // o evento 'change', então fazemos polling do valor do select.
    let lastSelectValue = select.value;

    function syncInputFromSelect() {
      if (select.value === lastSelectValue) return;
      lastSelectValue = select.value;
      // Recarrega opções (podem ter sido adicionadas via AJAX pelo autofill)
      allOptions = getSelectOptions(select);
      const selected = allOptions.find(o => o.value === select.value);
      if (selected && selected.value && selected.value !== '-1') {
        input.value = selected.text;
      } else if (!select.value || select.value === '-1') {
        input.value = '';
      }
      updateClearVisibility();
    }

    select.addEventListener('change', syncInputFromSelect);

    // Polling a cada 500ms — pega mudanças que não disparam 'change'
    // (autofill do site, scripts externos, etc) e limpa recursos se o select sair do DOM
    const pollInterval = setInterval(() => {
      if (!document.contains(select)) {
        clearInterval(pollInterval);
        document.removeEventListener('click', onOutsideClick);
        selectObserver.disconnect();
        return;
      }
      syncInputFromSelect();
    }, 500);
  }

  function initMobileSelectEnhancer() {
    // Só ativa no mobile/tablet
    if (!isMobileDevice()) return;

    // Espera o DOM carregar completamente (o Chosen.js precisa ter
    // rodado primeiro pra a gente poder esconder o container dele)
    function tryEnhance() {
      injectMobileEnhancerStyles();
      let enhanced = 0;
      ENHANCER_TARGET_IDS.forEach(id => {
        const select = document.getElementById(id);
        if (select && select.dataset.jpEnhanced !== '1') {
          enhanceSelect(select);
          enhanced++;
        }
      });
      return enhanced;
    }

    // Tenta imediatamente; se os selects ainda não existem, tenta de novo
    // em intervalos curtos (o Chosen pode demorar pra inicializar).
    if (tryEnhance() === 0) {
      let attempts = 0;
      const retry = setInterval(() => {
        attempts++;
        if (tryEnhance() > 0 || attempts >= 20) {
          clearInterval(retry);
        }
      }, 300);
    }
  }

  // Botão flutuante Voltar ao Topo (One UI Clean — aparece ao rolar a página)
  let backToTopInitialized = false;
  function initBackToTopButton() {
    if (backToTopInitialized || !document.body) return;
    backToTopInitialized = true;
    document.getElementById('jp-back-to-top-btn')?.remove();

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.id = 'jp-back-to-top-btn';
    btn.title = t('backToTop');
    btn.setAttribute('aria-label', t('backToTop'));
    btn.innerHTML = `<img class="jp-icon-light" src="${getExtensionURL('icons/chevron-up-dark.png')}" alt=""><img class="jp-icon-dark" src="${getExtensionURL('icons/chevron-up-light.png')}" alt="">`;
    btn.addEventListener('click', () => {
      const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches;
      window.scrollTo({ top: 0, behavior: reduced ? 'auto' : 'smooth' });
    });
    document.body.appendChild(btn);

    const syncState = () => {
      const bubble = document.getElementById('jp-like-widget-bubble');
      const hasVisibleBubble = Boolean(bubble && !bubble.classList.contains('jp-bubble-hidden'));
      const y = Math.max(window.scrollY || 0, document.documentElement.scrollTop || 0, document.body?.scrollTop || 0);
      btn.classList.toggle('jp-btt-with-bubble', hasVisibleBubble);
      btn.classList.toggle('jp-btt-visible', y > 420);
    };
    window.addEventListener('scroll', syncState, { passive: true });
    window.addEventListener('resize', syncState, { passive: true });
    syncState();
  }

  async function init() {
    // Dispara o carregamento das páginas extras e a troca do e-mail pelo nome
    // IMEDIATAMENTE usando o espelho síncrono do localStorage (0ms).
    const syncMp = readSyncMultiPageSettings();
    currentSettings.multiPageEnabled = syncMp.multiPageEnabled;
    currentSettings.photosPerPage = syncMp.photosPerPage;
    currentSettings.hideEmailHeader = readSyncHideEmail();
    syncHeaderDisplayName();
    if (!isQueuePage() && !isSinglePhotoPage()) {
      syncMultiPageLoader();
    }

    const [settings, updateState] = await Promise.all([
      getSettings(),
      getExtensionStorage([JP_RELEASE_INFO_KEY, JP_RELEASE_NOTICE_KEY, JP_RELEASE_SNOOZE_KEY, JP_RELEASE_CHECK_META_KEY])
    ]);
    currentSettings = settings;
    currentUpdateRelease = updateState[JP_RELEASE_INFO_KEY] || null;
    currentUpdateNoticeShownVersion = String(updateState[JP_RELEASE_NOTICE_KEY] || '');
    currentUpdateSnoozeUntilMs = Number(updateState[JP_RELEASE_SNOOZE_KEY] || 0);
    const releaseMeta = updateState[JP_RELEASE_CHECK_META_KEY] || {};
    currentUpdateLastCheckedMs = Number(releaseMeta.lastSuccessfulCheckAtMs || releaseMeta.lastAttemptAtMs || 0);

    applySiteDarkMode(currentSettings.siteDarkMode);
    syncHeaderDisplayName();
    // O tema (classe no <html> + CSS) já está valendo aqui — seguro revelar
    // a página agora, sem flash do tema claro original. Se o modo escuro
    // estiver desligado, isso é um no-op (a classe de preload nunca foi
    // adicionada).
    removePreloadHide();

    // A extensão agora carrega em TODAS as páginas do jetphotos.com (veja
    // o manifest.json). O header é global; ferramentas contextuais ficam
    // separadas da navegação para não transformar o menu em um painel.
    // isQueue tem prioridade (queue.php também "bate" em getPageContextLabel,
    // mas não tem botões de curtir — são corpos mutuamente exclusivos).
    // Fora das duas, o painel abre compacto e serve apenas como acesso ao
    // JetPhotos+; o estimador mantém suas configurações próprias em queue.php.
    const isQueue = isQueuePage();
    const isSinglePhoto = isSinglePhotoPage();
    const isPhotoContext = !isQueue && (isSinglePhoto || Boolean(getPageContextLabel()) || document.querySelectorAll('img[alt="Like"], img[title="Like"]').length > 0);

    const panelBuilt = buildPanel(isPhotoContext, isQueue);
    if (panelBuilt === false) {
      let attempts = 0;
      const retryHeader = setInterval(() => {
        attempts++;
        const target = findHeaderIntegrationTarget();
        if (target || attempts >= 30) {
          clearInterval(retryHeader);
          if (target && !panelEl) {
            const rebuilt = buildPanel(isPhotoContext, isQueue);
            if (rebuilt !== false && isPhotoContext) {
              scheduleRefresh();
              void syncLikedPhotosFromAccount();
            }
          }
        }
      }, 200);
    }

    // As ferramentas de página inicializam independentemente do atraso do header,
    // evitando que curtidas, fila ou selects mobile deixem de funcionar se o header
    // demorar a montar ou mudar.
    if (isPhotoContext) {
      wireLikeSync();
      refresh();
      if (!isSinglePhoto) {
        void syncLikedPhotosFromAccount();
      }
      observeTarget =
        document.querySelector('#results') ||
        document.querySelector('.results') ||
        document.querySelector('#search-results') ||
        document.querySelector('.search-results') ||
        document.querySelector('main') ||
        document.body;

      observerRef = new MutationObserver(() => scheduleRefresh());
      observerRef.observe(observeTarget, { childList: true, subtree: true });

      if (!isSinglePhoto) {
        syncMultiPageLoader();
      }
    }

    if (isQueue && currentSettings.queueEstimatorEnabled) {
      initQueueEstimator();
    }

    if (isAddPhotosPage()) {
      initMobileSelectEnhancer();
    }

    initBackToTopButton();

    // Dispara verificação automática condicional (ETag 304) no background sem
    // consumir cota da API do GitHub, mantendo avisos de nova versão sempre em dia.
    void sendExtensionMessage({ type: 'jp-ensure-update-check' });
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') {
        void sendExtensionMessage({ type: 'jp-ensure-update-check' });
      }
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
