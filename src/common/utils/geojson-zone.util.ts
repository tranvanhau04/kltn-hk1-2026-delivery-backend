type Position = [number, number];

export function isPointInRing(lng: number, lat: number, ring: Position[]): boolean {
  if (!Array.isArray(ring) || ring.length < 3) return false;
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = Number(ring[i]?.[0]);
    const yi = Number(ring[i]?.[1]);
    const xj = Number(ring[j]?.[0]);
    const yj = Number(ring[j]?.[1]);
    if (
      !Number.isFinite(xi) ||
      !Number.isFinite(yi) ||
      !Number.isFinite(xj) ||
      !Number.isFinite(yj)
    ) {
      continue;
    }
    const intersects = yi > lat !== yj > lat && lng < ((xj - xi) * (lat - yi)) / (yj - yi) + xi;
    if (intersects) inside = !inside;
  }
  return inside;
}

export function isPointInPolygonCoords(lng: number, lat: number, rings: Position[][]): boolean {
  if (!Array.isArray(rings) || rings.length === 0) return false;
  if (!isPointInRing(lng, lat, rings[0])) return false;
  // Exclude points inside polygon holes
  for (let i = 1; i < rings.length; i++) {
    if (isPointInRing(lng, lat, rings[i])) return false;
  }
  return true;
}

export function isPointInGeoJson(
  lng: number,
  lat: number,
  rawGeoJson: string | null | undefined,
): boolean {
  if (!rawGeoJson) return false;
  try {
    const parsed = JSON.parse(rawGeoJson) as {
      type?: string;
      geometry?: { type?: string; coordinates?: unknown };
      coordinates?: unknown;
    };
    const geom = parsed.type === 'Feature' && parsed.geometry ? parsed.geometry : parsed;
    if (geom.type === 'Polygon' && Array.isArray(geom.coordinates)) {
      return isPointInPolygonCoords(lng, lat, geom.coordinates as Position[][]);
    }
    if (geom.type === 'MultiPolygon' && Array.isArray(geom.coordinates)) {
      return (geom.coordinates as Position[][][]).some((poly) =>
        isPointInPolygonCoords(lng, lat, poly),
      );
    }
    return false;
  } catch {
    return false;
  }
}

export interface ZonePolygonLike {
  id: string;
  name?: string;
  boundaryGeoJson?: string | null;
}

export function findZoneForPoint<T extends ZonePolygonLike>(
  lat: number,
  lng: number,
  zones: T[],
): T | null {
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  for (const zone of zones) {
    if (zone.boundaryGeoJson && isPointInGeoJson(lng, lat, zone.boundaryGeoJson)) {
      return zone;
    }
  }
  return null;
}
