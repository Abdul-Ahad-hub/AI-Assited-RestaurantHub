import React, { useState, useRef, useEffect, useCallback } from 'react';
import { MenuItem, OrderItem, Restaurant } from '../types';
import { apiFetch } from '../services/apiClient';
import { SmartImage } from './SmartImage';

export type VoiceFormFillType = 'checkout' | 'profile' | 'register' | null;

interface ChatInterfaceProps {
  onOrderPlaced: (
    items: OrderItem[],
    address: string,
    phone: string,
    restaurantId?: string,
    options?: { keepOpen?: boolean }
  ) => Promise<{ orderNumber?: string; total?: number } | null> | void;
  isOpen: boolean;
  onOpen?: () => void;
  onClose: () => void;
  activeRestaurant?: Restaurant | null;
  activeMenuItems?: MenuItem[];
  selectedCity?: string;
  onSelectRestaurant?: (restaurantIdOrSlug: string) => void;
  onSearchCompleted?: (results: { answer: string; restaurants: any[]; foods: any[] }) => void;
  voiceFormType?: VoiceFormFillType;
  onFormFilled?: (fields: Record<string, string>) => void;
  startInVoiceMode?: boolean;
  directTalkTrigger?: number;
  isDemoUser?: boolean;
  initialDemoAiRemaining?: number | null;
  userPhone?: string;
  userAddress?: string;
  userRole?: 'customer' | 'restaurant_owner' | 'admin';
  ownerRestaurantId?: string;
  onNavigateToOrders?: () => void;
  onPromptSignIn?: () => void;
}

interface ChatTurn {
  role: 'user' | 'agent';
  text: string;
  restaurants?: any[];
  foods?: any[];
  requiresSignIn?: boolean;
}

function stripMarkdownForSpeech(s: string): string {
  return String(s || '')
    .replace(/\*\*(.*?)\*\*/g, '$1')
    .replace(/\*(.*?)\*/g, '$1')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/^#+\s*/gm, '')
    .replace(/^\s*[•\-]\s+/gm, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeWords(s: string): string[] {
  return String(s || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter(w => w.length >= 3);
}

const INTERRUPT_WORDS_REGEX = /\b(stop|wait|hold on|cancel|quiet|pause|excuse me|actually|never mind|no wait)\b/i;
const PURE_STOP_PHRASE_REGEX = /^(stop|wait|hold on|cancel|quiet|pause|never mind|no wait)[!.?,\s]*$/i;

function isLikelyTtsEcho(incoming: string, spoken: string): boolean {
  const cleanIn = incoming.trim().toLowerCase();
  const cleanSpoken = spoken.trim().toLowerCase();
  if (!cleanIn || !cleanSpoken) return false;

  // Explicit interrupt commands ALWAYS break through immediately
  if (INTERRUPT_WORDS_REGEX.test(cleanIn)) {
    return false;
  }

  // Short exact substring match of what TTS is actively saying
  if (cleanIn.length >= 4 && cleanSpoken.includes(cleanIn)) {
    return true;
  }

  const inWords = normalizeWords(cleanIn);
  if (inWords.length === 0) return true;
  const spokenSet = new Set(normalizeWords(cleanSpoken));
  let overlap = 0;
  for (const w of inWords) {
    if (spokenSet.has(w)) overlap += 1;
  }
  return overlap / inWords.length >= 0.6;
}

function pickFastestLocalEnglishVoice(): SpeechSynthesisVoice | null {
  if (typeof window === 'undefined' || !('speechSynthesis' in window)) return null;
  const voices = window.speechSynthesis.getVoices() || [];
  if (voices.length === 0) return null;

  const enLocal = voices.filter(v => v.localService && v.lang.toLowerCase().startsWith('en'));
  const preferredLocal = enLocal.find(v => /natural|aria|jenny|samantha|zira|david|google/i.test(v.name));
  if (preferredLocal) return preferredLocal;
  if (enLocal.length > 0) return enLocal[0];

  const enAny = voices.filter(v => v.lang.toLowerCase().startsWith('en'));
  return enAny[0] || voices[0] || null;
}

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => {
      const result = typeof reader.result === 'string' ? reader.result : '';
      const commaIdx = result.indexOf(',');
      resolve(commaIdx >= 0 ? result.slice(commaIdx + 1) : result);
    };
    reader.onerror = () => reject(new Error('Failed to read recorded audio'));
    reader.readAsDataURL(blob);
  });
}

function getSupportedRecorderMimeType(): string {
  if (typeof window === 'undefined' || typeof (window as any).MediaRecorder === 'undefined') {
    return '';
  }
  const MR = (window as any).MediaRecorder;
  const candidates = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg;codecs=opus'];
  for (const mime of candidates) {
    try {
      if (typeof MR.isTypeSupported === 'function' && MR.isTypeSupported(mime)) {
        return mime;
      }
    } catch {}
  }
  return '';
}

function getSpeechRecognitionCtor(): any {
  if (typeof window === 'undefined') return null;
  return (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition || null;
}

export const ChatInterface: React.FC<ChatInterfaceProps> = ({
  isOpen,
  onOpen,
  onClose,
  onOrderPlaced,
  activeRestaurant,
  selectedCity = 'All',
  onSelectRestaurant,
  onSearchCompleted,
  voiceFormType = null,
  onFormFilled,
  startInVoiceMode = false,
  directTalkTrigger = 0,
  isDemoUser = false,
  initialDemoAiRemaining = null,
  userPhone = '',
  userAddress = '',
  userRole = 'customer',
  ownerRestaurantId = '',
  onNavigateToOrders,
  onPromptSignIn
}) => {
  const [isTalkMode, setIsTalkMode] = useState(false);
  const [voiceEngineMode, setVoiceEngineMode] = useState<'speech' | 'recorder'>(() =>
    getSpeechRecognitionCtor() ? 'speech' : 'recorder'
  );
  const [isListening, setIsListening] = useState(false);
  const [isRecordingAudio, setIsRecordingAudio] = useState(false);
  const [isReconnecting, setIsReconnecting] = useState(false);
  const [isProcessingVoice, setIsProcessingVoice] = useState(false);
  const [isAiSpeaking, setIsAiSpeaking] = useState(false);
  const [isMuted, setIsMuted] = useState(false);
  const [micLevel, setMicLevel] = useState(0);
  const [liveTranscript, setLiveTranscript] = useState('');
  const [voiceStatusText, setVoiceStatusText] = useState('Connecting microphone...');
  const [voiceNotice, setVoiceNotice] = useState<string>('');
  const [lastAiReply, setLastAiReply] = useState<string>('');
  const [lastVoiceRestaurants, setLastVoiceRestaurants] = useState<any[]>([]);
  const [lastOrderConfirmation, setLastOrderConfirmation] = useState<string>('');
  const [closingCountdown, setClosingCountdown] = useState<number | null>(null);
  const [micError, setMicError] = useState('');
  const [messages, setMessages] = useState<ChatTurn[]>([]);
  const [textInput, setTextInput] = useState('');
  const [isSendingText, setIsSendingText] = useState(false);
  const [demoRemaining, setDemoRemaining] = useState<number | null>(
    isDemoUser ? (initialDemoAiRemaining ?? 5) : null
  );
  const [demoLimitReached, setDemoLimitReached] = useState(false);

  useEffect(() => {
    if (isDemoUser) {
      const rem = initialDemoAiRemaining ?? 5;
      setDemoRemaining(rem);
      setDemoLimitReached(rem <= 0);
    } else {
      setDemoRemaining(null);
      setDemoLimitReached(false);
    }
  }, [isDemoUser, initialDemoAiRemaining]);

  // Cache fastest local English voice for instant TTS startup
  const preferredVoiceRef = useRef<SpeechSynthesisVoice | null>(null);
  useEffect(() => {
    if (typeof window === 'undefined' || !('speechSynthesis' in window)) return;
    const refreshVoice = () => {
      preferredVoiceRef.current = pickFastestLocalEnglishVoice();
    };
    refreshVoice();
    window.speechSynthesis.addEventListener?.('voiceschanged', refreshVoice);
    return () => {
      window.speechSynthesis.removeEventListener?.('voiceschanged', refreshVoice);
    };
  }, []);

  // Runtime refs
  const sessionGenRef = useRef(0);
  const recognitionRef = useRef<any>(null);
  const mediaStreamRef = useRef<MediaStream | null>(null);
  const mediaRecorderRef = useRef<any>(null);
  const audioChunksRef = useRef<Blob[]>([]);
  const audioContextRef = useRef<AudioContext | null>(null);
  const analyserRafRef = useRef<number | null>(null);
  const vadSpeechDetectedRef = useRef(false);
  const vadSpeechStartRef = useRef(0);
  const vadSilenceStartRef = useRef(0);
  const discardRecordingRef = useRef(false);

  // Recorder-mode acoustic barge-in monitor refs
  const bargeInStreamRef = useRef<MediaStream | null>(null);
  const bargeInAudioCtxRef = useRef<AudioContext | null>(null);
  const bargeInRafRef = useRef<number | null>(null);
  const bargeInLoudStartRef = useRef(0);

  // Speech recognition & TTS refs
  const finalTranscriptRef = useRef('');
  const latestTranscriptRef = useRef('');
  const processedResultCountRef = useRef(0);
  const recognitionStartedAtRef = useRef(0);
  const gotSpeechInSessionRef = useRef(false);
  const consecutiveErrorsRef = useRef(0);
  const lastErrorCodeRef = useRef('');
  const currentSpokenTextRef = useRef('');
  const speechStartedAtRef = useRef(0);

  const silenceTimerRef = useRef<any>(null);
  const restartTimerRef = useRef<any>(null);
  const closeCountdownRef = useRef<any>(null);
  const speechStartTimerRef = useRef<any>(null);
  const speechTimeoutRef = useRef<any>(null);
  const ttsResumeIntervalRef = useRef<any>(null);

  const isTalkModeRef = useRef(false);
  const voiceEngineModeRef = useRef<'speech' | 'recorder'>(voiceEngineMode);
  const keepListeningRef = useRef(false);
  const isProcessingRef = useRef(false);
  const isSpeakingRef = useRef(false);
  const isMutedRef = useRef(false);
  const demoLimitReachedRef = useRef(false);
  const messagesRef = useRef<ChatTurn[]>([]);

  useEffect(() => {
    isTalkModeRef.current = isTalkMode;
  }, [isTalkMode]);
  useEffect(() => {
    voiceEngineModeRef.current = voiceEngineMode;
  }, [voiceEngineMode]);
  useEffect(() => {
    isMutedRef.current = isMuted;
  }, [isMuted]);
  useEffect(() => {
    demoLimitReachedRef.current = demoLimitReached;
  }, [demoLimitReached]);
  useEffect(() => {
    messagesRef.current = messages;
  }, [messages]);

  // Parent callback refs so re-renders never tear down voice sessions
  const onCloseRef = useRef(onClose);
  const onFormFilledRef = useRef(onFormFilled);
  const onSearchCompletedRef = useRef(onSearchCompleted);
  const onOrderPlacedRef = useRef(onOrderPlaced);
  const onNavigateToOrdersRef = useRef(onNavigateToOrders);
  useEffect(() => {
    onCloseRef.current = onClose;
    onFormFilledRef.current = onFormFilled;
    onSearchCompletedRef.current = onSearchCompleted;
    onOrderPlacedRef.current = onOrderPlaced;
    onNavigateToOrdersRef.current = onNavigateToOrders;
  }, [onClose, onFormFilled, onSearchCompleted, onOrderPlaced, onNavigateToOrders]);

  const currentRestName = activeRestaurant?.name || 'Restaurant Hub AI';
  const currentRestId = activeRestaurant?.id || 'rest_abdul_ahad';

  const stopBargeInMonitor = useCallback(() => {
    if (bargeInRafRef.current !== null) {
      cancelAnimationFrame(bargeInRafRef.current);
      bargeInRafRef.current = null;
    }
    if (bargeInAudioCtxRef.current) {
      try {
        bargeInAudioCtxRef.current.close().catch(() => {});
      } catch {}
      bargeInAudioCtxRef.current = null;
    }
    if (bargeInStreamRef.current) {
      bargeInStreamRef.current.getTracks().forEach(t => {
        try {
          t.stop();
        } catch {}
      });
      bargeInStreamRef.current = null;
    }
    bargeInLoudStartRef.current = 0;
  }, []);

  const clearSpeechTimers = useCallback(() => {
    if (speechStartTimerRef.current) {
      clearTimeout(speechStartTimerRef.current);
      speechStartTimerRef.current = null;
    }
    if (speechTimeoutRef.current) {
      clearTimeout(speechTimeoutRef.current);
      speechTimeoutRef.current = null;
    }
    if (ttsResumeIntervalRef.current) {
      clearInterval(ttsResumeIntervalRef.current);
      ttsResumeIntervalRef.current = null;
    }
    stopBargeInMonitor();
  }, [stopBargeInMonitor]);

  const clearCloseCountdown = useCallback(() => {
    if (closeCountdownRef.current) {
      clearInterval(closeCountdownRef.current);
      closeCountdownRef.current = null;
    }
    setClosingCountdown(null);
  }, []);

  const releaseRecorderResources = useCallback((discard = true) => {
    if (analyserRafRef.current !== null) {
      cancelAnimationFrame(analyserRafRef.current);
      analyserRafRef.current = null;
    }
    if (mediaRecorderRef.current) {
      discardRecordingRef.current = discard;
      try {
        if (mediaRecorderRef.current.state !== 'inactive') {
          mediaRecorderRef.current.stop();
        }
      } catch {}
      mediaRecorderRef.current = null;
    }
    if (audioContextRef.current) {
      try {
        audioContextRef.current.close().catch(() => {});
      } catch {}
      audioContextRef.current = null;
    }
    if (mediaStreamRef.current) {
      mediaStreamRef.current.getTracks().forEach(t => {
        try {
          t.stop();
        } catch {}
      });
      mediaStreamRef.current = null;
    }
    vadSpeechDetectedRef.current = false;
    vadSpeechStartRef.current = 0;
    vadSilenceStartRef.current = 0;
    setIsRecordingAudio(false);
    setMicLevel(0);
  }, []);

  const stopVoiceEngine = useCallback(
    (reasonNotice?: string) => {
      sessionGenRef.current += 1;
      keepListeningRef.current = false;
      isProcessingRef.current = false;
      isSpeakingRef.current = false;
      currentSpokenTextRef.current = '';

      if (silenceTimerRef.current) {
        clearTimeout(silenceTimerRef.current);
        silenceTimerRef.current = null;
      }
      if (restartTimerRef.current) {
        clearTimeout(restartTimerRef.current);
        restartTimerRef.current = null;
      }
      clearCloseCountdown();
      clearSpeechTimers();

      if (recognitionRef.current) {
        try {
          recognitionRef.current.onstart = null;
          recognitionRef.current.onend = null;
          recognitionRef.current.onerror = null;
          recognitionRef.current.onresult = null;
          recognitionRef.current.abort();
        } catch {}
        recognitionRef.current = null;
      }

      releaseRecorderResources(true);

      if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
        try {
          window.speechSynthesis.cancel();
        } catch {}
      }

      setIsListening(false);
      setIsReconnecting(false);
      setIsAiSpeaking(false);
      setIsProcessingVoice(false);
      if (reasonNotice) {
        setVoiceNotice(reasonNotice);
      }
    },
    [clearCloseCountdown, clearSpeechTimers, releaseRecorderResources]
  );

  const cancelAiSpeechOnly = useCallback(() => {
    clearSpeechTimers();
    currentSpokenTextRef.current = '';
    if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
      try {
        window.speechSynthesis.cancel();
      } catch {}
    }
    isSpeakingRef.current = false;
    setIsAiSpeaking(false);
  }, [clearSpeechTimers]);

  const startVoiceEngineRef = useRef<(overrideMode?: 'speech' | 'recorder') => Promise<void>>(
    async () => {}
  );

  const startRecorderBargeInMonitor = useCallback(
    async (gen: number) => {
      stopBargeInMonitor();
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) return;
      try {
        const stream = await navigator.mediaDevices.getUserMedia({
          audio: {
            echoCancellation: true,
            noiseSuppression: true,
            autoGainControl: true
          }
        });
        if (gen !== sessionGenRef.current || !isSpeakingRef.current) {
          stream.getTracks().forEach(t => t.stop());
          return;
        }
        bargeInStreamRef.current = stream;
        const AudioCtx = (window as any).AudioContext || (window as any).webkitAudioContext;
        if (!AudioCtx) return;
        const ctx: AudioContext = new AudioCtx();
        bargeInAudioCtxRef.current = ctx;
        const src = ctx.createMediaStreamSource(stream);
        const analyser = ctx.createAnalyser();
        analyser.fftSize = 512;
        src.connect(analyser);
        const buf = new Uint8Array(analyser.fftSize);
        bargeInLoudStartRef.current = 0;

        const tick = () => {
          if (gen !== sessionGenRef.current || !isSpeakingRef.current || !bargeInStreamRef.current) {
            return;
          }
          analyser.getByteTimeDomainData(buf);
          let sum = 0;
          for (let i = 0; i < buf.length; i++) {
            const v = (buf[i] - 128) / 128;
            sum += v * v;
          }
          const rms = Math.sqrt(sum / buf.length);
          const now = Date.now();
          if (rms > 0.065) {
            if (!bargeInLoudStartRef.current) bargeInLoudStartRef.current = now;
            if (now - bargeInLoudStartRef.current >= 180) {
              cancelAiSpeechOnly();
              startVoiceEngineRef.current('recorder');
              return;
            }
          } else {
            bargeInLoudStartRef.current = 0;
          }
          bargeInRafRef.current = requestAnimationFrame(tick);
        };
        bargeInRafRef.current = requestAnimationFrame(tick);
      } catch {
        // Ignore if barge-in mic capture cannot start
      }
    },
    [stopBargeInMonitor, cancelAiSpeechOnly]
  );

  const speakTextAloud = useCallback(
    (text: string, onDone?: () => void) => {
      const gen = sessionGenRef.current;
      const clean = stripMarkdownForSpeech(text);
      clearSpeechTimers();

      if (!clean || isMutedRef.current || typeof window === 'undefined' || !('speechSynthesis' in window)) {
        currentSpokenTextRef.current = '';
        onDone?.();
        return;
      }

      const wasBusy = window.speechSynthesis.speaking || window.speechSynthesis.pending;
      if (wasBusy) {
        try {
          window.speechSynthesis.cancel();
        } catch {}
      }

      let finished = false;
      const finishOnce = () => {
        if (finished) return;
        finished = true;
        clearSpeechTimers();
        currentSpokenTextRef.current = '';
        if (gen !== sessionGenRef.current) return;
        isSpeakingRef.current = false;
        setIsAiSpeaking(false);
        onDone?.();
      };

      const startSpeakingNow = () => {
        if (gen !== sessionGenRef.current || finished) return;
        try {
          const utter = new SpeechSynthesisUtterance(clean);
          const cachedVoice = preferredVoiceRef.current || pickFastestLocalEnglishVoice();
          if (cachedVoice) {
            utter.voice = cachedVoice;
            utter.lang = cachedVoice.lang;
          }
          utter.rate = 1.06;
          currentSpokenTextRef.current = clean.toLowerCase();
          speechStartedAtRef.current = Date.now();
          isSpeakingRef.current = true;
          setIsAiSpeaking(true);

          utter.onstart = () => {
            if (gen !== sessionGenRef.current) return;
            speechStartedAtRef.current = Date.now();
            isSpeakingRef.current = true;
            setIsAiSpeaking(true);
            if (voiceEngineModeRef.current === 'recorder') {
              startRecorderBargeInMonitor(gen);
            }
          };
          utter.onend = finishOnce;
          utter.onerror = finishOnce;

          window.speechSynthesis.speak(utter);

          // In recorder mode, arm barge-in immediately even if onstart is delayed
          if (voiceEngineModeRef.current === 'recorder') {
            startRecorderBargeInMonitor(gen);
          }

          // Chrome 15s speechSynthesis freeze keepalive
          ttsResumeIntervalRef.current = setInterval(() => {
            if (gen !== sessionGenRef.current || finished) {
              clearSpeechTimers();
              return;
            }
            try {
              if (window.speechSynthesis.speaking && !window.speechSynthesis.paused) {
                window.speechSynthesis.pause();
                window.speechSynthesis.resume();
              } else if (window.speechSynthesis.paused) {
                window.speechSynthesis.resume();
              }
            } catch {}
          }, 10000);

          speechTimeoutRef.current = setTimeout(
            finishOnce,
            Math.max(3500, Math.min(20000, clean.length * 80))
          );
        } catch {
          finishOnce();
        }
      };

      if (wasBusy) {
        speechStartTimerRef.current = setTimeout(startSpeakingNow, 15);
      } else {
        startSpeakingNow();
      }
    },
    [clearSpeechTimers, startRecorderBargeInMonitor]
  );

  const scheduleGracefulAutoClose = useCallback(
    (seconds = 3, goToOrders = false) => {
      clearCloseCountdown();
      let remaining = seconds;
      setClosingCountdown(remaining);
      setVoiceNotice(
        goToOrders
          ? `Order placed! Opening your orders in ${remaining}s...`
          : `Done! Closing voice assistant in ${remaining}s...`
      );

      closeCountdownRef.current = setInterval(() => {
        remaining -= 1;
        if (remaining <= 0) {
          clearCloseCountdown();
          stopVoiceEngine();
          setIsTalkMode(false);
          if (goToOrders && onNavigateToOrdersRef.current) {
            onNavigateToOrdersRef.current();
          } else {
            onCloseRef.current();
          }
        } else {
          setClosingCountdown(remaining);
          setVoiceNotice(
            goToOrders
              ? `Order placed! Opening your orders in ${remaining}s...`
              : `Done! Closing voice assistant in ${remaining}s...`
          );
        }
      }, 1000);
    },
    [clearCloseCountdown, stopVoiceEngine]
  );

  const resumeListeningSmoothly = useCallback(() => {
    if (!isTalkModeRef.current || demoLimitReachedRef.current) return;
    // In SpeechRecognition mode, keep the active instance warm for 0ms restart lag!
    if (
      voiceEngineModeRef.current === 'speech' &&
      recognitionRef.current &&
      keepListeningRef.current
    ) {
      setIsListening(true);
      setVoiceStatusText('Listening... Speak whenever you are ready');
      return;
    }
    startVoiceEngineRef.current(voiceEngineModeRef.current);
  }, []);

  const executeVoiceRequest = useCallback(
    async (payload: { transcript?: string; audioBase64?: string; audioMimeType?: string }) => {
      const cleanTranscript = (payload.transcript || '').trim();
      const hasAudio = Boolean(payload.audioBase64);
      if ((!cleanTranscript && !hasAudio) || isProcessingRef.current) return;

      const gen = sessionGenRef.current;
      clearCloseCountdown();
      cancelAiSpeechOnly();
      setVoiceNotice('');
      setLastOrderConfirmation('');

      if (silenceTimerRef.current) {
        clearTimeout(silenceTimerRef.current);
        silenceTimerRef.current = null;
      }

      isProcessingRef.current = true;
      setIsProcessingVoice(true);

      // Clear captured transcript buffer so SpeechRecognition stays alive during processing & TTS
      finalTranscriptRef.current = '';
      latestTranscriptRef.current = '';

      if (voiceEngineModeRef.current === 'recorder') {
        releaseRecorderResources(true);
        setIsListening(false);
      }

      setVoiceStatusText(
        voiceFormType
          ? 'Extracting and filling form fields...'
          : hasAudio && !cleanTranscript
          ? 'Transcribing your voice...'
          : 'Thinking...'
      );

      try {
        const res = await apiFetch('/api/ai/voice-command', {
          method: 'POST',
          body: JSON.stringify({
            transcript: cleanTranscript,
            audioBase64: payload.audioBase64,
            audioMimeType: payload.audioMimeType,
            formType: voiceFormType,
            city: selectedCity,
            restaurantId: userRole === 'restaurant_owner' && ownerRestaurantId ? ownerRestaurantId : currentRestId,
            userRole,
            history: messagesRef.current.slice(-6).map(m => ({ role: m.role, text: m.text })),
            userAddress,
            userPhone
          })
        });

        if (gen !== sessionGenRef.current) return;

        const heardText = String(res.transcript || cleanTranscript || '').trim();
        if (heardText) {
          setLiveTranscript(heardText);
        }

        const reply = String(res.spokenReply || 'Done!').trim();
        isProcessingRef.current = false;
        setIsProcessingVoice(false);
        setLastAiReply(reply);

        if (res.demoAiUsage && typeof res.demoAiUsage.remaining === 'number') {
          setDemoRemaining(res.demoAiUsage.remaining);
          if (res.demoAiUsage.remaining <= 0) {
            setDemoLimitReached(true);
          }
        }

        // 1. Form Fill flow
        if (res.action === 'form_fill' && res.fields && onFormFilledRef.current) {
          onFormFilledRef.current(res.fields);
          setLastVoiceRestaurants([]);
          setVoiceStatusText('Form updated');
          speakTextAloud(reply, () => {
            scheduleGracefulAutoClose(3, false);
          });
          return;
        }

        // 2. Voice Order placement flow
        if (res.action === 'order' && res.orderData) {
          setLastVoiceRestaurants([]);
          setVoiceStatusText('Placing your order...');
          try {
            const orderRes = await onOrderPlacedRef.current(
              res.orderData.items,
              res.orderData.address,
              res.orderData.phone,
              res.orderData.restaurantId,
              { keepOpen: true }
            );
            if (gen !== sessionGenRef.current) return;

            const orderNum = orderRes && orderRes.orderNumber ? orderRes.orderNumber : '';
            const totalTxt =
              orderRes && typeof orderRes.total === 'number'
                ? ` ($${orderRes.total.toFixed(2)})`
                : '';
            const confirmMsg = orderNum
              ? `Order ${orderNum} placed with ${res.orderData.restaurantName}${totalTxt}.`
              : `Order placed with ${res.orderData.restaurantName}${totalTxt}.`;

            setLastOrderConfirmation(confirmMsg);
            setLastAiReply(confirmMsg);
            setVoiceStatusText('Order confirmed');
            setMessages(prev => [
              ...prev,
              ...(heardText ? [{ role: 'user' as const, text: heardText }] : []),
              { role: 'agent' as const, text: confirmMsg }
            ]);

            speakTextAloud(confirmMsg, () => {
              scheduleGracefulAutoClose(4, true);
            });
          } catch (orderErr: any) {
            const errMsg = orderErr?.message || 'Could not place your order right now.';
            setLastAiReply(errMsg);
            setVoiceStatusText('Order could not be placed');
            speakTextAloud(errMsg, () => {
              resumeListeningSmoothly();
            });
          }
          return;
        }

        // 3. Discovery search flow (stay open, barge-in ready!)
        if (res.action === 'search' && res.searchData) {
          setLastVoiceRestaurants(Array.isArray(res.searchData.restaurants) ? res.searchData.restaurants : []);
          setMessages(prev => [
            ...prev,
            ...(heardText ? [{ role: 'user' as const, text: heardText }] : []),
            {
              role: 'agent' as const,
              text: res.searchData.answer,
              restaurants: res.searchData.restaurants,
              foods: res.searchData.foods
            }
          ]);
          if (onSearchCompletedRef.current) {
            onSearchCompletedRef.current(res.searchData);
          }
          setVoiceStatusText('Speaking... Interrupt anytime');
          speakTextAloud(reply, () => {
            resumeListeningSmoothly();
          });
          return;
        }

        // 4. Conversational reply (stay open, barge-in ready!)
        setLastVoiceRestaurants([]);
        if (heardText) {
          setMessages(prev => [
            ...prev,
            { role: 'user', text: heardText },
            { role: 'agent', text: reply }
          ]);
        }
        setVoiceStatusText('Speaking... Interrupt anytime');
        speakTextAloud(reply, () => {
          resumeListeningSmoothly();
        });
      } catch (err: any) {
        if (gen !== sessionGenRef.current) return;
        isProcessingRef.current = false;
        setIsProcessingVoice(false);

        if (err?.code === 'DEMO_AI_LIMIT_REACHED' || err?.requiresSignIn) {
          setDemoRemaining(0);
          setDemoLimitReached(true);
          stopVoiceEngine();
          setVoiceStatusText('Sign in to see more');
          setVoiceNotice(
            'You have reached the 5 message demo limit. Sign in with your account to continue using AI.'
          );
          return;
        }

        const errMsg = err?.message || 'Could not process voice command.';
        setLastAiReply(errMsg);
        setVoiceStatusText('Ready to try again');
        setVoiceNotice(`Note: ${errMsg}. Tap the mic or try typing below.`);
        resumeListeningSmoothly();
      }
    },
    [
      voiceFormType,
      selectedCity,
      currentRestId,
      userAddress,
      userPhone,
      clearCloseCountdown,
      cancelAiSpeechOnly,
      releaseRecorderResources,
      speakTextAloud,
      scheduleGracefulAutoClose,
      resumeListeningSmoothly,
      stopVoiceEngine
    ]
  );

  const executeVoiceRequestRef = useRef(executeVoiceRequest);
  useEffect(() => {
    executeVoiceRequestRef.current = executeVoiceRequest;
  }, [executeVoiceRequest]);

  const stopRecordingAndSend = useCallback(() => {
    if (!mediaRecorderRef.current || mediaRecorderRef.current.state === 'inactive') {
      return;
    }
    discardRecordingRef.current = false;
    setIsRecordingAudio(false);
    setVoiceStatusText('Processing your recording...');
    try {
      mediaRecorderRef.current.stop();
    } catch {}
  }, []);

  const startAudioRecorderFallback = useCallback(
    async (customNotice?: string) => {
      const gen = (sessionGenRef.current += 1);
      keepListeningRef.current = false;
      isProcessingRef.current = false;

      if (silenceTimerRef.current) {
        clearTimeout(silenceTimerRef.current);
        silenceTimerRef.current = null;
      }
      if (restartTimerRef.current) {
        clearTimeout(restartTimerRef.current);
        restartTimerRef.current = null;
      }
      clearCloseCountdown();
      cancelAiSpeechOnly();

      if (recognitionRef.current) {
        try {
          recognitionRef.current.onstart = null;
          recognitionRef.current.onend = null;
          recognitionRef.current.onerror = null;
          recognitionRef.current.onresult = null;
          recognitionRef.current.abort();
        } catch {}
        recognitionRef.current = null;
      }
      releaseRecorderResources(true);

      setVoiceEngineMode('recorder');
      setIsListening(false);
      setIsReconnecting(false);
      setMicError('');
      setVoiceStatusText('Connecting microphone...');
      setVoiceNotice(customNotice || '');

      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        setMicError('Microphone access is not available in this browser. Type your request below.');
        setVoiceStatusText('Microphone unavailable');
        return;
      }

      if (typeof (window as any).MediaRecorder === 'undefined') {
        setMicError('Audio recording is not supported in this browser. Type your request below.');
        setVoiceStatusText('Microphone unavailable');
        return;
      }

      let stream: MediaStream;
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          audio: {
            echoCancellation: true,
            noiseSuppression: true,
            autoGainControl: true
          }
        });
      } catch (err: any) {
        if (gen !== sessionGenRef.current) return;
        const denied = err?.name === 'NotAllowedError' || err?.name === 'PermissionDeniedError';
        setMicError(
          denied
            ? 'Microphone permission was blocked. Allow Microphone in your browser site settings, then tap Resume.'
            : 'No working microphone was found. Check your audio device or type your request below.'
        );
        setVoiceStatusText('Microphone permission needed');
        return;
      }

      if (gen !== sessionGenRef.current) {
        stream.getTracks().forEach(t => t.stop());
        return;
      }

      mediaStreamRef.current = stream;
      audioChunksRef.current = [];
      discardRecordingRef.current = false;

      const mimeType = getSupportedRecorderMimeType();
      const RecorderCtor = (window as any).MediaRecorder;
      let recorder: any;
      try {
        recorder = mimeType ? new RecorderCtor(stream, { mimeType }) : new RecorderCtor(stream);
      } catch {
        recorder = new RecorderCtor(stream);
      }

      recorder.ondataavailable = (ev: any) => {
        if (ev.data && ev.data.size > 0) {
          audioChunksRef.current.push(ev.data);
        }
      };

      recorder.onstop = async () => {
        const shouldDiscard = discardRecordingRef.current;
        const chunks = [...audioChunksRef.current];
        audioChunksRef.current = [];
        const finalMime = recorder.mimeType || mimeType || 'audio/webm';

        if (analyserRafRef.current !== null) {
          cancelAnimationFrame(analyserRafRef.current);
          analyserRafRef.current = null;
        }
        if (audioContextRef.current) {
          try {
            audioContextRef.current.close().catch(() => {});
          } catch {}
          audioContextRef.current = null;
        }
        if (mediaStreamRef.current) {
          mediaStreamRef.current.getTracks().forEach(t => {
            try {
              t.stop();
            } catch {}
          });
          mediaStreamRef.current = null;
        }
        mediaRecorderRef.current = null;
        setIsRecordingAudio(false);
        setMicLevel(0);

        if (shouldDiscard || gen !== sessionGenRef.current) return;

        const blob = new Blob(chunks, { type: finalMime });
        if (blob.size < 600) {
          setVoiceStatusText('Did not catch anything');
          setVoiceNotice('Recording was too short. Tap the mic and speak clearly.');
          return;
        }

        try {
          const base64 = await blobToBase64(blob);
          if (gen !== sessionGenRef.current) return;
          await executeVoiceRequestRef.current({
            audioBase64: base64,
            audioMimeType: finalMime.split(';')[0] || 'audio/webm'
          });
        } catch {
          setVoiceStatusText('Could not read audio');
          setVoiceNotice('Failed to encode microphone recording. Please try again or type below.');
        }
      };

      mediaRecorderRef.current = recorder;
      recorder.start(200);
      setIsRecordingAudio(true);
      setVoiceStatusText('Recording... Speak now');

      // Snappy volume meter + auto VAD silence detection (200ms trigger, 950ms end silence)
      try {
        const AudioCtx = (window as any).AudioContext || (window as any).webkitAudioContext;
        if (AudioCtx) {
          const ctx: AudioContext = new AudioCtx();
          audioContextRef.current = ctx;
          const src = ctx.createMediaStreamSource(stream);
          const analyser = ctx.createAnalyser();
          analyser.fftSize = 512;
          src.connect(analyser);
          const buf = new Uint8Array(analyser.fftSize);
          vadSpeechDetectedRef.current = false;
          vadSpeechStartRef.current = 0;
          vadSilenceStartRef.current = 0;

          const tick = () => {
            if (gen !== sessionGenRef.current || !mediaRecorderRef.current) return;
            analyser.getByteTimeDomainData(buf);
            let sum = 0;
            for (let i = 0; i < buf.length; i++) {
              const v = (buf[i] - 128) / 128;
              sum += v * v;
            }
            const rms = Math.sqrt(sum / buf.length);
            setMicLevel(Math.min(1, rms * 6));

            const now = Date.now();
            if (rms > 0.025) {
              if (!vadSpeechStartRef.current) vadSpeechStartRef.current = now;
              if (now - vadSpeechStartRef.current > 200) {
                vadSpeechDetectedRef.current = true;
              }
              vadSilenceStartRef.current = 0;
            } else if (vadSpeechDetectedRef.current) {
              if (!vadSilenceStartRef.current) vadSilenceStartRef.current = now;
              if (now - vadSilenceStartRef.current > 950) {
                stopRecordingAndSend();
                return;
              }
            }

            analyserRafRef.current = requestAnimationFrame(tick);
          };
          analyserRafRef.current = requestAnimationFrame(tick);
        }
      } catch {}
    },
    [clearCloseCountdown, cancelAiSpeechOnly, releaseRecorderResources, stopRecordingAndSend]
  );

  const startVoiceEngine = useCallback(
    async (overrideMode?: 'speech' | 'recorder') => {
      if (demoLimitReachedRef.current) {
        setVoiceStatusText('Sign in to see more');
        setVoiceNotice('You have reached the 5 message demo limit. Sign in to continue using AI.');
        return;
      }

      const SpeechRec = getSpeechRecognitionCtor();
      const targetMode: 'speech' | 'recorder' =
        overrideMode || (SpeechRec ? voiceEngineModeRef.current : 'recorder');

      if (targetMode === 'recorder' || !SpeechRec) {
        await startAudioRecorderFallback(
          !SpeechRec
            ? 'Live browser speech is unavailable in this browser. Using Direct Mic Recording: speak clearly and tap Stop & Send.'
            : undefined
        );
        return;
      }

      const gen = (sessionGenRef.current += 1);
      clearCloseCountdown();
      cancelAiSpeechOnly();
      releaseRecorderResources(true);

      if (silenceTimerRef.current) {
        clearTimeout(silenceTimerRef.current);
        silenceTimerRef.current = null;
      }
      if (restartTimerRef.current) {
        clearTimeout(restartTimerRef.current);
        restartTimerRef.current = null;
      }

      setVoiceEngineMode('speech');
      setMicError('');
      setVoiceNotice('');
      setLiveTranscript('');
      finalTranscriptRef.current = '';
      latestTranscriptRef.current = '';
      processedResultCountRef.current = 0;
      consecutiveErrorsRef.current = 0;
      lastErrorCodeRef.current = '';
      keepListeningRef.current = true;
      isProcessingRef.current = false;
      setVoiceStatusText('Connecting microphone...');

      // Non-blocking permission check only — NEVER hold getUserMedia open alongside SpeechRecognition!
      try {
        if (navigator.permissions && navigator.permissions.query) {
          const status = await navigator.permissions.query({
            name: 'microphone' as PermissionName
          });
          if (gen !== sessionGenRef.current) return;
          if (status.state === 'denied') {
            keepListeningRef.current = false;
            setMicError(
              'Microphone permission was denied. Click the site settings icon in your browser address bar to allow Microphone.'
            );
            setVoiceStatusText('Microphone permission needed');
            setIsListening(false);
            return;
          }
        }
      } catch {}

      const createAndStartInstance = () => {
        if (gen !== sessionGenRef.current || !keepListeningRef.current) return;
        try {
          if (recognitionRef.current) {
            try {
              recognitionRef.current.onstart = null;
              recognitionRef.current.onend = null;
              recognitionRef.current.onerror = null;
              recognitionRef.current.onresult = null;
              recognitionRef.current.abort();
            } catch {}
            recognitionRef.current = null;
          }

          const recognition = new SpeechRec();
          recognition.continuous = true;
          recognition.interimResults = true;
          recognition.lang = 'en-US';
          gotSpeechInSessionRef.current = false;
          processedResultCountRef.current = 0;
          recognitionStartedAtRef.current = Date.now();
          lastErrorCodeRef.current = '';

          recognition.onstart = () => {
            if (gen !== sessionGenRef.current) return;
            recognitionStartedAtRef.current = Date.now();
            setIsListening(true);
            setIsReconnecting(false);
            if (!isSpeakingRef.current && !isProcessingRef.current) {
              setVoiceStatusText(
                voiceFormType
                  ? 'Listening... Speak your form details'
                  : 'Listening... Speak whenever you are ready'
              );
            }
          };

          recognition.onresult = (event: any) => {
            if (gen !== sessionGenRef.current) return;
            if (isProcessingRef.current) return;

            let interim = '';
            let finalAdded = '';
            const startIdx = Math.max(event.resultIndex || 0, processedResultCountRef.current);
            for (let i = startIdx; i < event.results.length; i++) {
              const res = event.results[i];
              const chunk = res?.[0]?.transcript || '';
              if (res.isFinal) {
                finalAdded += chunk + ' ';
                processedResultCountRef.current = i + 1;
              } else {
                interim += chunk + ' ';
              }
            }

            const candidateCombined = (finalTranscriptRef.current + ' ' + finalAdded + ' ' + interim)
              .replace(/\s+/g, ' ')
              .trim();
            if (!candidateCombined) return;

            // FULL-DUPLEX BARGE-IN: Detect real user speech while AI is speaking!
            if (isSpeakingRef.current) {
              const freshChunk = (finalAdded + ' ' + interim).replace(/\s+/g, ' ').trim();
              if (!freshChunk || isLikelyTtsEcho(freshChunk, currentSpokenTextRef.current)) {
                return;
              }
              // Immediately cut off AI speech mid-sentence!
              cancelAiSpeechOnly();
              if (PURE_STOP_PHRASE_REGEX.test(freshChunk)) {
                finalTranscriptRef.current = '';
                latestTranscriptRef.current = '';
                setLiveTranscript('');
                setVoiceStatusText('Listening... Speak whenever you are ready');
                return;
              }
              finalTranscriptRef.current = '';
              latestTranscriptRef.current = freshChunk;
              setLiveTranscript(freshChunk);
              setVoiceStatusText('Hearing you...');
              if (silenceTimerRef.current) clearTimeout(silenceTimerRef.current);
              const waitMs = finalAdded.trim().length > 0 ? 300 : 1100;
              silenceTimerRef.current = setTimeout(() => {
                if (gen !== sessionGenRef.current) return;
                executeVoiceRequestRef.current({ transcript: latestTranscriptRef.current });
              }, waitMs);
              return;
            }

            if (finalAdded) {
              finalTranscriptRef.current = (finalTranscriptRef.current + ' ' + finalAdded)
                .replace(/\s+/g, ' ')
                .trim();
            }
            const combined = (finalTranscriptRef.current + ' ' + interim)
              .replace(/\s+/g, ' ')
              .trim();

            if (combined) {
              gotSpeechInSessionRef.current = true;
              consecutiveErrorsRef.current = 0;
              setLiveTranscript(combined);
              latestTranscriptRef.current = combined;
              setVoiceStatusText('Hearing you...');
              setVoiceNotice('');

              if (silenceTimerRef.current) clearTimeout(silenceTimerRef.current);
              if (combined.length >= 2) {
                const waitMs = finalAdded.trim().length > 0 ? 300 : 1100;
                silenceTimerRef.current = setTimeout(() => {
                  if (gen !== sessionGenRef.current) return;
                  executeVoiceRequestRef.current({ transcript: latestTranscriptRef.current });
                }, waitMs);
              }
            }
          };

          recognition.onerror = (ev: any) => {
            if (gen !== sessionGenRef.current) return;
            const code = String(ev?.error || '');
            lastErrorCodeRef.current = code;

            if (code === 'not-allowed' || code === 'service-not-allowed') {
              keepListeningRef.current = false;
              setMicError(
                'Microphone permission was denied. Click the site settings icon in your address bar to allow Microphone.'
              );
              setVoiceStatusText('Microphone permission needed');
              setVoiceNotice('Voice session paused because microphone permission was denied.');
              setIsListening(false);
              setIsReconnecting(false);
              return;
            }

            if (code === 'network' || code === 'audio-capture') {
              consecutiveErrorsRef.current += 1;
              if (consecutiveErrorsRef.current >= 2) {
                keepListeningRef.current = false;
                startAudioRecorderFallback(
                  'Live browser speech is unavailable here. Switched to Direct Mic Recording: tap the mic to speak and tap again to send.'
                );
                return;
              }
              setVoiceNotice(
                code === 'audio-capture'
                  ? 'Checking microphone access...'
                  : 'Browser speech service hiccup, retrying...'
              );
            }
          };

          recognition.onend = () => {
            if (gen !== sessionGenRef.current) return;

            const pendingText = latestTranscriptRef.current.trim();
            if (pendingText.length >= 2 && !isProcessingRef.current && !isSpeakingRef.current) {
              executeVoiceRequestRef.current({ transcript: pendingText });
            }

            if (!keepListeningRef.current) {
              setIsListening(false);
              setIsReconnecting(false);
              return;
            }

            const elapsed = Date.now() - recognitionStartedAtRef.current;
            const errCode = lastErrorCodeRef.current;
            const rapidExit = !gotSpeechInSessionRef.current && elapsed < 1200 && errCode !== 'no-speech';

            if (rapidExit) {
              consecutiveErrorsRef.current += 1;
              if (consecutiveErrorsRef.current >= 2) {
                keepListeningRef.current = false;
                startAudioRecorderFallback(
                  'Live browser speech is unavailable here. Switched to Direct Mic Recording: tap the mic to speak and tap again to send.'
                );
                return;
              }
            } else if (errCode === 'no-speech' || elapsed >= 1500) {
              consecutiveErrorsRef.current = 0;
            }

            // Smooth keepalive restart even while speaking so barge-in stays live!
            setIsReconnecting(false);
            setIsListening(true);
            if (restartTimerRef.current) clearTimeout(restartTimerRef.current);
            restartTimerRef.current = setTimeout(() => {
              if (gen === sessionGenRef.current && keepListeningRef.current) {
                createAndStartInstance();
              }
            }, 220);
          };

          recognitionRef.current = recognition;
          recognition.start();
        } catch {
          consecutiveErrorsRef.current += 1;
          if (consecutiveErrorsRef.current >= 2) {
            keepListeningRef.current = false;
            startAudioRecorderFallback(
              'Live browser speech could not start. Switched to Direct Mic Recording: tap the mic to speak and tap again to send.'
            );
            return;
          }
          setIsListening(false);
          setIsReconnecting(false);
          setVoiceNotice('Voice listening paused by browser. Tap the microphone orb or Resume below.');
        }
      };

      createAndStartInstance();
    },
    [
      voiceFormType,
      clearCloseCountdown,
      cancelAiSpeechOnly,
      releaseRecorderResources,
      startAudioRecorderFallback
    ]
  );

  useEffect(() => {
    startVoiceEngineRef.current = startVoiceEngine;
  }, [startVoiceEngine]);

  // Open straight into Talk Mode when triggered by form fill or hero CTA
  useEffect(() => {
    if (isOpen && (startInVoiceMode || voiceFormType || directTalkTrigger > 0)) {
      setIsTalkMode(true);
      setLastAiReply('');
      setLastVoiceRestaurants([]);
      setLastOrderConfirmation('');
      startVoiceEngine();
    } else if (!isOpen) {
      stopVoiceEngine();
      setIsTalkMode(false);
    }
  }, [isOpen, startInVoiceMode, voiceFormType, directTalkTrigger, startVoiceEngine, stopVoiceEngine]);

  // Spacebar instant barge-in / stop recording inside Talk Mode
  useEffect(() => {
    if (!isTalkMode) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.code !== 'Space') return;
      const tag = (e.target as HTMLElement | null)?.tagName?.toLowerCase();
      if (tag === 'input' || tag === 'textarea' || tag === 'select') return;
      e.preventDefault();
      if (isSpeakingRef.current) {
        cancelAiSpeechOnly();
        resumeListeningSmoothly();
      } else if (isRecordingAudio) {
        stopRecordingAndSend();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isTalkMode, isRecordingAudio, cancelAiSpeechOnly, resumeListeningSmoothly, stopRecordingAndSend]);

  // Cleanup on unmount only
  useEffect(() => {
    return () => {
      stopVoiceEngine();
    };
  }, [stopVoiceEngine]);

  const handleSwitchToTalkMode = () => {
    if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
      try {
        window.speechSynthesis.getVoices();
      } catch {}
    }
    setLastAiReply('');
    setLastVoiceRestaurants([]);
    setLastOrderConfirmation('');
    setIsTalkMode(true);
    startVoiceEngine();
  };

  const handleOrbClick = () => {
    if (demoLimitReached) return;
    if (closingCountdown !== null) {
      clearCloseCountdown();
      setVoiceNotice('Staying in voice mode.');
      startVoiceEngine(voiceEngineMode);
      return;
    }
    if (isAiSpeaking) {
      cancelAiSpeechOnly();
      resumeListeningSmoothly();
      return;
    }
    if (isProcessingVoice) return;
    if (isRecordingAudio) {
      stopRecordingAndSend();
      return;
    }
    startVoiceEngine(voiceEngineMode);
  };

  const handleStayInVoiceMode = () => {
    clearCloseCountdown();
    setVoiceNotice('Staying in voice mode. Listening resumed.');
    startVoiceEngine(voiceEngineMode);
  };

  const handleCloseTalkMode = () => {
    stopVoiceEngine();
    setIsTalkMode(false);
    onCloseRef.current();
  };

  const handleToggleEngineMode = (nextMode: 'speech' | 'recorder') => {
    if (nextMode === 'speech' && !getSpeechRecognitionCtor()) {
      setVoiceNotice('Live browser speech is not supported in this browser. Staying on Direct Mic Recording.');
      return;
    }
    setVoiceNotice('');
    startVoiceEngine(nextMode);
  };

  const handleVoiceFormSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!liveTranscript.trim() || isProcessingVoice) return;
    executeVoiceRequest({ transcript: liveTranscript });
  };

  const handleSendText = async (e: React.FormEvent) => {
    e.preventDefault();
    const q = textInput.trim();
    if (!q || isSendingText) return;
    if (demoLimitReached) {
      setMessages(prev => [
        ...prev,
        {
          role: 'agent',
          text: 'You have reached the 5 message demo limit. Sign in to see more and continue using AI.',
          requiresSignIn: true
        }
      ]);
      return;
    }
    setTextInput('');
    setMessages(prev => [...prev, { role: 'user', text: q }]);
    setIsSendingText(true);

    try {
      if (userRole === 'restaurant_owner' && ownerRestaurantId) {
        const data = await apiFetch(`/api/owner/restaurants/${ownerRestaurantId}/ai-assistant`, {
          method: 'POST',
          body: JSON.stringify({ prompt: q })
        });
        if (data.demoAiUsage && typeof data.demoAiUsage.remaining === 'number') {
          setDemoRemaining(data.demoAiUsage.remaining);
          if (data.demoAiUsage.remaining <= 0) {
            setDemoLimitReached(true);
          }
        }
        setMessages(prev => [
          ...prev,
          {
            role: 'agent',
            text: data.reply || data.answer || 'Done.'
          }
        ]);
        return;
      }

      const data = await apiFetch('/api/ai/discovery', {
        method: 'POST',
        body: JSON.stringify({ query: q, city: selectedCity })
      });
      if (data.demoAiUsage && typeof data.demoAiUsage.remaining === 'number') {
        setDemoRemaining(data.demoAiUsage.remaining);
        if (data.demoAiUsage.remaining <= 0) {
          setDemoLimitReached(true);
        }
      }
      setMessages(prev => [
        ...prev,
        {
          role: 'agent',
          text: data.answer,
          restaurants: data.restaurants,
          foods: data.foods
        }
      ]);
      if (onSearchCompletedRef.current) {
        onSearchCompletedRef.current(data);
      }
    } catch (err: any) {
      const isLimit = err?.code === 'DEMO_AI_LIMIT_REACHED' || err?.requiresSignIn;
      if (isLimit) {
        setDemoRemaining(0);
        setDemoLimitReached(true);
      }
      setMessages(prev => [
        ...prev,
        {
          role: 'agent',
          text: isLimit
            ? 'You have reached the 5 message demo limit. Sign in to see more and continue using AI.'
            : err?.message || 'Unable to process request right now.',
          requiresSignIn: isLimit
        }
      ]);
    } finally {
      setIsSendingText(false);
    }
  };

  // =========================================================================
  // 1. ROLE NEUTRAL FLOATING BOTTOM RIGHT LAUNCHER BUTTON
  // =========================================================================
  if (!isOpen) {
    return (
      <button
        type="button"
        onClick={onOpen}
        className="rh-ai-fab"
        title="Open AI Assistant"
      >
        <span className="w-7 h-7 rounded-full bg-white/20 flex items-center justify-center">
          <i className="fas fa-comment-dots text-sm"></i>
        </span>
        <span className="flex flex-col items-start leading-tight text-left">
          <span className="text-[13px] font-extrabold">I'm here</span>
          <span className="text-[10px] font-semibold opacity-90">Skip the clicking</span>
        </span>
      </button>
    );
  }

  // =========================================================================
  // 2. FULLSCREEN SMOOTH TALKING AI OVERLAY
  // =========================================================================
  if (isTalkMode) {
    const isActiveAudio = isListening || isRecordingAudio || isReconnecting || isAiSpeaking;
    const orbScale = isRecordingAudio ? 1 + micLevel * 0.24 : 1;
    const hasSpeechSupport = Boolean(getSpeechRecognitionCtor());
    const statusBadgeText = isProcessingVoice
      ? 'Thinking'
      : isAiSpeaking
      ? 'Speaking'
      : isRecordingAudio
      ? 'Recording'
      : isListening || isReconnecting
      ? 'Listening'
      : 'Paused';

    return (
      <div className="rh-voice-fullscreen animate-in fade-in duration-200 overflow-y-auto">
        {/* Top Bar */}
        <div className="w-full max-w-2xl flex items-center justify-between gap-2.5 flex-wrap">
          <div className="flex items-center gap-2 flex-wrap">
            <span
              className={`w-2.5 h-2.5 rounded-full ${
                isListening || isRecordingAudio || isReconnecting
                  ? 'bg-emerald-400 animate-ping'
                  : isProcessingVoice || isAiSpeaking
                  ? 'bg-[#a78bfa] animate-ping'
                  : 'bg-amber-400'
              }`}
            ></span>
            <span className="text-xs font-extrabold uppercase tracking-widest text-[#c4b5fd]">
              {voiceFormType ? `Voice Form Fill (${voiceFormType})` : 'AI Agent'}
            </span>
            <span className="text-[11px] font-bold px-2.5 py-0.5 rounded-full bg-white/10 text-gray-200">
              {statusBadgeText}
            </span>
            {isDemoUser && demoRemaining !== null && (
              <span className="text-[11px] font-bold px-2.5 py-0.5 rounded-full bg-amber-400/20 text-amber-200">
                Demo: {demoRemaining}/5 left
              </span>
            )}
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => {
                setIsMuted(m => {
                  const next = !m;
                  if (next) cancelAiSpeechOnly();
                  return next;
                });
              }}
              className="text-xs font-bold text-gray-200 hover:text-white bg-white/10 px-3 py-2 rounded-xl flex items-center gap-1.5"
              title={isMuted ? 'Unmute AI voice' : 'Mute AI voice'}
            >
              <i className={`fas ${isMuted ? 'fa-volume-mute' : 'fa-volume-up'}`}></i>
              <span className="hidden sm:inline">{isMuted ? 'Muted' : 'Sound On'}</span>
            </button>

            {hasSpeechSupport && (
              <button
                type="button"
                onClick={() =>
                  handleToggleEngineMode(voiceEngineMode === 'speech' ? 'recorder' : 'speech')
                }
                className="text-xs font-bold text-gray-200 hover:text-white bg-white/10 px-3 py-2 rounded-xl"
                title="Switch microphone capture mode"
              >
                {voiceEngineMode === 'speech' ? 'Tap to Record' : 'Live Voice'}
              </button>
            )}

            {!voiceFormType && (
              <button
                type="button"
                onClick={() => {
                  stopVoiceEngine();
                  setIsTalkMode(false);
                }}
                className="text-xs font-bold text-gray-200 hover:text-white bg-white/10 px-3.5 py-2 rounded-xl"
              >
                Switch to Chat
              </button>
            )}
          </div>
        </div>

        {/* Center Orb + Live Conversation Output */}
        <div className="flex flex-col items-center justify-center text-center my-auto py-4 space-y-5 max-w-xl w-full px-3">
          <div
            onClick={handleOrbClick}
            className="rh-ai-orb-wrap cursor-pointer select-none"
            title={
              isAiSpeaking
                ? 'Tap or press Space to interrupt'
                : isRecordingAudio
                ? 'Tap to stop and send recording'
                : 'Tap to start or resume microphone'
            }
          >
            {isActiveAudio && <div className="rh-ai-orb-ring"></div>}
            {isActiveAudio && <div className="rh-ai-orb-ring delay"></div>}
            <div
              style={isRecordingAudio ? { transform: `scale(${orbScale.toFixed(3)})` } : undefined}
              className={`rh-ai-orb ${
                isActiveAudio || isProcessingVoice ? 'speaking' : ''
              }`}
            >
              <i
                className={`fas ${
                  isProcessingVoice
                    ? 'fa-circle-notch fa-spin'
                    : isAiSpeaking
                    ? 'fa-volume-up'
                    : isRecordingAudio
                    ? 'fa-stop'
                    : isListening || isReconnecting
                    ? 'fa-microphone'
                    : 'fa-microphone-slash'
                } text-4xl text-white`}
              ></i>
            </div>
          </div>

          <div className="space-y-3 w-full">
            <h2 className="text-lg sm:text-2xl font-extrabold tracking-tight text-white">
              {voiceStatusText}
            </h2>

            <div className="flex items-center justify-center gap-2 flex-wrap">
              {isRecordingAudio && !isProcessingVoice && (
                <button
                  type="button"
                  onClick={stopRecordingAndSend}
                  className="bg-emerald-500 hover:bg-emerald-400 text-white px-5 py-2 rounded-full text-xs font-extrabold inline-flex items-center gap-2 shadow-lg"
                >
                  <i className="fas fa-stop"></i>
                  <span>Stop &amp; Send</span>
                </button>
              )}

              {!isRecordingAudio && liveTranscript && !isProcessingVoice && !isAiSpeaking && (
                <button
                  type="button"
                  onClick={() => executeVoiceRequest({ transcript: liveTranscript })}
                  className="rh-btn-primary px-5 py-2 rounded-full text-xs font-extrabold"
                >
                  Done Speaking • Send Now
                </button>
              )}

              {!demoLimitReached &&
                !isListening &&
                !isRecordingAudio &&
                !isReconnecting &&
                !isProcessingVoice &&
                !isAiSpeaking &&
                closingCountdown === null && (
                  <button
                    type="button"
                    onClick={() => startVoiceEngine(voiceEngineMode)}
                    className="bg-emerald-500 hover:bg-emerald-400 text-white px-5 py-2 rounded-full text-xs font-extrabold inline-flex items-center gap-2 shadow-lg"
                  >
                    <i className="fas fa-microphone"></i>
                    <span>Resume Listening</span>
                  </button>
                )}
            </div>

            {lastOrderConfirmation && (
              <div className="bg-emerald-500/20 border border-emerald-400/50 rounded-2xl px-4 py-3 text-xs sm:text-sm font-bold text-emerald-100 max-w-md mx-auto">
                <i className="fas fa-check-circle mr-2"></i>
                {lastOrderConfirmation}
              </div>
            )}

            {liveTranscript && (
              <div className="bg-white/10 border border-white/20 rounded-2xl px-4 py-2.5 text-xs sm:text-sm font-semibold text-[#c4b5fd] max-w-md mx-auto">
                You: "{liveTranscript}"
              </div>
            )}

            {lastAiReply && !lastOrderConfirmation && (
              <div className="bg-[#2a194d]/90 border border-[#a78bfa]/40 rounded-2xl px-4 py-3 text-xs sm:text-sm leading-relaxed text-white max-w-md mx-auto text-left shadow-lg">
                <div className="text-[10px] font-extrabold uppercase tracking-wider text-[#c4b5fd] mb-1">
                  AI Reply
                </div>
                <p>{lastAiReply}</p>
              </div>
            )}

            {lastVoiceRestaurants.length > 0 && (
              <div className="w-full max-w-md mx-auto grid grid-cols-1 sm:grid-cols-2 gap-2 text-left">
                {lastVoiceRestaurants.slice(0, 4).map((r: any) => (
                  <button
                    key={r.id}
                    type="button"
                    onClick={() => {
                      stopVoiceEngine();
                      setIsTalkMode(false);
                      onSelectRestaurant?.(r.id);
                      onCloseRef.current();
                    }}
                    className="bg-white/10 hover:bg-white/20 border border-white/15 rounded-xl p-2 flex items-center gap-2 transition-colors text-left"
                  >
                    <SmartImage
                      src={r.cover_url || r.logo_url}
                      alt={r.name}
                      fallbackLabel={r.name}
                      className="w-10 h-10 rounded-lg object-cover shrink-0"
                    />
                    <div className="min-w-0 flex-1">
                      <div className="text-xs font-extrabold text-white truncate">{r.name}</div>
                      <div className="text-[10px] text-gray-300 truncate">
                        {r.cuisine} • ★ {Number(r.rating_avg || 0).toFixed(1)}
                      </div>
                    </div>
                  </button>
                ))}
              </div>
            )}

            {voiceNotice && (
              <div className="bg-amber-500/20 border border-amber-400/40 rounded-2xl px-4 py-3 text-xs font-bold text-amber-200 max-w-md mx-auto flex flex-col items-center gap-2">
                <span>
                  <i className="fas fa-info-circle mr-1.5"></i>
                  {voiceNotice}
                </span>
                {closingCountdown !== null && (
                  <button
                    type="button"
                    onClick={handleStayInVoiceMode}
                    className="bg-white text-[#1e1b2e] hover:bg-gray-100 px-3.5 py-1.5 rounded-xl text-xs font-extrabold shadow"
                  >
                    Keep Talking
                  </button>
                )}
                {demoLimitReached && onPromptSignIn && (
                  <button
                    type="button"
                    onClick={() => {
                      stopVoiceEngine();
                      setIsTalkMode(false);
                      onPromptSignIn();
                    }}
                    className="rh-btn-primary px-4 py-2 rounded-xl text-xs font-extrabold shadow"
                  >
                    Sign In to Continue
                  </button>
                )}
              </div>
            )}

            {micError && (
              <div className="bg-red-500/20 border border-red-400/40 rounded-xl p-3 text-xs text-red-200 max-w-md mx-auto">
                <i className="fas fa-exclamation-circle mr-1.5"></i>
                {micError}
              </div>
            )}
          </div>

          {/* Fallback Text Command Input */}
          <form onSubmit={handleVoiceFormSubmit} className="w-full max-w-md space-y-2.5 pt-1">
            <div className="bg-white/10 border border-white/15 rounded-2xl p-2 flex items-center gap-2">
              <input
                type="text"
                value={liveTranscript}
                onChange={e => setLiveTranscript(e.target.value)}
                placeholder={
                  voiceFormType
                    ? 'Speak or type e.g. "Address House 12 DHA Phase 6, phone 03001234567"'
                    : 'Speak or type what you need...'
                }
                className="flex-1 bg-transparent px-3 py-1.5 text-xs text-white placeholder-gray-400 outline-none"
              />
              <button
                type="submit"
                disabled={!liveTranscript.trim() || isProcessingVoice}
                className="rh-btn-primary px-4 py-2 rounded-xl text-xs font-extrabold disabled:opacity-40"
              >
                Send
              </button>
            </div>

            {voiceFormType === 'checkout' && (
              <button
                type="button"
                onClick={() =>
                  executeVoiceRequest({
                    transcript:
                      'My address is House 14, Street 5, DHA Phase 6 Karachi, phone number is +92 300 1234567, promo code ROYAL15, and make it medium spicy'
                  })
                }
                className="text-[11px] font-bold text-[#c4b5fd] hover:underline"
              >
                <i className="fas fa-magic mr-1"></i> Try sample voice fill: "House 14 DHA Phase 6, +92 300 1234567, code ROYAL15"
              </button>
            )}
          </form>
        </div>

        {/* Bottom Close Control */}
        <div className="w-full max-w-md flex flex-col items-center gap-1.5 pt-2">
          <button
            type="button"
            onClick={handleCloseTalkMode}
            className="w-14 h-14 rounded-full bg-red-600 hover:bg-red-500 text-white flex items-center justify-center shadow-2xl transition-transform active:scale-95"
            title="Close AI & Turn Off Microphone"
          >
            <i className="fas fa-times text-xl"></i>
          </button>
          <span className="text-[11px] font-bold text-gray-400 uppercase tracking-wider">
            Close AI
          </span>
        </div>
      </div>
    );
  }

  // =========================================================================
  // 3. BOTTOM RIGHT POPUP CHAT WIDGET
  // =========================================================================
  return (
    <div className="rh-ai-popup animate-in fade-in duration-150">
      <div className="p-4 rh-hero-gradient text-white flex items-center justify-between shrink-0">
        <div className="flex items-center gap-2.5">
          <div className="w-8 h-8 rounded-xl bg-white/20 flex items-center justify-center">
            <i className="fas fa-comment-dots text-white text-sm"></i>
          </div>
          <div>
            <h2 className="text-xs sm:text-sm font-extrabold tracking-tight">I'm here</h2>
            <p className="text-[10px] opacity-90 truncate max-w-[160px]">
              {isDemoUser && demoRemaining !== null
                ? `Demo: ${demoRemaining}/5 AI messages left`
                : currentRestName}
            </p>
          </div>
        </div>

        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={handleSwitchToTalkMode}
            className="bg-white text-[#7c3aed] hover:bg-purple-50 px-2.5 py-1.5 rounded-lg text-[11px] font-extrabold flex items-center gap-1.5 shadow-sm transition-colors"
          >
            <i className="fas fa-microphone"></i>
            <span>Switch to Talk</span>
          </button>
          <button
            type="button"
            onClick={onClose}
            className="w-7 h-7 rounded-lg bg-white/15 hover:bg-white/25 flex items-center justify-center"
            aria-label="Close AI"
          >
            <i className="fas fa-times text-xs"></i>
          </button>
        </div>
      </div>

      <div className="flex-1 overflow-y-auto p-4 space-y-3 bg-[#faf9fe] dark:bg-[#0f0d17]">
        {messages.map((m, i) => (
          <div
            key={i}
            className={`flex flex-col ${m.role === 'user' ? 'items-end' : 'items-start'}`}
          >
            <div
              className={`max-w-[86%] px-3.5 py-2.5 rounded-2xl text-xs leading-relaxed ${
                m.role === 'user'
                  ? 'rh-btn-primary text-white font-semibold'
                  : 'bg-white dark:bg-[#1d192b] text-[#1e1b2e] dark:text-[#f3f0ff] border border-[#e4e1ee] dark:border-[#322b47] shadow-sm'
              }`}
            >
              {m.text}
              {m.requiresSignIn && onPromptSignIn && (
                <div className="mt-2.5 pt-2 border-t border-[#e4e1ee] dark:border-[#322b47]">
                  <button
                    type="button"
                    onClick={onPromptSignIn}
                    className="rh-btn-primary w-full px-3.5 py-2 rounded-xl text-xs font-extrabold"
                  >
                    Sign In to Continue
                  </button>
                </div>
              )}
            </div>

            {m.restaurants && m.restaurants.length > 0 && (
              <div className="w-full mt-2 space-y-1.5">
                {m.restaurants.map((r: any) => (
                  <div
                    key={r.id}
                    onClick={() => {
                      if (onSelectRestaurant) {
                        onSelectRestaurant(r.id);
                        onClose();
                      }
                    }}
                    className="bg-white dark:bg-[#1d192b] p-2.5 rounded-xl border border-[#e4e1ee] dark:border-[#322b47] hover:border-[#7c3aed] cursor-pointer flex items-center gap-2.5 transition-all"
                  >
                    <SmartImage
                      src={r.cover_url || r.logo_url}
                      alt={r.name}
                      fallbackLabel={r.name}
                      className="w-11 h-11 rounded-lg object-cover shrink-0"
                    />
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center justify-between gap-2">
                        <h4 className="text-xs font-extrabold truncate">{r.name}</h4>
                        <span className="text-[11px] font-bold text-[#7c3aed] dark:text-[#a78bfa]">
                          ★ {Number(r.rating_avg).toFixed(1)}
                        </span>
                      </div>
                      <p className="text-[10px] rh-text-muted truncate">
                        {r.cuisine} • {r.area}
                      </p>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        ))}

        {isSendingText && (
          <div className="text-xs font-semibold text-[#7c3aed] dark:text-[#a78bfa] flex items-center gap-2 px-2">
            <i className="fas fa-circle-notch fa-spin"></i>
            Thinking...
          </div>
        )}
      </div>

      {demoLimitReached ? (
        <div className="p-3 bg-white dark:bg-[#1d192b] border-t border-[#e4e1ee] dark:border-[#322b47] flex items-center justify-between gap-2 shrink-0">
          <span className="text-[11px] font-bold text-[#7c3aed] dark:text-[#a78bfa]">
            Demo limit reached (5/5). Sign in to see more.
          </span>
          {onPromptSignIn && (
            <button
              type="button"
              onClick={onPromptSignIn}
              className="rh-btn-primary px-3.5 py-2 rounded-xl text-xs font-extrabold shrink-0"
            >
              Sign In
            </button>
          )}
        </div>
      ) : (
        <form
          onSubmit={handleSendText}
          className="p-3 bg-white dark:bg-[#1d192b] border-t border-[#e4e1ee] dark:border-[#322b47] flex items-center gap-2 shrink-0"
        >
          <input
            type="text"
            value={textInput}
            onChange={e => setTextInput(e.target.value)}
            placeholder="Ask anything or tell me what you need..."
            className="flex-1 bg-[#f3f1f9] dark:bg-[#181524] border border-[#e4e1ee] dark:border-[#322b47] rounded-xl px-3.5 py-2 text-xs outline-none focus:border-[#7c3aed]"
          />
          <button
            type="button"
            onClick={handleSwitchToTalkMode}
            className="w-9 h-9 rounded-xl bg-[#f5f3ff] dark:bg-[#7c3aed]/20 text-[#7c3aed] dark:text-[#a78bfa] flex items-center justify-center hover:opacity-85"
            title="Switch to Talk Mode"
          >
            <i className="fas fa-microphone text-xs"></i>
          </button>
          <button
            type="submit"
            disabled={!textInput.trim() || isSendingText}
            className="rh-btn-primary px-3.5 py-2 rounded-xl text-xs font-extrabold disabled:opacity-40"
          >
            <i className="fas fa-paper-plane"></i>
          </button>
        </form>
      )}
    </div>
  );
};
