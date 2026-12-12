import { PNG } from 'pngjs';
import encodeQR from 'qr';
import decodeQR from 'qr/decode.js';

/** @param {NodeJS.WriteStream} [output] */
export function douyinTerminalQr(output = process.stderr) {
  const interactive = output.isTTY && process.env.TERM !== 'dumb';
  let active = false;
  let message = '';
  let qr = '';
  let side = 0;

  function draw() {
    let content = message;
    if (qr) {
      if (output.columns >= side * 2 && output.rows >= side + 2) content += '\n' + qr;
      else content += `\n请放大终端窗口或缩小字号，至少需要 ${side * 2} 列 × ${side + 2} 行。调整后会自动显示。`;
    }
    output.write('\x1b[H\x1b[2J' + content + '\n');
  }

  return {
    /** @param {string} path @param {Buffer | null} image @param {boolean} verifying */
    show(path, image, verifying) {
      message = verifying ? '请用抖音 App 扫码完成二次验证。' : '请用抖音 App 扫码并确认登录。';
      qr = '';
      if (!image) message = '正在等待抖音更新二维码…';
      else if (!interactive) message += `二维码图片保存在 ${path}`;
      else {
        try {
          const value = decodeQR(PNG.sync.read(image));
          // The term renderer fills cell backgrounds, including the font's line spacing.
          qr = encodeQR(value, 'term', { border: 4 });
          side = qr.split('\n').length - 1;
        } catch {
          message += `请扫 Chrome 中的二维码，或打开 ${path}`;
        }
      }
      if (!interactive) {
        output.write(message + '\n');
        return;
      }
      if (!active) {
        active = true;
        output.write('\x1b[?1049h');
        output.on('resize', draw);
      }
      draw();
    },
    close() {
      if (active) {
        output.off('resize', draw);
        output.write('\x1b[?1049l');
        active = false;
      }
    },
  };
}
