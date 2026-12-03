<template>
  <div v-if="rows.length > 0" class="unlock-results">
    <div class="unlock-grid" :class="{ 'has-v6': hasV6 }">
      <div class="unlock-head">{{ trans.unlockService || 'Service' }}</div>
      <div class="unlock-head">IPv4</div>
      <div v-if="hasV6" class="unlock-head">IPv6</div>
      <template v-for="row in rows" :key="row.key">
        <div class="unlock-name">{{ row.label }}</div>
        <div class="unlock-cell">
          <span v-if="row.v4" :class="['unlock-badge', `tier-${tierOf(row.v4.s)}`]">{{ formatEntry(row.v4) }}</span>
          <span v-else class="unlock-empty">-</span>
        </div>
        <div v-if="hasV6" class="unlock-cell">
          <span v-if="row.v6" :class="['unlock-badge', `tier-${tierOf(row.v6.s)}`]">{{ formatEntry(row.v6) }}</span>
          <span v-else class="unlock-empty">-</span>
        </div>
      </template>
    </div>
    <p v-if="checkedAtText" class="unlock-time">{{ trans.unlockCheckedAt || 'Checked at' }}: {{ checkedAtText }}</p>
  </div>
  <p v-else-if="emptyText" class="unlock-time">{{ emptyText }}</p>
</template>

<script setup>
import { computed } from 'vue'
import { getUnlockRows, getUnlockStatusTier, parseUnlockMeta } from '../../utils/unlock.js'
import { currentLang } from '../utils/i18n.js'

const props = defineProps({
  meta: { type: [String, Object], default: '' },
  trans: { type: Object, default: () => ({}) },
  emptyText: { type: String, default: '' }
})

const STATUS_KEYS = {
  yes: 'unlockYes',
  originals: 'unlockOriginals',
  web: 'unlockWeb',
  soon: 'unlockSoon',
  no: 'unlockNo',
  failed: 'unlockFailed'
}

const rows = computed(() => getUnlockRows(props.meta))
const hasV6 = computed(() => rows.value.some(row => row.v6))

const checkedAtText = computed(() => {
  const at = parseUnlockMeta(props.meta)?.at
  if (!at) return ''
  try {
    return new Date(at).toLocaleString(currentLang.value || undefined)
  } catch {
    return new Date(at).toLocaleString()
  }
})

const tierOf = (status) => getUnlockStatusTier(status)

const formatEntry = (entry) => {
  const label = props.trans[STATUS_KEYS[entry.s]] || entry.s
  return entry.r ? `${label} · ${entry.r}` : label
}
</script>

<style scoped>
.unlock-results {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

/* 状态列按内容定宽，服务名占剩余宽度并允许换行；空间不够时状态列可收缩、徽章文字折行，不截断也不溢出 */
.unlock-grid {
  display: grid;
  grid-template-columns: minmax(56px, 1fr) minmax(0, auto);
  gap: 6px 8px;
  align-items: center;
  font-size: 12px;
}

.unlock-grid.has-v6 {
  grid-template-columns: minmax(56px, 1fr) minmax(0, auto) minmax(0, auto);
}

.unlock-head {
  color: var(--text-muted);
  font-size: 11px;
  text-transform: uppercase;
  letter-spacing: 0.5px;
}

.unlock-name {
  color: var(--text-primary);
  overflow-wrap: anywhere;
}

.unlock-cell {
  min-width: 0;
}

.unlock-badge {
  display: inline-block;
  padding: 2px 5px;
  border-radius: 3px;
  border: 1px solid currentColor;
  font-size: 11px;
  line-height: 1.5;
  max-width: 100%;
  overflow-wrap: break-word;
  vertical-align: middle;
}

.tier-good {
  color: var(--accent-green);
}

.tier-partial {
  color: var(--accent-yellow);
}

.tier-bad {
  color: var(--accent-red);
}

.tier-unknown {
  color: var(--text-muted);
}

.unlock-empty {
  color: var(--text-muted);
}

.unlock-time {
  margin: 0;
  color: var(--text-muted);
  font-size: 11px;
}
</style>
