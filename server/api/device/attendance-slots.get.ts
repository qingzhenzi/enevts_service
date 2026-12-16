import {
  FACE_DUPLICATE_SLOTS_META_KEY,
  normalizeAttendanceSlots,
} from '~~/shared/attendance'

export default defineEventHandler(async (event) => {
  const device = await requireDevice(event)
  const settings = await getAppSettings()
  const custom = normalizeAttendanceSlots(device.meta?.[FACE_DUPLICATE_SLOTS_META_KEY])
  return {
    slots: custom ?? settings.attendanceSlots,
    custom: Boolean(custom),
    fallbackSlots: settings.attendanceSlots,
  }
})
