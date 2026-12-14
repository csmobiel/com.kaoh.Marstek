'use strict';

// Passive AC energy estimation. Positive power means charging.
class ACEnergy {
  constructor(saved) {
    this.state = { chargeWh: 0, dischargeWh: 0, gapCount: 0, lastAt: 0 };
    if (saved && ['chargeWh','dischargeWh','gapCount','lastAt'].every(k => Number.isFinite(saved[k]) && saved[k] >= 0)) {
      this.state = { ...this.state, ...saved };
    }
    this.previous = null; // Never integrate across an app restart.
    if (this.state.lastAt) this.state.gapCount++;
  }

  sample(watts, at, maxGapMs) {
    if (!Number.isFinite(watts) || !Number.isFinite(at) || Math.abs(watts) > 4000) {
      this.invalidate();
      return;
    }
    const p = this.previous;
    if (p && at <= p.at) return;
    if (p && at - p.at <= maxGapMs) {
      const hours = (at - p.at) / 3600000;
      const a = p.watts, b = watts;
      if (a * b < 0) {
        const fraction = Math.abs(a) / (Math.abs(a) + Math.abs(b));
        const first = Math.abs(a) * hours * fraction / 2;
        const second = Math.abs(b) * hours * (1 - fraction) / 2;
        this.state.chargeWh += a > 0 ? first : second;
        this.state.dischargeWh += a < 0 ? first : second;
      } else {
        this.state.chargeWh += (Math.max(0,a) + Math.max(0,b)) * hours / 2;
        this.state.dischargeWh += (Math.max(0,-a) + Math.max(0,-b)) * hours / 2;
      }
    } else if (p) {
      this.state.gapCount++;
    }
    this.previous = { watts, at };
    this.state.lastAt = at;
  }

  invalidate() {
    if (this.previous) this.state.gapCount++;
    this.previous = null;
  }

  snapshot() { return { ...this.state }; }
}

module.exports = ACEnergy;
