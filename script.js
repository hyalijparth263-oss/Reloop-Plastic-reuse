'use strict';
const API = '/api';
const AREAS = ['Katraj', 'Kondhwa', 'Bibwewadi', 'Dhankawadi', 'Warje', 'Baner', 'Wakad', 'Hadapsar', 'Hinjawadi', 'Kothrud', 'Pimple Saudagar', 'Viman Nagar', 'Vishrantwadi', 'Sinhagad Road'];
const PORTAL_PATHS = { customer: '/customer', collection_center: '/collection-centre', company: '/company', driver: '/driver' };
const $ = id => document.getElementById(id); const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); const kg = g => (Number(g || 0) / 1000).toFixed(3);
let user = JSON.parse(localStorage.getItem('reloop_user') || 'null'), roleChoice = 'customer', authMode = 'login', historyStack = ['homeScreen'], historyIndex = 0, selectedReturns = new Set(), selectedArea = null, socket = null, liveWatchId = null, driverAssignmentPollTimer = null, driverAssignmentSnapshot = null, lastDriverNoticeKey = '', lastDriverGpsPosition = null, lastDriverGpsSentAt = 0, driverMapLocationId = null;
const mapInstances = new Map(), mapMarkers = new Map(), mapObservers = new Map(), mapRouteLayers = new Map(), mapRouteStatus = new Map(), mapRouteCache = new Map(), mapRouteGenerations = new Map(), mapRouteTimers = new Map(), mapLastLocations = new Map(), mapViewInitialized = new Set();
let mapRouteQueue = Promise.resolve(), lastMapRouteRequest = 0;
let pickupLocationConfirmed = false, confirmedPickupAddress = '', pickupPinAddress = '', pickupDraftAddress = '', pickupAddressMatches = [];
async function api(path, options = {}) { const r = await fetch(API + path, { ...options, headers: { 'Content-Type': 'application/json', ...(user?.token ? { Authorization: `Bearer ${user.token}` } : {}), ...(options.headers || {}) } }); const data = await r.json().catch(() => ({})); if (!r.ok) throw Error(data.error || `Request failed (${r.status})`); return data }
function msg(id, text, kind = '') { const e = $(id); if (e) { e.textContent = text; e.className = 'status-message ' + kind } } function showError(id, e) { msg(id, e.message || String(e), 'error') } function roleLabel(r) { return ({ customer: 'Customer', collection_center: 'Collection Centre', company: 'Company', driver: 'Driver', admin: 'Administrator' })[r] || r }
function screen(id, push = true) { document.querySelectorAll('.screen').forEach(x => x.classList.add('hidden')); $(id)?.classList.remove('hidden'); document.querySelectorAll('.nav').forEach(x => x.classList.remove('active')); const map = { homeScreen: 'navHome', customerScreen: 'navCustomer', collectionScreen: 'navCentre', companyScreen: 'navCompany', driverScreen: 'navDriver', trackingScreen: 'navCustomer', analyticsScreen: 'navAnalytics', aboutScreen: 'navAbout' }; $(map[id])?.classList.add('active'); const names = { homeScreen: 'Home', authScreen: 'Account Access', customerScreen: 'Customer Workspace', trackingScreen: 'Return Journey Tracker', collectionScreen: 'Collection Centre', companyScreen: 'Company Portal', driverScreen: 'Driver Workspace', analyticsScreen: 'Platform Analytics', aboutScreen: 'About ReLoop' }; if ($('topbarPage')) $('topbarPage').textContent = names[id] || 'ReLoop'; if (push && historyStack[historyIndex] !== id) { historyStack = historyStack.slice(0, historyIndex + 1); historyStack.push(id); historyIndex++ } $('sidebar')?.classList.remove('open'); window.scrollTo({ top: 0, behavior: 'smooth' }); setTimeout(refreshVisibleMaps, 260) }
function setPortalPath(role) { const path = PORTAL_PATHS[role] || '/'; if (role) document.body.dataset.portalRole = role; else delete document.body.dataset.portalRole; if (location.pathname !== path) history.pushState({ reloopPortal: role || null }, '', path) }
function goHome() { setPortalPath(null); screen('homeScreen') } function showAbout() { screen('aboutScreen') } function historyBack() { if (historyIndex > 0) screen(historyStack[--historyIndex], false) } function historyForward() { if (historyIndex < historyStack.length - 1) screen(historyStack[++historyIndex], false) } function toggleSidebar() { $('sidebar')?.classList.toggle('open') } function toggleSidebarCollapse() { $('sidebar')?.classList.toggle('collapsed') } function toggleThemeMenu() { const menu = $('themeMenu'); if (!menu) return; const open = menu.classList.toggle('hidden') === false; document.querySelector('.theme-toggle-btn')?.setAttribute('aria-expanded', String(open)) } function hexToRgb(h) { return [parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16)] } function updateSide() { if (navAnalytics) navAnalytics.hidden = !['company', 'collection_center', 'admin'].includes(user?.role); const name = user?.full_name || user?.email?.split('@')[0] || 'Guest User'; if ($('sidebarUser')) $('sidebarUser').textContent = name; if ($('signedInAs')) $('signedInAs').textContent = user ? roleLabel(user.role) : 'Sign in / Register'; if ($('profileAvatar')) $('profileAvatar').textContent = name[0]?.toUpperCase() || 'R'; if ($('topbarUser')) $('topbarUser').textContent = user ? name : 'Sign In / Register'; if ($('logoutBtn')) $('logoutBtn').hidden = !user }
function stopDriverGps() { if (liveWatchId !== null) { navigator.geolocation?.clearWatch(liveWatchId); liveWatchId = null } lastDriverGpsPosition = null; lastDriverGpsSentAt = 0 }
function handleProfileClick() { if (!user) openRoleLogin('customer'); else alert(`${user.email} · ${roleLabel(user.role)}`) } function logout() { stopDriverGps(); localStorage.removeItem('reloop_user'); user = null; clearInterval(driverAssignmentPollTimer); driverAssignmentPollTimer = null; updateSide(); setPortalPath(null); screen('homeScreen'); socket?.disconnect() }
function selectAuthRole(role) {
  if ($('authScreen')) $('authScreen').dataset.role = role;
  if (role && document.body) document.body.dataset.portalRole = role;
  roleChoice = role;
  const publicRole = ['customer', 'company'].includes(role);
  const copy = {
    customer: { badge: 'Customer portal', heading: 'A simple way to return plastic.', description: 'Create a pickup request, set your doorstep location and follow the collection.', features: ['01 · Choose plastic and enter its weight', '02 · Pin your pickup address', '03 · Track collection and confirmed impact'] },
    collection_center: { badge: 'Collection Centre portal', heading: 'Your local pickup desk.', description: 'Centre accounts are provisioned for their own service area and driver team.', features: ['01 · Review requests by locality', '02 · Verify returns and assign a driver', '03 · Confirm receipt and dispatch onward'] },
    driver: { badge: 'Driver portal', heading: 'Your route, one clear stop at a time.', description: 'Sign in with the driver email assigned by your collection centre.', features: ['01 · Accept your assigned route', '02 · Start GPS and follow each stop', '03 · Record pickups and arrival'] },
    company: { badge: 'Company portal', heading: 'Receive recovered material.', description: 'Create a company account or sign in to manage your receiving point and incoming batches.', features: ['01 · Save your receiving address', '02 · Follow inbound deliveries', '03 · Confirm the received weight'] }
  }[role] || {};
  if ($('authRoleBadge')) $('authRoleBadge').textContent = copy.badge || roleLabel(role) + ' portal';
  if ($('authArtHeading')) $('authArtHeading').textContent = copy.heading || 'ReLoop workspace';
  if ($('authArtDescription')) $('authArtDescription').textContent = copy.description || 'Sign in to continue.';
  if ($('authFeatureList')) $('authFeatureList').innerHTML = (copy.features || []).map(x => '<div class="auth-feature">✓ ' + esc(x) + '</div>').join('');
  if ($('modeBtnRegister')) $('modeBtnRegister').hidden = !publicRole;
  if (!publicRole && authMode === 'register') authMode = 'login';
  if ($('authHeading')) $('authHeading').textContent = roleLabel(role) + ' ' + (authMode === 'login' ? 'Sign In' : authMode === 'verify' ? 'Verify Email' : 'Create Account');
  if ($('authDescription')) $('authDescription').textContent = authMode === 'verify' ? 'Enter the one-time code sent to your email address.' : !publicRole ? roleLabel(role) + ' accounts are provisioned by an administrator. Sign in with your centre’s or team’s assigned email.' : authMode === 'login' ? 'Sign in to your ' + roleLabel(role) + ' portal.' : 'Create your ' + roleLabel(role) + ' account.';
  document.title = (copy.badge || roleLabel(role) + ' portal') + ' · ReLoop';
}
function setAuthMode(mode) {
  if (mode === 'register' && !['customer', 'company'].includes(roleChoice)) { msg('authMessage', 'Collection Centre and Driver accounts are provisioned by an administrator.', 'error'); return }
  authMode = mode; const verify = mode === 'verify', register = mode === 'register';
  $('nameField')?.classList.toggle('hidden', !register); $('extraField')?.classList.add('hidden'); $('otpSection')?.classList.toggle('hidden', !verify);
  $('authPassword')?.closest('.form-group')?.classList.toggle('hidden', verify); $('authEmail')?.closest('.form-group')?.classList.toggle('hidden', verify); if ($('authEmail')) $('authEmail').readOnly = verify;
  $('authSwitchPrompt')?.classList.toggle('hidden', verify); $('modeBtnLogin')?.closest('.auth-mode-toggle')?.classList.toggle('hidden', verify);
  $('modeBtnLogin')?.classList.toggle('active', mode === 'login'); $('modeBtnRegister')?.classList.toggle('active', register);
  if ($('authSubmitText')) $('authSubmitText').textContent = verify ? 'Verify Code' : register ? 'Create Account' : 'Sign In'; selectAuthRole(roleChoice)
}
function toggleAuthMode() { if (authMode === 'verify') return; setAuthMode(authMode === 'login' ? 'register' : 'login') }
function openRoleLogin(role = 'customer') {
  if (user && user.role !== role) { stopDriverGps(); localStorage.removeItem('reloop_user'); user = null; socket?.disconnect(); updateSide() }
  setPortalPath(role); roleChoice = role; setAuthMode('login');
  if ($('authName')) $('authName').value = ''; if ($('authPassword')) $('authPassword').value = ''; if ($('authOtp')) $('authOtp').value = ''; msg('authMessage', ''); screen('authScreen')
}
async function openWorkspace(role) {
  setPortalPath(role);
  if (!user || user.role !== role) { openRoleLogin(role); return }
  roleChoice = role;
  if (role !== 'driver') { clearInterval(driverAssignmentPollTimer); driverAssignmentPollTimer = null }
  if (role === 'customer') { screen('customerScreen'); await loadCustomerReturns(); ensureMap('pickupMap') }
  else if (role === 'collection_center') { screen('collectionScreen'); await loadCentreReturns() }
  else if (role === 'driver') { screen('driverScreen'); await loadDriverAssignments(); startDriverAssignmentPolling() }
  else { screen('companyScreen'); await loadCompany() }
}
function openPortal(role) { openWorkspace(role) } async function handleAuthSubmit() {
  try {
    if (authMode === 'verify') {
      const d = await api('/auth/verify-email', { method: 'POST', body: JSON.stringify({ email: $('authEmail').value.trim(), code: $('authOtp').value.trim() }) });
      if (d.role !== roleChoice) { msg('authMessage', 'These details belong to ' + roleLabel(d.role) + '. Open the ' + roleLabel(d.role) + ' portal to continue.', 'error'); return }
      user = d; localStorage.setItem('reloop_user', JSON.stringify(d)); updateSide(); connectLiveSocket(); msg('authMessage', 'Email verified. Your account is ready.', 'success'); await openWorkspace(roleChoice); return
    }
    const body = { email: $('authEmail').value.trim(), password: $('authPassword').value, role: roleChoice, requested_role: authMode === 'login' ? roleChoice : undefined, full_name: $('authName')?.value.trim() };
    const d = await api('/auth/' + authMode, { method: 'POST', body: JSON.stringify(body) });
    if (d.verification_required) { setAuthMode('verify'); msg('authMessage', d.message, 'success'); return }
    if (d.role !== roleChoice) { msg('authMessage', 'These details belong to ' + roleLabel(d.role) + '. Open the ' + roleLabel(d.role) + ' portal and sign in there.', 'error'); return }
    user = d; localStorage.setItem('reloop_user', JSON.stringify(d)); updateSide(); connectLiveSocket(); msg('authMessage', 'Signed in.', 'success'); await openWorkspace(roleChoice)
  } catch (e) {
    if ((authMode === 'login' && e.message.toLowerCase().includes('verify your email')) || (authMode === 'register' && e.message.toLowerCase().includes('waiting for email verification'))) { setAuthMode('verify'); msg('authMessage', e.message + ' You can request a fresh code below.', 'error') }
    else showError('authMessage', e)
  }
}
async function resendVerification() { try { const d = await api('/auth/resend-verification', { method: 'POST', body: JSON.stringify({ email: $('authEmail').value.trim() }) }); msg('authMessage', d.message, 'success') } catch (e) { showError('authMessage', e) } } function initAreas() { const s = $('area'); if (s) { s.innerHTML = '<option value="">Select locality</option>' + AREAS.map(a => `<option>${esc(a)}</option>`).join(''); s.addEventListener('change', checkArea) } $('weight')?.addEventListener('input', () => { const n = Number($('weight').value || 0); $('calcWeight').textContent = `${n.toLocaleString()} g · ${kg(n)} kg` }) } async function checkArea() {
  if (!$('area')?.value) return;
  try {
    const d = await api('/centres/availability?area=' + encodeURIComponent($('area').value));
    $('centreAvailability').textContent = d.available ? 'Served by ' + d.centres.map(c => c.name).join(', ') : 'No centre is mapped to this locality yet. You can still submit; it will wait in the unassigned pickup queue.';
  } catch (e) { $('centreAvailability').textContent = 'Centre availability could not be loaded.' }
}
function captureLocation() {
  if (!navigator.geolocation) { msg('locationMessage', 'Location is unavailable in this browser. You can click the map to place the pin.', 'error'); return }
  if (location.protocol !== 'https:' && !['localhost', '127.0.0.1'].includes(location.hostname)) return msg('locationMessage', 'Browser GPS needs a secure page. Open this project at http://localhost:3000, or click the map to set the pin.', 'error');
  msg('locationMessage', 'Finding your device location… allow the browser prompt if it appears.');
  const success = p => {
    const accuracy = Math.round(p.coords.accuracy || 0);
    setPickupLocation(p.coords.latitude, p.coords.longitude, true);
    msg('locationMessage', accuracy > 500 ? 'Approximate location found (' + accuracy + ' m accuracy). Drag the pin to your exact doorstep.' : 'Location found (' + accuracy + ' m accuracy). Drag the pin to your exact doorstep if needed.', 'success')
  };
  const failure = e => {
    const reasons = { 1: 'The browser blocked location access. Click the lock icon beside the address, set Location to Allow for localhost, refresh the page, and try again.', 2: 'Windows/browser could not provide location. Turn on Windows Location Services, check Wi-Fi is on, retry, or click the map to place the pin.', 3: 'Location lookup timed out. Keep Wi-Fi on and try again; you can also click the map to place the pin.' };
    msg('locationMessage', reasons[e.code] || 'Could not get location (' + e.message + '). Click the map to place the pickup pin.', 'error')
  };
  navigator.geolocation.getCurrentPosition(success, e => {
    if (e.code === 1) return failure(e);
    msg('locationMessage', 'Trying the device location service again…');
    navigator.geolocation.getCurrentPosition(success, failure, { enableHighAccuracy: false, timeout: 18000, maximumAge: 60000 })
  }, { enableHighAccuracy: true, timeout: 12000, maximumAge: 30000 })
}
function updatePickupConfirmation() {
  const lat = $('pickupLatitude')?.value, lon = $('pickupLongitude')?.value;
  const hasPin = lat !== '' && lon !== '' && Number.isFinite(Number(lat)) && Number.isFinite(Number(lon));
  const button = $('confirmPickupBtn'), status = $('pickupConfirmStatus');
  if (button) {
    button.disabled = !hasPin;
    button.classList.toggle('is-confirmed', pickupLocationConfirmed);
    button.textContent = pickupLocationConfirmed ? '✓ Pickup point confirmed' : 'Confirm pickup point';
  }
  if (status) {
    status.classList.toggle('is-confirmed', pickupLocationConfirmed);
    status.textContent = pickupLocationConfirmed ? 'Pickup point confirmed. The driver will be sent to this pin.' : hasPin ? 'Review the pin, adjust it if needed, then confirm.' : 'Find an address or set a pin, then confirm the pickup point.';
  }
}
async function findPickupAddress() {
  const address = $('pickupAddress')?.value.trim() || '', button = document.querySelector('.pickup-address-search');
  if (!user || user.role !== 'customer') return openRoleLogin('customer');
  if (address.length < 5) return msg('locationMessage', 'Enter a fuller home, work, or pickup address first.', 'error');
  const originalText = button?.textContent;
  if (button) { button.disabled = true; button.textContent = 'Finding address…' }
  msg('locationMessage', 'Searching the address and moving the map to its match…');
  try {
    const data = await api('/geocode/pickup', { method: 'POST', body: JSON.stringify({ address }) });
    if ($('pickupAddress')?.value.trim() !== address) return msg('locationMessage', 'The address changed during search. Search the updated address to move the map there.');
    pickupAddressMatches = Array.isArray(data.matches) ? data.matches : (Number.isFinite(Number(data.latitude)) ? [data] : []);
    if (!pickupAddressMatches.length) throw Error('No matching address found. Add the house number, street, or area, or place the pin on the map.');
    renderPickupAddressMatches();
    choosePickupAddressMatch(0);
    if (pickupAddressMatches.length > 1) msg('locationMessage', 'Found ' + pickupAddressMatches.length + ' possible matches. Choose the correct one, then refine the pin to your exact entrance.');
  } catch (e) { showError('locationMessage', e) }
  finally { if (button) { button.disabled = false; button.textContent = originalText || 'Find this address on map ↗' } }
}
function clearPickupAddressMatches() {
  pickupAddressMatches = [];
  const group = $('pickupAddressMatchGroup'), select = $('pickupAddressMatchSelect');
  if (select) select.replaceChildren();
  if (group) group.hidden = true;
}
function renderPickupAddressMatches() {
  const group = $('pickupAddressMatchGroup'), select = $('pickupAddressMatchSelect');
  if (!group || !select) return;
  select.replaceChildren();
  pickupAddressMatches.forEach((match, index) => {
    const option = document.createElement('option');
    option.value = String(index);
    option.textContent = (match.display_name || 'Map result') + ' · ' + (match.precision || 'location match');
    select.appendChild(option);
  });
  group.hidden = pickupAddressMatches.length < 2;
}
function choosePickupAddressMatch(index) {
  const match = pickupAddressMatches[index];
  if (!match) return;
  setPickupLocation(match.latitude, match.longitude, true, Number(match.zoom) || 16);
  pickupPinAddress = $('pickupAddress')?.value.trim() || '';
  if ($('pickupAddressMatchSelect')) $('pickupAddressMatchSelect').value = String(index);
  msg('locationMessage', (match.precision || 'Address match') + ': ' + (match.display_name || pickupPinAddress) + '. Check the pin and move it to your exact entrance.');
}
function selectPickupAddressMatch() {
  const index = Number($('pickupAddressMatchSelect')?.value);
  if (Number.isInteger(index)) choosePickupAddressMatch(index);
}
function confirmPickupLocation() {
  const address = $('pickupAddress')?.value.trim() || '', lat = Number($('pickupLatitude')?.value), lon = Number($('pickupLongitude')?.value);
  if (!address) return msg('locationMessage', 'Enter the full pickup address before confirming the map pin.', 'error');
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return msg('locationMessage', 'Find the address on the map, use GPS, or tap the map to place a pin first.', 'error');
  pickupLocationConfirmed = true; confirmedPickupAddress = address;
  setMapMarker('pickupMap', { kind: 'pickup', id: 'customer-location', label: 'Confirmed customer pickup location', latitude: lat, longitude: lon }, false);
  updatePickupConfirmation();
  msg('locationMessage', 'Pickup address and map pin confirmed.');
}
function initPickupLocation() {
  pickupDraftAddress = $('pickupAddress')?.value.trim() || '';
  $('pickupAddress')?.addEventListener('input', () => {
    const address = $('pickupAddress').value.trim();
    if (address !== pickupDraftAddress) {
      if ($('pickupLatitude')?.value !== '') {
        $('pickupLatitude').value = ''; $('pickupLongitude').value = ''; pickupPinAddress = '';
        const markerKey = 'pickupMap:pickup:customer-location', marker = mapMarkers.get(markerKey);
        if (marker) marker.remove(); mapMarkers.delete(markerKey);
      }
      pickupLocationConfirmed = false; confirmedPickupAddress = ''; pickupDraftAddress = address;
      clearPickupAddressMatches();
      msg('locationMessage', 'Address changed. Find the new address or set its pin on the map, then confirm it.');
    }
    updatePickupConfirmation();
  });
  updatePickupConfirmation();
}
async function submitReturn() {
  if (!user || user.role !== 'customer') return openRoleLogin('customer');
  const grams = Number($('weight').value);
  if (!(grams > 0)) return msg('returnMessage', 'Enter a positive weight in grams.', 'error');
  const lat = $('pickupLatitude').value, lon = $('pickupLongitude').value;
  if (lat === '' || lon === '' || !Number.isFinite(Number(lat)) || !Number.isFinite(Number(lon))) return msg('returnMessage', 'Search the pickup address, use GPS, or place a pin on the map first.', 'error');
  const body = { plastic_type: $('plasticType').value, weight_grams: $('weight').value, area: $('area').value, pickup_address: $('pickupAddress').value.trim(), contact_mobile: $('contactMobile').value.trim(), pickup_latitude: lat, pickup_longitude: lon };
  if (!body.area || !body.pickup_address || !body.contact_mobile) return msg('returnMessage', 'Complete the locality, full pickup address and contact mobile number.', 'error');
  if (!pickupLocationConfirmed || confirmedPickupAddress !== body.pickup_address) return msg('returnMessage', 'Review the address and map pin, then confirm the pickup point before submitting.', 'error');
  try {
    const d = await api('/returns', { method: 'POST', body: JSON.stringify(body) });
    msg('returnMessage', 'Return submitted. Tracking code: ' + d.tracking_code + (d.unassigned ? ' · It is waiting in the unassigned pickup queue until a centre is available.' : ''), 'success');
    $('weight').value = ''; showSubmittedTracking(d.tracking_code, d.unassigned); await loadCustomerReturns()
  } catch (e) { showError('returnMessage', e) }
}
async function loadCustomerReturns() {
  if (!user) return;
  try {
    const { returns = [], rewards = {} } = await api('/returns/mine');
    $('historyList').innerHTML = returns.length ? returns.map(r => '<article class="record"><div class="record-header-row"><h3>' + esc(r.plastic_type) + ' · ' + esc(r.area) + '</h3><span class="status-tag status-pending">' + esc(r.status) + '</span></div><p>' + Number(r.weight_grams).toLocaleString() + ' g (' + kg(r.weight_grams) + ' kg) · ' + esc(r.pickup_address) + '</p><p class="record-meta-id">Tracking code: ' + esc(r.tracking_code || r.id) + '</p>' + pickupSummaryHtml(r) + '<button class="btn-mini" onclick="trackByCode(\'' + esc(r.tracking_code || r.id) + '\')">View live tracking</button></article>').join('') : '<div class="empty-state">No plastic returns yet.</div>';
    if ($('rewardPoints')) $('rewardPoints').textContent = rewards.points || 0;
    if ($('rewardText')) $('rewardText').textContent = kg(rewards.confirmed_grams || 0) + ' kg company-confirmed';
    if ($('rewardProgress')) $('rewardProgress').style.width = ((Number(rewards.confirmed_grams || 0) % 30000) / 300) + '%'
  } catch (e) { msg('returnHistory', e.message, 'error') }
}
function teamDriverStatus(d) { if (d.available) return 'Available'; if (d.driver_status === 'on_route') return 'On route'; if (d.driver_status === 'assigned') return 'Route assigned'; if (d.vehicle_status !== 'available') return 'Vehicle unavailable'; return 'Unavailable' }
function batchStatusLabel(status) { return ({ assigned: 'Waiting for driver to accept', accepted: 'Driver accepted · not started', in_progress: 'Driver collecting customer returns', delivered: 'Driver arrived · confirm centre receipt', received: 'At centre · ready for company dispatch', company_assigned: 'Company route assigned', company_accepted: 'Driver accepted · not started', company_in_transit: 'Driver travelling to company', company_delivered: 'At company · confirm received weight', completed: 'Company confirmed receipt', cancelled: 'Cancelled' })[status] || String(status || '').replaceAll('_', ' ') }
function updatePickupButton() { const btn = $('pickupBtn'); if (btn) btn.disabled = !(selectedArea && selectedReturns.size && $('driverSelect')?.value) }
async function loadCentreReturns() {
  if (!user || user.role !== 'collection_center') return;
  try {
    const [areaData, batchData, companyData, teamData] = await Promise.all([api('/centre/areas'), api('/centre/batches'), api('/centre/companies'), api('/centre/drivers')]);
    const areas = areaData.areas || [], batches = batchData.batches || [], companies = companyData.companies || [], drivers = teamData.drivers || [];
    $('centreWeight').textContent = kg(areas.reduce((sum, a) => sum + Number(a.verified_grams || 0), 0));
    $('centreCount').textContent = areas.reduce((sum, a) => sum + Number(a.pending_requests || 0), 0);
    if ($('activeAreas')) $('activeAreas').textContent = areas.filter(a => Number(a.pending_requests) > 0).length;
    $('centreRecords').innerHTML = areas.length ? areas.map(a => {
      const newCount = Number(a.new_requests || 0), ready = Number(a.ready_requests || 0), available = Number(a.available_drivers || 0), active = Number(a.active_drivers || 0);
      const typeList = Object.entries(a.types || {}).map(([type, count]) => '<span class="type-chip">' + esc(type) + ' <b>' + Number(count) + '</b></span>').join('');
      return '<article class="area-queue-card"><div class="area-queue-top"><div><span class="area-overline">LOCAL QUEUE</span><h3>' + esc(a.area) + '</h3></div><span class="status-pill ' + (newCount ? 'status-warn' : ready ? 'status-live' : '') + '">' + (newCount ? newCount + ' TO REVIEW' : ready ? ready + ' READY' : 'UP TO DATE') + '</span></div><div class="area-queue-counts"><div><small>New</small><strong>' + newCount + '</strong></div><div><small>Verified</small><strong>' + ready + '</strong></div><div><small>Available drivers</small><strong>' + available + '</strong></div></div><p class="area-driver-summary">' + (available ? available + ' driver' + (available === 1 ? '' : 's') + ' and vehicle ready' : active ? active + ' driver' + (active === 1 ? '' : 's') + ' assigned or on route' : 'No available driver right now') + (typeList ? ' · ' : '') + '</p>' + (typeList ? '<div class="type-chip-row">' + typeList + '</div>' : '') + '<div class="record-actions"><button class="btn-mini" ' + (!Number(a.pending_requests) ? 'disabled' : '') + ' onclick="showAreaReturns(\'' + esc(a.area) + '\')">Review returns</button><button class="btn-mini btn-outline-mini" ' + (!newCount ? 'disabled' : '') + ' onclick="verifyArea(\'' + esc(a.area) + '\')">Verify ' + newCount + ' new</button></div></article>'
    }).join('') : '<div class="empty-state"><strong>No customer requests yet</strong><p>New submissions for this centre’s service areas will show here.</p></div>';
    $('centreTeam').innerHTML = drivers.length ? drivers.map(d => '<article class="centre-team-card"><div class="centre-team-heading"><div><span>' + esc(d.area) + '</span><h3>' + esc(d.full_name) + '</h3><p>' + esc(d.email) + '</p></div><span class="team-status ' + (d.available ? 'team-ready' : d.driver_status === 'on_route' ? 'team-route' : 'team-busy') + '">' + esc(teamDriverStatus(d)) + '</span></div><div class="centre-team-meta"><span>Vehicle: ' + esc(d.vehicle_status) + '</span><span>Capacity: ' + kg(d.capacity_grams) + ' kg</span></div><p class="team-login-hint">Driver sign-in: use this exact email.</p></article>').join('') : '<div class="empty-state"><strong>No driver is linked to this centre.</strong><p>An administrator must provision one driver account for each service locality.</p></div>';
    const companyOptions = '<option value="">Choose receiving company</option>' + companies.map(c => '<option value="' + esc(c.id) + '">' + esc(c.name) + '</option>').join('');
    $('centrePickups').innerHTML = batches.length ? batches.map(b => {
      let action = '';
      if (b.status === 'delivered') action = '<button class="btn-mini" onclick="receiveAtCentre(\'' + esc(b.id) + '\')">Confirm centre received</button><p>After confirmation, choose the recycler for the next trip.</p>';
      else if (b.status === 'received') action = companies.length ? '<label class="dispatch-company-field"><span>Next destination</span><select id="companyChoice-' + esc(b.id) + '" aria-label="Choose receiving company">' + companyOptions + '</select></label><button class="btn-mini" onclick="dispatchCompany(\'' + esc(b.id) + '\')">Assign company delivery</button>' : '<p>No company destination has a saved receiving address and pin yet.</p>';
      else if (b.status === 'company_delivered') action = '<p>Waiting for the company to confirm the received weight.</p>';
      return '<article class="record batch-summary-card"><div class="record-header-row"><h3>' + esc(b.area) + ' · ' + Number(b.return_count) + ' return' + (Number(b.return_count) === 1 ? '' : 's') + '</h3><span class="status-tag ' + (['completed', 'received'].includes(b.status) ? 'status-live' : 'status-pending') + '">' + esc(batchStatusLabel(b.status)) + '</span></div><p>' + kg(b.expected_grams) + ' kg planned · Driver ' + esc(b.driver_name || 'Not assigned') + '</p><p>Route time: ' + esc(formatPickupTime(b.scheduled_at)) + '</p><p class="record-meta-id">Driver login: ' + esc(b.driver_email || 'not linked') + ' · Route ' + esc(b.id) + '</p>' + action + '</article>'
    }).join('') : '<div class="empty-state"><strong>No routes yet</strong><p>Once you assign verified returns, the driver and each handoff will appear here.</p></div>';
    await loadCentreMap()
  } catch (e) { msg('centreMessage', e.message, 'error') }
}
async function showAreaReturns(area) {
  selectedArea = area; selectedReturns.clear(); $('driverSelect').innerHTML = '<option value="">Loading this area’s driver…</option>'; if ($('driverAvailability')) $('driverAvailability').textContent = 'Checking the driver and vehicle assigned to ' + area + '.'; updatePickupButton();
  try {
    const [returnData, driverData] = await Promise.all([api('/centre/returns?area=' + encodeURIComponent(area)), api('/centre/drivers?area=' + encodeURIComponent(area))]);
    const returns = returnData.returns || [], team = driverData.drivers || [];
    $('centreSelection').innerHTML = '<div class="route-builder-area"><div class="route-builder-heading"><span class="section-kicker">' + esc(area) + ' · VERIFIED RETURNS</span><strong>Select the stops for this route</strong><small>Returns already assigned to a route are removed from this list.</small></div>' + (returns.length ? '<div class="return-pick-list">' + returns.map(r => '<label class="return-pick-option"><input type="checkbox" onchange="toggleReturn(\'' + esc(r.id) + '\',this.checked)"><span class="return-pick-check"></span><span class="return-pick-copy"><strong>' + esc(r.tracking_code || 'Return') + ' · ' + esc(r.plastic_type) + ' · ' + Number(r.weight_grams).toLocaleString() + ' g</strong><small>' + esc(r.pickup_address) + '</small><small>' + esc(r.area) + '</small></span></label>').join('') + '</div>' : '<div class="empty-state">No verified, unassigned returns are waiting here. Verify new requests above or check after the next customer submission.</div>') + '</div>';
    const available = team.filter(d => d.available);
    $('driverSelect').innerHTML = '<option value="">Select this centre’s available driver</option>' + available.map(d => '<option value="' + esc(d.id) + '">' + esc(d.full_name) + ' · ' + esc(d.email) + '</option>').join('');
    if (available.length === 1) $('driverSelect').value = available[0].id;
    $('driverSelect').onchange = updatePickupButton;
    if (available.length) { const d = available[0]; $('driverAvailability').textContent = 'Available for ' + area + ': ' + d.full_name + ' (' + d.email + '). This account receives the route immediately.' }
    else if (team.length) { const d = team[0]; $('driverAvailability').textContent = 'The assigned driver is ' + teamDriverStatus(d).toLowerCase() + ' (' + d.email + '). Check that driver workspace for its current route; a new batch can be assigned when the driver and vehicle are available.' }
    else $('driverAvailability').textContent = 'No driver is linked to ' + area + '. Ask an administrator to provision this centre’s driver.';
    updatePickupButton(); $('centreBuilderPanel')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
  } catch (e) { showError('centreMessage', e) }
} function toggleReturn(id, on) { on ? selectedReturns.add(id) : selectedReturns.delete(id); updatePickupButton() }
async function verifyArea(area) { try { const d = await api('/centre/verify-area', { method: 'POST', body: JSON.stringify({ area }) }); msg('centreMessage', d.verified + ' request' + (d.verified === 1 ? ' is' : 's are') + ' verified. Review the ready returns below.', 'success'); await loadCentreReturns() } catch (e) { showError('centreMessage', e) } }
async function requestPickup() {
  if (!selectedArea || !selectedReturns.size) return msg('centreMessage', 'Choose a locality, then select at least one verified return.', 'error');
  const driver_id = $('driverSelect')?.value;
  if (!driver_id) return msg('centreMessage', 'This centre has no available driver and vehicle for the selected route. Check the driver status and email beside this form.', 'error');
  try {
    const d = await api('/centre/batches', { method: 'POST', body: JSON.stringify({ area: selectedArea, driver_id, return_ids: [...selectedReturns], scheduled_at: pickupScheduleIso() }) });
    msg('centreMessage', 'Route assigned to ' + d.driver_email + '. The matching driver workspace will show it immediately.', 'success'); selectedReturns.clear(); selectedArea = null; $('centreSelection').innerHTML = '<div class="empty-state">Route assigned. Choose another locality above to build the next route.</div>'; if ($('driverAvailability')) $('driverAvailability').textContent = 'Choose a locality to view its driver.'; $('driverSelect').innerHTML = '<option value="">Choose a locality first</option>'; updatePickupButton(); await loadCentreReturns()
  } catch (e) { showError('centreMessage', e); await loadCentreReturns() }
} async function receiveAtCentre(id) { try { await api('/centre/batches/' + encodeURIComponent(id) + '/receive', { method: 'POST', body: '{}' }); msg('centreMessage', 'Centre receipt confirmed. Choose a company destination to dispatch this batch.', 'success'); await loadCentreReturns() } catch (e) { showError('centreMessage', e) } }
async function dispatchCompany(id) { const company_id = $('companyChoice-' + id)?.value; if (!company_id) return msg('centreMessage', 'Choose a company destination first.', 'error'); try { const d = await api('/centre/batches/' + encodeURIComponent(id) + '/company-dispatch', { method: 'POST', body: JSON.stringify({ company_id }) }); msg('centreMessage', 'Company delivery assigned to ' + d.driver_email + '. The driver should see a new alert.', 'success'); await loadCentreReturns() } catch (e) { showError('centreMessage', e) } }
async function loadCompany() {
  if (!user || user.role !== 'company') return;
  try {
    const d = await api('/company/batches'), b = d.batches || [];
    $('companyCount').textContent = b.length;
    $('companyPending').textContent = b.filter(x => x.status !== 'completed').length;
    $('companyReceived').textContent = kg(b.filter(x => x.status === 'completed').reduce((s, x) => s + Number(x.received_grams || 0), 0));
    $('companyPickups').innerHTML = b.map(x => '<article class="record"><h3>' + esc(x.area) + ' · ' + esc(x.status.replaceAll('_', ' ')) + '</h3><p>' + x.return_count + ' returns · ' + kg(x.expected_grams) + ' kg expected</p><p>Route time: ' + esc(formatPickupTime(x.scheduled_at)) + '</p><p class="record-meta-id">Batch ' + esc(x.id) + '</p><div class="record-actions">' + (x.status === 'company_delivered' ? '<button class="btn-mini" onclick="confirmReceived(\'' + esc(x.id) + '\')">Confirm actual received weight</button>' : '') + '</div></article>').join('') || '<div class="empty-state">No authorized batches assigned.</div>';
    try {
      const locationData = await api('/company/location'), c = locationData.company;
      $('companyAddress').value = c.address || '';
      $('companyLatitude').value = c.latitude ?? ''; $('companyLongitude').value = c.longitude ?? '';
      if (c.latitude != null && c.longitude != null) { setCompanyLocation(c.latitude, c.longitude, false); msg('companyLocationMessage', 'Saved company destination is shown on the map.', 'success') }
      else msg('companyLocationMessage', 'Set the company receiving location before dispatching a batch.', 'error')
    } catch (e) { msg('companyLocationMessage', e.message, 'error') }
    const map = await api('/company/map'); renderMap('companyMap', map.locations || [])
  } catch (e) { showError('companyMessage', e) }
}
function captureCompanyLocation() {
  if (!navigator.geolocation) return msg('companyLocationMessage', 'GPS is unavailable in this browser. Click the map to set the company destination.', 'error');
  msg('companyLocationMessage', 'Getting this device’s location...');
  navigator.geolocation.getCurrentPosition(p => {
    setCompanyLocation(p.coords.latitude, p.coords.longitude, true);
    msg('companyLocationMessage', 'Location found (about ' + Math.round(p.coords.accuracy) + ' m accuracy). Save it to use as the company destination.', 'success')
  }, e => {
    const reasons = { 1: 'Location permission is blocked. Allow it in the browser, or click the map to place the company pin.', 2: 'The device could not find its location. Turn on Windows Location Services or click the map.', 3: 'Getting location took too long. Try again or click the map.' };
    msg('companyLocationMessage', reasons[e.code] || e.message, 'error')
  }, { enableHighAccuracy: true, timeout: 20000, maximumAge: 0 })
}
function setCompanyLocation(latitude, longitude, pan = true) {
  $('companyLatitude').value = String(latitude); $('companyLongitude').value = String(longitude);
  setMapMarker('companyLocationMap', { kind: 'company', id: 'company-destination', label: 'Company receiving destination', latitude, longitude }, pan)
}
async function saveCompanyLocation() {
  const address = $('companyAddress').value.trim(), latitude = $('companyLatitude').value, longitude = $('companyLongitude').value;
  if (!address) return msg('companyLocationMessage', 'Enter the receiving address.', 'error');
  if (latitude === '' || longitude === '') return msg('companyLocationMessage', 'Use this device’s location or click the map to set a destination.', 'error');
  try {
    await api('/company/location', { method: 'PUT', body: JSON.stringify({ address, latitude, longitude }) });
    msg('companyLocationMessage', 'Company destination saved. Assigned drivers and company maps can now show it.', 'success');
    await loadCompany()
  } catch (e) { showError('companyLocationMessage', e) }
}
async function confirmReceived(id) { const v = prompt('Actual received weight in grams:'); if (v === null || !(Number(v) > 0)) return; try { await api(`/company/batches/${id}/receive`, { method: 'POST', body: JSON.stringify({ received_grams: Number(v) }) }); await loadCompany() } catch (e) { showError('companyMessage', e) } }
function googleDirectionsUrl(latitude, longitude) { if (latitude == null || longitude == null) return ''; return 'https://www.google.com/maps/dir/?api=1&origin=Current%20Location&destination=' + encodeURIComponent(latitude + ',' + longitude) + '&travelmode=driving' }
function whatsappDirectionsUrl(latitude, longitude, code) { const route = googleDirectionsUrl(latitude, longitude); return route ? 'https://wa.me/?text=' + encodeURIComponent('ReLoop pickup ' + (code || '') + ': ' + route) : '' }
function showDriverAssignmentNotice(notice) {
  const kind = notice?.kind || 'customer_pickup', batchId = notice?.batch_id || '', key = batchId + ':' + kind;
  if (key && key === lastDriverNoticeKey) return;
  lastDriverNoticeKey = key;
  const label = kind === 'company_delivery' ? 'A company delivery was sent to your driver account.' : 'A customer pickup was sent to your driver account.';
  const text = (notice?.area ? notice.area + ' · ' : '') + label + (notice?.driver_email ? ' Assigned email: ' + notice.driver_email + '.' : '');
  const box = $('driverAssignmentNotice'); if (box) { box.textContent = text; box.classList.remove('hidden'); box.classList.add('is-new') }
  msg('driverMessage', text, 'success');
  if ('Notification' in window && Notification.permission === 'granted') try { new Notification('New ReLoop driver assignment', { body: text }) } catch { }
}
function startDriverAssignmentPolling() {
  if (driverAssignmentPollTimer) clearInterval(driverAssignmentPollTimer);
  driverAssignmentPollTimer = setInterval(() => { if (user?.role === 'driver' && !$('driverScreen')?.classList.contains('hidden')) loadDriverAssignments(true) }, 12000)
}
function driverStatusLabel(status) { return ({ assigned: 'New assignment', accepted: 'Ready to start', in_progress: 'Customer pickup in progress', delivered: 'At collection centre', received: 'Received at centre', company_assigned: 'Company delivery assigned', company_accepted: 'Ready for company journey', company_in_transit: 'Company delivery in progress', company_delivered: 'Delivered to company', completed: 'Complete' })[status] || String(status || '').replaceAll('_', ' ') }
async function loadDriverAssignments(silent = false) {
  if (!user || user.role !== 'driver') return;
  try {
    const data = await api('/driver/assignments'), assignments = data.assignments || [], groups = new Map(), points = [];
    if (assignments[0]?.driver_id) driverMapLocationId = assignments[0].driver_id;
    for (const a of assignments) { if (!groups.has(a.id)) groups.set(a.id, { ...a, stops: [] }); groups.get(a.id).stops.push(a) }
    const nextSnapshot = new Map([...groups.values()].map(a => [a.id, a.status]));
    if (driverAssignmentSnapshot) { for (const [id, status] of nextSnapshot) { const old = driverAssignmentSnapshot.get(id); if ((status === 'assigned' || status === 'company_assigned') && old !== status) showDriverAssignmentNotice({ batch_id: id, kind: status === 'company_assigned' ? 'company_delivery' : 'customer_pickup' }) } }
    const firstLoad = driverAssignmentSnapshot === null; driverAssignmentSnapshot = nextSnapshot;
    const journeyActive = assignments.some(a => ['in_progress', 'company_in_transit'].includes(a.status));
    if (journeyActive && liveWatchId === null) startDriverGps(); else if (!journeyActive && liveWatchId !== null) stopDriverGps();
    if (!groups.size) {
      $('driverAssignments').innerHTML = '<div class="empty-state"><strong>No route is assigned to this driver yet.</strong><p>Ask your collection centre to choose the driver email shown on its team list. New routes appear here automatically.</p></div>';
      if (firstLoad && !silent) { const box = $('driverAssignmentNotice'); if (box) { box.textContent = 'Signed in as ' + user.email + '. Waiting for your collection centre to assign a route.'; box.classList.remove('hidden') } msg('driverMessage', 'No active route yet. Your centre will send the next assignment here.', '') }
    } else {
      if (firstLoad && !silent) { const box = $('driverAssignmentNotice'); if (box) { box.textContent = 'Signed in as ' + user.email + '. Your assigned route is below.'; box.classList.remove('hidden') } msg('driverMessage', 'Follow each stop in order and keep this page open during a live journey.', 'success') }
      $('driverAssignments').innerHTML = [...groups.values()].map(a => {
        const companyJourney = a.status.startsWith('company_'), uniqueStops = [...new Map(a.stops.map(s => [s.return_id, s])).values()];
        if (a.centre_latitude != null && a.centre_longitude != null) points.push({ kind: 'centre', id: a.centre_id, label: a.centre_name, latitude: a.centre_latitude, longitude: a.centre_longitude });
        if (companyJourney && a.company_latitude != null && a.company_longitude != null) points.push({ kind: 'company', id: a.company_id, label: a.company_name || 'Company destination', latitude: a.company_latitude, longitude: a.company_longitude });
        if (!companyJourney) for (const s of uniqueStops) if (s.pickup_latitude != null && s.pickup_longitude != null) points.push({ kind: 'pickup', id: s.return_id, label: 'Pickup ' + (s.tracking_code || ''), latitude: s.pickup_latitude, longitude: s.pickup_longitude });
        const loc = a.driver_latitude != null && a.driver_longitude != null ? { kind: 'driver', id: a.driver_id, label: 'Your live location', latitude: a.driver_latitude, longitude: a.driver_longitude } : null; if (loc) points.push(loc);
        let batchAction = '';
        if (a.status === 'assigned' || a.status === 'company_assigned') batchAction = '<button class="btn-mini" onclick="driverAction(\'' + esc(a.id) + '\',\'accept\')">Accept route</button>';
        else if (a.status === 'accepted' || a.status === 'company_accepted') batchAction = '<button class="btn-mini" onclick="driverAction(\'' + esc(a.id) + '\',\'start\')">Start live journey</button>';
        else if (a.status === 'in_progress') batchAction = '<button class="btn-mini btn-outline-mini" onclick="driverAction(\'' + esc(a.id) + '\',\'deliver\')">Arrived at collection centre</button>';
        else if (a.status === 'company_in_transit') batchAction = '<button class="btn-mini btn-outline-mini" onclick="driverAction(\'' + esc(a.id) + '\',\'deliver\')">Arrived at company</button>';
        const stopCards = companyJourney ? '<div class="route-destination"><span>DESTINATION</span><strong>' + esc(a.company_name || 'Receiving company') + '</strong><p>' + esc(a.company_address || 'Company address not provided') + '</p>' + (googleDirectionsUrl(a.company_latitude, a.company_longitude) ? '<a class="btn-mini" target="_blank" rel="noopener" href="' + esc(googleDirectionsUrl(a.company_latitude, a.company_longitude)) + '">Directions to company ↗</a>' : '<p>Company map pin is not set yet.</p>') + '</div>' : uniqueStops.map((s, index) => '<article class="route-stop"><span class="route-stop-number">' + String(index + 1).padStart(2, '0') + '</span><div class="route-stop-info"><strong>' + esc(s.tracking_code || 'Return stop') + ' · ' + esc(s.plastic_type || 'Plastic') + '</strong><p>' + Number(s.expected_return_grams).toLocaleString() + ' g · ' + esc(s.pickup_address || 'Pickup address missing') + '</p><p>Customer contact: ' + esc(s.contact_mobile || 'Not provided') + '</p><div class="record-actions">' + (googleDirectionsUrl(s.pickup_latitude, s.pickup_longitude) ? '<a class="btn-mini" target="_blank" rel="noopener" href="' + esc(googleDirectionsUrl(s.pickup_latitude, s.pickup_longitude)) + '">Directions ↗</a>' : '') + (a.status === 'in_progress' ? '<button class="btn-mini" onclick="recordPickup(\'' + esc(s.return_id) + '\',' + Number(s.expected_return_grams) + ')">Confirm this pickup</button>' : '') + '</div></div></article>').join('');
        const place = companyJourney ? 'Centre → company' : uniqueStops.length + ' customer pickup stop' + (uniqueStops.length === 1 ? '' : 's') + ' → centre';
        return '<article class="record route-batch-card"><div class="record-header-row"><div><span class="screen-kicker">' + esc(place) + '</span><h3>' + esc(a.area) + ' · ' + esc(a.centre_name) + '</h3></div><span class="status-tag status-live">' + esc(driverStatusLabel(a.status)) + '</span></div><div class="route-batch-summary"><span>' + Number(a.expected_grams).toLocaleString() + ' g planned</span><span>Driver: ' + esc(user.full_name || user.email) + '</span><span>Route time: ' + esc(formatPickupTime(a.scheduled_at)) + '</span></div><div class="route-stops">' + stopCards + '</div><div class="record-actions route-batch-actions">' + batchAction + '</div><p class="record-meta-id">Route ' + esc(a.id) + '</p></article>'
      }).join('');
    }
    renderMap('driverMap', points); await loadNearbyPickupAlerts()
  } catch (e) { showError('driverMessage', e) }
}
async function loadNearbyPickupAlerts() {
  if (!user || user.role !== 'driver' || !$('driverNearbyPanel')) return;
  try {
    const data = await api('/driver/nearby'), alerts = data.nearby || [], panel = $('driverNearbyPanel');
    panel.classList.toggle('hidden', !alerts.length); if ($('driverNearbyCount')) $('driverNearbyCount').textContent = alerts.length + ' NEW';
    $('driverNearbyList').innerHTML = alerts.map(a => {
      if (a.pickup_latitude != null && a.pickup_longitude != null) setMapMarker('driverMap', { kind: 'pickup', id: 'nearby-' + a.return_id, label: 'Nearby request ' + (a.tracking_code || ''), latitude: a.pickup_latitude, longitude: a.pickup_longitude }, false);
      const distance = (Number(a.distance_meters) / 1000).toFixed(1) + ' km from last driver update';
      return '<article class="nearby-stop-card"><div class="nearby-stop-copy"><span class="status-pill status-warn">' + esc(distance) + '</span><h3>' + esc(a.tracking_code || 'Verified return') + ' · ' + esc(a.area) + '</h3><p>' + Number(a.weight_grams).toLocaleString() + ' g · ' + esc(a.pickup_address || 'Pickup address not provided') + '</p><p>For ' + esc(a.centre_name) + ' · on the same centre route</p></div><div class="record-actions"><button class="btn-mini" onclick="driverNearbyAction(\'' + esc(a.batch_id) + '\',\'' + esc(a.return_id) + '\',\'accept\')">Add to my route</button><button class="btn-mini btn-outline-mini" onclick="driverNearbyAction(\'' + esc(a.batch_id) + '\',\'' + esc(a.return_id) + '\',\'dismiss\')">Skip</button></div></article>'
    }).join('');
    if (alerts.length) scheduleMapRouteRefresh('driverMap')
  } catch (e) { console.warn('Nearby pickup alerts could not be loaded:', e.message) }
}
async function driverNearbyAction(batchId, returnId, action) {
  try { await api('/driver/batches/' + encodeURIComponent(batchId) + '/nearby/' + encodeURIComponent(returnId) + '/' + action, { method: 'POST', body: '{}' }); msg('driverMessage', action === 'accept' ? 'Nearby pickup added to your route.' : 'Nearby pickup skipped.', 'success'); await loadDriverAssignments(true) }
  catch (e) { showError('driverMessage', e); await loadNearbyPickupAlerts() }
}
function showDriverNearbyNotice(a) { const distance = (Number(a.distance_meters || 0) / 1000).toFixed(1); const text = 'Nearby request for your centre · ' + (a.tracking_code || 'new return') + ' · ' + distance + ' km from your last update. Review it under Pickup nearby.'; const box = $('driverAssignmentNotice'); if (box) { box.textContent = text; box.classList.remove('hidden'); box.classList.add('is-new') } msg('driverMessage', text, 'success') }
function driverLocationError(error) {
  if (error?.code === 1) return 'Location permission is blocked. Click the lock icon beside localhost, set Location to Allow, refresh, then start again.';
  if (error?.code === 2) return 'Windows/browser could not find this device. Turn on Windows Location Services and Wi-Fi, then try again.';
  if (error?.code === 3) return 'Location took too long. Keep Wi-Fi on and retry in a moment.';
  return error?.message || 'The device did not return a GPS location.'
}
function getDriverPosition() {
  if (!navigator.geolocation) return Promise.reject(Error('This browser does not provide GPS location. Open ReLoop in Edge or Chrome.'));
  if (!window.isSecureContext && !['localhost', '127.0.0.1'].includes(location.hostname)) return Promise.reject(Error('Browser GPS needs a secure page. Open ReLoop at http://localhost:3000.'));
  return new Promise((resolve, reject) => navigator.geolocation.getCurrentPosition(resolve, error => {
    if (error.code === 1) return reject(Error(driverLocationError(error)));
    msg('driverMessage', 'High-accuracy location was slow. Trying the device location service…');
    navigator.geolocation.getCurrentPosition(resolve, fallback => reject(Error(driverLocationError(fallback))), { enableHighAccuracy: false, maximumAge: 10000, timeout: 15000 })
  }, { enableHighAccuracy: true, maximumAge: 0, timeout: 20000 }))
}
async function driverAction(id, action) {
  try {
    let initialPosition = null;
    if (action === 'start') {
      msg('driverMessage', 'Getting your current device location. Allow the browser location prompt…');
      initialPosition = await getDriverPosition();
    }
    const payload = action === 'start' ? { latitude: initialPosition.coords.latitude, longitude: initialPosition.coords.longitude } : {};
    const result = await api('/driver/batches/' + encodeURIComponent(id) + '/' + action, { method: 'POST', body: JSON.stringify(payload) });
    if (action === 'start') {
      const point = result.location || { driver_id: user.id, label: user.full_name || 'Your live location', latitude: initialPosition.coords.latitude, longitude: initialPosition.coords.longitude };
      driverMapLocationId = point.driver_id || driverMapLocationId || user.id; lastDriverGpsPosition = { latitude: Number(point.latitude), longitude: Number(point.longitude) }; lastDriverGpsSentAt = Date.now();
      setMapMarker('driverMap', { ...point, kind: 'driver', id: point.driver_id || user.id, label: 'Your live location' }, true);
      ['driverMap', 'centreMap', 'companyMap', 'trackingMap'].forEach(scheduleMapRouteRefresh);
      startDriverGps();
      const accuracy = Math.round(initialPosition.coords.accuracy || 0);
      msg('driverMessage', 'Live journey started. Your current location is on the map (' + accuracy + ' m GPS accuracy). Keep this page open and location permission allowed.', 'success')
    }
    await loadDriverAssignments()
  } catch (e) { showError('driverMessage', e); if (action === 'start') await loadDriverAssignments(true).catch(() => { }) }
}
async function recordPickup(id, expected) { const v = prompt(`Actual collected weight in grams. Expected: ${expected} g`, String(expected)); if (v === null || Number(v) < 0) return; try { await api(`/driver/returns/${id}/outcome`, { method: 'POST', body: JSON.stringify({ collected_grams: Number(v) }) }); await loadDriverAssignments() } catch (e) { showError('driverMessage', e) } }
function startDriverGps() {
  if (!navigator.geolocation) return msg('driverMessage', 'This browser does not provide GPS location. Open ReLoop in Edge or Chrome.', 'error');
  if (liveWatchId !== null) return;
  msg('driverMessage', 'Waiting for the next live GPS update…', 'success');
  try {
    liveWatchId = navigator.geolocation.watchPosition(async p => {
      const latitude = p.coords.latitude, longitude = p.coords.longitude, now = Date.now(), previous = lastDriverGpsPosition;
      const moved = previous ? Math.hypot((latitude - previous.latitude) * 111320, (longitude - previous.longitude) * 111320 * Math.cos(latitude * Math.PI / 180)) : Infinity;
      setMapMarker('driverMap', { kind: 'driver', id: driverMapLocationId || user.id, label: 'Your live location', latitude, longitude }, false);
      if (previous && moved < 8 && now - lastDriverGpsSentAt < 7000) return;
      try {
        await api('/driver/location', { method: 'POST', body: JSON.stringify({ latitude, longitude }) });
        lastDriverGpsPosition = { latitude, longitude }; lastDriverGpsSentAt = now;
        msg('driverMessage', 'Live location updated · GPS accuracy about ' + Math.round(p.coords.accuracy || 0) + ' m.', 'success')
      } catch (e) { msg('driverMessage', 'GPS is on, but ReLoop could not save the latest position: ' + e.message + '. Check the server window.', 'error') }
    }, e => msg('driverMessage', 'Live GPS stopped updating: ' + driverLocationError(e) + ' Keep ReLoop open, allow location, then refresh the page.', 'error'), { enableHighAccuracy: true, maximumAge: 5000, timeout: 25000 })
  } catch (e) { liveWatchId = null; msg('driverMessage', 'Could not start live GPS: ' + e.message, 'error') }
} function showCustomer() { openWorkspace('customer') } function showTracking() { screen('trackingScreen') } function trackByCode(code) { $('trackingId').value = code; showTracking(); trackReturn() } function showAnalytics() { screen('analyticsScreen'); loadAnalytics() } function quickFillReturn(type) { if (!user || user.role !== 'customer') { openRoleLogin('customer'); return } screen('customerScreen'); $('plasticType').value = type?.includes('PET') ? 'PET' : type?.includes('HDPE') ? 'HDPE' : type?.includes('LDPE') ? 'LDPE' : 'PP'; $('weight').value = 500; $('area').value = 'Katraj'; $('calcWeight').textContent = '500 g · 0.500 kg'; checkArea() } function quickSelectCenter() { openWorkspace('collection_center') }
async function loadCentreMap() {
  try { const d = await api('/centre/map'); renderMap('centreMap', d.locations || []) }
  catch (e) { console.error(e) }
}
function makeMapIcon(kind) {
  const cls = kind === 'driver' ? 'driver' : kind === 'company' ? 'company' : kind === 'centre' ? 'centre' : 'pickup';
  const html = cls === 'driver' ? '<span class="reloop-live-driver"><i></i></span>' : '<span class="reloop-location-pin reloop-pin-' + cls + '"><i></i></span>';
  return L.divIcon({ className: 'reloop-map-icon', html, iconSize: cls === 'driver' ? [34, 34] : [26, 34], iconAnchor: cls === 'driver' ? [17, 17] : [13, 32], popupAnchor: [0, -28] })
}
function ensureMap(elementId) {
  const el = $(elementId); if (!el || !window.L) return null;
  let map = mapInstances.get(elementId);
  if (!map) {
    map = L.map(el, { zoomControl: true, preferCanvas: true }).setView([18.5204, 73.8567], 12);
    L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { attribution: '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> · Routes © OSRM', maxZoom: 19, updateWhenIdle: true, keepBuffer: 3, className: 'reloop-dark-map-tiles' }).addTo(map);
    if (elementId === 'pickupMap') map.on('click', e => setPickupLocation(e.latlng.lat, e.latlng.lng, true));
    if (elementId === 'companyLocationMap') map.on('click', e => setCompanyLocation(e.latlng.lat, e.latlng.lng, true));
    const routeControl = L.control({ position: 'topright' });
    routeControl.onAdd = () => { const box = L.DomUtil.create('div', 'reloop-route-status hidden'); box.setAttribute('aria-live', 'polite'); return box }; routeControl.addTo(map); mapRouteStatus.set(elementId, routeControl.getContainer());
    mapInstances.set(elementId, map);
    if (window.ResizeObserver) { const observer = new ResizeObserver(() => { if (el.offsetWidth && el.offsetHeight) map.invalidateSize({ pan: false, debounceMoveend: true }) }); observer.observe(el); mapObservers.set(elementId, observer) }
    requestAnimationFrame(() => setTimeout(() => map.invalidateSize({ pan: false }), 180))
  }
  return map
}
function setMapMarker(elementId, point, pan = false, zoom = 16) {
  const map = ensureMap(elementId), lat = Number(point.latitude), lng = Number(point.longitude);
  if (!map || !Number.isFinite(lat) || !Number.isFinite(lng)) return;
  const remembered = mapLastLocations.get(elementId);
  if (remembered) { const i = remembered.findIndex(p => p.kind === point.kind && String(p.id) === String(point.id)); if (i >= 0) remembered[i] = { ...remembered[i], ...point }; else remembered.push(point) }
  const key = elementId + ':' + point.kind + ':' + point.id, label = esc(point.label || point.kind || 'Location');
  let marker = mapMarkers.get(key);
  if (marker) { marker.setLatLng([lat, lng]); marker.setPopupContent(label); marker.setIcon(makeMapIcon(point.kind)) }
  else {
    const draggable = ['pickupMap', 'companyLocationMap'].includes(elementId);
    marker = L.marker([lat, lng], { draggable, icon: makeMapIcon(point.kind), keyboard: true }).addTo(map).bindPopup(label); mapMarkers.set(key, marker);
    if (elementId === 'pickupMap') marker.on('dragend', e => { const p = e.target.getLatLng(); setPickupLocation(p.lat, p.lng, false) });
    if (elementId === 'companyLocationMap') marker.on('dragend', e => { const p = e.target.getLatLng(); setCompanyLocation(p.lat, p.lng, false) })
  }
  if (pan) map.flyTo([lat, lng], Math.max(13, Math.min(19, Number(zoom) || 16)), { animate: true, duration: .55 });
  else if (point.kind === 'driver' && map.getContainer().offsetWidth && map.getContainer().offsetHeight) { const visible = map.getBounds().pad(-.12); if (!visible.contains([lat, lng])) map.panInside([lat, lng], { padding: [58, 58], animate: true, duration: .5 }) }
}
function mapRouteSequence(elementId, locations) {
  const valid = (locations || []).filter(p => p.latitude != null && p.longitude != null && Number.isFinite(Number(p.latitude)) && Number.isFinite(Number(p.longitude)));
  const first = k => valid.find(p => p.kind === k), all = k => valid.filter(p => p.kind === k), driver = first('driver'), centre = first('centre'), company = first('company'), pickups = all('pickup');
  let points = [];
  if (elementId === 'companyMap') points = centre && company ? [centre, company] : [];
  else if (elementId === 'driverMap') points = company ? [driver || centre, company] : [driver || pickups[0], ...pickups, centre];
  else if (elementId === 'centreMap') points = company ? [centre, company] : [driver || pickups[0], ...pickups, centre];
  else if (elementId === 'trackingMap') points = [driver || pickups[0], ...pickups, centre];
  const seen = new Set();
  return points.filter(Boolean).filter(p => { const key = Number(p.latitude).toFixed(5) + ',' + Number(p.longitude).toFixed(5); if (seen.has(key)) return false; seen.add(key); return true }).slice(0, 10)
}
function setRouteStatus(elementId, text, show = true) { const box = mapRouteStatus.get(elementId); if (!box) return; box.textContent = text; box.classList.toggle('hidden', !show) }
function requestRoadRoute(points) {
  const key = points.map(p => Number(p.latitude).toFixed(3) + ',' + Number(p.longitude).toFixed(3)).join('|');
  if (mapRouteCache.has(key)) return Promise.resolve(mapRouteCache.get(key));
  const task = mapRouteQueue.then(async () => {
    const delay = Math.max(0, 1150 - (Date.now() - lastMapRouteRequest)); if (delay) await new Promise(resolve => setTimeout(resolve, delay));
    lastMapRouteRequest = Date.now();
    const coordinates = points.map(p => Number(p.longitude) + ',' + Number(p.latitude)).join(';');
    const controller = new AbortController(), timer = setTimeout(() => controller.abort(), 12000);
    try {
      const response = await fetch('https://router.project-osrm.org/route/v1/driving/' + coordinates + '?overview=full&geometries=geojson&steps=false', { signal: controller.signal, credentials: 'omit' });
      if (!response.ok) throw Error('Road route service returned ' + response.status);
      const data = await response.json(); if (data.code !== 'Ok' || !data.routes?.[0]?.geometry?.coordinates?.length) throw Error('No drivable road route was found.');
      const result = { coordinates: data.routes[0].geometry.coordinates.map(([lon, lat]) => [lat, lon]), distance: data.routes[0].distance, duration: data.routes[0].duration };
      mapRouteCache.set(key, result); if (mapRouteCache.size > 80) mapRouteCache.delete(mapRouteCache.keys().next().value); return result
    } finally { clearTimeout(timer) }
  });
  mapRouteQueue = task.catch(() => undefined); return task
}
function drawRoadRoute(elementId, points, result, isFallback = false) {
  const map = mapInstances.get(elementId); if (!map) return;
  const old = mapRouteLayers.get(elementId); if (old) map.removeLayer(old);
  const latlngs = result?.coordinates?.length ? result.coordinates : points.map(p => [Number(p.latitude), Number(p.longitude)]);
  if (latlngs.length < 2) return;
  const group = L.layerGroup();
  L.polyline(latlngs, { color: '#ffffff', weight: 13, opacity: .9, interactive: false, lineCap: 'round', lineJoin: 'round' }).addTo(group);
  L.polyline(latlngs, { color: isFallback ? '#738096' : '#e23744', weight: 7, opacity: .98, interactive: false, lineCap: 'round', lineJoin: 'round', dashArray: isFallback ? '8 10' : null }).addTo(group);
  if (!isFallback) L.polyline(latlngs, { color: '#ffd166', weight: 3, opacity: .98, interactive: false, dashArray: '2 17', className: 'reloop-route-flow', lineCap: 'round' }).addTo(group);
  group.addTo(map); mapRouteLayers.set(elementId, group)
}
async function updateMapRoadRoute(elementId, locations = mapLastLocations.get(elementId) || []) {
  if (['pickupMap', 'companyLocationMap'].includes(elementId)) return;
  const map = mapInstances.get(elementId); if (!map) return;
  const generation = (mapRouteGenerations.get(elementId) || 0) + 1; mapRouteGenerations.set(elementId, generation);
  const sequence = mapRouteSequence(elementId, locations);
  if (sequence.length < 2) { const old = mapRouteLayers.get(elementId); if (old) map.removeLayer(old); mapRouteLayers.delete(elementId); setRouteStatus(elementId, 'A route will appear when both locations are available.', false); return }
  setRouteStatus(elementId, 'Finding the road route…');
  try {
    const result = await requestRoadRoute(sequence); if (mapRouteGenerations.get(elementId) !== generation) return;
    drawRoadRoute(elementId, sequence, result, false);
    const km = (result.distance / 1000).toFixed(1), mins = Math.max(1, Math.round(result.duration / 60)); setRouteStatus(elementId, 'Road route · ' + km + ' km · about ' + mins + ' min')
  } catch (e) {
    if (mapRouteGenerations.get(elementId) !== generation) return;
    drawRoadRoute(elementId, sequence, null, true); setRouteStatus(elementId, 'Road-routing service unavailable · dashed line is a direct preview')
  }
}
function scheduleMapRouteRefresh(elementId) { clearTimeout(mapRouteTimers.get(elementId)); mapRouteTimers.set(elementId, setTimeout(() => updateMapRoadRoute(elementId), 1800)) }
function refreshVisibleMaps() {
  for (const [id, map] of mapInstances) { const el = $(id); if (!el || el.closest('.screen.hidden') || el.offsetWidth === 0 || el.offsetHeight === 0) continue; requestAnimationFrame(() => map.invalidateSize({ pan: false, debounceMoveend: true })) }
}
function renderMap(elementId, locations) {
  const map = ensureMap(elementId); if (!map) return;
  const valid = (locations || []).filter(p => p.latitude != null && p.longitude != null), bounds = []; mapLastLocations.set(elementId, valid);
  valid.forEach(p => { setMapMarker(elementId, p, false); bounds.push([Number(p.latitude), Number(p.longitude)]) });
  if (bounds.length && !mapViewInitialized.has(elementId)) {
    if (bounds.length > 1) map.fitBounds(bounds, { padding: [48, 48], maxZoom: 15, animate: true, duration: .5 }); else map.setView(bounds[0], 15, { animate: true });
    mapViewInitialized.add(elementId)
  }
  setTimeout(() => map.invalidateSize({ pan: false }), 160); updateMapRoadRoute(elementId, valid)
}
function setPickupLocation(latitude, longitude, pan = true, zoom = 16) {
  $('pickupLatitude').value = String(latitude); $('pickupLongitude').value = String(longitude);
  pickupLocationConfirmed = false; confirmedPickupAddress = ''; pickupPinAddress = '';
  setMapMarker('pickupMap', { kind: 'pickup', id: 'customer-location', label: 'Pickup location · drag this pin to adjust', latitude, longitude }, pan, zoom);
  updatePickupConfirmation()
} function connectLiveSocket() {
  if (user && window.io) {
    socket?.disconnect(); socket = io({ auth: { token: user.token } });
    socket.on('connect_error', () => { });
    socket.on('driver:location', p => {
      const point = { kind: 'driver', id: p.driver_id, label: p.label || 'Active driver', latitude: p.latitude, longitude: p.longitude };
      ['centreMap', 'companyMap', 'driverMap', 'trackingMap'].forEach(id => { setMapMarker(id, point, false); scheduleMapRouteRefresh(id) })
    });
    socket.on('driver:assignment', notice => { showDriverAssignmentNotice(notice); if (user?.role === 'driver' && !$('driverScreen')?.classList.contains('hidden')) loadDriverAssignments(true) });
    socket.on('driver:nearby-pickup', notice => { if (user?.role === 'driver') { showDriverNearbyNotice(notice); loadNearbyPickupAlerts() } });
    socket.on('centre:new-return', notice => { if (user?.role === 'collection_center') { msg('centreMessage', 'New customer request received · ' + (notice.area || 'locality') + '. Queue refreshed.', 'success'); if (!$('collectionScreen')?.classList.contains('hidden')) loadCentreReturns() } });
    socket.on('centre:route-update', notice => { if (user?.role === 'collection_center') { msg('centreMessage', 'Driver added a nearby return to route ' + String(notice.batch_id || '').slice(0, 8) + '. Queue refreshed.', 'success'); if (!$('collectionScreen')?.classList.contains('hidden')) loadCentreReturns() } })
  }
}
function portalRoleFromPath() { return Object.keys(PORTAL_PATHS).find(role => PORTAL_PATHS[role] === location.pathname) || null }
function renderPathPortal() { const role = portalRoleFromPath(); if (role) { if (user?.role === role) openWorkspace(role); else openRoleLogin(role) } else { delete document.body.dataset.portalRole; document.title = 'ReLoop · Circular Recovery'; screen('homeScreen', false) } }
function init() {
  initAreas(); initPickupLocation(); updateSide(); initAppearance();
  if (user) connectLiveSocket();
  window.addEventListener('popstate', renderPathPortal);
  if (portalRoleFromPath()) renderPathPortal(); else document.title = 'ReLoop · Circular Recovery';
  document.addEventListener('click', e => { if (!e.target.closest('.theme-dropdown-container')) { $('themeMenu')?.classList.add('hidden'); document.querySelector('.theme-toggle-btn')?.setAttribute('aria-expanded','false') } })
}
document.addEventListener('DOMContentLoaded', init);




















