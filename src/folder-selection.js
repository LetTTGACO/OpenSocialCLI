import { CommandError } from './command-error.js';

export class FolderSelectionError extends CommandError {
  /** @param {string[]} [folderIds] */
  constructor(folderIds = []) {
    if (folderIds.length) {
      super('FOLDER_NAME_AMBIGUOUS', `有多个收藏夹使用这个名称。请用 --folder-id 指定其中一个（${folderIds.join('、')}）。`);
    } else {
      super('FOLDER_NOT_FOUND', '没有匹配名称的收藏夹。请运行 user favorites folders 检查名称或改用 --folder-id。');
    }
    this.folderIds = folderIds;
  }
}

/** @param {{id: string, title: string}[]} folders @param {string} name */
export function folderIdByName(folders, name) {
  const matches = new Set(folders.filter(({ title }) => title === name).map(({ id }) => id));
  const ids = [...matches];
  if (ids.length !== 1) throw new FolderSelectionError(ids);
  return ids[0];
}
