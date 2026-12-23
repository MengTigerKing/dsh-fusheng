'use strict';

function speechSpeed(value) {
  return Number.isFinite(value) && value >= 0.5 && value <= 2 ? Math.round(value * 10) / 10 : 1;
}

module.exports = { speechSpeed };
