import { validateAttendanceSlots } from '~~/shared/attendance'

export default defineEventHandler(async (event) => {
  const device = await requireDevice(event)
  const body = await readObjectBody(event)
  const result = validateAttendanceSlots(body.attendanceSlots)
  if (!result.ok) {
    throw createError({ statusCode: 400, message: result.error })
  }

  const settings = await updateAppSettings({ attendanceSlots: result.slots })
  log.info('device.attendance_slots.updated', {
    device: device.publicId,
    slots: result.slots.map(slot => ({
      key: slot.key,
      label: slot.label,
      startMinute: slot.startMinute,
      endMinute: slot.endMinute,
    })),
  })
  return { slots: settings.attendanceSlots }
})
