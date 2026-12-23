// Valhalla polyline6 decoder (scale 1e6). Returns [{lat, lon}].
export function decodePolyline6(encoded) {
  if (typeof encoded !== 'string' || !encoded) return [];
  const coords = [];
  let index = 0, lat = 0, lon = 0;
  const decodeValue = () => {
    let result = 0, shift = 0, byte;
    do {
      if (index >= encoded.length) throw new Error('Truncated polyline6');
      byte = encoded.charCodeAt(index++) - 63;
      result |= (byte & 0x1f) << shift;
      shift += 5;
    } while (byte >= 0x20);
    return (result & 1) ? ~(result >> 1) : (result >> 1);
  };
  while (index < encoded.length) {
    lat += decodeValue();
    lon += decodeValue();
    coords.push({ lat: lat / 1e6, lon: lon / 1e6 });
  }
  return coords;
}

export function haversineMeters(a, b) {
  const R = 6371000, toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat), dLon = toRad(b.lon - a.lon);
  const s = Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(s));
}
