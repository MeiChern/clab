(() => {
  const motion = matchMedia('(prefers-reduced-motion: reduce)');
  const canObserve = 'IntersectionObserver' in window;
  const visibleRatio = .45;
  const dialog = document.querySelector('#product-dialog');
  const dialogTitle = document.querySelector('#product-dialog-title');
  const dialogImage = document.querySelector('#product-large');
  const story = document.querySelector('#showcase');
  const chapterNav = story.querySelector('.showcase-nav');
  const chapterLinks = [...chapterNav.querySelectorAll('a')];
  const players = [...document.querySelectorAll('.product-demo')].map(section => ({
    section,
    title: section.querySelector('h3').textContent,
    stage: section.querySelector('.product-stage'),
    video: section.querySelector('.product-motion'),
    image: section.querySelector('.product-stage img'),
    toggle: section.querySelector('[data-motion-toggle]'),
    zoom: section.querySelector('[data-product-zoom]'),
    visible: !canObserve,
    preference: undefined,
  }));
  let scrollFrame = 0;
  let currentChapter;

  const clamp = value => Math.max(0, Math.min(1, value));

  function revealAt(top, viewport, start, end) {
    const progress = clamp((start - top / viewport) / (start - end));
    return progress * (2 - progress);
  }

  function syncStory() {
    const viewport = window.innerHeight;
    const readingLine = viewport * .42;
    const panels = players.map(player => player.section.getBoundingClientRect());
    const first = panels[0];
    const last = panels.at(-1);
    const active = Math.max(0, panels.findLastIndex(panel => panel.top <= readingLine));
    const rowTop = panels[active].top;
    const selected = chapterLinks.find((link, index) => panels[index].top === rowTop && link.hash === location.hash);
    const chapter = last.bottom < chapterNav.offsetHeight || first.top >= viewport
      ? undefined
      : selected ?? chapterLinks[panels.findIndex(panel => panel.top === rowTop)];

    if (chapter !== currentChapter) {
      currentChapter?.removeAttribute('aria-current');
      chapter?.setAttribute('aria-current', 'step');
      currentChapter = chapter;
    }
    const progress = clamp((readingLine - first.top) / (last.bottom - first.top));
    chapterNav.style.setProperty('--story-progress', progress.toFixed(3));

    if (motion.matches) return;
    panels.forEach(({ top }, index) => {
      const { style } = players[index].section;
      style.setProperty('--title-in', revealAt(top, viewport, 1.03, .68).toFixed(3));
      style.setProperty('--copy-in', revealAt(top, viewport, .96, .57).toFixed(3));
      style.setProperty('--media-in', revealAt(top, viewport, .9, .47).toFixed(3));
    });
  }

  function playbackEnabled(player) {
    return player.preference ?? (canObserve && !motion.matches);
  }

  function updateButton(player) {
    const label = playbackEnabled(player) && !player.video.error ? '暂停动图' : '播放动图';
    if (player.toggle.textContent !== label) player.toggle.textContent = label;
  }

  function syncPlayer(player, active) {
    const { video } = player;
    updateButton(player);
    if (!active) {
      if (!video.paused) video.pause();
      return;
    }

    if (!video.hasAttribute('src')) video.src = video.dataset.clip;
    if (video.paused && !video.error) {
      video.play().catch(error => {
        if (error.name !== 'NotAllowedError') return;
        player.preference = false;
        syncPlayers();
      });
    }
  }

  function syncPlayers() {
    const pageVisible = !document.hidden && !dialog.open;
    for (const player of players) {
      syncPlayer(player, pageVisible && player.visible && playbackEnabled(player) && !player.video.error);
    }
  }

  for (const player of players) {
    const { video, image, toggle, zoom } = player;
    toggle.hidden = false;
    toggle.addEventListener('click', () => {
      player.preference = !playbackEnabled(player) || !!video.error;
      if (video.error) video.load();
      syncPlayers();
    });
    video.addEventListener('playing', () => video.classList.add('has-frame'));
    video.addEventListener('error', () => {
      video.classList.remove('has-frame');
      syncPlayers();
    });

    zoom.hidden = false;
    zoom.addEventListener('click', () => {
      dialogTitle.textContent = player.title;
      dialog.style.setProperty('--product-zoom-width', `${image.getAttribute('width')}px`);
      dialogImage.src = image.src;
      dialogImage.alt = image.alt;
      dialog.showModal();
      dialogImage.parentElement.scrollTo(0, 0);
      syncPlayers();
    });
    updateButton(player);
  }

  dialog.addEventListener('click', event => {
    if (event.target === dialog) dialog.close();
  });
  dialog.addEventListener('close', syncPlayers);
  document.addEventListener('visibilitychange', syncPlayers);
  motion.addEventListener('change', () => {
    if (motion.matches) {
      for (const player of players) {
        if (player.preference === true) player.preference = undefined;
        player.video.classList.remove('has-frame');
      }
    }
    syncStory();
    syncPlayers();
  });

  function scheduleScrollUpdate() {
    if (scrollFrame) return;
    scrollFrame = requestAnimationFrame(() => {
      scrollFrame = 0;
      syncStory();
    });
  }

  window.addEventListener('scroll', scheduleScrollUpdate, { passive: true });
  window.addEventListener('resize', scheduleScrollUpdate);
  window.addEventListener('hashchange', scheduleScrollUpdate);
  syncStory();
  story.classList.add('story-ready');

  if (!canObserve) return;
  const stages = new Map(players.map(player => [player.stage, player]));
  const visibility = new IntersectionObserver(entries => {
    for (const entry of entries) {
      const player = stages.get(entry.target);
      player.visible = entry.isIntersecting && entry.intersectionRatio >= visibleRatio;
    }
    syncPlayers();
  }, { threshold: visibleRatio });
  players.forEach(player => visibility.observe(player.stage));
  if (!motion.matches) {
    const reveal = new IntersectionObserver(entries => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        entry.target.classList.add('is-inview');
        reveal.unobserve(entry.target);
      }
    }, { threshold: .12 });
    document.querySelectorAll('[data-reveal]').forEach(section => reveal.observe(section));
  }
})();
