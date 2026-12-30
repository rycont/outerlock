// Push the current lock state to every registered device. Without a service
// account there is nothing to send to, and that is not an error.
export async function notify(
    env: import('./db.ts').Env,
    ctx: ExecutionContext,
) {
    if (!env.FCM_SERVICE_ACCOUNT) return
    const { send } = await import('./fcm.ts')
    await send(env, ctx)
}
