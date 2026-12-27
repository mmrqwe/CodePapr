import { expect, it } from 'vitest';
import { stripConsumedImages } from '@codepapr/core';
import { buildEffectiveContextMessages } from '../../utils/contextCompaction';
import { createLogFromMessages, toCoreMessages } from './promptBuilders';
import type { UIMessage } from './types';

function picture(id: string, data: string): UIMessage {
  return {
    id, timestamp: 1, role: 'user', content: 'question ' + id,
    images: [{ mediaType: 'image/png', data, path: '.CodePapr/chat-images/' + id + '.png' }],
  };
}

it('drops consumed attachment bytes before rebuilding the model log, preserving history and replies', () => {
  const answered = picture('old', 'QUJD'.repeat(65536));
  answered.promptContent = 'actual question including attached text';
  const messages: UIMessage[] = [
    answered, { id: 'a', timestamp: 2, role: 'assistant', content: 'answer' },
    picture('new', 'ZGVm'), { id: 'err', timestamp: 3, role: 'error', content: 'offline' },
  ];
  const snapshot = toCoreMessages(messages);
  const log = createLogFromMessages('reopen', messages);
  expect(JSON.stringify(snapshot).length).toBeLessThan(1024);
  expect(log.getAllMessages()).toEqual(snapshot);
  expect(snapshot[0]).toMatchObject({
    content: answered.promptContent,
    images: [{ mediaType: 'image/png', data: '', path: '.CodePapr/chat-images/old.png' }],
  });
  expect(snapshot.at(-1)?.images).toEqual(messages[2].images);
  expect(stripConsumedImages(snapshot)).toEqual(stripConsumedImages(buildEffectiveContextMessages(messages)));
  expect(answered.images![0].data).toHaveLength(262144);
  // A conversation rollback can expose the first picture as the most recent unanswered turn.
  expect(toCoreMessages([answered], 'bootstrap').at(-1)?.images).toEqual(answered.images);
  expect(toCoreMessages([answered], undefined, { omitImages: true })[0].images).toBeUndefined();
});

it('keeps all pending tool images together and in order until an assistant response', () => {
  const toolImages = picture('tool', 'YWJj');
  toolImages.content = '[Image from tool read_image]';
  toolImages.images!.push({ mediaType: 'image/jpeg', data: 'MTIz' });
  const messages: UIMessage[] = [
    picture('initial', 'QUJD'),
    {
      id: 'tool-call', role: 'assistant', timestamp: 2, content: '',
      toolInvocations: [{ id: 'read', name: 'read_image', arguments: {}, output: 'ok', status: 'success' }],
    },
    toolImages,
  ];
  const pending = toCoreMessages(messages);
  expect(pending.map(m => m.role)).toEqual(['user', 'assistant', 'tool', 'user']);
  expect(pending[0].images?.[0].data).toBe('');
  expect(pending[3].images).toEqual(toolImages.images);
  messages.push({ id: 'done', role: 'assistant', content: 'finished', timestamp: 3 });
  expect(toCoreMessages(messages)[3].images?.map(image => image.data)).toEqual(['', '']);
  expect(toolImages.images!.map(image => image.data)).toEqual(['YWJj', 'MTIz']);
});
