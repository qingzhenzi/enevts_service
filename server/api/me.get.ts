export default defineEventHandler(async (event) => {
  const { user } = await requireUserSession(event)
  const stored = await findUserById(user.id)

  return {
    user: stored ?? user
  }
})
