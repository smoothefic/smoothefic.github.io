(function () {
  'use strict';

  var cfg = window.GIFHOST_CONFIG || {};
  var API_BASE = String(cfg.API_BASE_URL || '').replace(/\/+$/, '');
  var $ = function (id) { return document.getElementById(id); };

  var statusEl = $('gifStatus');
  var errorEl = $('gifError');
  var app = $('gifApp');
  var rendered = false;

  var TEMPLATE =
    '<div class="gif-stage"><img id="gifImage" alt=""></div>' +
    '<h1 class="gif-title" id="gifTitle"></h1>' +
    '<ul class="gif-facts">' +
      '<li>Size: <b id="gifSize"></b></li>' +
      '<li>Dimensions: <b id="gifDims"></b></li>' +
      '<li>Uploaded: <b id="gifDate"></b></li>' +
      '<li>Views: <b id="gifViews"></b></li>' +
    '</ul>' +
    '<section class="card">' +
      '<div class="field">' +
        '<label for="gifDirect">Direct link</label>' +
        '<div class="field-row">' +
          '<input id="gifDirect" type="text" readonly>' +
          '<button class="btn-ghost btn-small" type="button" data-copy="gifDirect">Copy</button>' +
        '</div>' +
      '</div>' +
      '<div class="field" style="margin-bottom:0">' +
        '<label for="gifEmbed">Embed code</label>' +
        '<div class="field-row">' +
          '<pre id="gifEmbed"></pre>' +
          '<button class="btn-ghost btn-small" type="button" data-copy="gifEmbed">Copy</button>' +
        '</div>' +
      '</div>' +
    '</section>';

  function formatBytes(bytes) {
    if (!Number.isFinite(bytes)) return '';
    if (bytes < 1024) return bytes + ' B';
    if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
    return (bytes / (1024 * 1024)).toFixed(2) + ' MB';
  }

  function formatDate(iso) {
    var d = new Date(iso);
    if (isNaN(d.getTime())) return '';
    return d.toLocaleString(undefined, { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  }

  function escapeAttr(value) {
    return String(value).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }

  function showError(message) {
    statusEl.textContent = '';
    errorEl.textContent = message;
    errorEl.classList.add('show');
  }

  function showGif(gif) {
    if (!rendered) {
      app.innerHTML = TEMPLATE;
      rendered = true;
    }
    var name = gif.filename || gif.id;
    document.title = name + ' — Smoothefic';

    var img = $('gifImage');
    img.src = gif.publicUrl;
    img.alt = name;

    $('gifTitle').textContent = name;
    $('gifSize').textContent = formatBytes(gif.size);
    $('gifDims').textContent = gif.width && gif.height ? gif.width + ' × ' + gif.height : 'unknown';
    $('gifDate').textContent = formatDate(gif.createdAt);
    $('gifViews').textContent = String(gif.views);
    $('gifDirect').value = gif.publicUrl;
    $('gifEmbed').textContent = '<img src="' + escapeAttr(gif.publicUrl) + '" alt="' + escapeAttr(name) + '" loading="lazy">';

    statusEl.textContent = '';
    app.hidden = false;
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
    var text = el.tagName === 'PRE' ? el.textContent : el.value;
    copyText(text, btn);
  });

  function getGifId() {
    var m = location.pathname.match(/\/g\/([^\/]+)\/?$/);
    if (m) return decodeURIComponent(m[1]);
    return new URLSearchParams(location.search).get('id') || '';
  }

  function countView(id) {
    return fetch(API_BASE + '/api/gifs/' + encodeURIComponent(id) + '/view', { method: 'POST' })
      .then(function (res) {
        if (!res.ok) throw new Error('HTTP ' + res.status);
        return res.json();
      })
      .then(function (data) { return data.gif; });
  }

  var id = getGifId();
  if (!id) {
    showError('No GIF id in this address. Open a link like /g/<id>, or go back to the home page.');
    return;
  }

  fetch(API_BASE + '/api/gifs/' + encodeURIComponent(id))
    .then(function (res) {
      if (res.status === 404) {
        var notFound = new Error('not found');
        notFound.code = 'NOT_FOUND';
        throw notFound;
      }
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return res.json();
    })
    .then(function (data) {
      showGif(data.gif);
      // Count one view for this page load. If it fails, keep the old count.
      return countView(id).then(showGif, function () {});
    })
    .catch(function (err) {
      if (err && err.code === 'NOT_FOUND') {
        showError('No GIF exists with this id. It may have been removed.');
      } else {
        showError('Could not load this GIF. The server may be asleep (Render free tier sleeps after 15 minutes) or the API URL in config.js is wrong. Reload the page in a moment.');
      }
    });
})();
