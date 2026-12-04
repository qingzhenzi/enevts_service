export default defineNitroPlugin((nitroApp) => {
  nitroApp.hooks.hook('close', async () => {
    try {
      await (dbIsPg ? dbClient.end() : dbClient.close())
    } catch (e) {
      console.error('[db] 关闭出错', e)
    }
  })
})