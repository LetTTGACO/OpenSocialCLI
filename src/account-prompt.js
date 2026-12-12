import { createInterface } from 'node:readline';
import { stripVTControlCharacters } from 'node:util';
import { CommandError } from './command-error.js';

/** @param {string} name */
function terminalName(name) {
  return stripVTControlCharacters(name).replace(/[\p{Cc}\p{Cf}]/gu, '');
}

/** @param {string} title @param {string[]} options @param {string} nonInteractive */
export async function choose(title, options, nonInteractive) {
  if (!process.stdin.isTTY || !process.stderr.isTTY) throw new CommandError('INVALID_ARGUMENT', nonInteractive);
  const input = createInterface({ input: process.stdin, terminal: false });
  try {
    process.stderr.write(title + '\n' + options.map((s, i) => `  ${i + 1}. ${s}`).join('\n') + '\n请输入序号：');
    for await (const line of input) {
      const answer = line.trim();
      const number = Number(answer);
      if (/^[1-9]\d*$/.test(answer) && number <= options.length) return number - 1;
      process.stderr.write('请输入列表中的序号：');
    }
    throw new CommandError('INVALID_ARGUMENT', '已取消选择。');
  } finally {
    input.close();
  }
}

/** @param {string | undefined} explicit */
export async function loginPlatform(explicit) {
  if (explicit === 'douyin' || explicit === 'bilibili') return explicit;
  if (explicit !== undefined) throw new CommandError('INVALID_ARGUMENT', '平台必须是 douyin 或 bilibili。');
  const index = await choose('请选择登录平台', ['抖音', 'B 站'], '非交互登录请用 --platform 指定 douyin 或 bilibili。');
  return index === 0 ? 'douyin' : 'bilibili';
}

/** @typedef {import('./local-accounts.js').LocalAccount} LocalAccount */

/** @param {LocalAccount} account */
export function publicId(account) {
  return account.platform === 'bilibili' ? account.id : account.unique_id || null;
}

/** @param {LocalAccount} account */
export function accountLabel(account) {
  return (account.platform === 'douyin' ? '抖音' : 'B 站') + ' · ' + terminalName(account.name) +
    '（' + terminalName(publicId(account) ?? '未取得抖音号') + '）';
}

/** @param {LocalAccount[]} accounts @param {string} [selector] @param {LocalAccount | null} [preferred] */
export async function selectAccount(accounts, selector, preferred) {
  if (!accounts.length) throw new CommandError('AUTH_REQUIRED', '本机还未登录，请运行 opensocial auth login。');
  if (selector === undefined && preferred) return preferred;
  const qualified = selector?.match(/^(douyin|bilibili):(.+)$/u);
  const matches = selector === undefined ? accounts : accounts.filter(account => {
    if (qualified) return account.platform === qualified[1] && publicId(account) === qualified[2];
    return account.name === selector || publicId(account) === selector;
  });
  if (!matches.length) throw new CommandError('INVALID_ARGUMENT', '找不到匹配的账号，请运行 opensocial auth list。');
  if (matches.length === 1) return matches[0];
  const labels = matches.map(accountLabel);
  const index = await choose('请选择本次操作的账号', labels,
    selector === undefined ? '有多个账号，请用 --account 指定账号或设置默认账号。' : '多个账号匹配，请在终端选择或用 平台:ID 指定。');
  if (labels.indexOf(labels[index]) !== labels.lastIndexOf(labels[index])) {
    throw new CommandError('INVALID_ARGUMENT', '当前显示信息不足以区分账号，请重新扫码更新抖音号后再选。');
  }
  return matches[index];
}
