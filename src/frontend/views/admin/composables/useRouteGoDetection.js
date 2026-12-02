import { ref } from 'vue'

const POLL_INTERVAL_MS = 2000
const POLL_TIMEOUT_MS = 120000
const CARRIERS = ['ct', 'cu', 'cm']

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms))

class RouteGoError extends Error {
  constructor(code) {
    super(code)
    this.code = code
  }
}

/**
 * 去程检测：由前端驱动「发起 → 轮询」，避免单个 Worker 请求里长时间等待 Globalping。
 * ICMP 识别不出的运营商会再用 TCP:443 重测一次（部分骨干对 ICMP 不回包）。
 * @param {(data: object) => Promise<{error?: string, data?: object}>} apiCall
 */
export function useRouteGoDetection(apiCall) {
  const detecting = ref(false)

  const runRound = async (serverId, carriers, protocol) => {
    const started = await apiCall({ action: 'route_go_start', id: serverId, carriers, protocol })
    if (started.error) throw new RouteGoError(started.error)
    const measurements = started.data?.measurements || {}
    const startErrors = started.data?.errors || {}
    if (Object.keys(measurements).length === 0) {
      return { done: null, startErrors }
    }

    const deadline = Date.now() + POLL_TIMEOUT_MS
    while (Date.now() < deadline) {
      await sleep(POLL_INTERVAL_MS)
      const polled = await apiCall({ action: 'route_go_poll', id: serverId, measurements, protocol })
      if (polled.error) throw new RouteGoError(polled.error)
      if (polled.data?.done) return { done: polled.data, startErrors }
    }
    throw new RouteGoError('routeGoTimeout')
  }

  /**
   * @returns {Promise<{routes: object, meta: string, results: object, errors: object}>}
   */
  const detect = async (serverId) => {
    const results = {}
    let routes = null
    let meta = ''
    let errors = {}

    const first = await runRound(serverId, CARRIERS, 'icmp')
    errors = { ...first.startErrors }
    if (first.done) {
      Object.assign(results, first.done.results || {})
      routes = first.done.routes
      meta = first.done.route_go_meta || ''
    }

    const retryCarriers = CARRIERS.filter(carrier => results[carrier] && !results[carrier].route)
    if (retryCarriers.length > 0) {
      try {
        const second = await runRound(serverId, retryCarriers, 'tcp')
        if (second.done) {
          for (const carrier of retryCarriers) {
            if (second.done.results?.[carrier]?.route || !results[carrier]) {
              results[carrier] = second.done.results?.[carrier] || results[carrier]
            }
          }
          routes = second.done.routes
          meta = second.done.route_go_meta || meta
        }
      } catch (e) {
        // TCP 重测只是补救，失败时保留 ICMP 的结论
        if (!routes) throw e
      }
    }

    return { routes: routes || {}, meta, results, errors }
  }

  const run = async (serverId) => {
    detecting.value = true
    try {
      return await detect(serverId)
    } finally {
      detecting.value = false
    }
  }

  return { detecting, detect: run }
}

export function getRouteGoErrorCode(error) {
  return error?.code || error?.message || 'globalpingRequestFailed'
}
