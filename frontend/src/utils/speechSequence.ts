import { lianxinApi } from "../services/lianxinApi";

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
  // 临时诊断埋点：所有出口打点，失败/取消不再“静默”。
  const obs = (event: string, fields: Record<string, string | number | boolean> = {}) => {
    void lianxinApi.reportObs(event, { gen: generation, parts: parts.length, ...fields });
  };
  if (!parts.length || !sequence.isCurrent()) {
    obs("seq.skip_entry", { current: sequence.isCurrent() });
    return;
  }
  obs("seq.start");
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
      if (!sequence.isCurrent()) {
        obs("seq.cancel_in_reveal", { count });
        return;
      }
      reveal(count);
      if (count < parts.length) await wait(pauseMs());
    }
  };
  let prepared = await sequence.prepare(parts[0], generation).catch(() => null);
  obs("seq.first_prepare", {
    prepared: !!prepared?.prepared,
    cancelled: !!prepared?.cancelled,
    muted: !!prepared?.muted,
  });
  for (let index = 0; index < parts.length; index += 1) {
    if (!sequence.isCurrent()) {
      obs("seq.cancel_at_loop", { index });
      return;
    }
    const preparedId = prepared?.id;
    if (!prepared?.prepared || !preparedId) {
      const fallback = !prepared?.muted && !prepared?.cancelled;
      obs("seq.prepare_failed", {
        index,
        cancelled: !!prepared?.cancelled,
        muted: !!prepared?.muted,
        fallback,
        text_head: (parts[index] || "").slice(0, 30),
      });
      if (fallback)
        void sequence.speak(parts.slice(index).join(" "), generation).catch(() => undefined);
      await revealGradually(index + 1);
      return;
    }
    reveal(index + 1);
    await sequence.beforePlay();
    if (!sequence.isCurrent()) {
      obs("seq.cancel_after_beforeplay", { index });
      return;
    }
    const playback = sequence.play(preparedId).catch(() => ({ played: false }));
    const nextPreparation = index + 1 < parts.length
      ? sequence.prepare(parts[index + 1], generation).catch(() => null)
      : Promise.resolve(null);
    const played = await playback;
    if (!sequence.isCurrent()) {
      obs("seq.cancel_after_play", { index });
      return;
    }
    if (!played.played) {
      obs("seq.play_failed", { index });
      await revealGradually(index + 1);
      return;
    }
    obs("seq.play_ok", { index });
    if (index + 1 >= parts.length) {
      obs("seq.done");
      return;
    }
    prepared = await nextPreparation;
    obs("seq.next_prepare", {
      index: index + 1,
      prepared: !!prepared?.prepared,
      cancelled: !!prepared?.cancelled,
      muted: !!prepared?.muted,
    });
  }
}
