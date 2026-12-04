const assert = require('node:assert/strict');
const robot = require('../resources/robotjs/node.napi.node');

const start = robot.getMousePos();
robot.moveMouseRelative(20, -10);
const moved = robot.getMousePos();
assert.ok(moved.x > start.x && moved.y < start.y, 'Swipe should move right and up');

robot.mouseToggle('down', 'left');
try {
  robot.moveMouseRelative(-12, 8);
  const dragged = robot.getMousePos();
  assert.ok(dragged.x < moved.x && dragged.y > moved.y, 'Drag should move left and down');
} finally {
  robot.mouseToggle('up', 'left');
}
