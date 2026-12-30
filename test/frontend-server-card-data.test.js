import assert from 'node:assert/strict'
import test from 'node:test'
import { createServer } from 'vite'
import { reactive } from 'vue'

const storage = new Map()
globalThis.localStorage = {
  getItem: key => storage.get(key) || null,
  setItem: (key, value) => storage.set(key, String(value)),
  removeItem: key => storage.delete(key)
}
Object.defineProperty(globalThis, 'navigator', {
  configurable: true,
  value: { language: 'en', languages: ['en'] }
})
globalThis.window = {
  location: { origin: 'http://localhost:8787', protocol: 'http:', host: 'localhost:8787', pathname: '/' },
  addEventListener() {},
  removeEventListener() {},
  dispatchEvent() {},
  matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} })
}

test('per-server Ping names override individual slots and dynamically fall back to global names', async () => {
  const vite = await createServer({
    configFile: false,
    logLevel: 'error',
    optimizeDeps: { noDiscovery: true },
    server: { middlewareMode: true }
  })
  try {
    const { useServerCardData } = await vite.ssrLoadModule('/src/frontend/composables/useServerCardData.js')
    const sysConfig = reactive({
      custom_ct_name: '全局电信',
      custom_cu_name: '全局联通',
      node_4_name: '全局出口',
      theme_options: { three_net_panel_count: 8 }
    })
    const server = reactive({
      ping_names: {
        custom_ct: ' 湖南电信 ', custom_cu: ' ', custom_cm: '湖南移动', custom_bd: '广西电信',
        node_1: '入口', node_2: '落地', node_3: '入口', node_4: '出口'
      },
      route_ct: '163', route_cu: '4837', route_cm: 'CMI'
    })
    const card = useServerCardData({ server, sysConfig })
    const other = useServerCardData({ server: {}, sysConfig })
    const labels = rows => rows.value.map(row => row.label)
    const expected = ['湖南电信', '全局联通', '湖南移动', '广西电信', '入口', '落地', '入口', '出口']
    assert.deepEqual(labels(card.pingList), expected)
    assert.deepEqual(labels(card.threeNetDetails), expected)
    assert.deepEqual(labels(card.routeList), expected.slice(0, 3))
    assert.equal(labels(other.pingList)[0], '全局电信')
    assert.equal(labels(other.pingList)[7], '全局出口')
    sysConfig.custom_ct_name = '新全局电信'
    assert.equal(labels(other.threeNetDetails)[0], '新全局电信')
    assert.equal(labels(card.threeNetDetails)[0], '湖南电信')
    server.ping_names.custom_ct = ''
    assert.equal(labels(card.routeList)[0], '新全局电信')
    server.ping_names = {}
    assert.deepEqual(labels(card.pingList), labels(other.pingList))
  } finally {
    await vite.close()
  }
})

test('server card distinguishes no samples from a failed probe', async () => {
  const vite = await createServer({
    configFile: false,
    logLevel: 'error',
    optimizeDeps: { noDiscovery: true },
    server: { middlewareMode: true }
  })

  try {
    const { useServerCardData } = await vite.ssrLoadModule('/src/frontend/composables/useServerCardData.js')
    const { setLanguage } = await vite.ssrLoadModule('/src/frontend/utils/i18n.js')
    const makeCard = server => useServerCardData({
      server: {
        id: 'server-1',
        name: 'Test server',
        ping: [],
        loss: [],
        ...server
      },
      sysConfig: {
        show_three_net_details: true,
        latency_window: { points: 3, hours: 1 }
      }
    })

    const noSample = makeCard({ ping_ct: null, loss_ct: null })
    assert.equal(noSample.threeNetDetails.value[0].latestPing, null)
    assert.equal(noSample.formatPingValue(null, null), 'No samples')
    assert.equal(noSample.formatLossValue(null), 'No samples')
    assert.equal(noSample.getPingColor(null, null), 'rgba(255, 255, 255, 0.08)')

    const failedProbe = makeCard({ ping_ct: null, loss_ct: 100, route_ct: 'CN2 GIA', route_go_ct: '163' })
    const ct = failedProbe.pingList.value.find(p => p.key === 'ct')
    assert.equal(ct.loss, 100)
    assert.equal(ct.routeType, 'CN2 GIA')
    assert.equal(ct.routeTier, 'premium')
    assert.equal(failedProbe.threeNetDetails.value[0].routeType, ct.routeType)
    assert.equal(failedProbe.formatPingValue(null, 100), 'TIMEOUT')
    assert.equal(failedProbe.formatLossValue(100), '100%')
    assert.equal(failedProbe.getPingColor(null, 100), 'var(--accent-red)')

    const zeroLoss = makeCard({ ping_ct: 42, loss_ct: 0 })
    assert.equal(zeroLoss.formatPingValue(42, 0), '42ms')
    assert.equal(zeroLoss.formatLossValue(0), '0%')
    assert.equal(zeroLoss.getLossColor(0), 'var(--accent-green)')

    const emptyBucket = makeCard({
      ping_ct: 42,
      loss_ct: 0,
      ping: [{ ts: 1, ct: null }],
      loss: [{ ts: 1, ct: null }]
    })
    assert.match(emptyBucket.threeNetDetails.value[0].points[0].pingTooltip, /No samples/)
    assert.doesNotMatch(emptyBucket.threeNetDetails.value[0].points[0].pingTooltip, /Offline/)
    assert.equal(emptyBucket.threeNetDetails.value[0].points[0].pingColor, 'rgba(255, 255, 255, 0.08)')

    for (const [lang, text] of [['zh', '无样本'], ['zh-TW', '無樣本'], ['ja', 'サンプルなし']]) {
      assert.equal(await setLanguage(lang), true)
      assert.equal(noSample.formatPingValue(null, null), text)
      assert.equal(noSample.formatLossValue(null), text)
    }
    await setLanguage('en')
  } finally {
    await vite.close()
  }
})
