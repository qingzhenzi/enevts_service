const $ = (id) => document.getElementById(id)

const els = {
  labelText: $('labelText'),
  levelBadge: $('levelBadge'),
  irBadge: $('irBadge'),
  modeBadge: $('modeBadge'),
  connStatus: $('connStatus'),
  deviceInfo: $('deviceInfo'),
  modeInfo: $('modeInfo'),
  securityInfo: $('securityInfo'),
  irInfo: $('irInfo'),
  burstInfo: $('burstInfo'),
  personUidInfo: $('personUidInfo'),
  controlPlaneInfo: $('controlPlaneInfo'),
  deviceSelect: $('deviceSelect'),
  refreshDevices: $('refreshDevices'),
  startCamera: $('startCamera'),
  startScreen: $('startScreen'),
  stopStream: $('stopStream'),
  sourceState: $('sourceState'),
  video: $('video'),
  videoPlaceholder: $('videoPlaceholder'),
  snapshot: $('snapshot'),
  snapshotMeta: $('snapshotMeta'),
  canvas: $('canvas'),
  irSection: $('irSection'),
  irState: $('irState'),
  irDeviceSelect: $('irDeviceSelect'),
  refreshIrDevices: $('refreshIrDevices'),
  startIrCamera: $('startIrCamera'),
  stopIrStream: $('stopIrStream'),
  irVideo: $('irVideo'),
  irVideoPlaceholder: $('irVideoPlaceholder'),
  irSnapshot: $('irSnapshot'),
  irSnapshotMeta: $('irSnapshotMeta'),
  irCanvas: $('irCanvas'),
  heartbeat: $('heartbeat'),
  verify: $('verify'),
  identify: $('identify'),
  enroll: $('enroll'),
  enrollCode: $('enrollCode'),
  enrollPersonUid: $('enrollPersonUid'),
  autoNote: $('autoNote'),
  irGuardNote: $('irGuardNote'),
  result: $('result'),
  resultTitle: $('resultTitle'),
  resultStage: $('resultStage'),
  resultMessage: $('resultMessage'),
  resultDetails: $('resultDetails'),
}

const state = {
  config: null,
  stream: null,
  source: 'none',
  irStream: null,
  cameraCount: 0,
  busy: false,
  heartbeatBusy: false,
  autoTimer: null,
  lastHeartbeat: null,
}

const MODE_LABELS = {
  verify: '1:1',
  identify: '1:N',
  both: '1:1 + 1:N',
}

const IR_MODE_LABELS = {
  off: '关闭',
  optional: '可选',
  required: '必需',
}

const FRAME_MODE_LABELS = {
  off: '关闭（单帧兼容）',
  optional: '可选',
  required: '必需',
}

const MAX_BURST_FRAMES = 12

const DECISION_LABELS = {
  match: '匹配',
  no_match: '未匹配',
  identified: '已识别',
  enrolled: '已登记',
}

const TIMING_LABELS = {
  heartbeatMs: '心跳',
  challengeMs: '换票',
  faceMs: '人脸服务',
  resultMs: '交回执',
  checkinMs: '打卡记录',
  totalMs: '总计',
}

function mode() {
  return state.config?.mode ?? 'verify'
}

function securityLevel() {
  return state.config?.securityLevel === 'L2' ? 'L2' : 'L1'
}

function irMode() {
  return state.config?.irMode ?? 'off'
}

function irEnabled() {
  return irMode() !== 'off'
}

function irRequired() {
  return securityLevel() === 'L2' && irMode() === 'required'
}

function frameMode() {
  return state.config?.frameMode ?? 'off'
}

/** off 强制 1 帧；其余模式用服务端下发值（1..12）。 */
function burstFrames() {
  if (frameMode() === 'off') return 1
  const value = Number(state.config?.burstFrames)
  return Number.isInteger(value) && value >= 1 && value <= MAX_BURST_FRAMES ? value : 1
}

function burstIntervalMs() {
  const value = Number(state.config?.burstIntervalMs)
  return Number.isInteger(value) && value >= 0 && value <= 1000 ? value : 120
}

/** IR required 但未打开时，返回可展示的阻断原因；否则 null。 */
function irBlockedReason() {
  if (!irRequired() || state.irStream) return null
  if (state.cameraCount === 0) {
    return 'L2 + IR required：未检测到 IR 摄像头，1:1/1:N/登记已禁用。请接入 IR 摄像头，或改为 SIM_IR_MODE=optional 过渡。'
  }
  if (state.cameraCount < 2) {
    return 'L2 + IR required：只检测到 1 路摄像头，无法同时采集 RGB + IR；打卡/识别/登记已禁用。请接入第二路 IR 摄像头。'
  }
  return 'L2 + IR required：IR 摄像头尚未打开，1:1/1:N/登记已禁用。请先点“打开 IR”。'
}

function updateIrGuard() {
  const blocked = irBlockedReason()
  if (!irEnabled()) {
    els.irGuardNote.hidden = true
    return
  }
  els.irGuardNote.hidden = false
  if (blocked) {
    els.irGuardNote.className = 'help ir-note danger'
    els.irGuardNote.textContent = blocked
    return
  }
  if (irRequired()) {
    els.irGuardNote.className = 'help ir-note ok'
    els.irGuardNote.textContent = 'L2 + IR required：IR 已打开，采集会同时上传 RGB + IR；缺少 IR 图像时 face-service 会拒绝。'
    return
  }
  if (!state.irStream) {
    els.irGuardNote.className = 'help ir-note warn'
    els.irGuardNote.textContent = 'IR 可选：当前未使用 IR，仍按 RGB 活体放行；审计/结果会标记“未使用 IR”。'
    return
  }
  els.irGuardNote.className = 'help ir-note ok'
  els.irGuardNote.textContent = 'IR 可选：IR 已打开，采集会同时上传 RGB + IR。'
}

function updateButtons() {
  const currentMode = mode()
  const busy = state.busy
  const noStream = !state.stream
  const noCode = !els.enrollCode.value.trim()
  const irBlocked = irBlockedReason() !== null

  els.verify.disabled = busy || noStream || irBlocked || currentMode === 'identify'
  els.identify.disabled = busy || noStream || irBlocked || currentMode === 'verify'
  els.enroll.disabled = busy || noStream || irBlocked || noCode
  els.heartbeat.disabled = state.heartbeatBusy
  els.stopStream.disabled = noStream
  els.startIrCamera.disabled = !irEnabled() || Boolean(state.irStream)
  els.stopIrStream.disabled = !state.irStream
  els.refreshIrDevices.disabled = !irEnabled()
  updateIrGuard()
}

function setConn(cls, text) {
  els.connStatus.className = `conn ${cls}`
  els.connStatus.textContent = text
}

function setSourceState(text) {
  els.sourceState.textContent = text
}

function applyConfig() {
  const config = state.config
  if (!config) return

  const level = securityLevel()
  const ir = irMode()

  els.labelText.textContent = config.label
  els.deviceInfo.textContent = config.label
  els.modeBadge.textContent = MODE_LABELS[config.mode] ?? config.mode
  els.modeInfo.textContent = MODE_LABELS[config.mode] ?? config.mode
  els.personUidInfo.textContent = config.personUid
  els.controlPlaneInfo.textContent = config.controlPlane
  els.controlPlaneInfo.title = config.controlPlane
  els.enrollPersonUid.placeholder = `默认 ${config.personUid}`

  els.levelBadge.textContent = level
  els.levelBadge.className = `pill level ${level.toLowerCase()}`
  els.securityInfo.textContent = level === 'L2'
    ? 'L2（卡/PIN + 人脸）'
    : 'L1（RGB + 卡/PIN）'

  els.irBadge.textContent = `IR ${ir}`
  els.irBadge.className = `pill ir ${ir}`
  els.irInfo.textContent = ir === 'off'
    ? 'off（不使用 IR）'
    : `${ir}（${IR_MODE_LABELS[ir]}）`
  els.irSection.hidden = !irEnabled()

  const burstMode = frameMode()
  const frames = burstFrames()
  const interval = burstIntervalMs()
  els.burstInfo.textContent = burstMode === 'off'
    ? '1 帧 · off'
    : `${frames} 帧 · ${interval} ms`
  els.burstInfo.title = burstMode === 'off'
    ? 'SIM_FRAME_MODE=off：强制单帧，发送 image 兼容旧终端'
    : `SIM_FRAME_MODE=${burstMode}（${FRAME_MODE_LABELS[burstMode] ?? burstMode}）：每次操作按 ${interval} ms 间隔抓 ${frames} 帧 RGB，发送 images 数组`

  if (config.autoCaptureSec > 0) {
    els.autoNote.hidden = false
    const autoKind = config.mode === 'identify' ? '1:N' : '1:1'
    els.autoNote.textContent = `自动抓拍：每 ${config.autoCaptureSec} 秒执行 ${autoKind}；手动按钮仍可用。`
  } else {
    els.autoNote.hidden = true
  }

  updateButtons()
}

async function loadConfig() {
  try {
    const response = await fetch('/api/config', { headers: { accept: 'application/json' } })
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    state.config = await response.json()
    applyConfig()
  } catch (error) {
    showResultError(`读取模拟器配置失败：${error.message}`)
  }
}

function friendlyMediaError(error) {
  const map = {
    NotAllowedError: '权限被拒绝',
    PermissionDeniedError: '权限被拒绝',
    NotFoundError: '没有找到采集设备',
    NotReadableError: '设备被占用或不可读',
    OverconstrainedError: '设备不支持所选参数',
    AbortError: '采集被取消',
    SecurityError: '浏览器安全策略拒绝采集',
  }
  return map[error?.name] ?? error?.message ?? '未知错误'
}

function populateCameraSelect(select, cameras, placeholder, excludeValue = '') {
  const current = select.value
  select.replaceChildren()
  select.add(new Option(placeholder, ''))

  let count = 0
  cameras.forEach((camera, index) => {
    if (excludeValue && camera.deviceId === excludeValue) return
    const label = camera.label || `摄像头 ${index + 1}`
    select.add(new Option(label, camera.deviceId))
    count += 1
  })

  if ([...select.options].some(option => option.value === current)) {
    select.value = current
  }
  return count
}

async function refreshDevices() {
  if (!navigator.mediaDevices?.enumerateDevices) {
    showResultError('当前浏览器不支持 enumerateDevices，请使用较新的 Chrome/Edge。')
    return
  }

  try {
    const devices = await navigator.mediaDevices.enumerateDevices()
    const cameras = devices.filter(device => device.kind === 'videoinput')
    state.cameraCount = cameras.length

    populateCameraSelect(els.deviceSelect, cameras, '默认摄像头')

    if (irEnabled()) {
      // IR 下拉排除当前 RGB 已选设备，避免误把同一路摄像头当双目。
      const rgbDeviceId = els.deviceSelect.value
      populateCameraSelect(els.irDeviceSelect, cameras, '默认 IR 摄像头', rgbDeviceId)
    }

    updateButtons()
  } catch (error) {
    showResultError(`枚举摄像头失败：${friendlyMediaError(error)}`)
  }
}

async function startCamera() {
  if (!navigator.mediaDevices?.getUserMedia) {
    showResultError('当前浏览器不支持摄像头，请使用 https 或 localhost 访问。')
    return
  }

  const deviceId = els.deviceSelect.value
  setSourceState('打开中…')
  try {
    const video = deviceId
      ? {
          deviceId: { exact: deviceId },
          width: { ideal: 1280 },
          height: { ideal: 720 },
        }
      : {
          width: { ideal: 1280 },
          height: { ideal: 720 },
        }
    const stream = await navigator.mediaDevices.getUserMedia({ video, audio: false })
    await attachStream(stream, 'camera')
    // 授权后标签才会出现，刷新一次设备列表。
    await refreshDevices()
  } catch (error) {
    setSourceState(state.stream ? (state.source === 'screen' ? '屏幕捕获' : '摄像头') : '未打开')
    showResultError(`摄像头打开失败：${friendlyMediaError(error)}`)
  }
}

async function startIrCamera() {
  if (!irEnabled()) {
    showResultError('当前配置未启用 IR（SIM_IR_MODE=off 或 L1）。')
    return
  }
  if (!navigator.mediaDevices?.getUserMedia) {
    showResultError('当前浏览器不支持摄像头，请使用 https 或 localhost 访问。')
    return
  }

  const deviceId = els.irDeviceSelect.value
  els.irState.textContent = '打开中…'
  try {
    const video = deviceId
      ? {
          deviceId: { exact: deviceId },
          width: { ideal: 640 },
          height: { ideal: 480 },
        }
      : {
          width: { ideal: 640 },
          height: { ideal: 480 },
        }
    const stream = await navigator.mediaDevices.getUserMedia({ video, audio: false })
    await attachIrStream(stream)
    // 授权后标签才会出现，刷新一次设备列表。
    await refreshDevices()
  } catch (error) {
    els.irState.textContent = state.irStream ? '已打开' : '未打开'
    showResultError(`IR 摄像头打开失败：${friendlyMediaError(error)}`)
    updateButtons()
  }
}

async function attachIrStream(stream) {
  stopIrStream(false)
  state.irStream = stream

  els.irVideo.srcObject = stream
  els.irVideoPlaceholder.hidden = true
  els.irState.textContent = '已打开'
  els.irState.className = 'pill ir-on'

  try {
    await els.irVideo.play()
  } catch {
    // 与 RGB 预览一致：autoplay 失败时保留流，用户点一下页面通常可恢复。
  }

  const track = stream.getVideoTracks()[0]
  if (track) {
    track.addEventListener('ended', () => {
      if (state.irStream === stream) stopIrStream(true)
    }, { once: true })
  }

  updateButtons()
}

function stopIrStream(notify = true) {
  const stream = state.irStream
  state.irStream = null
  if (stream) {
    for (const track of stream.getTracks()) {
      try { track.stop() } catch { /* 忽略已停止的轨道 */ }
    }
  }
  els.irVideo.srcObject = null
  els.irVideoPlaceholder.hidden = false
  els.irState.textContent = '未打开'
  els.irState.className = 'pill'
  updateButtons()
  if (notify) {
    els.resultMessage.textContent = 'IR 采集源已停止。'
  }
}

async function startScreen() {
  if (!navigator.mediaDevices?.getDisplayMedia) {
    showResultError('当前浏览器不支持屏幕捕获；scrcpy 窗口请用 Chrome/Edge。')
    return
  }

  setSourceState('选择窗口中…')
  try {
    const stream = await navigator.mediaDevices.getDisplayMedia({
      video: { frameRate: { ideal: 15, max: 30 } },
      audio: false,
    })
    await attachStream(stream, 'screen')
  } catch (error) {
    setSourceState(state.stream ? (state.source === 'screen' ? '屏幕捕获' : '摄像头') : '未打开')
    if (error?.name !== 'NotAllowedError') {
      showResultError(`屏幕捕获失败：${friendlyMediaError(error)}`)
    }
  }
}

async function attachStream(stream, source) {
  stopStream(false)
  state.stream = stream
  state.source = source

  els.video.srcObject = stream
  els.videoPlaceholder.hidden = true
  setSourceState(source === 'screen' ? '屏幕捕获' : '摄像头')

  try {
    await els.video.play()
  } catch {
    // autoplay 失败时用户点一下页面通常即可恢复，继续保留预览状态。
  }

  const track = stream.getVideoTracks()[0]
  if (track) {
    track.addEventListener('ended', () => {
      // 旧采集源的 ended 事件不能误停新采集源。
      if (state.stream === stream) stopStream(true)
    }, { once: true })
  }

  updateButtons()
  scheduleAuto()
}

function stopStream(notify = true) {
  clearAuto()
  const stream = state.stream
  // 先清空引用：track.stop() 触发的 ended 回调不应递归停流或误停新流。
  state.stream = null
  state.source = 'none'
  if (stream) {
    for (const track of stream.getTracks()) {
      try { track.stop() } catch { /* 忽略已停止的轨道 */ }
    }
  }
  els.video.srcObject = null
  els.videoPlaceholder.hidden = false
  setSourceState('未打开')
  updateButtons()
  if (notify) {
    els.resultMessage.textContent = '采集源已停止。'
  }
}

function scheduleAuto() {
  clearAuto()
  const seconds = Number(state.config?.autoCaptureSec ?? 0)
  if (!Number.isFinite(seconds) || seconds <= 0) {
    els.autoNote.hidden = true
    return
  }

  els.autoNote.hidden = false
  const autoKind = state.config.mode === 'identify' ? 'identify' : 'verify'
  els.autoNote.textContent = `自动抓拍：每 ${seconds} 秒执行 ${autoKind === 'identify' ? '1:N' : '1:1'}；手动按钮仍可用。`
  state.autoTimer = setInterval(() => {
    if (state.stream && !state.busy && !irBlockedReason() && document.visibilityState === 'visible') {
      runAction(autoKind, { auto: true })
    }
  }, seconds * 1000)
}

function clearAuto() {
  if (state.autoTimer !== null) {
    clearInterval(state.autoTimer)
    state.autoTimer = null
  }
}

function captureFrame(video, canvas, label) {
  const width = video.videoWidth
  const height = video.videoHeight
  if (!width || !height) throw new Error(`${label}预览尚未就绪，请稍候再试`)

  const scale = Math.min(1, 1280 / Math.max(width, height))
  const outputWidth = Math.max(1, Math.round(width * scale))
  const outputHeight = Math.max(1, Math.round(height * scale))

  canvas.width = outputWidth
  canvas.height = outputHeight
  const context = canvas.getContext('2d')
  if (!context) throw new Error('浏览器无法创建 canvas')
  context.drawImage(video, 0, 0, outputWidth, outputHeight)

  const dataUrl = canvas.toDataURL('image/jpeg', 0.86)
  return {
    dataUrl,
    width: outputWidth,
    height: outputHeight,
    meta: `${outputWidth}×${outputHeight} · ${Math.round(dataUrl.length / 1024)} KB`,
  }
}

/**
 * 按配置连拍 N 帧 RGB（off 时 N=1）。IR 只在第一帧抓一张，作为本次的 irImage，
 * 不随 RGB 连拍重复采集。required 模式未打开 IR 应在按钮层被拦截，这里再兜底一次。
 */
function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

async function captureBurst(onProgress) {
  if (!state.stream) throw new Error('请先打开摄像头或屏幕捕获')
  if (irRequired() && !state.irStream) {
    throw new Error('L2 + IR required：请先打开 IR 摄像头再采集')
  }

  const total = burstFrames()
  const interval = burstIntervalMs()
  const images = []
  let irImage = null

  for (let index = 0; index < total; index += 1) {
    if (index > 0) {
      await sleep(interval)
      if (!state.stream) throw new Error('采集源已停止，连拍中断')
      if (irRequired() && !state.irStream) {
        throw new Error('L2 + IR required：IR 采集已停止，连拍中断')
      }
    }

    const rgb = captureFrame(els.video, els.canvas, 'RGB ')
    els.snapshot.src = rgb.dataUrl
    els.snapshot.hidden = false
    els.snapshotMeta.textContent = total > 1
      ? `${rgb.meta} · 第 ${index + 1}/${total} 帧`
      : rgb.meta
    images.push(rgb.dataUrl)

    if (index === 0 && irEnabled() && state.irStream) {
      const ir = captureFrame(els.irVideo, els.irCanvas, 'IR ')
      els.irSnapshot.src = ir.dataUrl
      els.irSnapshot.hidden = false
      els.irSnapshotMeta.textContent = ir.meta
      irImage = ir.dataUrl
    }

    onProgress?.(index + 1, total)
  }

  return { images, irImage }
}

function setBurstProgress(done, total) {
  els.resultStage.textContent = 'capture'
  els.resultMessage.textContent = total > 1
    ? `采集中 ${done}/${total}（间隔 ${burstIntervalMs()} ms）…`
    : '采集中 1/1…'
}

async function postJson(path, body) {
  const options = { method: 'POST', headers: {} }
  if (body !== undefined) {
    options.headers['content-type'] = 'application/json'
    options.body = JSON.stringify(body)
  }

  const response = await fetch(path, options)
  let data = null
  try {
    data = await response.json()
  } catch {
    data = null
  }

  if (!data || typeof data !== 'object') {
    data = {
      ok: false,
      stage: 'http',
      verified: false,
      decision: 'error',
      message: `模拟器返回 HTTP ${response.status}`,
      code: 'sim_bad_response',
      timings: {},
    }
  }
  if (!response.ok && data.ok !== false) {
    data.ok = false
    data.stage = data.stage ?? 'http'
    data.httpStatus = response.status
  }
  return data
}

function decisionLabel(decision) {
  if (!decision) return '—'
  return DECISION_LABELS[decision] ?? decision
}

function addDetail(label, value) {
  if (value === undefined || value === null || value === '') return
  const dt = document.createElement('dt')
  dt.textContent = label
  const dd = document.createElement('dd')
  dd.textContent = String(value)
  els.resultDetails.append(dt, dd)
}

function asFrameNumber(value) {
  if (value === undefined || value === null || value === '') return null
  const number = Number(value)
  return Number.isInteger(number) && number >= 0 ? number : null
}

/** 兼容控制面把帧统计放在 data.frames 或顶层；只在服务返回时显示。 */
function frameStats(data) {
  const containers = []
  if (data && typeof data.frames === 'object' && data.frames !== null) containers.push(data.frames)
  containers.push(data)

  const pick = (keys) => {
    for (const container of containers) {
      for (const key of keys) {
        if (container && container[key] !== undefined && container[key] !== null) return container[key]
      }
    }
    return null
  }

  const frameCount = asFrameNumber(pick(['frameCount', 'count', 'total']))
  const consistentFrames = asFrameNumber(pick(['consistentFrames', 'consistent']))
  const rawConsensus = pick(['consensus'])
  const consensus = typeof rawConsensus === 'boolean' ? rawConsensus : null
  if (frameCount === null && consistentFrames === null && consensus === null) return null
  return { frameCount, consistentFrames, consensus }
}

function renderDetails(data) {
  els.resultDetails.replaceChildren()

  if (data.person) {
    const name = data.person.name || '—'
    const uid = data.person.uid || '—'
    addDetail('人员', `${name}（${uid}）`)
  }
  if (data.checkin) {
    const checkin = data.checkin
    if (checkin.ok) {
      const suffix = checkin.direction === 'out' ? '（离开）' : '（进入）'
      addDetail('打卡记录', `#${checkin.eventId ?? '—'}${suffix}`)
    } else {
      addDetail('打卡记录', `写入失败：${checkin.code || 'error'}`)
    }
  }
  if (data.decision) addDetail('判定', decisionLabel(data.decision))
  if (data.securityLevel || data.irMode) {
    addDetail('安全/IR', `${data.securityLevel ?? '—'} / ${data.irMode ?? '—'}`)
  }
  if (data.irMode && data.irMode !== 'off') {
    addDetail('IR 采集', data.irUsed ? '已使用' : data.irMode === 'required' ? '缺失' : '未使用（optional）')
  }

  const frames = frameStats(data)
  if (frames) {
    if (frames.frameCount !== null) addDetail('帧数', `${frames.frameCount} 帧`)
    if (frames.consistentFrames !== null) {
      addDetail(
        '一致帧',
        frames.frameCount !== null
          ? `${frames.consistentFrames}/${frames.frameCount} 帧`
          : `${frames.consistentFrames} 帧`,
      )
    }
    if (frames.consensus !== null) addDetail('共识', frames.consensus ? '通过' : '未通过')
  }

  if (data.stage) addDetail('阶段', data.stage)
  if (data.code) addDetail('错误码', data.code)
  if (data.upstreamStatus) addDetail('上游 HTTP', data.upstreamStatus)

  const timings = data.timings && typeof data.timings === 'object' ? data.timings : null
  if (timings) {
    for (const [key, value] of Object.entries(timings)) {
      if (!Number.isFinite(Number(value))) continue
      addDetail(TIMING_LABELS[key] ?? key, `${Math.round(Number(value))} ms`)
    }
  }

  els.resultDetails.hidden = els.resultDetails.childElementCount === 0
}

function setResult(style, title, stage, message, data = null) {
  els.result.className = `result ${style}`
  els.resultTitle.textContent = title
  els.resultStage.textContent = stage
  els.resultMessage.textContent = message
  if (data) {
    renderDetails(data)
  } else {
    els.resultDetails.replaceChildren()
    els.resultDetails.hidden = true
  }
}

function setResultRunning(kind) {
  const label = kind === 'verify' ? '1:1 打卡' : kind === 'identify' ? '1:N 识别' : '登记'
  setResult('running', `正在${label}…`, 'running', '按连拍配置采集中，请勿重复点击。')
}

function showResultError(message) {
  setResult('error', '错误', 'error', message)
}

function renderResult(data, kind) {
  if (data.ok !== true) {
    let message = data.message || '操作失败'
    if (data.code === 'face_not_enrolled') {
      message = '该人员还没有人脸模板。请先在下方「登记」输入一次性登记码（例如 PREVIEW-2）并点「登记」，成功后再点「1:1 打卡」。'
    } else if (data.code === 'face_identify_disabled_for_l2') {
      message = 'L2 设备只允许卡/PIN + 1:1，1:N 已关闭。请点「1:1 打卡」；要测 1:N 需在后台把设备安全等级改为 L1。'
    } else if (data.code === 'inconsistent_frames') {
      message = '多帧登记画面不一致。请正对镜头、保持稳定，重新点「登记」；或把设备多帧策略改为 optional/off。'
    }
    setResult(
      'error',
      '错误',
      data.stage || 'error',
      message,
      data,
    )
    return
  }

  const verified = data.verified === true
  let title
  if (kind === 'enroll') {
    title = data.enrolled === true ? '登记成功' : '登记未完成'
  } else {
    title = verified ? '通过' : '拒绝'
  }

  let message = data.message || (verified ? '操作完成' : '未通过，请走卡/PIN 或人工')
  if (data.irMode === 'optional' && data.irUsed === false) {
    message += '（本次未使用 IR）'
  }

  setResult(
    verified ? 'pass' : 'fail',
    title,
    data.stage || 'done',
    message,
    data,
  )
}

async function runAction(kind, options = {}) {
  if (state.busy) return

  if (kind === 'enroll' && !els.enrollCode.value.trim()) {
    showResultError('请先输入一次性登记码。')
    els.enrollCode.focus()
    return
  }

  if (!state.stream) {
    showResultError('请先打开摄像头或屏幕捕获。')
    return
  }

  const blocked = irBlockedReason()
  if (blocked) {
    showResultError(blocked)
    return
  }

  state.busy = true
  updateButtons()
  setResultRunning(kind)

  let stage = 'capture'
  try {
    const captured = await captureBurst(setBurstProgress)
    stage = 'send'
    els.resultMessage.textContent = frameMode() === 'off'
      ? '采集完成（单帧），正在上传并等待结果…'
      : `已采集 ${captured.images.length} 帧，正在上传并等待结果…`

    const body = {}
    if (frameMode() === 'off') {
      body.image = captured.images[0]
    } else {
      body.images = captured.images
    }
    if (captured.irImage) body.irImage = captured.irImage
    if (kind === 'enroll') {
      body.code = els.enrollCode.value.trim()
      const personUid = els.enrollPersonUid.value.trim()
      if (personUid) body.personUid = personUid
    }

    const data = await postJson(`/api/${kind}`, body)
    renderResult(data, kind)
  } catch (error) {
    if (stage === 'send') showResultError(`请求失败：${error.message}`)
    else showResultError(error.message || '采集失败')
  } finally {
    state.busy = false
    updateButtons()
  }
}

async function heartbeat() {
  if (state.heartbeatBusy) return
  state.heartbeatBusy = true
  setConn('checking', '检查中…')
  updateButtons()

  try {
    const data = await postJson('/api/heartbeat')
    if (data.ok === true) {
      state.lastHeartbeat = data
      const name = data.device?.name || data.device?.publicId
      setConn('online', name ? `在线 · ${name}` : '在线')
      els.connStatus.title = data.serverTime ? `serverTime: ${data.serverTime}` : ''
    } else {
      setConn('offline', data.code ? `离线 · ${data.code}` : '离线')
      els.connStatus.title = data.message || ''
    }
  } catch (error) {
    setConn('offline', '控制面不可达')
    els.connStatus.title = error.message
  } finally {
    state.heartbeatBusy = false
    updateButtons()
  }
}

function bind() {
  els.refreshDevices.addEventListener('click', refreshDevices)
  els.refreshIrDevices.addEventListener('click', refreshDevices)
  els.startCamera.addEventListener('click', startCamera)
  els.startIrCamera.addEventListener('click', startIrCamera)
  els.stopIrStream.addEventListener('click', () => stopIrStream(true))
  els.startScreen.addEventListener('click', startScreen)
  els.stopStream.addEventListener('click', () => stopStream(true))
  els.deviceSelect.addEventListener('change', refreshDevices)
  els.heartbeat.addEventListener('click', heartbeat)
  els.verify.addEventListener('click', () => runAction('verify'))
  els.identify.addEventListener('click', () => runAction('identify'))
  els.enroll.addEventListener('click', () => runAction('enroll'))

  els.enrollCode.addEventListener('input', updateButtons)
  els.enrollCode.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !els.enroll.disabled) runAction('enroll')
  })

  navigator.mediaDevices?.addEventListener?.('devicechange', refreshDevices)
  window.addEventListener('pagehide', () => {
    stopStream(false)
    stopIrStream(false)
  })
}

async function boot() {
  bind()
  await loadConfig()
  if (!navigator.mediaDevices) {
    showResultError('当前浏览器不支持 mediaDevices；请使用 Chrome/Edge，并通过 localhost 或 https 访问。')
  } else {
    await refreshDevices()
  }
  updateButtons()
  heartbeat()
  setInterval(() => {
    if (document.visibilityState === 'visible') heartbeat()
  }, 60_000)
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', boot, { once: true })
} else {
  boot()
}
