import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { PNG } from 'pngjs';
import encodeQR from 'qr';
import decodeQR from 'qr/decode.js';
import { douyinTerminalQr } from '../src/douyin-terminal-qr.js';

function raster(rows, width, height) {
  const image = new PNG({ width: rows[0].length * width, height: rows.length * height });
  for (let y = 0; y < image.height; y++) {
    for (let x = 0; x < image.width; x++) {
      const pixel = (y * image.width + x) * 4;
      const dark = rows[Math.floor(y / height)][Math.floor(x / width)];
      image.data.fill(dark ? 0 : 255, pixel, pixel + 3);
      image.data[pixel + 3] = 255;
    }
  }
  return image;
}

test('终端放大后显示整格背景码，更新后可解出新的扫码内容', (t) => {
  const term = process.env.TERM;
  process.env.TERM = 'xterm-256color';
  t.after(() => { if (term === undefined) delete process.env.TERM; else process.env.TERM = term; });
  const frames = [];
  const output = Object.assign(new EventEmitter(), { isTTY: true, rows: 24, columns: 80, write: s => frames.push(s) });
  const display = douyinTerminalQr(output);
  for (const data of ['login', 'refreshed', 'verification']) {
    const png = PNG.sync.write(raster(encodeQR(data, 'raw', { border: 4 }), 5, 5));
    display.show('login.png', png, data === 'verification');
    if (data === 'login') {
      assert.match(frames.at(-1), /请放大终端窗口/);
      output.rows = 50;
      output.emit('resize');
    }
    const frame = frames.at(-1);
    const lines = frame.split('\n').filter(line => line.startsWith('\x1b[') && line.endsWith('\x1b[0m'));
    const cells = lines.map(line => [...line.matchAll(/\x1b\[(40|1;47)m {2}\x1b\[0m/g)].map(match => match[1] === '40'));
    // With 8px-wide cells and a generous 20px line height, the full background is painted.
    assert.equal(decodeQR(raster(cells, 16, 20)), data);
    if (data === 'verification') assert.match(frame, /二次验证/);
    display.show('login.png', null, false);
    assert.doesNotMatch(frames.at(-1), /\x1b\[40m/);
  }
  display.close();
  assert.equal(output.listenerCount('resize'), 0);
  assert.equal(frames.at(-1), '\x1b[?1049l');
});
