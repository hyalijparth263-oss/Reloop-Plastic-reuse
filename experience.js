// Dark appearance preferences and the homepage Earth image viewer.
function setAppearance(name) {
  const allowed = ['graphite', 'midnight', 'evergreen'];
  const value = allowed.includes(name) ? name : 'graphite';
  document.documentElement.dataset.appearance = value;
  document.querySelectorAll('.appearance-option').forEach(button => {
    button.setAttribute('aria-pressed', String(button.dataset.appearance === value));
  });
  try { localStorage.setItem('reloop_appearance', value); } catch (_) {}
}
function initAppearance() {
  let saved = 'graphite';
  try { saved = localStorage.getItem('reloop_appearance') || saved; } catch (_) {}
  setAppearance(saved);
}
(() => {
  const view = document.getElementById('earthView');
  const image = document.getElementById('earthImage');
  if (!view || !image) return;
  const minus = document.getElementById('earthZoomOut');
  const plus = document.getElementById('earthZoomIn');
  const reset = document.getElementById('earthReset');
  const readout = document.getElementById('earthZoomLevel');
  let zoom = 1, x = 0, y = 0, drag = null;
  const clamp = (v, min, max) => Math.max(min, Math.min(max, v));
  function update() {
    const limit = view.clientWidth * Math.max(0, (1.12 * zoom - 1) / 2);
    x = clamp(x, -limit, limit); y = clamp(y, -limit, limit);
    image.style.transform = 'translate(-50%,-50%) translate(' + x + 'px,' + y + 'px) scale(' + zoom + ')';
    view.classList.toggle('is-zoomed', zoom > 1);
    if (minus) minus.disabled = zoom <= 1;
    if (plus) plus.disabled = zoom >= 2;
    if (readout) readout.textContent = zoom.toFixed(1) + '×';
  }
  function changeZoom(delta) {
    zoom = clamp(Math.round((zoom + delta) * 10) / 10, 1, 2);
    if (zoom === 1) { x = 0; y = 0; }
    update();
  }
  plus?.addEventListener('click', () => changeZoom(.5));
  minus?.addEventListener('click', () => changeZoom(-.5));
  reset?.addEventListener('click', () => { zoom=1; x=0; y=0; update(); });
  view.addEventListener('pointerdown', e => {
    if (zoom <= 1 || e.button !== 0) return;
    drag = { id:e.pointerId, x:e.clientX, y:e.clientY };
    view.setPointerCapture(e.pointerId); view.classList.add('is-dragging');
  });
  view.addEventListener('pointermove', e => {
    if (!drag || e.pointerId !== drag.id) return;
    x += e.clientX - drag.x; y += e.clientY - drag.y;
    drag.x=e.clientX; drag.y=e.clientY; update();
  });
  const end = () => { drag=null; view.classList.remove('is-dragging'); };
  view.addEventListener('pointerup', end);
  view.addEventListener('pointercancel', end);
  view.addEventListener('lostpointercapture', end);
  view.addEventListener('keydown', e => {
    if (e.key === '+' || e.key === '=') { e.preventDefault(); changeZoom(.5); return; }
    if (e.key === '-') { e.preventDefault(); changeZoom(-.5); return; }
    const delta = { ArrowLeft:[-12,0], ArrowRight:[12,0], ArrowUp:[0,-12], ArrowDown:[0,12] }[e.key];
    if (!delta || zoom <= 1) return;
    e.preventDefault(); x+=delta[0]; y+=delta[1]; update();
  });
  window.addEventListener('resize', update);
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape') {
      document.getElementById('themeMenu')?.classList.add('hidden');
      document.querySelector('.theme-toggle-btn')?.setAttribute('aria-expanded','false');
    }
  });
  update();
})();


// Analytics requests report failures and retain the last successful view.
let analyticsRequest = 0;
async function loadAnalytics() {
    const request = ++analyticsRequest;
    const status = $('analyticsStatus'), refresh = $('analyticsRefresh');
    if (status) { status.dataset.state = 'loading'; status.textContent = 'Loading platform data…'; }
    if (refresh) refresh.disabled = true;
    try {
        const data = await api('/analytics');
        if (request !== analyticsRequest) return;
        for (const [id, value] of Object.entries(data.metrics || {})) {
            const el = $(id);
            if (!el) continue;
            if (id === 'aProgress') el.style.width = value;
            else el.textContent = value;
        }
        const list = $('analyticsMaterials');
        if (list) {
            list.replaceChildren();
            const materials = data.materials || [];
            const total = materials.reduce((n, item) => n + Number(item.grams), 0);
            if (!materials.length) {
                const empty = document.createElement('p');
                empty.className = 'muted-text'; empty.textContent = 'No material submissions yet.'; list.append(empty);
            }
            for (const item of materials) {
                const row = document.createElement('div'); row.className = 'material-row';
                const label = document.createElement('strong'); label.textContent = item.type;
                const track = document.createElement('div'); track.className = 'material-track';
                const fill = document.createElement('div'); fill.className = 'material-fill';
                fill.style.width = (total ? Number(item.grams) / total * 100 : 0) + '%';
                track.append(fill);
                const weight = document.createElement('span'); weight.className = 'material-weight';
                weight.textContent = (Number(item.grams) / 1000).toFixed(3) + ' kg';
                row.append(label, track, weight); list.append(row);
            }
        }
        if (status) { status.dataset.state = 'ready'; status.textContent = 'Updated ' + new Date().toLocaleTimeString(); }
    } catch (error) {
        if (request === analyticsRequest && status) {
            status.dataset.state = 'error';
            status.textContent = 'Analytics could not be loaded. ' + (error.message || 'Please try again.') + ' Use Refresh Data to retry.';
        }
    } finally {
        if (request === analyticsRequest && refresh) refresh.disabled = false;
    }
}
async function downloadReport() {
    const status = $('analyticsStatus'), button = $('analyticsExport');
    if (button) button.disabled = true;
    try {
        const data = await api('/analytics/report');
        if (typeof data.csv !== 'string') throw Error('The server did not return a CSV report.');
        const url = URL.createObjectURL(new Blob(['\uFEFF', data.csv], { type: 'text/csv;charset=utf-8' }));
        const link = document.createElement('a');
        link.href = url; link.download = 'reloop-report-' + new Date().toISOString().slice(0, 10) + '.csv'; document.body.append(link); link.click(); link.remove();
        if (status) { status.dataset.state = 'ready'; status.textContent = 'CSV export is ready.'; }
        setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (error) {
        if (status) { status.dataset.state = 'error'; status.textContent = 'Export failed. ' + (error.message || 'Please try again.'); }
    } finally { if (button) button.disabled = false; }
}

// Pickup scheduling and customer tracking
const indiaDateTime = new Intl.DateTimeFormat('en-IN', {
    timeZone: 'Asia/Kolkata', weekday: 'short', day: 'numeric', month: 'short',
    year: 'numeric', hour: 'numeric', minute: '2-digit', hour12: true
});
function formatPickupTime(value) {
    const date = new Date(value);
    return Number.isFinite(date.getTime()) ? indiaDateTime.format(date) + ' IST' : '';
}
function pickupScheduleIso() {
    const value = $('pickupSchedule')?.value;
    if (!value) throw Error('Choose the first pickup date and time.');
    const date = new Date(value + ':00+05:30');
    if (!Number.isFinite(date.getTime()) || date.getTime() < Date.now() - 60000) {
        throw Error('Choose a future pickup date and time in IST.');
    }
    return date.toISOString();
}
function pickupSummaryHtml(r) {
    let label = 'Pickup schedule', title, detail;
    if (r.status === 'received') {
        title = 'Received by recycler'; detail = 'Your material has completed its journey.';
    } else if (r.status === 'collected') {
        title = 'Pickup completed'; detail = r.collected_at ? 'Collected ' + formatPickupTime(r.collected_at) : 'Your material is with the collection team.';
    } else if (r.status === 'unsuccessful') {
        title = 'Pickup unsuccessful'; detail = 'Contact your collection centre for the next step.';
    } else if (['delivered', 'received', 'company_assigned', 'company_accepted', 'company_in_transit', 'company_delivered', 'completed'].includes(r.batch_status)) {
        title = 'Awaiting return confirmation'; detail = 'The route has reached the collection centre. Contact the centre if this status needs review.';
    } else if (r.estimated_pickup_at) {
        label = r.batch_status === 'in_progress' ? 'Live pickup estimate' : 'Planned pickup';
        title = formatPickupTime(r.estimated_pickup_at);
        detail = r.batch_status === 'in_progress'
            ? 'Driver is on the way. Estimate uses the latest GPS update and route order.'
            : r.batch_status === 'accepted'
                ? 'Route accepted' + (r.driver_name ? ' by ' + r.driver_name : '') + '. Pickup time is an estimate.'
                : 'Route assigned' + (r.driver_name ? ' to ' + r.driver_name : '') + '. Waiting for driver acceptance.';
        if (r.estimate_updated_at) detail += ' GPS updated ' + formatPickupTime(r.estimate_updated_at) + '.';
    } else {
        title = 'Awaiting pickup schedule'; detail = 'The collection centre will assign a driver and set a pickup time.';
    }
    return '<div class="pickup-summary"><span class="pickup-label">' + esc(label) + '</span><strong>' +
        esc(title) + '</strong><p>' + esc(detail) + '</p></div>';
}
function showSubmittedTracking(code, unassigned) {
    const box = $('submittedTracking');
    if (!box) return;
    box.replaceChildren();
    const summary = document.createElement('div');
    summary.className = 'pickup-summary';
    summary.innerHTML = pickupSummaryHtml({}).replace(/^<div class="pickup-summary">|<\/div>$/g, '');
    const button = document.createElement('button');
    button.className = 'btn btn-secondary';
    button.textContent = 'Track ' + code;
    button.addEventListener('click', () => trackByCode(code));
    box.append(summary, button);
}
let trackingSequence = 0, lastTrackingView = '';
async function trackReturn(silent = false) {
    const code = $('trackingId')?.value.trim();
    if (!code) { $('trackingResult').textContent = 'Enter the tracking code from your return history.'; return; }
    const request = ++trackingSequence;
    if (!silent) { lastTrackingView = ''; $('trackingResult').textContent = 'Loading journey…'; }
    try {
        const d = await api('/returns/' + encodeURIComponent(code));
        if (request !== trackingSequence || $('trackingId').value.trim() !== code || $('trackingScreen').classList.contains('hidden')) return;
        const signature = JSON.stringify(d);
        if ($('trackingLiveStatus')) $('trackingLiveStatus').textContent = 'Tracking refreshes every 12 seconds while this page is open.';
        if (signature === lastTrackingView) return;
        lastTrackingView = signature;
        const step = d.status === 'received' ? 5 : d.status === 'collected' ? 4 :
            d.batch_status === 'in_progress' ? 3 : d.batch_status === 'accepted' ? 2 :
                d.batch_status === 'assigned' ? 1 : 0;
        const stages = ['Return submitted', 'Driver assigned', 'Driver accepted', 'Pickup on the way', 'Material collected', 'Recycler received'];
        const timeline = stages.map((name, i) => '<li class="' + (i < step ? 'is-complete' : i === step ? 'is-current' : '') +
            '"' + (i === step ? ' aria-current="step"' : '') + '>' + esc(name) + '</li>').join('');
        $('trackingResult').innerHTML = '<article class="record"><h3>' + esc(d.plastic_type) + ' · ' + esc(d.area) +
            '</h3><p>Tracking code: ' + esc(d.tracking_code || code) + '</p><p>Status: ' + esc(d.status) + ' · ' +
            Number(d.weight_grams).toLocaleString() + ' g</p>' + pickupSummaryHtml(d) +
            '<p>Collection centre: ' + esc(d.centre_name || 'Awaiting centre assignment') +
            '</p><ol class="tracking-timeline" aria-label="Journey progress">' + timeline + '</ol></article>';
        const points = [];
        if (d.pickup_latitude != null && d.pickup_longitude != null) points.push({ kind: 'pickup', id: d.id, label: 'Customer pickup · ' + code, latitude: d.pickup_latitude, longitude: d.pickup_longitude });
        if (d.centre_latitude != null && d.centre_longitude != null) points.push({ kind: 'centre', id: d.centre_id, label: d.centre_name || 'Collection centre', latitude: d.centre_latitude, longitude: d.centre_longitude });
        if (d.driver_latitude != null && d.driver_longitude != null) points.push({ kind: 'driver', id: d.driver_id, label: 'Active driver', latitude: d.driver_latitude, longitude: d.driver_longitude });
        $('trackingMap')?.classList.toggle('hidden', !points.length);
        if (points.length) renderMap('trackingMap', points);
    } catch (error) {
        if (request === trackingSequence && silent && $('trackingLiveStatus')) {
            $('trackingLiveStatus').textContent = 'Live refresh unavailable. Retrying automatically.';
        }
        if (request === trackingSequence && !silent) {
            $('trackingResult').textContent = error.message;
            $('trackingMap')?.classList.add('hidden');
        }
    }
}
document.addEventListener('DOMContentLoaded', () => {
    const schedule = $('pickupSchedule');
    if (schedule) {
        const indiaLocal = new Date(Date.now() + (330 + 30) * 60000).toISOString().slice(0, 16);
        schedule.value = indiaLocal;
    }
    // Poll only visible views, including when a driver accepts from another device.
    setInterval(() => {
        if (document.hidden || !user) return;
        if (!$('trackingScreen')?.classList.contains('hidden') && $('trackingId')?.value.trim()) trackReturn(true);
        if (user.role === 'customer' && !$('customerScreen')?.classList.contains('hidden')) loadCustomerReturns();
    }, 12000);
});
