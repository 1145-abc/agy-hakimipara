// Wallpaper Engine (431960) & agy-wallpaper-prism 双模动态壁纸舞台与壁纸库选择器 (public/views/wallpaper-prism.js)
(function () {
  var root = document.documentElement;
  var WP_ACTIVE_CACHE_KEY = 'agy-hakimipara-wp-active';

  var popStatusBadge = document.getElementById('wpPopStatusBadge');
  var prismSyncBar = document.getElementById('wpPrismSyncBar');
  var prismSyncTitle = document.getElementById('wpPrismSyncTitle');
  var prismSyncSub = document.getElementById('wpPrismSyncSub');
  var prismSyncBtn = document.getElementById('wpPrismSyncBtn');
  var activeCard = document.getElementById('wpActiveCard');
  var activeKindPill = document.getElementById('wpActiveKindPill');
  var activeTitleEl = document.getElementById('wpActiveTitle');
  var quickMuteBtn = document.getElementById('wpQuickMuteBtn');
  var clearActiveBtn = document.getElementById('wpClearActiveBtn');
  var passThroughRow = document.getElementById('wpPassThroughRow');
  var passThroughChk = document.getElementById('wpPassThroughChk');
  var openGalleryBtn = document.getElementById('wpOpenGalleryBtn');

  var modal = document.getElementById('wpGalleryModal');
  var modalSub = document.getElementById('wpModalSub');
  var modalPrismSyncBtn = document.getElementById('wpModalPrismSyncBtn');
  var rescanBtn = document.getElementById('wpRescanBtn');
  var modalCloseBtn = document.getElementById('wpModalCloseBtn');
  var kindTabs = document.getElementById('wpKindTabs');
  var searchInput = document.getElementById('wpSearchInput');
  var foldersCount = document.getElementById('wpFoldersCount');
  var folderPathInput = document.getElementById('wpFolderPathInput');
  var addFolderBtn = document.getElementById('wpAddFolderBtn');
  var folderChips = document.getElementById('wpFolderChips');
  var galleryGrid = document.getElementById('wpGalleryGrid');
  var galleryEmpty = document.getElementById('wpGalleryEmpty');
  var modalMuteChk = document.getElementById('wpModalMuteChk');
  var volumeRange = document.getElementById('wpVolumeRange');
  var volumeVal = document.getElementById('wpVolumeVal');
  var pauseHiddenChk = document.getElementById('wpPauseHiddenChk');
  var interactiveWebChk = document.getElementById('wpInteractiveWebChk');
  var slideIntervalSelect = document.getElementById('wpSlideIntervalSelect');

  var currentStatus = null;
  var libraryItems = [];
  var currentKindFilter = 'all';
  var searchTimer = 0;
  var stageRenderGen = 0;
  var activeObjectUrls = [];
  var thumbObjectUrlMap = new Map();
  var mcpThumbQueue = [];
  var mcpThumbInFlight = 0;
  var MCP_THUMB_CONCURRENCY = 3;
  var slideshowTimer = 0;
  var currentSlideIdx = 0;
  var activeSlideshowRunner = null;
  var currentSlideObjectUrl = '';
  var degradedVideoPreview = false;
  var prismPollTimer = 0;
  var lastRenderedSig = '';
  var activeWebItemId = '';
  var activeWebAssetCache = new Map();
  var activeWebAssetInFlight = new Map();

  function isMcpRpcEnv() {
    return Boolean(window.__CAT_MCP_APP__ || (window.__CAT_SIDECAR__ && window.__CAT_SIDECAR__.mcpApp));
  }

  function isAntigravityEmbedded() {
    return Boolean(isMcpRpcEnv() || window.__CAT_SIDECAR__);
  }

  function buildDirectMediaUrl(itemId, slot, slideIndex) {
    var qs = 'id=' + encodeURIComponent(itemId) + '&slot=' + encodeURIComponent(slot || 'primary');
    if (slideIndex !== undefined && slideIndex !== null) {
      qs += '&index=' + encodeURIComponent(String(slideIndex));
    }
    var sidecarBoot = window.__CAT_SIDECAR__ || null;
    var locParams = null;
    try { locParams = new URLSearchParams(window.location.search || ''); } catch (e) {}
    var consoleTok = (sidecarBoot && sidecarBoot.consoleToken && sidecarBoot.consoleToken !== 'mcp-app-managed' ? sidecarBoot.consoleToken : '')
      || (typeof safeStorageGet === 'function' ? (safeStorageGet('consoleToken') || safeStorageGet('qq_bridge_console_token')) : '')
      || ((!sidecarBoot || !sidecarBoot.embedded) && locParams ? (locParams.get('token') || '') : '');
    var sidecarTok = (sidecarBoot && sidecarBoot.sidecarToken)
      || (locParams ? (locParams.get('sidecarToken') || '') : '')
      || (sidecarBoot && sidecarBoot.embedded && locParams ? (locParams.get('token') || '') : '');
    if (consoleTok) {
      qs += '&token=' + encodeURIComponent(consoleTok);
    }
    if (sidecarTok) {
      qs += '&sidecarToken=' + encodeURIComponent(sidecarTok);
    }
    return '/api/ui-prefs/wallpaper/media?' + qs;
  }

  function revokeStageObjectUrls() {
    while (activeObjectUrls.length > 0) {
      var u = activeObjectUrls.pop();
      try { URL.revokeObjectURL(u); } catch (e) {}
    }
  }

  function base64ToUint8Array(b64) {
    var clean = String(b64 || '').replace(/\s+/g, '');
    var bin = atob(clean);
    var arr = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i += 1) arr[i] = bin.charCodeAt(i);
    return arr;
  }

  function blobToDataUrl(blob) {
    return new Promise(function (resolve, reject) {
      if (typeof FileReader !== 'function') {
        reject(new Error('FileReader 不可用'));
        return;
      }
      var reader = new FileReader();
      reader.onload = function () { resolve(String(reader.result || '')); };
      reader.onerror = function () { reject(reader.error || new Error('DataURL 编码失败')); };
      reader.readAsDataURL(blob);
    });
  }

  async function fetchMcpChunkedBlobUrl(apiUrl, trackOnStage, preferDataUrl) {
    var meta = await api(apiUrl + (apiUrl.indexOf('?') >= 0 ? '&' : '?') + 'chunked=1');
    if (!meta || !meta.ok) return { ok: false, meta: meta };
    var mime = meta.mimeType || 'application/octet-stream';
    var wantDataUrl = Boolean(preferDataUrl || meta.mediaKind === 'image');
    if (typeof meta.inlineData === 'string' && meta.inlineData.length > 0) {
      var cleanInline = meta.inlineData.replace(/\s+/g, '');
      if (wantDataUrl) {
        var inlineDataUrl = 'data:' + mime + ';base64,' + cleanInline;
        return { ok: true, url: inlineDataUrl, dataUrl: inlineDataUrl, mimeType: mime, mediaKind: meta.mediaKind };
      }
      var inlineBlob = new Blob([base64ToUint8Array(cleanInline)], { type: mime });
      var inlineObjUrl = URL.createObjectURL(inlineBlob);
      if (trackOnStage !== false) activeObjectUrls.push(inlineObjUrl);
      return { ok: true, objectUrl: inlineObjUrl, mimeType: mime, mediaKind: meta.mediaKind };
    }
    var total = Number(meta.totalChunks) || 0;
    if (!meta.chunked || total <= 0) return { ok: false, meta: meta };
    if (wantDataUrl && total === 1) {
      var sep0 = apiUrl.indexOf('?') >= 0 ? '&' : '?';
      var cr0 = await api(apiUrl + sep0 + 'chunked=1&chunk=0');
      if (!cr0 || !cr0.ok || typeof cr0.data !== 'string') {
        throw new Error((cr0 && cr0.error) || '分块预览拉取失败');
      }
      var singleDataUrl = 'data:' + mime + ';base64,' + cr0.data.replace(/\s+/g, '');
      return { ok: true, url: singleDataUrl, dataUrl: singleDataUrl, mimeType: mime, mediaKind: meta.mediaKind };
    }
    var parts = new Array(total);
    var nextIdx = 0;
    var failed = null;
    var workers = [];
    var concurrency = Math.min(trackOnStage === false ? 2 : 3, total);
    async function worker() {
      while (!failed) {
        var idx = nextIdx++;
        if (idx >= total) break;
        var sep = apiUrl.indexOf('?') >= 0 ? '&' : '?';
        var cr = await api(apiUrl + sep + 'chunked=1&chunk=' + idx);
        if (!cr || !cr.ok || typeof cr.data !== 'string') {
          failed = new Error((cr && cr.error) || '分块媒体拉取失败');
          break;
        }
        parts[idx] = base64ToUint8Array(cr.data);
      }
    }
    for (var w = 0; w < concurrency; w += 1) workers.push(worker());
    await Promise.all(workers);
    if (failed) throw failed;
    var blob = new Blob(parts, { type: mime });
    if (wantDataUrl && total <= 24) {
      try {
        var multiDataUrl = await blobToDataUrl(blob);
        if (multiDataUrl) {
          return { ok: true, url: multiDataUrl, dataUrl: multiDataUrl, mimeType: mime, mediaKind: meta.mediaKind };
        }
      } catch (e) {}
    }
    var objUrl = URL.createObjectURL(blob);
    if (trackOnStage !== false) activeObjectUrls.push(objUrl);
    return { ok: true, objectUrl: objUrl, mimeType: mime, mediaKind: meta.mediaKind };
  }

  async function fetchWebBundleForEnv(itemId, myGen) {
    var baseApi = '/api/ui-prefs/wallpaper/web-bundle?id=' + encodeURIComponent(itemId);
    if (!isMcpRpcEnv()) {
      return await api(baseApi);
    }
    var meta = await api(baseApi + '&chunked=1');
    if (myGen !== stageRenderGen) return { ok: false, aborted: true };
    if (!meta || !meta.ok) return meta || { ok: false, error: 'Web 壁纸元数据读取失败' };
    if (typeof meta.html === 'string') return meta;
    var total = Math.max(1, Number(meta.totalChunks) || 1);
    var parts = new Array(total);
    var totalByteLen = 0;
    for (var idx = 0; idx < total; idx += 1) {
      if (myGen !== stageRenderGen) return { ok: false, aborted: true };
      var cr = await api(baseApi + '&chunked=1&chunk=' + idx);
      if (myGen !== stageRenderGen) return { ok: false, aborted: true };
      if (!cr || !cr.ok || typeof cr.data !== 'string') {
        return cr || { ok: false, error: 'Web 壁纸分块拉取失败' };
      }
      var bytes = base64ToUint8Array(cr.data);
      parts[idx] = bytes;
      totalByteLen += bytes.length;
    }
    var merged = new Uint8Array(totalByteLen);
    var offset = 0;
    for (var j = 0; j < parts.length; j += 1) {
      merged.set(parts[j], offset);
      offset += parts[j].length;
    }
    var html = '';
    if (typeof TextDecoder === 'function') {
      html = new TextDecoder('utf-8').decode(merged);
    } else {
      var blob = new Blob([merged], { type: 'text/html;charset=utf-8' });
      html = await blob.text();
    }
    return { ok: true, id: meta.id || itemId, title: meta.title || '', html: html };
  }

  async function applyDegradedPreviewFallback(activeItem, els, myGen, msg) {
    if (activeItem && activeItem.hasPreview) {
      var fallbackImg = await resolveMediaSrcForEnv(activeItem.id, 'preview');
      if (myGen !== stageRenderGen) {
        revokeOrphanObjectUrl(fallbackImg);
        return;
      }
      if (fallbackImg && fallbackImg.ok) {
        degradedVideoPreview = true;
        if (quickMuteBtn) quickMuteBtn.hidden = true;
        els.img.src = fallbackImg.url || fallbackImg.objectUrl;
        els.img.hidden = false;
        els.video.hidden = true;
        els.web.hidden = true;
        root.dataset.hasCustomBg = '1';
      }
    }
    if (msg && typeof showConsoleToast === 'function') {
      showConsoleToast('ℹ️ ' + msg);
    }
  }

  async function resolveMediaSrcForEnv(itemId, slot, slideIndex, trackOnStage) {
    if (!isMcpRpcEnv()) {
      return { ok: true, url: buildDirectMediaUrl(itemId, slot, slideIndex) };
    }
    var normSlot = slot || 'primary';
    var baseApi = '/api/ui-prefs/wallpaper/media?id=' + encodeURIComponent(itemId)
      + '&slot=' + encodeURIComponent(normSlot)
      + (slideIndex !== undefined && slideIndex !== null ? '&index=' + encodeURIComponent(String(slideIndex)) : '');
    var preferDataUrl = normSlot === 'preview' || normSlot === 'slide';
    return await fetchMcpChunkedBlobUrl(baseApi, trackOnStage, preferDataUrl);
  }

  function ensureStageElements() {
    var layer = document.getElementById('customBgLayer');
    if (!layer) return null;
    var img = document.getElementById('customBgImg');
    if (!img) {
      img = document.createElement('img');
      img.id = 'customBgImg';
      img.className = 'custom-bg-img';
      img.alt = '';
      img.decoding = 'async';
      layer.insertBefore(img, layer.firstChild || null);
    }
    var video = document.getElementById('customBgVideo');
    if (!video) {
      video = document.createElement('video');
      video.id = 'customBgVideo';
      video.className = 'custom-bg-video';
      video.loop = true;
      video.muted = true;
      video.playsInline = true;
      video.setAttribute('playsinline', '');
      video.preload = 'auto';
      video.hidden = true;
      layer.appendChild(video);
    }
    var web = document.getElementById('customBgWebFrame');
    if (!web) {
      web = document.createElement('iframe');
      web.id = 'customBgWebFrame';
      web.className = 'custom-bg-web';
      web.setAttribute('sandbox', 'allow-scripts');
      web.setAttribute('referrerpolicy', 'no-referrer');
      web.setAttribute('tabindex', '-1');
      web.setAttribute('aria-hidden', 'true');
      web.hidden = true;
      layer.appendChild(web);
    }
    return { layer: layer, img: img, video: video, web: web };
  }

  function stopSlideshowTimer() {
    if (slideshowTimer) {
      clearInterval(slideshowTimer);
      slideshowTimer = 0;
    }
  }

  function teardownDynamicMediaOnly(options) {
    var clearImg = Boolean(options && options.clearImg);
    stopSlideshowTimer();
    activeSlideshowRunner = null;
    currentSlideObjectUrl = '';
    degradedVideoPreview = false;
    revokeStageObjectUrls();
    delete root.dataset.prismPassthrough;
    delete root.dataset.wpWebInteractive;
    lastRenderedSig = '';
    activeWebItemId = '';
    activeWebAssetCache.clear();
    activeWebAssetInFlight.clear();
    var els = ensureStageElements();
    if (!els) return;
    if (els.video) {
      try { els.video.pause(); } catch (e) {}
      els.video.removeAttribute('src');
      try { els.video.load(); } catch (e) {}
      els.video.hidden = true;
    }
    if (els.web) {
      els.web.onload = null;
      els.web.removeAttribute('srcdoc');
      els.web.removeAttribute('src');
      els.web.hidden = true;
    }
    if (els.img) {
      if (clearImg) els.img.removeAttribute('src');
      els.img.hidden = false;
    }
  }

  function revokeOrphanObjectUrl(res) {
    var u = res && res.objectUrl;
    if (!u || typeof u !== 'string' || u.indexOf('blob:') !== 0) return;
    var idx = activeObjectUrls.indexOf(u);
    if (idx >= 0) activeObjectUrls.splice(idx, 1);
    try { URL.revokeObjectURL(u); } catch (e) {}
  }

  function applyLiveWebControls(wp) {
    var web = document.getElementById('customBgWebFrame');
    if (!web || web.hidden || !web.contentWindow) return;
    var muted = wp.muted !== false;
    var vol = Number.isFinite(Number(wp.volume)) ? Math.max(0, Math.min(1, Number(wp.volume))) : 0.4;
    var paused = Boolean(document.hidden && wp.pauseOnHidden !== false);
    try {
      web.contentWindow.postMessage({ type: 'hakimi-wp-control', muted: muted, volume: vol, paused: paused }, '*');
    } catch (e) {}
  }

  function setImgSrcIfChanged(imgEl, nextSrc) {
    if (!imgEl || !nextSrc) return;
    if (imgEl.dataset.wpSrc === nextSrc && imgEl.getAttribute('src')) return;
    imgEl.dataset.wpSrc = nextSrc;
    imgEl.src = nextSrc;
  }

  function updatePopoverPreviewForWallpaper(activeItem, wp) {
    var bgPreviewWrap = document.getElementById('customBgPreview');
    var bgPreviewImg = document.getElementById('customBgPreviewImg');
    var bgEmptyWrap = document.getElementById('customBgEmpty');
    var bgMetaTag = document.getElementById('customBgMeta');
    var bgResetBtn = document.getElementById('customBgResetBtn');
    if (activeItem) {
      if (bgResetBtn) bgResetBtn.disabled = false;
      if (bgMetaTag) {
        var prefix = wp.mode === 'prism_sync' ? 'Prism 同步 · ' : '';
        bgMetaTag.textContent = prefix + activeItem.title;
      }
      if (activeItem.hasPreview && bgPreviewImg && bgPreviewWrap && bgEmptyWrap) {
        if (!isMcpRpcEnv()) {
          setImgSrcIfChanged(bgPreviewImg, buildDirectMediaUrl(activeItem.id, 'preview'));
          bgPreviewWrap.hidden = false;
          bgEmptyWrap.hidden = true;
        } else if (thumbObjectUrlMap.has(activeItem.id)) {
          setImgSrcIfChanged(bgPreviewImg, thumbObjectUrlMap.get(activeItem.id));
          bgPreviewWrap.hidden = false;
          bgEmptyWrap.hidden = true;
        } else {
          resolveMediaSrcForEnv(activeItem.id, 'preview', null, false).then(function (r) {
            var u = r && r.ok ? (r.url || r.dataUrl || r.objectUrl) : '';
            if (u) {
              rememberThumbObjectUrl(activeItem.id, u);
              setImgSrcIfChanged(bgPreviewImg, u);
              bgPreviewWrap.hidden = false;
              bgEmptyWrap.hidden = true;
            }
          }).catch(function () {});
        }
      }
    }
  }

  function applyLiveVideoControls(wp) {
    var video = document.getElementById('customBgVideo');
    if (!video || video.hidden) return;
    var muted = wp.muted !== false;
    var vol = Number.isFinite(Number(wp.volume)) ? Math.max(0, Math.min(1, Number(wp.volume))) : 0.4;
    var rate = Number.isFinite(Number(wp.playbackRate)) ? Math.max(0.5, Math.min(2.0, Number(wp.playbackRate))) : 1.0;
    video.muted = muted;
    video.volume = vol;
    video.playbackRate = rate;
    if (document.hidden && wp.pauseOnHidden !== false) {
      try { video.pause(); } catch (e) {}
    } else {
      var p = video.play();
      if (p && typeof p.catch === 'function') {
        p.catch(function () {
          // 浏览器策略拦截有声自动播放时，平滑回退静音播放
          video.muted = true;
          try { video.play().catch(function () {}); } catch (e) {}
        });
      }
    }
  }

  async function renderStageFromStatus(statusObj) {
    if (!statusObj || !statusObj.ok) return;
    currentStatus = statusObj;
    var wp = statusObj.wallpaper || {};
    var prism = statusObj.prism || {};
    var activeItem = statusObj.activeItem;
    var mediaKind = statusObj.resolvedMediaKind || 'none';
    syncControlsUi(statusObj);

    var isDynamicMode = wp.mode === 'item' || wp.mode === 'prism_sync';
    try {
      if (isDynamicMode) localStorage.setItem(WP_ACTIVE_CACHE_KEY, '1');
      else localStorage.removeItem(WP_ACTIVE_CACHE_KEY);
    } catch (e) {}

    if (!isDynamicMode) {
      teardownDynamicMediaOnly();
      return;
    }

    // Antigravity 内嵌环境且开启 Prism 宿主透出时：直接透明化根画布，零重复解码透出宿主动态壁纸
    if (
      wp.mode === 'prism_sync'
      && wp.prismHostPassThrough !== false
      && isAntigravityEmbedded()
      && prism.installed
      && prism.skinEnabled
    ) {
      var passSig = 'passthrough:' + (prism.activeWallpaperId || '');
      if (lastRenderedSig !== passSig) {
        teardownDynamicMediaOnly();
        lastRenderedSig = passSig;
      }
      root.dataset.prismPassthrough = '1';
      delete root.dataset.hasCustomBg;
      var bgResetBtn = document.getElementById('customBgResetBtn');
      if (bgResetBtn) bgResetBtn.disabled = false;
      return;
    }

    delete root.dataset.prismPassthrough;
    if (!activeItem) {
      teardownDynamicMediaOnly();
      return;
    }

    var nextSig = [
      wp.mode,
      activeItem.id,
      mediaKind,
    ].join('|');

    if (nextSig === lastRenderedSig) {
      if (mediaKind === 'web') {
        if (wp.interactiveWeb === true) root.dataset.wpWebInteractive = '1';
        else delete root.dataset.wpWebInteractive;
        applyLiveWebControls(wp);
      } else if (mediaKind === 'video') {
        applyLiveVideoControls(wp);
      } else if (mediaKind === 'slideshow' && activeSlideshowRunner) {
        activeSlideshowRunner.reschedule(wp);
      }
      return;
    }

    var myGen = ++stageRenderGen;
    teardownDynamicMediaOnly();
    lastRenderedSig = nextSig;

    var els = ensureStageElements();
    if (!els) return;

    updatePopoverPreviewForWallpaper(activeItem, wp);

    if (mediaKind === 'web') {
      // 浏览器与 Sidecar 优先走能力隔离静态站点（完整保留所有相对/动态 JS 资源与 Range 流），MCP 内嵌环境回退分块 srcdoc + 按需资源代理
      if (!isMcpRpcEnv()) {
        try {
          var entryRes = await api('/api/ui-prefs/wallpaper/web-entry?id=' + encodeURIComponent(activeItem.id));
          if (myGen !== stageRenderGen) return;
          if (entryRes && entryRes.ok && entryRes.entryUrl) {
            activeWebItemId = activeItem.id;
            els.img.removeAttribute('src');
            els.img.hidden = true;
            els.video.hidden = true;
            delete root.dataset.lgWebglWp;
            els.web.onload = function () {
              if (myGen !== stageRenderGen) return;
              applyLiveWebControls((currentStatus && currentStatus.wallpaper) || wp);
            };
            els.web.removeAttribute('srcdoc');
            els.web.src = entryRes.entryUrl;
            els.web.hidden = false;
            if (wp.interactiveWeb === true) root.dataset.wpWebInteractive = '1';
            else delete root.dataset.wpWebInteractive;
            root.dataset.hasCustomBg = '1';
            if (typeof window.__lgSyncWallpaperSurface === 'function') window.__lgSyncWallpaperSurface();
            return;
          }
        } catch (e) {}
        if (myGen !== stageRenderGen) return;
      }

      var bundleRes = await fetchWebBundleForEnv(activeItem.id, myGen);
      if (myGen !== stageRenderGen || (bundleRes && bundleRes.aborted)) return;
      if (!bundleRes || !bundleRes.ok || !bundleRes.html) {
        if (bundleRes && bundleRes.tooLargeForMcp) {
          await applyDegradedPreviewFallback(activeItem, els, myGen, bundleRes.error);
          return;
        }
        if (typeof showConsoleToast === 'function') {
          showConsoleToast('❌ ' + ((bundleRes && bundleRes.error) || 'Web 壁纸加载失败'));
        }
        return;
      }
      activeWebItemId = activeItem.id;
      els.img.removeAttribute('src');
      els.img.hidden = true;
      els.video.hidden = true;
      delete root.dataset.lgWebglWp;
      els.web.onload = function () {
        if (myGen !== stageRenderGen) return;
        applyLiveWebControls((currentStatus && currentStatus.wallpaper) || wp);
      };
      els.web.removeAttribute('src');
      els.web.srcdoc = bundleRes.html;
      els.web.hidden = false;
      if (wp.interactiveWeb === true) root.dataset.wpWebInteractive = '1';
      else delete root.dataset.wpWebInteractive;
      root.dataset.hasCustomBg = '1';
      if (typeof window.__lgSyncWallpaperSurface === 'function') window.__lgSyncWallpaperSurface();
      return;
    }

    if (mediaKind === 'video') {
      var vidRes = await resolveMediaSrcForEnv(activeItem.id, 'primary');
      if (myGen !== stageRenderGen) {
        revokeOrphanObjectUrl(vidRes);
        return;
      }
      if (!vidRes || !vidRes.ok) {
        if (vidRes && vidRes.meta && vidRes.meta.tooLargeForMcp && activeItem.hasPreview) {
          await applyDegradedPreviewFallback(activeItem, els, myGen, vidRes.meta.error);
          return;
        }
        return;
      }
      els.img.removeAttribute('src');
      els.img.hidden = true;
      els.web.hidden = true;
      delete root.dataset.lgWebglWp;
      els.video.src = vidRes.url || vidRes.objectUrl;
      els.video.hidden = false;
      root.dataset.hasCustomBg = '1';
      if (typeof window.__lgSyncWallpaperSurface === 'function') window.__lgSyncWallpaperSurface();
      applyLiveVideoControls(wp);
      return;
    }

    if (mediaKind === 'slideshow') {
      var totalSlides = Math.max(1, Number(activeItem.slideCount) || 1);
      currentSlideIdx = 0;
      async function showSlide(idx) {
        try {
          var slRes = await resolveMediaSrcForEnv(activeItem.id, 'slide', idx);
          if (myGen !== stageRenderGen || !slRes || !slRes.ok) {
            revokeOrphanObjectUrl(slRes);
            return;
          }
          var prevSlideObj = currentSlideObjectUrl;
          currentSlideObjectUrl = (slRes.objectUrl && slRes.objectUrl.indexOf('blob:') === 0) ? slRes.objectUrl : '';
          els.video.hidden = true;
          els.web.hidden = true;
          els.img.hidden = false;
          els.img.src = slRes.url || slRes.objectUrl;
          root.dataset.hasCustomBg = '1';
          if (prevSlideObj && prevSlideObj !== currentSlideObjectUrl) {
            revokeOrphanObjectUrl({ objectUrl: prevSlideObj });
          }
        } catch (e) {}
      }
      function armSlideshowInterval(curWp) {
        stopSlideshowTimer();
        if (totalSlides <= 1) return;
        var intervalSec = Math.max(5, Number(curWp && curWp.slideIntervalSec) || Number(activeItem.slideIntervalSec) || 30);
        slideshowTimer = setInterval(function () {
          var latestWp = (currentStatus && currentStatus.wallpaper) || curWp || {};
          if (document.hidden && latestWp.pauseOnHidden !== false) return;
          currentSlideIdx = (currentSlideIdx + 1) % totalSlides;
          void showSlide(currentSlideIdx);
        }, intervalSec * 1000);
      }
      activeSlideshowRunner = { reschedule: armSlideshowInterval };
      await showSlide(0);
      if (myGen !== stageRenderGen || totalSlides <= 1) return;
      armSlideshowInterval(wp);
      return;
    }

    // image 或静态纹理型 scene
    var imgRes = await resolveMediaSrcForEnv(activeItem.id, 'primary');
    if (myGen !== stageRenderGen) {
      revokeOrphanObjectUrl(imgRes);
      return;
    }
    if (!imgRes || !imgRes.ok) {
      if (imgRes && imgRes.meta && imgRes.meta.tooLargeForMcp && activeItem.hasPreview) {
        await applyDegradedPreviewFallback(activeItem, els, myGen, imgRes.meta.error);
      }
      return;
    }
    els.video.hidden = true;
    els.web.hidden = true;
    els.img.hidden = false;
    els.img.src = imgRes.url || imgRes.objectUrl;
    root.dataset.hasCustomBg = '1';
  }

  function kindDisplayLabel(kind) {
    var map = { video: '视频', scene: 'SCENE', slideshow: '轮播', web: 'WEB', image: '图片' };
    return map[kind] || String(kind || '壁纸').toUpperCase();
  }

  function syncControlsUi(statusObj) {
    if (!statusObj) return;
    var wp = statusObj.wallpaper || {};
    var prism = statusObj.prism || {};
    var steam = statusObj.steam || {};
    var activeItem = statusObj.activeItem;
    var isDynamic = wp.mode === 'item' || wp.mode === 'prism_sync';

    if (popStatusBadge) {
      if (wp.mode === 'prism_sync') {
        popStatusBadge.textContent = '联动 Prism 中';
      } else if (wp.mode === 'item' && activeItem) {
        popStatusBadge.textContent = kindDisplayLabel(activeItem.kind) + ' · 已启用';
      } else if (statusObj.totalItems > 0) {
        popStatusBadge.textContent = '已发现 ' + statusObj.totalItems + ' 款壁纸';
      } else {
        popStatusBadge.textContent = '未启用';
      }
    }

    if (prismSyncBar) {
      prismSyncBar.hidden = !prism.installed;
      prismSyncBar.classList.toggle('is-synced', wp.mode === 'prism_sync');
      if (prismSyncTitle) {
        prismSyncTitle.textContent = prism.running
          ? 'agy-wallpaper-prism 运行中'
          : '已检测到 agy-wallpaper-prism';
      }
      if (prismSyncSub) {
        var pName = prism.activeItem ? prism.activeItem.title : (prism.activeWallpaperId || '暂未选定壁纸');
        prismSyncSub.textContent = '当前壁纸：' + pName;
      }
      if (prismSyncBtn) {
        prismSyncBtn.textContent = wp.mode === 'prism_sync' ? '已跟随' : '跟随 Prism';
        prismSyncBtn.classList.toggle('primary', wp.mode !== 'prism_sync');
      }
    }

    if (modalPrismSyncBtn) {
      modalPrismSyncBtn.hidden = !prism.installed;
      modalPrismSyncBtn.textContent = wp.mode === 'prism_sync' ? '✓ 正在跟随 Prism' : '跟随 Prism 当前壁纸';
    }

    if (passThroughRow) {
      passThroughRow.hidden = !(prism.installed && isAntigravityEmbedded());
      if (passThroughChk) passThroughChk.checked = wp.prismHostPassThrough !== false;
    }

    if (activeCard) {
      activeCard.hidden = !isDynamic;
      if (isDynamic) {
        if (activeKindPill) {
          activeKindPill.textContent = activeItem ? kindDisplayLabel(activeItem.kind) : 'PRISM';
        }
        if (activeTitleEl) {
          activeTitleEl.textContent = activeItem
            ? activeItem.title
            : (wp.mode === 'prism_sync' ? '宿主 Prism 壁纸透出中' : '动态壁纸');
        }
        if (quickMuteBtn) {
          var showAudio = (statusObj.resolvedMediaKind === 'video' && !degradedVideoPreview)
            || statusObj.resolvedMediaKind === 'web';
          quickMuteBtn.hidden = !showAudio;
          quickMuteBtn.textContent = wp.muted !== false ? '静音中' : '有声';
        }
      }
    }

    if (modalMuteChk) modalMuteChk.checked = wp.muted !== false;
    if (volumeRange) {
      var pct = Math.round((Number.isFinite(Number(wp.volume)) ? Number(wp.volume) : 0.4) * 100);
      volumeRange.value = String(pct);
      if (typeof setLgSliderPct === 'function') setLgSliderPct(volumeRange);
      if (volumeVal) volumeVal.textContent = pct + '%';
    }
    if (pauseHiddenChk) pauseHiddenChk.checked = wp.pauseOnHidden !== false;
    if (interactiveWebChk) interactiveWebChk.checked = wp.interactiveWeb === true;
    if (slideIntervalSelect && wp.slideIntervalSec) {
      slideIntervalSelect.value = String(wp.slideIntervalSec);
    }

    if (modalSub) {
      var parts = [];
      parts.push(steam.detected ? 'Steam 创意工坊 (431960) 已连接' : '未检测到默认 Steam 创意工坊');
      if (prism.installed) parts.push('agy-wallpaper-prism 已就绪');
      parts.push('共 ' + (statusObj.totalItems || 0) + ' 款可用壁纸');
      modalSub.textContent = parts.join(' · ');
    }
  }

  function formatBytesShort(bytes) {
    var n = Number(bytes) || 0;
    if (n <= 0) return '';
    if (n >= 1024 * 1024) return (n / (1024 * 1024)).toFixed(1) + ' MB';
    return Math.max(1, Math.round(n / 1024)) + ' KB';
  }

  function renderFolderChips(folders) {
    var list = Array.isArray(folders) ? folders : [];
    if (foldersCount) foldersCount.textContent = '（' + list.length + ' 个目录）';
    if (!folderChips) return;
    folderChips.innerHTML = '';
    list.forEach(function (dir) {
      var chip = document.createElement('span');
      chip.className = 'wp-folder-chip';
      var txt = document.createElement('span');
      txt.textContent = dir;
      var del = document.createElement('button');
      del.type = 'button';
      del.textContent = '✕';
      del.title = '移除该目录';
      del.addEventListener('click', function () {
        void removeCustomFolder(dir);
      });
      chip.appendChild(txt);
      chip.appendChild(del);
      folderChips.appendChild(chip);
    });
  }

  function rememberThumbObjectUrl(itemId, srcUrl) {
    if (thumbObjectUrlMap.has(itemId)) {
      var prev = thumbObjectUrlMap.get(itemId);
      if (prev && prev !== srcUrl && String(prev).indexOf('blob:') === 0) {
        try { URL.revokeObjectURL(prev); } catch (e) {}
      }
      thumbObjectUrlMap.delete(itemId);
    }
    thumbObjectUrlMap.set(itemId, srcUrl);
    while (thumbObjectUrlMap.size > 96) {
      var oldestKey = thumbObjectUrlMap.keys().next().value;
      var oldestUrl = thumbObjectUrlMap.get(oldestKey);
      thumbObjectUrlMap.delete(oldestKey);
      if (oldestUrl && String(oldestUrl).indexOf('blob:') === 0) {
        try { URL.revokeObjectURL(oldestUrl); } catch (e) {}
      }
    }
  }

  function showThumbFallback(thumbEl, fallbackLabel) {
    if (!thumbEl || thumbEl.querySelector('.wp-card-fallback')) return;
    var fb = document.createElement('span');
    fb.className = 'wp-card-fallback';
    fb.textContent = fallbackLabel || 'WALLPAPER';
    thumbEl.insertBefore(fb, thumbEl.firstChild || null);
  }

  function pumpMcpThumbQueue() {
    while (mcpThumbInFlight < MCP_THUMB_CONCURRENCY && mcpThumbQueue.length > 0) {
      if (modal && modal.hidden) {
        mcpThumbQueue.length = 0;
        return;
      }
      var task = mcpThumbQueue.shift();
      if (!task || !task.imgEl || !task.imgEl.isConnected) {
        continue;
      }
      if (thumbObjectUrlMap.has(task.itemId)) {
        task.imgEl.src = thumbObjectUrlMap.get(task.itemId);
        task.imgEl.hidden = false;
        continue;
      }
      (function (curTask) {
        mcpThumbInFlight += 1;
        resolveMediaSrcForEnv(curTask.itemId, 'preview', null, false).then(function (r) {
          var u = r && r.ok ? (r.url || r.dataUrl || r.objectUrl) : '';
          if (u) {
            rememberThumbObjectUrl(curTask.itemId, u);
            if (curTask.imgEl.isConnected) {
              curTask.imgEl.src = u;
              curTask.imgEl.hidden = false;
            }
          } else if (curTask.imgEl.isConnected) {
            var hostThumb = curTask.imgEl.parentNode;
            curTask.imgEl.remove();
            showThumbFallback(hostThumb, curTask.fallbackLabel);
          }
        }).catch(function () {
          if (curTask.imgEl && curTask.imgEl.isConnected) {
            var hostThumb = curTask.imgEl.parentNode;
            curTask.imgEl.remove();
            showThumbFallback(hostThumb, curTask.fallbackLabel);
          }
        }).finally(function () {
          mcpThumbInFlight = Math.max(0, mcpThumbInFlight - 1);
          pumpMcpThumbQueue();
        });
      })(task);
    }
  }

  function attachThumbPreview(imgEl, item) {
    if (!item.hasPreview) return;
    if (!isMcpRpcEnv()) {
      imgEl.loading = 'lazy';
      imgEl.hidden = false;
      imgEl.src = buildDirectMediaUrl(item.id, 'preview');
      return;
    }
    if (thumbObjectUrlMap.has(item.id)) {
      imgEl.src = thumbObjectUrlMap.get(item.id);
      imgEl.hidden = false;
      return;
    }
    imgEl.hidden = true;
    mcpThumbQueue.push({
      imgEl: imgEl,
      itemId: item.id,
      fallbackLabel: kindDisplayLabel(item.kind),
    });
  }

  var lastRenderedGallerySig = '';

  function getSelectedGalleryId() {
    var wp = (currentStatus && currentStatus.wallpaper) || {};
    return wp.mode === 'item'
      ? (wp.itemId || '')
      : (wp.mode === 'prism_sync' && currentStatus && currentStatus.activeItem ? (currentStatus.activeItem.id || '') : '');
  }

  function computeGalleryItemsSig(items) {
    if (!Array.isArray(items) || !items.length) return '';
    return items.map(function (it) {
      return [
        it.id || '',
        it.title || '',
        it.kind || '',
        it.source || '',
        it.fileSize || 0,
        it.slideCount || 0,
        it.hasPreview ? 1 : 0,
      ].join('\u001f');
    }).join('\n');
  }

  function syncGallerySelectionUi() {
    if (!galleryGrid) return;
    var selectedId = getSelectedGalleryId();
    var prismActiveId = (currentStatus && currentStatus.prism && currentStatus.prism.activeWallpaperId) || '';
    var itemById = new Map();
    for (var i = 0; i < libraryItems.length; i += 1) {
      itemById.set(libraryItems[i].id, libraryItems[i]);
    }
    var cards = galleryGrid.querySelectorAll('.wp-card[data-wp-id]');
    for (var c = 0; c < cards.length; c += 1) {
      var card = cards[c];
      var cid = card.dataset.wpId || '';
      card.classList.toggle('is-selected', Boolean(selectedId && cid === selectedId));
      var badges = card.querySelector('.wp-card-badges');
      if (badges) {
        var it = itemById.get(cid);
        var isPrismNow = Boolean(
          (prismActiveId && cid === prismActiveId)
          || (!prismActiveId && it && it.isPrismActive)
        );
        var pBadge = badges.querySelector('.wp-card-badge.is-prism');
        if (isPrismNow && !pBadge) {
          pBadge = document.createElement('span');
          pBadge.className = 'wp-card-badge is-prism';
          pBadge.textContent = 'Prism 当前';
          badges.appendChild(pBadge);
        } else if (!isPrismNow && pBadge) {
          pBadge.remove();
        }
      }
    }
  }

  function renderGalleryGrid(forceRebuild) {
    if (!galleryGrid) return;
    var nextSig = computeGalleryItemsSig(libraryItems);
    if (!forceRebuild && nextSig === lastRenderedGallerySig && galleryGrid.children.length === libraryItems.length) {
      if (galleryEmpty) galleryEmpty.hidden = libraryItems.length > 0;
      syncGallerySelectionUi();
      return;
    }
    var gridWrap = galleryGrid.parentElement;
    var prevScrollTop = gridWrap ? gridWrap.scrollTop : 0;
    lastRenderedGallerySig = nextSig;
    mcpThumbQueue.length = 0;
    galleryGrid.innerHTML = '';
    var selectedId = getSelectedGalleryId();

    if (!libraryItems.length) {
      if (galleryEmpty) galleryEmpty.hidden = false;
      return;
    }
    if (galleryEmpty) galleryEmpty.hidden = true;

    libraryItems.forEach(function (item) {
      var card = document.createElement('button');
      card.type = 'button';
      card.dataset.wpId = item.id;
      card.className = 'wp-card' + (item.id === selectedId ? ' is-selected' : '');
      card.addEventListener('click', function () {
        void applyWallpaperPatch({ mode: 'item', itemId: item.id }, '已应用壁纸：' + item.title);
      });

      var thumb = document.createElement('div');
      thumb.className = 'wp-card-thumb';
      var pendingImg = null;
      if (item.hasPreview) {
        var img = document.createElement('img');
        img.alt = '';
        img.decoding = 'async';
        img.onerror = function () {
          var hostThumb = img.parentNode;
          img.remove();
          showThumbFallback(hostThumb, kindDisplayLabel(item.kind));
        };
        pendingImg = img;
        thumb.appendChild(img);
      } else {
        showThumbFallback(thumb, kindDisplayLabel(item.kind));
      }

      var badges = document.createElement('div');
      badges.className = 'wp-card-badges';
      var kindBadge = document.createElement('span');
      kindBadge.className = 'wp-card-badge';
      kindBadge.textContent = kindDisplayLabel(item.kind) + (item.slideCount > 1 ? ' · ' + item.slideCount + 'P' : '');
      badges.appendChild(kindBadge);

      if (item.isPrismActive) {
        var pBadge = document.createElement('span');
        pBadge.className = 'wp-card-badge is-prism';
        pBadge.textContent = 'Prism 当前';
        badges.appendChild(pBadge);
      }
      thumb.appendChild(badges);

      var info = document.createElement('div');
      info.className = 'wp-card-info';
      var titleEl = document.createElement('div');
      titleEl.className = 'wp-card-title';
      titleEl.textContent = item.title;
      var subEl = document.createElement('div');
      subEl.className = 'wp-card-sub';
      var srcMap = { workshop: '创意工坊', prism: 'Prism 库', local: '本地目录', defaultprojects: '官方内置', myprojects: '自建工程' };
      var sizeTxt = formatBytesShort(item.fileSize);
      subEl.textContent = (srcMap[item.source] || item.source) + (sizeTxt ? ' · ' + sizeTxt : '');
      info.appendChild(titleEl);
      info.appendChild(subEl);

      card.appendChild(thumb);
      card.appendChild(info);
      galleryGrid.appendChild(card);
      if (pendingImg) {
        attachThumbPreview(pendingImg, item);
      }
    });
    if (gridWrap && prevScrollTop > 0) {
      gridWrap.scrollTop = prevScrollTop;
    }
    pumpMcpThumbQueue();
  }

  async function loadLibrary(forceRefresh) {
    if (typeof api !== 'function') return;
    try {
      var q = searchInput ? searchInput.value.trim() : '';
      var url = '/api/ui-prefs/wallpaper/library?kind=' + encodeURIComponent(currentKindFilter)
        + (q ? '&q=' + encodeURIComponent(q) : '')
        + (forceRefresh ? '&refresh=1' : '');
      var res = await api(url);
      if (!res || !res.ok) return;
      libraryItems = Array.isArray(res.items) ? res.items : [];
      renderFolderChips(res.customFolders || []);
      renderGalleryGrid(Boolean(forceRefresh));
    } catch (e) {}
  }

  async function refreshStatus(forceScan) {
    if (typeof api !== 'function') return;
    try {
      var st = await api('/api/ui-prefs/wallpaper/status' + (forceScan ? '?refresh=1' : ''));
      if (st && st.ok) {
        await renderStageFromStatus(st);
        if (modal && !modal.hidden) syncGallerySelectionUi();
      }
    } catch (e) {}
  }

  async function applyWallpaperPatch(patch, toastMsg) {
    if (typeof api !== 'function') return;
    try {
      var res = await api('/api/ui-prefs/wallpaper/apply', 'POST', patch);
      if (!res || !res.ok) {
        if (typeof showConsoleToast === 'function') {
          showConsoleToast('❌ ' + ((res && res.error) || '壁纸应用失败'));
        }
        return;
      }
      await renderStageFromStatus(res);
      if (modal && !modal.hidden) syncGallerySelectionUi();
      if (toastMsg && typeof showConsoleToast === 'function') {
        showConsoleToast(toastMsg);
      }
    } catch (err) {
      if (typeof showConsoleToast === 'function') {
        showConsoleToast('❌ ' + ((err && err.message) || '壁纸应用失败'));
      }
    }
  }

  async function addCustomFolder() {
    if (!folderPathInput || typeof api !== 'function') return;
    var val = folderPathInput.value.trim();
    if (!val) return;
    try {
      var res = await api('/api/ui-prefs/wallpaper/folders', 'POST', { action: 'add', folderPath: val });
      if (!res || !res.ok) {
        if (typeof showConsoleToast === 'function') {
          showConsoleToast('❌ ' + ((res && res.error) || '添加目录失败'));
        }
        return;
      }
      folderPathInput.value = '';
      renderFolderChips(res.customFolders);
      await refreshStatus(false);
      await loadLibrary(false);
      if (typeof showConsoleToast === 'function') {
        showConsoleToast('✅ 已添加目录，当前共发现 ' + res.totalItems + ' 款壁纸');
      }
    } catch (err) {
      if (typeof showConsoleToast === 'function') {
        showConsoleToast('❌ ' + ((err && err.message) || '添加目录失败'));
      }
    }
  }

  async function removeCustomFolder(dir) {
    if (typeof api !== 'function') return;
    try {
      var res = await api('/api/ui-prefs/wallpaper/folders', 'POST', { action: 'remove', folderPath: dir });
      if (!res || !res.ok) return;
      renderFolderChips(res.customFolders);
      await refreshStatus(false);
      await loadLibrary(false);
    } catch (e) {}
  }

  function openModal() {
    if (!modal) return;
    var bgPop = document.getElementById('bgSettingsPopover');
    if (bgPop && !bgPop.hidden) {
      if (window.__lgPopover && typeof window.__lgPopover.close === 'function') {
        window.__lgPopover.close(bgPop, document.getElementById('simpleModeToggle'));
      } else {
        bgPop.hidden = true;
      }
    }
    modal.hidden = false;
    if (typeof upgradeLgGlassSliders === 'function') upgradeLgGlassSliders(modal);
    if (volumeRange && typeof setLgSliderPct === 'function') setLgSliderPct(volumeRange);
    if (kindTabs && kindTabs.__lgSeg && typeof kindTabs.__lgSeg.sync === 'function') {
      requestAnimationFrame(function () { kindTabs.__lgSeg.sync({ immediate: true }); });
    }
    void refreshStatus(false);
    void loadLibrary(false);
  }

  function closeModal() {
    if (modal) modal.hidden = true;
  }

  function startPrismSyncPolling() {
    if (prismPollTimer) clearInterval(prismPollTimer);
    prismPollTimer = setInterval(function () {
      if (document.hidden) return;
      var wp = currentStatus && currentStatus.wallpaper;
      if (wp && wp.mode === 'prism_sync') {
        void refreshStatus(false);
      }
    }, 6000);
  }

  // 事件绑定
  if (openGalleryBtn) openGalleryBtn.addEventListener('click', openModal);
  if (modalCloseBtn) modalCloseBtn.addEventListener('click', closeModal);
  if (modal) {
    modal.addEventListener('click', function (ev) {
      if (ev.target === modal) closeModal();
    });
  }
  document.addEventListener('keydown', function (ev) {
    if (ev.key === 'Escape' && modal && !modal.hidden) closeModal();
  });

  if (prismSyncBtn) {
    prismSyncBtn.addEventListener('click', function () {
      var curMode = currentStatus && currentStatus.wallpaper && currentStatus.wallpaper.mode;
      var nextMode = curMode === 'prism_sync' ? 'none' : 'prism_sync';
      if (nextMode === 'none') {
        stageRenderGen += 1;
        teardownDynamicMediaOnly({ clearImg: true });
        delete root.dataset.hasCustomBg;
      }
      void applyWallpaperPatch(
        { mode: nextMode },
        nextMode === 'prism_sync' ? '✨ 已开启跟随 agy-wallpaper-prism 当前壁纸' : '已取消跟随 Prism 壁纸'
      ).then(function () {
        if (nextMode === 'none' && typeof window.__catRestoreStaticCustomBg === 'function') {
          void window.__catRestoreStaticCustomBg();
        }
      });
    });
  }
  if (modalPrismSyncBtn) {
    modalPrismSyncBtn.addEventListener('click', function () {
      void applyWallpaperPatch({ mode: 'prism_sync' }, '✨ 已开启跟随 agy-wallpaper-prism 当前壁纸');
    });
  }
  if (passThroughChk) {
    passThroughChk.addEventListener('change', function () {
      void applyWallpaperPatch({ prismHostPassThrough: passThroughChk.checked });
    });
  }
  if (quickMuteBtn) {
    quickMuteBtn.addEventListener('click', function () {
      var curMuted = !(currentStatus && currentStatus.wallpaper && currentStatus.wallpaper.muted === false);
      void applyWallpaperPatch({ muted: !curMuted });
    });
  }
  if (clearActiveBtn) {
    clearActiveBtn.addEventListener('click', function () {
      stageRenderGen += 1;
      teardownDynamicMediaOnly({ clearImg: true });
      delete root.dataset.hasCustomBg;
      void applyWallpaperPatch({ mode: 'none', itemId: '' }, '已停用动态壁纸').then(function () {
        if (typeof window.__catRestoreStaticCustomBg === 'function') {
          void window.__catRestoreStaticCustomBg();
        }
      });
    });
  }
  if (rescanBtn) {
    rescanBtn.addEventListener('click', async function () {
      rescanBtn.disabled = true;
      try {
        await refreshStatus(true);
        await loadLibrary(true);
        if (typeof showConsoleToast === 'function') showConsoleToast('🔄 壁纸库扫描完成');
      } finally {
        rescanBtn.disabled = false;
      }
    });
  }
  if (kindTabs) {
    kindTabs.addEventListener('click', function (ev) {
      var btn = ev.target && ev.target.closest ? ev.target.closest('[data-wp-kind]') : null;
      if (!btn) return;
      currentKindFilter = btn.getAttribute('data-wp-kind') || 'all';
      var allBtns = kindTabs.querySelectorAll('[data-wp-kind]');
      for (var i = 0; i < allBtns.length; i += 1) {
        allBtns[i].classList.toggle('is-active', allBtns[i] === btn);
      }
      if (kindTabs.__lgSeg && typeof kindTabs.__lgSeg.sync === 'function') kindTabs.__lgSeg.sync();
      void loadLibrary(false);
    });
  }
  if (searchInput) {
    searchInput.addEventListener('input', function () {
      if (searchTimer) clearTimeout(searchTimer);
      searchTimer = setTimeout(function () { void loadLibrary(false); }, 180);
    });
  }
  if (addFolderBtn) addFolderBtn.addEventListener('click', function () { void addCustomFolder(); });
  if (folderPathInput) {
    folderPathInput.addEventListener('keydown', function (ev) {
      if (ev.key === 'Enter') {
        ev.preventDefault();
        void addCustomFolder();
      }
    });
  }
  if (modalMuteChk) {
    modalMuteChk.addEventListener('change', function () {
      void applyWallpaperPatch({ muted: modalMuteChk.checked });
    });
  }
  if (volumeRange) {
    volumeRange.addEventListener('input', function () {
      var pct = Math.max(0, Math.min(100, Number(volumeRange.value) || 0));
      if (typeof setLgSliderPct === 'function') setLgSliderPct(volumeRange);
      if (volumeVal) volumeVal.textContent = pct + '%';
      var vol = pct / 100;
      var vid = document.getElementById('customBgVideo');
      if (vid) {
        vid.volume = vol;
        if (pct > 0 && vid.muted) {
          vid.muted = false;
          if (modalMuteChk) modalMuteChk.checked = false;
        }
      }
      var curWp = (currentStatus && currentStatus.wallpaper) || {};
      applyLiveWebControls({ ...curWp, volume: vol, muted: pct > 0 ? false : (curWp.muted !== false) });
    });
    volumeRange.addEventListener('change', function () {
      var pct = Math.max(0, Math.min(100, Number(volumeRange.value) || 0));
      void applyWallpaperPatch({ volume: pct / 100, ...(pct > 0 ? { muted: false } : {}) });
    });
  }
  if (pauseHiddenChk) {
    pauseHiddenChk.addEventListener('change', function () {
      void applyWallpaperPatch({ pauseOnHidden: pauseHiddenChk.checked });
    });
  }
  if (interactiveWebChk) {
    interactiveWebChk.addEventListener('change', function () {
      void applyWallpaperPatch({ interactiveWeb: interactiveWebChk.checked });
    });
  }
  if (slideIntervalSelect) {
    slideIntervalSelect.addEventListener('change', function () {
      void applyWallpaperPatch({ slideIntervalSec: Number(slideIntervalSelect.value) || 30 });
    });
  }

  document.addEventListener('visibilitychange', function () {
    var wp = currentStatus && currentStatus.wallpaper;
    if (wp && (wp.mode === 'item' || wp.mode === 'prism_sync')) {
      applyLiveVideoControls(wp);
      applyLiveWebControls(wp);
    }
  });

  // MCP srcdoc 沙盒内动态拼接相对资源（如轮播图/音画图）按需代理
  window.addEventListener('message', function (ev) {
    var d = ev && ev.data;
    if (!d || d.type !== 'hakimi-wp-asset-req') return;
    var web = document.getElementById('customBgWebFrame');
    if (!web || web.hidden || !web.contentWindow || ev.source !== web.contentWindow) return;
    var reqId = String(d.reqId || '');
    var relPath = String(d.path || '').trim();
    var itemId = activeWebItemId;
    var reply = function (payload) {
      try {
        if (ev.source && typeof ev.source.postMessage === 'function') {
          ev.source.postMessage(Object.assign({ type: 'hakimi-wp-asset-res', reqId: reqId }, payload), '*');
        }
      } catch (e) {}
    };
    if (!reqId || !relPath || !itemId || typeof api !== 'function') {
      reply({ ok: false });
      return;
    }
    var cacheKey = itemId + '\u001f' + relPath.toLowerCase();
    if (activeWebAssetCache.has(cacheKey)) {
      reply({ ok: true, url: activeWebAssetCache.get(cacheKey) });
      return;
    }
    var pending = activeWebAssetInFlight.get(cacheKey);
    if (!pending) {
      var assetUrl = '/api/ui-prefs/wallpaper/web-asset?id=' + encodeURIComponent(itemId) + '&path=' + encodeURIComponent(relPath);
      pending = fetchMcpChunkedBlobUrl(assetUrl, true, true)
        .then(function (r) {
          var u = r && r.ok ? (r.url || r.dataUrl || r.objectUrl) : '';
          if (u && activeWebItemId === itemId) {
            activeWebAssetCache.set(cacheKey, u);
            while (activeWebAssetCache.size > 64) {
              var oldest = activeWebAssetCache.keys().next().value;
              if (oldest === undefined) break;
              activeWebAssetCache.delete(oldest);
            }
          }
          return u || '';
        })
        .catch(function () { return ''; })
        .finally(function () { activeWebAssetInFlight.delete(cacheKey); });
      activeWebAssetInFlight.set(cacheKey, pending);
    }
    pending.then(function (resolvedUrl) {
      if (activeWebItemId !== itemId) {
        reply({ ok: false });
        return;
      }
      reply(resolvedUrl ? { ok: true, url: resolvedUrl } : { ok: false });
    });
  });

  // 打开主题弹窗时刷新一次探测状态（以便刚启动 Prism 后立即看到联动条）
  var themeHubBtn = document.getElementById('simpleModeToggle');
  if (themeHubBtn) {
    themeHubBtn.addEventListener('click', function () {
      setTimeout(function () {
        var bgPop = document.getElementById('bgSettingsPopover');
        if (bgPop && !bgPop.hidden) void refreshStatus(false);
      }, 40);
    });
  }

  window.__catWallpaperStage = {
    hydrateFromBoot: function () {
      void refreshStatus(false);
    },
    onStaticUploadApplied: function () {
      stageRenderGen += 1;
      teardownDynamicMediaOnly();
      try { localStorage.removeItem(WP_ACTIVE_CACHE_KEY); } catch (e) {}
      if (currentStatus && currentStatus.wallpaper) {
        currentStatus.wallpaper.mode = 'upload';
        currentStatus.wallpaper.itemId = '';
        syncControlsUi(currentStatus);
      }
    },
    onResetToDefault: function () {
      stageRenderGen += 1;
      teardownDynamicMediaOnly();
      try { localStorage.removeItem(WP_ACTIVE_CACHE_KEY); } catch (e) {}
      if (currentStatus && currentStatus.wallpaper) {
        currentStatus.wallpaper.mode = 'none';
        currentStatus.wallpaper.itemId = '';
        syncControlsUi(currentStatus);
      }
    },
  };

  startPrismSyncPolling();
  // 首次后台静默拉取探测状态（显示「已发现 N 款壁纸」或 Prism 联动入口）
  setTimeout(function () {
    void refreshStatus(false);
  }, 120);
})();
