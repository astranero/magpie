export const MEM_DELTA_MB = 32;
export const MEM_HIGH_WATER_RATIO = 0.75;
export const MEM_HIGH_WATER_DELTA_MB = 16;

export interface MemSample {
  heapMB: number;
  limMB: number;
}

export interface MemoryCrumbGateOptions {
  deltaMb?: number;
  highWaterRatio?: number;
  highWaterDeltaMb?: number;
}

/**
 * Gate sidepanel memory breadcrumbs so idle polls do not overwrite `crashLastOp`
 * or evict the 300-entry `crashLog` ring buffer. Emits only when heap changes
 * materially (>= 32 MB) or crosses/climbs past the high-water mark (>= 75% limit).
 */
export function createMemoryCrumbGate(opts: MemoryCrumbGateOptions = {}): (sample: MemSample) => boolean {
  const deltaMb = opts.deltaMb ?? MEM_DELTA_MB;
  const highWaterRatio = opts.highWaterRatio ?? MEM_HIGH_WATER_RATIO;
  const highWaterDeltaMb = opts.highWaterDeltaMb ?? MEM_HIGH_WATER_DELTA_MB;

  let baselineMB: number | null = null;
  let lastLoggedMB: number | null = null;
  let wasHighWater = false;

  return (sample: MemSample): boolean => {
    const { heapMB, limMB } = sample;
    const isHighWater = limMB > 0 && heapMB / limMB >= highWaterRatio;

    if (baselineMB === null) {
      baselineMB = heapMB;
      if (isHighWater) {
        lastLoggedMB = heapMB;
        wasHighWater = true;
        return true;
      }
      return false;
    }

    if (isHighWater && !wasHighWater) {
      lastLoggedMB = heapMB;
      wasHighWater = true;
      return true;
    }

    const referenceMB = lastLoggedMB ?? baselineMB;
    const threshold = isHighWater ? highWaterDeltaMb : deltaMb;
    if (Math.abs(heapMB - referenceMB) >= threshold) {
      lastLoggedMB = heapMB;
      wasHighWater = isHighWater;
      return true;
    }

    if (!isHighWater) wasHighWater = false;
    return false;
  };
}

export function readPerformanceMemorySample(): MemSample | null {
  try {
    const m = (performance as unknown as { memory?: { usedJSHeapSize: number; jsHeapSizeLimit: number } }).memory;
    if (!m) return null;
    return {
      heapMB: Math.round(m.usedJSHeapSize / 1048576),
      limMB: Math.round(m.jsHeapSizeLimit / 1048576),
    };
  } catch {
    return null;
  }
}
