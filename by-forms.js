/* Contact form: validation, "Sending…" state and the ?sent=1/0 result message.
   The form posts to /api/contact (Cloudflare Worker). */
(function () {
  function serverMessage(err) { return !!(err && err.fromServer); }

  var forms = document.querySelectorAll('form.wpcf7-form');
  if (!forms.length) { return; }

  function say(form, text, kind) {
    var o = form.querySelector('.wpcf7-response-output');
    if (!o) { o = document.createElement('div'); o.className = 'wpcf7-response-output'; form.appendChild(o); }
    var status = kind === 'ok' ? 'sent' : 'failed';
    form.classList.remove('init', 'sent', 'failed');
    form.classList.add(status);
    form.setAttribute('data-status', status);
    o.removeAttribute('aria-hidden');
    o.setAttribute('role', kind === 'ok' ? 'status' : 'alert');
    o.style.display = 'block';
    o.hidden = false;
    o.textContent = text;
  }

  function setButton(btn, text, disabled) {
    if (!btn) { return; }
    btn.disabled = disabled;
    if (btn.tagName === 'INPUT') { btn.value = text; }
    else { btn.textContent = text; }
  }

  Array.prototype.forEach.call(forms, function (form) {
    var sending = false;
    var btn = form.querySelector('button[type="submit"], input[type="submit"]');
    var label = btn ? (btn.tagName === 'INPUT' ? btn.value : btn.textContent) : '';

    form.addEventListener('submit', function (e) {
      if (sending) { e.preventDefault(); return; }
      var bad = null, badEmail = false, badName = false, badMsg = false;
      Array.prototype.forEach.call(form.querySelectorAll('input[required], textarea[required]'), function (el) {
        var v = (el.value || '').trim(), ok = v !== '';
        if (!ok && el.name === 'your-name') { badName = true; }
        if (!ok && el.name === 'your-message') { badMsg = true; }
        if (ok && el.type === 'email' && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v)) { ok = false; }
        if (!ok && el.type === 'email') { badEmail = true; }
        el.setAttribute('aria-invalid', ok ? 'false' : 'true');
        if (!ok && !bad) { bad = el; }
      });
      if (bad) {
        e.preventDefault();
        var msg = 'Please fill in the required fields (*).';
        if (badName && !badEmail && !badMsg) { msg = 'Please enter your name.'; }
        else if (badEmail && !badName && !badMsg) { msg = 'Please enter a valid email address.'; }
        else if (badMsg && !badName && !badEmail) { msg = 'Please enter your message.'; }
        say(form, msg, 'err');
        bad.focus();
        return;
      }
      var token = form.querySelector('[name="cf-turnstile-response"]');
      if (form.querySelector('.cf-turnstile') && token && !token.value) {
        e.preventDefault();
        say(form, 'Please wait a moment for the security check to finish, then press Send again.', 'err');
        return;
      }
      setButton(btn, 'Sending\u2026', true);

      /* Without fetch, the browser submits the form normally to /api/contact. */
      if (!window.fetch || !window.FormData) { return; }
      e.preventDefault();
      if (sending) { return; }
      sending = true;

      var data = new window.FormData(form);
      data.set('_page', location.href);
      var oldResponse = form.querySelector('.wpcf7-response-output');
      if (oldResponse) { oldResponse.hidden = true; }

      window.fetch('/api/contact', {
        method: 'POST',
        body: data,
        headers: { 'Accept': 'application/json' },
        credentials: 'same-origin'
      }).then(function (response) {
        return response.json().catch(function () { return null; }).then(function (result) {
          if (response.ok && result && result.ok === true) {
            /* Show the same thank-you message on a fresh contact page, as before. */
            var next = typeof result.redirect === 'string' && /^\/(?!\/)[A-Za-z0-9/_-]*\?sent=1$/.test(result.redirect)
              ? result.redirect : '/contact/?sent=1';
            location.assign(next);
            return;
          }
          var error = new Error(result && typeof result.error === 'string' && result.error
            ? result.error : 'There was an error trying to send your message. Please try again later.');
          error.fromServer = true;
          throw error;
        });
      }).catch(function (err) {
        sending = false;
        setButton(btn, label, false);
        var text = 'There was an error trying to send your message. Please try again later.';
        if (serverMessage(err)) { text = err.message; }
        say(form, text, 'err');
        /* Turnstile tokens are single-use; get a new one for the next attempt. */
        try {
          if (window.turnstile && typeof window.turnstile.reset === 'function' && form.querySelector('.cf-turnstile')) {
            window.turnstile.reset();
          }
        } catch (x) {}
      });
    });

    /* Back/forward cache: re-enable the button when the page is shown again. */
    window.addEventListener('pageshow', function () {
      setButton(btn, label, false);
    });
  });

  /* Result sent back by the handler: ?sent=1 (ok) or ?sent=0 (error). */
  var m = location.search.match(/[?&]sent=(\d)/);
  if (m) {
    var form = forms[0];
    if (m[1] === '1') { say(form, 'Thank you for your message. It has been sent.', 'ok'); }
    else { say(form, 'There was an error trying to send your message. Please try again later.', 'err'); }
    try { form.scrollIntoView({ block: 'center' }); } catch (x) {}
  }
})();
