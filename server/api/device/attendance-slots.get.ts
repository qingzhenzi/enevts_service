export default defineEventHandler(async (event) => {
  await requireDevice(event)
  const settings = await getAppSettings()
  return { slots: settings.attendanceSlots }
})
