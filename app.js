(function () {
  'use strict';

  var cfg = window.GIFHOST_CONFIG || {};
  var API_BASE = String(cfg.API_BASE_URL || '').replace(/\/+$/, '');
  var MAX_UPLOAD_MB = Number(cfg.MAX_UPLOAD_MB || 100);
  var MAX_VIDEO_SECONDS = Number(cfg.MAX_VIDEO_SECONDS || 30);
  var PAGE_SIZE = 24;
  // The free server can take ~1 minute to wake up, and a conversion can take a while.
  var UPLOAD_TIMEOUT_MS = 300000;
  var ACCEPTED_RE = /\.(gif|png|jpe?g|webp|mp4|webm|mov|m4v)$/i;
  var IMAGE_RE = /\.(png|jpe?g|webp)$/i;
  var VIDEO_RE = /\.(mp4|webm|mov|m4v)$/i;

  var $ = function (id) { return document.getElementById(id); };

  var dropzone = $('dropzone');
  var fileInput = $('fileInput');
  var uploadBtn = $('uploadBtn');
  var fileInfo = $('fileInfo');
  var progressWrap = $('progress');
  var progressBar = $('progressBar');
  var progressText = $('progressText');
  var errorBox = $('errorBox');
  var result = $('result');
  var resultPreview = $('resultPreview');
  var directLink = $('directLink');
  var embedCode = $('embedCode');
  var pageLink = $('pageLink');
  var gallery = $('gallery');
  var galleryStatus = $('galleryStatus');
  var loadMoreBtn = $('loadMoreBtn');
  var randomBtn = $('randomBtn');
  var refreshBtn = $('refreshBtn');

  var selectedFile = null;
  var selectToken = 0;
  var uploading = false;
  var galleryPage = 0;
  var galleryHasMore = false;
  var galleryLoading = false;
  var wakeTimer = null;

  function formatBytes(bytes) {
    if (!Number.isFinite(bytes)) return '';
    if (bytes < 1024) return bytes + ' B';
    if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
    return (bytes / (1024 * 1024)).toFixed(2) + ' MB';
  }

  function siteBase() {
    if (cfg.SITE_BASE_URL) return String(cfg.SITE_BASE_URL).replace(/\/+$/, '') + '/';
    return location.origin + location.pathname.replace(/[^/]*$/, '');
  }

  function showError(message) {
    errorBox.textContent = message;
    errorBox.classList.add('show');
    errorBox.classList.remove('ok');
  }

  function showOk(message) {
    errorBox.textContent = message;
    errorBox.classList.add('show', 'ok');
  }

  function clearError() {
    errorBox.classList.remove('show', 'ok');
    errorBox.textContent = '';
  }

  function setProgress(percent, text) {
    progressBar.style.width = Math.max(0, Math.min(100, percent)) + '%';
    if (text) progressText.textContent = text;
  }

  function checkFile(file) {
    if (!file) return 'Choose a GIF, image or video file first.';
    if (!ACCEPTED_RE.test(file.name || '')) {
      return 'Only GIF, image and video files are accepted (.gif, .png, .jpg, .jpeg, .webp, .mp4, .webm, .mov, .m4v). "' + (file.name || 'file') + '" is not one of them.';
    }
    if (file.size === 0) return 'This file is empty. Choose a file with content.';
    if (file.size > MAX_UPLOAD_MB * 1024 * 1024) {
      return 'This file is ' + formatBytes(file.size) + '. The maximum upload size is ' + MAX_UPLOAD_MB + ' MB.';
    }
    return null;
  }

  // Read the length of a video in the browser, so a too-long video is caught before upload.
  function readVideoDuration(file, callback) {
    var url = null;
    var video = document.createElement('video');
    var done = false;
    function finish(seconds) {
      if (done) return;
      done = true;
      if (url) URL.revokeObjectURL(url);
      callback(seconds);
    }
    try { url = URL.createObjectURL(file); } catch (e) { finish(null); return; }
    video.preload = 'metadata';
    video.muted = true;
    video.onloadedmetadata = function () {
      var d = video.duration;
      finish(typeof d === 'number' && isFinite(d) && d > 0 ? d : null);
    };
    video.onerror = function () { finish(null); };
    setTimeout(function () { finish(null); }, 4000);
    video.src = url;
  }

  function selectFile(file) {
    clearError();
    result.classList.remove('show');
    progressWrap.classList.remove('show');
    setProgress(0, '');
    selectedFile = null;
    uploadBtn.disabled = true;
    selectToken += 1;

    if (!file) {
      fileInfo.textContent = 'No file selected.';
      return;
    }
    var problem = checkFile(file);
    fileInfo.innerHTML = '';
    var nameEl = document.createElement('b');
    nameEl.textContent = file.name;
    fileInfo.appendChild(nameEl);
    fileInfo.appendChild(document.createTextNode(' · ' + formatBytes(file.size)));

    if (problem) {
      showError(problem);
      return;
    }
    selectedFile = file;
    var token = selectToken;

    if (VIDEO_RE.test(file.name || '')) {
      uploadBtn.disabled = true;
      readVideoDuration(file, function (seconds) {
        if (token !== selectToken || selectedFile !== file) return;
        if (seconds !== null && seconds > MAX_VIDEO_SECONDS + 0.5) {
          showError('This video is ' + seconds.toFixed(1) + ' seconds long. The maximum video length is ' + MAX_VIDEO_SECONDS + ' seconds. Trim it and try again.');
          return;
        }
        uploadBtn.disabled = false;
      });
      return;
    }
    uploadBtn.disabled = false;
  }

  dropzone.addEventListener('click', function () { if (!uploading) fileInput.click(); });
  dropzone.addEventListener('keydown', function (e) {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      if (!uploading) fileInput.click();
    }
  });
  fileInput.addEventListener('change', function () {
    selectFile(fileInput.files && fileInput.files[0]);
    fileInput.value = '';
  });
  ['dragenter', 'dragover'].forEach(function (type) {
    dropzone.addEventListener(type, function (e) {
      e.preventDefault();
      dropzone.classList.add('dragover');
    });
  });
  ['dragleave', 'dragend'].forEach(function (type) {
    dropzone.addEventListener(type, function () { dropzone.classList.remove('dragover'); });
  });
  dropzone.addEventListener('drop', function (e) {
    e.preventDefault();
    dropzone.classList.remove('dragover');
    if (uploading) return;
    var files = e.dataTransfer && e.dataTransfer.files;
    selectFile(files && files[0]);
  });

  // Prevent the browser from opening a GIF dropped outside the drop zone.
  window.addEventListener('dragover', function (e) { e.preventDefault(); });
  window.addEventListener('drop', function (e) { e.preventDefault(); });

  uploadBtn.addEventListener('click', startUpload);

  function errorFromResponse(status, body) {
    var err = body && body.error;
    var code = err && err.code;
    var message = err && err.message;
    if (message) {
      if (status >= 500 && status !== 504) return message + ' Try again in a moment.';
      return message;
    }
    if (status === 413) {
      return 'This file is over the ' + MAX_UPLOAD_MB + ' MB limit.';
    }
    if (code === 'RATE_LIMITED') {
      return 'Too many uploads from your network. Wait a while and try again.';
    }
    if (status >= 500) {
      return 'The upload failed on the server. Try again in a moment.';
    }
    return 'Upload failed (HTTP ' + status + '). Try again.';
  }

  function startUpload() {
    if (uploading) return;
    var problem = checkFile(selectedFile);
    if (problem) {
      showError(problem);
      return;
    }
    clearError();
    result.classList.remove('show');
    var fileName = selectedFile.name || '';
    var needsConvert = IMAGE_RE.test(fileName) || VIDEO_RE.test(fileName);
    uploading = true;
    uploadBtn.disabled = true;
    uploadBtn.textContent = 'Uploading…';
    progressWrap.classList.add('show');
    setProgress(0, 'Uploading… 0%');

    wakeTimer = setTimeout(function () {
      setProgress(2, 'Waking the server… Render\'s free server sleeps after 15 minutes. It can take up to a minute.');
    }, 3000);

    // The file is fully sent, but the server still has to make the GIF.
    function afterUpload() {
      if (wakeTimer) { clearTimeout(wakeTimer); wakeTimer = null; }
      if (needsConvert) {
        setProgress(100, 'Converting to GIF… This can take a bit on the free server, especially if it was asleep.');
        uploadBtn.textContent = 'Converting…';
      } else {
        setProgress(100, 'Saving to GitHub…');
      }
    }

    var form = new FormData();
    form.append('file', selectedFile, selectedFile.name);

    var xhr = new XMLHttpRequest();
    xhr.open('POST', API_BASE + '/api/upload', true);
    xhr.timeout = UPLOAD_TIMEOUT_MS;
    xhr.responseType = 'text';

    xhr.upload.onprogress = function (e) {
      if (!e.lengthComputable) return;
      if (wakeTimer) { clearTimeout(wakeTimer); wakeTimer = null; }
      var pct = Math.round((e.loaded / e.total) * 100);
      if (pct >= 100) {
        afterUpload();
      } else {
        setProgress(pct, 'Uploading… ' + pct + '%');
      }
    };
    xhr.upload.onload = afterUpload;

    function finish() {
      uploading = false;
      if (wakeTimer) { clearTimeout(wakeTimer); wakeTimer = null; }
      uploadBtn.textContent = 'Upload';
      uploadBtn.disabled = !selectedFile;
    }

    xhr.onload = function () {
      var body = null;
      try { body = JSON.parse(xhr.responseText); } catch (e) { body = null; }
      if (xhr.status === 201 && body && body.gif) {
        setProgress(100, 'Done.');
        showResult(body);
        // Clear the selected file so the same file is not uploaded twice by accident.
        selectedFile = null;
        fileInfo.textContent = 'Uploaded ' + body.gif.filename + ' · ' + formatBytes(body.gif.size) + '.';
        finish();
        loadGallery(true);
        return;
      }
      progressWrap.classList.remove('show');
      showError(errorFromResponse(xhr.status, body));
      finish();
    };

    xhr.onerror = function () {
      progressWrap.classList.remove('show');
      showError('Could not reach the server. Render\'s free server sleeps after 15 minutes without traffic. Wait 30–60 seconds and press Upload again.');
      finish();
    };

    xhr.ontimeout = function () {
      progressWrap.classList.remove('show');
      showError('The upload or conversion timed out. The server may be asleep, the file may be very large, or the video is long. Wait a moment and press Upload again.');
      finish();
    };

    xhr.send(form);
  }

  function showResult(data) {
    var gif = data.gif;
    directLink.value = data.directUrl;
    embedCode.textContent = data.embed;
    pageLink.value = siteBase() + 'g/' + encodeURIComponent(gif.id);
    resultPreview.src = data.directUrl;
    resultPreview.alt = gif.filename;
    result.classList.add('show');
    result.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }

  function copyText(text, button) {
    function done(ok) {
      var old = button.textContent;
      button.textContent = ok ? 'Copied' : 'Copy failed';
      setTimeout(function () { button.textContent = old; }, 1400);
    }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(function () { done(true); }, function () { done(fallbackCopy(text)); });
    } else {
      done(fallbackCopy(text));
    }
  }

  function fallbackCopy(text) {
    var ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    var ok = false;
    try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
    document.body.removeChild(ta);
    return ok;
  }

  document.addEventListener('click', function (e) {
    var btn = e.target.closest ? e.target.closest('[data-copy]') : null;
    if (!btn) return;
    var el = $(btn.getAttribute('data-copy'));
    if (!el) return;
    var text = 'value' in el && el.tagName !== 'PRE' ? el.value : el.textContent;
    copyText(text, btn);
  });

  // ---------- Gallery ----------

  function loadGallery(reset) {
    if (galleryLoading) return;
    galleryLoading = true;
    if (reset) {
      galleryPage = 0;
      galleryHasMore = false;
      gallery.innerHTML = '';
      galleryStatus.textContent = 'Loading…';
      galleryStatus.style.color = '';
    }
    var nextPage = galleryPage + 1;
    loadMoreBtn.disabled = true;
    fetch(API_BASE + '/api/gifs?page=' + nextPage + '&limit=' + PAGE_SIZE)
      .then(function (res) {
        if (!res.ok) throw new Error('HTTP ' + res.status);
        return res.json();
      })
      .then(function (data) {
        galleryPage = data.page;
        galleryHasMore = !!data.hasMore;
        (data.gifs || []).forEach(function (gif) { gallery.appendChild(renderCard(gif)); });
        if (!gallery.children.length) {
          galleryStatus.textContent = 'No GIFs yet. Upload the first one.';
        } else {
          galleryStatus.textContent = '';
        }
        loadMoreBtn.hidden = !galleryHasMore;
        loadMoreBtn.disabled = false;
      })
      .catch(function () {
        galleryStatus.style.color = 'var(--danger)';
        galleryStatus.textContent = 'Could not load the gallery. The server may be asleep (Render free tier sleeps after 15 minutes) or the API URL in config.js is wrong. Press Refresh to try again.';
        loadMoreBtn.hidden = true;
        loadMoreBtn.disabled = false;
      })
      .then(function () { galleryLoading = false; });
  }

  function renderCard(gif) {
    var a = document.createElement('a');
    a.className = 'gif-card';
    a.href = 'g/' + encodeURIComponent(gif.id);

    var thumb = document.createElement('div');
    thumb.className = 'gif-thumb';
    var img = document.createElement('img');
    img.loading = 'lazy';
    img.decoding = 'async';
    img.src = gif.publicUrl;
    img.alt = gif.filename || 'GIF';
    if (gif.width) img.width = gif.width;
    if (gif.height) img.height = gif.height;
    thumb.appendChild(img);

    var meta = document.createElement('div');
    meta.className = 'gif-meta';
    var name = document.createElement('span');
    name.className = 'name';
    name.textContent = gif.filename || gif.id;
    var views = document.createElement('span');
    views.textContent = gif.views + (gif.views === 1 ? ' view' : ' views');
    meta.appendChild(name);
    meta.appendChild(views);

    a.appendChild(thumb);
    a.appendChild(meta);
    return a;
  }

  loadMoreBtn.addEventListener('click', function () { loadGallery(false); });
  refreshBtn.addEventListener('click', function () { loadGallery(true); });

  randomBtn.addEventListener('click', function () {
    randomBtn.disabled = true;
    randomBtn.textContent = 'Picking…';
    function done() {
      randomBtn.disabled = false;
      randomBtn.textContent = 'Random GIF';
    }
    // Pick from the newest 50 GIFs.
    fetch(API_BASE + '/api/gifs?page=1&limit=50')
      .then(function (res) {
        if (!res.ok) throw new Error('HTTP ' + res.status);
        return res.json();
      })
      .then(function (data) {
        var gifs = data.gifs || [];
        if (!gifs.length) {
          showError('There are no GIFs to pick from yet. Upload one first.');
          done();
          return;
        }
        var pick = gifs[Math.floor(Math.random() * gifs.length)];
        location.href = 'g/' + encodeURIComponent(pick.id);
      })
      .catch(function () {
        showError('Could not reach the server. It may be asleep. Wait a moment and press Random GIF again.');
        done();
      });
  });

  loadGallery(true);
})();
