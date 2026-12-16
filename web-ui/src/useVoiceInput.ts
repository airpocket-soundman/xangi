import { useCallback, useEffect, useRef, useState } from 'react';

interface RecognitionResult {
  isFinal: boolean;
  [index: number]: { transcript: string };
}
interface RecognitionEvent {
  resultIndex: number;
  results: { length: number; [index: number]: RecognitionResult };
}
interface Recognition {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  onstart: (() => void) | null;
  onend: (() => void) | null;
  onerror: ((event: { error: string }) => void) | null;
  onresult: ((event: RecognitionEvent) => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
}
type RecognitionConstructor = new () => Recognition;
type SpeechWindow = Window & {
  SpeechRecognition?: RecognitionConstructor;
  webkitSpeechRecognition?: RecognitionConstructor;
};
interface Session {
  recognition: Recognition;
  transcript: string;
  timeout?: ReturnType<typeof setTimeout>;
}

function detach(session: Session) {
  clearTimeout(session.timeout);
  const recognition = session.recognition;
  recognition.onstart = recognition.onend = recognition.onerror = recognition.onresult = null;
}

function recognitionError(code: string): string {
  switch (code) {
    case 'not-allowed':
    case 'service-not-allowed':
      return 'マイクまたは音声認識の使用が許可されていません。ブラウザのサイト設定を確認してください。';
    case 'audio-capture':
      return 'マイクを使用できません。接続と他のアプリの使用状況を確認してください。';
    case 'no-speech':
      return '音声を確認できませんでした。もう一度マイクを押して話してください。';
    case 'network':
      return '音声認識サービスへ接続できません。ネットワークを確認してください。';
    case 'language-not-supported':
      return 'この環境では日本語の音声認識を利用できません。';
    default:
      return '音声入力を続けられませんでした。通常の文字入力も利用できます。';
  }
}

/** Browser recognition only: audio is never uploaded to the Xangi server. */
export function useVoiceInput({
  disabled,
  contextKey,
  onTranscript,
  onStart,
}: {
  disabled: boolean;
  contextKey: string;
  onTranscript: (text: string, previous: string) => void;
  onStart: () => void;
}) {
  const speechWindow = window as SpeechWindow;
  const Constructor = speechWindow.SpeechRecognition || speechWindow.webkitSpeechRecognition;
  const unavailableReason = !window.isSecureContext
    ? '音声入力はTailscaleのHTTPSアドレスから利用してください。このHTTP接続では通常の文字入力を使えます。'
    : !Constructor
      ? 'このブラウザでは音声入力を利用できません。'
      : '';
  const callbacks = useRef({ onTranscript, onStart, disabled, contextKey });
  callbacks.current = { onTranscript, onStart, disabled, contextKey };
  const sessionRef = useRef<Session | null>(null);
  const [phase, setPhase] = useState<'idle' | 'starting' | 'listening' | 'stopping'>('idle');
  const [interim, setInterim] = useState('');
  const [error, setError] = useState('');

  // Revoke callbacks before aborting, including when the user starts editing.
  const cancel = useCallback(() => {
    const session = sessionRef.current;
    sessionRef.current = null;
    if (session) {
      detach(session);
      try {
        session.recognition.abort();
      } catch {
        /* Already ended. */
      }
    }
    setPhase('idle');
    setInterim('');
  }, []);

  useEffect(() => {
    const visibility = () => {
      if (document.hidden) cancel();
    };
    if (disabled) cancel();
    document.addEventListener('visibilitychange', visibility);
    window.addEventListener('pagehide', cancel);
    return () => {
      document.removeEventListener('visibilitychange', visibility);
      window.removeEventListener('pagehide', cancel);
      cancel();
    };
  }, [contextKey, disabled, cancel]);

  function toggle() {
    if (disabled || unavailableReason || !Constructor) return;
    const existing = sessionRef.current;
    if (existing) {
      if (phase === 'stopping') return;
      setPhase('stopping');
      try {
        existing.recognition.stop();
        // Some implementations do not dispatch end after a failed stop.
        if (sessionRef.current === existing)
          existing.timeout = setTimeout(() => {
            if (sessionRef.current !== existing) return;
            sessionRef.current = null;
            detach(existing);
            try {
              existing.recognition.abort();
            } catch {
              /* Already ended. */
            }
            setPhase('idle');
            setInterim('');
          }, 5000);
      } catch {
        sessionRef.current = null;
        detach(existing);
        try {
          existing.recognition.abort();
        } catch {
          /* Already ended. */
        }
        setPhase('idle');
        setInterim('');
      }
      return;
    }
    let recognition: Recognition;
    try {
      recognition = new Constructor();
    } catch {
      setError('この環境では音声認識を開始できません。');
      return;
    }
    const session: Session = { recognition, transcript: '' };
    sessionRef.current = session;
    const current = () =>
      sessionRef.current === session &&
      !callbacks.current.disabled &&
      callbacks.current.contextKey === contextKey;
    recognition.lang = 'ja-JP';
    // Mobile recognizers can re-emit expanding phrases as multiple final results
    // in continuous mode. One utterance has one authoritative transcript instead.
    recognition.continuous = false;
    recognition.interimResults = true;
    recognition.onstart = () => {
      if (!current()) return;
      setPhase((value) => (value === 'stopping' ? value : 'listening'));
    };
    recognition.onresult = (event) => {
      if (!current()) return;
      let final = '',
        partial = '';
      for (let index = 0; index < event.results.length; index++) {
        const result = event.results[index];
        const text = result[0]?.transcript || '';
        if (result.isFinal) final = text;
        else partial = text;
      }
      setInterim(partial);
      if (final.trim() && final !== session.transcript) {
        const previous = session.transcript;
        session.transcript = final;
        callbacks.current.onTranscript(final, previous);
      }
    };
    recognition.onerror = (event) => {
      if (!current()) return;
      sessionRef.current = null;
      detach(session);
      try {
        recognition.abort();
      } catch {
        /* Already ended. */
      }
      setPhase('idle');
      setInterim('');
      if (event.error !== 'aborted') setError(recognitionError(event.error));
    };
    recognition.onend = () => {
      if (sessionRef.current !== session) return;
      sessionRef.current = null;
      detach(session);
      setPhase('idle');
      setInterim('');
    };
    setError('');
    setInterim('');
    setPhase('starting');
    callbacks.current.onStart();
    try {
      recognition.start();
    } catch {
      sessionRef.current = null;
      detach(session);
      setPhase('idle');
      try {
        recognition.abort();
      } catch {
        /* Already ended. */
      }
      setError('音声認識を開始できません。マイクの許可とブラウザの対応状況を確認してください。');
    }
  }

  const active = phase !== 'idle';
  const status =
    error ||
    (phase === 'starting'
      ? 'マイクの使用許可を確認しています…'
      : phase === 'stopping'
        ? '音声入力を停止しています…'
        : active
          ? '音声入力中。発話の区切り、またはマイクボタンで停止します。'
          : '');
  return { active, phase, interim, status, error, unavailableReason, toggle, cancel };
}
