/** @typedef {'INVALID_ARGUMENT' | 'CONFIG_ERROR' | 'AUTH_REQUIRED' | 'SESSION_EXPIRED' | 'PLATFORM_READ_FAILED' | 'FOLDER_NOT_FOUND' | 'FOLDER_NAME_AMBIGUOUS' | 'UNEXPECTED_ERROR'} CommandErrorCode */

export class CommandError extends Error {
  /** @param {CommandErrorCode} errorCode @param {string} message */
  constructor(errorCode, message) {
    super(message);
    this.errorCode = errorCode;
  }
}

export class PlatformReadError extends CommandError {
  /** @param {string} message */
  constructor(message) {
    super('PLATFORM_READ_FAILED', message);
  }
}
