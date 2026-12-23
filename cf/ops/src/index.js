const runScheduled = async (controller, env, ctx) => {
  const { default: scheduled } = await import('./scheduled.js')
  await scheduled(controller, env, ctx)
}

export default {
  fetch: async (request, env, ctx) => {
    const { default: fetch } = await import('./fetch.js')
    return await fetch(request, env, ctx)
  },
  scheduled: (controller, env, ctx) => {
    if (Math.floor(controller.scheduledTime / 60000) % 1440 === 17)
      ctx.waitUntil(
        import('./cert/cdn/cleanup.js').then(({ sweep }) =>
          sweep(controller.scheduledTime, env.CERT_CLEAN)
        )
      )
    ctx.waitUntil(runScheduled(controller, env, ctx))
  }
}
