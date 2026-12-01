/**
 * 全部额度窗口与可外发时段都是工作日序数上的半开区间 [start, end)。
 * 既有样本里 window/days/lock 均为两元素数组，这里集中放置区间运算，
 * 避免各处重复手写比较而把半开口径写错。
 */

export function contains(window, day) {
  return day >= window[0] && day < window[1];
}

/** 两个半开区间是否有交集。 */
export function overlaps(a, b) {
  return a[0] < b[1] && b[0] < a[1];
}

/** 交集区间；无交集返回 null。 */
export function intersection(a, b) {
  const lo = Math.max(a[0], b[0]);
  const hi = Math.min(a[1], b[1]);
  return lo < hi ? [lo, hi] : null;
}

/** 目标窗口 target 是否完全落在 window 内。 */
export function covers(window, target) {
  return target[0] >= window[0] && target[1] <= window[1];
}
