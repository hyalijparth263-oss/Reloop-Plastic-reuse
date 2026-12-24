const columns = [
    'id', 'tracking_code', 'area', 'plastic_type', 'weight_grams', 'status',
    'created_at', 'collected_grams', 'collected_at', 'batch_status', 'estimated_pickup_at'
];
function csvCell(value) {
    const text = value instanceof Date ? value.toISOString() : String(value ?? '');
    return '"' + text.replaceAll('"', '""') + '"';
}
function buildCsvReport(rows) {
    return [columns.join(','), ...rows.map(row => columns.map(key => csvCell(row[key])).join(','))].join('\r\n') + '\r\n';
}
module.exports = { buildCsvReport };
