'use strict';

const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const url = require('url');
const libQ = require('/volumio/node_modules/kew');

const FAVOURITES_FILE = '/data/favourites/my-web-radio';

module.exports = RadioImporter;

function RadioImporter(context) {
	this.context = context;
	this.commandRouter = context.coreCommand;
	this.logger = context.logger;
	this.config = {};
}

RadioImporter.prototype.onVolumioStart = function () {
	const self = this;
	try {
		const configFile = this.commandRouter.pluginManager.getConfigurationFile(this.context, 'config.json');
		self.config = JSON.parse(fs.readFileSync(configFile, 'utf8') || '{}');
	} catch (e) {
		self.config = {};
	}
	return libQ.resolve();
};

RadioImporter.prototype.onStart = function () { return libQ.resolve(); };
RadioImporter.prototype.onStop = function () { return libQ.resolve(); };

RadioImporter.prototype.getConfigurationFiles = function () {
	return ['config.json'];
};

RadioImporter.prototype.getUIConfig = function () {
	const uiconf = JSON.parse(fs.readFileSync(path.join(__dirname, 'UIConfig.json'), 'utf8'));
	uiconf.sections[0].content[0].value = '';
	uiconf.sections[0].content[1].value = this.config.merge_mode === true;
	return libQ.resolve(uiconf);
};

RadioImporter.prototype.savePlaylist = function (data) {
	const self = this;
	try {
		const content = String((data && data.playlist_content) || '').trim();
		const merge = !!(data && data.merge_mode);

		if (!content) {
			self.commandRouter.pushToastMessage('error', 'Импорт радио', 'Поле пустое — вставьте список');
			return;
		}

		const parsed = parseInput(content);
		if (!parsed || !parsed.length) {
			self.commandRouter.pushToastMessage('error', 'Импорт радио', 'Не удалось распознать ни одной станции');
			return;
		}

		self.commandRouter.pushToastMessage('info', 'Импорт радио', 'Проверяю доступность ' + parsed.length + ' станций');

		let lastProgress = 0;

		checkAll(parsed, 4,
			function (n, total, name, ok) {
				self.logger.info('[radio-importer] проверка ' + n + '/' + total + ' → ' + (ok ? 'OK' : 'FAIL') + ' ' + name);
				const now = Date.now();
				if (now - lastProgress < 1000) return;
				lastProgress = now;
				const pct = Math.round(n / total * 100);
				const filled = Math.round(pct / 10);
				const bar = '▓'.repeat(filled) + '░'.repeat(10 - filled);
				self.commandRouter.pushToastMessage(
					'info',
					'Проверка станций ' + pct + '%',
					n + ' из ' + total + '  ' + bar,
					null,
					1000
				);
			},
			function (alive, deadNames) {
				if (!alive.length) {
					self.commandRouter.pushToastMessage('error', 'Импорт радио', 'Ни одна станция не отвечает — импорт отменён');
					return;
				}

				let current = [];
				try {
					const arr = JSON.parse(fs.readFileSync(FAVOURITES_FILE, 'utf8'));
					if (Array.isArray(arr)) current = arr;
				} catch (e) {}

				let result;
				if (merge) {
					result = current.slice();
					const seen = new Set(current.map(function (e) { return e.uri; }));
					for (const s of alive) {
						if (!seen.has(s.uri)) { result.push(s); seen.add(s.uri); }
					}
				} else {
					result = alive.slice();
				}

				fs.mkdirSync(path.dirname(FAVOURITES_FILE), { recursive: true });
				fs.writeFileSync(FAVOURITES_FILE + '.bak', JSON.stringify(current, null, 2) + '\n');
				const tmp = FAVOURITES_FILE + '.tmp';
				fs.writeFileSync(tmp, JSON.stringify(result, null, 2) + '\n');
				fs.renameSync(tmp, FAVOURITES_FILE);

				self.config.playlist_content = content;
				self.config.merge_mode = merge;
				try {
					fs.writeFileSync(path.join(__dirname, 'config.json'), JSON.stringify(self.config, null, 2) + '\n');
				} catch (e) {}

				let summary;
				if (merge) {
					summary = 'Добавлено станций: ' + (result.length - current.length) + '. Всего в списке: ' + result.length + '. Недоступных пропущено: ' + deadNames.length;
				} else {
					summary = 'Загружено станций: ' + result.length + '. Недоступных пропущено: ' + deadNames.length;
				}
				summary += deadList(deadNames);
				self.commandRouter.pushToastMessage('success', 'Импорт завершён', summary, null, 86400000);
			});
	} catch (e) {
		self.commandRouter.pushToastMessage('error', 'Импорт радио', 'Ошибка: ' + e.message);
	}
};

// Проверка уже загруженного списка: живые остаются, мёртвые удаляются
RadioImporter.prototype.checkExisting = function () {
	const self = this;
	try {
		let current = [];
		try {
			const arr = JSON.parse(fs.readFileSync(FAVOURITES_FILE, 'utf8'));
			if (Array.isArray(arr)) current = arr;
		} catch (e) {}

		if (!current.length) {
			self.commandRouter.pushToastMessage('error', 'Импорт радио', 'Список «МОИ РАДИО» пуст — проверять нечего');
			return;
		}

		self.commandRouter.pushToastMessage('info', 'Импорт радио', 'Проверяю ' + current.length + ' загруженных станций');

		let lastProgress = 0;

		checkAll(current, 4,
			function (n, total, name, ok) {
				self.logger.info('[radio-importer] проверка ' + n + '/' + total + ' → ' + (ok ? 'OK' : 'FAIL') + ' ' + name);
				const now = Date.now();
				if (now - lastProgress < 1000) return;
				lastProgress = now;
				const pct = Math.round(n / total * 100);
				const filled = Math.round(pct / 10);
				const bar = '▓'.repeat(filled) + '░'.repeat(10 - filled);
				self.commandRouter.pushToastMessage(
					'info',
					'Проверка станций ' + pct + '%',
					n + ' из ' + total + '  ' + bar,
					null,
					1000
				);
			},
			function (alive, deadNames) {
				if (!alive.length) {
					self.commandRouter.pushToastMessage('error', 'Импорт радио', 'Ни одна станция не отвечает — файл не менял, проверьте интернет');
					return;
				}

				fs.writeFileSync(FAVOURITES_FILE + '.bak', JSON.stringify(current, null, 2) + '\n');
				const tmp = FAVOURITES_FILE + '.tmp';
				fs.writeFileSync(tmp, JSON.stringify(alive, null, 2) + '\n');
				fs.renameSync(tmp, FAVOURITES_FILE);

				let summary = 'Проверено станций: ' + alive.length + '. Удалено недоступных: ' + deadNames.length;
				summary += deadList(deadNames);
				self.commandRouter.pushToastMessage('success', 'Проверка загруженных завершена', summary, null, 86400000);
			});
	} catch (e) {
		self.commandRouter.pushToastMessage('error', 'Импорт радио', 'Ошибка: ' + e.message);
	}
};

// Список выпавших станций для итоговой плашки: первые пять имён, остальное — в журнале
function deadList(deadNames) {
	if (!deadNames.length) return '';
	return ' Выпали: ' + deadNames.slice(0, 5).join('; ') + (deadNames.length > 5 ? ' и ещё ' + (deadNames.length - 5) + ' (полный список в журнале)' : '');
}

function checkAll(items, limit, onProgress, done) {
	const alive = [];
	const deadNames = [];
	let index = 0;
	let finished = 0;

	function next() {
		if (index >= items.length) return;
		const item = items[index++];
		checkStream(item.uri, function (ok) {
			finished++;
			const name = item.name || item.uri;
			if (ok) alive.push(item); else deadNames.push(name);
			if (onProgress) onProgress(finished, items.length, name, ok);
			next();
			if (finished === items.length) done(alive, deadNames);
		});
	}

	for (let i = 0; i < limit; i++) next();
}

// Проверка потока средствами Node: GET-запрос, до 8 секунд на ответ,
// переход по редиректам до трёх раз, один повтор при сбое
function checkStream(uri, cb) {
	let attempt = 0;
	function run() {
		follow(uri, 0, function (ok) {
			if (ok || attempt >= 1) return cb(ok);
			attempt++;
			setTimeout(run, 1500);
		});
	}
	run();
}

function follow(uri, depth, cb) {
	let settled = false;
	function finish(ok) {
		if (settled) return;
		settled = true;
		cb(ok);
	}
	try {
		const mod = /^https:/i.test(uri) ? https : http;
		const req = mod.get(uri, { timeout: 8000, headers: { 'User-Agent': 'VolumioRadio/1.0', 'Icy-MetaData': '1' } }, function (res) {
			const code = res.statusCode || 0;
			const loc = res.headers.location;
			if ((code === 301 || code === 302 || code === 307 || code === 308) && loc && depth < 3) {
				res.resume();
				return follow(url.resolve(uri, loc), depth + 1, cb);
			}
			res.destroy();
			finish(code === 200 || code === 302);
		});
		req.on('timeout', function () { req.destroy(); finish(false); });
		req.on('error', function () { finish(false); });
	} catch (e) {
		finish(false);
	}
}

function parseInput(text) {
	text = text.trim();
	if (!text) return null;

	if (text[0] === '[') {
		try {
			const arr = JSON.parse(text);
			if (Array.isArray(arr)) {
				const out = arr
					.filter(function (e) { return e && typeof e.uri === 'string' && /^https?:\/\//i.test(e.uri); })
					.map(function (e) {
						return { service: e.service || 'webradio', name: String(e.name || e.uri), title: String(e.name || e.uri), uri: e.uri };
					});
				return out.length ? out : null;
			}
		} catch (e) { return null; }
	}

	const stations = [];

	const m3uRe = /#EXTINF[^,]*,\s*([^#]*?)\s*(https?:\/\/[^\s#]+)/g;
	let m;
	while ((m = m3uRe.exec(text)) !== null) {
		const name = m[1].replace(/[\r\n]+/g, ' ').trim().replace(/,\s*$/, '');
		stations.push({ service: 'webradio', name: name || m[2], title: name || m[2], uri: m[2] });
	}
	if (stations.length) return stations;

	if (/^https?:\/\//i.test(text) && !/\s/.test(text)) {
		return [{ service: 'webradio', name: text, title: text, uri: text }];
	}

	const chunks = text.split(/(?=https?:\/\/)/i);
	for (const chunk of chunks) {
		const mu = chunk.match(/https?:\/\/\S+/i);
		if (!mu) continue;
		const uri = mu[0];
		const pre = chunk.slice(0, mu.index).trim();
		let name = '';
		const extinf = pre.match(/#EXTINF[^,]*,(.*)$/);
		if (extinf) {
			name = extinf[1].trim();
		} else if (pre) {
			name = pre.replace(/,\s*$/, '').trim();
		}
		stations.push({ service: 'webradio', name: name || uri, title: name || uri, uri: uri });
	}
	return stations.length ? stations : null;
}
