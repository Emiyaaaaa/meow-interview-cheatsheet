import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { chat, isChatAbortError } from "../services/chat";
import { DEFAULT_CHAT_MODEL } from "../services/config";
import { deleteResumeFile } from "../services/files";
import { sendUsageHeartbeat } from "../services/account";
import {
  beginInterviewSession,
  buildInterviewRecord,
  createThrottledRecordSaver,
  type ActiveInterviewSession,
} from "../services/interview-records";
import { SystemAudioTranscription } from "../transcription";
import { useAuth } from "./AuthContext";

export type InterviewQaStatus = "loading" | "ready" | "error";

export interface InterviewQaItem {
  answer: string;
  error?: string;
  id: string;
  question: string;
  status: InterviewQaStatus;
}

interface InterviewContextValue {
  allPermissionsGranted: boolean;
  audioCapabilities: SystemAudioCapabilities;
  capabilitiesLoaded: boolean;
  capturePermission: MediaPermissionStatus;
  captureSource: AudioCaptureSource;
  elapsedSeconds: number;
  finalTranscripts: string[];
  interimTranscript: string;
  isAuthorizingMicrophone: boolean;
  isAuthorizingSystemCapture: boolean;
  isLegacyMacCapture: boolean;
  isMac: boolean;
  isMacAudioOnly: boolean;
  isStarted: boolean;
  isStarting: boolean;
  isUnsupported: boolean;
  microphonePermission: MediaPermissionStatus;
  microphonePermissionsGranted: boolean;
  needsMicrophoneSettings: boolean;
  needsSystemSettings: boolean;
  qaItems: InterviewQaItem[];
  systemAudioPermissionsGranted: boolean;
  transcriptionError: string | null;
  authorizeMicrophone: () => Promise<void>;
  authorizeSystemCapture: () => Promise<void>;
  setCaptureSource: (source: AudioCaptureSource) => void;
  startInterview: (options?: {
    interviewDirection?: string;
    resumeFileId?: string;
  }) => Promise<void>;
  startInterviewDebug: (options?: { interviewDirection?: string }) => void;
  stopInterview: () => void;
}

const InterviewContext = createContext<InterviewContextValue | null>(null);

const DEBUG_QA_ITEMS: InterviewQaItem[] = [
  {
    id: "debug-qa-1",
    question: "请介绍一下你最近负责的一个项目，你在里面具体做了什么？",
    answer:
      "最近我在做一款面试辅助桌面应用。我负责实时语音识别和问答面板：把面试官的问题转成文字，再流式生成可以直接口述的回答，并保证悬浮窗在共享屏幕时不可见。",
    status: "ready",
  },
  {
    id: "debug-qa-2",
    question: "如果线上识别延迟比较高，你会怎么优化用户看到的反馈？",
    answer:
      "未定稿的句子单独显示在底部，标成正在识别；定稿后再进入正式问答卡片。列表默认贴底滚动，用户往上翻时暂停自动滚动，避免把正在看的内容顶走。",
    status: "ready",
  },
];

function permissionKindForMode(
  mode: SystemAudioCaptureMode,
): PermissionKind | null {
  if (mode === "core-audio") return "audio-capture";
  if (mode === "screen-capture") return "screen";
  return null;
}

export function InterviewProvider({ children }: { children: ReactNode }) {
  const isMac = window.desktop.platform === "darwin";
  const { setRemainingSeconds } = useAuth();
  const [captureSource, setCaptureSource] =
    useState<AudioCaptureSource>("system-audio");
  const [capturePermission, setCapturePermission] =
    useState<MediaPermissionStatus>(isMac ? "not-determined" : "granted");
  const [microphonePermission, setMicrophonePermission] =
    useState<MediaPermissionStatus>(isMac ? "not-determined" : "granted");
  const [audioCapabilities, setAudioCapabilities] =
    useState<SystemAudioCapabilities>({
      macOSVersion: null,
      mode: isMac ? "unsupported" : "loopback",
    });
  const [capabilitiesLoaded, setCapabilitiesLoaded] = useState(!isMac);
  const [isAuthorizingMicrophone, setIsAuthorizingMicrophone] = useState(false);
  const [isAuthorizingSystemCapture, setIsAuthorizingSystemCapture] =
    useState(false);
  const [isStarted, setIsStarted] = useState(false);
  const [isStarting, setIsStarting] = useState(false);
  const [elapsedSeconds, setElapsedSeconds] = useState(0);
  const [finalTranscripts, setFinalTranscripts] = useState<string[]>([]);
  const [interimTranscript, setInterimTranscript] = useState("");
  const [qaItems, setQaItems] = useState<InterviewQaItem[]>([]);
  const [transcriptionError, setTranscriptionError] = useState<string | null>(
    null,
  );
  const transcriptionRef = useRef<SystemAudioTranscription | null>(null);
  const interviewDirectionRef = useRef("");
  const resumeFileIdRef = useRef("");
  const previousResponseIdRef = useRef("");
  const answerChainRef = useRef(Promise.resolve());
  const lastFinalTranscriptRef = useRef("");
  const chatControllersRef = useRef(new Map<string, AbortController>());
  const chatGenerationRef = useRef(0);
  const recordSessionRef = useRef<ActiveInterviewSession | null>(null);
  const recordSaverRef = useRef(createThrottledRecordSaver());
  const qaItemsRef = useRef<InterviewQaItem[]>([]);
  const elapsedSecondsRef = useRef(0);
  const debugSessionRef = useRef(false);

  const abortPendingChats = useCallback(() => {
    for (const controller of chatControllersRef.current.values()) {
      controller.abort();
    }
    chatControllersRef.current.clear();
    chatGenerationRef.current += 1;
  }, []);

  const requestAnswer = useCallback((question: string) => {
    const trimmed = question.trim();
    if (!trimmed) return;

    const id = crypto.randomUUID();
    const generation = chatGenerationRef.current;
    const controller = new AbortController();
    chatControllersRef.current.set(id, controller);

    setQaItems((current) => [
      ...current,
      {
        id,
        question: trimmed,
        answer: "",
        status: "loading",
      },
    ]);

    const run = async () => {
      if (chatGenerationRef.current !== generation) return;

      const previousResponseId = previousResponseIdRef.current || undefined;
      const resumeFileId = resumeFileIdRef.current || undefined;
      const direction = interviewDirectionRef.current;
      const systemPrompt = [
        "你是候选人的面试答题助手。写出候选人开口就能说的回答，语气自然，像真人在面试里说话，不要写成文章、提纲或 AI 腔。",
        "简洁，通常两三句：先说结论，必要时再补一个具体例子，说完就停。用「我」来讲，句子短。",
        "不要复述问题，不要分点、小标题或列表，也不要用「首先、其次、最后、综上所述」。少用套话和书面词，例如「赋能、闭环、深度、全面、显著提升」。",
        direction ? `面试方向：${direction}。` : "",
        resumeFileId
          ? "已通过文件提供候选人简历，请结合简历中的经历与技能作答。"
          : "",
      ]
        .filter(Boolean)
        .join("");

      try {
        const { content, responseId } = await chat(
          [
            { role: "system", content: systemPrompt },
            { role: "user", content: trimmed },
          ],
          {
            fileId: previousResponseId ? undefined : resumeFileId,
            model: DEFAULT_CHAT_MODEL,
            previousResponseId,
            signal: controller.signal,
            store: true,
            onDelta: (answer) => {
              if (chatGenerationRef.current !== generation) return;
              setQaItems((current) =>
                current.map((item) =>
                  item.id === id ? { ...item, answer } : item,
                ),
              );
            },
          },
        );
        if (chatGenerationRef.current !== generation) return;
        if (responseId) previousResponseIdRef.current = responseId;
        setQaItems((current) =>
          current.map((item) =>
            item.id === id
              ? { ...item, answer: content, status: "ready" }
              : item,
          ),
        );
      } catch (error: unknown) {
        if (
          chatGenerationRef.current !== generation ||
          isChatAbortError(error)
        ) {
          return;
        }
        previousResponseIdRef.current = "";
        const message = error instanceof Error ? error.message : "获取回答失败";
        setQaItems((current) =>
          current.map((item) =>
            item.id === id
              ? { ...item, status: "error", error: message }
              : item,
          ),
        );
      } finally {
        chatControllersRef.current.delete(id);
      }
    };

    // 串行请求，确保上一轮 completed 后才能传 previous_response_id。
    const next = answerChainRef.current.then(run, run);
    answerChainRef.current = next.then(
      () => undefined,
      () => undefined,
    );
  }, []);

  useEffect(() => {
    const transcription = new SystemAudioTranscription({
      onError: (message) => {
        setTranscriptionError(message);
        setIsStarting(false);
      },
      onResult: (text, isFinal) => {
        console.log("[transcription]", isFinal ? "final" : "interim", text);
        if (!isFinal) {
          setInterimTranscript(text);
          return;
        }

        if (lastFinalTranscriptRef.current !== text) {
          lastFinalTranscriptRef.current = text;
          setFinalTranscripts((current) => [...current, text]);
          requestAnswer(text);
        }
        setInterimTranscript("");
      },
    });
    transcriptionRef.current = transcription;

    return () => {
      transcription.stop();
      transcriptionRef.current = null;
      abortPendingChats();
    };
  }, [abortPendingChats, requestAnswer]);

  useEffect(() => {
    qaItemsRef.current = qaItems;
  }, [qaItems]);

  useEffect(() => {
    elapsedSecondsRef.current = elapsedSeconds;
  }, [elapsedSeconds]);

  useEffect(() => {
    if (!isStarted) return;
    const timer = window.setInterval(
      () => setElapsedSeconds((seconds) => seconds + 1),
      1000,
    );
    return () => window.clearInterval(timer);
  }, [isStarted]);

  useEffect(() => {
    if (!isStarted || debugSessionRef.current) return;
    const session = recordSessionRef.current;
    if (!session) return;
    recordSaverRef.current.schedule(
      buildInterviewRecord({
        session,
        durationSeconds: elapsedSeconds,
        endedAt: null,
        items: qaItems.map((item) => ({
          id: item.id,
          question: item.question,
          answer: item.answer,
          status: item.status,
          error: item.error,
        })),
      }),
    );
  }, [elapsedSeconds, isStarted, qaItems]);

  useEffect(() => {
    let active = true;
    void window.desktop
      .getSystemAudioCapabilities()
      .then(async (capabilities) => {
        if (!active) return;
        setAudioCapabilities(capabilities);
        setCapabilitiesLoaded(true);

        const kind = permissionKindForMode(capabilities.mode);
        if (kind) {
          const status = await window.desktop.getPermissionStatus(kind);
          if (active) setCapturePermission(status);
        } else if (capabilities.mode === "loopback") {
          setCapturePermission("granted");
        } else {
          setCapturePermission("restricted");
        }

        if (isMac) {
          const micStatus =
            await window.desktop.getPermissionStatus("microphone");
          if (active) setMicrophonePermission(micStatus);
        }
      });
    return () => {
      active = false;
    };
  }, [isMac]);

  useEffect(() => {
    const kind = permissionKindForMode(audioCapabilities.mode);
    if (!kind) return;

    const refresh = () => {
      void window.desktop.getPermissionStatus(kind).then(setCapturePermission);
    };
    window.addEventListener("focus", refresh);
    return () => window.removeEventListener("focus", refresh);
  }, [audioCapabilities.mode]);

  useEffect(() => {
    if (!isMac) return;

    const refresh = () => {
      void window.desktop
        .getPermissionStatus("microphone")
        .then(setMicrophonePermission);
    };
    window.addEventListener("focus", refresh);
    return () => window.removeEventListener("focus", refresh);
  }, [isMac]);

  const refreshCapturePermission = useCallback(async (kind: PermissionKind) => {
    const status = await window.desktop.getPermissionStatus(kind);
    setCapturePermission(status);
    return status;
  }, []);

  const refreshMicrophonePermission = useCallback(async () => {
    const status = await window.desktop.getPermissionStatus("microphone");
    setMicrophonePermission(status);
    return status;
  }, []);

  const authorizeSystemCapture = useCallback(async () => {
    const kind = permissionKindForMode(audioCapabilities.mode);
    if (!isMac || !kind || isAuthorizingSystemCapture) return;

    setIsAuthorizingSystemCapture(true);
    setTranscriptionError(null);
    try {
      const current = await refreshCapturePermission(kind);
      if (current === "granted") {
        return;
      }

      // 系统只会在「尚未询问」时弹窗，被拒绝后必须去系统设置里手动开启。
      if (current !== "not-determined" && current !== "unknown") {
        await window.desktop.openPermissionSettings(kind);
        return;
      }

      if (kind === "audio-capture") {
        const status = await window.desktop.requestPermission(kind);
        setCapturePermission(status);
        if (status !== "granted") {
          await window.desktop.openPermissionSettings(kind);
        }
        return;
      }

      const stream = await navigator.mediaDevices.getDisplayMedia({
        audio: true,
        video: true,
      });
      for (const track of stream.getTracks()) track.stop();
      if ((await refreshCapturePermission(kind)) !== "granted") {
        await window.desktop.openPermissionSettings(kind);
      }
    } catch (error) {
      await refreshCapturePermission(kind);
      setTranscriptionError(
        error instanceof Error ? error.message : "系统录制权限授权失败",
      );
    } finally {
      setIsAuthorizingSystemCapture(false);
    }
  }, [
    audioCapabilities.mode,
    isAuthorizingSystemCapture,
    isMac,
    refreshCapturePermission,
  ]);

  const authorizeMicrophone = useCallback(async () => {
    if (!isMac || isAuthorizingMicrophone) return;

    setIsAuthorizingMicrophone(true);
    setTranscriptionError(null);
    try {
      const current = await refreshMicrophonePermission();
      if (current === "granted") {
        return;
      }

      if (current !== "not-determined") {
        await window.desktop.openPermissionSettings("microphone");
        return;
      }

      setMicrophonePermission(
        await window.desktop.requestPermission("microphone"),
      );
    } catch (error) {
      await refreshMicrophonePermission();
      setTranscriptionError(
        error instanceof Error ? error.message : "麦克风权限授权失败",
      );
    } finally {
      setIsAuthorizingMicrophone(false);
    }
  }, [isAuthorizingMicrophone, isMac, refreshMicrophonePermission]);

  const resetInterviewSession = useCallback(
    (options?: { interviewDirection?: string; resumeFileId?: string }) => {
      debugSessionRef.current = false;
      setTranscriptionError(null);
      abortPendingChats();
      interviewDirectionRef.current = options?.interviewDirection?.trim() ?? "";
      resumeFileIdRef.current = options?.resumeFileId?.trim() ?? "";
      previousResponseIdRef.current = "";
      answerChainRef.current = Promise.resolve();
      lastFinalTranscriptRef.current = "";
      setFinalTranscripts([]);
      setQaItems([]);
      setInterimTranscript("");
      setElapsedSeconds(0);
      recordSaverRef.current.reset();
      recordSessionRef.current = null;
    },
    [abortPendingChats],
  );

  const startInterview = useCallback(
    async (options?: {
      interviewDirection?: string;
      resumeFileId?: string;
    }) => {
      const transcription = transcriptionRef.current;
      if (!transcription || isStarting || isStarted) return;
      if (await window.desktop.isMockInterviewOpen()) {
        setTranscriptionError("请先结束模拟面试");
        return;
      }

      setIsStarting(true);
      resetInterviewSession(options);
      try {
        await transcription.start(audioCapabilities.mode, captureSource, {
          interviewDirection: options?.interviewDirection,
        });
        recordSessionRef.current = beginInterviewSession(
          "assistant",
          options?.interviewDirection,
        );
        setIsStarted(true);
        try {
          await window.desktop.showOverlay();
        } catch (error) {
          console.error("无法打开面试悬浮窗", error);
        }
      } catch (error) {
        resumeFileIdRef.current = "";
        transcription.stop();
        recordSessionRef.current = null;
        setTranscriptionError(
          error instanceof Error
            ? error.message
            : captureSource === "microphone"
              ? "无法开始麦克风转写"
              : "无法开始系统音频转写",
        );
      } finally {
        setIsStarting(false);
      }
    },
    [
      audioCapabilities.mode,
      captureSource,
      isStarted,
      isStarting,
      resetInterviewSession,
    ],
  );

  const startInterviewDebug = useCallback(
    (options?: { interviewDirection?: string }) => {
      void (async () => {
        if (isStarted || isStarting) return;
        if (await window.desktop.isMockInterviewOpen()) {
          setTranscriptionError("请先结束模拟面试");
          return;
        }
        resetInterviewSession(options);
        debugSessionRef.current = true;
        setQaItems(DEBUG_QA_ITEMS);
        setIsStarted(true);
        window.desktop.publishOverlayState({
          elapsedSeconds: 0,
          interimTranscript: "",
          qaItems: DEBUG_QA_ITEMS,
          transcriptionError: null,
        });
        void window.desktop.showOverlay().catch((error: unknown) => {
          console.error("无法打开面试悬浮窗", error);
        });
      })();
    },
    [isStarted, isStarting, resetInterviewSession],
  );

  const stopInterview = useCallback(() => {
    debugSessionRef.current = false;
    transcriptionRef.current?.stop();
    abortPendingChats();
    setIsStarted(false);
    setInterimTranscript("");
    void window.desktop.hideOverlay().catch((error: unknown) => {
      console.error("无法关闭面试悬浮窗", error);
    });
    previousResponseIdRef.current = "";

    const session = recordSessionRef.current;
    if (session) {
      const endedAt = Date.now();
      const durationSeconds = Math.max(
        elapsedSecondsRef.current,
        Math.round((endedAt - session.startedAt) / 1000),
      );
      void recordSaverRef.current.finalize(
        buildInterviewRecord({
          session,
          durationSeconds,
          endedAt,
          items: qaItemsRef.current.map((item) => ({
            id: item.id,
            question: item.question,
            answer: item.answer,
            status: item.status,
            error: item.error,
          })),
        }),
      );
      recordSessionRef.current = null;
    }

    const fileId = resumeFileIdRef.current;
    resumeFileIdRef.current = "";
    if (!fileId) return;
    void deleteResumeFile(fileId).catch((error: unknown) => {
      console.error("删除简历文件失败", error);
    });
  }, [abortPendingChats]);

  useEffect(() => {
    if (!isStarted || debugSessionRef.current) return;

    let lastAt = Date.now();
    let stoppingForQuota = false;

    async function flush() {
      const now = Date.now();
      const seconds = Math.round((now - lastAt) / 1000);
      lastAt = now;
      if (seconds < 1) return;
      try {
        const result = await sendUsageHeartbeat(Math.min(seconds, 90));
        setRemainingSeconds(result.remaining_seconds);
        if (result.remaining_seconds <= 0 && !stoppingForQuota) {
          stoppingForQuota = true;
          setTranscriptionError("面试时长已用完，请充值后继续");
          stopInterview();
        }
      } catch (error) {
        console.error("同步面试时长失败", error);
      }
    }

    const timer = window.setInterval(() => {
      void flush();
    }, 30_000);

    return () => {
      window.clearInterval(timer);
      void flush();
    };
  }, [isStarted, setRemainingSeconds, stopInterview]);

  useEffect(() => {
    return window.desktop.onOverlayStop(() => {
      stopInterview();
    });
  }, [stopInterview]);

  useEffect(() => {
    if (!isStarted) return;
    window.desktop.publishOverlayState({
      elapsedSeconds,
      interimTranscript,
      qaItems,
      transcriptionError,
    });
  }, [
    elapsedSeconds,
    interimTranscript,
    isStarted,
    qaItems,
    transcriptionError,
  ]);

  const systemAudioPermissionsGranted =
    audioCapabilities.mode !== "unsupported" &&
    (audioCapabilities.mode === "loopback" || capturePermission === "granted");

  const microphonePermissionsGranted =
    !isMac || microphonePermission === "granted";

  const allPermissionsGranted =
    capabilitiesLoaded &&
    (captureSource === "microphone"
      ? microphonePermissionsGranted
      : systemAudioPermissionsGranted);

  const value = useMemo<InterviewContextValue>(
    () => ({
      allPermissionsGranted,
      audioCapabilities,
      capabilitiesLoaded,
      capturePermission,
      captureSource,
      elapsedSeconds,
      finalTranscripts,
      interimTranscript,
      isAuthorizingMicrophone,
      isAuthorizingSystemCapture,
      isLegacyMacCapture: audioCapabilities.mode === "screen-capture",
      isMac,
      isMacAudioOnly: audioCapabilities.mode === "core-audio",
      isStarted,
      isStarting,
      isUnsupported: audioCapabilities.mode === "unsupported",
      microphonePermission,
      microphonePermissionsGranted,
      needsMicrophoneSettings:
        microphonePermission === "denied" ||
        microphonePermission === "restricted",
      needsSystemSettings:
        capturePermission === "denied" || capturePermission === "restricted",
      qaItems,
      systemAudioPermissionsGranted,
      transcriptionError,
      authorizeMicrophone,
      authorizeSystemCapture,
      setCaptureSource,
      startInterview,
      startInterviewDebug,
      stopInterview,
    }),
    [
      allPermissionsGranted,
      audioCapabilities,
      authorizeMicrophone,
      authorizeSystemCapture,
      capabilitiesLoaded,
      capturePermission,
      captureSource,
      elapsedSeconds,
      finalTranscripts,
      interimTranscript,
      isAuthorizingMicrophone,
      isAuthorizingSystemCapture,
      isMac,
      isStarted,
      isStarting,
      microphonePermission,
      microphonePermissionsGranted,
      qaItems,
      startInterview,
      startInterviewDebug,
      stopInterview,
      systemAudioPermissionsGranted,
      transcriptionError,
    ],
  );

  return (
    <InterviewContext.Provider value={value}>
      {children}
    </InterviewContext.Provider>
  );
}

// Context consumers live next to the provider by design.
// eslint-disable-next-line react-refresh/only-export-components
export function useInterview() {
  const context = useContext(InterviewContext);
  if (!context) {
    throw new Error("useInterview must be used within InterviewProvider");
  }
  return context;
}
