import type { LiveTranscription } from './stt.js'

/** Adapt native partial/final text to the interactive recording. */
export class Listening {
  text = ''
  onText: (text: string) => void = () => {}
  onError: (message: string) => void = () => {}

  constructor(private readonly live: LiveTranscription) {
    live.onPartial = (text) => {
      this.text = text
      this.onText(text)
    }
    live.onError = (message) => this.onError(message)
  }

  write(pcm: Buffer): void {
    this.live.write(pcm)
  }
  async end(): Promise<string> {
    return this.live.end()
  }
  cancel(): void {
    this.live.cancel()
  }
}
