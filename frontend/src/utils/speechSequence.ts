type PreparedSpeech = {
  prepared: boolean;
  id?: string;
  muted?: boolean;
  cancelled?: boolean;
};

type SpeechSequence = {
  prepare: (text: string, generation: number) => Promise<PreparedSpeech>;
  play: (id: string) => Promise<{ played: boolean }>;
  speak: (text: string, generation: number) => Promise<unknown>;
  reveal: (count: number) => void;
  notify?: () => Promise<unknown>;
  isCurrent: () => boolean;
  beforePlay: () => Promise<void>;
  wait?: (ms: number) => Promise<void>;
  pauseMs?: () => number;
};

export async function playSpeechSequence(
  parts: string[],
  generation: number,
  sequence: SpeechSequence,
): Promise<void> {
  if (!parts.length || !sequence.isCurrent()) return;
  let notified = false;
  const reveal = (count: number) => {
    sequence.reveal(count);
    if (!notified && count > 0) {
      notified = true;
      void sequence.notify?.().catch(() => undefined);
    }
  };
  const wait = sequence.wait ?? ((ms: number) => new Promise<void>((resolve) => window.setTimeout(resolve, ms)));
  const pauseMs = sequence.pauseMs ?? (() => 500);
  // 语音不可用时仍按设置的分段停顿逐段显示，而不是一次性全部冒出。
  const revealGradually = async (fromCount: number) => {
    for (let count = fromCount; count <= parts.length; count += 1) {
      if (!sequence.isCurrent()) return;
      reveal(count);
      if (count < parts.length) await wait(pauseMs());
    }
  };
  let prepared = await sequence.prepare(parts[0], generation).catch(() => null);
  for (let index = 0; index < parts.length; index += 1) {
    if (!sequence.isCurrent()) return;
    const preparedId = prepared?.id;
    if (!prepared?.prepared || !preparedId) {
      if (!prepared?.muted && !prepared?.cancelled)
        void sequence.speak(parts.slice(index).join(" "), generation).catch(() => undefined);
      await revealGradually(index + 1);
      return;
    }
    reveal(index + 1);
    await sequence.beforePlay();
    if (!sequence.isCurrent()) return;
    const playback = sequence.play(preparedId).catch(() => ({ played: false }));
    const nextPreparation = index + 1 < parts.length
      ? sequence.prepare(parts[index + 1], generation).catch(() => null)
      : Promise.resolve(null);
    const played = await playback;
    if (!sequence.isCurrent()) return;
    if (!played.played) {
      await revealGradually(index + 1);
      return;
    }
    if (index + 1 >= parts.length) return;
    prepared = await nextPreparation;
  }
}
