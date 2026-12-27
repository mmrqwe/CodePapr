import { describe, expect, it } from 'vitest';
import { decodeAttachmentText } from './textAttachment';

function decode(hex: string): string | null {
  return decodeAttachmentText(new Uint8Array(Buffer.from(hex, 'hex')));
}

describe('desktop text attachments', () => {
  it('strips one signature, keeps a literal U+FEFF, and prefers unambiguous UTF-8', () => {
    expect(decode('')).toBe('');
    expect(decode('efbbbfefbbbfe4b8ad')).toBe('\ufeff中');
    expect(decode('fffefffe2d4e')).toBe('\ufeff中');
    expect(decode('fefffeff4e2d')).toBe('\ufeff中');
    expect(decode('c2a1')).toBe('¡');
    expect(decode('d6d0cec4b2e2cad4')).toBe('中文测试');
  });

  it('recognizes unmarked UTF-16 source code in either byte order', () => {
    expect(decode('76006100720020002d4e')).toBe('var 中');
    expect(decode('00760061007200204e2d')).toBe('var 中');
  });

  it.each(['0000000001020304', 'fffe00', 'feffd800', 'efbbbfff', '61ff'])(
    'rejects binary data and malformed sequences (%s)', (hex) => {
      expect(decode(hex)).toBeNull();
    },
  );
});
