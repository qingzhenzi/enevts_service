<script setup lang="ts">
import { DEFAULT_TERMINAL_BRAND } from '~~/shared/terminal'
import {
  FaceClientError,
  clearFaceClientStorage,
  deviceRequest,
  loadFaceClientConfig,
  recordFaceCheckin,
  registerFaceClient,
  requestFaceChallenge,
  requestFaceEnrollChallenge,
  saveFaceClientConfig,
  submitFaceEnrollment,
  submitFaceRecognition,
  type FaceClientConfig,
  type FaceClientDirection,
  type FaceClientMode,
} from '~/utils/face-client'

definePageMeta({ layout: false })
useHead({ title: '刷脸打卡终端 · Enevts' })

type ModelState = 'idle' | 'loading' | 'ready' | 'error'
type ResultTone = 'busy' | 'success' | 'error' | 'info'

interface TerminalResult {
  tone: ResultTone
  title: string
  message: string
  personName?: string
  personUid?: string
  traceId?: string
}

const booted = ref(false)
const config = ref<FaceClientConfig | null>(null)
const settingsOpen = ref(false)
const formError = ref('')
const saving = ref(false)
const cameraReady = ref(false)
const cameraError = ref('')
const cameraList = ref<Array<{ deviceId: string, label: string }>>([])
// 初始即 loading：加载遮罩从第一帧就出现，不必等启动流程走完才后弹出。
const modelState = ref<ModelState>('loading')
const modelError = ref('')
const autoEnabled = ref(true)
const busy = ref(false)
// 结果面板（错误/成功）顶边的一条细倒计时条：随面板展示时长缩短并随面板一起消失，key 变化时重启动画。
const resultCountKey = ref(0)
const resultDurationMs = ref(6000)
const credentialsInvalid = ref(false)
const faceDetected = ref(false)
const sleeping = ref(false)
const screenOff = ref(false)
const result = ref<TerminalResult | null>(null)
const toast = ref<{ title: string, message: string } | null>(null)
const clockNow = ref(Date.now())
const videoEl = ref<HTMLVideoElement | null>(null)
const enrollmentOpen = ref(false)
const enrollmentCode = ref('')
const enrollmentError = ref('')
const enrollCodeInput = ref<HTMLInputElement | null>(null)
// 管理员后台「临时人脸页」签发的登记码经 sessionStorage/?enrollCode= 带入，消费一次即删。
const route = useRoute()
const PENDING_ENROLL_CODE_KEY = 'enevts.pendingEnrollCode'
// 后台「临时终端」按钮签发的临时凭据经 sessionStorage 带入，自动注册并在到期时自动退出；
// 到期信息只存过期时间与设备标识（不存密钥），供本页和其他后台页面显示可用时间。
const TEMP_TERMINAL_KEY = 'enevts.pendingTempTerminal'
const TEMP_TERMINAL_PENDING_KEY = 'enevts.pendingTempTerminal:pending'
const TEMP_TERMINAL_INFO_KEY = 'enevts.temp-terminal.v1'
const tempExpiresAt = ref(0)
const autoFilledEnrollCode = ref(false)
let pendingEnrollCodeConsumed = false
let pendingAutoEnrollStart = false

const SHORTCUT_COUNT = 5
const SHORTCUT_WINDOW_MS = 3000
const SLEEP_AFTER_MS = 30_000
const SCREEN_OFF_AFTER_MS = 180_000
const RESULT_AUTO_CLEAR_MS = 2500
const RECOGNITION_FORCE_RESET_MS = 10_000
const CONFIG_POLL_INTERVAL_MS = 5_000
const MOTION_PIXEL_DELTA = 20
const MOTION_CHANGED_RATIO = 0.08
const MODEL_RELOAD_STORAGE_KEY = 'enevts.face-model-reload-at'
const MODEL_RELOAD_MIN_INTERVAL_MS = 60_000
const shortcutPresses = { s: [] as number[], l: [] as number[] }

const form = reactive({
  deviceToken: '',
  hmacSecret: '',
  mode: 'identify' as FaceClientMode,
  personUid: '',
  direction: 'in' as FaceClientDirection,
  cameraId: '',
})

let mediaStream: MediaStream | null = null
let openingCamera = false
let cameraRecoveryTimer: ReturnType<typeof setTimeout> | null = null
let cameraRecoveryAttempts = 0
let cameraWatchdogTimer: ReturnType<typeof setInterval> | null = null
let lastVideoTime = -1
let lastVideoProgressAt = 0
let lastFaceSeenAt = Date.now()
let lastMotionAt = Date.now()
let motionCanvas: HTMLCanvasElement | null = null
let motionContext: CanvasRenderingContext2D | null = null
let motionPrevious: Uint8Array | null = null
let motionTimer: ReturnType<typeof setInterval> | null = null
let forcedRearmAt = 0
let modelRecoveryTimer: ReturnType<typeof setTimeout> | null = null
let modelRecoveryAttempts = 0
let captureCanvas: HTMLCanvasElement | null = null
let landmarker: any = null
let modelLoading: Promise<void> | null = null
let rafId = 0
let lastDetectAt = 0
let lastLandmarkerTs = 0
let disarmedSince = 0
let lastFaceYaw: number | null = null
// 最近一次检测的质量评估：complete 仅当人脸关键点全部在画面内、尺寸正常且正脸时为真。
// 半张脸出镜（如下巴/额头被画面边缘裁切）即使偏航接近正脸也判为不完整，不触发、不上传。
let lastFaceQuality = { complete: false, yaw: null as number | null, area: 0, updatedAt: 0 }
let stableFrames = 0
let armed = true
let noFaceSince = 0
let scanCooldownUntil = 0
let resultTimer: ReturnType<typeof setTimeout> | null = null
// 结果自增序号：定时器到期时用序号判等失效旧面板。不能用 result.value === next 判等——
// ref 会把对象包成 reactive 代理，代理与原对象不相等，定时器永远清不掉面板（条走完面板还在）。
let resultSeq = 0
let toastTimer: ReturnType<typeof setTimeout> | null = null
let clockTimer: ReturnType<typeof setInterval> | null = null
let heartbeatTimer: ReturnType<typeof setInterval> | null = null
let configPollTimer: ReturnType<typeof setInterval> | null = null
let configPollInFlight = false
let autoBeforeSettings = true
let autoBeforeEnrollment = true

const displayLabel = computed(() => (
  config.value?.deviceName
  || config.value?.devicePublicId
  || config.value?.label
  || '刷脸打卡终端'
))

const clockText = computed(() => new Intl.DateTimeFormat('zh-CN', {
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false,
  timeZone: 'Asia/Shanghai',
}).format(clockNow.value))

const dateText = computed(() => new Intl.DateTimeFormat('zh-CN', {
  month: '2-digit',
  day: '2-digit',
  weekday: 'short',
  timeZone: 'Asia/Shanghai',
}).format(clockNow.value))

const modeLabel = computed(() => config.value?.mode === 'verify' ? '1:1' : '1:N')

const tempExpiresText = computed(() => tempExpiresAt.value
  ? new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'Asia/Shanghai' }).format(tempExpiresAt.value)
  : '')
const tempRemainingMinutes = computed(() => tempExpiresAt.value
  ? Math.max(0, Math.ceil((tempExpiresAt.value - clockNow.value) / 60_000))
  : 0)

const modeParameters = computed(() => {
  const meta = config.value?.meta ?? {}
  const security = typeof meta.securityLevel === 'string' ? meta.securityLevel : 'L1'
  const frame = typeof meta.frameMode === 'string' ? meta.frameMode : 'off'
  return `${security} · ${frame}`
})

const brandMark = computed(() => {
  const value = config.value?.brandMark
  return typeof value === 'string' && value.trim() ? value.trim() : DEFAULT_TERMINAL_BRAND
})

const setupTitle = computed(() => config.value ? '刷脸终端设置' : '注册刷脸终端')

const setupDescription = computed(() => config.value
  ? '修改仅影响当前浏览器；显示名称和重复打卡规则由服务端设置'
  : '把当前浏览器注册为刷脸终端；凭据仅保存在本机浏览器，不同浏览器可以分别注册不同的终端')

function sleep(ms: number) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function friendlyMediaError(error: any) {
  const map: Record<string, string> = {
    NotAllowedError: '摄像头权限被拒绝，请在浏览器中允许摄像头访问',
    PermissionDeniedError: '摄像头权限被拒绝，请在浏览器中允许摄像头访问',
    NotFoundError: '没有找到摄像头',
    NotReadableError: '摄像头被占用或不可读',
    OverconstrainedError: '摄像头不支持所请求的参数',
    AbortError: '摄像头采集被取消',
    SecurityError: '当前页面安全策略不允许使用摄像头',
  }
  return map[error?.name] ?? error?.message ?? '摄像头不可用'
}

function errorMessage(error: unknown) {
  if (error instanceof FaceClientError) return error.message
  return (error as Error)?.message || '操作失败'
}

function errorTraceId(error: unknown) {
  return error instanceof FaceClientError ? error.traceId : undefined
}

function errorMessageWithTrace(error: unknown) {
  const message = errorMessage(error)
  const traceId = errorTraceId(error)
  return traceId ? `${message}（traceId: ${traceId}）` : message
}

let audioContext: AudioContext | null = null
const soundLocked = ref(false)

function syncSoundState() {
  soundLocked.value = Boolean(audioContext && audioContext.state === 'suspended')
}

function getAudioContext() {
  if (typeof window === 'undefined') return null
  if (!audioContext) {
    const Ctor = window.AudioContext || (window as any).webkitAudioContext
    if (!Ctor) return null
    audioContext = new Ctor()
    audioContext.onstatechange = syncSoundState
  }
  return audioContext
}

function ensureAudioContext() {
  const context = getAudioContext()
  syncSoundState()
  return context
}

function resumeAudioContext() {
  const context = getAudioContext()
  if (!context) return
  if (context.state === 'suspended') {
    void context.resume().then(syncSoundState).catch(() => {})
    return
  }
  syncSoundState()
}

function unlockAudio() {
  resumeAudioContext()
  wakeScreen()
}

function playTones(tones: Array<{ freq: number, duration: number, delay: number }>) {
  const context = getAudioContext()
  if (!context) return
  syncSoundState()
  // 等待桌面/浏览器手势解锁时只提示，不排队旧提示音，避免用户很久以后点击才突然播放。
  if (context.state !== 'running') return
  const start = context.currentTime + 0.02
  for (const tone of tones) {
    const from = start + tone.delay
    const to = from + tone.duration
    const oscillator = context.createOscillator()
    const gain = context.createGain()
    oscillator.type = 'sine'
    oscillator.frequency.setValueAtTime(tone.freq, from)
    gain.gain.setValueAtTime(0.0001, from)
    gain.gain.exponentialRampToValueAtTime(0.32, from + 0.02)
    gain.gain.exponentialRampToValueAtTime(0.0001, to)
    oscillator.connect(gain)
    gain.connect(context.destination)
    oscillator.start(from)
    oscillator.stop(to + 0.02)
  }
}

function playSuccessSound() {
  // 叮咚：高音到低音
  playTones([
    { freq: 880, delay: 0, duration: 0.18 },
    { freq: 660, delay: 0.18, duration: 0.28 },
  ])
}

function playFailureSound() {
  // 咚咚：两次低频
  playTones([
    { freq: 196, delay: 0, duration: 0.18 },
    { freq: 196, delay: 0.25, duration: 0.22 },
  ])
}

function showResult(next: TerminalResult | null, durationMs?: number) {
  if (toastTimer) {
    clearTimeout(toastTimer)
    toastTimer = null
  }
  toast.value = null
  if (resultTimer) {
    clearTimeout(resultTimer)
    resultTimer = null
  }
  result.value = next
  const seq = ++resultSeq
  if (next && next.tone !== 'busy') {
    resultDurationMs.value = durationMs ?? 6000
    resultCountKey.value++
    resultTimer = setTimeout(() => {
      if (seq !== resultSeq) return
      result.value = null
      // 进度条走完、面板关闭即重新武装（所有结果类型一致）：下一轮检测到完整人脸即可继续触发，
      // 不必等强制重置时间到点、更不必人离开镜头。各路径设置的 forcedRearmAt 仅作面板被提前关闭时的兜底。
      armed = true
      forcedRearmAt = 0
      scanCooldownUntil = 0
    }, durationMs ?? 6000)
  }
}

function showToast(title: string, message: string, durationMs = 4000) {
  if (resultTimer) {
    clearTimeout(resultTimer)
    resultTimer = null
  }
  result.value = null
  if (toastTimer) {
    clearTimeout(toastTimer)
    toastTimer = null
  }
  const next = { title, message }
  toast.value = next
  toastTimer = setTimeout(() => {
    if (toast.value === next) toast.value = null
  }, durationMs)
}

function wakeScreen() {
  sleeping.value = false
  screenOff.value = false
  lastMotionAt = Date.now()
}

function checkIdleState() {
  if (!config.value) return
  const now = Date.now()
  if (settingsOpen.value || enrollmentOpen.value || busy.value) {
    lastFaceSeenAt = now
    lastMotionAt = now
    return
  }
  if (!cameraReady.value || modelState.value !== 'ready') {
    lastFaceSeenAt = now
    lastMotionAt = now
    return
  }
  if (faceDetected.value) {
    lastFaceSeenAt = Date.now()
    wakeScreen()
    return
  }
  const faceIdleFor = now - lastFaceSeenAt
  const motionIdleFor = now - lastMotionAt
  if (result.value && result.value.tone !== 'busy' && faceIdleFor > RESULT_AUTO_CLEAR_MS) {
    showResult(null)
  }
  if (motionIdleFor > SCREEN_OFF_AFTER_MS) {
    sleeping.value = false
    screenOff.value = true
  } else if (motionIdleFor > SLEEP_AFTER_MS) {
    sleeping.value = true
    screenOff.value = false
  }
}

function sampleMotion() {
  if (!config.value || !cameraReady.value || document.visibilityState !== 'visible') {
    motionPrevious = null
    return
  }
  const video = videoEl.value
  if (!video || video.readyState < 2 || !video.videoWidth) {
    motionPrevious = null
    return
  }
  if (!motionCanvas) {
    motionCanvas = document.createElement('canvas')
    motionCanvas.width = 40
    motionCanvas.height = 24
    motionContext = motionCanvas.getContext('2d', { willReadFrequently: true })
  }
  if (!motionContext) return
  motionContext.drawImage(video, 0, 0, motionCanvas.width, motionCanvas.height)
  const { data } = motionContext.getImageData(0, 0, motionCanvas.width, motionCanvas.height)
  const current = new Uint8Array(motionCanvas.width * motionCanvas.height)
  for (let i = 0, j = 0; i < current.length; i += 1, j += 4) {
    current[i] = Math.round(data[j]! * 0.299 + data[j + 1]! * 0.587 + data[j + 2]! * 0.114)
  }
  const previous = motionPrevious
  motionPrevious = current
  if (!previous || previous.length !== current.length) return
  let changed = 0
  for (let i = 0; i < current.length; i += 1) {
    if (Math.abs(current[i]! - previous[i]!) > MOTION_PIXEL_DELTA) changed += 1
  }
  if (changed / current.length >= MOTION_CHANGED_RATIO) {
    wakeScreen()
  }
}

async function refreshCameras() {
  if (!navigator.mediaDevices?.enumerateDevices) return
  try {
    const devices = await navigator.mediaDevices.enumerateDevices()
    cameraList.value = devices
      .filter(device => device.kind === 'videoinput')
      .map((device, index) => ({
        deviceId: device.deviceId,
        label: device.label || `摄像头 ${index + 1}`,
      }))
  } catch {
    // 设备枚举失败不影响当前摄像头使用。
  }
}

function stopCamera() {
  if (cameraRecoveryTimer) {
    clearTimeout(cameraRecoveryTimer)
    cameraRecoveryTimer = null
  }
  const stream = mediaStream
  mediaStream = null
  if (stream) {
    for (const track of stream.getTracks()) {
      try { track.stop() } catch { /* ignore */ }
    }
  }
  if (videoEl.value) videoEl.value.srcObject = null
  cameraReady.value = false
  faceDetected.value = false
  lastFaceQuality = { complete: false, yaw: null, area: 0, updatedAt: 0 }
  stableFrames = 0
  motionPrevious = null
  lastVideoTime = -1
  lastVideoProgressAt = 0
}

function scheduleCameraRecovery(delayMs?: number) {
  if (!config.value || cameraRecoveryTimer) return
  const delay = delayMs ?? Math.min(
    15_000,
    800 * 2 ** Math.min(Math.max(cameraRecoveryAttempts - 1, 0), 4),
  )
  cameraRecoveryTimer = setTimeout(() => {
    cameraRecoveryTimer = null
    if (!config.value) return
    void openCamera()
  }, delay)
}

function handleCameraInterrupted(message = '摄像头连接中断，正在重新连接…') {
  if (!config.value) return
  wakeScreen()
  stopCamera()
  cameraError.value = message
  scheduleCameraRecovery(600)
}

async function openCamera(): Promise<boolean> {
  if (openingCamera) return cameraReady.value
  openingCamera = true
  const hadProblem = Boolean(cameraError.value) || cameraRecoveryAttempts > 0
  try {
    cameraError.value = ''
    if (!navigator.mediaDevices?.getUserMedia) {
      cameraError.value = '当前浏览器不支持摄像头，请使用 HTTPS 或 localhost 访问'
      cameraRecoveryAttempts += 1
      wakeScreen()
      scheduleCameraRecovery()
      return false
    }

    stopCamera()
    const savedCameraId = config.value?.cameraId || ''
    const baseVideo: MediaTrackConstraints = {
      width: { ideal: 1280 },
      height: { ideal: 720 },
    }
    const start = async (video: MediaTrackConstraints) => {
      const stream = await navigator.mediaDevices.getUserMedia({ video, audio: false })
      const videoNode = videoEl.value
      if (!videoNode) {
        for (const track of stream.getTracks()) track.stop()
        throw new Error('视频元素未就绪')
      }
      mediaStream = stream
      videoNode.srcObject = stream
      try { await videoNode.play() } catch { /* 浏览器可能等待用户手势 */ }
      const track = stream.getVideoTracks()[0]
      track?.addEventListener('ended', () => {
        if (mediaStream !== stream) return
        handleCameraInterrupted('摄像头连接中断，正在重新连接…')
      })
      cameraReady.value = true
      armed = true
      stableFrames = 0
      noFaceSince = 0
      scanCooldownUntil = 0
      lastVideoTime = -1
      lastVideoProgressAt = Date.now()
    }

    try {
      await start(savedCameraId ? { ...baseVideo, deviceId: { exact: savedCameraId } } : baseVideo)
    } catch (error) {
      if (savedCameraId) {
        try {
          await start(baseVideo)
          if (config.value) {
            config.value = { ...config.value, cameraId: '' }
            form.cameraId = ''
            saveFaceClientConfig(config.value)
          }
        } catch (retryError) {
          cameraError.value = friendlyMediaError(retryError)
          cameraReady.value = false
          cameraRecoveryAttempts += 1
          wakeScreen()
          scheduleCameraRecovery()
          return false
        }
      } else {
        cameraError.value = friendlyMediaError(error)
        cameraReady.value = false
        cameraRecoveryAttempts += 1
        wakeScreen()
        scheduleCameraRecovery()
        return false
      }
    }

    await refreshCameras()
    cameraRecoveryAttempts = 0
    cameraError.value = ''
    if (hadProblem) {
      showToast(
        '摄像头已重新连接',
        modelState.value === 'ready' ? '自动识别已继续' : '正在恢复人脸检测',
      )
    }
    return true
  } finally {
    openingCamera = false
  }
}

function cameraWatchdog() {
  if (!config.value || document.visibilityState !== 'visible' || openingCamera) return
  if (!mediaStream) {
    if (!cameraRecoveryTimer) scheduleCameraRecovery()
    return
  }
  const tracks = mediaStream.getVideoTracks()
  if (!tracks.length || tracks.every(track => track.readyState === 'ended')) {
    handleCameraInterrupted('摄像头连接中断，正在重新连接…')
    return
  }
  const video = videoEl.value
  if (!video) return
  if (video.paused) {
    void video.play().catch(() => {})
  }
  if (video.readyState >= 2 && video.videoWidth > 0) {
    if (video.currentTime === lastVideoTime) {
      if (lastVideoProgressAt && Date.now() - lastVideoProgressAt > 6000) {
        handleCameraInterrupted('摄像头画面已停止，正在重新连接…')
      }
    } else {
      lastVideoTime = video.currentTime
      lastVideoProgressAt = Date.now()
    }
  }
}

function handleVisibilityChange() {
  if (!config.value || document.visibilityState !== 'visible') return
  void refreshTerminalConfig()
  if (!mediaStream || !cameraReady.value) {
    if (!cameraRecoveryTimer) scheduleCameraRecovery(300)
    return
  }
  if (videoEl.value?.paused) {
    void videoEl.value.play().catch(() => {})
  }
}

function handleDeviceChange() {
  if (!config.value) return
  void refreshCameras()
  if (!cameraReady.value && !cameraRecoveryTimer) {
    scheduleCameraRecovery(500)
  }
}

async function ensureFaceModel() {
  if (landmarker) {
    modelState.value = 'ready'
    return
  }
  if (modelLoading) {
    await modelLoading
    return
  }

  const hadProblem = modelState.value === 'error' || modelRecoveryAttempts > 0
  modelState.value = 'loading'
  modelError.value = ''
  modelLoading = (async () => {
    try {
      const url = '/face-client/vendor/mediapipe/vision_bundle.mjs'
      const mediapipe: any = await import(/* @vite-ignore */ url)
      const fileset = await mediapipe.FilesetResolver.forVisionTasks('/face-client/vendor/mediapipe/wasm')
      landmarker = await mediapipe.FaceLandmarker.createFromOptions(fileset, {
        baseOptions: {
          modelAssetPath: '/face-client/models/face_landmarker.task',
          delegate: 'CPU',
        },
        runningMode: 'VIDEO',
        numFaces: 1,
      })
      modelState.value = 'ready'
      if (modelRecoveryTimer) {
        clearTimeout(modelRecoveryTimer)
        modelRecoveryTimer = null
      }
      modelRecoveryAttempts = 0
      try { sessionStorage.removeItem(MODEL_RELOAD_STORAGE_KEY) } catch { /* ignore */ }
      if (hadProblem) {
        showToast('人脸检测已恢复', '自动识别已继续')
      }
    } catch (error) {
      modelState.value = 'error'
      modelError.value = error instanceof Error ? error.message : String(error)
      wakeScreen()
      console.warn('[face-terminal] 人脸检测模型加载失败，自动识别将不可用', error)
      scheduleModelRecovery()
    } finally {
      modelLoading = null
    }
  })()
  await modelLoading
}

function scheduleModelRecovery() {
  if (!config.value || modelRecoveryTimer) return
  modelRecoveryAttempts += 1
  const retryDelays = [3000, 8000]
  if (modelRecoveryAttempts <= retryDelays.length) {
    modelRecoveryTimer = setTimeout(() => {
      modelRecoveryTimer = null
      if (!config.value) return
      void ensureFaceModel()
    }, retryDelays[modelRecoveryAttempts - 1])
    return
  }

  let lastReload = 0
  try {
    lastReload = Number(sessionStorage.getItem(MODEL_RELOAD_STORAGE_KEY) || 0)
  } catch { /* ignore */ }
  if (Date.now() - lastReload < MODEL_RELOAD_MIN_INTERVAL_MS) {
    modelRecoveryTimer = setTimeout(() => {
      modelRecoveryTimer = null
      if (!config.value) return
      void ensureFaceModel()
    }, 30_000)
    return
  }

  try {
    sessionStorage.setItem(MODEL_RELOAD_STORAGE_KEY, String(Date.now()))
  } catch { /* ignore */ }
  modelRecoveryTimer = setTimeout(() => {
    modelRecoveryTimer = null
    if (!config.value) return
    window.location.reload()
  }, 3000)
}

function yawOfFace(points: any[] | undefined) {
  if (!points?.length) return null
  const left = points[33]
  const right = points[263]
  const nose = points[1]
  if (!left || !right || !nose) return 0
  const span = Math.max(0.001, Math.abs(right.x - left.x))
  return ((nose.x - (left.x + right.x) / 2) / span) * 90
}

function evaluateFaceDetection(result: any) {
  const empty = { complete: false, yaw: null as number | null, area: 0 }
  const faces = result?.faceLandmarks
  if (!Array.isArray(faces) || !faces.length) return empty
  let best: any[] | null = null
  let bestBox: { minX: number, minY: number, maxX: number, maxY: number } | null = null
  let bestArea = 0
  for (const points of faces) {
    let minX = 1
    let minY = 1
    let maxX = 0
    let maxY = 0
    for (const point of points) {
      minX = Math.min(minX, point.x)
      maxX = Math.max(maxX, point.x)
      minY = Math.min(minY, point.y)
      maxY = Math.max(maxY, point.y)
    }
    const area = (maxX - minX) * (maxY - minY)
    if (!best || area > bestArea) {
      best = points
      bestArea = area
      bestBox = { minX, minY, maxX, maxY }
    }
  }
  if (!best || !bestBox) return empty
  const yaw = yawOfFace(best)
  const width = bestBox.maxX - bestBox.minX
  const height = bestBox.maxY - bestBox.minY
  // 完整人脸：关键点包围盒不触画面边缘（出镜被裁切的半张脸包围盒会顶到边缘或超出 [0,1]）、
  // 面积占比正常（排除过远小脸与贴镜超大局部脸）、且正脸（|yaw| ≤ 28°）。
  const insideFrame = bestBox.minX >= 0.015 && bestBox.minY >= 0.015 && bestBox.maxX <= 0.985 && bestBox.maxY <= 0.985
  const sizeOk = width >= 0.1 && width <= 0.92 && height >= 0.12 && height <= 0.96
  const frontal = yaw !== null && Math.abs(yaw) <= 28
  return { complete: insideFrame && sizeOk && frontal, yaw, area: bestArea }
}

// 当前是否有一张完整正脸（质量评估未过期才算数，检测暂停时不能拿旧结果触发/拍照）。
function hasCompleteFaceNow() {
  return lastFaceQuality.complete && Date.now() - lastFaceQuality.updatedAt <= 450
}

function detectionLoop(timestamp: number) {
  rafId = requestAnimationFrame(detectionLoop)
  const video = videoEl.value
  if (
    !config.value
    || !landmarker
    || !video
    || video.readyState < 2
    || !video.videoWidth
    || settingsOpen.value
    || enrollmentOpen.value
    || document.visibilityState !== 'visible'
  ) {
    stableFrames = 0
    faceDetected.value = false
    lastFaceYaw = null
    lastFaceQuality = { complete: false, yaw: null, area: 0, updatedAt: 0 }
    return
  }
  if (timestamp - lastDetectAt < 120) return
  lastDetectAt = timestamp

  let yaw: number | null = null
  try {
    // MediaPipe 要求时间戳严格递增；页面挂起恢复后 RAF 时间戳可能回退，强制单调防止持续抛错。
    const ts = Math.max(Math.round(timestamp), lastLandmarkerTs + 1)
    lastLandmarkerTs = ts
    const detection = landmarker.detectForVideo(video, ts)
    const quality = evaluateFaceDetection(detection)
    yaw = quality.yaw
    lastFaceQuality = { ...quality, updatedAt: Date.now() }
  } catch {
    // 检测偶发异常不能让状态机停摆：本帧按未检出处理，继续走下面的重新武装逻辑。
    lastFaceQuality = { complete: false, yaw: null, area: 0, updatedAt: Date.now() }
  }
  const detected = yaw !== null
  faceDetected.value = detected
  lastFaceYaw = yaw
  if (detected) {
    lastFaceSeenAt = Date.now()
    wakeScreen()
  }
  if (armed) disarmedSince = 0
  else if (!disarmedSince) disarmedSince = Date.now()

  if (!autoEnabled.value) {
    stableFrames = 0
    return
  }
  if (busy.value) {
    noFaceSince = detected ? 0 : (noFaceSince || timestamp)
    return
  }

  if (!armed) {
    // 看门狗：任何路径遗漏重新武装（如成功/重复后人一直站在镜头前、脸无间断切换）
    // 超过 15 秒都强制恢复检测，避免页面永久卡住不再识别下一轮。
    if (disarmedSince && Date.now() - disarmedSince >= 15000) {
      armed = true
      forcedRearmAt = 0
      noFaceSince = 0
      stableFrames = 0
      scanCooldownUntil = 0
      disarmedSince = 0
      return
    }
    if (forcedRearmAt) {
      if (Date.now() < forcedRearmAt) return
      armed = true
      forcedRearmAt = 0
      noFaceSince = 0
      stableFrames = 0
      scanCooldownUntil = 0
      if (result.value && result.value.tone !== 'busy') showResult(null)
      return
    }
    if (!detected) {
      if (!noFaceSince) noFaceSince = timestamp
      if (timestamp - noFaceSince >= 700) {
        armed = true
        forcedRearmAt = 0
        noFaceSince = 0
      }
    } else {
      noFaceSince = 0
    }
    return
  }

  if (Date.now() < scanCooldownUntil) return
  // 触发门槛是「完整正脸」而非仅检出人脸：半张脸入镜（被画面边缘裁切）不计数，
  // 连续 3 次完整正脸检测才开始采集，从源头避免上传不完整人脸。
  if (!hasCompleteFaceNow()) {
    stableFrames = 0
    return
  }

  stableFrames += 1
  if (stableFrames >= 3) {
    stableFrames = 0
    armed = false
    // 任何识别流程只要没正常成功/重复，都必须在 10 秒内重新武装。
    forcedRearmAt = Date.now() + RECOGNITION_FORCE_RESET_MS
    noFaceSince = 0
    void runFaceRecognition()
  }
}

function startDetectionLoop() {
  if (rafId) return
  rafId = requestAnimationFrame(detectionLoop)
}

function captureFrame() {
  const video = videoEl.value
  if (!video || !video.videoWidth || !video.videoHeight) return null
  if (!captureCanvas) captureCanvas = document.createElement('canvas')
  const scale = Math.min(1, 720 / Math.max(video.videoWidth, video.videoHeight))
  const width = Math.max(1, Math.round(video.videoWidth * scale))
  const height = Math.max(1, Math.round(video.videoHeight * scale))
  if (captureCanvas.width !== width || captureCanvas.height !== height) {
    captureCanvas.width = width
    captureCanvas.height = height
  }
  const context = captureCanvas.getContext('2d')
  if (!context) return null
  context.drawImage(video, 0, 0, width, height)
  return captureCanvas.toDataURL('image/jpeg', 0.78)
}

async function captureBurst(count: number) {
  // 只采集完整正脸帧：逐帧采样，仅当画面里有完整入镜的正脸时才定格拍照，并按
  // 「脸面积大、偏航小」打分留最优的几张。采样窗口（约 2.5 秒）内始终没有完整人脸
  // 就返回空数组由调用方本地中止——绝不拿不完整人脸凑数上传。
  const collected: Array<{ frame: string, score: number }> = []
  const deadline = Date.now() + 2500
  let attempt = 0
  while (collected.length < count && Date.now() < deadline) {
    if (attempt > 0) await sleep(110)
    attempt += 1
    if (!hasCompleteFaceNow()) continue
    const frame = captureFrame()
    if (!frame) continue
    const score = lastFaceQuality.area * (1 - Math.abs(lastFaceQuality.yaw ?? 0) / 90)
    collected.push({ frame, score })
  }
  collected.sort((a, b) => b.score - a.score)
  return collected.map(item => item.frame)
}

async function runFaceRecognition() {
  const current = config.value
  if (!current || busy.value || settingsOpen.value) return
  if (!cameraReady.value) {
    showResult({ tone: 'error', title: '摄像头未就绪', message: cameraError.value || '请先允许摄像头访问' }, 4000)
    return
  }

  busy.value = true
  showResult({ tone: 'busy', title: '正在识别…', message: '请保持正对摄像头', personName: undefined })
  try {
    const challenge = await requestFaceChallenge(current)
    const frameCount = challenge.frameMode === 'off'
      ? 1
      : Math.min(12, Math.max(2, challenge.minFrames))
    const frames = await captureBurst(frameCount)
    if (!frames.length) {
      // 没拍到完整人脸就本地中止：不把半张脸传上去等服务端判质量不合格。
      playFailureSound()
      showResult({
        tone: 'error',
        title: '未拍摄到完整人脸',
        message: '本次没有拍到完整人脸，已取消上传。请正对镜头，让整张脸完整进入画面后重试',
      })
      forcedRearmAt = Date.now() + RECOGNITION_FORCE_RESET_MS
      scanCooldownUntil = Date.now() + 3000
      return
    }
    const recognition = await submitFaceRecognition(current, challenge, frames)

    if (recognition.verified !== true) {
      const decision = typeof recognition.decision === 'string' ? recognition.decision : 'no_match'
      playFailureSound()
      showResult({
        tone: 'error',
        title: '未识别',
        message: decision === 'no_match' ? '没有匹配到已登记人员，请正对镜头重试' : `识别未通过（${decision}）`,
        traceId: recognition.traceId,
      })
      forcedRearmAt = Date.now() + RECOGNITION_FORCE_RESET_MS
      scanCooldownUntil = Date.now() + 3000
      return
    }

    const person = recognition.person
    if (!person?.uid) {
      playFailureSound()
      showResult({
        tone: 'error',
        title: '识别异常',
        message: '人脸服务没有返回人员信息',
        traceId: recognition.traceId,
      })
      forcedRearmAt = Date.now() + RECOGNITION_FORCE_RESET_MS
      scanCooldownUntil = Date.now() + 3000
      return
    }

    const event = await recordFaceCheckin(current, {
      personUid: person.uid,
      challengeId: challenge.challengeId,
      kind: challenge.kind,
      decision: recognition.decision || 'identified',
      securityLevel: challenge.securityLevel,
    })
    if (event.alreadyScanned) {
      playFailureSound()
      showResult({
        tone: 'info',
        title: current.direction === 'sign' ? '已签到' : '请勿重复打卡',
        message: event.message || '同一时间段请勿重复打卡',
        personName: person.name || person.uid,
        personUid: person.uid,
      })
      forcedRearmAt = Date.now() + 15000
      scanCooldownUntil = Date.now() + 3000
      return
    }
    const direction = event.direction === 'out' || current.direction === 'out' ? '离开' : '进入'
    playSuccessSound()
    showResult({
      tone: 'success',
      title: '打卡成功',
      message: `${person.name || person.uid} · ${direction}${event.deduplicated ? '（重复请求已去重）' : ''}`,
      personName: person.name || person.uid,
      personUid: person.uid,
    }, 10000)
    forcedRearmAt = Date.now() + RECOGNITION_FORCE_RESET_MS
    scanCooldownUntil = Date.now() + 2000
  } catch (error) {
    if (error instanceof FaceClientError && error.status === 401) {
      credentialsInvalid.value = true
      autoEnabled.value = false
      if (!settingsOpen.value && !enrollmentOpen.value) openSettings()
      formError.value = '设备凭据无效或已吊销，请重新填写设备 Token 和 HMAC 密钥'
    }
    playFailureSound()
    const outsideSlot = error instanceof FaceClientError && error.code === 'outside_attendance_slot'
    showResult({
      tone: 'error',
      title: outsideSlot ? '不在打卡时间段' : '打卡失败',
      message: outsideSlot ? '请按考勤时段打卡' : errorMessage(error),
      traceId: errorTraceId(error),
    }, 6000)
    forcedRearmAt = Date.now() + RECOGNITION_FORCE_RESET_MS
    scanCooldownUntil = Date.now() + 3000
  } finally {
    busy.value = false
  }
}

async function waitForEnrollmentFace(timeoutMs = 15000) {
  const started = Date.now()
  let stable = 0
  while (Date.now() - started < timeoutMs) {
    if (modelState.value === 'error') return true
    if (modelState.value === 'ready' && hasCompleteFaceNow()) {
      stable += 1
      if (stable >= 3) return true
    } else {
      stable = 0
    }
    await sleep(150)
  }
  return false
}

function openEnrollmentPrompt(prefillCode = '') {
  if (!config.value || busy.value) return
  wakeScreen()
  autoBeforeEnrollment = autoEnabled.value
  autoEnabled.value = false
  enrollmentCode.value = prefillCode
  enrollmentError.value = ''
  enrollmentOpen.value = true
  void nextTick(() => enrollCodeInput.value?.focus())
}

function closeEnrollmentPrompt() {
  enrollmentOpen.value = false
  enrollmentError.value = ''
  autoFilledEnrollCode.value = false
  pendingAutoEnrollStart = false
  autoEnabled.value = autoBeforeEnrollment
}

async function startEnrollment() {
  const current = config.value
  if (!current || busy.value) return
  const code = enrollmentCode.value.trim()
  if (!code) {
    enrollmentError.value = '请输入登记码'
    return
  }
  if (!cameraReady.value) {
    await openCamera()
    if (!cameraReady.value) {
      enrollmentError.value = cameraError.value || '摄像头未就绪'
      return
    }
  }

  enrollmentOpen.value = false
  enrollmentError.value = ''
  busy.value = true
  showResult({ tone: 'busy', title: '准备录入…', message: '请正对摄像头' })
  try {
    const faceReady = await waitForEnrollmentFace()
    if (!faceReady) {
      throw new FaceClientError('没有检测到正脸，请正对摄像头后重试')
    }

    showResult({ tone: 'busy', title: '正在录入…', message: '请保持正对摄像头' })
    const challenge = await requestFaceEnrollChallenge(current, code)
    const frameCount = challenge.frameMode === 'off'
      ? 1
      : Math.min(12, Math.max(2, challenge.minFrames))
    const frames = await captureBurst(frameCount)
    if (!frames.length) {
      throw new FaceClientError('没有拍摄到完整人脸，请让整张脸完整进入画面后重试')
    }
    const enrolled = await submitFaceEnrollment(current, challenge, frames)
    if (enrolled.enrolled !== true) {
      throw new FaceClientError('人脸录入未完成', { traceId: enrolled.traceId })
    }

    armed = false
    forcedRearmAt = Date.now() + RECOGNITION_FORCE_RESET_MS
    noFaceSince = 0
    autoEnabled.value = autoBeforeEnrollment
    const personName = enrolled.person?.name || enrolled.person?.uid || ''
    playSuccessSound()
    showToast('录入成功', personName ? `${personName} 的人脸已登记` : '人脸已登记')
  } catch (error) {
    const message = errorMessage(error)
    playFailureSound()
    showResult({
      tone: 'error',
      title: '录入失败',
      message,
      traceId: errorTraceId(error),
    }, 6000)
    enrollmentError.value = message
    enrollmentOpen.value = true
    autoEnabled.value = false
    void nextTick(() => enrollCodeInput.value?.focus())
  } finally {
    busy.value = false
  }
}

// 消费后台「临时打开人脸页」带进来的登记码：本页未配置终端时先放回存储，
// 配置完成（watch config)后自动打开录入并填码；摄像头+模型就绪后自动开始采集。
function restoreTempInfo() {
  let raw = ''
  try { raw = localStorage.getItem(TEMP_TERMINAL_INFO_KEY) || '' } catch { return }
  if (!raw) return
  try {
    const info = JSON.parse(raw)
    const exp = new Date(info.expiresAt || '').getTime()
    const saved = config.value
    const isTempConfig = Boolean(saved && info.devicePublicId && saved.devicePublicId === info.devicePublicId)
    if (!Number.isFinite(exp) || exp <= Date.now()) {
      try { localStorage.removeItem(TEMP_TERMINAL_INFO_KEY) } catch { /* ignore */ }
      // 只清掉临时终端自己的登录态；若浏览器里已手动注册过真实设备则保留。
      if (isTempConfig) {
        clearFaceClientStorage()
        config.value = null
      }
      return
    }
    if (isTempConfig) tempExpiresAt.value = exp
  } catch { /* ignore */ }
}

function readPendingTempRaw(): string {
  try {
    const own = sessionStorage.getItem(TEMP_TERMINAL_KEY) || ''
    if (own) return own
  } catch { /* ignore */ }
  // 同源 localStorage 是主兜底：opener 被 rel=noopener 等切断时凭据仍能跨标签到达。
  try {
    const shared = localStorage.getItem(TEMP_TERMINAL_KEY) || ''
    if (shared) return shared
  } catch { /* ignore */ }
  try {
    const opener = window.opener as Window | null
    if (opener && !opener.closed) return opener.sessionStorage.getItem(TEMP_TERMINAL_KEY) || ''
  } catch { /* ignore */ }
  return ''
}

function clearPendingTempRaw() {
  try { sessionStorage.removeItem(TEMP_TERMINAL_KEY) } catch { /* ignore */ }
  try { localStorage.removeItem(TEMP_TERMINAL_KEY) } catch { /* ignore */ }
  try { localStorage.removeItem(TEMP_TERMINAL_PENDING_KEY) } catch { /* ignore */ }
  try { window.opener?.sessionStorage?.removeItem(TEMP_TERMINAL_KEY) } catch { /* ignore */ }
}

function hasFreshTempPendingMarker(): boolean {
  try {
    const markedAt = Number(localStorage.getItem(TEMP_TERMINAL_PENDING_KEY) || 0)
    return Number.isFinite(markedAt) && markedAt > 0 && Date.now() - markedAt < 30_000
  }
  catch {
    return false
  }
}

async function consumePendingTempTerminal(): Promise<boolean> {
  let raw = readPendingTempRaw()
  const openerAlive = (() => { try { return !!(window.opener && !window.opener.closed) } catch { return false } })()
  if (!raw && (openerAlive || hasFreshTempPendingMarker())) {
    // 后台先同步开窗/标记、再异步签发：凭据数秒内落到本标签或同源 localStorage，轮询等待其到达后自动注册进扫描页。
    for (let i = 0; i < 30 && !raw; i++) {
      await new Promise(resolve => setTimeout(resolve, 400))
      raw = readPendingTempRaw()
    }
  }
  if (!raw) return false
  clearPendingTempRaw()
  try {
    const pending = JSON.parse(raw)
    const exp = new Date(pending.expiresAt || '').getTime()
    if (!pending.token || !Number.isFinite(exp) || exp <= Date.now()) {
      showToast('临时终端授权已过期', '请回到人员库重新点「临时终端」签发')
      return false
    }
    const next = await registerFaceClient({
      deviceToken: String(pending.token),
      // 只带令牌：密钥由 registerFaceClient 凭令牌自动拉取（限时临时令牌专用口）。
      hmacSecret: String(pending.secret || ''),
      // 模式/方向由后台点「临时终端」弹窗时选定并随凭据带入；旧凭据无此字段时默认自动识别、进入方向。
      mode: pending.mode === 'verify' ? 'verify' : 'identify',
      personUid: String(pending.personUid || ''),
      direction: pending.direction === 'out' ? 'out' : pending.direction === 'sign' ? 'sign' : 'in',
    })
    tempExpiresAt.value = exp
    try {
      localStorage.setItem(TEMP_TERMINAL_INFO_KEY, JSON.stringify({
        expiresAt: new Date(exp).toISOString(),
        devicePublicId: next.devicePublicId,
      }))
    } catch { /* ignore */ }
    config.value = next
    credentialsInvalid.value = false
    showToast('临时终端已自动登录', `有效至 ${tempExpiresText.value}，到期后自动退出`)
    return true
  }
  catch (error) {
    showToast('临时终端授权失败', errorMessageWithTrace(error))
    return false
  }
}

function expireTempTerminal() {
  clearFaceClientStorage()
  try { localStorage.removeItem(TEMP_TERMINAL_INFO_KEY) } catch { /* ignore */ }
  tempExpiresAt.value = 0
  config.value = null
  autoEnabled.value = false
  credentialsInvalid.value = false
  sleeping.value = false
  screenOff.value = false
  stopCamera()
  showResult(null)
  showToast('临时终端已到期', '临时授权已自动退出，如需继续使用请回到人员库重新签发', 6000)
}

function checkTempExpiry() {
  if (tempExpiresAt.value && Date.now() >= tempExpiresAt.value) expireTempTerminal()
}

function consumePendingEnrollCode() {
  if (pendingEnrollCodeConsumed || busy.value || settingsOpen.value) return
  let code = ''
  try {
    code = sessionStorage.getItem(PENDING_ENROLL_CODE_KEY) || ''
    if (code) sessionStorage.removeItem(PENDING_ENROLL_CODE_KEY)
  }
  catch { /* ignore */ }
  if (!code) {
    const raw = route.query.enrollCode ?? route.query.code
    const fromQuery = Array.isArray(raw) ? raw[0] : raw
    if (typeof fromQuery === 'string') code = fromQuery
    if (code) {
      try {
        const url = new URL(location.href)
        url.searchParams.delete('enrollCode')
        url.searchParams.delete('code')
        history.replaceState(null, '', url.toString())
      }
      catch { /* ignore */ }
    }
  }
  if (!code) return
  if (!config.value) {
    try { sessionStorage.setItem(PENDING_ENROLL_CODE_KEY, code) } catch { /* ignore */ }
    showToast('登记码已收到', '请先完成本页终端配置；配置后会自动打开录入并填好登记码')
    return
  }
  pendingEnrollCodeConsumed = true
  pendingAutoEnrollStart = true
  autoFilledEnrollCode.value = true
  openEnrollmentPrompt(code)
  showToast('已自动填入登记码', '正对摄像头，马上开始采集')
}

watch(config, (value) => {
  if (value) consumePendingEnrollCode()
})

watch([cameraReady, modelState], ([ready, ms]) => {
  if (!pendingAutoEnrollStart || !ready || ms !== 'ready') return
  pendingAutoEnrollStart = false
  void startEnrollment()
})

function handleShortcut(event: KeyboardEvent) {
  if (!config.value || event.repeat || event.ctrlKey || event.metaKey || event.altKey) return
  const target = event.target as HTMLElement | null
  if (
    target?.isContentEditable
    || target?.tagName === 'INPUT'
    || target?.tagName === 'TEXTAREA'
    || target?.tagName === 'SELECT'
  ) {
    return
  }
  if (settingsOpen.value || enrollmentOpen.value || busy.value) return

  const key = event.key.toLowerCase()
  if (key !== 's' && key !== 'l') return
  const now = performance.now()
  const presses = shortcutPresses[key]
    .filter(at => now - at <= SHORTCUT_WINDOW_MS)
  presses.push(now)
  shortcutPresses[key] = presses
  if (presses.length < SHORTCUT_COUNT) return

  shortcutPresses[key] = []
  if (key === 's') openSettings()
  else openEnrollmentPrompt()
}

async function heartbeat() {
  const current = config.value
  if (!current || credentialsInvalid.value) return
  try {
    const data = await deviceRequest<{
      device?: { publicId?: string, name?: string, meta?: Record<string, unknown> }
      config?: { brandMark?: string }
    }>(current, '/api/device/heartbeat')
    const device = data?.device
    const next: FaceClientConfig = { ...current }
    if (device && typeof device === 'object') {
      next.devicePublicId = typeof device.publicId === 'string' ? device.publicId : current.devicePublicId
      next.deviceName = typeof device.name === 'string' ? device.name : current.deviceName
      next.meta = device.meta && typeof device.meta === 'object' ? device.meta : current.meta
    }
    if (typeof data?.config?.brandMark === 'string' && data.config.brandMark.trim()) {
      next.brandMark = data.config.brandMark.trim()
    }
    if (
      next.devicePublicId !== current.devicePublicId
      || next.deviceName !== current.deviceName
      || next.brandMark !== current.brandMark
      || JSON.stringify(next.meta) !== JSON.stringify(current.meta)
    ) {
      config.value = next
      saveFaceClientConfig(next)
    }
  } catch (error) {
    if (error instanceof FaceClientError && error.status === 401) {
      credentialsInvalid.value = true
      autoEnabled.value = false
      if (!settingsOpen.value && !enrollmentOpen.value) openSettings()
      formError.value = '设备凭据无效或已吊销，请重新填写设备 Token 和 HMAC 密钥'
    }
  }
}

async function refreshTerminalConfig() {
  const current = config.value
  if (!current || credentialsInvalid.value || document.visibilityState !== 'visible' || configPollInFlight) return
  configPollInFlight = true
  try {
    const data = await deviceRequest<{ brandMark?: string }>(
      current,
      '/api/device/terminal-config',
      { method: 'GET' },
    )
    if (config.value?.deviceToken !== current.deviceToken) return
    const brand = typeof data?.brandMark === 'string' ? data.brandMark.trim() : ''
    if (brand && brand !== current.brandMark) {
      const next: FaceClientConfig = { ...current, brandMark: brand }
      config.value = next
      saveFaceClientConfig(next)
    }
  } catch {
    // 轮询失败不打断终端，下一次心跳会兜底刷新配置。
  } finally {
    configPollInFlight = false
  }
}

async function startTerminal() {
  if (!config.value) return
  autoEnabled.value = true
  sleeping.value = true
  screenOff.value = false
  // 模型和摄像头并行加载，不让模型等待摄像头或人脸出现。
  const modelTask = ensureFaceModel()
  void heartbeat()
  await openCamera()
  await modelTask
  startDetectionLoop()
}

function openSettings() {
  const current = config.value
  wakeScreen()
  autoBeforeSettings = autoEnabled.value
  autoEnabled.value = false
  form.deviceToken = current?.deviceToken ?? ''
  form.hmacSecret = current?.hmacSecret ?? ''
  form.mode = current?.mode ?? 'identify'
  form.personUid = current?.personUid ?? ''
  form.direction = current?.direction ?? 'in'
  form.cameraId = current?.cameraId ?? ''
  formError.value = credentialsInvalid.value ? '设备凭据无效，请重新填写设备 Token 和 HMAC 密钥' : ''
  settingsOpen.value = true
  void refreshCameras()
}

function closeSettings() {
  if (!config.value) return
  settingsOpen.value = false
  formError.value = ''
  autoEnabled.value = credentialsInvalid.value ? false : autoBeforeSettings
}

async function saveSettings() {
  if (saving.value) return
  formError.value = ''
  const wasSetup = !config.value
  saving.value = true
  try {
    const previousCameraId = config.value?.cameraId ?? ''
    const next = await registerFaceClient({
      deviceToken: form.deviceToken,
      hmacSecret: form.hmacSecret,
      mode: form.mode,
      personUid: form.personUid,
      direction: form.direction,
      cameraId: form.cameraId,
    })
    config.value = next
    credentialsInvalid.value = false
    // 手动填写凭据保存后不再是临时终端，清掉临时到期信息。
    if (tempExpiresAt.value) {
      tempExpiresAt.value = 0
      try { localStorage.removeItem(TEMP_TERMINAL_INFO_KEY) } catch { /* ignore */ }
    }
    formError.value = ''
    settingsOpen.value = false
    autoEnabled.value = true
    if (wasSetup || next.cameraId !== previousCameraId || !cameraReady.value) {
      await openCamera()
    }
    void ensureFaceModel()
    startDetectionLoop()
    void heartbeat()
    showToast(
      wasSetup ? '终端已注册' : '设置已保存',
      `${next.deviceName || next.label} 已启用自动打卡`,
    )
  } catch (error) {
    formError.value = errorMessageWithTrace(error)
  } finally {
    saving.value = false
  }
}

function unregisterBrowser() {
  if (!window.confirm('注销后当前浏览器需要重新填写设备凭据，确定继续？')) return
  clearFaceClientStorage()
  config.value = null
  settingsOpen.value = false
  autoEnabled.value = false
  credentialsInvalid.value = false
  sleeping.value = false
  screenOff.value = false
  formError.value = ''
  stopCamera()
  cameraRecoveryAttempts = 0
  showResult(null)
  if (toastTimer) {
    clearTimeout(toastTimer)
    toastTimer = null
  }
  toast.value = null
  Object.assign(form, {
    deviceToken: '',
    hmacSecret: '',
    mode: 'identify',
    personUid: '',
    direction: 'in',
    cameraId: '',
  })
}

function cleanup() {
  if (rafId) {
    cancelAnimationFrame(rafId)
    rafId = 0
  }
  if (resultTimer) clearTimeout(resultTimer)
  if (toastTimer) clearTimeout(toastTimer)
  if (modelRecoveryTimer) clearTimeout(modelRecoveryTimer)
  if (clockTimer) clearInterval(clockTimer)
  if (heartbeatTimer) clearInterval(heartbeatTimer)
  if (configPollTimer) clearInterval(configPollTimer)
  if (cameraWatchdogTimer) clearInterval(cameraWatchdogTimer)
  if (motionTimer) clearInterval(motionTimer)
  window.removeEventListener('keydown', handleShortcut)
  window.removeEventListener('keydown', unlockAudio)
  window.removeEventListener('pointerdown', unlockAudio)
  document.removeEventListener('visibilitychange', handleVisibilityChange)
  navigator.mediaDevices?.removeEventListener?.('devicechange', handleDeviceChange)
  stopCamera()
  try { landmarker?.close?.() } catch { /* ignore */ }
  landmarker = null
}

onMounted(async () => {
  config.value = loadFaceClientConfig()
  restoreTempInfo()
  ensureAudioContext()
  booted.value = true
  clockTimer = setInterval(() => {
    clockNow.value = Date.now()
    checkTempExpiry()
    checkIdleState()
  }, 1000)
  window.addEventListener('keydown', handleShortcut)
  window.addEventListener('keydown', unlockAudio)
  window.addEventListener('pointerdown', unlockAudio, { passive: true })
  document.addEventListener('visibilitychange', handleVisibilityChange)
  navigator.mediaDevices?.addEventListener?.('devicechange', handleDeviceChange)
  cameraWatchdogTimer = setInterval(cameraWatchdog, 2000)
  motionTimer = setInterval(sampleMotion, 500)
  heartbeatTimer = setInterval(() => {
    if (config.value && !settingsOpen.value && !enrollmentOpen.value) void heartbeat()
  }, 60_000)
  configPollTimer = setInterval(() => {
    void refreshTerminalConfig()
  }, CONFIG_POLL_INTERVAL_MS)
  await consumePendingTempTerminal()
  if (config.value) void startTerminal()
  consumePendingEnrollCode()
})

onBeforeUnmount(cleanup)
</script>

<template>
  <div class="face-terminal">
    <video ref="videoEl" class="face-video" autoplay muted playsinline />
    <div class="face-shade" />
    <div
      v-if="modelState === 'loading' && (!booted || config) && !sleeping"
      class="face-model-loading"
      role="status"
      aria-live="polite"
    >
      <div class="face-loading-dots" aria-hidden="true">
        <i />
        <i />
        <i />
      </div>
      <div class="face-loading-bar" aria-hidden="true">
        <span />
      </div>
      <span class="face-loading-text">正在加载人脸检测模型</span>
    </div>
    <div v-if="booted && config && sleeping && !screenOff" class="face-sleep">
      <div class="face-sleep-brand">
        <strong>{{ displayLabel }}</strong>
        <span>{{ modeLabel }} · {{ modeParameters }}</span>
      </div>
      <div class="face-sleep-center">
        <div class="face-sleep-logo">{{ brandMark }}</div>
        <strong class="face-sleep-time">{{ clockText }}</strong>
        <span class="face-sleep-date">{{ dateText }}</span>
      </div>
    </div>
    <div v-if="booted && config && screenOff" class="face-off" aria-hidden="true" />

    <template v-if="booted">
      <template v-if="config">
        <header class="face-topbar">
          <div class="face-brand">
            <div>
              <strong>{{ displayLabel }}</strong>
              <span>{{ modeLabel }} · {{ modeParameters }}</span>
              <span v-if="tempExpiresAt" class="temp-terminal-hint">⚠ 临时终端 · 有效至 {{ tempExpiresText }}（剩余约 {{ tempRemainingMinutes }} 分钟）</span>
            </div>
          </div>
          <div class="face-top-actions">
            <div class="face-clock">
              <small>{{ dateText }}</small>
              <strong>{{ clockText }}</strong>
            </div>
          </div>
        </header>

        <div v-if="result" class="face-bottom" :class="`is-${result.tone}`">
          <div v-if="result.tone !== 'busy'" class="face-result-countdown" aria-hidden="true">
            <span :key="resultCountKey" :style="{ animationDuration: `${resultDurationMs}ms` }" />
          </div>
          <div v-if="result.tone === 'error'" class="face-error-prompt">
            <strong class="face-error-title">错误</strong>
            <span class="face-error-reason">{{ result.title }}：{{ result.message }}</span>
            <span v-if="result.traceId" class="face-error-trace">traceId {{ result.traceId }}</span>
          </div>
          <div v-else-if="result.personUid" class="face-person-prompt">
            <strong class="face-prompt-name" :class="{ 'is-success': result.tone === 'success' }">
              {{ result.personName || result.personUid }}
            </strong>
            <span v-if="result.tone === 'success'" class="face-prompt-status is-success">{{ result.title }}</span>
            <span v-else class="face-prompt-warning">{{ result.message }}</span>
            <span class="face-prompt-uid">UID {{ result.personUid }}</span>
          </div>
          <div v-else class="face-text-prompt">
            <strong>{{ result.title }}</strong>
            <p>{{ result.message }}</p>
          </div>
        </div>
        <div v-if="!sleeping && !screenOff" class="face-scan-brand">{{ brandMark }}</div>
      </template>

      <div v-if="!config || settingsOpen" class="face-modal-backdrop">
        <section class="face-modal" role="dialog" aria-modal="true" :aria-label="setupTitle">
          <header class="face-modal-head">
            <div>
              <h1>{{ setupTitle }}</h1>
              <p>{{ setupDescription }}</p>
            </div>
            <button v-if="config" class="face-close" type="button" aria-label="关闭设置" @click="closeSettings">×</button>
          </header>

          <form class="face-form" @submit.prevent="saveSettings">
            <label class="face-field">
              <span>设备 Token</span>
              <input v-model="form.deviceToken" class="face-input" placeholder="evt_..." autocomplete="off" />
            </label>
            <details class="face-secret-optional" :open="!!form.hmacSecret">
              <summary>设备 HMAC 密钥（正式设备必填 · 临时终端令牌可留空自动拉取）</summary>
              <input v-model="form.hmacSecret" class="face-input" type="password" placeholder="正式设备：创建或重置凭据时显示一次；临时终端可留空" autocomplete="off" />
            </details>
            <div v-if="config" class="face-field-row">
              <label class="face-field">
                <span>识别模式</span>
                <select v-model="form.mode" class="face-input">
                  <option value="identify">自动识别（1:N）</option>
                  <option value="verify">人员 UID 核验（1:1）</option>
                </select>
              </label>
              <label class="face-field">
                <span>打卡方向</span>
                <select v-model="form.direction" class="face-input">
                  <option value="in">进入</option>
                  <option value="out">离开</option>
                  <option value="sign">签到（仅一次）</option>
                </select>
              </label>
            </div>
            <label v-if="config && form.mode === 'verify'" class="face-field">
              <span>人员 UID</span>
              <input v-model="form.personUid" class="face-input" placeholder="1:1 核验使用的人员 uid" />
            </label>
            <label v-if="config && cameraList.length" class="face-field">
              <span>摄像头</span>
              <select v-model="form.cameraId" class="face-input">
                <option value="">系统默认摄像头</option>
                <option v-for="camera in cameraList" :key="camera.deviceId" :value="camera.deviceId">
                  {{ camera.label }}
                </option>
              </select>
            </label>

            <p class="face-form-note">
              注册只需填设备 Token（正式设备还需展开填写 HMAC 密钥，临时终端令牌可只填 Token 自动拉取密钥）；识别模式和打卡方向由服务端设备配置确定，注册后可在设置中调整；凭据仅保存在当前浏览器，不同浏览器可分别注册；显示名称和重复打卡规则由服务端设置；快捷键：3 秒内连续按 L 5 次录入，连续按 S 5 次设置
            </p>
            <p v-if="formError" class="face-form-error">{{ formError }}</p>

            <div class="face-form-actions">
              <button v-if="config" class="face-text-button is-danger" type="button" @click="unregisterBrowser">
                注销此浏览器
              </button>
              <span class="face-form-spacer" />
              <button v-if="config" class="face-button" type="button" @click="closeSettings">取消</button>
              <button class="face-button is-primary" type="submit" :disabled="saving">
                {{ saving ? '验证中…' : config ? '保存并启用' : '验证并注册' }}
              </button>
            </div>
          </form>
        </section>
      </div>

      <div v-if="config && enrollmentOpen" class="face-modal-backdrop">
        <section class="face-modal face-enroll-modal" role="dialog" aria-modal="true" aria-label="人脸录入">
          <header class="face-modal-head">
            <div>
              <h1>人脸录入</h1>
              <p>输入管理员生成的一次性登记码</p>
            </div>
            <button class="face-close" type="button" aria-label="关闭录入" @click="closeEnrollmentPrompt">×</button>
          </header>

          <form class="face-form" @submit.prevent="startEnrollment">
            <label class="face-field">
              <span>登记码</span>
              <input
                ref="enrollCodeInput"
                v-model="enrollmentCode"
                class="face-input"
                placeholder="例如 ABCD-EFGH"
                maxlength="32"
                autocomplete="off"
                spellcheck="false"
              />
            </label>
            <p class="face-form-note">开始后请正对摄像头，录入期间不要离开画面</p>
            <p v-if="autoFilledEnrollCode && enrollmentCode.trim()" class="face-form-note">登记码已由后台自动签发并填入，正对摄像头点「开始录入」即可</p>
            <p v-if="enrollmentError" class="face-form-error">{{ enrollmentError }}</p>
            <div class="face-form-actions">
              <span class="face-form-spacer" />
              <button class="face-button" type="button" @click="closeEnrollmentPrompt">取消</button>
              <button class="face-button is-primary" type="submit" :disabled="busy || !enrollmentCode.trim()">
                {{ busy ? '录入中…' : '开始录入' }}
              </button>
            </div>
          </form>
        </section>
      </div>

      <div v-if="config && !cameraReady" class="face-toast face-toast-status">
        <strong>{{ cameraError ? '摄像头不可用' : '正在打开摄像头' }}</strong>
        <span>{{ cameraError || '请稍候' }}</span>
        <button v-if="cameraError" class="face-action" type="button" @click="openCamera">重试打开摄像头</button>
      </div>
      <div v-else-if="config && modelState === 'error'" class="face-toast face-toast-status">
        <strong>人脸检测不可用</strong>
        <span>正在自动重试…</span>
      </div>
      <div v-else-if="config && toast" class="face-toast">
        <strong>{{ toast.title }}</strong>
        <span>{{ toast.message }}</span>
      </div>
      <div
        v-else-if="config && soundLocked && !settingsOpen && !enrollmentOpen && !screenOff"
        class="face-toast face-toast-status"
      >
        <strong>提示音未启用</strong>
        <span>点击屏幕任意位置启用提示音</span>
        <button class="face-action" type="button" @click="unlockAudio">启用提示音</button>
      </div>
    </template>

    <div v-else class="face-boot">正在加载终端…</div>
  </div>
</template>

<style scoped>
.face-terminal {
  position: fixed;
  inset: 0;
  z-index: 50;
  overflow: hidden;
  background: #05070d;
  color: #f8fafc;
  font-family: ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, "Noto Sans SC", "PingFang SC", "Microsoft YaHei", sans-serif;
}

.face-video {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  object-fit: cover;
  transform: scaleX(-1);
  background: #05070d;
}

.face-shade {
  position: absolute;
  inset: 0;
  pointer-events: none;
  background: linear-gradient(180deg, rgba(3, 7, 18, 0.68) 0%, transparent 26%);
}

.face-topbar {
  position: absolute;
  z-index: 2;
  top: 0;
  left: 0;
  right: 0;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  padding: 18px 22px;
}

.face-brand {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
}

.face-brand strong {
  display: block;
  max-width: min(48vw, 520px);
  overflow: hidden;
  font-size: 16px;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.face-brand span {
  display: block;
  margin-top: 2px;
  color: rgba(248, 250, 252, 0.66);
  font-size: 12px;
}

.face-brand .temp-terminal-hint {
  display: block;
  margin-top: 3px;
  color: #facc15;
  font-size: 13px;
  font-weight: 700;
  letter-spacing: 0.02em;
  text-shadow: 0 1px 6px rgba(0, 0, 0, 0.65);
}

.face-top-actions {
  display: flex;
  align-items: center;
  gap: 8px;
}

.face-clock {
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  margin: 0 8px;
  line-height: 1.2;
  font-variant-numeric: tabular-nums;
}

.face-clock small {
  color: rgba(248, 250, 252, 0.62);
  font-size: 14px;
}

.face-clock strong {
  font-size: 30px;
  font-weight: 700;
  letter-spacing: 0.02em;
}

.face-action,
.face-button {
  padding: 7px 12px;
  border: 1px solid rgba(248, 250, 252, 0.2);
  border-radius: 8px;
  background: rgba(7, 15, 30, 0.52);
  color: #f8fafc;
  font: inherit;
  font-size: 12px;
  cursor: pointer;
  backdrop-filter: blur(10px);
}

.face-action:hover,
.face-button:hover {
  border-color: rgba(248, 250, 252, 0.4);
  background: rgba(15, 28, 51, 0.72);
}

.face-action:disabled,
.face-button:disabled {
  opacity: 0.5;
  cursor: default;
}

.face-button {
  border-color: #334155;
  background: #1e293b;
  color: #f8fafc;
}

.face-button.is-primary {
  border-color: #2563eb;
  background: #2563eb;
  color: #fff;
}

.face-button.is-primary:hover {
  border-color: #3b82f6;
  background: #3b82f6;
}

.face-model-loading {
  position: fixed;
  inset: 0;
  z-index: 8;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 16px;
  padding: 24px;
  background: #1d4ed8;
  color: #fff;
  text-align: center;
}

.face-loading-dots {
  display: flex;
  align-items: center;
  gap: 12px;
  height: 26px;
}

.face-loading-dots i {
  width: 12px;
  height: 12px;
  border-radius: 50%;
  background: #fff;
  animation: face-loading-dot 1.1s ease-in-out infinite;
}

.face-loading-dots i:nth-child(2) {
  animation-delay: -0.15s;
}

.face-loading-dots i:nth-child(3) {
  animation-delay: -0.3s;
}

.face-loading-bar {
  position: relative;
  width: min(260px, 60vw);
  height: 4px;
  overflow: hidden;
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.22);
}

.face-loading-bar span {
  position: absolute;
  top: 0;
  bottom: 0;
  width: 35%;
  border-radius: inherit;
  background: linear-gradient(90deg, rgba(255, 255, 255, 0), #fff 50%, rgba(255, 255, 255, 0));
  animation: face-loading-bar 1.3s ease-in-out infinite;
}

.face-loading-text {
  color: rgba(255, 255, 255, 0.92);
  font-size: 14px;
  letter-spacing: 0.04em;
}

@keyframes face-loading-dot {
  0%,
  80%,
  100% {
    opacity: 0.35;
    transform: translateY(0);
  }

  40% {
    opacity: 1;
    transform: translateY(-12px);
  }
}

@keyframes face-loading-bar {
  0% {
    left: -50%;
  }

  100% {
    left: 110%;
  }
}

.face-sleep {
  position: fixed;
  inset: 0;
  z-index: 4;
  display: flex;
  flex-direction: column;
  justify-content: space-between;
  padding: 28px 32px;
  background: #2563eb;
  color: #fff;
}

.face-sleep-brand strong {
  display: block;
  font-size: 22px;
  font-weight: 700;
}

.face-sleep-brand span {
  display: block;
  margin-top: 4px;
  color: rgba(255, 255, 255, 0.72);
  font-size: 14px;
}

.face-sleep-center {
  display: flex;
  flex: 1;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 6px;
  text-align: center;
}

.face-sleep-logo {
  max-width: min(86vw, 900px);
  margin-bottom: 8px;
  color: rgba(255, 255, 255, 0.92);
  font-size: clamp(18px, 2.6vh, 28px);
  font-weight: 600;
  letter-spacing: 0.03em;
  line-height: 1.35;
  text-wrap: balance;
}

.face-sleep-time {
  font-size: clamp(76px, 16vh, 168px);
  font-weight: 700;
  font-variant-numeric: tabular-nums;
  letter-spacing: 0.01em;
  line-height: 0.95;
}

.face-sleep-date {
  color: rgba(255, 255, 255, 0.82);
  font-size: clamp(18px, 2.8vh, 28px);
}

.face-off {
  position: fixed;
  inset: 0;
  z-index: 6;
  background: #000;
}

.face-scan-brand {
  position: absolute;
  z-index: 3;
  right: 0;
  bottom: 16px;
  left: 0;
  padding: 0 24px;
  color: rgba(226, 232, 240, 0.42);
  font-size: 13px;
  letter-spacing: 0.06em;
  text-align: center;
  pointer-events: none;
  text-shadow: 0 1px 6px rgba(0, 0, 0, 0.4);
}

.face-bottom {
  position: absolute;
  z-index: 2;
  left: 0;
  right: 0;
  bottom: 0;
  height: 25vh;
  display: flex;
  align-items: center;
  justify-content: center;
  pointer-events: none;
  text-align: center;
  border-top: 1px solid rgba(248, 250, 252, 0.28);
  background: rgba(4, 8, 16, 0.55);
}

.face-bottom.is-success {
  border-top-color: rgba(34, 197, 94, 0.55);
  background: linear-gradient(180deg, rgba(5, 35, 20, 0.28), rgba(5, 35, 20, 0.72));
}

.face-bottom.is-info {
  border-top-color: rgba(203, 213, 225, 0.40);
  background: linear-gradient(180deg, rgba(30, 35, 45, 0.28), rgba(20, 25, 35, 0.72));
}

.face-bottom.is-error {
  border-top-color: rgba(248, 113, 113, 0.55);
  background: linear-gradient(180deg, rgba(45, 12, 16, 0.30), rgba(30, 8, 12, 0.72));
}

.face-person-prompt,
.face-text-prompt,
.face-error-prompt {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  justify-content: center;
  width: 100%;
  height: 100%;
  padding: 1vh clamp(24px, 6vw, 120px);
  text-align: left;
}

.face-prompt-name {
  max-width: 94vw;
  color: #fff;
  font-size: clamp(38px, 6.4vh, 68px);
  font-weight: 760;
  line-height: 1.08;
  text-shadow: 0 3px 22px rgba(0, 0, 0, 0.82);
  overflow-wrap: anywhere;
}

.face-prompt-name.is-success {
  font-size: clamp(56px, 12vh, 124px);
}

.face-prompt-status {
  margin-top: 2px;
  font-weight: 680;
  font-size: clamp(22px, 4vh, 42px);
  line-height: 1.1;
  text-shadow: 0 2px 14px rgba(0, 0, 0, 0.75);
}

.face-prompt-status.is-success {
  color: #86efac;
}

.face-prompt-warning {
  margin-top: 2px;
  color: #fbbf24;
  font-size: clamp(26px, 4.4vh, 46px);
  font-weight: 680;
  line-height: 1.15;
  text-shadow: 0 2px 14px rgba(0, 0, 0, 0.75);
}

.face-prompt-uid {
  margin-top: 4px;
  color: #94a3b8;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: clamp(14px, 2.3vh, 22px);
  letter-spacing: 0.08em;
  text-shadow: 0 2px 12px rgba(0, 0, 0, 0.65);
}

.face-error-title {
  color: #ef4444;
  font-size: clamp(56px, 10vh, 108px);
  font-weight: 780;
  line-height: 1;
  text-shadow: 0 3px 22px rgba(0, 0, 0, 0.82);
}

.face-error-reason {
  margin-top: 8px;
  color: #f87171;
  font-size: clamp(20px, 3vh, 30px);
  font-weight: 600;
  line-height: 1.25;
  text-shadow: 0 2px 14px rgba(0, 0, 0, 0.7);
}

.face-error-trace {
  margin-top: 6px;
  color: rgba(248, 250, 252, 0.58);
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: clamp(12px, 1.5vh, 16px);
  letter-spacing: 0.2px;
}

.face-text-prompt strong {
  font-size: clamp(26px, 4.2vh, 48px);
  font-weight: 700;
  text-shadow: 0 2px 14px rgba(0, 0, 0, 0.75);
}

.face-text-prompt p {
  margin-top: 4px;
  color: rgba(248, 250, 252, 0.86);
  font-size: clamp(15px, 2.3vh, 20px);
  text-shadow: 0 2px 12px rgba(0, 0, 0, 0.65);
}

/* 结果面板顶边的一条细倒计时条：随面板展示时长从左向右缩短，面板消失时一并消失。 */
.face-result-countdown {
  position: absolute;
  top: 0;
  left: 0;
  right: 0;
  height: 3px;
  overflow: hidden;
}

.face-result-countdown span {
  display: block;
  width: 100%;
  height: 100%;
  transform-origin: left center;
  background: #38bdf8;
  animation-name: face-result-countdown;
  animation-timing-function: linear;
  animation-fill-mode: forwards;
}

.face-bottom.is-error .face-result-countdown span {
  background: #f87171;
}

.face-bottom.is-success .face-result-countdown span {
  background: #34d399;
}

@keyframes face-result-countdown {
  from {
    transform: scaleX(1);
  }

  to {
    transform: scaleX(0);
  }
}

.face-toast {
  position: absolute;
  right: 24px;
  bottom: 24px;
  z-index: 5;
  display: flex;
  flex-direction: column;
  gap: 4px;
  max-width: min(420px, calc(100vw - 48px));
  padding: 12px 16px;
  border: 1px solid rgba(248, 250, 252, 0.22);
  border-radius: 12px;
  background: rgba(4, 8, 16, 0.72);
  box-shadow: 0 12px 34px rgba(0, 0, 0, 0.28);
  color: #f8fafc;
  text-align: left;
  backdrop-filter: blur(8px);
}

.face-toast strong {
  font-size: 22px;
  font-weight: 650;
}

.face-toast span {
  color: rgba(248, 250, 252, 0.78);
  font-size: 15px;
  line-height: 1.4;
}

.face-toast-status {
  border-color: rgba(96, 165, 250, 0.35);
}

.face-toast .face-action {
  align-self: flex-start;
  margin-top: 6px;
}

.face-modal-backdrop {
  position: absolute;
  z-index: 10;
  inset: 0;
  display: grid;
  place-items: center;
  padding: 20px;
  background: rgba(3, 7, 18, 0.76);
  overflow-y: auto;
}

.face-modal {
  width: min(680px, 100%);
  max-height: calc(100dvh - 40px);
  padding: 22px;
  overflow-y: auto;
  border: 1px solid rgba(248, 250, 252, 0.12);
  border-radius: 16px;
  background: #0b1424;
  box-shadow: 0 24px 70px rgba(0, 0, 0, 0.45);
}

.face-enroll-modal {
  width: min(460px, 100%);
}

.face-modal-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
  margin-bottom: 12px;
}

.face-modal-head h1 {
  margin: 0;
  font-size: 21px;
  font-weight: 650;
}

.face-modal-head p {
  max-width: 540px;
  margin-top: 5px;
  color: rgba(248, 250, 252, 0.64);
  font-size: 12px;
  line-height: 1.55;
}

.face-close {
  width: 30px;
  height: 30px;
  flex: 0 0 30px;
  border: 1px solid rgba(248, 250, 252, 0.16);
  border-radius: 8px;
  background: transparent;
  color: rgba(248, 250, 252, 0.72);
  font-size: 22px;
  line-height: 1;
  cursor: pointer;
}

.face-form {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.face-field {
  display: flex;
  flex-direction: column;
  gap: 4px;
  flex: 1;
  color: rgba(248, 250, 252, 0.7);
  font-size: 12px;
}

.face-field-row {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 10px;
}

.face-input {
  width: 100%;
  padding: 9px 10px;
  border: 1px solid rgba(248, 250, 252, 0.16);
  border-radius: 8px;
  outline: none;
  background: #050b16;
  color: #f8fafc;
  font: inherit;
  font-size: 13px;
}

.face-input:focus {
  border-color: #38bdf8;
  box-shadow: 0 0 0 3px rgba(56, 189, 248, 0.14);
}

.face-secret-optional summary {
  cursor: pointer;
  color: rgba(248, 250, 252, 0.66);
  font-size: 12px;
  line-height: 1.5;
}

.face-secret-optional .face-input {
  margin-top: 6px;
}

.face-form-note {
  margin: 2px 0 0;
  color: rgba(248, 250, 252, 0.48);
  font-size: 11px;
  line-height: 1.55;
}

.face-form-error {
  margin: 0;
  padding: 8px 10px;
  border: 1px solid rgba(248, 113, 113, 0.35);
  border-radius: 8px;
  background: rgba(127, 29, 29, 0.32);
  color: #fecaca;
  font-size: 12px;
}

.face-form-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-top: 4px;
}

.face-form-spacer {
  flex: 1;
}

.face-text-button {
  padding: 6px 0;
  border: 0;
  background: transparent;
  color: rgba(248, 250, 252, 0.68);
  font: inherit;
  font-size: 12px;
  cursor: pointer;
}

.face-text-button.is-danger {
  color: #fca5a5;
}

.face-boot {
  position: absolute;
  inset: 0;
  display: grid;
  place-items: center;
  color: rgba(248, 250, 252, 0.7);
  font-size: 13px;
}

@media (max-width: 760px) {
  .face-topbar {
    align-items: flex-start;
    padding: 12px 14px;
  }

  .face-top-actions {
    flex-wrap: wrap;
    justify-content: flex-end;
  }

  .face-clock {
    margin: 0;
  }

  .face-brand strong {
    max-width: 42vw;
  }

  .face-field-row {
    grid-template-columns: 1fr;
  }

  .face-modal {
    padding: 16px;
  }
}
</style>
