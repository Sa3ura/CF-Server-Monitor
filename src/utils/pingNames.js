export const PING_NODE_FIELDS = ['custom_ct', 'custom_cu', 'custom_cm', 'custom_bd', 'node_1', 'node_2', 'node_3', 'node_4'];

// 只保存单机覆盖值，避免把当前全局名称固化到服务器或备份里。
export function normalizePingNames(value) {
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      return {};
    }
  }
  const names = {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) return names;
  for (const field of PING_NODE_FIELDS) {
    if (typeof value[field] !== 'string') continue;
    const name = value[field].replace(/[<>\x00-\x1f\x7f]/g, '').trim();
    if (name) names[field] = Array.from(name).slice(0, 32).join('');
  }
  return names;
}
