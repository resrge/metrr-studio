// Global hotkeys never take a key you type with (app/main.js and renderer.js agree).
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const grab = (file) => {
  const src = fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
  return new Function(`${src.match(/function isTypingKey[\s\S]*?\n}/)[0]}; return isTypingKey;`)();
};
for (const isTypingKey of [grab('app/main.js'), grab('app/renderer/renderer.js')]) {
  for (const k of ['S', 'Shift+S', 'Shift+1', '7', 'Space', 'Shift+Space', 'Enter', 'Tab', 'Shift+/', '`', '\\']) assert.equal(isTypingKey(k), true, k);
  for (const k of ['Ctrl+Shift+S', 'Alt+S', 'Ctrl+1', 'Super+S', 'F5', 'Shift+F5', 'F13', 'F24', 'num1', 'Shift+num5', 'Pause', 'Shift+Up', 'Home']) assert.equal(isTypingKey(k), false, k);
}
console.log('hotkey tests passed');
