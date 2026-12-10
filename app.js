/* Reflect Route Planner
   Standalone, no build step. Plans a multi-stop sales day:
   spreadsheet in -> optimized, time-blocked itinerary out -> handoff to
   Google Maps / Waze / Apple Maps for live-traffic navigation. */
(function () {
  'use strict';

  /* ============================ helpers ============================ */
  var $ = function (id) { return document.getElementById(id); };
  var esc = function (s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  };
  var uid = function () { return 's' + Math.random().toString(36).slice(2, 9); };

  function parseTime(str) {                       // "08:30" -> 510
    if (!str) return null;
    var m = /^(\d{1,2}):(\d{2})/.exec(String(str).trim());
    if (!m) return null;
    return (+m[1]) * 60 + (+m[2]);
  }
  function fmtTime(min) {                          // 510 -> "8:30 AM"
    if (min == null) return '--';
    min = Math.round(min);
    var d = Math.floor(min / 1440); min -= d * 1440;
    var h = Math.floor(min / 60), m = min % 60;
    var ap = h < 12 ? 'AM' : 'PM';
    var h12 = h % 12; if (h12 === 0) h12 = 12;
    return h12 + ':' + (m < 10 ? '0' : '') + m + ' ' + ap + (d > 0 ? ' +' + d + 'd' : '');
  }
  function fmtMins(min) {                          // 84 -> "1h 24m"
    min = Math.round(min);
    if (min < 60) return min + 'm';
    var h = Math.floor(min / 60), m = min % 60;
    return h + 'h' + (m ? ' ' + m + 'm' : '');
  }
  var miles = function (meters) { return meters / 1609.344; };

  function toast(msg, kind, ms) {
    var t = $('toast');
    if (!t) { t = document.createElement('div'); t.id = 'toast'; document.body.appendChild(t); }
    t.className = kind || '';
    t.textContent = msg;
    t.style.display = 'block';
    clearTimeout(toast._t);
    toast._t = setTimeout(function () { t.style.display = 'none'; }, ms || 3200);
  }
  var sleep = function (ms) { return new Promise(function (r) { setTimeout(r, ms); }); };

  /* Straight-line miles - only used to decide which stops sit nearest the
     start, so road distance would be overkill here. */
  function crowMiles(aLat, aLng, bLat, bLng) {
    var R = 3958.8, toR = Math.PI / 180;
    var dLat = (bLat - aLat) * toR, dLng = (bLng - aLng) * toR;
    var la = aLat * toR, lb = bLat * toR;
    var h = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
            Math.cos(la) * Math.cos(lb) * Math.sin(dLng / 2) * Math.sin(dLng / 2);
    return R * 2 * Math.asin(Math.sqrt(h));
  }

  /* How many calls fit in a day. Find owns the control; the planner reads
     the same one so both sides agree. */
  function dayCap() {
    var el = $('findMaxStops');
    var n = el ? parseInt(el.value, 10) : 15;
    return (n && n > 0) ? n : 15;
  }

  /* ============================ state ============================ */
  var LS = 'reflect_route_planner_v1';
  var LS_GEO = 'reflect_route_geocache_v1';

  var state = {
    settings: {
      startAddr: '', startLat: null, startLng: null,
      endAddr: '', endLat: null, endLng: null,
      roundTrip: true, startTime: '08:00', dayEnd: '',
      visitMin: 20, bufMin: 0, bufMax: 30, lunchMin: 0,
      lockOrder: false, gKey: '', aToken: ''
    },
    stops: [],
    route: null
  };
  var geoCache = {};

  function save() {
    try {
      localStorage.setItem(LS, JSON.stringify({ settings: state.settings, stops: state.stops }));
    } catch (e) { /* quota / private mode - not fatal */ }
  }
  function load() {
    try {
      var raw = localStorage.getItem(LS);
      if (raw) {
        var d = JSON.parse(raw);
        if (d.settings) Object.keys(d.settings).forEach(function (k) {
          if (k in state.settings) state.settings[k] = d.settings[k];
        });
        if (Array.isArray(d.stops)) state.stops = d.stops;
      }
      var g = localStorage.getItem(LS_GEO);
      if (g) geoCache = JSON.parse(g) || {};
    } catch (e) { geoCache = {}; }
  }
  function saveGeo() {
    try { localStorage.setItem(LS_GEO, JSON.stringify(geoCache)); } catch (e) {}
  }

  /* ============================ tabs ============================ */
  function showTab(name) {
    ['find', 'route', 'map', 'help'].forEach(function (t) {
      var el = $('tab-' + t);
      if (el) el.classList.toggle('hide', t !== name);
    });
    Array.prototype.forEach.call(document.querySelectorAll('.nav-btn'), function (b) {
      b.classList.toggle('active', b.dataset.tab === name);
    });
    if (name === 'map') fitMap();
    if (name === 'route') loadHistory();
    window.scrollTo(0, 0);
  }

  /* ============================ settings binding ============================ */
  var SETTING_FIELDS = [
    ['startAddr', 'startAddr', 'value'], ['endAddr', 'endAddr', 'value'],
    ['startTime', 'startTime', 'value'], ['dayEnd', 'dayEnd', 'value'],
    ['visitMin', 'visitMin', 'number'], ['bufMin', 'bufMin', 'number'],
    ['bufMax', 'bufMax', 'number'], ['lunchMin', 'lunchMin', 'number'],
    ['roundTrip', 'roundTrip', 'checked'], ['lockOrder', 'lockOrder', 'checked'],
    ['gKey', 'gKey', 'value'], ['aToken', 'aToken', 'value']
  ];
  function settingsToForm() {
    SETTING_FIELDS.forEach(function (f) {
      var el = $(f[0]); if (!el) return;
      if (f[2] === 'checked') el.checked = !!state.settings[f[1]];
      else el.value = state.settings[f[1]];
    });
    $('endWrap').classList.toggle('hide', !!state.settings.roundTrip);
  }
  function formToSettings() {
    SETTING_FIELDS.forEach(function (f) {
      var el = $(f[0]); if (!el) return;
      if (f[2] === 'checked') state.settings[f[1]] = el.checked;
      else if (f[2] === 'number') state.settings[f[1]] = Number(el.value) || 0;
      else state.settings[f[1]] = el.value;
    });
    if (state.settings.bufMax < state.settings.bufMin) state.settings.bufMax = state.settings.bufMin;
    save();
  }

  /* ============================ header ============================ */
  /* The Stops tab is gone - Find is where accounts come from - so the
     header just says how big the planned day is. */
  function renderStops() {
    var el = $('brandSub');
    if (!el) return;
    var n = state.route ? state.route.items.length : 0;
    el.textContent = n ? n + ' stop' + (n === 1 ? '' : 's') + ' planned' : 'No route yet';
  }

  /* ============================ geocoding ============================ */
  var NOMINATIM = 'https://nominatim.openstreetmap.org/search';

  function cacheKey(addr) { return String(addr).toLowerCase().replace(/\s+/g, ' ').trim(); }

  /* "Denver, CO 80210" is a ZIP, not a town: a free-text lookup answers
     with the town's centre (downtown Denver, four miles off). With a ZIP
     and no street number, look up the ZIP itself. Its cache key is new,
     so a town centre remembered from before is not reused. */
  function zipOnly(text) {
    var zip = (String(text).match(/\b(\d{5})(?:-\d{4})?\b/) || [])[1];
    return zip && !/^\s*\d+[A-Za-z]?\s+\S/.test(text) ? zip : null;
  }

  function geocodeOSM(addr) {
    var zip = zipOnly(addr);
    var key = zip ? 'zip:' + zip : cacheKey(addr);
    if (geoCache[key]) return Promise.resolve(geoCache[key]);
    var url = NOMINATIM + '?format=jsonv2&limit=1&addressdetails=0&countrycodes=us&' +
              (zip ? 'postalcode=' + zip : 'q=' + encodeURIComponent(addr));
    return fetch(url, { headers: { 'Accept': 'application/json' } })
      .then(function (r) { if (!r.ok) throw new Error('lookup failed (' + r.status + ')'); return r.json(); })
      .then(function (j) {
        if (!j || !j.length) return null;
        var hit = { lat: parseFloat(j[0].lat), lng: parseFloat(j[0].lon), label: j[0].display_name };
        geoCache[key] = hit; saveGeo();
        return hit;
      });
  }

  function geocodeGoogle(addr) {
    var key = cacheKey(addr);
    if (geoCache[key]) return Promise.resolve(geoCache[key]);
    return new Promise(function (resolve, reject) {
      new google.maps.Geocoder().geocode({ address: addr }, function (res, status) {
        if (status === 'OK' && res && res[0]) {
          var l = res[0].geometry.location;
          var hit = { lat: l.lat(), lng: l.lng(), label: res[0].formatted_address };
          geoCache[key] = hit; saveGeo();
          resolve(hit);
        } else if (status === 'ZERO_RESULTS') resolve(null);
        else reject(new Error('Google geocode: ' + status));
      });
    });
  }

  /* Free-text geocoders choke on "Suite 320", "Unit D4", "Bldg L" and on a
     missing comma before the city. Each failed lookup is retried against
     progressively simpler versions of the same address. */
  function addressVariants(addr) {
    var out = [addr];
    var stripped = addr
      .replace(/\b(suite|ste|unit|apt|apartment|bldg|building|floor|fl|rm|room)\s*\.?\s*[#]?\s*[\w-]+/gi, ' ')
      .replace(/#\s*[\w-]+/g, ' ')
      .replace(/\s{2,}/g, ' ')
      .replace(/\s*,\s*,+/g, ',')
      .replace(/^[\s,]+|[\s,]+$/g, '');
    if (stripped && stripped !== addr) out.push(stripped);

    // "<number> <street>, <city>, <ST> <zip>" rebuilt from the ends of the string
    var zip = /\b(\d{5})(?:-\d{4})?\b/.exec(stripped);
    var st = /\b([A-Z]{2})\b(?=[\s,]*\d{5})/.exec(stripped.toUpperCase());
    var num = /^\s*(\d+[\w-]*\s+[^,]+?)(?=,|\s+[A-Z][a-z])/.exec(stripped);
    if (zip && st && num) {
      var rebuilt = num[1].trim() + ', ' + st[1] + ' ' + zip[1];
      if (out.indexOf(rebuilt) === -1) out.push(rebuilt);
    }
    return out;
  }

  function geocode(addr) {
    var fn = useGoogle() ? geocodeGoogle : geocodeOSM;
    var variants = addressVariants(addr);
    var i = 0;
    function attempt() {
      if (i >= variants.length) return Promise.resolve(null);
      var v = variants[i++];
      return fn(v).then(function (hit) {
        if (hit) {
          if (i > 1) geoCache[cacheKey(addr)] = hit;   // remember it for the original too
          return hit;
        }
        return i < variants.length ? sleep(1100).then(attempt) : null;
      }).catch(function () {
        return i < variants.length ? sleep(1100).then(attempt) : null;
      });
    }
    return attempt();
  }

  /* Lookup progress shows in the route line on Find, where the work starts. */
  function progress(done, total, msg) {
    var el = $('findRouteMsg');
    if (el) { el.textContent = msg; el.className = 'note'; }
  }
  function progressDone() { /* the planner writes the final line when it finishes */ }

  /* Look up every stop that doesn't have coordinates yet, plus start/end. */
  function geocodeAll() {
    var todo = state.stops.filter(function (s) { return s.geo !== 'ok' && s.address; });
    var needStart = state.settings.startAddr && state.settings.startLat == null;
    var needEnd = !state.settings.roundTrip && state.settings.endAddr && state.settings.endLat == null;
    var total = todo.length + (needStart ? 1 : 0) + (needEnd ? 1 : 0);
    if (!total) { renderStops(); return Promise.resolve(); }

    var done = 0, failed = 0;
    var throttle = useGoogle() ? 60 : 1100;   // Nominatim asks for <=1 request/sec

    var chain = Promise.resolve();

    if (needStart) chain = chain.then(function () {
      progress(done, total, 'Locating your starting point...');
      return geocode(state.settings.startAddr).then(function (hit) {
        if (hit) { state.settings.startLat = hit.lat; state.settings.startLng = hit.lng; }
        else failed++;
        done++; save();
      }).then(function () { return sleep(throttle); });
    });

    if (needEnd) chain = chain.then(function () {
      progress(done, total, 'Locating your ending point...');
      return geocode(state.settings.endAddr).then(function (hit) {
        if (hit) { state.settings.endLat = hit.lat; state.settings.endLng = hit.lng; }
        else failed++;
        done++; save();
      }).then(function () { return sleep(throttle); });
    });

    todo.forEach(function (s) {
      chain = chain.then(function () {
        progress(done, total, 'Looking up ' + (done + 1) + ' of ' + total + ': ' + s.name);
        return geocode(s.address).then(function (hit) {
          if (hit) { s.lat = hit.lat; s.lng = hit.lng; s.geo = 'ok'; }
          else { s.geo = 'fail'; failed++; }
        }).catch(function (e) {
          s.geo = 'fail'; failed++;
          if (!geocodeAll._warned) { geocodeAll._warned = true; toast(e.message, 'err', 5000); }
        }).then(function () {
          done++; save(); renderStops();
          return sleep(throttle);
        });
      });
    });

    return chain.then(function () {
      progress(total, total, failed
        ? failed + ' address' + (failed === 1 ? '' : 'es') + " couldn't be found - fix them and look up again."
        : 'All addresses located.');
      progressDone(); renderStops();
      geocodeAll._warned = false;
      if (failed) toast(failed + " address(es) couldn't be located.", 'err', 4500);
    });
  }

  /* ============================ routing engines ============================ */
  var OSRM = 'https://router.project-osrm.org';

  function useGoogle() {
    return !!(state.settings.gKey && window.google && window.google.maps);
  }

  function loadGoogle() {
    if (window.google && window.google.maps) return Promise.resolve();
    if (!state.settings.gKey) return Promise.reject(new Error('no key'));
    return new Promise(function (resolve, reject) {
      var cb = '__rpGmapsReady';
      window[cb] = function () { resolve(); };
      var sc = document.createElement('script');
      sc.src = 'https://maps.googleapis.com/maps/api/js?key=' +
               encodeURIComponent(state.settings.gKey) + '&callback=' + cb + '&loading=async';
      sc.async = true;
      sc.onerror = function () { reject(new Error('Google Maps failed to load - check the API key.')); };
      document.head.appendChild(sc);
      setTimeout(function () {
        if (!(window.google && window.google.maps)) reject(new Error('Google Maps timed out - check the API key.'));
      }, 12000);
    });
  }

  function useApple() {
    return !!(state.settings.aToken && window.mapkit && window.mapkit.directions);
  }

  /* MapKit JS needs a signed token from an Apple Developer account. It is
     handed over once, then the library asks for it through a callback. */
  function loadApple() {
    if (window.mapkit && window.mapkit.directions) return Promise.resolve();
    var tok = state.settings.aToken;
    if (!tok) return Promise.reject(new Error('No Apple Maps token.'));
    return new Promise(function (resolve, reject) {
      var sc = document.createElement('script');
      sc.src = 'https://cdn.apple-mapkit.com/mk/5.x.x/mapkit.js';
      sc.crossOrigin = 'anonymous';
      sc.onload = function () {
        try {
          window.mapkit.init({ authorizationCallback: function (done) { done(tok); } });
          window.mapkit.directions = new window.mapkit.Directions();
          resolve();
        } catch (e) { reject(new Error('Apple Maps rejected the token.')); }
      };
      sc.onerror = function () { reject(new Error('Apple Maps failed to load.')); };
      document.head.appendChild(sc);
    });
  }

  /* Google's own matrix, priced per element: it caps a single call at 100
     pairs, so walk the grid in blocks and stitch the answers together. */
  function matrixGoogle(pts) {
    var n = pts.length;
    var ll = pts.map(function (p) { return { lat: p.lat, lng: p.lng }; });
    var dur = [], dist = [], i;
    for (i = 0; i < n; i++) { dur.push(new Array(n).fill(0)); dist.push(new Array(n).fill(0)); }

    var colStep = Math.min(n, 25);
    var rowStep = Math.max(1, Math.min(25, Math.floor(100 / colStep)));
    var blocks = [];
    for (var r = 0; r < n; r += rowStep) {
      for (var c = 0; c < n; c += colStep) {
        blocks.push({ r: r, c: c, rn: Math.min(rowStep, n - r), cn: Math.min(colStep, n - c) });
      }
    }

    var svc = new google.maps.DistanceMatrixService();
    return blocks.reduce(function (chain, b) {
      return chain.then(function () {
        return new Promise(function (resolve, reject) {
          svc.getDistanceMatrix({
            origins: ll.slice(b.r, b.r + b.rn),
            destinations: ll.slice(b.c, b.c + b.cn),
            travelMode: google.maps.TravelMode.DRIVING,
            drivingOptions: { departureTime: departureDate(),
                              trafficModel: google.maps.TrafficModel.BEST_GUESS }
          }, function (res, status) {
            if (status !== 'OK') { reject(new Error('Google matrix: ' + status)); return; }
            res.rows.forEach(function (row, ri) {
              row.elements.forEach(function (el, ci) {
                if (el.status !== 'OK') { reject(new Error('Google matrix: ' + el.status)); return; }
                dur[b.r + ri][b.c + ci] = (el.duration_in_traffic || el.duration).value;
                dist[b.r + ri][b.c + ci] = el.distance.value;
              });
            });
            resolve();
          });
        });
      });
    }, Promise.resolve()).then(function () { return { dur: dur, dist: dist }; });
  }

  /* Apple times the legs you are actually going to drive - one call each,
     rather than every pair, because MapKit has no matrix of its own. */
  function legsApple(ordered) {
    var jobs = [];
    for (var i = 0; i < ordered.length - 1; i++) jobs.push([ordered[i], ordered[i + 1]]);
    return jobs.reduce(function (chain, pair) {
      return chain.then(function (acc) {
        return new Promise(function (resolve) {
          window.mapkit.directions.route({
            origin: new mapkit.Coordinate(pair[0].lat, pair[0].lng),
            destination: new mapkit.Coordinate(pair[1].lat, pair[1].lng),
            transportType: mapkit.Directions.Transport.Automobile
          }, function (err, data) {
            var r = (!err && data && data.routes && data.routes[0]) ? data.routes[0] : null;
            acc.push(r ? { secs: r.expectedTravelTime, metres: r.distance } : null);
            resolve(acc);
          });
        });
      });
    }, Promise.resolve([]));
  }

  /* Duration + distance matrix between every pair of points. */
  function matrixOSRM(pts) {
    var coords = pts.map(function (p) { return p.lng + ',' + p.lat; }).join(';');
    var url = OSRM + '/table/v1/driving/' + coords + '?annotations=duration,distance';
    return fetch(url).then(function (r) {
      if (!r.ok) throw new Error('Routing service error (' + r.status + ')');
      return r.json();
    }).then(function (j) {
      if (j.code !== 'Ok') throw new Error('Routing service: ' + (j.message || j.code));
      return { dur: j.durations, dist: j.distances };
    });
  }

  /* Road geometry for the final ordered route. */
  function geometryOSRM(pts) {
    var coords = pts.map(function (p) { return p.lng + ',' + p.lat; }).join(';');
    var url = OSRM + '/route/v1/driving/' + coords + '?overview=full&geometries=geojson';
    return fetch(url).then(function (r) { return r.ok ? r.json() : null; })
      .then(function (j) {
        if (!j || j.code !== 'Ok' || !j.routes || !j.routes.length) return null;
        return j.routes[0].geometry.coordinates.map(function (c) { return [c[1], c[0]]; });
      }).catch(function () { return null; });
  }

  function departureDate() {
    var now = new Date();
    var mins = parseTime(state.settings.startTime);
    if (mins == null) mins = 8 * 60;
    var base = now, rd = state.settings.routeDate;      // the route's own date when there is one
    if (rd) { var p = String(rd).split('-'); base = new Date(+p[0], +p[1] - 1, +p[2]); }
    var d = new Date(base.getFullYear(), base.getMonth(), base.getDate(),
                     Math.floor(mins / 60), mins % 60, 0, 0);
    if (d.getTime() < now.getTime() + 60000) d.setDate(d.getDate() + 1); // must be in the future
    return d;
  }

  /* ============================ opening hours ============================ */
  /* An account's hours are kept the way the website reader writes them:
     { tue: [["09:30","17:00"]], ... } - each weekday a list of open
     periods in 24-hour time. No hours at all means unknown. Hours for some
     days but not the route's day means closed that day: a list that says
     "Mon-Fri" is saying the weekend is shut. */
  var DAY_NAME = { mon: 'Monday', tue: 'Tuesday', wed: 'Wednesday', thu: 'Thursday',
                   fri: 'Friday', sat: 'Saturday', sun: 'Sunday' };

  function hhmm(x) {
    var m = /^(\d{1,2}):(\d{2})/.exec(String(x || ''));
    return m ? (+m[1]) * 60 + (+m[2]) : null;
  }

  function dayHours(stop, day) {
    var h = stop && stop.hours;
    if (!day || !h || typeof h !== 'object' || !Object.keys(h).length) return { known: false };
    var iv = h[day];
    if (iv === null) return { known: false };          // listed as "contact for hours"
    if (!Array.isArray(iv) || !iv.length) return { known: true, closed: true, ranges: [] };
    var ranges = iv.map(function (p) { return [hhmm(p && p[0]), hhmm(p && p[1])]; })
      .filter(function (r) { return r[0] != null && r[1] != null && r[1] > r[0]; })
      .sort(function (a, b) { return a[0] - b[0]; });
    if (!ranges.length) return { known: false };
    return { known: true, closed: false, ranges: ranges };
  }

  /* Arriving at t for a visit of v minutes: when the visit can begin (wait
     for opening, or for the afternoon after a midday closure) and how far
     past closing it would run if it cannot fit. */
  function fitHours(w, t, v) {
    if (!w.known || w.closed) return { start: t, wait: 0, over: 0 };
    for (var i = 0; i < w.ranges.length; i++) {
      var r = w.ranges[i], st = Math.max(t, r[0]);
      if (st + v <= r[1]) return { start: st, wait: st - t, over: 0 };
    }
    var last = w.ranges[w.ranges.length - 1];
    return { start: t, wait: 0, over: Math.max(1, t + v - last[1]), shut: t >= last[1] };
  }

  function rangesText(w) {
    return w.ranges.map(function (r) { return fmtTime(r[0]) + ' \u2013 ' + fmtTime(r[1]); }).join(', ');
  }

  /* ============================ optimizer ============================ */
  /* pts index 0 = start, 1..n = stops, n+1 = end.
     An ordering is judged in priority order: keep every fixed appointment,
     never drive away from where the day finishes, end the day earliest, drive
     least. Driving minutes alone is what produced the Elevation -> DollFace ->
     Original Glam zigzag - the total was fine and the map was wrong. */

  /* Crow-flight miles from each stop to wherever the day finishes - the
     ending address when there is one, otherwise back at the start. Either
     way the day runs furthest-to-closest: get out to the far end early and
     work your way home, so you are never driving back out again. Rebuilt
     once per plan, because routeCost runs thousands of times. */
  var endDist = null, startEndDist = 0;

  function buildEndDist(stops) {
    var s = state.settings;
    var lat, lng;
    /* "Nearest first": the reference is the start, and the day should move
       further out from it. wrongWayMiles counts miles that come back towards
       the start, so the numbers are flipped. */
    if (s.orderMode === 'near' && s.startLat != null) {
      endDist = stops.map(function (x) { return -crowMiles(x.lat, x.lng, s.startLat, s.startLng); });
      startEndDist = 0;
      return;
    }
    if (!s.roundTrip && s.endLat != null) { lat = s.endLat; lng = s.endLng; }
    else if (s.roundTrip && s.startLat != null) { lat = s.startLat; lng = s.startLng; }
    else { endDist = null; return; }

    endDist = stops.map(function (x) { return crowMiles(x.lat, x.lng, lat, lng); });

    /* On a round trip the finish is the start, so the drive out to the far
       end is unavoidable - leave the first leg uncounted rather than charge
       the day for it. With a separate ending point the start has a real
       distance to it, and the first leg is judged like any other. */
    startEndDist = s.roundTrip ? Infinity : crowMiles(s.startLat, s.startLng, lat, lng);
  }

  /* Miles driven the wrong way: back towards home on "Nearest first", or
     away from the finish on "Finish near home". A third of a mile of slack
     per leg keeps a stop across the street from counting. */
  function wrongWayMiles(seq) {
    if (!endDist) return 0;
    var m = 0, prev = startEndDist;
    for (var i = 0; i < seq.length; i++) {
      var d = endDist[seq[i] - 1];
      if (d - prev > 0.3) m += d - prev - 0.3;
      prev = d;
    }
    return m;
  }

  /* How much a wrong-way mile weighs, in minutes of driving. The order of
     the day is a preference, not a rule: stepping back a mile is worth it
     when it saves more than this much driving, so the planner never sends
     the rep across town just to keep every stop further out than the last,
     yet the day still starts close and works outwards (or ends near home). */
  var WRONG_WAY_MIN = 3;

  function routeCost(seq, D, stops) {
    var s = state.settings, END = stops.length + 1;
    var t = parseTime(s.startTime); if (t == null) t = 8 * 60;
    var drive = 0, idle = 0, late = 0, prev = 0;
    for (var i = 0; i < seq.length; i++) {
      var k = seq[i], stop = stops[k - 1];
      var d = D[prev][k] / 60;
      drive += d; t += d;
      var fixed = parseTime(stop.fixed);
      if (fixed != null) {
        if (t < fixed) { idle += fixed - t; t = fixed; }   // waiting on an appointment
        else if (t > fixed) late += t - fixed;
      }
      /* Opening hours rank with appointments: arriving to a closed door
         outweighs any amount of driving. Waiting for opening is time off
         the clock, like waiting for an appointment. */
      var v = stop.minutes || s.visitMin;
      var fit = fitHours(dayHours(stop, s.routeDay), t, v);
      /* Running past closing is charged by the minute, so the planner gets
         the rep there as early as it can. Arriving after closing is charged
         a flat amount: once the door is shut, arriving later changes
         nothing, and a stop that cannot be made in time should not drag the
         whole day out of order chasing it. */
      idle += fit.wait; t = fit.start; late += fit.shut ? 60 : fit.over;
      t += v + s.bufMin;
      prev = k;
    }
    drive += D[prev][END] / 60;
    /* Opening hours and appointments come first: their weight is far above
       any day's worth of driving, so no saving in miles can buy a late
       arrival. Under that, the day is judged on time off the clock (driving
       plus waiting, which together set the finish time), with the order of
       the day as a gentle preference on top. This is the usual way routing
       with time windows is set up: keep every window, then least travel. */
    return late * 1e6 + (drive + idle) + wrongWayMiles(seq) * WRONG_WAY_MIN + drive * 0.001;
  }

  function optimize(D, n, stops) {
    var order = [], i;
    var hasFixed = stops.some(function (x) { return parseTime(x.fixed) != null; });

    buildEndDist(stops);

    if (hasFixed) {
      // Appointments go down first in clock order; every other stop is slotted
      // into whichever gap costs least without making an appointment late.
      var anchors = [], flex = [];
      stops.forEach(function (x, idx) {
        var f = parseTime(x.fixed);
        if (f != null) anchors.push({ i: idx + 1, t: f });
        else flex.push(idx + 1);
      });
      anchors.sort(function (a, b) { return a.t - b.t; });
      order = anchors.map(function (a) { return a.i; });
      flex.forEach(function (k) {
        var bestPos = order.length, bestCost = Infinity;
        for (var p = 0; p <= order.length; p++) {
          var cand = order.slice(0, p).concat([k], order.slice(p));
          var c = routeCost(cand, D, stops);
          if (c < bestCost) { bestCost = c; bestPos = p; }
        }
        order.splice(bestPos, 0, k);
      });
    } else if (endDist) {
      /* Furthest from the finish first (or, for "nearest first", closest
         to the start first - the same sort on flipped numbers), so the seed
         already runs the right way and the local search only tidies it. */
      for (i = 1; i <= n; i++) order.push(i);
      order.sort(function (a, b) { return endDist[b - 1] - endDist[a - 1]; });
    } else {
      // Nearest-neighbour seed.
      var unvisited = [], cur = 0;
      for (i = 1; i <= n; i++) unvisited.push(i);
      while (unvisited.length) {
        var bi = 0, bd = Infinity;
        for (var u = 0; u < unvisited.length; u++) {
          if (D[cur][unvisited[u]] < bd) { bd = D[cur][unvisited[u]]; bi = u; }
        }
        cur = unvisited[bi]; order.push(cur); unvisited.splice(bi, 1);
      }
    }

    if (order.length < 2) return order;

    /* A small day is settled exactly: every order is tried and the cheapest
       kept, so the result is the best the app can work out, never just a
       good one. 8 stops is 40,320 orders, which takes a moment. */
    if (order.length <= EXACT_MAX) return exactBest(order, D, stops);

    /* A bigger day has too many orders to try them all, so the local search
       runs from several different starting orders and the cheapest result
       wins. One start alone can stop at an order no single small move can
       improve while a better one needs several moves at once - with opening
       hours in play, each of those moves on its own can look worse. The
       extra starts are shuffled with a fixed seed, so the same stops always
       give the same day. */
    var starts = [order.slice()];
    starts.push(order.slice().reverse());
    starts.push(nearestNeighbour(order, D));
    var rnd = seededRandom(order.length * 7919 + 17);
    for (var r = 0; r < RESTARTS; r++) starts.push(shuffled(order, rnd));

    var bestOrder = null, bestCost = Infinity;
    starts.forEach(function (st) {
      var res = localSearch(st, D, stops);
      if (res.cost < bestCost - 1e-9) { bestCost = res.cost; bestOrder = res.order; }
    });
    return bestOrder;
  }

  var EXACT_MAX = 8;     // stops; 8! = 40,320 orders
  var RESTARTS = 12;     // extra shuffled starts for a bigger day

  /* Every order of the stops, cheapest kept (ties: the first found). */
  function exactBest(stopsIdx, D, stops) {
    var n = stopsIdx.length, used = new Array(n), cur = [], best = null, bestCost = Infinity;
    function go() {
      if (cur.length === n) {
        var c = routeCost(cur, D, stops);
        if (c < bestCost - 1e-9) { bestCost = c; best = cur.slice(); }
        return;
      }
      for (var i = 0; i < n; i++) {
        if (used[i]) continue;
        used[i] = true; cur.push(stopsIdx[i]);
        go();
        cur.pop(); used[i] = false;
      }
    }
    go();
    return best;
  }

  /* Two local moves, run together until neither one helps. 2-opt reverses a
     slice, which untangles a crossing; Or-opt lifts a short run and drops it
     elsewhere, which is the only way to move one stop that simply sits in the
     wrong place - the EMERGE Radiant case 2-opt could never fix. */
  function localSearch(start, D, stops) {
    var order = start.slice();
    var best = routeCost(order, D, stops), improved = true, guard = 0;
    while (improved && guard++ < 40) {
      improved = false;

      for (var a = 0; a < order.length - 1; a++) {
        for (var b = a + 1; b < order.length; b++) {
          var cand2 = order.slice(0, a)
            .concat(order.slice(a, b + 1).reverse())
            .concat(order.slice(b + 1));
          var c2 = routeCost(cand2, D, stops);
          if (c2 < best - 0.25) { order = cand2; best = c2; improved = true; }
        }
      }

      for (var len = 1; len <= 3; len++) {
        for (var f = 0; f + len <= order.length; f++) {
          var seg = order.slice(f, f + len);
          var rest = order.slice(0, f).concat(order.slice(f + len));
          for (var p2 = 0; p2 <= rest.length; p2++) {
            if (p2 === f) continue;                     // same place it came from
            var cand3 = rest.slice(0, p2).concat(seg, rest.slice(p2));
            var c3 = routeCost(cand3, D, stops);
            if (c3 < best - 0.25) { order = cand3; best = c3; improved = true; }
          }
        }
      }
    }
    return { order: order, cost: best };
  }

  function nearestNeighbour(idx, D) {
    var left = idx.slice(), cur = 0, out = [];
    while (left.length) {
      var bi = 0, bd = Infinity;
      for (var u = 0; u < left.length; u++) {
        if (D[cur][left[u]] < bd) { bd = D[cur][left[u]]; bi = u; }
      }
      cur = left[bi]; out.push(cur); left.splice(bi, 1);
    }
    return out;
  }

  /* A small fixed-seed generator (mulberry32), so shuffles repeat exactly. */
  function seededRandom(seed) {
    var a = seed >>> 0;
    return function () {
      a = (a + 0x6D2B79F5) >>> 0;
      var t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  function shuffled(arr, rnd) {
    var a = arr.slice();
    for (var i = a.length - 1; i > 0; i--) {
      var j = Math.floor(rnd() * (i + 1)), t = a[i];
      a[i] = a[j]; a[j] = t;
    }
    return a;
  }

  /* ============================ scheduler ============================ */
  function buildSchedule(order, pts, D, DIST, stops) {
    var s = state.settings;
    var END = stops.length + 1;
    var t = parseTime(s.startTime); if (t == null) t = 8 * 60;
    var items = [], totalDrive = 0, totalDist = 0, lunchPlaced = s.lunchMin <= 0;
    var prev = 0;

    for (var i = 0; i < order.length; i++) {
      var k = order[i], stop = stops[k - 1];
      var driveMin = D[prev][k] / 60;
      var distM = DIST ? DIST[prev][k] : 0;
      totalDrive += driveMin; totalDist += distM;

      t += driveMin;
      var arrive = t, hold = 0, late = 0;
      var fixed = parseTime(stop.fixed);

      if (fixed != null) {
        if (arrive < fixed - 0.5) {
          hold = fixed - arrive;
          arrive = fixed;
          // Roll idle time back into the previous buffer, up to the cap set on
          // the Timing card, so a gap reads as breathing room rather than dead
          // time. Anything past the cap is shown as open time.
          if (items.length) {
            var room = Math.max(0, s.bufMax - items[items.length - 1].buffer);
            var absorb = Math.min(hold, room);
            items[items.length - 1].buffer += absorb;
            hold -= absorb;
          }
        } else if (arrive > fixed + 0.5) {
          late = arrive - fixed;
        }
      }

      var visit = stop.minutes || s.visitMin;

      /* Wait for the practice to open, rolling the wait into the previous
         buffer first, the same as for an appointment. */
      var hw = dayHours(stop, s.routeDay);
      var fit = fitHours(hw, arrive, visit), openWait = 0;
      if (fit.wait > 0.5) {
        openWait = fit.wait;
        arrive = fit.start;
        if (items.length) {
          var room2 = Math.max(0, s.bufMax - items[items.length - 1].buffer);
          var absorb2 = Math.min(openWait, room2);
          items[items.length - 1].buffer += absorb2;
          openWait -= absorb2;
        }
      }

      var depart = arrive + visit;
      var isLast = (i === order.length - 1);
      var pad = isLast ? 0 : Math.max(0, s.bufMin);

      // Drop the lunch break into the first gap after 11:30.
      var lunch = 0;
      if (!lunchPlaced && depart >= 11 * 60 + 30 && !isLast) { lunch = s.lunchMin; lunchPlaced = true; }

      items.push({
        stop: stop, seq: i + 1, driveMin: driveMin, distM: distM,
        arrive: arrive, depart: depart, visit: visit,
        hold: hold, late: late, buffer: pad, lunch: lunch,
        fixedAt: fixed,
        hours: hw, openWait: openWait, overHours: fit.over
      });

      t = depart + pad + lunch;
      prev = k;
    }

    // Leg back to the start, or on to the ending point.
    var lastDrive = D[prev][END] / 60;
    var lastDist = DIST ? DIST[prev][END] : 0;
    totalDrive += lastDrive; totalDist += lastDist;

    return {
      items: items,
      startMin: parseTime(s.startTime),
      finishMin: t + lastDrive,
      lastDriveMin: lastDrive,
      lastDistM: lastDist,
      totalDriveMin: totalDrive,
      totalDistM: totalDist,
      pts: pts,
      order: order
    };
  }

  /* ============================ plan ============================ */
  /* Find re-plans on its own every time something changes, so a request
     can arrive while a plan is still running. Only one plan runs at a
     time; the newest request waits its turn, and a plan that has been
     overtaken by a newer request is thrown away rather than shown. Every
     call resolves with { ok, route } or { ok: false, error }. */
  var planning = false, queued = null, planGen = 0;

  function planRoute() {
    if (planning) {
      if (queued) queued.resolve({ ok: false, superseded: true });
      return new Promise(function (resolve) { queued = { resolve: resolve }; });
    }
    var gen = ++planGen;
    formToSettings();
    var s = state.settings;

    if (!s.startAddr.trim()) return Promise.resolve({ ok: false, error: 'Type where the day starts.' });
    if (!s.roundTrip && !s.endAddr.trim()) return Promise.resolve({ ok: false, error: 'Type where the day should end.' });
    if (!state.stops.length) return Promise.resolve({ ok: false, error: 'Tick at least one account.' });

    planning = true;

    /* Load whichever engine has credentials. Apple is only worth loading
       when Google is not in play, since it is the backup. */
    var boot;
    if (s.gKey) {
      boot = loadGoogle().catch(function (e) {
        toast(e.message + ' Using the free engine instead.', 'err', 5000);
      });
    } else if (s.aToken) {
      boot = loadApple().catch(function (e) {
        toast(e.message + ' Using the free engine instead.', 'err', 5000);
      });
    } else {
      boot = Promise.resolve();
    }

    return boot
      .then(function () { return geocodeAll(); })
      .then(function () {
        var stops = state.stops.filter(function (x) { return x.geo === 'ok' && x.lat != null; });
        if (!stops.length) throw new Error('None of the addresses could be located.');
        if (s.startLat == null) throw new Error("Your starting address couldn't be located.");
        /* A territory file can carry a hundred and forty-odd accounts. That
           is not a day, but it is not an error either - take the ones
           closest to where the day starts and plan those. The rest stay in
           the list, so tomorrow from a different start gives a different
           fifteen. */
        var cap = dayCap();
        if (stops.length > cap) {
          var dropped = stops.length - cap;
          stops = stops.slice().sort(function (a, b) {
            return crowMiles(s.startLat, s.startLng, a.lat, a.lng) -
                   crowMiles(s.startLat, s.startLng, b.lat, b.lng);
          }).slice(0, cap);
          toast('That was ' + (cap + dropped) + ' stops - routing the ' + cap +
                ' closest to your start. The rest stay in your list.', 'ok', 7000);
        }

        var endPt = s.roundTrip
          ? { lat: s.startLat, lng: s.startLng, label: s.startAddr }
          : { lat: s.endLat, lng: s.endLng, label: s.endAddr };
        if (endPt.lat == null) throw new Error("Your ending address couldn't be located.");

        var pts = [{ lat: s.startLat, lng: s.startLng, label: s.startAddr }]
          .concat(stops.map(function (x) { return { lat: x.lat, lng: x.lng, label: x.name }; }))
          .concat([endPt]);

        /* Engine ladder: Google when there is a key, Apple as the backup
           timer, the free engine otherwise. Whichever supplies the numbers,
           the sequence is ours - furthest from the finish to closest. Google
           has its own optimiser and it does not know that rule, so it is
           deliberately not asked to re-order anything. */
        var engine = useGoogle() ? 'google' : 'osrm';

        var matrixWork = useGoogle()
          ? matrixGoogle(pts).catch(function (e) {
              toast(e.message + ' Falling back to the free engine.', 'err', 5000);
              engine = 'osrm';
              return matrixOSRM(pts);
            })
          : matrixOSRM(pts);

        return matrixWork.then(function (m) {
          var order = s.lockOrder
            ? stops.map(function (_, i) { return i + 1; })
            : optimize(m.dur, stops.length, stops);

          var ordered = [pts[0]]
            .concat(order.map(function (k) { return pts[k]; }))
            .concat([pts[pts.length - 1]]);

          /* Apple has no matrix, so it cannot sequence - by the time it is
             asked the order is already settled. What it can do is time the
             legs you actually drive, one call each. */
          var refine = (engine === 'osrm' && useApple())
            ? legsApple(ordered).then(function (legs) {
                var END = stops.length + 1, prev = 0, used = 0;
                legs.forEach(function (leg, i) {
                  var cur = (i < order.length) ? order[i] : END;
                  if (leg) {
                    m.dur[prev][cur] = leg.secs;
                    if (m.dist) m.dist[prev][cur] = leg.metres;
                    used++;
                  }
                  prev = cur;
                });
                if (used) engine = 'apple';
              }).catch(function () { /* a backup that fails just leaves the free numbers */ })
            : Promise.resolve();

          return refine.then(function () {
            return geometryOSRM(ordered).then(function (geo) {
              var sch = buildSchedule(order, pts, m.dur, m.dist, stops);
              sch.geometry = geo;
              sch.engine = engine;
              return sch;
            });
          });
        });
      })
      .then(function (sch) {
        if (queued || gen !== planGen) return { ok: false, superseded: true };   // overtaken by a newer change
        sch.ends = {
          startAddr: s.startAddr, startLat: s.startLat, startLng: s.startLng,
          roundTrip: !!s.roundTrip,
          endAddr: s.roundTrip ? s.startAddr : s.endAddr,
          endLat: s.roundTrip ? s.startLat : s.endLat,
          endLng: s.roundTrip ? s.startLng : s.endLng
        };
        sch.routeDate = s.routeDate || todayISO();   // the date of the chosen day, not today
        state.route = sch;
        renderRoute();
        renderMap();
        renderStops();
        /* Not saved yet: looking at other days must not fill Past routes.
           The route is saved when it is used (Save, Google Maps, export,
           copy or print). */
        return { ok: true, route: sch };
      })
      .catch(function (e) {
        return { ok: false, error: (e && e.message) || String(e) };
      })
      .then(function (result) {
        planning = false;
        var next = queued;
        queued = null;
        if (next) planRoute().then(next.resolve);   // run the newest request now
        return result;
      });
  }

  /* Nothing ticked on Find: the day is empty, so Route and Map are too. */
  function clearRoute() {
    if (queued) { queued.resolve({ ok: false, superseded: true }); queued = null; }
    planGen++;                                   // a plan still running is discarded
    var el = $('findRouteMsg');
    if (el) el.textContent = '';
    state.stops = [];
    state.route = null;
    save();
    renderRoute();
    renderMap();
    renderStops();
  }

  /* ============================ render route ============================ */
  /* What Google Maps is given for a stop: its street address. Bare
     coordinates make Google label the stop with whatever business sits
     nearest ("Parking lot", the practice next door). Adding the business
     name helps only when Google knows the business - when it does not,
     Google answers "can't find" and drops the whole link. The address
     alone always resolves. Coordinates are the fallback with no address. */
  function placeText(name, address, lat, lng) {
    return address || (lat + ',' + lng);
  }

  function navButtons(stop) {
    var ll = encodeURIComponent(stop.lat + ',' + stop.lng);
    var g = encodeURIComponent(placeText(stop.name, stop.address, stop.lat, stop.lng));
    var a = encodeURIComponent(stop.address || (stop.lat + ',' + stop.lng));
    var phone = stop.phone;
    var out = '<a class="icon-btn sm" target="_blank" rel="noopener" ' +
      'href="https://www.google.com/maps/dir/?api=1&destination=' + g + '&travelmode=driving">Google Maps</a>' +
      '<a class="icon-btn sm" target="_blank" rel="noopener" ' +
      'href="https://www.waze.com/ul?ll=' + ll + '&navigate=yes">Waze</a>' +
      '<a class="icon-btn sm" target="_blank" rel="noopener" ' +
      'href="https://maps.apple.com/?daddr=' + a + '&dirflg=d">Apple Maps</a>';
    if (phone) {
      out += '<a class="icon-btn sm" href="tel:' + esc(String(phone).replace(/[^\d+]/g, '')) + '">Call</a>';
    }
    return out;
  }

  function legLine(driveMin, distM, extra) {
    var bits = ['&#128663; ' + fmtMins(driveMin) + ' drive'];
    if (distM) bits.push(miles(distM).toFixed(1) + ' mi');
    if (extra) bits.push(extra);
    return '<div class="leg">' + bits.join(' &nbsp;&middot;&nbsp; ') + '</div>';
  }

  function renderRoute() {
    var r = state.route;
    saveBtnState();
    $('routeEmpty').classList.toggle('hide', !!r);
    $('routeOut').classList.toggle('hide', !r);
    if (!r) return;
    var s = state.settings, e = routeEnds(r);

    $('statStops').textContent = r.items.length;
    $('statDrive').textContent = fmtMins(r.totalDriveMin);
    $('statMiles').textContent = r.totalDistM ? miles(r.totalDistM).toFixed(0) : '--';
    $('statEnd').textContent = fmtTime(r.finishMin);

    /* Say which engine produced these numbers, so a long leg can be read
       as a prediction rather than a guess - or the other way round. */
    $('itinHint').innerHTML =
      r.engine === 'saved'
        ? 'Saved route from ' + fmtDate(r.routeDate) + '. Times are as planned that day.'
        : r.engine === 'google'
        ? 'Sequenced ' + orderWords() + ' on Google&rsquo;s traffic prediction for a ' +
          fmtTime(r.startMin) + ' departure.'
        : r.engine === 'apple'
          ? 'Sequenced ' + orderWords() + ', with each leg timed by Apple Maps.'
          : 'Ordered ' + orderWords() + '. Drive times are road-speed estimates. Live traffic comes ' +
            'from Google Maps, Waze or Apple Maps when you navigate.';
    if (r.engine !== 'saved' && r.routeDate) {
      $('itinHint').innerHTML = 'Route for ' + esc(fmtDate(r.routeDate)) + '. ' + $('itinHint').innerHTML;
    }
    if (r.engine !== 'saved' && s.routeDay) {
      var nOpen = 0, nShut = 0, nUnknown = 0;
      r.items.forEach(function (it) {
        if (!it.hours || !it.hours.known) nUnknown++;
        else if (it.hours.closed || it.overHours) nShut++;
        else nOpen++;
      });
      $('itinHint').innerHTML += '<br>Opening hours for ' + DAY_NAME[s.routeDay] + ': ' +
        nOpen + ' open at your visit' +
        (nShut ? ', <span class="warn-text">' + nShut + ' closed at your visit</span>' : '') +
        (nUnknown ? ', ' + nUnknown + ' not listed' : '') + '.';
    }

    var html = '';

    // Start
    html += '<div class="stop anchor">' +
      '<div class="badge">&#9654;</div>' +
      '<div class="body"><div class="nm">Start</div>' +
      '<div class="ad">' + esc(e.startAddr) + '</div></div>' +
      '<div class="time-col"><div class="t">' + fmtTime(r.startMin) + '</div>' +
      '<div class="t2">depart</div></div></div>';

    r.items.forEach(function (it) {
      html += legLine(it.driveMin, it.distM);

      var pills = [];
      if (it.fixedAt != null) pills.push('<span class="pill brand">Appt ' + fmtTime(it.fixedAt) + '</span>');
      pills.push('<span class="pill">' + it.visit + ' min visit</span>');
      if (it.hold > 1) pills.push('<span class="pill warn">Open ' + fmtMins(it.hold) + ' before this</span>');
      if (it.late > 1) pills.push('<span class="pill err">' + fmtMins(it.late) + ' late</span>');
      if (it.stop.notes) pills.push('<span class="pill">' + esc(it.stop.notes) + '</span>');

      /* Opening hours for the route's day. A saved route from another day
         has no hours kept with it, so nothing is claimed for it. */
      var hoursNote = '';
      var hw = it.hours, dayName = DAY_NAME[s.routeDay] || 'that day';
      if (r.engine !== 'saved' && hw) {
        if (!hw.known) {
          var site = safeUrl(it.stop.website);
          hoursNote = '<div class="hours-note">Opening hours not listed. Check ' +
            (site ? '<a href="' + esc(site) + '" target="_blank" rel="noopener">the practice&rsquo;s website</a>'
                  : 'the practice&rsquo;s website or call ahead') +
            ' for current opening hours.</div>';
        } else if (hw.closed) {
          pills.push('<span class="pill err">Closed on ' + dayName + 's</span>');
        } else {
          pills.push('<span class="pill ok">Open ' + rangesText(hw) + '</span>');
          if (it.openWait > 1) pills.push('<span class="pill warn">Waits ' + fmtMins(it.openWait) + ' for opening</span>');
          if (it.overHours) pills.push('<span class="pill err">' + overText(it) + '</span>');
        }
      }

      html += '<div class="stop' + (it.fixedAt != null ? ' fixed' : '') + '">' +
        '<div class="badge">' + it.seq + '</div>' +
        '<div class="body">' +
          '<div class="nm">' + esc(it.stop.name) + '</div>' +
          '<div class="ad">' + esc(it.stop.address) +
            (it.stop.phone ? ' &middot; ' + esc(it.stop.phone) : '') + '</div>' +
          '<div class="meta">' + pills.join('') + '</div>' + hoursNote +
          '<div class="acts">' + navButtons(it.stop) + '</div>' +
        '</div>' +
        '<div class="time-col">' +
          '<div class="t">' + fmtTime(it.arrive) + '</div>' +
          '<div class="t2">to ' + fmtTime(it.depart) + '</div>' +
        '</div></div>';

      if (it.buffer || it.lunch) {
        var parts = [];
        if (it.buffer) parts.push(fmtMins(it.buffer) + ' buffer');
        if (it.lunch) parts.push(fmtMins(it.lunch) + ' lunch');
        html += '<div class="leg">&#9203; ' + parts.join(' &nbsp;&middot;&nbsp; ') + '</div>';
      }
    });

    html += legLine(r.lastDriveMin, r.lastDistM);
    html += '<div class="stop anchor">' +
      '<div class="badge">&#9873;</div>' +
      '<div class="body"><div class="nm">' + (e.roundTrip ? 'Back to start' : 'End') + '</div>' +
      '<div class="ad">' + esc(e.roundTrip ? e.startAddr : e.endAddr) + '</div></div>' +
      '<div class="time-col"><div class="t">' + fmtTime(r.finishMin) + '</div>' +
      '<div class="t2">arrive</div></div></div>';

    $('itinerary').innerHTML = html;

    // Day-end warning
    var dayEnd = parseTime(s.dayEnd);
    if (dayEnd != null && r.finishMin > dayEnd) {
      $('itinHint').innerHTML += ' <span class="pill err">Finishes ' +
        fmtMins(r.finishMin - dayEnd) + ' past ' + fmtTime(dayEnd) + '</span>';
    }

    // Google Maps handoff links (10 points max per URL, chained end-to-start).
    var chunks = gmapsChunks();
    $('gmapsNote').innerHTML = chunks.length > 1
      ? 'Google Maps takes 10 points per link, so the day opens in ' + chunks.length +
        ' parts: ' + chunks.map(function (c, i) {
          return '<a href="' + c + '" target="_blank" rel="noopener">Part ' + (i + 1) + '</a>';
        }).join(' &middot; ')
      : 'Opens the full day in Google Maps with live traffic. Each stop above also has ' +
        'Google Maps, Waze and Apple Maps buttons.';
  }

  function gmapsChunks() {
    var r = state.route; if (!r) return [];
    var e = routeEnds(r);
    /* The start and end go as typed ("Denver, CO 80210" lands in that ZIP),
       unless they were a GPS fix, which has no words to give. */
    function end(label, lat, lng) {
      return (label && !/^current location$/i.test(label)) ? label : lat + ',' + lng;
    }
    var last = r.pts[r.pts.length - 1];
    var pts = [end(e.startAddr, e.startLat, e.startLng)]
      .concat(r.items.map(function (it) { return placeText(it.stop.name, it.stop.address, it.stop.lat, it.stop.lng); }))
      .concat([e.roundTrip ? end(e.startAddr, e.startLat, e.startLng) : end(e.endAddr, last.lat, last.lng)]);

    var urls = [], i = 0;
    while (i < pts.length - 1) {
      var slice = pts.slice(i, i + 10);
      var origin = slice[0], dest = slice[slice.length - 1], mid = slice.slice(1, -1);
      var u = 'https://www.google.com/maps/dir/?api=1&travelmode=driving' +
        '&origin=' + encodeURIComponent(origin) +
        '&destination=' + encodeURIComponent(dest);
      if (mid.length) {
        u += '&waypoints=' + mid.map(function (p) {
          return encodeURIComponent(p.replace(/\|/g, ' '));   // | separates waypoints
        }).join('%7C');
      }
      urls.push(u);
      i += 9;
    }
    return urls;
  }

  /* ============================ map ============================ */
  var map = null, layer = null, lastBounds = null;

  function renderMap() {
    var r = state.route;
    if (!r) {                                    // the day was emptied: wipe the old pins too
      if (layer && map) { map.removeLayer(layer); layer = null; }
      lastBounds = null;
      $('mapHint').textContent = 'Tick accounts on Find to see the route drawn here.';
      return;
    }
    if (!map) {
      map = L.map('map', { scrollWheelZoom: false });
      L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
        maxZoom: 19, attribution: '&copy; OpenStreetMap'
      }).addTo(map);
    }
    if (layer) map.removeLayer(layer);
    layer = L.layerGroup().addTo(map);

    var s = routeEnds(r);
    var bounds = [];
    function pin(lat, lng, text, cls, popup) {
      bounds.push([lat, lng]);
      L.marker([lat, lng], {
        icon: L.divIcon({ className: '', html: '<div class="pin ' + (cls || '') + '">' + text + '</div>',
                          iconSize: [26, 26], iconAnchor: [13, 13] })
      }).addTo(layer).bindPopup(popup);
    }

    pin(s.startLat, s.startLng, '&#9654;', 'anchor', '<b>Start</b><br>' + esc(s.startAddr));
    r.items.forEach(function (it) {
      pin(it.stop.lat, it.stop.lng, it.seq, '',
        '<b>' + esc(it.stop.name) + '</b><br>' + esc(it.stop.address) +
        '<br>' + fmtTime(it.arrive) + ' &ndash; ' + fmtTime(it.depart));
    });
    var last = r.pts[r.pts.length - 1];
    if (!s.roundTrip) pin(last.lat, last.lng, '&#9873;', 'anchor', '<b>End</b><br>' + esc(s.endAddr));

    if (r.geometry && r.geometry.length) {
      L.polyline(r.geometry, { color: '#2fae6f', weight: 4, opacity: .85 }).addTo(layer);
    } else {
      L.polyline(bounds, { color: '#2fae6f', weight: 3, opacity: .6, dashArray: '6,6' }).addTo(layer);
    }

    lastBounds = L.latLngBounds(bounds);
    fitMap();
    $('mapHint').textContent = r.items.length + ' stops \u00b7 ' + fmtMins(r.totalDriveMin) +
      ' driving \u00b7 ' + (r.totalDistM ? miles(r.totalDistM).toFixed(0) + ' miles' : '');
  }

  /* Leaflet can't measure a hidden pane, so the fit is redone whenever the map
     becomes visible. */
  function fitMap() {
    if (!map || !lastBounds) return;
    // Two passes: the first sizes the pane, the second catches tiles that were
    // still loading against the old width.
    [60, 450].forEach(function (delay) {
      setTimeout(function () {
        if (!map || !lastBounds) return;
        map.invalidateSize();
        map.fitBounds(lastBounds.pad(0.15));
      }, delay);
    });
  }

  /* ============================ exports ============================ */
  function itineraryText() {
    var r = state.route;
    if (!r) return '';
    var s = routeEnds(r);
    var L2 = [];
    L2.push('ROUTE - ' + fmtDate(r.routeDate || todayISO()));
    L2.push(fmtTime(r.startMin) + '  Depart  ' + s.startAddr);
    r.items.forEach(function (it) {
      L2.push('   drive ' + fmtMins(it.driveMin) + (it.distM ? ' / ' + miles(it.distM).toFixed(1) + ' mi' : ''));
      L2.push(fmtTime(it.arrive) + '  ' + it.seq + '. ' + it.stop.name +
              (it.fixedAt != null ? '  [appt ' + fmtTime(it.fixedAt) + ']' : '') + '  (until ' + fmtTime(it.depart) + ')');
      L2.push('        ' + it.stop.address + (it.stop.phone ? '  ' + it.stop.phone : ''));
      if (it.stop.notes) L2.push('        ' + it.stop.notes);
      if (r.engine !== 'saved' && it.hours) L2.push('        Hours: ' + hoursCell(it));
      if (it.buffer) L2.push('   buffer ' + fmtMins(it.buffer));
      if (it.lunch) L2.push('   lunch ' + fmtMins(it.lunch));
    });
    L2.push('   drive ' + fmtMins(r.lastDriveMin));
    L2.push(fmtTime(r.finishMin) + '  ' + (s.roundTrip ? 'Back at start' : 'End') + '  ' +
            (s.roundTrip ? s.startAddr : s.endAddr));
    L2.push('');
    L2.push('Total driving ' + fmtMins(r.totalDriveMin) +
            (r.totalDistM ? ' / ' + miles(r.totalDistM).toFixed(0) + ' miles' : ''));
    return L2.join('\n');
  }

  /* Arriving after closing, or arriving open but staying past closing. */
  function overText(it) {
    var close = it.hours.ranges[it.hours.ranges.length - 1][1];
    return it.arrive >= close
      ? 'Closed by then: closes ' + fmtTime(close)
      : 'Closes ' + fmtTime(close) + ': visit runs ' + fmtMins(it.overHours) + ' past closing';
  }

  function hoursCell(it) {
    var hw = it.hours;
    if (!hw || !hw.known) return 'Not listed - check website';
    if (hw.closed) return 'Closed';
    return rangesText(hw) + (it.overHours ? ' (' + overText(it) + ')' : '');
  }

  function orderWords() {
    return state.settings.orderMode === 'near' ? 'nearest first' : 'to finish near home';
  }

  /* Only http(s) links from account data go into the page. */
  function safeUrl(u) {
    u = String(u || '').trim();
    if (!u) return '';
    if (!/^https?:\/\//i.test(u)) u = 'https://' + u;
    return /^https?:\/\/[^\s"<>]+$/i.test(u) ? u : '';
  }

  function exportExcel() {
    var r = state.route;
    if (!r) { toast('Plan a route first.', 'err'); return; }
    var s = routeEnds(r);
    var dayName = DAY_NAME[state.settings.routeDay] || 'That day';
    var aoa = [['#', 'Arrive', 'Depart', 'Name', 'Address', 'Phone',
                'Drive (min)', 'Miles', 'Minutes at stop', 'Fixed', 'Notes', 'Hours ' + dayName]];
    aoa.push(['', fmtTime(r.startMin), '', 'START', s.startAddr, '', '', '', '', '', '', '']);
    r.items.forEach(function (it) {
      aoa.push([
        it.seq, fmtTime(it.arrive), fmtTime(it.depart), it.stop.name, it.stop.address,
        it.stop.phone || '', Math.round(it.driveMin),
        it.distM ? +miles(it.distM).toFixed(1) : '', it.visit,
        it.fixedAt != null ? fmtTime(it.fixedAt) : '', it.stop.notes || '',
        hoursCell(it)
      ]);
    });
    aoa.push(['', fmtTime(r.finishMin), '', s.roundTrip ? 'BACK AT START' : 'END',
              s.roundTrip ? s.startAddr : s.endAddr, '', Math.round(r.lastDriveMin),
              r.lastDistM ? +miles(r.lastDistM).toFixed(1) : '', '', '', '', '']);
    aoa.push([]);
    aoa.push(['', '', '', 'TOTAL DRIVING', fmtMins(r.totalDriveMin), '', Math.round(r.totalDriveMin),
              r.totalDistM ? +miles(r.totalDistM).toFixed(0) : '', '', '', '']);

    var ws = XLSX.utils.aoa_to_sheet(aoa);
    ws['!cols'] = [{ wch: 4 }, { wch: 10 }, { wch: 10 }, { wch: 28 }, { wch: 38 },
                   { wch: 15 }, { wch: 11 }, { wch: 8 }, { wch: 15 }, { wch: 7 }, { wch: 30 }];
    var wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Itinerary');
    var stamp = r.routeDate || todayISO();
    XLSX.writeFile(wb, 'Route ' + stamp + '.xlsx');
  }

  /* ============================ route history ============================ */
  /* Every planned route is kept in Supabase (routes + route_stops), one per
     day: planning again on the same date replaces that day's copy, so
     re-planning never stacks up duplicates. Each stop keeps its own name,
     address and coordinates, because stops from an Excel file have no
     account record to point back to. */
  function todayISO() {
    var d = new Date();
    return d.getFullYear() + '-' + ('0' + (d.getMonth() + 1)).slice(-2) + '-' + ('0' + d.getDate()).slice(-2);
  }
  function fmtDate(iso) {
    if (!iso) return '';
    var p = String(iso).split('-');
    var d = new Date(+p[0], +p[1] - 1, +p[2]);
    return d.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' });
  }
  function minToSql(min) {                         // 510.4 -> "08:30:00"
    var m = ((Math.round(min) % 1440) + 1440) % 1440;
    return ('0' + Math.floor(m / 60)).slice(-2) + ':' + ('0' + (m % 60)).slice(-2) + ':00';
  }
  function sqlToMin(t) {                           // "08:30:00" -> 510
    if (!t) return null;
    var p = String(t).split(':');
    return (+p[0]) * 60 + (+p[1]);
  }
  /* Where a route starts and ends. A route carries its own; one planned
     before history existed falls back to the current form. */
  function routeEnds(r) {
    if (r && r.ends) return r.ends;
    var s = state.settings;
    return {
      startAddr: s.startAddr, startLat: s.startLat, startLng: s.startLng,
      roundTrip: !!s.roundTrip,
      endAddr: s.roundTrip ? s.startAddr : s.endAddr,
      endLat: s.roundTrip ? s.startLat : s.endLat,
      endLng: s.roundTrip ? s.startLng : s.endLng
    };
  }
  function histDb() { return window.RP_DB; }
  function histUser() { return window.RP_AUTH && window.RP_AUTH.user; }

  /* Save the route on screen to Past routes, once. Called by the Save
     button and by using the route (Google Maps, export, copy, print). A
     saved route is not saved again; a re-planned day is a new route and can
     be saved too, so one date can hold several routes. */
  function useRoute(quiet) {
    var r = state.route;
    if (!r || r.engine === 'saved' || r.savedId || r.saving) return;
    if (!histDb() || !histUser()) {
      if (!quiet) toast('Sign in to save routes.', 'err');
      return;
    }
    r.saving = true;
    saveBtnState();
    saveRouteToHistory(r).then(function () {
      r.saving = false;
      saveBtnState();
      if (r.savedId) toast('Saved to Past routes for ' + fmtDate(r.routeDate) + '.', 'ok');
    });
  }

  function saveBtnState() {
    var b = $('btnSaveRoute'), r = state.route;
    if (!b) return;
    var done = !!(r && (r.savedId || r.engine === 'saved'));
    b.disabled = !r || done || !!(r && r.saving);
    b.textContent = r && r.saving ? 'Saving…' : done ? 'Saved' : 'Save route';
  }

  function saveRouteToHistory(r) {
    var db = histDb(), user = histUser();
    if (!db || !user) return Promise.resolve();
    var e = routeEnds(r), s = state.settings;
    var day = r.routeDate || todayISO();

    var row = {
      owner_id: user.id,
      route_date: day,
      start_label: e.startAddr || null,
      start_lat: e.startLat, start_lng: e.startLng,
      end_mode: e.roundTrip ? 'start' : 'custom',
      end_label: e.roundTrip ? null : (e.endAddr || null),
      end_lat: e.roundTrip ? null : e.endLat,
      end_lng: e.roundTrip ? null : e.endLng,
      start_time: minToSql(r.startMin != null ? r.startMin : 8 * 60),
      dwell_min: Math.round(s.visitMin) || 20,
      total_drive_min: Math.round(r.totalDriveMin * 10) / 10,
      /* two decimals: one decimal rounded twice can disagree with the screen (31.46 -> 31.5 -> 32 vs 31) */
      total_miles: r.totalDistM ? Math.round(miles(r.totalDistM) * 100) / 100 : null,
      finish_time: minToSql(r.finishMin)
    };

    return db.from('routes').insert(row).select('id').single()
      .then(function (res) {
        if (res.error) throw res.error;
        var id = res.data.id;
        var stops = r.items.map(function (it) {
          return {
            route_id: id, seq: it.seq,
            arrive_at: minToSql(it.arrive),
            dwell_min: Math.round(it.visit),
            leg_min: Math.round(it.driveMin * 10) / 10,
            leg_miles: it.distM ? Math.round(miles(it.distM) * 10) / 10 : null,
            name: it.stop.name || null,
            address: it.stop.address || null,
            phone: it.stop.phone || null,
            lat: it.stop.lat, lng: it.stop.lng
          };
        });
        return db.from('route_stops').insert(stops).then(function (res2) {
          if (res2.error) throw res2.error;
          r.savedId = id;
          loadHistory();
        });
      })
      .catch(function (err) {
        /* An older database allows one route per date. */
        var dup = err && (err.code === '23505' || /duplicate key|unique/i.test(err.message || ''));
        toast(dup
          ? 'This date already has a saved route, and Supabase allows only one per date. ' +
            'Run the "several routes per date" SQL in the README once, then save again.'
          : "The route is planned, but it couldn't be saved to Past routes: " +
            ((err && err.message) || err), 'err', 9000);
      });
  }

  function loadHistory() {
    var box = $('historyList');
    if (!box) return;
    var db = histDb(), user = histUser();
    if (!db || !user) { box.innerHTML = '<p class="note">Sign in to see past routes.</p>'; return; }
    db.from('routes')
      .select('*, route_stops(count)')
      .order('route_date', { ascending: false })
      .limit(60)
      .then(function (res) {
        if (res.error) { box.innerHTML = '<p class="note warn">Couldn\'t load past routes: ' + esc(res.error.message) + '</p>'; return; }
        var rows = res.data || [];
        /* Newest date first; several routes on one date, newest saved first. */
        rows.sort(function (a, b) {
          if (a.route_date !== b.route_date) return a.route_date < b.route_date ? 1 : -1;
          return String(b.created_at || '').localeCompare(String(a.created_at || ''));
        });
        if (!rows.length) { box.innerHTML = '<p class="note">No saved routes yet. Each route you plan is saved here.</p>'; return; }
        box.innerHTML = rows.map(function (x) {
          var n = (x.route_stops && x.route_stops[0]) ? x.route_stops[0].count : 0;
          var bits = [n + ' stop' + (n === 1 ? '' : 's')];
          if (x.total_miles != null) bits.push(Math.round(x.total_miles) + ' mi');
          if (x.total_drive_min != null) bits.push(fmtMins(+x.total_drive_min) + ' driving');
          if (x.finish_time) bits.push('finish ' + fmtTime(sqlToMin(x.finish_time)));
          if (x.created_at) {
            var c = new Date(x.created_at);
            if (!isNaN(c)) bits.push('saved ' + c.toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) +
                                     ', ' + c.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' }));
          }
          return '<div class="hist-row">' +
            '<div class="hist-main"><div class="nm">' + esc(fmtDate(x.route_date)) + '</div>' +
            '<div class="ad">' + esc(bits.join(' · ')) +
            (x.start_label ? '<br>From ' + esc(x.start_label) : '') + '</div></div>' +
            '<button class="icon-btn sm" data-hist="' + esc(x.id) + '">Open</button></div>';
        }).join('');
      });
  }

  function openSavedRoute(id) {
    var db = histDb();
    if (!db) return;
    toast('Opening saved route...');
    db.from('routes')
      .select('*, route_stops(*)')
      .eq('id', id).single()
      .then(function (res) {
        if (res.error) throw res.error;
        var x = res.data;
        var stops = (x.route_stops || []).slice().sort(function (a, b) { return a.seq - b.seq; });
        var round = x.end_mode !== 'custom';
        var ends = {
          startAddr: x.start_label || '', startLat: x.start_lat, startLng: x.start_lng,
          roundTrip: round,
          endAddr: round ? (x.start_label || '') : (x.end_label || ''),
          endLat: round ? x.start_lat : x.end_lat,
          endLng: round ? x.start_lng : x.end_lng
        };
        var legSum = 0, distSum = 0;
        var items = stops.map(function (st) {
          var arrive = sqlToMin(st.arrive_at);
          var visit = st.dwell_min || x.dwell_min || 20;
          var drive = +st.leg_min || 0, dist = st.leg_miles != null ? +st.leg_miles * 1609.344 : 0;
          legSum += drive; distSum += dist;
          return {
            stop: { name: st.name || 'Stop ' + st.seq, address: st.address || '', phone: st.phone || '',
                    lat: st.lat, lng: st.lng, notes: '' },
            seq: st.seq, driveMin: drive, distM: dist,
            arrive: arrive, depart: arrive + visit, visit: visit,
            hold: 0, late: 0, buffer: 0, lunch: 0, fixedAt: null
          };
        });
        var totalDrive = +x.total_drive_min || legSum;
        var totalDist = x.total_miles != null ? +x.total_miles * 1609.344 : distSum;
        var pts = [{ lat: ends.startLat, lng: ends.startLng, label: ends.startAddr }]
          .concat(items.map(function (it) { return { lat: it.stop.lat, lng: it.stop.lng, label: it.stop.name }; }))
          .concat([{ lat: ends.endLat, lng: ends.endLng, label: ends.endAddr }]);
        var r = {
          items: items,
          startMin: sqlToMin(x.start_time),
          finishMin: sqlToMin(x.finish_time),
          lastDriveMin: Math.max(0, totalDrive - legSum),
          lastDistM: Math.max(0, totalDist - distSum),
          totalDriveMin: totalDrive,
          totalDistM: totalDist,
          pts: pts,
          order: items.map(function (_, i) { return i + 1; }),
          geometry: null,
          engine: 'saved',
          ends: ends,
          routeDate: x.route_date,
          savedId: x.id
        };
        state.route = r;
        renderRoute();
        renderMap();
        window.scrollTo(0, 0);
        /* Redraw the road line; the straight dashed one stands if this fails. */
        var usable = pts.every(function (p) { return p.lat != null && p.lng != null; });
        if (usable) geometryOSRM(pts).then(function (geo) {
          if (state.route === r && geo && geo.length) { r.geometry = geo; renderMap(); }
        }).catch(function () {});
      })
      .catch(function (err) {
        toast("Couldn't open that route: " + ((err && err.message) || err), 'err', 6000);
      });
  }

  /* ============================ wiring ============================ */
  function init() {
    load();
    settingsToForm();
    renderStops();

    // Past routes
    $('historyList').addEventListener('click', function (ev) {
      var b = ev.target.closest('[data-hist]');
      if (b) openSavedRoute(b.getAttribute('data-hist'));
    });
    if (window.RP_AUTH) window.RP_AUTH.ready(function () { loadHistory(); });

    // Tabs
    Array.prototype.forEach.call(document.querySelectorAll('.nav-btn'), function (b) {
      b.addEventListener('click', function () { showTab(b.dataset.tab); });
    });

    // Timing settings live on Find now. Changing one re-plans the day.
    SETTING_FIELDS.forEach(function (f) {
      var el = $(f[0]); if (!el) return;
      el.addEventListener('change', function () {
        if (f[1] === 'startAddr') { state.settings.startLat = state.settings.startLng = null; }
        if (f[1] === 'endAddr') { state.settings.endLat = state.settings.endLng = null; }
        formToSettings();
        $('endWrap').classList.toggle('hide', !!state.settings.roundTrip);
        if (window.RP_FIND && window.RP_FIND.replan) window.RP_FIND.replan();
      });
    });

    // Route actions
    $('btnSaveRoute').addEventListener('click', function () {
      if (!state.route) { toast('Plan a route first.', 'err'); return; }
      useRoute(false);
    });
    $('gmapsNote').addEventListener('click', function (ev) {
      if (ev.target.closest('a')) useRoute(true);
    });
    $('btnGmaps').addEventListener('click', function () {
      var c = gmapsChunks();
      if (!c.length) { toast('Plan a route first.', 'err'); return; }
      useRoute(true);
      window.open(c[0], '_blank', 'noopener');
      if (c.length > 1) toast('Opened part 1 of ' + c.length + ' - the rest are linked below.', null, 5000);
    });
    $('btnExport').addEventListener('click', function () { exportExcel(); useRoute(true); });
    $('btnCopy').addEventListener('click', function () {
      var txt = itineraryText();
      if (!txt) { toast('Plan a route first.', 'err'); return; }
      useRoute(true);
      if (navigator.clipboard) {
        navigator.clipboard.writeText(txt).then(function () { toast('Itinerary copied.', 'ok'); })
          .catch(function () { toast('Copy failed.', 'err'); });
      } else { toast('Copy not available in this browser.', 'err'); }
    });
    $('btnPrint').addEventListener('click', function () {
      if (!state.route) { toast('Plan a route first.', 'err'); return; }
      useRoute(true);
      showTab('route'); setTimeout(function () { window.print(); }, 120);
    });
  }

  /* The surface search.js drives: Find owns the account list, and every
     change to it replaces the planner's stops and re-plans the day. */
  window.RP_APP = {
    addStops: function (rows) {
      var batch = uid(), added = 0;
      (rows || []).forEach(function (r) {
        if (!r || !r.address) return;
        state.stops.push({
          id: uid(), batch: batch,
          name: r.name || r.address,
          address: r.address,
          phone: r.phone || '',
          notes: r.notes || '',
          minutes: r.minutes || null,
          fixed: '',
          lat: (typeof r.lat === 'number') ? r.lat : null,
          lng: (typeof r.lng === 'number') ? r.lng : null,
          geo: (typeof r.lat === 'number' && typeof r.lng === 'number') ? 'ok' : 'pending',
          hours: (r.hours && typeof r.hours === 'object') ? r.hours : null,
          website: r.website || '',
          key: r.key || ''            // which Find row this stop came from
        });
        added++;
      });
      save(); renderStops();
      return added;
    },
    stopCount: function () { return state.stops.length; },

    /* The route on screen, in visit order, for Find's Excel export. */
    routeSnapshot: function () {
      var r = state.route;
      if (!r) return null;
      var s = routeEnds(r);
      return {
        saved: r.engine === 'saved',
        dateText: r.routeDate ? fmtDate(r.routeDate) : '',
        dayName: DAY_NAME[state.settings.routeDay] || '',
        startLabel: s.startAddr || '',
        endLabel: s.roundTrip ? (s.startAddr || '') : (s.endAddr || ''),
        roundTrip: !!s.roundTrip,
        startTime: fmtTime(r.startMin),
        finishTime: fmtTime(r.finishMin),
        lastDrive: Math.round(r.lastDriveMin || 0),
        lastMiles: r.lastDistM ? +miles(r.lastDistM).toFixed(1) : '',
        totalDrive: Math.round(r.totalDriveMin || 0),
        totalMiles: r.totalDistM ? +miles(r.totalDistM).toFixed(1) : '',
        stops: r.items.map(function (it) {
          return {
            seq: it.seq, key: it.stop.key || '',
            name: it.stop.name || '', address: it.stop.address || '', phone: it.stop.phone || '',
            arrive: fmtTime(it.arrive), depart: fmtTime(it.depart),
            drive: Math.round(it.driveMin || 0),
            miles: it.distM ? +miles(it.distM).toFixed(1) : '',
            hours: hoursCell(it), website: it.stop.website || ''
          };
        })
      };
    },

    /* Find builds a day, so it replaces the list rather than adding to
       it - otherwise yesterday's stops ride along and the count drifts. */
    setStops: function (rows) {
      state.stops = [];
      return this.addStops(rows);
    },

    /* Find hands over where the day starts and ends, then plans. Returns
       the planner's promise so Find can report the result in place. */
    planWith: function (o) {
      o = o || {};
      if (o.startAddr != null) $('startAddr').value = o.startAddr;
      if (o.startTime) $('startTime').value = o.startTime;
      $('roundTrip').checked = !!o.roundTrip;
      $('endWrap').classList.toggle('hide', !!o.roundTrip);
      if (o.endAddr != null) $('endAddr').value = o.endAddr;

      /* formToSettings only copies the form fields, so coordinates set
         here survive it - Find has already resolved the anchor and there
         is no sense looking it up twice. */
      formToSettings();
      if (typeof o.startLat === 'number') {
        state.settings.startLat = o.startLat;
        state.settings.startLng = o.startLng;
      } else {
        state.settings.startLat = state.settings.startLng = null;
      }
      state.settings.endLat = state.settings.endLng = null;
      state.settings.routeDay = o.routeDay || null;
      state.settings.routeDate = o.routeDate || null;
      state.settings.orderMode = o.orderMode || 'home';
      return planRoute();
    },
    clearRoute: clearRoute,
    showTab: showTab,
    toast: toast
  };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
