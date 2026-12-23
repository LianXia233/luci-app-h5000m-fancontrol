'use strict';
'require view';
'require uci';
'require fs';
'require poll';
'require ui';

/*
 * H5000M cooling management.
 *
 * Live numbers come only from `/usr/sbin/h5000m-fancontrol-status json`, the
 * machine readable contract documented in docs/status-api.md. Configuration is
 * edited through LuCI's uci API, so Save & Apply commits one transaction and
 * the running controller picks it up without a service restart.
 *
 * Nothing here estimates a value the hardware cannot produce: an unread
 * temperature stays "unknown", and RPM is rendered only when the board exposes
 * a tachometer. The fan animation reflects the applied output, never a
 * measured shaft speed.
 */

var STATUS_CMD = '/usr/sbin/h5000m-fancontrol-status';
var APPLY_CMD = '/usr/sbin/h5000m-fancontrol';
var INITD_CMD = '/etc/init.d/h5000m-fancontrol';
var CFG = 'h5000m_fancontrol';
var SID = 'settings';
var TAB_KEY = 'luci.h5000m-fancontrol.tab';
var REFRESH_SECONDS = 5;
var FAN_UI_VERSION = '3.5.0';
var SVG_NS = 'http://www.w3.org/2000/svg';

/*
 * Localize backend-generated diagnostic strings without changing the status
 * JSON contract. Namespaced msgids avoid colliding with LuCI base catalogue
 * keys (sfh_hash) that would otherwise overwrite our translations.
 */
function localizeDiagText(text) {
	var value = String(text == null ? '' : text);
	var match;
	if ((match = value.match(/^conservative fallback thresholds \((\d+)\/(\d+)\/(\d+) C\) selected state (\d+)$/)))
		return xlate('h5fan:conservative fallback thresholds (%s/%s/%s C) selected state %s')
			.format(match[1], match[2], match[3], match[4]);
	if ((match = value.match(/^kernel cooling maps selected state (\d+)$/)))
		return xlate('h5fan:kernel cooling maps selected state %s').format(match[1]);
	if ((match = value.match(/^exclusive control, CPU at (\d+) C raised the emergency state to (\d+)$/)))
		return xlate('h5fan:exclusive control, CPU at %s C raised the emergency state to %s')
			.format(match[1], match[2]);
	if ((match = value.match(/^thermal zone (.+) is using the user_space governor; CPU throttling is not being applied$/)))
		return xlate('h5fan:thermal zone %s is using the user_space governor; CPU throttling is not being applied')
			.format(match[1]);

	var fixed = {
		'no pwm-fan cooling device; kernel floor unknown':
			xlate('h5fan:no pwm-fan cooling device; kernel floor unknown'),
		'exclusive control with no CPU reading: emergency state 3, full output':
			xlate('h5fan:exclusive control with no CPU reading: emergency state 3, full output'),
		'exclusive control; no kernel cooling map demands an output':
			xlate('h5fan:exclusive control; no kernel cooling map demands an output'),
		'no CPU reading while the kernel shares fan control: full output':
			xlate('h5fan:no CPU reading while the kernel shares fan control: full output'),
		'no cpufreq cooling device is registered':
			xlate('h5fan:no cpufreq cooling device is registered'),
		'no CPU thermal zone could be inspected':
			xlate('h5fan:no CPU thermal zone could be inspected'),
		'no hot or critical trip is declared in the devicetree':
			xlate('h5fan:no hot or critical trip is declared in the devicetree')
	};
	return fixed[value] ? xlate(fixed[value]) : value;
}


/*
 * LuCI version cache stamp: fold this UI release into resource_version so
 * locally required assets carry a fresh cache key. The primary cache-buster
 * for this single-file view is the versioned view filename itself
 * (h5000m/fancontrol-<version>, dots replaced by underscores), wired through menu.d.
 * LuCI's compileClass turns every dot in a module name into '/', so the
 * versioned filename must not contain dots.
 */
if (typeof L !== 'undefined' && L.env) {
	var rv = String(L.env.resource_version || '');
	if (rv.indexOf('h5fan-' + FAN_UI_VERSION) === -1)
		L.env.resource_version = (rv ? rv + ' ' : '') + 'h5fan-' + FAN_UI_VERSION;
}

/*
 * Reference bands are this project's own assessment, aligned with the knee
 * points of the shipped curves. They are not vendor datasheet limits, and the
 * UI says so instead of implying a manufacturer specification.
 */
var BANDS = {
	cpu: { watch: 70, hot: 85, critical: 95 },
	phy: { watch: 70, hot: 80, critical: 90 },
	radio: { watch: 75, hot: 88, critical: 95 },
	modem: { watch: 70, hot: 82, critical: 90 }
};

var SENSOR_SLOTS = [
	{ id: 'cpu', title: 'h5fan:CPU', icon: 'cpu', band: BANDS.cpu },
	{ id: 'phy', title: 'h5fan:Ethernet PHY', icon: 'ethernet', band: BANDS.phy },
	{ id: 'wifi1', title: 'h5fan:Wi-Fi radio 1', icon: 'wifi', band: BANDS.radio },
	{ id: 'wifi2', title: 'h5fan:Wi-Fi radio 2', icon: 'wifi', band: BANDS.radio },
	{ id: 'module', title: 'h5fan:5G modem', icon: 'modem', band: BANDS.modem }
];

var TABS = [
	{ id: 'overview', label: 'h5fan:Overview', icon: 'dashboard' },
	{ id: 'control', label: 'h5fan:Fan control', icon: 'sliders' },
	{ id: 'curve', label: 'h5fan:Fan curve', icon: 'curve' },
	{ id: 'monitor', label: 'h5fan:Temperature', icon: 'thermo' },
	{ id: 'system', label: 'h5fan:Settings', icon: 'settings' },
	{ id: 'diagnostics', label: 'h5fan:Diagnostics', icon: 'shield' }
];

var OPTIONS = {
	enabled: {
		kind: 'switch', tab: 'control', policy: true, def: '1',
		label: 'h5fan:Enable enhanced controller',
		hint: 'h5fan:When disabled the fan follows the kernel thermal policy only; CPU throttling and over-temperature protection are unaffected.',
		choices: [['1', 'h5fan:Enabled'], ['0', 'h5fan:Disabled']]
	},
	mode: {
		kind: 'select', tab: 'control', policy: true, def: 'auto',
		label: 'h5fan:Operating mode',
		hint: 'h5fan:Automatic uses the fan curve, Manual keeps a fixed output, Kernel protection only leaves the fan to the kernel.',
		choices: [['auto', 'h5fan:Automatic'], ['manual', 'h5fan:Manual'], ['kernel', 'h5fan:Kernel protection only']]
	},
	curve: {
		kind: 'select', tab: 'control', policy: true, def: 'balanced',
		label: 'h5fan:Cooling profile',
		hint: 'h5fan:Only used in automatic mode.',
		choices: [['silent', 'h5fan:Quiet'], ['balanced', 'h5fan:Balanced'], ['performance', 'h5fan:Performance'], ['custom', 'h5fan:Custom']]
	},
	manual_pwm: {
		kind: 'slider', tab: 'control', policy: true, def: '160', min: 0, max: 255, unit: '0-255',
		label: 'h5fan:Manual PWM output',
		hint: 'h5fan:The kernel safety floor can still raise the effective output above this value.'
	},
	start_pwm: {
		kind: 'number', tab: 'control', policy: true, def: '192', min: 80, max: 255, unit: '0-255',
		label: 'h5fan:Startup boost PWM',
		hint: 'h5fan:Short high pulse written only when the fan is standing still.'
	},
	start_boost_ms: {
		kind: 'number', tab: 'control', policy: true, def: '700', min: 0, max: 3000, unit: 'ms',
		label: 'h5fan:Startup boost duration',
		hint: 'h5fan:Set 0 to disable the boost.'
	},
	temp_source: {
		kind: 'select', tab: 'system', policy: true, def: 'max',
		label: 'h5fan:Control temperature',
		hint: 'h5fan:The hottest option considers CPU, Ethernet PHY, both radios and the 5G modem cache.',
		choices: [['max', 'h5fan:Hottest valid sensor'], ['cpu', 'h5fan:CPU only']]
	},
	interval: {
		kind: 'number', tab: 'system', policy: true, def: '5', min: 2, max: 60, unit: 's',
		label: 'h5fan:Sampling interval',
		hint: 'h5fan:Seconds between control decisions. The page refreshes independently of this.'
	},
	hysteresis: {
		kind: 'number', tab: 'system', policy: true, def: '2', min: 0, max: 10, unit: '°C',
		label: 'h5fan:Temperature hysteresis',
		hint: 'h5fan:Extra degrees applied when slowing down, so the fan does not oscillate around a curve point.'
	},
	down_delay: {
		kind: 'number', tab: 'system', policy: true, def: '30', min: 0, max: 300, unit: 's',
		label: 'h5fan:Spin-down delay',
		hint: 'h5fan:Hold the current output this long before slowing down. Speed-ups stay immediate.'
	},
	fail_pwm: {
		kind: 'number', tab: 'system', policy: true, def: '255', min: 192, max: 255, unit: '0-255',
		label: 'h5fan:Failsafe output',
		hint: 'h5fan:Used when no sensor or no usable curve is available; the range keeps it above 75%.'
	},
	curve_custom: {
		kind: 'curve', tab: 'curve', policy: true, def: '20:0,40:50,55:60,70:75,85:90,95:100',
		label: 'h5fan:Custom curve',
		hint: 'h5fan:Comma separated temperature:percent pairs, temperatures strictly increasing.'
	},
	curve_silent: {
		kind: 'curve', tab: 'system', policy: true, def: '20:0,35:0,40:50,55:50,70:60,85:75,95:100',
		label: 'h5fan:Quiet curve',
		hint: 'h5fan:Preset used by the Quiet profile. Restore defaults puts this line back.'
	},
	curve_balanced: {
		kind: 'curve', tab: 'system', policy: true, def: '20:0,35:0,40:50,55:60,70:75,85:90,95:100',
		label: 'h5fan:Balanced curve',
		hint: 'h5fan:Preset used by the Balanced profile.'
	},
	curve_performance: {
		kind: 'curve', tab: 'system', policy: true, def: '20:0,30:60,45:70,60:82,75:92,85:100',
		label: 'h5fan:Performance curve',
		hint: 'h5fan:Preset used by the Performance profile.'
	}
};

/* Which stored curve each profile uses, mirroring config::curve_spec(). */
var CURVE_OPTION = {
	silent: 'curve_silent',
	balanced: 'curve_balanced',
	performance: 'curve_performance',
	custom: 'curve_custom'
};

/* ---------------------------------------------------------------- helpers */

var SVG_UID = 0;

function nextUid() {
	SVG_UID += 1;
	return SVG_UID;
}

function num(value) {
	var parsed = parseInt(value, 10);
	return isNaN(parsed) ? null : parsed;
}

function isUInt(value) {
	return /^[0-9]+$/.test(String(value === null || value === undefined ? '' : value).trim());
}

function known(value) {
	return value !== null && value !== undefined && value !== '';
}

function clamp(value, min, max) {
	return Math.max(min, Math.min(max, value));
}

/* Matches the backend's percent_of_pwm rounding, so both agree on one number. */
function percentOfPwm(value) {
	return Math.round(clamp(value, 0, 255) * 100 / 255);
}

/* Strip our namespace prefix when the language pack has not been upgraded yet. */
function xlate(text) {
	var out = _(text);
	return (typeof out === 'string' && out.indexOf('h5fan:') === 0) ? out.slice(6) : out;
}

function dash(value) {
	return known(value) ? String(value) : '\u2014';
}

function formatTemp(value) {
	return known(value) ? xlate('h5fan:%s °C').format(value) : xlate('h5fan:Unknown');
}

function formatAge(seconds) {
	if (!known(seconds))
		return xlate('h5fan:Never sampled');

	if (seconds <= 1)
		return xlate('h5fan:Just now');

	return xlate('h5fan:Last %s s ago').format(seconds);
}

function formatClock(seconds) {
	var date = new Date(seconds * 1000);

	if (isNaN(date.getTime()))
		return '\u2014';

	return '%04d-%02d-%02d %02d:%02d:%02d'.format(
		date.getFullYear(), date.getMonth() + 1, date.getDate(),
		date.getHours(), date.getMinutes(), date.getSeconds());
}

/*
 * Curve parsing and evaluation, mirroring the Rust backend exactly:
 * non-negative integers only, temperature strictly increasing and within 150,
 * percent within 100, linear interpolation with integer division truncating
 * towards zero, then percent * 255 / 100.
 */
function parseCurve(spec) {
	var points = [], tokens = String(spec || '').split(','), previous = null, i;

	for (i = 0; i < tokens.length; i++) {
		var token = tokens[i].trim();

		if (token === '')
			continue;

		var parts = token.split(':');

		if (parts.length !== 2)
			return { points: [], error: xlate('h5fan:Write each point as temperature:percent, for example 40:50.') };

		if (!isUInt(parts[0]) || !isUInt(parts[1]))
			return { points: [], error: xlate('h5fan:%s is not a pair of whole numbers.').format(token) };

		var temp = parseInt(parts[0], 10), percent = parseInt(parts[1], 10);

		if (temp > 150)
			return { points: [], error: xlate('h5fan:Temperature %s °C is above the supported 150 °C.').format(temp) };

		if (percent > 100)
			return { points: [], error: xlate('h5fan:Percentage %s is above 100%.').format(percent) };

		if (previous !== null && temp <= previous)
			return { points: [], error: xlate('h5fan:Temperature %s °C does not rise above %s °C.').format(temp, previous) };

		points.push({ temp: temp, percent: percent });
		previous = temp;
	}

	if (points.length < 2)
		return { points: points, error: xlate('h5fan:The curve needs at least two points.') };

	if (points.length > 32)
		return { points: points, error: xlate('h5fan:The curve accepts at most 32 points.') };

	return { points: points, error: null };
}

function curvePercentAt(points, temp) {
	var i;

	if (!points || points.length < 2)
		return null;

	if (temp <= points[0].temp)
		return points[0].percent;

	for (i = 1; i < points.length; i++) {
		if (temp <= points[i].temp) {
			var previous = points[i - 1], span = points[i].temp - previous.temp;

			if (span === 0)
				return points[i].percent;

			return previous.percent + Math.trunc((temp - previous.temp) * (points[i].percent - previous.percent) / span);
		}
	}

	return points[points.length - 1].percent;
}

function curveRawAt(points, temp) {
	var percent = curvePercentAt(points, temp);
	return percent === null ? null : Math.trunc(percent * 255 / 100);
}

function svgEl(name, attrs, children) {
	var node = document.createElementNS(SVG_NS, name), key;

	for (key in (attrs || {})) {
		if (!attrs.hasOwnProperty(key) || attrs[key] === null || attrs[key] === undefined)
			continue;

		node.setAttribute(key, String(attrs[key]));
	}

	(children || []).forEach(function(child) {
		if (child === null || child === undefined)
			return;

		node.appendChild(typeof child === 'string' ? document.createTextNode(child) : child);
	});

	return node;
}

/* Estimate rendered text width without layout queries: CJK full width, Latin ~0.58em. */
function textWidth(text, fontSize) {
	var s = String(text === null || text === undefined ? '' : text), width = 0, size = fontSize || 12, i;

	for (i = 0; i < s.length; i++) {
		var code = s.charCodeAt(i);
		width += code >= 0x2e80 ? size : (s[i] === ' ' ? size * 0.34 : (code >= 48 && code <= 57 ? size * 0.6 : size * 0.57));
	}

	return Math.ceil(width);
}

function fitText(text, maxWidth, fontSize) {
	var s = String(text === null || text === undefined ? '' : text), width = 0, size = fontSize || 12, out = '', i;

	if (textWidth(s, size) <= maxWidth)
		return s;

	for (i = 0; i < s.length; i++) {
		var code = s.charCodeAt(i), w = code >= 0x2e80 ? size : size * 0.58;

		if (width + w + size > maxWidth)
			break;

		width += w;
		out += s[i];
	}

	return out + '…';
}

function polarPoint(cx, cy, r, angleDeg) {
	var rad = angleDeg * Math.PI / 180;
	return { x: cx + r * Math.cos(rad), y: cy + r * Math.sin(rad) };
}

function arcPath(cx, cy, r, startDeg, endDeg) {
	var from = polarPoint(cx, cy, r, startDeg), to = polarPoint(cx, cy, r, endDeg);
	return 'M %s %s A %s %s 0 %d 1 %s %s'.format(
		from.x.toFixed(2), from.y.toFixed(2), r, r,
		(endDeg - startDeg) > 180 ? 1 : 0, to.x.toFixed(2), to.y.toFixed(2));
}

/* ------------------------------------------------------------ SVG icons */

var ICON_SHAPES = {
	dashboard: [
		['rect', { x: '3', y: '3', width: '7.5', height: '9', rx: '1.8' }],
		['rect', { x: '13.5', y: '3', width: '7.5', height: '5.5', rx: '1.8' }],
		['rect', { x: '13.5', y: '12', width: '7.5', height: '9', rx: '1.8' }],
		['rect', { x: '3', y: '15.5', width: '7.5', height: '5.5', rx: '1.8' }]
	],
	fan: [
		['circle', { cx: '12', cy: '12', r: '2.4' }],
		['path', { d: 'M12 9.6C9.5 5 11 2.5 14 3c2.5.4 3.5 3.5-2 6.6z' }],
		['path', { d: 'M14.4 12c4.6-2.5 7.1-1 6.6 2-.4 2.5-3.5 3.5-6.6-2z' }],
		['path', { d: 'M12 14.4c2.5 4.6 1 7.1-2 6.6-2.5-.4-3.5-3.5 2-6.6z' }],
		['path', { d: 'M9.6 12c-4.6 2.5-7.1 1-6.6-2 .4-2.5 3.5-3.5 6.6 2z' }]
	],
	sliders: [
		['line', { x1: '4', y1: '6', x2: '20', y2: '6' }],
		['circle', { cx: '9', cy: '6', r: '2.4' }],
		['line', { x1: '4', y1: '12', x2: '20', y2: '12' }],
		['circle', { cx: '15', cy: '12', r: '2.4' }],
		['line', { x1: '4', y1: '18', x2: '20', y2: '18' }],
		['circle', { cx: '8', cy: '18', r: '2.4' }]
	],
	curve: [
		['path', { d: 'M4 4v16h16' }],
		['path', { d: 'M6 17c3 0 4-9 7-9s3 4 7-3' }],
		['circle', { cx: '13', cy: '8', r: '1.6' }]
	],
	thermo: [
		['path', { d: 'M14 14.5V5a2.5 2.5 0 0 0-5 0v9.5a4.5 4.5 0 1 0 5 0z' }],
		['line', { x1: '11.5', y1: '9', x2: '11.5', y2: '17' }]
	],
	settings: [
		['circle', { cx: '12', cy: '12', r: '3.2' }],
		['path', { d: 'M19 12a7 7 0 0 0-.1-1.2l2-1.6-2-3.4-2.4 1a7 7 0 0 0-2-1.2L14.1 3h-4l-.4 2.6a7 7 0 0 0-2 1.2l-2.4-1-2 3.4 2 1.6A7 7 0 0 0 5 12c0 .4 0 .8.1 1.2l-2 1.6 2 3.4 2.4-1a7 7 0 0 0 2 1.2l.4 2.6h4l.4-2.6a7 7 0 0 0 2-1.2l2.4 1 2-3.4-2-1.6c.1-.4.1-.8.1-1.2z' }]
	],
	shield: [
		['path', { d: 'M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z' }],
		['path', { d: 'M8.5 12l2.3 2.3 4.7-4.6' }]
	],
	pulse: [
		['polyline', { points: '3 12 7.5 12 10 5 14 19 16.5 12 21 12' }]
	],
	cpu: [
		['rect', { x: '6', y: '6', width: '12', height: '12', rx: '2' }],
		['rect', { x: '9.5', y: '9.5', width: '5', height: '5', rx: '1' }],
		['path', { d: 'M9 2v4M15 2v4M9 18v4M15 18v4M2 9h4M2 15h4M18 9h4M18 15h4' }]
	],
	ethernet: [
		['rect', { x: '3', y: '7', width: '18', height: '13', rx: '2' }],
		['path', { d: 'M7 20v-5h10v5M7 10v2M10 10v2M14 10v2M17 10v2M2 12h1M21 12h1' }]
	],
	wifi: [
		['path', { d: 'M3 9.5a14 14 0 0 1 18 0' }],
		['path', { d: 'M6.5 13a9 9 0 0 1 11 0' }],
		['path', { d: 'M9.8 16.3a4 4 0 0 1 4.4 0' }],
		['circle', { cx: '12', cy: '19.5', r: '1', fill: 'currentColor', stroke: 'none' }]
	],
	modem: [
		['rect', { x: '3', y: '8', width: '18', height: '11', rx: '2.5' }],
		['path', { d: 'M7 8V4M17 8V4M6 13h.01M9.5 13h.01M13 13h5' }]
	],
	refresh: [
		['path', { d: 'M20 11a8 8 0 1 0-2.3 6.3' }],
		['polyline', { points: '20 4 20 11 13 11' }]
	],
	play: [
		['path', { d: 'M7 4.5l12 7.5-12 7.5z' }]
	],
	restart: [
		['path', { d: 'M4 10a8 8 0 1 1 2 6.5' }],
		['polyline', { points: '4 4 4 10 10 10' }]
	],
	plus: [
		['path', { d: 'M12 5v14M5 12h14' }]
	],
	trash: [
		['path', { d: 'M4 7h16M9 7V4h6v3M6.5 7l1 13h9l1-13M10 11v5M14 11v5' }]
	],
	alert: [
		['path', { d: 'M12 3L2.5 20h19L12 3z' }],
		['path', { d: 'M12 9.5v4.5M12 17h.01' }]
	],
	layers: [
		['polygon', { points: '12 3 21 8 12 13 3 8 12 3' }],
		['polyline', { points: '3 12 12 17 21 12' }],
		['polyline', { points: '3 16 12 21 21 16' }]
	],
	gauge: [
		['path', { d: 'M4 18a9 9 0 1 1 16 0' }],
		['line', { x1: '12', y1: '14', x2: '16', y2: '8' }],
		['circle', { cx: '12', cy: '14', r: '1.5' }]
	],
	bolt: [
		['path', { d: 'M13 2L4 14h7l-1 8 9-12h-7l1-8z' }]
	],
	clock: [
		['circle', { cx: '12', cy: '12', r: '9' }],
		['polyline', { points: '12 7 12 12 15.5 14' }]
	]
};

function appendIconShapes(group, name) {
	var shapes = ICON_SHAPES[name] || ICON_SHAPES.pulse;

	shapes.forEach(function(shape) {
		group.appendChild(svgEl(shape[0], shape[1]));
	});

	return group;
}

function iconSvg(name, extraClass) {
	var attrs = {
		viewBox: '0 0 24 24',
		'class': 'h5fan-icon%s'.format(extraClass ? ' ' + extraClass : ''),
		'aria-hidden': 'true',
		focusable: 'false'
	};
	return appendIconShapes(svgEl('svg', attrs), name);
}

function dotSvg(cls) {
	return svgEl('svg', {
		viewBox: '0 0 8 8', 'class': cls || 'h5fan-dotmark', 'aria-hidden': 'true', focusable: 'false'
	}, [ svgEl('circle', { cx: '4', cy: '4', r: '3' }) ]);
}

function show(node, visible) {
	node.setAttribute('display', visible ? 'inline' : 'none');
}

function clear(node) {
	while (node.firstChild)
		node.removeChild(node.firstChild);
}

function remove(node) {
	if (node && node.parentNode)
		node.parentNode.removeChild(node);
}

function row(labelText, valueNode, extraCls) {
	return E('div', { 'class': 'h5fan-row%s'.format(extraCls ? ' ' + extraCls : '') }, [
		E('span', { 'class': 'h5fan-row-key' }, [ xlate(labelText) ]),
		valueNode
	]);
}

function textValue(text, tone) {
	return E('span', { 'class': 'h5fan-row-val%s'.format(known(tone) ? ' is-%s'.format(tone) : '') }, [ String(text) ]);
}

function tag(text, tone) {
	return E('span', { 'class': 'h5fan-tag%s'.format(known(tone) ? ' is-%s'.format(tone) : '') }, [
		dotSvg('h5fan-dotmark'),
		E('span', {}, [ String(text) ])
	]);
}

function pathValue(text) {
	return E('span', { 'class': 'h5fan-row-val h5fan-path' }, [ String(text) ]);
}

function miniCurveSvg(points) {
	var temps = points.map(function(p) { return p.temp; });
	var minT = Math.min.apply(null, temps), maxT = Math.max.apply(null, temps);
	var span = maxT - minT || 1, d = '', i, x, y;

	function px(temp) { return 10 + (temp - minT) * 240 / span; }
	function py(percent) { return 36 - percent * 30 / 100; }

	for (i = 0; i < points.length; i++)
		d += (i ? ' L' : 'M') + px(points[i].temp).toFixed(1) + ' ' + py(points[i].percent).toFixed(1);

	var children = [
		svgEl('line', { x1: '10', y1: '36', x2: '250', y2: '36', 'class': 'h5fan-mini-grid' }),
		svgEl('line', { x1: '10', y1: '6', x2: '250', y2: '6', 'class': 'h5fan-mini-grid' }),
		svgEl('path', { d: d, 'class': 'h5fan-mini-line' })
	];

	points.forEach(function(p) {
		children.push(svgEl('circle', {
			cx: px(p.temp).toFixed(1), cy: py(p.percent).toFixed(1),
			r: '2.6', 'class': 'h5fan-mini-dot'
		}));
	});

	return svgEl('svg', {
		viewBox: '0 0 260 42', 'class': 'h5fan-mini-curve',
		'aria-hidden': 'true', focusable: 'false'
	}, children);
}

function miniPills(points) {
	var wrap = E('div', { 'class': 'h5fan-mini-pills' });

	points.forEach(function(p) {
		wrap.appendChild(E('span', { 'class': 'h5fan-mini-pill' }, [
			'%d°C→%d%%'.format(p.temp, p.percent)
		]));
	});

	return wrap;
}

function panelTitle(titleText, iconName, rightNode) {
	return E('div', { 'class': 'h5fan-panel-head' }, [
		E('div', { 'class': 'h5fan-panel-title' }, [
			iconSvg(iconName),
			E('h3', {}, [ titleText ])
		]),
		rightNode || null
	]);
}

function buttonWithIcon(iconName, label, cls, handler) {
	var button = E('button', {
		'class': cls || 'btn', type: 'button'
	}, [ iconSvg(iconName), E('span', {}, [ label ]) ]);

	if (typeof handler === 'function')
		button.addEventListener('click', handler);

	return button;
}

/* ------------------------------------------------------------------ views */

function mountHeroFan() {
	var svg = svgEl('svg', {
		viewBox: '0 0 64 64', 'class': 'h5fan-logo-svg', 'aria-hidden': 'true', focusable: 'false'
	});

	svg.appendChild(svgEl('defs', {}, [
		svgEl('linearGradient', { id: 'h5fan-logo-grad', x1: '0', y1: '0', x2: '1', y2: '1' }, [
			svgEl('stop', { offset: '0%', 'stop-color': '#38bdf8' }),
			svgEl('stop', { offset: '100%', 'stop-color': '#10b981' })
		])
	]));
	svg.appendChild(svgEl('circle', {
		cx: '32', cy: '32', r: '29.5', fill: 'none', stroke: 'url(#h5fan-logo-grad)', 'stroke-width': '2.6'
	}));

	var rotor = svgEl('g', { 'class': 'h5fan-mini-rotor' });
	for (var i = 0; i < 6; i++) {
		rotor.appendChild(svgEl('path', {
			d: 'M0 -5.5C-9 -14 -7 -22 1.5 -22c6 0 8 6 0 16.5z',
			fill: 'url(#h5fan-logo-grad)',
			transform: 'rotate(%d)'.format(i * 60)
		}));
	}

	svg.appendChild(svgEl('g', { transform: 'translate(32 32)' }, [ rotor ]));
	svg.appendChild(svgEl('circle', { cx: '32', cy: '32', r: '6.8', 'class': 'h5fan-logo-hub' }));
	svg.appendChild(svgEl('circle', { cx: '32', cy: '32', r: '3', fill: '#0ea5e9' }));
	return svg;
}

function mountFanDiagram() {
	var CX = 180, CY = 160, RING_R = 128;
	var circumference = 2 * Math.PI * RING_R;
	var arcLength = circumference * 0.75;
	var uid = nextUid(), prefix = 'h5fan-fg-' + uid + '-';
	var targetSpeed = 0, speed = 0, angle = 0, airAngle = 0, lastFrame = 0;

	var defs = svgEl('defs', {}, [
		svgEl('linearGradient', { id: prefix + 'plate', x1: '0', y1: '0', x2: '1', y2: '1' }, [
			svgEl('stop', { offset: '0%', 'class': 'h5fan-grad-surface' }),
			svgEl('stop', { offset: '100%', 'class': 'h5fan-grad-tint' })
		]),
		svgEl('radialGradient', { id: prefix + 'tunnel', cx: '50%', cy: '45%', r: '55%' }, [
			svgEl('stop', { offset: '0%', 'class': 'h5fan-grad-tunnel-in' }),
			svgEl('stop', { offset: '100%', 'class': 'h5fan-grad-tunnel-out' })
		]),
			svgEl('linearGradient', { id: prefix + 'ring', x1: '0%', y1: '0%', x2: '100%', y2: '100%' }, [
			svgEl('stop', { offset: '0%', 'stop-color': '#38bdf8' }),
			svgEl('stop', { offset: '55%', 'stop-color': '#0ea5e9' }),
			svgEl('stop', { offset: '100%', 'stop-color': '#10b981' })
		]),
		svgEl('linearGradient', { id: prefix + 'blade', x1: '0', y1: '0', x2: '1', y2: '1' }, [
			svgEl('stop', { offset: '0%', 'stop-color': '#7dd3fc' }),
			svgEl('stop', { offset: '55%', 'stop-color': '#38bdf8' }),
			svgEl('stop', { offset: '100%', 'stop-color': '#2563eb' })
		]),
		svgEl('radialGradient', { id: prefix + 'hub', cx: '40%', cy: '35%', r: '65%' }, [
			svgEl('stop', { offset: '0%', 'class': 'h5fan-grad-hub-in' }),
			svgEl('stop', { offset: '100%', 'class': 'h5fan-grad-hub-out' })
		]),
		svgEl('g', { id: 'h5fan-blade' }, [
			svgEl('path', {
				d: 'M -5,-19 C -27,-40 -22,-84 14,-95 C 25,-98 30,-89 25,-78 C 10,-55 8,-35 16,-17 Z',
				fill: 'url(#' + prefix + 'blade)',
				stroke: '#ffffff',
				'stroke-opacity': '0.35',
				'stroke-width': '0.8',
				'stroke-linejoin': 'round'
			}),
			svgEl('path', {
				d: 'M -2,-25 C -14,-46 -9,-76 12,-88',
				fill: 'none',
				stroke: '#ffffff',
				'stroke-opacity': '0.55',
				'stroke-width': '1.6',
				'stroke-linecap': 'round'
			})
		])
	]);

	var rotor = svgEl('g', { 'class': 'h5fan-rotor' });
	var i;
	for (i = 0; i < 8; i++) {
		rotor.appendChild(svgEl('use', {
			href: '#h5fan-blade',
			'xlink:href': '#h5fan-blade',
			transform: 'rotate(%d)'.format(i * 45)
		}));
	}

	var airflow = svgEl('g', { 'class': 'h5fan-airflow' }, [
		svgEl('circle', {
			cx: '0', cy: '0', r: '98', fill: 'none', stroke: '#38bdf8',
			'stroke-width': '1.4', 'stroke-dasharray': '3 13', 'stroke-linecap': 'round'
		}),
		svgEl('path', {
			d: 'M -72,-58 A 92 92 0 0 1 46,-81 M 76,52 A 92 92 0 0 1 -38,82',
			fill: 'none', stroke: '#38bdf8', 'stroke-opacity': '0.38',
			'stroke-width': '2.2', 'stroke-linecap': 'round'
		})
	]);
	var airflowAnchor = svgEl('g', { transform: 'translate(%d %d)'.format(CX, CY) }, [ airflow ]);
	var rotorAnchor = svgEl('g', { transform: 'translate(%d %d)'.format(CX, CY) }, [ rotor ]);

	var track = svgEl('circle', {
		cx: CX, cy: CY, r: RING_R, fill: 'none', stroke: 'currentColor',
		'class': 'h5fan-progress-track', 'stroke-width': '10', 'stroke-linecap': 'round',
		'stroke-dasharray': '%s %s'.format(arcLength.toFixed(2), circumference.toFixed(2)),
		transform: 'rotate(135 %d %d)'.format(CX, CY)
	});

	var progress = svgEl('circle', {
		cx: CX, cy: CY, r: RING_R, fill: 'none', stroke: 'url(#' + prefix + 'ring)',
		'class': 'h5fan-progress-value', 'stroke-width': '10', 'stroke-linecap': 'round',
		'stroke-dasharray': '0 %s'.format(circumference.toFixed(2)),
		transform: 'rotate(135 %d %d)'.format(CX, CY)
	});

	var anchor = svgEl('circle', {
		r: '5.5', fill: '#ffffff', stroke: '#0ea5e9', 'stroke-width': '3', display: 'none'
	});

	var stator = svgEl('g', {}, [ ]);
	for (i = 0; i < 24; i++) {
		var dotPos = polarPoint(CX, CY, 109, i * 15);
		stator.appendChild(svgEl('circle', {
			cx: dotPos.x.toFixed(2), cy: dotPos.y.toFixed(2), r: i % 3 === 0 ? '1.8' : '1.2',
			'class': 'h5fan-stator-dot'
		}));
	}

	var capsuleRect = svgEl('rect', {
		x: '104', y: '298', width: '152', height: '40', rx: '20',
		'class': 'h5fan-capsule-bg'
	});
	var capsuleHalo = svgEl('circle', { cx: '124', cy: '318', r: '8', 'class': 'h5fan-dot-halo' });
	var capsuleDot = svgEl('circle', { cx: '124', cy: '318', r: '4.5', 'class': 'h5fan-dot' });
	var capsuleLabel = svgEl('text', { x: '140', y: '323', 'class': 'h5fan-capsule-label' });
	var capsuleValue = svgEl('text', { x: '190', y: '323', 'class': 'h5fan-capsule-value' });

	var svg = svgEl('svg', {
		viewBox: '0 0 360 350', 'class': 'h5fan-fan', role: 'img',
		'aria-label': xlate('h5fan:Schematic fan. The animation follows the applied controller output and is not a measured shaft speed.')
	}, [
		svgEl('title', {}, [ xlate('h5fan:Fan diagram') ]),
		svgEl('desc', {}, [ 'Schematic animation following applied output; not a measured shaft speed.' ]),
		defs,
		svgEl('circle', { cx: CX, cy: CY, r: '154', 'class': 'h5fan-fan-outer-ring' }),
		svgEl('circle', { cx: CX, cy: CY, r: '146', fill: 'url(#' + prefix + 'plate)', 'class': 'h5fan-fan-plate' }),
		svgEl('circle', { cx: CX, cy: CY, r: '116', fill: 'url(#' + prefix + 'tunnel)', 'class': 'h5fan-fan-tunnel' }),
		stator,
		track,
		progress,
		airflowAnchor,
		rotorAnchor,
		svgEl('g', { transform: 'translate(%d %d)'.format(CX, CY) }, [
			svgEl('circle', { cx: '0', cy: '0', r: '28', fill: 'url(#' + prefix + 'hub)', 'class': 'h5fan-hub' }),
			svgEl('circle', { cx: '0', cy: '0', r: '19', fill: 'none', stroke: '#38bdf8', 'stroke-opacity': '0.45', 'stroke-width': '1.5' }),
			svgEl('circle', { cx: '0', cy: '0', r: '6', fill: '#0ea5e9' })
		]),
		anchor,
		capsuleRect,
		capsuleHalo,
		capsuleDot,
		capsuleLabel,
		capsuleValue
	]);

	function applyRing(fraction) {
		var dash = (arcLength * clamp(fraction, 0, 1)).toFixed(2) + ' ' + circumference.toFixed(2);
		progress.setAttribute('stroke-dasharray', dash);
		progress.style.strokeDasharray = dash;
	}

	svg.h5update = function(status) {
		var data = status || {}, fan = data.fan || data, controller = data.controller || {};
		var health = controller.health || (fan.fault ? 'failsafe' : 'ok');
		var applied = known(fan.applied_pwm) ? fan.applied_pwm : null;
		var shown = known(fan.pwm_value) ? fan.pwm_value : (applied !== null ? applied : fan.requested_pwm);
		var percent = (shown === null || shown === undefined) ? null : percentOfPwm(shown);
		var hasOutput = percent !== null;
		var tone = 'ok', stateClass = 'is-live', label = xlate('h5fan:Running');

		if (health === 'failsafe' || fan.fault) {
			tone = 'fail'; stateClass = 'is-fault'; label = xlate('h5fan:Failsafe');
		} else if (health === 'error') {
			tone = 'fail'; stateClass = 'is-fault'; label = xlate('h5fan:Error');
		} else if (health === 'stopped') {
			tone = 'idle'; stateClass = 'is-idle'; label = xlate('h5fan:Stopped');
		} else if (fan.holding || (known(fan.down_delay_remaining_s) && fan.down_delay_remaining_s > 0)) {
			tone = 'warn'; stateClass = 'is-holding'; label = xlate('h5fan:Holding');
		} else if (fan.mode === 'manual' || (data.settings && data.settings.mode === 'manual')) {
			tone = 'info'; stateClass = 'is-manual'; label = xlate('h5fan:Manual');
		} else if (percent === 0) {
			tone = 'idle'; stateClass = 'is-stopped'; label = xlate('h5fan:Stopped');
		}

		svg.setAttribute('class', 'h5fan-fan ' + stateClass + ' tone-' + tone);
		svg.setAttribute('aria-label', xlate('h5fan:Fan output %s, %s').format(hasOutput ? String(percent) + '%' : xlate('h5fan:Unknown'), label));

		if (hasOutput) {
			applyRing(percent / 100);
			progress.setAttribute('display', 'inline');
			progress.style.opacity = '1';
			var point = polarPoint(CX, CY, RING_R, 135 + 270 * percent / 100);
			anchor.setAttribute('cx', point.x.toFixed(2));
			anchor.setAttribute('cy', point.y.toFixed(2));
			show(anchor, percent > 0);
			targetSpeed = percent === 0 ? 0 : 36 + percent * 2.6;
		} else {
			applyRing(0);
			progress.setAttribute('opacity', '0.25');
			progress.style.opacity = '0.25';
			show(anchor, false);
			targetSpeed = 0;
		}

		progress.setAttribute('opacity', hasOutput ? '1' : '0.25');

		capsuleLabel.textContent = label;
		capsuleValue.textContent = hasOutput ? String(percent) + '%' : '';
		var labelW = textWidth(label, 13), valueW = hasOutput ? textWidth(capsuleValue.textContent, 15) : 0;
		var gap = hasOutput ? 8 : 0;
		var totalText = labelW + gap + valueW;
		var pillW = Math.min(300, Math.max(136, totalText + 62));
		var startX = CX - totalText / 2;
		var dotX = startX - 15;

		capsuleRect.setAttribute('x', (CX - pillW / 2).toFixed(1));
		capsuleRect.setAttribute('width', pillW.toFixed(1));
		capsuleDot.setAttribute('cx', dotX.toFixed(1));
		capsuleHalo.setAttribute('cx', dotX.toFixed(1));
		capsuleLabel.setAttribute('x', startX.toFixed(1));
		capsuleValue.setAttribute('x', (startX + labelW + gap).toFixed(1));
	};

	function reducedMotion() {
		return typeof window !== 'undefined' && window.matchMedia &&
			window.matchMedia('(prefers-reduced-motion: reduce)').matches;
	}

	if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
		var frame = function(nowMs) {
			if (!svg.isConnected)
				return;

			var dt = lastFrame ? Math.min(0.1, (nowMs - lastFrame) / 1000) : 0;
			lastFrame = nowMs;

			if (!reducedMotion() && !(typeof document !== 'undefined' && document.hidden)) {
				speed += (targetSpeed - speed) * Math.min(1, dt * 4);
				angle = (angle + speed * dt) % 360;
				airAngle = (airAngle + speed * dt * 0.42) % 360;
				rotor.setAttribute('transform', 'rotate(' + angle.toFixed(1) + ')');
				airflow.setAttribute('transform', 'rotate(' + (-airAngle).toFixed(1) + ')');
				airflow.style.opacity = String(0.25 + Math.min(0.65, speed / 420));
			}

			window.requestAnimationFrame(frame);
		};
		window.requestAnimationFrame(frame);
	}

	return svg;
}

/*
 * Sweep gauge with 100-unit pathLength so the value arc maps 0-100% directly.
 * `label` is the already-localised title shown beside/below it.
 */

/*
 * Sweep gauge with 100-unit pathLength so the value arc maps 0-100% directly.
 * `label` is the already-localised title shown beside/below it.
 */
function mountGauge(label) {
	var uid = nextUid(), prefix = 'h5fan-gg-' + uid;
	var CX = 90, CY = 82, R = 58, startAngle = 150, endAngle = 390;
	var trackD = arcPath(CX, CY, R, startAngle, endAngle);
	var i, ticks = [];

	for (i = 0; i <= 10; i++) {
		var angle = startAngle + (endAngle - startAngle) * i / 10;
		var p1 = polarPoint(CX, CY, R + 12, angle), p2 = polarPoint(CX, CY, R + 16, angle);
		ticks.push(svgEl('line', {
			x1: p1.x.toFixed(2), y1: p1.y.toFixed(2), x2: p2.x.toFixed(2), y2: p2.y.toFixed(2),
			'class': 'h5fan-gauge-tick'
		}));
	}

	var value = svgEl('path', {
		d: trackD, 'class': 'h5fan-gauge-value is-idle', pathLength: '100',
		'stroke-dasharray': '0 100', fill: 'none'
	});
	value.style.strokeDasharray = '0 100';

	var number = svgEl('text', { x: CX, y: '90', 'text-anchor': 'middle', 'class': 'h5fan-gauge-num' }, [ '—' ]);
	var sub = svgEl('text', { x: CX, y: '112', 'text-anchor': 'middle', 'class': 'h5fan-gauge-sub' }, [ xlate('h5fan:of full speed') ]);

	var svg = svgEl('svg', {
		viewBox: '0 0 180 142', 'class': 'h5fan-gauge', role: 'img', 'aria-label': label
	}, [
		svgEl('title', {}, [ label ]),
		svgEl('defs', {}, [
			svgEl('linearGradient', { id: prefix + '-ok', x1: '0', y1: '0', x2: '1', y2: '1' }, [
				svgEl('stop', { offset: '0%', style: 'stop-color:#38bdf8' }),
				svgEl('stop', { offset: '100%', style: 'stop-color:#10b981' })
			])
		])
	]);

	svg.appendChild(svgEl('path', {
		d: trackD, 'class': 'h5fan-gauge-track', pathLength: '100', fill: 'none'
	}));
	ticks.forEach(function(tick) { svg.appendChild(tick); });
	svg.appendChild(value);
	svg.appendChild(number);
	svg.appendChild(sub);

	svg.h5update = function(percent, tone, detail) {
		var pct = (percent === null || percent === undefined || isNaN(Number(percent))) ? null : clamp(Math.round(Number(percent)), 0, 100);
		var toneClass = 'is-' + (tone || (pct === null ? 'idle' : 'ok'));
		value.setAttribute('class', 'h5fan-gauge-value ' + toneClass);
		number.setAttribute('class', 'h5fan-gauge-num ' + toneClass);
		var dash = (pct === null ? 0 : pct) + ' 100';
		value.setAttribute('stroke-dasharray', dash);
		value.style.strokeDasharray = dash;
		number.textContent = pct === null ? '—' : String(pct) + '%';
		sub.textContent = detail || (pct === null ? xlate('h5fan:No output reading') : xlate('h5fan:of full speed'));
		svg.setAttribute('aria-label', label + ': ' + number.textContent);
	};

	svg.h5update(null, 'idle');
	return svg;
}

function mountTempBar(slot) {
	var uid = nextUid(), hatchId = 'h5fan-hatch-' + uid;
	var LEFT = 12, INNER = 256;
	var band = slot.band || { watch: 70, hot: 82, critical: 90 };
	var bandMin = known(band.min) ? band.min : 20;
	var bandMax = known(band.max) ? band.max : 105;
	var span = bandMax - bandMin;

	function bandX(temp) {
		return LEFT + INNER * clamp((temp - bandMin) / span, 0, 1);
	}

	var iconGroup = appendIconShapes(
		svgEl('g', { transform: 'translate(12 7) scale(0.75)', 'class': 'h5fan-bar-icon-g' }),
		slot.icon
	);

	var nameText = svgEl('text', { x: '36', y: '21', 'class': 'h5fan-bar-name' }, [ xlate(slot.title) ]);
	var valueText = svgEl('text', { x: '268', y: '21', 'text-anchor': 'end', 'class': 'h5fan-bar-value is-ok' }, [ '—' ]);
	var track = svgEl('rect', { x: LEFT, y: '32', width: INNER, height: '10', rx: '5', 'class': 'h5fan-bar-track' });
	var fill = svgEl('rect', { x: LEFT, y: '32', width: '0', height: '10', rx: '5', 'class': 'h5fan-bar-fill is-ok' });
	fill.style.width = '0px';
	var hatched = svgEl('rect', {
		x: LEFT, y: '32', width: INNER, height: '10', rx: '5',
		fill: 'url(#' + hatchId + ')', display: 'none', 'class': 'h5fan-bar-hatched'
	});

	var ticks = ['watch', 'hot', 'critical'].map(function(key) {
		var x = bandX(band[key]).toFixed(2);
		return svgEl('g', { 'class': 'h5fan-bar-tickgroup' }, [
			svgEl('line', { x1: x, y1: '29', x2: x, y2: '45', 'class': 'h5fan-bar-tick' }),
			svgEl('text', { x: x, y: '58', 'text-anchor': 'middle', 'class': 'h5fan-bar-ticklabel' }, [ String(band[key]) ])
		]);
	});

	var noteText = svgEl('text', { x: String(LEFT), y: '81', 'class': 'h5fan-bar-note' }, [ '' ]);
	var ageText = svgEl('text', { x: '268', y: '81', 'text-anchor': 'end', 'class': 'h5fan-bar-age' }, [ '' ]);
	var tip = svgEl('title', {}, [ xlate(slot.title) ]);

	var svg = svgEl('svg', {
		viewBox: '0 0 280 90', 'class': 'h5fan-bar', role: 'img', 'aria-label': xlate(slot.title)
	}, [
		svgEl('defs', {}, [
			svgEl('pattern', {
				id: hatchId, patternUnits: 'userSpaceOnUse', width: '6', height: '6', patternTransform: 'rotate(45)'
			}, [ svgEl('line', { x1: '0', y1: '0', x2: '0', y2: '6', stroke: 'currentColor', 'stroke-opacity': '0.32', 'stroke-width': '2' }) ])
		]),
		tip,
		iconGroup,
		nameText,
		valueText,
		track,
		fill,
		hatched
	]);

	ticks.forEach(function(group) { svg.appendChild(group); });
	svg.appendChild(noteText);
	svg.appendChild(ageText);

	svg.h5update = function(reading) {
		var state = reading || {};
		var has = (state.status === 'ok' || state.status === 'valid' || state.valid === true) && known(state.value_c);
		var val = has ? Number(state.value_c) : null;
		var tone = has ? sensorBandTone(val, band) : 'muted';
		var status = state.status || 'missing';
		var width = has ? (INNER * clamp((val - bandMin) / span, 0, 1)) : 0;
		var statusText = xlate(stateName(status));

		valueText.textContent = has ? formatTemp(val) : (status === 'missing' ? xlate('h5fan:No data') : (status === 'stale' ? xlate('h5fan:Stale') : xlate('h5fan:Unknown')));
		valueText.setAttribute('class', 'h5fan-bar-value is-' + tone);

		fill.setAttribute('width', has ? width.toFixed(2) : '0');
		fill.style.width = (has ? width.toFixed(2) : '0') + 'px';
		fill.setAttribute('class', 'h5fan-bar-fill is-' + (has ? tone : 'idle'));
		hatched.setAttribute('display', has ? 'none' : 'inline');

		iconGroup.setAttribute('class', 'h5fan-bar-icon-g is-' + tone);

		var sourceLabel = readingSourceText(state);
		var moduleNoData = !has && slot.id === 'module' && status === 'missing';
		var leftNote = has ? (sourceLabel || xlate('h5fan:live sample')) : statusText;
		if (moduleNoData)
			leftNote = xlate('h5fan:No data') + ' · mt5700d / QModem';
		else if (!has && state.error)
			leftNote = statusText + ' · ' + state.error;
		else if (!has && sourceLabel)
			leftNote = statusText + ' · ' + sourceLabel;

		noteText.textContent = fitText(leftNote, 158, 10.5);
		ageText.textContent = moduleNoData ? '90 s' : fitText(known(state.age_s) ? formatAge(state.age_s) : statusText, 96, 10.5);
		tip.textContent = [ xlate(slot.title), leftNote, (!has && state.error && moduleNoData) ? state.error : '', known(state.age_s) ? formatAge(state.age_s) : '' ]
			.filter(function(part) { return !!part; }).join(' · ');
		svg.setAttribute('aria-label', tip.textContent);
	};

	return svg;
}

function sensorBandTone(value, band) {
	if (value >= band.critical)
		return 'critical';
	if (value >= band.hot)
		return 'hot';
	if (value >= band.watch)
		return 'watch';
	return 'ok';
}

function readingSourceText(state) {
	var source = state.source || '';
	if (!source)
		return '';

	var map = {
		'thermal': xlate('h5fan:live sample'),
		'hwmon': xlate('h5fan:live sample'),
		'qca-wifi': xlate('h5fan:live sample'),
		'ath10k': xlate('h5fan:live sample'),
		'ath11k': xlate('h5fan:live sample'),
		'ath12k': xlate('h5fan:live sample'),
		'iwinfo': xlate('h5fan:live sample'),
		'modem-cache': xlate('h5fan:cached snapshot') + ' · mt5700',
		'qmodem-cache': 'QModem cache',
		'legacy-cache': 'QModem cache'
	};

	if (map[source])
		return map[source];

	return source.replace(/^hwmon:/, '').replace(/^thermal:/, '');
}

/*
 * Responsive SVG curve chart. Wide viewBox on desktop and a compact, taller
 * viewBox on phones so labels stay legible instead of shrinking to 4px text.
 * Hovering/touching the plot inspects any temperature with a crosshair.
 */
function mountCurveChart() {
	var WIDE = { mode: 'wide', w: 920, h: 506, left: 62, right: 886, top: 62, bottom: 380, fontTick: 12, fontNode: 11.5 };
	var NARROW = { mode: 'narrow', w: 420, h: 478, left: 42, right: 404, top: 58, bottom: 336, fontTick: 11.5, fontNode: 10.5 };
	var cfg = Object.assign({}, WIDE), lastData = null, lastPoints = [];
	var svg = svgEl('svg', {
		viewBox: '0 0 ' + cfg.w + ' ' + cfg.h, 'class': 'h5fan-chart', role: 'img',
		'aria-label': xlate('h5fan:Temperature to fan output curve')
	});
	var defs = svgEl('defs', {}, [
		svgEl('linearGradient', { id: 'h5fan-curve-grad', x1: '0', y1: '0', x2: '1', y2: '0' }, [
			svgEl('stop', { offset: '0%', 'stop-color': '#10b981' }),
			svgEl('stop', { offset: '60%', 'stop-color': '#0ea5e9' }),
			svgEl('stop', { offset: '100%', 'stop-color': '#2563eb' })
		]),
		svgEl('linearGradient', { id: 'h5fan-area-grad', x1: '0', y1: '0', x2: '0', y2: '1' }, [
			svgEl('stop', { offset: '0%', 'stop-color': '#10b981', 'stop-opacity': '0.24' }),
			svgEl('stop', { offset: '100%', 'stop-color': '#10b981', 'stop-opacity': '0.02' })
		])
	]);
	svg.appendChild(defs);

	var scene = svgEl('g', { 'class': 'h5fan-chart-scene' });
	svg.appendChild(scene);

	var refs = {};
	var hoverGroup = null, hoverLine = null, hoverDot = null, hoverBox = null, hoverText = null, hoverActive = false;
	var dragIndex = null;

	function currentMode() {
		var width = (svg.parentNode && svg.parentNode.clientWidth) || (typeof window !== 'undefined' ? window.innerWidth : 0) || 920;
		return width < 560 ? 'narrow' : 'wide';
	}

	function xFor(temp) {
		return cfg.left + (clamp(temp, 20, 110) - 20) / 90 * (cfg.right - cfg.left);
	}

	function yFor(value) {
		return cfg.bottom - clamp(value, 0, 100) / 100 * (cfg.bottom - cfg.top);
	}

	function makePill(x, y, width, height, labelText, tone) {
		var group = svgEl('g', { 'class': 'h5fan-pill-g' });
		group.appendChild(svgEl('rect', {
			x: x.toFixed(1), y: y.toFixed(1), width: width.toFixed(1), height: String(height),
			rx: (height / 2).toFixed(1), 'class': 'h5fan-pill-box'
		}));
		group.appendChild(svgEl('text', {
			x: (x + width / 2).toFixed(1), y: (y + height * 0.69).toFixed(1),
			'text-anchor': 'middle', 'class': 'h5fan-pill-text is-' + tone,
			'font-size': String(cfg.fontNode)
		}, [ labelText ]));
		return group;
	}

	function onPoint(clientX) {
		if (typeof clientX !== 'number' || !svg.getBoundingClientRect || !lastData)
			return;
		var rect = svg.getBoundingClientRect();
		if (!rect.width)
			return;
		var svgX = (clientX - rect.left) / rect.width * cfg.w;
		var temp = Math.round(20 + (svgX - cfg.left) / (cfg.right - cfg.left) * 90);
		if (temp < 20 || temp > 110)
			return;

		var at = curvePercentAt(lastPoints, temp);
		if (at === null) {
			show(hoverGroup, false);
			hoverActive = false;
			return;
		}
		var x = xFor(temp), y = yFor(at);
		var text = '%d °C · %d%%'.format(temp, at);
		var w = textWidth(text, cfg.fontNode) + 24;
		var bx = clamp(x - w / 2, cfg.left, cfg.right - w);
		var by = Math.max(cfg.top + 2, y - 42);
		hoverLine.setAttribute('x1', x.toFixed(1));
		hoverLine.setAttribute('x2', x.toFixed(1));
		hoverDot.setAttribute('cx', x.toFixed(1));
		hoverDot.setAttribute('cy', y.toFixed(1));
		hoverBox.setAttribute('x', bx.toFixed(1));
		hoverBox.setAttribute('y', by.toFixed(1));
		hoverBox.setAttribute('width', w.toFixed(1));
		hoverText.setAttribute('x', (bx + w / 2).toFixed(1));
		hoverText.setAttribute('y', (by + 17.5).toFixed(1));
		hoverText.textContent = text;
		show(hoverGroup, true);
		hoverActive = true;
		show(refs.tooltip, false);
	}

	function onLeave() {
		hoverActive = false;
		if (hoverGroup)
			show(hoverGroup, false);
		if (lastData && refs.tooltip)
			paintScene(lastData);
	}

	function pointFromClient(clientX, clientY) {
		if (typeof clientX !== 'number' || !svg.getBoundingClientRect || typeof clientY !== 'number')
			return null;
		var rect = svg.getBoundingClientRect();
		if (!rect || !rect.width)
			return null;
		var h = rect.height || (rect.width * cfg.h / cfg.w);
		var sx = (clientX - rect.left) / rect.width * cfg.w;
		var sy = (clientY - (rect.top || 0)) / (h || 1) * cfg.h;
		return {
			temp: clamp(Math.round(20 + (sx - cfg.left) / (cfg.right - cfg.left) * 90), 20, 110),
			percent: clamp(Math.round((cfg.bottom - sy) / (cfg.bottom - cfg.top) * 100), 0, 100)
		};
	}

	function buildScene() {
		clear(scene);
		refs = {};
		svg.setAttribute('viewBox', '0 0 ' + cfg.w + ' ' + cfg.h);

		var grid = svgEl('g', { 'class': 'h5fan-grid' });
		[0, 25, 50, 75, 100].forEach(function(value) {
			var y = yFor(value).toFixed(1);
			grid.appendChild(svgEl('line', { x1: String(cfg.left), y1: y, x2: String(cfg.right), y2: y, 'class': 'h5fan-grid-line' }));
			grid.appendChild(svgEl('text', {
				x: String(cfg.left - 9), y: (yFor(value) + 4).toFixed(1), 'text-anchor': 'end',
				'class': 'h5fan-tick-text', 'font-size': String(cfg.fontTick)
			}, [ value + '%' ]));
		});
		[20, 35, 50, 65, 80, 95, 110].forEach(function(temp) {
			grid.appendChild(svgEl('text', {
				x: xFor(temp).toFixed(1), y: String(cfg.bottom + 21), 'text-anchor': 'middle',
				'class': 'h5fan-tick-text', 'font-size': String(cfg.fontTick)
			}, [ temp + '°' ]));
		});
		grid.appendChild(svgEl('line', { x1: String(cfg.left), y1: String(cfg.top), x2: String(cfg.left), y2: String(cfg.bottom), 'class': 'h5fan-axis-line' }));
		grid.appendChild(svgEl('line', { x1: String(cfg.left), y1: String(cfg.bottom), x2: String(cfg.right), y2: String(cfg.bottom), 'class': 'h5fan-axis-line' }));
		grid.appendChild(svgEl('text', {
			x: String(cfg.left), y: String(cfg.bottom + 41), 'class': 'h5fan-axis-label', 'font-size': String(cfg.fontTick)
		}, [ xlate('h5fan:Temperature (°C)') ]));
		scene.appendChild(grid);

		refs.area = svgEl('path', { fill: 'url(#h5fan-area-grad)' });
		refs.floor = svgEl('line', { 'class': 'h5fan-floor-line' });
		refs.target = svgEl('line', { 'class': 'h5fan-target-line' });
		refs.curve = svgEl('path', {
			'class': 'h5fan-curve-line', fill: 'none', stroke: 'url(#h5fan-curve-grad)',
			'stroke-width': '3.5', 'stroke-linecap': 'round', 'stroke-linejoin': 'round'
		});
		refs.cursor = svgEl('line', { 'class': 'h5fan-cursor-line' });
		refs.marker = svgEl('circle', { r: '10', 'class': 'h5fan-marker-ring' });
		refs.markerCore = svgEl('circle', { r: '4.5', 'class': 'h5fan-marker-core' });
		refs.nodes = svgEl('g', { 'class': 'h5fan-curve-nodes' });
		refs.floorLabel = svgEl('g');
		refs.targetLabel = svgEl('g');

		[refs.area, refs.floor, refs.target, refs.cursor, refs.curve, refs.nodes, refs.marker, refs.markerCore, refs.floorLabel, refs.targetLabel].forEach(function(node) {
			scene.appendChild(node);
		});

		refs.tooltip = svgEl('g');
		refs.tooltipBox = svgEl('rect', { height: '28', rx: '14', 'class': 'h5fan-tooltip-box' });
		refs.tooltipText = svgEl('text', { y: String(cfg.top - 20.5), 'text-anchor': 'middle', 'class': 'h5fan-tooltip-text' });
		refs.tooltip.appendChild(refs.tooltipBox);
		refs.tooltip.appendChild(refs.tooltipText);
		scene.appendChild(refs.tooltip);

		refs.message = svgEl('text', {
			x: ((cfg.left + cfg.right) / 2).toFixed(1), y: ((cfg.top + cfg.bottom) / 2).toFixed(1),
			'text-anchor': 'middle', 'class': 'h5fan-chart-msg', 'font-size': '12.5'
		});
		scene.appendChild(refs.message);

		/* Compact legend with exact-width pills packed into rows that fit. */
		var legendItems = [
			{ label: xlate('h5fan:Control curve'), tone: 'green' },
			{ label: xlate('h5fan:Kernel floor'), tone: 'red' },
			{ label: xlate('h5fan:Target output'), tone: 'blue' },
			{ label: xlate('h5fan:Control temperature'), tone: 'accent' }
		];
		var legendX = cfg.left, legendY = cfg.bottom + 52, pillH = 22;
		legendItems.forEach(function(item) {
			var text = fitText(item.label, cfg.mode === 'narrow' ? 180 : 230, cfg.fontNode);
			var w = textWidth(text, cfg.fontNode) + 36;
			if (legendX + w > cfg.right + 4) {
				legendX = cfg.left;
				legendY += pillH + 7;
			}
			var g = svgEl('g', { transform: 'translate(' + legendX.toFixed(1) + ' ' + legendY.toFixed(1) + ')' });
			g.appendChild(svgEl('rect', { width: w.toFixed(1), height: String(pillH), rx: '11', 'class': 'h5fan-legend-pill' }));
			g.appendChild(svgEl('line', { x1: '9', y1: String(pillH / 2), x2: '22', y2: String(pillH / 2), 'class': 'h5fan-legend-swatch is-' + item.tone }));
			g.appendChild(svgEl('text', {
				x: '27', y: (pillH * 0.69).toFixed(1), 'font-size': String(cfg.fontNode), 'class': 'h5fan-legend-label'
			}, [ text ]));
			scene.appendChild(g);
			legendX += w + 7;
		});

		var legendBottom = legendY + pillH + 8;
		if (cfg.h < legendBottom) {
			cfg.h = legendBottom;
			svg.setAttribute('viewBox', '0 0 ' + cfg.w + ' ' + cfg.h);
		}

		hoverLine = svgEl('line', { y1: String(cfg.top), y2: String(cfg.bottom), 'class': 'h5fan-hover-line' });
		hoverDot = svgEl('circle', { r: '5.5', 'class': 'h5fan-hover-dot' });
		hoverBox = svgEl('rect', { height: '26', rx: '13', 'class': 'h5fan-hover-box' });
		hoverText = svgEl('text', { y: '17.5', 'text-anchor': 'middle', 'class': 'h5fan-hover-text', 'font-size': String(cfg.fontNode) });
		hoverGroup = svgEl('g', { 'class': 'h5fan-hover-g', display: 'none' }, [ hoverLine, hoverBox, hoverText, hoverDot ]);
		scene.appendChild(hoverGroup);

		var hit = svgEl('rect', {
			x: String(cfg.left), y: String(cfg.top), width: String(cfg.right - cfg.left), height: String(cfg.bottom - cfg.top),
			fill: 'transparent', 'pointer-events': 'all', 'class': 'h5fan-hitarea'
		});
		hit.addEventListener('pointermove', function(ev) { onPoint(ev.clientX); });
		hit.addEventListener('pointerleave', onLeave);
		hit.addEventListener('touchstart', function(ev) {
			if (ev.touches && ev.touches.length)
				onPoint(ev.touches[0].clientX);
		}, { passive: true });
		hit.addEventListener('touchmove', function(ev) {
			if (ev.touches && ev.touches.length)
				onPoint(ev.touches[0].clientX);
		}, { passive: true });
		hit.addEventListener('touchend', onLeave, { passive: true });
		hit.addEventListener('dblclick', function(ev) {
			var p = pointFromClient(ev && ev.clientX, ev && ev.clientY);
			if (p && svg.h5onAddPoint)
				svg.h5onAddPoint(p.temp, p.percent);
		});
		scene.appendChild(hit);

		/* Interactive node handles live above the crosshair hit rect so they stay draggable. */
		refs.handles = svgEl('g', { 'class': 'h5fan-curve-handles' });
		scene.appendChild(refs.handles);

		hoverActive = false;
	}

	function paintScene(data) {
		var state = data || {};
		var points = Array.isArray(state.points) ? state.points : parseCurve(state.spec || '').points;
		lastPoints = points;
		var hasCurve = !state.error && points.length >= 2;
		var floor = known(state.floorPercent) ? clamp(Number(state.floorPercent), 0, 100) : null;
		var target = known(state.targetPercent) ? clamp(Number(state.targetPercent), 0, 100) : null;

		refs.message.textContent = state.error || (points.length < 2 ? xlate('h5fan:No curve points') : '');
		show(refs.message, !hasCurve);
		refs.curve.setAttribute('opacity', hasCurve ? '1' : '0.25');
		refs.area.setAttribute('opacity', hasCurve ? '1' : '0');

		clear(refs.nodes);
		if (refs.handles) clear(refs.handles);

		if (hasCurve) {
			var path = '', i;
			for (i = 20; i <= 110; i++)
				path += '%s%s %s'.format(i === 20 ? 'M' : 'L', xFor(i).toFixed(2), yFor(curvePercentAt(points, i)).toFixed(2));

			refs.curve.setAttribute('d', path);
			refs.area.setAttribute('d', '%s L%s %s L%s %s Z'.format(
				path, cfg.right.toFixed(1), cfg.bottom.toFixed(1), cfg.left.toFixed(1), cfg.bottom.toFixed(1)));


		} else {
			refs.curve.setAttribute('d', '');
			refs.area.setAttribute('d', '');
		}

		if (floor !== null && floor > 0) {
			refs.floor.setAttribute('x1', String(cfg.left));
			refs.floor.setAttribute('x2', String(cfg.right));
			refs.floor.setAttribute('y1', yFor(floor).toFixed(1));
			refs.floor.setAttribute('y2', yFor(floor).toFixed(1));
			show(refs.floor, true);
		} else {
			show(refs.floor, false);
		}

		if (target !== null) {
			refs.target.setAttribute('x1', String(cfg.left));
			refs.target.setAttribute('x2', String(cfg.right));
			refs.target.setAttribute('y1', yFor(target).toFixed(1));
			refs.target.setAttribute('y2', yFor(target).toFixed(1));
			show(refs.target, true);
		} else {
			show(refs.target, false);
		}

		clear(refs.floorLabel);
		clear(refs.targetLabel);

		var targetBox = null, floorBox = null;
		if (target !== null && hasCurve) {
			var targetText = xlate('h5fan:Target %d%%').format(Math.round(target));
			var tw = textWidth(targetText, cfg.fontNode) + 18;
			var tx = cfg.right - tw - 6;
			var ty = clamp(yFor(target) - 25, cfg.top + 2, cfg.bottom - 22);
			targetBox = { x: tx, y: ty, w: tw, h: 20 };
			refs.targetLabel.appendChild(makePill(tx, ty, tw, 20, targetText, 'target'));
			show(refs.targetLabel, true);
		} else {
			show(refs.targetLabel, false);
		}

		if (floor !== null && floor > 0 && hasCurve) {
			var floorText = xlate('h5fan:Floor %d%%').format(Math.round(floor));
			var fw = textWidth(floorText, cfg.fontNode) + 18;
			var fx = cfg.left + 6;
			var fy = clamp(yFor(floor) + 6, cfg.top + 2, cfg.bottom - 22);
			if (targetBox && fx < targetBox.x + targetBox.w + 4 && fy < targetBox.y + targetBox.h + 4 && fy + 20 > targetBox.y - 4)
				fy = targetBox.y + targetBox.h + 5 <= cfg.bottom - 20 ? targetBox.y + targetBox.h + 5 : Math.max(cfg.top + 2, targetBox.y - 24);
			floorBox = { x: fx, y: fy, w: fw, h: 20 };
			refs.floorLabel.appendChild(makePill(fx, fy, fw, 20, floorText, 'floor'));
			show(refs.floorLabel, true);
		} else {
			show(refs.floorLabel, false);
		}

		if (state.control && known(state.control.temp_c) && hasCurve) {
			var rawTemp = Number(state.control.temp_c);
			var clampedTemp = clamp(rawTemp, 20, 110);
			var at = curvePercentAt(points, rawTemp);
			var mx = xFor(clampedTemp), my = yFor(at);
			refs.cursor.setAttribute('x1', mx.toFixed(1));
			refs.cursor.setAttribute('x2', mx.toFixed(1));
			refs.cursor.setAttribute('y1', String(cfg.top));
			refs.cursor.setAttribute('y2', String(cfg.bottom));
			refs.marker.setAttribute('cx', mx.toFixed(1));
			refs.marker.setAttribute('cy', my.toFixed(1));
			refs.markerCore.setAttribute('cx', mx.toFixed(1));
			refs.markerCore.setAttribute('cy', my.toFixed(1));
			show(refs.cursor, true);
			show(refs.marker, true);
			show(refs.markerCore, true);

			var tipText = '%d °C · %d%%'.format(Math.round(rawTemp), Math.round(at));
			var tipW = Math.max(108, textWidth(tipText, 12.5) + 26);
			var tipX = clamp(mx - tipW / 2, cfg.left, cfg.right - tipW);
			refs.tooltipBox.setAttribute('x', tipX.toFixed(1));
			refs.tooltipBox.setAttribute('y', String(cfg.top - 36));
			refs.tooltipBox.setAttribute('width', tipW.toFixed(1));
			refs.tooltipText.setAttribute('x', (tipX + tipW / 2).toFixed(1));
			refs.tooltipText.textContent = tipText;
			show(refs.tooltip, !hoverActive);
		} else {
			show(refs.cursor, false);
			show(refs.marker, false);
			show(refs.markerCore, false);
			show(refs.tooltip, false);
		}

		function drawNodeHandles() {
			if (!hasCurve || !refs.handles)
				return;

			points.forEach(function(point, nodeIndex) {
				var x = xFor(point.temp), y = yFor(point.percent);
				var ring = svgEl('circle', {
					cx: x.toFixed(1), cy: y.toFixed(1), r: cfg.mode === 'narrow' ? '9' : '7.5',
					'class': 'h5fan-handle-ring'
				});
				var pad = svgEl('circle', {
					cx: x.toFixed(1), cy: y.toFixed(1), r: cfg.mode === 'narrow' ? '24' : '16',
					'class': 'h5fan-node-handle-hit', 'data-node-index': String(nodeIndex)
				});
				var group = svgEl('g', {
					'class': 'h5fan-handle-g', 'data-node-index': String(nodeIndex),
					'aria-label': '%d °C · %d%%'.format(point.temp, point.percent)
				}, [ ring, pad ]);

				group.addEventListener('pointerdown', function(ev) {
					if (ev && ev.button !== undefined && ev.button !== 0)
						return;
					if (ev && ev.preventDefault) ev.preventDefault();
					if (ev && ev.stopPropagation) ev.stopPropagation();
					dragIndex = nodeIndex;
					if (svg.setPointerCapture && ev && ev.pointerId !== undefined) {
						try { svg.setPointerCapture(ev.pointerId); } catch (ignore) {}
					}
					if (svg.h5onNodeFocus)
						svg.h5onNodeFocus(nodeIndex);
				});
				refs.handles.appendChild(group);
			});
		}

		function drawNodeLabels() {
			if (!hasCurve) return;
			var placedBoxes = [];
			if (targetBox) placedBoxes.push(targetBox);
			if (floorBox) placedBoxes.push(floorBox);
			var staticBoxCount = placedBoxes.length;

			points.forEach(function(point) {
				var x = xFor(point.temp), y = yFor(point.percent);
				var text = '%d°:%d%%'.format(point.temp, point.percent);
				var w = textWidth(text, cfg.fontNode) + 14;
				var boxH = 20;
				var offsets = [
					{ above: true, dy: -30 },
					{ above: false, dy: 12 },
					{ above: true, dy: -54 },
					{ above: false, dy: 36 }
				];
				var shifts = [0, 22, -22, 44, -44];
				var best = null, bestCost = Infinity;

				offsets.forEach(function(cand) {
					shifts.forEach(function(dx) {
						var bx = clamp(x - w / 2 + dx, cfg.left, cfg.right - w);
						var by = clamp(y + cand.dy, cfg.top + 2, cfg.bottom - boxH - 2);
						var cost = Math.abs(dx) * 0.4 + Math.abs(cand.dy + 30) * 0.05;
						placedBoxes.forEach(function(b, bi) {
							var ox = Math.min(bx + w, b.x + b.w) - Math.max(bx, b.x);
							var oy = Math.min(by + boxH, b.y + (b.h || boxH)) - Math.max(by, b.y);
							if (ox > -4 && oy > -4) {
								var a = (ox + 4) * (oy + 4);
								cost += (bi < staticBoxCount ? a * 1000 + 10000 : a);
							}
						});
						if (cost < bestCost) {
							bestCost = cost;
							best = { x: bx, y: by, w: w, h: boxH, above: cand.above };
						}
					});
				});

				placedBoxes.push(best);
				var lineTop = best.y + boxH <= y ? best.y + boxH : best.y;
				refs.nodes.appendChild(svgEl('g', {}, [
					svgEl('line', {
						x1: x.toFixed(1), y1: lineTop.toFixed(1),
						x2: x.toFixed(1), y2: y.toFixed(1), 'class': 'h5fan-node-leader'
					}),
					svgEl('rect', { x: best.x.toFixed(1), y: best.y.toFixed(1), width: best.w.toFixed(1), height: String(boxH), rx: '10', 'class': 'h5fan-node-pill' }),
					svgEl('text', {
						x: (best.x + best.w / 2).toFixed(1), y: (best.y + 14.2).toFixed(1), 'text-anchor': 'middle',
						'class': 'h5fan-node-label', 'font-size': String(cfg.fontNode)
					}, [ text ]),
					svgEl('circle', { cx: x.toFixed(1), cy: y.toFixed(1), r: '5.2', 'class': 'h5fan-point-dot' })
				]));
			});

		}

		drawNodeLabels();
		drawNodeHandles();
	}

	svg.h5update = function(data) {
		lastData = data || {};
		var mode = currentMode();
		if (mode !== cfg.mode) {
			cfg = Object.assign({}, mode === 'narrow' ? NARROW : WIDE);
			buildScene();
		}
		paintScene(lastData);
	};

	svg.addEventListener('pointermove', function(ev) {
		if (dragIndex === null)
			return;
		if (ev && ev.preventDefault) ev.preventDefault();
		var p = pointFromClient(ev && ev.clientX, ev && ev.clientY);
		if (p && svg.h5onNodeDrag)
			svg.h5onNodeDrag(dragIndex, p.temp, p.percent);
	});
	['pointerup', 'pointercancel'].forEach(function(type) {
		svg.addEventListener(type, function() { dragIndex = null; });
	});

	if (typeof window !== 'undefined' && window.addEventListener) {
		window.addEventListener('resize', function() {
			var mode = currentMode();
			if (mode !== cfg.mode) {
				cfg = Object.assign({}, mode === 'narrow' ? NARROW : WIDE);
				buildScene();
				if (lastData)
					paintScene(lastData);
			}
		});
	}

	buildScene();
	return svg;
}

/* Compact live PWM bar with requested / target / applied markers. */
function mountPwmStrip() {
	var LEFT = 14, WIDTH = 492;
	var appliedBar = svgEl('rect', { x: LEFT, y: '23', width: '0', height: '18', rx: '6', 'class': 'h5fan-strip-fill' });
	var targetLine = svgEl('line', { y1: '16', y2: '47', 'class': 'h5fan-strip-target' });
	var requestedLine = svgEl('line', { y1: '19', y2: '44', 'class': 'h5fan-strip-requested' });
	var floorLine = svgEl('line', { y1: '13', y2: '51', 'class': 'h5fan-strip-floor' });
	var valueText = svgEl('text', { x: '506', y: '15', 'text-anchor': 'end', 'class': 'h5fan-strip-value' }, [ '—' ]);

	function markerX(pct) { return LEFT + WIDTH * clamp(pct, 0, 100) / 100; }

	var svg = svgEl('svg', { viewBox: '0 0 520 66', 'class': 'h5fan-pwmstrip', role: 'img' }, [
		svgEl('text', { x: String(LEFT), y: '14', 'class': 'h5fan-strip-label' }, [ xlate('h5fan:Requested · Target · Applied · Floor') ]),
		svgEl('text', { x: String(LEFT), y: '61', 'class': 'h5fan-strip-label' }, [ '0%' ]),
		svgEl('text', { x: String(LEFT + WIDTH), y: '61', 'text-anchor': 'end', 'class': 'h5fan-strip-label' }, [ '100%' ]),
		svgEl('rect', { x: String(LEFT), y: '23', width: String(WIDTH), height: '18', rx: '6', 'class': 'h5fan-bar-track' }),
		appliedBar,
		floorLine,
		requestedLine,
		targetLine,
		valueText
	]);

		svg.h5update = function(live) {
		var state = live || {};
		var applied = num(state.applied_pwm), target = num(state.target_pwm), requested = num(state.requested_pwm), floor = num(state.floor_pwm);
		if (applied !== null) {
			var pct = percentOfPwm(applied), w = WIDTH * pct / 100;
			appliedBar.setAttribute('width', w.toFixed(1));
			appliedBar.style.width = w.toFixed(1) + 'px';
			valueText.textContent = pct + '%';
		} else {
			appliedBar.setAttribute('width', '0');
			appliedBar.style.width = '0px';
			valueText.textContent = '—';
		}
		show(targetLine, target !== null);
		if (target !== null) {
			targetLine.setAttribute('x1', markerX(percentOfPwm(target)).toFixed(1));
			targetLine.setAttribute('x2', markerX(percentOfPwm(target)).toFixed(1));
		}
		show(requestedLine, requested !== null);
		if (requested !== null) {
			requestedLine.setAttribute('x1', markerX(percentOfPwm(requested)).toFixed(1));
			requestedLine.setAttribute('x2', markerX(percentOfPwm(requested)).toFixed(1));
		}
		show(floorLine, floor !== null);
		if (floor !== null) {
			floorLine.setAttribute('x1', markerX(percentOfPwm(floor)).toFixed(1));
			floorLine.setAttribute('x2', markerX(percentOfPwm(floor)).toFixed(1));
		}
	};

	svg.h5update(null);
	return svg;
}

/* Thermal trip-point scale from firmware against live CPU and control temps. */
function mountTripScale() {
	var LEFT = 20, WIDTH = 520, TMIN = 20, TMAX = 120;
	function pos(temp) { return LEFT + WIDTH * clamp((temp - TMIN) / (TMAX - TMIN), 0, 1); }

	var tripsLayer = svgEl('g', {});
	var cpuLine = svgEl('line', { y1: '22', y2: '44', 'class': 'h5fan-trip-cpu-line' });
	var cpuDot = svgEl('circle', { cy: '36', r: '5', 'class': 'h5fan-trip-cpu-dot' });
	var cpuText = svgEl('text', { y: '14', 'text-anchor': 'middle', 'class': 'h5fan-trip-cpu-text' }, [ 'CPU' ]);
	var cpuMarker = svgEl('g', { display: 'none' }, [ cpuLine, cpuDot, cpuText ]);

	var ctrlLine = svgEl('line', { y1: '44', y2: '54', 'class': 'h5fan-trip-ctrl-line' });
	var ctrlDot = svgEl('circle', { cy: '36', r: '4.5', 'class': 'h5fan-trip-ctrl-dot' });
	var ctrlMarker = svgEl('g', { display: 'none' }, [ ctrlLine, ctrlDot ]);

	var svg = svgEl('svg', { viewBox: '0 0 560 112', 'class': 'h5fan-tripscale', role: 'img' }, [
		svgEl('defs', {}, [
			svgEl('linearGradient', { id: 'h5fan-trip-grad', x1: '0', y1: '0', x2: '1', y2: '0' }, [
				svgEl('stop', { offset: '0%', 'stop-color': '#38bdf8' }),
				svgEl('stop', { offset: '55%', 'stop-color': '#10b981' }),
				svgEl('stop', { offset: '80%', 'stop-color': '#f59e0b' }),
				svgEl('stop', { offset: '100%', 'stop-color': '#ef4444' })
			])
		]),
		svgEl('rect', { x: String(LEFT), y: '29', width: String(WIDTH), height: '14', rx: '7', fill: 'url(#h5fan-trip-grad)', opacity: '0.82' }),
		tripsLayer,
		cpuMarker,
		ctrlMarker,
		svgEl('text', { x: String(LEFT), y: '107', 'class': 'h5fan-strip-label' }, [ TMIN + '°C' ]),
		svgEl('text', { x: String(LEFT + WIDTH), y: '107', 'text-anchor': 'end', 'class': 'h5fan-strip-label' }, [ TMAX + '°C' ])
	]);

	svg.h5update = function(protections, cpuTemp, controlTemp) {
		var state = protections || {};
		clear(tripsLayer);
		var trips = Array.isArray(state.trips) ? state.trips : [];
		var boxes = [];

		trips.forEach(function(trip) {
			if (!known(trip.temp_c))
				return;
			var temp = Number(trip.temp_c), x = pos(temp);
			var label = fitText((trip.name || xlate('h5fan:Trip')) + ' ' + Math.round(temp) + '°', 96, 10);
			var w = textWidth(label, 10) + 12;
			var tx = clamp(x - w / 2, LEFT, LEFT + WIDTH - w);
			var by = 66;

			for (var attempt = 0; attempt < 3; attempt++) {
				var hit = boxes.some(function(b) { return tx < b.x + b.w + 4 && tx + w + 4 > b.x && by === b.y; });
				if (!hit)
					break;
				by = by === 66 ? 84 : (by === 84 ? 48 : 66);
			}
			boxes.push({ x: tx, y: by, w: w });
			if (by < 60) {
				tripsLayer.appendChild(svgEl('line', { x1: x.toFixed(1), y1: String(by + 16), x2: x.toFixed(1), y2: '29', 'class': 'h5fan-trip-tick' }));
			} else {
				tripsLayer.appendChild(svgEl('line', { x1: x.toFixed(1), y1: '43', x2: x.toFixed(1), y2: String(by), 'class': 'h5fan-trip-tick' }));
			}
			tripsLayer.appendChild(svgEl('rect', { x: tx.toFixed(1), y: String(by), width: w.toFixed(1), height: '16', rx: '8', 'class': 'h5fan-node-pill' }));
			tripsLayer.appendChild(svgEl('text', {
				x: (tx + w / 2).toFixed(1), y: String(by + 11.5),
				'text-anchor': 'middle', 'font-size': '9.5', 'class': 'h5fan-strip-label'
			}, [ label ]));
		});

		if (known(cpuTemp) && Number(cpuTemp) >= TMIN && Number(cpuTemp) <= TMAX) {
			var cx = pos(Number(cpuTemp)).toFixed(1);
			cpuLine.setAttribute('x1', cx);
			cpuLine.setAttribute('x2', cx);
			cpuDot.setAttribute('cx', cx);
			cpuText.setAttribute('x', cx);
			show(cpuMarker, true);
		} else {
			show(cpuMarker, false);
		}

		if (known(controlTemp) && Number(controlTemp) >= TMIN && Number(controlTemp) <= TMAX) {
			var kx = pos(Number(controlTemp)).toFixed(1);
			ctrlLine.setAttribute('x1', kx);
			ctrlLine.setAttribute('x2', kx);
			ctrlDot.setAttribute('cx', kx);
			show(ctrlMarker, true);
		} else {
			show(ctrlMarker, false);
		}
	};

	return svg;
}

function stateName(state) {
	if (state === 'ok' || state === 'valid')
		return 'Valid';

	if (state === 'stale')
		return 'Stale';

	if (state === 'invalid')
		return 'Invalid value';

	if (state === 'failed')
		return 'Read failed';

	return 'Not present';
}

function healthName(health) {
	if (health === 'failsafe')
		return xlate('h5fan:Failsafe cooling active');

	if (health === 'stale')
		return xlate('h5fan:Status is stale');

	if (health === 'error')
		return xlate('h5fan:Controller error');

	if (health === 'stopped')
		return xlate('h5fan:Controller not running');

	return xlate('h5fan:Running normally');
}

function healthTone(health) {
	if (health === 'error' || health === 'stopped')
		return 'fail';

	if (health === 'stale' || health === 'failsafe')
		return 'warn';

	return 'ok';
}

function reasonName(reason) {
	var base = String(reason || ''), raised = base.indexOf('+kernel-floor') > -1, text;

	base = base.replace('+kernel-floor', '');

	if (base === 'auto')
		text = xlate('h5fan:Automatic curve');
	else if (base === 'auto-down-delay')
		text = xlate('h5fan:Holding output before slowing down');
	else if (base === 'manual')
		text = xlate('h5fan:Manual request');
	else if (base === 'kernel')
		text = xlate('h5fan:Kernel protection');
	else if (base === 'sensor-failsafe')
		text = xlate('h5fan:Sensor failsafe');
	else if (base === 'curve-failsafe')
		text = xlate('h5fan:Curve failsafe');
	else if (base === 'pwm-missing')
		text = xlate('h5fan:Fan control node not found');
	else if (base === 'pwm-write-failed')
		text = xlate('h5fan:Writing the fan output failed');
	else if (base === 'no-snapshot')
		text = xlate('h5fan:No cycle published yet');
	else
		text = base || xlate('h5fan:Unknown');

	return raised ? xlate('h5fan:%s · raised by the kernel floor').format(text) : text;
}

/* ---------------------------------------------------------------- the view */

return view.extend({
	status: null,
	fetchError: null,
	values: null,
	original: null,
	widgets: null,
	charts: null,
	tabId: 'overview',

	title: xlate('h5fan:Fan Control'),

	/* ------------------------------------------------------------- loading */

	fetchStatus: function() {
		return fs.exec(STATUS_CMD, [ 'json' ]).then(L.bind(function(result) {
			if (result && result.code !== 0)
				throw new Error(xlate('h5fan:The status command exited with code %s').format(result.code));

			var payload = JSON.parse(String(result.stdout || ''));

			if (!payload || typeof payload !== 'object' || !payload.controller || !payload.settings)
				throw new Error(xlate('h5fan:The status reply does not match the expected contract'));

			this.fetchError = null;
			this.status = payload;
		}, this)).catch(L.bind(function(err) {
			this.fetchError = (err && err.message) ? err.message : String(err);
		}, this));
	},

	load: function() {
		return Promise.all([
			uci.load(CFG).catch(L.bind(function(err) {
				this.fetchError = (err && err.message) ? err.message : String(err);
			}, this)),
			this.fetchStatus()
		]).then(L.bind(function() {
			this.readStoredConfig();
			return null;
		}, this));
	},

	readStoredConfig: function() {
		var values = {}, original = {}, key;

		for (key in OPTIONS) {
			var stored = null;

			try {
				stored = uci.get(CFG, SID, key);
			} catch (err) {
				stored = null;
			}

			if (!known(stored))
				stored = known(this.settings()[key]) ? String(this.settings()[key]) : OPTIONS[key].def;

			if (key === 'enabled')
				stored = (stored === '0' || stored === false) ? '0' : '1';

			values[key] = String(stored);
			original[key] = String(stored);
		}

		this.values = values;
		this.original = original;
	},

	settings: function() {
		return (this.status && this.status.settings) || {};
	},

	fanState: function() {
		return (this.status && this.status.fan) || {};
	},

	thermal: function() {
		return (this.status && this.status.thermal) || {};
	},

	protections: function() {
		return this.thermal().protections || {};
	},

	controller: function() {
		return (this.status && this.status.controller) || {};
	},

	sensorById: function(id) {
		var list = (this.status && this.status.sensors) || [], i;

		for (i = 0; i < list.length; i++) {
			if (list[i].id === id)
				return list[i];
		}

		return null;
	},

	/* ------------------------------------------------------------- styling */

styleNode: function() {
		return E('style', { 'type': 'text/css' }, [ [
			'.h5fan{position:relative;z-index:0;isolation:isolate;display:block;width:100%;max-width:100%;--h5fan-green:#10b981;--h5fan-blue:#0ea5e9;--h5fan-amber:#f59e0b;--h5fan-orange:#f97316;--h5fan-red:#ef4444;--h5fan-line:rgba(127,127,127,.17);color:var(--text-color-high,#1e293b);font-size:13px;line-height:1.45}',
			'.h5fan *,.h5fan *{box-sizing:border-box}',
			'.h5fan [hidden]{display:none!important}',
			'.h5fan button:focus-visible,.h5fan input:focus-visible,.h5fan select:focus-visible{outline:2px solid rgba(14,165,233,.6);outline-offset:2px}',
			'.h5fan-icon{width:16px;height:16px;flex:none;stroke:currentColor;fill:none;stroke-width:1.9;stroke-linecap:round;stroke-linejoin:round;vertical-align:-0.2em}',

			/* Hero header */
			'.h5fan-head{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:12px 16px;margin:0 0 12px;padding:15px 18px;border-radius:16px;border:1px solid rgba(127,127,127,.16);background:linear-gradient(135deg,rgba(14,165,233,.1),rgba(16,185,129,.06) 65%,rgba(127,127,127,.02));background-color:var(--background-color-high,#fff)}',
			'.h5fan-head-main{display:flex;align-items:center;gap:13px;min-width:0}',
			'.h5fan-head-badge{width:48px;height:48px;flex:none;border-radius:14px;padding:5px;background:var(--background-color-high,#fff);border:1px solid rgba(14,165,233,.24);box-shadow:0 3px 12px rgba(14,165,233,.14)}',
			'.h5fan-logo-svg{display:block;width:100%;height:100%}',
			'.h5fan-mini-rotor{transform-origin:0 0;animation:h5fan-hero-spin 8s linear infinite}',
			'.h5fan-logo-hub{fill:var(--background-color-high,#fff)}',
			'.h5fan-raw-wrap{margin-top:10px}',
			'.h5fan-raw-input{width:100%;box-sizing:border-box;min-height:36px;border-radius:9px;font-size:13px;padding:5px 10px;border:1px solid rgba(127,127,127,.24);background:var(--background-color-high,#fff);color:var(--text-color-high)}',
			'.h5fan-stop-surface{fill:var(--background-color-high,#fff)}',
			'.h5fan-grad-surface{stop-color:var(--background-color-high,#ffffff)}',
			'.h5fan-grad-tint{stop-color:var(--background-color-low,#eef4fa)}',
			'.h5fan-grad-tunnel-in{stop-color:#f0f9ff;stop-opacity:.55}',
			'.h5fan-grad-tunnel-out{stop-color:var(--background-color-low,#eef4fa)}',
			'.h5fan-grad-hub-in{stop-color:var(--background-color-high,#ffffff)}',
			'.h5fan-grad-hub-out{stop-color:var(--background-color-low,#dbeafe)}',
			'@keyframes h5fan-hero-spin{to{transform:rotate(360deg)}}',
			'.h5fan-head-titles{min-width:0}',
			'.h5fan-head h2{margin:0;font-size:19px;line-height:1.25;font-weight:700;color:var(--text-color-high,#0f172a)}',
			'.h5fan-title-row{display:flex;align-items:center;flex-wrap:wrap;gap:8px}',
			'.h5fan-ver-chip{display:inline-flex;align-items:center;padding:2px 8px;border-radius:999px;font-size:11px;font-weight:700;line-height:1.5;background:rgba(14,165,233,.14);color:#0284c7;border:1px solid rgba(14,165,233,.3)}',
			'.h5fan-head-sub{margin:3px 0 0;font-size:12px;color:var(--text-color-medium,#64748b)}',
			'.h5fan-head-chips{display:flex;flex-wrap:wrap;gap:6px;margin-top:8px;min-width:0}',
			'.h5fan-chip{display:inline-flex;align-items:center;flex:none;gap:4px;padding:2px 9px;border-radius:8px;font-size:11.5px;line-height:1.5;background:rgba(127,127,127,.1);color:var(--text-color-medium,#475569)}',
			'.h5fan-head-side{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-left:auto}',
			'.h5fan-health-pill{display:inline-flex;align-items:center;gap:7px;padding:6px 12px;border-radius:999px;font-size:12.5px;font-weight:600;border:1px solid rgba(16,185,129,.3);background:var(--background-color-high,#fff);color:var(--text-color-high)}',
			'.h5fan-health-pill .h5fan-icon{color:#10b981}',
			'.h5fan-health-pill.is-warn{border-color:rgba(245,158,11,.45)}.h5fan-health-pill.is-warn .h5fan-icon{color:#f59e0b}',
			'.h5fan-health-pill.is-fail{border-color:rgba(239,68,68,.45)}.h5fan-health-pill.is-fail .h5fan-icon{color:#ef4444}',
			'.h5fan-head-btn{display:inline-flex;align-items:center;gap:6px;min-height:34px;padding:5px 11px;border-radius:10px;border:1px solid rgba(127,127,127,.22);background:var(--background-color-high,#fff);color:var(--text-color-medium);font-size:12px;cursor:pointer}',

			/* Banner and tabs */
			'.h5fan-banner{display:none;align-items:flex-start;gap:9px;margin:0 0 12px;padding:11px 14px;border-radius:12px;border:1px solid rgba(239,68,68,.35);background:rgba(239,68,68,.08);color:var(--text-color-high);font-size:12.5px;line-height:1.5}',
			'.h5fan-banner.is-shown{display:flex}',
			'.h5fan-banner.is-warn{border-color:rgba(245,158,11,.4);background:rgba(245,158,11,.09)}',
			'.h5fan-banner .h5fan-icon{color:#ef4444;width:18px;height:18px;margin-top:1px}',
			'.h5fan-banner.is-warn .h5fan-icon{color:#f59e0b}',
			'.h5fan-banner-body{flex:1;min-width:0;overflow-wrap:anywhere}',
			'.h5fan-tabs{position:sticky;top:52px;z-index:40;display:flex;flex-wrap:nowrap;align-items:center;gap:4px;margin:0 0 14px;padding:5px;overflow-x:auto;-webkit-overflow-scrolling:touch;scrollbar-width:none;border-radius:13px;border:1px solid var(--h5fan-line);background:var(--background-color-high,#fff);box-shadow:0 2px 10px rgba(15,23,42,.05)}',
			'.h5fan-tabs::-webkit-scrollbar{display:none}',
			'.h5fan-tab{position:relative;appearance:none;border:0;border-radius:9px;padding:8px 13px;min-height:40px;display:inline-flex;align-items:center;justify-content:center;gap:6px;font-size:12.5px;font-weight:550;color:var(--text-color-medium,#64748b);background:transparent;cursor:pointer;white-space:nowrap;flex:0 0 auto;transition:background .2s,color .2s}',
			'.h5fan-tab .h5fan-icon{width:15px;height:15px}',
			'.h5fan-tab:hover{background:rgba(14,165,233,.08);color:var(--text-color-high)}',
			'.h5fan-tab[aria-selected="true"]{background:rgba(14,165,233,.12);color:var(--text-color-high);box-shadow:inset 0 0 0 1px rgba(14,165,233,.3);font-weight:650}',
			'.h5fan-tab[aria-selected="true"] .h5fan-icon{color:#0284c7}',
			'.h5fan-tab-dot{width:7px;height:7px;fill:#f59e0b;display:none;flex:none}',
			'.h5fan-tab[data-dirty="1"] .h5fan-tab-dot{display:inline-block}',

			/* 12-column layout */
			'.h5fan-panes{display:block;min-width:0}',
			'.h5fan-pane{display:grid;grid-template-columns:repeat(12,minmax(0,1fr));gap:14px;align-items:stretch;margin:0 0 14px;min-width:0}',
			'.h5fan-pane[hidden]{display:none}',
			'.h5fan-span12{grid-column:span 12}.h5fan-span8{grid-column:span 8}.h5fan-span7{grid-column:span 7}.h5fan-span6{grid-column:span 6}.h5fan-span5{grid-column:span 5}.h5fan-span4{grid-column:span 4}.h5fan-span3{grid-column:span 3}',
			'.h5fan-panel{min-width:0;max-width:100%;padding:16px 18px;border-radius:14px;border:1px solid rgba(127,127,127,.14);background:var(--background-color-high,#fff);box-shadow:0 2px 8px rgba(15,23,42,.035);display:flex;flex-direction:column;gap:11px}',
			'.h5fan-panel-head{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:8px;min-width:0}',
			'.h5fan-panel-title{display:flex;align-items:center;gap:8px;min-width:0}',
			'.h5fan-panel-title>.h5fan-icon{width:26px;height:26px;padding:5px;box-sizing:border-box;border-radius:8px;background:rgba(14,165,233,.1);color:#0284c7}',
			'.h5fan-panel h3{margin:0;font-size:14.5px;line-height:1.3;font-weight:650;color:var(--text-color-high)}',
			'.h5fan-panel-sub{margin:-3px 0 0;font-size:11.5px;line-height:1.5;color:var(--text-color-medium,#64748b)}',
			'.h5fan-caption{margin:-2px 0 0;font-size:11px;text-align:center;line-height:1.45;color:var(--text-color-medium,#64748b)}',

			/* Key values, badges and rows */
			'.h5fan-badges{display:flex;flex-wrap:wrap;gap:6px}',
			'.h5fan-badge{display:inline-flex;align-items:center;gap:5px;padding:3px 9px;border-radius:8px;font-size:11.5px;font-weight:550;background:rgba(14,165,233,.1);color:var(--text-color-medium);white-space:nowrap}',
			'.h5fan-badge.is-warn{background:rgba(245,158,11,.13);color:var(--text-color-high)}.h5fan-badge.is-fail{background:rgba(239,68,68,.13);color:#dc2626}',
			'.h5fan-tag{display:inline-flex;align-items:center;gap:5px;padding:2px 8px;border-radius:999px;font-size:11px;font-weight:600;line-height:1.5;background:rgba(127,127,127,.12);color:var(--text-color-medium);white-space:nowrap}',
			'.h5fan-dotmark{width:6px;height:6px;fill:currentColor;flex:none}',
			'.h5fan-tag.is-ok{background:rgba(16,185,129,.13);color:#059669}.h5fan-tag.is-warn,.h5fan-tag.is-watch{background:rgba(245,158,11,.15);color:#d97706}.h5fan-tag.is-fail{background:rgba(239,68,68,.13);color:#dc2626}.h5fan-tag.is-info{background:rgba(14,165,233,.12);color:#0284c7}',
			'.h5fan-rows{display:flex;flex-direction:column;margin:0;min-width:0}',
			'.h5fan-row{display:flex;align-items:baseline;justify-content:space-between;gap:12px;padding:7px 0;border-bottom:1px solid rgba(127,127,127,.1);font-size:12px;line-height:1.45;min-width:0}',
			'.h5fan-row:last-child{border-bottom:0;padding-bottom:1px}',
			'.h5fan-row-key{color:var(--text-color-medium,#64748b);flex:none;max-width:48%;overflow-wrap:anywhere}',
			'.h5fan-row-val{text-align:right;min-width:0;flex:1;overflow-wrap:anywhere;font-weight:600;color:var(--text-color-high);font-variant-numeric:tabular-nums}',
			'.h5fan-row-val.is-ok{color:#059669}.h5fan-row-val.is-warn{color:#d97706}.h5fan-row-val.is-fail{color:#dc2626}',
			'.h5fan-kv-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:9px;min-width:0}',
			'.h5fan-stats{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:8px;min-width:0}',
			'.h5fan-stats.is-two{grid-template-columns:repeat(2,minmax(0,1fr))}',
			'.h5fan-kv{padding:9px 11px;display:flex;flex-direction:column;gap:3px;min-width:0;border-radius:11px;border:1px solid rgba(127,127,127,.12);background:rgba(127,127,127,.045)}',
			'.h5fan-kv-label{font-size:11px;line-height:1.35;color:var(--text-color-medium,#64748b);overflow-wrap:anywhere}',
			'.h5fan-kv-value,.h5fan-kv-val{font-size:17px;line-height:1.25;font-weight:700;color:var(--text-color-high);overflow-wrap:anywhere;font-variant-numeric:tabular-nums}',
			'.h5fan-kv-value.is-sm{font-size:13.5px;line-height:1.35;font-weight:650}',
			'.h5fan-kv-value.is-ok{color:#059669}.h5fan-kv-value.is-warn{color:#d97706}.h5fan-kv-value.is-fail{color:#dc2626}',
			'.h5fan-kv-hint{font-size:10.5px;line-height:1.35;color:var(--text-color-medium,#64748b);overflow-wrap:anywhere}',
			'.h5fan-note{padding:9px 11px;font-size:11.5px;line-height:1.5;color:var(--text-color-medium);background:rgba(14,165,233,.07);border-radius:9px;border:1px solid rgba(14,165,233,.16);margin:0}',
			'.h5fan-note.is-warn{background:rgba(245,158,11,.09);border-color:rgba(245,158,11,.24)}',
			'.h5fan-error{color:#dc2626;font-size:11.5px;line-height:1.45;overflow-wrap:anywhere}',

			/* Preset curve cards and diagnostics density */
			'.h5fan-subsection{margin-top:2px;padding-top:10px;border-top:1px solid rgba(127,127,127,.13);display:flex;flex-direction:column;gap:8px;min-width:0}',
			'.h5fan-subsection-title{display:flex;align-items:center;gap:7px;font-size:12px;font-weight:650;color:var(--text-color-high)}',
			'.h5fan-subsection-title .h5fan-icon{width:15px;height:15px;color:#0ea5e9}',
			'.h5fan-preset-grid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:12px;align-items:stretch;margin-top:2px}',
			'.h5fan-field.is-preset-curve{display:flex;flex-direction:column;align-items:stretch;gap:9px;padding:12px 14px;border-radius:12px;background:rgba(127,127,127,.03);border:1px solid rgba(127,127,127,.12);margin:0}',
			'.h5fan-field.is-preset-curve .h5fan-field-label{display:flex;flex-direction:column;gap:4px}',
			'.h5fan-field.is-preset-curve .h5fan-field-label small{font-weight:400;color:var(--text-color-medium,#64748b)}',
			'.h5fan-field.is-preset-curve .h5fan-mini-curve{max-width:none;height:50px}',
			'.h5fan-preset-preview{display:flex;flex-direction:column;gap:7px;min-width:0}',
			'.h5fan-field.is-preset-curve .h5fan-raw-details{margin-top:auto}',
			'.h5fan-mini-curve{display:block;width:100%;max-width:300px;height:40px;overflow:visible}',
			'.h5fan-mini-grid{stroke:rgba(127,127,127,.16);stroke-width:1}',
			'.h5fan-mini-line{fill:none;stroke:#0ea5e9;stroke-width:2;stroke-linecap:round;stroke-linejoin:round}',
			'.h5fan-mini-dot{fill:#0ea5e9;stroke:var(--background-color-high,#fff);stroke-width:1.5}',
			'.h5fan-mini-pills{display:flex;flex-wrap:wrap;gap:4px}',
			'.h5fan-mini-pill{display:inline-flex;align-items:center;padding:2px 6px;border-radius:6px;font-size:10.5px;line-height:1.35;font-variant-numeric:tabular-nums;background:rgba(14,165,233,.09);color:var(--text-color-medium,#64748b);white-space:nowrap}',
			'.h5fan-preset-edit{margin-top:1px;padding:5px 9px}.h5fan-preset-edit .h5fan-raw-row{gap:6px}',
			'.h5fan-row.is-curve-row{flex-direction:column;align-items:stretch;gap:8px;padding:9px 0}',
			'.h5fan-row.is-curve-row .h5fan-row-key{max-width:none}',
			'.h5fan-effective-curve{display:flex;flex-direction:column;align-items:flex-start;gap:7px;width:100%;min-width:0;padding:8px 10px;border-radius:10px;background:rgba(127,127,127,.035);border:1px solid rgba(127,127,127,.1)}.h5fan-effective-curve .h5fan-mini-curve{max-width:none;height:44px}.h5fan-effective-curve .h5fan-mini-pills{justify-content:flex-start}',
			'.h5fan-pane[data-h5tab="diagnostics"]{align-items:stretch}',
			'.h5fan-rows.is-compact .h5fan-row{padding:5px 0;font-size:11.8px}',
			'.h5fan-row-val.h5fan-path{font-size:11px;font-weight:500;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;color:var(--text-color-medium,#64748b)}',
			'.h5fan-event-toggle{font-size:11.5px;padding:3px 9px;min-height:26px}',
			'.h5fan-event-count{display:inline-block;margin-left:6px;padding:1px 6px;border-radius:999px;font-size:10.5px;font-weight:650;background:rgba(14,165,233,.12);color:#0284c7}',

			/* Fan SVG */
			'.h5fan-fan{display:block;width:100%;max-width:300px;height:auto;margin:0 auto;color:rgba(127,127,127,.2);overflow:visible}',
			'.h5fan-progress-track{color:rgba(127,127,127,.15)}',
			'.h5fan-progress-value{transition:stroke-dasharray .45s ease,opacity .3s ease}',
			'.h5fan-fan.is-fault .h5fan-progress-value{stroke:#ef4444}',
			'.h5fan-fan-outer-ring{fill:none;stroke:rgba(127,127,127,.12);stroke-width:1}',
			'.h5fan-fan-plate{stroke:rgba(14,165,233,.16);stroke-width:1}',
			'.h5fan-fan-tunnel{stroke:rgba(14,165,233,.12);stroke-width:1}',
			'.h5fan-stator-dot{fill:rgba(100,116,139,.3)}',
			'.h5fan-hub{stroke:rgba(14,165,233,.22);stroke-width:1}',
			'.h5fan-capsule-bg{fill:var(--background-color-high,#fff);stroke:rgba(127,127,127,.22);stroke-width:1}',
			'.h5fan-capsule-label{font-size:13px;fill:var(--text-color-medium,#475569)}',
			'.h5fan-capsule-value{font-size:15px;font-weight:700;fill:var(--text-color-high,#0f172a)}',
			'.h5fan-dot{fill:#10b981;transition:fill .25s ease}.h5fan-dot-halo{fill:#10b981;opacity:.14}',
			'.h5fan-fan.tone-warn .h5fan-dot{fill:#f59e0b}.h5fan-fan.tone-warn .h5fan-dot-halo{fill:#f59e0b}.h5fan-fan.tone-warn .h5fan-capsule-value{fill:#d97706}',
			'.h5fan-fan.tone-fail .h5fan-dot{fill:#ef4444}.h5fan-fan.tone-fail .h5fan-dot-halo{fill:#ef4444}.h5fan-fan.tone-fail .h5fan-capsule-value{fill:#dc2626}',
			'.h5fan-fan.tone-idle .h5fan-dot{fill:#94a3b8}.h5fan-fan.tone-idle .h5fan-dot-halo{fill:#94a3b8}',
			'.h5fan-fan.tone-info .h5fan-dot{fill:#0ea5e9}.h5fan-fan.tone-info .h5fan-dot-halo{fill:#0ea5e9}',
			'.h5fan-fan.is-live .h5fan-dot-halo{animation:h5fan-halo-pulse 2.2s ease-in-out infinite}',
			'@keyframes h5fan-halo-pulse{0%,100%{opacity:.1}50%{opacity:.32}}',

			/* Gauges */
			'.h5fan-gauge-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px}',
			'.h5fan-gaugebox{display:flex;flex-direction:column;align-items:center;min-width:0;padding:8px 6px;border-radius:12px;background:rgba(127,127,127,.04);border:1px solid rgba(127,127,127,.1)}',
			'.h5fan-gauge-title{display:inline-flex;align-items:center;gap:5px;font-size:12px;font-weight:600;color:var(--text-color-medium);margin-bottom:2px;text-align:center}',
			'.h5fan-gauge-title .h5fan-icon{width:14px;height:14px;color:#0ea5e9}',
			'.h5fan-gauge{display:block;width:100%;max-width:172px;height:auto}',
			'.h5fan-gauge-track{fill:none;stroke:rgba(127,127,127,.14);stroke-width:11;stroke-linecap:round}',
			'.h5fan-gauge-value{fill:none;stroke:#10b981;stroke-width:11;stroke-linecap:round;transition:stroke-dasharray .5s ease,stroke .3s ease}',
			'.h5fan-gauge-value.is-ok{stroke:#10b981}.h5fan-gauge-value.is-info{stroke:#0ea5e9}.h5fan-gauge-value.is-warn{stroke:#f59e0b}.h5fan-gauge-value.is-fail{stroke:#ef4444}.h5fan-gauge-value.is-idle{stroke:#94a3b8}',
			'.h5fan-gauge-num{font-size:27px;font-weight:700;fill:var(--text-color-high,#0f172a)}',
			'.h5fan-gauge-sub{font-size:10.5px;fill:var(--text-color-medium,#64748b)}',
			'.h5fan-gauge-tick{stroke:rgba(127,127,127,.32);stroke-width:1.5;stroke-linecap:round}',

			/* Temperature cards */
			'.h5fan-tempgrid{display:grid;grid-template-columns:repeat(5,minmax(0,1fr));gap:10px;min-width:0}',
			'.h5fan-tempitem{padding:7px 8px 2px;border-radius:12px;background:rgba(127,127,127,.04);border:1px solid rgba(127,127,127,.11);min-width:0;overflow:hidden}',
			'.h5fan-bar{display:block;width:100%;height:auto;overflow:hidden}',
			'.h5fan-bar-icon-g{fill:none;stroke:currentColor;stroke-width:2;stroke-linecap:round;stroke-linejoin:round;color:#10b981}',
			'.h5fan-bar-icon-g.is-ok{color:#10b981}.h5fan-bar-icon-g.is-watch{color:#f59e0b}.h5fan-bar-icon-g.is-hot{color:#f97316}.h5fan-bar-icon-g.is-critical{color:#ef4444}.h5fan-bar-icon-g.is-muted{color:#94a3b8}',
			'.h5fan-bar-name{fill:var(--text-color-high);font-size:12.5px;font-weight:600}',
			'.h5fan-bar-value{font-size:16px;font-weight:700;fill:var(--text-color-high)}',
			'.h5fan-bar-value.is-ok{fill:var(--text-color-high)}.h5fan-bar-value.is-watch{fill:#d97706}.h5fan-bar-value.is-hot{fill:#ea580c}.h5fan-bar-value.is-critical{fill:#dc2626}.h5fan-bar-value.is-muted{fill:var(--text-color-medium,#64748b);font-size:12.5px;font-weight:600}',
			'.h5fan-bar-track{fill:rgba(127,127,127,.14)}',
			'.h5fan-bar-fill{transition:width .5s ease;fill:#10b981}',
			'.h5fan-bar-fill.is-ok{fill:#10b981}.h5fan-bar-fill.is-watch{fill:#f59e0b}.h5fan-bar-fill.is-hot{fill:#f97316}.h5fan-bar-fill.is-critical{fill:#ef4444}.h5fan-bar-fill.is-idle{fill:#cbd5e1}',
			'.h5fan-bar-tick{stroke:rgba(100,116,139,.55);stroke-width:1.3}',
			'.h5fan-bar-ticklabel{fill:var(--text-color-medium,#64748b);font-size:9px;font-weight:500}',
			'.h5fan-bar-note{fill:var(--text-color-medium,#64748b);font-size:10.5px}',
			'.h5fan-bar-age{fill:var(--text-color-medium,#64748b);font-size:10.5px;font-weight:500}',
			'.h5fan-band-legend{display:flex;flex-wrap:wrap;gap:6px 14px;font-size:11px;color:var(--text-color-medium)}',
			'.h5fan-band-legend span{display:inline-flex;align-items:center;gap:5px}',
			'.h5fan-band-legend .h5fan-dotmark{width:7px;height:7px}.h5fan-band-legend .is-ok{color:#10b981}.h5fan-band-legend .is-watch{color:#f59e0b}.h5fan-band-legend .is-hot{color:#f97316}.h5fan-band-legend .is-critical{color:#ef4444}',

			/* Form controls */
			'.h5fan-form{display:flex;flex-direction:column;gap:13px;min-width:0}',
			'.h5fan-field{display:grid;grid-template-columns:minmax(0,38%) minmax(0,62%);align-items:center;gap:10px;min-width:0}',
			'.h5fan-field-label{display:flex;flex-direction:column;gap:2px;min-width:0;font-size:12.5px;font-weight:600;color:var(--text-color-high)}',
			'.h5fan-field-label small{font-size:11px;font-weight:400;line-height:1.4;color:var(--text-color-medium,#64748b)}',
			'.h5fan-field-body{display:flex;flex-direction:column;gap:5px;min-width:0}',
			'.h5fan-field input[type="text"],.h5fan-field input[type="number"],.h5fan-field select{width:100%;max-width:100%;min-height:38px;border-radius:9px;font-size:13px;padding:5px 10px;border:1px solid rgba(127,127,127,.24);background:var(--background-color-high,#fff);color:var(--text-color-high)}',
			'.h5fan-select{position:relative;display:flex;flex-direction:column;min-width:0}',
			'.h5fan-select-native{position:absolute!important;width:1px;height:1px;opacity:0;pointer-events:none;margin:0;padding:0;border:0;clip:rect(0 0 0 0);overflow:hidden}',
			'.h5fan-select-trigger{display:flex;align-items:center;justify-content:space-between;gap:8px;width:100%;min-height:36px;padding:6px 10px 6px 12px;border-radius:9px;border:1px solid rgba(127,127,127,.28);background:var(--background-color-high,#fff);color:var(--text-color-high,#1e293b);font:inherit;font-size:13px;font-weight:550;line-height:1.35;text-align:left;cursor:pointer;transition:border-color .15s ease,box-shadow .15s ease}',
			'.h5fan-select-trigger:hover{border-color:rgba(14,165,233,.55)}',
			'.h5fan-select-trigger[aria-expanded="true"]{border-color:#0ea5e9;box-shadow:0 0 0 3px rgba(14,165,233,.16)}',
			'.h5fan-select-trigger:focus-visible{outline:2px solid rgba(14,165,233,.6);outline-offset:2px}',
			'.h5fan-select-text{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
			'.h5fan-select-caret{width:16px;height:16px;flex:none;stroke:var(--text-color-medium,#64748b);fill:none;stroke-width:2;stroke-linecap:round;stroke-linejoin:round;transition:transform .16s ease,stroke .16s ease}',
			'.h5fan-select-trigger[aria-expanded="true"] .h5fan-select-caret{transform:rotate(180deg);stroke:#0ea5e9}',
			'.h5fan-select-menu{position:absolute;top:calc(100% + 4px);left:0;right:0;z-index:30;max-height:260px;overflow-y:auto;padding:4px;border-radius:10px;border:1px solid rgba(127,127,127,.22);background:var(--background-color-high,#fff);box-shadow:0 10px 28px rgba(15,23,42,.14),0 2px 6px rgba(15,23,42,.06)}',
			'.h5fan-select-option{display:flex;align-items:center;gap:8px;width:100%;min-height:34px;padding:6px 9px;border:0;border-radius:7px;background:transparent;color:var(--text-color-high,#1e293b);font:inherit;font-size:13px;line-height:1.35;text-align:left;cursor:pointer;transition:background-color .12s ease,color .12s ease}',
			'.h5fan-select-option:hover,.h5fan-select-option:focus-visible{background:rgba(14,165,233,.1);color:var(--text-color-high,#1e293b);outline:none}',
			'.h5fan-select-option[aria-selected="true"]{background:rgba(14,165,233,.14);color:#0284c7;font-weight:650}',
			'.h5fan-select-option[aria-selected="true"] .h5fan-select-mark{opacity:1}',
			'.h5fan-select-mark{width:14px;height:14px;flex:none;stroke:#0284c7;fill:none;stroke-width:2.2;stroke-linecap:round;stroke-linejoin:round;opacity:0}',
			'.h5fan-slider-row{display:flex;align-items:center;gap:10px;min-width:0}',
			'.h5fan-slider-row input[type="range"]{flex:1;min-width:0;margin:0;accent-color:#0ea5e9}',
			'.h5fan-slider-badge{min-width:66px;text-align:right;font-size:12px;font-weight:700;font-variant-numeric:tabular-nums;color:var(--text-color-high)}',
						'.h5fan-slider-row input[type="range"],.h5fan-node-range{-webkit-appearance:none;appearance:none;background:transparent;height:28px;margin:0;cursor:pointer;accent-color:#0ea5e9}',
						'.h5fan-slider-row input[type="range"]::-webkit-slider-runnable-track,.h5fan-node-range::-webkit-slider-runnable-track{height:6px;border-radius:999px;background:rgba(14,165,233,.2);border:0}',
						'.h5fan-slider-row input[type="range"]::-webkit-slider-thumb,.h5fan-node-range::-webkit-slider-thumb{-webkit-appearance:none;width:18px;height:18px;margin-top:-6px;border-radius:50%;background:#0ea5e9;border:3px solid var(--background-color-high,#fff);box-shadow:0 1px 5px rgba(2,132,199,.38)}',
						'.h5fan-slider-row input[type="range"]::-moz-range-track,.h5fan-node-range::-moz-range-track{height:6px;border-radius:999px;background:rgba(14,165,233,.2);border:0}',
						'.h5fan-slider-row input[type="range"]::-moz-range-thumb,.h5fan-node-range::-moz-range-thumb{width:12px;height:12px;border-radius:50%;background:#0ea5e9;border:3px solid var(--background-color-high,#fff);box-shadow:0 1px 5px rgba(2,132,199,.38)}',
			'.h5fan-switch{position:relative;display:inline-flex;align-items:center;gap:9px;cursor:pointer;min-height:36px;user-select:none}',
			'.h5fan-switch input{position:absolute;opacity:0;width:1px;height:1px;margin:0}',
			'.h5fan-switch-svg{width:46px;height:26px;flex:none;border-radius:13px}',
			'.h5fan-switch-rail{fill:#cbd5e1;transition:fill .2s ease}',
			'.h5fan-switch-knob{fill:#fff;transform:translateX(0);transition:transform .2s ease}',
			'.h5fan-switch input:checked+.h5fan-switch-svg .h5fan-switch-rail{fill:#10b981}',
			'.h5fan-switch input:checked+.h5fan-switch-svg .h5fan-switch-knob{transform:translateX(20px)}',
			'.h5fan-switch input:focus-visible+.h5fan-switch-svg{outline:2px solid rgba(14,165,233,.6);outline-offset:2px}',
			'.h5fan-switch-label{font-size:12.5px;color:var(--text-color-medium);font-weight:550}',
			'.h5fan-switch input:checked~.h5fan-switch-label{color:var(--text-color-high)}',

			/* Curve chart and editor */
			'.h5fan-curve-wrap{width:100%;min-width:0;padding:4px;border-radius:12px;background:rgba(127,127,127,.035)}',
			'.h5fan-chart{display:block;width:100%;height:auto;overflow:visible}',
			'.h5fan-grid-line{stroke:rgba(127,127,127,.14);stroke-width:1;stroke-dasharray:3 4}',
			'.h5fan-axis-line{stroke:rgba(127,127,127,.28);stroke-width:1.2}',
			'.h5fan-tick-text{fill:var(--text-color-medium,#64748b)}',
			'.h5fan-axis-label{fill:var(--text-color-medium,#64748b);font-size:11.5px}',
			'.h5fan-floor-line{stroke:#ef4444;stroke-width:1.8;stroke-dasharray:6 5}',
			'.h5fan-target-line{stroke:#0ea5e9;stroke-width:1.8;stroke-dasharray:5 4}',
			'.h5fan-cursor-line{stroke:#f59e0b;stroke-width:1.4;stroke-dasharray:3 3}',
			'.h5fan-marker-ring{fill:rgba(14,165,233,.2);stroke:#0ea5e9;stroke-width:2;r:10px}',
			'.h5fan-marker-core{fill:#0ea5e9;stroke:var(--background-color-high,#fff);stroke-width:2;r:4.5px}',
			'.h5fan-node-pill{fill:var(--background-color-high,#fff);stroke:rgba(127,127,127,.22);stroke-width:1}',
			'.h5fan-node-label{fill:var(--text-color-high);font-weight:600}',
			'.h5fan-node-leader{stroke:rgba(127,127,127,.28);stroke-width:1}',
			'.h5fan-point-dot{fill:#10b981;stroke:var(--background-color-high,#fff);stroke-width:2}',
			'.h5fan-handle-g{cursor:grab;touch-action:none}','.h5fan-handle-g:active{cursor:grabbing}',
			'.h5fan-handle-ring{fill:var(--background-color-high,#fff);stroke:#0ea5e9;stroke-width:2.5;pointer-events:none}','.h5fan-handle-g:hover .h5fan-handle-ring{stroke:#0284c7;stroke-width:3}',
			'.h5fan-node-handle-hit{fill:transparent;pointer-events:all;touch-action:none}',
			'.h5fan-pill-box{fill:var(--background-color-high,#fff);stroke:rgba(127,127,127,.22);stroke-width:1}',
			'.h5fan-pill-text{font-weight:600}.h5fan-pill-text.is-floor{fill:#dc2626}.h5fan-pill-text.is-target{fill:#0284c7}',
			'.h5fan-tooltip-box{fill:var(--background-color-high,#fff);stroke:rgba(14,165,233,.45);stroke-width:1.3}',
			'.h5fan-tooltip-text{font-size:12.5px;font-weight:700;fill:var(--text-color-high)}',
			'.h5fan-legend-pill{fill:rgba(127,127,127,.05);stroke:rgba(127,127,127,.13)}',
			'.h5fan-legend-label{fill:var(--text-color-medium)}',
			'.h5fan-legend-swatch{stroke-width:3;stroke-linecap:round}',
			'.h5fan-legend-swatch.is-green{stroke:#10b981}.h5fan-legend-swatch.is-red{stroke:#ef4444}.h5fan-legend-swatch.is-blue{stroke:#0ea5e9}.h5fan-legend-swatch.is-accent{stroke:#f59e0b}',
			'.h5fan-chart-msg{fill:#dc2626;font-weight:600}',
			'.h5fan-hover-line{stroke:#0ea5e9;stroke-width:1.2;stroke-dasharray:4 3}',
			'.h5fan-hover-dot{fill:#0ea5e9;stroke:#fff;stroke-width:2}',
			'.h5fan-hover-box{fill:#0284c7}',
			'.h5fan-hover-text{fill:#fff;font-weight:600}',
			'.h5fan-hitarea{cursor:crosshair;touch-action:pan-y}',
			'.h5fan-preset-seg{display:flex;flex-wrap:wrap;gap:7px;margin:0 0 4px}',
			'.h5fan-preset-item{position:relative;flex:1 1 0;display:inline-flex;align-items:center;justify-content:center;min-height:38px;padding:7px 12px;border-radius:10px;border:1px solid rgba(127,127,127,.22);cursor:pointer;font-size:12.5px;font-weight:600;color:var(--text-color-medium);transition:all .2s;user-select:none}',
			'.h5fan-preset-item input{position:absolute;opacity:0;pointer-events:none;width:1px;height:1px}',
			'.h5fan-preset-item.is-on{border-color:rgba(14,165,233,.55);background:rgba(14,165,233,.1);color:var(--text-color-high)}',
			'.h5fan-node-cols{display:grid;grid-template-columns:26px minmax(0,1fr) minmax(0,1fr) 30px;column-gap:8px;padding:2px 9px 0;font-size:11px;font-weight:600;color:var(--text-color-medium,#64748b);margin-top:2px}',
			'.h5fan-nodes{display:flex;flex-direction:column;gap:6px;margin:6px 0 4px;min-width:0}',
			'.h5fan-node-card{display:grid;grid-template-columns:26px minmax(0,1fr) minmax(0,1fr) 30px;grid-template-areas:"badge temp output del";align-items:center;column-gap:8px;row-gap:5px;border:1px solid rgba(127,127,127,.15);border-radius:10px;padding:5px 9px;background:var(--background-color-high,#fff);scroll-margin-top:126px;transition:border-color .15s ease,box-shadow .15s ease;min-width:0}','.h5fan-node-card:hover{border-color:rgba(14,165,233,.32)}',
			'.h5fan-node-card.is-active{border-color:rgba(14,165,233,.55);box-shadow:0 0 0 3px rgba(14,165,233,.1);background:rgba(14,165,233,.03)}',
			'.h5fan-node-card>.h5fan-node-badge{grid-area:badge}',
			'.h5fan-node-card>.is-temp{grid-area:temp}.h5fan-node-card>.is-pct{grid-area:output}.h5fan-node-card>.h5fan-icon-btn{grid-area:del}',
			'.h5fan-node-group{display:flex;align-items:center;gap:7px;min-width:0}',
			'.h5fan-node-badge{min-width:24px;width:24px;height:22px;padding:0 4px;border-radius:6px;background:rgba(14,165,233,.12);color:#0284c7;font-size:11px;font-weight:700;display:inline-flex;align-items:center;justify-content:center;font-variant-numeric:tabular-nums}',
			'.h5fan-node-card .h5fan-icon-btn{width:28px;height:28px;border-radius:7px;border-color:transparent;background:transparent;color:var(--text-color-medium);opacity:.65}',
			'.h5fan-node-card .h5fan-icon-btn:hover{opacity:1;border-color:rgba(239,68,68,.28);background:rgba(239,68,68,.08);color:#dc2626}',
			'.h5fan-node-card .h5fan-icon-btn:disabled{opacity:.22;cursor:not-allowed;background:transparent;border-color:transparent}',
			'.h5fan-ctrl-label{font-size:11.5px;font-weight:600;color:var(--text-color-medium);flex:none}',
			'.h5fan-node-card .h5fan-node-group .h5fan-node-range{flex:1 1 0;width:auto;min-width:36px;max-width:none;margin:0;height:24px;accent-color:#0ea5e9;cursor:pointer}','.h5fan-node-range:disabled{opacity:.4;cursor:not-allowed}',
			'.h5fan-node-card .h5fan-node-group .h5fan-node-num{flex:0 0 auto;width:48px;min-width:0;max-width:56px;min-height:28px;height:28px;box-sizing:border-box;border-radius:7px;border:1px solid rgba(127,127,127,.24);background:var(--background-color-high,#fff);color:var(--text-color-high);font-size:12.5px;font-weight:600;text-align:center;padding:1px 3px;font-variant-numeric:tabular-nums;appearance:textfield;-moz-appearance:textfield}',
			'@media(min-width:681px){.h5fan-node-group .h5fan-ctrl-label{display:none}}',
			'.h5fan-node-num::-webkit-outer-spin-button,.h5fan-node-num::-webkit-inner-spin-button{-webkit-appearance:none;margin:0}',
			'.h5fan-node-num:focus{outline:none;border-color:rgba(14,165,233,.6);box-shadow:0 0 0 2px rgba(14,165,233,.12)}',
			'.h5fan-node-subbar{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-top:8px}',
			'.h5fan-node-count{font-size:11.5px;font-weight:600;color:var(--text-color-medium)}',
			'.h5fan-chip-btn{display:inline-flex;align-items:center;gap:5px;min-height:32px;padding:5px 12px;border-radius:999px;border:1px solid rgba(14,165,233,.3);background:rgba(14,165,233,.07);color:#0284c7;font-size:11.5px;font-weight:600;cursor:pointer}',
			'.h5fan-chip-btn:hover{background:rgba(14,165,233,.14)}','.h5fan-chip-btn .h5fan-icon{width:13px;height:13px}',
			'.h5fan-primary-btn{border-color:rgba(14,165,233,.45)!important;background:rgba(14,165,233,.1)!important;color:#0284c7!important}','.h5fan-btn-subtle{opacity:.82}','.h5fan-btn-subtle:hover{opacity:1}','.h5fan-curve-actions{margin-top:10px}','.h5fan-curve-actions .btn:disabled{opacity:.4;cursor:not-allowed}',
			'.h5fan-raw-details{margin-top:12px;border:1px solid rgba(127,127,127,.16);border-radius:10px;background:rgba(127,127,127,.03);padding:7px 10px}',
			'.h5fan-raw-details summary{cursor:pointer;font-size:11.5px;font-weight:600;color:var(--text-color-medium);list-style-position:inside;user-select:none}',
			'.h5fan-raw-body{padding-top:7px}','.h5fan-raw-hint{margin:0 0 6px;font-size:11px;color:var(--text-color-medium)}',
			'.h5fan-raw-row{display:flex;gap:6px;align-items:center}','.h5fan-raw-row .h5fan-raw-input{flex:1;min-width:0;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11.5px}','.h5fan-copy-btn{flex:none;min-height:34px;padding:4px 10px;font-size:11.5px;border-radius:8px}',
			'.h5fan-icon-btn{width:34px;height:34px;padding:0;display:inline-flex;align-items:center;justify-content:center;border-radius:9px;border:1px solid rgba(239,68,68,.25);background:rgba(239,68,68,.06);color:#dc2626;cursor:pointer}',
			'.h5fan-icon-btn:disabled{opacity:.35;cursor:not-allowed}',
			'.h5fan-btn-row{display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin-top:8px}',
			'.h5fan-btn-row .btn,.h5fan-actions .btn{display:inline-flex;align-items:center;justify-content:center;gap:6px;min-height:36px;padding:6px 12px;border-radius:9px;font-size:12.5px}',
			'.h5fan-actions{display:flex;flex-wrap:wrap;gap:8px;margin-top:auto;padding-top:12px;border-top:1px solid rgba(127,127,127,.12)}',

			/* Live strip and trip scale */
			'.h5fan-pwmstrip,.h5fan-tripscale{display:block;width:100%;height:auto;border-radius:10px;background:rgba(127,127,127,.035);padding:4px 2px}',
			'.h5fan-strip-label{fill:var(--text-color-medium,#64748b);font-size:10.5px}',
			'.h5fan-strip-value{fill:var(--text-color-high);font-size:14px;font-weight:700}',
			'.h5fan-strip-fill{fill:#0ea5e9;fill-opacity:.82;transition:width .4s ease}',
			'.h5fan-strip-target{stroke:#10b981;stroke-width:3;stroke-linecap:round}',
			'.h5fan-strip-requested{stroke:#3b82f6;stroke-width:2.4;stroke-linecap:round}',
			'.h5fan-strip-floor{stroke:#ef4444;stroke-width:2.4;stroke-dasharray:3 2}',
			'.h5fan-trip-tick{stroke:var(--text-color-high);stroke-width:1.4;opacity:.5}',
			'.h5fan-trip-cpu-line{stroke:#0ea5e9;stroke-width:2}',
			'.h5fan-trip-cpu-dot{fill:#0ea5e9;stroke:#fff;stroke-width:1.5}',
			'.h5fan-trip-cpu-text{fill:#0284c7;font-size:10.5px;font-weight:700}',
			'.h5fan-trip-ctrl-line{stroke:#f59e0b;stroke-width:1.6;stroke-dasharray:3 2}',
			'.h5fan-trip-ctrl-dot{fill:#f59e0b;stroke:#fff;stroke-width:1.2}',

			/* Tables */
			'.h5fan-tablewrap{width:100%;max-width:100%;overflow-x:auto;-webkit-overflow-scrolling:touch;border-radius:10px;border:1px solid rgba(127,127,127,.14)}',
			'.h5fan-table{width:100%;border-collapse:collapse;font-size:12px;margin:0}',
			'.h5fan-table th{padding:8px 10px;text-align:left;font-weight:600;color:var(--text-color-medium);background:rgba(127,127,127,.06);white-space:nowrap;border-bottom:1px solid rgba(127,127,127,.14)}',
			'.h5fan-table td{padding:8px 10px;border-bottom:1px solid rgba(127,127,127,.09);vertical-align:top;color:var(--text-color-high);overflow-wrap:anywhere}',
			'.h5fan-table tbody tr:last-child td{border-bottom:0}',
			'.h5fan-events-wrap{max-height:300px;overflow-y:auto}.h5fan-events-wrap .h5fan-table th{position:sticky;top:0;z-index:1}',

			/* Responsive layout and scoped LuCI footer normalization */
						'.h5fan-curve-stats{grid-template-columns:repeat(4,minmax(0,1fr));gap:8px;margin-top:4px}.h5fan-curve-stats .h5fan-kv-hint{min-height:14px}',
			'.h5fan-pane[data-h5tab="overview"]>.h5fan-panel:not(.h5fan-span12){justify-content:space-between}',
			'.h5fan-pane[data-h5tab="overview"] .h5fan-fan-stage{flex:1 1 auto;display:flex;align-items:center;justify-content:center}',
			'.h5fan-pane[data-h5tab="overview"] .h5fan-gaugebox{padding:12px 6px}',
			'.h5fan-pane[data-h5tab="control"]>.h5fan-panel:first-child .h5fan-form{flex:1 1 auto;justify-content:space-between}',
			'.h5fan-pane[data-h5tab="system"]>.h5fan-panel:first-child .h5fan-form{flex:1 1 auto;justify-content:space-between}',
			'/* Responsive layout: wide desktop, tablet, phone and narrow phone */',
			'.h5fan-curve-plot-panel{justify-content:flex-start}.h5fan-curve-plot-panel .h5fan-curve-wrap{margin-top:2px}',
			'@media(max-width:1360px){.h5fan-tempgrid{grid-template-columns:repeat(3,minmax(0,1fr))}}',
			'@media(max-width:1120px){.h5fan-span8,.h5fan-span7,.h5fan-span6,.h5fan-span5,.h5fan-span4,.h5fan-span3{grid-column:span 12}.h5fan-pane .h5fan-mhalf{grid-column:span 6}}',
			'@media(max-width:960px){.h5fan-preset-grid{grid-template-columns:minmax(0,1fr)}}',
			'@media(max-width:900px){.h5fan-tempgrid{grid-template-columns:repeat(2,minmax(0,1fr))}}',
			'#view>.h5fan~.cbi-page-actions{position:static!important;bottom:auto!important;left:auto!important;right:auto!important;width:100%!important;max-width:100%!important;margin:0 0 12px!important;padding:10px 14px!important;border:1px solid rgba(127,127,127,.14)!important;border-radius:12px!important;background:var(--background-color-high,#fff)!important;box-shadow:0 2px 8px rgba(15,23,42,.03)!important;direction:ltr!important;display:flex!important;flex-direction:row!important;flex-wrap:wrap;align-items:center;justify-content:flex-end;gap:8px}',
			'#view>.h5fan[data-h5tab="overview"]~.cbi-page-actions,#view>.h5fan[data-h5tab="monitor"]~.cbi-page-actions,#view>.h5fan[data-h5tab="diagnostics"]~.cbi-page-actions{display:none!important}',
			'#view>.h5fan~.cbi-page-actions button,#view>.h5fan~.cbi-page-actions .btn{min-height:34px;margin:0!important}#view>.h5fan~.cbi-page-actions>.cbi-button-reset{order:1}#view>.h5fan~.cbi-page-actions>.cbi-button-save{order:2}#view>.h5fan~.cbi-page-actions>.cbi-button-apply{order:3;margin-left:0!important}',
			'@media(max-width:680px){',
			'.h5fan-pane{gap:12px;margin-bottom:12px}.h5fan-pane .h5fan-mhalf,.h5fan-span8,.h5fan-span7,.h5fan-span6,.h5fan-span5,.h5fan-span4,.h5fan-span3{grid-column:span 12}',
			'.h5fan-panel{padding:13px 13px 14px;border-radius:13px;gap:10px}.h5fan-panel-title>.h5fan-icon{width:24px;height:24px;padding:4.5px}.h5fan-panel h3{font-size:14px}.h5fan-panel-sub{font-size:11.5px;line-height:1.5}',
			'.h5fan-head{padding:12px 13px;border-radius:14px;gap:10px;margin-bottom:10px}.h5fan-head-badge{width:38px;height:38px;border-radius:11px;padding:4px}.h5fan-head-main{gap:10px;flex:1 1 100%}.h5fan-head h2{font-size:16px}.h5fan-ver-chip{font-size:10.5px;padding:1px 7px}.h5fan-head-sub{font-size:11px;line-height:1.4}',
			'.h5fan-head-chips{flex-wrap:nowrap;overflow-x:auto;scrollbar-width:none;margin-top:7px;padding-bottom:1px}.h5fan-head-chips::-webkit-scrollbar{display:none}.h5fan-chip{font-size:11px;padding:2px 8px;flex:none}',
			'.h5fan-head-side{margin-left:0;width:100%;justify-content:space-between;flex-wrap:nowrap;gap:8px}.h5fan-health-pill{padding:5px 10px;font-size:12px;min-height:32px}.h5fan-head-btn{min-height:32px;padding:4px 11px;font-size:12px}',
			'.h5fan-tabs{top:50px;margin-bottom:11px;padding:4px;border-radius:12px;gap:3px}.h5fan-tab{padding:7px 11px;min-height:38px;font-size:12px;gap:5px}',
			'.h5fan-effective-curve{align-items:flex-start}.h5fan-effective-curve .h5fan-mini-pills{justify-content:flex-start}.h5fan-effective-curve .h5fan-mini-curve{height:32px}',
			'.h5fan-select-option{min-height:38px;font-size:14px}',
			'.h5fan-stats{grid-template-columns:repeat(3,minmax(0,1fr));gap:7px}.h5fan-kv{padding:8px 9px}.h5fan-kv-value{font-size:14.5px}.h5fan-kv-value.is-sm{font-size:12.5px}.h5fan-kv-label{font-size:10.5px}.h5fan-kv-hint{font-size:10px}.h5fan-kv-grid{grid-template-columns:repeat(2,minmax(0,1fr));gap:7px}.h5fan-row-key{max-width:42%}.h5fan-row{font-size:12px;padding:7px 0}',
			'.h5fan-tempgrid{grid-template-columns:minmax(0,1fr);gap:8px}.h5fan-tempitem{padding:8px 10px 4px}.h5fan-gauge-grid{gap:8px}.h5fan-gaugebox{padding:7px 4px}',
			'.h5fan-curve-wrap{padding:2px;border-radius:10px}.h5fan-preset-seg{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:6px}.h5fan-preset-item{padding:7px 4px;min-height:38px;font-size:12px}',
			'.h5fan-node-cols{display:none}.h5fan-nodes{gap:5px;margin:5px 0 3px}',
			'.h5fan-node-group .h5fan-ctrl-label{display:inline;min-width:24px;font-size:11.5px}',
			'.h5fan-node-subbar{flex-wrap:wrap;gap:8px;margin-top:6px}.h5fan-chip-btn{min-height:34px;padding:5px 12px;font-size:12px}',
			'.h5fan-btn-row .btn,.h5fan-actions .btn{min-height:34px;font-size:12px;padding:5px 10px;flex:1 1 auto}',
			'.h5fan-raw-details summary{min-height:28px;font-size:12px;padding:2px 0}.h5fan-raw-row{flex-wrap:wrap}.h5fan-raw-row .h5fan-raw-input{flex:1 1 100%;font-size:12px;min-height:38px}.h5fan-copy-btn{min-height:36px;flex:1 1 100%}',
			'.h5fan-tablewrap{border:0;background:transparent;overflow-x:visible;border-radius:0}',
			'.h5fan-table thead{display:none}.h5fan-table,.h5fan-table tbody,.h5fan-table tr{display:block;width:100%}',
			'.h5fan-table tr{border:1px solid rgba(127,127,127,.15);border-radius:12px;padding:7px 12px;margin-bottom:9px;background:var(--background-color-high,#fff);box-shadow:0 1px 3px rgba(15,23,42,.03)}',
			'.h5fan-table td{display:flex;align-items:baseline;justify-content:space-between;gap:14px;padding:6px 0;border-bottom:1px dashed rgba(127,127,127,.12);font-size:12.5px;line-height:1.45;text-align:right;overflow-wrap:anywhere}',
			'.h5fan-table td:last-child{border-bottom:0}.h5fan-table td::before{content:attr(data-label);flex:none;color:var(--text-color-medium,#64748b);font-weight:500;text-align:left}.h5fan-table td[colspan]{justify-content:center;text-align:center}.h5fan-table td[colspan]::before{content:none}.h5fan-table td .h5fan-tag{flex:none}',
			'.h5fan-events-wrap{max-height:480px;overflow-y:auto;-webkit-overflow-scrolling:touch;border-radius:12px}.h5fan-events-wrap .h5fan-table tr{display:grid;grid-template-columns:minmax(0,1fr) auto;grid-template-areas:"time level" "code code" "msg msg";gap:4px 8px;padding:9px 12px;margin-bottom:8px}.h5fan-events-wrap .h5fan-table td{display:block;padding:0;border:0;text-align:left}.h5fan-events-wrap .h5fan-table td::before{content:none}.h5fan-events-wrap .h5fan-table td:nth-child(1){grid-area:time;font-weight:600;font-variant-numeric:tabular-nums}.h5fan-events-wrap .h5fan-table td:nth-child(2){grid-area:level;text-align:right}.h5fan-events-wrap .h5fan-table td:nth-child(3){grid-area:code;font-size:11px;color:var(--text-color-medium)}.h5fan-events-wrap .h5fan-table td:nth-child(4){grid-area:msg;font-size:12px;color:var(--text-color-medium)}',
			'#view>.h5fan~.cbi-page-actions{margin:0 0 calc(20px + env(safe-area-inset-bottom,0px))!important;padding:10px!important;border-radius:12px!important;flex-direction:row!important;justify-content:flex-start;gap:7px}#view>.h5fan~.cbi-page-actions>.btn,#view>.h5fan~.cbi-page-actions>.cbi-button{flex:1 1 0;min-width:0}',
			'#view>.h5fan~.cbi-page-actions button,#view>.h5fan~.cbi-page-actions .btn{min-height:38px;font-size:12px;padding:5px 8px}',
			'.h5fan-curve-plot-panel>.h5fan-panel-sub{display:none}.h5fan-curve-plot-panel .h5fan-curve-wrap>svg{max-height:230px}',
			'.h5fan-pane{gap:10px;margin-bottom:10px}.h5fan-panel{gap:8px}.h5fan-panel-sub{margin:0;line-height:1.4}',
			'.h5fan-form{gap:8px}.h5fan-field{grid-template-columns:minmax(0,33%) minmax(0,67%);align-items:center;gap:8px}.h5fan-field-label small{display:none}.h5fan-field-label{font-size:12.5px;line-height:1.35}',
			'.h5fan-field-body input[type="number"],.h5fan-field-body input[type="text"]{min-height:34px;padding:4px 9px;font-size:14px}.h5fan-field-body .h5fan-select-trigger{min-height:34px;font-size:13px}.h5fan-field-body .h5fan-switch{min-height:34px}',
			'.h5fan-rows.is-compact .h5fan-row,.h5fan-row{padding:4.5px 0;font-size:11.5px;gap:8px}',
			'.h5fan-pane[data-h5tab="curve"] .h5fan-panel-sub{line-height:1.38;font-size:11px}',
			'.h5fan-curve-editor-panel>.h5fan-panel-sub{display:none}',
			'.h5fan-preset-seg{gap:5px;margin-bottom:2px}.h5fan-preset-item{min-height:32px;padding:4px 4px;font-size:12px}',
			'.h5fan-node-subbar{margin-top:4px;flex-wrap:nowrap}.h5fan-chip-btn{min-height:30px;padding:3px 10px;font-size:11.5px}',
			'.h5fan-node-card{padding:4px 8px;grid-template-columns:24px minmax(0,1fr) 28px;grid-template-areas:"badge temp del" "badge output del";column-gap:7px;row-gap:3px}',
			'.h5fan-node-card:not(.is-active){grid-template-areas:"badge summary del";padding-top:3px;padding-bottom:3px}',
			'.h5fan-node-card:not(.is-active)>.h5fan-node-group{display:none}',
			'.h5fan-node-card::after{display:none;content:attr(data-summary);grid-area:summary;font-size:12.5px;font-weight:600;color:var(--text-color-high);font-variant-numeric:tabular-nums;cursor:pointer}',
			'.h5fan-node-card:not(.is-active)::after{display:block}',
			'.h5fan-node-card>.h5fan-node-badge{width:22px;min-width:22px;height:20px;font-size:10.5px}',
			'.h5fan-node-card .h5fan-icon-btn{width:28px;height:28px}',
			'.h5fan-node-card .h5fan-node-group .h5fan-node-num{width:48px;height:28px;min-height:28px;font-size:13.5px}.h5fan-node-card .h5fan-node-group .h5fan-node-range{height:24px}',
			'.h5fan-curve-actions{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:6px;margin-top:6px}.h5fan-curve-actions .btn{min-height:34px;padding:4px 5px;font-size:11.5px;gap:3px;min-width:0}.h5fan-curve-actions .btn .h5fan-icon{display:none}',
			'.h5fan-curve-editor-panel .h5fan-raw-details{margin-top:6px;padding:5px 9px}',
			'.h5fan-curve-stats{grid-template-columns:repeat(4,minmax(0,1fr));gap:5px;margin-top:0}.h5fan-curve-stats .h5fan-kv{padding:6px 6px;gap:2px;border-radius:9px}.h5fan-curve-stats .h5fan-kv-value{font-size:12.5px}.h5fan-curve-stats .h5fan-kv-label{font-size:10px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.h5fan-curve-stats .h5fan-kv-hint{display:none}',
			'.h5fan-curve-plot-panel .h5fan-curve-wrap{padding:2px}.h5fan-curve-plot-panel .h5fan-curve-wrap>svg{max-height:250px}',
			'.h5fan-pane[data-h5tab="overview"] .h5fan-fan-stage svg{max-height:200px}.h5fan-pane[data-h5tab="overview"] .h5fan-gaugebox{padding:6px 3px}.h5fan-pane[data-h5tab="overview"] .h5fan-gaugebox svg{max-height:108px}',
			'.h5fan-tempitem{padding:5px 9px 3px}.h5fan-tempgrid{gap:6px}',
			'.h5fan-preset-panel>.h5fan-panel-sub{display:none}.h5fan-preset-grid{gap:8px}',
			'.h5fan-field.is-preset-curve{padding:8px 10px;gap:5px}.h5fan-field.is-preset-curve .h5fan-field-label small{display:none}.h5fan-field.is-preset-curve .h5fan-mini-curve{height:32px}.h5fan-field.is-preset-curve .h5fan-mini-pill{padding:1px 5px;font-size:10px}.h5fan-field.is-preset-curve .h5fan-preset-edit{padding:3px 7px;margin-top:2px}.h5fan-field.is-preset-curve .h5fan-preset-edit summary{min-height:22px;font-size:11px}',
			'.h5fan-pane{gap:10px;margin-bottom:10px}.h5fan-panel{padding:11px 12px 12px;gap:8px}',
			'.h5fan-row,.h5fan-pane .h5fan-row{padding:3.5px 0;font-size:11.5px;line-height:1.35}',
			'.h5fan-effective-curve{padding:6px 8px;gap:5px}.h5fan-effective-curve .h5fan-mini-curve{height:26px}.h5fan-effective-curve .h5fan-mini-pill{padding:1px 4px;font-size:9.5px}.h5fan-effective-curve .h5fan-mini-pills{gap:3px}',
			'.h5fan-actions{margin-top:2px}.h5fan-panel .h5fan-actions .btn{min-height:32px;font-size:11.5px;padding:4px 9px}',
			'.h5fan-field.is-preset-curve .h5fan-mini-curve{height:24px}.h5fan-field.is-preset-curve .h5fan-mini-pill{padding:1px 4px;font-size:9.5px}.h5fan-field.is-preset-curve .h5fan-mini-pills{gap:3px}',
			'.h5fan-tempitem{padding:4px 8px 2px}.h5fan-tempitem svg{max-height:74px}.h5fan-tempgrid{gap:5px}.h5fan-pane[data-h5tab="overview"]>.h5fan-panel:last-child>.h5fan-panel-sub{display:none}',
			'.h5fan-curve-editor-panel{padding:10px 11px 11px;gap:7px}',
			'#view>.h5fan~.cbi-page-actions .cbi-dropdown .more{display:none!important}#view>.h5fan~.cbi-page-actions>.cbi-button-apply{flex:1.6 1 0;white-space:nowrap}',
			'.h5fan-tempitem svg{max-height:70px}.h5fan-band-legend{flex-wrap:nowrap;overflow-x:auto;white-space:nowrap;font-size:10px;gap:8px}',
			'},',
			'@media(max-width:370px){.h5fan-stats{grid-template-columns:repeat(2,minmax(0,1fr))}.h5fan-node-card{column-gap:6px;padding:7px 8px}}',
			'@media(max-width:560px){.h5fan-hide-sm{display:none!important}}',
			'@media (prefers-reduced-motion:reduce){.h5fan .h5fan-mini-rotor,.h5fan .h5fan-dot-halo{animation:none!important}.h5fan .h5fan-bar-fill,.h5fan .h5fan-gauge-value{transition:none!important}}'
		].join('\n') ]);
	},

	/* ------------------------------------------------------------- chrome */

	head: function() {
		this.headHealth = E('span', { 'class': 'h5fan-health-text' }, [ xlate('h5fan:Loading…') ]);
		this.headHealthPill = E('span', { 'class': 'h5fan-health-pill is-ok' }, [
			iconSvg('shield'),
			this.headHealth
		]);
		this.headChips = E('div', { 'class': 'h5fan-head-chips' });

		var refreshButton = buttonWithIcon('refresh', xlate('h5fan:Refresh'), 'h5fan-head-btn', L.bind(function() {
			this.refresh();
		}, this));

		return E('div', { 'class': 'h5fan-head' }, [
			E('div', { 'class': 'h5fan-head-main' }, [
				E('div', { 'class': 'h5fan-head-badge' }, [ mountHeroFan() ]),
				E('div', { 'class': 'h5fan-head-titles' }, [
					E('div', { 'class': 'h5fan-title-row' }, [
						E('h2', {}, [ xlate('h5fan:H5000M cooling management') ]),
						E('span', { 'class': 'h5fan-ver-chip' }, [ 'v' + FAN_UI_VERSION ])
					]),
					E('p', { 'class': 'h5fan-head-sub' }, [ xlate('h5fan:Live controller snapshot and thermal protection') ]),
					this.headChips
				])
			]),
			E('div', { 'class': 'h5fan-head-side' }, [
				this.headHealthPill,
				refreshButton
			])
		]);
	},

	banner: function() {
		this.bannerIcon = iconSvg('alert');
		this.bannerText = E('span', { 'class': 'h5fan-banner-text' }, [ '' ]);
		this.bannerNode = E('div', { 'class': 'h5fan-banner', role: 'alert' }, [
			this.bannerIcon,
			E('div', { 'class': 'h5fan-banner-body' }, [ this.bannerText ])
		]);
		return this.bannerNode;
	},

	tabBar: function() {
		this.tabButtons = [];

		var bar = E('div', { 'class': 'h5fan-tabs', role: 'tablist', 'aria-label': xlate('h5fan:Sections') }, TABS.map(L.bind(function(tab) {
			var button = E('button', {
				'class': 'h5fan-tab',
				type: 'button',
				role: 'tab',
				'data-h5tab': tab.id,
				'aria-selected': tab.id === this.tabId ? 'true' : 'false'
			}, [
				iconSvg(tab.icon),
				E('span', { 'class': 'h5fan-tab-label' }, [ xlate(tab.label) ]),
				dotSvg('h5fan-tab-dot')
			]);

			button.addEventListener('click', L.bind(function() {
				this.selectTab(tab.id);
			}, this));

			button.addEventListener('keydown', L.bind(function(ev) {
				var index = TABS.map(function(t) { return t.id; }).indexOf(tab.id);
				if (ev.key === 'ArrowRight' || ev.key === 'ArrowLeft') {
					var next = (index + (ev.key === 'ArrowRight' ? 1 : TABS.length - 1)) % TABS.length;
					this.selectTab(TABS[next].id);
					if (this.tabButtons[next] && this.tabButtons[next].node && this.tabButtons[next].node.focus)
						this.tabButtons[next].node.focus();
					if (ev.preventDefault)
						ev.preventDefault();
				}
			}, this));

			this.tabButtons.push({ id: tab.id, node: button });
			return button;
		}, this)));

		this.tabsNode = bar;
		return bar;
	},

	restoreTab: function() {
		var hash = String(window.location.hash || '').replace('#', ''), stored;

		if (TABS.some(function(tab) {
			return tab.id === hash;
		}))
			return hash;

		try {
			stored = window.localStorage.getItem(TAB_KEY);
		} catch (err) {
			stored = null;
		}

		return TABS.some(function(tab) {
			return tab.id === stored;
		}) ? stored : 'overview';
	},

	selectTab: function(id, remember) {
		this.tabId = TABS.some(function(tab) {
			return tab.id === id;
		}) ? id : 'overview';

		if (this.rootNode && this.rootNode.setAttribute)
			this.rootNode.setAttribute('data-h5tab', this.tabId);

		this.tabButtons.forEach(L.bind(function(tab) {
			tab.node.setAttribute('aria-selected', tab.id === this.tabId ? 'true' : 'false');
		}, this));

		TABS.forEach(L.bind(function(tab) {
			var pane = this.panes[tab.id];

			if (pane)
				pane.hidden = tab.id !== this.tabId;
		}, this));

		if (this.tabId === 'curve' && typeof this.syncCurvePreview === 'function')
			this.syncCurvePreview();

		this.tabButtons.some(function(item) {
			if (item.id !== this.tabId || !item.node)
				return false;
			if (this.tabsNode && typeof this.tabsNode.scrollTo === 'function' && typeof item.node.offsetLeft === 'number') {
				var left = item.node.offsetLeft - ((this.tabsNode.clientWidth || 0) - (item.node.offsetWidth || 0)) / 2;
				try { this.tabsNode.scrollTo({ left: Math.max(0, left), behavior: 'smooth' }); } catch (ignore) {}
			}
			return true;
		}.bind(this));

		if (remember === false)
			return;

		try {
			window.localStorage.setItem(TAB_KEY, this.tabId);
		} catch (err) {
			/* Storage can be unavailable in private mode; the hash still works. */
		}

		if (window.location.hash !== '#%s'.format(this.tabId))
			window.location.hash = '#%s'.format(this.tabId);
	},

	/* ------------------------------------------------------------ widgets */

field: function(key) {
		var spec = OPTIONS[key], body = E('div', { 'class': 'h5fan-field-body' });
		var wrap = E('div', { 'class': 'h5fan-field' }, [
			E('div', { 'class': 'h5fan-field-label' }, [
				E('span', {}, [ xlate(spec.label) ]),
				spec.hint ? E('small', {}, [ xlate(spec.hint) ]) : null
			]),
			body
		]);

		this.widgetInput = this.widgetInput || {};
		this.widgetError = this.widgetError || {};

		if (spec.kind === 'switch') {
			var checked = this.values[key] === '1';
			var checkbox = E('input', { type: 'checkbox' });
			checkbox.checked = checked;
			checkbox.setAttribute('aria-label', xlate(spec.label));

			var switchSvg = svgEl('svg', {
				viewBox: '0 0 46 26', 'class': 'h5fan-switch-svg', 'aria-hidden': 'true', focusable: 'false'
			}, [
				svgEl('rect', { x: '0', y: '0', width: '46', height: '26', rx: '13', 'class': 'h5fan-switch-rail' }),
				svgEl('circle', { cx: '13', cy: '13', r: '10', 'class': 'h5fan-switch-knob' })
			]);
			var switchLabel = E('span', { 'class': 'h5fan-switch-label' }, [ checked ? xlate('h5fan:Enabled') : xlate('h5fan:Disabled') ]);
			this.switchLabels = this.switchLabels || {};
			this.switchLabels[key] = switchLabel;

			checkbox.addEventListener('change', L.bind(function() {
				this.values[key] = checkbox.checked ? '1' : '0';
				switchLabel.textContent = checkbox.checked ? xlate('h5fan:Enabled') : xlate('h5fan:Disabled');
				this.afterChange(key);
				this.validateOption(key, true);
				this.markDirty();
			}, this));

			body.appendChild(E('label', { 'class': 'h5fan-switch' }, [ checkbox, switchSvg, switchLabel ]));
			this.widgetInput[key] = checkbox;
		} else if (spec.kind === 'select') {
			var select = E('select', { 'class': 'h5fan-select-native', 'aria-label': xlate(spec.label), tabindex: '-1' }, spec.choices.map(function(choice) {
				return E('option', { value: choice[0] }, [ xlate(choice[1]) ]);
			}));
			select.value = this.values[key];

			var text = E('span', { 'class': 'h5fan-select-text' });
			var caret = svgEl('svg', {
				viewBox: '0 0 16 16', 'class': 'h5fan-select-caret', 'aria-hidden': 'true', focusable: 'false'
			}, [ svgEl('path', { d: 'M4 6l4 4 4-4' }) ]);
			var trigger = E('button', {
				type: 'button', 'class': 'h5fan-select-trigger',
				'aria-haspopup': 'listbox', 'aria-expanded': 'false', 'aria-label': xlate(spec.label)
			}, [ text, caret ]);

			var labelFor = function(value) {
				for (var i = 0; i < spec.choices.length; i++) {
					if (spec.choices[i][0] === value)
						return xlate(spec.choices[i][1]);
				}
				return String(value == null ? '' : value);
			};

			var options = [], menu = E('div', {
				'class': 'h5fan-select-menu', role: 'listbox', 'hidden': 'hidden',
				'aria-label': xlate(spec.label)
			}, spec.choices.map(function(choice) {
				var mark = svgEl('svg', {
					viewBox: '0 0 16 16', 'class': 'h5fan-select-mark', 'aria-hidden': 'true', focusable: 'false'
				}, [ svgEl('path', { d: 'M3.5 8.5l3 3 6-6' }) ]);
				var item = E('button', {
					type: 'button', 'class': 'h5fan-select-option', role: 'option',
					'data-value': choice[0], 'aria-selected': 'false'
				}, [ mark, E('span', {}, [ xlate(choice[1]) ]) ]);
				options.push(item);
				return item;
			}));

			var closeMenu = L.bind(function() {
				menu.hidden = true;
				menu.setAttribute('hidden', 'hidden');
				trigger.setAttribute('aria-expanded', 'false');
				if (this._selectOutsideClick) {
					if (document.removeEventListener)
						document.removeEventListener('click', this._selectOutsideClick);
					this._selectOutsideClick = null;
				}
			}, this);

			var openMenu = L.bind(function() {
				(this.selectMenus || []).forEach(function(item) {
					if (item !== closeMenu) item();
				});
				menu.hidden = false;
				if (menu.removeAttribute)
					menu.removeAttribute('hidden');
				trigger.setAttribute('aria-expanded', 'true');
				if (document.addEventListener) {
					this._selectOutsideClick = function(ev) {
						var target = ev && ev.target;
						if (target && target !== trigger && target !== menu
							&& !(menu.contains && menu.contains(target))
							&& target.parentNode !== menu)
							closeMenu();
					};
					document.addEventListener('click', this._selectOutsideClick);
				}
			}, this);

			var syncSelect = L.bind(function() {
				select.value = this.values[key];
				text.textContent = labelFor(this.values[key]);
				options.forEach(function(item) {
					var active = item.getAttribute('data-value') === String(this.values[key]);
					item.setAttribute('aria-selected', active ? 'true' : 'false');
				}, this);
			}, this);

			var choose = L.bind(function(value) {
				this.values[key] = value;
				select.value = value;
				syncSelect();
				closeMenu();
				this.afterChange(key);
				this.validateOption(key, true);
				this.markDirty();
			}, this);

			options.forEach(function(item) {
				item.addEventListener('click', function() {
					choose(item.getAttribute('data-value'));
				});
				item.addEventListener('keydown', function(ev) {
					var k = ev && ev.key, idx = options.indexOf(item);
					if (k === 'ArrowDown' || k === 'ArrowUp') {
						if (ev.preventDefault) ev.preventDefault();
						options[(idx + (k === 'ArrowDown' ? 1 : options.length - 1)) % options.length].focus();
					}
					else if (k === 'Escape') {
						closeMenu();
						if (trigger.focus) trigger.focus();
					}
				});
			});

			trigger.addEventListener('click', function() {
				if (trigger.getAttribute('aria-expanded') === 'true')
					closeMenu();
				else
					openMenu();
			});

			trigger.addEventListener('keydown', function(ev) {
				var k = ev && ev.key;
				if (k === 'ArrowDown' || k === 'ArrowUp' || k === 'Enter' || k === ' ') {
					if (ev.preventDefault) ev.preventDefault();
					openMenu();
					var active = options.filter(function(item) {
						return item.getAttribute('aria-selected') === 'true';
					})[0] || options[0];
					if (active && active.focus) active.focus();
				}
				else if (k === 'Escape') {
					closeMenu();
				}
			});

			this.selectMenus = this.selectMenus || [];
			this.selectMenus.push(closeMenu);
			this.selectSync = this.selectSync || {};
			this.selectSync[key] = syncSelect;
			syncSelect();

			body.appendChild(E('div', { 'class': 'h5fan-select' }, [ select, trigger, menu ]));
			this.widgetInput[key] = select;
		} else if (spec.kind === 'slider') {
			var range = E('input', { type: 'range', min: spec.min, max: spec.max, step: '1' });
			range.value = this.values[key];
			this.sliderLabels = this.sliderLabels || {};
			var badge = E('span', { 'class': 'h5fan-slider-badge' }, [ '' ]);
			this.sliderLabels[key] = badge;

			var syncBadge = function(raw) {
				var n = num(raw);
				badge.textContent = n === null ? String(raw || '') : String(n) + ' · ' + percentOfPwm(n) + '%';
			};
			syncBadge(this.values[key]);

			range.addEventListener('input', L.bind(function() {
				this.values[key] = range.value;
				syncBadge(range.value);
				this.afterChange(key);
				this.validateOption(key, true);
				this.markDirty();
			}, this));

			body.appendChild(E('div', { 'class': 'h5fan-slider-row' }, [ range, badge ]));
			this.widgetInput[key] = range;
		} else {
			var input = E('input', {
				type: (spec.kind === 'number' || spec.kind === 'int') ? 'number' : 'text',
				min: spec.min !== undefined ? String(spec.min) : null,
				max: spec.max !== undefined ? String(spec.max) : null,
				step: (spec.kind === 'number' || spec.kind === 'int') ? '1' : null,
				inputmode: (spec.kind === 'number' || spec.kind === 'int') ? 'numeric' : null,
				'aria-label': xlate(spec.label)
			});
			input.value = this.values[key];

			input.addEventListener('input', L.bind(function() {
				this.values[key] = input.value;
				this.afterChange(key);

				/* Clear a stale error as soon as the text becomes valid; show full errors on blur. */
				if (!this.validateOption(key, false))
					this.validateOption(key, true);

				if (spec.tab === 'system' && spec.kind === 'curve')
					this.paintPresetCurvePreview(key);

				this.markDirty();
			}, this));
			input.addEventListener('change', L.bind(function() {
				this.values[key] = input.value;
				this.validateOption(key, true);
			}, this));

			body.appendChild(input);
			this.widgetInput[key] = input;
		}

		var error = E('div', { 'class': 'h5fan-error', hidden: true }, [ '' ]);
		this.widgetError[key] = error;
		body.appendChild(error);

		if (spec.tab === 'system' && spec.kind === 'curve')
			this.decoratePresetCurveField(key, wrap, body, input, error);

		return wrap;
	},

	decoratePresetCurveField: function(key, wrap, body, input, error) {
		remove(input);
		remove(error);

		var preview = E('div', { 'class': 'h5fan-preset-preview' });
		var details = E('details', { 'class': 'h5fan-raw-details h5fan-preset-edit' }, [
			E('summary', {}, [ xlate('h5fan:Raw curve string (advanced)') ]),
			E('div', { 'class': 'h5fan-raw-row' }, [ input, error ])
		]);

		body.appendChild(preview);
		body.appendChild(details);
		wrap.setAttribute('class', 'h5fan-field is-preset-curve');

		this.presetCurveViews = this.presetCurveViews || {};
		this.presetCurveViews[key] = preview;
		this.paintPresetCurvePreview(key);
	},

	paintPresetCurvePreview: function(key) {
		var view = this.presetCurveViews && this.presetCurveViews[key];

		if (!view)
			return;

		clear(view);
		var parsed = parseCurve(this.values[key]);

		if (parsed.error) {
			view.appendChild(E('div', { 'class': 'h5fan-error' }, [ parsed.error ]));
			return;
		}

		view.appendChild(miniCurveSvg(parsed.points));
		view.appendChild(miniPills(parsed.points));
	},

	paintPresetCurvePreviews: function() {
		var key;
		for (key in (this.presetCurveViews || {}))
			this.paintPresetCurvePreview(key);
	},

	afterChange: function(key) {
		if (key === 'curve_custom' && !this._syncingCurveRaw) {
			var parsed = parseCurve(this.values.curve_custom);
			if (!parsed.error) {
				this._syncingCurveRaw = true;
				this.editingCurveKey = 'curve_custom';
				this.editorFromSpec(this.values.curve_custom, true);
				this._syncingCurveRaw = false;
			}
		}

		if (key === 'curve') {
			this.editingCurveKey = CURVE_OPTION[this.values.curve] || CURVE_OPTION.custom;
			var profileSpec = this.values[this.editingCurveKey];
			this.editorFromSpec(parseCurve(profileSpec).error ? OPTIONS[this.editingCurveKey].def : profileSpec, false);
			this.renderPresets();
		} else if (key === 'curve_custom') {
			this.syncCurvePreview();
		}
	},

	validateOption: function(key, show) {
		var spec = OPTIONS[key], value = this.values[key], message = null;

		if (spec.kind === 'switch')
			message = (value === '0' || value === '1') ? null : xlate('h5fan:Choose enabled or disabled.');
		else if (spec.kind === 'select')
			message = spec.choices.some(function(choice) {
				return choice[0] === value;
			}) ? null : xlate('h5fan:Pick one of the listed values.');
		else if (spec.kind === 'curve')
			message = parseCurve(value).error;
		else {
			var parsed = num(value);

			if (parsed === null || String(parsed) !== String(value).trim() || parsed < spec.min || parsed > spec.max)
				message = xlate('h5fan:%s must be a whole number between %s and %s.').format(xlate(spec.label), spec.min, spec.max);
		}

		if (show !== false && this.widgetError && this.widgetError[key]) {
			this.widgetError[key].hidden = !message;
			this.widgetError[key].textContent = message || '';
		}

		if (show !== false && this.widgetInput && this.widgetInput[key])
			this.widgetInput[key].setAttribute('aria-invalid', message ? 'true' : 'false');

		return message;
	},

	validateAll: function() {
		var problems = [], key;

		for (key in OPTIONS) {
			var message = this.validateOption(key, true);

			if (message)
				problems.push('%s: %s'.format(xlate(OPTIONS[key].label), message));
		}

		return problems;
	},

	markDirty: function() {
		var dirtyKeys = this.dirtyKeys(), byTab = {}, key;

		TABS.forEach(function(tab) {
			byTab[tab.id] = false;
		});

		for (key in OPTIONS) {
			if (this.values[key] !== this.original[key])
				byTab[OPTIONS[key].tab] = true;
		}

		this.tabButtons.forEach(function(tab) {
			tab.node.setAttribute('data-dirty', byTab[tab.id] ? '1' : '0');
		});

		this.dirty = dirtyKeys;
	},

	dirtyKeys: function() {
		var keys = [], key;

		for (key in OPTIONS) {
			if (this.values[key] !== this.original[key])
				keys.push(key);
		}

		return keys;
	},

	/* --------------------------------------------------------------- panes */

/* --------------------------------------------------------- pane builders */

	buildPanes: function() {
		this.panes = {};
		this.charts = {
			fan: mountFanDiagram(),
			output: mountGauge(xlate('h5fan:Applied output')),
			target: mountGauge(xlate('h5fan:Target output')),
			curve: mountCurveChart()
		};
		this.pwmStrip = mountPwmStrip();
		this.tripScale = mountTripScale();
		this.allBars = [];
		this.widgetInput = {};
		this.widgetError = {};
		this.selectSync = {};
		this.selectMenus = [];

		TABS.forEach(function(tab) {
			this.panes[tab.id] = E('div', {
				'class': 'h5fan-pane',
				'data-h5tab': tab.id,
				role: 'tabpanel'
			});
		}, this);

		this.buildOverview();
		this.buildControl();
		this.buildCurve();
		this.buildMonitor();
		this.buildSystem();
		this.buildDiagnostics();

		return TABS.map(function(tab) { return this.panes[tab.id]; }, this);
	},

	buildOverview: function() {
		var pane = this.panes.overview, stats = {};
		this.stats = stats;

		[
			[ 'reason', xlate('h5fan:Control reason') ],
			[ 'control', xlate('h5fan:Control temperature') ],
			[ 'requested', xlate('h5fan:Requested') ],
			[ 'target', xlate('h5fan:Target') ],
			[ 'actual', xlate('h5fan:Register readback') ],
			[ 'floor', xlate('h5fan:Kernel floor') ]
		].forEach(function(spec) {
			var value = E('div', { 'class': 'h5fan-kv-value' }, [ '\u2014' ]);
			var hint = E('div', { 'class': 'h5fan-kv-hint' }, [ '' ]);

			stats[spec[0]] = {
				value: value, hint: hint,
				set: function(text, note, tone) {
					value.textContent = text;
					value.className = 'h5fan-kv-value%s'.format(tone ? ' is-%s'.format(tone) : '');
					hint.textContent = note || '';
				}
			};

			stats[spec[0]].node = E('div', { 'class': 'h5fan-kv' }, [
				E('div', { 'class': 'h5fan-kv-label' }, [ spec[1] ]), value, hint
			]);
		});

		this.overviewBadges = E('div', { 'class': 'h5fan-badges' });
		this.overviewRows = E('div', { 'class': 'h5fan-rows' });

		pane.appendChild(E('div', { 'class': 'h5fan-panel h5fan-span4 h5fan-mhalf' }, [
			panelTitle(xlate('h5fan:Fan'), 'fan'),
			E('div', { 'class': 'h5fan-fan-stage' }, [ this.charts.fan ]),
			E('p', { 'class': 'h5fan-caption' }, [ xlate('h5fan:Schematic only. The animation follows the applied output, it is not a measured speed.') ])
		]));

		pane.appendChild(E('div', { 'class': 'h5fan-panel h5fan-span4 h5fan-mhalf' }, [
			panelTitle(xlate('h5fan:Outputs'), 'gauge'),
			E('div', { 'class': 'h5fan-gauge-grid' }, [
				E('div', { 'class': 'h5fan-gaugebox' }, [
					E('div', { 'class': 'h5fan-gauge-title' }, [ iconSvg('gauge'), xlate('h5fan:Applied output') ]),
					this.charts.output
				]),
				E('div', { 'class': 'h5fan-gaugebox' }, [
					E('div', { 'class': 'h5fan-gauge-title' }, [ iconSvg('layers'), xlate('h5fan:Target output') ]),
					this.charts.target
				])
			]),
			E('div', { 'class': 'h5fan-stats' }, [
				stats.requested.node, stats.actual.node, stats.floor.node
			])
		]));

		pane.appendChild(E('div', { 'class': 'h5fan-panel h5fan-span4' }, [
			panelTitle(xlate('h5fan:Status'), 'pulse', this.overviewBadges),
			this.overviewRows,
			E('div', { 'class': 'h5fan-stats is-two' }, [
				stats.control.node, stats.reason.node
			])
		]));

		this.overviewBars = this.mountBars(E('div', { 'class': 'h5fan-tempgrid' }));

		pane.appendChild(E('div', { 'class': 'h5fan-panel h5fan-span12' }, [
			panelTitle(xlate('h5fan:Temperatures'), 'thermo'),
			E('div', { 'class': 'h5fan-band-legend' }, [
				E('span', {}, [ dotSvg('h5fan-dotmark is-ok'), xlate('h5fan:Normal') ]),
				E('span', {}, [ dotSvg('h5fan-dotmark is-watch'), xlate('h5fan:Watch band') ]),
				E('span', {}, [ dotSvg('h5fan-dotmark is-hot'), xlate('h5fan:Hot band') ]),
				E('span', {}, [ dotSvg('h5fan-dotmark is-critical'), xlate('h5fan:Critical band') ])
			]),
			this.overviewBars
		]));
	},

	mountBars: function(container) {
		this.allBars = this.allBars || [];

		SENSOR_SLOTS.forEach(L.bind(function(slot) {
			var chart = mountTempBar(slot);
			this.allBars.push({ id: slot.id, chart: chart });
			container.appendChild(E('div', { 'class': 'h5fan-node h5fan-tempitem' }, [ chart ]));
		}, this));

		return container;
	},

	buildControl: function() {
		var pane = this.panes.control, fields = E('div', { 'class': 'h5fan-form' });

		[ 'enabled', 'mode', 'curve', 'manual_pwm', 'start_pwm', 'start_boost_ms' ].forEach(L.bind(function(key) {
			fields.appendChild(this.field(key));
		}, this));

		this.controlRows = E('div', { 'class': 'h5fan-rows' });

		pane.appendChild(E('div', { 'class': 'h5fan-panel h5fan-span6' }, [
			panelTitle(xlate('h5fan:Fan control'), 'sliders'),
			fields
		]));

		pane.appendChild(E('div', { 'class': 'h5fan-panel h5fan-span6' }, [
			panelTitle(xlate('h5fan:Live output'), 'pulse'),
			E('div', { 'class': 'h5fan-strip-box' }, [ this.pwmStrip ]),
			this.controlRows,
			E('div', { 'class': 'h5fan-actions' }, [
				buttonWithIcon('play', xlate('h5fan:Apply now'), 'btn cbi-button-positive', L.bind(this.runApply, this)),
				buttonWithIcon('refresh', xlate('h5fan:Refresh'), 'btn', L.bind(this.refresh, this)),
				buttonWithIcon('restart', xlate('h5fan:Restart service'), 'btn cbi-button-negative', L.bind(this.confirmRestart, this))
			]),
			E('p', { 'class': 'h5fan-note' }, [
				xlate('h5fan:Apply runs one control cycle immediately. The controller reloads its configuration by itself, so saving never restarts the service.')
			])
		]));
	},

	buildCurve: function() {
		var pane = this.panes.curve;

		this.nodeList = E('div', { 'class': 'h5fan-nodes' });
		this.nodeControls = [];
		this.nodeError = E('div', { 'class': 'h5fan-error', hidden: true }, [ '' ]);
		this.presetSeg = E('div', { 'class': 'h5fan-preset-seg', id: 'h5fan-preset-seg', role: 'radiogroup' });
		this.presetBuilt = false;
		this.presetInputs = [];
		this.nodeCountLabel = E('span', { 'class': 'h5fan-node-count' }, [ '' ]);

		this.addPointButton = buttonWithIcon('plus', xlate('h5fan:Add point'), 'btn h5fan-primary-btn', L.bind(this.addCurvePoint, this));
		this.removeLastButton = buttonWithIcon('trash', xlate('h5fan:Remove last'), 'btn h5fan-btn-subtle', L.bind(this.removeLastPoint, this));

		pane.appendChild(E('div', { 'class': 'h5fan-panel h5fan-span6 h5fan-curve-plot-panel' }, [
			panelTitle(xlate('h5fan:Effective curve'), 'curve'),
			E('p', { 'class': 'h5fan-panel-sub' }, [
				xlate('h5fan:The line is sampled once per degree with the same integer arithmetic the controller uses. Drag the circular handles or double-click the plot to edit.')
			]),
			E('div', { 'class': 'h5fan-curve-wrap' }, [ this.charts.curve ]),
			this.curveSummaryGrid = E('div', { 'class': 'h5fan-stats h5fan-curve-stats' })
		]));

		this.curveEditorTitle = E('h3', {}, [ xlate('h5fan:Curve nodes') ]);
		this.rawCurveInput = E('input', { type: 'text', 'class': 'cbi-input-text h5fan-raw-input', 'aria-label': xlate('h5fan:Curve points') });
		this.rawCurveInput.addEventListener('input', function(ev) {
			var key = this.editingCurveKey || 'curve_custom';
			var spec = ev.target.value;
			var parsed = parseCurve(spec);

			this.values[key] = spec;
			if (this.widgetInput[key])
				this.widgetInput[key].value = spec;

			if (!parsed.error) {
				this._syncingCurveRaw = true;
				this.editorFromSpec(spec, true);
				this._syncingCurveRaw = false;
			}

			if (this.nodeError) {
				this.nodeError.textContent = parsed.error || '';
				this.nodeError.hidden = !parsed.error;
			}
			this.validateOption(key, true);
			this.markDirty();
			this.syncCurvePreview();
		}.bind(this));

		var spaceButton = E('button', {
			type: 'button', 'class': 'h5fan-chip-btn', title: xlate('h5fan:Even temperature spacing')
		}, [ iconSvg('curve'), E('span', {}, [ xlate('h5fan:Even temperature spacing') ]) ]);
		spaceButton.addEventListener('click', L.bind(this.spaceCurvePoints, this));

		var copyButton = E('button', { type: 'button', 'class': 'btn h5fan-copy-btn' }, [ xlate('h5fan:Copy') ]);
		copyButton.addEventListener('click', L.bind(function() {
			var text = this.rawCurveInput.value || '';
			var done = function() {
				copyButton.textContent = xlate('h5fan:Copied');
				if (typeof setTimeout === 'function')
					setTimeout(function() { copyButton.textContent = xlate('h5fan:Copy'); }, 1400);
			};
			if (typeof navigator !== 'undefined' && navigator.clipboard && navigator.clipboard.writeText)
				navigator.clipboard.writeText(text).then(done, done);
			else {
				if (this.rawCurveInput.select) this.rawCurveInput.select();
				done();
			}
		}, this));

		pane.appendChild(E('div', { 'class': 'h5fan-panel h5fan-span6 h5fan-curve-editor-panel' }, [
			E('div', { 'class': 'h5fan-panel-head' }, [
				E('div', { 'class': 'h5fan-panel-title' }, [ iconSvg('sliders'), this.curveEditorTitle ])
			]),
			E('p', { 'class': 'h5fan-panel-sub' }, [
				xlate('h5fan:Drag handles on the chart or double-click empty space to add a point; the controls below update live. Changes apply only after Save.')
			]),
			this.presetSeg,
			E('div', { 'class': 'h5fan-node-subbar' }, [
				this.nodeCountLabel,
				spaceButton
			]),
			E('div', { 'class': 'h5fan-node-cols', 'aria-hidden': 'true' }, [
				E('span', {}, [ '#' ]),
				E('span', {}, [ xlate('h5fan:Temperature °C') ]),
				E('span', {}, [ xlate('h5fan:Output %') ]),
				E('span')
			]),
			this.nodeList,
			this.nodeError,
			E('div', { 'class': 'h5fan-btn-row h5fan-curve-actions' }, [
				this.addPointButton,
				buttonWithIcon('refresh', xlate('h5fan:Restore default curve'), 'btn', L.bind(this.resetCustomCurve, this)),
				this.removeLastButton
			]),
			E('details', { 'class': 'h5fan-raw-details' }, [
				E('summary', {}, [ xlate('h5fan:Raw curve string (advanced)') ]),
				E('div', { 'class': 'h5fan-raw-body' }, [
					E('p', { 'class': 'h5fan-raw-hint' }, [
						xlate('h5fan:Only needed when pasting a curve string directly. Sliders and chart editing update it automatically.')
					]),
					E('div', { 'class': 'h5fan-raw-row' }, [ this.rawCurveInput, copyButton ])
				])
			]),
		]));

		if (this.charts && this.charts.curve) {
			this.charts.curve.h5onNodeDrag = L.bind(this.dragCurvePoint, this);
			this.charts.curve.h5onAddPoint = L.bind(function(temp, percent) {
				this.insertCurvePoint(temp, percent);
			}, this);
			this.charts.curve.h5onNodeFocus = L.bind(function(index) {
				this.highlightNode(index);
			}, this);
		}

		this.renderPresets();
	},

	buildMonitor: function() {
		var pane = this.panes.monitor;
		this.monitorBody = E('tbody');

		this.monitorTable = E('table', { 'class': 'h5fan-table' }, [
			E('thead', {}, [
				E('tr', {}, [
					E('th', { scope: 'col' }, [ xlate('h5fan:Sensor') ]),
					E('th', { scope: 'col' }, [ xlate('h5fan:Value') ]),
					E('th', { scope: 'col' }, [ xlate('h5fan:State') ]),
					E('th', { scope: 'col', 'class': 'h5fan-hide-sm' }, [ xlate('h5fan:Source') ]),
					E('th', { scope: 'col' }, [ xlate('h5fan:Updated') ]),
					E('th', { scope: 'col' }, [ xlate('h5fan:Detail') ])
				])
			]),
			this.monitorBody
		]);

		pane.appendChild(E('div', { 'class': 'h5fan-panel h5fan-span12' }, [
			panelTitle(xlate('h5fan:Temperature monitor'), 'thermo'),
			E('p', { 'class': 'h5fan-panel-sub' }, [
				xlate('h5fan:Native thermal and hwmon readings win; the vendor radio query is only a bounded fallback. The colour bands are this project’s own reference ranges, not a vendor specification.')
			]),
			this.mountBars(E('div', { 'class': 'h5fan-tempgrid' })),
			E('div', { 'class': 'h5fan-tablewrap' }, [ this.monitorTable ])
		]));
	},

	buildSystem: function() {
		var pane = this.panes.system, fields = E('div', { 'class': 'h5fan-form' });

		[ 'temp_source', 'interval', 'hysteresis', 'down_delay', 'fail_pwm' ].forEach(L.bind(function(key) {
			fields.appendChild(this.field(key));
		}, this));

		this.systemRows = E('div', { 'class': 'h5fan-rows' });

		pane.appendChild(E('div', { 'class': 'h5fan-panel h5fan-span6' }, [
			panelTitle(xlate('h5fan:Sampling and safety'), 'settings'), fields
		]));

		pane.appendChild(E('div', { 'class': 'h5fan-panel h5fan-span6' }, [
			panelTitle(xlate('h5fan:Effective values'), 'layers'),
			E('p', { 'class': 'h5fan-panel-sub' }, [
				xlate('h5fan:What the controller is using right now, after validation and clamping.')
			]),
			this.systemRows,
			E('div', { 'class': 'h5fan-actions' }, [
				buttonWithIcon('trash', xlate('h5fan:Restore all defaults'), 'btn cbi-button-negative', L.bind(this.confirmFactoryDefaults, this))
			])
		]));

		var presetGrid = E('div', { 'class': 'h5fan-preset-grid' });
		[ 'curve_silent', 'curve_balanced', 'curve_performance' ].forEach(L.bind(function(key) {
			presetGrid.appendChild(this.field(key));
		}, this));

		pane.appendChild(E('div', { 'class': 'h5fan-panel h5fan-span12 h5fan-preset-panel' }, [
			panelTitle(xlate('h5fan:Preset curves'), 'curve'),
			E('p', { 'class': 'h5fan-panel-sub' }, [
				xlate('h5fan:Temperature curves used by the Quiet, Balanced and Performance profiles. Expand the raw string only for direct text editing.')
			]),
			presetGrid
		]));
	},

	buildDiagnostics: function() {
		var pane = this.panes.diagnostics;
		this.diagRows = E('div', { 'class': 'h5fan-rows is-compact' });
		this.protectRows = E('div', { 'class': 'h5fan-rows is-compact' });
		this.issueBox = E('div', { 'class': 'h5fan-rows is-compact' }, [ E('p', { 'class': 'h5fan-note' }, [ xlate('h5fan:Loading…') ]) ]);
		this.eventBody = E('tbody');
		this.eventLimit = 12;

		this.eventToggle = E('button', {
			type: 'button', 'class': 'btn cbi-button-link h5fan-event-toggle'
		}, [ xlate('h5fan:Show all events') ]);
		this.eventToggle.addEventListener('click', L.bind(function() {
			this.eventLimit = this.eventLimit === 12 ? 40 : 12;
			this.eventToggle.textContent = this.eventLimit === 12
				? xlate('h5fan:Show all events') : xlate('h5fan:Show fewer events');
			this.paintDiagnostics();
		}, this));

		this.eventTable = E('table', { 'class': 'h5fan-table' }, [
			E('thead', {}, [
				E('tr', {}, [
					E('th', { scope: 'col' }, [ xlate('h5fan:Time') ]),
					E('th', { scope: 'col' }, [ xlate('h5fan:Level') ]),
					E('th', { scope: 'col' }, [ xlate('h5fan:Code') ]),
					E('th', { scope: 'col' }, [ xlate('h5fan:Message') ])
				])
			]),
			this.eventBody
		]);

		pane.appendChild(E('div', { 'class': 'h5fan-panel h5fan-span5' }, [
			panelTitle(xlate('h5fan:Controller'), 'cpu'),
			this.diagRows,
			E('div', { 'class': 'h5fan-subsection' }, [
				E('div', { 'class': 'h5fan-subsection-title' }, [
					iconSvg('layers'), E('span', {}, [ xlate('h5fan:Configuration check') ])
				]),
				E('p', { 'class': 'h5fan-panel-sub' }, [
					xlate('h5fan:Corrections the controller applied while reading the configuration file.')
				]),
				this.issueBox
			])
		]));

		pane.appendChild(E('div', { 'class': 'h5fan-panel h5fan-span7' }, [
			panelTitle(xlate('h5fan:Kernel protection'), 'shield'),
			E('p', { 'class': 'h5fan-panel-sub' }, [
				xlate('h5fan:Read-only view of the thermal zone, its governor and the trip points the firmware declares.')
			]),
			this.tripScale,
			this.protectRows
		]));

		pane.appendChild(E('div', { 'class': 'h5fan-panel h5fan-span12' }, [
			panelTitle(xlate('h5fan:Recent events'), 'clock', this.eventToggle),
			E('div', { 'class': 'h5fan-tablewrap h5fan-events-wrap' }, [ this.eventTable ])
		]));
	},

render: function() {
		var root = E('div', { 'class': 'h5fan', 'data-h5tab': 'overview' });

		this.editorPoints = [];
		this._syncingCurveRaw = false;
		this.rootNode = root;

		root.appendChild(this.styleNode());
		root.appendChild(this.head());
		root.appendChild(this.banner());
		root.appendChild(this.tabBar());
		this.buildPanes().forEach(function(pane) {
			root.appendChild(pane);
		});

		this.editingCurveKey = CURVE_OPTION[this.values.curve] || CURVE_OPTION.balanced;
		this.editorFromSpec(this.values[this.editingCurveKey], true);
		this.renderPresets();

		this.tabId = this.restoreTab();
		this.selectTab(this.tabId, false);
		this.markDirty();
		this.paint();

		window.addEventListener('hashchange', L.bind(function() {
			this.selectTab(this.restoreTab(), false);
		}, this));

		poll.add(L.bind(function() {
			return this.refresh().then(L.bind(function() {
				/* Keep unsaved edits visible: only refresh non-dirty fields. */
				this.restoreWidgetValues();
			}, this));
		}, this), REFRESH_SECONDS);

		this.rootNode = root;
		return root;
	},

	restoreWidgetValues: function() {
		var key;

		for (key in OPTIONS) {
			if (this.values[key] === this.original[key]) {
				this.syncWidget(key);
			}
		}

		this.renderPresets();
	},

	refresh: function() {
		return this.fetchStatus().then(L.bind(function() {
			this.paint();
		}, this));
	},

	/* --------------------------------------------------------------- paint */

	paint: function() {
		if (!this.status) {
			this.paintError();
			return;
		}

		this.paintHead();
		this.paintLiveState();
		this.paintOverview();
		this.paintMonitor();
		this.paintSystem();
		this.paintDiagnostics();
		this.syncCurvePreview();
		this.renderPresets();
		this.paintPresetCurvePreviews();
		this.paintError();
	},

	paintHead: function() {
		var controller = this.controller(), tone = healthTone(controller.health);
		var fan = this.fanState(), thermal = this.thermal(), settings = this.settings();
		var live = known(fan.pwm_value) ? fan.pwm_value : fan.applied_pwm;

		this.headHealth.textContent = healthName(controller.health);
		this.headHealthPill.setAttribute('class', 'h5fan-health-pill is-%s'.format(tone));

		if (this.headChips) {
			clear(this.headChips);

			var chips = [
				{ icon: 'sliders', text: this.modeName(settings.mode) },
				{ icon: 'thermo', text: formatTemp(this.status.control ? this.status.control.temp_c : null) },
				{ icon: 'fan', text: known(live) ? String(percentOfPwm(live)) + '%' : '—' }
			];
			if (thermal.floor_pwm > 0)
				chips.push({ icon: 'shield', text: '%s %d%%'.format(xlate('h5fan:Kernel floor'), percentOfPwm(thermal.floor_pwm)) });

			chips.forEach(function(chip) {
				this.headChips.appendChild(E('span', { 'class': 'h5fan-chip' }, [ iconSvg(chip.icon), E('span', {}, [ chip.text ]) ]));
			}, this);
		}
	},

	paintError: function() {
		if (!this.bannerNode)
			return;

		if (this.bannerText && this.bannerText.parentNode === this.bannerNode || (this.bannerText && this.bannerText.parentNode)) {
			this.bannerText.textContent = this.fetchError
				? xlate('h5fan:Reading the controller failed') + ': ' + this.fetchError + ' · ' + (this.status ? xlate('h5fan:Showing the last successful reading.') : xlate('h5fan:No data available yet.'))
				: '';
			this.bannerNode.setAttribute('class', this.fetchError ? 'h5fan-banner is-shown' : 'h5fan-banner');
			return;
		}

		clear(this.bannerNode);
		if (!this.fetchError) {
			this.bannerNode.setAttribute('class', 'h5fan-banner');
			return;
		}
		this.bannerNode.setAttribute('class', 'h5fan-banner is-shown');
		this.bannerNode.appendChild(E('strong', {}, [ xlate('h5fan:Reading the controller failed') + ': ' + this.fetchError ]));
		this.bannerNode.appendChild(E('div', {}, [ this.status ? xlate('h5fan:Showing the last successful reading.') : xlate('h5fan:No data available yet.') ]));
	},

	paintLiveState: function() {
		var fan = this.fanState(), thermal = this.thermal(), controller = this.controller();
		var settings = this.settings(), rows = [];
		var applied = known(fan.applied_pwm) ? fan.applied_pwm : null;
		var live = known(fan.pwm_value) ? fan.pwm_value : applied;

		rows.push([ xlate('h5fan:Control reason'), textValue(reasonName(fan.reason)) ]);
		rows.push([ xlate('h5fan:Mode'), textValue(this.modeName(settings.mode)) ]);
		rows.push([ xlate('h5fan:Requested output'), textValue(known(fan.requested_pwm) ? '%d/255 · %d%%'.format(fan.requested_pwm, percentOfPwm(fan.requested_pwm)) : '\u2014') ]);
		rows.push([ xlate('h5fan:Target output'), textValue(known(fan.target_pwm) ? '%d/255 · %d%%'.format(fan.target_pwm, percentOfPwm(fan.target_pwm)) : '\u2014') ]);
		rows.push([ xlate('h5fan:Applied by controller'), textValue(known(applied) ? '%d/255 · %d%%'.format(applied, percentOfPwm(applied)) : '\u2014') ]);
		rows.push([ xlate('h5fan:Register readback'), textValue(known(live) ? '%d/255 · %d%%'.format(live, percentOfPwm(live)) : '\u2014') ]);
		rows.push([ xlate('h5fan:Kernel safety floor'), textValue(known(thermal.floor_pwm) ? '%d/255'.format(thermal.floor_pwm) : '\u2014',
			thermal.floor_pwm > 0 ? 'warn' : null) ]);
		rows.push([ xlate('h5fan:Fan ownership'), textValue(thermal.owner || 'unknown') ]);
		rows.push([ xlate('h5fan:Spin-down hold'), textValue(known(fan.down_delay_remaining_s) && fan.down_delay_remaining_s > 0
			? xlate('h5fan:%s s remaining').format(fan.down_delay_remaining_s) : xlate('h5fan:not holding')) ]);
		rows.push([ xlate('h5fan:Startup boost'), textValue(fan.boost_applied ? xlate('h5fan:used in the last cycle') : xlate('h5fan:not used')) ]);

		if (this.controlRows)
			this.fillRows(this.controlRows, rows);

		if (this.pwmStrip)
			this.pwmStrip.h5update(fan);

		if (this.charts) {
			this.charts.fan.h5update(this.status);
			this.charts.output.h5update(known(live) ? percentOfPwm(live) : null,
				fan.kernel_floor_applied ? 'warn' : (known(live) ? 'ok' : 'idle'),
				known(live) ? '%d / 255'.format(live) : xlate('h5fan:No output reading'));
			this.charts.target.h5update(known(fan.target_percent) ? fan.target_percent : null,
				fan.kernel_floor_applied ? 'warn' : (known(fan.target_percent) ? 'ok' : 'idle'),
				known(fan.target_pwm) ? '%d / 255'.format(fan.target_pwm) : (known(fan.target_percent) ? '—' : xlate('h5fan:No output reading')));
		}

		if (this.stats) {
			var shortPwm = fan.pwm_path ? String(fan.pwm_path).split('/').slice(-2).join('/') : 'pwm';
			this.stats.requested.set(known(fan.requested_pwm) ? '%d%%'.format(percentOfPwm(fan.requested_pwm)) : '\u2014',
				known(fan.requested_pwm) ? '%d/255' .format(fan.requested_pwm) : xlate('h5fan:Unavailable'));
			this.stats.actual.set(known(live) ? '%d%%'.format(percentOfPwm(live)) : '\u2014',
				known(live) ? shortPwm : xlate('h5fan:Unavailable'), fan.kernel_floor_applied ? 'warn' : null);
			this.stats.floor.set(known(thermal.floor_pwm) ? '%d%%'.format(percentOfPwm(thermal.floor_pwm)) : '\u2014',
				thermal.floor_pwm > 0 ? xlate('h5fan:Raised by the kernel floor') : xlate('h5fan:not used'), thermal.floor_pwm > 0 ? 'warn' : null);
			this.stats.reason.set(reasonName(fan.reason), controller.result ? xlate('h5fan:result: %s').format(controller.result) : '');
			this.stats.control.set(known(this.status.control && this.status.control.temp_c) ? formatTemp(this.status.control.temp_c) : '\u2014',
				(this.status.control && this.status.control.sensor_label) || xlate('h5fan:No valid sensor'),
				known(this.status.control && this.status.control.temp_c) ? null : 'warn');
		}
	},

	paintOverview: function() {
		var settings = this.settings(), controller = this.controller(), rows = [], badges = [];

		if (!this.overviewBadges)
			return;

		badges.push({ text: xlate('h5fan:Mode: %s').format(this.modeName(settings.mode)) });

		if (settings.mode === 'auto')
			badges.push({ text: xlate('h5fan:Curve: %s').format(this.profileName(settings.curve)) });

		if (settings.kernel_only)
			badges.push({ text: xlate('h5fan:Kernel drives the fan'), tone: 'warn' });

		if (settings.curve_valid === false)
			badges.push({ text: xlate('h5fan:Curve invalid'), tone: 'fail' });

		if (controller.sensor_failure)
			badges.push({ text: xlate('h5fan:No valid sensor'), tone: 'fail' });

		if (this.status.sample_mode === 'cached')
			badges.push({ text: xlate('h5fan:cached snapshot') });

		clear(this.overviewBadges);
		badges.forEach(function(badge) {
			this.overviewBadges.appendChild(tag(badge.text, badge.tone || 'info'));
		}, this);

		rows.push([ xlate('h5fan:Snapshot age'), textValue(known(controller.state_age_s) ? formatAge(controller.state_age_s) : xlate('h5fan:Never'),
			controller.stale ? 'warn' : 'ok') ]);
		rows.push([ xlate('h5fan:Running'), textValue(controller.running ? xlate('h5fan:yes (PID %s)').format(controller.pid) : xlate('h5fan:no'),
			controller.running ? 'ok' : 'warn') ]);
		rows.push([ xlate('h5fan:Consecutive failures'), textValue(String(controller.consecutive_failures || 0),
			controller.consecutive_failures ? 'fail' : null) ]);
		rows.push([ xlate('h5fan:Last error'), textValue(dash(controller.last_error), controller.last_error ? 'fail' : null) ]);

		this.fillRows(this.overviewRows, rows);
	},

	paintMonitor: function() {
		var sensors = (this.status && this.status.sensors) || [];
		var byId = {}, ordered = [];

		sensors.forEach(function(reading) { byId[reading.id] = reading; });
		SENSOR_SLOTS.forEach(function(slot) {
			ordered.push(byId[slot.id] || { id: slot.id, title: xlate(slot.title), status: 'missing', valid: false });
		});

		(this.allBars || []).forEach(L.bind(function(bar) {
			bar.chart.h5update(byId[bar.id] || null);
		}, this));

		if (!this.monitorBody)
			return;

		clear(this.monitorBody);

		ordered.forEach(function(reading) {
			var has = (reading.valid || reading.status === 'ok' || reading.status === 'valid') && known(reading.value_c);
			var slot = SENSOR_SLOTS.filter(function(s) { return s.id === reading.id; })[0] || SENSOR_SLOTS[0];
			var bandTone = has ? sensorBandTone(Number(reading.value_c), slot.band) : 'muted';
			var tagTone = has ? (bandTone === 'ok' ? 'ok' : (bandTone === 'watch' ? 'warn' : 'fail')) : (reading.status === 'missing' ? 'muted' : 'warn');

			this.monitorBody.appendChild(E('tr', {}, [
				E('td', { 'data-label': xlate('h5fan:Sensor') }, [ xlate(reading.title || slot.title || reading.id) ]),
				E('td', { 'data-label': xlate('h5fan:Value') }, [ has ? formatTemp(reading.value_c) : (reading.status === 'missing' ? xlate('h5fan:No data') : xlate('h5fan:Unknown')) ]),
				E('td', { 'data-label': xlate('h5fan:State') }, [ tag(xlate(stateName(reading.status)), tagTone === 'muted' ? null : tagTone) ]),
				E('td', { 'class': 'h5fan-hide-sm', 'data-label': xlate('h5fan:Source') }, [ dash(reading.source) ]),
				E('td', { 'data-label': xlate('h5fan:Updated') }, [ formatAge(reading.age_s) ]),
				E('td', { 'data-label': xlate('h5fan:Detail') }, [ reading.error || dash(reading.label) ])
			]));
		}, this);
	},

	paintSystem: function() {
		var settings = this.settings(), rows = [];

		if (!this.systemRows)
			return;

		[ 'interval', 'hysteresis', 'down_delay', 'start_pwm', 'start_boost_ms', 'fail_pwm' ].forEach(L.bind(function(key) {
			var spec = OPTIONS[key];
			rows.push([ xlate('h5fan:Saved %s').format(xlate(spec.label)), textValue('%s %s'.format(dash(settings[key]), spec.unit || '')) ]);
		}, this));

		rows.push([ xlate('h5fan:Control temperature source'), textValue(settings.temp_source === 'cpu' ? xlate('h5fan:CPU only') : xlate('h5fan:Hottest valid sensor')) ]);
		rows.push([ xlate('h5fan:Effective curve'), this.effectiveCurveNode(settings), 'is-curve-row' ]);
		rows.push([ xlate('h5fan:Schema version'), textValue(dash(settings.schema_version)) ]);
		rows.push([ xlate('h5fan:Controller version'), textValue(dash(this.controller().version)) ]);

		this.fillRows(this.systemRows, rows);
	},

	effectiveCurveNode: function(settings) {
		var parsed = parseCurve(settings.curve_data);

		if (parsed.error)
			return textValue('%s · %s'.format(this.profileName(settings.curve), dash(settings.curve_data)));

		return E('div', { 'class': 'h5fan-effective-curve' }, [
			E('span', { 'class': 'h5fan-tag is-info' }, [ this.profileName(settings.curve) ]),
			miniCurveSvg(parsed.points),
			miniPills(parsed.points)
		]);
	},

	paintDiagnostics: function() {
		var controller = this.controller(), thermal = this.thermal(), protections = this.protections();
		var paths = this.status.paths || {}, rows = [];
		var cpuReading = this.sensorById('cpu');
		var moduleReading = this.sensorById('module');

		if (!this.diagRows)
			return;

		rows.push([ xlate('h5fan:Health'), textValue(healthName(controller.health), healthTone(controller.health)) ]);
		rows.push([ xlate('h5fan:Result'), textValue(controller.result || 'none') ]);
		rows.push([ xlate('h5fan:Cycles'), textValue(String(controller.cycle_count || 0)) ]);
		rows.push([ xlate('h5fan:Last good cycle'), textValue(controller.last_good_cycle ? formatClock(controller.last_good_cycle) : xlate('h5fan:Never')) ]);
		rows.push([ xlate('h5fan:Sampling interval'), textValue('%s s'.format(dash(controller.interval_s))) ]);
		rows.push([ xlate('h5fan:Status source'), textValue(this.status.sample_mode === 'live' ? xlate('h5fan:live sample') : xlate('h5fan:published snapshot')) ]);
		rows.push([ xlate('h5fan:Legacy policy record'), textValue(thermal.legacy_policy_pending
			? xlate('h5fan:waiting to be restored') : xlate('h5fan:none'), thermal.legacy_policy_pending ? 'warn' : null) ]);

		[
			[ xlate('h5fan:Configuration file'), paths.uci_config ],
			[ xlate('h5fan:Module temperature cache'), moduleReading && moduleReading.path ],
			[ xlate('h5fan:State file'), paths.state ],
			[ xlate('h5fan:Event journal'), paths.event_log ],
			[ xlate('h5fan:Lock directory'), paths.lock_dir ]
		].forEach(function(pair) {
			rows.push([ pair[0], pathValue(dash(pair[1])) ]);
		});

		this.fillRows(this.diagRows, rows);

		this.fillRows(this.protectRows, [
			[ xlate('h5fan:Kernel protections'), textValue(protections.intact ? xlate('h5fan:intact') : xlate('h5fan:incomplete'),
				protections.intact ? 'ok' : 'fail') ],
			[ xlate('h5fan:Thermal governor'), textValue(dash(protections.policy)) ],
			[ xlate('h5fan:Governor hijacked'), textValue(protections.governor_hijacked ? xlate('h5fan:user_space in use') : xlate('h5fan:no'),
				protections.governor_hijacked ? 'fail' : 'ok') ],
			[ xlate('h5fan:CPU throttling device'), textValue(protections.cpufreq_cooling ? xlate('h5fan:registered') : xlate('h5fan:missing'),
				protections.cpufreq_cooling ? 'ok' : 'warn') ],
			[ xlate('h5fan:Fan cooling device'), textValue(dash(protections.fan_cooling_device)) ],
			[ xlate('h5fan:Critical trip'), textValue(this.criticalTripText(protections)) ],
			[ xlate('h5fan:Cooling levels'), textValue((thermal.cooling_levels || []).join(' / ') || '\u2014') ],
			[ xlate('h5fan:Floor basis'), textValue(dash(localizeDiagText(thermal.basis))) ]
		]);

		if (this.tripScale)
			this.tripScale.h5update(protections,
				cpuReading && cpuReading.valid && known(cpuReading.value_c) ? Number(cpuReading.value_c) : null,
				this.status.control && known(this.status.control.temp_c) ? Number(this.status.control.temp_c) : null);

		if (protections.warnings && protections.warnings.length) {
			var seenWarnings = {};

			protections.warnings.forEach(function(warning) {
				var text = localizeDiagText(warning);
				if (seenWarnings[text])
					return;
				seenWarnings[text] = true;
				this.protectRows.appendChild(E('p', { 'class': 'h5fan-note is-warn' }, [ text ]));
			}, this);
		}

		clear(this.issueBox);

		if (!(this.settings().issues || []).length)
			this.issueBox.appendChild(E('p', { 'class': 'h5fan-note' }, [ xlate('h5fan:The configuration was accepted as-is.') ]));
		else
			(this.settings().issues || []).forEach(function(issue) {
				this.issueBox.appendChild(E('p', { 'class': 'h5fan-note is-warn' }, [
					xlate('h5fan:%s = %s: %s (using %s)').format(issue.option, dash(issue.value), issue.problem, issue.applied)
				]));
			}, this);

		if (this.eventBody) {
			clear(this.eventBody);

			if (!(this.status.events || []).length) {
				this.eventBody.appendChild(E('tr', {}, [
					E('td', { colspan: '4', 'class': 'h5fan-empty' }, [ xlate('h5fan:No events recorded yet') ])
				]));
			}

			var grouped = [];
			(this.status.events || []).slice(0, 40).forEach(function(event) {
				var key = '%s|%s|%s'.format(event.level || '', event.code || '', event.message || '');
				var last = grouped[grouped.length - 1];
				if (last && last.key === key) {
					last.count += 1;
					last.event = event;
				}
				else
					grouped.push({ key: key, event: event, count: 1 });
			});

			grouped.slice(0, this.eventLimit || 12).forEach(function(entry) {
				var event = entry.event;
				this.eventBody.appendChild(E('tr', {}, [
					E('td', { 'data-label': xlate('h5fan:Time') }, [ formatClock(event.ts) ]),
					E('td', { 'data-label': xlate('h5fan:Level') }, [ tag(event.level, event.level === 'error' ? 'fail' : (event.level === 'warn' ? 'warn' : 'ok')) ]),
					E('td', { 'data-label': xlate('h5fan:Code') }, [ dash(event.code) ]),
					E('td', { 'data-label': xlate('h5fan:Message') }, [
						dash(event.message),
						entry.count > 1 ? E('span', { 'class': 'h5fan-event-count' }, [ '×%d'.format(entry.count) ]) : null
					])
				]));
			}, this);
		}
	},

	criticalTripText: function(protections) {
		var trips = protections.trips || [], i;

		for (i = 0; i < trips.length; i++) {
			if (trips[i].type === 'critical' && known(trips[i].temp_c))
				return formatTemp(trips[i].temp_c);
		}

		return xlate('h5fan:not declared');
	},

	fillRows: function(node, entries) {
		clear(node);

		entries.forEach(function(entry) {
			node.appendChild(row(entry[0], entry[1], entry[2]));
		});
	},

	modeName: function(mode) {
		if (mode === 'manual')
			return xlate('h5fan:Manual');

		if (mode === 'kernel')
			return xlate('h5fan:Kernel protection only');

		return xlate('h5fan:Automatic');
	},

	profileName: function(profile) {
		if (profile === 'silent')
			return xlate('h5fan:Quiet');

		if (profile === 'performance')
			return xlate('h5fan:Performance');

		if (profile === 'custom')
			return xlate('h5fan:Custom');

		return xlate('h5fan:Balanced');
	},

	/* ------------------------------------------------------- curve editor */

	/* Build the radio inputs once; subsequent paints only toggle state/classes. */
	renderPresets: function() {
		var seg = this.presetSeg || (typeof document !== 'undefined' && document.getElementById ? document.getElementById('h5fan-preset-seg') : null);

		if (!seg)
			return;

		if (!this.presetBuilt) {
			this.presetItems = [];
			(OPTIONS.curve.choices || []).forEach(L.bind(function(choice) {
				var input = E('input', { type: 'radio', name: 'h5fan-preset', value: choice[0] });
				var label = E('label', { 'class': 'h5fan-preset-item' }, [
					input,
					E('span', {}, [ xlate(choice[1]) ])
				]);

				input.addEventListener('change', L.bind(function() {
					if (!input.checked)
						return;

					this.values.curve = choice[0];
					this.editingCurveKey = CURVE_OPTION[choice[0]] || 'curve_custom';
					this.syncWidget('curve');
					this.syncWidget('mode');

					/* Load the chosen profile's points so editor and chart show the same line. */
					var profileSpec = this.values[this.editingCurveKey];
					if (parseCurve(profileSpec).error)
						profileSpec = OPTIONS[this.editingCurveKey].def;

					this.editorFromSpec(profileSpec, false);
					this.validateOption('curve', true);
					this.markDirty();
				}, this));

				seg.appendChild(label);
				this.presetItems.push({ choice: choice, input: input, label: label });
			}, this));

			this.presetBuilt = true;
		}

		(this.presetItems || []).forEach(function(item) {
			var active = this.values.curve === item.choice[0];
			item.input.checked = active;
			item.label.className = active ? 'h5fan-preset-item is-on' : 'h5fan-preset-item';
			item.label.setAttribute('class', item.label.className);
		}, this);
	},

	syncWidget: function(key) {
		var input = this.widgetInput && this.widgetInput[key];
		var spec = OPTIONS[key];

		if (input && spec) {
			if (spec.kind === 'switch')
				input.checked = this.values[key] === '1';
			else
				input.value = this.values[key];
		}

		if (this.switchLabels && this.switchLabels[key])
			this.switchLabels[key].textContent = this.values[key] === '1' ? xlate('h5fan:Enabled') : xlate('h5fan:Disabled');

		if (this.selectSync && this.selectSync[key])
			this.selectSync[key]();

		if (this.sliderLabels && this.sliderLabels[key]) {
			var n = num(this.values[key]);
			this.sliderLabels[key].textContent = n === null ? String(this.values[key] || '') : String(n) + ' · ' + percentOfPwm(n) + '%';
		}

		if (key === 'curve')
			this.renderPresets();
	},

	editorFromSpec: function(spec, skipCommit) {
		this.editorPoints = parseCurve(spec).points.map(function(point) {
			return { temp: point.temp, percent: point.percent };
		});

		if (this.editorPoints.length < 2) {
			this.editorPoints = parseCurve(OPTIONS.curve_custom.def).points.map(function(point) {
				return { temp: point.temp, percent: point.percent };
			});
		}

		this.renderNodes(skipCommit === true);
	},

	renderNodes: function(skipCommit) {
		if (!this.nodeList)
			return;

		clear(this.nodeList);
		this.nodeControls = [];
		var total = this.editorPoints.length;

		var self = this;
		this.editorPoints.forEach(function(point, index) {
			var tempRange = E('input', { type: 'range', min: '0', max: '150', step: '1', 'class': 'h5fan-node-range h5fan-temp-range', 'aria-label': '%s #%d'.format(xlate('h5fan:Temperature °C'), index + 1) });
			var pctRange = E('input', { type: 'range', min: '0', max: '100', step: '1', 'class': 'h5fan-node-range h5fan-pct-range', 'aria-label': '%s #%d'.format(xlate('h5fan:Output %'), index + 1) });
			var tempInput = E('input', { type: 'number', min: '0', max: '150', step: '1', inputmode: 'numeric', 'class': 'h5fan-node-num h5fan-temp-num', 'aria-label': '%s #%d'.format(xlate('h5fan:Temperature °C'), index + 1) });
			var pctInput = E('input', { type: 'number', min: '0', max: '100', step: '1', inputmode: 'numeric', 'class': 'h5fan-node-num h5fan-pct-num', 'aria-label': '%s #%d'.format(xlate('h5fan:Output %'), index + 1) });

			tempRange.addEventListener('input', function(ev) { self.setPointValue(index, 'temp', ev.target.value, true); });
			pctRange.addEventListener('input', function(ev) { self.setPointValue(index, 'percent', ev.target.value, true); });

			var numInput = function(field, input) {
				return function(ev) {
					var raw = ev && ev.target ? ev.target.value : input.value;
					if (num(raw) === null) {
						self.editorPoints[index][field] = null;
						self.commitNodes();
						return;
					}
					self.setPointValue(index, field, raw, false);
				};
			};
			tempInput.addEventListener('input', numInput('temp', tempInput));
			pctInput.addEventListener('input', numInput('percent', pctInput));
			tempInput.addEventListener('change', function(ev) { self.setPointValue(index, 'temp', ev.target.value, true); });
			pctInput.addEventListener('change', function(ev) { self.setPointValue(index, 'percent', ev.target.value, true); });

			var delButton = E('button', {
				'class': 'h5fan-icon-btn', type: 'button',
				'aria-label': xlate('h5fan:Delete point'),
				title: xlate('h5fan:Delete point')
			}, [ iconSvg('trash') ]);
			delButton.addEventListener('click', L.bind(function() {
				if (this.editorPoints.length <= 2)
					return;
				this.editorPoints.splice(index, 1);
				this.renderNodes(false);
			}, self));

			var card = E('div', { 'class': 'h5fan-node-card', 'data-node-index': String(index) }, [
				E('span', { 'class': 'h5fan-node-badge' }, [ String(index + 1) ]),
				E('div', { 'class': 'h5fan-node-group is-temp' }, [
					E('span', { 'class': 'h5fan-ctrl-label' }, [ xlate('h5fan:Temperature short') ]),
					tempRange, tempInput
				]),
				E('div', { 'class': 'h5fan-node-group is-pct' }, [
					E('span', { 'class': 'h5fan-ctrl-label' }, [ xlate('h5fan:Output short') ]),
					pctRange, pctInput
				]),
				delButton
			]);

			card.addEventListener('click', function(ev) {
				var tagName = ev && ev.target && ev.target.tagName ? String(ev.target.tagName).toUpperCase() : '';
				if (tagName === 'INPUT' || tagName === 'BUTTON' || tagName === 'LABEL')
					return;
				self.highlightNode(index);
			});
			this.nodeList.appendChild(card);
			this.nodeControls.push({
				card: card, summary: null, delButton: delButton,
				tempRange: tempRange, tempInput: tempInput, tMinus: null, tPlus: null,
				pctRange: pctRange, pctInput: pctInput, pMinus: null, pPlus: null,
				total: total
			});
		}, this);

		this.syncNodeControls(true);
		this.highlightNode(this.activeNodeIndex === undefined ? 0 : this.activeNodeIndex);

		if (!skipCommit)
			this.commitNodes();
	},

	syncNodeControls: function(syncInputs) {
		if (!this.nodeControls || !this.editorPoints)
			return;

		var self = this, n = this.editorPoints.length;

		function setDisabled(btn, flag) {
			if (!btn)
				return;
			btn.disabled = !!flag;
			if (btn.setAttribute) {
				if (flag) btn.setAttribute('disabled', 'disabled');
				else if (btn.removeAttribute) btn.removeAttribute('disabled');
			}
		}

		function setAttr(node, key, value) {
			node[key] = value;
			if (node.setAttribute) node.setAttribute(key, value);
		}

		this.nodeControls.forEach(function(ctl, index) {
			var point = self.editorPoints[index];
			if (!point)
				return;

			var prev = index > 0 ? num(self.editorPoints[index - 1].temp) : null;
			var next = index < n - 1 ? num(self.editorPoints[index + 1].temp) : null;
			var lo = prev === null ? 0 : prev + 1;
			var hi = next === null ? 150 : next - 1;
			if (lo > hi) lo = hi = Math.max(0, Math.min(150, lo));

			setAttr(ctl.tempRange, 'min', String(lo));
			setAttr(ctl.tempRange, 'max', String(hi));
			ctl.tempRange.min = String(lo);
			ctl.tempRange.max = String(hi);
			ctl.tempInput.min = String(lo);
			ctl.tempInput.max = String(hi);
			ctl.tempInput.setAttribute('min', String(lo));
			ctl.tempInput.setAttribute('max', String(hi));

			if (syncInputs !== false) {
				var tVal = point.temp === null || point.temp === undefined ? '' : String(point.temp);
				var pVal = point.percent === null || point.percent === undefined ? '' : String(point.percent);
				ctl.tempRange.value = tVal;
				ctl.tempInput.value = tVal;
				ctl.pctRange.value = pVal;
				ctl.pctInput.value = pVal;
			} else {
				ctl.tempRange.value = String(point.temp);
				ctl.pctRange.value = String(point.percent);
			}

			if (ctl.summary)
				ctl.summary.textContent = String(point.temp === null ? '' : point.temp) + ' °C · ' + String(point.percent === null ? '' : point.percent) + '%';
			if (ctl.card.setAttribute)
				ctl.card.setAttribute('data-summary', String(point.temp === null || point.temp === undefined ? '' : point.temp) + ' °C → ' + String(point.percent === null || point.percent === undefined ? '' : point.percent) + '%');
			var tNum = num(point.temp), pNum = num(point.percent);
			setDisabled(ctl.tMinus, tNum !== null && tNum <= lo);
			setDisabled(ctl.tPlus, tNum !== null && tNum >= hi);
			setDisabled(ctl.pMinus, pNum !== null && pNum <= 0);
			setDisabled(ctl.pPlus, pNum !== null && pNum >= 100);
			setDisabled(ctl.delButton, n <= 2);
		});

		if (this.nodeCountLabel)
			this.nodeCountLabel.textContent = xlate('h5fan:Points: %s').format(n);
	},

	highlightNode: function(index) {
		var n = (this.nodeControls || []).length;
		if (n) {
			index = Math.max(0, Math.min(n - 1, index || 0));
			this.activeNodeIndex = index;
		}
		(this.nodeControls || []).forEach(function(ctl, i) {
			var cls = i === index ? 'h5fan-node-card is-active' : 'h5fan-node-card';
			ctl.card.setAttribute('class', cls);
			ctl.card.className = cls;
		});
	},

	setPointValue: function(index, field, rawValue, syncInputs) {
		var point = this.editorPoints && this.editorPoints[index];
		var value = num(rawValue);
		if (!point || value === null)
			return;

		if (field === 'temp') {
			var prev = index > 0 ? num(this.editorPoints[index - 1].temp) : null;
			var next = index < this.editorPoints.length - 1 ? num(this.editorPoints[index + 1].temp) : null;
			var lo = prev === null ? 0 : prev + 1;
			var hi = next === null ? 150 : next - 1;
			point.temp = clamp(Math.round(value), Math.min(lo, hi), Math.max(lo, hi));
		} else {
			point.percent = clamp(Math.round(value), 0, 100);
		}

		this.commitNodes();
		this.syncNodeControls(syncInputs !== false);
		this.highlightNode(index);
	},

	dragCurvePoint: function(index, temp, percent) {
		var n = this.editorPoints ? this.editorPoints.length : 0;
		if (index < 0 || index >= n || temp === null || percent === null)
			return;

		var prev = index > 0 ? num(this.editorPoints[index - 1].temp) : null;
		var next = index < n - 1 ? num(this.editorPoints[index + 1].temp) : null;
		var lo = Math.max(20, prev === null ? 20 : prev + 1);
		var hi = Math.min(110, next === null ? 110 : next - 1);
		this.editorPoints[index].temp = clamp(Math.round(temp), Math.min(lo, hi), Math.max(lo, hi));
		this.editorPoints[index].percent = clamp(Math.round(percent), 0, 100);
		this.commitNodes();
		this.syncNodeControls(true);
		this.highlightNode(index);
	},

	insertCurvePoint: function(temp, percent) {
		if (!this.editorPoints || this.editorPoints.length >= 32)
			return;

		var t = num(temp), p = num(percent);
		if (t === null || p === null)
			return;
		t = clamp(Math.round(t), 0, 150);
		p = clamp(Math.round(p), 0, 100);

		var at = 0, list = this.editorPoints;
		while (at < list.length && (num(list[at].temp) || 0) < t)
			at++;

		if (at < list.length && (num(list[at].temp) || 0) === t) {
			var prevT = at > 0 ? (num(list[at - 1].temp) || 0) : -1;
			if (t - prevT >= 2) {
				t = Math.floor((prevT + t) / 2);
			} else if (at + 1 < list.length && (num(list[at + 1].temp) || 0) - t >= 2) {
				t = t + 1;
				at++;
			} else {
				this.addCurvePoint();
				return;
			}
		}

		this.editorPoints.splice(at, 0, { temp: t, percent: p });
		this.renderNodes(false);
		this.highlightNode(at);
	},

	spaceCurvePoints: function() {
		var n = this.editorPoints ? this.editorPoints.length : 0;
		if (n < 2)
			return;

		var first = num(this.editorPoints[0].temp), last = num(this.editorPoints[n - 1].temp);
		if (first === null || last === null || last - first < n - 1) {
			first = 20;
			last = Math.min(150, Math.max(95, 20 + (n - 1) * 10));
			if (last - first < n - 1)
				return;
		}

		var source = this.editorPoints.map(function(pt) {
			return { temp: num(pt.temp) || 0, percent: num(pt.percent) || 0 };
		});
		var next = [], i;
		for (i = 0; i < n; i++) {
			var t = Math.round(first + (last - first) * i / (n - 1));
			if (i > 0 && t <= next[i - 1].temp)
				t = next[i - 1].temp + 1;
			var pct = curvePercentAt(source, t);
			next.push({ temp: t, percent: pct === null ? 0 : clamp(Math.round(pct), 0, 100) });
		}

		var spec = next.map(function(pt) { return pt.temp + ':' + pt.percent; }).join(',');
		if (parseCurve(spec).error)
			return;

		this.editorPoints = next;
		this.renderNodes(false);
	},

	addCurvePoint: function() {
		if (this.editorPoints.length >= 32)
			return;

		var used = {}, sortedTemps = this.editorPoints
			.map(function(point) { return num(point.temp); })
			.filter(function(value) { return value !== null && value >= 0 && value <= 150; })
			.sort(function(a, b) { return a - b; });
		var i;
		for (i = 0; i < sortedTemps.length; i++)
			used[sortedTemps[i]] = true;

		/* Pick the midpoint of the widest temperature gap for a natural insertion. */
		var bestTemp = null, bestGap = 0;
		for (i = 1; i < sortedTemps.length; i++) {
			var gap = sortedTemps[i] - sortedTemps[i - 1];
			if (gap > bestGap) {
				bestGap = gap;
				bestTemp = Math.floor((sortedTemps[i] + sortedTemps[i - 1]) / 2);
			}
		}

		if (bestTemp === null || used[bestTemp]) {
			bestTemp = null;
			for (var candidate = 0; candidate <= 150; candidate++) {
				if (!used[candidate]) {
					bestTemp = candidate;
					break;
				}
			}
		}

		if (bestTemp === null)
			return;

		var parsed = parseCurve(this.values[this.editingCurveKey || 'curve_custom'] || '');
		var atPercent = curvePercentAt(parsed.points, bestTemp);
		this.editorPoints.push({ temp: bestTemp, percent: atPercent === null ? 50 : Math.round(atPercent) });
		this.editorPoints.sort(function(a, b) { return (a.temp || 0) - (b.temp || 0); });
		this.renderNodes(false);
	},

	removeLastPoint: function() {
		if (this.editorPoints.length <= 2)
			return;

		this.editorPoints.pop();
		this.renderNodes(false);
	},

	commitNodes: function() {
		var key = this.editingCurveKey || 'curve_custom';
		var parts = this.editorPoints.map(function(point) {
			var t = (point.temp === null || point.temp === undefined) ? '' : String(point.temp);
			var p = (point.percent === null || point.percent === undefined) ? '' : String(point.percent);
			return t + ':' + p;
		});
		var spec = parts.join(',');
		var parsed = parseCurve(spec);

		this.values[key] = spec;
		if (this.widgetInput[key])
			this.widgetInput[key].value = spec;

		this.validateOption(key, true);
		if (this.nodeError) {
			this.nodeError.textContent = parsed.error || '';
			this.nodeError.hidden = !parsed.error;
			if (!parsed.error && this.nodeError.removeAttribute) this.nodeError.removeAttribute('hidden');
		}

		this.markDirty();
		this.syncCurvePreview();
	},

	syncCurvePreview: function() {
		if (!this.charts || !this.charts.curve)
			return;

		var key = this.editingCurveKey || CURVE_OPTION[this.values.curve] || CURVE_OPTION.balanced;
		var spec = known(this.values[key]) ? this.values[key] : (OPTIONS[key] ? OPTIONS[key].def : '');
		var profileNames = { curve_silent: 'silent', curve_balanced: 'balanced', curve_performance: 'performance', curve_custom: 'custom' };
		var labelText = profileNames[key] ? this.profileName(profileNames[key]) : this.profileName('custom');

		if (this.curveEditorTitle)
			this.curveEditorTitle.textContent = '%s · %s'.format(labelText, xlate('h5fan:Curve nodes'));

		if (this.rawCurveInput && (!document || document.activeElement !== this.rawCurveInput))
			this.rawCurveInput.value = spec;

		this.drawCurve(spec);
		this.paintCurveSummary(spec, labelText);
	},

	paintCurveSummary: function(spec, labelText) {
		if (!this.curveSummaryGrid)
			return;

		var parsed = parseCurve(spec), points = parsed.error ? (this.editorPoints || []) : parsed.points;
		if (!points || !points.length)
			return;

		var temps = points.map(function(p) { return num(p.temp); }).filter(function(v) { return v !== null; });
		var pcts = points.map(function(p) { return num(p.percent); }).filter(function(v) { return v !== null; });
		var fan = this.fanState(), applied = fan.applied_percent;

		clear(this.curveSummaryGrid);
		[
			[ xlate('h5fan:Curve nodes'), String(points.length), labelText ],
			[ xlate('h5fan:Temperature °C'), temps.length ? '%d – %d'.format(Math.min.apply(null, temps), Math.max.apply(null, temps)) : '—', '' ],
			[ xlate('h5fan:Output %'), pcts.length ? '%d – %d%%'.format(Math.min.apply(null, pcts), Math.max.apply(null, pcts)) : '—', '' ],
			[ xlate('h5fan:Applied output'), (applied === null || applied === undefined) ? '—' : ('%d%%'.format(Math.round(num(applied) || 0))), '' ]
		].forEach(function(item) {
			this.curveSummaryGrid.appendChild(E('div', { 'class': 'h5fan-kv' }, [
				E('div', { 'class': 'h5fan-kv-label' }, [ item[0] ]),
				E('div', { 'class': 'h5fan-kv-value' }, [ item[1] ]),
				E('div', { 'class': 'h5fan-kv-hint' }, [ item[2] ])
			]));
		}, this);
	},

	drawCurve: function(spec) {
		var parsed = parseCurve(spec), fan = this.fanState(), control = this.status ? this.status.control : null;

		this.charts.curve.h5update({
			points: parsed.points,
			error: parsed.error,
			spec: spec,
			control: control,
			targetPercent: known(fan.target_percent) ? fan.target_percent : null,
			floorPercent: known(this.thermal().floor_percent) ? this.thermal().floor_percent : null
		});
	},

	confirmRestart: function() {
		return this.confirm(xlate('h5fan:Restart the fan control service? The fan keeps its current output while the service restarts.'))
			.then(L.bind(function(ok) {
				if (!ok)
					return null;

				return fs.exec(INITD_CMD, [ 'restart' ]).then(L.bind(function(result) {
					if (result && result.code !== 0)
						this.notify(xlate('h5fan:The service could not be restarted: %s').format(result.stderr || ''), 'danger');
					else
						this.notify(xlate('h5fan:Service restarted.'), 'info');

					return this.refresh();
				}, this));
			}, this)).catch(L.bind(function(err) {
				this.notify(xlate('h5fan:The service could not be restarted: %s').format(err.message || err), 'danger');
			}, this));
	},

	confirmFactoryDefaults: function() {
		return this.confirm(xlate('h5fan:Restore every option to the values shipped with the package? Nothing is written until you save.'))
			.then(L.bind(function(ok) {
				if (!ok)
					return null;

				Object.keys(OPTIONS).forEach(L.bind(function(key) {
					this.values[key] = OPTIONS[key].def;
				}, this));

				this.rebuildWidgets();
				this.editorFromSpec(OPTIONS.curve_custom.def);
				this.markDirty();
				this.notify(xlate('h5fan:Defaults loaded into the form. Save to store them.'), 'info');
				return null;
			}, this));
	},

	resetCustomCurve: function() {
		this.editorFromSpec((OPTIONS[this.editingCurveKey] || OPTIONS.curve_custom).def);
		this.notify(xlate('h5fan:The default custom curve was loaded into the editor. Save to store it.'), 'info');
	},

	rebuildWidgets: function() {
		Object.keys(OPTIONS).forEach(L.bind(function(key) {
			this.syncWidget(key);
		}, this));

		this.renderPresets();
		this.syncCurvePreview();
	},

	confirm: function(message) {
		var messages = Array.prototype.slice.call(arguments).filter(Boolean);

		if (!messages.length)
			return Promise.resolve(true);

		/*
		 * Built on ui.showModal rather than ui.confirm: this is the dialog the
		 * released page already uses, so the button wiring is known to work on
		 * the LuCI build the H5000M ships.
		 */
		return new Promise(function(resolve) {
			ui.showModal(xlate('h5fan:Please confirm'), [
				E('div', { 'style': 'margin-bottom:12px;line-height:1.6' },
					messages.map(function(text) {
						return E('p', {}, [ text ]);
					})),
				E('div', { 'class': 'right' }, [
					E('button', {
						'class': 'btn',
						click: function() {
							ui.hideModal();
							resolve(false);
						}
					}, [ xlate('h5fan:Cancel') ]),
					' ',
					E('button', {
						'class': 'btn cbi-button-positive important',
						click: function() {
							ui.hideModal();
							resolve(true);
						}
					}, [ xlate('h5fan:Continue') ])
				])
			]);
		});
	},

	notify: function(messages, type) {
		var list = (Array.isArray(messages) ? messages : [ messages ]).filter(Boolean);

		ui.addNotification(null, E('div', {}, list.map(function(text) {
			return E('p', {}, [ text ]);
		})), type || 'info');
	},

	handleSave: function(ev) {
		var self = this, problems = this.validateAll(), dirty = this.dirtyKeys(), risky = this.riskyWarnings();

		if (ev)
			ev.preventDefault();

		if (problems.length) {
			this.notify([ xlate('h5fan:Nothing was saved. Please correct:') ].concat(problems), 'danger');
			return Promise.resolve();
		}

		var proceed = risky.length ? this.confirm(risky.join('\n')) : Promise.resolve(true);

		return proceed.then(function(confirmed) {
			if (!confirmed) {
				self.notify(xlate('h5fan:Saving cancelled; your input is still in the form.'), 'warning');
				return null;
			}

			if (!dirty.length) {
				self.notify(xlate('h5fan:No changes to save.'), 'info');
				return null;
			}

			return self.stageUci(dirty);
		});
	},

	riskyWarnings: function() {
		var warnings = [];

		if (this.original.enabled === '1' && this.values.enabled === '0')
			warnings.push(xlate('h5fan:The enhanced controller will be disabled and the fan will follow the kernel thermal policy only. Continue?'));

		if (this.values.mode === 'manual' && isUInt(this.values.manual_pwm)) {
			var value = parseInt(this.values.manual_pwm, 10);

			if (value === 0)
				warnings.push(xlate('h5fan:Manual output 0 commands the fan to stop. Temperatures will rise; the kernel floor may still raise the output. Continue?'));
			else if (value < 80)
				warnings.push(xlate('h5fan:Manual output below 80/255 often cannot keep the fan spinning under load. Continue?'));
		}

		if (this.values.mode === 'auto' && this.values.curve === 'custom' && parseCurve(this.values.curve_custom).error)
			warnings.push(xlate('h5fan:The custom curve is not usable, so the controller would run its failsafe output continuously. Continue?'));

		return warnings;
	},

	stageUci: function(dirty) {
		var self = this, key;

		if (!uci.get(CFG, SID))
			uci.add(CFG, 'settings', SID);

		for (key in OPTIONS)
			uci.set(CFG, SID, key, String(this.values[key]));

		return uci.save().then(function() {
			for (key in OPTIONS)
				self.original[key] = String(self.values[key]);

			self.markDirty();

			/*
			 * Deliberately no uci.apply() here: committing, the rollback
			 * window and the service notifications belong to LuCI's native
			 * unsaved-changes flow. The controller watches the UCI file and
			 * picks the committed values up without a restart.
			 */
			self.notify(xlate('h5fan:Changes staged. Apply or discard them with the unsaved-changes indicator.'), 'info');
		}).catch(function(err) {
			self.notify(xlate('h5fan:Saving failed: %s').format((err && err.message) ? err.message : err), 'danger');
			throw err;
		});
	},

	runApply: function() {
		var self = this;

		return fs.exec(APPLY_CMD, [ 'apply' ]).then(function(result) {
			if (result && result.code !== 0)
				throw new Error(String(result.stderr || '').trim() || xlate('h5fan:the controller reported a failure'));

			return result;
		}).catch(function(err) {
			self.notify(xlate('h5fan:Applying failed: %s').format(err.message || err), 'danger');
			throw err;
		});
	}
});
