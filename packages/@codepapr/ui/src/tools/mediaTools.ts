import { invoke } from '@tauri-apps/api/core';
import { OpenAIMediaProvider, type MediaProvider } from '@codepapr/api';
import { asString, type ToolRegistry } from '@codepapr/core';
import type { IToolDefinition } from '@codepapr/types';
import type { Settings } from '../store/internals/types';

const MAX_MEDIA_BYTES = 16_000_000;
const MAX_AUDIO_BYTES = 25_000_000;

const mediaTool: IToolDefinition = {
  name: 'media',
  description: 'Create an image, transcribe an audio file, or synthesize speech using the configured media service. Use only when the user requests it. For transcription, pass a workspace-relative audio path the user wants to send to the service. Generated files appear in this chat. Return their workspace paths in your reply when useful.',
  parameters: {
    type: 'object',
    properties: {
      prompt: { type: 'string', description: 'For generate_image, describe the image to create.' },
      path: { type: 'string', description: 'For transcribe_audio, the workspace-relative path of the user-selected audio file.' },
      text: { type: 'string', description: 'For synthesize_speech, the text to read aloud.' },
    },
    required: ['action'],
  },
};

export function resolveMediaProvider(settings: Pick<Settings, 'modelProfiles' | 'primaryProfileId' | 'agentToolProfile'>): MediaProvider | null {
  if (settings.agentToolProfile === 'minimal') return null;
  const eligible = settings.modelProfiles.filter((profile) => {
    if (profile.apiMode !== 'custom' || profile.apiFormat === 'claude' || !profile.apiKey.trim()) return false;
    try {
      const url = new URL(profile.baseURL);
      return url.origin === 'https://api.openai.com' && !url.username && !url.password;
    } catch {
      return false;
    }
  });
  const profile = eligible.find((entry) => entry.id === settings.primaryProfileId) ?? eligible[0];
  return profile ? new OpenAIMediaProvider({ apiKey: profile.apiKey }) : null;
}

interface WorkspaceAudio {
  fileName: string;
  mediaType: string;
  data: string;
}

async function encodeMedia(blob: Blob): Promise<string> {
  if (!blob.size || blob.size > MAX_MEDIA_BYTES) throw new Error('Generated media is empty or larger than 16 MB.');
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += 8192) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
  }
  return btoa(binary);
}

export function registerMediaTool(registry: ToolRegistry, workspacePath: string, mode: string, provider?: MediaProvider | null): void {
  if (!workspacePath || mode !== 'agent' || !provider) return;
  const actions = [
    provider.generateImage && 'generate_image',
    provider.transcribeAudio && 'transcribe_audio',
    provider.synthesizeSpeech && 'synthesize_speech',
  ].filter(Boolean);
  if (!actions.length) return;
  registry.register({
    ...mediaTool,
    parameters: { ...mediaTool.parameters, properties: {
      ...mediaTool.parameters.properties, action: { type: 'string', enum: actions },
    } },
  }, async (args, context) => {
    if (context?.appAccess) throw new Error('Media is available only to the desktop Agent.');
    const signal = context?.signal;
    signal?.throwIfAborted();

    if (args.action === 'generate_image' && provider.generateImage) {
      const image = await provider.generateImage(asString(args.prompt, 'prompt'), signal);
      const data = await encodeMedia(image);
      signal?.throwIfAborted();
      const { path } = await invoke<{ path: string }>('save_chat_image', {
        workspacePath, dataBase64: data, mediaType: 'image/png',
      });
      return { kind: 'image', path, mediaType: 'image/png' };
    }
    if (args.action === 'synthesize_speech' && provider.synthesizeSpeech) {
      const audio = await provider.synthesizeSpeech(asString(args.text, 'text'), signal);
      const data = await encodeMedia(audio);
      signal?.throwIfAborted();
      const path = await invoke<string>('save_agent_audio', { workspacePath, data });
      return { kind: 'speech', path, mediaType: 'audio/mpeg' };
    }
    if (args.action === 'transcribe_audio' && provider.transcribeAudio) {
      const path = asString(args.path, 'path');
      const audio = await invoke<WorkspaceAudio>('read_agent_audio', { workspacePath, relativePath: path });
      signal?.throwIfAborted();
      if (!audio.data || audio.data.length > Math.ceil(MAX_AUDIO_BYTES / 3) * 4) {
        throw new Error('Audio is empty or larger than 25 MB.');
      }
      const bytes = Uint8Array.from(atob(audio.data), (value) => value.charCodeAt(0));
      const text = await provider.transcribeAudio(new File([bytes], audio.fileName, { type: audio.mediaType }), signal);
      return { kind: 'transcript', path, text };
    }
    throw new Error('This media operation is unavailable for the configured provider.');
  });
}
