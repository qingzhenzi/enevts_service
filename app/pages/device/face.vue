<script setup lang="ts">
import {
  FaceClientError,
  clearFaceClientStorage,
  deviceRequest,
  loadFaceClientConfig,
  recordFaceCheckin,
  registerFaceClient,
  requestFaceChallenge,
  saveFaceClientConfig,
  submitFaceRecognition,
  type FaceClientConfig,
  type FaceClientDirection,
  type FaceClientMode,
} from '~/utils/face-client'
import {
  ATTENDANCE_SLOTS,
  ATTENDANCE_SLOT_LIMIT,
  attendanceSlotTime,
  validateAttendanceSlots,
  type AttendanceSlotDefinition,
} from '~~/shared/attendance'

definePageMeta({ layout: false })
useHead({ title: '刷脸打卡终端 · Enevts' })

type ModelState = 'idle' | 'loading' | 'ready' | 'error'
type ResultTone = 'busy' | 'success' | 'error' | 'info'

interface TerminalResult {
  tone: ResultTone
  title: string
  message: string
  personName?: string
}

interface SlotDraft {
  key: string
  label: string
  start: string
  end: string
}

const booted = ref(false)
const config = ref<FaceClientConfig | null>(null)
const settingsOpen = ref(false)
const formError = ref('')
const saving = ref(false)
const cameraReady = ref(false)
const cameraError = ref('')
const cameraList = ref<Array<{ deviceId: string, label: string }>>([])
const modelState = ref<ModelState>('idle')
const modelError = ref('')
const autoEnabled = ref(true)
const busy = ref(false)
const deviceOnline = ref(false)
const deviceError = ref('')
const credentialsInvalid = ref(false)
const faceDetected = ref(false)
const hintText = ref('请正对摄像头')
const result = ref<TerminalResult | null>(null)
const clockNow = ref(Date.now())
const videoEl = ref<HTMLVideoElement | null>(null)
const slotDraft = ref<SlotDraft[]>([])
const slotLoading = ref(false)
const slotError = ref('')
const slotsLoaded = ref(false)
const slotsCustom = ref(false)
const slotFallback = ref<AttendanceSlotDefinition[]>([])

const form = reactive({
  deviceToken: '',
  hmacSecret: '',
  mode: 'identify' as FaceClientMode,
  personUid: '',
  direction: 'in' as FaceClientDirection,
  cameraId: '',
})

let mediaStream: MediaStream | null = null
let captureCanvas: HTMLCanvasElement | null = null
let landmarker: any = null
let modelLoading: Promise<void> | null = null
let rafId = 0
let lastDetectAt = 0
let stableFrames = 0
let armed = true
let noFaceSince = 0
let scanCooldownUntil = 0
let resultTimer: ReturnType<typeof setTimeout> | null = null
let clockTimer: ReturnType<typeof setInterval> | null = null
let heartbeatTimer: ReturnType<typeof setInterval> | null = null
let autoBeforeSettings = true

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

const connectionText = computed(() => {
  if (!config.value) return '未配置'
  if (credentialsInvalid.value) return '凭据失效'
  return deviceOnline.value ? '在线' : '离线'
})

const idleHint = computed(() => {
  if (cameraError.value) return cameraError.value
  if (!cameraReady.value) return '正在打开摄像头…'
  if (!autoEnabled.value) return '自动识别已暂停，点击右上角“启用识别”恢复'
  if (busy.value) return '正在识别，请保持不动…'
  if (modelState.value === 'loading') return '正在加载人脸检测模型…'
  if (modelState.value === 'error') return '人脸检测不可用，可点击“立即打卡”'
  return hintText.value || '请正对摄像头'
})

const setupTitle = computed(() => config.value ? '刷脸终端设置' : '注册刷脸终端')

const setupDescription = computed(() => config.value
  ? '设备凭据和摄像头设置只影响当前浏览器；重复打卡时段保存到服务端，仅影响当前设备。'
  : '把当前浏览器注册为刷脸终端。凭据仅保存在本机浏览器，不同浏览器可以分别注册不同的终端。')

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

function parseSlotTime(value: string, allow24: boolean) {
  const match = /^(\d{1,2}):(\d{2})$/.exec(value.trim())
  if (!match) return null
  const hours = Number(match[1])
  const minutes = Number(match[2])
  if (minutes < 0 || minutes > 59) return null
  if (hours === 24 && minutes === 0 && allow24) return 24 * 60
  if (hours < 0 || hours > 23) return null
  return hours * 60 + minutes
}

function slotDraftFromServer(slots: AttendanceSlotDefinition[]) {
  return slots.map(slot => ({
    key: slot.key,
    label: slot.label,
    start: attendanceSlotTime(slot.startMinute),
    end: attendanceSlotTime(slot.endMinute),
  }))
}

const lastSlotAtEnd = computed(() => {
  const last = slotDraft.value[slotDraft.value.length - 1]
  return Boolean(last && (parseSlotTime(last.end, true) ?? 0) >= 24 * 60)
})

async function loadAttendanceSlots() {
  const current = config.value
  if (!current) {
    slotDraft.value = []
    slotsLoaded.value = false
    slotsCustom.value = false
    slotFallback.value = []
    slotError.value = ''
    return
  }
  slotLoading.value = true
  slotError.value = ''
  slotsLoaded.value = false
  try {
    const data = await deviceRequest<{
      slots: AttendanceSlotDefinition[]
      custom?: boolean
      fallbackSlots?: AttendanceSlotDefinition[]
    }>(
      current,
      '/api/device/attendance-slots',
      { method: 'GET' },
    )
    slotDraft.value = slotDraftFromServer(data.slots ?? [])
    slotFallback.value = data.fallbackSlots ?? data.slots ?? []
    slotsCustom.value = data.custom === true
    slotsLoaded.value = true
  } catch (error) {
    slotError.value = errorMessage(error)
  } finally {
    slotLoading.value = false
  }
}

function addSlotDraft() {
  slotError.value = ''
  if (slotDraft.value.length >= ATTENDANCE_SLOT_LIMIT) {
    slotError.value = `重复打卡时段最多 ${ATTENDANCE_SLOT_LIMIT} 个`
    return
  }
  const last = slotDraft.value[slotDraft.value.length - 1]
  const lastEnd = last ? parseSlotTime(last.end, true) : 0
  if (lastEnd === null || lastEnd >= 24 * 60) {
    slotError.value = '最后一个时段已到 24:00，请先调整结束时间再添加'
    return
  }
  slotDraft.value.push({
    key: `slot-${Date.now()}-${slotDraft.value.length + 1}`,
    label: `时段 ${slotDraft.value.length + 1}`,
    start: attendanceSlotTime(lastEnd),
    end: attendanceSlotTime(Math.min(24 * 60, lastEnd + 60)),
  })
}

function removeSlotDraft(index: number) {
  slotError.value = ''
  if (slotDraft.value.length <= 1) {
    slotError.value = '至少保留一个重复打卡时段'
    return
  }
  slotDraft.value.splice(index, 1)
}

function resetSlotDraft() {
  slotError.value = ''
  const source = slotFallback.value.length ? slotFallback.value : ATTENDANCE_SLOTS
  slotDraft.value = source.map(slot => ({
    key: slot.key,
    label: slot.label,
    start: attendanceSlotTime(slot.startMinute),
    end: attendanceSlotTime(slot.endMinute),
  }))
}

function showResult(next: TerminalResult | null, durationMs?: number) {
  if (resultTimer) {
    clearTimeout(resultTimer)
    resultTimer = null
  }
  result.value = next
  if (next && next.tone !== 'busy') {
    resultTimer = setTimeout(() => {
      if (result.value === next) result.value = null
    }, durationMs ?? 8000)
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
  if (mediaStream) {
    for (const track of mediaStream.getTracks()) {
      try { track.stop() } catch { /* ignore */ }
    }
    mediaStream = null
  }
  if (videoEl.value) videoEl.value.srcObject = null
  cameraReady.value = false
  faceDetected.value = false
  stableFrames = 0
}

async function openCamera() {
  cameraError.value = ''
  if (!navigator.mediaDevices?.getUserMedia) {
    cameraError.value = '当前浏览器不支持摄像头，请使用 HTTPS 或 localhost 访问'
    return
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
    cameraReady.value = true
    armed = true
    stableFrames = 0
    noFaceSince = 0
    scanCooldownUntil = 0
  }

  try {
    await start(savedCameraId ? { ...baseVideo, deviceId: { exact: savedCameraId } } : baseVideo)
    await refreshCameras()
  } catch (error) {
    if (savedCameraId) {
      try {
        await start(baseVideo)
        if (config.value) {
          config.value = { ...config.value, cameraId: '' }
          form.cameraId = ''
          saveFaceClientConfig(config.value)
        }
        await refreshCameras()
        return
      } catch (retryError) {
        cameraError.value = friendlyMediaError(retryError)
        return
      }
    }
    cameraError.value = friendlyMediaError(error)
    cameraReady.value = false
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
      hintText.value = '请正对摄像头'
    } catch (error) {
      modelState.value = 'error'
      modelError.value = error instanceof Error ? error.message : String(error)
      console.warn('[face-terminal] 人脸检测模型加载失败，将使用手动打卡', error)
    } finally {
      modelLoading = null
    }
  })()
  await modelLoading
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

function detectFaceYaw(result: any) {
  const faces = result?.faceLandmarks
  if (!Array.isArray(faces) || !faces.length) return null
  let best: any[] | null = null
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
    }
  }
  return yawOfFace(best ?? undefined)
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
    || document.visibilityState !== 'visible'
  ) {
    stableFrames = 0
    faceDetected.value = false
    return
  }
  if (timestamp - lastDetectAt < 120) return
  lastDetectAt = timestamp

  let yaw: number | null = null
  try {
    const detection = landmarker.detectForVideo(video, timestamp)
    yaw = detectFaceYaw(detection)
  } catch {
    return
  }
  const detected = yaw !== null
  faceDetected.value = detected

  if (!autoEnabled.value) {
    stableFrames = 0
    return
  }
  if (busy.value) {
    noFaceSince = detected ? 0 : (noFaceSince || timestamp)
    return
  }

  if (!armed) {
    if (!detected) {
      if (!noFaceSince) noFaceSince = timestamp
      if (timestamp - noFaceSince >= 700) {
        armed = true
        noFaceSince = 0
      }
    } else {
      noFaceSince = 0
    }
    hintText.value = detected ? '本次识别已完成，请稍候再试' : '请正对摄像头'
    return
  }

  if (Date.now() < scanCooldownUntil) return
  if (!detected || yaw === null) {
    stableFrames = 0
    hintText.value = '请正对摄像头'
    return
  }
  if (Math.abs(yaw) > 28) {
    stableFrames = 0
    hintText.value = '请正对摄像头'
    return
  }

  stableFrames += 1
  hintText.value = '检测到人脸，请保持不动'
  if (stableFrames >= 3) {
    stableFrames = 0
    armed = false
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
  const frames: string[] = []
  for (let index = 0; index < count; index++) {
    if (index > 0) await sleep(120)
    const frame = captureFrame()
    if (frame) frames.push(frame)
  }
  return frames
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
    const recognition = await submitFaceRecognition(current, challenge, frames)

    if (recognition.verified !== true) {
      const decision = typeof recognition.decision === 'string' ? recognition.decision : 'no_match'
      showResult({
        tone: 'error',
        title: '未识别',
        message: decision === 'no_match' ? '没有匹配到已登记人员，请正对镜头重试' : `识别未通过（${decision}）`,
      })
      scanCooldownUntil = Date.now() + 3000
      return
    }

    const person = recognition.person
    if (!person?.uid) {
      showResult({ tone: 'error', title: '识别异常', message: '人脸服务没有返回人员信息' })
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
      showResult({
        tone: 'info',
        title: '请勿重复打卡',
        message: `${person.name || person.uid} · ${event.message || '同一时间段请勿重复打卡'}`,
      })
      scanCooldownUntil = Date.now() + 3000
      return
    }
    const direction = event.direction === 'out' || current.direction === 'out' ? '离开' : '进入'
    showResult({
      tone: 'success',
      title: '打卡成功',
      message: `${person.name || person.uid} · ${direction}${event.deduplicated ? '（重复请求已去重）' : ''}`,
      personName: person.name,
    }, 10000)
    scanCooldownUntil = Date.now() + 2000
  } catch (error) {
    if (error instanceof FaceClientError && error.status === 401) {
      credentialsInvalid.value = true
      deviceOnline.value = false
      autoEnabled.value = false
      if (!settingsOpen.value) openSettings()
      formError.value = '设备凭据无效或已吊销，请重新填写设备 Token 和 HMAC 密钥'
    }
    showResult({ tone: 'error', title: '打卡失败', message: errorMessage(error) }, 6000)
    scanCooldownUntil = Date.now() + 3000
  } finally {
    busy.value = false
  }
}

async function heartbeat() {
  const current = config.value
  if (!current || credentialsInvalid.value) return
  try {
    const data = await deviceRequest<{
      device?: { publicId?: string, name?: string, meta?: Record<string, unknown> }
    }>(current, '/api/device/heartbeat')
    deviceOnline.value = true
    deviceError.value = ''
    const device = data?.device
    if (device && typeof device === 'object') {
      const next: FaceClientConfig = {
        ...current,
        devicePublicId: typeof device.publicId === 'string' ? device.publicId : current.devicePublicId,
        deviceName: typeof device.name === 'string' ? device.name : current.deviceName,
        meta: device.meta && typeof device.meta === 'object' ? device.meta : current.meta,
      }
      if (
        next.devicePublicId !== current.devicePublicId
        || next.deviceName !== current.deviceName
        || JSON.stringify(next.meta) !== JSON.stringify(current.meta)
      ) {
        config.value = next
        saveFaceClientConfig(next)
      }
    }
  } catch (error) {
    deviceOnline.value = false
    deviceError.value = errorMessage(error)
    if (error instanceof FaceClientError && error.status === 401) {
      credentialsInvalid.value = true
      autoEnabled.value = false
      if (!settingsOpen.value) openSettings()
      formError.value = '设备凭据无效或已吊销，请重新填写设备 Token 和 HMAC 密钥'
    }
  }
}

async function startTerminal() {
  if (!config.value) return
  autoEnabled.value = true
  await openCamera()
  void heartbeat()
  await ensureFaceModel()
  startDetectionLoop()
  if (cameraReady.value) {
    showResult({ tone: 'info', title: '自动打卡已启用', message: '请让需要打卡的人员正对摄像头' }, 4000)
  }
}

function toggleAuto() {
  if (!config.value) return
  autoEnabled.value = !autoEnabled.value
  stableFrames = 0
  if (autoEnabled.value) {
    scanCooldownUntil = 0
    armed = true
  }
}

async function manualCheckin() {
  if (busy.value || !config.value) return
  if (!cameraReady.value) {
    await openCamera()
  }
  if (!cameraReady.value) return
  armed = false
  stableFrames = 0
  await runFaceRecognition()
}

function openSettings() {
  const current = config.value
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
  void loadAttendanceSlots()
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
  let slotsToSave: AttendanceSlotDefinition[] | null = null
  if (!wasSetup && slotsLoaded.value) {
    const payload = slotDraft.value.map(slot => ({
      key: slot.key,
      label: slot.label.trim(),
      startMinute: parseSlotTime(slot.start, false),
      endMinute: parseSlotTime(slot.end, true),
    }))
    const validation = validateAttendanceSlots(payload)
    if (!validation.ok) {
      formError.value = validation.error
      return
    }
    slotsToSave = validation.slots
  }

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
    deviceOnline.value = true
    deviceError.value = ''
    formError.value = ''
    if (slotsToSave) {
      const saved = await deviceRequest<{
        slots: AttendanceSlotDefinition[]
        custom?: boolean
        fallbackSlots?: AttendanceSlotDefinition[]
      }>(
        next,
        '/api/device/attendance-slots',
        { method: 'PATCH', body: { attendanceSlots: slotsToSave } },
      )
      slotDraft.value = slotDraftFromServer(saved.slots ?? slotsToSave)
      slotFallback.value = saved.fallbackSlots ?? slotFallback.value
      slotsCustom.value = saved.custom !== false
      slotsLoaded.value = true
      slotError.value = ''
    }
    settingsOpen.value = false
    autoEnabled.value = true
    if (wasSetup || next.cameraId !== previousCameraId || !cameraReady.value) {
      await openCamera()
    }
    void ensureFaceModel()
    startDetectionLoop()
    void heartbeat()
    showResult({
      tone: 'info',
      title: wasSetup ? '终端已注册' : '设置已保存',
      message: `${next.deviceName || next.label} 已启用自动打卡`,
    }, 4000)
  } catch (error) {
    formError.value = errorMessage(error)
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
  deviceOnline.value = false
  deviceError.value = ''
  credentialsInvalid.value = false
  formError.value = ''
  slotDraft.value = []
  slotsLoaded.value = false
  slotsCustom.value = false
  slotFallback.value = []
  slotError.value = ''
  slotLoading.value = false
  stopCamera()
  showResult(null)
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
  if (clockTimer) clearInterval(clockTimer)
  if (heartbeatTimer) clearInterval(heartbeatTimer)
  stopCamera()
  try { landmarker?.close?.() } catch { /* ignore */ }
  landmarker = null
}

onMounted(() => {
  config.value = loadFaceClientConfig()
  booted.value = true
  clockTimer = setInterval(() => { clockNow.value = Date.now() }, 1000)
  heartbeatTimer = setInterval(() => {
    if (config.value && !settingsOpen.value) void heartbeat()
  }, 60_000)
  if (config.value) void startTerminal()
})

onBeforeUnmount(cleanup)
</script>

<template>
  <div class="face-terminal">
    <video ref="videoEl" class="face-video" autoplay muted playsinline />
    <div class="face-shade" />

    <template v-if="booted">
      <template v-if="config">
        <header class="face-topbar">
          <div class="face-brand">
            <span class="face-live-dot" :class="{ 'is-online': deviceOnline, 'is-error': credentialsInvalid }" />
            <div>
              <strong>{{ displayLabel }}</strong>
              <span>{{ config.mode === 'verify' ? '1:1 核验' : '1:N 自动识别' }} · {{ config.direction === 'out' ? '离开打卡' : '进入打卡' }}</span>
            </div>
          </div>
          <div class="face-top-actions">
            <span class="face-pill" :class="{ 'is-offline': !deviceOnline }">{{ connectionText }}</span>
            <div class="face-clock">
              <small>{{ dateText }}</small>
              <strong>{{ clockText }}</strong>
            </div>
            <button class="face-action" type="button" @click="toggleAuto">
              {{ autoEnabled ? '暂停识别' : '启用识别' }}
            </button>
            <button class="face-action" type="button" @click="openSettings">设置</button>
          </div>
        </header>

        <div class="face-center">
          <div v-if="!cameraReady" class="face-camera-message">
            <strong>{{ cameraError || '正在打开摄像头…' }}</strong>
            <button v-if="cameraError" class="face-action" type="button" @click="openCamera">重试打开摄像头</button>
          </div>
          <div v-else-if="modelState === 'loading'" class="face-camera-message is-subtle">
            正在初始化人脸检测…
          </div>
        </div>

        <div class="face-bottom">
          <div v-if="result" class="face-result" :class="`is-${result.tone}`">
            <div class="face-result-mark" aria-hidden="true">
              {{ result.tone === 'success' ? '✓' : result.tone === 'error' ? '!' : result.tone === 'busy' ? '…' : 'i' }}
            </div>
            <div>
              <strong>{{ result.title }}</strong>
              <p>{{ result.message }}</p>
            </div>
          </div>
          <div v-else class="face-idle">
            <span class="face-scan-dot" :class="{ 'is-active': faceDetected && autoEnabled }" />
            <span>{{ idleHint }}</span>
          </div>
        </div>

        <div class="face-bottom-actions">
          <button class="face-action" type="button" :disabled="busy" @click="manualCheckin">立即打卡</button>
        </div>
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

          <div v-if="config" class="face-device-state">
            <span class="face-live-dot" :class="{ 'is-online': deviceOnline, 'is-error': credentialsInvalid }" />
            <span>{{ config.deviceName || config.devicePublicId || '已注册设备' }}</span>
            <span class="muted">· {{ connectionText }}</span>
            <span v-if="deviceError && !deviceOnline" class="face-state-error">{{ deviceError }}</span>
          </div>

          <form class="face-form" @submit.prevent="saveSettings">
            <label class="face-field">
              <span>设备 Token</span>
              <input v-model="form.deviceToken" class="face-input" placeholder="evt_..." autocomplete="off" />
            </label>
            <label class="face-field">
              <span>设备 HMAC 密钥</span>
              <input v-model="form.hmacSecret" class="face-input" type="password" placeholder="创建或重置设备凭据时显示一次" autocomplete="off" />
            </label>
            <div class="face-field-row">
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
                </select>
              </label>
            </div>
            <label v-if="form.mode === 'verify'" class="face-field">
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

            <p v-if="!config" class="face-form-note">终端显示名称取自后台「设备」页的设备名称；注册后可在设置里修改重复打卡时段。</p>

            <div v-if="config" class="face-slot-section">
              <div class="face-slot-head">
                <strong>重复打卡时间段（仅本终端）</strong>
                <span>同一人员同一时段只允许一次刷脸打卡</span>
              </div>
              <p v-if="slotLoading" class="face-form-note">正在从服务端读取时段…</p>
              <template v-else-if="slotError && !slotsLoaded">
                <p class="face-form-error">{{ slotError }}</p>
                <button class="face-text-button" type="button" @click="loadAttendanceSlots">重新读取</button>
              </template>
              <template v-else-if="slotsLoaded">
                <div class="face-slot-row face-slot-row-head">
                  <span>名称</span>
                  <span>开始</span>
                  <span>结束</span>
                  <span />
                </div>
                <div v-for="(slot, index) in slotDraft" :key="slot.key" class="face-slot-row">
                  <input v-model="slot.label" class="face-input" placeholder="时段名称" />
                  <input v-model="slot.start" class="face-input" placeholder="HH:mm" inputmode="numeric" />
                  <input v-model="slot.end" class="face-input" placeholder="HH:mm" inputmode="numeric" />
                  <button class="face-slot-remove" type="button" aria-label="删除时段" @click="removeSlotDraft(index)">×</button>
                </div>
                <div class="face-slot-actions">
                  <button class="face-text-button" type="button" :disabled="lastSlotAtEnd" @click="addSlotDraft">添加时段</button>
                  <button class="face-text-button" type="button" @click="resetSlotDraft">使用全局默认</button>
                </div>
                <p class="face-form-note">
                  {{ slotsCustom ? '当前使用本终端独立时段，保存在服务端，仅影响当前设备。' : '当前沿用全局考勤时段；保存后改为本终端独立时段。' }}
                </p>
                <p class="face-form-note">时段不重叠且至少保留一个。</p>
                <p v-if="slotError" class="face-form-error">{{ slotError }}</p>
              </template>
            </div>

            <p class="face-form-note">
              设备 Token 和 HMAC 密钥在后台「设备」页创建或重置凭据时显示一次，仅保存在当前浏览器；不同浏览器可以分别注册。重复打卡由服务端按时段查重。
            </p>
            <p v-if="formError" class="face-form-error">{{ formError }}</p>

            <div class="face-form-actions">
              <button v-if="config" class="face-text-button is-danger" type="button" @click="unregisterBrowser">
                注销此浏览器
              </button>
              <span class="face-form-spacer" />
              <button v-if="config" class="face-button" type="button" @click="closeSettings">取消</button>
              <button class="face-button is-primary" type="submit" :disabled="saving || slotLoading">
                {{ saving ? '验证中…' : config ? '保存并启用' : '验证并注册' }}
              </button>
            </div>
          </form>
        </section>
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
  background:
    linear-gradient(180deg, rgba(3, 7, 18, 0.68) 0%, transparent 24%, transparent 66%, rgba(3, 7, 18, 0.82) 100%);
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

.face-brand span:not(.face-live-dot) {
  display: block;
  margin-top: 2px;
  color: rgba(248, 250, 252, 0.66);
  font-size: 11px;
}

.face-live-dot {
  width: 9px;
  height: 9px;
  flex: 0 0 9px;
  border-radius: 50%;
  background: #64748b;
  box-shadow: 0 0 0 4px rgba(100, 116, 139, 0.18);
}

.face-live-dot.is-online {
  background: #22c55e;
  box-shadow: 0 0 0 4px rgba(34, 197, 94, 0.18);
}

.face-live-dot.is-error {
  background: #f87171;
  box-shadow: 0 0 0 4px rgba(248, 113, 113, 0.18);
}

.face-top-actions {
  display: flex;
  align-items: center;
  gap: 8px;
}

.face-pill {
  padding: 4px 9px;
  border: 1px solid rgba(34, 197, 94, 0.35);
  border-radius: 999px;
  background: rgba(22, 101, 52, 0.45);
  color: #bbf7d0;
  font-size: 11px;
  white-space: nowrap;
}

.face-pill.is-offline {
  border-color: rgba(248, 113, 113, 0.35);
  background: rgba(127, 29, 29, 0.45);
  color: #fecaca;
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
  font-size: 11px;
}

.face-clock strong {
  font-size: 18px;
  font-weight: 650;
  letter-spacing: 0.03em;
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

.face-center {
  position: absolute;
  z-index: 2;
  inset: 72px 0 120px;
  display: grid;
  place-items: center;
  pointer-events: none;
}

.face-camera-message {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 12px;
  max-width: min(520px, 80vw);
  padding: 16px 20px;
  border: 1px solid rgba(248, 250, 252, 0.14);
  border-radius: 12px;
  background: rgba(5, 10, 22, 0.6);
  text-align: center;
  pointer-events: auto;
}

.face-camera-message.is-subtle {
  padding: 8px 12px;
  color: rgba(248, 250, 252, 0.65);
  font-size: 12px;
}

.face-bottom {
  position: absolute;
  z-index: 2;
  left: 50%;
  bottom: 38px;
  width: min(680px, calc(100% - 32px));
  transform: translateX(-50%);
}

.face-result,
.face-idle {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 14px 18px;
  border: 1px solid rgba(248, 250, 252, 0.16);
  border-radius: 16px;
  background: rgba(6, 12, 24, 0.76);
  box-shadow: 0 16px 38px rgba(0, 0, 0, 0.35);
  backdrop-filter: blur(14px);
}

.face-result.is-success {
  border-color: rgba(34, 197, 94, 0.55);
  background: rgba(5, 35, 20, 0.78);
}

.face-result.is-error {
  border-color: rgba(248, 113, 113, 0.5);
  background: rgba(45, 12, 16, 0.78);
}

.face-result.is-info {
  border-color: rgba(56, 189, 248, 0.45);
}

.face-result-mark {
  display: grid;
  place-items: center;
  width: 38px;
  height: 38px;
  flex: 0 0 38px;
  border-radius: 50%;
  background: rgba(248, 250, 252, 0.12);
  font-size: 21px;
  font-weight: 700;
}

.face-result.is-success .face-result-mark {
  background: rgba(34, 197, 94, 0.2);
  color: #86efac;
}

.face-result.is-error .face-result-mark {
  background: rgba(248, 113, 113, 0.2);
  color: #fca5a5;
}

.face-result strong {
  font-size: 19px;
  font-weight: 650;
}

.face-result p {
  margin-top: 2px;
  color: rgba(248, 250, 252, 0.72);
  font-size: 13px;
}

.face-idle {
  justify-content: center;
  padding: 12px 18px;
  color: rgba(248, 250, 252, 0.78);
  font-size: 13px;
}

.face-scan-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: #64748b;
}

.face-scan-dot.is-active {
  background: #38bdf8;
  box-shadow: 0 0 0 4px rgba(56, 189, 248, 0.18);
}

.face-bottom-actions {
  position: absolute;
  z-index: 2;
  right: 18px;
  bottom: 16px;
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

.face-device-state {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  margin-bottom: 14px;
  padding: 8px 10px;
  border: 1px solid rgba(248, 250, 252, 0.1);
  border-radius: 8px;
  background: rgba(248, 250, 252, 0.04);
  font-size: 12px;
}

.face-device-state .muted {
  color: rgba(248, 250, 252, 0.5);
}

.face-state-error {
  color: #fca5a5;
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

.face-slot-section {
  margin-top: 2px;
  padding: 10px;
  border: 1px solid rgba(248, 250, 252, 0.1);
  border-radius: 10px;
  background: rgba(248, 250, 252, 0.035);
}

.face-slot-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 10px;
  margin-bottom: 8px;
}

.face-slot-head strong {
  font-size: 12px;
  font-weight: 600;
}

.face-slot-head span {
  color: rgba(248, 250, 252, 0.48);
  font-size: 11px;
  text-align: right;
}

.face-slot-row {
  display: grid;
  grid-template-columns: minmax(0, 1.5fr) minmax(78px, 0.7fr) minmax(78px, 0.7fr) 30px;
  gap: 6px;
  margin-bottom: 6px;
}

.face-slot-row-head {
  margin-bottom: 3px;
  color: rgba(248, 250, 252, 0.48);
  font-size: 10px;
}

.face-slot-row .face-input {
  padding: 7px 8px;
  font-size: 12px;
}

.face-slot-remove {
  width: 30px;
  height: 30px;
  align-self: center;
  border: 1px solid rgba(248, 113, 113, 0.3);
  border-radius: 7px;
  background: rgba(127, 29, 29, 0.24);
  color: #fca5a5;
  font-size: 17px;
  line-height: 1;
  cursor: pointer;
}

.face-slot-actions {
  display: flex;
  align-items: center;
  gap: 14px;
  margin: 2px 0 4px;
}

.face-slot-actions .face-text-button:disabled {
  opacity: 0.45;
  cursor: default;
}

.face-slot-section .face-form-note {
  margin-top: 2px;
}

.face-slot-section .face-form-error {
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

  .face-bottom {
    bottom: 58px;
  }
}
</style>
