(() => {
  const hero = document.querySelector('.hero');
  const art = hero.querySelector('.hero-art');
  const crab = art.querySelector('.crab-response');
  const eyes = [...crab.querySelectorAll('.crab-eye')];
  const dispatch = art.querySelector('[data-paper-dispatch]');
  const status = art.querySelector('[data-paper-status]');
  const tasks = art.querySelectorAll('.paper-task');
  const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)');
  const canTrack = matchMedia('(any-pointer: fine) and (prefers-reduced-motion: no-preference)');
  const channels = [
    ['--crab-x', 'px'], ['--crab-y', 'px'], ['--crab-tilt', 'deg'],
    ['--crab-look-x', '%'], ['--crab-look-y', '%'],
  ];
  const rest = channels.map(() => 0);
  const claws = ['--crab-claw-left', '--crab-claw-right'].map(property => ({ property, angle: 0, velocity: 0, target: 0 }));
  const current = [...rest];
  let target = rest;
  let frame = 0;
  let previousTime = 0;
  let geometry;

  dispatch.hidden = false;
  dispatch.addEventListener('click', () => {
    art.classList.add('is-dispatched');
    dispatch.querySelector('span').textContent = '再演示一次';
    status.textContent = '已把任务分别分给 Codex、Claude Code 和 Gemini CLI。';
    if (reduceMotion.matches) return;
    tasks.forEach((task, index) => {
      task.getAnimations().forEach(animation => animation.cancel());
      const angle = getComputedStyle(task).getPropertyValue('--paper-angle');
      task.animate([
        { transform: `translateY(-11px) rotateX(-30deg) rotate(${angle})`, opacity: .6 },
        { transform: `rotate(${angle})`, opacity: 1 },
      ], { duration: 370, delay: index * 110, easing: 'cubic-bezier(.2,.8,.2,1)' });
    });
  });

  function updateClaws(elapsed) {
    const dt = Math.min(elapsed / 1000, .025);
    let settling = false;
    let rotated = false;
    for (const claw of claws) {
      claw.velocity += ((claw.target - claw.angle) * 270 - claw.velocity * 19) * dt;
      claw.angle += claw.velocity * dt;
      if (Math.abs(claw.target - claw.angle) > .015 || Math.abs(claw.velocity) > .12) {
        settling = true;
      } else {
        claw.angle = claw.target;
        claw.velocity = 0;
      }
      if (Math.abs(claw.angle) > .03) rotated = true;
      crab.style.setProperty(claw.property, `${claw.angle.toFixed(3)}deg`);
    }
    crab.toggleAttribute('data-claw-moving', rotated);
    return settling;
  }

  function render(time) {
    const elapsed = previousTime ? Math.min(time - previousTime, 40) : 16;
    const easing = 1 - Math.exp(-elapsed / 85);
    let moving = false;

    channels.forEach(([property, unit], index) => {
      const difference = target[index] - current[index];
      if (Math.abs(difference) > .025) {
        current[index] += difference * easing;
        moving = true;
      } else {
        current[index] = target[index];
      }
      crab.style.setProperty(property, `${current[index].toFixed(3)}${unit}`);
    });

    if (updateClaws(elapsed)) moving = true;
    previousTime = moving ? time : 0;
    frame = moving ? requestAnimationFrame(render) : 0;
  }

  function aim(values, leftClaw = 0, rightClaw = 0) {
    target = values;
    claws[0].target = leftClaw;
    claws[1].target = rightClaw;
    if (!frame) frame = requestAnimationFrame(render);
  }

  function measure() {
    const heroBox = hero.getBoundingClientRect();
    const artBox = art.getBoundingClientRect();
    const [leftEye, rightEye] = eyes.map(eye => eye.getBoundingClientRect());
    const scale = Math.min(1, heroBox.width / 920);
    return {
      heroBox,
      scale,
      reachRight: Math.min(52 * scale, Math.max(0, innerWidth - artBox.right - 20)),
      eyeX: (leftEye.left + leftEye.width / 2 + rightEye.left + rightEye.width / 2) / 2 - current[0],
      eyeY: (leftEye.top + leftEye.height / 2 + rightEye.top + rightEye.height / 2) / 2 - current[1],
    };
  }

  function clamp(value) {
    return Math.min(1, Math.max(-1, value));
  }

  hero.addEventListener('pointermove', event => {
    if (!canTrack.matches || event.pointerType !== 'mouse') return;

    const { heroBox, scale, reachRight, eyeX, eyeY } = geometry ??= measure();
    const x = clamp((event.clientX - heroBox.left) / heroBox.width * 2 - 1);
    const y = clamp((event.clientY - heroBox.top) / heroBox.height * 2 - 1);
    const shiftX = x * (x > 0 ? reachRight : 36 * scale);
    const shiftY = y * 19 * scale;
    const gazeX = event.clientX - eyeX - shiftX;
    const gazeY = event.clientY - eyeY - shiftY;
    const gazeReach = Math.max(72, Math.hypot(gazeX, gazeY));
    aim([
      shiftX, shiftY, x * 6 * scale,
      gazeX / gazeReach * 28, gazeY / gazeReach * 24,
    ], (-x * 3.2 - y - .25) * scale, (x * 3.55 - y * 1.1 + .25) * scale);
  }, { passive: true });

  function release() {
    geometry = undefined;
    if (target !== rest) aim(rest);
  }

  hero.addEventListener('pointerleave', release);
  hero.addEventListener('pointercancel', release);
  window.addEventListener('blur', release);
  window.addEventListener('resize', release);
  window.addEventListener('scroll', release, { passive: true });

  canTrack.addEventListener('change', () => {
    if (canTrack.matches) return;
    cancelAnimationFrame(frame);
    frame = 0;
    previousTime = 0;
    target = rest;
    geometry = undefined;
    current.fill(0);
    crab.removeAttribute('data-claw-moving');
    for (const claw of claws) {
      claw.angle = claw.velocity = claw.target = 0;
      crab.style.removeProperty(claw.property);
    }
    for (const [property] of channels) crab.style.removeProperty(property);
  });
})();
