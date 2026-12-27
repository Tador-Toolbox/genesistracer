/* Show/hide password eye — GenesisTracer 2.1.1
   Adds an eye button inside every <input type="password"> on the page.
   RTL/LTR aware (logical CSS), mobile-friendly, keeps focus + caret. */
(function () {
  if (window.__pwToggleLoaded) return;
  window.__pwToggleLoaded = true;

  var EYE = '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M1 12s4-7 11-7 11 7 11 7-4 7-11 7S1 12 1 12z"/><circle cx="12" cy="12" r="3"/></svg>';
  var EYE_OFF = '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M17.94 17.94A10.94 10.94 0 0 1 12 19C5 19 1 12 1 12a20.3 20.3 0 0 1 5.06-5.94"/><path d="M9.9 4.24A10.4 10.4 0 0 1 12 4c7 0 11 7 11 7a20.4 20.4 0 0 1-3.17 4.19"/><path d="M14.12 14.12a3 3 0 1 1-4.24-4.24"/><line x1="1" y1="1" x2="23" y2="23"/></svg>';

  function isEnglish() {
    var l = (document.documentElement.getAttribute('lang') || '').toLowerCase();
    var d = (document.documentElement.getAttribute('dir') || '').toLowerCase();
    return l.indexOf('en') === 0 || (d === 'ltr' && l.indexOf('he') !== 0);
  }
  function label(shown) {
    if (isEnglish()) return shown ? 'Hide password' : 'Show password';
    return shown ? 'הסתר סיסמה' : 'הצג סיסמה';
  }

  function injectCss() {
    if (document.getElementById('pwt-css')) return;
    var s = document.createElement('style');
    s.id = 'pwt-css';
    s.textContent =
      '.pwt-wrap{position:relative;display:block;width:100%}' +
      '.pwt-wrap>input.pwt-input{width:100%;box-sizing:border-box;padding-inline-end:44px !important}' +
      'input.pwt-input::-ms-reveal,input.pwt-input::-ms-clear{display:none}' +
      '.pwt-btn{position:absolute;top:50%;transform:translateY(-50%);inset-inline-end:4px;' +
      'width:38px;height:38px;display:flex;align-items:center;justify-content:center;' +
      'background:transparent;border:0;border-radius:8px;padding:0;margin:0;cursor:pointer;' +
      'color:#6b7280;-webkit-tap-highlight-color:transparent;z-index:2}' +
      '.pwt-btn:hover{color:#111111}' +
      '.pwt-btn:focus-visible{outline:2px solid #E8001C;outline-offset:1px}';
    document.head.appendChild(s);
  }

  function enhance(input) {
    if (input.dataset.pwt) return;
    input.dataset.pwt = '1';

    var cs = window.getComputedStyle(input);
    var wrap = document.createElement('span');
    wrap.className = 'pwt-wrap';
    // move the input's outer margins onto the wrapper so the eye stays centred on the field
    wrap.style.marginTop = cs.marginTop;
    wrap.style.marginBottom = cs.marginBottom;
    wrap.style.marginLeft = cs.marginLeft;
    wrap.style.marginRight = cs.marginRight;
    input.parentNode.insertBefore(wrap, input);
    wrap.appendChild(input);
    input.style.margin = '0';
    input.classList.add('pwt-input');

    var btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'pwt-btn';
    btn.innerHTML = EYE;
    btn.setAttribute('aria-label', label(false));
    btn.setAttribute('title', label(false));
    btn.setAttribute('aria-pressed', 'false');
    if (input.id) btn.setAttribute('aria-controls', input.id);

    // keep the keyboard open on mobile (don't steal focus from the field)
    btn.addEventListener('mousedown', function (e) { e.preventDefault(); });

    btn.addEventListener('click', function (e) {
      e.preventDefault();
      e.stopPropagation();
      var shown = input.type === 'text';
      var hadFocus = document.activeElement === input;
      var start = null, end = null;
      try { start = input.selectionStart; end = input.selectionEnd; } catch (_) {}
      input.type = shown ? 'password' : 'text';
      var nowShown = !shown;
      btn.innerHTML = nowShown ? EYE_OFF : EYE;
      btn.setAttribute('aria-label', label(nowShown));
      btn.setAttribute('title', label(nowShown));
      btn.setAttribute('aria-pressed', nowShown ? 'true' : 'false');
      if (hadFocus) {
        input.focus();
        try { if (start !== null) input.setSelectionRange(start, end); } catch (_) {}
      }
    });

    wrap.appendChild(btn);
  }

  function run() {
    injectCss();
    var list = document.querySelectorAll('input[type="password"]');
    for (var i = 0; i < list.length; i++) enhance(list[i]);
  }

  window.pwToggleEnhance = run; // call again if a page adds password fields later
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', run);
  else run();
})();
