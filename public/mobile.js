// ========================================================
// TEKINMAIL // MOBILE BEHAVIOUR
// Loaded after app.js (shares its global scope).
// ========================================================

(function () {
  const isMobile = () => window.matchMedia('(max-width: 900px)').matches;

  // ------------------------------------------------------
  // 1. Visual viewport -> CSS vars: sheets stay above the on-screen keyboard
  // ------------------------------------------------------
  const vv = window.visualViewport;
  if (vv) {
    const root = document.documentElement.style;
    const syncViewport = () => {
      if (Math.abs(vv.scale - 1) > 0.01) return; // pinch zoom, not a keyboard
      root.setProperty('--vv-height', `${vv.height}px`);
      root.setProperty('--vv-top', `${vv.offsetTop}px`);
    };
    vv.addEventListener('resize', syncViewport);
    vv.addEventListener('scroll', syncViewport);
    syncViewport();
  }

  // ------------------------------------------------------
  // 2. Back button / back swipe closes the open modal instead of leaving the app.
  //    history.state.tmDepth is kept equal to the number of open modals.
  // ------------------------------------------------------
  const layers = Array.from(document.querySelectorAll('.modal-layer'));
  const isOpen = (el) => !el.classList.contains('hidden');
  const depth = () => (history.state && history.state.tmDepth) || 0;
  let openStack = []; // in opening order, last one is on top

  // A reload may leave a stale depth behind
  if (depth() > 0) history.replaceState({ tmDepth: 0 }, '');

  function reconcileHistory() {
    openStack = openStack.filter(isOpen);
    layers.forEach((el) => { if (isOpen(el) && !openStack.includes(el)) openStack.push(el); });

    if (openStack.length < depth()) {
      history.go(openStack.length - depth());
    } else if (isMobile()) {
      for (let d = depth() + 1; d <= openStack.length; d++) history.pushState({ tmDepth: d }, '');
    }
  }

  const observer = new MutationObserver(reconcileHistory);
  layers.forEach((el) => observer.observe(el, { attributes: true, attributeFilter: ['class'] }));

  window.addEventListener('popstate', () => {
    // The backdrop runs each modal's own close logic
    openStack.filter(isOpen).slice(depth()).reverse().forEach((el) => {
      const backdrop = el.querySelector('.modal-backdrop-click');
      if (backdrop) backdrop.click();
    });
  });

  // ------------------------------------------------------
  // 3. Phones suspend timers in the background: fetch right away on return,
  //    so a code is there when switching back from another app
  // ------------------------------------------------------
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && currentUser && messagesHydrated) {
      loadMessages({ silent: true });
    }
  });
})();
