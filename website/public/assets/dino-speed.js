export const SPEED_RULE = Object.freeze({
  start: 6,
  acceleration: 0.001,
  threshold: 13,
});

export function advanceSpeed(speed) {
  return speed < SPEED_RULE.threshold ? speed + SPEED_RULE.acceleration : speed;
}

export function simulateSpeed(updates) {
  let speed = SPEED_RULE.start;
  for (let update = 0; update < updates; update += 1) {
    speed = advanceSpeed(speed);
  }
  return speed;
}
