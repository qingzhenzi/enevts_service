/**
 * 实时人脸检测 + 自动 1:1 + 独立录入模式。
 *
 * - MediaPipe FaceLandmarker 只在浏览器做“检测/框/姿态/表情”，身份仍由后端票据+回执判定。
 * - L2 下只做 1:1（卡号/工号先定位人员）；1:N 不在这里开放。
 * - 自动核验失败不会停止循环；录入模式是单独覆盖层，不混在核验里。
 */
import { FilesetResolver, FaceLandmarker } from '/vendor/mediapipe/vision_bundle.mjs'

const $ = (id) => document.getElementById(id)

const el = {
  video: $('video'),
  overlay: $('faceOverlay'),
  liveState: $('liveState'),
  liveUid: $('liveUid'),
  liveMode: $('liveMode'),
  liveToggle: $('liveToggle'),
  liveHint: $('liveHint'),
  openEnroll: $('openEnrollMode'),
  result: $('result'),
  resultTitle: $('resultTitle'),
  resultStage: $('resultStage'),
  resultMessage: $('resultMessage'),
  resultDetails: $('resultDetails'),
  overlayPanel: $('enrollOverlay'),
  closeEnroll: $('closeEnrollMode'),
  enrollPrompt: $('enrollPrompt'),
  enrollSteps: $('enrollSteps'),
  enrollCode: $('liveEnrollCode'),
  enrollUid: $('liveEnrollUid'),
  startEnroll: $('startEnrollMode'),
  enrollBar: $('enrollBar'),
  enrollMsg: $('enrollMsg'),
  enrollPreview: $('enrollPreview'),
  enrollOpenCamera: $('enrollOpenCamera'),
  enrollHelp: $('enrollHelp'),
}

const state = {
  landmarker: null,
  modelState: 'loading',
  autoEnabled: true,
  verifyMode: 'verify',
  busy: false,
  cooldownUntil: 0,
  stable: 0,
  lastBox: null,
  lastPose: null,
  lastResult: null,
  lastDetect: 0,
  videoReady: false,
  auto: {
    frames: [],
    views: { front: 0, left: 0, right: 0 },
    lastYaw: { front: null, left: null, right: null },
    lastSeen: 0,
    lastCaptureAt: 0,
    active: false,
  },
  enroll: {
    active: false,
    step: 0,
    need: 0,
    frames: [],
    prepared: false,
    code: '',
    uid: '',
    sideSign: 0,
    stepStartedAt: 0,
    lastCaptureAt: 0,
  },
}

const STEPS = [
  { key: 'front', label: '正对镜头', need: 3, prompt: '正对镜头，保持 1 秒' },
  { key: 'left', label: '左转', need: 3, prompt: '缓慢向左转头，露出侧脸' },
  { key: 'right', label: '右转', need: 3, prompt: '缓慢向右转头，露出另一侧' },
  { key: 'smile', label: '微笑/张嘴', need: 2, prompt: '微笑或张嘴 1 秒' },
]

// 识别也要求多角度：正/左/右各 2 帧，再交给后端做多帧共识。
const AUTO_STEPS = [
  { key: 'front', label: '正对', need: 2, prompt: '自动核验：请正对镜头' },
  { key: 'left', label: '左转', need: 2, prompt: '自动核验：请向左转头' },
  { key: 'right', label: '右转', need: 2, prompt: '自动核验：请向右转头' },
]

const captureCanvas = document.createElement('canvas')
captureCanvas.hidden = true
document.body.append(captureCanvas)

function setLiveState(text, cls = '') {
  el.liveState.textContent = text
  el.liveState.className = `pill ${cls}`.trim()
}

function setHint(text) {
  el.liveHint.textContent = text
}

function setResult(style, title, stage, message) {
  el.result.className = `result ${style}`
  el.resultTitle.textContent = title
  el.resultStage.textContent = stage
  el.resultMessage.textContent = message
  if (el.resultDetails) {
    el.resultDetails.replaceChildren()
    el.resultDetails.hidden = true
  }
}

function personLabel() {
  if (state.lastResult?.verified && state.lastResult.person?.name) {
    return `已通过 · ${state.lastResult.person.name}`
  }
  if (state.lastResult && state.lastResult.ok === false) return '未通过'
  return '检测到人脸'
}

function burstConfig() {
  const value = Number(window.__SIM_CONFIG?.burstFrames ?? 6)
  return Number.isInteger(value) && value >= 1 && value <= 12 ? value : 6
}

/** 设备多帧策略以控制面 meta 为准（/api/config 下发）；off 只能交单帧 */
function frameMode() {
  const mode = window.__SIM_CONFIG?.frameMode
  return mode === 'optional' || mode === 'required' ? mode : 'off'
}

function singleFrameDevice() {
  return frameMode() === 'off'
}

/** 把主预览的视频流镜像到录入弹层里，录入时能实时看到自己 */
function syncEnrollPreview() {
  const preview = el.enrollPreview
  if (!preview) return
  const stream = el.video.srcObject || null
  if (preview.srcObject !== stream) preview.srcObject = stream
  if (stream) preview.play().catch(() => {})
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function videoReady() {
  return Boolean(el.video.srcObject && el.video.readyState >= 2 && el.video.videoWidth > 0)
}

async function loadModel() {
  try {
    console.info('[live] fileset start')
    const fileset = await FilesetResolver.forVisionTasks('/vendor/mediapipe/wasm')
    console.info('[live] fileset ready')
    for (const delegate of ['CPU']) {
      try {
        console.info('[live] createFromOptions start', delegate)
        state.landmarker = await FaceLandmarker.createFromOptions(fileset, {
          baseOptions: {
            modelAssetPath: '/models/face_landmarker.task',
            delegate,
          },
          runningMode: 'VIDEO',
          numFaces: 2,
          outputFaceBlendshapes: true,
          outputFacialTransformationMatrixes: true,
        })
        console.info('[live] createFromOptions ready', delegate)
        state.modelState = delegate
        setLiveState('检测就绪', 'level')
        setHint('打开摄像头、填写卡号/工号后自动识别；失败会继续尝试，不中断。')
        return
      } catch (error) {
        console.warn('FaceLandmarker delegate failed', delegate, error)
      }
    }
  } catch (error) {
    console.warn('FaceLandmarker init failed', error)
  }
  state.modelState = 'unavailable'
  setLiveState('检测不可用', 'danger')
  setHint('浏览器人脸模型加载失败；可继续使用手动按钮，或刷新页面重试。')
  document.body.classList.remove('live-mode')
}

function matrixPose(matrix) {
  if (!matrix || !Array.isArray(matrix.data) || matrix.data.length < 16) return null
  const d = matrix.data
  // MediaPipe 返回 4x4；按行主序近似读取旋转部分，符号只用于 UI 引导。
  const r00 = d[0], r10 = d[1], r20 = d[2]
  const r21 = d[6], r22 = d[10]
  const yaw = Math.atan2(-r20, Math.hypot(r00, r10)) * 180 / Math.PI
  const pitch = Math.atan2(r21, r22) * 180 / Math.PI
  return { yaw, pitch }
}

function nosePose(landmarks) {
  const left = landmarks[33], right = landmarks[263], nose = landmarks[1]
  if (!left || !right || !nose) return { yaw: 0, pitch: 0 }
  const span = Math.max(0.001, Math.abs(right.x - left.x))
  const yaw = ((nose.x - (left.x + right.x) / 2) / span) * 90
  const eyeMidY = (left.y + right.y) / 2
  const pitch = ((nose.y - eyeMidY) / Math.max(0.001, Math.abs(right.y - left.y) + 0.08)) * 45
  return { yaw, pitch }
}

function blendshapeMap(result, index) {
  const list = result.faceBlendshapes?.[index]?.categories
  if (!Array.isArray(list)) return {}
  const map = {}
  for (const item of list) map[item.categoryName] = item.score
  return map
}

function largestFace(result) {
  const faces = result.faceLandmarks || []
  let best = null
  for (let i = 0; i < faces.length; i += 1) {
    const points = faces[i]
    let minX = 1, minY = 1, maxX = 0, maxY = 0
    for (const p of points) {
      minX = Math.min(minX, p.x); maxX = Math.max(maxX, p.x)
      minY = Math.min(minY, p.y); maxY = Math.max(maxY, p.y)
    }
    const area = (maxX - minX) * (maxY - minY)
    if (!best || area > best.area) {
      // MediaPipe 的 4x4 矩阵在不同版本/坐标系下符号不稳定；用 5 点几何
      // 做 UI 引导更可靠。身份判定不依赖这个角度。
      const pose = nosePose(points)
      best = { index: i, points, bbox: { minX, minY, maxX, maxY }, area, pose, bs: blendshapeMap(result, i) }
    }
  }
  return best
}

function drawOverlay(face) {
  const canvas = el.overlay
  const rect = el.video.getBoundingClientRect()
  const dpr = window.devicePixelRatio || 1
  if (canvas.width !== Math.round(rect.width * dpr) || canvas.height !== Math.round(rect.height * dpr)) {
    canvas.width = Math.max(1, Math.round(rect.width * dpr))
    canvas.height = Math.max(1, Math.round(rect.height * dpr))
  }
  const ctx = canvas.getContext('2d')
  ctx.clearRect(0, 0, canvas.width, canvas.height)
  if (!face || !el.video.videoWidth) return

  const vw = el.video.videoWidth
  const vh = el.video.videoHeight
  const scale = Math.min(canvas.width / vw, canvas.height / vh)
  const ox = (canvas.width - vw * scale) / 2
  const oy = (canvas.height - vh * scale) / 2
  const x = ox + face.bbox.minX * vw * scale
  const y = oy + face.bbox.minY * vh * scale
  const w = (face.bbox.maxX - face.bbox.minX) * vw * scale
  const h = (face.bbox.maxY - face.bbox.minY) * vh * scale

  const passed = state.lastResult?.verified === true
  const color = passed ? '#22c55e' : state.lastResult?.ok === false ? '#f59e0b' : '#38bdf8'
  ctx.lineWidth = 2 * dpr
  ctx.strokeStyle = color
  ctx.strokeRect(x, y, w, h)

  const label = state.enroll.active
    ? `录入 · yaw ${(face.pose?.yaw ?? 0).toFixed(0)}°`
    : state.auto.active
      ? `核验 · 正${state.auto.views.front} 左${state.auto.views.left} 右${state.auto.views.right}`
      : personLabel()
  ctx.font = `${12 * dpr}px ui-monospace, monospace`
  const pad = 5 * dpr
  const textW = ctx.measureText(label).width
  ctx.fillStyle = 'rgba(2, 6, 12, 0.72)'
  ctx.fillRect(x, Math.max(0, y - 22 * dpr), textW + pad * 2, 18 * dpr)
  ctx.fillStyle = color
  ctx.fillText(label, x + pad, Math.max(12 * dpr, y - 9 * dpr))
}

function poseStepAccepts(stepKey, pose, bs, sideState) {
  const yaw = pose?.yaw ?? 0
  const pitch = pose?.pitch ?? 0
  const smile = Math.max(bs.mouthSmileLeft ?? 0, bs.mouthSmileRight ?? 0, bs.jawOpen ?? 0)
  if (stepKey === 'front') return Math.abs(yaw) < 12
  if (stepKey === 'left' || stepKey === 'right') {
    if (Math.abs(yaw) < 18) return false
    const sign = Math.sign(yaw)
    if (sideState.sideSign === 0) {
      sideState.sideSign = sign
      return stepKey === 'left'
    }
    if (stepKey === 'left') return sign === sideState.sideSign
    return sign !== sideState.sideSign
  }
  if (stepKey === 'smile') return smile > 0.35
  return false
}

function stepAccepts(stepKey, pose, bs) {
  return poseStepAccepts(stepKey, pose, bs, state.enroll)
}

function renderEnrollSteps() {
  el.enrollSteps.replaceChildren()
  const steps = singleFrameDevice() ? STEPS.slice(0, 1) : STEPS
  steps.forEach((step, index) => {
    const chip = document.createElement('span')
    chip.className = `enroll-step ${index < state.enroll.step ? 'done' : index === state.enroll.step ? 'active' : ''}`
    chip.textContent = `${index + 1}. ${step.label}`
    el.enrollSteps.append(chip)
  })
  const done = state.enroll.step
  el.enrollBar.style.width = `${Math.round((done / steps.length) * 100)}%`
  const current = steps[state.enroll.step]
  el.enrollPrompt.textContent = singleFrameDevice()
    ? (current ? '单帧设备：正对镜头，采集 1 帧' : '采集完成，正在提交登记…')
    : (current ? current.prompt : '采集完成，正在提交登记…')
}

function openEnrollMode() {
  el.overlayPanel.hidden = false
  state.autoEnabled = false
  state.enroll.active = false
  state.enroll.step = 0
  state.enroll.need = singleFrameDevice() ? 1 : STEPS[0].need
  state.enroll.frames = []
  state.enroll.prepared = false
  state.enroll.sideSign = 0
  el.enrollUid.value = el.liveUid.value.trim()
  el.enrollMsg.textContent = ''
  el.enrollBar.style.width = '0%'
  syncEnrollPreview()
  if (el.enrollHelp) {
    el.enrollHelp.textContent = singleFrameDevice()
      ? '单帧设备（frameMode=off）：只采正面 1 帧，不需要转头或表情。'
      : '录入会引导：正对 → 左转 → 右转 → 微笑/张嘴。每一步自动判断，不需要手动抓拍。'
  }
  if (!videoReady()) {
    el.enrollMsg.textContent = '还没打开摄像头，点上方「打开摄像头」开始预览。'
  }
  renderEnrollSteps()
  setLiveState('录入模式', 'mode')
}

function closeEnrollMode() {
  el.overlayPanel.hidden = true
  state.enroll.active = false
  state.autoEnabled = true
  if (el.enrollPreview) el.enrollPreview.srcObject = null
  state.cooldownUntil = Date.now() + 800
  setLiveState('自动识别', 'level')
  setHint('已退出录入模式，继续自动识别。')
}

function captureOne() {
  const vw = el.video.videoWidth
  const vh = el.video.videoHeight
  if (!vw || !vh) return null
  const scale = Math.min(1, 960 / Math.max(vw, vh))
  captureCanvas.width = Math.max(1, Math.round(vw * scale))
  captureCanvas.height = Math.max(1, Math.round(vh * scale))
  const ctx = captureCanvas.getContext('2d')
  ctx.drawImage(el.video, 0, 0, captureCanvas.width, captureCanvas.height)
  return captureCanvas.toDataURL('image/jpeg', 0.86)
}

async function enrollAdvance() {
  const step = STEPS[state.enroll.step]
  if (!step) return
  const image = captureOne()
  if (image && image !== state.enroll.frames[state.enroll.frames.length - 1]) {
    state.enroll.frames.push(image)
    state.enroll.lastCaptureAt = performance.now()
  }
  // 单帧设备（frameMode=off）：人脸服务只收 1 帧，采完正面直接提交登记。
  if (singleFrameDevice()) {
    state.enroll.step = STEPS.length
    await submitEnrollment()
    return
  }
  state.enroll.step += 1
  if (state.enroll.step >= STEPS.length) {
    await submitEnrollment()
    return
  }
  // left 的符号保留给 right 做“反方向”判断；right 完成后再清空。
  if (STEPS[state.enroll.step]?.key !== 'right') state.enroll.sideSign = 0
  state.enroll.need = STEPS[state.enroll.step].need
  state.enroll.stepStartedAt = performance.now()
  renderEnrollSteps()
}

async function submitEnrollment() {
  state.enroll.active = false
  setLiveState('提交登记', 'busy')
  el.enrollPrompt.textContent = singleFrameDevice()
    ? '已采集 1 帧，正在提交…'
    : '已采集正/左/右/表情，正在提交…'
  el.enrollBar.style.width = '100%'
  try {
    const body = singleFrameDevice()
      ? { image: state.enroll.frames[0], code: state.enroll.code, personUid: state.enroll.uid }
      : { images: state.enroll.frames, code: state.enroll.code, personUid: state.enroll.uid }
    const response = await fetch('/api/enroll', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
    const data = await response.json().catch(() => null)
    if (response.ok && data?.enrolled) {
      el.enrollMsg.textContent = '登记成功，正在返回自动核验…'
      setLiveState('登记成功', 'level')
      setTimeout(closeEnrollMode, 1200)
      return
    }
    el.enrollMsg.textContent = `登记失败：${data?.message || data?.code || response.status}`
    setLiveState('登记失败', 'danger')
  } catch (error) {
    el.enrollMsg.textContent = `登记失败：${error.message}`
    setLiveState('登记失败', 'danger')
  }
}

function startEnrollment() {
  const code = el.enrollCode.value.trim()
  const uid = el.enrollUid.value.trim()
  if (!code || !uid) {
    el.enrollMsg.textContent = '登记码和卡号/工号都要填写。'
    return
  }
  syncEnrollPreview()
  if (!videoReady()) {
    el.enrollMsg.textContent = '还没有摄像头画面：请先点上方「打开摄像头」。'
    return
  }
  state.enroll.code = code
  state.enroll.uid = uid
  state.enroll.step = 0
  state.enroll.need = singleFrameDevice() ? 1 : STEPS[0].need
  state.enroll.frames = []
  state.enroll.sideSign = 0
  state.enroll.active = true
  state.enroll.stepStartedAt = performance.now()
  state.enroll.lastCaptureAt = 0
  el.enrollMsg.textContent = singleFrameDevice()
    ? '单帧设备：正对镜头，采集 1 帧后提交登记。'
    : '开始后按提示转头，每一步需要保持约 1 秒。'
  renderEnrollSteps()
  setLiveState('采集中', 'busy')
}

function autoView(pose) {
  const yaw = pose?.yaw ?? 0
  if (Math.abs(yaw) < 12) return 'front'
  if (yaw <= -15) return 'left'
  if (yaw >= 15) return 'right'
  return null
}

function autoProgressText() {
  if (singleFrameDevice()) return '单帧设备：待采集'
  const v = state.auto.views
  return `正面 ${v.front}/2 · 左侧 ${v.left}/2 · 右侧 ${v.right}/2`
}

function resetAutoSession() {
  state.auto.frames = []
  state.auto.views = { front: 0, left: 0, right: 0 }
  state.auto.lastYaw = { front: null, left: null, right: null }
  state.auto.lastCaptureAt = 0
  state.auto.active = false
}

function startAutoSession() {
  resetAutoSession()
  state.auto.active = true
  state.lastResult = null
  setHint(singleFrameDevice()
    ? '单帧设备（frameMode=off）：正对镜头自动采集 1 帧并核验。'
    : '自动采集：自然转动头部即可，正面/左侧/右侧各 2 帧后自动核验。')
  setLiveState('自动采集中', 'level')
}

async function submitAutoVerification(images) {
  if (state.busy) return
  state.busy = true
  state.auto.active = false
  setLiveState('识别中', 'busy')
  const single = images.length === 1
  setResult(
    'running',
    single ? '核验中…' : '多角度核验中…',
    'auto',
    single ? '正在请求控制面。' : '正/左/右已采集，正在请求控制面。',
  )
  const uid = el.liveUid.value.trim()
  const identify = state.verifyMode === 'identify'
  try {
    const body = identify
      ? (images.length > 1 ? { images } : { image: images[0] })
      : (images.length > 1 ? { images, personUid: uid } : { image: images[0], personUid: uid })
    const response = await fetch(identify ? '/api/identify' : '/api/verify', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
    const data = await response.json().catch(() => null)
    state.lastResult = data
    if (response.ok && data?.verified) {
      setLiveState('已通过', 'level')
      setResult('pass', '通过', 'auto', `${single ? '' : '多角度 '}${state.verifyMode === 'identify' ? '1:N 识别' : '1:1 核验'}通过${data.person?.name ? `：${data.person.name}` : ''}`)
      state.cooldownUntil = Date.now() + 4000
    } else if (data?.code === 'unknown_person') {
      setLiveState('卡号不存在', 'danger')
      setResult('error', '卡号不存在', 'auto', '1:1 的卡号/工号没有对应人员；请用 1001，或切换到「1:N 人脸识别」。')
      state.cooldownUntil = Date.now() + 5000
    } else if (data?.code === 'face_not_enrolled') {
      setLiveState('未登记', 'danger')
      setResult('error', '未登记', 'auto', '该卡号/工号没有人脸模板，请进入录入模式登记。')
      state.cooldownUntil = Date.now() + 8000
    } else {
      setLiveState('未通过', 'danger')
      setResult('fail', '未通过', 'auto', data?.message || (single ? '未匹配，继续尝试或使用卡/PIN。' : '多角度未全部匹配，继续尝试或使用卡/PIN。'))
      state.cooldownUntil = Date.now() + 2500
    }
  } catch (error) {
    setLiveState('重试中', 'danger')
    setResult('error', single ? '核验失败' : '多角度核验失败', 'auto', error.message)
    state.cooldownUntil = Date.now() + 3000
  } finally {
    state.busy = false
    resetAutoSession()
  }
}

function handleAuto(face) {
  if (!state.autoEnabled || state.busy || state.enroll.active || Date.now() < state.cooldownUntil) return
  if (state.verifyMode === 'verify' && !el.liveUid.value.trim()) {
    setHint('请先填写卡号/工号；L2 只做卡/PIN + 1:1。')
    return
  }
  if (!state.auto.active) startAutoSession()

  // 单帧设备：只允许 1 帧，正对镜头采 1 帧就提交；不要等左/右角度。
  if (singleFrameDevice()) {
    const front = autoView(face.pose)
    if (!front) {
      setHint(`单帧设备：请正对镜头（当前 yaw ${(face.pose?.yaw ?? 0).toFixed(0)}°）`)
      return
    }
    if (front !== 'front') {
      setHint('单帧设备：请正对镜头，无需转头。')
      return
    }
    const now = performance.now()
    if (now - state.auto.lastCaptureAt < 200) return
    const frame = captureOne()
    if (!frame) return
    state.auto.lastCaptureAt = now
    setLiveState('识别中', 'busy')
    submitAutoVerification([frame]).catch((error) => {
      state.busy = false
      state.cooldownUntil = Date.now() + 3000
      setLiveState('重试中', 'danger')
      setHint(`核验失败：${error.message}`)
    })
    return
  }

  const view = autoView(face.pose)
  if (!view) {
    setHint(`请自然转动头部（当前 yaw ${(face.pose?.yaw ?? 0).toFixed(0)}°）；${autoProgressText()}`)
    return
  }
  if (state.auto.views[view] >= 2) {
    setHint(`${autoProgressText()}；已够，继续等其它角度或自动提交。`)
  } else {
    // 采集触发是“角度变化”，不是定时器：
    // 同一角度第二次采集必须与上次 yaw 至少差 4°（侧面 5°），
    // 220ms 只作为去抖/防重复 JPEG 的下限。
    const yaw = face.pose?.yaw ?? 0
    const lastYaw = state.auto.lastYaw[view]
    const minDelta = view === 'front' ? 4 : 5
    if (lastYaw !== null && Math.abs(yaw - lastYaw) < minDelta) {
      setHint(`${autoProgressText()}；请再稍微转动一点（${view} 已采角度 ${lastYaw.toFixed(0)}°）`)
      return
    }
    const now = performance.now()
    if (now - state.auto.lastCaptureAt < 180) return
    const frame = captureOne()
    if (!frame) return
    if (frame === state.auto.frames[state.auto.frames.length - 1]) {
      setHint(`${autoProgressText()}；画面还没变化，稍等再采。`)
      return
    }
    state.auto.lastCaptureAt = now
    state.auto.lastYaw[view] = yaw
    state.auto.frames.push(frame)
    state.auto.views[view] += 1
    setLiveState('自动采集中', 'busy')
    setHint(`${autoProgressText()}；当前 ${view} yaw ${yaw.toFixed(0)}°`)
  }

  if (state.auto.views.front >= 2 && state.auto.views.left >= 2 && state.auto.views.right >= 2) {
    const images = state.auto.frames.slice()
    submitAutoVerification(images).catch((error) => {
      state.busy = false
      state.cooldownUntil = Date.now() + 3000
      setLiveState('重试中', 'danger')
      setHint(`多角度核验失败：${error.message}`)
    })
  }
}

function handleEnrollment(face) {
  if (!state.enroll.active || !face) return
  const step = STEPS[state.enroll.step]
  if (!step) return
  const elapsed = performance.now() - state.enroll.stepStartedAt
  const ok = stepAccepts(step.key, face.pose, face.bs)
  if (!ok || elapsed < 650) {
    el.enrollMsg.textContent = elapsed < 650
      ? `${step.label}：请保持姿势…`
      : `${step.label}：请按提示调整（yaw ${(face.pose?.yaw ?? 0).toFixed(0)}°）`
    return
  }
  state.enroll.need -= 1
  el.enrollMsg.textContent = `${step.label}：yaw ${(face.pose?.yaw ?? 0).toFixed(0)}° · 再保持 ${Math.max(0, state.enroll.need)} 帧…`
  if (state.enroll.need <= 0) {
    enrollAdvance().catch((error) => {
      el.enrollMsg.textContent = `录入失败：${error.message}`
      state.enroll.active = false
      setLiveState('录入失败', 'danger')
    })
  }
}

function handleFace(face, ts) {
  if (!face) {
    state.stable = 0
    state.lastBox = null
    state.lastPose = null
    drawOverlay(null)
    if (state.enroll.active) {
      el.enrollMsg.textContent = '未检测到人脸：请正对镜头，保证光线充足'
    } else {
      setLiveState('未检测到人脸', 'danger')
      if (state.auto.active && performance.now() - state.auto.lastSeen > 2000) {
        resetAutoSession()
        setHint('未检测到人脸；请正对镜头，自动核验会重新开始。')
      }
    }
    return
  }
  state.lastBox = face.bbox
  state.lastPose = face.pose
  drawOverlay(face)

  if (state.enroll.active) {
    setLiveState('采集中', 'busy')
    handleEnrollment(face)
    return
  }

  state.auto.lastSeen = performance.now()
  if (state.autoEnabled) {
    handleAuto(face)
  } else {
    setLiveState('检测到人脸', 'level')
  }
}

function loop(ts) {
  if (state.landmarker && videoReady() && ts - state.lastDetect >= 70) {
    state.lastDetect = ts
    try {
      const result = state.landmarker.detectForVideo(el.video, ts)
      handleFace(largestFace(result), ts)
    } catch (error) {
      console.warn('detect failed', error)
    }
  } else if (!videoReady()) {
    drawOverlay(null)
  }
  requestAnimationFrame(loop)
}

async function init() {
  document.body.classList.add('live-mode')
  setLiveState('模型加载中', 'busy')
  el.liveUid.value = el.enrollUid.value || 'DEMO-1'
  try {
    const response = await fetch('/api/config')
    const config = await response.json()
    window.__SIM_CONFIG = config
    if (config.personUid) el.liveUid.value = config.personUid
    if (config.securityLevel === 'L2') {
      el.liveMode.value = 'verify'
      el.liveMode.querySelector('option[value="identify"]')?.setAttribute('disabled', 'disabled')
      setHint('L2：自动核验走卡/PIN + 1:1；1:N 已关闭。')
    } else {
      setHint('L1：可切换 1:1 或 1:N；1:N 只建议小 gallery。')
    }
  } catch { /* 忽略 */ }

  el.liveToggle.addEventListener('click', () => {
    state.autoEnabled = !state.autoEnabled
    el.liveToggle.textContent = state.autoEnabled ? '暂停自动识别' : '继续自动识别'
    setLiveState(state.autoEnabled ? '自动识别' : '已暂停', state.autoEnabled ? 'level' : 'danger')
    setHint(state.autoEnabled ? '自动识别已开启；失败会继续尝试。' : '自动识别已暂停；可点击继续。')
  })
  el.liveMode.addEventListener('change', () => {
    state.verifyMode = el.liveMode.value === 'identify' ? 'identify' : 'verify'
    resetAutoSession()
    state.lastResult = null
    state.cooldownUntil = 0
    setHint(state.verifyMode === 'identify'
      ? '1:N 自动识别：不需要卡号，正/左/右多角度后自动检索。'
      : '1:1 自动核验：卡号/工号先定位人员，再做正/左/右多角度。')
  })
  el.openEnroll.addEventListener('click', openEnrollMode)
  el.closeEnroll.addEventListener('click', closeEnrollMode)
  el.startEnroll.addEventListener('click', startEnrollment)
  el.enrollOpenCamera?.addEventListener('click', () => {
    try {
      window.__SIM_OPEN_CAMERA__?.()
    } catch (error) {
      el.enrollMsg.textContent = `打开摄像头失败：${error.message}`
    }
  })
  el.video.addEventListener('loadedmetadata', () => {
    state.videoReady = true
    syncEnrollPreview()
  })
  el.video.addEventListener('play', () => {
    state.videoReady = true
    syncEnrollPreview()
  })
  el.video.addEventListener('emptied', () => {
    if (el.enrollPreview) el.enrollPreview.srcObject = null
  })

  setResult('idle', '自动核验', 'idle', '打开摄像头后自动检测；填好卡号/工号，人脸稳定就会自动核验。')
  await loadModel()
  requestAnimationFrame(loop)
}

window.__LIVE__ = state

init().catch((error) => {
  console.error(error)
  setLiveState('初始化失败', 'danger')
  setHint(`实时检测初始化失败：${error.message}`)
})
