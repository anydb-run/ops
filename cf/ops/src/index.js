const runScheduled = async (controller, env) => {
  const { default: scheduled } = await import('./scheduled.js')
  await scheduled(controller, env)
}

export default {
  fetch: async (request, env) => {
    const { default: fetch } = await import('./fetch.js')
    return fetch(request, env)
  },
  scheduled: (controller, env, ctx) => {
    ctx.waitUntil(runScheduled(controller, env))
  }
}
