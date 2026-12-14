/** Geographic calculations used by the map measurement tool.
 * Coordinates are [latitude, longitude] in WGS84 degrees.
 */

export type LatLon = readonly [lat: number, lon: number];

const A = 6378137;
const F = 1 / 298.257223563;
const B = (1 - F) * A;
const E2 = F * (2 - F);
const AUTHALIC_RADIUS = 6371007.1809;

function assertPoint([lat, lon]: LatLon) {
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 540)
    throw new RangeError("Coordinates must be finite WGS84 degrees");
}

function radians(degrees: number) { return degrees * Math.PI / 180; }

/** Vincenty inverse solution on the WGS84 ellipsoid (sub-millimetre convergence for ordinary pairs). */
export function geodesicDistanceMeters(a: LatLon, b: LatLon): number {
  assertPoint(a);
  assertPoint(b);
  const [lat1d, lon1d] = a;
  const [lat2d, lon2d] = b;
  if (lat1d === lat2d && lon1d === lon2d) return 0;
  const phi1 = radians(lat1d);
  const phi2 = radians(lat2d);
  const L = radians((((lon2d - lon1d + 540) % 360 + 360) % 360) - 180);
  const U1 = Math.atan((1 - F) * Math.tan(phi1));
  const U2 = Math.atan((1 - F) * Math.tan(phi2));
  const sinU1 = Math.sin(U1), cosU1 = Math.cos(U1);
  const sinU2 = Math.sin(U2), cosU2 = Math.cos(U2);
  let lambda = L;
  let sinSigma = 0, cosSigma = 1, sigma = 0, sinAlpha = 0, cosSqAlpha = 1, cos2SigmaM = 0;
  let converged = false;
  for (let i = 0; i < 100; i++) {
    const sinLambda = Math.sin(lambda), cosLambda = Math.cos(lambda);
    const x = cosU2 * sinLambda;
    const y = cosU1 * sinU2 - sinU1 * cosU2 * cosLambda;
    sinSigma = Math.hypot(x, y);
    if (sinSigma === 0) return 0;
    cosSigma = sinU1 * sinU2 + cosU1 * cosU2 * cosLambda;
    sigma = Math.atan2(sinSigma, cosSigma);
    sinAlpha = cosU1 * cosU2 * sinLambda / sinSigma;
    cosSqAlpha = 1 - sinAlpha * sinAlpha;
    cos2SigmaM = cosSqAlpha < 1e-15 ? 0 : cosSigma - 2 * sinU1 * sinU2 / cosSqAlpha;
    const C = F / 16 * cosSqAlpha * (4 + F * (4 - 3 * cosSqAlpha));
    const next = L + (1 - C) * F * sinAlpha *
      (sigma + C * sinSigma * (cos2SigmaM + C * cosSigma * (-1 + 2 * cos2SigmaM * cos2SigmaM)));
    if (Math.abs(next - lambda) < 1e-12) { lambda = next; converged = true; break; }
    lambda = next;
  }
  if (!converged) throw new RangeError("WGS84 inverse solution did not converge for this near-antipodal pair");
  const uSq = cosSqAlpha * (A * A - B * B) / (B * B);
  const coeffA = 1 + uSq / 16384 * (4096 + uSq * (-768 + uSq * (320 - 175 * uSq)));
  const coeffB = uSq / 1024 * (256 + uSq * (-128 + uSq * (74 - 47 * uSq)));
  const deltaSigma = coeffB * sinSigma * (cos2SigmaM + coeffB / 4 *
    (cosSigma * (-1 + 2 * cos2SigmaM * cos2SigmaM) - coeffB / 6 * cos2SigmaM *
      (-3 + 4 * sinSigma * sinSigma) * (-3 + 4 * cos2SigmaM * cos2SigmaM)));
  return B * coeffA * (sigma - deltaSigma);
}

export function pathLengthMeters(points: readonly LatLon[]): number {
  let length = 0;
  for (let i = 1; i < points.length; i++) length += geodesicDistanceMeters(points[i - 1], points[i]);
  return length;
}

function authalicLatitude(phi: number): number {
  const e = Math.sqrt(E2);
  const sin = Math.sin(phi);
  const q = (1 - E2) * (sin / (1 - E2 * sin * sin) -
    Math.log((1 - e * sin) / (1 + e * sin)) / (2 * e));
  const qp = 1 - (1 - E2) * Math.log((1 - e) / (1 + e)) / (2 * e);
  return Math.asin(Math.max(-1, Math.min(1, q / qp)));
}

function vector([lat, lon]: LatLon): readonly [number, number, number] {
  const beta = authalicLatitude(radians(lat));
  const lambda = radians(lon);
  const cos = Math.cos(beta);
  return [cos * Math.cos(lambda), cos * Math.sin(lambda), Math.sin(beta)];
}

/** Polygon surface on the WGS84 authalic sphere; suitable for regional map measurements.
 * Returns absolute square metres and requires at least three vertices.
 */
export function polygonAreaSquareMeters(points: readonly LatLon[]): number {
  let ring = [...points];
  if (ring.length > 3 && ring[0][0] === ring[ring.length - 1][0] && ring[0][1] === ring[ring.length - 1][1]) ring.pop();
  if (ring.length < 3) throw new RangeError("A polygon needs at least three distinct points");
  ring.forEach(assertPoint);
  const planar: [number, number][] = [];
  for (const [lat, lon] of ring) {
    const previous = planar[planar.length - 1];
    const unwrapped = previous ? previous[0] + ((((lon - previous[0] + 540) % 360 + 360) % 360) - 180) : lon;
    planar.push([unwrapped, lat]);
  }
  const cross = (a: readonly number[], b: readonly number[], c: readonly number[]) =>
    (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
  const onSegment = (a: readonly number[], b: readonly number[], p: readonly number[]) =>
    p[0] >= Math.min(a[0], b[0]) - 1e-12 && p[0] <= Math.max(a[0], b[0]) + 1e-12 &&
    p[1] >= Math.min(a[1], b[1]) - 1e-12 && p[1] <= Math.max(a[1], b[1]) + 1e-12;
  const intersects = (a: readonly number[], b: readonly number[], c: readonly number[], d: readonly number[]) => {
    const abC = cross(a, b, c), abD = cross(a, b, d), cdA = cross(c, d, a), cdB = cross(c, d, b);
    if (((abC > 1e-12 && abD < -1e-12) || (abC < -1e-12 && abD > 1e-12)) &&
        ((cdA > 1e-12 && cdB < -1e-12) || (cdA < -1e-12 && cdB > 1e-12))) return true;
    return (Math.abs(abC) <= 1e-12 && onSegment(a, b, c)) || (Math.abs(abD) <= 1e-12 && onSegment(a, b, d)) ||
      (Math.abs(cdA) <= 1e-12 && onSegment(c, d, a)) || (Math.abs(cdB) <= 1e-12 && onSegment(c, d, b));
  };
  for (let i = 0; i < ring.length; i++) for (let j = i + 1; j < ring.length; j++) {
    if (j === i + 1 || (i === 0 && j === ring.length - 1)) continue;
    if (intersects(planar[i], planar[(i + 1) % ring.length], planar[j], planar[(j + 1) % ring.length]))
      throw new RangeError("Self-intersecting polygons have no single unambiguous surface");
  }
  const origin = vector(ring[0]);
  let excess = 0;
  for (let i = 1; i + 1 < ring.length; i++) {
    const b = vector(ring[i]), c = vector(ring[i + 1]);
    const cross: [number, number, number] = [
      b[1] * c[2] - b[2] * c[1],
      b[2] * c[0] - b[0] * c[2],
      b[0] * c[1] - b[1] * c[0],
    ];
    const det = origin[0] * cross[0] + origin[1] * cross[1] + origin[2] * cross[2];
    const dot = 1 + origin[0] * b[0] + origin[1] * b[1] + origin[2] * b[2] +
      b[0] * c[0] + b[1] * c[1] + b[2] * c[2] + c[0] * origin[0] + c[1] * origin[1] + c[2] * origin[2];
    excess += 2 * Math.atan2(det, dot);
  }
  const area = Math.abs(excess) * AUTHALIC_RADIUS * AUTHALIC_RADIUS;
  if (!Number.isFinite(area) || area < 1e-4) throw new RangeError("Polygon area is zero or numerically unstable");
  return area;
}
