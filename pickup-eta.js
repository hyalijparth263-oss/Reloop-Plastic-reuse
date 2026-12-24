// Estimates use the planned stop order and the most recent device GPS fix.
// Straight-line distance at 20 km/h is an approximation, with 5 minutes per stop.
const MINUTE = 60 * 1000;
function distanceKm(a, b) {
    if ([a.lat, a.lon, b.lat, b.lon].some(v => v == null || !Number.isFinite(Number(v)))) return null;
    const rad = n => Number(n) * Math.PI / 180;
    const dLat = rad(b.lat) - rad(a.lat), dLon = rad(b.lon) - rad(a.lon);
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLon / 2) ** 2;
    return 6371 * 2 * Math.asin(Math.min(1, Math.sqrt(h)));
}
function estimateStops(stops) {
    const estimates = new Map();
    if (!stops.length) return estimates;
    const first = stops[0];
    if (!['assigned', 'accepted', 'in_progress'].includes(first.batch_status)) return estimates;
    const scheduled = new Date(first.scheduled_at).getTime();
    const accepted = first.accepted_at ? new Date(first.accepted_at).getTime() : null;
    const gpsTime = first.recorded_at ? new Date(first.recorded_at).getTime() : null;
    const live = first.batch_status === 'in_progress' && gpsTime != null && first.driver_latitude != null && first.driver_longitude != null;
    let time = live ? gpsTime : Math.max(scheduled, accepted == null ? scheduled : accepted + 15 * MINUTE);
    let position = { lat: first.driver_latitude, lon: first.driver_longitude };
    let index = 0;
    for (const stop of stops) {
        if (['collected', 'received', 'unsuccessful', 'cancelled'].includes(stop.return_status)) continue;
        const destination = { lat: stop.pickup_latitude, lon: stop.pickup_longitude };
        if (live) {
            const km = distanceKm(position, destination);
            time += Math.max(2 * MINUTE, km == null ? 10 * MINUTE : km / 20 * 60 * MINUTE);
            position = destination;
        } else {
            time = Math.max(scheduled, accepted == null ? scheduled : accepted + 15 * MINUTE) + index * 10 * MINUTE;
        }
        if (Number.isFinite(time)) estimates.set(stop.return_id, new Date(time).toISOString());
        if (live) time += 5 * MINUTE;
        index++;
    }
    return estimates;
}

async function attachPickupEstimates(pool, records) {
    const ids = [...new Set(records.map(r => r.batch_id).filter(Boolean))];
    if (!ids.length) return records;
    const { rows } = await pool.query(
        "SELECT b.id batch_id,b.status batch_status,b.scheduled_at,b.accepted_at,u.full_name driver_name,br.return_id,r.status return_status,r.pickup_latitude,r.pickup_longitude,l.latitude driver_latitude,l.longitude driver_longitude,l.recorded_at FROM pickup_batches b JOIN batch_returns br ON br.batch_id=b.id JOIN returns r ON r.id=br.return_id LEFT JOIN drivers d ON d.id=b.driver_id LEFT JOIN users u ON u.id=d.user_id LEFT JOIN LATERAL(SELECT latitude,longitude,recorded_at FROM driver_locations WHERE driver_id=d.id ORDER BY recorded_at DESC LIMIT 1) l ON true WHERE b.id=ANY($1::uuid[]) ORDER BY b.id,br.stop_order NULLS LAST,r.created_at,r.id",
        [ids]
    );
    const groups = new Map();
    for (const row of rows) {
        if (!groups.has(row.batch_id)) groups.set(row.batch_id, []);
        groups.get(row.batch_id).push(row);
    }
    const details = new Map();
    for (const stops of groups.values()) {
        const times = estimateStops(stops);
        for (const stop of stops) details.set(stop.return_id, {
            estimated_pickup_at: times.get(stop.return_id) || null,
            batch_status: stop.batch_status, driver_name: stop.driver_name,
            estimate_updated_at: stop.batch_status === 'in_progress' ? stop.recorded_at : null
        });
    }
    return records.map(r => ({ ...r, ...(details.get(r.id) || {}) }));
}
module.exports = { distanceKm, estimateStops, attachPickupEstimates };
