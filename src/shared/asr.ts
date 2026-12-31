export const ASR_SAMPLE_RATE = 16_000;
export const FUNASR_MODEL = "fun-asr-realtime";

export interface AsrStartOptions {
  historyMessages?: string[];
  interviewDirection?: string;
}
