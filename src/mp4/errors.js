export class Mp4Error extends Error {
  constructor(message, offset, code = 'INVALID_MP4') {
    super(message);
    this.name = 'Mp4Error';
    this.offset = Number.isFinite(offset) ? offset : 0;
    this.code = code;
  }
}

export function fail(message, offset, code) {
  throw new Mp4Error(message, offset, code);
}
