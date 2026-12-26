<template>
  <div v-if="showThreeNetPanel" :class="['three-net-panel', { 'three-net-panel-ring': variant === 'ring' }]">
    <div class="three-net-columns">
      <div class="three-net-column" aria-label="Ping">
        <div class="three-net-row" v-for="row in threeNetDetails" :key="'ping-' + row.key">
          <div class="three-net-head">
            <span class="three-net-label-group">
              <span class="three-net-name">{{ row.label }}</span>
              <span v-if="row.routeType" :class="['route-badge', 'route-tier-' + row.routeTier]" :title="row.routeTitle || undefined">{{ row.routeType }}</span>
            </span>
            <strong class="three-net-value" :style="{ color: getPingColor(row.latestPing, row.averageLoss) }">{{ formatPingValue(row.latestPing, row.averageLoss) }}</strong>
          </div>
          <div class="three-net-buckets">
            <span
              v-for="(point, index) in row.points"
              :key="index"
              class="three-net-bucket"
              :data-tooltip="point.pingTooltip"
            >
              <span class="three-net-bucket-fill" :style="{ height: point.pingHeight + '%', background: point.pingColor, opacity: point.pingOpacity }"></span>
            </span>
          </div>
        </div>
      </div>
      <div class="three-net-column" aria-label="Loss">
        <div class="three-net-row" v-for="row in threeNetDetails" :key="'loss-' + row.key">
          <div class="three-net-head three-net-head-loss">
            <strong class="three-net-value" :style="{ color: getLossColor(row.averageLoss) }">{{ formatLossValue(row.averageLoss) }}</strong>
          </div>
          <div class="three-net-buckets">
            <span
              v-for="(point, index) in row.points"
              :key="index"
              class="three-net-bucket"
              :data-tooltip="point.lossTooltip"
            >
              <span class="three-net-bucket-fill" :style="{ height: point.lossHeight + '%', background: point.lossColor, opacity: point.lossOpacity }"></span>
            </span>
          </div>
        </div>
      </div>
    </div>
  </div>
  <div v-else-if="showPingPanel" :class="variant === 'ring' ? 'server-card-ping-row' : 'ping-panel'">
    <template v-if="variant === 'ring'">
      <span class="server-card-ping-chip" v-for="p in visiblePingList" :key="p.label">
        <span class="server-card-ping-label">{{ p.label }}</span>
        <span v-if="p.routeType" :class="['route-badge', 'route-badge-compact', 'route-tier-' + p.routeTier]" :title="p.routeTitle || undefined">{{ p.routeType }}</span>
        <span class="server-card-ping-val" :style="{ color: getPingColor(p.value, p.loss) }">{{ formatPingValue(p.value, p.loss) }}</span>
      </span>
    </template>
    <template v-else>
      <div class="ping-item" v-for="p in visiblePingList" :key="p.label">
        <span class="ping-label">
          {{ p.label }}
          <span v-if="p.routeType" :class="['route-badge', 'route-badge-compact', 'route-tier-' + p.routeTier]" :title="p.routeTitle || undefined">{{ p.routeType }}</span>
        </span>
        <span class="ping-value" :style="{ color: getPingColor(p.value, p.loss) }">{{ formatPingValue(p.value, p.loss) }}</span>
      </div>
    </template>
  </div>
  <div v-if="showFallbackRouteStrip" :class="['route-badge-strip', { 'route-badge-strip-ring': variant === 'ring' }]">
    <span v-for="item in routeList" :key="item.key" class="route-strip-item">
      <span class="route-strip-carrier">{{ item.label }}</span>
      <span :class="['route-badge', 'route-tier-' + item.tier]" :title="item.title || undefined">{{ item.value }}</span>
    </span>
  </div>
</template>

<script setup>
import { computed } from 'vue'

const props = defineProps({
  variant: {
    type: String,
    default: 'bar',
    validator: value => ['bar', 'ring'].includes(value)
  },
  showThreeNetDetails: {
    type: Boolean,
    default: false
  },
  hasThreeNetDetails: {
    type: Boolean,
    default: false
  },
  showPingFallback: {
    type: Boolean,
    default: true
  },
  threeNetDetails: {
    type: Array,
    default: () => []
  },
  hasPingData: {
    type: Boolean,
    default: false
  },
  pingList: {
    type: Array,
    default: () => []
  },
  routeList: {
    type: Array,
    default: () => []
  },
  hasRouteData: {
    type: Boolean,
    default: false
  },
  timeoutText: {
    type: String,
    required: true
  },
  getPingColor: {
    type: Function,
    required: true
  },
  getLossColor: {
    type: Function,
    required: true
  },
  formatPingValue: {
    type: Function,
    required: true
  },
  formatLossValue: {
    type: Function,
    required: true
  },
  isPingValid: {
    type: Function,
    required: true
  }
})

const visiblePingList = computed(() => props.pingList
  .filter(x => x.value !== 0 && x.value !== '0' && x.value !== undefined && x.value !== '')
  .slice(0, 4)
)

const showThreeNetPanel = computed(() => props.showThreeNetDetails && props.hasThreeNetDetails)

const showPingPanel = computed(() => (
  !showThreeNetPanel.value &&
  props.showPingFallback &&
  props.hasPingData &&
  visiblePingList.value.length > 0
))

const showFallbackRouteStrip = computed(() => {
  if (!props.hasRouteData) return false
  if (showThreeNetPanel.value) {
    return !props.threeNetDetails.some(row => Boolean(row.routeType))
  }
  if (showPingPanel.value) {
    return !visiblePingList.value.some(item => Boolean(item.routeType))
  }
  return true
})
</script>
