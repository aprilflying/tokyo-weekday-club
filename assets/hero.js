// Start each hand-drawn sun at its kana's reading position. Speed is in px/s,
// as in the original homepage. Radii exclude the clear border of each SVG.
window.startTWCGreeting = function (box) {
  if (!box || !box.animate || !window.matchMedia) return;
  const reduce = window.matchMedia('(prefers-reduced-motion: reduce)');
  const specs = [
    ['.twc-kon', 32, 25, 0.426],
    ['.twc-ni', 28, -33, 0.406],
    ['.twc-chi', 50, 30, 0.426],
    ['.twc-wa', -45, -38, 0.416]
  ];
  let animations = [];
  function stop() {
    for (const animation of animations) animation.cancel();
    animations = [];
  }

  function play() {
    stop();
    if (reduce.matches) return;
    const bounds = box.getBoundingClientRect();
    if (!bounds.width || !bounds.height) return;
    const balls = specs.map(([selector, vx, vy, radius]) => {
      const el = box.querySelector(selector);
      const rect = el.getBoundingClientRect();
      const x = rect.left - bounds.left + rect.width / 2;
      const y = rect.top - bounds.top + rect.width / 2;
      return { el, x, y, x0: x, y0: y, vx, vy, r: radius * rect.width,
        width: rect.width, frames: [], turned: false };
    });

    // Simulate once, keeping only direction changes. Percentage translations
    // scale with the artwork. The browser interpolates without per-frame JS.
    const fps = 60, seconds = 90, steps = seconds * fps;
    function reflect(b) {
      if (b.x < b.r || b.x > bounds.width - b.r) {
        b.x = Math.max(b.r, Math.min(bounds.width - b.r, b.x));
        b.vx = (b.x === b.r ? 1 : -1) * Math.abs(b.vx);
        b.turned = true;
      }
      if (b.y < b.r || b.y > bounds.height - b.r) {
        b.y = Math.max(b.r, Math.min(bounds.height - b.r, b.y));
        b.vy = (b.y === b.r ? 1 : -1) * Math.abs(b.vy);
        b.turned = true;
      }
    }
    function bounce(a, b) {
      let dx = b.x - a.x, dy = b.y - a.y;
      const distance = Math.hypot(dx, dy);
      const overlap = a.r + b.r - distance;
      if (overlap <= 0 || !distance) return;
      dx /= distance;
      dy /= distance;
      a.x -= dx * overlap / 2; a.y -= dy * overlap / 2;
      b.x += dx * overlap / 2; b.y += dy * overlap / 2;
      // Equal masses exchange the components along their line of contact.
      const speed = (b.vx - a.vx) * dx + (b.vy - a.vy) * dy;
      if (speed < 0) {
        a.vx += speed * dx; a.vy += speed * dy;
        b.vx -= speed * dx; b.vy -= speed * dy;
      }
      a.turned = b.turned = true;
    }
    for (let step = 0; step <= steps; step++) {
      if (step) {
        for (const b of balls) {
          b.x += b.vx / fps;
          b.y += b.vy / fps;
          reflect(b);
        }
        for (let i = 0; i < balls.length; i++) {
          for (let j = i + 1; j < balls.length; j++) bounce(balls[i], balls[j]);
        }
      }
      for (const b of balls) {
        if (!b.turned && step && step !== steps) continue;
        reflect(b);
        const x = (100 * (b.x - b.x0) / b.width).toFixed(3);
        const y = (100 * (b.y - b.y0) / b.width).toFixed(3);
        b.frames.push({ offset: step / steps, transform: 'translate(' + x + '%, ' + y + '%)' });
        b.turned = false;
      }
    }
    animations = balls.map(b => b.el.animate(b.frames, {
      duration: seconds * 1000 / 1.25, iterations: Infinity, direction: 'alternate', easing: 'linear'
    }));
  }

  play();
  reduce.addEventListener?.('change', play);
  return () => {
    reduce.removeEventListener?.('change', play);
    stop();
  };
};
