(() => {
  const slides = [...document.querySelectorAll('[data-slide]')];
  const reading = document.querySelector('#reading'), back = document.querySelector('#back'), next = document.querySelector('#next');
  const selector = document.querySelector('#slide-select'), status = document.querySelector('#build-status');
  let active = 0, all = false;
  const shown = slides.map(() => 0);
  const count = i => slides[i].querySelectorAll('[data-step]').length;
  function render(focus = false) {
    document.body.classList.toggle('playing', !all);
    slides.forEach((slide, i) => {
      slide.hidden = !all && i !== active;
      slide.querySelectorAll('[data-step]').forEach(point => {
        const hidden = !all && Number(point.dataset.step) > shown[i];
        point.classList.toggle('unrevealed', hidden);
        if (hidden) point.setAttribute('aria-hidden', 'true'); else point.removeAttribute('aria-hidden');
      });
    });
    document.querySelectorAll('[data-go]').forEach(link => {
      if (!all && Number(link.dataset.go) === active) link.setAttribute('aria-current', 'step'); else link.removeAttribute('aria-current');
    });
    selector.value = String(active);
    back.disabled = active === 0 && shown[0] === 0;
    next.disabled = active === slides.length - 1 && shown[active] === count(active);
    next.textContent = next.disabled ? 'End of deck' : shown[active] < count(active) ? 'Reveal' : 'Next slide';
    status.textContent = `Point ${shown[active]} of ${count(active)}`;
    document.querySelector('#position').textContent = all ? `· ${slides.length} slides` : `· Slide ${active + 1} of ${slides.length}`;
    reading.textContent = all ? 'Present slides' : 'Read all slides';
    document.querySelector('.controls').hidden = all;
    if (focus) {
      const heading = slides[active].querySelector('h1,h2');
      heading.focus({ preventScroll: true });
      const rect = heading.getBoundingClientRect();
      // Footer navigation must bring the next heading back into view on short screens.
      if (rect.top < 16 || rect.bottom > innerHeight) heading.scrollIntoView({ block: 'start', behavior: 'instant' });
    }
  }
  function go(index) { active = Math.max(0, Math.min(slides.length - 1, index)); render(true); }
  function advance() { if (shown[active] < count(active)) { shown[active]++; render(); } else go(active + 1); }
  function previous() { if (shown[active] > 0) { shown[active]--; render(); } else if (active > 0) { shown[active - 1] = count(active - 1); go(active - 1); } }
  document.querySelectorAll('[data-go]').forEach(link => link.addEventListener('click', event => { active = Number(link.dataset.go); if (all) return; event.preventDefault(); go(active); }));
  selector.addEventListener('change', () => { go(Number(selector.value)); if (all) slides[active].scrollIntoView(); });
  reading.addEventListener('click', () => { all = !all; render(); });
  back.addEventListener('click', previous); next.addEventListener('click', advance);
  document.addEventListener('keydown', event => {
    if (all || event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
    if (event.target instanceof Element && event.target.closest('input,textarea,select,button,a,[contenteditable]')) return;
    if (['ArrowRight', 'ArrowDown', 'PageDown', ' '].includes(event.key)) { event.preventDefault(); advance(); }
    else if (['ArrowLeft', 'ArrowUp', 'PageUp'].includes(event.key)) { event.preventDefault(); previous(); }
    else if (event.key === 'Home') { event.preventDefault(); go(0); }
    else if (event.key === 'End') { event.preventDefault(); go(slides.length - 1); }
    else if (event.key === 'Escape') { all = true; render(); }
  });
  const fullscreen = document.querySelector('#fullscreen');
  fullscreen.hidden = !document.fullscreenEnabled;
  fullscreen.addEventListener('click', async () => {
    try { if (document.fullscreenElement) await document.exitFullscreen(); else await document.documentElement.requestFullscreen(); }
    catch { document.querySelector('#notice').textContent = 'Fullscreen is unavailable here. You can continue presenting inline.'; }
  });
  document.addEventListener('fullscreenchange', () => { fullscreen.textContent = document.fullscreenElement ? 'Exit fullscreen' : 'Fullscreen'; });
  reading.hidden = false;
  document.querySelector('.mobile-outline').hidden = false;
  document.querySelector('.controls').hidden = false;
  const initial = slides.findIndex(slide => `#${slide.id}` === location.hash);
  if (initial >= 0) active = initial;
  render();
})();
