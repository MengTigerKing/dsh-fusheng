'use strict';

// All values are device-independent pixels. The avatar stays at the right
// edge even when an expand/collapse animation finishes during a drag.
const BAR_HEIGHT = 88;
const AVATAR_CENTER = { right: true, x: BAR_HEIGHT / 2, y: BAR_HEIGHT / 2 };

function overlayBounds(work, point, grab, expanded, panel, constrain = true) {
  const width = Math.min(expanded ? 584 : BAR_HEIGHT, work.width);
  const height = Math.min(BAR_HEIGHT + (panel ? 420 : 0), work.height);
  const offsetX = grab.right ? width - grab.x : grab.x;
  let x = Math.round(point.x - offsetX);
  let y = Math.round(point.y - grab.y);
  // Crossing a seam must not pin the entire bar to either monitor.
  if (constrain) {
    x = Math.min(Math.max(x, work.x), work.x + work.width - width);
    y = Math.min(Math.max(y, work.y), work.y + work.height - height);
  }
  return { x, y, width, height };
}

module.exports = { BAR_HEIGHT, AVATAR_CENTER, overlayBounds };
