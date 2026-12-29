/**
 * Byte-exact Assetto Corsa ai/fast_lane.ai binary spline writer (version 7).
 * Enables AI opponents, track map spline, CSP sector progress, and hotlap/rally timing.
 */

export interface AiSplinePoint {
  x: number;
  y: number;
  z: number;
}

export function buildFastLaneAiBuffer(
  points: AiSplinePoint[],
  roadHalfWidth: number,
  closed: boolean
): Buffer {
  if (points.length < 2) {
    return Buffer.alloc(0);
  }

  // Resample to ~2.0m spacing for smooth AC AI spline
  const dense: AiSplinePoint[] = [points[0]];
  const src = closed ? [...points, points[0]] : points;
  for (let i = 0; i < src.length - 1; i++) {
    const a = src[i];
    const b = src[i + 1];
    const d = Math.hypot(b.x - a.x, b.z - a.z);
    if (d < 0.25) continue;
    const steps = Math.max(1, Math.round(d / 2.2));
    for (let s = 1; s <= steps; s++) {
      const t = s / steps;
      dense.push({
        x: a.x + (b.x - a.x) * t,
        y: a.y + (b.y - a.y) * t,
        z: a.z + (b.z - a.z) * t,
      });
    }
  }
  if (closed && dense.length > 2) dense.pop();

  const n = dense.length;
  const totalBytes = 16 + n * 20 + 4 + n * 72 + 4;
  const buf = Buffer.alloc(totalBytes);

  // Header (16 bytes)
  buf.writeInt32LE(7, 0); // version = 7
  buf.writeInt32LE(n, 4); // point count
  buf.writeInt32LE(0, 8); // lap time
  buf.writeInt32LE(0, 12); // sample count

  // Cumulative distances & ideal points (20 bytes each)
  let dist = 0;
  for (let i = 0; i < n; i++) {
    const p = dense[i];
    if (i > 0) {
      const prev = dense[i - 1];
      dist += Math.hypot(p.x - prev.x, p.y - prev.y, p.z - prev.z);
    }
    const off = 16 + i * 20;
    buf.writeFloatLE(p.x, off);
    buf.writeFloatLE(p.y, off + 4);
    buf.writeFloatLE(p.z, off + 8);
    buf.writeFloatLE(dist, off + 12);
    buf.writeInt32LE(i, off + 16);
  }

  // Extra detail block
  const extraHeaderOff = 16 + n * 20;
  buf.writeInt32LE(n, extraHeaderOff);

  const hw = Math.max(2.4, roadHalfWidth - 0.35);

  for (let i = 0; i < n; i++) {
    const prev = dense[closed ? (i - 1 + n) % n : Math.max(0, i - 1)];
    const cur = dense[i];
    const next = dense[closed ? (i + 1) % n : Math.min(n - 1, i + 1)];

    const dx = next.x - cur.x;
    const dy = next.y - cur.y;
    const dz = next.z - cur.z;
    const segLen = Math.hypot(dx, dy, dz) || 1.0;

    // Estimate corner radius from 3-point curvature
    const v1x = cur.x - prev.x, v1z = cur.z - prev.z;
    const v2x = next.x - cur.x, v2z = next.z - cur.z;
    const l1 = Math.hypot(v1x, v1z) || 1;
    const l2 = Math.hypot(v2x, v2z) || 1;
    const dot = Math.max(-1, Math.min(1, (v1x * v2x + v1z * v2z) / (l1 * l2)));
    const angle = Math.acos(dot);
    const radius = angle > 0.004 ? Math.min(500, ((l1 + l2) * 0.5) / angle) : 500;
    // Target speed in m/s based on lateral grip (~1.05G)
    const targetSpeed = Math.max(8, Math.min(46, Math.sqrt(radius * 9.81 * 0.92)));
    const grade = dy / (Math.hypot(dx, dz) || 1);

    const dOff = extraHeaderOff + 4 + i * 72;
    buf.writeFloatLE(targetSpeed, dOff + 0);   // speed
    buf.writeFloatLE(targetSpeed > 20 ? 1 : 0.65, dOff + 4); // gas
    buf.writeFloatLE(targetSpeed < 16 ? 0.35 : 0, dOff + 8); // brake
    buf.writeFloatLE(0, dOff + 12);            // obsoleteLatG
    buf.writeFloatLE(radius, dOff + 16);       // radius
    buf.writeFloatLE(hw, dOff + 20);           // wallLeft
    buf.writeFloatLE(hw, dOff + 24);           // wallRight
    buf.writeFloatLE(0, dOff + 28);            // camber
    buf.writeFloatLE(1, dOff + 32);            // direction
    buf.writeFloatLE(0, dOff + 36);            // normal.x
    buf.writeFloatLE(1, dOff + 40);            // normal.y
    buf.writeFloatLE(0, dOff + 44);            // normal.z
    buf.writeFloatLE(segLen, dOff + 48);       // length
    buf.writeFloatLE(dx / segLen, dOff + 52);  // forward.x
    buf.writeFloatLE(dy / segLen, dOff + 56);  // forward.y
    buf.writeFloatLE(dz / segLen, dOff + 60);  // forward.z
    buf.writeFloatLE(0, dOff + 64);            // tag
    buf.writeFloatLE(grade, dOff + 68);        // grade
  }

  // Trailing int32 = 0
  buf.writeInt32LE(0, totalBytes - 4);
  return buf;
}
