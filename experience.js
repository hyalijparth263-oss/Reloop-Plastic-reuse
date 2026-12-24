/* Progressive visual enhancement and analytics presentation. */
(() => {
    'use strict';
    const main = document.querySelector('.main-content');
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)');
    const field = document.createElement('div');
    field.className = 'ambient-field';
    field.setAttribute('aria-hidden', 'true');
    const canvas = document.createElement('canvas');
    field.append(canvas);
    main.prepend(field);
    const ctx = canvas.getContext('2d');
    const globe = document.getElementById('loopGlobe');
    const globeCtx = globe?.getContext('2d');
    let width = 0, height = 0, globeSize = 0, frame = 0, last = 0;
    let globeVisible = true, accent = [30, 215, 96];
    const pointer = { x: -1000, y: -1000, tx: -1000, ty: -1000, active: false };
    let points = [];
    let seed = 1729;
    const random = () => { seed = (seed * 16807) % 2147483647; return (seed - 1) / 2147483646; };
    function color() {
        const active = document.querySelector('.screen:not(.hidden)');
        const tone = active ? getComputedStyle(active).getPropertyValue('--workspace-tone').trim() : '';
        const hex = tone || getComputedStyle(document.documentElement).getPropertyValue('--accent').trim();
        if (/^#[0-9a-f]{6}$/i.test(hex)) accent = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16));
    }
    function sizeCanvas(el, w, h, context) {
        if (!el || !context || !w || !h) return;
        const dpr = Math.min(window.devicePixelRatio || 1, 2);
        el.width = Math.round(w * dpr);
        el.height = Math.round(h * dpr);
        context.setTransform(dpr, 0, 0, dpr, 0, 0);
    }
    function resize() {
        width = main.clientWidth;
        height = window.innerHeight;
        field.style.left = Math.max(0, main.getBoundingClientRect().left) + 'px';
        sizeCanvas(canvas, width, height, ctx);
        globeSize = globe?.getBoundingClientRect().width || 0;
        sizeCanvas(globe, globeSize, globeSize, globeCtx);
        seed = 1729;
        points = Array.from({ length: Math.min(60, Math.max(18, Math.floor(width / 22))) }, () => ({
            x: random(), y: random(), phase: random() * Math.PI * 2, speed: .3 + random() * .7
        }));
        if (reduced.matches) draw(0);
    }
    function drawField(t) {
        if (!ctx) return;
        ctx.clearRect(0, 0, width, height);
        pointer.x += (pointer.tx - pointer.x) * .07;
        pointer.y += (pointer.ty - pointer.y) * .07;
        const positions = points.map(p => {
            let x = p.x * width + Math.sin(t * .00022 * p.speed + p.phase) * 17;
            let y = p.y * height + Math.cos(t * .00019 * p.speed + p.phase) * 14;
            if (pointer.active) {
                const dx = x - pointer.x, dy = y - pointer.y, distance = Math.hypot(dx, dy);
                if (distance < 125 && distance > 1) {
                    const push = (1 - distance / 125) * 24;
                    x += dx / distance * push;
                    y += dy / distance * push;
                }
            }
            return { x, y };
        });
        const rgb = accent.join(',');
        for (let i = 0; i < positions.length; i++) {
            const a = positions[i];
            for (let j = i + 1; j < positions.length; j++) {
                const b = positions[j], d = Math.hypot(a.x - b.x, a.y - b.y);
                if (d > 110) continue;
                ctx.strokeStyle = 'rgba(' + rgb + ',' + ((1 - d / 110) * .16) + ')';
                ctx.lineWidth = .8;
                ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.stroke();
            }
            ctx.fillStyle = 'rgba(' + rgb + ',.30)';
            ctx.beginPath(); ctx.arc(a.x, a.y, 1.35, 0, Math.PI * 2); ctx.fill();
        }
        if (pointer.active && !reduced.matches) {
            const glow = ctx.createRadialGradient(pointer.x, pointer.y, 0, pointer.x, pointer.y, 180);
            glow.addColorStop(0, 'rgba(' + rgb + ',.045)'); glow.addColorStop(1, 'rgba(' + rgb + ',0)');
            ctx.fillStyle = glow; ctx.fillRect(pointer.x - 180, pointer.y - 180, 360, 360);
        }
    }
    function drawGlobe(t) {
        if (!globeCtx || !globeSize || !globeVisible) return;
        const c = globeCtx, s = globeSize, mid = s / 2, r = s * .33, rgb = accent.join(',');
        c.clearRect(0, 0, s, s);
        const shine = c.createRadialGradient(mid - r * .48, mid - r * .65, 0, mid, mid, r * 1.25);
        shine.addColorStop(0, 'rgba(67,132,113,.65)');
        shine.addColorStop(.48, 'rgba(22,61,54,.85)');
        shine.addColorStop(.83, 'rgba(8,25,27,.98)');
        shine.addColorStop(1, 'rgba(40,96,77,.9)');
        c.fillStyle = shine; c.beginPath(); c.arc(mid, mid, r, 0, Math.PI * 2); c.fill();
        c.save(); c.beginPath(); c.arc(mid, mid, r, 0, Math.PI * 2); c.clip();
        const turn = t * .00009 + (pointer.active ? Math.max(-.25, Math.min(.25, (pointer.tx / Math.max(width, 1) - .5) * .5)) : 0);
        const tilt = .28;
        function project(lat, lon) {
            const x = Math.cos(lat) * Math.sin(lon + turn);
            const y = Math.sin(lat), z = Math.cos(lat) * Math.cos(lon + turn);
            return [mid + r * x, mid - r * (y * Math.cos(tilt) - z * Math.sin(tilt)), y * Math.sin(tilt) + z * Math.cos(tilt)];
        }
        function line(samples) {
            c.beginPath(); let drawing = false;
            for (const [x, y, z] of samples) {
                if (z < 0) { drawing = false; continue; }
                if (!drawing) { c.moveTo(x, y); drawing = true; } else c.lineTo(x, y);
            }
            c.strokeStyle = 'rgba(' + rgb + ',.27)'; c.lineWidth = .8; c.stroke();
        }
        for (let lat = -75; lat <= 75; lat += 15) {
            line(Array.from({ length: 121 }, (_, i) => project(lat * Math.PI / 180, i * Math.PI * 2 / 120)));
        }
        for (let lon = 0; lon < 360; lon += 15) {
            line(Array.from({ length: 61 }, (_, i) => project(-Math.PI / 2 + i * Math.PI / 60, lon * Math.PI / 180)));
        }
        for (let i = 0; i < 180; i++) {
            const lat = Math.asin(2 * ((i * 73 % 181) / 181) - 1);
            const lon = (i * 2.399963);
            const [x, y, z] = project(lat, lon);
            if (z <= .08) continue;
            c.fillStyle = 'rgba(' + rgb + ',' + (.2 + z * .45) + ')';
            c.beginPath(); c.arc(x, y, .8 + z * .65, 0, Math.PI * 2); c.fill();
        }
        c.restore();
        c.strokeStyle = 'rgba(' + rgb + ',.48)'; c.lineWidth = 1;
        c.beginPath(); c.arc(mid, mid, r, 0, Math.PI * 2); c.stroke();
        for (const [angle, alpha, radius] of [[-.45, .55, .47], [.55, .28, .44]]) {
            c.save(); c.translate(mid, mid); c.rotate(angle);
            c.strokeStyle = 'rgba(' + rgb + ',' + alpha + ')'; c.lineWidth = 1;
            c.beginPath(); c.ellipse(0, 0, s * radius, s * .15, 0, 0, Math.PI * 2); c.stroke();
            const a = t * .00045 + angle * 5;
            c.fillStyle = 'rgb(' + rgb + ')'; c.shadowColor = 'rgb(' + rgb + ')'; c.shadowBlur = 12;
            c.beginPath(); c.arc(Math.cos(a) * s * radius, Math.sin(a) * s * .15, 2.5, 0, Math.PI * 2); c.fill();
            c.restore();
        }
    }
    function draw(t) { drawField(t); drawGlobe(t); }
    function tick(t) {
        if (document.hidden || reduced.matches) { frame = 0; return; }
        if (t - last >= 33) { draw(t); last = t; }
        frame = requestAnimationFrame(tick);
    }
    function motionChanged() {
        if (frame) cancelAnimationFrame(frame);
        frame = 0;
        if (reduced.matches || document.hidden) draw(0);
        else frame = requestAnimationFrame(tick);
    }
    main.addEventListener('pointermove', e => {
        const rect = main.getBoundingClientRect();
        pointer.tx = e.clientX - rect.left; pointer.ty = e.clientY; pointer.active = true;
    }, { passive: true });
    main.addEventListener('pointerleave', () => { pointer.active = false; });
    document.querySelectorAll('.portal-card').forEach(card => {
        card.addEventListener('pointermove', e => {
            const rect = card.getBoundingClientRect();
            card.style.setProperty('--card-x', (e.clientX - rect.left) + 'px');
            card.style.setProperty('--card-y', (e.clientY - rect.top) + 'px');
        }, { passive: true });
        card.addEventListener('pointerleave', () => {
            card.style.removeProperty('--card-x'); card.style.removeProperty('--card-y');
        });
    });
    if ('IntersectionObserver' in window && globe) {
        new IntersectionObserver(entries => { globeVisible = entries[0].isIntersecting; if (reduced.matches) draw(0); }).observe(globe);
    }
    new MutationObserver(() => { color(); if (reduced.matches) draw(0); }).observe(document.documentElement, { attributes: true, attributeFilter: ['style'] });
    const screenObserver = new MutationObserver(() => { color(); if (reduced.matches) draw(0); });
    document.querySelectorAll('.screen').forEach(el => screenObserver.observe(el, { attributes: true, attributeFilter: ['class'] }));
    window.addEventListener('resize', resize);
    if ('ResizeObserver' in window) {
        const observer = new ResizeObserver(resize);
        observer.observe(main);
        if (globe) observer.observe(globe);
    }
    document.addEventListener('visibilitychange', motionChanged);
    reduced.addEventListener('change', motionChanged);
    color(); resize(); motionChanged();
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
