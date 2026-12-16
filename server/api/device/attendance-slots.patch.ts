import { eq } from 'drizzle-orm'
import {
  FACE_DUPLICATE_SLOTS_META_KEY,
  validateAttendanceSlots,
} from '~~/shared/attendance'

export default defineEventHandler(async (event) => {
  const device = await requireDevice(event)
  const body = await readObjectBody(event)
  const result = validateAttendanceSlots(body.attendanceSlots)
  if (!result.ok) {
    throw createError({ statusCode: 400, message: result.error })
  }

  const meta = {
    ...(device.meta ?? {}),
    [FACE_DUPLICATE_SLOTS_META_KEY]: result.slots,
  }
  await db
    .update(tables.devices)
    .set({ meta, updatedAt: new Date() })
    .where(eq(tables.devices.id, device.id))

  log.info('device.attendance_slots.updated', {
    device: device.publicId,
    slots: result.slots.map(slot => ({
      key: slot.key,
      label: slot.label,
      startMinute: slot.startMinute,
      endMinute: slot.endMinute,
    })),
  })
  const settings = await getAppSettings()
  return {
    slots: result.slots,
    custom: true,
    fallbackSlots: settings.attendanceSlots,
  }
})
