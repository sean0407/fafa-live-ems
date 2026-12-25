import { useEffect, useRef, useState } from 'react';
import { musicUrl } from '@fafa/core/music';

/** 試聽（AC-BGM-07）：聲音只在這台電腦，不會送到舞台。一次只播一個；離開畫面就停。 */
export interface Listen { file: string | null; toggle: (file: string) => void; stop: () => void }
export function useListen(): Listen {
  const [file, setFile] = useState<string | null>(null);
  const audio = useRef<HTMLAudioElement | null>(null);
  const stop = useRef(() => { audio.current?.pause(); setFile(null); });
  useEffect(() => () => { audio.current?.pause(); audio.current = null; }, []);
  return {
    file, stop: stop.current,
    toggle: (next) => {
      stop.current();
      if (next === file) return;
      // 每次用新的：前一首被停掉時的「沒播完」通知晚一步才到，不能把這一首也停掉
      const a = audio.current = new Audio(next.startsWith('blob:') ? next : musicUrl(next));
      const done = () => { if (audio.current === a) stop.current(); };
      a.onended = a.onerror = done;
      setFile(next);
      a.play().catch(done);
    },
  };
}
export function ListenButton({ listen, file, name }: { listen: Listen; file: string | null; name: string }) {
  const on = file !== null && listen.file === file;
  return (
    <button type="button" className="listen" aria-pressed={on} aria-label={on ? `停止試聽 ${name}` : `試聽 ${name}`} title={on ? '停止試聽' : '試聽（只有這台電腦聽得到）'} disabled={file === null} onClick={() => file && listen.toggle(file)}>
      <span aria-hidden="true" />
    </button>
  );
}
