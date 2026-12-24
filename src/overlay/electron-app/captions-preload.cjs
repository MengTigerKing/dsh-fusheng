'use strict';

const { ipcRenderer } = require('electron');

let lastIndex = -1;
let root;
let pointer;

window.addEventListener('DOMContentLoaded', () => {
  document.querySelector('button').addEventListener('click', () => ipcRenderer.send('captions:done'));
  const body = document.body;
  body.addEventListener('pointerdown', event => {
    if (!body.classList.contains('editing') || !event.isPrimary || event.button !== 0 || event.target.closest('button')) return;
    pointer = event.pointerId;
    body.setPointerCapture(pointer);
    ipcRenderer.send('captions:drag', 'start', { x: event.clientX, y: event.clientY });
  });
  body.addEventListener('pointermove', event => {
    if (pointer === event.pointerId) ipcRenderer.send('captions:drag', 'move');
  });
  for (const name of ['pointerup', 'pointercancel', 'lostpointercapture']) {
    body.addEventListener(name, event => {
      if (pointer !== event.pointerId) return;
      pointer = undefined;
      ipcRenderer.send('captions:drag', 'end');
    });
  }
});

ipcRenderer.on('voice-agent:lyrics', (_event, frame) => {
  root ??= document.querySelector('main');
  document.body.classList.toggle('editing', Boolean(frame?.editing));
  if (!frame?.editing) pointer = undefined;
  if (!frame) {
    lastIndex = -1;
    root.replaceChildren();
    return;
  }
  root.style.setProperty('--size', frame.size + 'px');
  root.style.setProperty('--current', frame.currentColor);
  root.style.setProperty('--side', frame.sideColor);
  const alpha = Math.round(frame.opacity * 255 / 100).toString(16).padStart(2, '0');
  root.style.setProperty('--background', frame.backgroundColor + alpha);
  root.classList.toggle('clear', frame.opacity === 0);
  root.classList.toggle('single', !frame.previous && !frame.next);
  const scroll = lastIndex >= 0 && frame.index === lastIndex + 1;
  const motion = !window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const lines = [frame.previous, frame.current, frame.next];
  const rows = lines.map((text, i) => {
    const row = document.createElement('div');
    row.textContent = text;
    row.className = ['previous', 'current', 'next'][i];
    return row;
  });
  root.replaceChildren(...rows);
  if (motion && scroll) {
    const easing = { duration: 260, easing: 'cubic-bezier(.2,.78,.28,1)' };
    for (const [i, row] of rows.entries()) {
      const scale = [1.3, .76, 1][i];
      row.animate([
        { transform: 'translateY(var(--step)) scale(' + scale + ')', opacity: [.98, .63, 0][i] },
        { transform: 'translateY(0) scale(1)' },
      ], easing);
    }
  }
  lastIndex = frame.index;
});
