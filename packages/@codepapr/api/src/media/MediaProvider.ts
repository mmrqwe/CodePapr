/** A configured media service can implement only the operations it supports. */
export interface MediaProvider {
  generateImage?(prompt: string, signal?: AbortSignal): Promise<Blob>;
  transcribeAudio?(audio: File, signal?: AbortSignal): Promise<string>;
  synthesizeSpeech?(text: string, signal?: AbortSignal): Promise<Blob>;
}
